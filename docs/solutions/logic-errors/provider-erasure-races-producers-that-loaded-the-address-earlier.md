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

- `_markContactPushed` looks up the row the address was picked from (`registrations`, or `users` for account campaigns). If that row is gone, it schedules `deleteResendContactForErasure` for the address. A gone row means the person was erased, or their address changed, while the worker held the address.
- When the compare-and-set rejects the mark (`not-pending`, `run-not-pushing`), the caller's push still happened. The mutation checks whether any `registrations` or `users` row still holds the address, and schedules the delete when none does. The compare-and-set still owns the counters and stamps.
- `completeEmailKeyedErasure` schedules the delete whenever the sweep finishes and the row has no `resendContactDeletedAt` receipt, whatever the row's status. A second DELETE is harmless because 404 counts as done.

Each case has a convex-test regression in `convex/__tests__/accountDeletion.test.ts` that failed before its fix, including "an overlapping worker whose push lost the mark race still deletes the contact of an erased address".

## Why This Works

Erasure cannot stop a producer that already holds the address. It can only delete what exists when it runs. The producer is the one party that knows a write happened after that point, so it has to check, when it records the write, that the subject still exists, and undo the write if not. The delete is idempotent, so compensating on every path costs at most a redundant 404.

Scheduling the delete is not the same as deleting the contact. `deleteResendContactForErasure` retries transient failures, but after a permanent failure or its last retry it logs `account_deletion_resend_contact_failed` and stops, and the contact stays. That log line is the only signal, and it does not name the address. When the erasure or repair command scheduled the delete, the recovery is to fix the cause and re-run that command. A delete scheduled by a broadcast push has no command to re-run. Its `_markContactPushed` warning names the address only in masked form. The full address is in that wave run's `wavePickedContacts` rows: those of completed runs are kept, and those of a discarded or failed run are pruned about 24 hours later. Find the row that matches the masked address, fix the cause, then run `eraseWaitlistEmail` with that address. Once the account is erased, no `users` row holds the address, so the command will not refuse with `has_account`.

## Prevention

- Any new code that creates a Resend contact, or another provider record keyed by a person's address, must answer: what happens if erasure runs between loading the address and the provider call landing? Add the same source-row check at the write's commit point, on its success and rejection paths.
- A repair command that writes proof onto a row another action may be processing must schedule its own side effect unless a durable receipt shows it already happened. Don't rely on the other action reading the new value.
- When a compare-and-set guards bookkeeping after an external call, a rejected compare-and-set does not mean the external call didn't happen.

## Related Issues

- Issue #12311, PR #12314.
- Not covered: contacts under an address the erasure never sees, such as the billing email or a former account address.
