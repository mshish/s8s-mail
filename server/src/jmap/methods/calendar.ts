import { z } from "zod";
import { applyPatch } from "../../calendar/json";
import { isZone } from "../../calendar/tz";
import type { CalendarFields, CalendarRow } from "../../store/calendar-types";
import type { MethodContext } from "../context";
import { MethodError } from "../errors";
import type { MethodDef } from "../registry";
import { CAP_CALENDARS, LIMITS, type SetError } from "../types";
import { checkCount } from "../util";
import { changesArgs, getArgs, parseArgs, pick } from "./helpers";
import { changesResponse } from "./mailbox";

/**
 * The same for every calendar: they belong to the account and cannot be shared. `mayWriteAll`
 * is false so that the webmail offers answers, not editing, on events others organize.
 */
const MY_RIGHTS = {
  mayReadFreeBusy: true,
  mayReadItems: true,
  mayWriteAll: false,
  mayWriteOwn: true,
  mayUpdatePrivate: true,
  mayRSVP: true,
  mayShare: false,
  mayDelete: true,
};

function calendarObject(c: CalendarRow) {
  return { ...c, shareWith: null, myRights: MY_RIGHTS };
}

async function calendarGet(ctx: MethodContext, raw: Record<string, unknown>) {
  const args = parseArgs(getArgs, raw);
  const accountId = ctx.account(raw);
  if (args.ids) checkCount(args.ids.length, LIMITS.maxObjectsInGet, "ids");
  const ids = args.ids?.map((i) => ctx.resolveId(i)) ?? null;
  const r = await ctx.calendarStub(accountId).calendarGet(ids);
  const props = args.properties ? new Set(args.properties) : null;
  return {
    accountId,
    state: r.state,
    list: r.list.map((c) => pick(calendarObject(c), props)),
    notFound: r.notFound,
  };
}

async function calendarChanges(ctx: MethodContext, raw: Record<string, unknown>) {
  const args = parseArgs(changesArgs, raw);
  return changesResponse(ctx, ctx.account(raw), "Calendar", args.sinceState, args.maxChanges);
}

const alerts = z
  .record(z.string(), z.record(z.string(), z.unknown()))
  .nullable()
  .refine((v) => JSON.stringify(v).length < 10_000, "too large");
const fields = z.strictObject({
  name: z.string().trim().min(1).max(255),
  description: z.string().max(4096).nullable().optional(),
  color: z.string().max(64).nullable().optional(),
  sortOrder: z.number().int().min(0).max(2_147_483_647).optional(),
  isSubscribed: z.boolean().optional(),
  isVisible: z.boolean().optional(),
  includeInAvailability: z.enum(["all", "attending", "none"]).optional(),
  defaultAlertsWithTime: alerts.optional(),
  defaultAlertsWithoutTime: alerts.optional(),
  timeZone: z.string().refine(isZone, "unknown time zone").nullable().optional(),
  // Sharing is not supported; an empty value is what the server answers itself.
  shareWith: z.null().optional(),
});

const setArgs = z.object({
  accountId: z.string(),
  ifInState: z.string().nullish(),
  create: z.record(z.string(), z.record(z.string(), z.unknown())).nullish(),
  update: z.record(z.string(), z.record(z.string(), z.unknown())).nullish(),
  destroy: z.array(z.string()).nullish(),
  onDestroyRemoveEvents: z.boolean().nullish(),
  onSuccessSetIsDefault: z.string().nullish(),
});

function invalid(error: z.ZodError): SetError {
  const properties = error.issues.flatMap((i) =>
    i.code === "unrecognized_keys" ? i.keys : [String(i.path[0] ?? "")],
  );
  return {
    type: "invalidProperties",
    properties: [...new Set(properties)],
    description: error.issues[0]?.message ?? "Invalid properties",
  };
}

const orNull = <T extends object>(o: T): T | null => (Object.keys(o).length > 0 ? o : null);

/** Whole values for keys such as `defaultAlertsWithTime/x`, which patch inside a property. */
async function resolvePointers(
  ctx: MethodContext,
  accountId: string,
  id: string,
  patch: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
  const roots = new Set(
    Object.keys(patch).flatMap((k) => (k.includes("/") ? [k.split("/", 1)[0]!] : [])),
  );
  if (roots.size === 0) return patch;
  const current = (await ctx.calendarStub(accountId).calendarGet([id])).list[0] ?? {};
  const patched = applyPatch(current as Record<string, unknown>, patch);
  if (!patched) return null;
  const whole = Object.entries(patch).filter(([k]) => !k.includes("/"));
  return {
    ...Object.fromEntries(whole),
    ...Object.fromEntries([...roots].map((r) => [r, patched[r]])),
  };
}

async function calendarSet(ctx: MethodContext, raw: Record<string, unknown>) {
  const args = parseArgs(setArgs, raw);
  const accountId = ctx.account(raw);
  const creates = Object.entries(args.create ?? {});
  const updates = Object.entries(args.update ?? {});
  const destroy = args.destroy ?? [];
  checkCount(creates.length + updates.length + destroy.length, LIMITS.maxObjectsInSet, "objects");

  const notCreated: Record<string, SetError> = {};
  const notUpdated: Record<string, SetError> = {};
  const create: { key: string; fields: CalendarFields & { name: string } }[] = [];
  const update: { id: string; fields: CalendarFields }[] = [];
  for (const [key, object] of creates) {
    const r = fields.safeParse(object);
    if (!r.success) {
      notCreated[key] = invalid(r.error);
      continue;
    }
    const { shareWith: _, ...rest } = r.data;
    create.push({ key, fields: rest });
  }
  for (const [rawId, patch] of updates) {
    const id = ctx.resolveId(rawId);
    const whole = await resolvePointers(ctx, accountId, id, patch);
    const r = whole ? fields.partial().safeParse(whole) : null;
    if (!r?.success) {
      notUpdated[rawId] = r ? invalid(r.error) : { type: "invalidPatch" };
      continue;
    }
    const { shareWith: _, ...rest } = r.data;
    update.push({ id, fields: rest });
  }
  const failed = Object.keys(notCreated).length + Object.keys(notUpdated).length > 0;
  const r = await ctx.calendarStub(accountId).calendarSet({
    accountId,
    ifInState: args.ifInState ?? null,
    create,
    update,
    destroy: destroy.map((i) => ctx.resolveId(i)),
    onDestroyRemoveEvents: args.onDestroyRemoveEvents ?? false,
    setDefault: failed ? null : (args.onSuccessSetIsDefault ?? null),
  });
  if (!r.ok) throw new MethodError(r.error.type, r.error.description);
  for (const [key, c] of Object.entries(r.created)) ctx.createdIds.set(key, c.id);
  return {
    accountId,
    oldState: r.oldState,
    newState: r.newState,
    created: orNull(
      Object.fromEntries(Object.entries(r.created).map(([k, c]) => [k, calendarObject(c)])),
    ),
    updated: orNull(Object.fromEntries(r.updated.map((id) => [id, null]))),
    destroyed: r.destroyed.length > 0 ? r.destroyed : null,
    notCreated: orNull({ ...notCreated, ...r.notCreated }),
    notUpdated: orNull({ ...notUpdated, ...r.notUpdated }),
    notDestroyed: orNull(r.notDestroyed),
  };
}

export const calendarMethods: Record<string, MethodDef> = {
  "Calendar/get": { capability: CAP_CALENDARS, handler: calendarGet },
  "Calendar/changes": { capability: CAP_CALENDARS, handler: calendarChanges },
  "Calendar/set": { capability: CAP_CALENDARS, handler: calendarSet },
};
