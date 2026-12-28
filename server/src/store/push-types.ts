import type { EmailFilter, StoreError } from "./jmap-types";

/** RPC types of ./push-rpc.ts. JSON that clients choose freely crosses as text. */

/** RFC 8030 urgencies, lowest first. */
export const URGENCIES = ["very-low", "low", "normal", "high"] as const;
export type Urgency = (typeof URGENCIES)[number];

/**
 * EmailPushConfig (draft-ietf-jmap-emailpush) of one account. `source` is the client's own
 * filter, to give back unchanged; `filter` is the same one in the store's shape.
 */
export type EmailPushConfig = {
  source: Record<string, unknown> | null;
  filter: EmailFilter | null;
  properties: string[];
  urgency: Urgency;
};

export type PushSubscriptionRow = {
  id: string;
  deviceClientId: string;
  /** null until the client has sent the right code. */
  verificationCode: string | null;
  expires: number;
  types: string[] | null;
  /** JSON of EmailPushConfig. */
  emailPush: string | null;
};

export type PushSubscriptionCreate = {
  key: string;
  deviceClientId: string;
  url: string;
  expires: number;
  types: string[] | null;
  /** JSON of EmailPushConfig. */
  emailPush: string | null;
};

export type PushSubscriptionUpdate = {
  id: string;
  verificationCode?: string;
  expires?: number;
  types?: string[] | null;
  /** JSON of EmailPushConfig. */
  emailPush?: string | null;
};

export type PushSubscriptionSetParams = {
  accountId: string;
  credential: string;
  create: PushSubscriptionCreate[];
  update: PushSubscriptionUpdate[];
  destroy: string[];
};

export type PushSubscriptionSetResult = {
  /** Creation key -> id. */
  created: Record<string, string>;
  notCreated: Record<string, StoreError>;
  updated: string[];
  notUpdated: Record<string, StoreError>;
  destroyed: string[];
  notDestroyed: Record<string, StoreError>;
};
