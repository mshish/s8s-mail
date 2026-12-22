import { z } from "zod";
import { instants } from "../../calendar/bounds";
import { isOrigin } from "../../calendar/participants";
import { isZone, LOCAL_DATE_TIME, localMs, localToUtc, utcString } from "../../calendar/tz";
import type { JSEvent } from "../../calendar/types";
import type { EventCondition, EventFilter, EventRow } from "../../store/calendar-types";
import type { MethodContext } from "../context";
import { MethodError } from "../errors";
import type { MethodDef } from "../registry";
import { CAP_CALENDARS, LIMITS } from "../types";
import { checkCount } from "../util";
import { changesArgs, getArgs, parseArgs, pick } from "./helpers";
import { changesResponse } from "./mailbox";

const zoneArg = z.string().refine(isZone, "unknown time zone").nullish();

/** The JMAP object of a stored event. `zone` places floating times (utcStart, utcEnd). */
export function eventObject(
  row: EventRow,
  own: ReadonlySet<string>,
  props: ReadonlySet<string> | null,
  zone: string | null | undefined,
) {
  const event = JSON.parse(row.data) as JSEvent;
  const full: Record<string, unknown> = {
    ...event,
    id: row.id,
    baseEventId: null,
    calendarIds: Object.fromEntries(row.calendarIds.map((c) => [c, true])),
    isDraft: row.isDraft,
    isOrigin: isOrigin(event, own),
  };
  // Computed only on request (§5: not part of the default properties).
  if (props?.has("utcStart") || props?.has("utcEnd")) {
    const at = instants({ ...event, timeZone: event.timeZone ?? zone ?? "Etc/UTC" });
    if (at) {
      full.utcStart = utcString(at.start);
      full.utcEnd = utcString(at.end);
    }
  }
  return pick(full, props);
}

const eventGetArgs = getArgs.extend({ timeZone: zoneArg });

async function eventGet(ctx: MethodContext, raw: Record<string, unknown>) {
  const args = parseArgs(eventGetArgs, raw);
  const accountId = ctx.account(raw);
  if (args.ids) checkCount(args.ids.length, LIMITS.maxObjectsInGet, "ids");
  const [r, addresses] = await Promise.all([
    ctx
      .calendarStub(accountId)
      .calendarEventGet(args.ids?.map((i) => ctx.resolveId(i)) ?? null, LIMITS.maxObjectsInGet),
    ctx.accountAddresses(accountId),
  ]);
  if (r.tooMany)
    throw new MethodError("requestTooLarge", "Use CalendarEvent/query and pages of ids");
  const own = new Set(addresses.map((a) => a.address));
  // Unknown names are left out, not refused: clients also ask for properties of older drafts.
  const props = args.properties ? new Set(args.properties) : null;
  return {
    accountId,
    state: r.state,
    list: r.list.map((e) => eventObject(e, own, props, args.timeZone)),
    notFound: r.notFound,
  };
}

async function eventChanges(ctx: MethodContext, raw: Record<string, unknown>) {
  const args = parseArgs(changesArgs, raw);
  return changesResponse(ctx, ctx.account(raw), "CalendarEvent", args.sinceState, args.maxChanges);
}

const localDate = z.string().regex(LOCAL_DATE_TIME, "must be a LocalDateTime");
const text = z.string().max(1000);
const condition = z.strictObject({
  inCalendar: z.string().nullish(),
  after: localDate.nullish(),
  before: localDate.nullish(),
  text: text.nullish(),
  title: text.nullish(),
  description: text.nullish(),
  location: text.nullish(),
  owner: text.nullish(),
  attendee: text.nullish(),
  participant: text.nullish(),
  uid: z.string().nullish(),
});

/** Conditions in one filter; each binds a few of the 100 parameters SQL allows per statement. */
const MAX_CONDITIONS = 20;
const MAX_WORDS = 4;

type FilterState = { count: number; zone: string };

function words(value: string | null | undefined): string[] | undefined {
  return value?.toLowerCase().split(/\s+/).filter(Boolean).slice(0, MAX_WORDS);
}

function readCondition(ctx: MethodContext, value: unknown, state: FilterState): EventCondition {
  const r = condition.safeParse(value);
  if (!r.success) {
    const unknown = r.error.issues.find((i) => i.code === "unrecognized_keys");
    if (unknown) throw new MethodError("unsupportedFilter", unknown.message);
    throw new MethodError("invalidArguments", `filter: ${r.error.issues[0]?.message}`);
  }
  const f = r.data;
  const time = (local: string) => ({
    instant: localToUtc(local, state.zone),
    local: localMs(local),
  });
  const out: EventCondition = {};
  if (f.inCalendar) out.inCalendar = ctx.resolveId(f.inCalendar);
  if (f.uid) out.uid = f.uid;
  if (f.after) out.after = time(f.after);
  if (f.before) out.before = time(f.before);
  for (const k of ["text", "title", "description", "location", "owner"] as const) {
    const w = words(f[k]);
    if (w?.length) out[k] = w;
  }
  const people = words([f.attendee, f.participant].filter(Boolean).join(" "));
  if (people?.length) out.participant = people;
  return out;
}

function readFilter(ctx: MethodContext, value: unknown, state: FilterState): EventFilter {
  if (++state.count > MAX_CONDITIONS) {
    throw new MethodError("unsupportedFilter", `At most ${MAX_CONDITIONS} conditions`);
  }
  const v = value as { operator?: unknown; conditions?: unknown } | null;
  if (v && typeof v === "object" && "operator" in v) {
    const { operator, conditions } = v;
    if (
      (operator !== "AND" && operator !== "OR" && operator !== "NOT") ||
      !Array.isArray(conditions)
    ) {
      throw new MethodError("invalidArguments", "filter: invalid operator");
    }
    return { operator, conditions: conditions.map((c) => readFilter(ctx, c, state)) };
  }
  return readCondition(ctx, value, state);
}

const SORTS = ["start", "id", "uid", "created", "updated"] as const;

const queryArgs = z.object({
  accountId: z.string(),
  filter: z.record(z.string(), z.unknown()).nullish(),
  sort: z
    .array(z.object({ property: z.string(), isAscending: z.boolean().optional() }))
    .max(5)
    .nullish(),
  position: z.number().int().optional(),
  anchor: z.string().nullish(),
  anchorOffset: z.number().int().optional(),
  limit: z.number().int().min(0).nullish(),
  calculateTotal: z.boolean().optional(),
  expandRecurrences: z.boolean().nullish(),
  timeZone: zoneArg,
});

const MAX_QUERY_LIMIT = 1000;

/** One page of `ids` (RFC 8620 §5.5). */
export function page(
  ids: string[],
  p: { position?: number; anchor?: string | null; anchorOffset?: number; limit?: number | null },
  max: number,
): { position: number; ids: string[]; limit?: number } {
  let position = p.position ?? 0;
  if (p.anchor) {
    const at = ids.indexOf(p.anchor);
    if (at < 0) throw new MethodError("anchorNotFound");
    position = Math.max(0, at + (p.anchorOffset ?? 0));
  } else if (position < 0) {
    position = Math.max(0, ids.length + position);
  }
  const limit = Math.min(p.limit ?? max, max);
  return {
    position: Math.min(position, ids.length),
    ids: ids.slice(position, position + limit),
    ...(p.limit == null || p.limit > max ? { limit } : {}),
  };
}

async function eventQuery(ctx: MethodContext, raw: Record<string, unknown>) {
  const args = parseArgs(queryArgs, raw);
  const accountId = ctx.account(raw);
  if (args.expandRecurrences) {
    // Expanding does not fit the CPU budget; clients expand (docs/calendar.md).
    throw new MethodError("cannotCalculateOccurrences", "This server does not expand recurrences");
  }
  const sort = (args.sort ?? []).map((s) => {
    const property = SORTS.find((p) => p === s.property);
    if (!property) throw new MethodError("unsupportedSort", `Cannot sort by "${s.property}"`);
    return { property, isAscending: s.isAscending ?? true };
  });
  const state = { count: 0, zone: args.timeZone ?? "Etc/UTC" };
  const filter = args.filter ? readFilter(ctx, args.filter, state) : null;
  const r = await ctx.calendarStub(accountId).calendarEventQuery({ filter, sort });
  return {
    accountId,
    queryState: r.queryState,
    canCalculateChanges: false,
    ...page(
      r.ids,
      { ...args, anchor: args.anchor ? ctx.resolveId(args.anchor) : null },
      MAX_QUERY_LIMIT,
    ),
    ...(args.calculateTotal ? { total: r.ids.length } : {}),
  };
}

export const calendarEventGetMethods: Record<string, MethodDef> = {
  "CalendarEvent/get": { capability: CAP_CALENDARS, handler: eventGet },
  "CalendarEvent/changes": { capability: CAP_CALENDARS, handler: eventChanges },
  "CalendarEvent/query": { capability: CAP_CALENDARS, handler: eventQuery },
  "CalendarEvent/queryChanges": {
    capability: CAP_CALENDARS,
    handler: async () => {
      throw new MethodError("cannotCalculateChanges", "Run CalendarEvent/query again");
    },
  },
};
