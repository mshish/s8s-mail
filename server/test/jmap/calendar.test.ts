/* oxlint-disable typescript/no-explicit-any -- JSON responses are read untyped in tests */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { calls, meeting, run, setupCalendar } from "../helpers/calendar";
import { resp, call } from "../helpers/jmap";

describe("calendar session and calendars", () => {
  it("advertises calendars for every account", async () => {
    const { app, accountId } = await setupCalendar("cal-session", ["cal-session@example.com"]);
    const s = (await (await app.request("/jmap/session", {}, env)).json()) as any;
    const cap = "urn:ietf:params:jmap:calendars";
    expect(s.capabilities[cap]).toEqual({});
    expect(s.primaryAccounts[cap]).toBe(accountId);
    expect(s.accounts[accountId].accountCapabilities[cap]).toMatchObject({
      mayCreateCalendar: true,
    });
    // Without the capability in `using` the methods do not exist.
    const r = await call(app, [["Calendar/get", { accountId, ids: null }, "0"]]);
    expect(resp(r).args.type).toBe("unknownMethod");
  });

  it("starts with one default calendar and keeps one", async () => {
    const { app, accountId, calendarId } = await setupCalendar("cal-default", [
      "cal-default@example.com",
    ]);
    const get = () => run(app, "Calendar/get", { accountId, ids: null });
    const first = await get();
    expect(first.list).toHaveLength(1);
    expect(first.list[0]).toMatchObject({
      isDefault: true,
      isVisible: true,
      myRights: { mayWriteOwn: true, mayWriteAll: false, mayShare: false },
    });

    const created = await run(app, "Calendar/set", {
      accountId,
      create: { a: { name: "School", color: "#ff0000" } },
      onSuccessSetIsDefault: "#a",
    });
    const school = created.created.a.id;
    expect((await get()).list.map((c: any) => [c.name, c.isDefault])).toEqual([
      ["Calendar", false],
      ["School", true],
    ]);
    const changes = await run(app, "Calendar/changes", { accountId, sinceState: first.state });
    expect(changes).toMatchObject({ created: [school], updated: [calendarId], destroyed: [] });

    await run(app, "Calendar/set", { accountId, destroy: [school] });
    expect((await get()).list.map((c: any) => c.isDefault)).toEqual([true]);
    // Deleting the last one is allowed and does not bring back a new one.
    await run(app, "Calendar/set", { accountId, destroy: [calendarId] });
    expect((await get()).list).toEqual([]);
  });

  it("updates settings, whole or by pointer, and refuses bad ones", async () => {
    const { app, accountId, calendarId } = await setupCalendar("cal-update", [
      "cal-update@example.com",
    ]);
    const alert = { "@type": "Alert", trigger: { "@type": "OffsetTrigger", offset: "-PT10M" } };
    const set = (patch: Record<string, unknown>) =>
      run(app, "Calendar/set", { accountId, update: { [calendarId]: patch } });
    expect(
      (await set({ name: "Home", timeZone: "America/New_York", isVisible: false })).notUpdated,
    ).toBeNull();
    expect((await set({ "defaultAlertsWithTime/a": alert })).notUpdated).toBeNull();
    const { list } = await run(app, "Calendar/get", { accountId, ids: [calendarId, "nope"] });
    expect(list[0]).toMatchObject({
      name: "Home",
      isVisible: false,
      timeZone: "America/New_York",
      defaultAlertsWithTime: { a: alert },
    });
    for (const patch of [
      { name: "" },
      { timeZone: "Mars/Base" },
      { shareWith: { p: {} } },
      { nope: 1 },
    ]) {
      expect((await set(patch)).notUpdated[calendarId].type).toBe("invalidProperties");
    }
    const missing = await run(app, "Calendar/set", { accountId, update: { cnope: { name: "x" } } });
    expect(missing.notUpdated.cnope.type).toBe("notFound");
    const [stale] = await calls(app, [["Calendar/set", { accountId, ifInState: "0" }, "0"]]);
    expect(stale![1].type).toBe("stateMismatch");
  });

  it("deletes a calendar with events only when asked to", async () => {
    const t = await setupCalendar("cal-destroy", ["cal-destroy@example.com"]);
    const { app, accountId, calendarId } = t;
    const other = (await run(app, "Calendar/set", { accountId, create: { b: { name: "B" } } }))
      .created.b.id;
    const only = await t.add(meeting());
    const both = await t.add(meeting({ calendarIds: { [calendarId]: true, [other]: true } }));
    const refused = await run(app, "Calendar/set", { accountId, destroy: [calendarId] });
    expect(refused.notDestroyed[calendarId].type).toBe("calendarHasEvent");
    const done = await run(app, "Calendar/set", {
      accountId,
      destroy: [calendarId],
      onDestroyRemoveEvents: true,
    });
    expect(done.destroyed).toEqual([calendarId]);
    expect(await t.get(only)).toBeUndefined();
    expect((await t.get(both)).calendarIds).toEqual({ [other]: true });
  });

  it("lists the account's addresses to organize with and keeps the chosen one", async () => {
    const t = await setupCalendar("cal-ident", ["cal-ident@example.com", "cal-alias@example.org"]);
    const { app, accountId } = t;
    const get = () => run(app, "ParticipantIdentity/get", { accountId, ids: null });
    const before = await get();
    expect(before.list.map((i: any) => [i.calendarAddress, i.isDefault])).toEqual([
      ["mailto:cal-ident@example.com", true],
      ["mailto:cal-alias@example.org", false],
    ]);
    const alias = before.list[1].id;
    const set = await run(app, "ParticipantIdentity/set", {
      accountId,
      onSuccessSetIsDefault: alias,
    });
    expect(set.newState).not.toBe(set.oldState);
    expect((await get()).list.map((i: any) => i.isDefault)).toEqual([false, true]);
    const refused = await run(app, "ParticipantIdentity/set", { accountId, destroy: [alias] });
    expect(refused.notDestroyed[alias].type).toBe("forbidden");
  });
});
