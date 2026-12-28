import { and, desc, eq, sql } from "drizzle-orm";
import { getDb, schema } from "../db";

/**
 * What a JMAP request authenticated with, as one string (`Principal.credential`): `key:<id>` for
 * an app password, `oauth:<session>:<client>` for a client signed in through our OAuth provider.
 * Push subscriptions belong to it (RFC 8620 §7.2) and end with it.
 */
export const appPasswordCredential = (keyId: string) => `key:${keyId}`;
export const oauthCredential = (sessionId: string, clientId: string) =>
  `oauth:${sessionId}:${clientId}`;

/** A refresh replaces the token in two writes, so one just revoked may have a successor coming. */
const ROTATION_GRACE_MS = 60 * 1000;

/**
 * True while the credential could still sign in to the account: it exists, has not expired, and
 * its user is not banned and owns the account. Reads D1 only, no Better Auth.
 *
 * An OAuth client signs in with its refresh token, which signing out of the client revokes. Its
 * sign-in session has to exist too, but may have run out: a session lasts a week, while a closed
 * webmail can still renew its token for a month. A client that never got a refresh token has
 * nothing but the session.
 */
export async function isCredentialActive(
  env: Pick<Env, "DB">,
  credential: string,
  accountId: string,
): Promise<boolean> {
  const [kind, id = "", ...rest] = credential.split(":");
  const { apikey, mailAccount, oauthRefreshToken, session, user } = schema;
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
  } else if (kind === "oauth") {
    const [found] = await db
      .select({
        ...owner,
        sessionExpiresAt: session.expiresAt,
        refreshExpiresAt: oauthRefreshToken.expiresAt,
        revoked: oauthRefreshToken.revoked,
      })
      .from(session)
      .innerJoin(user, eq(user.id, session.userId))
      .innerJoin(mailAccount, ownsAccount)
      .leftJoin(
        oauthRefreshToken,
        and(
          eq(oauthRefreshToken.sessionId, session.id),
          eq(oauthRefreshToken.clientId, rest.join(":")),
        ),
      )
      .where(eq(session.id, id))
      // Only the newest token counts: one that the client lost is never revoked. Their times are
      // whole seconds, so of a refresh within one second the token still in use comes first.
      .orderBy(desc(oauthRefreshToken.createdAt), sql`${oauthRefreshToken.revoked} IS NOT NULL`)
      .limit(1);
    row = found && {
      ...found,
      expiresAt: found.revoked
        ? new Date(found.revoked.getTime() + ROTATION_GRACE_MS)
        : (found.refreshExpiresAt ?? found.sessionExpiresAt),
    };
  }
  if (!row || (row.expiresAt && row.expiresAt.getTime() <= now)) return false;
  return !row.banned || (row.banExpires !== null && row.banExpires.getTime() <= now);
}
