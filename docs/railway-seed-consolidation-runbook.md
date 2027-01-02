# Railway Seed Consolidation Runbook

**Date:** 2026-04-10
**PR:** #2891
**Current services:** 100 (at Railway limit)
**Target services:** 65 (~35 slots freed)

> **Single source of truth for Railway-deployed scripts:** `scripts/railway-services.json`.
> When adding a new Railway service (nixpacks or Dockerfile), add an entry to the
> registry before merging. Both `tests/scripts-railway-nixpacks-no-escape-import.test.mts`
> and `tests/dockerfile-digest-notifications-imports.test.mjs` derive their entry
> lists from the registry, and `tests/railway-services-registry-coverage.test.mts`
> fails if a `Dockerfile.*` CMD, runbook "Start command:" entry, or standalone
> service row references a script the registry doesn't know about. The
> scripts-root guard also conservatively scans unregistered legacy seeders.

---

## Prerequisites

1. Merge PR #2891 to `main`
2. Verify the bundle scripts are in the deployed branch
3. Have Railway dashboard access and `gh` CLI authenticated

---

## Deployment safety guardrails

### Native autodeploy target and quiesced rollback surface

The normal deployment architecture is intentionally small:

| Boundary | Authority | Normal-operation rule |
|---|---|---|
| Merge safety | GitHub protected `main` | Require a PR, current-base checks with `strict=true`, administrator enforcement, zero required human approvals, and no bypass actors. |
| Service selection | Railway's native watch paths, backed by `scripts/railway-services.json`, its closure audit, and the exact identity roster in `scripts/railway-native-autodeploy-fleet.json` | A source migration may change `source.checkSuites` only. It must not change watch paths, fleet identity, or another service field. |
| Desired configuration sync | Main-only `Railway Registry Sync` workflow | Apply registry-managed watch paths, Dockerfile paths, and cron schedules from the current `main` revision. Verify through the separate Viewer identity. |
| Deployment creation | Railway's native GitHub integration on explicit branch `main` | No GitHub Actions workflow dispatches, retries, leases, or repairs a normal deployment. |
| Drift detection | One six-hourly, read-only Railway workflow after the monitor migration | Missing, detached, replaced, unexpected, unknown, failed, skipped, overdue, or contradictory state is red. The monitor has no mutation token, dispatch permission, deployment retry, reviewer, or acceptance baseline. |
| Recovery | Operator diagnosis followed by an explicit Railway action or batch rollback | Recovery is never automatic and never turns missing evidence green. Seed/ingestion freshness remains a separate acceptance surface. |

The permanent monitor uses a credential issued to a dedicated Railway
`VIEWER` identity. `Railway Registry Sync` uses the separate
`RAILWAY_RECONCILE_DEPLOY_TOKEN_V2` project token only for its bounded config
patch. Other legacy token names described later are not proof of read-only
capability and are deleted with the old control plane. Never reuse a
deploy-capable project token for the target monitor.

During the bounded rollback window, **Railway Deploy Trigger (Manual Rollback
Only)** and **Railway Deploy Trigger Watchdog (Manual Rollback Only)** retain
`workflow_dispatch` as an emergency surface. They have no `schedule`, `push`,
`workflow_run`, repository-dispatch, heartbeat, or replacement dispatcher. Keep
both `RAILWAY_RECONCILE_CUTOVER_ACTIVE=false` and
`RAILWAY_RECONCILE_AUTO_RECOVERY_ENABLED=false` in normal operation. The first
flag continues to guard every legacy mutation; the watchdog can authorize a
dispatch only when both flags are exactly `true` and an operator explicitly
runs it in `dispatch` mode.

No recovery environment is approved in normal operation. In particular, do
not approve a pending deployment for
`ingestion-acceptance-production-breakglass`, the manual-recovery workflow, the
Watchdog, or the legacy control worker just to clear a queue or alarm. A pending
approval is itself a stop condition: leave it unapproved, stop the cutover,
identify the originating run, and cancel or resolve it without granting
recovery authority. Normal viewer/ingestion environments retain zero required
reviewers so ordinary PRs and native Railway deployments never wait for a
person.

#### Exact native-cutover stop conditions

Stop before the next service or batch, preserve sanitized evidence, and roll
back only the current bounded batch when any of these is true:

1. `main` protection is not `strict=true`, PR-required, administrator-enforced,
   zero-approval, no-bypass, or its required contexts differ from the captured
   set.
2. Either legacy activation flag is unexpectedly true, or any Trigger mutation,
   verifier, Watchdog dispatch/bind/reject, manual recovery, or control-worker
   deployment is active, waiting, or ambiguous.
3. A recovery environment has a pending approval. Never approve it to continue
   a normal cutover.
4. The watch/config audit is nonzero, incomplete, unauthorized, contradictory,
   or emits unsanitized data; the live repository fleet differs from
   `scripts/railway-native-autodeploy-fleet.json`; a repository-linked service
   is not on explicit `main`; or `source.checkSuites` is not a boolean.
5. A scoped source patch changes watch paths, cron, root directory, Dockerfile,
   variables, repository, branch, or any field other than the selected
   services' `source.checkSuites`; selected readback is not exact.
6. A relevant merge produces no deployment, an unexpected service deploys, a
   build fails or exceeds its grace window, or a deployment SHA/ancestry cannot
   be proved. An unrelated merge must create no deployment for the service.
7. GitHub, Railway, or Git ancestry cannot be read completely, or any other
   evidence is missing, truncated, timed out, or contradictory. Unknown means
   stop; there is no baseline or “warn and continue” path.

#### Temporary native-autodeploy batch tool

`scripts/configure-railway-native-autodeploy.mjs` is the trusted-operator U2
cutover utility. It is temporary and must be deleted in U6 after the bounded
rollback window. It is not a workflow, must not receive a repository secret,
and has no GitHub, recovery-controller, dispatch, lease, or deployment
authority.

Run a whole-cohort preview first. Preview is the default and never calls
`railway environment edit`:

```bash
node scripts/configure-railway-native-autodeploy.mjs \
  --project-id <world-monitor-project-id> \
  --environment production \
  --json
```

Before every mutation, separately prove the protected-main, disabled legacy
flags, no-active-legacy-run, no-control-lease, no-pending-approval, and clean
deployment-state gates above. The utility deliberately has no credentials for
those systems. It independently resolves the explicit Railway project and
environment, pins every subsequent read and edit to that resolved environment
ID, runs the live watch/config audit, requires every repository
source to be `koala73/worldmonitor` on `main`, and rejects duplicate, unknown,
malformed, or oversized selections.

Preview a named batch before applying it. An apply or rollback requires one to
five repeated `--service` flags:

```bash
node scripts/configure-railway-native-autodeploy.mjs \
  --project-id <world-monitor-project-id> \
  --environment production \
  --service <service-one> \
  --service <service-two> \
  --json

node scripts/configure-railway-native-autodeploy.mjs \
  --project-id <world-monitor-project-id> \
  --environment production \
  --service <service-one> \
  --service <service-two> \
  --apply \
  --json
```

`--apply` writes only `source.checkSuites=false` for selected services that are
currently `true` or missing. `--rollback` writes the exact inverse,
`source.checkSuites=true`, and accepts only selected services currently proven
`false`. The tool freezes the full config again immediately before the edit,
polls bounded readback, and fails on drift observed during any poll—even if a
later poll would look clean. Any non-converged selected value, changed
unselected service, or selected field change outside `source.checkSuites` is a
hard failure.

If `railway environment edit` reports an error, the tool still performs the
same bounded exact readback because Railway can commit before a CLI timeout or
disconnect. Verified convergence is accepted. An unproven result returns an
ambiguous-outcome error: run preview and repeat every preflight gate before any
retry; never replay the mutation blindly.

Run one operator and one batch at a time; never overlap apply and rollback.
Mutation is forbidden from CI and GitHub Actions. Use only an authenticated
Railway CLI session or exactly one explicitly supplied short-lived
`RAILWAY_TOKEN` or `RAILWAY_API_TOKEN` in the trusted shell. The sanitized
summary contains service names, IDs, and before/after states only; it never
prints environment-variable names or values.

### Watch paths are a live contract, and an accurate one

Railway stores watch paths in each service's environment configuration, not in
the repository. The repo-side contract is
`scripts/railway-services.json`: every registry-managed production seeder pins
its cron and the exact repository-relative files in its runtime dependency
closure. `tests/railway-watch-path-audit.test.mjs` walks each entry point's
imports and fails when that closure grows without a matching registry update.
This keeps the declared closure complete without making unrelated changes under
`scripts/**` or `shared/**` rebuild every seeder.

**The filter matches accurately — read `meta.skippedReason` before concluding
otherwise.** Railway records a refused push as a `SKIPPED` deployment carrying
`meta.commitHash` and a reason, and the two reasons it uses mean opposite
things. Re-measured 2026-08-04 across all 77 repository-backed services and 600
commits of main, of 7,391 `No changes to watched files` skips, 7,331 were
plainly correct, 57 matched a pattern pointing **outside the service's build
context** (a `rootDirectory: scripts` container cannot see repository-root
`shared/`, so the `shared/**` several of them carry is unreachable by
construction), and 3 were a registry closure not yet applied to Railway. None
were unexplained.

The lag comes from the other reason. `CI check suite failed` — 1,504 skips —
is Railway refusing to build a commit whose **whole** GitHub check suite is
failing, including scheduled workflows that re-report onto main's head SHA long
after the merge gates went green. Over closure-relevant merges that is p90
**4.7h** against p90 **0.01h** when Railway simply builds, and it is
self-reinforcing: the freshness monitor goes red exactly when the fleet is
behind.

So the closures stay. The target is Railway's native GitHub integration on
`main`, with `source.checkSuites=false` only after strict pre-merge protection
and bounded readback have passed. The legacy
`.github/workflows/railway-deploy-trigger.yml` is manual rollback only; it is
not the normal deployment owner. Clearing the filters fleet-wide remains
rejected on cost: roughly 75 build-minutes per push across 77 services at ~30
merges a day, and three always-on services (ais-relay, notification-relay,
scenario-worker) restarting on every merge, dropping the AIS websocket
connections among them — and it would not fix the dominant cause anyway. The
full measurement is in
[Railway defers deploys on a red check suite, not on watch paths](solutions/integration-issues/railway-seeder-watch-paths-can-skip-deployments.md).

The always-on bootstrap publisher is the deliberate exception: its empty watch
path list means Railway watches the whole repository. That broader trigger
covers its Dockerfile and future bootstrap inputs without rebuilding the cron
seeder fleet.

`scripts/audit-railway-watch-paths.mjs` compares the registry with live
production configuration. It reports exact watch-path and cron drift, missing
registered services, and missing required source-routing variables. Apply mode
refuses a partial mutation while a service or required variable is absent.

The deployment-only audit and deploy-drift check first compare the unfiltered
Railway inventory with `scripts/railway-native-autodeploy-fleet.json`. That file
contains the 80 service names and IDs proven by terminally accepted run
`31696921882` at `a3e735a089c66448c29c2f8c000249f31470956c`. It is an identity
contract, not an exception or acceptance baseline: an expected service that is
missing, renamed, replaced, detached from `koala73/worldmonitor`, or joined by
an unregistered repository service fails the run before source filtering. Edit
the roster only with evidence for an intentional Railway inventory change; do
not use it to acknowledge drift.

The always-on `verification-desk` service (`1f732679-760d-467b-bc36-4be3f45bc586`,
desk.worldmonitor.app) was created from a PR branch on 2026-10-10 and was never
enrolled, so every health run from then on failed with
`unexpected repository service(s): verification-desk`. PR #9083 enrolled it in
the roster and registered it as a Dockerfile service
(`demos/verification-desk/Dockerfile`, built from the repository root). Its
watch paths are `demos/verification-desk/**`, the image's file inputs, and the
exact WorldMonitor modules the desk imports. The closure audit in
`tests/railway-watch-path-audit.test.mjs` fails when a new desk import is not
watched.

The always-on `shipping-webhook-worker` service
(`a97fa619-a8f4-4244-9748-6c0f6c3eade3`) was provisioned on 2026-10-17 after
#9236 merged it as a planned registry entry. It runs from the `scripts` root
with `node shipping-webhook-worker.mjs`, and its three variables reference
`ais-relay` (`UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`,
`WORLDMONITOR_RELAY_KEY`), so a key rotation there carries over. The same
change enrolled it in the roster and made its registry entry active.

After linking the CLI to the `world-monitor` production environment, audit the
live settings with:

```bash
node scripts/audit-railway-watch-paths.mjs
```

For breakglass repair, reconcile only drifted seeders and verify the read-back:

```bash
node scripts/audit-railway-watch-paths.mjs --apply
```

Run the breakglass command only from a clean checkout whose `HEAD` equals current
`origin/main`. A stale checkout can remove dependencies that a newer merge added.
The apply mode changes only drifted `build.watchPatterns`,
`build.dockerfilePath` and `deploy.cronSchedule` fields, uses one environment
config commit, and waits for
Railway's eventually consistent config read-back before reporting success. It
does not assign a cron to explicitly always-on services such as the bootstrap
publisher, while still auditing their watch paths and required environment.
Run the audit after adding or replacing a standalone seeder, changing a bundle
dependency, or changing a production cron.

**Editing `watchPatterns` is not complete until the live read-back matches.**
Widening a service's closure in the registry does not touch Railway. Until the
main-only reconciler applies it, Railway keeps filtering pushes against the old
list and can answer a matching commit with `No changes to watched files`.
#6928 widened `ais-relay` without syncing, and Railway refused `6821a584e`
(#7196) for it a day before anyone noticed (#7256).

The `Railway Registry Sync` workflow
(`.github/workflows/railway-registry-sync.yml`) owns this transition. It runs
after a push to `main` changes the registry, fleet identity, audit, a shared
Railway helper, the runner, or the workflow. The job resolves the current `main`
revision before checkout and applies that, not the pushed SHA. A run that main
outpaced, or a re-run of an older attempt, therefore applies the newest
registry: it can neither restore an older one nor skip a change when the next
`main` commit leaves these paths alone (#9274). A re-run keeps its original
workflow file, so an attempt created before #9274 still refuses a stale
checkout; dispatch a new run for those. The apply changes only registry-managed fields. The final step starts a fresh
read budget, uses the separate Viewer identity, and fails unless live Railway
matches the repository. That read also reports `source.branch` and
`source.checkSuites` drift, which the apply step never writes: a run that stays
red on those fields needs the service source repaired in the Railway dashboard,
not a re-run. Each attempt is bounded, operational failures retry twice after
the first failure, and a drift verdict or a refused patch fails immediately.
The production concurrency group never cancels an in-flight apply.

The workflow runs the configuration audit only. The deployment-history check is
legitimately red for the first minutes after a merge, so including it here would
alarm on ordinary build lag. Drift that no registry edit caused, such as a hand
edit in the Railway dashboard, stays the six-hourly monitor's job.

The audit only proves the trigger config matches the registry. Proving a merge
actually reached production is the separate
[deploy-drift check](#deploy-drift-check) below.

The six-hourly `Railway Native Deploy Health` workflow performs this audit in
deployment-only mode and runs the deployment-history check from the same
Viewer projection. `Railway Registry Sync` reuses the same environment and
Viewer token only for its final independent read. Ingestion health belongs to
`/api/health`.
Create the dedicated GitHub Actions environment
`ingestion-acceptance-production`, restrict its deployment branch policy to
`main`, and configure:

- environment secret `RAILWAY_RECONCILE_DEPLOY_TOKEN_V2`: the production project
  token used only by the registry-sync apply step and the dormant rollback path;
- environment secret `RAILWAY_PRODUCTION_VIEWER_API_TOKEN`: an account token for
  a dedicated Railway identity whose project role is Viewer;
- environment variable `RAILWAY_PROJECT_ID`: the `world-monitor` project ID.

Do not define either token as a repository or organization secret.
`workflow_dispatch` can target another ref, while the environment's server-side
branch policy keeps both production credentials unavailable there. The workflow
references the environment with deployment tracking disabled. It maps the
mutation token to `RAILWAY_TOKEN` only on the apply step and maps the Viewer
token to `RAILWAY_API_TOKEN` only on the final read. Missing or inaccessible
context fails the workflow rather than silently skipping the live audit. See
[Deploy-drift check](#deploy-drift-check) for the exact workflow contract.

### Legacy reconciliation control plane (rollback window only)

The reconciliation controller is a temporary legacy rollback surface backed by
a Cloudflare Worker and one SQLite Durable Object. It is not part of normal
native-autodeploy operation and must not receive automatic traffic. Keep both
`RAILWAY_RECONCILE_CUTOVER_ACTIVE` and
`RAILWAY_RECONCILE_AUTO_RECOVERY_ENABLED` set to `false` unless an operator has
explicitly chosen the bounded legacy rollback path after a stop condition.

Until final deletion, retain these GitHub Actions environments with a
`main`-only deployment branch policy. Do not approve or invoke them in normal
operation:

Set the non-secret repository variable `RAILWAY_RECONCILE_CONTROL_URL` to the
dedicated HTTPS origin compiled into the shipped control client; the client
rejects every other host even if a workflow variable is misconfigured.

| Environment | Capability |
|---|---|
| `railway-reconcile-control-production` | Cloudflare deploy token, account ID, fixed control scope, and all four pairwise-distinct HMAC values |
| `ingestion-acceptance-production-watchdog` | Watchdog HMAC only; no Railway credential |
| `ingestion-acceptance-production` | Mutation HMAC, `RAILWAY_RECONCILE_DEPLOY_TOKEN_V2`, and project ID |
| `ingestion-acceptance-production-verification` | Verifier HMAC, `RAILWAY_RECONCILE_VIEWER_TOKEN`, project ID, and GitHub read evidence |
| `ingestion-acceptance-production-breakglass` | Operator HMAC plus the same `RAILWAY_RECONCILE_VIEWER_TOKEN`; main-only secret boundary with no required reviewer |

Both Railway tokens are distinct project tokens with identical capability; the
names record intended use, not an enforced boundary. See the scope note below.

The ordinary lease-aware mutation and verifier jobs receive only their own
HMAC roles in their separately protected environments.

The Viewer token is **read-only by convention, not by credential scope.**
Railway issues exactly two token types and neither accepts a role or scope:
`apiTokenCreate` takes only `{name, workspaceId}` and inherits the creating
user's permissions, and `projectTokenCreate` takes only
`{projectId, environmentId, name}`. The `VIEWER` value on `ProjectRole` and
`TeamRole` applies to project *members* — user accounts — not to tokens. A
genuinely read-only token would require a separate Railway user account joined
to the project as a `VIEWER` member, which this project does not maintain.

So mint the Viewer and deploy tokens as two distinct project tokens on the one
owner account: distinct tokens still give independent revocation, a separate
audit trail, and blast-radius containment if one leaks. What they do not give
is an inability to deploy. That property is enforced instead by the
`--workflow-authorized` fence in `scripts/trigger-railway-deploys.mjs` and the
workflow contract tests, so treat any change to those guards as a change to a
security boundary. Note also that `projectTokenCreate` rejects a CLI session
with `Not Authorized`; both tokens must be created from the Railway dashboard.

Breakglass authorization is **one-person by deliberate choice during the
bounded rollback window only.** The environment
keeps its `main`-only branch policy and isolated secrets, but has no required
reviewer. Requiring that same operator to review their own dispatch adds no
independent authorization and sends one approval email for every recovery
attempt. The `approver` workflow input records the delegated operator identity
in the immutable controller audit and can equal the dispatch actor; it is not a
verified second party. Real
two-person control requires a second named operator and `prevent_self_review`.

The protected resolver deliberately repeats the GitHub, convergence, and
provider-inactivity reads after environment approval; the earlier proof is not
fresh enough to authorize a state transition by itself.

`GET /version` proves only that the expected Worker revision propagated.
Authenticated `/v1/watchdog/status` is the readiness check because it also
opens the canonical Durable Object and exercises the deployed watchdog HMAC.

HMAC rotation is a coordinated maintenance operation. First disable automatic
recovery, confirm authenticated status has no lease, barrier, or dispatch hold,
and confirm no target mutation or verifier job is active. Then update the
Worker and the one matching consumer environment together and repeat both the
version and authenticated status probes. Never rotate across an active lease,
hold, or barrier: the old run would lose its only authorization path and the
result would require protected operator recovery.

#### Quiescing and exceptional rollback

Normal operation keeps both activation flags false and the two legacy workflows
manual-only. Confirm the current `main` head has an exact green `gate`, no
mutation, verifier, Watchdog, manual-recovery, or control-worker job is active,
and authenticated controller status has no lease, barrier, attempt, or dispatch
hold. A stale hold is diagnosed and resolved as an incident; it is not a reason
to re-enable automatic entrants.

If an operator explicitly selects legacy rollback during the bounded rollback
window, change one flag at a time, run exactly the named manual workflow, and
restore both flags to false immediately after the terminal result is captured.
`RAILWAY_RECONCILE_AUTO_RECOVERY_ENABLED` may be true only for an explicit
manual Watchdog `dispatch` invocation while
`RAILWAY_RECONCILE_CUTOVER_ACTIVE=true`; there is no scheduled retry. Stop on
any active/ambiguous provider call, stale or contradictory controller state,
unexpected deployment, failed readback, or pending environment approval. Do
not use an acceptance baseline to authorize rollback or to make its result
green.

The native Railway source integration is not the lease-aware mutation path. It
can continue to accept ordinary builds: the reconcile trigger reads the live
deployment inventory and treats an accepted or in-progress build for the exact
commit as a no-op. The repository has no separate legacy GitHub workflow that
deploys with `RAILWAY_PRODUCTION_TOKEN`; that token remains only in read paths.
If either fact changes, disable and drain the new competing mutation path before
the native-autodeploy cutover.

During rollback diagnosis only, print the authenticated raw controller state
without dispatching anything by running the Watchdog's manual `status` mode
from `main`:

```bash
gh workflow run railway-deploy-trigger-watchdog.yml --ref main -f mode=status
```

The resulting `Read or classify reconciliation control state` log contains the
closed `STATUS_REPORTED` envelope. An operator with the separately provisioned
watchdog environment variables can run the same reader locally with
`node scripts/dispatch-stale-railway-reconcile.mjs --phase status`; never copy
the watchdog HMAC into an issue, command history, or shared shell profile.

#### Manual recovery evidence contract

`evidence_json` is a closed JSON object: unknown or omitted fields fail the
request. Every decision uses these common fields:

```json
{
  "version": 1,
  "evidenceId": "incident-evidence-0001",
  "runEvidenceId": "github-run-evidence-0001",
  "environmentEvidenceId": "breakglass-review-0001",
  "priorKind": "dispatch_hold",
  "priorCreatedAt": "2026-08-08T08:00:00.000Z",
  "targetRunId": null,
  "targetRunAttempt": null,
  "decisionEvidence": {
    "kind": "pre_mutation_hold",
    "mutationBoundaryCrossed": false
  }
}
```

The decision-specific `decisionEvidence` schemas are:

| Decision | `priorKind` | Target run | Exact decision evidence |
|---|---|---|---|
| `resolve_pre_mutation_hold` | `attempt` or `dispatch_hold` | Null for an unbound hold; otherwise exact run ID and attempt | `{"kind":"pre_mutation_hold","mutationBoundaryCrossed":false}` |
| `accept_observed_convergence` | `attempt` | Required | `{"kind":"observed_convergence","resultManifest":{...}}`, where `resultManifest` is the unmodified artifact from that exact target run |
| `authorize_current_main_retry` | `attempt` | Required unless the outage-wait form is used | `{"kind":"current_main_retry","providerCallsActive":false,"retryEvidence":...}` |

The target must be an exact run of the Railway deploy-trigger workflow on the
`main` branch. All decisions separately require an exact current green main
authorization. The target can be an older main run: observed convergence is
verified against that run's immutable manifest and exact incident head, while
the protected resolution also records the separately revalidated current head.
This separation keeps the convergence-acceptance route reachable after main
moves, including when it must reset a full 64-run mutation lineage.

The protected retry hold carries an immutable capability that is the only path
that can replace a same-head Railway deployment in `FAILED`. Ordinary runs and
watchdog-created recovery holds continue to report that failure without
retrying it. A recovery still adopts any active same-head deployment, or a
running same-head replacement newer than the failure, so the one-use controller
hold cannot duplicate work that Railway already accepted.

`retryEvidence` has exactly one of these forms. Its `evidenceId` must differ
from the outer evidence ID:

```json
{"kind":"terminal_inactive","evidenceId":"retry-audit-0001","auditedAt":"2026-08-08T08:45:00.000Z"}
```

```json
{
  "kind": "outage_wait",
  "evidenceId": "retry-audit-0002",
  "automaticEntrantsDisabledAt": "2026-08-08T08:00:00.000Z",
  "allJobsTerminatedAt": "2026-08-08T08:02:00.000Z",
  "lastPossibleLeaseAcquiredAt": "2026-08-08T08:01:00.000Z",
  "auditedAt": "2026-08-08T08:44:00.000Z"
}
```

The protected resolver rebuilds all GitHub and Railway proof after environment
approval, then rechecks it immediately before recording the immutable
resolution. The operator HMAC is removed from the process environment before
either read-only Railway subprocess can start.

#### Watchdog outcome decisions

| Outcome | Automatic decision | Required evidence or next action |
|---|---|---|
| `HEALTHY` | No dispatch | Fresh accepted attempt and no active lease, hold, or barrier |
| `WAITING_FOR_ACTIVE_RUN` | Defer | Exact active-run inventory, including runs older than 24 hours |
| `RECOVERY_ELIGIBLE_OBSERVE_ONLY` | Defer | Recovery predicates passed, but activation flags do not authorize a hold |
| `RECOVERY_AUTHORIZED` | Dispatch once | Durable hold bound to target head plus the source workflow's separate frozen head |
| `RECOVERY_DISPATCH_ACCEPTED` | Bind exact run | GitHub returned and the helper re-read the exact run ID, attempt, workflow, branch, and head |
| `RECOVERY_DISPATCHED` | Wait for target acceptance | Controller confirmed `RUN_BOUND` |
| `PRE_DISPATCH_NOT_STARTED` | Close hold, fail workflow | Positive evidence that no POST began |
| `DISPATCH_CONFIRMED_REJECTED` | Close hold, fail workflow | One definitive non-retryable GitHub 4xx response |
| `DEFERRED_NON_GREEN_MAIN` | Defer | Main moved or its newest exact `gate` is not green |
| `DEFERRED_AMBIGUOUS` | Preserve hold and defer | Any incomplete history, budget exhaustion, timeout, 5xx, 408/409/429, or post-send ambiguity |
| `MANUAL_REQUIRED_AFTER_MUTATION` | Block automation | Durable mutation marker or barrier; use the protected manual recovery evidence above |

### Bootstrap KV publisher contract

The public bootstrap tiers are published to a dedicated Cloudflare Workers KV
namespace under the bare tier keys `fast` and `slow` using the shared versioned
envelope (`shared/bootstrap-tier-envelope.js`). Clients continue to enter
through `/api/bootstrap` and the edge Worker so the WAF, origin policy, rate
limits, telemetry, and access controls remain in the request path.

This service is an always-on publisher, not a Railway cron. Configure it with
`Dockerfile.publish-bootstrap-tiers` (the root application Dockerfile does not
contain the publisher) and start command
`node scripts/publish-bootstrap-tiers.mjs --loop`, **no cron schedule**, and
an empty watch-path list (whole-repository watching). It publishes both tiers
on startup, then fast every two minutes and slow every ten minutes. Keep Redis
authoritative: if KV is unavailable or stale, `/api/bootstrap` falls back to
its existing Redis assembly.

The environment contract is scoped to the publisher and its KV sink:

| Scope | Variables | Install in | Capability |
|---|---|---|---|
| Shared tier shape | `IRAN_EVENTS_ENABLED` | Railway production and Vercel production | Feature flag that controls `iranEvents` tier membership; values must match |
| Redis source | `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | Railway production publisher | Read-only Redis pipeline assembly of the canonical tier keys |
| KV sink | `KV_BOOTSTRAP_ACCOUNT_ID`, `KV_BOOTSTRAP_NAMESPACE_ID`, `KV_BOOTSTRAP_WRITE_TOKEN` | Railway production publisher only | Publisher PUTs `fast` and `slow` envelopes into the bootstrap KV namespace via Cloudflare REST API |

Preview and development do not receive KV write credentials; missing KV
credentials fail the publisher fast (`Bootstrap publisher KV credentials are missing`).
The Cloudflare Worker reads the namespace via its KV binding rather than REST
credentials. Never copy `KV_BOOTSTRAP_WRITE_TOKEN` into Vercel and never add a
`VITE_` alias for any bootstrap KV credential. Set `IRAN_EVENTS_ENABLED`
explicitly to the same value in both Railway and Vercel production; otherwise
the publisher and origin handler resolve different tier contents.

Provision and release in this order:

1. Create the repo-root Railway service, install the variables above, and
   confirm the live watch paths and lack of a cron schedule.
2. Deploy the publisher and verify `[bootstrap-kv] published` logs succeed for
   both `fast` and `slow`, with `generatedAt` advancing in successive publishes.
3. Verify the edge Worker reads fresh `fast` and `slow` envelopes from the same
   KV namespace binding.

Rotate the KV write token by creating a replacement token targeted to the
Cloudflare account (`KV_BOOTSTRAP_ACCOUNT_ID`) with the account-scoped
`Workers KV Storage: Edit` permission (note: Cloudflare scopes this permission
to the account rather than a single namespace, so it grants KV access beyond
the bootstrap namespace), updating `KV_BOOTSTRAP_WRITE_TOKEN` in Railway
production, verifying the next publish succeeds, and revoking the old token. On
suspected compromise, revoke first; Redis fallback preserves availability while
a replacement is issued. Never log, commit, or copy credential values into an
incident note.

### Merged does not mean deployed

`/api/health` is the only source of truth for production ingestion. A merge,
image build, or elapsed time proves nothing about whether a seeder ran; only
the health sweep does.

Every sweep reports two verdicts. `status` is platform availability, the value
uptime monitors keyword-match: a source that is broken but still serves usable
last-good data is a contained warning and leaves it `HEALTHY` (#7939).
`dataStatus` is the strict ingestion verdict over the same summary: `OK`,
`DEGRADED` (any actionable warning, contained or not), or `CRITICAL`. Its
values never contain the word `HEALTHY`, so it cannot satisfy an uptime keyword
check by accident. The compact `problems` map names each source.

Health alerts on transitions itself. Each actionable `source:status` pair
opens or regresses one Sentry issue at level `warning`, grouped by
`health-source-incident`, source and status, and tagged `health_source` and
`health_status`. `health:incident-alerts` records only the pairs Sentry
accepted, so a failed delivery stays pending and the next sweep retries it. A
continuing incident never re-alerts. A recovered source leaves the record, so a
recurrence alerts again. An unreadable or corrupt record opens nothing and is
left for the next sweep. `?history=1` keeps the incident log, deduplicated by
its own signature (`health:failure-log-sig`).

Food-price `STALE_CONTENT` waits 30 days past its content limit before it
opens a Sentry issue, because government publishers routinely run late
(`GOVERNMENT_RELEASE_KEYS` in `api/health.js`). It still shows in health and on
the panel at the limit.

Statuses ending in `_ON_DEMAND`, content-age pre-warnings, and entries inside a
bounded grace window (`pending`) are not actionable and stay out of both
`dataStatus` and incidents.

#### Deploy-drift check

The permanent read-only surface is `.github/workflows/railway-deploy-drift.yml`
(`Railway Native Deploy Health`). It runs at minute 17 every six hours and on
explicit manual dispatch. One job reads the Viewer-safe source/build/deploy
projection once, audits it, and reuses the same evidence to check deployment
history and Git closure. It normally makes one bounded fleet-history request
after the per-service projection and performs direct history fallback only when
a service has no stable active-deployment baseline.

The check repeats the service-list and environment-id reads once when the
first attempt times out, loses its connection, or returns an unreadable body. A
rejected token or any other answer from Railway fails at once. Both attempts
count against the 13-minute run budget, and the run fails if the second one
does.

The job runs only for the literal `refs/heads/main`. It freezes the event SHA
against the checkout SHA, uses full Git history with a blobless filter, and
fails if the exact comparison commit cannot be fetched. It passes that
immutable commit with `--head`. Every invocation refreshes the explicit
`origin/main` tracking ref again after the Railway fleet read, so lineage is
judged against current ancestry without moving the comparison head; a merge
landing mid-read is therefore recognized rather than reported as drift. That
refresh is skipped when the run deadline has already passed, and a failure to
refresh degrades to the pre-refresh ref, which can only over-report. A local
manual invocation without `--head` additionally resolves that refreshed ref as
the head, never the current feature-branch `HEAD`.

The workflow maps `RAILWAY_PRODUCTION_VIEWER_API_TOKEN` to
`RAILWAY_API_TOKEN` only on the combined read step. The
credential must belong to the dedicated Railway Viewer identity. It must not
be exposed to checkout, setup, dependency installation, or any command with
mutation authority. The deployment-only audit cannot query variables and
refuses `--apply`. It requires every repository source to keep
`source.checkSuites=false`; `true` is direct configuration drift because it
restores the check-suite deferral that this cutover removes. Ingestion health
stays with `/api/health`; this check never reads it.

```bash
node scripts/check-railway-deploy-drift.mjs --audit-deployment-config # add --json for the machine-readable form
```

The deployment check does not rediscover the live image by scanning through
days of skipped pushes. The same Viewer-safe service projection supplies each
service's `activeDeployments` as the running baseline. A fleet-wide deployment
stream then reads only far enough to cross the frozen comparison commit's
timestamp, which preserves newer `SKIPPED`, `FAILED`, and in-flight evidence.
Only a service with no active running source, or one whose source changes while
the two read-only snapshots are taken, falls back to a direct history read. If
the fleet stream itself fails, every service is read directly. Direct reads keep
the same `activeDeployments` baseline, because skipped pushes can fill the whole
window, and a newer running record in the direct read still replaces it.
Railway can return fewer rows than a request asks for (100 for `--limit 1000`
on 2026-12-30), so the fleet stream and the deep re-read count records and
follow the cursor. The fleet stream may use half of the time left in the run,
which leaves the rest for direct reads. If the recent stream cannot cross the
comparison timestamp, the check still fails closed; it does not turn a capped or
rate-limited read into health.

The watch-path filter is one way a merge fails to reach production; a GitHub
integration that stopped delivering (#6064) and a build that failed after the
merge landed are others. This check is deliberately agnostic about which. For
every service whose Railway source is this repository it takes the newest
deployment that actually reached a running state, reads `meta.commitHash` off
it, and asks whether that source contains everything that can reach the service.
Four verdicts can be healthy — `CURRENT`, `CURRENT_FOR_CLOSURE`, `AHEAD`,
`PENDING_BUILD` — but `AHEAD` is accepted only when the running commit is proven
reachable from the authorized current `main` ref. The problem set is derived
from the accepted verdicts by negation, so the
reported verdicts are `REJECTED_PUSH`, `BEHIND`, `CLOSURE_UNKNOWN`,
`BUILD_FAILED`, `UNKNOWN_SOURCE`, `UNKNOWN_STATUS`, `NO_DEPLOYMENTS`,
`NO_BUILD_IN_WINDOW`, `QUERY_FAILED`, and `AHEAD_LINEAGE_UNPROVEN`. The file's
header comment and exported constants are the exact semantics.

`CURRENT_FOR_CLOSURE` is what makes this compatible with watch-path filtering:
the service is not on head, and that is correct, because nothing it can see has
changed since. `REJECTED_PUSH` now means Railway refused a push that **did**
reach the service, and the reason Railway gave is printed with it — a
`CI check suite failed` refusal and a path refusal have different owners.

Two questions need local history: ancestry (`git merge-base --is-ancestor`) and
the diff between the commit each service is **running** and head. A service
legitimately weeks behind sits outside any fixed depth, so both workflows check
out full history with `filter: blob:none` — the diff walks trees and never needs
blobs. Never re-fetch with `--depth` afterwards: that re-shallows the clone and
strands exactly those commits. An unanswerable question reports the service
(`CLOSURE_UNKNOWN`) rather than excusing it.

The native-autodeploy target accepts no deploy-drift baseline. The legacy
baseline file and its application path are deleted. Every unknown, failed,
skipped, overdue, contradictory, or otherwise unaccepted result is directly
blocking; do not add a replacement suppression or a “warn and continue” path.

#### Recovering a stale service

In normal native-autodeploy operation, diagnose the red read-only monitor and
choose an explicit Railway action or roll back only the current migration
batch. Nothing retries or dispatches recovery automatically.

During the bounded legacy rollback window only, use **Railway Deploy Trigger
(Manual Rollback Only)**. Its manual dry-run reports the closure plan without
mutation; a non-dry-run dispatch is possible only while
`RAILWAY_RECONCILE_CUTOVER_ACTIVE=true`. Do not run the trigger script directly
for production recovery:

```bash
# Local inspection only; this cannot authorize a production mutation.
node scripts/trigger-railway-deploys.mjs --only <service-name> --dry-run
```

The workflow builds from an exact green `main` commit, so the resulting
deployment carries a SHA the drift check can compare. It is a no-op for a
service Railway already took. After the lease-aware cutover, non-dry-run direct
invocation fails closed: only the protected workflow can acquire the 30-minute
non-renewing owner lease and bind the attempt manifest. The script's remaining
local guarantees are still useful for previews:

- The deployed commit defaults to **`origin/main`**, never your local `HEAD`, so
  standing on a feature branch cannot ship it to production.
- A `--head` that is not reachable from `origin/main` is refused outright.
- `--only` throws on a name the fleet does not have rather than silently
  selecting nothing — a typo that reported "no service needs a build" would read
  exactly like a healthy fleet.

Run `git fetch origin` before a local preview so `origin/main` is current.

The rollback-only reconciliation control plane distinguishes two legacy
failure states:

- A runner-less or pre-mutation attempt owns no unbounded GitHub lock. Once any
  bounded `LEASED`/`PREPARED` lease expires and no dispatch hold is ambiguous,
  an operator may explicitly run the manual-only Watchdog in `dispatch` mode
  with both activation flags true. It never cancels the old run and has no
  schedule.
- Once `MUTATION_STARTED` is durable, a project/environment-wide barrier blocks
  every subsequent legacy mutation until the exact result passes terminal
  deployment convergence plus strict zero drift, or the protected **Railway
  Reconcile Manual Recovery** workflow records an audited resolution. Lease
  expiry alone never clears this barrier.

The Watchdog cannot create a hold or dispatch a new recovery unless both
`RAILWAY_RECONCILE_CUTOVER_ACTIVE` and
`RAILWAY_RECONCILE_AUTO_RECOVERY_ENABLED` are exactly `true`. Classification is
deliberately read-and-repair: if an earlier authorized watchdog or manual
recovery dispatch left a `DISPATCH_HELD` record, an explicit manual run may
bind its exact accepted workflow run or close it after definitive pre-dispatch
rejection. That repair is independent of both flags because it completes an
authorization that already exists; it never creates a hold or sends a dispatch.
The first flag enables the lease-aware mutation contract, while the second
permits the operator-invoked Watchdog to authorize one recovery.
`RECOVERY_AUTHORIZED`
means the controller persisted a one-use dispatch hold but has not yet
dispatched it;
`RECOVERY_DISPATCHED` means GitHub accepted the request and the controller
durably bound its exact workflow run and attempt. A green
watchdog run means only that observation did not poison `main`; authoritative
success is the replacement's final strict-acceptance step, including a verified
no-op. The run summary prints the current prior attempt or hold ID for protected
manual recovery.

The observer combines run summaries from the preceding 24 hours with separate
queries for every active target status, including runs that started before that
window. It repeats the active sweep around the history read and defers if the
inventory changes. With a durable mutation barrier, it reads attempt jobs only
for active and durably referenced runs because the barrier already forbids
recovery. After strict terminal acceptance, `lastAccepted.acceptedAt` retires
older failures while a failure that finishes after the watermark is still read.
Before the first trusted acceptance, it keeps the full fail-closed non-success
scan. It follows at most 10 pages per query, makes at most 250 GitHub API
requests, and bounds each request to 10 seconds. Durable barriers and dispatch
holds remain authoritative beyond that window; exhausting any read budget
defers recovery rather than dispatching on partial history.

Do **not** use `railway redeploy`: Railway documents it as rebuilding the most
recent deployment with the same code, so it cannot pick up a newer fixed commit.

`railway up` is not an ordinary recovery path. If the control plane itself is
unavailable, first disable every automated mutation entrant, inventory all
mutation jobs, wait for them to terminate, and preserve the durable state. A
separately audited manual action may be considered only after the 30-minute
lease plus the documented 5-minute termination grace, 1-minute clock/network
margin, and 6-minute safety margin have elapsed. Time does not override a
restored `MUTATION_STARTED` barrier. If an approved break-glass recovery still
requires `railway up`, use a **clean detached worktree at `origin/main`**:

```bash
git fetch origin
git worktree add --detach /tmp/railway-deploy origin/main
cd /tmp/railway-deploy
git rev-parse HEAD                       # must equal origin/main
railway up --service <service-name> --environment production --detach
```

An upload carries no commit SHA, so `check-railway-deploy-drift.mjs` reports
that service as `UNKNOWN_SOURCE` until the next git-triggered build replaces it.
That is expected after a recovery upload, not a second failure — and the deploy
trigger treats it as a reason to deploy, so it self-heals on the next run.

After any recovery path, verify the deployment commit SHA and the relevant
compact-health problem have both advanced. See Railway's official
[redeploy CLI reference](https://docs.railway.com/cli/redeploy) and
[deployment actions reference](https://docs.railway.com/deployments/deployment-actions).

`railway run` is also not production-network evidence: Railway documents it as
executing locally after injecting service variables. For an authorized
Cross-Strait history backfill, use the checked-in sandbox runner. It passes only
server-side references from `seed-bundle-derived-signals`, rejects an incomplete
canonical/source/history environment before the seeder can start, fetches the
service's deployed commit, requires a lossless same-run history-ingest
postflight, and destroys the sandbox after success or failure:

```bash
npm run railway:cross-strait-history:force -- \
  --project <project-id> --environment <production-id-or-name> \
  --confirm-production
```

The recovery contract is the full retained archive (365 MND reporting days plus
reviewed Japan rows), not the newest 150 history rows. Scheduled ticks still
cap each append at 150. The one-off batches through that same boundary so
embedding cost stays bounded per batch, then requires a lossless same-run
receipt: validation drops (blank title, missing `occurredAt`, over-limit
fields) still fail postflight. Confirm `seed-bundle-derived-signals` has
deployed this batching revision before running; an older seeder will slice the
archive and the command will exit 75.

The Railway sandbox also has a 15-minute server idle timeout as a cleanup
backstop if the local process loses its response before it can read the sandbox
ID. Verify the terminal run, the same-run ingest-health receipt, Convex
intel-history for `domain=military` `resource=cross-strait-activity`, and
compact health after the authorized execution. Other immediate long-cron
backfills still require a controlled temporary Railway cron execution, captured
command and schedule restoration, and a repeated operational-config audit. The
full rollback-safe sequence is documented in
[A merged seeder fix is not live until its cron fires](solutions/integration-issues/merged-is-not-ran-long-cron-seeders.md).

---

## How It Works

Each "bundle" is a single Railway cron service that replaces N individual services. The bundle script spawns each member seed sequentially via `child_process.execFile`, checking Redis `seed-meta:` timestamps to skip seeds that ran recently. Original seed scripts are unchanged.

The `derived-signals` bundle also owns the final China composition
(`seed-china-decision-signals.mjs`). It runs after the cross-Strait source lane,
calls the public six-domain RPC, publishes
`intelligence:china-decision-signals:v1`, and records
`seed-meta:intelligence:china-decision-signals`. It does not add providers or
recompute any source-domain method. Before rollout, run
`node scripts/audit-china-decision-parity.mjs`; after staging is deployed, pass
`--require-live --url <public-staging-api-base>`. Against production that live
probe is already enforced every six hours by
`.github/workflows/china-decision-parity-live.yml`, so the manual run is for
pre-production environments that workflow does not reach. The probe output is
intentionally sanitized to reachability, latency, generation time, and group
states.

**Graceful fetch failures:** `runSeed` now treats transient upstream fetch
failures as non-zero graceful failures after extending the last-good Redis TTL.
This applies to bundled members and standalone `runSeed` cron seeders: Railway
may mark that cron run failed, but `/api/health` and seed-contract probes still
read the preserved `seed-meta:` freshness. Alerting should either tolerate these
transient cron failures or key sustained data-health pages off those freshness
checks. Bundle member logs use `status=GRACEFUL_FAIL`; external log consumers
that match only `status=FAILED` should include `GRACEFUL_FAIL`. The bundle
summary still reports these under `failed:N`, so use per-section status when
distinguishing graceful upstream outages from hard failures.

**Standalone follow-up:** `scripts/seed-military-flights.mjs` and
`scripts/seed-service-statuses.mjs` still have manual graceful failure paths
that exit `0`. Track those separately if the standalone graceful-failure
contract needs to be made fully uniform beyond shared `runSeed` users.

**Per-bundle migration:**

1. Delete ONE old member first (to free a slot under the 100 limit)
2. Create the bundle service on Railway
3. Wait 2-3 cron cycles, verify `/api/health` shows OK for all member seeds
4. Delete remaining old member services
5. Monitor 24h before proceeding to next bundle

**Rollback:** Delete the bundle service, re-create individual services. Scripts are unchanged in the repo.

---

## Services to DELETE (46 total)

### Standalone service retired before bundle restoration

| # | Service Name | Service ID | Reason |
|---|---|---|---|
| 1 | seed-defense-patents (DISABLED) | `6f8bfd1b-7ccc-4db5-b03c-a2075b173e91` | Standalone remains deleted; producer restored in `seed-bundle-static-ref` using USPTO ODP |

### Replaced by seed-bundle-ecb-eu

| # | Service Name | Service ID | Original Cron |
|---|---|---|---|
| 2 | seed-ecb-fx-rates | `9cc81d27-745f-4925-a956-d9e0acacc8a2` | daily |
| 3 | seed-ecb-short-rates | `b695dd14-12fd-4493-a41b-30d50a9519d5` | daily |
| 4 | seed-yield-curve-eu | `b372da1c-e67d-44c0-ae23-4e391e75709b` | daily |
| 5 | seed-fsi-eu | `9c67552d-0a0a-409a-bf4f-571ac3f741c3` | weekly |

### Replaced by seed-bundle-portwatch

| # | Service Name | Service ID | Original Cron |
|---|---|---|---|
| 6 | seed-portwatch | `72b553c9-bf63-4905-ab47-706b0cc674e8` | every 6h |
| 7 | seed-portwatch-disruptions | `cb0aea5d-806b-49f9-85f3-b0a0e1372a26` | hourly |
| 8 | seed-portwatch-chokepoints-ref | `7907937c-5730-4768-a3cc-f4a3f555a9c5` | weekly |
| 9 | seed-portwatch-port-activity | `334303bb-41a2-4e66-9add-b1762fda9a1a` | every 12h |

### Replaced by seed-bundle-static-ref

| # | Service Name | Service ID | Original Cron |
|---|---|---|---|
| 10 | seed-submarine-cables | `fde66e2c-e542-47e0-8ff5-49026b229949` | weekly |
| 11 | seed-chokepoint-baselines | `de51db71-3492-4521-873c-90b9c08dd8b4` | infrequent (400d TTL) |
| 12 | seed-military-bases | `54b44749-c318-4392-aebe-aaf8308db1e9` | infrequent (one-time) |

### Replaced by seed-bundle-resilience

| # | Service Name | Service ID | Original Cron |
|---|---|---|---|
| 13 | seed-resilience-scores | `e87c212a-eab6-4a85-9e43-b855ca207823` | every 6h |
| 14 | seed-resilience-static | `e0709305-0270-4f53-b133-7d74e8260400` | annual window |

### Replaced by seed-bundle-derived-signals

| # | Service Name | Service ID | Original Cron |
|---|---|---|---|
| 15 | seed-correlation | `6cb62419-f354-419a-835c-67f494347680` | every 5min |
| 16 | seed-cross-source-signals | `57708db4-37a9-490e-98ee-dcdc783ce0f9` | every 15min |

### Replaced by seed-bundle-climate

| # | Service Name | Service ID | Original Cron |
|---|---|---|---|
| 17 | seed-climate-zone-normals | `01d57359-bccd-46f7-8b78-351040058f5f` | monthly |
| 18 | seed-climate-anomalies | `90095ed3-c9a8-4e42-b955-3b66fe288edb` | every 3h |
| 19 | seed-climate-disasters | `7a8e2384-925a-42c3-9767-c4cf14822985` | every 6h |
| 20 | seed-climate-ocean-ice | `05c54150-226f-471d-9938-90fde67a8f11` | daily |
| 21 | seed-co2-monitoring | `2a1cd437-fed3-4f74-b327-f2336ffcbb3f` | every 3 days |

### Replaced by seed-bundle-energy-sources

| # | Service Name | Service ID | Original Cron |
|---|---|---|---|
| 22 | seed-gie-gas-storage | `70a43803-f91e-4306-973c-b99ce29fb055` | daily |
| 23 | seed-gas-storage-countries | `a8dd33d5-ed2a-4462-97ef-3e9654920e19` | daily |
| 24 | seed-jodi-gas | `7b7c7198-60e0-48b4-8f9c-33036d530586` | monthly |
| 25 | seed-jodi-oil | `c0d829a5-42ce-4644-bd7d-94f93bf92e26` | monthly |
| 26 | seed-owid-energy-mix | `31303e69-ec86-4fa0-b956-0c5524f038a1` | monthly |
| 27 | seed-iea-oil-stocks | `8a05aaa6-8802-4221-ab3b-59001a4df5d3` | monthly |

### Replaced by seed-bundle-macro

| # | Service Name | Service ID | Original Cron |
|---|---|---|---|
| 28 | seed-bis-data | `8a2896ea-207e-4bef-8cd0-c6871df09a1d` | every 12h |
| 29 | seed-bls-series | `cf6f0bd4-3b09-4e77-b720-f2d08cb2c04f` | daily |
| 30 | seed-eurostat-country-data | `9314f05a-c9d6-4d5a-8af6-575da09174b0` | daily |
| 31 | seed-imf-macro | `5634de02-83ff-4ab1-8b88-aef73c4055e7` | monthly |
| 32 | seed-national-debt | `7ca57c8b-5d26-4a47-ba76-ae8f465eb0f3` | monthly |
| 33 | seed-fao-food-price-index | `c923b38f-3a52-4933-96d1-89443c8deda1` | daily |

### Replaced by seed-bundle-health

| # | Service Name | Service ID | Original Cron |
|---|---|---|---|
| 34 | seed-health-air-quality | `7be8c278-1c00-4761-adb5-85336ee4661b` | hourly |
| 35 | seed-disease-outbreaks | `12c8681b-6e82-464d-b6e5-6b397123643d` | daily |
| 36 | seed-vpd-tracker | `bd286f94-39f2-4341-895d-4ea6ea4d1905` | daily |
| 37 | seed-displacement-summary | `fed916c2-97bc-434b-ad2d-636121bcd70d` | daily |

### Replaced by seed-bundle-market-backup

| # | Service Name | Service ID | Original Cron | Also in ais-relay? |
|---|---|---|---|---|
| 38 | seed-crypto-quotes | `3bf34a40-e4dc-4fac-9fa6-8438118d0f53` | every 5min | Yes (Market loop) |
| 39 | seed-stablecoin-markets | `0410d0eb-81ee-46e0-a50f-8fd9de334ef8` | every 10min | Yes (Market loop) |
| 40 | seed-etf-flows | `6d907720-b274-4b4c-a2e5-a37e9161f349` | every 15min | Yes (Market loop) |
| 41 | seed-gulf-quotes | `ba1ad92b-1813-412d-b6e5-6c37f3f741c2` | every 10min | Yes (Market loop) |
| 42 | seed-token-panels | `a975dc1a-6ac3-4db0-89bf-bdcdecb92fde` | every 30min | Yes (Market loop) |

### Replaced by seed-bundle-relay-backup

| # | Service Name | Service ID | Original Cron | Also in ais-relay? |
|---|---|---|---|---|
| 43 | seed-climate-news | `c4875401-90b5-4738-ba64-6f27496d41a0` | every 30min | Yes (child spawn) |
| 44 | seed-usa-spending | `f420ca72-c41d-46aa-a151-0315ce45df2d` | hourly | Yes (Spending loop) |
| 45 | seed-ucdp-events | `6bce510f-d3a9-4252-b896-45aef3521cac` | every 6h | Yes (UCDP loop) |
| 46 | seed-wb-indicators | `ad9df8af-f27c-41db-a89d-f68f2fab2cf6` | daily | Yes (WB loop) |

---

## Services to CREATE (11 total)

All new services share these settings:

- **Root directory:** `.` (repo root, so `npm ci` installs all deps)
- **Build command:** (default nixpacks, uses `scripts/nixpacks.toml`)
- **Source branch:** `main`
- **Resources:** 1 vCPU / 1 GB RAM
- **NODE_OPTIONS:** `--dns-result-order=ipv4first`

**Watch paths:** Use `scripts/**`, `shared/**` for all bundles. `scripts/**` covers all seed scripts and their helpers. `shared/**` is needed because `loadSharedConfig()` in `_seed-utils.mjs` resolves `../shared/` (repo root) before `./shared/` (scripts dir), so config JSON files like `country-names.json`, `iso3-to-iso2.json`, and others live at the repo root `shared/` directory. Without `shared/**`, config-only edits won't trigger redeploys.

### Bundle 1: seed-bundle-ecb-eu

| Setting | Value |
|---|---|
| **Service name** | `seed-bundle-ecb-eu` |
| **Start command** | `node scripts/seed-bundle-ecb-eu.mjs` |
| **Cron schedule** | `0 13 * * *` (daily 13:00 UTC) |
| **Watch paths** | `scripts/**`, `shared/**` |
| **Replaces** | 4 services (ecb-fx-rates, ecb-short-rates, yield-curve-eu, fsi-eu) |
| **Net savings** | 3 slots |
| **Members** | ECB FX Rates (daily), ECB Short Rates (daily), Yield Curve EU (daily), FSI EU (daily) |

> **Why 13:00 UTC (not 06:00):** the daily ECB SDMX series (€STR, yield curve,
> CISS) are rebuilt during ECB's early-morning refresh window. A `0 6 * * *`
> run (08:00 CEST — exactly €STR's publication moment) intermittently hit that
> window and got empty/incomplete datasets, so those three sections failed
> gracefully (TTL extended, no data loss) while the bundle exited non-zero and
> showed red on Railway. 13:00 UTC (15:00 CEST) clears €STR (08:00 CET), the
> yield curve (~12:00 CET) and CISS morning publication. Changed 2026-07-01.

### Bundle 2: seed-bundle-portwatch

| Setting | Value |
|---|---|
| **Service name** | `seed-bundle-portwatch` |
| **Start command** | `node scripts/seed-bundle-portwatch.mjs` |
| **Cron schedule** | `0 */1 * * *` (hourly) |
| **Watch paths** | See `scripts/railway-services.json` (exact runtime closure; run `node scripts/audit-railway-watch-paths.mjs`) |
| **Replaces** | 4 services |
| **Net savings** | 3 slots |
| **Members** | Disruptions (hourly), Main (6h), Port Activity (12h), Chokepoints Ref (weekly) |

### Bundle 3: seed-bundle-static-ref

| Setting | Value |
|---|---|
| **Service name** | `seed-bundle-static-ref` |
| **Start command** | `node scripts/seed-bundle-static-ref.mjs` |
| **Cron schedule** | `0 3 * * *` (daily at 03:00 UTC) |
| **Watch paths** | `scripts/**`, `shared/**` |
| **Replaces** | 4 services (including the retired defense-patents producer) |
| **Net savings** | 3 slots |
| **Members** | Defense Industrial Base (10d), Submarine Cables (weekly), Defense Patents (weekly), Chokepoint Baselines (400d, runs rarely), Demographics Capability (20d) |
| **Wall-time budget** | `maxBundleMs: 570_000` in `scripts/seed-bundle-static-ref.mjs`. The five members reserve 545s in total, including the runner's 10s kill grace for each member (110 + 100 + 190 + 70 + 75). The runner starts every freshness gate concurrently; its heartbeat plus the slowest three-read gate have 20s of bounded preflight, leaving 5s for process overhead. Therefore **every due member is admissible on every tick**. Do not add another member without moving or reducing measured work; that would restore the starvation the split removed. |
| **Required variable** | `USPTO_API_KEY=${{shared.USPTO_API_KEY}}` |

Defense Patents is an intentional data-series migration, not a continuation of
the former grant/issue series. USPTO ODP Patent File Wrapper records represent
applications, so `date` is the application filing date and `abstract` remains
empty for wire compatibility. The producer marks the discontinuity with
`sourceVersion: uspto-odp-v1` and `schemaVersion: 2`; operational comparisons
must not treat pre-migration grant dates and post-migration filing dates as one
continuous metric.

Defense Industrial Base writes `military:industrial-base:v1` from World Bank
`MS.MIL.*` series and `military:arms-suppliers:v1` from SIPRI-derived five-year
supplier shares. Both values have a 30-day TTL. Each source is eligible every
10 days, and the daily service evaluates that interval before day 10, which
keeps the canonical TTL above the three-refresh safety floor. The sources run
as separate bounded processes under a 570-second bundle budget, so one failure
cannot block the other source's publication. A SIPRI portal failure preserves
last-good supplier rows with their original timestamps. A separate
SIPRI-completion marker stays old after a partial pass, so the next daily tick
retries the portal instead of treating the partial pass as complete.
Strict health-probe registration is a staged follow-up after the first Railway
run publishes both seed-meta keys; the follow-up must cite real Railway
pre-seed evidence under the health-probe cutover contract.

Demographics Capability publishes `demographics:capability:v1` from three
independently settled stages: UN WPP age structure, UNESCO UIS indicators via
World Bank WDI, and ILOSTAT industrial workforce data. A failed stage retains
only its prior section and its original fetch timestamp. The 20-day eligibility
window keeps the 30-day data TTL alive while the observation-year content clock
detects old source material.

### Bundle 3 heavy: seed-bundle-static-ref-heavy (live, #6806)

Arms-Suppliers (380s reservation) and Military-Bases (410s) cannot share a 570s
admission budget. Project policy keeps configured budgets below 600s; it
does not guarantee a maximum tick duration. Railway skips the next tick while one is
still active. They CAN share a bundle: the runner defers whichever loses the tick
to the next daily fire, and at 14-day and 30-day cadences a one-day deferral
costs nothing. One service carries all three heavy members instead of three
1-section services, because Railway caps a project at 100 and the fleet is at 82.

| Setting | Value |
|---|---|
| **Service name** | `seed-bundle-static-ref-heavy` |
| **Start command** | `node scripts/seed-bundle-static-ref-heavy.mjs` |
| **Cron schedule** | `0 4 * * *` (daily 04:00 UTC, staggered off leftover's 03:00) |
| **Lifecycle** | active — service `6285c37b-1327-46f1-bfd0-7454612764fb`, provisioned 2026-08-19, first tick published `bundle:heartbeat:static-ref-heavy` at 2026-08-20T04:01:04Z |
| **Members** | Supply-Vulnerability (160s / daily), CII-Structural-Prior (90s / 30d, pending owner deployment), Mineral-Production (180s / 60d), Arms-Suppliers (370s / 14d), and Military-Bases (400s / 30d), ordered by the durable turn policy below |
| **Wall-time budget** | `maxBundleMs: 570_000` |
| **Required variable** | `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `CLOUDFLARE_R2_ACCOUNT_ID` and one of `CLOUDFLARE_R2_TOKEN` / `CLOUDFLARE_API_TOKEN`. `USPTO_API_KEY` stays on leftover. The R2 pair is NOT optional here: `scripts/data/military-bases-final.json` is gitignored and the service has no volume, so without it Military-Bases falls back to the published version and exits non-zero once that is past its 30-day interval (#6845). |
| **Heartbeat** | `bundle:heartbeat:static-ref-heavy` |

The proposed CII prior section follows Supply-Vulnerability in the cadence class
that leads every second claimed turn. Their combined reservations are 270 seconds,
including kill grace, within the 570-second bundle budget. The heavy-member
rotation remains unchanged. The prior is pinned to WGI data year 2025, has a
400-day TTL, and refreshes every 30 days. Owner deployment must add
`scripts/seed-cii-structural-prior.mjs` and `scripts/_china-exchange-transport.mjs`
to the live watch patterns, as recorded in `scripts/railway-services.json`.
The live service configuration was checked read-only on 2026-11-12; no live
setting was changed. After deployment, verify the standalone `ciiStructuralPrior`
health check, its 31-country coverage, and the distinct seed-meta record.

Supply-Vulnerability is a Redis-only projection with a 170s reservation,
including kill grace. It does not always run first: Supply-Vulnerability leads
even durable turns, while the rotated heavy list leads odd turns. This split is
load-bearing because Supply-Vulnerability and Military-Bases reserve 580s
together, more than the 570s bundle budget. The admission contract guarantees
that each cadence class gets a slot within any two consecutive claimed turns.

The scheduler claims the current value of `bundle:turn:static-ref-heavy` under
a 15-minute lease. It acknowledges and advances that turn after every fully
completed tick, including a non-zero tick, so a failing lead cannot monopolize
the next invocation. A process killed or aborted before its terminal summary
does not acknowledge; after lease expiry, the same unexecuted turn is safe to
retry. This avoids the missed-day and repeated-parity failures of calendar
rotation.

Within the heavy list, `turn % 3` rotates Mineral-Production, Arms-Suppliers,
and Military-Bases. A member that never publishes never stops being due, so a
fixed order would hand it the first heavy slot every single tick. That is not
hypothetical: Arms-Suppliers has never written
`seed-meta:military:arms-suppliers-complete`, and on 2026-08-18 it took 371s of
leftover's budget, leaving 177s against Mineral-Production's 190s reservation —
deferring it by 13 seconds on the tick its acknowledgement expired. Durable
turn rotation means each heavy member leads every third claimed turn and a
permanently failing member can consume at most one heavy lead slot in three.

Start commands in this table keep the `scripts/` prefix so they match the other
bundle rows and the registry-coverage grep. Railway's actual start command is
`node seed-bundle-static-ref-heavy.mjs` because `deployMode:
nixpacks-root-scripts` sets `rootDirectory` to `scripts/`. It was cloned from
`seed-bundle-static-ref` and carries its own service id
`6285c37b-1327-46f1-bfd0-7454612764fb`, not leftover's
`4dd3934d-e5f7-4af8-b34b-c1796226800b`. The 04:00 stagger is intentional — a
400s job at 03:00 would contend Redis / R2 / upstreams with leftover.

Provisioning a repository-backed service is only half the job: it must also be
enrolled in `scripts/railway-native-autodeploy-fleet.json` and lose its
`lifecycle: planned` row, or `Railway Native Deploy Health` fails closed with
`unexpected repository service(s)` and stops checking the whole fleet. Set
`source.checkSuites` to `false` at the same time — a clone inherits Railway's
`true` default, and wait-for-CI reads the head commit's entire check suite, so
any red check anywhere strands this service's builds.

### Bundle 4: seed-bundle-resilience

| Setting | Value |
|---|---|
| **Service name** | `seed-bundle-resilience` |
| **Start command** | `node scripts/seed-bundle-resilience.mjs` |
| **Cron schedule** | `0 */6 * * *` (every 6h) |
| **Watch paths** | `scripts/**`, `shared/**` |
| **Replaces** | 2 services |
| **Net savings** | 1 slot |
| **Members** | Resilience Scores (2h admission interval), Resilience Static (90d, skips most runs), Food Stocks (monthly USDA PSD + FAOSTAT fill; needs `USDA_FAS_PSD_API_KEY`), Five-Factor Scorecard (daily Redis-only scoring) |
| **Required env** | `API_BASE_URL` (`https://api.worldmonitor.app`); `seed-resilience-scores.mjs` has no production default |
| **Wall budget** | 570 seconds, below the 600-second bundle wall cap (our own limit; Railway does not kill cron runs). Section timeouts are 240s / 280s / 480s / 180s, so every member fits alone once the runner's 10s kill grace is added. Resilience Scores stays first because it keeps the ranking and interval caches alive. Five-Factor Scorecard stays last: if a long-cadence section consumes its reservation, the runner defers scorecard before start; it fits on the next normal tick when Static and Food skip. The 180s scorecard reservation contains the 25s source-read deadline, Redis retry ceiling, atomic publication, and process-cleanup headroom. |
| **Scorecard measurement** | Read-only production-source `--dry-run` on 2026-08-29: 196 countries, 3,716,740 serialized bytes, 1.82s wall time, and 220,577,792-byte maximum RSS. Validation passed and Redis was not modified. This is placement and payload-size evidence, not deployment or production-acceptance evidence. |
| **Do not** | raise any section timeout above `maxBundleMs - 10_000`. A section whose timeout plus kill grace exceeds the budget is deferred on **every** tick while the bundle still exits 0 — #6556 ran this service dead for six hours behind a green badge. `tests/bundle-budget-admission.test.mjs` fails the PR, and `runBundle` refuses to start, but the arithmetic is worth knowing before you edit. |

### Bundle 5: seed-bundle-derived-signals

| Setting | Value |
|---|---|
| **Service name** | `seed-bundle-derived-signals` |
| **Start command** | `node scripts/seed-bundle-derived-signals.mjs` |
| **Cron schedule** | `*/5 * * * *` (every 5 min) |
| **Watch paths** | See `scripts/railway-services.json` (exact runtime closure; run `node scripts/audit-railway-watch-paths.mjs`) |
| **Replaces** | 2 services |
| **Net savings** | 1 slot |
| **Members** | CII Economic Stress (1h), Correlation (5min), Market-Alert-Ledger (5min), Cross-Source Signals (15min), US States Grid Disruption Clock (10min), Cross-Strait Activity (3h), China Decision Signals (15min), Regional Snapshots (6h), Tension Evidence (15min), Cyber Incidents (30min) |
| **Required env** | `JAPAN_MOD_PROXY_URL` or `PROXY_URL` (Cross-Strait Activity's Japan MOD exit; the section declares an any-of group, so either satisfies it and only an environment with neither fails as `CONFIG_ERROR`); `OPENROUTER_API_KEY` (Cyber Incidents' extraction model; without it that section fails as `CONFIG_ERROR` and the layer keeps its last snapshot) |
| **Note** | US States Grid Disruption Clock polls public outage and warning feeds. Cross-Strait Activity uses bounded MND/Japan MOD requests and a 3h freshness gate. China Decision Signals validates and republishes the public composition from its domain lanes. The bundle enforces a 570s wall-time admission budget so a non-fitting due section defers. This does not guarantee completion before the next five-minute tick or a maximum tick duration. |

CII Economic Stress reads six existing Redis inputs within a 30s section budget.
The currency member needs the cleaned `daily90` block from `seed-fx-yoy`, which
runs once a day. After a change to that block, run the FX seeder once before
judging coverage: until it runs, every currency reads `insufficient-history`
and the producer measures 22. The expected count is 25 of 31; it is 24 when
the second exchange-rate source is unavailable, because Qatar then has no
usable member.
Apply the registry's producer and Upstash-helper watch paths to this service.
No extra upstream credentials or direct provider fetches are introduced.

#### Staged correlation runtime modes

Correlation uses one Redis control key, `correlation:runtime-mode:v1`, whose
value is a JSON object with one strict field, for example
`{"mode":"legacy"}`, `{"mode":"exact"}`, or `{"mode":"fuzzy"}`.
The browser reads the public `GET /api/correlation-runtime-mode` contract with
`cache: "no-store"` at startup and before every correlation refresh. The
correlation seeder reads the Redis key again on every compute cycle; it does not
reuse a previous cycle's decision.

Every missing key, malformed JSON or shape, unknown mode, missing Redis
credentials, failed Redis request, non-OK browser response, or failed browser
payload parse resolves to `legacy`. `legacy` remains the current keyword
clustering behavior. Exact entity clustering and fuzzy resolution are staged
follow-ups owned by #5984 and #5989; this control slice does not activate either
mode or change live configuration.

Changing the key is an operational activation or rollback and requires separate
operator approval. Keep that approval, the observed validation evidence, and
the rollback decision outside the code deployment; the code path is only the
fail-closed read and hand-off contract.

#### Japan MOD discovery surface and recovery gate

The official discovery URL is the Japanese Joint Staff homepage,
`https://www.mod.go.jp/js/`. The runtime makes one direct request and, after a
transport failure or an empty allowlisted index, one request through
`JAPAN_MOD_PROXY_URL` (falling back to `PROXY_URL`). It never downloads linked
PDFs during a scheduled run.

**Japan MOD's Cloudflare rule is path-level, not egress-level.** Measured
2026-08-01, from both direct egress and the configured Decodo path:

| Path | Result |
|---|---|
| `https://www.mod.go.jp/js/` | 200, 33,419 bytes, 9 `/js/pdf/2026/` links |
| `https://www.mod.go.jp/js/pdf/2026/*.pdf` | 200, `application/pdf` |
| `https://www.mod.go.jp/js/press/index-en.html` | 403 `Just a moment...` |
| `https://www.mod.go.jp/js/index-en.html` | 403 |
| `https://www.mod.go.jp/js/index.html` | 403 |
| `https://www.mod.go.jp/js/press/` | 403 |
| `https://www.mod.go.jp/js/en/` | 403 |

Note that `/js/` succeeds while `/js/index.html` does not. Cloudflare fronts the
succeeding path too — the 200 response carries a `window.__CF$cv$params` beacon —
so this is a rule that exempts `/js/`, not a zone the CDN does not cover.
Changing the discovery URL to any other path on this host is a regression, not a
refinement. This is the general lesson for other Japanese government sources:
probe the bare directory before concluding the host is blocked.

**Do not derive an English companion PDF by inserting `e` before `.pdf`.** The
English series carries its own counter, so the mapping resolves to unrelated
releases. Measured 2026-08-01:

| Document | Content |
|---|---|
| `p20260730_01.pdf` (JA) | 中国海軍艦艇の動向について — Chinese Navy, Renhai/Jiangkai II |
| `p20260730_01e.pdf` | "Russian aircraft activity around Japan" (July 27) |
| `p20260730_03e.pdf` | "Chinese Military Activities" — the real counterpart |

That day Japanese published `_01`/`_02` while English published `_01e`–`_05e`.
Every check that mapping would be validated against — HTTP 200,
`application/pdf`, `%PDF` magic, Joint Staff publisher marker — passes on the
*wrong* document, so it cannot be validated into correctness. The correct
counterpart is only resolvable from the English index, which is the surface
Cloudflare blocks. `parseJapanModIndex` therefore accepts only
`/js/pdf/<year>/p<YYYYMMDD>_<NN>.pdf`, which structurally excludes the English
series, and the source reports
`companionResolution: english_index_blocked_no_derivable_companion`.

Discovery records candidates for manual review; it never admits an observation.
`admittedDocumentCount` counts hand-reviewed rows and `unreviewedCandidateCount`
counts the discovered backlog. A 200 carrying no allowlisted release is
`JMOD_INDEX_EMPTY`, not success.

The blocked English index stays wired as `shadowIndexUrl`: a direct probe that
runs at most once per 24 hours, only after the homepage request already
succeeded. It is diagnostic only — it never contributes to `requestCount`,
`errorCodes`, `transportStatus`, or `lastSuccessAt`. Watch
`shadowIndexProbe.status` flip from `blocked` to `reachable`; that is the signal
that English provenance can be restored and the `+e` constraint above revisited.
`candidates` and `shadowIndexProbe` are operator-only and stripped from the
anonymous bootstrap projection.

If a future provider change is needed instead, the concrete external dependency
for the current provider is an active
[Decodo Site Unblocker](https://help.decodo.com/docs/site-unblocker-quick-start)
subscription with source-specific credentials and a successful target test. The
ordinary residential gateway credential is not a substitute for that product. If
the provider requires disabling TLS verification, do not weaken the adapter;
provision a trusted provider CA or use an approved authenticated HTTPS
integration instead.

Recovery is accepted only when:

1. `crossStraitActivityJapanMod` reports `OK` for two consecutive scheduled
   three-hour runs from distinct scheduled executions;
2. `lastSuccessAt` is non-null, later than the deploy, and advances between
   those two successful runs;
3. the published `_seed.sourceVersion` reads
   `taiwan-mnd-html+japan-joint-staff-homepage-v3`, proving the resilient
   homepage-discovery adapter is the code that ran rather than a
   merged-but-not-deployed PR;
4. the source reports `transportMode: japanese_homepage_candidate_discovery`
   and at least one newly discovered candidate tied to each successful fetch —
   retained rows do not count;
5. the combined cross-Strait publication remains available and explicitly
   source-degraded when a later Japan MOD request fails.

### Bundle 6: seed-bundle-climate

| Setting | Value |
|---|---|
| **Service name** | `seed-bundle-climate` |
| **Start command** | `node scripts/seed-bundle-climate.mjs` |
| **Cron schedule** | `0 */3 * * *` (every 3h) |
| **Watch paths** | `scripts/**`, `shared/**` |
| **Replaces** | 6 services |
| **Net savings** | 5 slots |
| **Members** | Zone Normals (monthly, skips ~359/360), Anomalies (3h, depends on zone-normals), Disasters (6h), Ocean Ice (daily), CO2 Monitoring (3 days), Orbital Catalog (2h, so every 3h tick), Orbital Sites (daily), Orbital Water Extent (daily, dark until Orbital Watch launches), Reservoir Levels (daily) |
| **Note** | Zone-normals runs before anomalies (dependency ordering). Natural Events left the bundle on 2026-11-07: the standalone `seed-natural-events` service (`*/30`) is its sole producer. |

### Bundle 7: seed-bundle-energy-sources

| Setting | Value |
|---|---|
| **Service name** | `seed-bundle-energy-sources` |
| **Start command** | `node scripts/seed-bundle-energy-sources.mjs` |
| **Cron schedule** | `30 7 * * *` (daily 07:30 UTC) |
| **Watch paths** | `scripts/**`, `shared/**` |
| **Replaces** | 6 services |
| **Net savings** | 5 slots |
| **Members** | GIE Gas Storage (daily), Gas Storage Countries (daily), JODI Gas (monthly), JODI Oil (monthly), Oil-Trade-Series (weekly), OWID Energy Mix (monthly), IEA Oil Stocks (monthly) |
| **Required env** | `COMTRADE_API_KEYS` for the weekly Oil-Trade-Series Comtrade mirror lane. Without it, the other oil sources can publish while all mirrors report `unavailable`. |

#### Activate the oil-trade mirror lane

The October 21, 2026 MCP audit found all 24 exporter mirrors unavailable in the
October 19 publication. Deployment `8715f5d0-26f4-4dc5-9ecd-c226cd9ac559`, from
commit `0ec794835060fc2e7b24146683c183963886c385`, logged
`Comtrade mirror unavailable: COMTRADE_API_KEYS not set` for every exporter at
07:33 UTC on October 19. The production service still lacked that variable on
October 21. This failure occurs before a Comtrade request, so these logs do not
establish provider refusal or missing monthly filings.

Configuration changes, deployment, and manual publication require separate
operator authorization. After that authorization, use this procedure.

1. Select project `29419572-0b0d-437f-8e71-4fa68daf514f`, production environment
   `91a05726-0b83-4d44-a33e-6aec94e58780`, and service
   `c989eee4-3336-46b7-b7cd-39700cd56a0f` in Railway.
2. Configure `COMTRADE_API_KEYS` with one or more approved Comtrade API-key values
   for this service. Separate multiple keys with commas. Use the secure variable
   editor. Do not put keys in logs, commands, evidence files, or pull requests.
   Coordinate the provider quota with the other Comtrade workers before activation.
3. Apply the variable change and its deployment only after deployment approval.
   Record the exact deployment ID and source SHA. Confirm that the deployment
   receives the variable by name without printing its value.
4. Use a trusted checkout whose Railway CLI context is linked to the project
   above. Run `node scripts/audit-railway-watch-paths.mjs --environment production`.
   Confirm that the energy bundle no longer reports the
   missing prerequisite. Registry sync reports runtime prerequisites separately
   from configuration drift. Its success alone does not prove source health.
5. Let the daily 07:30 UTC bundle tick run the weekly Oil-Trade-Series section
   when due. The section uses `seed-completion:energy:oil-trade-series` with a
   seven-day interval. A restart does not override that interval. Any earlier
   manual publication needs separate approval. Do not delete completion or
   canonical keys to force a retry.
6. For the first due run, inspect logs for the recorded deployment. Search for
   `Oil-Trade-Series`, `Comtrade mirror unavailable`, and `FATAL`. Distinguish
   missing configuration, HTTP refusal, rate limits, and successful empty data.
   If requests fail, stop manual retries and investigate the reported cause.
7. Read `energy:oil-trade-series:v1` and its seed metadata after publication.
   Confirm a new publication clock, then check the mirror source status and
   `lastObserved` for covered exporters such as SA and AE. Confirm that monthly
   rows contain named buyer observations and the declared kg-to-kb/d conversion.
   A successful empty source remains `not_reported` with null observations.
8. Call `get_oil_trade_series` for SA with `window_months: 3`. Compare its mirror
   observations, provenance, source clock, and unavailable list with the cache.
   Record partial filing coverage and stale observations without turning them
   into zeros. JP is outside this 24-exporter dataset.

The operator who authorizes activation owns the first due weekly publication
and its acceptance record. Keep the incident open if all mirrors remain
unavailable. Overall cache freshness and the health production count do not prove
mirror coverage. The four sources stay separate, and provider failure retains
last-good observations with an unavailable source status.

### Bundle 8: seed-bundle-macro

| Setting | Value |
|---|---|
| **Service name** | `seed-bundle-macro` |
| **Start command** | `node scripts/seed-bundle-macro.mjs` |
| **Cron schedule** | `0 8,9,10 * * *` (daily 08:00, 09:00 and 10:00 UTC) |
| **Watch paths** | `scripts/**`, `shared/**` |
| **Replaces** | 6 services |
| **Net savings** | 5 slots |
| **Members** | BIS Data (12h), CBR Rates (daily), BoC Valet (daily), StatCan WDS (daily), China Macro (36h), China Release Calendar (36h), China Policy Events (6h), BIS Extended (12h), BLS Series (daily), Eurostat (daily), Eurostat House Prices (7d), Eurostat Government Debt (2d), Eurostat Industrial Production (daily), IMF Macro (30d), National Debt (30d), National Debt Treasury anchor (daily; first at 10:00, second at 08:00 and 09:00), FAO FFPI (daily), World Bank External Debt (30d), BIS LBS (7d), FATF Listing (30d), Education Attainment (7d), World CPI IMF (daily), World CPI Eurostat (daily), World CPI JP e-Stat (daily), World CPI AU ABS (daily) |
| **Wall budget** | 550 seconds, with bounded parallel freshness prefetch. The runner defers a section when its timeout plus 10-second kill grace cannot fit, leaving time for the scheduler's bounded acknowledgement before Railway's 600-second limit. Physical Premiums leads 08:00 and 09:00 with the National Debt Treasury anchor second; Education leads Sunday 08:00 with the Treasury anchor second and Physical third. At 10:00, the Treasury anchor leads, then one macro member according to the persistent `bundle:turn:macro` cursor, followed by Physical and the remaining rotated members. The existing scheduler lease prevents overlapping rotation turns; completed failed runs advance the cursor too. Every macro member, including never-seeded food feeds, therefore receives a first admission slot within one rotation, even if earlier members repeatedly time out. Completed members skip through their interval gates. A member whose source failed twice in a row (`GRACEFUL_FAIL` or `PUBLISH_BLOCKED`) gets one attempt per UTC day until it succeeds. The other ticks log `status=BACKOFF` and count it as skipped. A new build does not lift the pause. To retry sooner, delete `bundle:section-failure:macro:<member>`. Crashes and timeouts are never paused. Apply the updated source-controlled cron only during an approved Railway rollout. |

### Bundle 9: seed-bundle-health

| Setting | Value |
|---|---|
| **Service name** | `seed-bundle-health` |
| **Start command** | `node scripts/seed-bundle-health.mjs` |
| **Cron schedule** | `0 */1 * * *` (hourly) |
| **Watch paths** | `scripts/**`, `shared/**` |
| **Replaces** | 4 services plus the China control-plane evaluator |
| **Net savings** | 3 slots |
| **Members** | China Coverage (hourly), Air Quality (hourly), Disease Outbreaks (daily), VPD Tracker (daily), Displacement (daily) |

### Bundle 10: seed-bundle-market-backup

| Setting | Value |
|---|---|
| **Service name** | `seed-bundle-market-backup` |
| **Start command** | `node scripts/seed-bundle-market-backup.mjs` |
| **Cron schedule** | `*/5 * * * *` (every 5 min) |
| **Watch paths** | See `scripts/railway-services.json` (exact runtime closure; run `node scripts/audit-railway-watch-paths.mjs`) |
| **Replaces** | 5 services |
| **Net savings** | 4 slots |
| **Members** | Crypto Quotes (5min), Hyperliquid Flow (5min), Stablecoin Markets (10min), ETF Flows (15min), Market Correlation Series (15min), China Corporate Disclosures (30min), China Stock Connect (60min), Gulf Quotes (10min), Token Panels (30min), Gold ETF Flows (2h), Gold CB Reserves (daily), SEC CIK Map (daily), SEC 8-K Stream (30min) |
| **Required env** | `PROXY_URL` (required independently by Gulf Quotes / ETF Flows and selected for an exchange only when its source-specific setting is absent). Proxy configuration precedence is `SSE_PROXY_URL` → `SZSE_PROXY_URL` → `PROXY_URL` for SSE and `SZSE_PROXY_URL` → `PROXY_URL` for SZSE; the process selects the first non-empty setting rather than attempting each URL sequentially. This is the deployment contract; production provisioning and live fallback acceptance require separate verification. |
| **Note** | Crypto Quotes, Stablecoin Markets, ETF Flows, Gulf Quotes, and Token Panels back up ais-relay inline loops. Hyperliquid Flow, Market Correlation Series, China Corporate Disclosures, China Stock Connect, Gold ETF Flows, Gold CB Reserves, SEC CIK Map, and SEC 8-K Stream are primary in this bundle. China Corporate Disclosures reads official metadata only: SSE uses direct then the selected proxy, while SZSE uses direct then distinct port attempts within the selected proxy. China Stock Connect reads aggregate exchange statistics over direct then the selected proxy only — it stops short of the edge hop, because a seeder fetches upstream data and the web tier serves it from Redis, and borrowing an edge function's egress for acquisition inverts that. It additionally caps every `www.szse.cn` request in a run under one shared 100s wall-clock budget, because its SZSE endpoints are date-keyed and the number of probes depends on how many sessions the exchange has published. Gulf Quotes uses Alpha Vantage (richer than relay's Yahoo-only). |

### Bundle 11: seed-bundle-relay-backup

| Setting | Value |
|---|---|
| **Service name** | `seed-bundle-relay-backup` |
| **Start command** | `node scripts/seed-bundle-relay-backup.mjs` |
| **Cron schedule** | `*/30 * * * *` (every 30 min) |
| **Watch paths** | `scripts/**`, `shared/**` |
| **Replaces** | 4 services |
| **Net savings** | 3 slots |
| **Members** | Climate News (30min), USA Spending (hourly), Global Tenders (daily), UCDP Events (6h), WB Indicators (daily) |
| **Note** | Existing members are backups for ais-relay inline loops/child spawns; Global Tenders is hosted directly in this bundle. Each seed's freshness gate skips when the canonical data is already fresh. |

The World Bank catalogue uses `IP.TMK.RSCT` and `IP.TMK.NRCT` for resident
and nonresident trademark application counts. `IP.TMK.TOTL` is archived and
the standard indicator endpoint rejects it. The two current series keep their
own codes and observation years. They are not aliases for the archived total.
Both snapshots must pass the same coverage check as the other catalogue entries.

### Bundle 12: seed-bundle-yield-curves

| Setting | Value |
|---|---|
| **Service name** | `seed-bundle-yield-curves` |
| **Start command** | `node seed-bundle-yield-curves.mjs` (source root `scripts`) |
| **Cron schedule** | `0 10 * * *` (daily, 10:00 UTC — offset from the 08:00 macro bundle) |
| **Watch paths** | See `scripts/railway-services.json` (exact runtime closure; run `node scripts/audit-railway-watch-paths.mjs`) |
| **Status** | Provisioned 2026-09-23. Service `017af607-5a4c-49d7-b8dc-1c28d06d1835` in production. |
| **Resource limits** | One replica, 1 vCPU, 2 GB RAM; Node heap capped at 1400 MiB. Restart policy `NEVER`. |
| **Initial source** | Reviewed PR #8543 commit `041f66dd06e00b97506bd8f01272d14f76aa215e` on `feat/government-yield-curves`. After merge, clear the commit pin and switch the source branch to `main`. |
| **Replaces** | 0 services (new bundle, #8522) |
| **Net savings** | n/a |
| **Members** | Yield-Curve-JP (daily), Yield-Curve-CA (daily), Yield-Curve-DE (daily), Yield-Curve-GB (daily), Yield-Curve-AU (daily), Yield-Curve-CH (daily), Yield-Curve-NO (daily), Yield-Curve-SE (daily), OECD-LT-Rates (daily) |
| **Required env** | Upstash Redis (shared). No upstream API keys — all nine sources are keyless official publishers. |
| **Note** | Serves GetGovernmentYieldCurve (`/api/economic/v1/get-government-yield-curve`). Split from seed-bundle-macro because that bundle's 570s budget is already saturated by 22 sections. GB refreshes the 39 MB BoE archive on cold start and month rollover to recover missed month-end observations; other daily runs merge the ~370 KB current-month zip into accumulated history. SE paces its four SWEA requests (2s gaps plus Retry-After-honoring backoff) because the API throttles bursts with escalating 429s. Every market publishes per-year shards plus a `:latest` key; the OECD-LT fallback is monthly and covers markets without a daily fitted curve, serving EU members from the ECB IRS dataset (one CSV, published ~41 days after the period start) on top of FRED's OECD MEI history, and the other markets from FRED alone. Each market records the `source` of its latest print; health judges ECB-sourced markets at a 114-day content budget and FRED-sourced ones at 120 days (one skipped OECD release is normal, a second miss is STALE_CONTENT). |

---

### Australian yield fallback

The daily bundle remains the primary AU producer. The `ais-relay` service also
checks `seed-meta:economic:yield-curve-au` every six hours. It runs the same
`seed-yield-curve-au.mjs` only when the publication is at least 24 hours old,
the newest curve is at least ten days old, or either clock is missing or invalid.
Suppression also requires a completion marker that matches the canonical
publication and was written after its freshness metadata. An incomplete run
remains eligible even when both clocks are recent.

This second request path addresses the RBA HTTP 403 responses observed in the
yield bundle on October 1 to 3, 2026. Read-only RBA requests succeeded from the
US-East relay. The upstream rejection policy is unknown; both paths can still
fail. The fallback uses the existing seeder validation, shared economic lock,
canonical payload, latest/year shards, and bundle completion marker. Failed
fetches preserve the previous data and freshness clocks.

The relay image and its registry watch paths must include the AU seeder and its
import graph. After deploying the relay change, verify `[AuYieldFallback]`
execution, matching canonical/latest/year data, a newer seed heartbeat, and
the public AU health verdict. A healthy response after a manual seed is not
proof that this scheduled fallback has run.

## Registry-covered live resilience services

These live Country Resilience services are not slot-saving consolidation
migrations and should not be counted in the 35-slot savings plan above. They
are listed here so their Railway start commands are first-class registry-covered
entries.

### seed-bundle-resilience-recovery

| Setting | Value |
|---|---|
| **Service name** | `seed-bundle-resilience-recovery` |
| **Start command** | `node scripts/seed-bundle-resilience-recovery.mjs` |
| **Cron schedule** | `0 6 5 * *` (monthly on the 5th at 06:00 UTC — staggered off the 1st `seed-comtrade-bilateral-hs4` and 15th `seed-comtrade-bilateral-hs4-ext` so they do not share the 500/day Comtrade quota) |
| **Watch paths** | `scripts/**`, `shared/**` |
| **Purpose** | Dedicated Country Resilience recovery inputs bundle |
| **Members** | Fiscal Space, Reserve Adequacy, External Debt, Import HHI, Fuel Stocks, Re-export Share, Sovereign Wealth |
| **Note** | This is the service referenced by the Import-HHI controls below. It is registry-covered so nixpacks packaging and start-command drift are tested. |

### seed-bundle-resilience-energy-v2

| Setting | Value |
|---|---|
| **Service name** | `seed-bundle-resilience-energy-v2` |
| **Start command** | `node scripts/seed-bundle-resilience-energy-v2.mjs` |
| **Cron schedule** | `0 6 * * *` (daily 06:00 UTC; per-slot interval gates real seeds to 7 days) |
| **Watch paths** | `scripts/**`, `shared/**` |
| **Purpose** | Dedicated Country Resilience energy-v2 input bundle |
| **Members** | Low Carbon Generation, Fossil Electricity Share, Power Losses |
| **Note** | Daily cron avoids the weekly dead window described in `scripts/seed-bundle-resilience-energy-v2.mjs`; the bundle's 7-day section intervals prevent unnecessary World Bank polling. |

---

## Services that STAY unchanged (54 total)

### Infrastructure (4)

| Service | ID | Type |
|---|---|---|
| Postgres | `8a5871b9-5ca9-4551-8343-aef7fa67b8a4` | Database |
| Postgres-azIG | `3ea8ae20-44f4-49bd-a363-76b0adec8dcd` | Database |
| Valkey | `651a4b62-e224-47c2-9f7c-64e35908c44a` | Cache |
| umami | `d7620480-e05a-4c09-b210-05166c3c0e59` | Analytics |

### Long-running services (4)

| Service | ID | Type |
|---|---|---|
| worldmonitor (ais-relay) | `a5f66d97-217f-44a0-a42d-5f3b67752223` | AIS relay + inline seeds |
| notification-relay | `aa37bd8e-c28d-4e9b-9d1e-0961f1b63d97` | Notification dispatch |
| simulation-worker | `67264e35-0b51-457b-984f-4ef20e36a117` | Forecast simulations |
| deep-forecast-worker | `750bc68f-9840-49a3-95eb-7c8bcc060485` | Deep forecast tasks |

### Consumer prices pipeline (3)

| Service | ID | Type |
|---|---|---|
| seed-consumer-prices | `2a369c41-cc5c-486a-a8d7-f0ca552e27a8` | Scraper |
| seed-consumer-prices-publish | `4492a338-cb37-40da-9e98-95a8d67e49c9` | Redis publisher |
| seed-consumer-aggregate | `4fdd1078-7884-48f8-92fc-06b390d0fdc4` | Index calculator |

### Regional energy feeds: seed-bundle-regional-energy (#9842)

The regional grid and fuel feeds run in their own service. The daily
`seed-bundle-energy-sources` cron keeps its 07:30 UTC cadence, and a failing
regional host retries only on this service's ticks.

| Setting | Value |
|---|---|
| **Service name** | `seed-bundle-regional-energy` |
| **Start command** | `node seed-bundle-regional-energy.mjs` (root directory `scripts`) |
| **Cron schedule** | `*/15 * * * *` (every fifteen minutes) |
| **Service ID** | `441a7f0d-b3a7-464a-8328-9638c00c226c` (provisioned 2026-10-31; 2 vCPU, 2 GB; asia-southeast1) |
| **Members** | PGCB, Petrobangla, NISO, Eskom, CAMMESA, GSE, ONS and ANP (#9842); EVN, KOREM, COES, ICCC, FCCC and MEM (#9893); QatarEnergy, ERB, NPA, SONABHY, ZERA, DOE, ANP Timor-Leste, CREG and URSEA (#10051); FuelWatch (#10838); Secretaría de Energía, Argentina (#11154, parked with no section while its host is unreachable); MOEA oil111 (#10113); EMS, NOS BiH and MEPSO (#10051). Each keeps its own interval gate from `scripts/shared/regional-energy-feeds.json`. |
| **Wall-time budget** | `maxBundleMs: 570_000`; each member reserves 120 s plus kill grace |
| **Required variable** | `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` |
| **Heartbeat** | `bundle:heartbeat:regional-energy` |

The scheduler claims `bundle:turn:regional-energy` under a 15-minute lease and
rotates the lead group by four members per completed tick. Four members fit one
tick even when all of them time out, so every member leads within
`ceil(members / 4)` completed ticks. A Redis outage or a held lease defers the
tick without advancing the turn.

Health stays soft for each feed until its first successful publication writes
`seed-activated:energy:regional-<id>`. Creating the service is therefore safe
before the first tick, and no probe turns strict before the cron runs. See
[regional energy feeds](regional-energy-feeds.md) for source contracts and
acceptance checks.

### Standalone seed crons (43, not bundled)

| # | Service | ID | Why not bundled |
|---|---|---|---|
| 1 | digest-notifications | `01d644b8-057f-4040-a50e-500bd684daa8` | Notification dispatch, not a data seed |
| 2 | seed-airport-delays | `444e9cc0-4eb2-4820-b430-3228e6ce9568` | Unique aviation domain |
| 3 | seed-aviation | `a8e49386-64c1-4e1e-9f82-4eb69a55fce3` | Different keys from relay's aviation loop |
| 4 | seed-bigmac | `e8269317-c717-498b-adcf-be693a2bb8d3` | Weekly, web scraping via Exa |
| 5 | seed-chokepoint-exposure | `12e8e87d-1214-4ba3-a813-709f279a5ba9` | Derived from Comtrade flows |
| 6 | seed-conflict-intel | `e4188e09-ae3b-4398-bb24-04f4b4b48b52` | Fast cadence (15min), notifications |
| 7 | seed-cot | `23b2597f-1989-4904-9018-b3722a9e1bc2` | Weekly CFTC data |
| 8 | seed-cyber-threats | `fd27928b-0b9b-45d6-b056-92fa2f5d60a6` | Relay disabled its loop, cron is sole source |
| 9 | seed-earnings-calendar | `cd07f48e-6433-4847-9f7b-1f05d062e619` | Finnhub, different domain |
| 10 | seed-earthquakes | `5a953848-0678-4946-8ea0-b2269914ea12` | Independent seismology |
| 11 | seed-economic-calendar | `555fc987-a043-4f64-bfa3-c827157ec706` | FRED + Eurostat + Fed/ECB scrape |
| 12 | seed-economy | `565a66c1-662d-4a3a-b8e2-83b79d75dbe4` | Already multi-section (11+ keys) |
| 13 | seed-electricity-prices | `1aee77cd-3af9-4640-a78d-e957c322adc0` | ENTSO-E + EIA, large dataset |
| 14 | seed-ember-electricity | `67e01a64-d3cb-4b53-bf7d-cd5d223323b3` | Large CSV download |
| 15 | seed-energy-intelligence | `9c2135c6-d638-4137-955a-8819c4d969f6` | RSS parsing |
| 16 | seed-energy-spine | `a6c1d05f-a639-4470-829d-9337ffbdcbbe` | Composite from other seeds |
| 17 | seed-fear-greed | `fcff514b-7b32-46c2-9413-0a48bcf4968e` | Composite index, unique sources |
| 18 | seed-fire-detections | `1ebe342b-074b-4fb5-b012-c1dbfdef1971` | Feeds thermal-escalation |
| 19 | seed-forecasts | `9bcbf89e-2785-452b-b59f-144b4863bd95` | LLM-heavy, long runtime |
| 20 | seed-fuel-prices | `8d966e58-e01c-42cf-8d28-b85fd5d45460` | EU XLSX download |
| 21 | seed-fx-rates | `5221253d-a22e-4560-a3db-ea4634c2049a` | Shared dependency for other seeds |
| 22 | seed-gdelt-intel | `3472577e-dff4-49f9-bc17-f32c2f366f75` | 15-minute bulk GKG/export materializer |
| 23 | seed-gpsjam | `16949dc7-b908-4740-bfbe-74a213db7c0b` | GPS interference monitoring |
| 24 | seed-grocery-basket | `c8438692-843d-46ae-bee7-8c19e6847fa4` | Web scraping via Exa |
| 25 | seed-hormuz | `e6156007-e917-4139-90bd-71b6333a6d0e` | Power BI scraping |
| 26 | seed-infra | `c615c211-1237-47cc-8d90-e23657437838` | Warm-ping to Vercel |
| 27 | seed-insights | `d1e092bb-6a5b-4225-8043-8ed93ccff268` | LLM-dependent |
| 28 | seed-internet-outages | `5a07e099-14d8-42aa-ad6e-e66631fdd19f` | Cloudflare Radar |
| 29 | seed-iran-events | `5d294bd6-7943-4454-aa9c-eb90bd9d9124` | Iran-focused aggregation |
| 30 | seed-military-flights | `7953a066-0627-4550-b72c-d2aceb33fbd3` | Real-time tracking, live/stale keys |
| 31 | seed-military-maritime | `88768189-f80b-4615-87d1-dbc7803a6a28` | USNI warm-ping |
| 32 | seed-natural-events | `7119c932-05f5-4727-a54f-e4e2de2a907f` | NASA EONET + GDACS + NHC |
| 33 | seed-prediction-markets | `96fabace-d56d-4854-8096-3f5bcfe0d88a` | Polymarket anti-bot measures |
| 34 | seed-radiation-watch | `3b76bb85-637c-43b7-ab90-5dee288f8bca` | EPA + Safecast |
| 35 | seed-regulatory-actions | `249ae8df-5746-4cdb-9978-ec61dce9121f` | Financial regulator RSS |
| 36 | seed-research | `ab850199-4d48-4af8-9681-aafbe2f31b8e` | arXiv + HN + GitHub |
| 37 | seed-sanctions-pressure | `e1686cdf-980f-426d-b5f2-a7757729fe9b` | 120MB+ XML streaming |
| 38 | seed-security-advisories | `8fb9c6b7-0ae9-441b-ae02-0f31baa3aed6` | 24 advisory feeds |
| 39 | seed-supply-chain-trade | `d7cc29f0-691b-40fd-84f2-ce8e8f12b567` | Already multi-section |
| 40 | seed-thermal-escalation | `71d124d5-a4fb-42c3-9c5b-2fb0e5645e5b` | Derived from fire detections |
| 41 | seed-trade-flows | `dd3097f7-df65-4b0e-89ca-86a5fac7d558` | UN Comtrade, 6 reporters |
| 42 | seed-unrest-events | `33c8c2a1-ad66-45ec-ac7e-609d69a59455` | ACLED + materialized GDELT bulk events |
| 43 | seed-webcams | `2bf93afa-1922-4f9c-936d-f5054051b8a5` | Paginated across 8 regions |

**Inventory check:** 4 infra + 4 long-running + 3 consumer + 46 delete + 43 standalone = **100**

---

## Standalone seed crons added after this snapshot

> These data seeds were added **after** the 2026-04-10 inventory above. The rows
> marked **planned** are registry/documentation entries for services that are
> not provisioned in production; they remain excluded from the live audit and
> `--apply` until an explicit lifecycle activation. Four of the planned rows below
> that read **planned — not provisioned** are repository-root
> `nixpacks-root-repo` cron candidates (root directory `.`, start command
> `node scripts/<file>`), so their eventual packaging can include valid imports
> outside `scripts/`. Active rows must instead follow the
> deploy mode and exact `watchPatterns` recorded in `scripts/railway-services.json`.
> These rows are intentionally **not** part of the 100-service inventory count
> above. Those four are registered with deploy mode `nixpacks-root-repo`. The
> fifth, `seed-notam-nms`, imports only `scripts/` files, so it is registered
> `nixpacks-root-scripts` with its exact `watchPatterns`, ready for activation.
> Active rows use their verified live mode.
>
> **Cadence below is inferred from each seed's cache TTL** as a documentation
> aid; confirm the live cron schedule and Service ID against the Railway
> dashboard before relying on it. Rows showing a **bold cron expression with a
> verified date** were read from the Railway API rather than inferred.
>
> To verify one yourself (reads `cronSchedule` for every service in the
> project; the CLI stores the token at `~/.railway/config.json`):

```bash
railway whoami   # confirm you are logged in, then query the API:
node -e "const c=require(require('os').homedir()+'/.railway/config.json');
fetch('https://backboard.railway.com/graphql/v2',{method:'POST',
 headers:{'Content-Type':'application/json',Authorization:'Bearer '+(c.user.token||c.user.accessToken)},
 body:JSON.stringify({query:'query(\$id:String!){project(id:\$id){services{edges{node{name serviceInstances{edges{node{cronSchedule}}}}}}}}',
 variables:{id:'29419572-0b0d-437f-8e71-4fa68daf514f'}})})
 .then(r=>r.json()).then(d=>d.data.project.services.edges.forEach(e=>{
   const cs=e.node.serviceInstances.edges.map(x=>x.node.cronSchedule).filter(Boolean);
   if(cs.length)console.log(e.node.name.padEnd(40),cs.join(','));}))"
```

#### Incident workers in a separate project

The two crons run in the private `world-monitor-incidents` production project. The primary `world-monitor` project reached its service limit. Its registry sync and the query above do not cover these two services. Connect each service to `koala73/worldmonitor` on `main` at the repository root. Set its config path before connecting so Railway uses the worker image instead of the dashboard Dockerfile.

| Service | Start command | Schedule | Setup |
|---|---|---|---|
| seed-public-safety-incidents | `node scripts/seed-public-safety-incidents.mjs` | `10,40 * * * *` UTC | Set the config file to `/railway.seed-public-safety-incidents.json`. Use the same Upstash REST URL and token as the retained EU reports job. Verify the first snapshot before starting dispatch. |
| dispatch-incident-webhooks | `node --import tsx scripts/dispatch-incident-webhooks.mjs` | `*/5 * * * *` UTC | Set the config file to `/railway.dispatch-incident-webhooks.json`. Match the API's INCIDENTS_CURSOR_SECRET and Redis namespace, plus the relay's Convex URL, relay secret and all active notification encryption key versions. |

Keep both workers on the production Upstash REST URL and token. On the dispatcher, set `CONVEX_URL`, `CONVEX_SITE_URL`, `CONVEX_NOTIFICATION_RELAY_SECRET`, and the relay's `ENCRYPTION_KEY_V<n>` values (or `NOTIFICATION_ENCRYPTION_KEY` for legacy v1). Keep `INCIDENTS_CURSOR_SECRET` identical to Vercel production. Rotate copied credentials in both projects.

Verify a scheduled producer run, the Redis snapshot and authenticated France list and change queries. Check source freshness separately with `get-incident-coverage`. A successful dispatcher run with zero subscriptions verifies startup and relay access only. For a failed build, follow the France trial rollback precautions below before restoring the previous successful worker image, then verify the next scheduled execution.

##### US incident pilot

The pilot defaults off. Set `US_INCIDENT_PILOT=1` on `seed-bundle-derived-signals` and
`seed-public-safety-incidents`. After a scheduled ingestion and rebuild, check the USGS
checkpoint, incident IDs and event times. Enable the same flag on the incident API
and any participating webhook dispatcher. Test `countries=US` on list, changes and
coverage and confirm `eu_only=true` excludes US records. Healthy US inputs still
yield partial coverage. Disable readers first for rollback, then both workers.
Retained reports expire within seven days.

USGS covers magnitude 2.5+ earthquakes inside the bundled US land boundary.
Small islands and coastal events can be missed. Events expire after 24 hours.
Only set `US_INCIDENT_CBS_RIGHTS=1` on participating services after confirming
headline redistribution and external model processing rights. The Chicago,
New York, Los Angeles and Miami RSS editions share a single source budget.
Only headlines with explicit supported locations qualify. Coverage is sparse.

To enable paid decisions for these headlines, set `US_INCIDENT_CONSENSUS=1` and
`OPENROUTER_API_KEY` on the incident producer. Check `US consensus` counts,
disagreements and errors separately from France. Each country has its own
48-report limit and concurrent 20-second budget. Clear the US consensus flag
to use rules alone. USGS never goes to models.

###### Nationwide source enrollment

The scheduled worker has 199 local media candidates across 50 states and DC,
plus California emergency management and Delaware State Police. The list in
`scripts/shared/us-local-feeds.js` is separate from the general news catalog.
Listing a host does not itself grant redistribution rights; active rollout is
still gated by `US_INCIDENT_LOCAL_RIGHTS`, and rolled-out providers are counted
in active source attribution via `npm run generate`.

With the US pilot on, set `US_INCIDENT_LOCAL_RIGHTS` to the same comma-separated
exact hostnames on ingestion, producer, API and participating dispatchers.
Use the host in the feed URL, including any `www.` prefix. There is no wildcard.
Verify each publisher's headline retention, redistribution and external model
processing rights before adding it. Remove grants from readers first to revoke.
State agency notices skip model calls. Local news shares the existing US budget.
Keep the paid classifier off during source qualification.

Set `US_INCIDENT_NWS=1` separately on those services for the NWS active severe
and extreme warning snapshot. Only actual, unexpired warnings with one whole
county SAME code qualify. Failed or incomplete snapshots do not carry prior
warnings into the next build. Multi-county and zone alerts are not covered.
This half-hour pipeline cannot replace emergency notifications.

Inspect `usStates` in the retained run summary and the producer's
`[incidents] US local coverage` log. Compare listed hosts, enabled hosts,
successful fetches, explicitly located candidate stories, storage omissions
and resulting local records. An item can repeat on successive runs. A fetch
does not guarantee freshness or a usable report. Check source timestamps and
gaps in coverage separately. A candidate's state disambiguates an explicit
site. Syndicated or out-of-area stories can still be misplaced. Reports
from different local stations join one incident when they name the same city or
county within six hours and their headlines support the same event. Conflicting
sites, event types, victims or ages keep them separate. Two fatal events of one
type in one city can still merge when neither headline states a difference.
Copies that differ only in end punctuation, attribution or day count as one
source. CBS and state agency reports never join a local story. Other paraphrases
can still duplicate an incident. Validate these cases before public rollout.

To refresh the geographic index, download the 2024 national place and county
files from the [Census Gazetteer](https://www.census.gov/geographies/reference-files/time-series/geo/gazetteer-files.2024.html).
Unzip them and run `node scripts/build-us-incident-places.mjs <place.tsv> <counties.tsv>`.
The gzipped index ships with both workers. Census internal points are only
approximate locality markers. County names do not produce precise coordinates.

##### Live France incident decisions

Set `FRANCE_INCIDENT_CONSENSUS=1` only on `seed-public-safety-incidents` with
`OPENROUTER_API_KEY`. This takes precedence over the shadow trial. The worker
sends redacted headlines and permitted excerpts to Jev and Gemini for French
local media with event evidence in France. Official sources always use rules.
Each run allows 48 recent reports (ingested within two hours) and a 20-second
model budget. Disagreement, errors and unprocessed inputs use rules. An agreed
class or exclusion still passes through historical and lifecycle safeguards.

Check the scheduled run's `France consensus` counts and subsequent seed success.
`accepted` and `rejected` count new model agreements. `addedByClassifier` and
`removedByClassifier` compare inclusion with rules across the rebuilt batch,
including reused decisions, before incident grouping and map eligibility.
Verify the published snapshot separately. Only the private reconciliation
snapshot retains decisions keyed by input hash. Clear the flag to restore
rules and drop cached decisions on the next successful rebuild. This cannot
recall notifications already delivered.

##### Optional France incident comparison

On `seed-public-safety-incidents` only, set `OPENROUTER_API_KEY` and an explicit
`FRANCE_JEV_SHADOW_START_UTC` in `YYYY-MM-DDTHH:mm:ssZ` format to start a seven-day trial.
Leave the start blank to disable it. Keep the timestamp fixed across deployments.
Changing it starts a separate trial with a fresh budget. This is independent of the AIS relay.

To add `google/gemini-decision-2` alongside Jev for the remainder of this trial,
copy the exact Jev start value into `FRANCE_GEMINI_SHADOW_FOR_TRIAL_UTC`.
A blank or mismatched value keeps Gemini off. Clear only this second variable to
return to Jev alone. Never move the original start to enable Gemini. Both use
the same OpenRouter credential, sanitized input and categories. Gemini's prompt
explicitly includes newly reported serious violence even if it has ended.

**Worker image rollback.** If the trial was extended, prefer an image that
supports the extension. Before starting an older image, record the original
`FRANCE_JEV_SHADOW_START_UTC` and verify it is blank in the restored worker's
environment. Clearing only the extension setting cannot protect the ledger.
During the first seven days, an older worker below 4,000 reservations can
reset expiry from day 15 to day 8 on its next claim. Restore the exact original
start only on an extension-aware image with the ledger still present. If an
older worker already shortened expiry, a new extended reservation must succeed
before day 8 to restore the deadline. Expired results cannot be recovered.

**Report compatibility.** If Gemini was ever enabled, run the report from a checkout that
supports both models until the trial hash expires, even if you clear the Gemini
setting or roll back the worker. An interruption can leave a Gemini result
without a Jev result. The Jev-only CLI counts that row as a completed Jev
comparison and can report a false disagreement. Rerun affected reports with
the updated CLI while the hash still exists. No replay or migration is needed.

After publication, the worker compares the classifier's inclusion and class with
`typesafe/jev-1.14` via OpenRouter Decisions. Only eligible French-language reports
from French feeds ingested during the trial and in the last two hours qualify.
The input is the title (500 characters maximum) and up to 240 permitted snippet
characters. The worker redacts personal addresses before clipping and hashing
these fields and skips empty inputs or addresses that span both fields.
Before each group of up to four reports, it reloads URL revocations. Revoked
or expired reports and groups with failed or invalid revocation reads consume
reservations without a model call. Revocation cannot recall requests already sent.
This measures feed decisions before geolocation and merging.
It cannot change pins, alerts, or freshness.

Each run considers the newest 500 candidates and reserves up to 48 unseen inputs,
with up to four concurrent requests per model, a four-second timeout per request
and a shared 20-second model budget. Each new reservation permits one paid call
per enabled model. Earlier Jev reservations are never replayed for Gemini.
By default the trial stops at 4,000 reservations or seven days, whichever comes first.
To extend an existing trial, copy its exact start into `FRANCE_SHADOW_EXTEND_FOR_TRIAL_UTC`
before the original ledger expires. The limits become 10,000 total reservations
and 14 days from the original start. The next new reservation extends the ledger
expiry. An empty or expired ledger cannot start in extended mode. Clearing this
setting restores the original reservation limits. The ledger keeps its extended
expiry even if a later run reserves more reports under the original limits.
Failed or interrupted requests consume a
reservation to prevent duplicate charges. The private hash expires 24 hours after
the trial ends. It contains no article text. Each field is the SHA-256 hex digest
of `JSON.stringify([reportId, state])`, where state joins the nonempty input
fields with a newline. A changed input can be evaluated again.

With the same start timestamp and Upstash credentials, run
`node scripts/report-france-jev-shadow.mjs` for agreement counts, errors, pending
reservations, reported USD cost and successful request latency. Add
`--disagreements` for individual hashes and decisions. Pending includes interrupted
runs. Each paired result is saved as it arrives. Top-level `pending` counts
reservations without a Jev result. `gemini.pending` counts Jev results still
waiting for Gemini, excluding historical Jev-only rows. Missing costs and pending
reservations make the reported total incomplete.
Top-level metrics cover Jev across the trial. `gemini` reports its own costs,
errors, latency and agreement with the rules. Sum both reported USD fields for
combined spend. `paired` counts only rows where both models succeeded and
compares them with each other and the rules on that same subset. The worker
adds Gemini's result to the existing private row. The reader includes differences
from either model in `--disagreements`. Review disagreements against independently
labeled reports before judging accuracy.

#### Other standalone crons

| Service | Start command | Inferred cadence | Domain |
|---|---|---|---|
| seed-aaii-sentiment | `node scripts/seed-aaii-sentiment.mjs` | weekly (21d TTL) | AAII bull/bear investor sentiment survey |
| seed-market-quotes | `node scripts/seed-market-quotes.mjs` | **planned — not provisioned** | Equity index / stock bootstrap quotes (Yahoo + Finnhub + Alpha Vantage) |
| seed-commodity-quotes | `node scripts/seed-commodity-quotes.mjs` | ~30 min (30m TTL) | Commodity + extended-gold bootstrap quotes |
| seed-crypto-sectors | `node scripts/seed-crypto-sectors.mjs` | **planned — not provisioned** | CoinGecko crypto sector performance |
| seed-market-breadth | `node scripts/seed-market-breadth.mjs` | daily (30d history window) | S&P 500 breadth (% above 20/50/200-day, computed from the TradingView constituent scan) |
| seed-weather-alerts | `node scripts/seed-weather-alerts.mjs` | **planned — not provisioned** | NWS active weather alerts |
| seed-fx-yoy | `node scripts/seed-fx-yoy.mjs` | daily (25h TTL) | Wide-coverage FX YoY + 24m drawdown (resilience FX-stress inputs) |
| seed-comtrade-bilateral-hs4 | `node scripts/seed-comtrade-bilateral-hs4.mjs` | **`0 6 1 * *` (monthly, verified 2026-07-27)** | UN Comtrade bilateral HS4 trade flows — scheduled consumer of the keyed 500-call daily Comtrade quota, which it shares with seed-comtrade-bilateral-hs4-ext on the 15th |
| seed-comtrade-bilateral-hs4-ext | `node scripts/seed-comtrade-bilateral-hs4-ext.mjs` | **`0 6 15 * *` (monthly, provisioned 2026-11-18, service `0d46fcc7-19ec-484f-ab8e-506510205704`)** | UN Comtrade bilateral HS4 for 16 extended headings (rubber, cocoa, coconut and palm kernel oil, fruit, fish and seafood, processed food, oleochemicals), one request per reporter (~197 calls) into `comtrade:bilateral-hs4-ext:*`; mid-month so it does not share a day of the 500/day quota with the core run |
| seed-hs2-chokepoint-exposure | `node scripts/seed-hs2-chokepoint-exposure.mjs` | periodic (TTL-extended) | HS2 chokepoint trade-exposure (derived) |
| seed-service-statuses | `node scripts/seed-service-statuses.mjs` | **planned — not provisioned** | Service-status warm-ping; primary seeder is the AIS relay loop |
| seed-live-video-resolved | `node seed-live-video-resolved.mjs` | **`0 */6 * * *` (verified 2026-09-24)** (health budget 1080 min) | The video each catalog YouTube channel has live now, for the Live News and Live Webcams players (#8545); scripts-root service `11581ac4-24ea-4cfc-bf17-471e41305364` (Railpack, `rootDirectory` `scripts`), reads channel `/live` pages direct, and through `LIVE_VIDEO_PROXY_URL` or `PROXY_URL` only for a page the direct read could not answer |
| seed-ioda-connectivity | `node seed-ioda-connectivity.mjs` | **`*/30 * * * *` (provisioned 2026-12-12, service `9e2f61e7-7bf9-4f7e-b110-df0635d7913f`)** (health budget 120 min) | IODA reachability band per watchlist country (`infra:ioda-connectivity:v1`), compared with Cloudflare Radar outages in the Internet Disruptions panel and returned by `get_infrastructure_status` (#12367); two batched raw-signal requests per run (the last day of active probing and BGP), plus six a day to refresh the saved 28-day medians in `infra:ioda-baseline:v1` (up to 20 countries each, the most IODA accepts for a 28-day window) |
| seed-media-framing | `node seed-media-framing.mjs` | **`*/30 * * * *` (provisioned 2026-12-06, service `e4e23fc3-528c-4c6a-b8f1-f9751ea9169b`)** (health budget 120 min) | Framing labels (favorable, neutral, critical, hostile) for media perspective headlines (#11384), one `news:media-framing:v1:<ISO2>` key per subject country; at most 60 headline batches per run, with up to three OpenRouter requests per batch including fallbacks |
| seed-no2-activity | `node seed-no2-activity.mjs` | **`20 6 * * *` (provisioned 2026-10-27, service `359e5bd7-4160-41d6-8792-f4aff20a3006`)** (health budget 4320 min) | Global Sentinel-5P TROPOMI tropospheric NO2 activity dataset: 199 regions (167 countries from the repository geometry plus 32 industrial clusters), each with a year-over-year direction against the same window in the prior three years; the China activity nowcast reads the four Chinese clusters as its atmosphere family (#9722). 199 CDSE Statistical API refresh requests per run plus up to 90 backfill chunks (about 6,200 requests and 600 PU a month steady state, 1,700 requests and 2,800 PU one-time backfill); needs `CDSE_CLIENT_ID`/`CDSE_CLIENT_SECRET` |
| seed-imd-cyclone-marine | `node seed-imd-cyclone-marine.mjs` | **`*/15 * * * *` (verified 2026-09-05)** | Official IMD sea-area and coastal marine bulletins from public pages; scripts-root Nixpacks service `5f943d96-5f89-4817-941b-fdc36b71722e` |
| seed-natural-events | `node seed-natural-events.mjs` | **`7,37 * * * *` (offset from `:00`/`:30` to avoid GDACS half-hour boundary congestion; service `7119c932-05f5-4727-a54f-e4e2de2a907f`)** (health budget 120 min) | EONET, GDACS, NHC, HKO and western-Pacific cyclone events. Sole producer of `natural:events:v1` since 2026-11-07; it also ran as a seed-bundle-climate section until then |
| seed-notam-nms | `node seed-notam-nms.mjs` | **planned — not provisioned** (registry cron `*/5 * * * *`, health budget 20 min) | FAA NOTAM Management Service: one daily bulk load per classification, then delta pulls; writes `aviation:notam:airspace:v1` and the closures key `seed-aviation` merges. Needs `NOTAM_KEY`/`NOTAM_SECRET` for the production host; scripts-root Nixpacks once provisioned |

The IMD seeder reads public bulletin pages. It needs no IMD account, API key,
or proxy. See [Configure the IMD Railway seeder](natural-disasters.mdx#configure-the-imd-railway-seeder).

`seed-live-video-resolved` was provisioned on 2026-09-24 after #8596 merged.
Its first deployment (`46c6d048-300c-4d7b-aa6c-6c04488d6cd2`, commit
`952db28`) succeeded at 08:40 UTC. The first publish came from a manual
`railway run --service seed-live-video-resolved` at 08:43:21 UTC, not from a
cron tick: every catalog channel resolved, and the publish set the
durable activation marker that lifts the `liveVideoResolved` health softening.
`UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` and `PROXY_URL` are
Railway reference variables to `seed-fred-rates`; `LIVE_VIDEO_PROXY_URL` is
unset, so the seeder uses `PROXY_URL`. The service is enrolled in
`scripts/railway-native-autodeploy-fleet.json` with `source.checkSuites`
`false`, like the rest of the fleet.

Since 2026-11-21 the seeder reads each page direct first and uses the proxy
only for a page the direct read could not answer. The service runs in
asia-southeast1 with IPv6 egress off. From that region's IPv4 egress, the
resolver read all 28 channels direct. From us-east4 IPv4 it read 24 of them as
`bot-wall`, so the proxy stays configured as the fallback. The `stats:` log
line reports `direct=` (verdicts read direct), `proxy=` (verdicts read through
the proxy) and `proxied=` (channels that needed the proxy).

`seed-comtrade-bilateral-hs4-ext` was provisioned on 2026-11-18 after #10939
merged. Its config copies `seed-comtrade-bilateral-hs4`: Railpack, build
command `echo skip`, `rootDirectory` `scripts`, restart `NEVER`,
asia-southeast1-eqsg3a, 0.5 vCPU and 500 MB, source `main` with
`source.checkSuites` `false`, and the registry's watch patterns. Its cron is
`0 6 15 * *`. `COMTRADE_API_KEYS` and `RAILPACK_NODE_VERSION` are Railway
reference variables to `seed-comtrade-bilateral-hs4`, so both runs use the same
key. `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `PROXY_URL` and
`NODE_OPTIONS` reference the shared variables. A deploy does not run a cron
service, so the first publish comes from the first tick. To publish sooner,
trigger an off-schedule run of the deployed image on Railway:
`npx -y @railway/cli@5.71.0 cron run --project 29419572-0b0d-437f-8e71-4fa68daf514f --environment production --service seed-comtrade-bilateral-hs4-ext --yes`
(pinned: 5.71.0 is the reviewed release that ships the `cron` subcommand, which
older installed CLIs and the automation pin `5.30.1` lack; never float this on
`@latest`, since it runs with your Railway token). Its output lands in the
active deployment's log. The local alternative,
`railway run --project 29419572-0b0d-437f-8e71-4fa68daf514f --environment production --service seed-comtrade-bilateral-hs4-ext -- node scripts/seed-comtrade-bilateral-hs4-ext.mjs`
from the repository root, runs your checkout's code on your machine with the
production service's variables; name the project and environment so a checkout
linked elsewhere cannot publish outside production. `railway run` without a
command runs nothing. Either way a full pass spends about 200 calls (up to its
260-call budget) of the 500-call daily Comtrade quota on the key it shares with
the core run, which spends about 400 on the 1st of each month. Never start an
off-schedule run on the 1st, or on a day the core run was retried: the run that
reaches the quota last is refused and writes partial coverage until its next
tick. An off-schedule run also moves the 24-day freshness gate
(`FRESHNESS_GATE_MS`): a scheduled tick less than 24 days after it skips
without extending the 40-day shard TTLs, so the shards can expire before the
following tick (a run on December 2 skips December 15, expires around January
11 and is not replaced until January 15). The gate measures from the
`fetchedAt` the run writes when it finishes, not from when it starts, so start
an off-schedule run only when the next 15th is at least 25 days away, which
leaves a day for the run itself; a run on 2026-11-18 is 27 days before
December 15 and is safe. If a run lands inside that window, re-run on the next
15th with the gate bypassed:
`FORCE_RESEED=true railway run --project 29419572-0b0d-437f-8e71-4fa68daf514f --environment production --service seed-comtrade-bilateral-hs4-ext -- node scripts/seed-comtrade-bilateral-hs4-ext.mjs`.
A failed run usually arms the same gate: the seeder writes seed-meta with a
fresh `fetchedAt` even when it publishes no country (a zero-country run, or the
error path), so a retry from either command above exits at the gate with
`skipping (set FORCE_RESEED=true to override)` and fetches nothing, and the
activation marker stays unwritten. The seed-meta write is itself best-effort
(a failure is logged as `Failed to write seed-meta`), so a run that loses Redis
partway can leave the old `fetchedAt` in place, and a plain retry then fetches
again. Before any retry, read `fetchedAt` from
`GET seed-meta:comtrade:bilateral-hs4-ext` to see whether the gate will stop it,
and apply the quota rule below either way. To retry within 24 days, prefix the
local command with `FORCE_RESEED=true`.
Every retry on the same UTC day adds to the calls the failed run already made,
whether or not that run ended in HTTP 429. Take the failed run's count from its
log: the `seed_complete` line's `requests` field, or `Request budget reached
(N/260)` when the run stopped at its budget, which is a full pass spent without
any 429. If the run's fetches were refused with HTTP 429 (the breaker logs
`ABORTING after ... consecutive refused fetches`), the day's quota is spent. A
same-day retry needs room for another full pass of up to 260 calls, so wait
until the next UTC day unless the failed run made fewer than 240 calls; an
error-path run logs no `seed_complete` line, so count it as 260. Comtrade
exposes no remaining-quota endpoint, so the log and the date rules above are
the check.
The first publish sets the durable
activation marker `seed-activated:comtrade:bilateral-hs4-ext`, which ends the
health probe's soft state. The marker write is best-effort: a failure is logged
as `Failed to write activation marker` and the run still succeeds. After the
first publish, confirm with `EXISTS seed-activated:comtrade:bilateral-hs4-ext`
(it should return 1). If it is absent, every later run that writes a country
attempts the write again, but that does not guarantee recovery: the next tick
can exit at the freshness gate without running, and the retried write can fail
too, so check the marker again after each run that publishes. To clear the soft
state without waiting, set it once by hand with
`SET seed-activated:comtrade:bilateral-hs4-ext 1` (no TTL), only after
`comtrade:bilateral-hs4-ext:*` keys exist.

`seed-ioda-connectivity` was created on 2026-12-12, once Georgia Tech
Research Corporation granted commercial use and API/MCP redistribution of IODA
data in writing (#12367). Its config copies `seed-media-framing`: Railpack,
build command `echo skip`, `rootDirectory` `scripts`, restart `NEVER`,
asia-southeast1-eqsg3a, 0.5 vCPU and 1 GB, cron `*/30 * * * *` and the
registry's watch patterns. `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`
and `NODE_OPTIONS` reference the shared variables, and `RAILPACK_NODE_VERSION`
references `seed-comtrade-bilateral-hs4`. IODA needs no key or proxy. The
script exists only once #12370 is on `main`, so connect the source (`main`,
`source.checkSuites` `false`) after that merge, then publish with
`npx -y @railway/cli@5.71.0 cron run --project 29419572-0b0d-437f-8e71-4fa68daf514f --environment production --service seed-ioda-connectivity --yes`.
Each successful publish sets `seed-activated:infra:ioda-connectivity`, which
moves the `iodaConnectivity` health check off the on-demand bridge; a marker
write that still fails after a retry fails the run. A `seed_complete` log line
with state `OK` confirms the publish.

`seed-media-framing` was provisioned on 2026-12-06 after #11534 and #11541
merged (#11384). Its config copies the scripts-root seeders: Railpack, build
command `echo skip`, `rootDirectory` `scripts`, restart `NEVER`,
asia-southeast1-eqsg3a, 0.5 vCPU and 1 GB, source `main` with
`source.checkSuites` `false`, and the registry's watch patterns. Its cron is
`*/30 * * * *`. `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`,
`OPENROUTER_API_KEY`, `PROXY_URL` and `NODE_OPTIONS` reference the shared
variables, and `RAILPACK_NODE_VERSION` references `seed-comtrade-bilateral-hs4`.
A run sends at most 60 batches of 25 headlines. Each batch tries the paid
`deepseek/deepseek-v4.1-flash` model first and falls through to the two free
OpenRouter models only when the one before fails, so a run makes at most 180
OpenRouter requests during an outage and about 60 otherwise. A label is
stored per (URL, subject) pair. The 60-batch cap means coverage builds over
several ticks, and some headlines can stay unlabeled for good. Candidate
selection, batch order, relabelling and retention live in `labelFraming` and
`keptLabels` in `scripts/seed-media-framing.mjs`: candidates cover the last
96 hours, and a stored label lasts at most until its headline is 120 hours
old. To publish before the next tick, run the deployed image on Railway:
`npx -y @railway/cli@5.71.0 cron run --project 29419572-0b0d-437f-8e71-4fa68daf514f --environment production --service seed-media-framing --yes`.
Each successful publish sets `seed-activated:news:media-framing`, which moves the
`mediaFraming` health check off the on-demand bridge. A failed marker write
does not fail the run: it logs `[media-framing] activation marker write failed`,
and the next successful publish writes the marker again. Confirm the marker with
`EXISTS seed-activated:news:media-framing`. A `seed_complete` log line with
state `OK` confirms the publish. Then confirm labels with `get_media_perspective`:
groups that have labels show a filled `method`, `model` and `promptVersion`.
Early on, some groups can still be all `unlabeled`, which is expected while
coverage builds.

**Media framing compression rollout.** Leave `MEDIA_FRAMING_COMPRESS_WRITES`
unset by default. Only `1` on `seed-media-framing` enables compressed subject
values. The index, activation marker and seed metadata keep their formats.

1. Deploy readers first. Verify the running revisions and rollback images of
   every seeder and every serving `ListMediaPerspective` instance that shares
   this Redis database. Test both plain and `framingGzipV1` fixtures with
   each revision. Confirm the Railway watch paths include
   `scripts/shared/media-framing-codec.mjs`. Drain old runs and disable any
   old writer before opt-in. An old seeder can pay to classify retained
   headlines again and overwrite labels. An old API silently omits labels.
2. After separate approval, enable writes and observe two natural 30-minute
   cycles. Check both publishes, subject counts and TTLs, retained label
   reuse, classification volume, backlog and bytes. Small or oversized stores
   can stay plain. After the response cache expires, verify a cold API build
   for a large compressed subject against its stored labels. Check counts,
   method, model, prompt version, CPU and latency. Stop on unexpected loss,
   replay, read failures or excessive cold cost.
3. To roll back, unset the flag, drain enabled writers and keep both readers
   deployed. Wait for a complete plain rewrite. Check every subject key,
   including keys outside the latest index, for plain JSON or confirmed expiry.
   A failed batch can leave mixed formats even if the index looks healthy.
   After a partial run, repeat the check after the next successful cycle.
   Recover unreadable values from known good data before retrying. Downgrade
   readers only after no wrapper remains and a cold API read confirms labels.

The bilateral HS4 cron uses `COMTRADE_API_KEYS` and a 480-request hard budget
under the provider's 500-call daily quota (corrected in #7990). The authenticated route requests
one four-year window (`Y-2` through `Y-5`) in each of two HS4 batches and keeps
the newest row per product/partner. The public-preview fallback cannot accept
that period list and tries `Y-2`, then `Y-3`. A 24-day freshness gate prevents
accidental repeat runs; health reports `COVERAGE_PARTIAL` below 110 country
shards and stale after 35 days. Country payloads live for 40 days so a missed
monthly tick becomes visible before last-good data expires.

**Not standalone services (documented here to avoid confusion):**

- `scripts/seed-chokepoint-flows.mjs` — spawned in-process by the AIS relay
  (`ais-relay.cjs`), not deployed as its own cron.
- `scripts/seed-military-maritime-news.mjs` — this is the script behind the
  existing `seed-military-maritime` standalone cron (USNI/NGA warm-ping) listed
  in the inventory above.

---

## Execution Order (recommended)

Start with lowest-risk, highest-savings bundles.

| Order | Bundle | Slots Freed | Risk | Cron Frequency |
|---|---|---|---|---|
| 1 | seed-bundle-ecb-eu | 3 | Low (daily, same API) | Daily |
| 2 | seed-bundle-static-ref | 3 | Low (daily tick, static data) | Daily |
| 3 | seed-bundle-resilience | 1 | Low (6h, annual window) | 6h |
| 4 | seed-bundle-portwatch | 3 | Medium (hourly, 4 members) | Hourly |
| 5 | seed-bundle-climate | 4 | Medium (3h, 5 members) | 3h |
| 6 | seed-bundle-energy-sources | 5 | Medium (daily, 6 members) | Daily |
| 7 | seed-bundle-macro | 5 | Medium (daily, 18 members) | Daily |
| 8 | seed-bundle-health | 3 | Medium (hourly, 5 members) | Hourly |
| 9 | seed-bundle-derived-signals | 1 | Medium (5min bundle; one bounded 3h external member) | 5min |
| 10 | seed-bundle-market-backup | 4 | Low (backup for relay) | 5min |
| 11 | seed-bundle-relay-backup | 3 | Low (backup for relay) | 30min |

**Running total:** 3 + 3 + 1 + 3 + 4 + 5 + 5 + 3 + 1 + 4 + 3 = **35 slots freed**

---

## Verification Checklist (per bundle)

After deploying each bundle and before deleting old services:

- [ ] Bundle service shows "Active" in Railway dashboard
- [ ] First cron fire produced logs (check Railway logs)
- [ ] Logs show expected `[Bundle:X] Starting (N sections)` and `Finished` lines
- [ ] Each member seed shows `Done` or `Skipped` (not all `failed`)
- [ ] `/api/health` shows OK for all member seed-meta keys (not STALE_SEED)
- [ ] Wait at least 2 full cron cycles before deleting old services
- [ ] After deleting old services, verify health still shows OK on next cycle

---

## Env Vars

Each bundle service inherits the same env vars as the individual seeds it replaces. Copy these from any existing seed service in Railway:

- `UPSTASH_REDIS_REST_URL`
- `UPSTASH_REDIS_REST_TOKEN`
- `NODE_OPTIONS=--dns-result-order=ipv4first`
- Plus any API keys used by member seeds (GIE_API_KEY, ICAO_API_KEY, etc.)
- `SAM_GOV_API_KEY` for the Global Tenders SAM.gov adapter. The other initial procurement adapters do not require credentials.

The simplest approach: use Railway's "shared variables" or copy all env vars from the `worldmonitor` (ais-relay) service, which has a superset of all API keys.

---

## Import-HHI Comtrade 429 Runbook

Issue #3979 covers the residual operational failure mode for the Country Resilience Index `importConcentration` dimension: AE/RU/NO/CH can still remain absent from `resilience:recovery:import-hhi:v1` when UN Comtrade rejects the monthly recovery bundle for key budget, pacing, or reporter metadata reasons.

**Decision:** treat this as Comtrade quota/pacing while the seed logs show HTTP 429 or quota-exhausted HTTP 403 responses. Do not change `importConcentration` scoring until the rate-limit path has been addressed and a force-refresh proves that Comtrade is returning non-quota responses for the watched reporters.

### Controls

Set these on the Railway service that runs `node scripts/seed-bundle-resilience-recovery.mjs`:

| Variable | Default | Use when |
|---|---:|---|
| `COMTRADE_API_KEYS` | required | Add keys first when multiple reporters are missing with 429s or quota-exhausted 403s. |
| `IMPORT_HHI_PER_KEY_DELAY_MS` | `1500` | Increase to `10000`-`15000` if logs still show import-HHI 429s. `PER_KEY_DELAY_MS` is accepted as a legacy alias. |
| `IMPORT_HHI_MAX_CONCURRENCY` | key count | Set to `1` if quota failures look IP-level or global, not per-key. |
| `IMPORT_HHI_VERBOSE` | unset | Set to `1` only for a diagnostic force-refresh; logs per-reporter status. |

Reporter cohort splitting is the last resort. Prefer more `COMTRADE_API_KEYS`, then wider per-key delay, then lower concurrency. The import-HHI seeder fetches the watched #3979 reporters first when they are missing, so a replenished force-refresh should recover AE/RU/NO/CH before unrelated registry backfill can consume the hourly provider budget. Aggressive incident pacing such as `IMPORT_HHI_PER_KEY_DELAY_MS=15000` with `IMPORT_HHI_MAX_CONCURRENCY=1` can exceed the 30-minute bundle window; that mode intentionally relies on checkpoint/resume across ticks, not one-pass completion. Cohort splitting should only be used if a single full pass still exhausts the provider budget after the first three controls.

The import-HHI publish gate requires AE/RU/NO/CH as well as the normal country-count floor. If one of those watched reporters is still absent, the seed run fails validation with `emptyDataIsFailure: true`, does not refresh seed-meta, and leaves the bundle eligible to retry instead of stranding a fresh-but-incomplete canonical payload for the full monthly interval.

If a watched reporter is still missing and the seed log says `status=200 rows=0`, stop treating that reporter as a key-budget problem. Inspect Comtrade reporter metadata, data availability, and query-shape filters (`customsCode`, `motCode`, `cmdCode`) before considering any scoring change. The known non-M49 reporter-code exceptions are pinned in `scripts/shared/comtrade-reporter-overrides.json`; as of the #3979 follow-up this includes Norway (`NO=579`) and Switzerland (`CH=757`). Russia (`RU=643`) currently needs the seed-only stale period fallback (`Y-5..Y-8`) because Comtrade returns zero annual import rows for the standard `Y-1..Y-4` window but still exposes 2018 rows.

### Force-Refresh

After deploying a pacing/key-budget change, bypass the 30-day freshness gate:

```bash
IMPORT_HHI_VERBOSE=1 FORCE_RESEED=true node scripts/seed-recovery-import-hhi.mjs
```

Then warm live scores so `importConcentration` reads the refreshed canonical key:

```bash
API_BASE_URL=https://api.worldmonitor.app \
WORLDMONITOR_SEED_REFRESH_KEY=<seed-refresh-key> \
WORLDMONITOR_API_KEY=<read-key> \
node scripts/seed-resilience-scores.mjs
```

`WORLDMONITOR_SEED_REFRESH_KEY` is required: the resilience score seeder uses it
for the seed-only `get-resilience-ranking?refresh=1` recompute path. Keep
`WORLDMONITOR_API_KEY` or `WORLDMONITOR_VALID_KEYS` available too so laggard
per-country score warms can fall back to the normal premium read endpoint. In
Railway, the service environment should already provide the Upstash Redis
credentials; for a local force-run, export `UPSTASH_REDIS_REST_URL` and
`UPSTASH_REDIS_REST_TOKEN` as well.

If the run is fixing missing interval data, the success signal is the
`seed_complete` log for `domain="resilience:scores"` with
`intervalsWritten > 0` and no `status="ERROR"`. A failed interval recovery
sets `status="ERROR"` plus `intervalFailureReason` and includes the diagnostic
counts `intervalMissingScorePayloadCount`, `intervalStaleScorePayloadCount`,
`intervalInvalidScorePayloadCount`, `intervalMalformedScorePayloadCount`,
`intervalFormulaSkipCount`, and `intervalPayloadSkipCount`.

Verify the public audit surfaces after the run:

```bash
curl -fsS https://api.worldmonitor.app/api/resilience/v1/get-runtime-manifest \
  | jq '{formulaTag, rankingCache, constructVersions, intervals}'
curl -fsS https://api.worldmonitor.app/api/health \
  | jq '.checks.resilienceIntervals'
```

Pass condition for interval recovery: runtime manifest reports
`intervals.available=true`, and `/api/health` reports
`resilienceIntervals.status="OK"` with `records > 0`.

### Verification

Verify both Redis and the live score API:

```bash
WORLDMONITOR_API_KEY=<key> node scripts/verify-import-hhi-coverage.mjs
```

Pass condition for AE/RU/NO/CH:

- `resilience:recovery:import-hhi:v1.countries.<ISO2>` is present.
- `seed-meta:resilience:recovery:import-hhi` is fresh.
- Live `GetResilienceScore` has `importConcentration.coverage > 0`.
- Live `importConcentration.imputationClass` is empty.

If the live API key is not available during Redis-only triage, use:

```bash
IMPORT_HHI_VERIFY_REDIS_ONLY=1 node scripts/verify-import-hhi-coverage.mjs
```

Redis-only verification is not sufficient to close #3979; it only confirms that the seeder recovered the canonical payload before score warmup.

## UKMTO incidents

`seed-ukmto-incidents` (service `fa702bee-b70c-44de-9aca-9cea889e89fb`,
provisioned 2026-10-29) runs from `scripts/` with Railpack, start command
`node seed-ukmto-incidents.mjs`, cron `*/30 * * * *`, restart policy `NEVER`, and
`UPSTASH_REDIS_REST_URL`/`UPSTASH_REDIS_REST_TOKEN` referenced from the shared
variables. No source credential or proxy is required.
The collector reads `https://hormuz.data-tracking.net/api/incidents`, a documented
public API that republishes UKMTO reports (CC BY 4.0; UKMTO reports under the Open
Government Licence v3.0). UKMTO's own backend at `sccd.royalnavy.mod.uk` returns a
Cloudflare block to automated clients from every route tested on 2026-10-29,
including UK and US residential proxy exits. The republisher refreshes every
30 minutes and asks clients not to poll faster.

The collector validates the complete response before publishing
`maritime:ukmto-incidents:v1` and `seed-meta:maritime:ukmto-incidents`. A successful
empty response is valid. Invalid rows, HTTP errors and timeouts preserve the
previous snapshot without advancing its retrieval time. Consumers mark it stale
after 75 minutes and hide it after 24 hours.

After the first successful publish, the collector sets the permanent marker
`seed-activated:maritime:ukmto-incidents`. The `ukmtoIncidents` health probe stays
pending before this marker and becomes strict after it. Do not remove the marker
to hide a failed source. UKMTO health remains independent of AIS and NGA.

After a deployment or source change, observe at least three scheduled runs over
at least 60 minutes. Confirm terminal deployment, fresh seed metadata,
`ukmtoIncidents` health, the RPC response and the rendered panel. Search worker
logs for `UKMTO seed failed`, invalid-field errors and non-200 responses. Repeated
failures or a stale retrieval time require investigation of the upstream contract.
Stop the worker if it causes load or repeated access errors at the publisher.
Last-good data must retain its original age during recovery.

## Hormuz monitor

`seed-hormuz-monitor.mjs` runs as a 30-minute member section inside
`seed-bundle-relay-backup` (`*/30 * * * *`), using the shared
`UPSTASH_REDIS_REST_URL`/`UPSTASH_REDIS_REST_TOKEN` variables. No source
credential or proxy is required.

The collector polls the documented CC BY 4.0 JSON endpoints on
`https://hormuz.data-tracking.net` (with direct operator permission) once every
30 minutes: Strait of Hormuz crossings, oil/gas/dry-cargo estimates, Fujairah
bypass loadings, Gulf of Oman STS transfers, and Bab el-Mandeb transits. It
intentionally omits `/api/sanctioned_vessels` (OpenSanctions CC BY-NC 4.0) and
screens vessel names/IMOs against WorldMonitor's own `sanctions:entities:v1`
index instead.

On success it publishes `supply_chain:hormuz_monitor:v1` (24h TTL) and
`seed-meta:supply_chain:hormuz_monitor`, then sets the permanent marker
`seed-activated:supply-chain:hormuz-monitor`. The `hormuzMonitor` health probe
stays pending before that marker and becomes strict (`maxStaleMin: 120`, `maxContentAgeMin: 360`) after it.
Last-good data retains its original timestamp on upstream errors.
