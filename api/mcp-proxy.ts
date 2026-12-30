// @ts-nocheck — Migrated from .js to .ts to import server-side auth helpers
// (PR #3768 review). Most of the body remains JS-shaped; types can be added
// incrementally.
import { Agent, Dispatcher1Wrapper } from 'undici';
import { getCorsHeaders, isDisallowedOrigin } from './_cors.js';
import { jsonResponse } from './_json-response.js';
import { resolvePremiumCallerIdentity } from '../server/_shared/premium-check.js';
import { DESKTOP_KEY_CLIENT_ERROR } from '../server/_shared/desktop-key-principal.js';
import { chargeDesktopKeyBudget, desktopKeyBudgetResponse } from '../server/_shared/desktop-key-meter.js';
import { runRedisPipeline } from '../server/_shared/redis.js';
import { isBlockedResolvedAddress } from '../server/_shared/ip-address-classification.js';
import { buildUsageIdentity } from '../server/_shared/usage-identity.js';
import {
  readBoundedRequestBody,
  readBoundedResponseBody,
  RequestBodyTooLargeError,
  ResponseBodyTooLargeError,
} from './mcp/bounded-body.js';
import { MAX_JSON_RPC_BODY_BYTES, MAX_MCP_PROXY_RESPONSE_BYTES } from './mcp/body-limits.js';
import { McpProxyJsonDepthError, parseMcpProxyJson } from './mcp/bounded-json.js';
import { ENDPOINT_RATE_POLICIES, checkScopedRateLimit, checkIpScopedEdgeProof, getClientIp, rateLimitKeyForIp } from '../server/_shared/rate-limit.js';
import { captureSilentError } from './_sentry-node.js';
import {
  buildRequestEvent,
  deriveAcceptLanguage,
  deriveCountry,
  deriveExecutionRegion,
  deriveHost,
  deriveIp,
  deriveIpCity,
  deriveIpRegion,
  deriveReferer,
  deriveReqBytes,
  deriveRequestId,
  deriveSentryTraceId,
  deriveUserAgent,
  emitUsageEvents,
} from '../server/_shared/usage.js';
import { anyAbortSignal } from './_abort-signal.js';

// Node, not Edge (GHSA-887j): only Node lets the upstream socket be pinned to
// the DoH-vetted address. Two earlier moves were reverted after production
// 500s. #4749 exported a Web handler as `default`, which Vercel's Node runtime
// calls as (req, res). #7578 shipped extensionless relative imports, which
// native ESM cannot load once Vercel compiles each file separately
// (ERR_MODULE_NOT_FOUND on every request). So this route exports per-method
// Web handlers and NO default (a default export makes Vercel ignore them),
// and every relative import in its graph names its `.js` file.
export const config = { runtime: 'nodejs' };

// Per-IP rate limit for the MCP proxy (issue #3805 defense-in-depth).
// 30/min/IP is generous for normal MCP polling (most clients refresh every
// 30-60s) while bounding abuse to ~1800 calls/hour/IP — well below the
// global 600/min cap. Auth gate already requires a Pro caller; this limit
// closes the residual surface where a single Pro key cycles the proxy.
//
// PR #3821 r2: source the limit from ENDPOINT_RATE_POLICIES so the
// `enforce-rate-limit-policies` audit can see this endpoint. mcp-proxy is a
// top-level Vercel function (not gateway-routed), so it can't use
// `checkEndpointRateLimit`; we keep `checkScopedRateLimit` for in-handler
// enforcement but the *policy* lives in the registry. Single source of
// truth — tweak the limit there, this handler picks it up.
const RATE_LIMIT_SCOPE = '/api/mcp-proxy';
const RATE_LIMIT_POLICY = ENDPOINT_RATE_POLICIES[RATE_LIMIT_SCOPE];
if (!RATE_LIMIT_POLICY) {
  // Module-load failure — better to crash the function cold-start with a
  // loud message than to silently fall back to "no rate limit" if someone
  // accidentally deletes the registry entry.
  throw new Error(
    `[mcp-proxy] missing ENDPOINT_RATE_POLICIES['${RATE_LIMIT_SCOPE}'] — see server/_shared/rate-limit.ts`,
  );
}
const RATE_LIMIT_MAX = RATE_LIMIT_POLICY.limit;
const RATE_LIMIT_WINDOW = RATE_LIMIT_POLICY.window;
const RATE_LIMIT_ERROR_CODE = -32029; // JSON-RPC code mirrored from api/mcp.ts

function logProxyCall(entry: {
  ip: string;
  target_host: string;
  target_path: string;
  method: string;
  header_names: string[];
  status: number;
  duration_ms: number;
  upstream_status?: number | null;
  // JSON-RPC error code the remote server answered with on HTTP 200, when
  // it did. Those rejections no longer reach Sentry (WORLDMONITOR-172), so
  // this row is where a proxy-wide regression (every server answering
  // -32602 to our initialize) would show.
  upstream_rpc_code?: number | null;
}): void {
  // Structured audit log (#3805). Mirrors the `[name] { ...fields }` shape
  // used by api/cache-purge.js so the existing log-ingest tooling parses it
  // cleanly. Never include header VALUES — they often carry user-supplied
  // Authorization / API-Key secrets that the proxy intentionally forwards.
  console.log('[mcp-proxy]', {
    event: 'mcp_proxy_call',
    ts: new Date().toISOString(),
    ...entry,
  });
}

// Map a terminal proxy status onto the closed RequestReason union. Mirrors
// server/gateway.ts: `reason` names why WE short-circuited, and anything that
// reached its natural outcome emits 'ok' with the real status alongside — so
// an upstream 504/422 is `ok`/504, not a made-up rejection label.
//
// Exported as a test seam. This file is `@ts-nocheck`, so a typo here would
// NOT be caught by tsc against the RequestReason union — it would ship a row
// Axiom queries can never match. tests/mcp-proxy.test.mjs pins every branch.
export function proxyReasonFor(status: number): string {
  if (status === 403) return 'origin_403';
  if (status === 401) return 'auth_401';
  if (status === 429) return 'rate_limit_429';
  if (status === 405) return 'method_not_allowed';
  if (status === 400 || status === 413) return 'malformed_request';
  return 'ok';
}

export function proxyUsageIdentityFor(req, identity) {
  if (!identity?.isPremium) {
    return buildUsageIdentity({
      sessionUserId: null,
      isUserApiKey: false,
      enterpriseApiKey: null,
      widgetKey: null,
      clerkOrgId: null,
      userApiKeyCustomerRef: null,
      tier: null,
      planKey: null,
    });
  }

  if (identity.kind === 'internal-mcp') {
    return {
      auth_kind: 'mcp_oauth',
      principal_id: identity.userId,
      customer_id: identity.userId,
      tier: 0,
      plan_key: null,
      account_id: null,
      overage: null,
    };
  }

  const enterpriseApiKey = identity.kind === 'enterprise'
    ? req.headers.get('X-WorldMonitor-Key') ?? req.headers.get('X-Api-Key')
    : null;
  return buildUsageIdentity({
    sessionUserId: identity.userId,
    isUserApiKey: identity.kind === 'user-api-key' || identity.kind === 'desktop-key',
    enterpriseApiKey,
    widgetKey: null,
    clerkOrgId: null,
    userApiKeyCustomerRef: null,
    tier: null,
    planKey: null,
  });
}

/**
 * Emit one wm_api_usage RequestEvent per proxied call.
 *
 * Before this, `logProxyCall` was the ONLY record of a proxy request and it is
 * `console.log` — Vercel runtime logs are a live tail with no historical query,
 * so `/api/mcp-proxy` had ZERO rows in Axiom and its failure rate could not be
 * asked about after the fact. That is the same hole #4866 closed for `/mcp`;
 * this reuses the gateway's builders so rows are byte-compatible and joinable
 * on customer_id. `logProxyCall` stays: it carries target_host/header_names,
 * which the usage envelope has no field for, and existing log-ingest tooling
 * parses its shape.
 *
 * OPTIONS preflights are deliberately NOT emitted — a static 204 that cannot
 * fail would double row volume for no diagnostic value. /mcp skips them too
 * (McpUsage.skip).
 */
function emitProxyUsage(req, status: number, durationMs: number, ctx, callerIdentity = null): void {
  if (!ctx) return;
  try {
    const usageIdentity = proxyUsageIdentityFor(req, callerIdentity);
    emitUsageEvents(ctx, [buildRequestEvent({
      requestId: deriveRequestId(req),
      domain: 'mcp',
      route: '/api/mcp-proxy',
      method: req.method,
      status,
      // Measured from handler entry, so this INCLUDES the auth/rate-limit
      // gates — unlike logProxyCall's `started`, which begins after auth.
      // The usage row is the end-to-end caller-visible latency.
      durationMs,
      reqBytes: deriveReqBytes(req),
      // Not tracked: the proxy streams upstream bodies through bounded readers
      // and jsonResponse Content-Length reflects only the local denial/error
      // envelopes — never the proxied upstream size. Size questions belong to
      // MAX_MCP_PROXY_RESPONSE_BYTES, not to this row. null (not 0) so unknown
      // is not confused with an empty body (#8403).
      resBytes: null,
      customerId: usageIdentity.customer_id,
      principalId: usageIdentity.principal_id,
      authKind: usageIdentity.auth_kind,
      tier: usageIdentity.tier,
      planKey: usageIdentity.plan_key,
      country: deriveCountry(req),
      ipCity: deriveIpCity(req),
      ipRegion: deriveIpRegion(req),
      executionRegion: deriveExecutionRegion(req),
      executionPlane: 'vercel-edge',
      originKind: 'mcp',
      cacheTier: 'no-store',
      ip: deriveIp(req),
      userAgent: deriveUserAgent(req),
      uaHash: null,
      referer: deriveReferer(req),
      acceptLanguage: deriveAcceptLanguage(req),
      host: deriveHost(req),
      sentryTraceId: deriveSentryTraceId(req),
      reason: proxyReasonFor(status),
    })]);
  } catch {
    // Telemetry must never change the caller's outcome.
  }
}

const TIMEOUT_MS = 15_000;
const SSE_CONNECT_TIMEOUT_MS = 10_000;
const DNS_RESOLUTION_TIMEOUT_MS = 3_000;
const DNS_JSON_ENDPOINT = 'https://cloudflare-dns.com/dns-query';
// Production waits up to 12s for an SSE RPC response. The node test runner sets
// NODE_TEST_CONTEXT; an SSE mock that closes its stream before the proxy
// registers its RPC deferred would otherwise stall the suite for that full
// window. Shorten it under the test runner only — the routing/SSRF tests still
// exercise the timeout→reject (504) path, just without the wall-clock stall.
const SSE_RPC_TIMEOUT_MS = process.env.NODE_TEST_CONTEXT ? 200 : 12_000;
const MCP_PROTOCOL_VERSION = '2025-03-26';

function withProxyNoStore(headers: Record<string, string> = {}): Record<string, string> {
  return { ...headers, 'Cache-Control': 'no-store' };
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata',
  'metadata.internal',
  'metadata.google.internal',
  'instance-data',
  'computemetadata',
  'link-local.s3.amazonaws.com',
  '169.254.169.254',
]);

const TEST_RESOLVER_KEY = Symbol.for('worldmonitor.mcpProxy.resolveHostnameForTest');

function getResolveHostnameForTest() {
  if (!process.env.NODE_TEST_CONTEXT) return null;
  const resolver = globalThis[TEST_RESOLVER_KEY];
  return typeof resolver === 'function' ? resolver : null;
}

class McpProxySsrfError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'McpProxySsrfError';
  }
}

export class McpProxyUpstreamError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'McpProxyUpstreamError';
    // HTTP status the remote MCP server answered with, when it answered.
    this.upstreamStatus = options?.upstreamStatus ?? null;
    // The remote server answered the request with a JSON-RPC `error` object
    // (HTTP 200). `upstreamRpcCode` carries its numeric code for the audit
    // log; the message is caller-chosen server output and is not retained.
    const rpcError = options?.upstreamRpcError;
    this.upstreamRpcRejected = rpcError !== undefined && rpcError !== null;
    this.upstreamRpcCode = Number.isInteger(rpcError?.code) ? rpcError.code : null;
  }
}

/** The remote server answered `{ error }` for `step` — its decision, carried whole. */
function upstreamRpcRejection(step, rpcError) {
  return new McpProxyUpstreamError(`${step} error: MCP server rejected request`, { upstreamRpcError: rpcError });
}

// The remote server refused the CALLER: its credentials (a panel saved without
// its key, an expired token) or its quota (429, a keyless panel polling past
// the free tier). That is the caller's configuration, not a proxy defect, so
// it stays out of Sentry and lives in the audit log (WORLDMONITOR-172).
const UPSTREAM_CALLER_REJECTIONS = new Set([401, 403, 429]);

export function proxyFailureFor(error) {
  const message = error instanceof Error ? error.message : String(error);
  const isTimeout = (error instanceof Error && error.name === 'TimeoutError')
    || message.includes('TimeoutError')
    || message.includes('timed out');
  const isExpectedExternal = error instanceof McpProxyUpstreamError
    || error instanceof McpProxySsrfError
    || error instanceof ResponseBodyTooLargeError
    || error instanceof McpProxyJsonDepthError;
  return {
    isTimeout,
    level: isTimeout || isExpectedExternal ? 'warning' : 'error',
    // Sentry grouping key. Every proxy error class sets `this.name`, so this
    // separates expected upstream failures from unknown proxy defects.
    errorClass: isTimeout ? 'timeout' : (error instanceof Error ? error.name : 'Error'),
    // A JSON-RPC `error` answered on HTTP 200 is the same class as a 401/403:
    // the remote server's verdict on the caller's own request (a keyless panel
    // past its free quota, an unknown tool). One search.parallel.ai panel
    // produced 226 such events in two weeks (WORLDMONITOR-172 regrowth). The
    // audit log keeps the JSON-RPC code instead.
    report: !(error instanceof McpProxyUpstreamError
      && (UPSTREAM_CALLER_REJECTIONS.has(error.upstreamStatus) || error.upstreamRpcRejected)),
  };
}

// Resolve-then-connect in one step (GHSA-887j). The host is resolved through
// DoH and vetted here, and the socket is pinned to that vetted address through
// the dispatcher's lookup hook, so no later DNS answer can redirect it. The URL
// hostname still drives TLS SNI, certificate validation and Host; only the
// address is pinned. Every upstream request goes through this function.
async function fetchMcpUpstream(input, init) {
  const url = new URL(input);
  const { resolvedAddresses } = await assertServerUrlSafe(url, init?.signal);
  const dispatcher = pinnedDispatcher(resolvedAddresses);
  try {
    return await fetch(url.toString(), { ...init, dispatcher: new Dispatcher1Wrapper(dispatcher) });
  } catch (error) {
    if (proxyFailureFor(error).isTimeout) throw error;
    throw new McpProxyUpstreamError('MCP server request failed', { cause: error });
  } finally {
    // Graceful: an in-flight response body (an SSE stream) finishes first.
    // One dispatcher per request, so a pooled socket can never be handed to a
    // request whose own lookup it did not go through.
    dispatcher.close().catch(() => {});
  }
}

function pinnedDispatcher(resolvedAddresses) {
  // Prefer an A answer (Vercel Node functions egress over IPv4). Every
  // candidate was classified by assertServerUrlSafe; re-checking the one we
  // connect to keeps the pin self-contained.
  const address = resolvedAddresses.find((candidate) => !candidate.includes(':')) ?? resolvedAddresses[0];
  if (!address) throw new McpProxySsrfError('serverUrl DNS resolution returned no addresses');
  if (isBlockedResolvedAddress(address)) throwBlockedAddress(address);
  const family = address.includes(':') ? 6 : 4;
  return new Agent({ connect: { lookup: pinnedLookup(address, family) } });
}

// net.connect calls lookup with `{ all: true }` when autoSelectFamily is on (the
// Node default) and with the single-address callback otherwise. Answer both, so
// a change of Node default cannot silently unpin the socket.
function pinnedLookup(address, family) {
  return (_hostname, options, callback) => {
    const done = typeof options === 'function' ? options : callback;
    if (options && typeof options === 'object' && options.all) done(null, [{ address, family }]);
    else done(null, address, family);
  };
}

// Generic message surfaced to the caller when a serverUrl resolves to a
// private/reserved address. The specific blocked IP is deliberately NOT echoed
// back: returning it turns the proxy into an address oracle (the caller could
// enumerate internal IPs by observing which hostnames get blocked). SSRF review
// finding — log the concrete IP server-side for debugging, tell the caller only
// that the host is disallowed.
const SSRF_BLOCKED_PUBLIC_MESSAGE = 'serverUrl host is not allowed';

function throwBlockedAddress(blockedAddress) {
  // Server-side audit/debug log with the concrete blocked address. This is the
  // only place the resolved internal IP appears; it never reaches the response.
  console.error('[mcp-proxy]', {
    event: 'mcp_proxy_ssrf_blocked',
    ts: new Date().toISOString(),
    blocked_address: blockedAddress,
  });
  throw new McpProxySsrfError(SSRF_BLOCKED_PUBLIC_MESSAGE);
}

async function resolveDnsJson(hostname, recordType, signal) {
  const url = new URL(DNS_JSON_ENDPOINT);
  url.searchParams.set('name', hostname);
  url.searchParams.set('type', recordType);
  const dnsTimeout = AbortSignal.timeout(DNS_RESOLUTION_TIMEOUT_MS);
  const response = await fetch(url.toString(), {
    headers: {
      Accept: 'application/dns-json',
      'User-Agent': 'WorldMonitor-MCP-Proxy/1.0',
    },
    signal: signal ? anyAbortSignal([signal, dnsTimeout]) : dnsTimeout,
  });
  if (!response.ok) {
    throw new Error(`DNS ${recordType} lookup failed: HTTP ${response.status}`);
  }
  const data = await response.json();
  if (data?.Status !== 0) {
    throw new Error(`DNS ${recordType} lookup failed: status ${data?.Status}`);
  }
  const expectedType = recordType === 'A' ? 1 : 28;
  return (Array.isArray(data?.Answer) ? data.Answer : [])
    .filter(answer => answer?.type === expectedType && typeof answer?.data === 'string')
    .map(answer => answer.data);
}

async function defaultResolveHostname(hostname, signal) {
  const resolveHostnameForTest = getResolveHostnameForTest();
  if (resolveHostnameForTest) return resolveHostnameForTest(hostname, signal);
  const records = await Promise.all([
    resolveDnsJson(hostname, 'A', signal),
    resolveDnsJson(hostname, 'AAAA', signal),
  ]);
  return records.flat();
}

async function assertServerUrlSafe(url, signal) {
  signal?.throwIfAborted();
  const hostname = url.hostname.toLowerCase();
  if (BLOCKED_HOSTNAMES.has(hostname)) {
    throw new McpProxySsrfError('serverUrl hostname is blocked');
  }
  if (isBlockedResolvedAddress(hostname)) {
    throwBlockedAddress(hostname);
  }

  let resolvedAddresses;
  try {
    resolvedAddresses = await defaultResolveHostname(hostname, signal);
  } catch (error) {
    signal?.throwIfAborted();
    throw new McpProxySsrfError('serverUrl DNS resolution failed', { cause: error });
  }
  signal?.throwIfAborted();

  if (!resolvedAddresses.length) {
    throw new McpProxySsrfError('serverUrl DNS resolution returned no addresses');
  }

  const blocked = resolvedAddresses.find(isBlockedResolvedAddress);
  if (blocked) {
    throwBlockedAddress(blocked);
  }

  return { url, resolvedAddresses };
}

function buildInitPayload() {
  return {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'worldmonitor', version: '1.0' },
    },
  };
}

async function validateServerUrl(raw) {
  let url;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== 'https:') return null;
  try {
    return (await assertServerUrlSafe(url)).url;
  } catch {
    return null;
  }
}

// Cloud-metadata gate headers (GHSA-887j defence in depth): GCP
// `Metadata-Flavor: Google`, Azure `Metadata: true`, AWS IMDSv2
// `X-aws-ec2-metadata-token[-ttl-seconds]`. The socket pin already keeps a
// rebind off 169.254.169.254; never forwarding these means a credentialed
// metadata request cannot be assembled even if the pin were bypassed. Matched
// case-insensitively.
const DENIED_FORWARD_HEADERS = new Set([
  'metadata-flavor',
  'metadata',
  'x-aws-ec2-metadata-token',
  'x-aws-ec2-metadata-token-ttl-seconds',
]);

// Hop-by-hop, authority and transport headers a caller must never set on the
// upstream request. Edge's fetch() dropped them silently as forbidden header
// names. Node's fetch forwards TE, Trailer and Proxy-* as given and throws on
// Transfer-Encoding, Keep-Alive, Upgrade, Expect and a mismatched
// Content-Length, so without this filter a caller header could smuggle
// transport semantics or fail an otherwise valid request.
const HOP_BY_HOP_FORWARD_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'te',
  'trailer',
  'upgrade',
  'expect',
  'accept-encoding',
]);

function isForbiddenForwardHeader(lowerName) {
  return DENIED_FORWARD_HEADERS.has(lowerName)
    || HOP_BY_HOP_FORWARD_HEADERS.has(lowerName)
    || lowerName.startsWith('proxy-');
}

function buildHeaders(customHeaders) {
  const h = {
    'Content-Type': 'application/json',
    'Accept': 'application/json, text/event-stream',
    'User-Agent': 'WorldMonitor-MCP-Proxy/1.0',
  };
  if (customHeaders && typeof customHeaders === 'object') {
    for (const [k, v] of Object.entries(customHeaders)) {
      if (typeof k === 'string' && typeof v === 'string') {
        // Strip CRLF to prevent header injection
        const safeKey = k.replace(/[\r\n]/g, '');
        const safeVal = v.replace(/[\r\n]/g, '');
        if (safeKey && !isForbiddenForwardHeader(safeKey.trim().toLowerCase())) {
          h[safeKey] = safeVal;
        }
      }
    }
  }
  return h;
}

// --- Streamable HTTP transport (MCP 2025-03-26) ---

// Bounded redirect follow. `redirect: 'manual'` below stays load-bearing: each
// dispatch vets and pins only the host it was given, so letting `fetch()`
// follow a redirect on its own would let an upstream bounce this proxy onto an
// unvetted address. So we follow at most ONE hop by hand, and the next
// dispatch vets and pins the Location's host the same way.
//
// Vendors do move a published MCP endpoint and leave a permanent redirect
// behind (a shipped preset went dark this way — every call died on the 308
// rather than the one-line move the vendor intended).
const MAX_REDIRECT_HOPS = 1;

// Only method-preserving redirects are followed. 301/302/303 permit a client to
// rewrite the request to GET, which is meaningless for JSON-RPC and would
// silently turn a tools/call into a bodyless GET.
const METHOD_PRESERVING_REDIRECTS = new Set([307, 308]);

// Headers that may cross an origin boundary. Everything else this proxy is
// carrying is caller-supplied credential material (the Alpha Vantage, Datadog
// and Slack presets all send a Bearer token; Mcp-Session-Id is a session
// credential minted by the *previous* origin), and an upstream chooses the
// redirect target — forwarding those to whatever host it names in a Location
// header would hand the caller's key to a third party. This is an allowlist on
// purpose: a denylist of known-sensitive header names is exactly the
// name-shaped trampoline that cannot match the spelling it has not seen.
const CROSS_ORIGIN_SAFE_HEADERS = new Set(['content-type', 'accept', 'user-agent']);

function redirectTargetFor(response, fromUrl) {
  const location = response.headers.get('location');
  if (!location) return null;
  let next;
  try {
    next = new URL(location, fromUrl);
  } catch {
    return null;
  }
  // assertServerUrlSafe vets the host but not the scheme, and the entry-point
  // https check in validateServerUrl never sees a redirect target — so a
  // downgrade to http:// has to be refused right here.
  if (next.protocol !== 'https:') return null;
  return next;
}

function stripToCrossOriginSafeHeaders(headers) {
  const out = {};
  for (const [key, value] of Object.entries(headers)) {
    if (CROSS_ORIGIN_SAFE_HEADERS.has(key.toLowerCase())) out[key] = value;
  }
  return out;
}

async function postJson(url, body, headers, sessionId) {
  const h = { ...headers };
  if (sessionId) h['Mcp-Session-Id'] = sessionId;
  const payload = JSON.stringify(body);
  let target = url;
  let outboundHeaders = h;
  // ONE deadline for the whole exchange, not one per hop — a per-hop signal
  // would quietly hand a redirecting upstream twice the budget every other
  // dispatch gets.
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  for (let hop = 0; ; hop++) {
    signal.throwIfAborted();
    const resp = await fetchMcpUpstream(target.toString(), {
      method: 'POST',
      headers: outboundHeaders,
      body: payload,
      redirect: 'manual',
      signal,
    });
    if (hop >= MAX_REDIRECT_HOPS || !METHOD_PRESERVING_REDIRECTS.has(resp.status)) {
      return { response: resp, url: target, headers: outboundHeaders };
    }
    const next = redirectTargetFor(resp, target);
    // An unfollowable redirect (no Location, unparseable, or an http://
    // downgrade) is returned as-is so the caller still reports the upstream
    // status it actually got, exactly as before this hop existed.
    if (!next) return { response: resp, url: target, headers: outboundHeaders };
    await cancelResponseBody(resp);
    if (next.origin !== target.origin) outboundHeaders = stripToCrossOriginSafeHeaders(outboundHeaders);
    target = next;
  }
}

async function cancelResponseBody(response) {
  await response.body?.cancel().catch(() => {});
}

async function parseJsonRpcResponse(resp) {
  try {
    const body = await readBoundedResponseBody(resp, MAX_MCP_PROXY_RESPONSE_BYTES, undefined, 'MCP server response');
    const text = new TextDecoder().decode(body);
    const ct = resp.headers.get('content-type') || '';
    if (ct.includes('text/event-stream')) {
      const lines = text.split('\n');
      for (const line of lines) {
        if (line.startsWith('data: ')) {
          try {
            const parsed = parseMcpProxyJson(line.slice(6));
            if (parsed.result !== undefined || parsed.error !== undefined) return parsed;
          } catch (error) {
            if (error instanceof McpProxyJsonDepthError) throw error;
          }
        }
      }
      throw new McpProxyUpstreamError('No result found in SSE response');
    }
    return parseMcpProxyJson(text);
  } catch (error) {
    if (error instanceof McpProxyUpstreamError
      || error instanceof ResponseBodyTooLargeError
      || error instanceof McpProxyJsonDepthError
      || proxyFailureFor(error).isTimeout) throw error;
    throw new McpProxyUpstreamError('Invalid MCP server response', { cause: error });
  }
}

async function sendInitialized(serverUrl, headers, sessionId) {
  try {
    const { response } = await postJson(serverUrl, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
      params: {},
    }, headers, sessionId);
    await cancelResponseBody(response);
  } catch (error) {
    if (error instanceof McpProxySsrfError) throw error;
    /* non-fatal */
  }
}

async function mcpListTools(serverUrl, customHeaders) {
  const { response: initResp, url: sessionUrl, headers } = await postJson(
    serverUrl, buildInitPayload(), buildHeaders(customHeaders), null,
  );
  if (!initResp.ok) throw new McpProxyUpstreamError(`Initialize failed: HTTP ${initResp.status}`, { upstreamStatus: initResp.status });
  const sessionId = initResp.headers.get('Mcp-Session-Id') || initResp.headers.get('mcp-session-id');
  const initData = await parseJsonRpcResponse(initResp);
  if (initData.error) throw upstreamRpcRejection('Initialize', initData.error);
  await sendInitialized(sessionUrl, headers, sessionId);
  const { response: listResp } = await postJson(sessionUrl, {
    jsonrpc: '2.0', id: 2, method: 'tools/list', params: {},
  }, headers, sessionId);
  if (!listResp.ok) throw new McpProxyUpstreamError(`tools/list failed: HTTP ${listResp.status}`, { upstreamStatus: listResp.status });
  const listData = await parseJsonRpcResponse(listResp);
  if (listData.error) throw upstreamRpcRejection('tools/list', listData.error);
  return listData.result?.tools || [];
}

async function mcpCallTool(serverUrl, toolName, toolArgs, customHeaders) {
  const { response: initResp, url: sessionUrl, headers } = await postJson(
    serverUrl, buildInitPayload(), buildHeaders(customHeaders), null,
  );
  if (!initResp.ok) throw new McpProxyUpstreamError(`Initialize failed: HTTP ${initResp.status}`, { upstreamStatus: initResp.status });
  const sessionId = initResp.headers.get('Mcp-Session-Id') || initResp.headers.get('mcp-session-id');
  const initData = await parseJsonRpcResponse(initResp);
  if (initData.error) throw upstreamRpcRejection('Initialize', initData.error);
  await sendInitialized(sessionUrl, headers, sessionId);
  const { response: callResp } = await postJson(sessionUrl, {
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: toolName, arguments: toolArgs || {} },
  }, headers, sessionId);
  if (!callResp.ok) throw new McpProxyUpstreamError(`tools/call failed: HTTP ${callResp.status}`, { upstreamStatus: callResp.status });
  const callData = await parseJsonRpcResponse(callResp);
  if (callData.error) throw upstreamRpcRejection('tools/call', callData.error);
  return callData.result;
}

// --- SSE transport (HTTP+SSE, older MCP spec) ---
// Servers whose URL path ends with /sse use this protocol:
//   1. Client GETs the SSE URL — server opens a stream and emits an `endpoint` event
//      containing the URL where the client should POST JSON-RPC messages.
//   2. Client POSTs JSON-RPC to that endpoint URL.
//   3. Server sends responses on the same SSE stream as `data:` lines.

function isSseTransport(url) {
  const p = url.pathname;
  return p === '/sse' || p.endsWith('/sse');
}

function makeDeferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  // The read loop or the RPC timer can reject this before its owner reaches
  // `await promise` (send() is still awaiting the POST). Mark it handled so
  // Node never reports an unhandled rejection; the later await still throws.
  promise.catch(() => {});
  return { promise, resolve, reject };
}

class SseSession {
  constructor(sseUrl, headers) {
    this._sseUrl = sseUrl;
    const url = new URL(sseUrl);
    this._originHost = url.host;
    this._originProtocol = url.protocol;
    this._headers = headers;
    this._endpointUrl = null;
    this._endpointDeferred = makeDeferred();
    this._pending = new Map(); // rpc id -> deferred
    this._reader = null;
    this._terminalError = null;
  }

  async connect() {
    const resp = await fetchMcpUpstream(this._sseUrl, {
      headers: { ...this._headers, Accept: 'text/event-stream', 'Cache-Control': 'no-cache' },
      redirect: 'manual',
      signal: AbortSignal.timeout(SSE_CONNECT_TIMEOUT_MS),
    });
    if (!resp.ok) throw new McpProxyUpstreamError(`SSE connect HTTP ${resp.status}`, { upstreamStatus: resp.status });
    if (!resp.body) throw new McpProxyUpstreamError('SSE connect response had no body');
    this._reader = resp.body.getReader();
    this._startReadLoop();
    await this._endpointDeferred.promise;
  }

  _startReadLoop() {
    const dec = new TextDecoder();
    let buf = '';
    let eventType = '';
    let bytesRead = 0;
    const reader = this._reader;

    const rejectSession = async (error) => {
      this._terminalError = error;
      this._endpointDeferred.reject(error);
      for (const [, deferred] of this._pending) deferred.reject(error);
      this._pending.clear();
      await reader.cancel().catch(() => {});
    };

    (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            const error = new McpProxyUpstreamError(
              this._endpointUrl ? 'SSE stream closed' : 'SSE stream closed before endpoint event',
            );
            this._terminalError = error;
            this._endpointDeferred.reject(error);
            for (const [, d] of this._pending) d.reject(error);
            this._pending.clear();
            break;
          }
          bytesRead += value?.byteLength ?? 0;
          if (bytesRead > MAX_MCP_PROXY_RESPONSE_BYTES) {
            throw new ResponseBodyTooLargeError(MAX_MCP_PROXY_RESPONSE_BYTES, 'MCP server response');
          }
          buf += dec.decode(value, { stream: true });
          const lines = buf.split('\n');
          buf = lines.pop() ?? '';
          for (const line of lines) {
            if (line.startsWith('event: ')) {
              eventType = line.slice(7).trim();
            } else if (line.startsWith('data: ')) {
              const data = line.slice(6).trim();
              if (eventType === 'endpoint') {
                // Resolve endpoint URL (relative path or absolute) then re-validate
                // to prevent SSRF: a malicious server could emit an RFC1918 address.
                let resolved;
                try {
                  resolved = new URL(data, this._sseUrl);
                } catch {
                  this._endpointDeferred.reject(new McpProxyUpstreamError('SSE endpoint event contains invalid URL'));
                  return;
                }
                if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') {
                  this._endpointDeferred.reject(new McpProxyUpstreamError('SSE endpoint protocol not allowed'));
                  return;
                }
                if (BLOCKED_HOSTNAMES.has(resolved.hostname.toLowerCase()) || isBlockedResolvedAddress(resolved.hostname)) {
                  this._endpointDeferred.reject(new McpProxyUpstreamError('SSE endpoint host is blocked'));
                  return;
                }
                // Pin endpoint to the same host as the original SSE URL to
                // prevent a malicious server from redirecting via the endpoint
                // event to an internal host (DNS rebinding / SSRF).
                if (resolved.host !== this._originHost || resolved.protocol !== this._originProtocol) {
                  this._endpointDeferred.reject(
                    new McpProxyUpstreamError('SSE endpoint host or protocol does not match origin server'),
                  );
                  return;
                }
                this._endpointUrl = resolved.toString();
                this._endpointDeferred.resolve();
              } else {
                try {
                  const msg = parseMcpProxyJson(data);
                  if (msg.id !== undefined) {
                    const d = this._pending.get(msg.id);
                    if (d) { this._pending.delete(msg.id); d.resolve(msg); }
                  }
                } catch (error) {
                  if (error instanceof McpProxyJsonDepthError) throw error;
                }
              }
              eventType = '';
            }
          }
        }
      } catch (err) {
        await rejectSession(err);
      }
    })();
  }

  async send(id, method, params) {
    if (this._terminalError) throw this._terminalError;
    const deferred = makeDeferred();
    this._pending.set(id, deferred);
    const timer = setTimeout(() => {
      if (this._pending.has(id)) {
        this._pending.delete(id);
        deferred.reject(new McpProxyUpstreamError(`RPC ${method} timed out`));
      }
    }, SSE_RPC_TIMEOUT_MS);
    try {
      const postResp = await fetchMcpUpstream(this._endpointUrl, {
        method: 'POST',
        headers: { ...this._headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        redirect: 'manual',
        signal: AbortSignal.timeout(SSE_RPC_TIMEOUT_MS),
      });
      await cancelResponseBody(postResp);
      if (!postResp.ok) {
        this._pending.delete(id);
        throw new McpProxyUpstreamError(`${method} POST HTTP ${postResp.status}`, { upstreamStatus: postResp.status });
      }
      return await deferred.promise;
    } catch (err) {
      this._pending.delete(id);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async notify(method, params) {
    const response = await fetchMcpUpstream(this._endpointUrl, {
      method: 'POST',
      headers: { ...this._headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method, params }),
      redirect: 'manual',
      signal: AbortSignal.timeout(5_000),
    }).catch(() => null);
    if (response) await cancelResponseBody(response);
  }

  close() {
    this._reader?.cancel().catch(() => {});
  }
}

async function mcpListToolsSse(serverUrl, customHeaders) {
  const headers = buildHeaders(customHeaders);
  const session = new SseSession(serverUrl.toString(), headers);
  try {
    await session.connect();
    const initResp = await session.send(1, 'initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'worldmonitor', version: '1.0' },
    });
    if (initResp.error) throw upstreamRpcRejection('Initialize', initResp.error);
    await session.notify('notifications/initialized', {});
    const listResp = await session.send(2, 'tools/list', {});
    if (listResp.error) throw upstreamRpcRejection('tools/list', listResp.error);
    return listResp.result?.tools || [];
  } finally {
    session.close();
  }
}

async function mcpCallToolSse(serverUrl, toolName, toolArgs, customHeaders) {
  const headers = buildHeaders(customHeaders);
  const session = new SseSession(serverUrl.toString(), headers);
  try {
    await session.connect();
    const initResp = await session.send(1, 'initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'worldmonitor', version: '1.0' },
    });
    if (initResp.error) throw upstreamRpcRejection('Initialize', initResp.error);
    await session.notify('notifications/initialized', {});
    const callResp = await session.send(2, 'tools/call', { name: toolName, arguments: toolArgs || {} });
    if (callResp.error) throw upstreamRpcRejection('tools/call', callResp.error);
    return callResp.result;
  } finally {
    session.close();
  }
}

// --- Request handler ---

interface ProxyMeta {
  targetHost: string;
  targetPath: string;
  headerNames: string[];
}

function captureMeta(serverUrl: URL, customHeaders: unknown, meta: ProxyMeta): void {
  meta.targetHost = serverUrl.hostname;
  meta.targetPath = serverUrl.pathname;
  meta.headerNames = Object.keys((customHeaders as Record<string, unknown>) || {})
    .filter((k) => typeof k === 'string' && !k.includes('\r') && !k.includes('\n'))
    .sort();
}

async function handleListTools(req: Request, cors: Record<string, string>, meta: ProxyMeta): Promise<Response> {
  const url = new URL(req.url);
  const rawServer = url.searchParams.get('serverUrl');
  if (url.searchParams.has('headers')) {
    return jsonResponse({ error: 'Use POST tools/list with customHeaders in the JSON body' }, 400, cors);
  }
  if (!rawServer) return jsonResponse({ error: 'Missing serverUrl' }, 400, cors);
  const serverUrl = await validateServerUrl(rawServer);
  if (!serverUrl) return jsonResponse({ error: 'Invalid serverUrl' }, 400, cors);
  const customHeaders = {};
  captureMeta(serverUrl, customHeaders, meta);
  const tools = isSseTransport(serverUrl)
    ? await mcpListToolsSse(serverUrl, customHeaders)
    : await mcpListTools(serverUrl, customHeaders);
  return jsonResponse({ tools }, 200, cors);
}

async function handleCallTool(req: Request, cors: Record<string, string>, meta: ProxyMeta): Promise<Response> {
  let body;
  try {
    const bodyBytes = await readBoundedRequestBody(req, MAX_JSON_RPC_BODY_BYTES);
    body = parseMcpProxyJson(new TextDecoder().decode(bodyBytes));
  } catch (err) {
    if (err instanceof RequestBodyTooLargeError) {
      return jsonResponse({ error: err.message }, 413, cors);
    }
    if (err instanceof McpProxyJsonDepthError) {
      return jsonResponse({ error: err.message }, 400, cors);
    }
    return jsonResponse({ error: 'Invalid JSON' }, 400, cors);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonResponse({ error: 'Invalid JSON' }, 400, cors);
  }
  const { serverUrl: rawServer, toolName, toolArgs, customHeaders, action } = body;
  if (!rawServer) return jsonResponse({ error: 'Missing serverUrl' }, 400, cors);
  if (action !== undefined && action !== 'tools/list') return jsonResponse({ error: 'Invalid action' }, 400, cors);
  if (action !== 'tools/list' && !toolName) return jsonResponse({ error: 'Missing toolName' }, 400, cors);
  const serverUrl = await validateServerUrl(rawServer);
  if (!serverUrl) return jsonResponse({ error: 'Invalid serverUrl' }, 400, cors);
  captureMeta(serverUrl, customHeaders, meta);
  if (action === 'tools/list') {
    const tools = isSseTransport(serverUrl)
      ? await mcpListToolsSse(serverUrl, customHeaders || {})
      : await mcpListTools(serverUrl, customHeaders || {});
    return jsonResponse({ tools }, 200, cors);
  }
  const result = isSseTransport(serverUrl)
    ? await mcpCallToolSse(serverUrl, toolName, toolArgs || {}, customHeaders || {})
    : await mcpCallTool(serverUrl, toolName, toolArgs || {}, customHeaders || {});
  return jsonResponse({ result }, 200, cors);
}

export async function handler(req, ctx) {
  const startedAt = Date.now();
  if (isDisallowedOrigin(req)) {
    emitProxyUsage(req, 403, Date.now() - startedAt, ctx);
    return new Response('Forbidden', { status: 403, headers: withProxyNoStore() });
  }

  const cors = withProxyNoStore(getCorsHeaders(req, 'GET, POST, OPTIONS'));
  // No emit: see emitProxyUsage — a static 204 preflight carries no signal.
  if (req.method === 'OPTIONS')
    return new Response(null, { status: 204, headers: cors });

  // Auth gate (issue #3723). The proxy can relay arbitrary customHeaders
  // (Authorization, API keys) to any public MCP server under WorldMonitor's
  // outbound IP, and consume our outbound-IP reputation / quota — so the
  // gate must accept ONLY paying / authorised callers.
  //
  // Pre-this-PR the endpoint was open. The first cut accepted wms_
  // anonymous session tokens which are freely mintable via /api/wm-session
  // → two-step bypass. The second cut went enterprise-key-only via
  // validateApiKey forceKey:true, which broke the Pro "Connect MCP" UI
  // for normal web Pro users (no enterprise key path).
  //
  // resolvePremiumCallerIdentity is the project's canonical premium-caller check. It
  // accepts: enterprise key (WORLDMONITOR_VALID_KEYS), wm_ user API key
  // (Convex-validated + entitlement check), and Clerk Pro Bearer JWT
  // (role==='pro' or entitlement tier>=1). It rejects wms_ session tokens
  // by requiring keyCheck.required === true (wms_ short-circuits at
  // required:false). isDisallowedOrigin already blocked cross-origin
  // browser callers; this closes the curl + wms_ farm paths too.
  //
  // Pair: src/components/McpConnectModal.ts + McpDataPanel.ts must use
  // premiumFetch (not plain fetch) so the renderer attaches the Bearer
  // for Pro users; /api/mcp-proxy is now in PREMIUM_RPC_PATHS for that
  // path-gated injection.
  const callerIdentity = await resolvePremiumCallerIdentity(req);
  if (!callerIdentity.isPremium && callerIdentity.desktopClientDenied) {
    // The owner has Pro; a script reusing their desktop key needs an API plan.
    emitProxyUsage(req, 403, Date.now() - startedAt, ctx);
    return jsonResponse({ error: DESKTOP_KEY_CLIENT_ERROR }, 403, cors);
  }
  if (!callerIdentity.isPremium) {
    emitProxyUsage(req, 401, Date.now() - startedAt, ctx);
    return jsonResponse({ error: 'Pro authentication required' }, 401, cors);
  }

  const started = Date.now();
  const proofDenied = checkIpScopedEdgeProof(req, cors);
  if (proofDenied) {
    emitProxyUsage(req, proofDenied.status, Date.now() - startedAt, ctx);
    return proofDenied;
  }

  // Per-account desktop-key meter (plan 2026-10-25-001, KTD6 / R6). This edge
  // is not served by the gateway, so nothing upstream has charged the owner's
  // daily ceiling and burst bucket; charge them here with the same contract
  // (429 with Retry-After, degraded 503) before any upstream work is done.
  if (callerIdentity.kind === 'desktop-key') {
    const budget = await chargeDesktopKeyBudget({
      userId: callerIdentity.userId,
      entitlement: callerIdentity.desktopKeyMeter,
      pipeline: (cmds) => runRedisPipeline(cmds),
    });
    if (!budget.ok) {
      emitProxyUsage(req, budget.status, Date.now() - startedAt, ctx, callerIdentity);
      return desktopKeyBudgetResponse(budget, withProxyNoStore(cors));
    }
  }
  const ip = getClientIp(req);
  const meta: ProxyMeta = { targetHost: '', targetPath: '', headerNames: [] };

  // Per-IP rate limit (#3805). Runs AFTER auth/CORS so unauthenticated and
  // cross-origin callers are still rejected first (cheaper to short-circuit
  // without a Redis round-trip). This endpoint is already premium-auth gated,
  // so Redis-degraded scoped limits intentionally stay availability-first;
  // checkScopedRateLimit logs/Sentry-captures the degraded path.
  const scoped = await checkScopedRateLimit(RATE_LIMIT_SCOPE, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW, rateLimitKeyForIp(ip));
  if (!scoped.allowed) {
    const retryAfter = Math.max(1, Math.ceil((scoped.reset - Date.now()) / 1000));
    logProxyCall({
      ip,
      target_host: meta.targetHost,
      target_path: meta.targetPath,
      method: req.method,
      header_names: meta.headerNames,
      status: 429,
      duration_ms: Date.now() - started,
    });
    emitProxyUsage(req, 429, Date.now() - startedAt, ctx, callerIdentity);
    // JSON-RPC -32029 mirrors api/mcp.ts; HTTP 429 + Retry-After follows the
    // shared rate-limit response shape.
    return new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: RATE_LIMIT_ERROR_CODE, message: `Rate limit exceeded. Max ${RATE_LIMIT_MAX} requests per ${RATE_LIMIT_WINDOW} per IP.` },
      }),
      {
        status: 429,
        headers: withProxyNoStore({
          'Content-Type': 'application/json',
          'X-RateLimit-Limit': String(scoped.limit),
          'X-RateLimit-Remaining': '0',
          'X-RateLimit-Reset': String(scoped.reset),
          'Retry-After': String(retryAfter),
          ...cors,
        }),
      },
    );
  }

  let response: Response;
  let upstreamStatus: number | null = null;
  let upstreamRpcCode: number | null = null;
  try {
    if (req.method === 'GET') {
      response = await handleListTools(req, cors, meta);
    } else if (req.method === 'POST') {
      response = await handleCallTool(req, cors, meta);
    } else {
      response = jsonResponse({ error: 'Method not allowed' }, 405, { ...cors, Allow: 'GET, POST, OPTIONS' });
    }
  } catch (err) {
    const msg = err instanceof McpProxyUpstreamError
      || err instanceof McpProxySsrfError
      || err instanceof ResponseBodyTooLargeError
      || err instanceof McpProxyJsonDepthError
      ? err.message : 'MCP proxy request failed';
    const failure = proxyFailureFor(err);
    if (err instanceof McpProxyUpstreamError) {
      upstreamStatus = err.upstreamStatus;
      upstreamRpcCode = err.upstreamRpcCode;
    }
    // Until now this catch swallowed EVERY handler fault into a 422/422-shaped
    // JSON body with no Sentry event, so a genuine proxy defect was visible
    // only to the caller who hit it. Capture it.
    //
    // Expected upstream transport/protocol failures are the remote MCP server's
    // outcome, not our defect, so they report at `warning`. Unknown failures
    // stay at `error` so real proxy defects remain actionable.
    //
    // targetHost is caller-supplied, so it rides in `extra`, never a tag —
    // an attacker-controlled tag value would shred Sentry's tag cardinality.
    if (failure.report) {
      captureSilentError(new Error(failure.isTimeout ? 'MCP server timed out' : msg), {
        tags: { route: 'api/mcp-proxy', step: 'proxy-dispatch' },
        fingerprint: ['api/mcp-proxy', 'proxy-dispatch', failure.errorClass],
        extra: { target_host: meta.targetHost, target_path: meta.targetPath, method: req.method },
        level: failure.level,
        ctx,
      });
    }
    // Return 422 (not 502) so Cloudflare proxy does not replace our JSON body with its own HTML error page
    //
    // The 504 is OUR relay of the remote MCP server's timeout, already captured
    // above at warning. `X-Wm-Upstream-Timeout` lets premium-fetch's origin-5xx
    // canary skip it instead of re-reporting it from every browser as an
    // origin `API 504` error (WORLDMONITOR-17A). Exposed cross-origin via
    // EXPOSED_HEADERS in api/_cors.js.
    response = jsonResponse(
      { error: failure.isTimeout ? 'MCP server timed out' : msg },
      failure.isTimeout ? 504 : 422,
      failure.isTimeout ? { ...cors, 'X-Wm-Upstream-Timeout': '1' } : cors,
    );
  }

  logProxyCall({
    ip,
    target_host: meta.targetHost,
    target_path: meta.targetPath,
    method: req.method,
    header_names: meta.headerNames,
    status: response.status,
    duration_ms: Date.now() - started,
    upstream_status: upstreamStatus,
    upstream_rpc_code: upstreamRpcCode,
  });
  emitProxyUsage(req, response.status, Date.now() - startedAt, ctx, callerIdentity);

  return response;
}

// The pinned-transport building blocks, for tests that prove on real sockets
// that the dispatcher connects to the vetted address and nowhere else.
export const __testing__ = { pinnedLookup, pinnedDispatcher };

export { handler as GET, handler as POST, handler as OPTIONS };
