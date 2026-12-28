# Deploying s8s-mail

Deployment-specific values (zone, hostnames, resource ids, secrets) never go in tracked files. Keep them in the gitignored `wrangler.local.jsonc` or in Worker secrets. `mail.example.com` stands in for your hostname. Run every command from the repo root.

## 1. Resources (once)

Check which account Wrangler will use first.

```bash
pnpm wrangler whoami
pnpm wrangler d1 create s8s-mail
pnpm wrangler r2 bucket create s8s-mail-blobs
```

## 2. Local deploy config (gitignored)

1. Copy `wrangler.jsonc` to `wrangler.local.jsonc`.
2. Set:
   - the real `database_id`;
   - `PUBLIC_URL` (`https://mail.example.com`);
   - `MAILGUN_DOMAIN`, `SYSTEM_MAIL_FROM`;
   - the custom domain route: `"routes": [{ "pattern": "mail.example.com", "custom_domain": true }]`.

## 3. Setup secrets

Set the secrets once. They persist across later deploys, so only re-run this to rotate one:

```bash
pnpm wrangler secret put BETTER_AUTH_SECRET -c wrangler.local.jsonc  # openssl rand -base64 48
pnpm wrangler secret put BOOTSTRAP_TOKEN -c wrangler.local.jsonc     # openssl rand -hex 32
```

Set the API key of the provider in `MAIL_PROVIDER` (if you don't need to send email just yet you can set it to some random string).

```bash
pnpm wrangler secret put MAIL_PROVIDER_API_KEY -c wrangler.local.jsonc
```

To send through Amazon SES, for every domain (`"MAIL_PROVIDER": "ses"`) or only some (`"SES_DOMAINS": "example.org"`):

1. In SES, in the region you set as `SES_REGION`, create an identity for each domain with Easy DKIM. Add its three CNAME records to DNS, not proxied.
2. Create an IAM user that is allowed only `ses:SendEmail` and `ses:SendRawEmail` on those identities. Put its access key in the two secrets below.
3. Request production access. Until AWS grants it, SES delivers only to verified addresses.

```bash
pnpm wrangler secret put SES_ACCESS_KEY_ID -c wrangler.local.jsonc
pnpm wrangler secret put SES_SECRET_ACCESS_KEY -c wrangler.local.jsonc
```

Phone apps and the webmail announce new mail while they are closed only if `PUSH_HOSTS` names their push service; it is empty by default. See [push.md](push.md).

`OPAQUE_SERVER_SETUP` is the OPAQUE server key (see `server/src/auth/README.md`). Every password depends on it, so create it once and keep a copy: if it is lost or changed, all passwords stop working. This writes it to the gitignored `.dev.vars.deploy` and uploads it without printing it:

```bash
(umask 077; node --input-type=module -e 'import { ready, server } from "@serenity-kit/opaque"; await ready; process.stdout.write(`OPAQUE_SERVER_SETUP=${server.createSetup()}\n`)' > .dev.vars.deploy)
sed -n 's/^OPAQUE_SERVER_SETUP=//p' .dev.vars.deploy | pnpm wrangler secret put OPAQUE_SERVER_SETUP -c wrangler.local.jsonc
```

Use production values that differ from your local `.dev.vars`. Keep `BOOTSTRAP_TOKEN` at hand for step 6.

## 4. Deploy the Worker

Build with the local config, then deploy what the build wrote. `dist/wrangler.json` is a snapshot of `wrangler.local.jsonc` that points at the built Worker and `web/dist`; deploying `wrangler.local.jsonc` itself would bundle the source with Wrangler's esbuild instead, which fails on the `.sql` imports.

```bash
S8S_WRANGLER_CONFIG=wrangler.local.jsonc pnpm build
pnpm wrangler d1 migrations apply DB --remote -c wrangler.local.jsonc
pnpm wrangler deploy -c dist/wrangler.json
```

Account Durable Objects migrate themselves on first use.

## 5. Email Routing (dashboard)

`wrangler email routing enable` turns routing on, but in our test it did **not** create the DNS records. Its catch-all also only accepts `forward`/`drop`. So in the dashboard (zone → Email → Email Routing):

1. Add the required records: 3 × MX, the `cf2024-1._domainkey` TXT and SPF.
2. Keep **one** SPF record that covers both receiving and the sending provider, e.g. `v=spf1 include:_spf.mx.cloudflare.net include:mailgun.org ~all`.
3. Catch-all → **Send to a Worker** → `s8s-mail`. The Worker rejects unknown recipients itself (`5.1.1`).

## 6. First admin

```bash
curl -X POST https://mail.example.com/api/bootstrap \
  -H "Authorization: Bearer $BOOTSTRAP_TOKEN" -H 'content-type: application/json' \
  -d '{"name":"Admin","primaryAddress":"admin@example.com","recoveryEmail":"you@elsewhere.example"}'
```

This only works while there are no users. The invite link goes to the recovery address and is also returned in the response.


## Notes

- A zone with Cloudflare bot protection may block uncommon user agents (we saw `Python-urllib` get 403). Scripts should send a normal `User-Agent`.
