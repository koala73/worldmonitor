# Pro monetization — current architecture

**Last verified**: 2026-07-27 (public lifecycle, plan, price, and capability facts now share one generation chain).

Factual snapshot of the repository architecture for authentication, payments, entitlements, and billing management. Checkout source references were reviewed on 2026-09-15; deployment must be verified separately.

## Stack at a glance

| Concern | Provider | Primary entry points |
|---|---|---|
| Auth | **Clerk** (`@clerk/clerk-js` headless on main app, `@clerk/clerk-react` on `/pro`) | `src/services/clerk.ts`, `pro-test/src/services/checkout.ts` |
| Payments | **Dodo Payments** (top-level redirect to hosted checkout + guarded full-page return) | `convex/lib/dodo.ts`, `src/services/checkout.ts`, `pro-test/src/services/checkout.ts`; neither browser bundle requires the overlay SDK |
| Entitlements | **Convex** (`subscriptions` + `entitlements` tables, reactive WebSocket) | `convex/payments/*`, `src/services/entitlements.ts`, `src/services/billing.ts` |
| Referral attribution | **Dodo → Affonso** (via `metadata.affonso_referral` contract) | `convex/payments/checkout.ts:131`, `convex/payments/subscriptionHelpers.ts:299` |
| Billing portal | **Dodo customer portal** | `api/customer-portal.ts`, `convex/payments/billing.ts`, `src/services/billing.ts:openBillingPortal` |
| Gateway auth | Clerk bearer JWT + `validateBearerToken` | `server/auth-session.ts`, `api/create-checkout.ts` |

## Tier model

The authoritative lifecycle, plan, price, visibility, and checkout metadata lives in `convex/config/productCatalog.ts`. The MCP capability count comes from `api/mcp/registry/index.ts`. `npm run product:facts` combines those sources into committed Edge, Railway, static, structured-data, and agent-discovery artifacts; normal production build commands run it automatically. `npm run product:facts:check` is the non-mutating freshness gate.

Products are served at runtime from `https://api.worldmonitor.app/api/product-catalog`; generated client configuration lives in `pro-test/src/generated/tiers.json`:

- **Free** — `price: 0`, no productId, card links to dashboard.
- **Pro Monthly** — `pdt_0Nbtt71uObulf7fGXhQup` ($39.99/mo).
- **Pro Annual** — `pdt_0NbttMIfjLWC10jHQWYgJ` ($359.99/yr, 3 months free vs monthly).
- **Pro Business Monthly** — `pdt_0NjyFDbhURh2oROgPIU3G` ($49.99/mo, commercial license + CSV/JSON/PDF export + 250 MCP/SDK calls/day).
- **Pro Business Annual** — `pdt_0Nk072fxPUcHWivZRtlQW` ($449.99/yr, 3 months free vs monthly).
- **Desktop keys** — Pro includes 2 and Pro Business 3 (same `wm_` format; kind stored server-side). They give the subscriber a signed-in Pro session's access from the desktop app, up to 7,500 requests/day and 120/minute per account, and are denied on `/api/v2/`, shipping webhooks, MCP via key and OAuth key grants. They are denied, not revoked, when coverage lapses. On a self-hosted install (`LOCAL_API_MODE=docker`), each browser user can store their own desktop key through the sidecar's `/api/selfhost-key` route (HttpOnly `wm-desktop-key` cookie, 30 days). The sidecar checks it against `GET /api/desktop-key/status`, which accepts desktop-kind keys only and does not charge the meter, then relays the paths in `shared/selfhost-relay-paths.js` (`PREMIUM_RPC_PATHS` minus the API-only set) to the cloud with that key. Relayed calls are charged to the owner's desktop allocation. Operator keys (`WORLDMONITOR_API_KEY`, `WORLDMONITOR_VALID_KEYS`) are never relayed, and `WORLDMONITOR_SELFHOST_RELAY=off` disables the relay. The per-owner meter is the only enforced bound on one key serving many visitors; there is no operator-wide key.
- **API Starter** — `pdt_0NbttVmG1SERrxhygbbUq` ($99.99/mo, 1k req/day).
- **API Annual** — `pdt_0Nbu2lawHYE3dv2THgSEV` ($899.99/yr, ~25% discount).
- **API Business** — `pdt_0Nbttg7NuOJrhbyBGCius` ($299.99/mo) and **API Business Annual** — `pdt_0NkHjzMhGp3m45sZLQ7BQ` ($2,699.99/yr, ~25% discount; 10k req/day, commercial-use license + 5 bundled Pro seats at any corporate email domain; Starter→Business upgrades ride the Dodo collection/portal path).
- **Enterprise** — `mailto:enterprise@worldmonitor.app` (contact sales).

## Auth — Clerk

- **Init**: `src/services/clerk.ts` exposes `initClerk()`, `openSignIn()`, `signOut()`, `getClerkToken()` (50s cached, in-flight deduped, generation-guarded against account-switch races).
- **UserButton**: mounted by `src/components/AuthHeaderWidget.ts` when signed in; `"Sign In"` button when signed out.
- **JWT template**: `"convex"` preferred (carries `plan` claim for faster server checks); falls back to default session token.
- **`/pro` surface**: lazily loads `@clerk/clerk-js` via `pro-test/src/services/checkout.ts:ensureClerk()`, styled to match marketing page.
- **Desktop (Tauri)**: Clerk session token stored in macOS Keychain; deep-link callback wiring under `src-tauri/`.
- **Auth state**: `src/services/auth-state.ts` centralizes the current session; subscribers include billing watch, entitlement watch, referral service, auth header widget.

## Payments — Dodo

### Checkout creation

One Convex action at `convex/payments/checkout.ts`: `internalCreateCheckout` (internal action), called by `/relay/create-checkout` with the trusted userId from the edge gateway (`api/create-checkout.ts`). There is no public checkout action: a direct Convex call would skip the edge's per-user and per-IP budgets, and Dodo rate-limits our shared API key.

It calls `_createCheckoutSession()`, which:

1. Validates `returnUrl` against an allow-listed set of worldmonitor.app origins.
2. Builds metadata: `wm_user_id` (HMAC-signed via `convex/lib/identitySigning.ts`), `wm_login_email` + `wm_login_email_sig` (the Clerk login email authenticated for this checkout, signed as a **separate** field so the `wm_user_id_sig` payload stays `userId` alone and pre-existing sessions keep verifying), + optional `affonso_referral`.
3. Calls `checkout()` from `convex/lib/dodo.ts`.
4. Returns `{ checkout_url }` for hosted checkout navigation.

### Duplicate guard

Before creating a session, `getCheckoutBlockingSubscription` checks for active/on_hold/cancelled subs. If one exists, throws/returns `ACTIVE_SUBSCRIPTION_EXISTS` with the blocking plan info — clients route the user to billing portal instead of creating a second sub.

### Checkout flow

Both surfaces take the same path since #4449: a top-level redirect to Dodo's hosted checkout. The overlay iframe could not host Dodo's nested 3DS/fraud stack.

- **Live path**: `startCheckout()` (`src/services/checkout.ts`, `pro-test/src/services/checkout.ts`) creates the session at the edge endpoint, then navigates full-page. Dodo returns the buyer to the dashboard on the guarded `?wm_checkout=return` contract; `src/services/checkout-return.ts:handleCheckoutReturn()` reads the params, reconciles success only against authoritative Dodo evidence (`subscription_id`/`payment_id` plus a success status), and cleans the URL.
- **Overlay removed**: neither surface initializes the Dodo overlay SDK. The dashboard's unused overlay event handler, callback wiring, watchdog and SDK dependency have been removed. Hosted checkout uses `safeHostedCheckoutUrl()` before navigation; live entitlement subscriptions and the guarded return handler own activation.

### Webhook → subscription lifecycle

`convex/payments/subscriptionHelpers.ts` handles Dodo webhook events (`subscription.active`, `subscription.renewed`, `subscription.updated`, `payment.succeeded`, refunds). On first `subscription.active`, writes `subscriptions` row, recomputes `entitlements`, and credits referral attribution if `metadata.affonso_referral` matches a `userReferralCodes` row.

**Lifecycle-email recipient** (`subscription.active` only). Resolved in this order: the signed `wm_login_email` from checkout metadata, verified against the finally-resolved `userId` and aged against the event clock (`CHECKOUT_LOGIN_EMAIL_MAX_AGE_MS`, 7 days); then `users.email`; then the Dodo checkout email. The `users` row is only as fresh as the buyer's last page load for that userId, so a Clerk portal email change made in a long-lived tab leaves it stale — the stamped value is as fresh as the checkout itself. Every rejection at the first rung is a silent fall-through to the next, never a failure to send. The `customers` row keeps the checkout email regardless; it mirrors Dodo's record for portal lookups.

## Entitlements — Convex

- **Schema**: `subscriptions` (userId, planKey, status, currentPeriodEnd, dodoSubscriptionId) + `entitlements` (userId, tier, validUntil, derived from subscriptions).
- **Reactive watch**: `src/services/billing.ts:initSubscriptionWatch()` subscribes to `getSubscriptionForUser` over WebSocket. Updates fire within seconds of webhook processing.
- **Panel gating**: `src/services/entitlements.ts` exposes `isEntitled()`, `hasTier()`; `panel-layout.ts` reloads on free→pro transition so locked panels unlock without manual refresh.
- **Cache invalidation**: entitlement changes delete the Redis cache entry via Upstash REST API before the reload.

## Billing management

- **Entry point**: `UnifiedSettings.ts:450` renders a `<button class="manage-billing-btn">Manage Billing</button>` inside the settings modal.
- **Edge gateway**: `api/customer-portal.ts` validates Clerk bearer, relays to `/relay/customer-portal` on Convex, which calls Dodo to mint a user-scoped portal session. Payment-failure emails link to `GET /api/customer-portal?t=<token>` instead. Convex verifies the HMAC token (`verifyDunningPortalToken`) and mints a session only while the user still has an on-hold subscription.
- **Client-side**: `src/services/billing.ts:openBillingPortal()` fetches the portal URL via Convex action and opens in a new tab. Falls back to `https://customer.dodopayments.com` (generic portal) on any failure.
- **/pro parallel**: `pro-test/src/services/checkout.ts:openBillingPortal()` is triggered when a `/pro`-origin checkout hits `ACTIVE_SUBSCRIPTION_EXISTS`; currently redirects via `window.location.assign()` (same-tab).
- **Payment failures**: `src/components/payment-failure-banner.ts` renders a persistent red banner when subscription status is `on_hold`; auto-hides on return to `active`.
- **Unfinished checkout**: `convex/payments/checkoutRecoveryEmails.ts` reads the `checkoutSessionEvents` log every 15 minutes. A signed-in buyer who has not paid 45 minutes after their last checkout session gets one email naming the plan and price (D1), and one follow-up 24 hours later (D2). Eligible Pro Monthly accounts are split evenly between the annual offer and resuming monthly billing. Other plans keep the existing annual offer where available. Both link to `/dashboard?checkoutProduct=<id>`, which reopens checkout for that product. Sessions within 24 hours are one episode, and a new episode starts no sooner than 14 days after the last. The `checkoutRecoveryEmails` ledger is claimed before each send; the send stores the email on the claim, and an unsettled claim is sent again from what is stored, under one Resend idempotency key. The scan reads sessions and sent D1 rows once each from a stored cursor. Sending is on by default; setting the Convex variable `CHECKOUT_RECOVERY_EMAILS_DISABLED` to `true` stops it, and `payments/checkoutRecoveryEmails:previewCheckoutRecovery` reports what would be sent.
  - For D2 reporting, keep original experiment assignment separate from the offer sent. Identify the sent product from `checkoutRecoveryEmails.productId` on the `sent` row for `userId`, `episodeAt` and `step`. Count that row once. Measure delivery and payment separately.
  - Record UTC deployment and rollback times. An older worker retrying a frozen monthly email can log an annual `planKey` in `checkout_recovery_sent`. Reconcile retries across the boundary against the ledger, flag mismatches and leave unmatched sends unclassified. Never infer the sent product from the log or a fresh dry run alone.
- **Bounced billing email**: `getSubscriptionForUser` also returns `billingEmail` (resolved exactly as dunning resolves its recipient) and `billingEmailBounced` (a Resend hard-bounce suppression on that address, `active`/`on_hold` only). The same banner shows an amber notice naming the address, or adds "Fix billing email" to the on_hold banner, with an inline form that calls `payments/billing:updateBillingEmail` (Dodo customer update first, then the local `customers` row and subscription payloads).

## Pricing discovery and signup intent

On `/`, use Umami's `welcome-pro-impression`, `welcome-pro-click` and `welcome-pro-arrival` events. Group by placement (nav, menu, hero, pricing or final), current channel and device. Use Umami’s device dimension for laptops, desktops and mobile devices. The separate `vw` field uses the same viewport bands as checkout. GitHub README links have a separate channel from untagged GitHub referrals.

An impression requires at least half the link in view in a visible document, once per placement per page load. Clicks can repeat. For conversion, count distinct Umami visits with each step in order. A same-tab arrival requires a fresh 30-second handoff, matching destination and same-origin homepage referrer. It measures entry to `/pro`. New tabs, suppressed referrers and blocked tracking can leave gaps. Keep the existing `welcome-cta` series separate.

The auth launcher supplies a coarse `wmSignupIntent` to Clerk when analytics is enabled. Convex accepts only an allowlisted label from `user.created`. Workspace saves, follows, digest trial links and explicit plan choices are separate from generic auth (`other`). Missing labels, including old accounts and unsupported clients, remain `unknown`. The label is client-reported and has no effect on access, pricing or trial eligibility.

Run the internal `users:signupIntentFunnel` query with fixed UTC millisecond values for `sinceMs` (inclusive), `untilMs` (exclusive), `asOfMs` and an initial null `cursor`. Pass back `continueCursor` until `isDone`, summing counts per intent and window. Use a start within the last 90 days. Each window includes only accounts old enough for the full 24 hours or seven days from first recorded app contact.

Use each window’s account count as the denominator for these outcomes.

- `hostedCheckout` counts accounts with at least one recorded hosted session. Logging is best effort. Dodo can issue a session even if the log write fails. Check for `[checkout-session-log] failed to record created session` during the observation period and flag affected counts as incomplete. Rerunning the query cannot recover missing writes. A recorded session does not establish that the buyer opened the page.
- `firstPaid` counts accounts with a first successful positive charge in the window, independently of session logging.
- Report `paidTimingUnknown` separately. These accounts had a payment pending before the cutoff and a successful reconciliation at or after it, with no earlier charge proving conversion in time. The provider’s last update does not establish the success time.

Check unknown intent coverage before comparing cohorts. Keep this account report separate from anonymous homepage visits.

### Rolling back signup attribution

After the first labeled write, deploying the old Convex schema can fail validation. To stop attribution, roll back the browser launchers and deploy a backend revision that stops reading the label from Clerk but retains `signupIntent: v.optional(v.string())` on `users`. This preserves existing labels and lets the backend ignore metadata from older tabs and delayed webhooks. Keep the optional field until no stored user document contains it.

## S1 Daily Brief trial experiment (#12491)

**Off by default.** After the Convex schema, index and functions are deployed and launch is approved,
set `LIFECYCLE_S1_BRIEF_START_MS` in Convex to a future UTC epoch time in milliseconds.
Keep that value fixed. The run covers accounts first seen in the next 28 days, including the start
and excluding the end. Allow five more days for the last S1 scans. Existing lifecycle switches,
the original holdout, verified email, suppression, frequency and entitlement checks still apply.

At the first eligible S1 scan (48 to under 120 hours after signup), trial-eligible accounts in
the lifecycle treatment group enter one of two comparisons. An independent account hash splits
each group 50/50. The ledger keeps the assignment and its time across retries.

| Country follow at assignment | Control | Treatment | Effect measured |
| --- | --- | --- | --- |
| Yes | `followerSilent` receives no S1 | `followerSample` receives the example | Introducing the sample invitation |
| No | `standard` receives the existing invitation | `sample` receives the example | Changing the subject and content |

Both offers require dashboard confirmation. Later follows can suppress an ordinary invitation
without moving the account between groups. Never pool these comparisons or infer a copy-only
effect for followers. The existing lifecycle reports mix treatments.

Run internal `lifecycle/readout:s1BriefExperiment` with the original `startMs`, a fixed
`asOfMs` and `cursor: null`. Sum each arm across pages using `continueCursor` until `isDone`.
Keep results private. Count from assignment, including failed and skipped sends.

- Primary outcome is `trial7d / mature7d` from any source. Silent controls can start in settings.
  Use `s1Trial7d` only to diagnose attribution. `offersSent` records provider acceptance, not inbox delivery.
  `acceptanceUnknown` counts currently skipped or abandoned offers with a stored payload but
  no recorded acceptance. Some may have stopped before the first send attempt. Check Resend
  before drawing delivery conclusions. This count uses current ledger status even for past cutoffs.
  The daily signup-to-trial report also covers pending claims with a saved trial offer,
  including ordinary S1 invitations. It withholds yield for windows overlapping the six-hour
  retry period plus the final 30-minute send lease. This conservative estimate covers queue
  and provider delays. Trial and confirmed offer counts remain visible.
- Compare `hostedCheckout` and `firstPaid` per `mature21d`. Report `paidTimingUnknown` separately.
  It includes unresolved reconciliation timing and accounts that exceed the 100-row search
  for a first success or the separate 100-row reconciliation check.
  Trial lift alone does not establish paid lift. Missing checkout logs and account deletion limit coverage.
- Monitor provider complaints and unintended sends immediately. Pause on either, including any
  S1 send to a silent control or holdout. Check seven-day unsubscribes and complaints per mature
  account before expanding. Address changes and later suppression updates can hide earlier events.

Make one final comparison 54 days after start, within the 90-day checkout retention window.
Require at least 150 mature accounts per follower arm or 1,000 per nonfollower arm and at least
10 trial starts across each comparison. These are reporting floors, not a power guarantee.
Report absolute differences with 95% confidence intervals. Use two-sided Fisher exact tests
with Holm correction across the two comparisons at 5%. Treat sparse or inconclusive results
as insufficient evidence to expand. Review any increase in unsubscribes before rollout.

To stop, unset the variable. This blocks new assignments and pending experimental sends at their
next eligibility check. It cannot recall in-flight mail. Unassigned accounts resume ordinary
S1 rules.

For a code rollback, retain the optional ledger field and indexes. Keep the experiment-aware
sender and scanner deployed until all runs have drained. An older sender can retry a saved
sample payload after the switch is off. An older scanner can delete expired held assignments
and change the denominator. Before reverting either component, verify in Convex that no S1
rows with `s1Experiment` remain in `claimed` or `held` status and no send actions are in flight.
With the experiment variable unset, scheduled scans close held assignments in batches and
expire claims even during a global email pause or without a Resend key. Keep scanning enabled
at the scheduler. Do not re-enable delivery to drain work. Verify ambiguous retries with
Resend before interpreting missing acceptance records. Keep the report through the final readout.

## First five minutes after signup (#12491)

The first successful country or beat save in the Day 0 screen shows one sample WM Analyst question. The follow stays saved on exit. Only lifecycle treatment accounts with verified free access in their first five minutes qualify. Exclude trial history, pending checkouts and active Pro flows. The link selects monthly pricing without starting checkout.

Compare the previous offer and the new one over matched UTC weekdays and hours after each deployment. Exclude rollout hours. Freeze the available baseline before launch. If it is shorter than a week, treat the comparison as exploratory. Keep the lifecycle holdout separate throughout.

- Compare Umami `gate-hit` events with feature `lifecycle-d0-follow-pro` per 100 treatment accounts shown the Day 0 screen in the same period. This estimates renders. The new `lifecycle-d0-follow-pro-visible` counts once when at least half the pricing link enters a visible tab while still eligible. Historical viewport reach is unknown. Report `lifecycle-d0-follow-pro-click` separately. Missing analytics and different clocks prevent exact account matching.
- For treatment enrollments in each window, count distinct accounts with a hosted session in the first 24 hours from enrollment using `checkoutSessionEvents.by_userId_occurredAt`. Include accounts that never followed. Wait a full day after the window closes. Separate plan-first, free-feature and unknown signup intent. Check for changes in signup mix and concurrent homepage changes.
- Review at least 14 complete post-launch days and 100 treatment accounts per period. Allow seven additional days for first payments and net revenue per account. Report absolute differences with 95% intervals for account rates. Sparse outcomes or insufficient baseline mean inconclusive. A before/after difference alone cannot establish causality. Check saved follows per screen shown and save errors. Revert the UI for lost follows, blocked free exits or checkout interference. Keep production counts private.

## Signed-out checkout experiment (#11507, #12491)

The default is the existing chooser. Only a Pro web build with `VITE_CHECKOUT_AUTH_EXPERIMENT=on`
enrolls signed-out visitors who select a known product. Desktop handoffs and signed-in
buyers bypass enrollment. A visible page, analytics, writable storage and Web Locks
are required for a new assignment. The browser keeps its independent 50/50 draw for
14 days. An expired entry prevents re-enrollment. The signup arm opens Clerk sign-up
directly with a highlighted sign-in link. Both paths preserve the same checkout intent.

Deploy the optional Convex field and relay first. Before enabling production enrollment,
verify both paths with test accounts, including the sign-in link, opt-out, cancellation,
retry and entitlement delivery. Each enrolled modal gets a random return ID.
Pro strips it from the URL and binds the attempt to the Clerk account in session
storage only when the product and ID match. A stale or missing ID still resumes
checkout without attribution. Only the matching account and product can retry with
the arm until Pro receives a valid Dodo checkout URL or one hour after the original
attempt, whichever comes first. The account ID stays out of the experiment payload.
Pro clears the attempt and emits `checkout-handoff` before navigation. This event
cannot confirm arrival at Dodo. If navigation stops, a retry starts without the tag.
Verify a test provider payment against the ledger and a refund
against the report. Leave enrollment off if attribution cannot be reconciled.

- Count Umami `checkout-auth-assigned` once per newly assigned browser. Group
  assignments and tagged chooser and form events by `authArm` and assignment
  viewport `vw`. The initial signed-out `checkout-start` precedes enrollment
  and has no arm. Separate chooser clicks from form opens, dismissals and open
  failures. Use signed-in resumes and handoffs only as aggregate checks.
  Delayed events also omit the arm because the account can change before delivery.
  Standalone Pro cannot confirm the saved account preference before sending. The direct path
  generates no chooser click. Do not use only people who finished authentication as the denominator.
- Run internal `payments/checkoutSessionLog:checkoutAuthFunnel` with the same UTC
  assignment interval [`sinceMs`, `untilMs`), fixed `asOfMs`, optional `vw`, `days` of 7
  or 14, and null `cursor`. Follow `continueCursor` until `isDone` and sum pages.
  Sum `skippedHistorySessions` across pages. It counts candidate sessions whose
  first arm could not be established within 100 retained rows. Multiple sessions
  can belong to one account. Any skips make coverage incomplete. Reconcile them
  before deciding on rollout.
  Wait for the entire interval to mature. Each account's first retained tagged hosted
  checkout fixes its arm. Count first paid accounts per assigned browser. Compare
  `netFirstChargeMinor` per assignment separately by currency, after refunds and lost
  disputes through the cutoff. Exclude renewals and later charges. Report
  `paidTimingUnknown` and `netUnknown` separately. Require provider currency evidence
  for charges and partial refund amounts. A succeeded refund without a usable
  amount leaves net unknown unless a full reversal is established. Reconcile against provider records
  before interpreting net receipts as revenue.
- Treat checkout labels as self-reported. Authentication identifies the account.
  It cannot prove assignment or exposure. The endpoint accepts valid labels even
  when browser enrollment is off. Restrict analysis to verified enrollment dates.
  Cross-check arm counts and trends against assignment and form-open events by
  day and viewport. Reconcile payments with provider records. Aggregate agreement
  cannot verify individual assignments. Do not use the report alone for rollout.
  If independent evidence cannot corroborate exposure, keep the result inconclusive.
- These are estimates. Missing analytics, cross-device returns, account opt-outs and
  switches without a hosted session can break coverage. Compare assignment balance,
  resumes and logged sessions. Keep counts private. Mark unreliable joins inconclusive.
- Use at least 14 complete UTC days and the #12491 planning floor of 4,700 per arm.
  Recheck power with the observed browser baseline before launch. Require a positive
  seven-day first-payment lift at the adjusted 97.5% confidence level without a net
  revenue decline. Check again at 14 days. Small groups remain inconclusive.
  Pause for wrong plans, duplicate charges, broken sign-in, Clerk open failures at
  5%, a one percentage point checkout error increase or a 5% relative activation drop.

Unset the flag and rebuild Pro to restore the chooser. Already open pages need a reload.
Keep the optional field for the checkout log's 90-day retention. No changes to the
homepage experiment, Day-0 holdout or lifecycle assignments are needed.

## Homepage value preview experiment (#12491)

The English homepage keeps the current price link until React is interactive and Umami is available. Visitors with a live session redirect, a hidden page, disabled analytics, unavailable storage, no Web Locks support or no native dialog support do not enroll while those conditions apply. Each eligible browser has a 50% chance of seeing the current price link (control) or a sample workflow with a direct price link (value). The browser keeps its original arm, channel, viewport band and assignment time in local storage for 30 days. An expired assignment returns to the control UI without enrolling again. Clearing site data or switching origins can break attribution.

**Decision rule.** Start the comparison after confirming both frontend and backend deployments. Collect at least 14 complete UTC days of assignments. Allow seven more days for the last cohort to mature. Extend enrollment if there are too few first payments for a useful comparison. Check the split, collector and checkout log failures, and free dashboard engagement before interpreting a lift. Avoid calling a winner from clicks alone.

- Use Umami `welcome-experiment-assigned` events per arm as the denominator. Filter by the same assignment dates, acquisition channel and `vw` band as the report. The device dimension in Umami can further segment engagement.
- For first payments and recorded checkouts, run the internal `payments/checkoutSessionLog:welcomeExperimentFunnel` query. Supply fixed UTC milliseconds for `sinceMs` (inclusive), `untilMs` (exclusive), `asOfMs` (at least seven days after the end), an initial null `cursor` and optional `channel` and `vw`. Sum each arm across pages with `continueCursor` until `isDone`. Use cohorts within 90 days. The first retained tagged checkout fixes the account’s arm. A checkout lookup requiring more than 100 rows fails explicitly. A payment or reconciliation lookup exceeding its 100-row budget contributes to `paidTimingUnknown` for that account and leaves the page available.
- Compare `firstPaid` per assigned browser as the primary outcome, with `hostedCheckout` as a secondary outcome. Both count distinct accounts within seven days of assignment. Keep `paidTimingUnknown` separate. These are estimates. The browser reports its own assignment. Validation checks the fields and age but cannot verify enrollment against Umami. A caller can misattribute its own account. An account can use multiple browsers, analytics events can be lost, and untagged or unrecorded checkouts cannot be attributed. Convex checks the buyer’s saved analytics preference when writing the checkout log. An account-wide opt-out suppresses the experiment tag and keeps the operational checkout record. If the checkout action has already used eight seconds or the preference read fails, the log omits the tag. If the tagged transaction fails to commit, the checkout action queues one untagged write with the original checkout time. Check Convex logs for `[checkout-session-log] attribution skipped` before interpreting results. These warnings indicate incomplete coverage and contain no account or experiment details. No experiment fields go to Dodo.
- Compare `welcome-experiment-view` (visible hero), `welcome-pro-preview-open` (value only), `welcome-pro-arrival` (same-tab pricing entry) and `welcome-experiment-free` (dashboard link click) by arm. Use distinct visits for engagement rates. Free clicks are a guardrail and do not establish a successful dashboard load. The existing `welcome-cta` event remains separate.

Set `VITE_WELCOME_PRO_EXPERIMENT=off` and rebuild both web bundles to stop enrollment, restore the price link and omit experiment fields from new checkout requests. Already open tabs must reload. Retain the optional checkout log field during rollback until tagged rows expire.

## Referral attribution

- **Code generation**: `/api/referral/me.ts` (edge, Clerk-auth'd) returns `{ code, shareUrl }` where `code` is a deterministic 8-char HMAC of the Clerk userId using `BRIEF_URL_SIGNING_SECRET`. Background binding into Convex via `ctx.waitUntil` — non-blocking on purpose (see module docstring for rationale).
- **Share link**: `https://worldmonitor.app/pro?ref=<code>`.
- **Attribution point**: recipient's checkout metadata carries `affonso_referral: <code>` (vendor contract — Dodo → Affonso referral tool; **do not rename**). On first `subscription.active` webhook, `subscriptionHelpers.ts:299` looks up the code in `userReferralCodes` and inserts a `userReferralCredits` row crediting the sharer.
- **Known gap**: referral code propagation from the dashboard-origin checkout path is incomplete.

## Security & auth surfaces

- **Edge endpoints** that accept Clerk JWTs must go through `validateBearerToken` (`server/auth-session.ts`). Applies to `/api/create-checkout`, `/api/customer-portal`, `/api/referral/me`.
- **Middleware UA guard** (`middleware.ts`): short-UA guard 403s non-browser fetches by default. New API endpoints called from Railway cron must be added to `PUBLIC_API_PATHS`.
- **Gateway premium check** (`server/gateway.ts`): accepts either Clerk `publicMetadata.plan === 'pro'` role OR Convex `entitlements.tier >= 1 && validUntil >= now`. Both signals must agree for a request to be treated as paid.
- **CORS**: Cloudflare Worker `api-cors-preflight` is the source of truth for `api.worldmonitor.app`. Overrides `api/_cors.js` + `vercel.json`. Worker source lives at [`workers/api-cors-preflight/`](https://github.com/koala73/worldmonitor/tree/main/workers/api-cors-preflight); it short-circuits OPTIONS preflight at the edge (skipping Vercel) and stamps CORS headers onto non-OPTIONS responses on the way back. Unit-tested in `workers/api-cors-preflight/index.test.mjs`, smoke-tested live in `tests/cors-preflight-live.test.mjs` (gated by `LIVE_SMOKE=1`), and deployed by `.github/workflows/deploy-worker.yml` on changes under `workers/api-cors-preflight/`. The Worker's allowlist + Allow-Headers list MUST stay a superset of `api/_cors.js#getCorsHeaders`; drift breaks credentialed CORS site-wide (2026-05-27 outage post-mortem).
- **HMAC identity bridge**: Dodo metadata `wm_user_id` is signed with a server-side key (`convex/lib/identitySigning.ts`) so webhooks can trust the user association without an additional lookup.

## Scope

This public reference documents current deployed behavior. Internal planning and rollout materials are intentionally excluded.

## File index (quick reference)

```
src/services/
├── clerk.ts                  # Clerk init + token cache
├── auth-state.ts             # Central auth session
├── billing.ts                # Subscription watch + openBillingPortal
├── entitlements.ts           # Reactive entitlement state
├── checkout.ts               # Hosted checkout orchestration
├── checkout-return.ts        # Post-checkout URL param handling
└── referral.ts               # Share-link fetch + Web Share API

src/components/
├── AuthHeaderWidget.ts       # Signed-in/out header UI
├── AuthLauncher.ts           # Clerk modal launcher
├── UnifiedSettings.ts        # Settings modal (Manage Billing lives here)
└── payment-failure-banner.ts # on_hold red banner

convex/payments/
├── checkout.ts               # internalCreateCheckout (relay-only)
├── subscriptionHelpers.ts    # Webhook → subscription lifecycle
├── webhookMutations.ts       # Idempotent webhook event processing
└── billing.ts                # getSubscriptionForUser + getCustomerPortalUrl + updateBillingEmail

api/
├── create-checkout.ts        # Edge gateway → Convex relay
├── customer-portal.ts        # Edge gateway → Dodo portal session
└── referral/me.ts            # Clerk-auth'd share-link endpoint

pro-test/src/                 # React marketing page
├── App.tsx                   # /pro landing
├── components/PricingSection.tsx
└── services/checkout.ts      # /pro-origin Clerk + Dodo
```
