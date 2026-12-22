import { json, type StoreSql } from "../jmap-store/sql";

/**
 * The newest calendar mail per event, date and sender (`itip_seen`). Mail can arrive late or
 * twice; only a higher SEQUENCE, or the same one with a later DTSTAMP, counts (RFC 5546 §2.1.5).
 */
export type SeenVersion = { sequence: number; dtstamp: number; dkimDomains: string[] };

export function seenVersion(
  sql: StoreSql,
  uid: string,
  recurrenceId: string,
  sender: string,
): SeenVersion | null {
  const r = sql.first(
    `SELECT sequence, dtstamp, dkim_domains FROM itip_seen
     WHERE uid = ? AND recurrence_id = ? AND sender = ?`,
    uid,
    recurrenceId,
    sender,
  );
  return r
    ? {
        sequence: r.sequence as number,
        dtstamp: r.dtstamp as number,
        dkimDomains: json<string[]>(r.dkim_domains) ?? [],
      }
    : null;
}

export function isNewer(
  mail: Pick<SeenVersion, "sequence" | "dtstamp">,
  seen: SeenVersion | null,
): boolean {
  if (!seen) return true;
  return mail.sequence === seen.sequence
    ? mail.dtstamp > seen.dtstamp
    : mail.sequence > seen.sequence;
}

/** The DKIM domains of the first mail stay: later mail is compared with those. */
export function recordSeen(
  sql: StoreSql,
  uid: string,
  recurrenceId: string,
  sender: string,
  v: SeenVersion,
): void {
  sql.run(
    `INSERT INTO itip_seen (uid, recurrence_id, sender, sequence, dtstamp, dkim_domains)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6)
     ON CONFLICT (uid, recurrence_id, sender) DO UPDATE SET sequence = ?4, dtstamp = ?5`,
    uid,
    recurrenceId,
    sender,
    v.sequence,
    v.dtstamp,
    JSON.stringify(v.dkimDomains),
  );
}
