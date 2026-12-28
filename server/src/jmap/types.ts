/** Shared JMAP types and constants (RFC 8620 core, RFC 8621 mail + submission). */
import type { AccountDO } from "../store/account-do";
import type { CalendarRpc } from "../store/calendar-rpc";

/** Set on the request context by the auth middleware (`jmapAuth`). */
export type { Principal } from "../auth/types";
import type { Principal } from "../auth/types";

/** Hono environment for the JMAP sub-app. */
export type JmapEnv = { Bindings: Env; Variables: { principal: Principal } };

export const CAP_CORE = "urn:ietf:params:jmap:core";
export const CAP_MAIL = "urn:ietf:params:jmap:mail";
export const CAP_SUBMISSION = "urn:ietf:params:jmap:submission";
/** draft-ietf-jmap-calendars, as the bundled webmail speaks it (docs/calendar.md). */
export const CAP_CALENDARS = "urn:ietf:params:jmap:calendars";
export const CAP_CALENDARS_PARSE = "urn:ietf:params:jmap:calendars:parse";
/** draft-ietf-jmap-emailpush; advertised only while push is on (docs/push.md). */
export const CAP_EMAIL_PUSH = "urn:ietf:params:jmap:emailpush";
/** Capabilities this server advertises and accepts in `using`. Never urn:stalwart:jmap. */
export const SUPPORTED_CAPABILITIES = [
  CAP_CORE,
  CAP_MAIL,
  CAP_SUBMISSION,
  CAP_CALENDARS,
  CAP_CALENDARS_PARSE,
  CAP_EMAIL_PUSH,
] as const;

/** Core capability limits (RFC 8620 §2). maxSizeUpload is added per deployment (provider). */
export const LIMITS = {
  maxConcurrentUpload: 4,
  maxSizeRequest: 10_000_000,
  maxConcurrentRequests: 4,
  maxCallsInRequest: 32,
  maxObjectsInGet: 256,
  maxObjectsInSet: 128,
} as const;

/** Nesting depth of Email filters, in Email/query and in an EmailPushConfig. */
export const MAX_FILTER_DEPTH = 16;
export const MAX_MAILBOX_DEPTH = 10;
export const MAX_SIZE_MAILBOX_NAME = 255;

/** [method name, arguments, call id] */
export type Invocation = [string, Record<string, unknown>, string];

export type SetError = {
  type: string;
  description?: string;
  properties?: string[];
  [extra: string]: unknown;
};

export type AccountStub = DurableObjectStub<AccountDO>;

type CalendarMethod = Extract<keyof CalendarRpc, `calendar${string}`>;
/**
 * The calendar methods of the account DO. Workers' stub types turn the open-ended JSON of
 * events (`unknown` values) into `never`, so they are restated as plain promises.
 */
export type CalendarStub = {
  [K in CalendarMethod]: (
    ...args: Parameters<CalendarRpc[K]>
  ) => Promise<ReturnType<CalendarRpc[K]>>;
};

export type AddressRow = { address: string; kind: "primary" | "alias" };
export type AccountInfo = { id: string; name: string; isPersonal: boolean };
