import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isCredentialActive } from "../../src/auth/credential";
import type { Principal } from "../../src/auth/types";
import { bootstrapAdmin, userWith, type TestUser } from "../helpers/accounts";
import {
  basic,
  bearer,
  callJmap,
  createAppPassword,
  JMAP_RESOURCE,
  oauthPost,
  oauthTokens,
  resetDb,
} from "../helpers/auth-jmap";

vi.mock("../../src/send", () => ({ sendSystemMail: vi.fn(async () => {}) }));

async function principalOf(authorization: string) {
  const res = await callJmap(authorization);
  expect(res.status).toBe(200);
  const p = (await res.json()) as Principal;
  return { credential: p.credential!, accountId: p.accountIds[0]! };
}

const ban = (userId: string, until: number | null) =>
  env.DB.prepare("UPDATE user SET banned = 1, ban_expires = ? WHERE id = ?")
    .bind(until, userId)
    .run();

const DAY = 24 * 60 * 60 * 1000;
/** Moves the clock on by `ms`. */
const later = (ms: number) => vi.spyOn(Date, "now").mockReturnValue(Date.now() + ms);

async function signIn(user: TestUser) {
  const { body } = await oauthTokens(user.session, JMAP_RESOURCE);
  return { ...(await principalOf(bearer(body.access_token))), refresh: body.refresh_token };
}

/** A push subscription outlives the request that made it, so its credential is checked later. */
describe("isCredentialActive", () => {
  let ana: TestUser;
  beforeEach(async () => {
    await resetDb();
    ana = await userWith(await bootstrapAdmin(), "password");
  });

  const appPassword = async () =>
    principalOf(basic(ana.email, await createAppPassword(ana.session)));

  it("follows the app password", async () => {
    const { credential, accountId } = await appPassword();
    expect(await isCredentialActive(env, credential, accountId)).toBe(true);
    expect(await isCredentialActive(env, credential, "someone-else")).toBe(false);
    await env.DB.prepare("DELETE FROM apikey").run();
    expect(await isCredentialActive(env, credential, accountId)).toBe(false);
  });

  describe("of an OAuth client", () => {
    afterEach(() => vi.restoreAllMocks());

    it("lasts as long as its refresh token, also past the week of the sign-in session", async () => {
      const { credential, accountId } = await signIn(ana);
      expect(credential).toMatch(/^oauth:.+:bulwark-lite$/);
      expect(await isCredentialActive(env, credential, accountId)).toBe(true);
      expect(await isCredentialActive(env, credential, "someone-else")).toBe(false);
      later(20 * DAY);
      expect(await isCredentialActive(env, credential, accountId)).toBe(true);
      later(11 * DAY);
      expect(await isCredentialActive(env, credential, accountId)).toBe(false);
    });

    it("ends when the user signs out of the client, but not when the token is renewed", async () => {
      // A closed tab lost this token without revoking it.
      await signIn(ana);
      await env.DB.prepare("UPDATE oauth_refresh_token SET created_at = created_at - 5000").run();
      const { credential, accountId, refresh } = await signIn(ana);
      const renewed = await oauthPost("token", {
        grant_type: "refresh_token",
        refresh_token: refresh,
        resource: JMAP_RESOURCE,
      });
      expect(renewed.status).toBe(200);
      later(DAY);
      expect(await isCredentialActive(env, credential, accountId)).toBe(true);
      vi.restoreAllMocks();
      expect((await oauthPost("revoke", { token: renewed.body.refresh_token })).status).toBe(200);
      later(2 * 60 * 1000);
      expect(await isCredentialActive(env, credential, accountId)).toBe(false);
    });

    it("ends with the sign-in session when that is ended early", async () => {
      const { credential, accountId } = await signIn(ana);
      await env.DB.prepare("DELETE FROM session").run();
      expect(await isCredentialActive(env, credential, accountId)).toBe(false);
    });

    it("lasts as long as the session for a client without a refresh token", async () => {
      const { credential, accountId } = await signIn(ana);
      await env.DB.prepare("DELETE FROM oauth_refresh_token").run();
      expect(await isCredentialActive(env, credential, accountId)).toBe(true);
      later(8 * DAY);
      expect(await isCredentialActive(env, credential, accountId)).toBe(false);
    });
  });

  it("ends with a ban, and resumes when the ban runs out", async () => {
    const { credential, accountId } = await appPassword();
    await ban(ana.userId, null);
    expect(await isCredentialActive(env, credential, accountId)).toBe(false);
    await ban(ana.userId, Date.now() - 1000);
    expect(await isCredentialActive(env, credential, accountId)).toBe(true);
  });
});
