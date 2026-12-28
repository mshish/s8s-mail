import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { accountStub } from "../../src/store/subscribe";
import { run, setupCalendar } from "../helpers/calendar";
import { deliver } from "../helpers/jmap";
import { getEmails } from "../helpers/ingest";

const TABLES = [
  "calendar",
  "calendar_event",
  "calendar_event_calendar",
  "calendar_notification",
  "itip_seen",
  "itip_pending",
  // Added after the calendars, so an account of that time does not have them either.
  "push_email",
  "push_subscription",
];

it("adds calendars to an account that already holds mail and leaves the mail alone", async () => {
  const accountId = "cal-migrate";
  const to = "cal-migrate@example.com";
  const t = await setupCalendar(accountId, [to]);
  await deliver(accountId, to, { subject: "Old mail", text: "Kept." });
  const properties = ["subject", "preview", "mailboxIds", "keywords"];
  const before = await getEmails(t.app, accountId, properties);
  expect(before).toHaveLength(1);

  await runInDurableObject(accountStub(env, accountId), async (instance, state) => {
    const { sql } = state.storage;
    // Back to the schema the previous version left behind.
    for (const table of TABLES) sql.exec(`DROP TABLE ${table}`);
    sql.exec("DELETE FROM meta WHERE key = 'calendarSeeded'");
    sql.exec("DELETE FROM change_log WHERE type LIKE 'Calendar%'");
    sql.exec(
      "DELETE FROM __drizzle_migrations WHERE rowid IN (SELECT rowid FROM __drizzle_migrations ORDER BY rowid DESC LIMIT 3)",
    );
    await (instance as unknown as { initStore(): Promise<void> }).initStore();
  });

  const { list } = await run(t.app, "Calendar/get", { accountId, ids: null });
  expect(list).toMatchObject([{ name: "Calendar", isDefault: true }]);
  expect(await getEmails(t.app, accountId, properties)).toEqual(before);
});
