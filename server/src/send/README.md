# Outbound sending

`getSendProvider(env, from)` picks the provider for a From address: Amazon SES when `SES_DOMAINS` lists its domain, else `MAIL_PROVIDER` (`mailgun` or `ses`).

- **Mailgun** (`mailgun.ts`): `MAIL_PROVIDER_API_KEY`, `MAILGUN_DOMAIN`, `MAILGUN_REGION`. Keeps our Message-ID.
- **Amazon SES** (`ses.ts`): `SES_ACCESS_KEY_ID`, `SES_SECRET_ACCESS_KEY`, `SES_REGION`. Uses the v2 API with raw content, 50 recipients per message.

## Message-ID with SES

SES replaces the Message-ID and returns the new one's local part. The domain is `email.amazonses.com` in us-east-1 and `<region>.amazonses.com` elsewhere. AWS doesn't document that format; nodemailer builds it the same way, and the first real send has to confirm it. `SendResult.messageId` carries the new id, and `submissionCreate` stores it as the email's `messageId` and in `thread_ref`, so replies join the thread. The `.eml` in R2 keeps the old header.

If the id is ever built wrong, sending still works and only replies to that message start a new thread.

## CPU on Workers Free

SigV4 hashes the whole request, so SES costs more CPU than Mailgun for big attachments. Encoding and signing measured in local workerd (2026-12-22): 0.2 ms at 10 KB, 2.4 ms at 1 MB, 5 ms at 2 MB, 10 ms at 5 MB. The Free limit is 10 ms per invocation, so expect attachments of several MB to need Workers Paid.
