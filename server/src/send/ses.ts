import { AwsV4Signer } from "aws4fetch";
import { BaseProvider } from "./base";
import type { OutboundMessage, SendResult } from "./types";
import { SendError } from "./types";

export interface SesConfig {
  accessKeyId: string | undefined;
  secretAccessKey: string | undefined;
  region: string;
  /** Defaults to the global `fetch` (looked up at call time). */
  fetch?: typeof fetch;
}

/** Raw bytes encoded per step. A multiple of 3, so only the last chunk is padded. */
const BASE64_CHUNK = 48 * 1024;

/**
 * The JSON body of a raw SES v2 SendEmail, built as bytes. Encoding in chunks keeps one copy
 * of the message plus one of its base64 form in memory, never a string of the whole thing.
 */
export function sesRequestBody(message: OutboundMessage): Uint8Array {
  // Bcc recipients go in ToAddresses too: with raw content `Destination` is only the
  // envelope, and recipients see the To and Cc headers of the message itself.
  const head = Buffer.from(
    `{"Destination":{"ToAddresses":${JSON.stringify(message.rcptTo)}},"Content":{"Raw":{"Data":"`,
  );
  const tail = '"}}}';
  const { raw } = message;
  const out = Buffer.allocUnsafe(head.length + Math.ceil(raw.length / 3) * 4 + tail.length);
  let pos = head.copy(out);
  for (let i = 0; i < raw.length; i += BASE64_CHUNK) {
    const n = Math.min(BASE64_CHUNK, raw.length - i);
    const chunk = Buffer.from(raw.buffer, raw.byteOffset + i, n).toString("base64");
    pos += out.write(chunk, pos, "latin1");
  }
  out.write(tail, pos, "latin1");
  return out;
}

/**
 * The Message-ID recipients see. SES replaces ours and answers with the part before the `@`;
 * the domain is `email.amazonses.com` in us-east-1 and `<region>.amazonses.com` elsewhere.
 */
export function sesHeaderMessageId(id: string, region: string): string {
  return `${id}@${region === "us-east-1" ? "email" : region}.amazonses.com`;
}

/** Refusals about the account or an unverified address: the message itself is fine. */
const NOT_ALLOWED = new Set([
  "AccountSuspendedException",
  "MailFromDomainNotVerifiedException",
  "SendingPausedException",
]);

/** Amazon SES raw sending: v2 `POST /v2/email/outbound-emails`, signed with SigV4. */
export class SesProvider extends BaseProvider {
  readonly name = "ses" as const;
  /** SES accepts 40 MB after base64. Kept at Mailgun's limit so both advertise the same size. */
  readonly maxMessageBytes = 25_000_000;
  readonly maxRecipients = 50;

  constructor(private readonly config: SesConfig) {
    super();
  }

  get endpoint(): string {
    return `https://email.${this.config.region}.amazonaws.com/v2/email/outbound-emails`;
  }

  protected async deliver(message: OutboundMessage): Promise<SendResult> {
    const { accessKeyId, secretAccessKey, region } = this.config;
    if (!accessKeyId || !secretAccessKey) {
      throw new SendError(
        "Amazon SES is selected but the SES_ACCESS_KEY_ID or SES_SECRET_ACCESS_KEY secret is not set",
        false,
        "notConfigured",
      );
    }
    const signed = await new AwsV4Signer({
      method: "POST",
      url: this.endpoint,
      headers: { "content-type": "application/json" },
      body: sesRequestBody(message),
      accessKeyId,
      secretAccessKey,
      service: "ses",
      region,
    }).sign();

    const doFetch = this.config.fetch ?? ((input, init) => fetch(input, init));
    let res: Response;
    try {
      res = await doFetch(this.endpoint, {
        method: signed.method,
        headers: signed.headers,
        body: signed.body ?? null,
      });
    } catch (err) {
      throw new SendError(
        `Amazon SES request failed: ${err instanceof Error ? err.message : String(err)}`,
        true,
        "network",
      );
    }

    let body: { MessageId?: unknown; message?: unknown } = {};
    try {
      body = (await res.json()) as typeof body;
    } catch {
      /* non-JSON body */
    }
    if (res.ok) {
      if (typeof body.MessageId !== "string") return {};
      return {
        providerMessageId: body.MessageId,
        messageId: sesHeaderMessageId(body.MessageId, region),
      };
    }
    const type = (res.headers.get("x-amzn-errortype") ?? "").split(":")[0]!;
    const text = typeof body.message === "string" ? body.message.slice(0, 200) : "";
    const detail = [type, text].filter(Boolean).join(": ");
    // As with Mailgun, only 408, 429 and 5xx can succeed on retry. A sandboxed account or an
    // unverified domain answers 400 MessageRejected "Email address is not verified".
    const retryable = res.status === 429 || res.status === 408 || res.status >= 500;
    const refused = NOT_ALLOWED.has(type) || /not verified/i.test(text);
    throw new SendError(
      `Amazon SES responded ${res.status}${detail ? ` ${detail}` : ""}`,
      retryable,
      refused ? "ses_notAllowed" : `ses_${res.status}`,
    );
  }
}
