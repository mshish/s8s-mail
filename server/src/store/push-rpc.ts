import { armAlarm } from "./alarm";
import { CalendarRpc } from "./calendar-rpc";
import { pushHosts } from "./push-hosts";
import { nextPushAt } from "./push-send";
import { noteStateChange, queuePushEmail, subscriptionGet, subscriptionSet } from "./push-store";
import type {
  PushSubscriptionRow,
  PushSubscriptionSetParams,
  PushSubscriptionSetResult,
} from "./push-types";
import type { AccountState } from "./types";

/** PushSubscription RPC surface of the account DO, and what its writes tell the sender. */
export abstract class PushRpc extends CalendarRpc {
  abstract getState(): AccountState;

  /** RPC: the subscriptions made with this credential. */
  pushSubscriptionGet(credential: string): PushSubscriptionRow[] {
    return subscriptionGet(this.calendarSql, credential);
  }

  /** RPC: PushSubscription/set. The verification code of a new one goes out right away. */
  async pushSubscriptionSet(p: PushSubscriptionSetParams): Promise<PushSubscriptionSetResult> {
    this.init(p.accountId);
    const result = this.ctx.storage.transactionSync(() =>
      subscriptionSet(this.calendarSql, p, this.getState()),
    );
    await this.schedulePush();
    return result;
  }

  /** Call inside the transaction that stores a delivered message. */
  protected queuePushEmail(emailId: string): void {
    if (pushHosts(this.env).size > 0) queuePushEmail(this.calendarSql, emailId);
  }

  /** Call after every committed change of the account. */
  protected notePushChange(): void {
    if (pushHosts(this.env).size === 0) return;
    noteStateChange(this.calendarSql, this.getState());
    this.ctx.waitUntil(this.schedulePush());
  }

  protected async schedulePush(): Promise<void> {
    const at = nextPushAt(this.calendarSql, pushHosts(this.env));
    if (at !== null) await armAlarm(this.ctx.storage, at);
  }
}
