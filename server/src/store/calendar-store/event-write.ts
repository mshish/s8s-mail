import { eventSpan } from "../../calendar/bounds";
import type { JSEvent } from "../../calendar/types";
import { chunkIds, type StoreSql } from "../jmap-store/sql";

export type EventMeta = { isDraft: boolean; isPending?: boolean; now: number };

/** Inserts or replaces one event. Triggers log the change. */
export function writeEvent(
  sql: StoreSql,
  id: string,
  event: JSEvent,
  { isDraft, isPending = false, now }: EventMeta,
): void {
  const span = eventSpan(event);
  sql.run(
    `INSERT INTO calendar_event
       (id, uid, recurrence_id, data, is_draft, is_pending, is_floating, start_ms, end_ms, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
     ON CONFLICT (id) DO UPDATE SET uid = ?2, recurrence_id = ?3, data = ?4, is_draft = ?5,
       is_pending = ?6, is_floating = ?7, start_ms = ?8, end_ms = ?9, updated_at = ?10`,
    id,
    event.uid,
    event.recurrenceId ?? "",
    JSON.stringify(event),
    isDraft ? 1 : 0,
    isPending ? 1 : 0,
    event.timeZone ? 0 : 1,
    span?.start ?? null,
    span?.end ?? null,
    now,
  );
}

export function setEventCalendars(sql: StoreSql, id: string, calendarIds: string[]): void {
  const list = chunkIds(calendarIds);
  sql.run(
    `DELETE FROM calendar_event_calendar
     WHERE event_id = ? AND calendar_id NOT IN (SELECT value FROM json_each(?))`,
    id,
    list,
  );
  sql.run(
    `INSERT OR IGNORE INTO calendar_event_calendar (event_id, calendar_id)
     SELECT ?, value FROM json_each(?)`,
    id,
    list,
  );
}

/** Memberships and notifications go with the event (trigger). */
export function deleteEvent(sql: StoreSql, id: string): void {
  sql.run("DELETE FROM calendar_event WHERE id = ?", id);
}
