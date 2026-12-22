import type { SqlValue } from "../jmap-filter";
import type { EventCondition, EventFilter, EventQueryParams, EventRow } from "../calendar-types";
import { chunkIds, type Row, type StoreSql } from "../jmap-store/sql";

function toRow(r: Row): EventRow {
  return {
    id: r.id as string,
    calendarIds: r.calendar_ids ? (r.calendar_ids as string).split(",") : [],
    isDraft: r.is_draft === 1,
    isPending: r.is_pending === 1,
    isFloating: r.is_floating === 1,
    data: r.data as string,
  };
}

const SELECT = `SELECT e.id, e.is_draft, e.is_pending, e.is_floating, e.data,
  (SELECT group_concat(calendar_id) FROM calendar_event_calendar c WHERE c.event_id = e.id) AS calendar_ids
  FROM calendar_event e`;

export function eventGet(
  sql: StoreSql,
  ids: string[] | null,
  max: number,
): { state: string; list: EventRow[]; notFound: string[]; tooMany: boolean } {
  const rows = ids
    ? sql.all(`${SELECT} WHERE e.id IN (SELECT value FROM json_each(?))`, chunkIds(ids))
    : sql.all(`${SELECT} WHERE e.is_pending = 0 ORDER BY e.id LIMIT ?`, max + 1);
  const list = rows.map(toRow);
  const found = new Set(list.map((e) => e.id));
  return {
    state: sql.state("CalendarEvent"),
    list,
    notFound: ids ? ids.filter((i) => !found.has(i)) : [],
    tooMany: list.length > max,
  };
}

export function eventById(sql: StoreSql, id: string): EventRow | null {
  const r = sql.first(`${SELECT} WHERE e.id = ?`, id);
  return r ? toRow(r) : null;
}

export function eventByUid(sql: StoreSql, uid: string, recurrenceId: string): EventRow | null {
  const r = sql.first(`${SELECT} WHERE e.uid = ? AND e.recurrence_id = ?`, uid, recurrenceId);
  return r ? toRow(r) : null;
}

const JSON_TEXT: Record<string, string> = {
  title: "coalesce(json_extract(e.data, '$.title'), '')",
  description: "coalesce(json_extract(e.data, '$.description'), '')",
  location: "coalesce(json_extract(e.data, '$.locations'), '')",
  participant: "coalesce(json_extract(e.data, '$.participants'), '')",
};

function condition(f: EventCondition, binds: SqlValue[]): string {
  const where: string[] = [];
  const contains = (expr: string, needles: string[]) => {
    for (const needle of needles) {
      where.push(`instr(lower(${expr}), ?) > 0`);
      binds.push(needle);
    }
  };
  if (f.inCalendar !== undefined) {
    where.push(
      "EXISTS (SELECT 1 FROM calendar_event_calendar c WHERE c.event_id = e.id AND c.calendar_id = ?)",
    );
    binds.push(f.inCalendar);
  }
  if (f.uid !== undefined) {
    where.push("e.uid = ?");
    binds.push(f.uid);
  }
  if (f.before) {
    where.push("e.start_ms < iif(e.is_floating, ?, ?)");
    binds.push(f.before.local, f.before.instant);
  }
  if (f.after) {
    // An event without a length still counts at its own start.
    where.push(
      `(e.end_ms IS NULL OR max(e.end_ms, e.start_ms + 1) > iif(e.is_floating, ?, ?))
       AND e.start_ms IS NOT NULL`,
    );
    binds.push(f.after.local, f.after.instant);
  }
  for (const k of ["title", "description", "location", "participant"] as const) {
    if (f[k]) contains(JSON_TEXT[k]!, f[k]);
  }
  if (f.text) {
    contains(
      `${JSON_TEXT.title} || ' ' || ${JSON_TEXT.description} || ' ' || ${JSON_TEXT.location} || ' ' || ${JSON_TEXT.participant}`,
      f.text,
    );
  }
  if (f.owner)
    contains("coalesce(json_extract(e.data, '$.organizerCalendarAddress'), '')", f.owner);
  return where.length > 0 ? `(${where.join(" AND ")})` : "1";
}

function compile(f: EventFilter, binds: SqlValue[]): string {
  if (!("operator" in f)) return condition(f, binds);
  const parts = f.conditions.map((c) => compile(c, binds));
  if (f.operator === "AND") return parts.length ? `(${parts.join(" AND ")})` : "1";
  const any = parts.length ? `(${parts.join(" OR ")})` : "0";
  return f.operator === "OR" ? any : `NOT ${any}`;
}

const SORT: Record<EventQueryParams["sort"][number]["property"], string> = {
  start: "e.start_ms",
  id: "e.id",
  uid: "e.uid",
  created: "json_extract(e.data, '$.created')",
  updated: "json_extract(e.data, '$.updated')",
};

/** The webmail looks an invitation up by uid to answer it; nothing else finds a pending one. */
const isLookup = (f: EventFilter | null) => f !== null && !("operator" in f) && f.uid !== undefined;

/** Every matching id in order: the caller pages. Series are matched by their whole span. */
export function eventQuery(
  sql: StoreSql,
  p: EventQueryParams,
): { queryState: string; ids: string[] } {
  const binds: SqlValue[] = [];
  const filter = p.filter ? compile(p.filter, binds) : "1";
  const where = isLookup(p.filter) ? filter : `e.is_pending = 0 AND ${filter}`;
  const order = [
    ...p.sort.map((s) => `${SORT[s.property]} ${s.isAscending ? "ASC" : "DESC"}`),
    ...(p.sort.length ? [] : ["e.start_ms"]),
    "e.id",
  ].join(", ");
  return {
    queryState: sql.state("CalendarEvent"),
    ids: sql
      .all<{ id: string }>(
        `SELECT e.id FROM calendar_event e WHERE ${where} ORDER BY ${order}`,
        ...binds,
      )
      .map((r) => r.id),
  };
}
