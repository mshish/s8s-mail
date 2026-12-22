import { describe, expect, it } from "vitest";
import { readICal } from "../../src/calendar/ical/read";
import { writeICal } from "../../src/calendar/ical/write";
import { buildSchedulingMail, describeTime } from "../../src/calendar/imip";
import type { JSEvent } from "../../src/calendar/types";
import { people } from "../helpers/calendar";

const now = Date.UTC(2027, 0, 1);
const options = {
  method: "REQUEST",
  now,
  recurrenceIds: null,
  attendee: "ana@example.com",
} as const;
const unfold = (text: string) => text.replace(/\r\n[ \t]/g, "");

const series: JSEvent = {
  "@type": "Event",
  uid: "u1@example.com",
  title: "Robotics; club, juniors",
  description: "Line one\nLine two",
  start: "2027-01-12T16:00:00",
  duration: "PT1H",
  timeZone: "America/New_York",
  sequence: 3,
  locations: { l: { "@type": "Location", name: "Room 4" } },
  organizerCalendarAddress: "mailto:ana@example.com",
  participants: people("ana@example.com", "guest@example.org"),
  recurrenceRule: { frequency: "weekly", byDay: [{ day: "tu" }], until: "2027-03-02T16:00:00" },
  recurrenceOverrides: {
    "2027-01-19T16:00:00": { excluded: true },
    "2027-01-26T16:00:00": { start: "2027-01-26T18:00:00" },
  },
};

describe("JSCalendar to iCalendar", () => {
  it("writes a series other calendars understand", () => {
    const ics = writeICal(series, options);
    const text = unfold(ics);
    expect(text).toContain("METHOD:REQUEST\r\n");
    expect(text).toContain("DTSTART;TZID=America/New_York:20270112T160000\r\n");
    expect(text).toContain("DTEND;TZID=America/New_York:20270112T170000\r\n");
    // UNTIL is in UTC when the start has a zone (RFC 5545 §3.3.10).
    expect(text).toMatch(/RRULE:FREQ=WEEKLY;UNTIL=20270302T210000Z;BYDAY=TU\r\n/);
    expect(text).toContain("EXDATE;TZID=America/New_York:20270119T160000\r\n");
    expect(text).toContain("RECURRENCE-ID;TZID=America/New_York:20270126T160000\r\n");
    expect(text).toContain("SUMMARY:Robotics\\; club\\, juniors\r\n");
    expect(text).toMatch(/ORGANIZER;CN=ana:mailto:ana@example.com/);
    expect(text).toMatch(
      /ATTENDEE;[^:]*PARTSTAT=NEEDS-ACTION;RSVP=TRUE;CN=guest:mailto:guest@example.org/,
    );
    expect(text).toContain("BEGIN:VTIMEZONE\r\nTZID:America/New_York\r\n");
    expect(text).toContain("RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU\r\n");
    // Lines are at most 75 octets.
    const encoder = new TextEncoder();
    for (const line of ics.split("\r\n"))
      expect(encoder.encode(line).length).toBeLessThanOrEqual(75);
  });

  it("comes back the same when read again", () => {
    const [back] = readICal(writeICal(series, options)).events;
    for (const k of ["uid", "title", "description", "start", "duration", "timeZone", "sequence"]) {
      expect(back![k], k).toEqual(series[k]);
    }
    expect(back!.recurrenceRule).toMatchObject(series.recurrenceRule!);
    expect(back!.recurrenceOverrides).toEqual(series.recurrenceOverrides);
  });

  it("writes all-day events as dates", () => {
    const text = writeICal(
      {
        uid: "u",
        title: "Trip",
        start: "2027-01-12T00:00:00",
        duration: "P2D",
        showWithoutTime: true,
      },
      options,
    );
    expect(text).toContain("DTSTART;VALUE=DATE:20270112\r\n");
    expect(text).toContain("DTEND;VALUE=DATE:20270114\r\n");
  });

  it("cannot be broken by line breaks in names or titles", () => {
    const text = unfold(
      writeICal(
        {
          ...series,
          title: "A\r\nATTENDEE:mailto:evil@example.net",
          participants: {
            a: {
              calendarAddress: "mailto:x@example.org",
              name: 'Eve"\r\nX-EVIL:1',
              roles: { attendee: true },
            },
          },
        },
        options,
      ),
    );
    expect(text).not.toMatch(/^X-EVIL/m);
    expect(text).not.toMatch(/^ATTENDEE:mailto:evil/m);
  });
});

describe("calendar mail", () => {
  it("describes times for people", () => {
    expect(describeTime(series)).toBe("Tue, Jan 12, 2027, 4:00 PM - 5:00 PM (America/New_York)");
    const allDay = { uid: "u", start: "2027-01-12T00:00:00", showWithoutTime: true };
    expect(describeTime({ ...allDay, duration: "P1D" })).toBe("Tue, Jan 12, 2027 (all day)");
    expect(describeTime({ ...allDay, duration: "P3D" })).toBe(
      "Tue, Jan 12, 2027 - Thu, Jan 14, 2027",
    );
    expect(describeTime({ uid: "u", start: "2027-01-12T09:00:00" })).toBe(
      "Tue, Jan 12, 2027, 9:00 AM",
    );
  });

  it("carries text for people, the calendar part and a file", async () => {
    const { raw } = await buildSchedulingMail(
      {
        key: "k",
        kind: "request",
        isUpdate: false,
        from: { name: "Ana", email: "ana@example.com" },
        to: [{ name: null, email: "guest@example.org" }],
        event: series,
        recurrenceIds: null,
      },
      now,
    );
    const text = new TextDecoder().decode(raw);
    expect(text).toMatch(/^Subject: Invitation: Robotics; club, juniors\r$/m);
    expect(text).toMatch(/^From: "?Ana"? <ana@example.com>\r$/m);
    expect(text).toMatch(/Content-Type: text\/calendar;[^\r]*(\r\n )?[^\r]*method="?REQUEST/);
    expect(text).toContain("Ana invited you to this event.");
    expect(text).toContain("invite.ics");
  });
});
