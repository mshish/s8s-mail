import type { SenderAuth } from "../../calendar/auth-results";
import { instants } from "../../calendar/bounds";
import {
  answered,
  cancelled,
  dateOf,
  mayBeDate,
  mergeDate,
  mergeEvent,
} from "../../calendar/itip-merge";
import { isObject, sameJson } from "../../calendar/json";
import { InvalidEvent, MAX_EVENT_CHARS, normalizeEvent } from "../../calendar/normalize";
import { occurrence } from "../../calendar/occurrence";
import {
  findParticipant,
  organizerAddress,
  participantAddress,
  participantEntries,
} from "../../calendar/participants";
import type { JSEvent, ParsedCalendar } from "../../calendar/types";
import type { EventRow, NotificationRow } from "../calendar-types";
import type { StoreSql } from "../jmap-store/sql";
import { eventByUid } from "./events";
import { setEventCalendars, writeEvent } from "./event-write";
import { defaultCalendarId } from "./calendars";
import { newId } from "../blob";
import { addNotification } from "./notifications";
import { isNewer, recordSeen, seenVersion, type SeenVersion } from "./seen";

/** One delivered calendar mail, already parsed. */
export type CalendarMail = {
  /** The single From address, lowercased. */
  from: string;
  auth: SenderAuth;
  calendar: ParsedCalendar;
  /** The account's addresses. */
  own: ReadonlySet<string>;
  now: number;
};

const ANSWERS = new Set(["accepted", "declined", "tentative"]);
/** Guests can answer many dates one by one; the organizer's event must not grow without end. */
const MAX_ANSWERED_DATES = 200;

function save(
  sql: StoreSql,
  m: CalendarMail,
  row: EventRow,
  before: JSEvent,
  after: JSEvent,
  n: Pick<NotificationRow, "type" | "comment" | "changedByName">,
): boolean {
  if (sameJson(before, after)) return false;
  if (JSON.stringify(after).length > MAX_EVENT_CHARS) return false;
  writeEvent(sql, row.id, after, { isDraft: row.isDraft, isPending: row.isPending, now: m.now });
  if (row.isPending) return false; // nothing on the calendar changed
  addNotification(sql, {
    createdAt: m.now,
    type: n.type,
    eventId: row.id,
    changedByName: n.changedByName,
    changedByEmail: m.from,
    comment: n.comment,
    event: JSON.stringify(after),
  });
  return true;
}

const nameOf = (event: JSEvent, address: string) =>
  findParticipant(event, (a) => a === address)?.participant.name ?? null;

/** The stored event a mail is about: the same single date, else the series or single event. */
function find(
  sql: StoreSql,
  incoming: JSEvent,
): { row: EventRow; before: JSEvent; date: string | null } | null {
  if (incoming.recurrenceId) {
    const single = eventByUid(sql, incoming.uid, incoming.recurrenceId);
    if (single) return { row: single, before: JSON.parse(single.data) as JSEvent, date: null };
  }
  const row = eventByUid(sql, incoming.uid, "");
  if (!row) return null;
  const before = JSON.parse(row.data) as JSEvent;
  if (!incoming.recurrenceId) return { row, before, date: null };
  if (!before.recurrenceRule && !before.recurrenceOverrides) return null;
  return { row, before, date: dateOf(before, incoming) };
}

/** Oldest first out: invitations nobody ever answered. */
const MAX_PENDING = 300;

/**
 * Keeps a new invitation, out of sight, until the user answers it (`is_pending`). Without the
 * row the webmail would have to import the event first and then answer, and it does not send
 * the answer when the calendar was not opened before.
 */
function addPending(sql: StoreSql, m: CalendarMail, incoming: JSEvent): void {
  const organizer = organizerAddress(incoming);
  const invited = findParticipant(incoming, (a) => m.own.has(a));
  const calendarId = defaultCalendarId(sql);
  if (!organizer || m.own.has(organizer) || !invited || !calendarId) return;
  if (incoming.status === "cancelled") return;
  const id = newId("v");
  const { alerts: _a, ...event } = incoming; // reminders are the user's to set
  writeEvent(sql, id, event as JSEvent, { isDraft: false, isPending: true, now: m.now });
  setEventCalendars(sql, id, [calendarId]);
  sql.run(
    `DELETE FROM calendar_event WHERE id IN
       (SELECT id FROM calendar_event WHERE is_pending = 1
        ORDER BY updated_at DESC, rowid DESC LIMIT -1 OFFSET ?)`,
    MAX_PENDING,
  );
}

/** REQUEST or CANCEL: only the organizer of the stored event can change it. */
function fromOrganizer(
  sql: StoreSql,
  m: CalendarMail,
  incoming: JSEvent,
  cancel: boolean,
): boolean {
  if (organizerAddress(incoming) !== m.from || m.own.has(m.from)) return false;
  const key = incoming.recurrenceId ?? "";
  const seen = seenVersion(sql, incoming.uid, key, m.from);
  const first = seen ?? seenVersion(sql, incoming.uid, "", m.from);
  const version: SeenVersion = {
    sequence: incoming.sequence ?? 0,
    dtstamp: Date.parse(incoming.updated ?? "") || 0,
    dkimDomains: first?.dkimDomains ?? m.auth.dkimDomains,
  };
  const trusted =
    m.auth.aligned || (first?.dkimDomains ?? []).some((d) => m.auth.dkimDomains.includes(d));
  // The first mail about an event only sets what later ones are compared with.
  if (!first && !cancel) recordSeen(sql, incoming.uid, key, m.from, version);
  if (!trusted || !isNewer(version, seen)) return false;

  const stored = find(sql, incoming);
  if (first || cancel) recordSeen(sql, incoming.uid, key, m.from, version);
  if (!stored || organizerAddress(stored.before) !== m.from) return false;
  const { row, before, date } = stored;
  if (version.sequence < (before.sequence ?? 0)) return false;

  let after: JSEvent | null;
  if (cancel) after = cancelled(before, date, version.sequence);
  else
    after =
      date === null ? mergeEvent(before, incoming, m.own) : mergeDate(before, incoming, m.own);
  if (!after) return false;
  return save(sql, m, row, before, after, {
    type: cancel && date === null ? "destroyed" : "updated",
    comment: null,
    changedByName: nameOf(incoming, m.from) ?? nameOf(before, m.from),
  });
}

/** REPLY: a guest of the user's own event answers for themselves, and nothing else. */
function fromGuest(sql: StoreSql, m: CalendarMail, incoming: JSEvent): boolean {
  if (!m.auth.aligned) return false;
  const people = participantEntries(incoming).filter(([, p]) => !p.roles?.owner);
  const [entry] = people;
  if (people.length !== 1 || !entry || participantAddress(entry[1]) !== m.from) return false;
  const status = entry[1].participationStatus ?? "";
  if (!ANSWERS.has(status)) return false;

  const stored = find(sql, incoming);
  if (!stored) return false;
  const { row, before, date } = stored;
  const organizer = organizerAddress(before);
  if (row.isDraft || !organizer || !m.own.has(organizer)) return false;
  if (date !== null) {
    if (!mayBeDate(before, date)) return false;
    const answeredDates = Object.keys(before.recurrenceOverrides ?? {}).length;
    if (!before.recurrenceOverrides?.[date] && answeredDates >= MAX_ANSWERED_DATES) return false;
  }
  const about = date === null ? before : occurrence(before, date);
  const guest = findParticipant(about, (a) => a === m.from);
  if (!guest || guest.participant.roles?.owner) return false;

  const key = incoming.recurrenceId ?? "";
  const version = {
    sequence: incoming.sequence ?? 0,
    dtstamp: Date.parse(incoming.updated ?? "") || 0,
    dkimDomains: [],
  };
  const seen = seenVersion(sql, incoming.uid, key, m.from);
  if (!isNewer(version, seen)) return false;
  // An answer to an older version still counts when the time is the same.
  if (version.sequence < (before.sequence ?? 0) && !sameJson(instants(incoming), instants(about))) {
    return false;
  }
  recordSeen(sql, incoming.uid, key, m.from, version);
  const comment = entry[1].participationComment?.slice(0, 2000);
  const after = answered(before, guest.id, { status, comment }, date);
  return save(sql, m, row, before, after, {
    type: "updated",
    comment: comment ?? null,
    changedByName: guest.participant.name ?? entry[1].name ?? null,
  });
}

/**
 * Applies calendar mail to stored events (docs/calendar.md, "Calendar mail we receive"). A new
 * invitation is only kept for its answer. Returns true when something changed. The caller wraps it in a transaction.
 */
export function applyCalendarMail(sql: StoreSql, m: CalendarMail): boolean {
  let changed = false;
  for (const raw of m.calendar.events) {
    if (!isObject(raw)) continue;
    let incoming: JSEvent;
    try {
      incoming = normalizeEvent(raw);
    } catch (err) {
      if (err instanceof InvalidEvent) continue;
      throw err;
    }
    switch (m.calendar.method) {
      case "request":
        if (find(sql, incoming)) changed = fromOrganizer(sql, m, incoming, false) || changed;
        else {
          fromOrganizer(sql, m, incoming, false); // remembers the version and the signature
          addPending(sql, m, incoming);
        }
        break;
      case "cancel":
        changed = fromOrganizer(sql, m, incoming, true) || changed;
        break;
      case "reply":
        changed = fromGuest(sql, m, incoming) || changed;
        break;
    }
  }
  return changed;
}
