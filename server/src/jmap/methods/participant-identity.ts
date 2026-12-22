import { z } from "zod";
import type { MethodContext } from "../context";
import { MethodError } from "../errors";
import type { MethodDef } from "../registry";
import { CAP_CALENDARS, type SetError } from "../types";
import { shortHash } from "../util";
import { getArgs, parseArgs, pick } from "./helpers";
import { loadIdentities } from "./identity";

/**
 * ParticipantIdentity (draft-ietf-jmap-calendars §6): the addresses the account can organize
 * events with. They are the mail identities, managed by the administrator; only the default
 * one can be chosen.
 */

/** The address new events are organized with: the chosen one while it exists, else the primary. */
export async function defaultAddress(
  ctx: MethodContext,
  accountId: string,
): Promise<string | undefined> {
  const [addresses, chosen] = await Promise.all([
    ctx.accountAddresses(accountId),
    ctx.stub(accountId).getMeta("calendarAddress"),
  ]);
  return (addresses.find((a) => a.address === chosen) ?? addresses[0])?.address;
}

async function load(ctx: MethodContext, accountId: string) {
  const [{ list, state }, address] = await Promise.all([
    loadIdentities(ctx, accountId),
    defaultAddress(ctx, accountId),
  ]);
  return {
    list: list.map((i) => ({
      id: i.id,
      name: i.name,
      calendarAddress: `mailto:${i.email}`,
      isDefault: i.email === address,
    })),
    state: `${state}.${await shortHash(address ?? "", 3)}`,
  };
}

async function identityGet(ctx: MethodContext, raw: Record<string, unknown>) {
  const args = parseArgs(getArgs, raw);
  const accountId = ctx.account(raw);
  const { list, state } = await load(ctx, accountId);
  const props = args.properties ? new Set(args.properties) : null;
  const found = new Set(list.map((i) => i.id));
  return {
    accountId,
    state,
    list: list.filter((i) => !args.ids || args.ids.includes(i.id)).map((i) => pick(i, props)),
    notFound: args.ids?.filter((i) => !found.has(i)) ?? [],
  };
}

const setArgs = z.object({
  accountId: z.string(),
  ifInState: z.string().nullish(),
  create: z.record(z.string(), z.unknown()).nullish(),
  update: z.record(z.string(), z.unknown()).nullish(),
  destroy: z.array(z.string()).nullish(),
  onSuccessSetIsDefault: z.string().nullish(),
});

const refuse = (ids: string[]): Record<string, SetError> | null =>
  ids.length === 0
    ? null
    : Object.fromEntries(
        ids.map((id) => [
          id,
          { type: "forbidden", description: "Addresses are managed by the administrator" },
        ]),
      );

async function identitySet(ctx: MethodContext, raw: Record<string, unknown>) {
  const args = parseArgs(setArgs, raw);
  const accountId = ctx.account(raw);
  const before = await load(ctx, accountId);
  if (args.ifInState != null && args.ifInState !== before.state) {
    throw new MethodError("stateMismatch");
  }
  const notCreated = refuse(Object.keys(args.create ?? {}));
  const notUpdated = refuse(Object.keys(args.update ?? {}));
  const notDestroyed = refuse(args.destroy ?? []);
  let newState = before.state;
  const chosen = before.list.find((i) => i.id === args.onSuccessSetIsDefault);
  if (chosen && !chosen.isDefault && !notCreated && !notUpdated && !notDestroyed) {
    await ctx
      .calendarStub(accountId)
      .calendarSetAddress(accountId, chosen.calendarAddress.slice(7));
    newState = (await load(ctx, accountId)).state;
  }
  return {
    accountId,
    oldState: before.state,
    newState,
    created: null,
    updated: null,
    destroyed: null,
    notCreated,
    notUpdated,
    notDestroyed,
  };
}

export const participantIdentityMethods: Record<string, MethodDef> = {
  "ParticipantIdentity/get": { capability: CAP_CALENDARS, handler: identityGet },
  "ParticipantIdentity/changes": {
    capability: CAP_CALENDARS,
    handler: async () => {
      throw new MethodError("cannotCalculateChanges", "Not tracked; call ParticipantIdentity/get");
    },
  },
  "ParticipantIdentity/set": { capability: CAP_CALENDARS, handler: identitySet },
};
