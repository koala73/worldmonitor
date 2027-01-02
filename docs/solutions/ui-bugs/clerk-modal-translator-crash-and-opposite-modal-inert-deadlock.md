---
title: "Clerk v6 dashboard modals crash under browser translation and deadlock inert on overlapping SignUp/SignIn opens"
date: 2027-01-02
category: ui-bugs
module: src/services/clerk.ts
problem_type: ui_bug
component: authentication
symptoms:
  - "Daily checkout-availability readout triggers KILL on dashboard auth_open_failed (`Clerk did not display an interactive sign-in form`) while `/pro` shows zero failures"
  - "Translated browser sessions (`translated-ltr` / `<font>` wrappers) throw `NotFoundError: Failed to execute 'removeChild' on 'Node': The node to be removed is not a child of this node.` inside Clerk's React tree, leaving subsequent Sign In clicks with `form_state: no-modal`"
  - "Rapid or overlapping SignUp-then-SignIn clicks (e.g. WorkspaceSavePill followed by Sign In) leave `modalCount: 2, controlCount: 8, rejected: { hiddenAncestor: 8 }` with both Clerk modal portals marked `inert`"
root_cause: incomplete_cleanup
resolution_type: code_fix
severity: high
related_components:
  - authentication
  - frontend_dom
tags: [clerk, modal, translator, removeChild, inert, focus-trap, dashboard, pro-parity, mutation-observer]
---

## Problem

Dashboard sign-in and sign-up surfaced two distinct Clerk v6 DOM failures in production while `/pro` had zero auth failures:

1. **Missing translator DOM isolation on the dashboard:** `pro-test/src/services/clerk.ts` installed `protectClerkDomFromTranslators()` before `clerk.load()` and `pro-test/src/main.tsx` installed `installDetachedNodeGuards()`, whereas `src/services/clerk.ts` only set `translate="no"` inside `readyOrDismissed()` after Clerk had already mounted. Browser translators wrapped Clerk's React-owned text nodes in `<font>`, causing `NotFoundError: removeChild` that crashed Clerk's React UI root.
2. **Mutual `inert` focus-trap deadlock on overlapping SignUp/SignIn opens:** Calling `clerk.openSignIn()` while `clerk.openSignUp()` was already open or still loading its lazy UI chunks caused Clerk v6 to mount both `.cl-modalBackdrop` portals simultaneously (`SignUp`: 3 controls, `SignIn`: 5 controls -> `modalCount: 2, controlCount: 8`). Each modal's focus trap set `inert` on every sibling body child, including the other modal's portal, locking all 8 controls and freezing the page.

Sentry WORLDMONITOR-1NY, WORLDMONITOR-1NZ.

## Solution

1. **Shared Clerk DOM safety (`shared/clerk-dom-safety.ts`):** Extracted `protectClerkDomFromTranslators()` and `installDetachedNodeGuards()` from `pro-test/src/services/clerk-dom-safety.ts` (keeping a re-export there for `/pro` callers and test stubs) and wired both into `src/services/clerk.ts` `initClerk()` before `clerk.load()`, rolling both back if `clerk.load()` rejects.
   - Protected roots are tracked per document in a `WeakMap<Document, WeakSet<Node>>` (zero strong references to detached modal elements; O(1) teardown on `stop()`).
   - Mixed-container protection scopes `translate="no"` and detached-node `removeChild` recovery strictly to Clerk-owned roots (`.cl-modalBackdrop`, `[role="dialog"]`, `[data-clerk-component]`, `#clerk-components`), so first-party siblings in the same container keep native `NotFoundError` behavior.
2. **Opposite-modal close + async unmount wait (`src/services/clerk.ts`):** Before calling `openSignIn` or `openSignUp` in `openClerkSurface()` and `openSignInAndWait()`, close the opposite modal (`closeClerkModal('sign-up')` / `closeClerkModal('sign-in')`).
   - When no modal is mounted yet (including the 50 ms chunk-load race), the close cancels the in-flight opposite open synchronously with zero extra latency.
   - When an outgoing modal is already mounted in the DOM (and not on `in-app-retry`, which already waited for unmount), wait across frames bounded by `SIGN_IN_REOPEN_MAX_WAIT_MS` until the closing surface unmounts before invoking `waitForClerkSurfaceOpen()`, keeping `isClerkSignInOpen()` true via `pendingSwitch` during a sign-in switch so dismissal watchers and `readyOrDismissed()` never read the dying opposite modal.

## Verification & Prevention

- Live Playwright verification on `/dashboard` reproduced the exact `modalCount: 2, controlCount: 8, hiddenAncestor: 8` deadlock when calling `openSignUp()` and `openSignIn()` 50 ms apart, and confirmed `closeSignUp(); openSignIn()` yields `modalCount: 1, controlCount: 5, usable: 2, inert: false` in both directions and across both 50 ms/250 ms chunk-load and already-mounted timings.
- Unit/DOM regression tests in `tests/dom/clerk-deferred-sign-in.test.mts` cover translator protection during `initClerk()`, mixed-container preservation of first-party `NotFoundError`, cleanup of both observer and `Node.prototype.removeChild` on failed `clerk.load()`, fresh observer installation on retry, synchronous opposite-modal close (including throw tolerance before UI attachment), and async exit-animation unmount waiting.
- **Rule to keep:** Any new Clerk modal entry point must close the opposite Clerk modal before opening, and any `Node.prototype.removeChild` recovery must stay strictly scoped to Clerk-owned roots with a paired first-party preservation test.
