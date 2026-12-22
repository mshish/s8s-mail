import { z } from "zod";
import { readICal } from "../../calendar/ical/read";
import { ICalSyntaxError } from "../../calendar/ical/syntax";
import { blobKey } from "../../store/blob";
import type { MethodContext } from "../context";
import type { MethodDef } from "../registry";
import { CAP_CALENDARS } from "../types";
import { checkCount, ID_RE } from "../util";
import { idList, parseArgs, pick } from "./helpers";

/** Measured: reading stays inside 10 ms CPU up to about this size (docs/calendar.md). */
export const MAX_ICS_BYTES = 512 * 1024;
const MAX_BLOBS = 10;

const parseMethodArgs = z.object({
  accountId: z.string(),
  blobIds: idList,
  properties: z.array(z.string()).nullish(),
});

/** CalendarEvent/parse: an uploaded `.ics` file or the calendar part of a message as events. */
async function eventParse(ctx: MethodContext, raw: Record<string, unknown>) {
  const args = parseArgs(parseMethodArgs, raw);
  const accountId = ctx.account(raw);
  checkCount(args.blobIds.length, MAX_BLOBS, "blobs");
  const props = args.properties ? new Set(args.properties) : null;
  const parsed: Record<string, unknown[]> = {};
  const notParsable: string[] = [];
  const notFound: string[] = [];
  for (const rawId of args.blobIds) {
    const blobId = ctx.resolveId(rawId);
    const blob = ID_RE.test(blobId) ? await ctx.env.BLOBS.get(blobKey(accountId, blobId)) : null;
    if (!blob) {
      notFound.push(rawId);
      continue;
    }
    if (blob.size > MAX_ICS_BYTES) {
      await blob.body.cancel();
      notParsable.push(rawId);
      continue;
    }
    try {
      parsed[rawId] = readICal(await blob.text()).events.map((e) => pick(e, props));
    } catch (err) {
      if (!(err instanceof ICalSyntaxError)) throw err;
      notParsable.push(rawId);
    }
  }
  return {
    accountId,
    parsed: Object.keys(parsed).length > 0 ? parsed : null,
    notParsable: notParsable.length > 0 ? notParsable : null,
    notFound: notFound.length > 0 ? notFound : null,
  };
}

export const calendarEventParseMethods: Record<string, MethodDef> = {
  // The draft puts this method under a capability of its own, which Bulwark does not name in
  // `using`. Clients that name it also name the main one.
  "CalendarEvent/parse": { capability: CAP_CALENDARS, handler: eventParse },
};
