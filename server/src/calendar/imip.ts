import { buildMime } from "../mime";
import { parseDuration } from "./duration";
import { placeOf, writeICal } from "./ical/write";
import { occurrence } from "./occurrence";
import { findParticipant, guests } from "./participants";
import { localMs, localToUtc, utcToLocal } from "./tz";
import type { JSEvent, SchedulingMessage } from "./types";

/** Calendar mail (iMIP, RFC 6047): the text people read plus the iCalendar part. */

const METHOD = { request: "REQUEST", cancel: "CANCEL", reply: "REPLY" } as const;

/** Subject word and sentence per answer. */
const ANSWERS: Record<string, [string, string]> = {
  accepted: ["Accepted", "accepted the invitation to"],
  declined: ["Declined", "declined the invitation to"],
  tentative: ["Maybe", "might come to"],
};

const dateFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  weekday: "short",
  month: "short",
  day: "numeric",
  year: "numeric",
});
const timeFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  hour: "numeric",
  minute: "2-digit",
});

const DAY = 86_400_000;

/** "Tue, Dec 29, 2026, 4:00 PM - 5:00 PM (America/New_York)" */
export function describeTime(event: JSEvent): string {
  const start = localMs(event.start!);
  const d = parseDuration(event.duration) ?? { days: 0, seconds: 0 };
  if (event.showWithoutTime) {
    const last = start + Math.max(0, d.days - 1) * DAY;
    const first = dateFormat.format(start);
    return last > start ? `${first} - ${dateFormat.format(last)}` : `${first} (all day)`;
  }
  const instant = localToUtc(event.start!, event.timeZone) + d.days * DAY + d.seconds * 1000;
  const end = localMs(utcToLocal(instant, event.timeZone));
  const zone = event.timeZone ? ` (${event.timeZone})` : "";
  const from = `${dateFormat.format(start)}, ${timeFormat.format(start)}`;
  if (end <= start) return `${from}${zone}`;
  const sameDay = Math.floor(end / DAY) === Math.floor(start / DAY);
  const to = sameDay
    ? timeFormat.format(end)
    : `${dateFormat.format(end)}, ${timeFormat.format(end)}`;
  return `${from} - ${to}${zone}`;
}

function subjectAndLead(m: SchedulingMessage, event: JSEvent): [string, string] {
  const title = event.title || "(No title)";
  const who = m.from.name || m.from.email;
  if (m.kind === "reply") {
    const status = findParticipant(event, (a) => a === m.from.email)?.participant
      .participationStatus;
    const [answer, verb] = ANSWERS[status ?? ""] ?? ["Answered", "answered the invitation to"];
    return [`${answer}: ${title}`, `${who} ${verb} this event.`];
  }
  if (m.kind === "cancel") return [`Cancelled: ${title}`, `${who} cancelled this event.`];
  return m.isUpdate
    ? [`Updated invitation: ${title}`, `${who} updated this event.`]
    : [`Invitation: ${title}`, `${who} invited you to this event.`];
}

/** Builds the raw message for one scheduling message. */
export async function buildSchedulingMail(m: SchedulingMessage, now: number) {
  const single = m.recurrenceIds?.length === 1 ? m.recurrenceIds[0]! : null;
  const event = single && m.event.recurrenceId !== single ? occurrence(m.event, single) : m.event;
  const [subject, lead] = subjectAndLead(m, event);
  const place = placeOf(event);
  const names = Array.from(guests(event), ([address, p]) => p.name || address);
  const text = [
    lead,
    "",
    event.title || "(No title)",
    `When: ${describeTime(event)}${event.recurrenceRule ? ", repeats" : ""}`,
    ...(place ? [`Where: ${place}`] : []),
    ...(m.kind === "request" && names.length ? [`Guests: ${names.join(", ")}`] : []),
    ...(m.kind === "request" && event.description ? ["", event.description] : []),
  ].join("\n");
  const content = writeICal(m.event, {
    method: METHOD[m.kind],
    now,
    recurrenceIds: m.recurrenceIds,
    attendee: m.from.email,
  });
  return buildMime(
    {
      from: [m.from],
      to: m.to,
      subject,
      bodyValues: { t: { value: text } },
      textBody: [{ partId: "t", type: "text/plain" }],
      calendar: { method: METHOD[m.kind], content },
    },
    {
      fetchBlob: async () => null,
      messageIdDomain: m.from.email.slice(m.from.email.lastIndexOf("@") + 1),
      includeBcc: false,
      now: new Date(now),
    },
  );
}
