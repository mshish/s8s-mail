import { newId } from "../blob";
import type { NotificationQueryParams, NotificationRow } from "../calendar-types";
import { chunkIds, type StoreSql } from "../jmap-store/sql";

/** Older ones go first; the webmail shows a short list and dismisses what was read. */
const MAX_KEPT = 200;

export function addNotification(sql: StoreSql, n: Omit<NotificationRow, "id">): void {
  sql.run(
    `INSERT INTO calendar_notification
       (id, created_at, type, event_id, changed_by_name, changed_by_email, comment, event)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    newId("n"),
    n.createdAt,
    n.type,
    n.eventId,
    n.changedByName,
    n.changedByEmail,
    n.comment,
    n.event,
  );
  sql.run(
    `DELETE FROM calendar_notification WHERE id IN
       (SELECT id FROM calendar_notification ORDER BY created_at DESC, id LIMIT -1 OFFSET ?)`,
    MAX_KEPT,
  );
}

export function notificationGet(
  sql: StoreSql,
  ids: string[] | null,
): { state: string; list: NotificationRow[]; notFound: string[] } {
  const list = sql
    .all(
      `SELECT * FROM calendar_notification
       WHERE (?1 IS NULL OR id IN (SELECT value FROM json_each(?1))) ORDER BY created_at DESC, id`,
      ids ? chunkIds(ids) : null,
    )
    .map((r): NotificationRow => ({
      id: r.id as string,
      createdAt: r.created_at as number,
      type: r.type as NotificationRow["type"],
      eventId: r.event_id as string,
      changedByName: r.changed_by_name as string | null,
      changedByEmail: r.changed_by_email as string | null,
      comment: r.comment as string | null,
      event: r.event as string,
    }));
  const found = new Set(list.map((n) => n.id));
  return {
    state: sql.state("CalendarEventNotification"),
    list,
    notFound: ids ? ids.filter((i) => !found.has(i)) : [],
  };
}

export function notificationQuery(
  sql: StoreSql,
  p: NotificationQueryParams,
): { queryState: string; ids: string[] } {
  return {
    queryState: sql.state("CalendarEventNotification"),
    ids: sql
      .all<{ id: string }>(
        `SELECT id FROM calendar_notification
         WHERE (?1 IS NULL OR created_at >= ?1) AND (?2 IS NULL OR created_at < ?2)
           AND (?3 IS NULL OR type = ?3)
           AND (?4 IS NULL OR event_id IN (SELECT value FROM json_each(?4)))
         ORDER BY created_at ${p.isAscending ? "ASC" : "DESC"}, id`,
        p.after,
        p.before,
        p.type,
        p.eventIds ? chunkIds(p.eventIds) : null,
      )
      .map((r) => r.id),
  };
}

export function notificationDestroy(
  sql: StoreSql,
  ids: string[],
): { oldState: string; newState: string; destroyed: string[]; notFound: string[] } {
  const oldState = sql.state("CalendarEventNotification");
  const { list, notFound } = notificationGet(sql, ids);
  const destroyed = list.map((n) => n.id);
  sql.run(
    "DELETE FROM calendar_notification WHERE id IN (SELECT value FROM json_each(?))",
    chunkIds(destroyed),
  );
  return { oldState, newState: sql.state("CalendarEventNotification"), destroyed, notFound };
}
