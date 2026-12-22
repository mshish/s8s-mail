import { DurableObject } from "cloudflare:workers";
import {
  calendarGet,
  calendarSet,
  eventGet,
  eventQuery,
  eventSet,
  notificationDestroy,
  notificationGet,
  notificationQuery,
} from "./calendar-store";
import type {
  CalendarSetParams,
  CalendarSetResult,
  EventQueryParams,
  EventSetParams,
  EventSetResult,
  NotificationQueryParams,
} from "./calendar-types";
import { StoreSql } from "./jmap-store/sql";

/** Thrown to undo a dry run; never leaves this module. */
class DryRun extends Error {}

/**
 * Calendar RPC surface of the account DO (docs/calendar.md): thin wrappers over
 * ./calendar-store. Writes run in one transaction and push a StateChange afterwards.
 */
export abstract class CalendarRpc extends DurableObject<Env> {
  protected readonly calendarSql: StoreSql;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.calendarSql = new StoreSql(ctx.storage);
  }

  abstract init(accountId: string): void;
  abstract broadcastStateChange(): void;

  calendarGet(ids: string[] | null) {
    return calendarGet(this.calendarSql, ids);
  }

  calendarSet(p: CalendarSetParams): CalendarSetResult {
    this.init(p.accountId);
    const result = this.ctx.storage.transactionSync(() => calendarSet(this.calendarSql, p));
    if (result.ok && result.oldState !== result.newState) this.broadcastStateChange();
    return result;
  }

  calendarEventGet(ids: string[] | null, max: number) {
    return eventGet(this.calendarSql, ids, max);
  }

  calendarEventQuery(p: EventQueryParams) {
    return eventQuery(this.calendarSql, p);
  }

  /** RPC: CalendarEvent/set. With `dryRun` the answer is computed and everything undone. */
  calendarEventSet(p: EventSetParams): EventSetResult {
    this.init(p.accountId);
    let result: EventSetResult | undefined;
    try {
      this.ctx.storage.transactionSync(() => {
        result = eventSet(this.calendarSql, p);
        if (p.dryRun) throw new DryRun();
      });
    } catch (err) {
      if (!(err instanceof DryRun)) throw err;
      return result!;
    }
    if (result!.ok && result!.oldState !== result!.newState) this.broadcastStateChange();
    return result!;
  }

  /** RPC: the address new events are organized with (ParticipantIdentity `isDefault`). */
  calendarSetAddress(accountId: string, address: string): void {
    this.init(accountId);
    this.calendarSql.run(
      `INSERT INTO meta (key, value, updated_at) VALUES ('calendarAddress', ?1, ?2)
       ON CONFLICT (key) DO UPDATE SET value = ?1, updated_at = ?2`,
      address,
      Date.now(),
    );
  }

  calendarNotificationGet(ids: string[] | null) {
    return notificationGet(this.calendarSql, ids);
  }

  calendarNotificationQuery(p: NotificationQueryParams) {
    return notificationQuery(this.calendarSql, p);
  }

  calendarNotificationDestroy(ids: string[]) {
    const result = this.ctx.storage.transactionSync(() =>
      notificationDestroy(this.calendarSql, ids),
    );
    if (result.destroyed.length > 0) this.broadcastStateChange();
    return result;
  }
}
