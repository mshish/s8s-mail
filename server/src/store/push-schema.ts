import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { AccountState } from "./types";

/**
 * JMAP PushSubscription (RFC 8620 §7.2): where to POST when the account changes. Kept in the
 * account's DO, which is also what sends (./push-send.ts). There are no change-log triggers:
 * subscriptions have no JMAP state.
 */
export const pushSubscription = sqliteTable("push_subscription", {
  id: text("id").primaryKey(), // id
  /** What created it (`Principal.credential`); push stops once that is revoked. */
  credential: text("credential").notNull(),
  deviceClientId: text("device_client_id").notNull(), // deviceClientId
  url: text("url").notNull(), // url (never returned to clients)
  verificationCode: text("verification_code").notNull(), // verificationCode
  verified: integer("verified", { mode: "boolean" }).notNull().default(false),
  /** 1 until the PushVerification object was accepted by `url`. */
  verifyPending: integer("verify_pending", { mode: "boolean" }).notNull().default(true),
  expires: integer("expires").notNull(), // expires (ms since epoch)
  /** Granted lifetime in ms; every delivery moves `expires` this far ahead again. */
  lifetime: integer("lifetime").notNull(),
  types: text("types", { mode: "json" }).$type<string[] | null>(), // types (null = all)
  /** EmailPushConfig of this account as JSON (./push-types.ts); null = no EmailPush. */
  emailPush: text("email_push"), // emailPush[accountId]
  /** The states the client was last told, per type. */
  sentState: text("sent_state", { mode: "json" }).$type<Partial<AccountState>>().notNull(),
  /** When the next StateChange goes out; null when nothing changed. */
  stateDue: integer("state_due"),
  lastStateAt: integer("last_state_at").notNull().default(0),
  /** Failed POSTs in a row, and the earliest time of the next one. */
  failures: integer("failures").notNull().default(0),
  retryAt: integer("retry_at").notNull().default(0),
  createdAt: integer("created_at").notNull(),
});

/** Delivered messages a subscription with an EmailPushConfig has not been told about yet. */
export const pushEmail = sqliteTable(
  "push_email",
  {
    subscriptionId: text("subscription_id")
      .notNull()
      .references(() => pushSubscription.id, { onDelete: "cascade" }),
    emailId: text("email_id").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.subscriptionId, t.emailId] }),
    index("push_email_created_idx").on(t.createdAt),
  ],
);
