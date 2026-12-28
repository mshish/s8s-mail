import { newId, randomHex } from "./blob";
import type { StoreError } from "./jmap-types";
import { json, type Row, type StoreSql } from "./jmap-store/sql";
import type {
  PushSubscriptionRow,
  PushSubscriptionSetParams,
  PushSubscriptionSetResult,
  PushSubscriptionUpdate,
} from "./push-types";
import type { AccountState } from "./types";

/** PushSubscription rows of one account DO. Sending is in ./push-send.ts. */

export const MAX_SUBSCRIPTIONS = 20;
/** A subscription whose code never came back is dropped after this long. */
const UNVERIFIED_TTL_MS = 24 * 60 * 60 * 1000;
/** Changes other than new mail are collected this long, and go out at most this often. */
const STATE_DELAY_MS = 15_000;
const STATE_INTERVAL_MS = 60_000;

/** Types of the account state whose value the client has not been told. */
export function changedTypes(row: Row, state: AccountState): Partial<AccountState> {
  const types = json<string[]>(row.types);
  const sent = json<Partial<AccountState>>(row.sent_state) ?? {};
  return Object.fromEntries(
    (Object.keys(state) as (keyof AccountState)[])
      .filter((t) => (types === null || types.includes(t)) && state[t] !== sent[t])
      .map((t) => [t, state[t]]),
  );
}

/** Drops subscriptions that ended by themselves. */
export function purgeSubscriptions(sql: StoreSql, now: number): void {
  sql.run(
    "DELETE FROM push_subscription WHERE expires <= ? OR (verified = 0 AND created_at <= ?)",
    now,
    now - UNVERIFIED_TTL_MS,
  );
}

export function subscriptionGet(sql: StoreSql, credential: string): PushSubscriptionRow[] {
  return sql
    .all(
      "SELECT * FROM push_subscription WHERE credential = ? AND expires > ? ORDER BY created_at, id",
      credential,
      Date.now(),
    )
    .map((r) => ({
      id: r.id as string,
      deviceClientId: r.device_client_id as string,
      verificationCode: r.verified ? (r.verification_code as string) : null,
      expires: r.expires as number,
      types: json<string[]>(r.types),
      emailPush: r.email_push as string | null,
    }));
}

/** Applies one update; the subscription is known to exist. Returns the error, if any. */
function updateOne(
  sql: StoreSql,
  row: Row,
  u: PushSubscriptionUpdate,
  state: AccountState,
  now: number,
): StoreError | null {
  if (u.verificationCode !== undefined && u.verificationCode !== row.verification_code) {
    return {
      type: "invalidProperties",
      properties: ["verificationCode"],
      description: "This is not the code that was pushed",
    };
  }
  // The client is here and in sync now, so what it was told so far no longer matters.
  sql.run(
    "UPDATE push_subscription SET verified = ?, verify_pending = ?, expires = ?, lifetime = ?, types = ?, email_push = ?, sent_state = ?, state_due = NULL WHERE id = ?",
    u.verificationCode === undefined ? (row.verified as number) : 1,
    u.verificationCode === undefined ? (row.verify_pending as number) : 0,
    u.expires ?? (row.expires as number),
    u.expires === undefined ? (row.lifetime as number) : u.expires - now,
    u.types === undefined ? (row.types as string | null) : u.types && JSON.stringify(u.types),
    u.emailPush === undefined ? (row.email_push as string | null) : u.emailPush,
    JSON.stringify(state),
    row.id as string,
  );
  if (u.emailPush === null) {
    sql.run("DELETE FROM push_email WHERE subscription_id = ?", row.id as string);
  }
  if (u.verificationCode !== undefined) {
    // The same app at the same address after a new sign-in, which cannot see its old subscription:
    // without this, both would announce every message.
    sql.run(
      "DELETE FROM push_subscription WHERE url = ? AND credential <> ?",
      row.url as string,
      row.credential as string,
    );
  }
  return null;
}

export function subscriptionSet(
  sql: StoreSql,
  p: PushSubscriptionSetParams,
  state: AccountState,
): PushSubscriptionSetResult {
  const now = Date.now();
  purgeSubscriptions(sql, now);
  const result: PushSubscriptionSetResult = {
    created: {},
    notCreated: {},
    updated: [],
    notUpdated: {},
    destroyed: [],
    notDestroyed: {},
  };
  const own = (id: string) =>
    sql.first("SELECT * FROM push_subscription WHERE id = ? AND credential = ?", id, p.credential);

  let count = sql.first<{ n: number }>("SELECT count(*) AS n FROM push_subscription")?.n ?? 0;
  for (const c of p.create) {
    if (count >= MAX_SUBSCRIPTIONS) {
      result.notCreated[c.key] = {
        type: "overQuota",
        description: `An account can have ${MAX_SUBSCRIPTIONS} push subscriptions`,
      };
      continue;
    }
    count++;
    const id = newId("p");
    sql.run(
      "INSERT INTO push_subscription (id, credential, device_client_id, url, verification_code, expires, lifetime, types, email_push, sent_state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id,
      p.credential,
      c.deviceClientId,
      c.url,
      randomHex(16),
      c.expires,
      c.expires - now,
      c.types && JSON.stringify(c.types),
      c.emailPush,
      JSON.stringify(state),
      now,
    );
    result.created[c.key] = id;
  }
  for (const u of p.update) {
    const row = own(u.id);
    const error = row ? updateOne(sql, row, u, state, now) : { type: "notFound" };
    if (error) result.notUpdated[u.id] = error;
    else result.updated.push(u.id);
  }
  for (const id of p.destroy) {
    if (own(id)) {
      sql.run("DELETE FROM push_subscription WHERE id = ?", id);
      result.destroyed.push(id);
    } else {
      result.notDestroyed[id] = { type: "notFound" };
    }
  }
  return result;
}

/** Queues a delivered message for every subscription that wants EmailPush objects. */
export function queuePushEmail(sql: StoreSql, emailId: string): void {
  const now = Date.now();
  sql.run(
    "INSERT OR IGNORE INTO push_email (subscription_id, email_id, created_at) SELECT id, ?, ? FROM push_subscription WHERE verified = 1 AND email_push IS NOT NULL AND expires > ?",
    emailId,
    now,
    now,
  );
}

/**
 * When a StateChange with these types goes out. New mail goes at once; anything else (a
 * message read in the webmail) can wait, so that a busy hour is not a push per click.
 */
function stateDueAt(changed: Partial<AccountState>, lastStateAt: number, now: number): number {
  if (changed.EmailDelivery !== undefined) return now;
  return Math.max(now + STATE_DELAY_MS, lastStateAt + STATE_INTERVAL_MS);
}

/** Notes after a change of the account which subscriptions have to hear of it, and when. */
export function noteStateChange(sql: StoreSql, state: AccountState): void {
  const now = Date.now();
  const rows = sql.all(
    "SELECT id, types, sent_state, state_due, last_state_at FROM push_subscription WHERE verified = 1 AND types IS NOT '[]' AND expires > ?",
    now,
  );
  for (const row of rows) {
    const changed = changedTypes(row, state);
    if (Object.keys(changed).length === 0) continue;
    const due = stateDueAt(changed, row.last_state_at as number, now);
    if (row.state_due !== null && (row.state_due as number) <= due) continue;
    sql.run("UPDATE push_subscription SET state_due = ? WHERE id = ?", due, row.id as string);
  }
}
