/* oxlint-disable typescript/no-explicit-any -- JSON responses are read untyped in tests */
import { describe, expect, it } from "vitest";
import {
  AUTH_FAIL,
  calendarMail,
  invite,
  meeting,
  receive,
  run,
  setupCalendar,
  type Invite,
} from "../helpers/calendar";

const OLGA = "olga@example.org";

/** An account that accepted Olga's invitation the way the webmail does. */
async function accepted(name: string, extra: Partial<Invite> = {}, auth?: string) {
  const own = `${name}@example.com`;
  const t = await setupCalendar(name, [own]);
  const base: Invite = {
    method: "REQUEST",
    uid: `${name}-uid`,
    organizer: OLGA,
    attendees: [[OLGA, "ACCEPTED"], [own]],
    ...extra,
  };
  const send = (o: Partial<Invite>, mail: { from?: string; auth?: string | null } = {}) =>
    receive(
      name,
      own,
      calendarMail({ from: OLGA, to: own, ics: invite({ ...base, ...o }), auth, ...mail }),
    );
  await send({});
  const q = await run(t.app, "CalendarEvent/query", { accountId: name });
  expect(q.ids).toEqual([]); // an invitation never adds itself
  const id = await t.add({
    "@type": "Event",
    uid: base.uid,
    title: "Science fair",
    start: "2027-01-12T16:00:00",
    duration: "PT1H",
    timeZone: "America/New_York",
    organizerCalendarAddress: `mailto:${OLGA}`,
    participants: {
      a: {
        name: "olga",
        calendarAddress: `mailto:${OLGA}`,
        roles: { owner: true, attendee: true },
        participationStatus: "accepted",
      },
      b: {
        calendarAddress: `mailto:${own}`,
        roles: { attendee: true },
        participationStatus: "accepted",
      },
    },
    ...(extra.lines?.some((l) => l.startsWith("RRULE"))
      ? { recurrenceRule: { frequency: "weekly" } }
      : {}),
  });
  return { ...t, id, own, send, base };
}

/** An account with one unanswered invitation from Olga. */
async function invited(name: string, extra: Partial<Invite> = {}) {
  const own = `${name}@example.com`;
  const t = await setupCalendar(name, [own]);
  const uid = `${name}-uid`;
  const send = (o: Partial<Invite>, from = OLGA) =>
    receive(
      name,
      own,
      calendarMail({
        from,
        to: own,
        ics: invite({
          method: "REQUEST",
          uid,
          organizer: OLGA,
          attendees: [[OLGA, "ACCEPTED"], [own]],
          ...extra,
          ...o,
        }),
      }),
    );
  const query = async (filter: object | null) =>
    (await run(t.app, "CalendarEvent/query", { accountId: name, filter })).ids as string[];
  return { ...t, uid, send, query };
}

describe("a new invitation", () => {
  it("is found only by its uid until it is accepted", async () => {
    const t = await invited("new-accept");
    const state = async () =>
      (await run(t.app, "CalendarEvent/get", { accountId: t.accountId, ids: null })).state;
    const before = await state();
    await t.send({ lines: ["BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT5M", "END:VALARM"] });
    expect(await t.query(null)).toEqual([]);
    expect(await t.query({ after: "2027-01-01T00:00:00", before: "2027-02-01T00:00:00" })).toEqual(
      [],
    );
    expect(await t.query({ operator: "AND", conditions: [{ uid: t.uid }] })).toEqual([]);
    expect(await state()).toBe(before);
    const [id] = await t.query({ uid: t.uid });
    const event = await t.get(id!);
    expect(event.alerts).toBeUndefined();
    const me = Object.entries<any>(event.participants).find(([, p]) => !p.roles.owner)![0];

    const answer = (status: string) =>
      t.set({ update: { [id!]: { [`participants/${me}/participationStatus`]: status } } });
    await answer("declined");
    expect(await t.query(null)).toEqual([]);
    await answer("accepted");
    expect(await t.query(null)).toEqual([id]);
    const changes = await run(t.app, "CalendarEvent/changes", {
      accountId: t.accountId,
      sinceState: before,
    });
    expect(changes).toMatchObject({ created: [id], updated: [] });
    // From now on it is an event like any other.
    await answer("declined");
    expect(await t.query(null)).toEqual([id]);
  });

  it("follows the organizer's changes without telling the user", async () => {
    const t = await invited("new-update");
    await t.send({});
    await t.send({ sequence: 1, stamp: 60, lines: ["LOCATION:Gym"] });
    const [id] = await t.query({ uid: t.uid });
    expect(Object.values((await t.get(id!)).locations)).toMatchObject([{ name: "Gym" }]);
    expect(await t.notifications()).toEqual([]);
    expect(await t.query(null)).toEqual([]);
  });

  it("can be added to the calendar without an answer", async () => {
    const t = await invited("new-import");
    await t.send({ sequence: 4 });
    const id = await t.add({
      ...meeting(),
      uid: t.uid,
      organizerCalendarAddress: `mailto:${OLGA}`,
    });
    expect(await t.query(null)).toEqual([id]);
    expect(await t.query({ uid: t.uid })).toEqual([id]);
    expect((await t.get(id)).sequence).toBe(4);
  });

  it("is not kept when it is not for the user, or from the user", async () => {
    const t = await invited("new-other");
    await t.send({ attendees: [[OLGA], ["list@example.org"]] });
    await t.send({ organizer: "new-other@example.com" });
    await t.send({ method: "CANCEL" });
    await t.send({ method: "PUBLISH" });
    expect(await t.query({ uid: t.uid })).toEqual([]);
  });
});

describe("mail from the organizer", () => {
  it("updates an accepted event and keeps the user's own things", async () => {
    const t = await accepted("in-update");
    await t.set({
      update: { [t.id]: { alerts: { a: { trigger: { offset: "-PT5M" } } }, color: "red" } },
    });
    await t.send({ sequence: 1, stamp: 60, lines: ["LOCATION:Gym"] });
    const e = await t.get(t.id);
    expect(e).toMatchObject({
      sequence: 1,
      color: "red",
      alerts: { a: { trigger: { offset: "-PT5M" } } },
      participants: { b: { participationStatus: "accepted" } },
    });
    expect(Object.values(e.locations)).toMatchObject([{ name: "Gym" }]);
    expect(await t.notifications()).toMatchObject([
      { type: "updated", calendarEventId: t.id, changedBy: { email: OLGA } },
    ]);

    // A new time asks again.
    await t.send({
      sequence: 2,
      stamp: 120,
      start: "DTSTART;TZID=America/New_York:20270113T160000",
    });
    const moved = await t.get(t.id);
    expect(moved.start).toBe("2027-01-13T16:00:00");
    expect(moved.participants.b.participationStatus).toBe("needs-action");
  });

  it("ignores old, repeated and foreign mail", async () => {
    const t = await accepted("in-ignore");
    await t.send({ sequence: 2, stamp: 120, lines: ["LOCATION:New"] });
    const before = await t.get(t.id);
    await t.send({ sequence: 1, stamp: 60, lines: ["LOCATION:Old"] });
    await t.send({ sequence: 2, stamp: 120, lines: ["LOCATION:Again"] });
    // Not authenticated, someone else as sender, someone else as organizer.
    await t.send({ sequence: 3, stamp: 180, lines: ["LOCATION:Fake"] }, { auth: AUTH_FAIL });
    await t.send({ sequence: 3, stamp: 180, lines: ["LOCATION:Fake"] }, { auth: null });
    await t.send(
      { sequence: 3, stamp: 180, lines: ["LOCATION:Fake"] },
      { from: "eve@example.net" },
    );
    await t.send(
      { sequence: 3, stamp: 180, organizer: "eve@example.net" },
      { from: "eve@example.net" },
    );
    await t.send({ method: "CANCEL", sequence: 9, stamp: 180 }, { from: "eve@example.net" });
    await t.send({ method: "COUNTER", sequence: 9, stamp: 180 });
    expect(await t.get(t.id)).toEqual(before);
    expect(await t.notifications()).toHaveLength(1);
  });

  it("accepts a hosted domain's DKIM signature only when the invitation had it", async () => {
    const hosted =
      "mx.cloudflare.net; dmarc=none; dkim=pass header.d=school.gappssmtp.example; spf=none";
    const t = await accepted("in-hosted", {}, hosted);
    await t.send(
      { sequence: 1, stamp: 60, lines: ["LOCATION:Fake"] },
      { auth: "mx.cloudflare.net; dkim=pass header.d=evil.example" },
    );
    expect((await t.get(t.id)).locations).toBeUndefined();
    await t.send({ sequence: 1, stamp: 60, lines: ["LOCATION:Gym"] }, { auth: hosted });
    expect((await t.get(t.id)).locations).toBeDefined();
  });

  it("marks a cancelled event and cancelled dates", async () => {
    const t = await accepted("in-cancel", { lines: ["RRULE:FREQ=WEEKLY"] });
    const date = "RECURRENCE-ID;TZID=America/New_York:20270119T160000";
    await t.send({
      method: "CANCEL",
      sequence: 1,
      stamp: 60,
      start: "DTSTART;TZID=America/New_York:20270119T160000",
      lines: [date],
    });
    expect((await t.get(t.id)).recurrenceOverrides).toMatchObject({
      "2027-01-19T16:00:00": { status: "cancelled" },
    });
    expect((await t.get(t.id)).status).not.toBe("cancelled");
    await t.send({ method: "CANCEL", sequence: 2, stamp: 120 });
    expect((await t.get(t.id)).status).toBe("cancelled");
    expect((await t.notifications()).map((n) => n.type).toSorted()).toEqual([
      "destroyed",
      "updated",
    ]);
    // A late copy of the invitation does not bring it back.
    await t.send({ sequence: 1, stamp: 90 });
    expect((await t.get(t.id)).status).toBe("cancelled");
  });

  it("changes one date of a series, unless the user removed it", async () => {
    const t = await accepted("in-date", { lines: ["RRULE:FREQ=WEEKLY"] });
    await t.set({
      update: { [t.id]: { "recurrenceOverrides/2027-01-26T16:00:00": { excluded: true } } },
    });
    const move = (day: string, stamp: number) =>
      t.send({
        sequence: 1,
        stamp,
        start: `DTSTART;TZID=America/New_York:${day}T190000`,
        lines: [`RECURRENCE-ID;TZID=America/New_York:${day}T160000`],
      });
    await move("20270119", 60);
    await move("20270126", 61);
    const { recurrenceOverrides: o, start } = await t.get(t.id);
    expect(start).toBe("2027-01-12T16:00:00");
    expect(o["2027-01-19T16:00:00"].start).toBe("2027-01-19T19:00:00");
    expect(o["2027-01-26T16:00:00"]).toEqual({ excluded: true });
    // A later change to the series keeps both.
    await t.send({ sequence: 2, stamp: 120, lines: ["RRULE:FREQ=WEEKLY", "LOCATION:Gym"] });
    expect(Object.keys((await t.get(t.id)).recurrenceOverrides)).toHaveLength(2);
  });
});
