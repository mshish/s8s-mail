# Calendars

Calendars over JMAP, for the bundled webmail. The API follows [draft-ietf-jmap-calendars-33](https://www.ietf.org/archive/id/draft-ietf-jmap-calendars-33.html) with JSCalendar 2.0 events ([jscalendarbis-22](https://www.ietf.org/archive/id/draft-ietf-calext-jscalendarbis-22.html)), which is what the pinned Bulwark build speaks. Neither is an RFC yet.

## Scope

- Calendars, events, repeating events with edited or cancelled single dates, `.ics` import.
- Invitations from the account's own address, and replies to invitations from others (iMIP, RFC 6047).
- Tasks (`@type: Task`) are stored as given, because the webmail shows a task list next to the calendar.

Left out: phone calendar apps (they need CalDAV), sharing, free/busy lookup, reminders by mail or push (reminders show only while the webmail is open), attachments on events, counter-proposals (shown in the mail, never applied by the server).

## Storage

Everything is in the account's Durable Object, next to its mail. D1 and R2 hold nothing new.

| Table | Holds |
|---|---|
| `calendar` | One row per calendar. Each account starts with one. |
| `calendar_event` | One row per event: the JSCalendar object as JSON, plus `uid`, `recurrence_id` and the instants it starts and last ends. `is_pending` marks an unanswered invitation. |
| `calendar_event_calendar` | Which calendars an event is in. |
| `calendar_notification` | Changes other people made, shown once by the webmail. |
| `itip_seen` | The newest sequence and timestamp per event and sender, so late mail cannot undo newer mail. |
| `itip_pending` | Calendar mail waiting for the alarm. |

The migration only adds tables and triggers, so accounts that already hold mail keep it as it is, and the previous Worker version still runs on a migrated account.

## Repeating events

A series is one row: a rule plus `recurrenceOverrides`. An edited date is an override with only the changed properties. A deleted date is `{"excluded": true}`.

**The server never expands a series.** Bulwark expands in the browser when the server cannot, and expansion is the one calendar job that could outgrow 10 ms CPU. `CalendarEvent/query` returns a series when its span overlaps the range, which can include a series with no date in it. `expandRecurrences: true` answers `cannotCalculateOccurrences`.

## Invitations we send

`CalendarEvent/set` with `sendSchedulingMessages: true` works in this order:

1. The account DO runs the change, works out who needs what message, and rolls back.
2. The Worker sends the messages through the provider for the organizer's domain.
3. The DO runs the change again and keeps it.

If sending fails, nothing is saved and the client gets `forbidden` with the reason. Bulwark then offers to save without invitations.

| Change | Message |
|---|---|
| New event, or a change guests should see | `REQUEST` to all guests, with a higher `SEQUENCE` |
| One date edited | `REQUEST` for that date only |
| Guest removed, event deleted, date deleted | `CANCEL` to those guests |
| Own answer to someone else's event changed | `REPLY` to the organizer, from the invited address |

Times go out with their zone and a generated `VTIMEZONE`. A calendar app that gets the mail shows its usual accept buttons.

## Calendar mail we receive

The mail always lands in the inbox, where the webmail shows the invitation with Accept, Maybe and Decline. **A new invitation never shows on the calendar on its own**, so spam cannot fill it. Accept and Maybe put it there; Decline only sends the answer.

Until then the event is stored as pending: only `CalendarEvent/query` with a plain `uid` filter finds it, and `/changes` does not mention it. Bulwark needs the row, because it can only answer an event the server already has. Without it, the first click on Accept added the event and sent no answer. Two effects to know: the webmail labels a pending invitation "Already in your calendar", and mail that arrived before calendars were deployed has no pending event, so there Accept needs a second click.

Mail changes a stored event without a click only when all of this holds:

- The event is stored, with the same `uid`.
- The sender is the stored organizer (`REQUEST`, `CANCEL`), or a guest already on the user's own event (`REPLY`). A guest can change only their own answer.
- Cloudflare's `Authentication-Results` show that the From address is genuine: DMARC passed, or DKIM or SPF passed for the From domain. An organizer's updates also count when they carry the same DKIM signature domain as the invitation the user accepted, which covers Google and Microsoft signing for a customer's domain.
- `SEQUENCE` and `DTSTAMP` are newer than what was applied before.

An update keeps the user's own reminders, colour and answer. A new time takes the answer the organizer sent, usually "not answered yet". A cancelled event stays, marked cancelled, until the user deletes it.

## Limits

- 100 KB of JSON per event, 50 guests (the SES limit per message).
- 512 KB per imported `.ics` file. Split a larger export.
- 20 calendar messages per change, because each is a subrequest.
- A file with more than one calendar part is handled by its first one.

## CPU

Measured in Node on a cold start, single-threaded, so only a guide to the 10 ms of Workers Free:

| Work | Time |
|---|---|
| Reading an invitation (alarm) | 4 ms, mostly loading the time zone |
| Writing an invitation with its `VTIMEZONE` | 3 to 5 ms |
| Storing 50 imported events | 2 ms plus SQL |
| Reading an `.ics` file, 20 / 40 / 100 / 450 KB | 8 / 10 / 16 / 48 ms |

Large imports go past 10 ms. Workers Free tolerates that now and then, but it can end the request. Nothing is stored in that step, so trying again is safe.
