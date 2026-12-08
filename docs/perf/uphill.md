# Uphill scoreboard (pilot, 2026-12-04)

[Uphill](https://github.com/wevm/uphill) scores each perf number against a target and ranks
the fixes worth the most points. It sits on top of the existing gates and replaces none of
them: `bundle:check`, the request-budget e2e specs and the styleLayout gate still decide
pass/fail. Config, targets and scripts live in `.agents/uphill/`; target reasons are the
comments in `uphill.yaml`.

## Run it

```sh
# Score every category and list the top opportunities. Reports go to .uphill/ (gitignored).
npx uphill@0.0.14

# One category: footprint, edge, startup, field (CrUX), synthetic (DebugBear), rum (DebugBear RUM), data-health or ci.
npx uphill@0.0.14 footprint
npx uphill@0.0.14 edge
npx uphill@0.0.14 startup
npx uphill@0.0.14 data-health
npx uphill@0.0.14 ci

# Footprint of this branch against main's committed baselines. Fetch first.
git fetch origin && npx uphill@0.0.14 --compare origin/main footprint

# Accept the current values as the baseline. Commit the rewritten uphill.baseline.yaml.
npx uphill@0.0.14 --update
```

Pin the version. Uphill is pre-1.0 and its config format may change between releases.

## What each category measures

| Category | Source | Notes |
| --- | --- | --- |
| `footprint` | `scripts/bundle-budgets.mjs` over a fresh `npm run build:pro` + `VITE_VARIANT=full vite build` | Startup JS and the deferred App graph, raw and gzip, plus tripwires for each startup chunk, heaviest post-boot lazy chunks (`heavy-chunk`), `/pro` and the embed loader. |
| `edge` | `scripts/check-edge-function-bundles.mjs` + `esbuild --minify` over all tracked Vercel Edge API functions | Max raw/gzip and p90 Edge bundle bytes across tracked `api/` routes (surfaces functions approaching Vercel's 4 MB Edge ceiling, such as `api/mcp`). Local, deterministic, zero credentials. |
| `startup` | Headless Chromium Playwright probe against built `dist/dashboard.html` on `desktop` (`1440×900`) and `mobile` (`390×844`) with stubbed `/api/*` | Actual JS bytes (raw & gzip) downloaded during default boot (including post-boot lazy chunks fired on load), eager `/api/*` request count, DOM node count, CLS, and zero-error `boot-health`. Local, deterministic, zero credentials — closes the 24 h DebugBear / 28-day CrUX lag. |
| `field` | CrUX API, p75 over the trailing 28 days, `phone:` and `desktop:` | LCP, INP, CLS and TTFB for `/dashboard`, `/` and `/pro`. |
| `synthetic` | DebugBear's latest daily lab test of each monitored page, `mobile:` and `desktop:` | LCP, TBT, CLS and script transfer bytes per page and region, `first-data` for `/dashboard`, plus a `coverage` check that fails when a page's latest test is over 48 h old or lacks one of those values. Mobile is throttled to 4x CPU and 1.6 Mbps, so it shows main-thread cost that fast field devices hide. |
| `rum` | DebugBear RUM `metric4`, p75 over the trailing 7 days, `phone:` and `desktop:` | `first-data` for `/dashboard` from sampled real visitors, plus a `coverage` check that fails under 50 samples per device. |
| `data-health` | Public `/api/health?compact=1` snapshot (overrideable via `WM_HEALTH_URL`) | Production cache freshness (`fresh-pct`), warning/critical counts (`unhealthy-keys`), `crit-zero`, `stale-content-zero`, and snapshot freshness `coverage`. Zero credentials. |
| `ci` | Last 20 completed `Test` workflow runs on `main` via `gh api` | Median (`test-p50`) and `test-p90` wall-clock workflow duration plus `main-pass-pct` and `coverage`. Requires authenticated `gh`. |

## The dashboard north star: `first-data`

`first-data` is the time until the first real data is on screen: the World Brief painted
into the boot skeleton, or a first-screen panel (AI Insights, a news panel, Markets)
showing fetched content. Loading, empty, error and locked states don't count, and
neither does a panel outside the viewport. `src/bootstrap/first-data-mark.ts` records it
once per page as the `wm:first-data` user-timing mark, which DebugBear lab tests report
as `mark.wm:first-data`, and as RUM `metric4` with the winning panel in `tag5`. A page
that was hidden before the data painted records nothing.

LCP is a poor proxy on `/dashboard`: skeleton copy often wins LCP before any data
arrives, and a later, larger panel can replace an early real one. Judge payload and
startup changes on `first-data` and keep lab LCP and TBT as the Lighthouse guardrail.
Until the mark first ships, both categories write `skip` for it and the `/dashboard`
coverage checks fail.

## Caveats

- **footprint refuses to build when an untracked env file exists** (`.env`, `.env.local`,
  `.env.production` or `.env.production.local`, at the root or in `pro-test/`; the committed
  `pro-test/.env.production` is part of CI's build). Both Vite
  configs load them, and `VITE_*` values change what ships
  ([env-clean builds](../solutions/workflow-issues/vite-bundle-budget-seed-requires-env-clean-build.md)).
  Run it from a worktree without linked env files. `--compare` also measures the current
  checkout, so it needs the same.
- **field needs `GOOGLE_API_KEY`.** It loads it through `loadEnvFile()`, so in an unlinked
  worktree set `WM_SEED_ENV_FILE` to an env file that has it.
- **`field`, `synthetic`, `rum`, `data-health`, and `ci` measure production or CI history, not the checkout.** `--compare` shows the same values on both sides and `uphill blame` cannot attribute them. A fix shows in `synthetic` after the next daily test and takes up to 28 days to show fully in `field`.
- **`startup` reuses an existing `dist/dashboard.html` when present** (or runs an env-clean `VITE_VARIANT=full` build if missing), executes one pass per viewport in headless Chromium (which exercises the SVG map rather than WebGL with stubbed `/api/*`), and serves as a fast deterministic lab proxy for script-load, DOM-size, and boot-error regressions rather than a substitute for real-user CrUX/DebugBear CLS. Run `footprint` first or rebuild `dist/` after editing `src/` before running `startup`.
- **`synthetic` and `rum` need `DEBUGBEAR_API_KEY`**, loaded the same way as `GOOGLE_API_KEY`.
- **`ci` needs an authenticated `gh` CLI** (`gh auth status`). `edge`, `startup`, and `data-health` need no secrets.
- **footprint builds without `SENTRY_AUTH_TOKEN` and `WM_EMIT_SOURCEMAPS`**, as CI does. With
  the token set, the Sentry plugin uploads source maps and adds about 350 bytes to every chunk
  ([local Sentry uploads](../solutions/workflow-issues/local-builds-upload-sentry-source-maps.md)).
  The script's build then matches `bundle:check` byte for byte.
- **`--compare` reads size changes against the baselines the other revision committed**, not a
  fresh build of it. A revision without `uphill.baseline.yaml` reports "No changes", so compare
  with `origin/main` after a fetch: a local `main` that predates the scoreboard passes silently.
- **Field sources disagree.** DebugBear RUM for `/dashboard` (2026-11-06 to 2026-12-04) read
  mobile LCP 884 ms and INP 248 ms; CrUX PHONE read 1211 ms and 404 ms. CrUX counts only
  Chrome users with usage statistics on and pools a different population, so the scoreboard
  uses it as the single source for Core Web Vitals rather than mixing the two. `rum` reads
  only `first-data`, which CrUX cannot measure.

## Validate a change

1. Before the change, run `npx uphill@0.0.14` from an env-clean worktree and note the
   scores and the top opportunities.
2. For a bundle change, run `npx uphill@0.0.14 --compare origin/main footprint` on the branch
   after `git fetch origin`. The "Against origin/main" section lists each size that moved. Startup
   chunks (`initial-chunk`) and the heaviest post-boot lazy chunks (`heavy-chunk`) are recorded one
   by one; the App graph, `/pro` and the embed show as totals.
3. After it deploys, re-run `synthetic` the day after the next DebugBear test, and `field`
   over the following weeks.
4. Accept the new values with `--update` and commit `uphill.baseline.yaml` with the change.

## Not measured yet

- **Bootstrap payload bytes:** `scripts/_bootstrap-payload-budget.mjs` holds a frozen
  2026-08-21 capture, so no commit can move it.
- **styleLayout share:** the Playwright harness behind `perf-style-layout-budget.yml` is too
  host-noisy for a per-run score; it stays a share gate.
