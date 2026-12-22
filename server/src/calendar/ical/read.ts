import { formatDuration, parseDuration } from "../duration";
import { sameJson, type Json } from "../json";
import { occurrence } from "../occurrence";
import { localMs, localToUtc, utcString, utcToLocal } from "../tz";
import type { JSEvent, Override, ParsedCalendar } from "../types";
import { readDetails, readParticipants } from "./read-details";
import { readRule } from "./read-rule";
import { parseICal, prop, props, type Component, type Property } from "./syntax";
import { ZoneResolver } from "./zones";

/** iCalendar to JSCalendar events (draft-ietf-calext-jscalendar-icalendar, the usual parts). */

export type Time = { local: string; zone: string | null; isDate: boolean };

const TIME = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/;
const DAY = 86_400_000;

export function readTime(p: Property, zones: ZoneResolver, value = p.value): Time | null {
  const m = TIME.exec(value.trim());
  if (!m) return null;
  const date = `${m[1]}-${m[2]}-${m[3]}`;
  if (m[4] === undefined) return { local: `${date}T00:00:00`, zone: null, isDate: true };
  // A leap second is not a valid LocalDateTime.
  const local = `${date}T${m[4]}:${m[5]}:${m[6] === "60" ? "59" : m[6]}`;
  if (Number.isNaN(localMs(local))) return null;
  if (m[7]) return { local, zone: "Etc/UTC", isDate: false };
  return { local, zone: p.params.TZID ? zones.resolve(p.params.TZID) : null, isDate: false };
}

/** The wall clock of `t` in the zone of the series, as override keys use it. */
function inZone(t: Time, zone: string | null): string {
  if (t.isDate || t.zone === zone || !t.zone || !zone) return t.local;
  return utcToLocal(localToUtc(t.local, t.zone), zone);
}

function readDuration(start: Time, end: Time | null, given: Property | undefined): string {
  if (end) {
    if (start.zone === end.zone) {
      const ms = Math.max(0, localMs(end.local) - localMs(start.local));
      return formatDuration({ days: Math.floor(ms / DAY), seconds: (ms % DAY) / 1000 });
    }
    const ms = localToUtc(end.local, end.zone) - localToUtc(start.local, start.zone);
    return formatDuration({ days: 0, seconds: Math.max(0, ms) / 1000 });
  }
  const d = parseDuration(given?.value.trim());
  if (d && d.days >= 0 && d.seconds >= 0) return formatDuration(d);
  return start.isDate ? "P1D" : "PT0S";
}

type Read = { event: JSEvent; recurrenceId: Time | null };

function readEvent(c: Component, zones: ZoneResolver): Read | null {
  const uid = prop(c, "UID")?.value.trim();
  const dtstart = prop(c, "DTSTART");
  const start = dtstart ? readTime(dtstart, zones) : null;
  if (!uid || !start) return null;
  const dtend = prop(c, "DTEND");

  const event: JSEvent = { "@type": "Event", uid };
  readDetails(c, event);
  event.start = start.local;
  event.duration = readDuration(start, dtend ? readTime(dtend, zones) : null, prop(c, "DURATION"));
  event.timeZone = start.zone;
  event.showWithoutTime = start.isDate;
  readParticipants(c, event);

  // DTSTAMP first: calendar mail is ordered by it.
  for (const [name, key] of [
    ["CREATED", "created"],
    ["DTSTAMP", "updated"],
    ["LAST-MODIFIED", "updated"],
  ] as const) {
    const p = prop(c, name);
    const t = p ? readTime(p, zones) : null;
    if (t && event[key] === undefined) event[key] = utcString(localToUtc(t.local, t.zone));
  }

  const rrule = prop(c, "RRULE");
  const rule = rrule ? readRule(rrule.value, start) : null;
  if (rule) event.recurrenceRule = rule;

  const overrides: Record<string, Override> = {};
  for (const [name, value] of [
    ["RDATE", {}],
    ["EXDATE", { excluded: true }],
  ] as const) {
    for (const p of props(c, name)) {
      for (const v of p.value.split(",")) {
        // RDATE;VALUE=PERIOD: only the start matters here.
        const t = readTime(p, zones, v.split("/")[0]);
        if (t) overrides[dateKey(t, start)] = { ...value };
      }
    }
  }
  if (Object.keys(overrides).length > 0) event.recurrenceOverrides = overrides;

  const rid = prop(c, "RECURRENCE-ID");
  return { event, recurrenceId: rid ? readTime(rid, zones) : null };
}

/** Some clients write EXDATE as a date although the series has a time: use the series' time. */
function dateKey(t: Time, start: Time): string {
  if (t.isDate && !start.isDate) return `${t.local.slice(0, 11)}${start.local.slice(11)}`;
  return inZone(t, start.zone);
}

/** Properties that describe the stored object, not the date: never part of an override. */
const NOT_COMPARED = new Set(["@type", "uid", "created", "updated", "organizerCalendarAddress"]);

/** One date from the file as a patch on the series. */
export function overrideFor(series: JSEvent, date: JSEvent, recurrenceId: string): Override {
  const plain = occurrence({ ...series, recurrenceOverrides: undefined }, recurrenceId);
  const patch: Json = {};
  for (const [k, v] of Object.entries(date)) {
    if (NOT_COMPARED.has(k) || k === "recurrenceId" || k === "recurrenceIdTimeZone") continue;
    if (!sameJson(v, plain[k])) patch[k] = v;
  }
  for (const k of ["title", "description", "locations", "virtualLocations", "participants"]) {
    if (plain[k] !== undefined && date[k] === undefined) patch[k] = null;
  }
  return patch;
}

/** Reads every event of an iCalendar text; dates of a series are merged into it. */
export function readICal(text: string): ParsedCalendar {
  const calendar = parseICal(text);
  const zones = new ZoneResolver(calendar);
  const groups = new Map<string, Read[]>();
  for (const c of calendar.children) {
    if (c.name !== "VEVENT") continue;
    const read = readEvent(c, zones);
    if (!read) continue;
    const list = groups.get(read.event.uid);
    if (list) list.push(read);
    else groups.set(read.event.uid, [read]);
  }
  const events: JSEvent[] = [];
  for (const list of groups.values()) {
    const series = list.find((r) => r.recurrenceId === null)?.event;
    for (const { event, recurrenceId } of list) {
      if (event === series) {
        events.push(event);
      } else if (recurrenceId && series) {
        const id = inZone(recurrenceId, series.timeZone ?? null);
        series.recurrenceOverrides ??= {};
        series.recurrenceOverrides[id] = overrideFor(series, event, id);
      } else if (recurrenceId) {
        // Only single dates of a series: each stands alone.
        event.recurrenceId = inZone(recurrenceId, event.timeZone ?? null);
        if (event.timeZone) event.recurrenceIdTimeZone = event.timeZone;
        events.push(event);
      }
    }
  }
  const method = prop(calendar, "METHOD")?.value.trim().toLowerCase() || null;
  return { method, events };
}
