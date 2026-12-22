import { parseDuration } from "./duration";
import { isObject, sameJson, withoutNulls, type Json } from "./json";
import { isExcluded } from "./occurrence";
import { mailAddress, participantAddress } from "./participants";
import { isZone, LOCAL_DATE_TIME, windowsZone } from "./tz";
import type { JSEvent, Override, Participant, RecurrenceRule } from "./types";

/** Largest stored event, as JSON text. A Durable Object row holds 2 MB, the CPU budget less. */
export const MAX_EVENT_CHARS = 100_000;
export const MAX_PARTICIPANTS = 50;

export class InvalidEvent extends Error {
  constructor(
    readonly properties: string[],
    message: string,
    readonly type: string = "invalidProperties",
  ) {
    super(message);
    this.name = "InvalidEvent";
  }
}

/** Set by the server or stored in columns: never part of the stored JSON. */
const NOT_STORED = [
  "id",
  "baseEventId",
  "calendarIds",
  "isDraft",
  "isOrigin",
  "utcStart",
  "utcEnd",
  "iCalendar",
  "replyTo",
  "recurrenceRules",
  "excludedRecurrenceRules",
];

const FREQUENCIES = new Set([
  "yearly",
  "monthly",
  "weekly",
  "daily",
  "hourly",
  "minutely",
  "secondly",
]);

/** An IANA zone for what a client or an older calendar wrote, or throws. */
function zone(value: unknown, property: string): string {
  if (typeof value === "string") {
    if (isZone(value)) return value;
    const mapped = windowsZone(value);
    if (mapped) return mapped;
  }
  throw new InvalidEvent([property], `Unknown time zone "${String(value).slice(0, 60)}"`);
}

function checkTimes(event: Json, prefix = ""): void {
  if (event.start !== undefined && !LOCAL_DATE_TIME.test(String(event.start))) {
    throw new InvalidEvent([`${prefix}start`], "start must be a LocalDateTime");
  }
  if (event.duration !== undefined) {
    const d = parseDuration(event.duration);
    if (!d || d.days < 0 || d.seconds < 0) {
      throw new InvalidEvent([`${prefix}duration`], "duration must be a positive Duration");
    }
  }
  if (event.timeZone !== undefined) event.timeZone = zone(event.timeZone, `${prefix}timeZone`);
}

/** RFC 8984 clients send a list of rules; JSCalendar 2.0 has one. */
function recurrenceRule(event: Json): RecurrenceRule | undefined {
  let rule: unknown = event.recurrenceRule;
  if (rule === undefined && Array.isArray(event.recurrenceRules)) {
    if (event.recurrenceRules.length > 1) {
      throw new InvalidEvent(["recurrenceRules"], "Only one recurrence rule is supported");
    }
    rule = event.recurrenceRules[0];
  }
  if (Array.isArray(rule)) rule = rule[0];
  if (rule === undefined) return undefined;
  if (!isObject(rule) || !FREQUENCIES.has(String(rule.frequency))) {
    throw new InvalidEvent(["recurrenceRule"], "recurrenceRule needs a known frequency");
  }
  for (const k of ["interval", "count"]) {
    if (rule[k] !== undefined && !(Number.isInteger(rule[k]) && Number(rule[k]) > 0)) {
      throw new InvalidEvent(["recurrenceRule"], `recurrenceRule.${k} must be a positive integer`);
    }
  }
  if (rule.until !== undefined && !LOCAL_DATE_TIME.test(String(rule.until))) {
    throw new InvalidEvent(["recurrenceRule"], "recurrenceRule.until must be a LocalDateTime");
  }
  return { ...rule, "@type": "RecurrenceRule" } as RecurrenceRule;
}

export function normalizeParticipants(value: unknown): Record<string, Participant> | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new InvalidEvent(["participants"], "participants must be a map");
  const entries = Object.entries(value);
  if (entries.length === 0) return undefined;
  if (entries.length > MAX_PARTICIPANTS + 1) {
    throw new InvalidEvent(["participants"], `At most ${MAX_PARTICIPANTS} guests`);
  }
  const out: Record<string, Participant> = {};
  for (const [id, raw] of entries) {
    if (!isObject(raw)) throw new InvalidEvent(["participants"], "A participant must be an object");
    const { sendTo, ...p } = raw as Participant & { sendTo?: { imip?: unknown } };
    const address = participantAddress(p) ?? mailAddress(sendTo?.imip);
    if (address) {
      p.calendarAddress ??= `mailto:${address}`;
      p.email ??= address;
    }
    out[id] = { ...p, "@type": "Participant" };
  }
  return out;
}

/** JSON Pointer starts that a recurrence override may not touch (jscalendarbis §3.3.5). */
const NOT_IN_OVERRIDE = new Set([
  "@type",
  "calendarIds",
  "created",
  "excludedRecurrenceRule",
  "id",
  "isDraft",
  "method",
  "organizerCalendarAddress",
  "privacy",
  "prodId",
  "recurrenceId",
  "recurrenceIdTimeZone",
  "recurrenceOverrides",
  "recurrenceRule",
  "replyTo",
  "uid",
  "updated",
  "useDefaultAlerts",
  "utcEnd",
  "utcStart",
  "version",
]);

/**
 * An override reduced to what differs from the series. Bulwark copies the whole event into a
 * new override; keeping that would freeze the date's title and place, so later changes of the
 * series would not reach it.
 */
export function normalizeOverride(
  series: JSEvent,
  recurrenceId: string,
  raw: Override,
  previous: Override | undefined,
): Override {
  if (raw.excluded === true) return { excluded: true };
  const patch: Override = {};
  for (const [pointer, value] of Object.entries(raw)) {
    const first = pointer.split("/", 1)[0]!;
    if (NOT_IN_OVERRIDE.has(first) || first === "excluded") continue;
    if (pointer !== first) {
      patch[pointer] = value; // a deeper pointer already is a minimal change
      continue;
    }
    // The client echoes the series' sequence; only the organizer's mail sets one per date.
    if (first === "sequence") {
      if (previous?.sequence !== undefined) patch.sequence = previous.sequence;
      continue;
    }
    const clean = value === null ? null : withoutNulls(value);
    if (clean === null || clean === "" || clean === false) {
      if (!series[first]) continue; // both mean "not set"
    } else if (sameJson(clean, series[first])) continue;
    patch[first] = clean;
  }
  if (isObject(patch.participants)) {
    patch.participants = reconcileParticipants(
      series.participants,
      normalizeParticipants(patch.participants),
    );
    if (sameJson(patch.participants, series.participants)) delete patch.participants;
  }
  checkTimes(patch, `recurrenceOverrides/${recurrenceId}/`);
  if (patch.start === recurrenceId && patch.timeZone === undefined) delete patch.start;
  return patch;
}

/**
 * Keeps participant ids, names and answers when a client rebuilds the whole map: Bulwark gives
 * everyone a new id and "needs-action" each time the organizer saves an event.
 */
export function reconcileParticipants(
  before: Record<string, Participant> | undefined,
  after: Record<string, Participant> | undefined,
): Record<string, Participant> | undefined {
  if (!before || !after) return after;
  const known = new Map<string, [string, Participant]>();
  for (const [id, p] of Object.entries(before)) {
    const address = participantAddress(p);
    if (address && !known.has(address)) known.set(address, [id, p]);
  }
  const out: Record<string, Participant> = {};
  for (const [id, p] of Object.entries(after)) {
    const address = participantAddress(p);
    const old = address && !(id in before) ? known.get(address) : undefined;
    if (!old) {
      out[id] = p;
      continue;
    }
    const answered = (p.participationStatus ?? "needs-action") !== "needs-action";
    out[old[0]] = {
      ...old[1],
      ...p,
      ...(answered ? {} : { participationStatus: old[1].participationStatus ?? "needs-action" }),
    };
  }
  return out;
}

/**
 * Checks an event and brings it into the stored form. Throws `InvalidEvent`. `previous` is the
 * stored version when this is an update.
 */
export function normalizeEvent(raw: Json, previous?: JSEvent): JSEvent {
  const overridesIn = raw.recurrenceOverrides;
  const event = withoutNulls({ ...raw, recurrenceOverrides: undefined }) as JSEvent;
  if (raw.method !== undefined && raw.method !== null) {
    throw new InvalidEvent(["method"], "method cannot be set");
  }
  const type = event["@type"] ?? "Event";
  if (type !== "Event" && type !== "Task") {
    throw new InvalidEvent(["@type"], "Only Event and Task objects are supported");
  }
  event["@type"] = type;
  event.version = "2.0";
  if (typeof event.uid !== "string" || event.uid.length === 0 || event.uid.length > 1024) {
    throw new InvalidEvent(["uid"], "uid must be a string of 1 to 1024 characters");
  }
  if (type === "Event" && event.start === undefined) {
    throw new InvalidEvent(["start"], "start is required");
  }
  checkTimes(event);
  if (event.due !== undefined && !LOCAL_DATE_TIME.test(String(event.due))) {
    throw new InvalidEvent(["due"], "due must be a LocalDateTime");
  }
  if (event.recurrenceId !== undefined && !LOCAL_DATE_TIME.test(event.recurrenceId)) {
    throw new InvalidEvent(["recurrenceId"], "recurrenceId must be a LocalDateTime");
  }

  const rule = recurrenceRule(event);
  if (rule) event.recurrenceRule = rule;
  else delete event.recurrenceRule;

  const replyTo = event.replyTo as { imip?: unknown } | undefined;
  const organizer = mailAddress(event.organizerCalendarAddress) ?? mailAddress(replyTo?.imip);
  if (organizer) event.organizerCalendarAddress ??= `mailto:${organizer}`;
  else delete event.organizerCalendarAddress;

  const participants = reconcileParticipants(
    previous?.participants,
    normalizeParticipants(event.participants),
  );
  if (participants) event.participants = participants;
  else delete event.participants;
  for (const k of NOT_STORED) delete event[k];

  if (overridesIn !== undefined && overridesIn !== null) {
    if (!isObject(overridesIn)) {
      throw new InvalidEvent(["recurrenceOverrides"], "recurrenceOverrides must be a map");
    }
    const overrides: Record<string, Override> = {};
    for (const [id, value] of Object.entries(overridesIn)) {
      if (value === null) continue;
      if (!LOCAL_DATE_TIME.test(id) || !isObject(value)) {
        throw new InvalidEvent(["recurrenceOverrides"], `Invalid override "${id.slice(0, 40)}"`);
      }
      const old = previous?.recurrenceOverrides?.[id];
      overrides[id] = normalizeOverride(
        event,
        id,
        value,
        old && !isExcluded(old) ? old : undefined,
      );
    }
    if (Object.keys(overrides).length > 0) event.recurrenceOverrides = overrides;
  }
  if (event.recurrenceId && (event.recurrenceRule || event.recurrenceOverrides)) {
    throw new InvalidEvent(["recurrenceId"], "One date of a series cannot repeat itself");
  }
  if (JSON.stringify(event).length > MAX_EVENT_CHARS) {
    throw new InvalidEvent([], `An event is limited to ${MAX_EVENT_CHARS} characters`, "tooLarge");
  }
  return event;
}
