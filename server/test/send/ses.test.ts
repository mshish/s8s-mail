import { afterEach, describe, expect, it, vi } from "vitest";
import { SendError, SesProvider, getSendProvider, sendSystemMail } from "../../src/send";
import { sesHeaderMessageId, sesRequestBody } from "../../src/send/ses";

const raw = new TextEncoder().encode("From: a@example.com\r\nTo: b@example.com\r\n\r\nhi\r\n");
const message = { mailFrom: "a@example.com", rcptTo: ["b@example.com", "hidden@example.com"], raw };

function mockFetch(status: number, body: unknown, headers: Record<string, string> = {}) {
  return vi.fn(
    async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers }),
  );
}

function provider(fetchFn: typeof fetch, over: Record<string, unknown> = {}) {
  return new SesProvider({
    accessKeyId: "AKIDEXAMPLE",
    secretAccessKey: "test-secret-key",
    region: "us-east-1",
    fetch: fetchFn,
    ...over,
  });
}

type SesBody = {
  Destination: { ToAddresses: string[] };
  Content: { Raw: { Data: string } };
};
const parseBody = (b: Uint8Array) => JSON.parse(new TextDecoder().decode(b)) as SesBody;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("SesProvider", () => {
  it("posts the raw message to every envelope recipient and returns both ids", async () => {
    const f = mockFetch(200, { MessageId: "0100abc-000000" });
    const res = await provider(f as unknown as typeof fetch).send(message);
    expect(res).toEqual({
      providerMessageId: "0100abc-000000",
      messageId: "0100abc-000000@email.amazonses.com",
    });
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe("https://email.us-east-1.amazonaws.com/v2/email/outbound-emails");
    expect(init!.method).toBe("POST");
    const body = parseBody(init!.body as Uint8Array);
    expect(body.Destination.ToAddresses).toEqual(["b@example.com", "hidden@example.com"]);
    expect(atob(body.Content.Raw.Data)).toBe(new TextDecoder().decode(raw));
  });

  it("signs like the AWS SDK (reference signature made with botocore)", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-22T13:00:00Z"), toFake: ["Date"] });
    const f = mockFetch(200, { MessageId: "x" });
    await provider(f as unknown as typeof fetch).send(message);
    const headers = new Headers(f.mock.calls[0]![1]!.headers);
    expect(headers.get("authorization")).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20261222/us-east-1/ses/aws4_request, " +
        "SignedHeaders=host;x-amz-date, " +
        "Signature=e5da3a526a8365171acc33183c1438c723adb463b36425bb57bf4aacc44e048a",
    );
  });

  it("encodes messages longer than one chunk, from a view into a larger buffer", () => {
    const backing = new Uint8Array(200_003).map((_, i) => (i * 31) % 256);
    const view = backing.subarray(5, 5 + 49_153 * 3 + 1);
    const { Data } = parseBody(sesRequestBody({ ...message, raw: view })).Content.Raw;
    expect(Buffer.from(Data, "base64").equals(Buffer.from(view))).toBe(true);
  });

  it("uses the region in the endpoint and in the Message-ID", async () => {
    const f = mockFetch(200, { MessageId: "0102abc" });
    const res = await provider(f as unknown as typeof fetch, { region: "eu-west-1" }).send(message);
    expect(f.mock.calls[0]![0]).toContain("https://email.eu-west-1.amazonaws.com/");
    expect(res.messageId).toBe("0102abc@eu-west-1.amazonses.com");
    expect(sesHeaderMessageId("i", "us-east-1")).toBe("i@email.amazonses.com");
  });

  it.each([
    [400, "BadRequestException", "Invalid raw message", false, "ses_400"],
    [400, "MessageRejected", "Email address is not verified.", false, "ses_notAllowed"],
    [400, "SendingPausedException", "paused", false, "ses_notAllowed"],
    [403, "AccessDeniedException", "not authorized", false, "ses_403"],
    [429, "TooManyRequestsException", "Too many requests", true, "ses_429"],
    [500, "InternalFailure", "oops", true, "ses_500"],
  ])("maps HTTP %i %s", async (status, type, text, retryable, code) => {
    const f = mockFetch(status, { message: text }, { "x-amzn-errortype": `${type}:http://x/` });
    const err = await provider(f as unknown as typeof fetch)
      .send(message)
      .catch((e) => e);
    expect(err).toBeInstanceOf(SendError);
    expect(err).toMatchObject({ retryable, code });
    expect(err.message).toBe(`Amazon SES responded ${status} ${type}: ${text}`);
  });

  it("treats network failures as retryable", async () => {
    const boom = vi.fn(async () => {
      throw new TypeError("connection reset");
    });
    await expect(provider(boom as unknown as typeof fetch).send(message)).rejects.toMatchObject({
      retryable: true,
      code: "network",
    });
  });

  it("fails before calling the API without a key, and above 50 recipients", async () => {
    const f = mockFetch(200, { MessageId: "x" });
    const fetchFn = f as unknown as typeof fetch;
    await expect(
      provider(fetchFn, { secretAccessKey: undefined }).send(message),
    ).rejects.toMatchObject({ code: "notConfigured", retryable: false });
    const rcptTo = Array.from({ length: 51 }, (_, i) => `r${i}@example.com`);
    await expect(provider(fetchFn).send({ ...message, rcptTo })).rejects.toMatchObject({
      code: "tooManyRecipients",
    });
    expect(f).not.toHaveBeenCalled();
  });
});

const env = (over: Record<string, unknown>) =>
  ({
    MAIL_PROVIDER: "mailgun",
    MAILGUN_REGION: "us",
    MAILGUN_DOMAIN: "mg.example.com",
    SYSTEM_MAIL_FROM: "S8S Mail <no-reply@example.com>",
    ...over,
  }) as unknown as Env;

describe("choosing SES", () => {
  it("sends only the domains in SES_DOMAINS through SES while Mailgun is the default", () => {
    const e = env({ SES_DOMAINS: "example.org, Example.net" });
    expect(getSendProvider(e, "a@example.org").name).toBe("ses");
    expect(getSendProvider(e, "a@EXAMPLE.NET").name).toBe("ses");
    expect(getSendProvider(e, "a@example.com").name).toBe("mailgun");
    expect(getSendProvider(e, "a@sub.example.org").name).toBe("mailgun");
    expect(getSendProvider(e).name).toBe("mailgun");
  });

  it("sends everything through SES when MAIL_PROVIDER is ses", () => {
    expect(getSendProvider(env({ MAIL_PROVIDER: "ses" }), "a@example.com").name).toBe("ses");
    expect(getSendProvider(env({ MAIL_PROVIDER: "ses" })).name).toBe("ses");
  });

  it("picks the provider for system mail from SYSTEM_MAIL_FROM", async () => {
    const f = mockFetch(200, { MessageId: "x" });
    vi.stubGlobal("fetch", f);
    const mail = { to: "b@example.org", subject: "Hi", text: "Hi" };
    const keys = { SES_ACCESS_KEY_ID: "AKID", SES_SECRET_ACCESS_KEY: "s" };
    await sendSystemMail(env({ ...keys, SES_DOMAINS: "example.com" }), mail);
    expect(f.mock.calls[0]![0]).toContain("amazonaws.com");
  });
});
