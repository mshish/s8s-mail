import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { call, resp, testApp, USING } from "../helpers/jmap";
import {
  anotherCredential,
  fakePushService,
  notJunk,
  PUSH_URL,
  pushGet,
  pushSet,
  setupPushAccount,
  subscribe,
} from "../helpers/push";

const DAY = 24 * 60 * 60 * 1000;
const device = { deviceClientId: "device-1", url: PUSH_URL };

beforeEach(() => void fakePushService());
afterEach(() => vi.unstubAllGlobals());

describe("PushSubscription", () => {
  it("creates, reads back, extends and destroys a subscription", async () => {
    const { app, accountId, box } = await setupPushAccount("ps-1", ["ps1@example.com"]);
    const emailPush = notJunk(accountId, box("junk"));
    const r = await pushSet(app, { create: { k: { ...device, types: [], emailPush } } });
    const { id, expires } = r.created.k;
    expect(Date.parse(expires) - Date.now()).toBeGreaterThan(89 * DAY);

    expect(await pushGet(app)).toEqual([
      { id, deviceClientId: "device-1", verificationCode: null, expires, types: [], emailPush },
    ]);
    expect(await pushGet(app, { ids: [id], properties: ["types"] })).toEqual([{ id, types: [] }]);

    const soon = new Date(Date.now() + DAY).toISOString();
    const updated = await pushSet(app, {
      update: { [id]: { expires: soon, types: ["Email"], emailPush: null } },
    });
    expect(Date.parse(updated.updated[id].expires)).toBeLessThanOrEqual(Date.parse(soon));
    expect(await pushGet(app)).toMatchObject([{ id, types: ["Email"], emailPush: null }]);

    expect((await pushSet(app, { destroy: [id, "nope"] })).destroyed).toEqual([id]);
    expect(await pushGet(app)).toEqual([]);
    const gone = await pushSet(app, { update: { [id]: { expires: null } }, destroy: [id] });
    expect(gone.notUpdated[id].type).toBe("notFound");
    expect(gone.notDestroyed[id].type).toBe("notFound");
  });

  it("limits the lifetime to 90 days", async () => {
    const { app } = await setupPushAccount("ps-2", ["ps2@example.com"]);
    const expires = new Date(Date.now() + 400 * DAY).toISOString();
    const r = await pushSet(app, { create: { k: { ...device, expires } } });
    expect(Date.parse(r.created.k.expires) - Date.now()).toBeLessThanOrEqual(90 * DAY);
  });

  it("only posts to listed push services over https", async () => {
    const { app } = await setupPushAccount("ps-3", ["ps3@example.com"]);
    const urls = [
      "http://push.example.com/x",
      "https://push.example.com:8443/x",
      "https://user:pw@push.example.com/x",
      "https://push.example.com.evil.example/x",
      "https://127.0.0.1/x",
      "not a url",
    ];
    const create = Object.fromEntries(urls.map((url, i) => [`k${i}`, { ...device, url }]));
    const r = await pushSet(app, { create });
    expect(r.created).toBeNull();
    for (const key of Object.keys(create)) {
      expect(r.notCreated[key]).toMatchObject({ type: "invalidProperties", properties: ["url"] });
    }
    const ok = await pushSet(app, {
      create: { k: { ...device, url: "https://other.example.net/a?b=c" } },
    });
    expect(ok.created.k.id).toBeTruthy();
  });

  it("refuses every url while push is off", async () => {
    const { app } = await setupPushAccount("ps-4", ["ps4@example.com"]);
    const res = await app.request(
      "/jmap/api",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          using: USING,
          methodCalls: [["PushSubscription/set", { create: { k: device } }, "s"]],
        }),
      },
      { ...env, PUSH_HOSTS: "" },
    );
    const body = (await res.json()) as Awaited<ReturnType<typeof call>>;
    expect(body.methodResponses[0]![1].notCreated.k.properties).toEqual(["url"]);
  });

  it("names the property that is wrong", async () => {
    const { app, accountId } = await setupPushAccount("ps-5", ["ps5@example.com"]);
    const push = (config: unknown, id = accountId) => ({ emailPush: { [id]: config } });
    const cases: [Record<string, unknown>, string][] = [
      [{ deviceClientId: "" }, "deviceClientId"],
      [{ keys: { p256dh: "x", auth: "y" } }, "keys"],
      [{ expires: "2020-01-01T00:00:00Z" }, "expires"],
      [{ types: "Email" }, "types"],
      [{ surprise: 1 }, "surprise"],
      [push({}, "someone-else"), "emailPush/someone-else"],
      [push({ filter: { sparkle: true } }), `emailPush/${accountId}/filter`],
      // Nothing readable leaves the server unencrypted.
      [push({ properties: ["id", "subject"] }), `emailPush/${accountId}/properties`],
      [push({ urgency: "asap" }), `emailPush/${accountId}/urgency`],
    ];
    for (const [props, property] of cases) {
      const r = await pushSet(app, { create: { k: { ...device, ...props } } });
      expect(r.notCreated?.k).toMatchObject({ type: "invalidProperties", properties: [property] });
    }
    const id = (await pushSet(app, { create: { k: device } })).created.k.id;
    const moved = await pushSet(app, { update: { [id]: { url: "https://push.example.com/2" } } });
    expect(moved.notUpdated[id].properties).toEqual(["url"]);
    const guessed = await pushSet(app, { update: { [id]: { verificationCode: "guess" } } });
    expect(guessed.notUpdated[id].properties).toEqual(["verificationCode"]);
  });

  it("keeps url and keys to itself", async () => {
    const { app } = await setupPushAccount("ps-6", ["ps6@example.com"]);
    const r = await call(app, [["PushSubscription/get", { properties: ["url"] }, "g"]]);
    expect(resp(r)).toMatchObject({ name: "error", args: { type: "forbidden" } });
  });

  it("knows emailPush only when the request names the capability", async () => {
    const { app, accountId, box } = await setupPushAccount("ps-7", ["ps7@example.com"]);
    const emailPush = notJunk(accountId, box("junk"));
    const r = await pushSet(app, { create: { k: { ...device, emailPush } } }, USING);
    expect(r.notCreated.k.properties).toEqual(["emailPush"]);
    await pushSet(app, { create: { k: { ...device, emailPush } } });
    const got = resp(await call(app, [["PushSubscription/get", {}, "g"]], USING)).args.list[0];
    expect(got).not.toHaveProperty("emailPush");
  });

  it("shows a subscription only to the credentials that made it", async () => {
    const { app, principal } = await setupPushAccount("ps-8", ["ps8@example.com"]);
    const { id } = (await pushSet(app, { create: { k: device } })).created.k;
    const other = testApp({ ...principal, credential: "key:another" });
    expect(await pushGet(other)).toEqual([]);
    const r = await pushSet(other, { destroy: [id] });
    expect(r.notDestroyed[id].type).toBe("notFound");
    expect(await pushGet(app)).toHaveLength(1);

    const none = testApp({ ...principal, credential: null });
    const refused = await call(none, [["PushSubscription/set", { create: { k: device } }, "s"]]);
    expect(resp(refused)).toMatchObject({ name: "error", args: { type: "forbidden" } });
  });

  it("replaces the subscription of an earlier sign-in once the same address is verified", async () => {
    const service = fakePushService();
    const { app, principal, accountId } = await setupPushAccount("ps-10", ["ps10@example.com"]);
    const old = await subscribe(app, accountId, service);
    const elsewhere = `${PUSH_URL}-2`;
    const phone = await anotherCredential(principal, "phone");
    await subscribe(phone, accountId, service, { url: elsewhere });
    const again = await anotherCredential(principal, "again");
    // Knowing the address is not enough: the push that carries the code has to arrive there.
    const { id } = (await pushSet(again, { create: { k: device } })).created.k;
    await pushSet(again, { update: { [id]: { verificationCode: "guess" } } });
    expect(await pushGet(app)).toMatchObject([{ id: old }]);
    await subscribe(again, accountId, service);
    expect(await pushGet(app)).toEqual([]);
    expect(await pushGet(phone)).toHaveLength(1);
  });

  it("allows 20 subscriptions per account", async () => {
    const { app } = await setupPushAccount("ps-9", ["ps9@example.com"]);
    const create = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`k${i}`, device]));
    const r = await pushSet(app, { create });
    expect(Object.keys(r.created)).toHaveLength(20);
    expect(r.notCreated.k20.type).toBe("overQuota");
  });
});
