/* oxlint-disable typescript/no-explicit-any -- JSON responses are read untyped in tests */
import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { expect, vi } from "vitest";
import type { Participant } from "../../src/calendar/types";
import { handleEmail } from "../../src/mail/ingest";
import { accountStub } from "../../src/store/subscribe";
import { call, setupAccount, type Call, type TestApp } from "./jmap";
import { fetchSpy } from "./jmap-send";
import { ctx, fakeMessage } from "./mail";

/** What the webmail sends with every calendar call. */
export const USING_CALENDARS = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:calendars"];

/** The arguments of one method response; fails on a method error. */
export async function run(
  app: TestApp,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, any>> {
  const r = await calls(app, [[name, args, "0"]]);
  expect(r[0]![0], JSON.stringify(r[0])).toBe(name);
  return r[0]![1];
}

export async function calls(app: TestApp, list: Call[]) {
  return (await call(app, list, USING_CALENDARS)).methodResponses;
}

export async function setupCalendar(accountId: string, addresses: string[]) {
  const base = await setupAccount(accountId, addresses);
  const { list } = await run(base.app, "Calendar/get", { accountId, ids: null });
  const calendarId = list[0].id as string;
  const set = (args: Record<string, unknown>) =>
    run(base.app, "CalendarEvent/set", { accountId, ...args });
  return {
    ...base,
    calendarId,
    set,
    /** Creates one event and returns its id. */
    async add(event: Record<string, unknown>, send = false): Promise<string> {
      const r = await set({
        sendSchedulingMessages: send,
        create: { e: { calendarIds: { [calendarId]: true }, ...event } },
      });
      expect(r.notCreated).toBeNull();
      return r.created.e.id;
    },
    async get(id: string): Promise<Record<string, any>> {
      const r = await run(base.app, "CalendarEvent/get", { accountId, ids: [id] });
      return r.list[0];
    },
    async notifications(): Promise<Record<string, any>[]> {
      const r = await run(base.app, "CalendarEventNotification/get", { accountId, ids: null });
      return r.list;
    },
  };
}

export const meeting = (extra: Record<string, unknown> = {}) => ({
  "@type": "Event",
  title: "Robotics club",
  start: "2027-01-12T16:00:00",
  duration: "PT1H",
  timeZone: "America/New_York",
  ...extra,
});

export const people = (...addresses: string[]): Record<string, Participant> =>
  Object.fromEntries(
    addresses.map((a, i) => [
      `x${i}`,
      {
        "@type": "Participant",
        name: a.split("@")[0]!,
        calendarAddress: `mailto:${a}`,
        roles: { attendee: true, ...(i === 0 ? { owner: true } : {}) },
        participationStatus: i === 0 ? "accepted" : "needs-action",
        expectReply: i !== 0,
      },
    ]),
  );

/** Messages handed to the (stubbed) Mailgun API: recipients, headers and unfolded calendar. */
export async function sentMail() {
  const out: { to: string[]; subject: string; from: string; ics: string }[] = [];
  for (const [, init] of fetchSpy.mock.calls as [unknown, RequestInit][]) {
    const form = init.body as FormData;
    const raw = await (form.get("message") as File).text();
    const header = (name: string) =>
      new RegExp(`^${name}: (.*)$`, "im").exec(raw)?.[1]?.trim() ?? "";
    const part =
      /Content-Type: text\/calendar[\s\S]*?\r\n\r\n([\s\S]*?)\r\n--/i.exec(raw)?.[1] ?? "";
    const encoded = /Content-Type: text\/calendar[\s\S]*?\r\n\r\n/i.exec(raw)?.[0] ?? "";
    const ics = /base64/i.test(encoded)
      ? new TextDecoder().decode(
          Uint8Array.from(atob(part.replace(/\s/g, "")), (c) => c.charCodeAt(0)),
        )
      : part;
    out.push({
      to: form.getAll("to") as string[],
      subject: header("Subject"),
      from: header("From"),
      ics: ics.replace(/\r?\n[ \t]/g, ""),
    });
  }
  return out;
}

export type Invite = {
  method: "REQUEST" | "CANCEL" | "REPLY" | "PUBLISH" | "COUNTER";
  uid: string;
  organizer: string;
  attendees?: [address: string, status?: string][];
  sequence?: number;
  /** Seconds, only the order matters. */
  stamp?: number;
  /** Extra or replacing VEVENT lines. */
  lines?: string[];
  start?: string;
};

/** iCalendar text as a calendar server would send it. */
export function invite(o: Invite): string {
  const stamp = new Date(Date.UTC(2027, 0, 1, 0, 0, o.stamp ?? 0));
  const start = o.start ?? "DTSTART;TZID=America/New_York:20270112T160000";
  return [
    "BEGIN:VCALENDAR",
    "PRODID:-//Example//EN",
    "VERSION:2.0",
    `METHOD:${o.method}`,
    "BEGIN:VEVENT",
    `UID:${o.uid}`,
    `DTSTAMP:${stamp.toISOString().replace(/[-:]|\.\d{3}/g, "")}`,
    `SEQUENCE:${o.sequence ?? 0}`,
    start,
    "DURATION:PT1H",
    "SUMMARY:Science fair",
    `ORGANIZER;CN=Olga:mailto:${o.organizer}`,
    ...(o.attendees ?? []).map(
      ([a, s]) =>
        `ATTENDEE;CN=${a.split("@")[0]};PARTSTAT=${s ?? "NEEDS-ACTION"};RSVP=TRUE:mailto:${a}`,
    ),
    ...(o.lines ?? []),
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");
}

/** Authentication-Results as Email Routing writes them, for a passing or failing sender. */
export const authPass = (domain: string) =>
  `mx.cloudflare.net; dkim=pass header.d=${domain} header.s=s1; dmarc=pass header.from=${domain} policy.dmarc=none; spf=pass smtp.mailfrom=bounce@${domain}`;
export const AUTH_FAIL =
  "mx.cloudflare.net; dkim=none; dmarc=fail header.from=example.org; spf=none";

export function calendarMail(o: {
  from: string;
  to: string;
  ics: string;
  auth?: string | null;
}): string {
  const domain = o.from.replace(/.*@|>.*/g, "");
  const auth = o.auth === undefined ? authPass(domain) : o.auth;
  const method = /METHOD:(\w+)/.exec(o.ics)![1];
  return [
    ...(auth ? [`Authentication-Results: ${auth}`] : []),
    `From: ${o.from}`,
    `To: ${o.to}`,
    "Subject: Invitation",
    `Message-ID: <${crypto.randomUUID()}@example.org>`,
    "MIME-Version: 1.0",
    'Content-Type: multipart/alternative; boundary="b"',
    "",
    "--b",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "You are invited.",
    "--b",
    `Content-Type: text/calendar; charset=utf-8; method=${method}`,
    "",
    o.ics,
    "--b--",
    "",
  ].join("\r\n");
}

/** Delivers mail through the real handler and runs the alarm until all deferred work is done. */
export async function receive(accountId: string, to: string, raw: string): Promise<void> {
  const { message } = fakeMessage(to, raw);
  await handleEmail(message, env, ctx);
  const stub = accountStub(env, accountId);
  await vi.waitFor(async () => {
    await runDurableObjectAlarm(stub);
    const left = await runInDurableObject(
      stub,
      (_i, state) =>
        state.storage.sql
          .exec<{ n: number }>(
            "SELECT (SELECT count(*) FROM email WHERE parse_state = 'pending') + (SELECT count(*) FROM itip_pending) AS n",
          )
          .one().n,
    );
    expect(left).toBe(0);
  });
}
