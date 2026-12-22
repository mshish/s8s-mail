import { z } from "zod";
import { buildSchedulingMail } from "../../calendar/imip";
import type { SchedulingMessage } from "../../calendar/types";
import { errorFields } from "../../log";
import { getSendProvider, SendError } from "../../send";
import { newId, randomHex } from "../../store/blob";
import type { EventSetParams } from "../../store/calendar-types";
import type { StoreError } from "../../store/jmap-types";
import type { MethodContext } from "../context";
import { MethodError } from "../errors";
import type { MethodDef } from "../registry";
import { CAP_CALENDARS, LIMITS, type SetError } from "../types";
import { checkCount } from "../util";
import { parseArgs } from "./helpers";
import { loadIdentities } from "./identity";
import { defaultAddress } from "./participant-identity";

/** The ids this server gives events. */
const EVENT_ID = /^v[0-9a-f]{24}$/;
/** Calendar mail per call: each is a subrequest, and Workers Free allows 50. */
const MAX_MESSAGES = 20;

const setArgs = z.object({
  accountId: z.string(),
  ifInState: z.string().nullish(),
  create: z.record(z.string(), z.record(z.string(), z.unknown())).nullish(),
  update: z.record(z.string(), z.record(z.string(), z.unknown())).nullish(),
  destroy: z.array(z.string()).nullish(),
  sendSchedulingMessages: z.boolean().nullish(),
});

/** `calendarIds` may name a calendar created earlier in the same request. */
function resolveCalendars(ctx: MethodContext, object: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(object)) {
    if (k === "calendarIds" && v !== null && typeof v === "object") {
      out[k] = Object.fromEntries(Object.entries(v).map(([id, on]) => [ctx.resolveId(id), on]));
    } else if (k.startsWith("calendarIds/")) {
      out[`calendarIds/${ctx.resolveId(k.slice(12))}`] = v;
    } else {
      out[k] = v;
    }
  }
  return out;
}

const refusal = (description: string): StoreError => ({ type: "forbidden", description });

async function sendOne(env: Env, m: SchedulingMessage, now: number): Promise<void> {
  const provider = getSendProvider(env, m.from.email);
  if (m.to.length > provider.maxRecipients) {
    throw new SendError(`At most ${provider.maxRecipients} guests can be invited`, false);
  }
  const mail = await buildSchedulingMail(m, now);
  await provider.send({
    mailFrom: m.from.email,
    rcptTo: m.to.map((t) => t.email),
    raw: mail.raw,
  });
}

/**
 * Sends what a change calls for. Returns the entries whose mail could not be sent: those are
 * not saved, so the user is never told that guests know something they do not.
 */
async function sendAll(
  env: Env,
  messages: SchedulingMessage[],
  /** The account's addresses with the name of each. */
  own: ReadonlyMap<string, string>,
  now: number,
): Promise<Record<string, StoreError>> {
  const refuse: Record<string, StoreError> = {};
  if (messages.length > MAX_MESSAGES) {
    for (const m of messages) {
      refuse[m.key] = refusal("This change needs too many messages at once; change fewer dates");
    }
    return refuse;
  }
  const byKey = new Map<string, SchedulingMessage[]>();
  for (const m of messages) byKey.set(m.key, [...(byKey.get(m.key) ?? []), m]);
  for (const [key, list] of byKey) {
    let sent = 0;
    for (const m of list) {
      try {
        const { email } = m.from;
        if (!own.has(email)) throw new SendError("Not one of your addresses", false);
        // Other calendars often write the address where the name belongs.
        const known = m.from.name && m.from.name.toLowerCase() !== email;
        const from = known ? m.from : { email, name: own.get(email) || null };
        await sendOne(env, { ...m, from }, now);
        sent++;
      } catch (err) {
        if (!(err instanceof SendError)) throw err;
        console.error({ msg: "calendar mail not sent", kind: m.kind, ...errorFields(err) });
        // Once somebody was told, the change has to be saved.
        if (sent > 0) break;
        refuse[key] = refusal(`The invitation could not be sent: ${err.message}`);
        break;
      }
    }
  }
  return refuse;
}

const orNull = <T extends object>(o: T): T | null => (Object.keys(o).length > 0 ? o : null);

async function eventSet(ctx: MethodContext, raw: Record<string, unknown>) {
  const args = parseArgs(setArgs, raw);
  const accountId = ctx.account(raw);
  const creates = Object.entries(args.create ?? {});
  const updates = Object.entries(args.update ?? {});
  const destroy = (args.destroy ?? []).map((i) => ctx.resolveId(i));
  checkCount(creates.length + updates.length + destroy.length, LIMITS.maxObjectsInSet, "objects");

  const notUpdated: Record<string, SetError> = {};
  const update: EventSetParams["update"] = [];
  for (const [rawId, patch] of updates) {
    const id = ctx.resolveId(rawId);
    if (EVENT_ID.test(id)) {
      update.push({ id, patch: resolveCalendars(ctx, patch) });
      continue;
    }
    // Not `notFound`: Bulwark takes that as a sign that the server has ids for single dates of
    // a series, and then leaves expanding to the server.
    notUpdated[rawId] = {
      type: "invalidProperties",
      properties: ["id"],
      description: "Not the id of an event on this server",
    };
  }

  const stub = ctx.calendarStub(accountId);
  const addresses = (await ctx.accountAddresses(accountId)).map((a) => a.address);
  const first = await defaultAddress(ctx, accountId);
  const now = Date.now();
  const params: EventSetParams = {
    accountId,
    own: first ? [first, ...addresses.filter((a) => a !== first)] : addresses,
    now,
    ifInState: args.ifInState ?? null,
    create: creates.map(([key, object]) => ({
      key,
      id: newId("v"),
      uid: `${randomHex(16)}@${(first ?? "localhost").split("@").pop()}`,
      object: resolveCalendars(ctx, object),
    })),
    update,
    destroy,
    sendSchedulingMessages: args.sendSchedulingMessages ?? false,
    dryRun: false,
    refuse: {},
  };
  if (params.sendSchedulingMessages) {
    const plan = await stub.calendarEventSet({ ...params, dryRun: true });
    if (!plan.ok) throw new MethodError(plan.error.type, plan.error.description);
    if (plan.messages.length > 0) {
      const { list } = await loadIdentities(ctx, accountId);
      const own = new Map(list.map((i) => [i.email, i.name]));
      params.refuse = await sendAll(ctx.env, plan.messages, own, now);
      params.ifInState = null; // checked above; guests know by now
    }
  }
  const r = await stub.calendarEventSet(params);
  if (!r.ok) throw new MethodError(r.error.type, r.error.description);
  for (const [key, object] of Object.entries(r.created)) {
    ctx.createdIds.set(key, object.id as string);
  }
  return {
    accountId,
    oldState: r.oldState,
    newState: r.newState,
    created: orNull(r.created),
    updated: orNull(r.updated),
    destroyed: r.destroyed.length > 0 ? r.destroyed : null,
    notCreated: orNull(r.notCreated),
    notUpdated: orNull({ ...notUpdated, ...r.notUpdated }),
    notDestroyed: orNull(r.notDestroyed),
  };
}

export const calendarEventSetMethods: Record<string, MethodDef> = {
  "CalendarEvent/set": { capability: CAP_CALENDARS, handler: eventSet },
};
