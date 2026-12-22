/* oxlint-disable typescript/no-explicit-any -- JSON responses are read untyped in tests */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { call, deliver, resp, setupAccount } from "../helpers/jmap";
import { fetchSpy, installMailgunFetchMock } from "../helpers/jmap-send";

const vars = env as unknown as Record<string, string | undefined>;

installMailgunFetchMock();
beforeEach(() => {
  vars.SES_DOMAINS = "ses.example.com";
  vars.SES_ACCESS_KEY_ID = "AKIDEXAMPLE";
  vars.SES_SECRET_ACCESS_KEY = "secret";
});
afterEach(() => {
  vars.SES_DOMAINS = "";
  delete vars.SES_ACCESS_KEY_ID;
  delete vars.SES_SECRET_ACCESS_KEY;
});

type Account = Awaited<ReturnType<typeof setupAccount>>;

async function sendFrom({ app, accountId, box }: Account, from: string, extra = {}) {
  const ids = await call(app, [["Identity/get", { accountId }, "i"]]);
  const identity = (resp(ids).args.list as any[]).find((i) => i.email === from);
  const r = await call(app, [
    [
      "Email/set",
      {
        accountId,
        create: {
          e: {
            from: [{ email: from }],
            to: [{ email: "carl@example.net" }],
            subject: "Plan",
            mailboxIds: { [box("drafts")]: true },
            bodyValues: { t: { value: "Hi" } },
            textBody: [{ partId: "t", type: "text/plain" }],
            ...extra,
          },
        },
      },
      "0",
    ],
    [
      "EmailSubmission/set",
      { accountId, create: { s: { emailId: "#e", identityId: identity.id } } },
      "1",
    ],
  ]);
  return { email: resp(r).args.created?.e, submission: resp(r, 1).args };
}

async function getEmail({ app, accountId }: Account, id: string) {
  const g = await call(app, [
    ["Email/get", { accountId, ids: [id], properties: ["messageId", "threadId"] }, "g"],
  ]);
  return resp(g).args.list[0];
}

describe("sending through Amazon SES", () => {
  it("adopts the SES Message-ID, so a reply that references it joins the thread", async () => {
    vi.mocked(fetchSpy).mockImplementation(async () =>
      Response.json({ MessageId: "0100018F-AbC-000000" }),
    );
    const acc = await setupAccount("ses-1", ["me@ses.example.com"]);
    const { email, submission } = await sendFrom(acc, "me@ses.example.com");
    expect(submission.notCreated).toBeNull();
    expect(fetchSpy.mock.calls[0]![0]).toContain("email.us-east-1.amazonaws.com");
    expect(await getEmail(acc, email.id)).toEqual({
      id: email.id,
      threadId: email.threadId,
      messageId: ["0100018F-AbC-000000@email.amazonses.com"],
    });

    await deliver(acc.accountId, "me@ses.example.com", {
      from: "carl@example.net",
      subject: "Re: Plan",
      messageId: "<reply@example.net>",
      inReplyTo: "<0100018F-AbC-000000@email.amazonses.com>",
    });
    const t = await call(acc.app, [
      ["Thread/get", { accountId: acc.accountId, ids: [email.threadId] }, "t"],
    ]);
    expect(resp(t).args.list[0].emailIds).toHaveLength(2);
  });

  it("keeps our Message-ID on a domain that still sends through Mailgun", async () => {
    const acc = await setupAccount("ses-2", ["me2@example.com"]);
    const { email } = await sendFrom(acc, "me2@example.com", { messageId: ["ours@example.com"] });
    expect(fetchSpy.mock.calls[0]![0]).toContain("api.mailgun.net");
    expect((await getEmail(acc, email.id)).messageId).toEqual(["ours@example.com"]);
  });

  it("reports an unverified address as forbiddenToSend and keeps the draft's Message-ID", async () => {
    vi.mocked(fetchSpy).mockImplementation(async () =>
      Response.json({ message: "Email address is not verified." }, { status: 400 }),
    );
    const acc = await setupAccount("ses-3", ["me3@ses.example.com"]);
    const { email, submission } = await sendFrom(acc, "me3@ses.example.com", {
      messageId: ["ours3@ses.example.com"],
    });
    expect(submission.notCreated.s).toMatchObject({ type: "forbiddenToSend" });
    expect((await getEmail(acc, email.id)).messageId).toEqual(["ours3@ses.example.com"]);
  });
});
