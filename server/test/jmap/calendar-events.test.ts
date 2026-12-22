import { describe, expect, it } from "vitest";
import { calls, invite, meeting, run, setupCalendar } from "../helpers/calendar";
import { bytes, upload } from "../helpers/jmap-send";

const weekly = (extra = {}) =>
  meeting({ recurrenceRule: { "@type": "RecurrenceRule", frequency: "weekly" }, ...extra });

const alert = (offset: string) => ({ a: { "@type": "Alert", trigger: { offset } } });

describe("CalendarEvent/set and get", () => {
  it("creates, changes and deletes an event", async () => {
    const t = await setupCalendar("ev-basic", ["ev-basic@example.com"]);
    const state = (await run(t.app, "CalendarEvent/get", { accountId: t.accountId, ids: [] }))
      .state;
    const id = await t.add(meeting({ color: "red", unknownExtension: { a: [1] } }));
    const event = await t.get(id);
    expect(event).toMatchObject({
      id,
      calendarIds: { [t.calendarId]: true },
      isDraft: false,
      isOrigin: true,
      sequence: 0,
      title: "Robotics club",
      unknownExtension: { a: [1] },
    });
    expect(event.uid).toMatch(/@example\.com$/);
    expect(event.utcStart).toBeUndefined();
    const some = await run(t.app, "CalendarEvent/get", {
      accountId: t.accountId,
      ids: [id, "vnope"],
      properties: ["title", "utcStart", "utcEnd", "replyTo"],
    });
    expect(some.list).toEqual([
      {
        id,
        title: "Robotics club",
        utcStart: "2027-01-12T21:00:00Z",
        utcEnd: "2027-01-12T22:00:00Z",
      },
    ]);
    expect(some.notFound).toEqual(["vnope"]);

    const u = await t.set({
      update: { [id]: { title: "Chess", "locations/l": { name: "Hall" }, color: null } },
    });
    expect(u.updated[id].sequence).toBe(1);
    expect(await t.get(id)).toMatchObject({ title: "Chess", locations: { l: { name: "Hall" } } });
    expect((await t.get(id)).color).toBeUndefined();
    // Reminders are private: no new version.
    await t.set({ update: { [id]: { alerts: { a: { trigger: { offset: "-PT5M" } } } } } });
    expect((await t.get(id)).sequence).toBe(1);

    const d = await t.set({ destroy: [id, "vnope"] });
    expect(d.destroyed).toEqual([id]);
    expect(d.notDestroyed.vnope.type).toBe("notFound");
    const c = await run(t.app, "CalendarEvent/changes", {
      accountId: t.accountId,
      sinceState: state,
    });
    expect(c).toMatchObject({ created: [], updated: [], destroyed: [] });
  });

  it("answers the webmail's probe so that it expands series itself", async () => {
    const t = await setupCalendar("ev-probe", ["ev-probe@example.com"]);
    const r = await t.set({ update: { h333333: {} } });
    expect(r.notUpdated.h333333.type).toBe("invalidProperties");
    const [q] = await calls(t.app, [
      ["CalendarEvent/query", { accountId: t.accountId, expandRecurrences: true }, "0"],
    ]);
    expect(q![1].type).toBe("cannotCalculateOccurrences");
  });

  it("refuses what it cannot store", async () => {
    const t = await setupCalendar("ev-invalid", ["ev-invalid@example.com"]);
    const cal = { [t.calendarId]: true };
    const cases: [Record<string, unknown>, string][] = [
      [meeting({ calendarIds: {} }), "calendarIds"],
      [meeting({ calendarIds: { cnope: true } }), "calendarIds"],
      [meeting({ calendarIds: cal, start: "tomorrow" }), "start"],
      [meeting({ calendarIds: cal, start: undefined }), "start"],
      [meeting({ calendarIds: cal, duration: "-PT1H" }), "duration"],
      [meeting({ calendarIds: cal, timeZone: "Mars/Base" }), "timeZone"],
      [meeting({ calendarIds: cal, "@type": "Group" }), "@type"],
      [meeting({ calendarIds: cal, recurrenceRule: { frequency: "sometimes" } }), "recurrenceRule"],
      [
        meeting({ calendarIds: cal, recurrenceRule: { frequency: "daily", count: 0 } }),
        "recurrenceRule",
      ],
      [meeting({ calendarIds: cal, recurrenceOverrides: { soon: {} } }), "recurrenceOverrides"],
      [meeting({ calendarIds: cal, participants: [] }), "participants"],
      [meeting({ calendarIds: cal, method: "request" }), "method"],
      [meeting({ calendarIds: cal, utcStart: "x" }), "utcStart"],
    ];
    const r = await t.set({ create: Object.fromEntries(cases.map(([e], i) => [`c${i}`, e])) });
    expect(r.created).toBeNull();
    for (const [i, [, property]] of cases.entries()) {
      expect(r.notCreated[`c${i}`], property).toMatchObject({ type: "invalidProperties" });
      expect(r.notCreated[`c${i}`].properties).toContain(property);
    }
    const big = await t.set({
      create: { b: meeting({ calendarIds: cal, description: "x".repeat(120_000) }) },
    });
    expect(big.notCreated.b.type).toBe("tooLarge");
  });

  it("keeps uid unique and unchanged", async () => {
    const t = await setupCalendar("ev-uid", ["ev-uid@example.com"]);
    const id = await t.add(meeting({ uid: "same@x" }));
    const again = await t.set({
      create: { e: { ...meeting({ uid: "same@x" }), calendarIds: { [t.calendarId]: true } } },
    });
    expect(again.notCreated.e).toMatchObject({ type: "invalidProperties", properties: ["uid"] });
    const changed = await t.set({ update: { [id]: { uid: "other@x" } } });
    expect(changed.notUpdated[id].properties).toEqual(["uid"]);
  });

  it("creates in a calendar made in the same request", async () => {
    const t = await setupCalendar("ev-ref", ["ev-ref@example.com"]);
    const r = await calls(t.app, [
      ["Calendar/set", { accountId: t.accountId, create: { c: { name: "New" } } }, "0"],
      [
        "CalendarEvent/set",
        { accountId: t.accountId, create: { e: meeting({ calendarIds: { "#c": true } }) } },
        "1",
      ],
    ]);
    const event = await t.get(r[1]![1].created.e.id);
    expect(event.calendarIds).toEqual({ [r[0]![1].created.c.id]: true });
  });

  it("copies the calendar's reminders when asked for the default ones", async () => {
    const t = await setupCalendar("ev-alerts", ["ev-alerts@example.com"]);
    await run(t.app, "Calendar/set", {
      accountId: t.accountId,
      update: {
        [t.calendarId]: {
          defaultAlertsWithTime: alert("-PT10M"),
          defaultAlertsWithoutTime: alert("-P1D"),
        },
      },
    });
    const timed = await t.add(meeting({ useDefaultAlerts: true }));
    const day = await t.add(
      meeting({ useDefaultAlerts: true, showWithoutTime: true, duration: "P1D" }),
    );
    expect((await t.get(timed)).alerts).toEqual(alert("-PT10M"));
    expect((await t.get(day)).alerts).toEqual(alert("-P1D"));
  });

  it("stores tasks", async () => {
    const t = await setupCalendar("ev-task", ["ev-task@example.com"]);
    const id = await t.add({
      "@type": "Task",
      title: "Homework",
      due: "2027-01-15T12:00:00",
      progress: "needs-action",
    });
    expect(await t.get(id)).toMatchObject({ "@type": "Task", due: "2027-01-15T12:00:00" });
  });
});

describe("repeating events", () => {
  it("keeps only what differs when the webmail edits one date", async () => {
    const t = await setupCalendar("ev-series", ["ev-series@example.com"]);
    const id = await t.add(weekly());
    // Bulwark copies the whole event into the first override.
    await t.set({
      update: {
        [id]: {
          recurrenceOverrides: {
            "2027-01-19T16:00:00": {
              "@type": "Event",
              title: "Robotics club",
              start: "2027-01-19T17:00:00",
              duration: "PT1H",
              timeZone: "America/New_York",
              sequence: 0,
              privacy: "public",
            },
          },
        },
      },
    });
    expect((await t.get(id)).recurrenceOverrides).toEqual({
      "2027-01-19T16:00:00": { start: "2027-01-19T17:00:00" },
    });
    await t.set({
      update: { [id]: { "recurrenceOverrides/2027-01-26T16:00:00": { excluded: true } } },
    });
    await t.set({
      update: { [id]: { "recurrenceOverrides/2027-01-19T16:00:00/title": "Finals" } },
    });
    expect((await t.get(id)).recurrenceOverrides).toEqual({
      "2027-01-19T16:00:00": { start: "2027-01-19T17:00:00", title: "Finals" },
      "2027-01-26T16:00:00": { excluded: true },
    });
    await t.set({ update: { [id]: { "recurrenceOverrides/2027-01-19T16:00:00": null } } });
    expect(Object.keys((await t.get(id)).recurrenceOverrides)).toEqual(["2027-01-26T16:00:00"]);
  });

  it("accepts the older list form of rules", async () => {
    const t = await setupCalendar("ev-rules", ["ev-rules@example.com"]);
    const id = await t.add(meeting({ recurrenceRules: [{ frequency: "daily", count: 3 }] }));
    const e = await t.get(id);
    expect(e.recurrenceRule).toMatchObject({ frequency: "daily", count: 3 });
    expect(e.recurrenceRules).toBeUndefined();
  });
});

describe("CalendarEvent/query", () => {
  it("finds events and series that overlap a range, in the asked zone", async () => {
    const t = await setupCalendar("ev-query", ["ev-query@example.com"]);
    const { accountId } = t;
    const single = await t.add(meeting({ title: "Single", start: "2027-01-12T23:30:00" }));
    const floating = await t.add(
      meeting({ title: "Floating", start: "2027-01-13T09:00:00", timeZone: null }),
    );
    const series = await t.add(weekly({ title: "Series", start: "2026-01-06T10:00:00" }));
    const ended = await t.add(
      weekly({
        title: "Ended",
        recurrenceRule: { frequency: "weekly", until: "2026-02-01T00:00:00" },
        start: "2026-01-06T10:00:00",
      }),
    );
    const query = async (filter: unknown, extra = {}) =>
      (
        await run(t.app, "CalendarEvent/query", {
          accountId,
          filter,
          timeZone: "America/New_York",
          ...extra,
        })
      ).ids;

    const day = { after: "2027-01-13T00:00:00", before: "2027-01-14T00:00:00" };
    expect(await query(day)).toEqual([series, single, floating]);
    expect(await query({ after: "2027-01-12T00:00:00", before: "2027-01-12T23:30:00" })).toEqual([
      series,
    ]);
    expect(await query({ after: "2026-01-20T00:00:00", before: "2026-01-21T00:00:00" })).toEqual(
      expect.arrayContaining([series, ended]),
    );
    expect(await query({ text: "SING" })).toEqual([single]);
    expect(
      await query({ operator: "NOT", conditions: [{ title: "series" }, { title: "ended" }] }),
    ).toEqual([single, floating]);
    expect(
      await query({
        operator: "AND",
        conditions: [{ inCalendar: t.calendarId }, { uid: (await t.get(single)).uid }],
      }),
    ).toEqual([single]);
    expect(await query({ inCalendar: "cnope" })).toEqual([]);
    expect(
      await query(null, { sort: [{ property: "start", isAscending: false }], limit: 1 }),
    ).toEqual([floating]);
    expect(await query(null, { position: -1 })).toEqual([floating]);
    expect(await query(null, { anchor: single, anchorOffset: 1 })).toEqual([floating]);
    const total = await run(t.app, "CalendarEvent/query", {
      accountId,
      calculateTotal: true,
      limit: 0,
    });
    expect(total).toMatchObject({ ids: [], total: 4, canCalculateChanges: false });
  });

  it("refuses unknown filters and sorts", async () => {
    const t = await setupCalendar("ev-badquery", ["ev-badquery@example.com"]);
    const error = async (args: object) =>
      (
        await calls(t.app, [["CalendarEvent/query", { accountId: t.accountId, ...args }, "0"]])
      )[0]![1].type;
    expect(await error({ filter: { nope: 1 } })).toBe("unsupportedFilter");
    expect(await error({ filter: { after: "yesterday" } })).toBe("invalidArguments");
    expect(await error({ sort: [{ property: "title" }] })).toBe("unsupportedSort");
    expect(await error({ anchor: "vnope" })).toBe("anchorNotFound");
    expect(await error({ timeZone: "Mars/Base" })).toBe("invalidArguments");
    const many = { operator: "OR", conditions: Array.from({ length: 30 }, () => ({ text: "a" })) };
    expect(await error({ filter: many })).toBe("unsupportedFilter");
  });
});

describe("CalendarEvent/parse", () => {
  it("reads uploaded files, and names what it cannot read", async () => {
    const t = await setupCalendar("ev-parse", ["ev-parse@example.com"]);
    const put = async (text: string) =>
      (await upload(t.app, t.accountId, bytes(text), "text/calendar")).json.blobId as string;
    const good = await put(invite({ method: "PUBLISH", uid: "p1", organizer: "olga@example.org" }));
    const bad = await put("not a calendar");
    const big = await put("x".repeat(600 * 1024));
    const r = await run(t.app, "CalendarEvent/parse", {
      accountId: t.accountId,
      blobIds: [good, bad, big, "Unope"],
    });
    expect(r.parsed[good]).toMatchObject([{ uid: "p1", title: "Science fair" }]);
    expect(r.notParsable).toEqual([bad, big]);
    expect(r.notFound).toEqual(["Unope"]);
  });
});
