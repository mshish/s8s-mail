import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type { SenderAuth } from "../calendar/auth-results";
import { ICalSyntaxError } from "../calendar/ical/syntax";
import { readICal } from "../calendar/ical/read";
import { address } from "../db/schema";
import { errorFields } from "../log";
import { blobKey } from "./blob";
import { applyCalendarMail } from "./calendar-store";
import { json, StoreSql } from "./jmap-store/sql";

/**
 * Calendar mail is applied by an alarm run of its own, after the message was parsed, so both
 * jobs get their own 10 ms CPU. Same rules as ./parse-pending.ts: attempts are counted and
 * flushed first, because a run killed for its CPU use cannot report itself.
 */

const MAX_ATTEMPTS = 3;
/** Larger calendar parts stay in the mail only; an invitation is a few KB. */
export const MAX_ITIP_BYTES = 128 * 1024;

export type ItipHost = {
  storage: DurableObjectStorage;
  env: Pick<Env, "BLOBS" | "DB">;
  accountId(): string | null;
  broadcast(): void;
};

/** What the parsed message says about its calendar part; stored until the next alarm run. */
export type CalendarPart = { blobId: string; from: string; auth: SenderAuth };

/** Call inside the transaction that marks the message as parsed. */
export function queueCalendarMail(
  storage: DurableObjectStorage,
  emailId: string,
  part: CalendarPart,
): void {
  storage.sql.exec(
    "INSERT OR IGNORE INTO itip_pending (email_id, blob_id, `from`, auth) VALUES (?, ?, ?, ?)",
    emailId,
    part.blobId,
    part.from,
    JSON.stringify(part.auth),
  );
}

export function hasCalendarMail(storage: DurableObjectStorage): boolean {
  return storage.sql.exec("SELECT 1 FROM itip_pending LIMIT 1").toArray().length > 0;
}

/** Applies ONE waiting calendar mail. Returns the delay before the next run in ms. */
export async function applyNextCalendarMail(host: ItipHost): Promise<number> {
  const { storage, env } = host;
  const sql = new StoreSql(storage);
  const row = sql.first(
    "SELECT p.*, e.received_at FROM itip_pending p LEFT JOIN email e ON e.id = p.email_id ORDER BY p.rowid LIMIT 1",
  );
  if (!row) return 0;
  const emailId = row.email_id as string;
  const done = () => sql.run("DELETE FROM itip_pending WHERE email_id = ?", emailId);
  const attempt = (row.attempts as number) + 1;
  if (attempt > MAX_ATTEMPTS) {
    done();
    return 0;
  }
  sql.run("UPDATE itip_pending SET attempts = ? WHERE email_id = ?", attempt, emailId);
  await storage.sync();
  try {
    const accountId = host.accountId();
    if (!accountId) throw new Error("accountId not set");
    const [part, addresses] = await Promise.all([
      env.BLOBS.get(blobKey(accountId, row.blob_id as string)),
      drizzle(env.DB)
        .select({ address: address.address })
        .from(address)
        .where(eq(address.accountId, accountId))
        .all(),
    ]);
    const text = part ? await part.text() : null;
    const changed = storage.transactionSync(() => {
      done();
      if (text === null) return false;
      let calendar;
      try {
        calendar = readICal(text);
      } catch (err) {
        if (err instanceof ICalSyntaxError) return false;
        throw err;
      }
      return applyCalendarMail(sql, {
        from: row.from as string,
        auth: json<SenderAuth>(row.auth) ?? { aligned: false, dkimDomains: [] },
        calendar,
        own: new Set(addresses.map((a) => a.address)),
        now: Date.now(),
      });
    });
    if (changed) host.broadcast();
    return 0;
  } catch (err) {
    console.error({ msg: "calendar mail failed", emailId, attempt, ...errorFields(err) });
    return 2000 * attempt;
  }
}
