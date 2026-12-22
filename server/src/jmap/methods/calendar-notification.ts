import { z } from "zod";
import type { NotificationRow } from "../../store/calendar-types";
import type { MethodContext } from "../context";
import { MethodError } from "../errors";
import type { MethodDef } from "../registry";
import { CAP_CALENDARS, LIMITS, type SetError } from "../types";
import { checkCount, parseDate, utcDate } from "../util";
import { page } from "./calendar-event-get";
import { changesArgs, getArgs, parseArgs, pick } from "./helpers";
import { changesResponse } from "./mailbox";

/** CalendarEventNotification: what changed by mail while the user was not looking (§7). */
function notificationObject(n: NotificationRow) {
  return {
    id: n.id,
    created: utcDate(n.createdAt),
    changedBy: {
      name: n.changedByName ?? n.changedByEmail ?? "",
      email: n.changedByEmail,
      principalId: null,
      calendarAddress: n.changedByEmail ? `mailto:${n.changedByEmail}` : null,
    },
    comment: n.comment,
    type: n.type,
    calendarEventId: n.eventId,
    isDraft: false,
    event: JSON.parse(n.event) as Record<string, unknown>,
    eventPatch: null,
  };
}

async function notificationGet(ctx: MethodContext, raw: Record<string, unknown>) {
  const args = parseArgs(getArgs, raw);
  const accountId = ctx.account(raw);
  if (args.ids) checkCount(args.ids.length, LIMITS.maxObjectsInGet, "ids");
  const r = await ctx.calendarStub(accountId).calendarNotificationGet(args.ids ?? null);
  const props = args.properties ? new Set(args.properties) : null;
  return {
    accountId,
    state: r.state,
    list: r.list.map((n) => pick(notificationObject(n), props)),
    notFound: r.notFound,
  };
}

const utc = z.string().refine((v) => parseDate(v) !== null, "must be a UTCDate");
const queryArgs = z.object({
  accountId: z.string(),
  filter: z
    .strictObject({
      after: utc.nullish(),
      before: utc.nullish(),
      type: z.enum(["created", "updated", "destroyed"]).nullish(),
      calendarEventIds: z.array(z.string()).nullish(),
    })
    .nullish(),
  sort: z
    .array(z.object({ property: z.literal("created"), isAscending: z.boolean().optional() }))
    .max(1)
    .nullish(),
  position: z.number().int().optional(),
  anchor: z.string().nullish(),
  anchorOffset: z.number().int().optional(),
  limit: z.number().int().min(0).nullish(),
  calculateTotal: z.boolean().optional(),
});

async function notificationQuery(ctx: MethodContext, raw: Record<string, unknown>) {
  const args = parseArgs(queryArgs, raw);
  const accountId = ctx.account(raw);
  const f = args.filter;
  const r = await ctx.calendarStub(accountId).calendarNotificationQuery({
    after: f?.after ? parseDate(f.after) : null,
    before: f?.before ? parseDate(f.before) : null,
    type: f?.type ?? null,
    eventIds: f?.calendarEventIds ?? null,
    isAscending: args.sort?.[0]?.isAscending ?? true,
  });
  return {
    accountId,
    queryState: r.queryState,
    canCalculateChanges: false,
    ...page(r.ids, args, LIMITS.maxObjectsInGet),
    ...(args.calculateTotal ? { total: r.ids.length } : {}),
  };
}

const setArgs = z.object({
  accountId: z.string(),
  create: z.record(z.string(), z.unknown()).nullish(),
  update: z.record(z.string(), z.unknown()).nullish(),
  destroy: z.array(z.string()).nullish(),
});

const refuse = (
  map: Record<string, unknown> | null | undefined,
): Record<string, SetError> | null => {
  const keys = Object.keys(map ?? {});
  return keys.length ? Object.fromEntries(keys.map((k) => [k, { type: "forbidden" }])) : null;
};

async function notificationSet(ctx: MethodContext, raw: Record<string, unknown>) {
  const args = parseArgs(setArgs, raw);
  const accountId = ctx.account(raw);
  const destroy = args.destroy ?? [];
  checkCount(destroy.length, LIMITS.maxObjectsInSet, "objects");
  const r = await ctx.calendarStub(accountId).calendarNotificationDestroy(destroy);
  return {
    accountId,
    oldState: r.oldState,
    newState: r.newState,
    created: null,
    updated: null,
    destroyed: r.destroyed.length > 0 ? r.destroyed : null,
    notCreated: refuse(args.create),
    notUpdated: refuse(args.update),
    notDestroyed: r.notFound.length
      ? Object.fromEntries(r.notFound.map((id) => [id, { type: "notFound" }]))
      : null,
  };
}

export const calendarNotificationMethods: Record<string, MethodDef> = {
  "CalendarEventNotification/get": { capability: CAP_CALENDARS, handler: notificationGet },
  "CalendarEventNotification/changes": {
    capability: CAP_CALENDARS,
    handler: async (ctx, raw) => {
      const args = parseArgs(changesArgs, raw);
      return changesResponse(
        ctx,
        ctx.account(raw),
        "CalendarEventNotification",
        args.sinceState,
        args.maxChanges,
      );
    },
  },
  "CalendarEventNotification/query": { capability: CAP_CALENDARS, handler: notificationQuery },
  "CalendarEventNotification/queryChanges": {
    capability: CAP_CALENDARS,
    handler: async () => {
      throw new MethodError("cannotCalculateChanges", "Run CalendarEventNotification/query again");
    },
  },
  "CalendarEventNotification/set": { capability: CAP_CALENDARS, handler: notificationSet },
};
