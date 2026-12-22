import { instants } from "./bounds";
import { overrideFor } from "./ical/read";
import { sameJson, type Json } from "./json";
import { isExcluded, occurrence } from "./occurrence";
import { findParticipant, participantAddress } from "./participants";
import { localMs, localToUtc, utcToLocal } from "./tz";
import type { JSEvent, Override, Participant } from "./types";

/** How calendar mail changes a stored event. Pure: who may send what is decided by the caller. */

/** The user's own choices on an event someone else organizes. */
const MINE = ["alerts", "color", "freeBusyStatus", "keywords", "useDefaultAlerts"];

/** True when the change asks everyone again: when it happens, or how it repeats. */
export function isNewTime(before: JSEvent, after: JSEvent): boolean {
  return (
    !sameJson(instants(before), instants(after)) ||
    (before.showWithoutTime ?? false) !== (after.showWithoutTime ?? false) ||
    !sameJson(before.recurrenceRule, after.recurrenceRule)
  );
}

/** The organizer's guest list under the ids the stored event already uses. */
function mergePeople(
  before: Record<string, Participant> | undefined,
  after: Record<string, Participant> | undefined,
): Record<string, Participant> {
  const ids = new Map<string, string>();
  for (const [id, p] of Object.entries(before ?? {})) {
    const address = participantAddress(p);
    if (address && !ids.has(address)) ids.set(address, id);
  }
  const out: Record<string, Participant> = {};
  let n = 0;
  for (const p of Object.values(after ?? {})) {
    let id = ids.get(participantAddress(p) ?? "");
    while (id === undefined || id in out) {
      const candidate = `p${n++}`;
      id = before && candidate in before ? undefined : candidate;
    }
    out[id] = p;
  }
  return out;
}

/** The organizer's version with the user's own things from `before` put back. */
function keepMine(before: JSEvent, incoming: JSEvent, own: ReadonlySet<string>): JSEvent {
  const after: JSEvent = {
    ...incoming,
    participants: mergePeople(before.participants, incoming.participants),
  };
  for (const k of MINE) {
    if (before[k] === undefined) delete after[k];
    else after[k] = before[k];
  }
  if (!isNewTime(before, after)) {
    const mine = findParticipant(before, (a) => own.has(a));
    const me = mine && after.participants?.[mine.id];
    if (me && mine.participant.participationStatus) {
      after.participants![mine.id] = {
        ...me,
        participationStatus: mine.participant.participationStatus,
      };
    }
  }
  if (Object.keys(after.participants!).length === 0) delete after.participants;
  return after;
}

/** REQUEST for a stored series or single event. */
export function mergeEvent(before: JSEvent, incoming: JSEvent, own: ReadonlySet<string>): JSEvent {
  const after = keepMine(before, incoming, own);
  after.created = before.created ?? incoming.created;
  if (after.created === undefined) delete after.created;
  // Dates the user removed and dates changed by an earlier mail stay, unless all dates moved.
  if (before.recurrenceOverrides && after.recurrenceRule && !isNewTime(before, after)) {
    const overrides: Record<string, Override> = { ...before.recurrenceOverrides };
    for (const [id, o] of Object.entries(after.recurrenceOverrides ?? {})) {
      if (!isExcluded(overrides[id])) overrides[id] = o;
    }
    after.recurrenceOverrides = overrides;
  }
  return after;
}

/** The override key for a date named by a mail, whose zone may differ from the series'. */
export function dateOf(series: JSEvent, single: JSEvent): string {
  const id = single.recurrenceId!;
  const zone = single.recurrenceIdTimeZone ?? null;
  if (!zone || !series.timeZone || zone === series.timeZone) return id;
  return utcToLocal(localToUtc(id, zone), series.timeZone);
}

/** REQUEST for one date of a stored series. Null when the user removed that date. */
export function mergeDate(
  series: JSEvent,
  incoming: JSEvent,
  own: ReadonlySet<string>,
): JSEvent | null {
  const id = dateOf(series, incoming);
  if (isExcluded(series.recurrenceOverrides?.[id])) return null;
  const {
    recurrenceId: _r,
    recurrenceIdTimeZone: _z,
    ...date
  } = keepMine(occurrence(series, id), incoming, own);
  const patch: Json = overrideFor(series, date as JSEvent, id);
  return { ...series, recurrenceOverrides: { ...series.recurrenceOverrides, [id]: patch } };
}

/** CANCEL of the event, or of one date when `id` is given. */
export function cancelled(event: JSEvent, id: string | null, sequence: number): JSEvent | null {
  if (id === null) return { ...event, status: "cancelled", sequence };
  const old = event.recurrenceOverrides?.[id];
  if (isExcluded(old)) return null;
  return {
    ...event,
    recurrenceOverrides: {
      ...event.recurrenceOverrides,
      [id]: { ...old, status: "cancelled", sequence },
    },
  };
}

/**
 * Whether `id` can be a date of the series, without expanding it: enough to keep a guest from
 * adding dates by "answering" ones that do not exist.
 */
export function mayBeDate(series: JSEvent, id: string): boolean {
  if (series.recurrenceOverrides?.[id]) return !isExcluded(series.recurrenceOverrides[id]);
  const { start, recurrenceRule: rule } = series;
  if (!rule || !start || id < start || (rule.until && id > rule.until)) return false;
  if (!rule.byHour && !rule.byMinute && !rule.bySecond && id.slice(11) !== start.slice(11)) {
    return false;
  }
  const days = Math.round(
    (localMs(id.slice(0, 10) + "T00:00:00") - localMs(start.slice(0, 10) + "T00:00:00")) /
      86_400_000,
  );
  if (rule.frequency === "daily") return days % (rule.interval ?? 1) === 0;
  if (rule.frequency === "weekly" && !rule.byDay) return days % (7 * (rule.interval ?? 1)) === 0;
  if (rule.byDay) {
    const day = ["su", "mo", "tu", "we", "th", "fr", "sa"][new Date(localMs(id)).getUTCDay()];
    return rule.byDay.some((d) => d.day === day);
  }
  return rule.frequency !== "yearly" ||
    rule.byMonth ||
    rule.byMonthDay ||
    rule.byYearDay ||
    rule.byWeekNo
    ? true
    : id.slice(5, 10) === start.slice(5, 10);
}

/** REPLY: records one guest's answer, for the event or one date of it. */
export function answered(
  event: JSEvent,
  guestId: string,
  answer: { status: string; comment: string | undefined },
  id: string | null,
): JSEvent {
  const set = (p: Participant): Participant => {
    const { participationComment: _c, ...rest } = p;
    return {
      ...rest,
      participationStatus: answer.status,
      ...(answer.comment ? { participationComment: answer.comment } : {}),
    };
  };
  if (id === null) {
    const participants = { ...event.participants, [guestId]: set(event.participants![guestId]!) };
    return { ...event, participants };
  }
  // The whole guest list of that date: the webmail reads and writes it in that form.
  const date = occurrence(event, id);
  const participants = { ...date.participants, [guestId]: set(date.participants![guestId]!) };
  const old = Object.fromEntries(
    Object.entries(event.recurrenceOverrides?.[id] ?? {}).filter(
      ([k]) => !k.startsWith("participants/"),
    ),
  );
  return {
    ...event,
    recurrenceOverrides: { ...event.recurrenceOverrides, [id]: { ...old, participants } },
  };
}
