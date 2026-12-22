/**
 * JSCalendar 2.0 objects as this server stores them: plain JSON. Only the properties the server
 * reads are typed; every other property is kept and returned as the client sent it.
 */

export type Participant = {
  "@type"?: string;
  name?: string;
  email?: string;
  /** `mailto:` URI. */
  calendarAddress?: string;
  kind?: string;
  roles?: Record<string, boolean>;
  participationStatus?: string;
  participationComment?: string;
  expectReply?: boolean;
  scheduleAgent?: string;
  [key: string]: unknown;
};

export type RecurrenceRule = {
  "@type"?: string;
  frequency: string;
  interval?: number;
  rscale?: string;
  skip?: string;
  firstDayOfWeek?: string;
  byDay?: { "@type"?: string; day: string; nthOfPeriod?: number }[];
  byMonth?: string[];
  byMonthDay?: number[];
  byYearDay?: number[];
  byWeekNo?: number[];
  byHour?: number[];
  byMinute?: number[];
  bySecond?: number[];
  bySetPosition?: number[];
  count?: number;
  until?: string;
};

/** A patch on the series for one date; `{ excluded: true }` removes the date. */
export type Override = Record<string, unknown>;

export type JSEvent = {
  "@type"?: string;
  uid: string;
  title?: string;
  description?: string;
  /** LocalDateTime */
  start?: string;
  duration?: string;
  timeZone?: string | null;
  showWithoutTime?: boolean;
  status?: string;
  sequence?: number;
  created?: string;
  updated?: string;
  organizerCalendarAddress?: string;
  participants?: Record<string, Participant>;
  recurrenceRule?: RecurrenceRule;
  recurrenceOverrides?: Record<string, Override>;
  /** Set when this object is one date of someone else's series. */
  recurrenceId?: string;
  recurrenceIdTimeZone?: string | null;
  [key: string]: unknown;
};

/** An event object read from an iCalendar file or mail. */
export type ParsedCalendar = { method: string | null; events: JSEvent[] };

/** Where an event's answers go. */
export type SchedulingKind = "request" | "cancel" | "reply";

/** One message the server has to send for a change. Plain data: crosses the DO's RPC boundary. */
export type SchedulingMessage = {
  /** Creation id or event id of the CalendarEvent/set entry it belongs to. */
  key: string;
  kind: SchedulingKind;
  /** Guests have seen an earlier version: only changes the subject line. */
  isUpdate: boolean;
  from: { name: string | null; email: string };
  to: { name: string | null; email: string }[];
  /** The series or single event. */
  event: JSEvent;
  /** Set when the message is about these dates of the series only. */
  recurrenceIds: string[] | null;
};
