Per-account mail store: one SQLite Durable Object (`AccountDO`) per JMAP account.

- `schema.ts` (Drizzle) + `drizzle/do/0001_*.sql` (hand-written FTS5 table and change-log triggers). Keep the hand-written SQL in sync with column changes.
- `types.ts`: `AccountStore` seam, ingest input, `BodyPart`, state/push types.
- `blob.ts`: blob id scheme (`M<hex>` raw message, `<blobId>-<partId>` decoded part) and R2 keys.
- `parse.ts`: postal-mime body parse. `ingest()` writes headers only; `alarm()` parses the body, one message per invocation. Messages too big for the CPU limit end up `failed` (headers stay available).
- `parse-pending.ts`: what an alarm run does: send one push that is due, or parse one message, or apply one calendar mail (`itip-pending.ts`) when none is left to parse. `alarm.ts` keeps the one alarm at the earliest time any of it is due.
- `push-schema.ts`, `push-store.ts`, `push-send.ts`, `push-rpc.ts`, `push-hosts.ts`, `push-types.ts`: push subscriptions, their queue, the sender, the RPC methods `AccountDO` inherits, and the list of allowed push services. See [docs/push.md](../../../docs/push.md).
- `calendar-schema.ts`, `calendar-store/`, `calendar-types.ts`, `calendar-rpc.ts`: calendar tables, SQL, RPC types and the RPC methods `AccountDO` inherits. Triggers are in `drizzle/do/0005_*.sql`. See [docs/calendar.md](../../../docs/calendar.md).
- `threading.ts`: Message-ID normalization and thread candidates.
- `subscribe.ts`: `subscribeToAccount()` for the SSE/push layer.

JMAP layer (see `../jmap/README.md`): `jmap-store.ts` holds the queries and writes behind the `AccountDO` RPC methods, `jmap-filter.ts` compiles Email/query filters and sorts to SQL, `jmap-types.ts` are the plain-data types crossing the RPC boundary. DO SQL allows 100 bound parameters, so id lists are passed as one JSON parameter and expanded with `json_each(?)`.
