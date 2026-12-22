import { describe, expect, it } from "vitest";
import { applyUtcTimes, eventSpan, instants } from "../../src/calendar/bounds";
import { formatDuration, parseDuration } from "../../src/calendar/duration";
import { isZone, localToUtc, utcString, utcToLocal, windowsZone } from "../../src/calendar/tz";
import type { JSEvent } from "../../src/calendar/types";

const NY = "America/New_York";
const event = (e: Partial<JSEvent>): JSEvent => ({ uid: "u", start: "2027-01-12T16:00:00", ...e });
const iso = (ms: number | null | undefined) => (ms == null ? ms : utcString(ms));

const ruleSpan = (rule: object, extra: Partial<JSEvent> = {}) =>
  eventSpan(event({ duration: "PT1H", recurrenceRule: rule as never, ...extra }))!;

describe("time zones", () => {
  it("converts wall-clock times in winter and summer", () => {
    expect(iso(localToUtc("2027-01-12T16:00:00", NY))).toBe("2027-01-12T21:00:00Z");
    expect(iso(localToUtc("2027-07-12T16:00:00", NY))).toBe("2027-07-12T20:00:00Z");
    expect(iso(localToUtc("2027-07-12T16:00:00", "Asia/Kolkata"))).toBe("2027-07-12T10:30:00Z");
    expect(iso(localToUtc("2027-07-12T16:00:00", null))).toBe("2027-07-12T16:00:00Z");
    expect(utcToLocal(Date.UTC(2027, 0, 12, 21), NY)).toBe("2027-01-12T16:00:00");
  });

  it("uses the offset before the gap for a skipped time, and the first of a doubled one", () => {
    expect(iso(localToUtc("2027-03-14T02:30:00", NY))).toBe("2027-03-14T07:30:00Z");
    expect(iso(localToUtc("2027-11-07T01:30:00", NY))).toBe("2027-11-07T05:30:00Z");
    expect(iso(localToUtc("2027-11-07T03:30:00", NY))).toBe("2027-11-07T08:30:00Z");
  });

  it("knows IANA and Windows names, not plain offsets", () => {
    expect(isZone(NY)).toBe(true);
    expect(isZone("+05:00")).toBe(false);
    expect(isZone("Mars/Base")).toBe(false);
    expect(windowsZone("Eastern Standard Time")).toBe(NY);
    expect(windowsZone("eastern standard time ")).toBe(NY);
    expect(windowsZone("Nowhere Standard Time")).toBeNull();
  });
});

describe("durations", () => {
  it.each([
    ["PT1H30M", { days: 0, seconds: 5400 }, "PT1H30M"],
    ["P1W", { days: 7, seconds: 0 }, "P7D"],
    ["P1DT15S", { days: 1, seconds: 15 }, "P1DT15S"],
    ["-PT15M", { days: 0, seconds: -900 }, null],
    ["PT0S", { days: 0, seconds: 0 }, "PT0S"],
  ])("%s", (text, parsed, written) => {
    expect(parseDuration(text)).toEqual(parsed);
    if (written) expect(formatDuration(parsed)).toBe(written);
  });

  it.each(["P", "PT", "1H", "P1H", "", 5, null])("refuses %s", (v) => {
    expect(parseDuration(v)).toBeNull();
  });
});

describe("spans", () => {
  it("counts days on the wall clock and hours exactly", () => {
    // The night the clocks go forward: a day is 23 hours long.
    const day = instants(event({ start: "2027-03-13T12:00:00", timeZone: NY, duration: "P1D" }))!;
    expect(day.end - day.start).toBe(23 * 3_600_000);
    const hours = instants(
      event({ start: "2027-03-13T12:00:00", timeZone: NY, duration: "PT24H" }),
    )!;
    expect(hours.end - hours.start).toBe(24 * 3_600_000);
    const allDay = instants(event({ start: "2027-01-12T00:00:00", showWithoutTime: true }))!;
    expect(allDay.end - allDay.start).toBe(86_400_000);
  });

  it("ends a series at its last date, or never", () => {
    expect(ruleSpan({ frequency: "weekly" }).end).toBeNull();
    // A count is an upper bound that must not come before the last date (Feb 2).
    const counted = ruleSpan({ frequency: "weekly", count: 4 }).end!;
    expect(counted).toBeGreaterThanOrEqual(Date.UTC(2027, 1, 2, 17));
    expect(counted).toBeLessThan(Date.UTC(2027, 1, 14));
    expect(
      ruleSpan({ frequency: "monthly", count: 3 }, { start: "2027-01-31T10:00:00" }).end,
    ).toBeNull();
    const until = ruleSpan({ frequency: "daily", until: "2027-01-20T16:00:00" }).end!;
    expect(until).toBeGreaterThanOrEqual(Date.UTC(2027, 0, 20, 17));
  });

  it("includes dates that were moved out of the series, not removed ones", () => {
    const span = eventSpan(
      event({
        duration: "PT1H",
        recurrenceRule: { frequency: "daily", until: "2027-01-14T16:00:00" },
        recurrenceOverrides: {
          "2027-01-13T16:00:00": { start: "2027-03-01T10:00:00" },
          "2027-01-14T16:00:00": { excluded: true, start: "2030-01-01T00:00:00" },
          "2027-01-12T16:00:00": { start: "2027-01-02T10:00:00" },
        },
      }),
    )!;
    expect(iso(span.start)).toBe("2027-01-02T10:00:00Z");
    expect(iso(span.end)).toBe("2027-03-01T11:00:00Z");
  });

  it("places a task by its due time", () => {
    const { start: _, ...task } = event({ due: "2027-01-15T12:00:00", timeZone: NY });
    expect(iso(eventSpan(task as JSEvent)!.start)).toBe("2027-01-15T17:00:00Z");
    expect(eventSpan({ uid: "u" })).toBeNull();
  });

  it("turns utcStart and utcEnd into start and duration", () => {
    const e: Record<string, unknown> = {
      utcStart: "2027-01-12T21:00:00Z",
      utcEnd: "2027-01-12T22:30:00Z",
      timeZone: NY,
    };
    expect(applyUtcTimes(e)).toBe(true);
    expect(e).toMatchObject({ start: "2027-01-12T16:00:00", duration: "PT1H30M", timeZone: NY });
    expect(applyUtcTimes({ utcStart: "soon" })).toBe(false);
    expect(applyUtcTimes({ start: "2027-01-12T16:00:00", utcEnd: "2026-01-01T00:00:00Z" })).toBe(
      false,
    );
  });
});
