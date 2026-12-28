import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { expect, vi } from "vitest";
import type { Principal } from "../../src/jmap/types";
import { StoreSql } from "../../src/store/jmap-store/sql";
import { pushHosts } from "../../src/store/push-hosts";
import { nextPushAt } from "../../src/store/push-send";
import { accountStub } from "../../src/store/subscribe";
import { call, resp, setupAccount, testApp, type TestApp } from "./jmap";

export const USING_PUSH = [
  "urn:ietf:params:jmap:core",
  "urn:ietf:params:jmap:mail",
  "urn:ietf:params:jmap:emailpush",
];
export const PUSH_URL = "https://push.example.com/device-1";

/** An account whose app password (`key:test-<accountId>`) exists in D1, as a sender checks it. */
export async function setupPushAccount(accountId: string, addresses: string[]) {
  const account = await setupAccount(accountId, addresses);
  const now = Date.now();
  const { userId } = account.principal;
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)",
    ).bind(userId, accountId, addresses[0]!, now, now),
    env.DB.prepare("UPDATE mail_account SET owner_user_id = ? WHERE id = ?").bind(
      userId,
      accountId,
    ),
    env.DB.prepare(
      "INSERT INTO apikey (id, config_id, reference_id, key, enabled, created_at, updated_at) VALUES (?, 'default', ?, ?, 1, ?, ?)",
    ).bind(`test-${accountId}`, userId, `hash-${accountId}`, now, now),
  ]);
  return account;
}

/** Another app password (`key:<id>`) of the same user. */
export async function anotherCredential(principal: Principal, id: string): Promise<TestApp> {
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO apikey (id, config_id, reference_id, key, enabled, created_at, updated_at) VALUES (?, 'default', ?, ?, 1, ?, ?)",
  )
    .bind(id, principal.userId, `hash-${id}`, now, now)
    .run();
  return testApp({ ...principal, credential: `key:${id}` });
}

type Pushed = { url: string; headers: Headers; body: Record<string, unknown> };

/** Stands in for the push service: records every POST and answers with `answer`. */
export function fakePushService() {
  const pushed: Pushed[] = [];
  const service = {
    pushed,
    answer: () => new Response(null, { status: 201 }),
    /** Pushes of one type, oldest first. */
    of: (type: string) => pushed.map((p) => p.body).filter((b) => b["@type"] === type),
  };
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    pushed.push({
      url,
      headers: new Headers(init.headers),
      body: JSON.parse(init.body as string),
    });
    return service.answer();
  });
  return service;
}

export async function pushSet(
  app: TestApp,
  args: Record<string, unknown>,
  using: string[] = USING_PUSH,
) {
  const r = resp(await call(app, [["PushSubscription/set", args, "s"]], using));
  expect(r).toMatchObject({ name: "PushSubscription/set" });
  return r.args;
}

export async function pushGet(app: TestApp, args: Record<string, unknown> = {}) {
  const r = resp(await call(app, [["PushSubscription/get", args, "g"]], USING_PUSH));
  expect(r.name).toBe("PushSubscription/get");
  return r.args.list as Record<string, unknown>[];
}

/** True when the account's alarm has nothing to do at the current (maybe mocked) time. */
async function atRest(accountId: string): Promise<boolean> {
  return runInDurableObject(accountStub(env, accountId), async (_i, state) => {
    const at = await state.storage.getAlarm();
    if (at !== null) return at > Date.now();
    // Without an alarm, whatever still waits is in the hands of a run under way.
    const parsing = state.storage.sql
      .exec("SELECT 1 FROM email WHERE parse_state = 'pending' LIMIT 1")
      .toArray();
    return parsing.length === 0 && nextPushAt(new StoreSql(state.storage), pushHosts(env)) === null;
  });
}

/** Runs alarms until none is due. The test runtime also fires them on its own meanwhile. */
export async function runDueAlarms(accountId: string): Promise<void> {
  let quiet = 0;
  await vi.waitFor(
    async () => {
      if (await atRest(accountId)) quiet++;
      else {
        quiet = 0;
        await runDurableObjectAlarm(accountStub(env, accountId));
      }
      expect(quiet).toBeGreaterThan(2);
    },
    { timeout: 10_000, interval: 10 },
  );
}

/** Creates a subscription and answers its verification code, as an app does. */
export async function subscribe(
  app: TestApp,
  accountId: string,
  service: ReturnType<typeof fakePushService>,
  props: Record<string, unknown> = {},
): Promise<string> {
  const created = await pushSet(app, {
    create: { k: { deviceClientId: "device-1", url: PUSH_URL, ...props } },
  });
  expect(created.notCreated).toBeNull();
  const id = created.created.k.id as string;
  await runDueAlarms(accountId);
  const code = service
    .of("PushVerification")
    .find((b) => b.pushSubscriptionId === id)?.verificationCode;
  expect(code).toBeTruthy();
  const updated = await pushSet(app, { update: { [id]: { verificationCode: code } } });
  expect(updated.updated).toHaveProperty(id);
  service.pushed.length = 0;
  return id;
}

/** An EmailPushConfig for new mail outside `junkId`, as Bulwark's app asks for it. */
export const notJunk = (accountId: string, junkId: string) => ({
  [accountId]: {
    filter: {
      operator: "AND",
      conditions: [{ notKeyword: "$junk" }, { inMailboxOtherThan: [junkId] }],
    },
    properties: ["id", "threadId"],
    urgency: "high",
  },
});
