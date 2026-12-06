---
title: "A STALE_CONTENT alarm blamed on a stale upstream index was the publisher's weekly batch; date first sight from the seeder's own logs before sizing the budget"
date: 2026-12-06
category: design-patterns
module: regional-energy-feeds
problem_type: best_practice
component: seeder
severity: medium
applies_when: "Health reports STALE_CONTENT for a feed with no vintage API, and the suspected cause is the seeder or its network path rather than the publisher"
tags: [content-freshness, seed-meta, regional-energy, evn, cadence, railway-logs, diagnosis]
---

# A STALE_CONTENT alarm blamed on a stale upstream index was the publisher's weekly batch; date first sight from the seeder's own logs before sizing the budget

## Context

`regionalEnergyEvn` (Vietnam's EVN daily power bulletin) reported
STALE_CONTENT on 6 Dec 2026 (#11969). The first fix (#11976) assumed Railway's
egress saw a stale or cached copy of EVN's news index and added discovery
logging. The 15:47Z production run disproved that: it logged
`[evn] Discovered bulletin` for post 510559 (the 5 Dec bulletin) and health
returned OK a minute later. The seeder was working; the bulletin had not
existed until shortly before that run.

## Guidance

Find out when each item first became visible before blaming the fetch path or
sizing a budget. When the publisher offers no vintage API (unlike FRED's
ALFRED, see [monthly series budget](monthly-series-budget-per-publisher-cadence-not-flat.md)),
the seeder's own logs are the vintage record.

- Every `seed_complete` line carries `newestItemAt`. Pull the service's Railway
  logs across several weeks and keep the first run at which each new
  `newestItemAt` appears. That run time is first sight, bounded by one seed
  interval.
- For each transition, peak content age = first sight of the next item minus
  the previous item's period. Plot the peaks by weekday. EVN's peaks were
  80.8-87.8 h, every one at the Sunday transition (first sight 8, 15 and 29
  Nov and 6 Dec 2026 at 12:31Z, 14:47Z, 08:48Z and 15:47Z), past the 72 h
  budget.
- Date the upstream's posts independently of its displayed timestamps. EVN's
  post IDs are sequential site-wide, so the Friday and Saturday bulletins
  carrying consecutive IDs proves they were created together, and the
  neighbouring posts' IDs bracket when. EVN shows a fixed "11:00 (GMT+7)" on
  every bulletin, so the displayed time says nothing about publication.

The fix is the budget, sized from the measured peak plus one seed interval and
rounded to a calendar boundary the reader can check: 96 h, Thursday 00:00Z to
Monday 00:00Z. It lives in both `scripts/shared/regional-energy-feeds.json`
(`maxContentAgeMin`) and `api/health.js` `SEED_META`; the parity test fails if
they drift (PR #11998).

## Verification

`tests/regional-energy-feeds.test.mjs` replays the latest Sunday first sight
through `assessContentAge` with the configured budget: fresh at 15:47Z and one
seed interval later, stale on a Monday with no Sunday batch. Reverting either
copy of the budget to 4320 fails a test.
