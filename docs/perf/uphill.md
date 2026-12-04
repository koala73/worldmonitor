# Uphill scoreboard (pilot, 2026-12-04)

[Uphill](https://github.com/wevm/uphill) scores each perf number against a target and ranks
the fixes worth the most points. It sits on top of the existing gates and replaces none of
them: `bundle:check`, the request-budget e2e specs and the styleLayout gate still decide
pass/fail. Config, targets and scripts live in `.agents/uphill/`; target reasons are the
comments in `uphill.yaml`.

## Run it

```sh
# Score both categories and list the top opportunities. Reports go to .uphill/ (gitignored).
npx uphill@0.0.14

# One category: footprint (bundle bytes, ~40 s build) or field (CrUX, a few seconds).
npx uphill@0.0.14 footprint

# Footprint of this branch against main's committed baselines (once this config is on main).
npx uphill@0.0.14 --compare main footprint

# Accept the current values as the baseline. Commit the rewritten uphill.baseline.yaml.
npx uphill@0.0.14 --update
```

Pin the version. Uphill is pre-1.0 and its config format may change between releases.

## What each category measures

| Category | Source | Notes |
| --- | --- | --- |
| `footprint` | `scripts/bundle-budgets.mjs` over a fresh `npm run build:pro` + `VITE_VARIANT=full vite build` | Startup JS and the deferred App graph, raw and gzip, plus tripwires for each startup chunk, `/pro` and the embed loader. |
| `field` | CrUX API, p75 over the trailing 28 days, `phone:` and `desktop:` | LCP, INP, CLS and TTFB for `/dashboard`, `/` and `/pro`. |

## Caveats

- **footprint refuses to build when `.env` or `.env.local` exists.** `vite.config.ts` loads
  them from the working directory, and `VITE_*` values change what ships
  ([env-clean builds](../solutions/workflow-issues/vite-bundle-budget-seed-requires-env-clean-build.md)).
  Run it from a worktree without linked env files, or use `--compare`, whose checkouts have none.
- **field needs `GOOGLE_API_KEY`.** It loads it through `loadEnvFile()`, so in an unlinked
  worktree set `WM_SEED_ENV_FILE` to an env file that has it.
- **field is production, not the checkout.** `--compare` shows the same values on both sides
  and `uphill blame` cannot attribute them. A fix takes up to 28 days to show fully.
- **footprint builds without `SENTRY_AUTH_TOKEN` and `WM_EMIT_SOURCEMAPS`**, as CI does. With
  the token set, the Sentry plugin uploads source maps and adds about 350 bytes to every chunk
  ([local Sentry uploads](../solutions/workflow-issues/local-builds-upload-sentry-source-maps.md)).
  The script's build then matches `bundle:check` byte for byte.
- **`--compare` reads size changes against the baselines the other revision committed**, not a
  fresh build of it.
- **Field sources disagree.** DebugBear RUM for `/dashboard` (2026-11-06 to 2026-12-04) read
  mobile LCP 884 ms and INP 248 ms; CrUX PHONE read 1211 ms and 404 ms. CrUX counts only
  Chrome users with usage statistics on and pools a different population, so the scoreboard
  uses it as the single source rather than mixing the two.

## Not measured yet

- **Bootstrap payload bytes:** `scripts/_bootstrap-payload-budget.mjs` holds a frozen
  2026-08-21 capture, so no commit can move it.
- **styleLayout share:** the Playwright harness behind `perf-style-layout-budget.yml` is too
  host-noisy for a per-run score; it stays a share gate.
- **DebugBear lab and RUM:** the `DEBUGBEAR_API_KEY` in `.env.local` is rejected by the REST
  API ("API key not found"). A valid key would add lab LCP and TBT per monitored page.
