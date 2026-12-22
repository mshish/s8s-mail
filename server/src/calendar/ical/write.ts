import { parseDuration } from "../duration";
import { isExcluded, occurrence } from "../occurrence";
import { guests, organizerAddress, participantAddress, participantEntries } from "../participants";
import { localMs, localToUtc, msToLocal, utcString, utcToLocal } from "../tz";
import type { JSEvent, Participant, RecurrenceRule } from "../types";
import { escapeText, ICalWriter } from "./syntax";
import { vtimezone } from "./zones";

/** JSCalendar events to an iCalendar text for mail (iTIP, RFC 5546). */

export type WriteOptions = {
  method: "REQUEST" | "CANCEL" | "REPLY";
  /** DTSTAMP */
  now: number;
  /** Write only these dates of the series. */
  recurrenceIds: string[] | null;
  /** REPLY: the one person who answers. */
  attendee?: string;
};

const PRODID = "-//s8s-mail//Calendar//EN";
const DAY = 86_400_000;

const basic = (local: string) => local.replace(/[-:]/g, "");
const basicUtc = (ms: number) => basic(utcString(ms));

function writeTime(w: ICalWriter, name: string, local: string, event: JSEvent): void {
  if (event.showWithoutTime) {
    w.add(name, basic(local.slice(0, 10)), { VALUE: "DATE" });
  } else if (event.timeZone === "Etc/UTC" || event.timeZone === "UTC") {
    w.add(name, `${basic(local)}Z`);
  } else {
    w.add(name, basic(local), { TZID: event.timeZone });
  }
}

/** Outlook wants DTEND rather than DURATION. */
function writeEnd(w: ICalWriter, event: JSEvent): void {
  const d = parseDuration(event.duration) ?? { days: event.showWithoutTime ? 1 : 0, seconds: 0 };
  if (event.showWithoutTime) {
    const days = Math.max(1, d.days + Math.ceil(d.seconds / 86_400));
    writeTime(w, "DTEND", msToLocal(localMs(event.start!) + days * DAY), event);
    return;
  }
  const shifted = msToLocal(localMs(event.start!) + d.days * DAY);
  if (!event.timeZone) {
    writeTime(w, "DTEND", msToLocal(localMs(shifted) + d.seconds * 1000), event);
    return;
  }
  const end = localToUtc(shifted, event.timeZone) + d.seconds * 1000;
  writeTime(w, "DTEND", utcToLocal(end, event.timeZone), event);
}

function writeRule(rule: RecurrenceRule, event: JSEvent): string {
  const parts = [`FREQ=${rule.frequency.toUpperCase()}`];
  const list = (name: string, values: readonly (string | number)[] | undefined) => {
    if (values?.length) parts.push(`${name}=${values.join(",")}`);
  };
  if (rule.interval && rule.interval > 1) parts.push(`INTERVAL=${rule.interval}`);
  if (rule.count) parts.push(`COUNT=${rule.count}`);
  else if (rule.until) {
    // Same type as DTSTART: a date for all-day events, UTC when there is a zone.
    parts.push(
      `UNTIL=${
        event.showWithoutTime
          ? basic(rule.until.slice(0, 10))
          : event.timeZone
            ? basicUtc(localToUtc(rule.until, event.timeZone))
            : basic(rule.until)
      }`,
    );
  }
  list(
    "BYDAY",
    rule.byDay?.map((d) => `${d.nthOfPeriod ?? ""}${d.day.toUpperCase()}`),
  );
  list("BYMONTH", rule.byMonth);
  list("BYMONTHDAY", rule.byMonthDay);
  list("BYYEARDAY", rule.byYearDay);
  list("BYWEEKNO", rule.byWeekNo);
  list("BYHOUR", rule.byHour);
  list("BYMINUTE", rule.byMinute);
  list("BYSECOND", rule.bySecond);
  list("BYSETPOS", rule.bySetPosition);
  if (rule.firstDayOfWeek && rule.firstDayOfWeek !== "mo") {
    parts.push(`WKST=${rule.firstDayOfWeek.toUpperCase()}`);
  }
  return parts.join(";");
}

const CUTYPE: Record<string, string> = { group: "GROUP", resource: "RESOURCE", location: "ROOM" };

function writeAttendee(w: ICalWriter, address: string, p: Participant, reply: boolean): void {
  const role = p.roles?.chair
    ? "CHAIR"
    : p.roles?.optional
      ? "OPT-PARTICIPANT"
      : p.roles?.informational
        ? "NON-PARTICIPANT"
        : "REQ-PARTICIPANT";
  w.add("ATTENDEE", `mailto:${address}`, {
    CUTYPE: CUTYPE[p.kind ?? ""] ?? "INDIVIDUAL",
    ROLE: role,
    PARTSTAT: (p.participationStatus ?? "needs-action").toUpperCase(),
    RSVP: !reply && p.expectReply !== false ? "TRUE" : null,
    CN: p.name || address,
  });
}

function writePeople(w: ICalWriter, event: JSEvent, o: WriteOptions): void {
  const organizer = organizerAddress(event);
  if (organizer) {
    const name = participantEntries(event).find(([, p]) => participantAddress(p) === organizer);
    w.add("ORGANIZER", `mailto:${organizer}`, { CN: name?.[1].name || null });
  }
  if (o.method === "REPLY") {
    const me = participantEntries(event).find(([, p]) => participantAddress(p) === o.attendee);
    if (me && o.attendee) {
      writeAttendee(w, o.attendee, me[1], true);
      w.text("COMMENT", me[1].participationComment);
    }
    return;
  }
  for (const [address, p] of guests(event)) writeAttendee(w, address, p, false);
}

/** The first value of a JSCalendar map (locations, virtualLocations). */
function firstOf(map: unknown): Record<string, unknown> | undefined {
  return map && typeof map === "object"
    ? (Object.values(map)[0] as Record<string, unknown> | undefined)
    : undefined;
}

/** Name of the place, or the meeting link when there is none. */
export function placeOf(event: JSEvent): string {
  const name = firstOf(event.locations)?.name;
  if (typeof name === "string" && name) return name;
  const uri = firstOf(event.virtualLocations)?.uri;
  return typeof uri === "string" ? uri : "";
}

function writeEvent(w: ICalWriter, event: JSEvent, series: JSEvent, o: WriteOptions): void {
  w.add("BEGIN", "VEVENT");
  w.add("UID", escapeText(event.uid));
  w.add("DTSTAMP", basicUtc(o.now));
  if (event.recurrenceId) writeTime(w, "RECURRENCE-ID", event.recurrenceId, series);
  writeTime(w, "DTSTART", event.start!, event);
  writeEnd(w, event);
  w.add("SEQUENCE", String(event.sequence ?? 0));
  w.text("SUMMARY", event.title || "(No title)");
  if (o.method !== "REPLY") {
    w.text("DESCRIPTION", event.description);
    w.text("LOCATION", placeOf(event));
    const uri = firstOf(event.virtualLocations)?.uri;
    if (typeof uri === "string") w.add("CONFERENCE", uri, { VALUE: "URI" });
    const status = o.method === "CANCEL" ? "cancelled" : (event.status ?? "confirmed");
    w.add("STATUS", status.toUpperCase());
    w.add("TRANSP", event.freeBusyStatus === "free" ? "TRANSPARENT" : "OPAQUE");
    if (event.privacy === "private") w.add("CLASS", "PRIVATE");
    if (event.privacy === "secret") w.add("CLASS", "CONFIDENTIAL");
  }
  writePeople(w, event, o);
  if (event.recurrenceRule) w.add("RRULE", writeRule(event.recurrenceRule, event));
  for (const [id, override] of Object.entries(event.recurrenceOverrides ?? {})) {
    if (isExcluded(override)) writeTime(w, "EXDATE", id, event);
    // An override without changes only exists to add a date.
    else if (Object.keys(override).length === 0) writeTime(w, "RDATE", id, event);
  }
  w.add("END", "VEVENT");
}

export function writeICal(event: JSEvent, o: WriteOptions): string {
  const dates = o.recurrenceIds?.map((id) =>
    event.recurrenceId === id ? event : occurrence(event, id),
  );
  const all = dates ?? [
    event,
    // A reply or cancellation of the whole series says it once.
    ...(o.method === "REQUEST"
      ? Object.entries(event.recurrenceOverrides ?? {})
          .filter(([, v]) => !isExcluded(v) && Object.keys(v).length > 0)
          .map(([id]) => occurrence(event, id))
      : []),
  ];
  const w = new ICalWriter();
  w.add("BEGIN", "VCALENDAR");
  w.add("PRODID", PRODID);
  w.add("VERSION", "2.0");
  w.add("CALSCALE", "GREGORIAN");
  w.add("METHOD", o.method);
  const zones = new Map<string, string>();
  for (const e of [event, ...all]) {
    if (!e.timeZone || e.showWithoutTime || /^(Etc\/)?UTC$/.test(e.timeZone)) continue;
    const first = zones.get(e.timeZone);
    if (!first || e.start! < first) zones.set(e.timeZone, e.start!);
  }
  let text = w.toString();
  for (const [zone, first] of zones) text += `${vtimezone(zone, first).join("\r\n")}\r\n`;
  const body = new ICalWriter();
  for (const e of all) writeEvent(body, e, event, o);
  body.add("END", "VCALENDAR");
  text += body.toString();
  return text;
}
