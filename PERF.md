# WorldMonitor API Performance Report (`PERF.md`)

**Date:** 2026-12-21  
**Target:** WorldMonitor Edge RPC API (`server/gateway.ts`, `api/*/v1/[rpc].ts`, `server/worldmonitor/*`)  
**Hot endpoints:** Auto-discovered from 24h production Axiom telemetry (`wm_api_usage`, 2.4M Edge requests/day)  
**Pre-approved scope:** Redis / isolate / CDN caching with bounded staleness on public reads; zero response-contract changes  
**Contract lock:** 76 cases across all 6 hot endpoints × diverse query paths × Browser session (`wms_`) × User A (`wm_`) × User B (`wm_`) × Unauthenticated × Invalid key × Bad input / JMESPath / 405 (`perf/contract-lock.snapshot.json`, recorded once, never re-recorded — 76/76 passing sequentially and concurrently under load)

---

## 1. Production Telemetry & Load-Test Methodology

### Hot Endpoint Discovery (Axiom `wm_api_usage`, 24h production snapshot)

| Endpoint | 24h Reqs | Prod p50 | Prod p95 | Prod p99 | Key Bottlenecks Observed in Telemetry |
|---|---:|---:|---:|---:|---|
| `/api/news/v1/list-source-items` | 249,168 | 132ms (user_key 478ms) | 204ms | 303ms (user_key 1,189ms) | #1 volume; `rss:feed:v11:*` = 12 GB/day Redis egress + per-request `gunzipSync` + CRC32 + `JSON.parse` |
| `/api/intelligence/v1/get-pizzint-status` | 114,986 | 143ms (user_key 901ms) | 200ms | 221ms (user_key 1,286ms) | #2 volume; not in rate-limit overlap; 3 parallel HTTP GETs per req (~148 KB); `user_api_key` +758ms p50 |
| `/api/conflict/v1/list-acled-events` | 34,149 | 348ms | 919ms | 1,189ms (user_key 3,073ms) | 8.7 GB/day Redis egress (`conflict:acled:v1:all:0:0` ~1.5 MB/req); not in overlap; global PoPs → `iad1` Redis |
| `/api/unrest/v1/list-unrest-events` | 17,276 | 200ms (user_key 1,567ms) | 656ms | 1,506ms (user_key 2,839ms) | 1.6 GB/day Redis egress; re-validates 18 fields + sorts every row on every request; not in overlap |
| `/api/military/v1/list-military-bases` | 11,705 | 768ms | 1,876ms | 2,285ms | Slow p50 (too much work): 6 sequential Redis waves on cold bbox, 3 waves on warm bbox; `HMGET` p99 = 18.3 MB |
| `/api/conflict/v1/list-ucdp-events` | 6,495 | 507ms (user_key 1,802ms) | 1,506ms | 3,752ms (user_key 4,222ms) | 8.6 GB/day Redis egress (`conflict:ucdp-events:v1` ~1.6 MB/req); 1.15 MB response; not in overlap |

### Local Production-Build Benchmark Harness (`perf/`)

- **Production build:** `esbuild` minified ESM bundles (`perf/build-api.mjs`) of the 5 hot domain Edge functions (`api/{conflict,unrest,military,intelligence,news}/v1/[rpc].ts`) — matching Vercel's per-domain bundle isolation.
- **Load generator:** `k6 v2.4.0` using **`constant-arrival-rate`** at **50 req/s for 15s** (750 requests/run) cycling across **30+ distinct paths per endpoint** (countries, bboxes, zooms, source subsets, `include_gdelt` modes) + **14.3% `wm_` user API key traffic** across 2 distinct paid accounts (`USER_A_KEY`, `USER_B_KEY`), so URL caching cannot cheat by repetition.
- **Mock backend:** Deterministic local Upstash Redis REST + Convex internal API server (`perf/mock-backend.mjs`) loaded with production-scale fixtures (~1.23 MB ACLED, ~1.06 MB UCDP, ~311 KB Unrest, 2,400 Military Bases geo+meta, ~148 KB PizzINT+Tension Evidence, 30 gzipped catalog RSS feeds) and fixed datacenter RTT (`10ms` Redis HTTP, `25ms` Convex HTTP, matching `iad1` production baseline). **Zero traffic touches production.**
- **Baseline noise floor** (two consecutive unmodified runs, `baseline-1` vs `baseline-2`): `ALL` p99 gap = **0.66ms (0.7%)**; per-endpoint p99 gap = **0.8%–3.7%**.

---

## 2. Before vs. After (2-Run Average, 50 req/s Fixed Arrival Rate)

| Endpoint | Before p50 | After p50 | Before p95 | After p95 | Before p99 | After p99 | p99 Change | Errors |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **ALL** | 29.34 ms | **13.65 ms** | 82.66 ms | **38.05 ms** | 93.37 ms | **50.49 ms** | **-45.9%** | 0.0% |
| `list-acled-events` | 30.50 ms | **13.67 ms** | 79.88 ms | **37.88 ms** | 85.06 ms | **55.42 ms** | **-34.8%** | 0.0% |
| `list-ucdp-events` | 30.04 ms | **13.67 ms** | 81.13 ms | **38.41 ms** | 87.83 ms | **40.61 ms** | **-53.8%** | 0.0% |
| `list-unrest-events` | 26.91 ms | **13.57 ms** | 77.22 ms | **37.97 ms** | 81.65 ms | **46.81 ms** | **-42.7%** | 0.0% |
| `list-military-bases` | 38.33 ms | **14.00 ms** | 92.58 ms | **37.87 ms** | 128.78 ms | **44.40 ms** | **-65.5%** | 0.0% |
| `get-pizzint-status` | 25.68 ms | **13.38 ms** | 75.80 ms | **37.36 ms** | 82.43 ms | **42.78 ms** | **-48.1%** | 0.0% |
| `list-source-items` | 14.10 ms | **13.94 ms** | 75.86 ms | **38.82 ms** | 83.59 ms | **40.74 ms** | **-51.3%** | 0.0% |
| `user-api-key` (all routes) | 78.41 ms | **37.46 ms** | 94.09 ms | **60.90 ms** | 128.97 ms | **68.13 ms** | **-47.2%** | 0.0% |

**Backend load per 15s (750 requests):**

- **Redis HTTP calls:** `2,265` → **`1,199`** (**-47.1%**)
- **Redis commands:** `2,726` → **`1,467`** (**-46.2%**)
- **Redis egress transferred:** `331.0 MB` → **`3.4 MB`** (**-99.0%**)

Every session endpoint now runs at the **1.0× Redis RTT floor (~13.6ms p50)** and every warm `user-api-key` endpoint runs at the **3.0× Redis RTT floor (~37.5ms p50)** — 1 RTT for live shared-Redis auth + entitlement pipeline overlapped with `pre-auth-validation`, plus 2 RTTs for sequential `checkBurst` → `reserveDailyMeter` overlapped with the route handler — with **zero cross-isolate revocation or permission-removal delay**.

---

## 3. Kept Fixes (Predicted vs. Actual)

| # | Fix | Files Changed | Predicted Gain | Actual Gain |
|---|---|---|---|---|
| **1** | **Live shared-Redis key + entitlement pipeline overlapped with `pre-auth-validation`** via a non-authoritative `keyHash → userId` routing hint (never trusted for auth; unknown/rotating keys skip speculation with 0 Redis calls; every request reads live shared Redis `user-api-key:<hash>` + `entitlements:<env>:<userId>` so revocations and permission removals take effect immediately across all isolates). Collapses Waves 1+2+3 (3 sequential Redis RTTs) into 1 parallel RTT. | `server/_shared/user-api-key.ts`, `server/_shared/entitlement-check.ts`, `server/gateway.ts` | `user-api-key` p50 -45–50%, p99 -30–45% with 0ms stale-revocation window | `user-api-key` p50 **78.4 → 37.5ms (-52.2%)**, p99 **129.0 → 68.1ms (-47.2%)** combined with Fix #4; **0ms** cross-isolate revocation & permission-removal window |
| **2** | **Isolate L1 cache for `military:bases:active` version (10s TTL — 3× under the 30s cleanup grace — with live active-version retry on empty views) + size-bounded bbox result LRU (30s, max 128 slots, max 500 entries/slot, max 8,000 total entries).** Eliminates 1–2 sequential Redis RTTs while capping worst-case isolate heap. | `server/worldmonitor/military/v1/list-military-bases.ts` | `list-military-bases` p50 -62%, p99 -20–32%; `ALL` p99 -12–20% | `list-military-bases` p50 **37.4 → 14.0ms (-62.6%)**, p99 **128.8 → 44.4ms (-65.5%)** combined with Fixes #6 & #8 |
| **4** | **Overlap both `checkRateLimit` (session) and `checkBurst → reserveDailyMeter` (enforced `wm_` user keys) with verified pure-Redis-read GET handlers (`GLOBAL_RATE_LIMIT_OVERLAP_PATHS`).** Discards handler on 429; preserves exact `checkBurst`-before-`reserveDailyMeter` ordering so burst 429s never touch daily counters. | `server/gateway.ts` | `ALL` p99 -25%, p50 -42%; per-endpoint p99 -18% to -45% | `ALL` p99 **77.6 → 55.2ms (-28.9%)**, p95 **46.3 → 33.9ms (-26.8%)**, p50 **27.8 → 15.6ms (-44.1%)**; `user-api-key` p99 **-16.3%** |
| **5** | **30s isolate L1 cache + pre-indexed `Map<iso2, Event[]>` (and pre-sorted unrest list) for large Railway-seeded conflict/unrest snapshots (`acled`, `ucdp`, `unrest`).** Eliminates multi-MB Redis downloads, `JSON.parse`, 2,800× country normalization, 18-field row validation, and O(N log N) sorting per request. | `server/worldmonitor/conflict/v1/list-acled-events.ts`, `server/worldmonitor/conflict/v1/list-ucdp-events.ts`, `server/worldmonitor/unrest/v1/list-unrest-events.ts` | `redisMB` -92%; `acled`/`ucdp` p99 -11–39% | `redisMB` **328.6 → 13.2 MB (-96.0%)**; `list-acled-events` p99 **-16.8%**; `list-ucdp-events` p99 **-18.8%**; `list-military-bases` p99 **-19.9%** from eliminated GC/event-loop pauses |
| **6** | **Non-blocking `ctx.waitUntil` Redis cache writeback + version-isolated `baseMetaL1ByVersion` (max 2 versions, 5,000 entries/version) for `HMGET` deltas in `list-military-bases`.** Removes synchronous `SET` RTT from response path and prevents concurrent old-version reads from leaking into new versions. | `server/worldmonitor/military/v1/list-military-bases.ts` | `ALL` p99 -23–37%; `list-military-bases` p95 -30–45% | `ALL` p99 **57.0 → 40.7ms (-28.6%)**; `list-military-bases` p95 **51.6 → 38.3ms (-25.9%)** |
| **8** | **Pipeline `GET <bboxCacheKey>` + `GEOSEARCH` into a single Redis round-trip in `list-military-bases`.** Eliminates an entire sequential RTT on every cold bbox miss. | `server/worldmonitor/military/v1/list-military-bases.ts` | `list-military-bases` p95 -24–32%, p99 -24–38% | `list-military-bases` p95 **38.3 → 28.0ms (-26.9%)**, p99 **68.1 → 37.9ms (-44.3%)** |
| **9** | **15s freshness-deadline-checked isolate L1 cache (preserving `X-No-Cache` & per-key 503 isolation on cold misses) + `KNOWN_PAIR_IDS` Set in `get-pizzint-status`, plus 15s bounded L1 cache for decoded RSS feed entries in `readFeedBatch` (with paired `parsedAt` consistency refresh for `rss:feed:*` + `rss:feed-country:*` reads).** | `server/worldmonitor/intelligence/v1/get-pizzint-status.ts`, `server/worldmonitor/news/v1/_rss-cache.ts` | `redisHttpCalls` -36%; `redisMB` -84%; `ALL` p99 -6–14% | `ALL` p99 **40.6 → 32.2ms (-20.8%)**; `get-pizzint-status` p99 **-19.0%**; `redisMB` **12.3 → 3.4 MB (-72.4%)** |

---

## 4. What Failed (Reverted Experiments)

1. **Fix #3a — `Promise.all([checkBurst, reserveDailyMeter])` with `meter.rollback()` on burst 429 (`server/gateway.ts`):**
   - **Why it failed:** Caught by `server/__tests__/gateway-enterprise-account.test.ts` ("burst over the contract rate → 429 per_minute"). Running `INCR` + `DECR` in parallel with a burst denial leaves the Redis daily counter at `0` instead of untouched `undefined`, and wastes 2 Redis write commands on every burst-429 flood request. **Reverted.**
2. **Fix #3b — Expanding `GLOBAL_RATE_LIMIT_OVERLAP_PATHS` for session `checkRateLimit` alone (without `user-api-key` overlap):**
   - **Why it failed the keep gate:** Slashed `ALL` p50 by **-41.6%** (`27.8 → 16.3ms`), but `ALL` p99 did not improve (`77.6 → 80.4ms`) because `user-api-key` requests still ran sequentially and dominated p99 on every endpoint. **Reverted**, then superseded by Fix #4 (overlapping both limiters), which dropped `ALL` p99 by **-28.9%**.
3. **Fix #7 — 7× `body.includes(...)` pre-filter before `JSON.parse()` in `server/_shared/cache-contract.ts` (+ HMAC `CryptoKey` cache in `api/_session.js`):**
   - **Why it failed:** Micro-benchmark on the 1.14 MB ACLED JSON body proved 7 separate `String.prototype.includes()` scans took **2.001ms** vs. **1.329ms** for a single-pass V8 C++ `JSON.parse()`! Under k6 load, `ALL` p99 regressed `40.66 → 49.87ms`. **Reverted.**

---

## 5. Ranked Structural Changes Waiting for Your Approval

None of these were applied without approval (they change deployment topology, infrastructure billing, rate-limit Redis scripts, or freshness/timeout contracts):

| Rank | Structural Change | Expected Prod p99 Gain | Trade-offs / Decision Needed |
|---:|---|---|---|
| **1** | **Pin Redis-backed Edge functions to `regions: ['iad1']` (colocated with Upstash `us-east-1`), OR enable Upstash Global Read Replicas (`eu-central-1`, `ap-southeast-1`)** — currently 37/40 domain functions run globally (e.g. `conflict/list-acled-events` is **24ms p50 / 106ms p99 in `iad1`** vs. **883ms p50 / 2,572ms p99 in `sin1`** and **384ms p50 in `fra1`**); even the 3 pinned domains include `lhr1`/`fra1`/`sfo1`. | **-60% to -85%** prod p99 on non-US traffic (e.g., `list-acled-events` 1,189ms → ~180ms; `list-unrest-events` 1,506ms → ~200ms) | Single-region `iad1` trades 1 edge hop for eliminating N cross-ocean Redis RTTs (always a net win when N ≥ 2); Upstash Global Read Replicas keep compute local but add Upstash replica billing + eventual replication lag on rate-limit counters. |
| **2** | **Single atomic Redis Lua script combining `checkBurst` + `reserveDailyMeter`** (only increments daily counter if sliding-window burst admits). | **-40% to -50%** on `user-api-key` p50/p95/p99 (cuts warm `user-api-key` floor from 2× RTT → 1× RTT: `25ms → ~13ms` local, `~900ms → ~350ms` in EU/APAC) | Replaces `@upstash/ratelimit`'s built-in `slidingWindow` Lua script on the API-key path and updates test mocks in `gateway-enterprise-account.test.ts` & `gateway-api-rate-limit.test.ts`. |
| **3** | **Migrate heavy CPU/JSON endpoints (`list-feed-digest`, `track-aircraft`, `list-ucdp-events`) from legacy Edge Runtime to Vercel Fluid Compute (Node.js 24)** with shared warm memory & bytecode caching. | **-40% to -70%** on `list-feed-digest` p99 (prod 7,356ms, CPU-throttled on concurrent rebuilds) and `track-aircraft` (prod 4,481ms) | Changes `export const config = { runtime: 'edge' }` to Fluid Compute Node runtime; requires verifying bundle & cold-start behavior. |
| **4** | **Precompute per-country Redis keys (or Railway-side regional shards) for `acled`, `ucdp`, `unrest`** (`conflict:acled:v1:cc:<ISO2>`) alongside the global seed. | **-30% to -50%** on cold-isolate filtered reads + **>80% lower Upstash egress** on cold starts | Adds Railway seeder write fan-out + extra Redis keys (~40 per dataset) and health/seed-meta coordination. |
| **5** | **Relax `no-store` to bounded CDN caching (`s-maxage=30–60s, stale-while-revalidate=60s`) on public reads of `get-country-signal-observations` (102k req/day) and `get-pizzint-status?include_gdelt=true` (115k req/day).** | **-70% to -90%** on anonymous repeat traffic | Relaxes strict `no-store` freshness contract (requires updating `tests/pizzint-poll-freshness.test.mts` and `RPC_CACHE_TIER` assertions). |
| **6** | **Tighter upstream timeout + hedged Wikidata SPARQL fallback / Railway pre-seeding for `get-country-facts`** (prod p99 = **11,355ms**, worst in entire API due to 12s Wikidata budget + retry). | **-75% to -95%** on `get-country-facts` p99 (11.3s → <300ms) | Requires pre-seeding 250 ISO2 country facts via a weekly Railway job (data changes rarely — capital, population, head of state) or lowering `WIKIDATA_BUDGET_MS` timeout/retry policy. |
| **7** | **Enable Cloudflare HTTP/3 (QUIC) + TLS 1.3 0-RTT session resumption on `api.worldmonitor.app`** for repeat API clients. | **-15% to -30%** connection-setup tail latency for remote API clients | Cloudflare zone setting; verify idempotency of GET-only 0-RTT replay policy. |

---

## 6. Recommended API Design Changes (Not Made — Would Change Responses)

These would deliver another step-function reduction in payload bytes, CPU serialization, and client round-trips, but were intentionally **not** made because they change response shapes or defaults:

1. **Smaller default pages + cursor pagination on `list-ucdp-events` (1.15 MB default) and `list-acled-events` (1.16 MB unfiltered):** Default to `page_size=200` with cursor pagination instead of returning all 2,400–2,800 events in one >1 MB JSON document. Eliminates >85% of serialization, transfer, and ETag hashing time on default map loads.
2. **Compact / field-selected map-pin projection (`?fields=id,location,severity,occurredAt` or dedicated map-layer DTO):** Dashboard map layers only need coordinates, severity/type, and ID; transferring full prose `notes` / `sourceOriginal` / `summary` strings for 2,800 pins accounts for >65% of response bytes. (Note: `?jmespath=` exists at the gateway today, but still serializes and buffers the full 1.15 MB body before projecting — pushing field selection into the handler avoids serializing unused fields altogether.)
3. **Batch / expand endpoint for dashboard country briefs (`get-country-signal-observations`):** Clients currently fan out up to 10 separate RPCs per country (one per `family`, 102k req/day). Accepting `families[]` in one request (or returning an expanded country bundle) cuts HTTP requests, auth checks, and rate-limit Redis calls by 8–10×.
4. **NDJSON / chunked streaming for large event exports (`list-ucdp-events`, `list-acled-events`, `track-aircraft`):** Allows TTFB <20ms and eliminates buffering 1–2 MB `ArrayBuffer`s in Edge isolate memory for `ETag` hashing.

---

## 7. CI Regression Gate

- **Scripts:** `npm run perf:contract-lock` (76-case snapshot verifier) and `npm run perf:gate` (`perf/check-perf-gate.mjs`: production esbuild + sequential & concurrent contract lock + k6 fixed-arrival-rate load test vs. `perf/p99-budgets.json`).
- **Workflow:** [`.github/workflows/api-perf-gate.yml`](.github/workflows/api-perf-gate.yml) runs on PRs and pushes to `main` touching `api/`, `server/`, `shared/`, `scripts/shared/rss-feed-codec.mjs`, or `perf/`, failing the build if any contract-lock case drifts or any hot endpoint's p99 regresses past its budget.
