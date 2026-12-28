import { isCredentialActive } from "../auth/credential";
import { errorFields } from "../log";
import { compileFilter } from "./jmap-filter";
import { json, StoreSql, type Row } from "./jmap-store/sql";
import { isPushUrlAllowed, pushHosts } from "./push-hosts";
import { changedTypes, noteStateChange, purgeSubscriptions } from "./push-store";
import type { EmailPushConfig } from "./push-types";
import type { AccountState } from "./types";

/**
 * Sends to push subscriptions (RFC 8620 §7.2, draft-ietf-jmap-emailpush): ONE POST per alarm
 * run, so it never shares the 10 ms CPU of a body parse. As in ./parse-pending.ts, the attempt
 * is stored before any work, because a run killed for its CPU use cannot report itself.
 */

/** A message is announced once its body is parsed (preview), or after this long without. */
const PARSE_WAIT_MS = 30_000;
/** Mail that could not be announced for this long is old news. */
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Keeps the body well under the 4096 octets every push service takes (RFC 8030 §7.2). */
const MAX_EMAILS = 30;
const TIMEOUT_MS = 10_000;
const TTL_SECONDS = 24 * 60 * 60;
const BACKOFF_MS = 5_000;
const MAX_BACKOFF_MS = 60 * 60 * 1000;

export type PushHost = {
  storage: DurableObjectStorage;
  env: Pick<Env, "DB" | "PUSH_HOSTS">;
  accountId(): string | null;
  state(): AccountState;
};

type Job = { kind: "verify" | "email" | "state"; at: number; row: Row };

/** What `row` waits for, soonest first. Nothing but the code goes to an unverified URL. */
function jobsOf(row: Row): Job[] {
  const retryAt = row.retry_at as number;
  const job = (kind: Job["kind"], at: number): Job => ({ kind, at: Math.max(at, retryAt), row });
  if (!row.verified) return row.verify_pending ? [job("verify", 0)] : [];
  const jobs: Job[] = [];
  if (row.email_ready !== null) jobs.push(job("email", row.email_ready as number));
  if (row.state_due !== null) jobs.push(job("state", row.state_due as number));
  return jobs;
}

function nextJob(sql: StoreSql, hosts: ReadonlySet<string>): Job | null {
  if (hosts.size === 0) return null;
  const rows = sql.all(
    `SELECT s.*, (
       SELECT MIN(p.created_at + iif(e.parse_state = 'pending', ?, 0))
         FROM push_email p LEFT JOIN email e ON e.id = p.email_id
        WHERE p.subscription_id = s.id
     ) AS email_ready
       FROM push_subscription s WHERE s.expires > ?`,
    PARSE_WAIT_MS,
    Date.now(),
  );
  const jobs = rows.filter((r) => isPushUrlAllowed(r.url as string, hosts)).flatMap(jobsOf);
  return jobs.toSorted((a, b) => a.at - b.at)[0] ?? null;
}

/** When the next push is due (possibly in the past); null when none waits. */
export function nextPushAt(sql: StoreSql, hosts: ReadonlySet<string>): number | null {
  return nextJob(sql, hosts)?.at ?? null;
}

/** The request of a job, and what to store once the push service has taken (or refused) it. */
type Push = {
  body: Record<string, unknown>;
  urgency: string;
  sent: Partial<AccountState>;
  done(): void;
};

function verificationPush(sql: StoreSql, row: Row): Push {
  const id = row.id as string;
  return {
    body: {
      "@type": "PushVerification",
      pushSubscriptionId: id,
      verificationCode: row.verification_code,
    },
    urgency: "high",
    sent: {},
    done: () => sql.run("UPDATE push_subscription SET verify_pending = 0 WHERE id = ?", id),
  };
}

function emailPush(sql: StoreSql, row: Row, accountId: string, state: AccountState): Push | null {
  const id = row.id as string;
  const now = Date.now();
  const drop = (emailIds: string[]) =>
    sql.run(
      "DELETE FROM push_email WHERE subscription_id = ? AND email_id IN (SELECT value FROM json_each(?))",
      id,
      JSON.stringify(emailIds),
    );
  sql.run("DELETE FROM push_email WHERE created_at <= ?", now - MAX_AGE_MS);
  const waiting = sql
    .all<{ id: string }>(
      `SELECT p.email_id AS id FROM push_email p LEFT JOIN email e ON e.id = p.email_id
        WHERE p.subscription_id = ? AND (e.parse_state IS NOT 'pending' OR p.created_at <= ?)
        ORDER BY p.created_at, p.rowid LIMIT ?`,
      id,
      now - PARSE_WAIT_MS,
      MAX_EMAILS,
    )
    .map((r) => r.id);
  const config = json<EmailPushConfig>(row.email_push);
  const filter = compileFilter(config?.filter);
  const emails = config
    ? sql.all<{ id: string; threadId: string }>(
        `SELECT e.id AS id, e.thread_id AS threadId FROM email e
          WHERE e.id IN (SELECT value FROM json_each(?)) AND ${filter.sql} ORDER BY e.received_at`,
        JSON.stringify(waiting),
        ...filter.params,
      )
    : [];
  if (!config || emails.length === 0) {
    drop(waiting);
    return null;
  }
  return {
    body: {
      "@type": "EmailPush",
      accountId,
      emails: emails.map((e) =>
        Object.fromEntries(config.properties.map((p) => [p, e[p as keyof typeof e]])),
      ),
      state: state.Email,
    },
    urgency: config.urgency,
    // It names the Email state, so no StateChange has to follow for the same change.
    sent: { Email: state.Email },
    done: () => drop(waiting),
  };
}

function statePush(sql: StoreSql, row: Row, accountId: string, state: AccountState): Push | null {
  const id = row.id as string;
  const changed = changedTypes(row, state);
  const done = () =>
    sql.run(
      "UPDATE push_subscription SET state_due = NULL, last_state_at = ? WHERE id = ?",
      Date.now(),
      id,
    );
  if (Object.keys(changed).length === 0) {
    sql.run("UPDATE push_subscription SET state_due = NULL WHERE id = ?", id);
    return null;
  }
  return {
    body: { "@type": "StateChange", changed: { [accountId]: changed } },
    urgency: "normal",
    sent: changed,
    done,
  };
}

/** Milliseconds a 429 or 503 asks to wait (RFC 9110 §10.2.3), within reason. */
function retryAfterMs(res: Response): number | null {
  const value = res.headers.get("retry-after");
  if (!value) return null;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.min(MAX_BACKOFF_MS, Math.max(1000, ms)) : null;
}

/** Runs the next push if one is due. False when there was nothing to do. */
export async function sendNextPush(host: PushHost): Promise<boolean> {
  const { storage, env } = host;
  const sql = new StoreSql(storage);
  purgeSubscriptions(sql, Date.now());
  const job = nextJob(sql, pushHosts(env));
  if (!job || job.at > Date.now()) return false;
  const { row } = job;
  const id = row.id as string;
  const failures = (row.failures as number) + 1;
  const backoff = Math.min(MAX_BACKOFF_MS, BACKOFF_MS * 2 ** (failures - 1));
  const retryAt = (at: number, n: number) =>
    sql.run("UPDATE push_subscription SET retry_at = ?, failures = ? WHERE id = ?", at, n, id);
  retryAt(Date.now() + backoff, failures);
  await storage.sync();

  try {
    const accountId = host.accountId();
    if (!accountId) throw new Error("accountId not set");
    if (!(await isCredentialActive(env, row.credential as string, accountId))) {
      sql.run("DELETE FROM push_subscription WHERE id = ?", id);
      return true;
    }
    const push =
      job.kind === "verify"
        ? verificationPush(sql, row)
        : job.kind === "email"
          ? emailPush(sql, row, accountId, host.state())
          : statePush(sql, row, accountId, host.state());
    if (!push) {
      retryAt(0, 0);
      return true;
    }
    const res = await fetch(row.url as string, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        TTL: String(TTL_SECONDS),
        Urgency: push.urgency,
      },
      body: JSON.stringify(push.body),
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await res.body?.cancel();
    if (!res.ok) {
      console.warn({ msg: "push refused", subscription: id, kind: job.kind, status: res.status });
    }
    if (res.status === 429 || res.status >= 500) {
      const wait = retryAfterMs(res);
      if (wait !== null) retryAt(Date.now() + wait, failures);
      return true;
    }
    // Any other refusal is final for this push, not for the subscription: a relay that lost the
    // device answers 404 until the app registers it again.
    storage.transactionSync(() => {
      push.done();
      sql.run(
        "UPDATE push_subscription SET sent_state = json_patch(sent_state, ?) WHERE id = ?",
        JSON.stringify(push.sent),
        id,
      );
      retryAt(0, 0);
      if (res.ok) {
        sql.run(
          "UPDATE push_subscription SET expires = MAX(expires, ? + lifetime) WHERE id = ? AND verified = 1",
          Date.now(),
          id,
        );
      }
      // The account may have changed again while the request was under way.
      noteStateChange(sql, host.state());
    });
  } catch (err) {
    console.warn({ msg: "push failed", subscription: id, kind: job.kind, ...errorFields(err) });
  }
  return true;
}
