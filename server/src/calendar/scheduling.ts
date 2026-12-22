import { isObject, sameJson, type Json } from "./json";
import { isExcluded, occurrence } from "./occurrence";
import {
  findParticipant,
  guests,
  isOrigin,
  organizerAddress,
  participantAddress,
  participantEntries,
} from "./participants";
import type { JSEvent, Participant, SchedulingMessage } from "./types";

/**
 * Who has to hear about a change (draft-ietf-jmap-calendars §5.9.2, iTIP RFC 5546). Works on
 * the stored event before and after the change, so every way of writing it is covered.
 */

/** Set by each person for themselves, or bookkeeping: changing them concerns nobody else. */
const PER_USER = new Set([
  "alerts",
  "color",
  "created",
  "freeBusyStatus",
  "keywords",
  "prodId",
  "sequence",
  "updated",
  "useDefaultAlerts",
  "version",
]);

/** What a guest decides (their answer) or the server tracks, as opposed to who is invited. */
const ANSWER = new Set([
  "@type",
  "expectReply",
  "participationComment",
  "participationStatus",
  "scheduleForceSend",
  "scheduleSequence",
  "scheduleStatus",
  "scheduleUpdated",
]);

/** Guest list by address without anyone's answer: ids do not matter to other people. */
function guestList(participants: unknown): Json {
  const out: Json = {};
  if (!isObject(participants)) return out;
  for (const [id, p] of Object.entries(participants as Record<string, Participant>)) {
    const who = participantAddress(p) ?? id;
    out[who] = Object.fromEntries(
      Object.entries(p).filter(([k]) => !ANSWER.has(k) && k !== "email" && k !== "calendarAddress"),
    );
  }
  return out;
}

/** The part of an event everyone shares. */
function shared(event: JSEvent): Json {
  const out: Json = {};
  for (const [k, v] of Object.entries(event)) {
    if (PER_USER.has(k) || k === "recurrenceOverrides") continue;
    if (v === "" || v === false) continue; // the webmail writes these for "not set"
    out[k] = k === "participants" ? guestList(v) : v;
  }
  return out;
}

function changedDates(before: JSEvent, after: JSEvent): string[] {
  const a = before.recurrenceOverrides ?? {};
  const b = after.recurrenceOverrides ?? {};
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(
    (id) => !sameJson(a[id], b[id]),
  );
}

/** Dates whose shared part changed, split into removed ones and edited ones. */
function sharedDateChanges(before: JSEvent, after: JSEvent) {
  const removed: string[] = [];
  const edited: string[] = [];
  for (const id of changedDates(before, after)) {
    const was = isExcluded(before.recurrenceOverrides?.[id]);
    const is = isExcluded(after.recurrenceOverrides?.[id]);
    if (is) removed.push(id);
    else if (was || !sameJson(shared(occurrence(before, id)), shared(occurrence(after, id)))) {
      edited.push(id);
    }
  }
  return { removed, edited };
}

/** True when guests should see a difference: raises `sequence` on the user's own events. */
export function isSharedChange(before: JSEvent, after: JSEvent): boolean {
  if (!sameJson(shared(before), shared(after))) return true;
  const { removed, edited } = sharedDateChanges(before, after);
  return removed.length > 0 || edited.length > 0;
}

/**
 * Guests may change only their own things on an event someone else organizes: reminders,
 * colour, their answer, and removing it (or one date) from their calendar.
 */
export function isAllowedForGuest(
  before: JSEvent,
  after: JSEvent,
  own: ReadonlySet<string>,
): boolean {
  const same = (a: JSEvent, b: JSEvent) => {
    if (!sameJson(shared(a), shared(b))) {
      // An imported invitation can lack its guest list; the webmail fills it in when answering.
      const { participants: _p, ...rest } = shared(b);
      if (a.participants || !sameJson(shared(a), rest)) return false;
    }
    return Object.values(a.participants ?? {}).every((p) => {
      const address = participantAddress(p);
      if (!address || own.has(address)) return true;
      const now = findParticipant(b, (x) => x === address)?.participant;
      return now?.participationStatus === p.participationStatus;
    });
  };
  if (!same(before, after)) return false;
  return changedDates(before, after).every(
    (id) =>
      isExcluded(after.recurrenceOverrides?.[id]) ||
      (!isExcluded(before.recurrenceOverrides?.[id]) &&
        same(occurrence(before, id), occurrence(after, id))),
  );
}

type People = SchedulingMessage["to"];
type Guests = ReadonlyMap<string, Participant>;
const people = (list: Iterable<[string, Participant]>): People =>
  Array.from(list, ([email, p]) => ({ email, name: p.name?.trim() || null }));

function ownerName(event: JSEvent, address: string): string | null {
  const p = findParticipant(event, (a) => a === address)?.participant;
  return p?.name?.trim() || null;
}

const without = (a: Guests, b: Guests): Guests =>
  new Map([...a].filter(([address]) => !b.has(address)));

function organizerMessages(
  key: string,
  before: JSEvent | null,
  after: JSEvent | null,
  own: ReadonlySet<string>,
): SchedulingMessage[] {
  const current = (after ?? before)!;
  const organizer = organizerAddress(current) ?? (before && organizerAddress(before));
  if (!organizer) return [];
  const from = { name: ownerName(before ?? current, organizer), email: organizer };
  const sequence = after ? (after.sequence ?? 0) : (before!.sequence ?? 0) + 1;
  const out: SchedulingMessage[] = [];
  const outside = (list: Guests): Guests => new Map([...list].filter(([a]) => !own.has(a)));

  const request = (event: JSEvent, to: Guests, recurrenceIds: string[] | null) => {
    const list = people(outside(to));
    if (list.length === 0) return;
    out.push({
      key,
      kind: "request",
      isUpdate: before !== null,
      from,
      to: list,
      event,
      recurrenceIds,
    });
  };
  /** A cancellation names the organizer and only the people it is for. */
  const cancel = (event: JSEvent, to: Guests, recurrenceIds: string[] | null) => {
    const list = outside(to);
    if (list.size === 0) return;
    const owner = participantEntries(event).filter(([, p]) => participantAddress(p) === organizer);
    const about = {
      ...event,
      sequence,
      organizerCalendarAddress: `mailto:${organizer}`,
      participants: Object.fromEntries([
        ...owner,
        ...[...list.values()].map((p, i) => [`g${i}`, p] as const),
      ]),
    };
    // The rest of the series does not matter to someone who is out.
    if (!recurrenceIds) delete about.recurrenceOverrides;
    out.push({
      key,
      kind: "cancel",
      isUpdate: true,
      from,
      to: people(list),
      event: about,
      recurrenceIds,
    });
  };

  if (!after) {
    // A cancelled event was announced as such already.
    if (before!.status !== "cancelled") cancel(before!, guests(before!), null);
    return out;
  }
  if (!before) {
    request(after, guests(after), null);
    return out;
  }
  if (after.status === "cancelled") {
    if (before.status !== "cancelled") cancel(after, guests(before), null);
    return out;
  }

  const now = guests(after);
  cancel(before, without(guests(before), now), null);
  if (!sameJson(shared(before), shared(after))) {
    request(after, now, null); // carries every date, so single dates need no mail of their own
    return out;
  }
  const { removed, edited } = sharedDateChanges(before, after);
  for (const id of removed) cancel(occurrence(before, id), guests(occurrence(before, id)), [id]);
  for (const id of edited) {
    const then = guests(occurrence(before, id));
    const invited = guests(occurrence(after, id));
    request(after, invited, [id]);
    cancel(occurrence(before, id), without(then, invited), [id]);
  }
  return out;
}

const DECLINED = "declined";
const PENDING = "needs-action";

function guestMessages(
  key: string,
  before: JSEvent | null,
  after: JSEvent | null,
  own: ReadonlySet<string>,
): SchedulingMessage[] {
  const event = (after ?? before)!;
  const organizer = organizerAddress(event)!;
  const mine = (e: JSEvent | null) => (e ? findParticipant(e, (a) => own.has(a)) : null);
  const answer = (e: JSEvent | null) => mine(e)?.participant.participationStatus ?? PENDING;
  const reply = (e: JSEvent, recurrenceIds: string[] | null): SchedulingMessage[] => {
    const me = mine(e);
    if (!me) return [];
    return [
      {
        key,
        kind: "reply",
        isUpdate: false,
        from: { name: me.participant.name?.trim() || null, email: me.address },
        to: [{ name: ownerName(event, organizer), email: organizer }],
        event: e,
        recurrenceIds,
      },
    ];
  };
  const declined = (e: JSEvent): JSEvent => {
    const me = mine(e);
    if (!me) return e;
    const participants = {
      ...e.participants,
      [me.id]: { ...me.participant, participationStatus: DECLINED },
    };
    return { ...e, participants };
  };

  if (!after) {
    const was = answer(before);
    const silent = was === PENDING || was === DECLINED || before!.status === "cancelled";
    return silent ? [] : reply(declined(before!), null);
  }
  const out: SchedulingMessage[] = [];
  if (answer(after) !== PENDING && answer(after) !== answer(before))
    out.push(...reply(after, null));
  if (!before) return out;
  for (const id of changedDates(before, after)) {
    if (isExcluded(before.recurrenceOverrides?.[id])) continue;
    const then = occurrence(before, id);
    if (isExcluded(after.recurrenceOverrides?.[id])) {
      const was = answer(then);
      if (was === PENDING || was === DECLINED || then.status === "cancelled") continue;
      out.push(...reply(declined(then), [id]));
      continue;
    }
    const date = occurrence(after, id);
    // An answer to the whole series already covers dates that say the same.
    if (answer(date) === PENDING || answer(date) === answer(then)) continue;
    if (answer(after) !== answer(before) && answer(date) === answer(after)) continue;
    out.push(...reply(date, [id]));
  }
  return out;
}

/** The messages for one created (`before` null), changed, or deleted (`after` null) event. */
export function schedulingMessages(
  key: string,
  before: JSEvent | null,
  after: JSEvent | null,
  own: ReadonlySet<string>,
): SchedulingMessage[] {
  const event = (after ?? before)!;
  if (event["@type"] === "Task") return [];
  // Either version naming someone else as organizer makes this account a guest: an imported
  // invitation can lack the organizer until the webmail answers it.
  const guest = [before, after].some((e) => e && !isOrigin(e, own));
  return guest
    ? guestMessages(key, before, after, own)
    : organizerMessages(key, before, after, own);
}
