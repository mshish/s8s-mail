/**
 * Optional secrets. `wrangler types` only knows the ones wrangler.jsonc lists as required,
 * and these are needed only when Amazon SES sends (server/src/send/ses.ts).
 */
interface OptionalSecrets {
  SES_ACCESS_KEY_ID?: string;
  SES_SECRET_ACCESS_KEY?: string;
}
interface Env extends OptionalSecrets {}
declare namespace Cloudflare {
  interface Env extends OptionalSecrets {}
}
