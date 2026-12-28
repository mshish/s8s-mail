import { z } from "zod";
import { isPushUrlAllowed, pushHosts } from "../../store/push-hosts";
import type {
  PushSubscriptionCreate,
  PushSubscriptionRow,
  PushSubscriptionUpdate,
} from "../../store/push-types";
import type { MethodContext } from "../context";
import { MethodError, setError } from "../errors";
import type { MethodDef } from "../registry";
import { CAP_CORE, CAP_EMAIL_PUSH, LIMITS, type SetError } from "../types";
import { checkCount, parseDate, utcDate } from "../util";
import { idList, parseArgs, pick, propertySet } from "./helpers";
import { formatEmailPush, InvalidProperty, parseEmailPush } from "./push-config";

/**
 * PushSubscription/get and /set (RFC 8620 §7.2). They take no accountId and have no state: a
 * subscription belongs to the credentials of the request. The user's first account stores it
 * and is the one that pushes. TODO(shared-mailboxes): push for every account of the user.
 */

const MAX_LIFETIME_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_URL_LENGTH = 2048;
const MAX_TYPES = 64;

const PROPERTIES = new Set(["id", "deviceClientId", "verificationCode", "expires", "types"]);
const IMMUTABLE = new Set(["id", "deviceClientId", "url", "keys"]);

const getArgs = z.object({
  ids: idList.nullable().optional(),
  properties: z.array(z.string()).nullable().optional(),
});

function pushObject(accountId: string, row: PushSubscriptionRow) {
  return {
    id: row.id,
    deviceClientId: row.deviceClientId,
    verificationCode: row.verificationCode,
    expires: utcDate(row.expires),
    types: row.types,
    emailPush: formatEmailPush(accountId, row.emailPush),
  };
}

async function pushGet(ctx: MethodContext, raw: Record<string, unknown>) {
  const args = parseArgs(getArgs, raw);
  if (args.properties?.some((p) => p === "url" || p === "keys")) {
    throw new MethodError("forbidden", "url and keys cannot be read back");
  }
  const known = new Set(PROPERTIES);
  if (ctx.using.has(CAP_EMAIL_PUSH)) known.add("emailPush");
  const props = propertySet(args.properties, known) ?? known;
  if (args.ids) checkCount(args.ids.length, LIMITS.maxObjectsInGet, "ids");
  const { credential, accountIds } = ctx.principal;
  const accountId = accountIds[0];
  const rows =
    accountId && credential ? await ctx.stub(accountId).pushSubscriptionGet(credential) : [];
  const wanted = args.ids ? args.ids.map((i) => ctx.resolveId(i)) : null;
  const list = wanted ? rows.filter((r) => wanted.includes(r.id)) : rows;
  const found = new Set(list.map((r) => r.id));
  return {
    list: list.map((r) => pick(pushObject(accountId!, r), props)),
    notFound: wanted ? wanted.filter((i) => !found.has(i)) : [],
  };
}

function parseExpires(value: unknown): number {
  const max = Date.now() + MAX_LIFETIME_MS;
  if (value === undefined || value === null) return max;
  const at = typeof value === "string" ? parseDate(value) : null;
  if (at === null || at <= Date.now()) {
    throw new InvalidProperty("expires", "expires must be a date in the future");
  }
  return Math.min(max, at);
}

function parseTypes(value: unknown): string[] | null {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.length > MAX_TYPES || value.some((t) => typeof t !== "string"))
    throw new InvalidProperty("types", "types must be a list of type names or null");
  return value as string[];
}

/** `emailPush` exists only for a request that names its capability. */
function checkKnown(ctx: MethodContext, obj: Record<string, unknown>, known: string[]): void {
  for (const key of Object.keys(obj)) {
    if (known.includes(key) || (key === "emailPush" && ctx.using.has(CAP_EMAIL_PUSH))) continue;
    throw new InvalidProperty(
      key,
      IMMUTABLE.has(key) ? "This cannot be changed" : "Unknown property",
    );
  }
}

function parseCreate(
  ctx: MethodContext,
  accountId: string,
  key: string,
  obj: Record<string, unknown>,
): PushSubscriptionCreate {
  checkKnown(ctx, obj, ["deviceClientId", "url", "keys", "verificationCode", "expires", "types"]);
  const { deviceClientId, url } = obj;
  if (typeof deviceClientId !== "string" || !deviceClientId || deviceClientId.length > 255) {
    throw new InvalidProperty("deviceClientId", "deviceClientId is required");
  }
  if (
    typeof url !== "string" ||
    url.length > MAX_URL_LENGTH ||
    !isPushUrlAllowed(url, pushHosts(ctx.env))
  ) {
    throw new InvalidProperty("url", "url must be on a push service this server allows");
  }
  if (obj.keys !== undefined && obj.keys !== null) {
    throw new InvalidProperty("keys", "Encrypted pushes are not supported");
  }
  if (obj.verificationCode !== undefined && obj.verificationCode !== null) {
    throw new InvalidProperty("verificationCode", "verificationCode is set by an update");
  }
  return {
    key,
    deviceClientId,
    url,
    expires: parseExpires(obj.expires),
    types: parseTypes(obj.types),
    emailPush: parseEmailPush(ctx, accountId, obj.emailPush ?? null),
  };
}

function parseUpdate(
  ctx: MethodContext,
  accountId: string,
  id: string,
  obj: Record<string, unknown>,
): PushSubscriptionUpdate {
  checkKnown(ctx, obj, ["verificationCode", "expires", "types"]);
  const update: PushSubscriptionUpdate = { id };
  if ("verificationCode" in obj) {
    if (typeof obj.verificationCode !== "string") {
      throw new InvalidProperty("verificationCode", "verificationCode must be a string");
    }
    update.verificationCode = obj.verificationCode;
  }
  if ("expires" in obj) update.expires = parseExpires(obj.expires);
  if ("types" in obj) update.types = parseTypes(obj.types);
  if ("emailPush" in obj) update.emailPush = parseEmailPush(ctx, accountId, obj.emailPush);
  return update;
}

const objects = z.record(z.string(), z.record(z.string(), z.unknown())).nullish();
const setArgs = z.object({
  create: objects,
  update: objects,
  destroy: z.array(z.string()).nullish(),
});

const orNull = <T extends object>(o: T): T | null => (Object.keys(o).length > 0 ? o : null);

/** [parsed value], or [] with the reason recorded under `key`. */
function attempt<T>(key: string, errors: Record<string, SetError>, parse: () => T): T[] {
  try {
    return [parse()];
  } catch (err) {
    if (!(err instanceof InvalidProperty)) throw err;
    errors[key] = setError("invalidProperties", err.message, [err.property]);
    return [];
  }
}

async function pushSet(ctx: MethodContext, raw: Record<string, unknown>) {
  const args = parseArgs(setArgs, raw);
  const creates = Object.entries(args.create ?? {});
  const updates = Object.entries(args.update ?? {});
  const destroy = args.destroy ?? [];
  checkCount(creates.length + updates.length + destroy.length, LIMITS.maxObjectsInSet, "objects");
  const { credential, accountIds } = ctx.principal;
  const accountId = accountIds[0];
  if (!accountId || !credential) {
    throw new MethodError("forbidden", "These credentials cannot have push subscriptions");
  }

  const notCreated: Record<string, SetError> = {};
  const notUpdated: Record<string, SetError> = {};
  const create = creates.flatMap(([key, obj]) =>
    attempt(key, notCreated, () => parseCreate(ctx, accountId, key, obj)),
  );
  const update = updates.flatMap(([id, obj]) =>
    attempt(id, notUpdated, () => parseUpdate(ctx, accountId, ctx.resolveId(id), obj)),
  );
  const r = await ctx.stub(accountId).pushSubscriptionSet({
    accountId,
    credential,
    create,
    update,
    destroy: destroy.map((id) => ctx.resolveId(id)),
  });
  for (const [key, id] of Object.entries(r.created)) ctx.createdIds.set(key, id);
  // The server may have shortened the lifetime, so it always says what it settled on.
  const expires = new Map(create.map((c) => [c.key, c.expires]));
  const extended = new Map(update.map((u) => [u.id, u.expires]));
  return {
    created: orNull(
      Object.fromEntries(
        Object.entries(r.created).map(([key, id]) => [
          key,
          { id, expires: utcDate(expires.get(key)!) },
        ]),
      ),
    ),
    updated: orNull(
      Object.fromEntries(
        r.updated.map((id) => {
          const at = extended.get(id);
          return [id, at === undefined ? null : { expires: utcDate(at) }];
        }),
      ),
    ),
    destroyed: r.destroyed.length > 0 ? r.destroyed : null,
    notCreated: orNull({ ...notCreated, ...r.notCreated }),
    notUpdated: orNull({ ...notUpdated, ...r.notUpdated }),
    notDestroyed: orNull(r.notDestroyed),
  };
}

export const pushSubscriptionMethods: Record<string, MethodDef> = {
  "PushSubscription/get": { capability: CAP_CORE, handler: pushGet },
  "PushSubscription/set": { capability: CAP_CORE, handler: pushSet },
};
