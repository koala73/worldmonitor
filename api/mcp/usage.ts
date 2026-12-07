// #4866 — wm_api_usage emission for the MCP surface.
//
// /mcp rewrites straight to this handler and never passes server/gateway.ts,
// so before this module the endpoint had ZERO rows in Axiom: auth rejections,
// quota 429s, and successes were all invisible (the #4859 paying-customer
// diagnosis had to be reconstructed from REST-side rows). One RequestEvent is
// emitted per POST / SSE-replay GET via ctx.waitUntil, reusing the gateway's
// builders so the envelope is byte-compatible with REST rows and joinable on
// customer_id.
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
  type RequestReason,
  type WaitUntilCtx,
} from '../../server/_shared/usage';
import type { AuthKind } from '../../server/_shared/usage-identity';
import { TOOL_ALIASES } from './registry/index';
import { emitTelemetry } from './telemetry';
import type { McpAuthContext } from './types';

// Which stage of the /mcp funnel produced the terminal Response. Set by the
// handler at each return site; combined with the HTTP status it maps onto the
// closed RequestReason union without parsing response bodies.
export type McpPhase =
  | 'auth'       // credential resolution rejected (invalid key/bearer, backend down)
  | 'precheck'   // identity ok, entitlement/token pre-check rejected
  | 'billing'    // pre-check rejected with a billing-verification denial (#4770)
  | 'limit'      // per-minute rate limit or fail-closed free-tier limiter outage
  | 'dispatch'   // tools/call quota (429) / reservation unavailable (503)
  // Unparseable JSON-RPC envelope (HTTP 200 + -32600) OR an over-cap request
  // body rejected before parsing (HTTP 413 + -32600, #7406). Both map to
  // `malformed_request`, matching server/gateway.ts's F14 convention for
  // body-size rejections; the HTTP status on the same event separates them.
  | 'malformed'
  | 'transport'  // method/SSE-transport level (405, replay 4xx)
  | 'protocol_version' // MCP-Protocol-Version header names a version this server does not serve (400)
  | 'header_mismatch'  // 2026-07-28: a required request header is missing or disagrees with the body (-32020)
  | 'invalid_meta'     // 2026-07-28: a required per-request _meta field is missing or malformed (-32602)
  | 'method_not_found' // 2026-07-28: a removed or unknown method, answered 404 -32601
  | 'migration'  // a product-host alias was refused before auth or dispatch
  | 'refusal'    // HTTP 200 isError:true account/entitlement refusal or start_upgrade -32002 business refusal
  | 'ok';        // served (JSON-RPC-level errors still ride HTTP 200 → ok)

const REGISTERED_TOOL_NAMES: ReadonlySet<string> = TOOL_ALIASES.callableNames();

/**
 * JSON-RPC methods this transport serves — cardinality bound for rpc_method
 * (#8403 / Strix). Anything else collapses to `_unregistered` so client-minted
 * strings cannot inflate the Axiom dimension.
 */
const SERVED_RPC_METHODS: ReadonlySet<string> = new Set([
  'initialize',
  'notifications/initialized',
  'ping',
  'tools/list',
  'tools/call',
  'prompts/list',
  'prompts/get',
  'skills/list',
  'skills/get',
  'resources/list',
  'resources/templates/list',
  'resources/read',
  'logging/setLevel',
  // MCP 2026-07-28 (modern era only).
  'server/discover',
  'subscriptions/listen',
]);

/** Fixed bucket for methods outside SERVED_RPC_METHODS — one cardinality slot. */
const UNREGISTERED_RPC_METHOD = '_unregistered';

const REQUESTED_TOOL_PATTERN = /^[a-z0-9_.-]{1,64}$/;
/** Fixed bucket for a requested name outside REQUESTED_TOOL_PATTERN — one cardinality slot. */
const INVALID_REQUESTED_TOOL = '<invalid>';

/**
 * Reduce a client-chosen tool name to a log-safe identifier (#9431): trimmed,
 * lowercased, `[a-z0-9_.-]{1,64}`, or the fixed `<invalid>` bucket. Only the
 * name is ever recorded, never arguments or other request content.
 */
export function sanitizeRequestedTool(raw: unknown): string {
  if (typeof raw !== 'string') return INVALID_REQUESTED_TOOL;
  const name = raw.trim().toLowerCase();
  return REQUESTED_TOOL_PATTERN.test(name) ? name : INVALID_REQUESTED_TOOL;
}

/** Outcome of the tool that ran, mirrored from its mcp.toolcall line (#9431). */
export interface McpToolOutcome {
  errorKind: string | null;
  resultBytes: number;
  jmespathUsed: boolean;
}

const KNOWN_MCP_DENIAL_REASONS: ReadonlySet<string> = new Set([
  'no-account',
  'allowance-exhausted',
  'upgrade-required',
  'lapsed-subscription',
  'payment-failed',
  'quota-exceeded',
  'already-subscribed',
  'payment-in-progress',
  'switch-in-place',
  'pro-cancel-scheduled',
  'account-deletion-in-progress',
  'checkout-rate-limited',
]);

const KNOWN_MCP_OFFER_PLANS: ReadonlySet<string> = new Set([
  'pro_monthly',
  'pro_monthly_mcp',
  'pro_annual',
  'pro_business_monthly',
  'pro_business_annual',
  'api_starter',
  'api_starter_annual',
  'api_business',
  'api_business_annual',
]);

export interface McpUsage {
  phase: McpPhase;
  authKind: AuthKind;
  customerId: string | null;
  principalId: string | null;
  /** Numeric entitlement tier resolved by pre-checks (0 for free/anon, >= 1 for paid). */
  tier: number;
  /** Resolved entitlement planKey (e.g. 'free', 'pro_monthly', 'pro_monthly_mcp', 'api_starter'); null when unresolved/anon. */
  planKey: string | null;
  /** Bounded denial/refusal reason token when the request was refused; null otherwise. */
  denialReason: string | null;
  /** Bounded upgrade plan offered on a non-ChatGPT refusal; null on ChatGPT or non-refusal rows. */
  offerPlan: string | null;
  /** Set true for surfaces that must not emit (OPTIONS/HEAD, manifest GET). */
  skip: boolean;
  /** Served JSON-RPC method, or `_unregistered` / null (#8403 cardinality). */
  rpcMethod: string | null;
  /** tools/call name when it is callable (registry, alias, or retired); never raw client input (#8403). */
  toolName: string | null;
  /** Sanitized name of a tool the caller asked for that this server does not serve (#9431). */
  requestedTool: string | null;
  /** Set by recordToolCall when a tool ran; null otherwise (#9431). */
  toolOutcome: McpToolOutcome | null;
  /** MCP-Protocol-Version the client sent: a known revision, 'other', or null when absent. */
  protocolVersion: string | null;
  /** 'modern' once a request takes the 2026-07-28 per-request path (api/mcp/modern.ts). */
  era: McpEra;
  /** clientInfo.name the request declares, bounded by declaredClientName; null when it names none. */
  clientName: string | null;
  /** Enterprise contract account a tools/call charged; set by dispatch. */
  accountId?: string | null;
  /** That charge fell past the contract allowance (overage); set by dispatch. */
  overage?: boolean | null;
  /** Set true on refusal responses so legacy SSE streams never store them for Last-Event-ID replay. */
  noReplay?: boolean;
}

/** Protocol era of a request: initialize-based legacy, or 2026-07-28 modern. */
export type McpEra = 'legacy' | 'modern';

// Every published MCP revision. The header is client-chosen, so anything else
// collapses to 'other' to keep the Axiom dimension bounded (#8403). Add new
// revisions here when the spec publishes them.
const KNOWN_PROTOCOL_VERSIONS: ReadonlySet<string> = new Set([
  '2024-11-05',
  '2025-03-26',
  '2025-06-18',
  '2025-11-25',
  '2026-07-28',
]);

export function setUsageProtocolVersion(usage: McpUsage, header: string | null): void {
  usage.protocolVersion = header === null ? null : KNOWN_PROTOCOL_VERSIONS.has(header) ? header : 'other';
}

export function createMcpUsage(): McpUsage {
  return {
    phase: 'ok',
    authKind: 'anon',
    customerId: null,
    principalId: null,
    tier: 0,
    planKey: null,
    denialReason: null,
    offerPlan: null,
    skip: false,
    rpcMethod: null,
    toolName: null,
    requestedTool: null,
    toolOutcome: null,
    protocolVersion: null,
    era: 'legacy',
    clientName: null,
  };
}

export function setUsageEntitlement(
  usage: McpUsage,
  ent: { tier?: number; planKey?: string },
): void {
  if (typeof ent.tier === 'number' && Number.isFinite(ent.tier) && ent.tier >= 0) {
    usage.tier = ent.tier;
  }
  if (typeof ent.planKey === 'string' && ent.planKey.trim().length > 0) {
    usage.planKey = ent.planKey.trim().slice(0, 64);
  }
}

export function setUsageRefusal(
  usage: McpUsage | undefined,
  refusal: { denialReason: string; offerPlan?: string | null; phase?: McpPhase },
): void {
  if (!usage) return;
  if (refusal.phase) usage.phase = refusal.phase;
  usage.denialReason = KNOWN_MCP_DENIAL_REASONS.has(refusal.denialReason)
    ? refusal.denialReason
    : null;
  usage.offerPlan = typeof refusal.offerPlan === 'string' && KNOWN_MCP_OFFER_PLANS.has(refusal.offerPlan)
    ? refusal.offerPlan
    : null;
}

export function setUsageRpc(
  usage: McpUsage,
  method: string,
  toolCallName?: unknown,
): void {
  usage.rpcMethod = SERVED_RPC_METHODS.has(method) ? method : UNREGISTERED_RPC_METHOD;
  usage.requestedTool = null;
  if (usage.rpcMethod !== 'tools/call') {
    usage.toolName = null;
    return;
  }
  if (typeof toolCallName === 'string' && REGISTERED_TOOL_NAMES.has(toolCallName)) {
    usage.toolName = toolCallName;
    return;
  }
  usage.toolName = null;
  usage.requestedTool = sanitizeRequestedTool(toolCallName);
}

/** describe_tool answered `unknown_tool` for this name (#9431). */
export function setUsageDescribeMiss(usage: McpUsage, requestedName: unknown): void {
  usage.requestedTool = sanitizeRequestedTool(requestedName);
}

/** The mcp.toolcall line, keyed exactly as MCP_TOOLCALL_TELEMETRY_KEYS allows. */
export interface McpToolCallLine {
  tool: string;
  auth_kind: string;
  user_id: string;
  latency_ms: number;
  bytes_pre_jmespath: number;
  bytes_post_jmespath: number;
  jmespath_used: boolean;
  jmespath_failed: string | null;
  ok: boolean;
  error_kind?: 'client_4xx' | 'source_unavailable' | 'server_error';
  budget_exceeded: boolean;
}

/**
 * The one recording point for a tool that ran: emits the `mcp.toolcall`
 * console line and copies its outcome onto the request's wm_api_usage row,
 * so the two can never disagree (#9431).
 */
export function recordToolCall(usage: McpUsage | undefined, line: McpToolCallLine): void {
  emitTelemetry('mcp.toolcall', { ...line });
  if (!usage) return;
  usage.toolOutcome = {
    errorKind: line.error_kind ?? null,
    resultBytes: line.bytes_pre_jmespath,
    jmespathUsed: line.jmespath_used,
  };
}

/** Attribute the resolved principal. env_key principals are operator keys —
 *  never log raw key material; the hashed principal is already covered by the
 *  gateway's convention of leaving customer_id null for enterprise keys. */
export function setUsageContext(usage: McpUsage, context: McpAuthContext): void {
  if (context.kind === 'pro') {
    usage.authKind = 'mcp_oauth';
    usage.customerId = context.userId;
    usage.principalId = context.userId;
    return;
  }
  if (context.kind === 'user_key') {
    usage.authKind = 'user_api_key';
    usage.customerId = context.userId;
    usage.principalId = context.userId;
    return;
  }
  if (context.kind === 'free') {
    // U7: a free-tier caller is anonymous — no customer, no principal. Without
    // this arm it would fall through to `enterprise_api_key` below and every
    // free call would report as enterprise traffic in Axiom, corrupting the
    // one dataset the free tier is supposed to be measured by.
    usage.authKind = 'anon';
    usage.customerId = null;
    usage.principalId = null;
    return;
  }
  usage.authKind = 'enterprise_api_key';
}

export function mcpReasonFor(phase: McpPhase, status: number, denialReason?: string | null): RequestReason {
  switch (phase) {
    case 'auth':
      return status === 503 ? 'auth_unavailable' : 'auth_401';
    case 'precheck':
      return status === 503 ? 'auth_unavailable' : 'tier_403';
    case 'billing':
      // Mirrors server/gateway.ts's classification of the same denial: a
      // billing-verification 503 is provider-verification churn, not the
      // auth backend being unreachable — keeping it out of auth_unavailable
      // stops Axiom outage alerts from paging on ordinary billing states.
      return status === 503 ? 'billing_verification_503' : 'tier_403';
    case 'limit':
      return status === 503 ? 'rate_limit_degraded' : 'rate_limit_429';
    case 'dispatch':
      if (status === 429) return 'rate_limit_429';
      if (status === 503) return 'rate_limit_degraded';
      return 'ok';
    case 'refusal':
      switch (denialReason) {
        case 'allowance-exhausted':
          return 'mcp_refusal_allowance_exhausted';
        case 'payment-failed':
          return 'mcp_refusal_payment_failed';
        case 'quota-exceeded':
          return 'mcp_refusal_quota_exceeded';
        case 'lapsed-subscription':
          return 'mcp_refusal_lapsed_subscription';
        case 'already-subscribed':
        case 'payment-in-progress':
        case 'switch-in-place':
        case 'pro-cancel-scheduled':
        case 'account-deletion-in-progress':
        case 'checkout-rate-limited':
          return 'mcp_refusal_start_upgrade';
        default:
          return 'mcp_refusal_upgrade_required';
      }
    case 'malformed':
      return 'malformed_request';
    case 'transport':
      return status === 405 ? 'method_not_allowed' : 'malformed_request';
    case 'protocol_version':
      return 'unsupported_protocol_version';
    case 'header_mismatch':
      return 'header_mismatch';
    case 'invalid_meta':
      return 'invalid_request_meta';
    case 'method_not_found':
      return 'unknown_route';
    case 'migration':
      return 'canonical_endpoint_required';
    default:
      return 'ok';
  }
}

/**
 * Resolve response size for telemetry. A missing/invalid Content-Length is
 * unknown — return null. Never treat `Number(null) === 0` as a real size
 * (#8403): streamed/SSE MCP responses omit the header and used to land as
 * fake zeros next to genuinely empty bodies.
 */
export function resolveMcpResBytes(res: Response): number | null {
  const raw = res.headers.get('content-length');
  if (raw === null || raw === '') return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return parsed;
}

/**
 * Build + register the request event on ctx.waitUntil. Must NEVER throw or
 * delay the response — all failure modes are swallowed (emitUsageEvents
 * already no-ops without USAGE_TELEMETRY/token and circuit-breaks on sink
 * errors).
 */
export function emitMcpRequestEvent(
  req: Request,
  res: Response,
  usage: McpUsage,
  durationMs: number,
  ctx?: WaitUntilCtx,
): void {
  if (!ctx || usage.skip) return;
  try {
    const pathname = (() => {
      try { return new URL(req.url).pathname; } catch { return '/mcp'; }
    })();
    const event = buildRequestEvent({
      requestId: deriveRequestId(req),
      domain: 'mcp',
      route: pathname,
      method: req.method,
      status: res.status,
      durationMs,
      reqBytes: deriveReqBytes(req),
      resBytes: resolveMcpResBytes(res),
      customerId: usage.customerId,
      principalId: usage.principalId,
      authKind: usage.authKind,
      tier: usage.tier,
      planKey: usage.planKey,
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
      reason: mcpReasonFor(usage.phase, res.status, usage.denialReason),
      rpcMethod: usage.rpcMethod,
      toolName: usage.toolName,
      // Cardinality bound (#8403): requested_tool is client-chosen, so it is
      // written only for authenticated callers. Anonymous tools/call traffic
      // is almost all scanners that fail auth anyway; letting it in would let
      // anyone mint unbounded values in the Axiom dimension.
      requestedTool: usage.authKind === 'anon' ? null : usage.requestedTool,
      toolErrorKind: usage.toolOutcome?.errorKind ?? (usage.denialReason ? 'refusal' : null),
      toolResultBytes: usage.toolOutcome?.resultBytes ?? null,
      toolJmespath: usage.toolOutcome?.jmespathUsed ?? null,
      mcpProtocolVersion: usage.protocolVersion,
      mcpEra: usage.era,
      // Same cardinality rule as requested_tool: client-chosen, so only for callers that authenticated.
      mcpClientName: usage.authKind === 'anon' ? null : usage.clientName,
      accountId: usage.accountId ?? null,
      overage: usage.overage ?? null,
      denialReason: usage.denialReason,
      offerPlan: usage.offerPlan,
    });
    emitUsageEvents(ctx, [event]);
  } catch {
    // Telemetry must never affect the response path.
  }
}
