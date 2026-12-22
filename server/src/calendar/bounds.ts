import { formatDuration, parseDuration } from "./duration";
import type { Json } from "./json";
import { isExcluded } from "./occurrence";
import { isZone, localMs, localToUtc, msToLocal, utcToLocal } from "./tz";
import type { JSEvent, RecurrenceRule } from "./types";

const DAY = 86_400_000;

/** Start and end of one event or date, as instants. A floating time counts as UTC. */
export function instants(event: JSEvent): { start: number; end: number } | null {
  if (!event.start) return null;
  const start = localToUtc(event.start, event.timeZone);
  const d = parseDuration(event.duration) ?? {
    days: event.showWithoutTime ? 1 : 0,
    seconds: 0,
  };
  const shifted = d.days
    ? localToUtc(msToLocal(localMs(event.start) + d.days * DAY), event.timeZone)
    : start;
  return { start, end: shifted + d.seconds * 1000 };
}

/** Longest gap between two periods of a rule, in days, with room for skipped months and years. */
const PERIOD_DAYS: Record<string, number> = {
  yearly: 366,
  monthly: 31,
  weekly: 7,
  daily: 1,
};

/** True when a rule can skip periods (Feb 29, day 31, week 53 ...), so `count` says little. */
function skipsPeriods(rule: RecurrenceRule, start: string): boolean {
  if (rule.bySetPosition || rule.byWeekNo || rule.byYearDay || rule.byMonthDay) return true;
  if (rule.byHour || rule.byMinute || rule.bySecond) return true;
  if (rule.byDay && rule.frequency !== "weekly") return true;
  if (rule.byMonth && rule.frequency !== "yearly") return true;
  return (
    rule.frequency !== "weekly" && rule.frequency !== "daily" && Number(start.slice(8, 10)) > 28
  );
}

/** An instant no date of the rule starts after, or null when it has no (cheaply known) end. */
function lastStart(event: JSEvent, rule: RecurrenceRule): number | null {
  if (rule.until) return localToUtc(rule.until, event.timeZone);
  const period = PERIOD_DAYS[rule.frequency];
  if (!rule.count || !period || skipsPeriods(rule, event.start!)) return null;
  return (
    localToUtc(event.start!, event.timeZone) + rule.count * (rule.interval ?? 1) * period * DAY
  );
}

/**
 * The span an event can occupy, for range queries: `end` is null for a series without a known
 * end. The span of a series may be too long, never too short, so nothing has to be expanded.
 */
export function eventSpan(event: JSEvent): { start: number; end: number | null } | null {
  const first = instants(event);
  if (!first) {
    // A task may have only a due time.
    if (typeof event.due !== "string") return null;
    const due = localToUtc(event.due, event.timeZone);
    return { start: due, end: due };
  }
  let start = first.start;
  let end: number | null = first.end;
  if (event.recurrenceRule) {
    const last = lastStart(event, event.recurrenceRule);
    end = last === null ? null : Math.max(first.end, last + (first.end - first.start) + DAY);
  }
  for (const [id, override] of Object.entries(event.recurrenceOverrides ?? {})) {
    if (isExcluded(override)) continue;
    const at = instants({
      ...event,
      start: id,
      ...(typeof override.start === "string" ? { start: override.start } : {}),
      ...(typeof override.duration === "string" ? { duration: override.duration } : {}),
      ...(typeof override.timeZone === "string" ? { timeZone: override.timeZone } : {}),
    } as JSEvent);
    if (!at) continue;
    start = Math.min(start, at.start);
    if (end !== null) end = Math.max(end, at.end);
  }
  return { start, end };
}

/**
 * `utcStart` and `utcEnd` in a write (draft-ietf-jmap-calendars §5.8) as the start and duration
 * they stand for. False when they are not UTC times.
 */
export function applyUtcTimes(event: Json): boolean {
  const { utcStart, utcEnd } = event;
  if (utcStart == null && utcEnd == null) return true;
  const zone = typeof event.timeZone === "string" && isZone(event.timeZone) ? event.timeZone : null;
  if (utcStart != null) {
    const ms = Date.parse(String(utcStart));
    if (Number.isNaN(ms)) return false;
    event.timeZone = zone ?? "Etc/UTC";
    event.start = utcToLocal(ms, event.timeZone as string);
  }
  if (utcEnd != null) {
    const end = Date.parse(String(utcEnd));
    if (Number.isNaN(end) || typeof event.start !== "string") return false;
    const start = localToUtc(event.start, event.timeZone as string | null);
    if (!(end >= start)) return false;
    event.duration = formatDuration({ days: 0, seconds: (end - start) / 1000 });
  }
  return true;
}
