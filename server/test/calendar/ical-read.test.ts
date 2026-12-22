import { describe, expect, it } from "vitest";
import { readICal } from "../../src/calendar/ical/read";
import { ICalSyntaxError } from "../../src/calendar/ical/syntax";

const file = (...lines: string[]) =>
  ["BEGIN:VCALENDAR", "VERSION:2.0", ...lines, "END:VCALENDAR", ""].join("\r\n");
const vevent = (...lines: string[]) => ["BEGIN:VEVENT", "UID:u1", ...lines, "END:VEVENT"];
const one = (...lines: string[]) => readICal(file(...vevent(...lines))).events[0]!;

describe("iCalendar to JSCalendar", () => {
  it("reads a Google Calendar invitation", () => {
    const { method, events } = readICal(
      file(
        "PRODID:-//Google Inc//Google Calendar 70.9054//EN",
        "CALSCALE:GREGORIAN",
        "METHOD:REQUEST",
        "BEGIN:VTIMEZONE",
        "TZID:America/New_York",
        "X-LIC-LOCATION:America/New_York",
        "BEGIN:DAYLIGHT",
        "TZOFFSETFROM:-0500",
        "TZOFFSETTO:-0400",
        "TZNAME:EDT",
        "DTSTART:19700308T020000",
        "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU",
        "END:DAYLIGHT",
        "BEGIN:STANDARD",
        "TZOFFSETFROM:-0400",
        "TZOFFSETTO:-0500",
        "TZNAME:EST",
        "DTSTART:19701101T020000",
        "RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU",
        "END:STANDARD",
        "END:VTIMEZONE",
        "BEGIN:VEVENT",
        "DTSTART;TZID=America/New_York:20270112T160000",
        "DTEND;TZID=America/New_York:20270112T173000",
        "RRULE:FREQ=WEEKLY;UNTIL=20270302T210000Z;BYDAY=TU",
        "DTSTAMP:20270101T120000Z",
        "ORGANIZER;CN=Olga Example:mailto:olga@example.org",
        "UID:abc123@google.com",
        "ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED;RSVP=TRUE",
        " ;CN=Olga Example;X-NUM-GUESTS=0:mailto:olga@example.org",
        "ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=",
        " TRUE;CN=ana@example.com;X-NUM-GUESTS=0:MAILTO:Ana@Example.com",
        "DESCRIPTION:Bring a laptop\\, please.\\nRoom 4",
        "LOCATION:Main St 1\\, Springfield",
        "SEQUENCE:2",
        "STATUS:CONFIRMED",
        "SUMMARY:Chess \\; club",
        "TRANSP:OPAQUE",
        "END:VEVENT",
      ),
    );
    expect(method).toBe("request");
    const [e] = events;
    expect(e).toMatchObject({
      uid: "abc123@google.com",
      title: "Chess ; club",
      description: "Bring a laptop, please.\nRoom 4",
      start: "2027-01-12T16:00:00",
      duration: "PT1H30M",
      timeZone: "America/New_York",
      sequence: 2,
      updated: "2027-01-01T12:00:00Z",
      organizerCalendarAddress: "mailto:olga@example.org",
      recurrenceRule: { frequency: "weekly", byDay: [{ day: "tu" }], until: "2027-03-02T16:00:00" },
    });
    expect(Object.values(e!.locations as object)[0]).toMatchObject({
      name: "Main St 1, Springfield",
    });
    expect(Object.values(e!.participants!)).toMatchObject([
      {
        calendarAddress: "mailto:olga@example.org",
        roles: { owner: true },
        participationStatus: "accepted",
      },
      {
        calendarAddress: "mailto:ana@example.com",
        participationStatus: "needs-action",
        expectReply: true,
      },
    ]);
  });

  it("maps Outlook's Windows zone names", () => {
    expect(
      one(
        'DTSTART;TZID="Pacific Standard Time":20270112T090000',
        'DTEND;TZID="Pacific Standard Time":20270112T100000',
      ),
    ).toMatchObject({ timeZone: "America/Los_Angeles", start: "2027-01-12T09:00:00" });
  });

  it("finds the zone of a made-up name from its VTIMEZONE", () => {
    const { events } = readICal(
      file(
        "BEGIN:VTIMEZONE",
        "TZID:Customized Time Zone",
        "BEGIN:STANDARD",
        "DTSTART:16010101T020000",
        "TZOFFSETFROM:+0530",
        "TZOFFSETTO:+0530",
        "END:STANDARD",
        "END:VTIMEZONE",
        ...vevent("DTSTART;TZID=Customized Time Zone:20270112T090000", "DURATION:PT1H"),
      ),
    );
    const zone = events[0]!.timeZone!;
    const at = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" });
    expect(at.format(Date.UTC(2027, 0, 12))).toContain("GMT+05:30");
  });

  it("reads all-day, UTC and floating times", () => {
    expect(one("DTSTART;VALUE=DATE:20270112", "DTEND;VALUE=DATE:20270115")).toMatchObject({
      start: "2027-01-12T00:00:00",
      duration: "P3D",
      showWithoutTime: true,
      timeZone: null,
    });
    expect(one("DTSTART:20270112T090000Z", "DTEND:20270112T093000Z")).toMatchObject({
      timeZone: "Etc/UTC",
      duration: "PT30M",
    });
    expect(one("DTSTART:20270112T090000")).toMatchObject({ timeZone: null, duration: "PT0S" });
  });

  it("merges changed and removed dates into the series", () => {
    const { events } = readICal(
      file(
        ...vevent(
          "DTSTART;TZID=America/New_York:20270112T160000",
          "DURATION:PT1H",
          "SUMMARY:Club",
          "RRULE:FREQ=WEEKLY",
          "EXDATE;TZID=America/New_York:20270119T160000",
          "RDATE;TZID=America/New_York:20270121T160000",
        ),
        ...vevent(
          "RECURRENCE-ID:20270126T210000Z",
          "DTSTART;TZID=America/New_York:20270126T180000",
          "DURATION:PT1H",
          "SUMMARY:Club (late)",
        ),
      ),
    );
    expect(events).toHaveLength(1);
    expect(events[0]!.recurrenceOverrides).toEqual({
      "2027-01-19T16:00:00": { excluded: true },
      "2027-01-21T16:00:00": {},
      "2027-01-26T16:00:00": { start: "2027-01-26T18:00:00", title: "Club (late)" },
    });
  });

  it("keeps a single date of an unknown series on its own", () => {
    const e = one(
      "RECURRENCE-ID;TZID=America/New_York:20270126T160000",
      "DTSTART;TZID=America/New_York:20270126T180000",
    );
    expect(e).toMatchObject({
      recurrenceId: "2027-01-26T16:00:00",
      recurrenceIdTimeZone: "America/New_York",
      start: "2027-01-26T18:00:00",
    });
  });

  it("reads reminders and drops unsafe links", () => {
    const e = one(
      "DTSTART:20270112T090000Z",
      "URL:javascript:alert(1)",
      "BEGIN:VALARM",
      "ACTION:DISPLAY",
      "TRIGGER:-PT15M",
      "END:VALARM",
    );
    expect(Object.values(e.alerts as object)[0]).toMatchObject({ trigger: { offset: "-PT15M" } });
    expect(JSON.stringify(e)).not.toContain("javascript:");
  });

  it("skips events without a start and refuses other files", () => {
    expect(readICal(file(...vevent("SUMMARY:No start"))).events).toEqual([]);
    expect(() => readICal("<html></html>")).toThrow(ICalSyntaxError);
    expect(() => readICal("")).toThrow(ICalSyntaxError);
  });
});
