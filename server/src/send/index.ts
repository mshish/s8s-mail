import { MailgunProvider } from "./mailgun";
import { SesProvider } from "./ses";
import { parseMailbox, sendSystemMailVia } from "./system";
import type { SendProvider, SystemMail } from "./types";
import { SendError } from "./types";

export * from "./types";
export { MESSAGE_OVERHEAD_ALLOWANCE, base64WireSize, maxAttachmentBytes } from "./limits";
export { MailgunProvider } from "./mailgun";
export type { MailgunConfig } from "./mailgun";
export { SesProvider } from "./ses";
export type { SesConfig } from "./ses";
export { parseMailbox, sendSystemMailVia } from "./system";

/** True when SES_DOMAINS (comma-separated) lists the domain of `from`. */
function isSesDomain(env: Env, from: string): boolean {
  const domain = from.slice(from.lastIndexOf("@") + 1).toLowerCase();
  return (env.SES_DOMAINS ?? "").split(",").some((d) => d.trim().toLowerCase() === domain);
}

/**
 * Returns the provider for mail from `from`: Amazon SES when SES_DOMAINS lists its domain,
 * else the deployment's default (env.MAIL_PROVIDER). Without `from`, the default.
 * Construction is cheap and does no I/O; a provider that is selected but unusable (a missing
 * secret) fails at `send()` with a non-retryable SendError, so its limits can still be
 * advertised.
 */
export function getSendProvider(env: Env, from?: string): SendProvider {
  const name = from !== undefined && isSesDomain(env, from) ? "ses" : env.MAIL_PROVIDER;
  switch (name) {
    case "ses":
      return new SesProvider({
        accessKeyId: env.SES_ACCESS_KEY_ID,
        secretAccessKey: env.SES_SECRET_ACCESS_KEY,
        region: env.SES_REGION || "us-east-1",
      });
    case "mailgun":
      return new MailgunProvider({
        apiKey: env.MAIL_PROVIDER_API_KEY,
        domain: env.MAILGUN_DOMAIN,
        region: env.MAILGUN_REGION === "eu" ? "eu" : "us",
      });
    default:
      throw new SendError(
        `Unknown MAIL_PROVIDER "${String(env.MAIL_PROVIDER)}" (expected "mailgun" or "ses")`,
        false,
        "notConfigured",
      );
  }
}

/**
 * Builds a simple MIME message from `mail` (From = env.SYSTEM_MAIL_FROM) and
 * sends it through the provider for that address. Throws `SendError`.
 */
export async function sendSystemMail(env: Env, mail: SystemMail): Promise<void> {
  await sendSystemMailVia(
    getSendProvider(env, parseMailbox(env.SYSTEM_MAIL_FROM).email),
    env.SYSTEM_MAIL_FROM,
    mail,
  );
}
