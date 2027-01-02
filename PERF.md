# WorldMonitor API Performance Report (`PERF.md`)

On 2026-12-21 we tested six WorldMonitor Edge RPC routes selected from a 24-hour Axiom sample of 2.4 million requests. The change uses bounded caches and parallel reads. The API contract snapshot covers 76 cases, including browser sessions, two paid accounts, unauthenticated requests and invalid input. All cases passed both sequentially and concurrently before the load test.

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

- The harness bundles five domains separately with esbuild and runs them locally on Node 24. It uses a mock backend with 10 ms of Redis delay and 25 ms of Convex delay. The load test sends no production traffic.
- Each k6 v2.4.0 run schedules 50 requests per second for 15 seconds. The scenario iteration selects the route, URL and account independently of virtual user assignment. Each route receives 125 requests, including nine from each paid account. Paid requests make up 108 of 750 samples (14.4%).
- Counters recorded 31 distinct URLs each for ACLED and UCDP, 30 each for unrest, military bases and news, and two for PizzINT (both values of `include_gdelt`). The workload repeats URLs and measures warm cache behavior. It does not cover the full 30-second cache refresh cycle.

---

## 2. Local results

The table shows the mean of two runs per revision with the same workload and fixtures. The baseline used the API and server code at `a75eb8d68c`. Aggregate p99 ranged from 93.56 to 98.83 ms on the baseline and from 65.05 to 65.79 ms with the changes. These measurements do not establish production latency.

| Endpoint | Before p50 | After p50 | Before p95 | After p95 | Before p99 | After p99 | p99 Change | Errors |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **ALL** | 31.40 ms | **14.81 ms** | 86.25 ms | **41.33 ms** | 96.20 ms | **65.42 ms** | **-32.0%** | 0.0% |
| `list-acled-events` | 32.63 ms | **14.83 ms** | 85.91 ms | **40.95 ms** | 91.92 ms | **57.76 ms** | **-37.2%** | 0.0% |
| `list-ucdp-events` | 31.77 ms | **14.72 ms** | 80.52 ms | **40.26 ms** | 88.65 ms | **41.46 ms** | **-53.2%** | 0.0% |
| `list-unrest-events` | 28.35 ms | **14.70 ms** | 79.40 ms | **41.05 ms** | 83.97 ms | **60.87 ms** | **-27.5%** | 0.0% |
| `list-military-bases` | 41.60 ms | **15.43 ms** | 94.93 ms | **44.14 ms** | 138.70 ms | **81.04 ms** | **-41.6%** | 0.0% |
| `get-pizzint-status` | 27.15 ms | **14.39 ms** | 84.18 ms | **40.34 ms** | 89.46 ms | **57.63 ms** | **-35.6%** | 0.0% |
| `list-source-items` | 14.29 ms | **15.09 ms** | 85.07 ms | **41.48 ms** | 90.39 ms | **59.19 ms** | **-34.5%** | 0.0% |
| `user-api-key` | 83.49 ms | **40.33 ms** | 98.93 ms | **66.37 ms** | 139.13 ms | **89.63 ms** | **-35.6%** | 0.0% |

Redis HTTP calls fell from 2,275 to 1,205 per run. Commands fell from 2,738 to 1,471 and response data fell from 330.3 to 3.4 MiB. All four runs completed without dropped iterations or HTTP errors. Median news latency increased by 0.80 ms even as its p99 improved.

---

## 3. Changes included in the measurement

- A routing hint lets the gateway read the current API key and entitlement together while the validation guard runs. A denial returns immediately even when the optional read is pending.
- Only ACLED, UCDP, unrest and news can start while rate checks run. Military viewport writes and PizzINT source selection wait for admission. Burst checks still precede daily reservations.
  Added 2026-12-27, not part of the measurement above: the USNI fleet report, theater posture and natural events also start while rate checks run. Each reads one to three small Redis keys and calls nothing else. Internal displacement (120 KB per read) and commodity quotes (58 KB) wait: they read Redis on every call, so each over-limit call that arrives before the denial is known would download that much.
- Conflict and unrest handlers reuse indexed snapshots for up to 30 seconds. The military handler scopes metadata by dataset version, caps local viewport storage and combines the shared viewport lookup with geographic searches. Failed searches and incomplete metadata reads bypass viewport caching.
- PizzINT checks source deadlines before reusing a 15-second local result. RSS feed-only reads can reuse decoded rows for 15 seconds. Paired feed and country reads bypass this cache. Failed batches prevent shared caching of partial news responses.

## 4. Reverted experiments

These earlier experiments used a different request sequence. Their timings are historical and excluded from the current comparison.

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
| **2** | **Single atomic Redis Lua script combining `checkBurst` + `reserveDailyMeter`** (only increments daily counter if sliding-window burst admits). | **One Redis round trip per call** (about 224 ms from Singapore, 92 ms from Frankfurt). Corrected 2026-12-27: this row used to promise `~900ms → ~350ms`, but the two checks are two of five sequential trips while `API_RATE_LIMIT_ENFORCE` is off. Shadow mode already saves one trip by starting the global fallback alongside the account check. | One lost request would lose both checks, and a retry could bill twice. Replaces `@upstash/ratelimit`'s built-in `slidingWindow` Lua script on the API-key path and updates test mocks in `gateway-enterprise-account.test.ts` & `gateway-api-rate-limit.test.ts`. |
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

## 7. CI regression gate

The [workflow](.github/workflows/api-perf-gate.yml) runs `npm run perf:gate` on every pull request and every push to main. It has no path filter, because the bundles it builds take files from `api/`, `server/`, `shared/`, `src/` and `scripts/`. It checks the contract snapshot twice, then checks the workload, HTTP errors, dropped iterations, Redis request count and per-route p95 against [the budgets](perf/latency-budgets.json) while continuing to report p99 in the summary table. Local runs and CI use the same limits. Each p95 limit includes headroom and stays below the corresponding baseline. The Redis ceiling allows 1,220 HTTP calls per run.
