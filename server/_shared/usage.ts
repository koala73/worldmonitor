/**
 * Axiom-based API usage observability — emit-side primitives.
 *
 * - Builders accept allowlisted primitives only. Never accept Request, Response,
 *   or untyped objects: future field additions then leak by structural impossibility.
 * - emitUsageEvents fires via ctx.waitUntil so the Edge isolate cannot tear down
 *   the unflushed POST. Direct fetch, 1.5s timeout, no retry.
 * - Circuit breaker (5% failure / 5min sliding window) trips when delivery is broken.
 * - After a five-minute cooldown one new batch probes recovery. No batch is replayed.
 * - Telemetry failure must not affect API availability or latency.
 *
 * Scoped to USAGE attribution. Sentry-edge already covers exceptions — do NOT
 * emit error tracebacks here. Cross-link via sentry_trace_id field instead.
 */

import type { AuthKind } from './usage-identity';
// client-ip (NOT rate-limit): this module is in the Railway seeders' static
// import closure via redis.ts, and rate-limit.ts pulls @upstash/* packages
// that seeder containers do not install (#5231).
import { getClientIp, hasCloudflareTransitProof, UNKNOWN_CLIENT_IP } from './client-ip.js';
import { buildRedisByteEvents, installRedisByteMeter } from '../../scripts/lib/redis-byte-meter.cjs';

const AXIOM_DATASET = 'wm_api_usage';
// US region endpoint. EU workspaces would use api.eu.axiom.co.
const AXIOM_INGEST_URL = `https://api.axiom.co/v1/datasets/${AXIOM_DATASET}/ingest`;
const TELEMETRY_TIMEOUT_MS = 1_500;

const CB_WINDOW_MS = 5 * 60 * 1_000;
const CB_TRIP_FAILURE_RATIO = 0.05;
const CB_MIN_SAMPLES = 20;
const SAMPLED_DROP_LOG_RATE = 0.01;

function isUsageEnabled(): boolean {
  return process.env.USAGE_TELEMETRY === '1';
}

function isDevHeaderEnabled(): boolean {
  return process.env.NODE_ENV !== 'production';
}

// ---------- Event shapes ----------

export type CacheTier =
  | 'fast'
  | 'medium'
  | 'slow'
  | 'slow-browser'
  | 'live-browser'
  | 'static'
  | 'daily'
  | 'no-store'
  | 'live';

export type CacheStatus = 'miss' | 'fresh' | 'stale-while-revalidate' | 'neg-sentinel';

export type ExecutionPlane = 'vercel-edge' | 'vercel-node' | 'railway-relay';

export type OriginKind =
  | 'browser-same-origin'
  | 'browser-cross-origin'
  | 'api-key'
  | 'oauth'
  | 'mcp'
  | 'internal-cron';

export type RequestReason =
  | 'ok'
  | 'origin_403'
  | 'rate_limit_429'
  | 'rate_limit_429_endpoint'
  | 'rate_limit_429_global'
  | 'rate_limit_429_direct_llm'
  | 'rate_limit_degraded'
  | 'preflight'
  | 'auth_401'
  | 'auth_403'
  | 'tier_403'
  | 'billing_verification_503'
  // Transient Convex user-API-key validation outage (wm_ key path). Distinct
  // from auth_401 so a backend blip is not counted as invalid credentials.
  | 'validation_unavailable'
  // F8/F14 (U7+U8 review pass): body-buffer / payload-size rejections.
  // Distinct from auth_401 so telemetry separates malformed requests
  // from auth failures.
  | 'malformed_request'
  // Fail-closed rejection when the internal-MCP replay-nonce cache (Redis)
  // is unavailable so an atomic claim can't be made. Distinct from auth_401
  // so a Redis outage is not conflated with genuine signature/auth failures.
  | 'replay_cache_unavailable'
  // Missing MCP_INTERNAL_HMAC_SECRET on a request that presented an internal
  // MCP signature. HTTP remains 500 CONFIGURATION; this reason keeps a
  // deploy/config incident out of caller-auth dashboards. Distinct from
  // auth_401, which still covers malformed or invalid signatures.
  | 'hmac_secret_unconfigured'
  // Internal-MCP signature rejections, split out of auth_401 the same way
  // replay_cache_unavailable and hmac_secret_unconfigured were. The caller
  // still gets one indistinguishable 401 — only the telemetry separates
  // these, because collapsed they describe a rare failure nobody can
  // reproduce: clock skew, a real forgery, and a replayed nonce all looked
  // identical. Split, a week of rows names the cause.
  | 'internal_mcp_no_user'
  | 'internal_mcp_malformed_sig'
  | 'internal_mcp_bad_nonce'
  | 'internal_mcp_ts_window'
  | 'internal_mcp_bad_request'
  | 'internal_mcp_sig_mismatch'
  | 'internal_mcp_replay'
  | 'unknown_route'
  | 'method_not_allowed'
  // MCP-Protocol-Version names a version /mcp does not serve. Split from
  // malformed_request, where it hid 17% of weekly /mcp POSTs (2026-10-23).
  | 'unsupported_protocol_version'
  // MCP 2026-07-28 per-request validation: a required header missing or
  // disagreeing with the body (-32020), or a malformed per-request _meta (-32602).
  | 'header_mismatch'
  | 'invalid_request_meta'
  | 'canonical_endpoint_required'
  | 'cors_error'
  // #3199 per-account API rate limit. `_429` = enforced reject; `_shadow` =
  // would-have-rejected but served (shadow mode), threaded onto the single
  // terminal success emit so the volume signal isn't double-counted.
  | 'rl_min_429'
  | 'rl_ceiling_429'
  | 'rl_min_shadow'
  | 'rl_ceiling_shadow'
  // Idempotency-Key (server/_shared/idempotency.ts): a malformed key (400), a
  // replayed response, an in-flight duplicate (409), or a key reused with a
  // different body (422).
  | 'idempotency_invalid'
  | 'idempotent_replay'
  | 'idempotency_conflict'
  | 'idempotency_mismatch'
  // #4866 — auth backend (Convex/Redis) unreachable during credential or
  // entitlement resolution on /mcp: the caller was told 503 + Retry-After.
  // Distinct from auth_401 so a backend outage never reads as a wave of
  // invalid credentials.
  | 'auth_unavailable'
  // MCP refusal reasons emitted on HTTP 200 isError:true refusals so funnel
  // drop-off is never misclassified as reason:'ok'.
  | 'mcp_refusal_upgrade_required'
  | 'mcp_refusal_allowance_exhausted'
  | 'mcp_refusal_payment_failed'
  | 'mcp_refusal_quota_exceeded'
  | 'mcp_refusal_lapsed_subscription'
  // First-party /mcp-upgrade context verdicts (api/internal/mcp-upgrade-context.ts).
  | 'mcp_upgrade_eligible'
  | 'mcp_upgrade_already_active'
  | 'mcp_upgrade_payment_failed'
  | 'mcp_upgrade_ineligible_chatgpt'
  | 'mcp_upgrade_ineligible_no_mcp'
  | 'mcp_upgrade_ineligible_billing'
  | 'mcp_upgrade_service_unavailable'
  // First-party /mcp-upgrade checkout outcomes (api/internal/mcp-upgrade-checkout.ts).
  | 'mcp_upgrade_checkout_created'
  | 'mcp_upgrade_checkout_blocked'
  | 'mcp_upgrade_checkout_ineligible'
  | 'mcp_upgrade_checkout_rate_limited'
  | 'mcp_upgrade_checkout_unavailable'
  // First-party /mcp-grant consent impressions (api/internal/mcp-grant-context.ts).
  | 'mcp_grant_free_offer'
  | 'mcp_grant_free_inform_only'
  | 'mcp_grant_paid';

export interface RequestEvent {
  _time: string;
  event_type: 'request';
  request_id: string;
  domain: string;
  route: string;
  method: string;
  status: number;
  duration_ms: number;
  req_bytes: number;
  // null when size is genuinely unknown (e.g. chunked/SSE with no
  // Content-Length). Never coerce a missing header to 0 — that made empty
  // and unknown responses indistinguishable (#8403).
  res_bytes: number | null;
  customer_id: string | null;
  principal_id: string | null;
  auth_kind: AuthKind;
  tier: number;
  // #4572 — API plan attribution. planKey of the caller's entitlement
  // (api_starter / api_business / enterprise / …) or null. Distinguishes
  // Starter from Business (both tier 2) so the limit-abuse audit can compare
  // each request to the customer's actual cap without an external lookup.
  plan_key: string | null;
  country: string | null;
  ip_city: string | null;
  ip_region: string | null;
  /** Vercel entry region from x-vercel-id. */
  execution_region: string | null;
  /** Vercel function region from VERCEL_REGION. */
  function_region: string | null;
  execution_plane: ExecutionPlane;
  origin_kind: OriginKind | null;
  cache_tier: CacheTier | null;
  ip: string | null;
  user_agent: string | null;
  ua_hash: string | null;
  referer: string | null;
  accept_language: string | null;
  host: string | null;
  sentry_trace_id: string | null;
  reason: RequestReason;
  // #8403 — MCP JSON-RPC attribution. HTTP `method` stays the transport verb;
  // these fields name the JSON-RPC method and (for tools/call) the registered
  // tool. null on non-MCP routes and on MCP requests that never parsed a body.
  rpc_method: string | null;
  tool_name: string | null;
  // #9431 — MCP demand and outcome attribution. All null on REST rows.
  // requested_tool: a name the caller asked for that this server does not
  // serve (tools/call miss or describe_tool miss), sanitized to
  // [a-z0-9_.-]{1,64} or the '<invalid>' bucket, and only written for
  // authenticated callers. The tool_* fields mirror the mcp.toolcall line:
  // null when no tool ran.
  requested_tool: string | null;
  tool_error_kind: string | null;
  tool_result_bytes: number | null;
  tool_jmespath: boolean | null;
  // MCP-Protocol-Version the client sent, bounded to published revisions or
  // 'other'; null when absent and on REST rows.
  mcp_protocol_version: string | null;
  // 'modern' when /mcp served the request on the 2026-07-28 per-request path,
  // 'legacy' otherwise; null on REST rows.
  mcp_era: string | null;
  // clientInfo.name the MCP request declared (bounded token), authenticated callers only; null on REST rows.
  mcp_client_name: string | null;
  // Enterprise contract account whose pooled daily allowance this request
  // was counted on; null for everyone else.
  account_id: string | null;
  // Pooled requests only: true when the request was served past the contract
  // allowance and bills as overage. Null when not counted on an account pool.
  overage: boolean | null;
  // Bounded MCP denial/refusal reason token (e.g. 'upgrade-required',
  // 'allowance-exhausted'); null on REST and non-refusal rows.
  denial_reason: string | null;
  // Bounded upgrade plan offered on a non-ChatGPT MCP refusal (e.g.
  // 'pro_monthly_mcp'); null on REST, non-refusal, and inform-only ChatGPT rows.
  offer_plan: string | null;
  // Bounded upgrade entry surface (e.g. 'refusal', 'allowance', 'mcp-grant',
  // 'direct') on /api/internal/mcp-upgrade-context rows; null elsewhere.
  upgrade_surface: string | null;
}

export interface UpstreamEvent {
  _time: string;
  event_type: 'upstream';
  request_id: string;
  customer_id: string | null;
  route: string;
  tier: number;
  provider: string;
  operation: string;
  host: string;
  status: number;
  duration_ms: number;
  request_bytes: number;
  response_bytes: number;
  cache_status: CacheStatus;
}

// #4895 — per-completion LLM spend attribution. One event per PROVIDER
// ATTEMPT (not per logical call): a fallback chain that re-sends the prompt
// shows up as fallback_index 0..n, making retry amplification queryable.
export interface LlmCallEvent {
  _time: string;
  event_type: 'llm_call';
  provider: string;
  model: string;
  /** Caller surface tag, e.g. 'classify-event', 'country-intel-brief'. 'unknown' when untagged. */
  stage: string;
  ok: boolean;
  duration_ms: number;
  tokens_total: number;
  tokens_prompt: number;
  tokens_completion: number;
  /** Input size in characters — recorded even when the provider omits usage. */
  prompt_chars: number;
  max_tokens: number;
  /** 0 = first provider attempted; 1+ = fallbacks (each re-sends the full prompt). */
  fallback_index: number;
  /** '' on success; 'http_<status>' | 'timeout' | 'fetch_error' | 'empty' | 'stripped_empty' | 'validate_reject' | 'length' | 'truncated' | 'refusal'. */
  reason: string;
  /** Request mode within a stage, e.g. summarize-article 'brief' | 'analysis' | 'translate'. Absent when the stage has one mode. */
  mode?: string;
}

// Upstash bandwidth attribution: bytes this function instance exchanged with
// Redis per command and key family since its last report. Instance totals,
// not per request: concurrent requests share one meter.
export interface RedisBytesEvent {
  _time: string;
  event_type: 'redis_bytes';
  execution_plane: 'vercel';
  deployment_env: string;
  redis_command: string;
  key_family: string;
  calls: number;
  commands: number;
  redis_req_bytes: number;
  redis_res_bytes: number;
}

export type UsageEvent = RequestEvent | UpstreamEvent | LlmCallEvent | RedisBytesEvent;

// ---------- Builders (allowlisted primitives only) ----------

export function buildLlmCallEvent(p: {
  provider: string;
  model: string;
  stage: string;
  ok: boolean;
  durationMs: number;
  tokensTotal?: number;
  tokensPrompt?: number;
  tokensCompletion?: number;
  promptChars: number;
  maxTokens: number;
  fallbackIndex: number;
  reason?: string;
  mode?: string;
}): LlmCallEvent {
  return {
    _time: new Date().toISOString(),
    event_type: 'llm_call',
    provider: p.provider,
    model: p.model,
    stage: p.stage,
    ok: p.ok,
    duration_ms: Math.round(p.durationMs),
    tokens_total: p.tokensTotal ?? 0,
    tokens_prompt: p.tokensPrompt ?? 0,
    tokens_completion: p.tokensCompletion ?? 0,
    prompt_chars: p.promptChars,
    max_tokens: p.maxTokens,
    fallback_index: p.fallbackIndex,
    reason: p.reason ?? '',
    ...(p.mode ? { mode: p.mode } : {}),
  };
}

export function buildRequestEvent(p: {
  requestId: string;
  domain: string;
  route: string;
  method: string;
  status: number;
  durationMs: number;
  reqBytes: number;
  resBytes: number | null;
  customerId: string | null;
  principalId: string | null;
  authKind: AuthKind;
  tier: number;
  planKey: string | null;
  country: string | null;
  ipCity: string | null;
  ipRegion: string | null;
  executionRegion: string | null;
  executionPlane: ExecutionPlane;
  originKind: OriginKind | null;
  cacheTier: CacheTier | null;
  ip: string | null;
  userAgent: string | null;
  uaHash: string | null;
  referer: string | null;
  acceptLanguage: string | null;
  host: string | null;
  sentryTraceId: string | null;
  reason: RequestReason;
  /** JSON-RPC method on MCP surfaces; null elsewhere (#8403). */
  rpcMethod?: string | null;
  /** Registry-bounded tools/call name; null when unknown/non-call (#8403). */
  toolName?: string | null;
  /** Sanitized name of a tool this server does not serve (#9431). */
  requestedTool?: string | null;
  /** mcp.toolcall error_kind; null on success or when no tool ran (#9431). */
  toolErrorKind?: string | null;
  /** mcp.toolcall bytes_pre_jmespath (-1 = unmeasured); null when no tool ran (#9431). */
  toolResultBytes?: number | null;
  /** Whether a JMESPath projection was requested; null when no tool ran (#9431). */
  toolJmespath?: boolean | null;
  /** MCP-Protocol-Version header, bounded to known revisions or 'other'; null when absent. */
  mcpProtocolVersion?: string | null;
  /** MCP protocol era of the request ('modern' | 'legacy'); null on REST. */
  mcpEra?: string | null;
  /** clientInfo.name an authenticated MCP request declared; null otherwise. */
  mcpClientName?: string | null;
  /** Enterprise contract account the request was pooled on; null otherwise. */
  accountId?: string | null;
  /** Served past the contract allowance (pooled requests only); null otherwise. */
  overage?: boolean | null;
  /** Bounded MCP denial/refusal reason token; null on REST and non-refusal rows. */
  denialReason?: string | null;
  /** Bounded upgrade plan offered on a non-ChatGPT MCP refusal; null otherwise. */
  offerPlan?: string | null;
  /** Bounded upgrade entry surface on /api/internal/mcp-upgrade-context; null otherwise. */
  upgradeSurface?: string | null;
}): RequestEvent {
  return {
    _time: new Date().toISOString(),
    event_type: 'request',
    request_id: p.requestId,
    domain: p.domain,
    route: p.route,
    method: p.method,
    status: p.status,
    duration_ms: p.durationMs,
    req_bytes: p.reqBytes,
    res_bytes: p.resBytes,
    customer_id: p.customerId,
    principal_id: p.principalId,
    auth_kind: p.authKind,
    tier: p.tier,
    plan_key: p.planKey,
    country: p.country,
    ip_city: p.ipCity,
    ip_region: p.ipRegion,
    execution_region: p.executionRegion,
    function_region: process.env.VERCEL_REGION ?? null,
    execution_plane: p.executionPlane,
    origin_kind: p.originKind,
    cache_tier: p.cacheTier,
    ip: p.ip,
    user_agent: p.userAgent,
    ua_hash: p.uaHash,
    referer: p.referer,
    accept_language: p.acceptLanguage,
    host: p.host,
    sentry_trace_id: p.sentryTraceId,
    reason: p.reason,
    rpc_method: p.rpcMethod ?? null,
    tool_name: p.toolName ?? null,
    requested_tool: p.requestedTool ?? null,
    tool_error_kind: p.toolErrorKind ?? null,
    tool_result_bytes: p.toolResultBytes ?? null,
    tool_jmespath: p.toolJmespath ?? null,
    mcp_protocol_version: p.mcpProtocolVersion ?? null,
    mcp_era: p.mcpEra ?? null,
    mcp_client_name: p.mcpClientName ?? null,
    account_id: p.accountId ?? null,
    overage: p.overage ?? null,
    denial_reason: p.denialReason ?? null,
    offer_plan: p.offerPlan ?? null,
    upgrade_surface: p.upgradeSurface ?? null,
  };
}

export function buildUpstreamEvent(p: {
  requestId: string;
  customerId: string | null;
  route: string;
  tier: number;
  provider: string;
  operation: string;
  host: string;
  status: number;
  durationMs: number;
  requestBytes: number;
  responseBytes: number;
  cacheStatus: CacheStatus;
}): UpstreamEvent {
  return {
    _time: new Date().toISOString(),
    event_type: 'upstream',
    request_id: p.requestId,
    customer_id: p.customerId,
    route: p.route,
    tier: p.tier,
    provider: p.provider,
    operation: p.operation,
    host: p.host,
    status: p.status,
    duration_ms: p.durationMs,
    request_bytes: p.requestBytes,
    response_bytes: p.responseBytes,
    cache_status: p.cacheStatus,
  };
}

// ---------- Header-derived helpers (ok to take Request — these only read primitives) ----------

// Cap free-form header values before they hit Axiom. A misbehaving or hostile
// caller can send headers up to the runtime's per-header ceiling (8–32 KB);
// without a bound, those records inflate storage and query cost long after
// the request is gone. 512 chars covers ~99% of real UA / Referer / Accept-
// Language / Host values without truncating anything observed in practice.
const MAX_HEADER_FIELD_LEN = 512;

function capHeaderValue(s: string | null): string | null {
  if (s == null) return null;
  return s.length > MAX_HEADER_FIELD_LEN ? s.slice(0, MAX_HEADER_FIELD_LEN) : s;
}

export function deriveRequestId(req: Request): string {
  return req.headers.get('x-vercel-id') ?? '';
}

export function deriveExecutionRegion(req: Request): string | null {
  const id = req.headers.get('x-vercel-id');
  if (!id) return null;
  const sep = id.indexOf('::');
  return sep > 0 ? id.slice(0, sep) : null;
}

export function deriveCountry(req: Request): string | null {
  // Cloudflare's client-country header is trustworthy only when the transform
  // rule proves the request transited Cloudflare. Without that proof it is
  // caller-controlled, so retain Vercel's connection-country fallback.
  if (hasCloudflareTransitProof(req)) {
    const country = req.headers.get('cf-ipcountry');
    return (country && country !== 'T1' ? country : null) ?? req.headers.get('x-vercel-ip-country') ?? null;
  }
  return req.headers.get('x-vercel-ip-country') ?? null;
}

export function deriveIpCity(req: Request): string | null {
  const raw = req.headers.get('x-vercel-ip-city');
  if (!raw) return null;
  // Vercel URL-encodes city names with spaces ("New%20York").
  if (!raw.includes('%')) return raw;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function deriveIpRegion(req: Request): string | null {
  return req.headers.get('x-vercel-ip-country-region') ?? null;
}

// Reuse the same Cloudflare-proof gate as rate limiting: the client IP is only
// trusted when the Transform Rule proves CF transit. Never use x-forwarded-for
// for telemetry, as direct callers can forge it.
export function deriveIp(req: Request): string | null {
  const ip = getClientIp(req);
  return ip === UNKNOWN_CLIENT_IP ? null : ip;
}

export function deriveUserAgent(req: Request): string | null {
  return capHeaderValue(req.headers.get('user-agent'));
}

// Strip query and fragment before storing. Browsers send the full referring
// URL, and password-reset / email-confirm / OAuth-callback links carry
// short-lived credentials in their query string — the same reason the current
// request's query string is deliberately not logged. Origin + pathname is
// enough for traffic-source attribution.
export function deriveReferer(req: Request): string | null {
  const raw = req.headers.get('referer');
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return capHeaderValue(`${u.origin}${u.pathname}`);
  } catch {
    return null;
  }
}

export function deriveAcceptLanguage(req: Request): string | null {
  return capHeaderValue(req.headers.get('accept-language'));
}

export function deriveHost(req: Request): string | null {
  return capHeaderValue(req.headers.get('host'));
}

export function deriveReqBytes(req: Request): number {
  const len = req.headers.get('content-length');
  if (!len) return 0;
  const n = Number(len);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

export function deriveSentryTraceId(req: Request): string | null {
  return capHeaderValue(req.headers.get('sentry-trace'));
}

// ua_hash: SHA-256(UA + monthly-rotated pepper). Pepper key: USAGE_UA_PEPPER.
// If the pepper is unset we return null rather than a stable per-browser fingerprint.
export async function deriveUaHash(req: Request): Promise<string | null> {
  const pepper = process.env.USAGE_UA_PEPPER;
  if (!pepper) return null;
  const ua = req.headers.get('user-agent') ?? '';
  if (!ua) return null;
  const data = new TextEncoder().encode(`${pepper}|${ua}`);
  const buf = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function deriveOriginKind(req: Request): OriginKind | null {
  const origin = req.headers.get('origin') ?? '';
  const hasApiKey =
    req.headers.has('x-worldmonitor-key') || req.headers.has('x-api-key');
  const hasBearer = (req.headers.get('authorization') ?? '').startsWith('Bearer ');
  if (hasApiKey) return 'api-key';
  if (hasBearer) return 'oauth';
  if (!origin) return null;
  try {
    const host = new URL(origin).host;
    const reqHost = new URL(req.url).host;
    return host === reqHost ? 'browser-same-origin' : 'browser-cross-origin';
  } catch {
    return 'browser-cross-origin';
  }
}

// ---------- Circuit breaker ----------

type DeliveryFailure = 'timeout' | 'fetch-error' | `http-${number}`;

interface BreakerBucket {
  sec: number;
  lastTs: number;
  total: number;
  failed: number;
  reasons: Record<string, number>;
}

// 1-second buckets bound memory to <= ~301 entries across the 5-minute window
// while preserving the exact numerator and denominator at any delivery volume.
let breakerBuckets: BreakerBucket[] = [];
let breakerHead = 0;
let breakerTotalCount = 0;
let breakerFailureCount = 0;
let recovery: { retryAt: number; probing: boolean } | null = null;

function pruneOldBuckets(now: number): void {
  while (breakerHead < breakerBuckets.length && now - breakerBuckets[breakerHead]!.lastTs > CB_WINDOW_MS) {
    const expired = breakerBuckets[breakerHead]!;
    breakerTotalCount -= expired.total;
    breakerFailureCount -= expired.failed;
    breakerHead++;
  }
  if (breakerHead >= 64 && breakerHead * 2 >= breakerBuckets.length) {
    breakerBuckets = breakerBuckets.slice(breakerHead);
    breakerHead = 0;
  }
}

function recordDelivery(failure: DeliveryFailure | null, probe: boolean): void {
  const now = Date.now();
  if (probe) {
    recovery = failure ? { retryAt: now + CB_WINDOW_MS, probing: false } : null;
    return;
  }
  // A normal delivery started before the trip cannot decide recovery.
  if (recovery) return;
  pruneOldBuckets(now);

  const sec = Math.floor(now / 1000);
  const last = breakerHead < breakerBuckets.length ? breakerBuckets[breakerBuckets.length - 1] : undefined;
  let bucket: BreakerBucket;
  if (last && last.sec === sec) {
    bucket = last;
    bucket.lastTs = now;
  } else {
    bucket = { sec, lastTs: now, total: 0, failed: 0, reasons: {} };
    breakerBuckets.push(bucket);
  }
  bucket.total++;
  breakerTotalCount++;
  if (failure) {
    bucket.failed++;
    breakerFailureCount++;
    bucket.reasons[failure] = (bucket.reasons[failure] ?? 0) + 1;
  }

  if (breakerTotalCount < CB_MIN_SAMPLES) return;
  const ratio = breakerFailureCount / breakerTotalCount;
  if (ratio > CB_TRIP_FAILURE_RATIO) {
    recovery = { retryAt: now + CB_WINDOW_MS, probing: false };
    // The triggering delivery can itself be successful. Record only bounded
    // failure categories, never upstream response bodies or exception text.
    const reasons: Record<string, number> = {};
    for (let i = breakerHead; i < breakerBuckets.length; i++) {
      for (const [k, count] of Object.entries(breakerBuckets[i]!.reasons)) {
        reasons[k] = (reasons[k] ?? 0) + count;
      }
    }
    console.error('[usage-telemetry] circuit breaker tripped', {
      ratio: ratio.toFixed(3),
      samples: breakerTotalCount,
      reasons,
    });
    breakerBuckets = [];
    breakerHead = 0;
    breakerTotalCount = 0;
    breakerFailureCount = 0;
  }
}

export function getTelemetryHealth(): 'ok' | 'degraded' | 'off' {
  if (!isUsageEnabled()) return 'off';
  return recovery ? 'degraded' : 'ok';
}

export function maybeAttachDevHealthHeader(headers: Headers): void {
  if (!isDevHeaderEnabled()) return;
  headers.set('x-usage-telemetry', getTelemetryHealth());
}

// ---------- Implicit request scope (AsyncLocalStorage) ----------
//
// Per koala's review (#3381), this lets fetch helpers emit upstream events
// without leaf handlers having to thread a usage hook through every call.
// The gateway sets the scope before invoking matchedHandler; fetch helpers
// (fetchJson, cachedFetchJsonWithMeta) read from it lazily.
//
// AsyncLocalStorage is loaded defensively. If the runtime ever rejects the
// import (older Edge versions, sandboxed contexts), the scope helpers
// degrade to no-ops and telemetry simply skips. The gateway request event
// is unaffected — it never depended on ALS.

export interface UsageScope {
  ctx: WaitUntilCtx;
  requestId: string;
  customerId: string | null;
  route: string;
  tier: number;
}

type ALSLike<T> = {
  run: <R>(store: T, fn: () => R) => R;
  getStore: () => T | undefined;
};

let scopeStore: ALSLike<UsageScope> | null = null;
// Cache the promise, not the store: requests that arrive together on a cold
// worker must share one store, or the earlier ones run inside a store that
// getUsageScope() no longer reads.
let scopeStorePromise: Promise<ALSLike<UsageScope> | null> | null = null;

function getScopeStore(): Promise<ALSLike<UsageScope> | null> {
  scopeStorePromise ??= import('node:async_hooks').then(
    (mod) => {
      scopeStore = new mod.AsyncLocalStorage<UsageScope>();
      return scopeStore;
    },
    () => null,
  );
  return scopeStorePromise;
}

export async function runWithUsageScope<R>(scope: UsageScope, fn: () => R | Promise<R>): Promise<R> {
  const store = await getScopeStore();
  if (!store) return fn();
  return store.run(scope, fn) as R | Promise<R>;
}

export function getUsageScope(): UsageScope | undefined {
  return scopeStore?.getStore();
}

// ---------- Sink ----------

export async function sendToAxiom(events: UsageEvent[]): Promise<void> {
  if (!isUsageEnabled()) return;
  if (events.length === 0) return;
  const token = process.env.AXIOM_API_TOKEN;
  if (!token) {
    if (Math.random() < SAMPLED_DROP_LOG_RATE) {
      console.warn('[usage-telemetry] drop', { reason: 'no-token' });
    }
    return;
  }
  const probe = recovery;
  if (probe && (probe.probing || Date.now() < probe.retryAt)) {
    if (Math.random() < SAMPLED_DROP_LOG_RATE) {
      console.warn('[usage-telemetry] drop', { reason: 'breaker-open' });
    }
    return;
  }

  if (probe) probe.probing = true;
  const controller = new AbortController();
  let timer!: ReturnType<typeof setTimeout>;
  // Settle even if the transport ignores abort. A stalled probe must not
  // monopolize the only recovery slot for the lifetime of the worker.
  const timeout = new Promise<null>(resolve => {
    timer = setTimeout(() => {
      resolve(null);
      controller.abort();
    }, TELEMETRY_TIMEOUT_MS);
  });
  let failure: DeliveryFailure | null = null;
  try {
    // Only drain the meter for a batch that will actually be sent.
    const batch = [...events, ...takeRedisBytesEvents()];
    const request = fetch(AXIOM_INGEST_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'User-Agent': 'worldmonitor-server/1.0 (usage)',
      },
      body: JSON.stringify(batch),
      signal: controller.signal,
    });
    request.catch(() => {});
    const resp = await Promise.race([request, timeout]);
    if (!resp) failure = 'timeout';
    else {
      if (!resp.ok) failure = `http-${resp.status}`;
      void resp.body?.cancel().catch(() => {});
    }
  } catch (err) {
    failure = err instanceof Error && err.name === 'AbortError' ? 'timeout' : 'fetch-error';
  } finally {
    clearTimeout(timer);
  }
  recordDelivery(failure, Boolean(probe));
  if (failure && Math.random() < SAMPLED_DROP_LOG_RATE) {
    console.warn('[usage-telemetry] drop', { reason: failure });
  }
}

// ---------- Redis bandwidth ----------

const REDIS_BYTES_REPORT_INTERVAL_MS = 5 * 60_000;
const redisByteMeter = isUsageEnabled() ? installRedisByteMeter() : null;
let lastRedisBytesReportMs = Date.now();

/**
 * The instance's Redis byte totals, at most once every five minutes; empty
 * otherwise. sendToAxiom adds them to whatever delivery is already going out.
 * Bytes an instance exchanges after its last report are lost when it is
 * recycled, so the totals are a lower bound.
 */
export function takeRedisBytesEvents(nowMs = Date.now()): RedisBytesEvent[] {
  if (!redisByteMeter || nowMs - lastRedisBytesReportMs < REDIS_BYTES_REPORT_INTERVAL_MS) return [];
  lastRedisBytesReportMs = nowMs;
  return buildRedisByteEvents(redisByteMeter.drain(), {
    execution_plane: 'vercel' as const,
    deployment_env: process.env.VERCEL_ENV || 'unknown',
  });
}

export interface WaitUntilCtx {
  waitUntil: (p: Promise<unknown>) => void;
}

export function emitUsageEvents(ctx: WaitUntilCtx, events: UsageEvent[]): void {
  if (!isUsageEnabled() || events.length === 0) return;
  ctx.waitUntil(sendToAxiom(events));
}

// Variant that returns the in-flight delivery promise instead of registering
// it on a context. Use when the caller is already inside a single
// ctx.waitUntil() chain and wants to await delivery synchronously to avoid a
// nested waitUntil registration (which Edge runtimes may drop).
export function deliverUsageEvents(events: UsageEvent[]): Promise<void> {
  if (!isUsageEnabled() || events.length === 0) return Promise.resolve();
  return sendToAxiom(events);
}
