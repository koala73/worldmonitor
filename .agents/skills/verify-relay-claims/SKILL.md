---
name: verify-relay-claims
description: Model-check that the notification relay alerts every matched user once when a Redis or Convex request fails. Use when changing processEvent, the dedup claim, readHeldDedupKeys, the re-queue after a failed read, or getUserTier and cacheUserTier in scripts/notification-relay.cjs, or recordDedupOutcome in scripts/shared/notification-dedup.cjs.
metadata:
  internal: true
---

# Verify relay claims

**Property.** When one Redis or Convex request fails or loses its response, every user whose rule matches a critical real-time event gets the alert exactly once.

**Harm.** A missed alert is silent. Before #10222, a failed channel read left the user's dedup claim in place, so the alert was suppressed on every channel for 30 minutes (SM-115).

The relay reads every matched user's dedup key with one `MGET`. A user who already holds a claim is skipped without a channel read. For each other user, it:

1. Reads the user's channels from Convex.
2. Waits for its turn. One user at a time claims and sends.
3. Claims `wm:notif:dedup:<user>:<hash>` with `SET NX`.
4. Sends.

When the channel read fails, nothing is claimed, and the relay re-queues the event. A failed `MGET` counts as no claims; the `SET NX` still decides who may send.

## Run

```bash
node --import tsx --test tests/notification-relay-claim-model.test.mts
```

It takes under a second and runs in CI with the other data tests. It checks three things:

- With no failures, each of two users is alerted once.
- With one failed or lost request anywhere, each user is still alerted once.
- With a failed or lost dedup claim and a failed channel read, every user is still alerted. A critical alert is sent when its claim errors, so this check allows a second alert.

## How it works

The model runs the real `processEvent` through `tests/helpers/interleavings.mjs`. It serves Upstash from the model Redis and Convex from fixed answers. Telegram sends are recorded and never fail. One relay processes the event and then each re-queued copy.

There is one actor, so the explorer varies where faults land, not the order of steps. Each Redis command and each Convex request can fail before it runs or lose its response after.

Each run starts a fresh relay. Setup resets the claim-token counter, the blocked-link cache and the in-process fail-open reservations. Without this, a reservation from one run suppresses an alert in the next, and the model reports a false bug.

## Reading a failure

A failure prints the users who were not alerted once, and the requests in order, for example:

```
sends per user user-a: 1, user-b: 0
  relay: SET wm:notif:dedup:user-a:...
  relay: SET wm:notif:dedup:user-b:...
  relay: POST /relay/channels user-b (request failed, nothing applied)
```

"the relay made requests the model does not serve" means `processEvent` called a new endpoint. Add it to the fake `fetch` in the test, with a fault point when its failure can cost an alert.

## Proving the model can fail

```bash
node scripts/check-model-mutations.mjs relay-claims
```

It applies two breaks to the real relay one at a time, runs the model, and restores the file:

- The claim is written before the channel read, so a failed read keeps it. This is SM-115, first fixed by #10222.
- A failed entitlement cache write clamps a paying user to free tier. This model found it.

Each must be caught. Run against the relay from before #10222 (`59f877b0b9^`), the model fails with the SM-115 trace.

## Scope

Covered:

- One critical `rss_alert` matching two real-time Telegram rules.
- Up to `CHANNELS_FETCH_RETRY_MAX` re-queues.
- One fault anywhere, and two faults on dedup claims and channel reads.

Not covered:

- A failed entitlement read. It drops that user's alert on purpose, because the paywall fails closed (#3485).
- Two faults elsewhere. A failed channel read followed by a failed re-queue `LPUSH` can lose the alert. The relay logs it.
- Two relays processing the same event.
- `releaseRealtimeClaim` and `releaseDedupClaim`. Only tripwire alerts release a claim.
- Shutdown. On SIGTERM the relay waits up to 50 s for the event in progress, and then puts it back on the queue only if nobody was claimed for it; `tests/notification-relay-shutdown.test.mjs` runs the real process.
- A relay killed mid-event. The popped event is gone, and the one user claimed but not yet sent stays suppressed for the dedup window. `tests/notification-relay-user-concurrency.test.mjs` pins that bound.
- Quiet hours, digests, other channels and send failures. A failed send keeps its claim, so delivery is at most once.

## Coverage record

| Check | Code |
|---|---|
| relay actor | `processEvent`, `readHeldDedupKeys`, `checkDedup`, `requeueAfterChannelsFailure`, `getUserTier`, `cacheUserTier` in `scripts/notification-relay.cjs`; `recordDedupOutcome`, `releaseFailOpenFallback` in `scripts/shared/notification-dedup.cjs` |

**Last confirmed against:** `e34ae72657`, plus the commits that made users take turns to claim and send, and that made SIGTERM wait for the event.

When any covered function changes, reread it against the model, rerun the check, and move this line forward only after both pass.
