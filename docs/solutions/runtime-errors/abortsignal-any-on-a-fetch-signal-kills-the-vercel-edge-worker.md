---
title: "AbortSignal.any on a fetch signal kills the Vercel edge worker, and Vercel keeps routing to the dead worker"
date: 2026-12-13
category: runtime-errors
module: server/_shared/redis.ts, api/_abort-signal.js
problem_type: runtime_error
component: service_object
symptoms:
  - "Vercel logs `Error: socket hang up`, then `connect ECONNREFUSED 127.0.0.1:<port>` on every later request to that function instance"
  - "HTTP 500 across unrelated edge RPC namespaces at the same instant (news, military, natural events), Sentry WORLDMONITOR-1DB, 1KA, 1KB"
  - "`[REDIS-TIMEOUT]` lines just before a death while Upstash service time stays under 2 ms"
  - "No crash log, metrics error code `general`, the instance does not recover"
root_cause: wrong_api
resolution_type: code_fix
severity: critical
related_components:
  - testing_framework
tags: [vercel, edge-runtime, abortsignal-any, abort-signal, econnrefused, socket-hang-up, redis, upstash, list-feed-digest, worker-death]
---

# AbortSignal.any on a fetch signal kills the Vercel edge worker

## Problem

From 2026-12-12 12:35Z, edge RPCs returned 500 with `connect ECONNREFUSED 127.0.0.1:<port>`. #11715 had added `AbortSignal.any([batchTimeout, callerSignal])` to the batch read in `server/_shared/redis.ts`. #12422 added a second call in `buildRedisFetchSignal`, which runs on every feed read and write, and deaths became more frequent. Turning the digest prefetch off (#12427) did not help. Rolling production back to the commit before #11715 stopped the deaths.

## Root cause

A `runtime: 'edge'` function runs in a worker process behind a Node front process. A `fetch` whose `signal` came from `AbortSignal.any([...])` makes that worker process exit after some number of calls. The front process then answers `socket hang up` for the request in flight and `ECONNREFUSED` for every later one. All edge functions of a deployment share the worker, so every edge route fails together.

What `AbortSignal.any` does inside Vercel's sandbox is not known. Filling the JS heap (about 1.4 GB) produces the same signature, but heap growth was not shown to be the path here.

## Evidence (private previews, one condition per deployment)

| Condition | Result |
|---|---|
| 6,000 fetches, `AbortSignal.timeout` only | worker alive |
| 6,000 fetches, hand-linked controller with listeners | worker alive |
| Same fetches, `AbortSignal.any([AbortSignal.timeout(5000), longLived])`, two deployments | both dead in round 3, about 1,700 calls |
| Exact #11715 commit, production cache reads | dead on build 2, second sample dead on build 8 |
| Exact #11715 commit, its one call hand-linked | 40 of 40 builds |
| `main` with both calls hand-linked, every feed cache forced to miss | 4 of 4 builds |
| Same deployment, `AbortSignal.any` switched back on | dead in 9 s |

## Fix

`api/_abort-signal.js` exports `linkAbortSignals(signals)`, which returns `{ signal, release }`, and `anyAbortSignal(signals)` for call sites with no settle point. Both use an `AbortController` with `abort` listeners on each source and pass the first source's `reason` through, so a timeout still reads as `TimeoutError`. `server/_shared/redis.ts` carries a local copy because it ships in Railway images whose COPY and watch lists pin every import. The helper lives in `api/` because the desktop app ships that folder whole, while it copies only named files from `shared/`. Each Redis call releases its listeners in `finally`, after the body is read.

`tests/no-abortsignal-any.test.mjs` follows every relative import from `server/` and `api/` and fails on any `AbortSignal.any(` it reaches. A folder scan was not enough: `server/` loads `src/services/orbital/archive-result.ts`, which still had the call.

## Wrong turns worth knowing

- A build with every feed cache forced to miss killed a worker in 8 s, and I blamed live RSS parsing. That build died because cold feeds take the Redis write path that used `AbortSignal.any`. With hand-linked signals all 1,008 feeds parse live in one worker. A treatment that changes two things proves neither.
- `[REDIS-TIMEOUT]` lines before a death are the dying worker failing to read replies, not a slow Redis.
- Console logs are dropped when a worker dies, so the last log line is not where it died.

## How to reproduce a suspected worker killer

Deploy a throwaway edge function that runs one condition in rounds, with a control that differs in one thing, and use a fresh deployment per condition. A killed worker stays dead for that deployment, and other edge functions in it die with it. The edge sandbox has no `process.memoryUsage`, `process.on` or `require`, so exit hooks and heap readings are not available there.
