# Usage telemetry (Axiom)

Operator + developer guide to the gateway's per-request usage telemetry pipeline.
Implements the requirements in `docs/brainstorms/2026-04-24-axiom-api-observability-requirements.md`.

---

## What it is

Every inbound API request that hits `createDomainGateway()` emits one structured
event to Axiom describing **who** called **what**, **how it was authenticated**,
**what it cost**, and **how it was served**. Deep fetch helpers
(`fetchJson`, `cachedFetchJsonWithMeta`) emit a second event type per upstream
call so customer × provider attribution is reconstructible.

It is **observability only** — never on the request-critical path. The whole
sink runs inside `ctx.waitUntil(...)` with a 1.5s timeout, no retries, and a
circuit breaker that trips on 5% failure ratio over a 5-minute window.

## What you get out of it

Two event types in dataset `wm_api_usage`:

### `request` (one per inbound request)

| Field              | Example                                   | Notes                                        |
|--------------------|-------------------------------------------|----------------------------------------------|
| `event_type`       | `"request"`                               |                                              |
| `request_id`       | `"req_xxx"`                               | from `x-request-id` or generated             |
| `route`            | `/api/market/v1/analyze-stock`            |                                              |
| `domain`           | `"market"`                                | strips leading `vN` for `/api/v2/<svc>/…`    |
| `method`, `status` | `"GET"`, `200`                            |                                              |
| `duration_ms`      | `412`                                     | wall-clock at the gateway                    |
| `req_bytes`, `res_bytes` |                                     | `res_bytes` is null when Content-Length is absent (chunked/SSE); never coerce missing → 0 (#8403) |
| `rpc_method`, `tool_name` | `"tools/call"`, `"get_market_data"` | MCP only (#8403). Served JSON-RPC methods only (`_unregistered` otherwise) + registry-bounded tool; null on REST and on MCP rows that never parsed a body |
| `requested_tool`   | `"get_vessel_track"`, `"<invalid>"`       | MCP only (#9431). The tool a caller asked for that the server does not serve: a `tools/call` whose name is not callable (`tool_name` stays null) or a `describe_tool` that answered `unknown_tool` (`tool_name` is `describe_tool`). Trimmed and lowercased; a name outside `[a-z0-9_.-]{1,64}`, or a non-string, lands in the single `<invalid>` bucket. Written only when `auth_kind` is not `anon`: anonymous calls are almost all scanners that fail auth, and keeping them out bounds the dimension's cardinality (#8403). Only the name is recorded, never arguments. Null everywhere else |
| `mcp_protocol_version` | `"2025-06-18"`, `"2026-07-28"`, `"other"` | MCP only. The `MCP-Protocol-Version` header the client sent, recorded on every `/mcp` row that passes the Origin check, whether it was served or refused. A value outside the published revisions (listed in `api/mcp/usage.ts`) lands in the single `other` bucket, so a client-chosen string cannot grow the dimension (#8403). Null when the header is absent and on REST. Pair it with `reason == "unsupported_protocol_version"` to see which revisions clients ask for that `/mcp` does not serve |
| `mcp_era` | `"modern"`, `"legacy"` | MCP only. `modern` when `/mcp` handled the request on the MCP 2026-07-28 per-request path (`MCP_PROTOCOL_2026_07_28=on` and a `_meta` protocolVersion envelope), rejections included; `legacy` otherwise, including enveloped requests while the flag is off (their demand still shows in `mcp_protocol_version`). Null on REST. Modern rejections carry their own `reason`: `header_mismatch` (`-32020`), `invalid_request_meta` (`-32602` for a malformed per-request `_meta`) and `unsupported_protocol_version` (`-32022`); a removed or unknown method's 404 `-32601` is `unknown_route`, and a `subscriptions/listen` refused for its Accept or params is `malformed_request`. Request header values are never recorded |
| `mcp_client_name` | `"Manufact Cloud"`, `"other"` | MCP only. The `clientInfo.name` the request declared: the 2026-07-28 per-request `_meta` form, or `params.clientInfo` on `initialize`. The name is client-asserted, so it identifies a caller for debugging (which client a policy such as the view domain keys on) and proves nothing. A name outside `[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}` lands in the single `other` bucket. Written only when `auth_kind` is not `anon`, the same cardinality bound as `requested_tool` (#8403). A 2025 session client names itself only on `initialize`, so its later rows carry null. Null on REST and when the request names no client |
| `tool_error_kind`, `tool_result_bytes`, `tool_jmespath` | `"server_error"`, `1420`, `false` | MCP only (#9431). Outcome of the tool that ran, copied from the same call's `mcp.toolcall` log line: `error_kind` (`client_4xx` \| `source_unavailable` \| `server_error`, null on success), `bytes_pre_jmespath` (payload size before any projection; `-1` when it could not be measured, `0` on a failed call) and `jmespath_used`. A data-bearing template `resources/read` also runs a tool, so its row carries these fields with `rpc_method` `resources/read` and `tool_name` null. All three are null when no tool ran (refused, unknown tool, any other method) and on REST |
| `account_id`, `overage` | `"jx7…"`, `true` | Enterprise contract accounts only. `account_id` is the account whose pooled daily allowance the request was counted on (REST: a member's `wm_…` key; MCP: a member's `tools/call`). `overage` is `true` when that count was past the contract allowance, so the request bills as overage, and `false` inside it. Both are null for everyone else, and `overage` is null when the request could not be counted (meter unavailable) or its count was released (rejected) |
| `customer_id`      | Clerk user ID, org ID, enterprise slug, or static `widget` label | `null` only for anon                |
| `principal_id`     | user ID or **hash** of API/widget key     | never the raw secret                         |
| `auth_kind`        | `clerk_jwt` \| `user_api_key` \| `enterprise_api_key` \| `widget_key` \| `mcp_oauth` \| `anon` | MCP OAuth bearer (`api/mcp`) is distinct from dashboard `clerk_jwt` |
| `tier`             | `0` free / `1` pro / `2` api / `3` enterprise | `0` if unknown                          |
| `cache_tier`       | `fast` \| `medium` \| `slow` \| `slow-browser` \| `static` \| `daily` \| `no-store` | only on 200/304 |
| `ip`                 | `"203.0.113.7"`                         | Cloudflare client IP only when the edge-proof header is valid; otherwise Vercel's peer IP. IP-scoped endpoint budgets reject unproven `cf-connecting-ip` with 403 (`X-RateLimit-Mode: edge-proof`) rather than sharing a PoP bucket — see `scripts/cloudflare-edge-proof-rule.mjs` for the Transform Rule expression (#8402). |
| `country`            | `"US"`                                  | Cloudflare client country only when edge transit is proven; otherwise Vercel connection country |
| `ip_city`, `ip_region` | `"Johannesburg"`, `"WC"`            | Vercel connection/edge geography, not verified client location |
| `execution_region`   | `"iad1"`                                | Vercel entry region from `x-vercel-id`       |
| `function_region`    | `"iad1"`                                | Vercel function region from `VERCEL_REGION`  |
| `execution_plane`  | `"vercel-edge"`                           |                                              |
| `origin_kind`      | `api-key` \| `oauth` \| `browser-same-origin` \| `browser-cross-origin` \| `mcp` \| `null` | Gateway rows use `deriveOriginKind()` from request headers. Direct MCP emission (`emitMcpRequestEvent` / mcp-proxy) sets `mcp` explicitly — not via `deriveOriginKind()`. `internal-cron` exists in the type for upstream/future use |
| `ua_hash`          | SHA-256 of the UA                         | hashed so PII doesn't land in Axiom          |
| `sentry_trace_id`  | `"abc123…"`                               | join key into Sentry                         |
| `reason`           | `ok` \| `origin_403` \| `rate_limit_429` \| `rate_limit_429_endpoint` \| `rate_limit_429_global` \| `rate_limit_429_direct_llm` \| `rate_limit_degraded` \| `preflight` \| `auth_401` \| `auth_403` \| `tier_403` \| `hmac_secret_unconfigured` \| `internal_mcp_no_user` \| `internal_mcp_malformed_sig` \| `internal_mcp_bad_nonce` \| `internal_mcp_ts_window` \| `internal_mcp_bad_request` \| `internal_mcp_sig_mismatch` \| `internal_mcp_replay` | Scoped 429 reasons identify the rejecting limiter directly; `auth_*` distinguishes auth-rejection paths from genuine successes when filtering on `status` alone is ambiguous. `hmac_secret_unconfigured` is the 500 CONFIGURATION path when `MCP_INTERNAL_HMAC_SECRET` is unset on a signed internal-MCP request — a deploy/config incident, not caller authentication failure. The `internal_mcp_*` reasons split a signed-request rejection by which check failed: the caller still receives one indistinguishable 401 (telling a forge probe which piece failed is the oracle that path must not be), so this field is the only place the modes are separable — query it when a signed MCP call is failing and you need to tell clock skew from a real mismatch from a spent nonce. `internal_mcp_bad_nonce` means the nonce header is missing or invalid; `internal_mcp_replay` means a valid signed nonce was already used |

### `upstream` (one per outbound fetch from a request handler)

| Field                | Example                  |
|----------------------|--------------------------|
| `request_id`         | links back to the parent |
| `provider`, `host`   | `"yahoo-finance"`, `"query1.finance.yahoo.com"` |
| `operation`          | logical op name set by the helper |
| `status`, `duration_ms`, `request_bytes`, `response_bytes` | |
| `cache_status`       | `miss` \| `fresh` \| `stale-while-revalidate` \| `neg-sentinel` |
| `customer_id`, `route`, `tier` | inherited from the inbound request via AsyncLocalStorage |

## What it answers

A non-exhaustive list — copy-paste APL queries are in the **Analysis** section below.

- Per-customer request volume, p50/p95 latency, error rate
- Per-route premium-vs-free traffic mix
- CDN cache-tier distribution per route (calibrate `RPC_CACHE_TIER`)
- Top-of-funnel for noisy abusers (`auth_kind=anon` × `country` × `route`)
- Upstream provider cost per customer (`upstream` join `request` on `request_id`)
- Bearer-vs-API-key vs anon ratio per premium route
- Region heatmaps (`function_region` × `route`)

---

## Architecture

```
                ┌─────────────────────────────────────────────────────┐
                │                  Vercel Edge handler                │
                │                                                     │
   request ──►  │  createDomainGateway()                              │
                │    auth resolution → usage:UsageIdentityInput       │
                │    runWithUsageScope({ ctx, customerId, route, … }) │
                │      └─ user handler ── fetchJson / cachedFetch... ─┼─► upstream
                │                          (reads scope, emits        │      API
                │                           upstream event)           │
                │    emitRequest(...) at every return point ──────────┼────►  Axiom
                │      └─ ctx.waitUntil(emitUsageEvents(...))         │   wm_api_usage
                └─────────────────────────────────────────────────────┘
```

Code map:

| Concern                                | File                                       |
|----------------------------------------|--------------------------------------------|
| Gateway emit points + identity accumulator | `server/gateway.ts`                    |
| Identity resolver (pure)               | `server/_shared/usage-identity.ts`         |
| Event shapes, builders, Axiom sink, breaker, ALS scope | `server/_shared/usage.ts`  |
| Upstream-event emission from fetch helpers | `server/_shared/cached-fetch.ts`, `server/_shared/fetch-json.ts` |

Key invariants:

1. **Builders accept allowlisted primitives only** — they never accept
   `Request`, `Response`, or untyped objects, so future field additions can't
   leak by structural impossibility.
2. **`emitRequest()` fires at every gateway return path** — origin block,
   OPTIONS, 401/403/404/405, rate-limit 429, ETag 304, success 200, error 500.
   Adding a new return path requires adding the emit, or telemetry coverage
   silently regresses.
3. **`principal_id` is a hash for secret-bearing auth** (API key, widget key)
   so raw secrets never land in Axiom.
4. **Telemetry failure must not affect API availability or latency** — sink is
   fire-and-forget with timeout + breaker; any error path drops the event with
   a 1%-sampled `console.warn`.

---

## Configuration

Two env vars control the pipeline. Both are independent of every other system.

| Var                | Required for | Behavior when missing                     |
|--------------------|--------------|-------------------------------------------|
| `USAGE_TELEMETRY`  | Emission     | Set to `1` to enable. Anything else → emission is a no-op (zero network calls, zero allocations of the event payload). |
| `AXIOM_API_TOKEN`  | Delivery     | Events build but `sendToAxiom` short-circuits to a 1%-sampled `[usage-telemetry] drop { reason: 'no-token' }` warning. |

Vercel project setup:

1. Axiom → create dataset **`wm_api_usage`** (the constant in
   `server/_shared/usage.ts:18`; rename if you want a different name).
2. Axiom → Settings → API Tokens → create an **Ingest** token scoped to that
   dataset. Copy the `xaat-…` value.
3. Vercel → Project → Settings → Environment Variables, add for the desired
   environments (Production / Preview):
   ```
   USAGE_TELEMETRY=1
   AXIOM_API_TOKEN=xaat-...
   ```
4. Redeploy. Axiom infers schema from the first events — no upfront schema
   work needed.

### Plan-limit scanner configuration

The paid-plan notification scanner reads usage from the same observability surfaces but is not on the request path. It runs as a Convex internal cron and writes only compact rollups/notices to Convex; raw request logs stay in Axiom and raw limiter counters stay in Redis.

| Source | Env vars | Used for | Missing behavior |
|--------|----------|----------|------------------|
| Axiom query API | `AXIOM_QUERY_TOKEN` or `AXIOM_API_TOKEN` (`AXIOM_QUERY_URL` optional) | API daily requests and API sustained burst rollups from `wm_api_usage` | Scanner reports `missing_axiom_query_token`; it does not assume zero usage |
| Upstash Redis | `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | Existing Pro MCP daily counters | Scanner reports `missing_upstash_credentials`; it does not assume zero usage |
| MCP limiter-hit telemetry | `mcp.rate_limit_hit` log event from `api/mcp/auth.ts` | MCP sustained burst notices | No notice is emitted without durable hit buckets |
| Resend | `RESEND_API_KEY`, optional `PLAN_LIMIT_EMAIL_FROM` | Customer notification emails | Notice remains pending/failed; hard enforcement readiness stays blocked |

Operators can inspect the hard-enforcement preflight with the internal Convex query:

```sh
npx convex run apiPlanLimitNotices:getEnforcementReadiness
```

Treat `ready: false` as a stop sign for paid-plan hard enforcement. The readiness report blocks on stale sources, failed or pending email, and self-serve upgrade gaps such as API Starter users who need API Business while API Business is not currently checkout-enabled.

### MCP host health readout

The daily readout digest includes an `mcp-host-health` section built from `wm_api_usage`. It counts the last seven days of MCP `tools/call` events (`domain == "mcp"`, which covers `/mcp`, `/mcp/claude`, `/api/mcp` and `/.well-known/mcp`) per host: Claude, Claude Directory (`/mcp/claude`), ChatGPT, Codex, Cursor, and other clients. Hosts are told apart by route and `user_agent`, and our smoke, canary and cache-sweep monitors are left out. For each host it reports calls, signed-in users, failed calls (5xx or `server_error` on calls that authenticated, as a share of them; `auth_kind` set and not `anon`), p95 latency of successful calls, and refusals by plan, allowance or sign-in. It also lists the slowest tools and the tools with failed calls.

| Source | Env vars | Used for | Missing behavior |
|--------|----------|----------|------------------|
| Axiom edge query API (`https://us-east-1.aws.edge.axiom.co/v1/query/_apl?format=tabular`) | `AXIOM_QUERY_TOKEN` or `AXIOM_API_TOKEN` in the Convex environment | Per-host and per-tool MCP rollups from `wm_api_usage` | The readout is BROKEN with `missing_axiom_query_token`; it never reports zero traffic |

`wm_api_usage` lives in the us-east-1 edge deployment. The token needs query access to it. A 401 or 403 from Axiom also marks the readout BROKEN and names the missing access.

### OpenRouter credit readout

The daily readout digest includes an `openrouter-credits` section. It reads `GET https://openrouter.ai/api/v1/credits` for the account balance (`total_credits` minus `total_usage`) and `GET https://openrouter.ai/api/v1/key` for the relay key's limit and `usage_weekly`. Each run stores a timestamped sample of the account-wide `total_usage` in the readout snapshot, keeping up to eight days across successful and BROKEN runs; samples older than eight days before the current reading are dropped before burn is computed. Days of credit left divide the balance by the measured daily spend: the rise in `total_usage` over the actual elapsed time between timestamps, taking the higher of the rise since the earliest kept sample and the rise since the latest sample at least a day old, so a spend spike after a quiet week is not averaged away. Sampling account-wide usage counts spend by every key on the account, not just the relay key. `usage_weekly` is never divided by seven, because OpenRouter resets it every Monday 00:00 UTC and it is not a rolling seven-day total; early in the week that would overstate runway and a Monday run could pass at under a day of credit left. Until an earlier sample exists, the estimate falls back to `usage_weekly` divided by the time elapsed since Monday and is labelled relay-key-only; that estimate alone never reports `PASS` (the verdict is `INCONCLUSIVE`) and never clears an open episode. When no span has been measured at all, the runway is unknown (`INCONCLUSIVE`). An open low-balance episode is cleared only on a sample-based measurement, never on the unknown or week-to-date fallback estimate, and a zero-spend reading needs a full day before it counts as a measurement, so a same-day recompute minutes later cannot read zero spend and clear the episode. Each new episode gets its own event key so a same-day top-up and relapse still sends an email. The key's own `limit_remaining` is shown for context only: it can stay high after the account is empty, as it did on 2026-11-23. It is red, and sends one alert email per low-balance episode, under three days of credit left, when the balance is zero, or when the balance is under a dollar (where HTTP 402 stops all spend and the zero-burn window would otherwise look like a pass). It is amber under seven days. It sends no alert email when it passes. If either request fails, returns an unexpected body, or `OPENROUTER_API_KEY` is missing, the section is BROKEN and says the check failed, not the account. `OPENROUTER_MANAGEMENT_API_KEY` in the Convex environment supplies the credits call when the account's normal key is refused there; it falls back to `OPENROUTER_API_KEY`.

### X posts readout

The daily readout digest includes an `x-posts` section. It reads the status records of both X readers from Redis: the curated news List (`seed-meta:intelligence:x-feed:v1`) and the Japan Joint Staff reports (`seed-meta:military:cross-strait-activity:japan-mod`), plus the previous UTC day's post count. It is red, and sends one alert email per outage, when X credits run out, X rejects the token, X refuses the List itself, or no pull has succeeded for two hours. It is also red, without a separate alert email, when the last daily List check found a mismatch, such as a missing, extra or renamed account, while posts still arrive. The relay keeps that count as `listMismatches` in the status record until a later check comes back clean. That record outlives a stopped relay by seven days, so the email can still name the last successful pull. It is amber when pulls are late, when the previous day read fewer than 400 posts, or when the Japan read failed. If Redis cannot be read, the section is BROKEN and says the check failed, not X.

### Live videos readout

The daily readout digest includes a `live-video-sources` section. `live-video-source-audit.yml` checks every webcam and Live News stream at 05:17 UTC and stores the result in Redis (`shadow:live-video-audit:v1`, or `shadow:live-video-audit-failure:v1` when the run could not judge the streams; both expire after 30 days). The section lists each slot that needs a new stream, where it shows and why. It is red when a video shown by default has nothing to play in its place, and amber for other broken slots. It is also amber when the last check failed or has not reported for 30 hours, and then still lists the last known broken slots with their date. After three days without a result, or if Redis cannot be read, it is BROKEN. It sends no separate alert email.

### Headline decisions readout

The daily readout digest includes a `headline-decisions` section. Each accepted build of the full English news digest records, in `news:decision-audit:v1:full:<UTC day>`, the headlines whose LLM level a text rule changed: the keyword cap, the keyword 0.9 lock, or the retrospective rule. Recording is best effort and bounded: a build writes at most 400 new fields, and writes nothing when the response deadline has passed. A build's counters are sent ahead of its headline rows and not atomically with them, so a Redis failure can store the counters without the rows. A later build sends a missing row only when it sees the same headline under the same rule again on that UTC day, so a headline that has left the feed by then stays unrecorded, without a warning. The section reports the previous day's count and headlines for each rule, how many headlines sent as a critical alert the keyword cap or the retrospective rule held below high on the dashboard (a headline the LLM itself lowered is not counted), and a total across the recorded days it keeps, at most the last 21, for the owner's review after 14 recorded days. It is red when the digest stops recording, or counts builds without recording a headline. It is amber when a day reaches its row limit, or when the alert log or the page-trial log was not read or only partly read, which makes the joined figures an undercount. It changes no level and no alert. [Headline decision audit](../research/headline-decision-audit/README.md) lists the fields and what the record leaves out.

### Failure modes (deploy-with-Axiom-down is safe)

| Scenario                              | Behavior                                             |
|---------------------------------------|------------------------------------------------------|
| `USAGE_TELEMETRY` unset               | emit is a no-op, identity object is still built but discarded |
| `USAGE_TELEMETRY=1`, no token         | event built, `fetch` skipped, sampled warn          |
| Axiom returns non-2xx                 | `recordSample(false)`, sampled warn                 |
| Axiom timeout (>1.5s)                 | `AbortController` aborts, sampled warn              |
| ≥5% failure ratio over 5min (≥20 samples) | breaker trips → all sends short-circuit until ratio recovers |
| Direct gateway caller passes no `ctx` | emit is a no-op (the `ctx?.waitUntil` guard)        |

### Kill switch

There is no in-code feature flag separate from the env vars. To disable in
production: set `USAGE_TELEMETRY=0` (or unset it) and redeploy. Existing
in-flight requests drain on the next isolate cycle.

---

## Local development & testing

### Smoke test without Axiom

Just run the dev server with neither env var set. Hit any route. The path is
fully exercised — only the Axiom POST is skipped.

```sh
vercel dev
curl http://localhost:3000/api/seismology/v1/list-earthquakes
```

In any non-`production` build, the response carries an `x-usage-telemetry`
header. Use it as a wiring check:

```sh
curl -sI http://localhost:3000/api/seismology/v1/list-earthquakes | grep -i x-usage
# x-usage-telemetry: off       # USAGE_TELEMETRY unset
# x-usage-telemetry: ok        # enabled, breaker closed
# x-usage-telemetry: degraded  # breaker tripped — Axiom is failing
```

### End-to-end with a real Axiom dataset

```sh
USAGE_TELEMETRY=1 AXIOM_API_TOKEN=xaat-... vercel dev
curl http://localhost:3000/api/market/v1/list-market-quotes?symbols=AAPL
```

Then in Axiom:

```kusto
['wm_api_usage']
| where _time > ago(2m)
| project _time, route, status, customer_id, auth_kind, tier, duration_ms
```

### Automated tests

Three suites cover the pipeline:

1. **Identity unit tests** — `server/__tests__/usage-identity.test.ts` cover the
   pure `buildUsageIdentity()` resolver across every `auth_kind` branch.
2. **Gateway emit assertions** — `tests/usage-telemetry-emission.test.mts`
   stubs `globalThis.fetch` to capture the Axiom POST body and asserts the
   `domain`, `customer_id`, `auth_kind`, and `tier` fields end-to-end through
   the gateway.
3. **Auth-path regression tests** — `tests/premium-stock-gateway.test.mts` and
   `tests/gateway-cdn-origin-policy.test.mts` exercise the gateway without a
   `ctx` argument, locking in the "telemetry must not break direct callers"
   invariant.

Run them:

```sh
npx tsx --test tests/usage-telemetry-emission.test.mts \
                tests/premium-stock-gateway.test.mts \
                tests/gateway-cdn-origin-policy.test.mts
npx vitest run server/__tests__/usage-identity.test.ts
```

---

## Analysis recipes (Axiom APL)

All queries assume dataset `wm_api_usage`. Adjust time windows as needed.

### Per-customer request volume + error rate

```kusto
['wm_api_usage']
| where event_type == "request" and _time > ago(24h)
| summarize requests = count(),
            errors_5xx = countif(status >= 500),
            errors_4xx = countif(status >= 400 and status < 500),
            p95_ms = percentile(duration_ms, 95)
            by customer_id
| order by requests desc
```

### p50 / p95 latency per route

```kusto
['wm_api_usage']
| where event_type == "request" and _time > ago(1h)
| summarize p50 = percentile(duration_ms, 50),
            p95 = percentile(duration_ms, 95),
            n = count()
            by route
| where n > 50
| order by p95 desc
```

### Premium vs free traffic mix per route

```kusto
['wm_api_usage']
| where event_type == "request" and _time > ago(24h)
| extend tier_bucket = case(tier >= 2, "api+ent", tier == 1, "pro", "free/anon")
| summarize n = count() by route, tier_bucket
| evaluate pivot(tier_bucket, sum(n))
| order by route asc
```

### CDN cache-tier mix per route — calibrates `RPC_CACHE_TIER`

```kusto
['wm_api_usage']
| where event_type == "request" and status == 200 and method == "GET" and _time > ago(24h)
| summarize n = count() by route, cache_tier
| evaluate pivot(cache_tier, sum(n))
| order by route asc
```

A route dominated by `slow-browser` that *should* be CDN-cached is a hint to
add an entry to `RPC_CACHE_TIER` in `server/gateway.ts`.

### Anonymous abuse hotspots

```kusto
['wm_api_usage']
| where event_type == "request" and auth_kind == "anon" and _time > ago(1h)
| summarize n = count() by route, country
| where n > 100
| order by n desc
```

### MCP tools callers ask for that we do not serve (#9431)

```kusto
['wm_api_usage']
| where event_type == "request" and domain == "mcp" and isnotnull(requested_tool) and _time > ago(14d)
| summarize calls = count(), callers = dcount(principal_id) by requested_tool, auth_kind
| order by callers desc, calls desc
```

`enterprise_api_key` rows come from operator env keys, which carry no
`principal_id` (so `callers` is 0 for them). Add
`| where auth_kind != "enterprise_api_key"` to see customer demand only. The
keyless MCP live smoke is `anon` and never writes `requested_tool`.

### Authorization-failure fan-out per identity (#8406)

Volumetric rate limits do not catch a slow scanner that fans out across many
routes under the global ceiling. Watch **distinct routes** with
`tier_403` / `auth_401` per authenticated `principal_id` instead. Thresholds are
**split by `auth_kind`** (JWT paywall browsing ≠ free API-key fan-out). Full
decision, measured baseline, and operator runbook:
[`docs/operations/authz-failure-signal.md`](../operations/authz-failure-signal.md).

```kusto
['wm_api_usage']
| where event_type == "request"
  and reason in ("tier_403", "auth_401")
  and isnotnull(principal_id)
  and _time > ago(1h)
| summarize distinct_routes = dcount(route),
            failures = count(),
            sample_routes = make_set(route, 20),
            customer_ids = make_set(customer_id)
            by principal_id, auth_kind
| where (auth_kind in ("clerk_jwt", "mcp_oauth") and distinct_routes >= 8)
     or (auth_kind in ("user_api_key", "enterprise_api_key", "widget_key") and distinct_routes >= 40)
| order by distinct_routes desc
```

Group by `principal_id` + `auth_kind` only — `customer_id` can be the Clerk org
or the user for the same JWT principal, and grouping on it would split one
identity across rows. Anon traffic has `principal_id == null`; use the optional
IP secondary query in the runbook if needed.

### Upstream cost per customer (provider attribution)

```kusto
['wm_api_usage']
| where event_type == "upstream" and _time > ago(24h)
| summarize calls = count(),
            response_bytes_mb = sum(response_bytes) / 1024.0 / 1024.0,
            p95_ms = percentile(duration_ms, 95)
            by customer_id, provider
| order by calls desc
```

### Cache hit ratio per provider (correctness signal)

```kusto
['wm_api_usage']
| where event_type == "upstream" and _time > ago(24h)
| summarize n = count() by provider, cache_status
| evaluate pivot(cache_status, sum(n))
| extend hit_ratio = (fresh + coalesce(['stale-while-revalidate'], 0)) * 1.0 / (fresh + miss + coalesce(['stale-while-revalidate'], 0))
| order by hit_ratio asc
```

### Sentry × Axiom join

When Sentry surfaces an exception, copy its trace ID and:

```kusto
['wm_api_usage']
| where sentry_trace_id == "<paste from Sentry>"
```

…to see the exact request envelope (route, customer, latency, cache outcome).

### Telemetry health watch

```kusto
['wm_api_usage']
| where _time > ago(1h)
| summarize events_per_min = count() by bin(_time, 1m)
| order by _time asc
```

A drop to zero with no corresponding traffic drop = breaker tripped or
Vercel/Axiom integration broken — pair it with the `[usage-telemetry] drop`
warns in Vercel logs to find the cause.

---

## Adding new telemetry fields

1. Add the field to `RequestEvent` (or `UpstreamEvent`) in
   `server/_shared/usage.ts`.
2. Extend the corresponding builder (`buildRequestEvent` /
   `buildUpstreamEvent`) — only allowlisted primitives, no untyped objects.
3. If the value comes from gateway state, set it on the `usage` accumulator
   in `gateway.ts`. Otherwise plumb it through the builder call sites.
4. Axiom auto-discovers the new column on the next ingest. No schema migration.
5. Update this doc's field table.

## Adding a new gateway return path

If you add a new `return new Response(...)` inside `createDomainGateway()`,
**you must call `emitRequest(status, reason, cacheTier, resBytes?)` immediately
before it.** Telemetry coverage is enforced by code review, not lint. The
`reason` field uses the existing `RequestReason` union — extend it if the
return represents a new failure class.
