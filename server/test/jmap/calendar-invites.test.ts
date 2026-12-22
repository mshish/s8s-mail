import { describe, expect, it } from "vitest";
import { meeting, people, sentMail, setupCalendar } from "../helpers/calendar";
import { fetchSpy, installMailgunFetchMock } from "../helpers/jmap-send";

installMailgunFetchMock();

const weekly = { recurrenceRule: { frequency: "weekly" } };

describe("inviting", () => {
  it("sends from the organizer's own address, on another domain too", async () => {
    const t = await setupCalendar("inv-own", ["inv-own@example.com", "inv-alias@example.org"]);
    const id = await t.add(
      meeting({ participants: people("inv-alias@example.org", "guest@example.net") }),
      true,
    );
    const [mail, ...more] = await sentMail();
    expect(more).toEqual([]);
    expect(mail).toMatchObject({ to: ["guest@example.net"], subject: "Invitation: Robotics club" });
    expect(mail!.from).toContain("inv-alias@example.org");
    expect(mail!.ics).toContain("METHOD:REQUEST");
    expect(mail!.ics).toMatch(/ORGANIZER[^:]*:mailto:inv-alias@example\.org/);
    expect(await t.get(id)).toMatchObject({
      organizerCalendarAddress: "mailto:inv-alias@example.org",
      isOrigin: true,
    });
  });

  it("sends nothing unless asked, for drafts, or without guests", async () => {
    const t = await setupCalendar("inv-quiet", ["inv-quiet@example.com"]);
    const guests = { participants: people("inv-quiet@example.com", "guest@example.net") };
    await t.add(meeting(guests));
    await t.add(meeting(), true);
    const draft = await t.add(meeting({ ...guests, isDraft: true }), true);
    expect(fetchSpy).not.toHaveBeenCalled();
    await t.set({ sendSchedulingMessages: true, update: { [draft]: { isDraft: false } } });
    expect((await sentMail()).map((m) => m.subject)).toEqual(["Invitation: Robotics club"]);
  });

  it("tells guests about updates, removals and deletion", async () => {
    const t = await setupCalendar("inv-update", ["inv-update@example.com"]);
    const own = "inv-update@example.com";
    const id = await t.add(
      meeting({ participants: people(own, "a@example.net", "b@example.net") }),
      true,
    );
    const send = async (args: Record<string, unknown>) => {
      fetchSpy.mockClear();
      const r = await t.set({ sendSchedulingMessages: true, ...args });
      expect(r.notUpdated).toBeNull();
      return sentMail();
    };
    const moved = await send({ update: { [id]: { start: "2027-01-12T17:00:00" } } });
    expect(moved).toHaveLength(1);
    expect(moved[0]).toMatchObject({
      to: ["a@example.net", "b@example.net"],
      subject: "Updated invitation: Robotics club",
    });
    expect(moved[0]!.ics).toContain("SEQUENCE:1");
    expect(await send({ update: { [id]: { color: "blue" } } })).toEqual([]);

    // The webmail rebuilds the guest list with new ids each time.
    const removed = await send({
      update: { [id]: { participants: people(own, "b@example.net") } },
    });
    expect(removed.map((m) => [m.to, m.subject])).toEqual([
      [["a@example.net"], "Cancelled: Robotics club"],
      [["b@example.net"], "Updated invitation: Robotics club"],
    ]);
    // Someone who is out does not learn who else comes.
    expect(removed[0]!.ics).not.toContain("b@example.net");

    const deleted = await send({ destroy: [id] });
    expect(deleted.map((m) => [m.to, m.subject])).toEqual([
      [["b@example.net"], "Cancelled: Robotics club"],
    ]);
    expect(deleted[0]!.ics).toContain("STATUS:CANCELLED");
    expect(deleted[0]!.ics).toContain("SEQUENCE:3");
  });

  it("sends only the date that changed", async () => {
    const t = await setupCalendar("inv-date", ["inv-date@example.com"]);
    const id = await t.add(
      meeting({ ...weekly, participants: people("inv-date@example.com", "a@example.net") }),
    );
    await t.set({
      sendSchedulingMessages: true,
      update: {
        [id]: { "recurrenceOverrides/2027-01-19T16:00:00": { start: "2027-01-19T18:00:00" } },
      },
    });
    await t.set({
      sendSchedulingMessages: true,
      update: { [id]: { "recurrenceOverrides/2027-01-26T16:00:00": { excluded: true } } },
    });
    const [edited, removed] = await sentMail();
    expect(edited!.subject).toBe("Updated invitation: Robotics club");
    expect(edited!.ics).toContain("RECURRENCE-ID;TZID=America/New_York:20270119T160000");
    expect(edited!.ics).toContain("DTSTART;TZID=America/New_York:20270119T180000");
    expect(edited!.ics.match(/BEGIN:VEVENT/g)).toHaveLength(1);
    expect(edited!.ics).not.toContain("RRULE:FREQ=WEEKLY");
    expect(removed!.subject).toBe("Cancelled: Robotics club");
    expect(removed!.ics).toContain("RECURRENCE-ID;TZID=America/New_York:20270126T160000");
  });

  it("keeps answers when only the title changes and asks again for a new time", async () => {
    const t = await setupCalendar("inv-answers", ["inv-answers@example.com"]);
    const own = "inv-answers@example.com";
    const list = people(own, "a@example.net");
    list.x1!.participationStatus = "accepted";
    const id = await t.add(meeting({ participants: list }));
    const status = async () => (await t.get(id)).participants.x1.participationStatus;
    const rebuilt = {
      new0: people(own)["x0"],
      new1: { ...list.x1, participationStatus: "needs-action" },
    };
    await t.set({ update: { [id]: { title: "Chess", participants: rebuilt } } });
    expect(await status()).toBe("accepted");
    await t.set({ update: { [id]: { start: "2027-01-13T16:00:00" } } });
    expect(await status()).toBe("needs-action");
  });

  it("saves nothing when the mail cannot be sent, and says why", async () => {
    const t = await setupCalendar("inv-fail", ["inv-fail@example.com"]);
    fetchSpy.mockImplementation(async () => new Response("no", { status: 401 }));
    const event = {
      ...meeting({ participants: people("inv-fail@example.com", "a@example.net") }),
      calendarIds: { [t.calendarId]: true },
    };
    const r = await t.set({
      sendSchedulingMessages: true,
      create: { e: event, ok: { ...meeting(), calendarIds: event.calendarIds } },
    });
    expect(r.notCreated.e.type).toBe("forbidden");
    expect(r.notCreated.e.description).toMatch(/could not be sent/);
    expect(Object.keys(r.created)).toEqual(["ok"]);
    // The webmail then offers to save without telling anyone.
    expect((await t.set({ create: { e: event } })).notCreated).toBeNull();
  });
});

const imported = (own: string, extra = {}) =>
  meeting({
    uid: `${own}-event`,
    organizerCalendarAddress: "mailto:olga@example.org",
    participants: people("olga@example.org", own, "third@example.net"),
    ...extra,
  });

describe("answering", () => {
  it("replies to the organizer from the invited address", async () => {
    const own = "ans-reply@example.com";
    const t = await setupCalendar("ans-reply", ["ans-main@example.com", own]);
    const id = await t.add(imported(own));
    expect((await t.get(id)).isOrigin).toBe(false);
    const r = await t.set({
      sendSchedulingMessages: true,
      update: { [id]: { "participants/x1/participationStatus": "accepted" } },
    });
    expect(r.notUpdated).toBeNull();
    const [mail, ...more] = await sentMail();
    expect(more).toEqual([]);
    expect(mail).toMatchObject({ to: ["olga@example.org"], subject: "Accepted: Robotics club" });
    // The account's name, not the address the organizer wrote as one.
    expect(mail!.from).toBe(`ans-reply <${own}>`);
    expect(mail!.ics).toContain("METHOD:REPLY");
    expect(mail!.ics).toMatch(/ATTENDEE;[^:]*PARTSTAT=ACCEPTED[^:]*:mailto:ans-reply@example\.com/);
    // Other guests stay out of a reply.
    expect(mail!.ics).not.toContain("third@example.net");

    fetchSpy.mockClear();
    await t.set({ sendSchedulingMessages: true, destroy: [id] });
    expect((await sentMail()).map((m) => m.subject)).toEqual(["Declined: Robotics club"]);
  });

  it("answers one date of a series", async () => {
    const own = "ans-date@example.com";
    const t = await setupCalendar("ans-date", [own]);
    const id = await t.add(imported(own, weekly));
    const list = people("olga@example.org", own, "third@example.net");
    list.x1!.participationStatus = "declined";
    await t.set({
      sendSchedulingMessages: true,
      update: { [id]: { recurrenceOverrides: { "2027-01-19T16:00:00": { participants: list } } } },
    });
    const [mail] = await sentMail();
    expect(mail!.subject).toBe("Declined: Robotics club");
    expect(mail!.ics).toContain("RECURRENCE-ID;TZID=America/New_York:20270119T160000");
    expect((await t.get(id)).participants.x1.participationStatus).toBe("needs-action");
  });

  it("lets a guest change only their own things", async () => {
    const own = "ans-guest@example.com";
    const t = await setupCalendar("ans-guest", [own]);
    const id = await t.add(imported(own, weekly));
    const tryUpdate = async (patch: Record<string, unknown>) =>
      (await t.set({ update: { [id]: patch } })).notUpdated?.[id].type ?? "ok";
    expect(await tryUpdate({ title: "Mine now" })).toBe("forbidden");
    expect(await tryUpdate({ start: "2027-01-12T10:00:00" })).toBe("forbidden");
    expect(await tryUpdate({ "participants/x2/participationStatus": "declined" })).toBe(
      "forbidden",
    );
    expect(await tryUpdate({ organizerCalendarAddress: `mailto:${own}` })).toBe(
      "invalidProperties",
    );
    expect(await tryUpdate({ "recurrenceOverrides/2027-01-19T16:00:00": { title: "x" } })).toBe(
      "forbidden",
    );
    expect(await tryUpdate({ color: "red", alerts: { a: { trigger: { offset: "-PT5M" } } } })).toBe(
      "ok",
    );
    expect(await tryUpdate({ "recurrenceOverrides/2027-01-19T16:00:00": { excluded: true } })).toBe(
      "ok",
    );
    expect((await t.get(id)).sequence).toBe(0);
  });
});
