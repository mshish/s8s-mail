/**
 * The account DO has one alarm for all its deferred work (body parsing, calendar mail, push), so
 * it always stands at the earliest time any of it is due.
 */

/** Sets the alarm to `at` (now, if that has passed) unless it already goes off sooner. */
export async function armAlarm(storage: DurableObjectStorage, at: number): Promise<void> {
  const time = Math.max(at, Date.now());
  const current = await storage.getAlarm();
  if (current === null || time < current) await storage.setAlarm(time);
}

const RETRY_KEY = "parseRetryAt";

/**
 * When parsing (or calendar mail) may run again after a failure; 0 without one. It is stored,
 * because the alarm may go off earlier for a push.
 */
export function parseRetryAt(storage: DurableObjectStorage): number {
  const row = storage.sql
    .exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", RETRY_KEY)
    .toArray()[0];
  return row ? Number(row.value) : 0;
}

export function setParseRetryAt(storage: DurableObjectStorage, at: number): void {
  storage.sql.exec(
    "INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    RETRY_KEY,
    String(at),
    Date.now(),
  );
}
