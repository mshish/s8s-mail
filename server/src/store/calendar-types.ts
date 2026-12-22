/** Plain-data types of the calendar RPC surface (see ./jmap-types.ts for the rules). */
import type { SchedulingMessage } from "../calendar/types";
import type { StoreError } from "./jmap-types";

export type CalendarRow = {
  id: string;
  name: string;
  description: string | null;
  color: string | null;
  sortOrder: number;
  isSubscribed: boolean;
  isVisible: boolean;
  isDefault: boolean;
  includeInAvailability: string;
  defaultAlertsWithTime: Record<string, unknown> | null;
  defaultAlertsWithoutTime: Record<string, unknown> | null;
  timeZone: string | null;
};

/** What Calendar/set may write; validated by the Worker. */
export type CalendarFields = Partial<Omit<CalendarRow, "id" | "isDefault">>;

export type CalendarSetParams = {
  accountId: string;
  ifInState: string | null;
  create: { key: string; fields: CalendarFields & { name: string } }[];
  update: { id: string; fields: CalendarFields }[];
  destroy: string[];
  onDestroyRemoveEvents: boolean;
  /** Existing calendar id or `#key` of a create in the same call. */
  setDefault: string | null;
};

type SetResultBase = {
  ok: true;
  oldState: string;
  newState: string;
  notCreated: Record<string, StoreError>;
  notUpdated: Record<string, StoreError>;
  destroyed: string[];
  notDestroyed: Record<string, StoreError>;
};
type Failed = { ok: false; error: StoreError };

export type CalendarSetResult =
  | (SetResultBase & { created: Record<string, CalendarRow>; updated: string[] })
  | Failed;

export type EventRow = {
  id: string;
  calendarIds: string[];
  isDraft: boolean;
  /** An unanswered invitation (see calendar-schema.ts). */
  isPending: boolean;
  isFloating: boolean;
  /** JSCalendar object as JSON text. */
  data: string;
};

export type EventCondition = {
  inCalendar?: string;
  /** Instants for events with a zone, and the same wall clock read as UTC for floating ones. */
  after?: { instant: number; local: number };
  before?: { instant: number; local: number };
  uid?: string;
  /** Lowercased needles that must all occur. */
  text?: string[];
  title?: string[];
  description?: string[];
  location?: string[];
  owner?: string[];
  participant?: string[];
};

export type EventFilter =
  | EventCondition
  | { operator: "AND" | "OR" | "NOT"; conditions: EventFilter[] };

export type EventQueryParams = {
  filter: EventFilter | null;
  sort: { property: "start" | "id" | "uid" | "created" | "updated"; isAscending: boolean }[];
};

export type EventSetParams = {
  accountId: string;
  /** The account's addresses, primary first. */
  own: string[];
  /** ms since epoch, the same for the dry run and the real one. */
  now: number;
  ifInState: string | null;
  create: { key: string; id: string; uid: string; object: Record<string, unknown> }[];
  update: { id: string; patch: Record<string, unknown> }[];
  destroy: string[];
  /** Report the messages guests or the organizer should get. */
  sendSchedulingMessages: boolean;
  /** Compute everything, keep nothing. */
  dryRun: boolean;
  /** Entries (by creation id or event id) that must fail with this error. */
  refuse: Record<string, StoreError>;
};

export type EventSetResult =
  | (SetResultBase & {
      /** Server-set properties per creation id, `id` included. */
      created: Record<string, Record<string, unknown>>;
      /** Server-set properties that changed, or null. */
      updated: Record<string, Record<string, unknown> | null>;
      messages: SchedulingMessage[];
    })
  | Failed;

export type NotificationQueryParams = {
  /** ms since epoch */
  after: number | null;
  before: number | null;
  type: string | null;
  eventIds: string[] | null;
  isAscending: boolean;
};

export type NotificationRow = {
  id: string;
  createdAt: number;
  type: "created" | "updated" | "destroyed";
  eventId: string;
  changedByName: string | null;
  changedByEmail: string | null;
  comment: string | null;
  /** JSCalendar object as JSON text. */
  event: string;
};
