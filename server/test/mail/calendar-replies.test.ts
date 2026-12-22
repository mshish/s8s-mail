import { describe, expect, it } from "vitest";
import {
  AUTH_FAIL,
  calendarMail,
  invite,
  meeting,
  people,
  receive,
  run,
  setupCalendar,
  type Invite,
} from "../helpers/calendar";

/** An event of the user's own with one guest, and that guest's answers. */
async function organized(name: string, extra = {}) {
  const own = `${name}@example.com`;
  const t = await setupCalendar(name, [own]);
  const id = await t.add(
    meeting({ uid: `${name}-uid`, participants: people(own, "gus@example.org"), ...extra }),
  );
  const reply = (o: Partial<Invite>, mail: { from?: string; auth?: string | null } = {}) =>
    receive(
      name,
      own,
      calendarMail({
        from: "gus@example.org",
        to: own,
        ics: invite({
          method: "REPLY",
          uid: `${name}-uid`,
          organizer: own,
          attendees: [["gus@example.org", "ACCEPTED"]],
          ...o,
        }),
        ...mail,
      }),
    );
  return { ...t, id, reply };
}

describe("answers from guests", () => {
  it("records the answer and comment, and tells the user", async () => {
    const t = await organized("re-ok");
    await t.reply({ lines: ["COMMENT:See you there"] });
    const e = await t.get(t.id);
    expect(e.participants.x1).toMatchObject({
      participationStatus: "accepted",
      participationComment: "See you there",
    });
    expect(e.sequence).toBe(0);
    expect(await t.notifications()).toMatchObject([
      {
        type: "updated",
        comment: "See you there",
        changedBy: { name: "gus", email: "gus@example.org" },
      },
    ]);
    const [n] = await t.notifications();
    const r = await run(t.app, "CalendarEventNotification/set", {
      accountId: t.accountId,
      destroy: [n!.id, "nnope"],
    });
    expect(r.destroyed).toEqual([n!.id]);
    expect(await t.notifications()).toEqual([]);
  });

  it("records an answer for one date, but only a date of the series", async () => {
    const t = await organized("re-date", { recurrenceRule: { frequency: "weekly" } });
    const at = (day: string, stamp: number) =>
      t.reply({
        stamp,
        attendees: [["gus@example.org", "DECLINED"]],
        start: `DTSTART;TZID=America/New_York:${day}T160000`,
        lines: [`RECURRENCE-ID;TZID=America/New_York:${day}T160000`],
      });
    await at("20270119", 1);
    await at("20270120", 2);
    const e = await t.get(t.id);
    expect(Object.keys(e.recurrenceOverrides)).toEqual(["2027-01-19T16:00:00"]);
    expect(e.recurrenceOverrides["2027-01-19T16:00:00"].participants.x1.participationStatus).toBe(
      "declined",
    );
    expect(e.participants.x1.participationStatus).toBe("needs-action");
  });

  it("ignores strangers, forged and outdated answers", async () => {
    const t = await organized("re-no");
    await t.reply({}, { auth: AUTH_FAIL });
    await t.reply({}, { from: "eve@example.net" });
    await t.reply({ attendees: [["eve@example.net", "ACCEPTED"]] }, { from: "eve@example.net" });
    await t.reply({
      attendees: [
        ["zoe@example.org", "DECLINED"],
        ["gus@example.org", "ACCEPTED"],
      ],
    });
    expect((await t.get(t.id)).participants.x1.participationStatus).toBe("needs-action");
    // The meeting moved after the guest answered.
    await t.set({ update: { [t.id]: { start: "2027-01-14T16:00:00" } } });
    await t.reply({ stamp: 5 });
    expect((await t.get(t.id)).participants.x1.participationStatus).toBe("needs-action");
    expect(await t.notifications()).toEqual([]);
  });
});
