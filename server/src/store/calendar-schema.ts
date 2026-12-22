import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

/**
 * Calendar tables of the account DO (docs/calendar.md). Change-log triggers for them are in
 * `drizzle/do/0005_*.sql`.
 */

/** JMAP Calendar. `myRights` and `shareWith` are fixed: calendars cannot be shared. */
export const calendar = sqliteTable("calendar", {
  id: text("id").primaryKey(), // id
  name: text("name").notNull(), // name
  description: text("description"), // description
  color: text("color"), // color
  sortOrder: integer("sort_order").notNull().default(0), // sortOrder
  isSubscribed: integer("is_subscribed", { mode: "boolean" }).notNull().default(true), // isSubscribed
  isVisible: integer("is_visible", { mode: "boolean" }).notNull().default(true), // isVisible
  isDefault: integer("is_default", { mode: "boolean" }).notNull().default(false), // isDefault
  includeInAvailability: text("include_in_availability").notNull().default("all"), // includeInAvailability
  /** JSON Id[Alert] or NULL. */
  defaultAlertsWithTime: text("default_alerts_with_time"), // defaultAlertsWithTime
  defaultAlertsWithoutTime: text("default_alerts_without_time"), // defaultAlertsWithoutTime
  timeZone: text("time_zone"), // timeZone
});

/**
 * JMAP CalendarEvent: one row per event or whole series, never per occurrence. `data` is the
 * JSCalendar object without the properties that have a column or are computed.
 */
export const calendarEvent = sqliteTable(
  "calendar_event",
  {
    id: text("id").primaryKey(), // id
    uid: text("uid").notNull(), // uid (also in data)
    /** "" except for a single date of someone else's series. */
    recurrenceId: text("recurrence_id").notNull().default(""), // recurrenceId (also in data)
    data: text("data").notNull(),
    isDraft: integer("is_draft", { mode: "boolean" }).notNull().default(false), // isDraft
    /**
     * 1: an invitation from mail that the user has not answered. Only a lookup by uid finds it,
     * so nobody can put something on the calendar by mail.
     */
    isPending: integer("is_pending", { mode: "boolean" }).notNull().default(false),
    /** 1: no time zone. `start_ms` and `end_ms` are then the wall clock read as UTC. */
    isFloating: integer("is_floating", { mode: "boolean" }).notNull().default(false),
    startMs: integer("start_ms"),
    /** End of the last occurrence, or later; NULL for a series without a known end. */
    endMs: integer("end_ms"),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("calendar_event_uid_uq").on(t.uid, t.recurrenceId),
    index("calendar_event_start_idx").on(t.startMs),
  ],
);

/** CalendarEvent.calendarIds */
export const calendarEventCalendar = sqliteTable(
  "calendar_event_calendar",
  {
    eventId: text("event_id").notNull(),
    calendarId: text("calendar_id").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.eventId, t.calendarId] }),
    index("calendar_event_calendar_cal_idx").on(t.calendarId, t.eventId),
  ],
);

/** JMAP CalendarEventNotification: changes that arrived by mail, until the client dismisses them. */
export const calendarNotification = sqliteTable("calendar_notification", {
  id: text("id").primaryKey(), // id
  createdAt: integer("created_at").notNull(), // created (ms)
  type: text("type", { enum: ["created", "updated", "destroyed"] }).notNull(), // type
  eventId: text("event_id").notNull(), // calendarEventId
  changedByName: text("changed_by_name"), // changedBy.name
  changedByEmail: text("changed_by_email"), // changedBy.email
  comment: text("comment"), // comment
  /** The event after the change, as JSON. */
  event: text("event").notNull(), // event
});

/**
 * The newest iTIP message per event date and sender (RFC 5546 §2.1.5): older ones are ignored.
 * Written for every invitation, also ones the user has not accepted, because the webmail drops
 * the sequence number when it adds the event, and a reply without it can be ignored.
 */
export const itipSeen = sqliteTable(
  "itip_seen",
  {
    uid: text("uid").notNull(),
    recurrenceId: text("recurrence_id").notNull(),
    /** Organizer for requests and cancellations, guest for replies. */
    sender: text("sender").notNull(),
    sequence: integer("sequence").notNull(),
    dtstamp: integer("dtstamp").notNull(),
    /** JSON list of domains whose DKIM signature was valid on the first message. */
    dkimDomains: text("dkim_domains").notNull(),
  },
  (t) => [primaryKey({ columns: [t.uid, t.recurrenceId, t.sender] })],
);

/** Calendar parts of parsed mail, each handled by an alarm run of its own. */
export const itipPending = sqliteTable("itip_pending", {
  emailId: text("email_id").primaryKey(),
  /** Part blob in R2. */
  blobId: text("blob_id").notNull(),
  from: text("from").notNull(),
  /** JSON SenderAuth (../calendar/auth-results.ts). */
  auth: text("auth").notNull(),
  attempts: integer("attempts").notNull().default(0),
});
