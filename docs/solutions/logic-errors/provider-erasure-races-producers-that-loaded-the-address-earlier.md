---
title: Erasing a provider record races every producer that loaded the address earlier
date: 2026-12-11
category: logic-errors
module: account-deletion
problem_type: logic_error
component: background_job
symptoms:
  - "A completed account erasure leaves the person's Resend contact in place"
  - "A broadcast wave re-creates a Resend contact after the erasure deleted it"
  - "An operator repair stores email proof, but the row completes without a provider delete"
root_cause: async_timing
resolution_type: code_fix
severity: high
related_components: [messaging, service_object]
tags: [account-deletion, gdpr, erasure, resend, broadcast, race-condition, cas, compensation]
---

# Erasing a provider record races every producer that loaded the address earlier

## Problem

Issue #12311: account erasure left the person's Resend contact subscribed. Adding a `DELETE /contacts/{email}` to the erasure's external step (PR #12314, pending merge) was not enough. Code that had read the address before the erasure could still write it back to Resend afterwards.

## Symptoms

- The contact is gone right after the erasure, then reappears once a broadcast wave that picked the address before erasure records its push.
- On the email-keyed repair path, the deletion completes and clears `verifiedEmail` without ever calling Resend.

## What Didn't Work

- **Delete once in the erasure step.** A broadcast worker (`pushBatchAction` in `convex/broadcast/waveRuns.ts`) loads a batch of addresses, then POSTs each one to Resend. A POST that lands after the DELETE creates the contact again. Checking eligibility before the POST narrows the window but leaves the in-flight case open.
- **Compensate only when the push is recorded.** The first fix scheduled a delete in `_markContactPushed` when the address's source row was gone. Two workers can hold the same pending contact. If worker A records its push before the erasure and worker B pushes after it, B's mark is rejected by the compare-and-set (`not-pending`). The rejected mark skipped the cleanup, so the contact stayed.
- **Let the repair rely on the in-flight action.** `completeEmailKeyedErasure` stores the proof on a pending row and assumed the external step would read it. An external action already running had read its snapshot before the proof existed, skipped Resend, and `markExternalComplete` then cleared the proof.

## Solution

Compensate at every point where a producer finishes writing to the provider, including the paths where its bookkeeping is rejected:

- `_markContactPushed` (in `convex/broadcast/waveRuns.ts`) and the legacy exporters (`convex/broadcast/audienceWaveExport.ts`, `convex/broadcast/audienceExport.ts`) check whether **either** `registrations` or `users` still holds the normalized address whenever the source row is gone or the compare-and-set rejects the mark (`not-pending`, `run-not-pushing`). Checking both tables prevents deleting an active contact when an account changed email while a waitlist row still holds the address (or vice versa). When neither table holds the address, `deleteContactIfAddressUnknown` enqueues a row in `pendingResendContactDeletes` and schedules `deleteResendContactForErasure` by `queueId` (so plaintext addresses do not linger in Convex's 7-day `_scheduled_functions` log). The compare-and-set still owns the counters and stamps.
- `completeEmailKeyedErasure` keeps `verifiedEmail` on the deletion row until `deleteResendContactForErasure({ deletionId })` records `resendContactDeletedAt` (which then scrubs `verifiedEmail` on completed rows). `markExternalComplete` refuses to complete a row that holds `verifiedEmail` without `resendContactDeletedAt`, re-arming `advanceErase` so an in-flight `runExternalErase` with a stale snapshot cannot skip Resend and clear the proof.

Each case has a convex-test regression in `convex/__tests__/accountDeletion.test.ts` and `convex/__tests__/audienceExport.test.ts` that failed before its fix, including campaign/non-campaign cross-table retention, rejected CAS marks, legacy exporter races, and repair receipt persistence.

## Why This Works

Erasure cannot stop a producer that already holds the address. It can only delete what exists when it runs. The producer is the one party that knows a write happened after that point, so it has to check, when it records the write, that the subject still exists in either table, and undo the write if not. The delete is idempotent, so compensating on every path costs at most a redundant 404.

Scheduling the delete is not the same as deleting the contact. `deleteResendContactForErasure` retries transient failures with jittered backoff (and `deleteResendContact` retries HTTP 429 in-band honoring `Retry-After`), but after a permanent failure or its last retry it logs `account_deletion_resend_contact_failed` and stops, and the contact stays. That log line is the alert; it never logs the email address, and instead includes non-PII correlation ids (`deletionId` for account-deletion repair, or `queueId` and `source` for waitlist erasure and broadcast compensation).

- **Repair or account-deletion path:** fix the cause (e.g. `RESEND_API_KEY`) and re-run `completeEmailKeyedErasure` (or `deleteResendContactForErasure` with the logged `deletionId` and `attempt: 0`). Once Resend accepts the delete, `recordResendContactDeleted` records `resendContactDeletedAt` and clears `verifiedEmail`.
- **Waitlist erasure or broadcast-push path:** the queued row stays in `pendingResendContactDeletes` until Resend accepts the delete. Fix the cause and re-run `npx convex run accountDeletion/sideEffects:deleteResendContactForErasure '{"queueId":"<id>","attempt":0}'`; on success the queue row is deleted automatically.
- **If no queue row exists** (for example, an operator is responding to a user report after a run completed): do not guess a full email address from a 2-character masked log entry or rely on `wavePickedContacts` (note that `discardWaveRun` schedules immediate deletion of `wavePickedContacts` via `runAfter(0)`, while the daily `wave-runs-cleanup` cron prunes failed runs ~24 hours later as a fallback). Obtain the verified address from the original erasure request or support ticket after confirming the requester's identity out of band, then run `eraseWaitlistEmail` with that verified address. Once the account is erased, no `users` row holds the address, so `eraseWaitlistEmail` will not refuse with `has_account`.

## Prevention

- Any new code that creates a Resend contact, or another provider record keyed by a person's address, must answer: what happens if erasure runs between loading the address and the provider call landing? Add the same source-row check at the write's commit point, on its success and rejection paths.
- A repair command that writes proof onto a row another action may be processing must schedule its own side effect unless a durable receipt shows it already happened. Don't rely on the other action reading the new value.
- When a compare-and-set guards bookkeeping after an external call, a rejected compare-and-set does not mean the external call didn't happen.

## Related Issues

- Issue #12311, PR #12314.
- Not covered: contacts under an address the erasure never sees, such as the billing email or a former account address.
