import { newId } from "../blob";
import type { StoreError } from "../jmap-types";
import type {
  CalendarFields,
  CalendarRow,
  CalendarSetParams,
  CalendarSetResult,
} from "../calendar-types";
import { chunkIds, json, type StoreSql } from "../jmap-store/sql";

const COLUMNS: Record<keyof CalendarFields, string> = {
  name: "name",
  description: "description",
  color: "color",
  sortOrder: "sort_order",
  isSubscribed: "is_subscribed",
  isVisible: "is_visible",
  includeInAvailability: "include_in_availability",
  defaultAlertsWithTime: "default_alerts_with_time",
  defaultAlertsWithoutTime: "default_alerts_without_time",
  timeZone: "time_zone",
};

const DEFAULT_NAME = "Calendar";
const DEFAULT_COLOR = "#3b82f6";

/** Gives an account its first calendar, once: a user may delete all of them later. */
export function seedCalendar(sql: StoreSql): void {
  if (sql.first("SELECT 1 AS x FROM meta WHERE key = 'calendarSeeded'")) return;
  sql.run(
    "INSERT INTO calendar (id, name, color, is_default) VALUES (?, ?, ?, 1)",
    newId("c"),
    DEFAULT_NAME,
    DEFAULT_COLOR,
  );
  sql.run(
    "INSERT INTO meta (key, value, updated_at) VALUES ('calendarSeeded', '1', ?)",
    Date.now(),
  );
}

export function calendarGet(
  sql: StoreSql,
  ids: string[] | null,
): { state: string; list: CalendarRow[]; notFound: string[] } {
  const list = sql
    .all(
      `SELECT * FROM calendar WHERE (?1 IS NULL OR id IN (SELECT value FROM json_each(?1)))
       ORDER BY sort_order, name, id`,
      ids ? chunkIds(ids) : null,
    )
    .map((r): CalendarRow => ({
      id: r.id as string,
      name: r.name as string,
      description: r.description as string | null,
      color: r.color as string | null,
      sortOrder: r.sort_order as number,
      isSubscribed: r.is_subscribed === 1,
      isVisible: r.is_visible === 1,
      isDefault: r.is_default === 1,
      includeInAvailability: r.include_in_availability as string,
      defaultAlertsWithTime: json(r.default_alerts_with_time),
      defaultAlertsWithoutTime: json(r.default_alerts_without_time),
      timeZone: r.time_zone as string | null,
    }));
  const found = new Set(list.map((c) => c.id));
  return {
    state: sql.state("Calendar"),
    list,
    notFound: ids ? ids.filter((i) => !found.has(i)) : [],
  };
}

export function defaultCalendarId(sql: StoreSql): string | null {
  return (
    sql.first<{ id: string }>(
      "SELECT id FROM calendar ORDER BY is_default DESC, sort_order, name, id LIMIT 1",
    )?.id ?? null
  );
}

function write(sql: StoreSql, id: string, fields: CalendarFields): void {
  const names = Object.keys(fields) as (keyof CalendarFields)[];
  if (names.length === 0) return;
  const values = names.map((k) => {
    const v = fields[k];
    if (typeof v === "boolean") return v ? 1 : 0;
    return v !== null && typeof v === "object" ? JSON.stringify(v) : (v ?? null);
  });
  sql.run(
    `UPDATE calendar SET ${names.map((k) => `${COLUMNS[k]} = ?`).join(", ")} WHERE id = ?`,
    ...values,
    id,
  );
}

function makeDefault(sql: StoreSql, id: string): void {
  sql.run("UPDATE calendar SET is_default = (id = ?1) WHERE is_default <> (id = ?1)", id);
}

/** Takes events out of a calendar; those in no other calendar are deleted. */
function removeEvents(sql: StoreSql, calendarId: string): void {
  const ids = sql
    .all<{ id: string }>(
      "SELECT event_id AS id FROM calendar_event_calendar WHERE calendar_id = ?",
      calendarId,
    )
    .map((r) => r.id);
  const list = chunkIds(ids);
  sql.run("DELETE FROM calendar_event_calendar WHERE calendar_id = ?", calendarId);
  sql.run(
    `DELETE FROM calendar_event WHERE id IN (SELECT value FROM json_each(?))
       AND NOT EXISTS (SELECT 1 FROM calendar_event_calendar c WHERE c.event_id = calendar_event.id)`,
    list,
  );
  // Logs the rest as updated: their calendarIds changed.
  sql.run(
    "UPDATE calendar_event SET updated_at = ? WHERE id IN (SELECT value FROM json_each(?))",
    Date.now(),
    list,
  );
}

/** Calendar/set. The caller wraps it in a transaction. */
export function calendarSet(sql: StoreSql, p: CalendarSetParams): CalendarSetResult {
  const oldState = sql.state("Calendar");
  if (p.ifInState !== null && p.ifInState !== oldState) {
    return { ok: false, error: { type: "stateMismatch" } };
  }
  const exists = (id: string) => sql.first("SELECT 1 AS x FROM calendar WHERE id = ?", id);
  const created: Record<string, CalendarRow> = {};
  const updated: string[] = [];
  const destroyed: string[] = [];
  const notUpdated: Record<string, StoreError> = {};
  const notDestroyed: Record<string, StoreError> = {};

  for (const { key, fields } of p.create) {
    const id = newId("c");
    sql.run("INSERT INTO calendar (id, name) VALUES (?, ?)", id, fields.name);
    write(sql, id, fields);
    created[key] = calendarGet(sql, [id]).list[0]!;
  }
  for (const { id, fields } of p.update) {
    if (!exists(id)) {
      notUpdated[id] = { type: "notFound" };
      continue;
    }
    write(sql, id, fields);
    updated.push(id);
  }
  for (const id of p.destroy) {
    if (!exists(id)) {
      notDestroyed[id] = { type: "notFound" };
      continue;
    }
    const used = sql.first(
      "SELECT 1 AS x FROM calendar_event_calendar WHERE calendar_id = ? LIMIT 1",
      id,
    );
    if (used && !p.onDestroyRemoveEvents) {
      notDestroyed[id] = { type: "calendarHasEvent", description: "The calendar is not empty" };
      continue;
    }
    if (used) removeEvents(sql, id);
    sql.run("DELETE FROM calendar WHERE id = ?", id);
    destroyed.push(id);
  }
  const failed = Object.keys(notUpdated).length + Object.keys(notDestroyed).length > 0;
  if (p.setDefault && !failed) {
    const id = p.setDefault.startsWith("#") ? created[p.setDefault.slice(1)]?.id : p.setDefault;
    if (id && exists(id)) makeDefault(sql, id);
  }
  // Whatever was deleted, one calendar stays the default.
  if (!sql.first("SELECT 1 AS x FROM calendar WHERE is_default = 1")) {
    const next = defaultCalendarId(sql);
    if (next) makeDefault(sql, next);
  }
  return {
    ok: true,
    oldState,
    newState: sql.state("Calendar"),
    created,
    notCreated: {},
    updated,
    notUpdated,
    destroyed,
    notDestroyed,
  };
}
