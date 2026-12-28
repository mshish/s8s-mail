# Push to phones

A mail app that is open keeps a live connection (`/jmap/eventsource`). A closed one can't, so it registers a **push subscription** (RFC 8620 §7.2): a URL at a push service, which wakes the phone. This page says what the server sends there and when.

## Turning it on

Set `PUSH_HOSTS` to the push services that subscriptions may point at, comma-separated:

```jsonc
"PUSH_HOSTS": "relay.example.com"
```

Only `https` URLs on exactly these hosts are accepted. The client chooses the URL, so without the list anyone with a mailbox could make the server send requests anywhere. For Bulwark's Android app this is the host of its relay, shown in the app's notification settings.

Empty (the default) turns push off: the session stops advertising `urn:ietf:params:jmap:emailpush`, new subscriptions are refused, and existing ones stay stored but get nothing. That is also the way back if something goes wrong.

## What is sent

1. **`PushVerification`**, right after a subscription is created. The client sends the code back with `PushSubscription/set`, which proves that the URL is its own. Until then nothing else goes there.
2. **`EmailPush`** (draft-ietf-jmap-emailpush) for new mail that matches the filter in the subscription's `emailPush`. It goes out once the body is parsed, so the preview is there when the phone asks, or after 30 seconds without. Only delivered mail counts, not drafts or imports.
3. **`StateChange`** for the subscription's `types`. `EmailDelivery` goes at once. Everything else (a message read in the webmail) waits 15 seconds to collect more, and goes at most once a minute. An `EmailPush` carries the `Email` state, so no `StateChange` follows for the same change.

**The push service never sees mail.** Pushes are not encrypted, so an `EmailPush` can only name `id` and `threadId`; the client fetches the rest from the server itself. The service does learn the account id, the ids, and when mail arrives.

## Rules

- A subscription belongs to the app password (or sign-in session) that made it. Other credentials of the same user can't see it. Before every push the server checks in D1 that the credential still works; if not, the subscription is deleted.
- It lasts 90 days or what the client asked for, whichever is shorter, and every delivery starts that time again.
- One POST per alarm run, so a push never shares the 10 ms CPU of a body parse. Several waiting messages (up to 30) go in one push.
- 429, 5xx and network errors are tried again: after `Retry-After`, or 5 seconds, doubling up to an hour. Mail that could not be announced within a day is dropped. Any other refusal ends that push but **not** the subscription: a relay answers 404 until the app has registered the phone again, and an app takes a missing subscription for one that was revoked.
- At most 20 subscriptions per account; one that is never verified is removed after a day.

## Left out

- **Encrypted pushes** (`keys`, RFC 8291) are refused. The draft requires them for `emailPush`; Bulwark's app sends none, which is why this server takes `emailPush` without them and limits it to ids. A browser's own push service needs keys (and VAPID), so it can't be used directly.
- `emailCount` (`countProperties` is `[]`).
- Only the user's first account pushes. This changes nothing while a user has one mailbox.

## Cost on Workers Free

Per message and phone: one alarm run, one outgoing request, one D1 read and a few SQLite rows written. Nothing runs while no mail arrives.
