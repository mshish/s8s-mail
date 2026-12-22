import { applyUtcTimes } from "../../calendar/bounds";
import { isNewTime } from "../../calendar/itip-merge";
import { applyPatch, isObject, sameJson, type Json } from "../../calendar/json";
import { InvalidEvent, normalizeEvent } from "../../calendar/normalize";
import { isExcluded, occurrence } from "../../calendar/occurrence";
import {
  findParticipant,
  isOrigin,
  organizerAddress,
  participantAddress,
  participantEntries,
} from "../../calendar/participants";
import { isAllowedForGuest, isSharedChange, schedulingMessages } from "../../calendar/scheduling";
import { utcString } from "../../calendar/tz";
import type { JSEvent, SchedulingMessage } from "../../calendar/types";
import type { EventRow, EventSetParams, EventSetResult } from "../calendar-types";
import type { StoreError } from "../jmap-types";
import type { StoreSql } from "../jmap-store/sql";
import { calendarGet } from "./calendars";
import { eventById, eventByUid } from "./events";
import { deleteEvent, setEventCalendars, writeEvent } from "./event-write";
import { seenVersion } from "./seen";

/** Everything one CalendarEvent/set call shares. */
type Call = {
  sql: StoreSql;
  own: ReadonlySet<string>;
  primary: string | undefined;
  now: number;
  calendars: Map<string, ReturnType<typeof calendarGet>["list"][number]>;
};

const invalid = (properties: string[], message: string) => new InvalidEvent(properties, message);

function calendarIdList(call: Call, value: unknown): string[] {
  const ids = isObject(value) ? Object.keys(value).filter((k) => value[k] === true) : [];
  if (ids.length === 0 || !ids.every((id) => call.calendars.has(id))) {
    throw invalid(["calendarIds"], "calendarIds must name at least one existing calendar");
  }
  return ids;
}

/** Validates a client's event object. `raw` still has the JMAP properties. */
function readObject(raw: Json, previous?: JSEvent): JSEvent {
  if (!applyUtcTimes(raw)) throw invalid(["utcStart", "utcEnd"], "Invalid UTC times");
  return normalizeEvent(raw, previous);
}

/** An event with guests needs an organizer: the account, unless the client named one. */
function addOrganizer(call: Call, event: JSEvent): void {
  if (organizerAddress(event) || participantEntries(event).length === 0) return;
  const mine = findParticipant(event, (a) => call.own.has(a));
  const address = mine?.address ?? call.primary;
  if (address) event.organizerCalendarAddress = `mailto:${address}`;
}

function defaultAlerts(call: Call, event: JSEvent, calendarIds: string[]): void {
  if (event.useDefaultAlerts !== true || event.alerts !== undefined) return;
  const c = call.calendars.get(calendarIds[0]!)!;
  const alerts = event.showWithoutTime ? c.defaultAlertsWithoutTime : c.defaultAlertsWithTime;
  if (alerts && Object.keys(alerts).length > 0) event.alerts = alerts;
}

function create(
  call: Call,
  { id, uid, object }: EventSetParams["create"][number],
): { event: JSEvent; isDraft: boolean; server: Json } {
  const { sql, now } = call;
  const calendarIds = calendarIdList(call, object.calendarIds);
  const isDraft = object.isDraft === true;
  const event = readObject({ ...object, uid: object.uid ?? uid });
  const known = eventByUid(sql, event.uid, event.recurrenceId ?? "");
  if (known && !known.isPending) {
    throw invalid(["uid"], "An event with this uid already exists");
  }
  // The user adds an invitation to the calendar without answering it.
  if (known) deleteEvent(sql, known.id);
  addOrganizer(call, event);
  defaultAlerts(call, event, calendarIds);
  const at = utcString(now);
  event.created ??= at;
  const origin = isOrigin(event, call.own);
  if (origin) event.updated = at;
  else event.updated ??= at;
  // An imported invitation continues from the version its mail had (./seen.ts).
  event.sequence ??= origin
    ? 0
    : (seenVersion(sql, event.uid, event.recurrenceId ?? "", organizerAddress(event)!)?.sequence ??
      0);
  writeEvent(sql, id, event, { isDraft, now });
  setEventCalendars(sql, id, calendarIds);
  const server: Json = {
    id,
    uid: event.uid,
    isDraft,
    isOrigin: origin,
    sequence: event.sequence,
    created: event.created,
    updated: event.updated,
  };
  if (event.organizerCalendarAddress !== object.organizerCalendarAddress) {
    server.organizerCalendarAddress = event.organizerCalendarAddress;
  }
  return { event, isDraft, server };
}

/** An answer was for the old time, so a new time starts over. */
function askAgain(call: Call, event: JSEvent): void {
  event.participants = Object.fromEntries(
    participantEntries(event).map(([id, p]) => {
      const address = participantAddress(p);
      if (!address || call.own.has(address) || p.roles?.owner) return [id, p];
      const { participationComment: _c, ...rest } = p;
      return [id, { ...rest, participationStatus: "needs-action" }];
    }),
  );
  if (Object.keys(event.participants).length === 0) delete event.participants;
}

/** True when the user accepted the event, maybe or for sure, or one date of it. */
function isComing(event: JSEvent, own: ReadonlySet<string>): boolean {
  const yes = (e: JSEvent) => {
    const status = findParticipant(e, (a) => own.has(a))?.participant.participationStatus;
    return status === "accepted" || status === "tentative";
  };
  return (
    yes(event) ||
    Object.entries(event.recurrenceOverrides ?? {}).some(
      ([id, o]) => !isExcluded(o) && yes(occurrence(event, id)),
    )
  );
}

type Update = {
  before: JSEvent;
  after: JSEvent;
  wasDraft: boolean;
  isDraft: boolean;
  server: Json | null;
};

function update(call: Call, row: EventRow, patch: Json): Update {
  const { sql, own, now } = call;
  const before = JSON.parse(row.data) as JSEvent;
  const current: Json = {
    ...before,
    calendarIds: Object.fromEntries(row.calendarIds.map((c) => [c, true])),
    isDraft: row.isDraft,
  };
  const patched = applyPatch(current, patch);
  if (!patched) throw new InvalidEvent([], "The patch does not fit this event", "invalidPatch");
  if (patched.uid !== before.uid) throw invalid(["uid"], "uid cannot change");
  const calendarIds = calendarIdList(call, patched.calendarIds);
  const isDraft = patched.isDraft === true;
  if (isDraft && !row.isDraft) throw invalid(["isDraft"], "An event cannot become a draft again");

  const after = readObject(patched, before);
  // Kept by the server, whatever the client echoes.
  after.sequence = before.sequence;
  after.created = before.created;
  after.updated = before.updated;
  if (after.sequence === undefined) delete after.sequence;
  if (after.recurrenceId !== before.recurrenceId) {
    throw invalid(["recurrenceId"], "recurrenceId cannot change");
  }
  const origin = isOrigin(before, own);
  const was = organizerAddress(before);
  if (origin) addOrganizer(call, after);
  if (was && organizerAddress(after) !== was) {
    // Guests know the event under its first organizer, so that address stays.
    const noGuests = participantEntries(after).length === 0;
    if (!origin || !(noGuests || own.has(organizerAddress(after) ?? ""))) {
      throw new InvalidEvent(["organizerCalendarAddress"], "The organizer cannot change");
    }
    after.organizerCalendarAddress = before.organizerCalendarAddress;
  }
  if (!origin && !isAllowedForGuest(before, after, own)) {
    throw new InvalidEvent([], "Only the organizer can change this event", "forbidden");
  }

  if (origin && isNewTime(before, after)) askAgain(call, after);
  let server: Json | null = null;
  const changed = !sameJson(before, after);
  if (changed && origin) {
    after.updated = utcString(now);
    server = { updated: after.updated };
    if (!row.isDraft && isSharedChange(before, after)) {
      after.sequence = (before.sequence ?? 0) + 1;
      server.sequence = after.sequence;
    }
  }
  // Accepting an invitation puts it on the calendar. A declined one stays off it.
  const isPending = row.isPending && !isComing(after, own);
  const moved = !sameJson(calendarIds.toSorted(), row.calendarIds.toSorted());
  if (changed || moved || isDraft !== row.isDraft) {
    writeEvent(sql, row.id, after, { isDraft, isPending, now });
    if (moved) setEventCalendars(sql, row.id, calendarIds);
  }
  return { before, after, wasDraft: row.isDraft, isDraft, server };
}

function toStoreError(err: unknown): StoreError {
  if (!(err instanceof InvalidEvent)) throw err;
  return {
    type: err.type,
    description: err.message,
    ...(err.properties.length > 0 ? { properties: err.properties } : {}),
  };
}

/** CalendarEvent/set. The caller wraps it in a transaction (and rolls back a dry run). */
export function eventSet(sql: StoreSql, p: EventSetParams): EventSetResult {
  const oldState = sql.state("CalendarEvent");
  if (p.ifInState !== null && p.ifInState !== oldState) {
    return { ok: false, error: { type: "stateMismatch" } };
  }
  const call: Call = {
    sql,
    own: new Set(p.own),
    primary: p.own[0],
    now: p.now,
    calendars: new Map(calendarGet(sql, null).list.map((c) => [c.id, c])),
  };
  const created: Record<string, Json> = {};
  const updated: Record<string, Json | null> = {};
  const destroyed: string[] = [];
  const notCreated: Record<string, StoreError> = {};
  const notUpdated: Record<string, StoreError> = {};
  const notDestroyed: Record<string, StoreError> = {};
  const messages: SchedulingMessage[] = [];
  const tell = (key: string, before: JSEvent | null, after: JSEvent | null) => {
    if (p.sendSchedulingMessages && (before || after)) {
      messages.push(...schedulingMessages(key, before, after, call.own));
    }
  };
  const refused = (key: string, into: Record<string, StoreError>) => {
    if (!Object.hasOwn(p.refuse, key)) return false;
    into[key] = p.refuse[key]!;
    return true;
  };

  for (const entry of p.create) {
    if (refused(entry.key, notCreated)) continue;
    try {
      const { event, isDraft, server } = create(call, entry);
      created[entry.key] = server;
      if (!isDraft) tell(entry.key, null, event);
    } catch (err) {
      notCreated[entry.key] = toStoreError(err);
    }
  }
  for (const { id, patch } of p.update) {
    if (refused(id, notUpdated)) continue;
    const row = eventById(sql, id);
    if (!row) {
      notUpdated[id] = { type: "notFound" };
      continue;
    }
    try {
      const u = update(call, row, patch);
      updated[id] = u.server;
      // Nobody has heard of a draft: publishing it is a new event to its guests.
      if (!u.isDraft) tell(id, u.wasDraft ? null : u.before, u.after);
    } catch (err) {
      notUpdated[id] = toStoreError(err);
    }
  }
  for (const id of p.destroy) {
    if (refused(id, notDestroyed)) continue;
    const row = eventById(sql, id);
    if (!row) {
      notDestroyed[id] = { type: "notFound" };
      continue;
    }
    if (!row.isDraft) tell(id, JSON.parse(row.data) as JSEvent, null);
    deleteEvent(sql, id);
    destroyed.push(id);
  }
  return {
    ok: true,
    oldState,
    newState: sql.state("CalendarEvent"),
    created,
    notCreated,
    updated,
    notUpdated,
    destroyed,
    notDestroyed,
    messages,
  };
}
