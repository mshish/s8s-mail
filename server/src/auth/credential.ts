import { and, eq, sql } from "drizzle-orm";
import { getDb, schema } from "../db";

/**
 * What a JMAP request authenticated with, as one string (`Principal.credential`): `key:<id>` for
 * an app password, `session:<id>` for the sign-in session behind an access token. Push
 * subscriptions belong to it (RFC 8620 §7.2) and end with it.
 */
export const appPasswordCredential = (keyId: string) => `key:${keyId}`;
export const sessionCredential = (sessionId: string) => `session:${sessionId}`;

/**
 * True while the credential could still sign in to the account: it exists, has not expired, and
 * its user is not banned and owns the account. One D1 read, no Better Auth.
 */
export async function isCredentialActive(
  env: Pick<Env, "DB">,
  credential: string,
  accountId: string,
): Promise<boolean> {
  const sep = credential.indexOf(":");
  const [kind, id] = [credential.slice(0, sep), credential.slice(sep + 1)];
  const { apikey, mailAccount, session, user } = schema;
  const db = getDb(env);
  const owner = { banned: user.banned, banExpires: user.banExpires };
  const ownsAccount = and(eq(mailAccount.ownerUserId, user.id), eq(mailAccount.id, accountId));
  const now = Date.now();
  type Row = { banned: boolean | null; banExpires: Date | null; expiresAt: Date | null };
  let row: Row | undefined;
  if (kind === "key") {
    row = await db
      .select({ ...owner, expiresAt: apikey.expiresAt })
      .from(apikey)
      .innerJoin(user, eq(user.id, apikey.referenceId))
      .innerJoin(mailAccount, ownsAccount)
      .where(and(eq(apikey.id, id), sql`${apikey.enabled} IS NOT 0`))
      .get();
  } else if (kind === "session") {
    row = await db
      .select({ ...owner, expiresAt: session.expiresAt })
      .from(session)
      .innerJoin(user, eq(user.id, session.userId))
      .innerJoin(mailAccount, ownsAccount)
      .where(eq(session.id, id))
      .get();
  }
  if (!row || (row.expiresAt && row.expiresAt.getTime() <= now)) return false;
  return !row.banned || (row.banExpires !== null && row.banExpires.getTime() <= now);
}
