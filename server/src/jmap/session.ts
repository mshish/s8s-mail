import { MAX_PARTICIPANTS } from "../calendar/normalize";
import { getSendProvider, maxAttachmentBytes } from "../send";
import { pushHosts } from "../store/push-hosts";
import { loadAccountInfos } from "./context";
import {
  CAP_CALENDARS,
  CAP_CALENDARS_PARSE,
  CAP_CORE,
  CAP_EMAIL_PUSH,
  CAP_MAIL,
  CAP_SUBMISSION,
  LIMITS,
  MAX_FILTER_DEPTH,
  MAX_MAILBOX_DEPTH,
  MAX_SIZE_MAILBOX_NAME,
  type Principal,
} from "./types";
import { shortHash } from "./util";

/**
 * Per-deployment attachment limit, derived from the active outbound provider (minus MIME
 * overhead). Used for both `maxSizeUpload` and `maxSizeAttachmentsPerEmail` and enforced
 * again on Email/set create and upload.
 */
export function attachmentLimit(env: Env): number {
  try {
    return maxAttachmentBytes(getSendProvider(env));
  } catch {
    return 0;
  }
}

export const EMAIL_QUERY_SORT_OPTIONS = [
  "receivedAt",
  "sentAt",
  "size",
  "from",
  "to",
  "subject",
  // RFC 8621 comparators with a keyword argument; Bulwark uses hasKeyword for pinned-first.
  "hasKeyword",
  "allInThreadHaveKeyword",
  "someInThreadHaveKeyword",
];

/** Session state: changes with the account list, the limits and push on/off (no D1 read). */
export function sessionState(env: Env, principal: Principal): Promise<string> {
  const push = pushHosts(env).size > 0 ? { p: 1 } : {};
  return shortHash(
    JSON.stringify({ a: principal.accountIds, l: attachmentLimit(env), ...push }),
    8,
  );
}

/** The JMAP Session resource (RFC 8620 §2). */
export async function buildSession(env: Env, principal: Principal) {
  const base = env.PUBLIC_URL.replace(/\/+$/, "");
  const limit = attachmentLimit(env);
  const pushOn = pushHosts(env).size > 0;
  const infos = new Map((await loadAccountInfos(env, principal.accountIds)).map((a) => [a.id, a]));

  const accountCapabilities = {
    [CAP_CORE]: {},
    [CAP_MAIL]: {
      maxMailboxesPerEmail: null,
      maxMailboxDepth: MAX_MAILBOX_DEPTH,
      maxSizeMailboxName: MAX_SIZE_MAILBOX_NAME,
      maxSizeAttachmentsPerEmail: limit,
      emailQuerySortOptions: EMAIL_QUERY_SORT_OPTIONS,
      mayCreateTopLevelMailbox: true,
    },
    [CAP_SUBMISSION]: { maxDelayedSend: 0, submissionExtensions: {} },
    [CAP_CALENDARS]: {
      maxCalendarsPerEvent: null,
      minDateTime: "0001-01-01T00:00:00Z",
      maxDateTime: "9999-12-31T23:59:59Z",
      // Series are never expanded here (docs/calendar.md).
      maxExpandedQueryDuration: "P0D",
      maxParticipantsPerEvent: MAX_PARTICIPANTS,
      mayCreateCalendar: true,
    },
    [CAP_CALENDARS_PARSE]: {},
  };

  // Subscriptions live in the first account and only it pushes (docs/push.md).
  const emailPush = {
    [CAP_EMAIL_PUSH]: {
      filterConditions: null,
      maxFilterDepth: MAX_FILTER_DEPTH,
      countProperties: [],
    },
  };

  const accounts = Object.fromEntries(
    principal.accountIds.map((id, i) => [
      id,
      {
        name: infos.get(id)?.name ?? id,
        isPersonal: infos.get(id)?.isPersonal ?? true,
        isReadOnly: false,
        accountCapabilities: {
          ...accountCapabilities,
          ...(pushOn && i === 0 ? emailPush : {}),
        },
      },
    ]),
  );
  const primary = principal.accountIds[0];
  const capabilities = {
    [CAP_CORE]: {
      maxSizeUpload: limit,
      maxConcurrentUpload: LIMITS.maxConcurrentUpload,
      maxSizeRequest: LIMITS.maxSizeRequest,
      maxConcurrentRequests: LIMITS.maxConcurrentRequests,
      maxCallsInRequest: LIMITS.maxCallsInRequest,
      maxObjectsInGet: LIMITS.maxObjectsInGet,
      maxObjectsInSet: LIMITS.maxObjectsInSet,
      collationAlgorithms: ["i;ascii-casemap", "i;unicode-casemap"],
    },
    [CAP_MAIL]: {},
    [CAP_SUBMISSION]: {},
    [CAP_CALENDARS]: {},
    [CAP_CALENDARS_PARSE]: {},
    ...(pushOn ? { [CAP_EMAIL_PUSH]: {} } : {}),
  };
  const primaryAccounts = primary
    ? {
        [CAP_MAIL]: primary,
        [CAP_SUBMISSION]: primary,
        [CAP_CALENDARS]: primary,
        [CAP_CALENDARS_PARSE]: primary,
        ...(pushOn ? { [CAP_EMAIL_PUSH]: primary } : {}),
      }
    : ({} as Record<string, string>);

  return {
    capabilities,
    accounts,
    primaryAccounts,
    username: principal.email,
    apiUrl: `${base}/jmap/api`,
    downloadUrl: `${base}/jmap/download/{accountId}/{blobId}/{name}?type={type}`,
    uploadUrl: `${base}/jmap/upload/{accountId}/`,
    eventSourceUrl: `${base}/jmap/eventsource?types={types}&closeafter={closeafter}&ping={ping}`,
    state: await sessionState(env, principal),
  };
}
