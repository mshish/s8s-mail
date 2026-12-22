import { localToUtc, utcToLocal } from "../tz";
import type { RecurrenceRule } from "../types";
import type { Time } from "./read";

const NUMBER_LISTS = {
  BYMONTHDAY: "byMonthDay",
  BYYEARDAY: "byYearDay",
  BYWEEKNO: "byWeekNo",
  BYHOUR: "byHour",
  BYMINUTE: "byMinute",
  BYSECOND: "bySecond",
  BYSETPOS: "bySetPosition",
} as const;

const FREQUENCY = /^(YEARLY|MONTHLY|WEEKLY|DAILY|HOURLY|MINUTELY|SECONDLY)$/;

function readUntil(value: string, start: Time): string | undefined {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(value);
  if (!m) return undefined;
  const date = `${m[1]}-${m[2]}-${m[3]}`;
  // A date includes that whole day.
  if (m[4] === undefined) return `${date}T${start.isDate ? "00:00:00" : "23:59:59"}`;
  const local = `${date}T${m[4]}:${m[5]}:${m[6]}`;
  return m[7] && start.zone ? utcToLocal(localToUtc(local, null), start.zone) : local;
}

/** RRULE to a JSCalendar RecurrenceRule; null when it has no usable frequency. */
export function readRule(value: string, start: Time): RecurrenceRule | null {
  const parts = new Map<string, string>();
  for (const part of value.split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0) parts.set(part.slice(0, eq).trim().toUpperCase(), part.slice(eq + 1).trim());
  }
  const freq = parts.get("FREQ")?.toUpperCase();
  if (!freq || !FREQUENCY.test(freq)) return null;
  const rule: RecurrenceRule = { "@type": "RecurrenceRule", frequency: freq.toLowerCase() };

  const interval = Number(parts.get("INTERVAL"));
  if (Number.isInteger(interval) && interval > 1) rule.interval = interval;
  const count = Number(parts.get("COUNT"));
  if (Number.isInteger(count) && count > 0) rule.count = count;
  const until = parts.get("UNTIL");
  const end = until ? readUntil(until, start) : undefined;
  if (end && !rule.count) rule.until = end;
  const wkst = parts.get("WKST")?.toLowerCase();
  if (wkst && wkst !== "mo") rule.firstDayOfWeek = wkst;

  const byDay = (parts.get("BYDAY") ?? "").split(",").flatMap((d) => {
    const m = /^([+-]?\d{1,2})?(MO|TU|WE|TH|FR|SA|SU)$/.exec(d.trim().toUpperCase());
    if (!m) return [];
    const day = { "@type": "NDay", day: m[2]!.toLowerCase() };
    return [m[1] ? { ...day, nthOfPeriod: Number(m[1]) } : day];
  });
  if (byDay.length > 0) rule.byDay = byDay;
  const byMonth = parts
    .get("BYMONTH")
    ?.split(",")
    .filter((m) => /^\d{1,2}L?$/.test(m));
  if (byMonth?.length) rule.byMonth = byMonth;
  for (const [name, key] of Object.entries(NUMBER_LISTS)) {
    const list = parts.get(name)?.split(",").map(Number).filter(Number.isInteger);
    if (list?.length) rule[key] = list;
  }
  return rule;
}
