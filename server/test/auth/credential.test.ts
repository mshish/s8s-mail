import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { isCredentialActive } from "../../src/auth/credential";
import type { Principal } from "../../src/auth/types";
import { bootstrapAdmin, userWith, type TestUser } from "../helpers/accounts";
import {
  basic,
  bearer,
  callJmap,
  createAppPassword,
  JMAP_RESOURCE,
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

  it("follows the sign-in session behind an access token", async () => {
    const tokens = await oauthTokens(ana.session, JMAP_RESOURCE);
    const { credential, accountId } = await principalOf(bearer(tokens.body.access_token));
    expect(credential).toMatch(/^session:/);
    expect(await isCredentialActive(env, credential, accountId)).toBe(true);
    await env.DB.prepare("DELETE FROM session").run();
    expect(await isCredentialActive(env, credential, accountId)).toBe(false);
  });

  it("ends with a ban, and resumes when the ban runs out", async () => {
    const { credential, accountId } = await appPassword();
    await ban(ana.userId, null);
    expect(await isCredentialActive(env, credential, accountId)).toBe(false);
    await ban(ana.userId, Date.now() - 1000);
    expect(await isCredentialActive(env, credential, accountId)).toBe(true);
  });
});
