import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accountStub } from "../../src/store/subscribe";
import { deliver, getEmails, stateOf } from "../helpers/ingest";
import { call } from "../helpers/jmap";
import { buildRaw } from "../helpers/mail";
import {
  fakePushService,
  notJunk,
  PUSH_URL,
  pushGet,
  pushSet,
  runDueAlarms,
  setupPushAccount,
  subscribe,
} from "../helpers/push";

const SECOND = 1000;
const DAY = 24 * 60 * 60 * SECOND;

let service: ReturnType<typeof fakePushService>;
beforeEach(() => {
  service = fakePushService();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Moves the clock ahead for the rest of the test. */
function later(ms: number): void {
  const at = Date.now() + ms;
  vi.spyOn(Date, "now").mockReturnValue(at);
}

let n = 0;
const mail = (to: string, subject = "Hello") =>
  deliver(to, buildRaw({ to, subject, messageId: `<push${++n}@example.com>` }));

/** An account with a verified subscription like the one of Bulwark's Android app. */
async function phone(name: string, props?: Record<string, unknown>) {
  const address = `${name}@example.com`;
  const account = await setupPushAccount(name, [address]);
  const id = await subscribe(account.app, account.accountId, service, {
    types: ["Email"],
    emailPush: notJunk(account.accountId, account.box("junk")),
    ...props,
  });
  return { ...account, address, id };
}

const emailIds = (body: Record<string, unknown>) =>
  (body.emails as { id: string }[]).map((e) => e.id);

describe("push delivery", () => {
  it("sends nothing but the code before the subscription is verified", async () => {
    const { app, accountId, box } = await setupPushAccount("pd-1", ["pd1@example.com"]);
    const emailPush = notJunk(accountId, box("junk"));
    const created = await pushSet(app, {
      create: { k: { deviceClientId: "d", url: PUSH_URL, types: null, emailPush } },
    });
    await mail("pd1@example.com");
    await runDueAlarms(accountId);
    expect(service.pushed.map((p) => p.body)).toEqual([
      {
        "@type": "PushVerification",
        pushSubscriptionId: created.created.k.id,
        verificationCode: expect.any(String),
      },
    ]);
    expect(service.pushed[0]!.url).toBe(PUSH_URL);
  });

  it("names a new message once, after its preview is there", async () => {
    const { app, accountId, address, id } = await phone("pd-2");
    await mail(address);
    await runDueAlarms(accountId);
    const [email] = await getEmails(app, accountId, ["id", "threadId", "preview"]);
    expect(email!.preview).toContain("Hello Ana");
    expect(service.pushed.map((p) => p.body)).toEqual([
      {
        "@type": "EmailPush",
        accountId,
        emails: [{ id: email!.id, threadId: email!.threadId }],
        state: await stateOf(app, accountId, "Email"),
      },
    ]);
    const { headers } = service.pushed[0]!;
    expect(headers.get("urgency")).toBe("high");
    expect(Number(headers.get("ttl"))).toBeGreaterThan(0);

    // The EmailPush carried the Email state, so no StateChange follows for the same mail.
    later(10 * 60 * SECOND);
    await runDueAlarms(accountId);
    expect(service.pushed).toHaveLength(1);
    expect(await pushGet(app)).toMatchObject([{ id, verificationCode: expect.any(String) }]);
  });

  it("stays quiet about mail the filter leaves out and mail that was not delivered", async () => {
    const { app, accountId, address, box } = await phone("pd-3", { types: [] });
    // A muted Inbox.
    const [sub] = await pushGet(app);
    const emailPush = notJunk(accountId, box("inbox"));
    await pushSet(app, { update: { [sub!.id as string]: { emailPush } } });
    await mail(address);
    // Drafts saved by another client.
    await call(app, [
      ["Email/set", { accountId, create: { d: { mailboxIds: { [box("drafts")]: true } } } }, "c"],
    ]);
    await runDueAlarms(accountId);
    expect(service.pushed).toEqual([]);
  });

  it("collects other changes into one StateChange", async () => {
    const { app, accountId, address } = await phone("pd-4");
    await mail(address);
    await mail(address);
    await runDueAlarms(accountId);
    service.pushed.length = 0;
    const [a, b] = await getEmails(app, accountId, ["id"]);
    for (const email of [a!, b!]) {
      const update = { [email.id]: { "keywords/$seen": true } };
      await call(app, [["Email/set", { accountId, update }, "u"]]);
    }
    await runDueAlarms(accountId);
    expect(service.pushed).toEqual([]);

    later(20 * SECOND);
    await runDueAlarms(accountId);
    const state = await stateOf(app, accountId, "Email");
    // Only the types the client asked for.
    expect(service.pushed.map((p) => p.body)).toEqual([
      { "@type": "StateChange", changed: { [accountId]: { Email: state } } },
    ]);
  });

  it("sends EmailDelivery at once to a client without an EmailPushConfig", async () => {
    const { accountId, address } = await phone("pd-5", {
      types: ["EmailDelivery"],
      emailPush: null,
    });
    await mail(address);
    await runDueAlarms(accountId);
    expect(service.pushed.map((p) => p.body)).toEqual([
      { "@type": "StateChange", changed: { [accountId]: { EmailDelivery: expect.any(String) } } },
    ]);
  });

  it("waits as long as the push service asks, then sends what piled up in one push", async () => {
    const { app, accountId, address } = await phone("pd-6");
    service.answer = () => new Response(null, { status: 429, headers: { "retry-after": "20" } });
    await mail(address);
    await runDueAlarms(accountId);
    expect(service.pushed).toHaveLength(1);
    await mail(address);
    await mail(address);
    await runDueAlarms(accountId);
    expect(service.pushed).toHaveLength(1);
    // The wait holds up the push only, not the parsing of newer mail.
    const emails = await getEmails(app, accountId, ["id", "preview"]);
    expect(emails.map((e) => e.preview)).not.toContain("");

    service.answer = () => new Response(null, { status: 200 });
    later(21 * SECOND);
    await runDueAlarms(accountId);
    expect(service.pushed).toHaveLength(2);
    expect(emailIds(service.pushed[1]!.body).toSorted()).toEqual(
      emails.map((e) => e.id as string).toSorted(),
    );
  });

  it("tries again after a failure, and leaves out mail that was deleted meanwhile", async () => {
    const { app, accountId, address } = await phone("pd-7", { types: [] });
    service.answer = () => {
      throw new TypeError("network error");
    };
    await mail(address, "one");
    await mail(address, "two");
    await runDueAlarms(accountId);
    expect(service.pushed).toHaveLength(1);
    const emails = await getEmails(app, accountId, ["id", "subject"]);
    const one = emails.find((e) => e.subject === "one")!;
    const two = emails.find((e) => e.subject === "two")!;
    await call(app, [["Email/set", { accountId, destroy: [one.id] }, "x"]]);

    service.answer = () => new Response(null, { status: 200 });
    later(6 * SECOND);
    await runDueAlarms(accountId);
    expect(emailIds(service.pushed[1]!.body)).toEqual([two.id]);
  });

  it("keeps the subscription when the relay has lost the device", async () => {
    const { app, accountId, address, id } = await phone("pd-8", { types: [] });
    service.answer = () => new Response(null, { status: 404 });
    await mail(address);
    await runDueAlarms(accountId);
    later(10 * 60 * SECOND);
    await runDueAlarms(accountId);
    // Not repeated for the same mail; the next one is tried again.
    expect(service.pushed).toHaveLength(1);
    expect(await pushGet(app)).toMatchObject([{ id }]);
    await mail(address);
    await runDueAlarms(accountId);
    expect(service.pushed).toHaveLength(2);
  });

  it("moves the end of a subscription ahead with every delivery", async () => {
    const { app, accountId, address } = await phone("pd-9", {
      expires: new Date(Date.now() + 10 * DAY).toISOString(),
    });
    later(9 * DAY);
    await mail(address);
    await runDueAlarms(accountId);
    const [sub] = await pushGet(app);
    expect(Date.parse(sub!.expires as string) - Date.now()).toBeGreaterThan(9.9 * DAY);

    later(11 * DAY);
    await mail(address);
    await runDueAlarms(accountId);
    expect(service.pushed).toHaveLength(1);
    expect(await pushGet(app)).toEqual([]);
  });

  it("ends when the app password is deleted", async () => {
    const { app, accountId, address } = await phone("pd-10");
    await env.DB.prepare("DELETE FROM apikey WHERE id = ?").bind(`test-${accountId}`).run();
    await mail(address);
    await runDueAlarms(accountId);
    expect(service.pushed).toEqual([]);
    expect(await pushGet(app)).toEqual([]);
  });

  it("serves every device of the account", async () => {
    const { app, accountId, address, box } = await phone("pd-11");
    await subscribe(app, accountId, service, {
      deviceClientId: "device-2",
      url: "https://push.example.com/device-2",
      types: [],
      emailPush: notJunk(accountId, box("junk")),
    });
    await mail(address);
    await runDueAlarms(accountId);
    expect(service.pushed.map((p) => p.url).toSorted()).toEqual([
      PUSH_URL,
      "https://push.example.com/device-2",
    ]);
  });

  it("announces mail whose body cannot be read, only later", async () => {
    const { accountId, address } = await phone("pd-12", { types: [] });
    await mail(address, "lost");
    const stub = accountStub(env, accountId);
    const lost = await runInDurableObject(stub, (_i, state) =>
      state.storage.sql.exec<{ blob: string }>("SELECT blob_id AS blob FROM email").one(),
    );
    await env.BLOBS.delete(`${accountId}/${lost.blob}`);
    await runDueAlarms(accountId);
    expect(service.pushed).toEqual([]);
    later(31 * SECOND);
    await runDueAlarms(accountId);
    expect(service.of("EmailPush")).toHaveLength(1);
  });
});
