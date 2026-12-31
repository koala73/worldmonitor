// @ts-expect-error — JS module, no declaration file
import { getPublicCorsHeaders } from '../_cors.js';
import { resolveMetadataOrigin } from '../_agent-metadata';
import {
  applyAnonDiscoveryLimit,
  applyFreeTierLimit,
  applyPerMinuteLimit,
  MCP_DEFAULT_BURST_PER_MINUTE,
  PRODUCTION_DEPS,
  resolveAuthContext,
  mcpAnonymousRefusalResponse,
  runContextPreChecks,
  validateProMcpAuthorization,
  wwwAuthHeader,
} from './auth';
import { readBoundedRequestBody, RequestBodyTooLargeError } from './bounded-body';
import {
  allSupportedProtocolVersionsNewestFirst,
  AGENT_GUIDE,
  CHATGPT_AGENT_GUIDE,
  CHATGPT_MODERN_SERVER_INSTRUCTIONS,
  CLAUDE_DIRECTORY_AGENT_GUIDE,
  CLAUDE_DIRECTORY_MODERN_SERVER_INSTRUCTIONS,
  CLAUDE_DIRECTORY_SERVER_INSTRUCTIONS,
  CHATGPT_SERVER_INSTRUCTIONS,
  MAX_JSON_RPC_BODY_BYTES,
  MCP_LOG_LEVELS,
  MODERN_SERVER_INSTRUCTIONS,
  negotiateProtocolVersion,
  SERVER_INSTRUCTIONS,
  SERVER_INFO,
} from './constants';
import { dispatchToolsCall } from './dispatch';
import { MCP_GUIDE_MARKDOWN, MCP_SERVER_CARD_WITHOUT_TOOLS_JSON, MCP_SETUP_HTML } from './discovery-documents.generated';
import { serverCardTools } from './server-card-tools';
import { buildPromptResponse, PROMPT_LIST_RESPONSE, WITHOUT_SUMMARY_TOOLS_PROMPT_LIST_RESPONSE } from './prompts/index';
import { CHATGPT_TOOL_LIST_RESPONSE, CLAUDE_DIRECTORY_TOOL_LIST_RESPONSE, FREE_TIER_TOOL_NAMES, INFORM_ONLY_TOOLS, TOOL_LIST_BYTES, TOOL_LIST_RESPONSE, TRAVEL_RISK_TOOL_NAMES } from './registry/index';
import { applyInformOnlyCommercePolicy, applyViewDomainPolicy, CLAUDE_HIDDEN_TOOLS, declaredClientName, hostPolicyForRequest, mintSessionId } from './host-policy';
import {
  ACCOUNT_RESOURCE_LIST_RESPONSE,
  buildAccountAllowanceResourceResponse,
  buildPublicResourceResponse,
  buildResourceResponse,
  isAccountResourceUri,
  isPublicResourceUri,
  RESOURCE_LIST_RESPONSE,
  RESOURCE_TEMPLATE_LIST_RESPONSE,
} from './resources/index';
import { rpcError, rpcOk, withMcpNoStore } from './rpc';
import {
  MODERN_ONLY_METHODS,
  modernListenResponse,
  modernMethodNotFound,
  shapeModernResponse,
  validateModernRequest,
} from './modern';
import {
  buildSkillResourceRead,
  buildSkillsGetResponse,
  buildSkillsListResponse,
  isSkillUri,
  isSkillResourceUri,
} from './skill-extension/index';
import { buildUiResourceRead, isUiResourceUri, UI_RESOURCE_LIST_RESPONSE } from './ui/registry';
import { emitTelemetry, principalIdForLog } from './telemetry';
import { classifyAgentClientHints, sanitizeClientName } from '../../shared/agent-client-source';
import { hashKeySync } from '../../server/_shared/usage-identity';
import { buildMcpToolResultRefusal } from './upgrade';
import { deriveRequestId } from '../../server/_shared/usage';
import { attachRequestIdToErrors } from './request-id';
import {
  createMcpUsage,
  emitMcpRequestEvent,
  setUsageContext,
  setUsageEntitlement,
  setUsageProtocolVersion,
  setUsageRefusal,
  setUsageRpc,
  type McpUsage,
} from './usage';
import { clientAcceptsSse, safeJsonRpcId, utf8ByteLength } from './utils';
import {
  isMcpAliasRequest,
  MCP_CANONICAL_ENDPOINT_ERROR_CODE,
  MCP_CANONICAL_ENDPOINT_ERROR_DATA,
  MCP_CANONICAL_ENDPOINT_ERROR_MESSAGE,
  MCP_CANONICAL_LINK,
  MCP_CLAUDE_DIRECTORY_PATH,
  mcpCanonicalLocation,
} from '../../shared/mcp-host-policy';
import type { McpAuthContext, McpHandlerDeps } from './types';
import type { McpBudget } from './quota';

// MCP methods servable WITHOUT authentication — on the machine-discovery
// aliases only (WELL_KNOWN_MCP_PATHS). The transport paths (`/mcp`, `/api/mcp`)
// challenge every unauthenticated request before this set is consulted; see
// the connect-time challenge in mcpHandler for why. On the aliases, these are
// the zero-data discovery surface an agent-readiness scanner needs to learn
// what this server is and what it exposes BEFORE authenticating — exactly the
// metadata already published in the static server-card.json and the public
// docs. `tools/list`, `resources/list`, `resources/templates/list`,
// `prompts/list`, and `prompts/get` are all catalog/template-enumeration
// methods that return only public metadata (names, descriptions, URIs / URI
// templates, static workflow-template prose — no data, no quota), so all are
// anonymously servable: a scanner that reads the `resources` capability from
// `initialize` MUST be able to enumerate it, or the capability reads as
// advertised-but-empty. The gating invariant (#4937): every capability the
// ANONYMOUS `initialize` advertises must be anonymously exercisable. A gated
// method answers HTTP 401 with JSON-RPC id:null, which an MCP SDK transport
// cannot correlate to the pending request — the client hangs to its 30s
// timeout and marks the server unstable (customer-hit via Claude Desktop +
// mcp-remote, which never OAuths because the public `initialize` never
// challenges it). That is why `prompts/*` (static templates), `ping` (spec
// liveness check — SDK keepalives hang identically), and `logging/setLevel`
// (no-op ack for the advertised `logging` capability) are public. All
// anonymous traffic stays behind applyAnonDiscoveryLimit. `resources/read` of
// a PUBLIC resource (a concrete, metadata-only freshness/health probe — see
// PUBLIC_RESOURCE_REGISTRY) is ALSO anonymously servable + quota-exempt; it
// is promoted to the public path per-request via `isPublicResourceUri` below
// because it carries no billable data.
//
// U7 narrowed the old blanket rule ("everything returning DATA requires
// credentials"): a `tools/call` naming a tool flagged `_freeTier` in the
// registry is ALSO promoted per-request, and runs under an explicit
// `{ kind: 'free' }` principal with no identity and no quota. The narrowing is
// bounded three ways — the roster is the registry flag itself (no second
// list), `dispatchToolsCall` re-checks that flag so promotion and
// authorisation are not one line of code, and the free path takes a
// fail-CLOSED ceiling rather than the fail-open discovery limiter. Everything
// else that returns DATA or spends quota (every non-roster `tools/call`, and
// `resources/read` of a data-bearing TEMPLATE instantiation) still requires
// credentials. `notifications/initialized`
// is the client's post-`initialize` handshake notification (carries no data);
// leaving it public lets a strict MCP client complete the handshake before
// calling `tools/list`.
const PUBLIC_MCP_METHODS: ReadonlySet<string> = new Set([
  'initialize',
  'notifications/initialized',
  'ping',
  'tools/list',
  'prompts/list',
  'prompts/get',
  'resources/list',
  'resources/templates/list',
  'skills/list',
  'skills/get',
  'logging/setLevel',
]);

// MCP 2026-07-28: `server/discover` and `subscriptions/listen` take the
// `initialize` path. Public, so a credentialed call gets identity validation
// and the protocol bucket but no entitlement pre-check or data burst, and an
// anonymous alias call stays behind applyAnonDiscoveryLimit. Public on modern
// requests only: to a legacy request they are unknown methods, answered
// exactly as before the modern era existed.
function isPublicMcpMethod(method: string, modernEra: boolean): boolean {
  return PUBLIC_MCP_METHODS.has(method) || (modernEra && MODERN_ONLY_METHODS.has(method));
}

// Mirror of resolveAuthContext's credential-header contract: does the request
// PRESENT any credential? A public method with NO credentials is served
// anonymously; a public method carrying a credential still has it validated
// (a present-but-invalid key is rejected, never silently downgraded to anon).
function hasCredentials(req: Request): boolean {
  if ((req.headers.get('Authorization') ?? '').startsWith('Bearer ')) return true;
  return (req.headers.get('X-WorldMonitor-Key') ?? '') !== '';
}

// Default User-Agents of HTTP libraries, which scripts and self-built agents
// send unchanged. Production, 2026-10-17 to 10-24: after the connect-time 401,
// python-httpx signed in from 1 of 254 IPs, node 2 of 195, Go-http-client 0 of
// 102, undici 3 of 45. They retried the handshake instead (about 245,000 401s).
// Connectors and CLIs name themselves and do sign in, so they keep the
// challenge; these clients reach the 401 at their first paid tool call, which
// the Python and TypeScript SDK auth providers answer the same way.
// The whole value must be the default form: the library name, an optional
// `/version` and an optional `(comment)`. A named product after it, such as
// `node Cursor/1.0`, is a connector and keeps the challenge.
const GENERIC_HTTP_CLIENT_UA = /^(?:python-httpx2?|python-requests|python-urllib|node|undici|go-http-client|hermes-agent)(?:\/[\w.+-]+)?(?:\s+\([^()]*\))?$/i;

function isGenericHttpClient(req: Request): boolean {
  return GENERIC_HTTP_CLIENT_UA.test(req.headers.get('User-Agent') ?? '');
}

type JsonRpcRequest = {
  jsonrpc?: string;
  id?: unknown;
  method?: string;
  params?: unknown;
};

function validJsonRpcId(id: unknown): id is string | number | undefined {
  if (id === undefined) return true;
  return safeJsonRpcId(id) !== null;
}

// A well-formed `initialize` that names its own protocol version: the only body
// an unsupported MCP-Protocol-Version header does not refuse, because that body
// negotiates the version itself.
function isInitializeRequest(parsed: unknown): boolean {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const { jsonrpc, id, method, params } = parsed as JsonRpcRequest;
  return jsonrpc === '2.0'
    && method === 'initialize'
    && id !== undefined && validJsonRpcId(id)
    && !!params && typeof params === 'object' && !Array.isArray(params)
    && typeof (params as { protocolVersion?: unknown }).protocolVersion === 'string';
}

function isAllowedMcpOrigin(origin: string | null): boolean {
  if (origin === null) return true;
  try {
    const url = new URL(origin);
    // Origin is a serialized tuple, never a URL with a path or credentials.
    if (url.origin !== origin) return false;
    return url.protocol === 'https:' || (url.protocol === 'http:'
      && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
  } catch {
    return false;
  }
}

// Spec-correct 401 for the fail-closed guards on data methods. These guards are
// unreachable today (tools/call always runs the gated path, and a data-bearing
// resources/read reaches its `!context` guard only AFTER the public-read branch
// has already returned — so `context` is always resolved when the guard runs),
// but if that invariant is ever broken this fails closed with the SAME 401 +
// WWW-Authenticate shape resolveAuthContext emits — not a soft 200 JSON-RPC
// error.
function authRequiredResponse(id: unknown, resourceMetadataUrl: string, corsHeaders: Record<string, string>): Response {
  return new Response(
    JSON.stringify({ jsonrpc: '2.0', id: id ?? null, error: { code: -32001, message: 'Authentication required.' } }),
    { status: 401, headers: withMcpNoStore({ 'Content-Type': 'application/json', 'WWW-Authenticate': wwwAuthHeader(resourceMetadataUrl), ...corsHeaders }) },
  );
}

// `prompts.listChanged: false` and `resources.listChanged: false`
// are the spec-correct values for our transport — the stateless
// edge route cannot push `notifications/prompts/list_changed` or
// `notifications/resources/list_changed`, so advertising `true`
// would be a wire lie. `resources.subscribe: false` because
// resources/subscribe is not implemented.
//
// `extensions['io.modelcontextprotocol/ui']` declares MCP Apps support
// (spec 2026-01-26). This is the extension's negotiation signal: a host
// (or agent-readiness scanner) reads it off `initialize.capabilities`
// to classify the server as an MCP-App surface — the ui:// app-shell
// resource + the tool `_meta.ui.resourceUri` are the content, this key
// is the handshake. Declared unconditionally: our ui:// shells
// and tool `_meta` are static and always present, so there is nothing
// to gate on the client advertising the extension. Value is an empty
// object per spec (extension carries no negotiation parameters here).
//
// `initialize` advertises this object as is; `server/discover` advertises it
// minus `logging`, which the modern era does not serve.
//
// ChatGPT gets no skills extension. The skills are recipes for API-key and
// agent clients: they link the plans page and name tools ChatGPT does not
// have (host-policy.ts).
function serverCapabilities({ skills = true }: { skills?: boolean } = {}) {
  return {
    tools: {},
    logging: {},
    prompts: { listChanged: false },
    resources: { subscribe: false, listChanged: false },
    extensions: {
      'io.modelcontextprotocol/ui': {},
      ...(skills ? { 'io.modelcontextprotocol/skills': {} } : {}),
    },
  };
}

function modernServerCapabilities(options: { skills?: boolean } = {}) {
  const { logging: _logging, ...capabilities } = serverCapabilities(options);
  return capabilities;
}

type StoredSseEvent = {
  id: string;
  data: string;
};

type StoredSseStream = {
  events: StoredSseEvent[];
  bytes: number;
};

// A replay buffer belongs to exactly one principal. The binding sits on the
// SESSION rather than on each stream because the session bucket is what a
// caller can reach by supplying someone else's Mcp-Session-Id, and reaching it
// is enough to evict the owner's buffered streams even without reading them.
// One owner check therefore closes both halves of GHSA-5j39-mmw6-cqw6.
type StoredSseSession = {
  owner: string;
  streams: Map<string, StoredSseStream>;
};

const SSE_CONTENT_TYPE = 'text/event-stream; charset=utf-8';
// no-store forbids storage outright; no-cache is vacuous alongside it (RFC 9111
// §5.2) so it is omitted. no-transform is load-bearing for SSE framing. This also
// matches the sibling no-store work in api/mcp/rpc.ts (#4502).
const MCP_CACHE_CONTROL = 'no-store, no-transform';
// JSON-RPC IDs are client-controlled and get echoed in every success/error
// envelope. Keep ordinary scalar IDs correlatable, but reject IDs that could
// turn an error path (and its optional SSE replay) into an amplification sink.
// Replay is a best-effort convenience for a stateless edge route. A large
// response still reaches the current SSE client; it is not retained for a
// later Last-Event-ID replay.
const MAX_SSE_REPLAY_RESPONSE_BYTES = 128 * 1024;
const MAX_SSE_REPLAY_SESSION_BYTES = 256 * 1024;
const MAX_SSE_REPLAY_TOTAL_BYTES = 4 * 1024 * 1024;
const MAX_SSE_SESSIONS = 500;
// The store is shared by every caller in the isolate. A per-owner cap keeps
// one principal from cycling sessions to push everyone else's replay buffers
// out of the global LRU.
const MAX_SSE_SESSIONS_PER_OWNER = 20;
// Twenty full sessions would still exceed the shared byte budget, so each
// owner also has its own byte budget and evicts its own oldest replay first.
const MAX_SSE_REPLAY_OWNER_BYTES = 1024 * 1024;
const MAX_SSE_STREAMS_PER_SESSION = 25;
const mcpSseStreamsBySession = new Map<string, StoredSseSession>();
let mcpSseReplayBytes = 0;

function getMcpCorsHeaders(methods = 'POST, GET, HEAD, OPTIONS'): Record<string, string> {
  return {
    ...getPublicCorsHeaders(methods),
    'Cache-Control': MCP_CACHE_CONTROL,
  };
}

function formatSseEvent(event: StoredSseEvent): string {
  const lines = [`id: ${event.id}`];
  if (event.data === '') {
    lines.push('data:');
  } else {
    for (const line of event.data.split(/\r?\n/)) lines.push(`data: ${line}`);
  }
  return `${lines.join('\n')}\n\n`;
}

function encodeSseEvent(event: StoredSseEvent): Uint8Array {
  return new TextEncoder().encode(formatSseEvent(event));
}

function createSseStream(events: StoredSseEvent[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const [first, ...rest] = events;
      if (!first) {
        controller.close();
        return;
      }
      controller.enqueue(encodeSseEvent(first));
      setTimeout(() => {
        try {
          for (const event of rest) controller.enqueue(encodeSseEvent(event));
          controller.close();
        } catch (err) {
          controller.error(err);
        }
      }, 0);
    },
  });
}

function deleteSseSession(sessionId: string): void {
  const session = mcpSseStreamsBySession.get(sessionId);
  if (!session) return;
  for (const stream of session.streams.values()) mcpSseReplayBytes -= stream.bytes;
  mcpSseStreamsBySession.delete(sessionId);
}

function sessionReplayBytes(streams: Map<string, StoredSseStream>): number {
  let bytes = 0;
  for (const stream of streams.values()) bytes += stream.bytes;
  return bytes;
}

function evictOldestSseStream(exceptSessionId?: string): boolean {
  for (const [sessionId, session] of mcpSseStreamsBySession) {
    if (sessionId === exceptSessionId) continue;
    const streamId = session.streams.keys().next().value;
    if (!streamId) continue;
    const stream = session.streams.get(streamId);
    if (!stream) continue;
    session.streams.delete(streamId);
    mcpSseReplayBytes -= stream.bytes;
    if (session.streams.size === 0) mcpSseStreamsBySession.delete(sessionId);
    return true;
  }
  return false;
}

function ownerReplayBytes(owner: string): number {
  let bytes = 0;
  for (const session of mcpSseStreamsBySession.values()) {
    if (session.owner === owner) bytes += sessionReplayBytes(session.streams);
  }
  return bytes;
}

function evictOldestOwnedSseStream(owner: string): boolean {
  for (const session of mcpSseStreamsBySession.values()) {
    if (session.owner !== owner) continue;
    const streamId = session.streams.keys().next().value;
    if (!streamId) continue;
    const stream = session.streams.get(streamId);
    if (!stream) continue;
    session.streams.delete(streamId);
    mcpSseReplayBytes -= stream.bytes;
    return true;
  }
  return false;
}

// Test-only view of the in-isolate replay store.
export const __sseReplayStoreForTest = {
  reset(): void {
    mcpSseStreamsBySession.clear();
    mcpSseReplayBytes = 0;
  },
  store: (sessionId: string, streamId: string, data: string, owner: string): boolean =>
    storeSseStream(sessionId, streamId, [{ id: `${streamId}:1`, data }], owner),
  ownerBytes: ownerReplayBytes,
  totalBytes: (): number => mcpSseReplayBytes,
};

/**
 * Claims `sessionId` for `owner`, or returns null when another owner already
 * claimed it. `initialize` calls this before content negotiation so a JSON
 * response cannot leave the server-minted session open to a foreign first
 * writer.
 */
function claimSseSession(sessionId: string, owner: string): StoredSseSession | null {
  const existing = mcpSseStreamsBySession.get(sessionId);
  if (existing) return existing.owner === owner ? existing : null;

  let ownedSessions = 0;
  let oldestOwnedSessionId: string | undefined;
  for (const [id, stored] of mcpSseStreamsBySession) {
    if (stored.owner !== owner) continue;
    ownedSessions += 1;
    oldestOwnedSessionId ??= id;
  }
  if (ownedSessions >= MAX_SSE_SESSIONS_PER_OWNER && oldestOwnedSessionId) {
    deleteSseSession(oldestOwnedSessionId);
  }

  const session: StoredSseSession = { owner, streams: new Map() };
  mcpSseStreamsBySession.set(sessionId, session);
  if (mcpSseStreamsBySession.size > MAX_SSE_SESSIONS) {
    const oldestSessionId = mcpSseStreamsBySession.keys().next().value;
    if (oldestSessionId) deleteSseSession(oldestSessionId);
  }
  return session;
}

function sessionStreamsForWrite(sessionId: string, owner: string): Map<string, StoredSseStream> | null {
  return claimSseSession(sessionId, owner)?.streams ?? null;
}

function storeSseStream(sessionId: string, streamId: string, events: StoredSseEvent[], owner: string): boolean {
  const bytes = events.reduce((total, event) => total + utf8ByteLength(formatSseEvent(event)), 0);
  if (bytes > MAX_SSE_REPLAY_RESPONSE_BYTES) return false;

  const streams = sessionStreamsForWrite(sessionId, owner);
  if (!streams) return false;
  while (
    streams.size >= MAX_SSE_STREAMS_PER_SESSION
    || sessionReplayBytes(streams) + bytes > MAX_SSE_REPLAY_SESSION_BYTES
  ) {
    const oldestStreamId = streams.keys().next().value;
    if (!oldestStreamId) break;
    const oldest = streams.get(oldestStreamId);
    streams.delete(oldestStreamId);
    if (oldest) mcpSseReplayBytes -= oldest.bytes;
  }
  while (ownerReplayBytes(owner) + bytes > MAX_SSE_REPLAY_OWNER_BYTES && evictOldestOwnedSseStream(owner)) {
    // Spend this owner's own budget before touching anyone else's replay.
  }
  while (mcpSseReplayBytes + bytes > MAX_SSE_REPLAY_TOTAL_BYTES && evictOldestSseStream(sessionId)) {
    // Evict least-recently-stored entries until this bounded replay fits.
  }
  streams.set(streamId, { events, bytes });
  mcpSseReplayBytes += bytes;
  return true;
}

/**
 * Owner identity for a replay buffer, or null for a caller that must not get
 * one.
 *
 * Deliberately not `principalIdForLog`, which collapses every free caller to
 * 'anon'. That is right for telemetry aggregation and wrong here: one shared
 * owner string would let uncredentialed callers replay and evict each other's
 * buffers, which is the defect this binding exists to close. A free caller
 * carries no principal by construction, so it gets no buffer.
 *
 * `pro` and `user_key` both resolve to the same Clerk userId on purpose. They
 * are one human holding two credential kinds, and a client may legitimately
 * reconnect across them; splitting them would produce false 404s for the real
 * owner. `env_key` is keyed on the hashed key so a raw credential never sits
 * in this map.
 */
function sseReplayOwner(policy: ReturnType<typeof hostPolicyForRequest>, context: McpAuthContext | null): string | null {
  if (!context || context.kind === 'free') return null;
  // Never replay a different catalog or a checkout link into a restricted session.
  const profile = catalogForPolicy(policy).profile;
  return context.kind === 'env_key' ? `${profile}:env_key:${hashKeySync(context.apiKey)}` : `${profile}:user:${context.userId}`;
}

function parseEventCursor(eventId: string): { streamId: string; sequence: number } | null {
  const separator = eventId.lastIndexOf(':');
  if (separator <= 0) return null;
  const sequence = Number(eventId.slice(separator + 1));
  if (!Number.isInteger(sequence) || sequence < 0) return null;
  return { streamId: eventId.slice(0, separator), sequence };
}

function replayEventsAfter(sessionId: string, lastEventId: string, owner: string): StoredSseEvent[] | null {
  const cursor = parseEventCursor(lastEventId);
  if (!cursor) return null;
  const session = mcpSseStreamsBySession.get(sessionId);
  // An owner mismatch returns null, which the caller renders as the same 404 a
  // missing cursor produces. Distinguishing the two would confirm that another
  // principal's (session, stream) pair exists, which is the disclosure the
  // authorization check is here to prevent.
  if (!session || session.owner !== owner) return null;
  const stream = session.streams.get(cursor.streamId);
  if (!stream) return null;
  return stream.events.slice(cursor.sequence + 1);
}

// Mid-call billing denials (dispatch's BillingDenialError re-emit) must
// classify like the pre-check sites: 'billing' -> billing_verification_503
// / tier_403, not rate_limit_degraded (503) or an ordinary precheck (403).
// Shared by tools/call and template resources/read so the two surfaces
// cannot drift (#7269).
function classifyDispatchedUsage(usage: McpUsage, response: Response): void {
  if (response.headers.get('X-RateLimit-Remaining') === '0' && response.headers.has('X-RateLimit-Limit')) {
    usage.phase = 'limit';
  } else if (response.headers.get('X-Billing-Verification')) {
    usage.phase = 'billing';
  } else if (response.status === 429 || response.status === 503) {
    usage.phase = 'dispatch';
  } else if (response.status === 401 || response.status === 403) {
    // #6716 F4: dispatch can now emit a tier denial of its own (the
    // free-tier fail-closed guard at 401, and the gateway-backed
    // upgrade-required at 403). Without this arm both fall past every
    // branch, keep usage.phase's 'ok' default, and get recorded as
    // SERVED — deleting from the dataset exactly the denial events this
    // funnel exists to measure. 'precheck' maps a non-503 status to
    // tier_403, matching how the pre-check sites classify the same verdict.
    usage.phase = 'precheck';
  }
}

function sseHeadersFrom(headers: Headers): Headers {
  const out = new Headers(headers);
  out.set('Content-Type', SSE_CONTENT_TYPE);
  // no-store forbids storing the (sensitive Pro tool-result) payload, matching the
  // no-store the JSON branches carry; no-transform stays load-bearing for SSE (it
  // blocks proxy gzip/buffering that would corrupt the event-stream framing).
  out.set('Cache-Control', MCP_CACHE_CONTROL);
  // jsonResponse may advertise Content-Length for the bare JSON body (#8403).
  // SSE framing (`id:` / `data:` lines) is larger than that byte count — keeping
  // the header would truncate the stream at the wire (unterminated JSON in the
  // first event). Drop length/encoding; the stream is chunked.
  out.delete('Content-Length');
  out.delete('content-length');
  out.delete('Transfer-Encoding');
  return out;
}

async function maybeStreamJsonRpcResponse(req: Request, owner: string | null, response: Response): Promise<Response> {
  if (req.method !== 'POST' || response.status !== 200 || !clientAcceptsSse(req)) return response;
  if (!(response.headers.get('content-type') ?? '').toLowerCase().includes('application/json')) return response;

  // The client-supplied fallback is load-bearing: only `initialize` mints a
  // session id onto the response, so every later call in the session carries it
  // on the request instead. It is also what let an uncredentialed caller aim a
  // write at someone else's bucket, so the value is no longer trusted on its
  // own — storeSseStream refuses a session owned by a different principal.
  const sessionId = response.headers.get('mcp-session-id') ?? req.headers.get('mcp-session-id');
  if (!sessionId) return response;

  const streamId = crypto.randomUUID();
  // Framed here, before mcpHandler's exit step can see JSON, so the error
  // request id is stamped now for the live stream and the replay buffer.
  const responseBody = await (await attachRequestIdToErrors(response, deriveRequestId(req))).text();
  // A single `message` event carrying the fully-computed JSON-RPC response. The
  // body is already resolved (`await response.text()` above) before the stream
  // is constructed, so there is no slow-result window a separate priming event
  // could usefully cover. A leading empty-`data:` priming event here BREAKS
  // strict agent-readiness scanners: per the WHATWG SSE spec an empty `data:`
  // field still dispatches a `message` event (with `data === ''`), so a scanner
  // that reads the first event and `JSON.parse()`s its data hits
  // `JSON.parse('')` → "handshake failed" (this was orank Access `mcp-server`
  // 3/6). The MCP SDK tolerates the empty event, but the reference Streamable
  // HTTP server transport also emits a single `message` event — so one event
  // matches the spec's own client. The event still carries an id, so the
  // GET-with-Last-Event-ID replay channel (handleSseReplay) resumes correctly:
  // a reconnect after this event yields an empty stream (nothing follows the
  // already-delivered response).
  const events: StoredSseEvent[] = [{ id: `${streamId}:0`, data: responseBody }];
  // A caller with no principal still gets the live stream, just no replay
  // buffer: there is no owner to bind it to, and a shared bucket would hand
  // uncredentialed callers the same read-and-evict primitive.
  if (owner) storeSseStream(sessionId, streamId, events, owner);
  return new Response(createSseStream(events), {
    status: 200,
    headers: sseHeadersFrom(response.headers),
  });
}

function handleSseReplay(req: Request, corsHeaders: Record<string, string>, owner: string | null, headOnly = false): Response {
  const lastEventId = req.headers.get('last-event-id');
  if (!clientAcceptsSse(req)) {
    return new Response(
      JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'SSE replay requires Accept: text/event-stream' } }),
      { status: 406, headers: withMcpNoStore({ 'Content-Type': 'application/json', ...corsHeaders }) },
    );
  }
  // Defensive + type-narrowing guard. The sole caller (the GET branch) now
  // answers a bare GET without `Last-Event-ID` with 405 BEFORE reaching here, so
  // this 400 is unreachable in practice — but the check is retained because it
  // narrows `lastEventId` from `string | null` to `string` for
  // `replayEventsAfter` below (whose `parseEventCursor` would TypeError on null),
  // and keeps `handleSseReplay` independently safe if a future caller is added.
  if (!lastEventId) {
    return new Response(
      JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Missing Last-Event-ID for SSE replay' } }),
      { status: 400, headers: withMcpNoStore({ 'Content-Type': 'application/json', ...corsHeaders }) },
    );
  }

  const sessionId = req.headers.get('mcp-session-id');
  if (!sessionId) {
    return new Response(
      JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Missing Mcp-Session-Id for SSE replay' } }),
      { status: 400, headers: withMcpNoStore({ 'Content-Type': 'application/json', ...corsHeaders }) },
    );
  }

  // No principal means no buffer was ever stored, so there is nothing this
  // caller can legitimately resume. Falls through to the same 404.
  const events = owner ? replayEventsAfter(sessionId, lastEventId, owner) : null;
  if (!events) {
    return new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32004,
          message: 'SSE replay cursor not found for this session; the stream may have expired or the reconnect may have reached a different server instance',
        },
      }),
      { status: 404, headers: withMcpNoStore({ 'Content-Type': 'application/json', ...corsHeaders }) },
    );
  }

  return new Response(headOnly ? null : createSseStream(events), {
    status: 200,
    // corsHeaders is getMcpCorsHeaders() (MCP_CACHE_CONTROL = no-store, no-transform):
    // the replay carries previously-streamed tool-result data, so no-store forbids
    // caching it and no-transform preserves SSE framing.
    headers: { 'Content-Type': SSE_CONTENT_TYPE, ...corsHeaders },
  });
}

async function handleAuthenticatedSseReplay(
  req: Request,
  deps: McpHandlerDeps,
  resourceMetadataUrl: string,
  corsHeaders: Record<string, string>,
  usage: McpUsage,
  ctx: { waitUntil: (p: Promise<unknown>) => void } | undefined,
  headOnly = false,
): Promise<Response> {
  const auth = await resolveAuthContext(req, deps, resourceMetadataUrl, corsHeaders);
  if (!auth.ok) {
    usage.phase = 'auth';
    return auth.response;
  }
  setUsageContext(usage, auth.context);
  const getPreCheck = await runContextPreChecks(auth.context, deps, resourceMetadataUrl, corsHeaders, ctx);
  setUsageEntitlement(usage, getPreCheck);
  if (!getPreCheck.ok) {
    usage.phase = getPreCheck.response.headers.get('X-Billing-Verification') ? 'billing' : 'precheck';
    return getPreCheck.response;
  }
  // No `id` argument on purpose (#7818): the SSE replay channel is a GET with
  // no JSON-RPC body, so there is no request id to echo and the denial keeps
  // the spec's null. Every POST caller below passes the parsed `body.id`.
  // A replay serves no data, so an Enterprise contract member stays on the
  // per-user limiter rather than spending the account's REST-shared burst.
  const getLimited = await applyPerMinuteLimit(auth.context, corsHeaders, getPreCheck.burstPerMinute, null);
  if (getLimited) {
    usage.phase = 'limit';
    return getLimited;
  }
  const policy = hostPolicyForRequest(req, undefined, auth.context);
  const replay = handleSseReplay(req, corsHeaders, sseReplayOwner(policy, auth.context), headOnly);
  if (replay.status !== 200) usage.phase = 'transport';
  return replay;
}

// ---------------------------------------------------------------------------
// /.well-known/mcp and /mcp dual-role support
// ---------------------------------------------------------------------------
// vercel.json rewrites /.well-known/mcp into this handler so ONE URL is both
// the discovery manifest (plain GET → static server card) and a live
// Streamable HTTP endpoint (POST initialize etc.). Agent-readiness scanners
// (orank `mcp-server`) POST `initialize` AT the well-known URL; when a static
// file answered that with a bodyless 405 the check scored "MCP manifest found
// at /.well-known/mcp but protocol handshake failed" (3/6) even though /mcp
// itself handshakes cleanly.
// Two manifest aliases: bare `/.well-known/mcp` (SEP-1649 server-card style)
// and `/.well-known/mcp.json` (the ora.ai/registry convention whose schema
// keys the endpoint as top-level `url`). Both rewrite here via vercel.json.
//
// A plain GET to `/mcp` itself is NOT an MCP protocol handshake (that stays
// POST); it is a human or a crawler opening the endpoint in a browser. They
// get HTML setup instructions when explicitly accepting HTML, otherwise the
// server guide (`/mcp-server.md`), instead of the
// spec-correct 405 that Google Search Console reports as "cannot access".
// SSE-flavored GETs and GETs with Last-Event-ID still fall through to the
// normal 405 / replay paths so Streamable HTTP transport semantics are
// unchanged.
const WELL_KNOWN_MCP_PATHS = new Set(['/.well-known/mcp', '/.well-known/mcp.json']);
const MCP_TRANSPORT_PATH = '/mcp';
const MCP_ALLOW = 'POST, GET, HEAD, OPTIONS';

function mcpMigrationHeaders(corsHeaders: Record<string, string>): Record<string, string> {
  return withMcpNoStore({
    'Content-Type': 'application/json; charset=utf-8',
    Link: MCP_CANONICAL_LINK,
    Vary: DISCOVERY_VARY,
    ...corsHeaders,
  });
}

function mcpAliasRpcError(id: unknown, corsHeaders: Record<string, string>): Response {
  return rpcError(
    id,
    MCP_CANONICAL_ENDPOINT_ERROR_CODE,
    MCP_CANONICAL_ENDPOINT_ERROR_MESSAGE,
    mcpMigrationHeaders(corsHeaders),
    { ...MCP_CANONICAL_ENDPOINT_ERROR_DATA },
    410,
  );
}

// These URLs content-negotiate on request headers: a plain GET gets a
// discovery document, an `Accept: text/event-stream` GET gets the transport
// 405, and a `Last-Event-ID` GET gets authenticated replay. Any cache in
// front of the origin MUST key on those headers, or it will replay a stored
// discovery body to a transport client.
//
// This is not theoretical. Vercel's edge keys on URL alone unless the origin
// says otherwise, and it caches this route: a `public, max-age=3600` card
// stored from a plain GET to /.well-known/mcp was empirically served
// (`x-vercel-cache: HIT`) to a subsequent `Accept: text/event-stream` GET on
// the same URL, handing an SDK client a 200 JSON body where the transport
// contract requires 405. Never emit a cacheable discovery 200 on these paths
// without this Vary.
const DISCOVERY_VARY = 'Accept, Last-Event-ID, Origin, MCP-Protocol-Version';
// The discovery documents ship inside this bundle (scripts/generate-mcp-discovery-documents.mjs).
// Fetching them from the deployment's own public URL made each cold instance
// depend on Cloudflare and the static origin; when that fetch failed, the
// discovery URLs answered with a 302 instead of the document. The card's
// tools list is rebuilt from the registry rather than embedded a second time;
// tests/mcp-transport-conformance.test.mjs requires the result to equal
// public/.well-known/mcp/server-card.json byte for byte.
let serverCardJson: string | null = null;

function renderServerCard(hiddenTools?: ReadonlySet<string>): string {
  if (hiddenTools) {
    const tools = serverCardTools().filter(tool => !hiddenTools.has(tool.name));
    return `${JSON.stringify({ ...JSON.parse(MCP_SERVER_CARD_WITHOUT_TOOLS_JSON), tools }, null, 2)}\n`;
  }
  serverCardJson ??= `${JSON.stringify({ ...JSON.parse(MCP_SERVER_CARD_WITHOUT_TOOLS_JSON), tools: serverCardTools() }, null, 2)}\n`;
  return serverCardJson;
}

function serveServerCard(req: Request, corsHeaders: Record<string, string>, context?: McpAuthContext): Response {
  const policy = hostPolicyForRequest(req, undefined, context);
  const headOnly = req.method === 'HEAD';
  return new Response(headOnly ? null : renderServerCard(policy.claude ? policy.hiddenTools : undefined), {
    status: 200,
    // Only the public, anonymous manifest is cacheable. A cached card must
    // never stand in for a credentialed discovery request or SSE replay.
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders,
      'Cache-Control': context || policy.claude ? 'no-store' : 'public, max-age=3600',
      Vary: `${DISCOVERY_VARY}, User-Agent, Mcp-Session-Id, Authorization, X-WorldMonitor-Key`,
    },
  });
}

// The human-facing representation of the transport URL. Deliberately NOT
// cacheable: `/mcp` is the live Streamable HTTP endpoint, and a stored 200 on
// that exact URL is the one thing that can be replayed by a shared cache to an
// SSE stream-open or an authenticated replay GET. Vary alone would be enough
// if every cache in the path honored it; no-store means correctness does not
// depend on that. The cost is one function invocation per crawler GET — the
// cacheable copy of this document still lives at `/mcp-server.md`.
function serveMcpGuide(req: Request, corsHeaders: Record<string, string>, headOnly = false): Response {
  // Require an explicit HTML media type: wildcard and machine discovery
  // requests retain their Markdown representation. SSE/replay/auth probes
  // are handled before reaching this helper.
  const wantsHtml = (req.headers.get('accept') ?? '').split(',').some((entry) => {
    const [type, ...params] = entry.split(';').map((part) => part.trim().toLowerCase());
    if (type !== 'text/html') return false;
    const quality = params.find((part) => part.startsWith('q='));
    return !quality || (Number.isFinite(Number(quality.slice(2))) && Number(quality.slice(2)) > 0);
  });
  if (wantsHtml) {
    return new Response(headOnly ? null : MCP_SETUP_HTML, {
      headers: {
        ...corsHeaders,
        'Content-Type': 'text/html; charset=utf-8',
        Vary: DISCOVERY_VARY,
        Link: MCP_CANONICAL_LINK,
      },
    });
  }
  return new Response(headOnly ? null : MCP_GUIDE_MARKDOWN, {
    status: 200,
    // corsHeaders (getMcpCorsHeaders) already carries `no-store, no-transform`
    // — deliberately NOT overridden here. The canonical link keeps discovery
    // signals on the apex endpoint, which is the host the Cloudflare apex→www
    // rule exempts for /mcp (ARCHITECTURE.md:72) and the URL the server card
    // advertises.
    headers: {
      'Content-Type': 'text/markdown; charset=utf-8',
      ...corsHeaders,
      Vary: DISCOVERY_VARY,
      Link: '<https://worldmonitor.app/mcp>; rel="canonical"',
    },
  });
}

// ---------------------------------------------------------------------------
// Main handler
// ---------------------------------------------------------------------------
const DEFAULT_CATALOG = {
  profile: 'default',
  tools: TOOL_LIST_RESPONSE, bytes: TOOL_LIST_BYTES,
  instructions: SERVER_INSTRUCTIONS, modernInstructions: MODERN_SERVER_INSTRUCTIONS, guide: AGENT_GUIDE,
};
const CHATGPT_CATALOG = {
  profile: 'chatgpt',
  tools: CHATGPT_TOOL_LIST_RESPONSE, bytes: utf8ByteLength(JSON.stringify(CHATGPT_TOOL_LIST_RESPONSE)),
  instructions: CHATGPT_SERVER_INSTRUCTIONS, modernInstructions: CHATGPT_MODERN_SERVER_INSTRUCTIONS, guide: CHATGPT_AGENT_GUIDE,
};
const CLAUDE_DIRECTORY_CATALOG = {
  profile: 'claude-directory',
  tools: CLAUDE_DIRECTORY_TOOL_LIST_RESPONSE, bytes: utf8ByteLength(JSON.stringify(CLAUDE_DIRECTORY_TOOL_LIST_RESPONSE)),
  instructions: CLAUDE_DIRECTORY_SERVER_INSTRUCTIONS, modernInstructions: CLAUDE_DIRECTORY_MODERN_SERVER_INSTRUCTIONS, guide: CLAUDE_DIRECTORY_AGENT_GUIDE,
};

const HOSTED_CODEX_CATALOG = {
  ...CLAUDE_DIRECTORY_CATALOG,
  profile: 'hosted-codex',
  tools: INFORM_ONLY_TOOLS, bytes: utf8ByteLength(JSON.stringify(INFORM_ONLY_TOOLS)),
};

function withoutClaudeRestrictedTools(catalog: typeof DEFAULT_CATALOG) {
  const tools = catalog.tools.filter(tool => !CLAUDE_HIDDEN_TOOLS.has(tool.name));
  return { ...catalog, profile: `${catalog.profile}-claude`, tools, bytes: utf8ByteLength(JSON.stringify(tools)) };
}
const CLAUDE_CATALOG = withoutClaudeRestrictedTools(DEFAULT_CATALOG);
const MIXED_CATALOG = withoutClaudeRestrictedTools(CHATGPT_CATALOG);

function catalogForPolicy({ chatGpt, directory, claude, showAccessGuide }: ReturnType<typeof hostPolicyForRequest>) {
  if (chatGpt) return claude ? MIXED_CATALOG : CHATGPT_CATALOG;
  if (directory) return CLAUDE_DIRECTORY_CATALOG;
  if (showAccessGuide) return claude ? CLAUDE_DIRECTORY_CATALOG : HOSTED_CODEX_CATALOG;
  return claude ? CLAUDE_CATALOG : DEFAULT_CATALOG;
}

// Thin emission wrapper (#4866): one wm_api_usage RequestEvent per servable
// request, registered on ctx.waitUntil AFTER the response is computed. An
// uncaught throw from the inner handler (the raw-500 class hardened in #4860)
// still emits — with status 500 — before re-throwing, so platform 500s are
// visible in Axiom even though they bypass every structured error path.
//
// MCP 2026-07-28: a response to a modern request is shaped here, on the
// single return, so every early return (auth, limits, pre-checks, validation)
// carries the modern result and error contract. A legacy response never passes
// through the shaping step.
export async function mcpHandler(
  req: Request,
  deps: McpHandlerDeps,
  ctx?: { waitUntil: (p: Promise<unknown>) => void },
): Promise<Response> {
  const t0 = Date.now();
  const usage = createMcpUsage();
  const exchange: McpExchange = { method: null };
  let res: Response;
  try {
    res = await mcpHandlerInner(req, deps, usage, exchange, ctx);
    // Before modern shaping, which may re-frame a JSON body as SSE.
    res = await attachRequestIdToErrors(res, deriveRequestId(req));
    // Before modern shaping too: it reads the legacy denial envelope.
    const policy = hostPolicyForRequest(req);
    if (policy.informOnly) res = await applyInformOnlyCommercePolicy(res, policy.showAccessGuide);
    if (usage.era === 'modern') {
      res = await shapeModernResponse(res, {
        method: exchange.method,
        acceptsSse: clientAcceptsSse(req),
      });
    }
  } catch (err) {
    emitMcpRequestEvent(req, new Response(null, { status: 500 }), usage, Date.now() - t0, ctx);
    throw err;
  }
  emitMcpRequestEvent(req, res, usage, Date.now() - t0, ctx);
  return res;
}

// The parsed JSON-RPC method, recorded for the modern shaping step, which picks
// cache hints by method. `usage.rpcMethod` is bounded for telemetry, so it is
// not the source.
type McpExchange = { method: string | null };

async function mcpHandlerInner(
  req: Request,
  deps: McpHandlerDeps,
  usage: McpUsage,
  exchange: McpExchange,
  ctx?: { waitUntil: (p: Promise<unknown>) => void },
): Promise<Response> {
  const corsHeaders = getMcpCorsHeaders();

  // This public HTTPS API accepts secure browser origins and local Inspector
  // clients. Origin never grants access; protected calls require credentials.
  if (!isAllowedMcpOrigin(req.headers.get('Origin'))) {
    usage.phase = 'transport';
    return new Response(req.method === 'HEAD' ? null : 'Forbidden origin', {
      status: 403, headers: withMcpNoStore(corsHeaders),
    });
  }

  const protocolVersion = req.headers.get('MCP-Protocol-Version');
  setUsageProtocolVersion(usage, protocolVersion);
  const unsupportedProtocolVersion = protocolVersion !== null
    && negotiateProtocolVersion(protocolVersion) !== protocolVersion;
  const rejectProtocolVersion = (): Response => {
    usage.phase = 'protocol_version';
    const response = rpcError(null, -32600, 'Unsupported MCP-Protocol-Version', corsHeaders, undefined, 400);
    return req.method === 'HEAD' ? new Response(null, response) : response;
  };
  const requestUrl = new URL(req.url);
  const requestPolicy = hostPolicyForRequest(req);
  const requestPathname = requestUrl.pathname;
  const aliasRequest = isMcpAliasRequest(requestUrl.hostname, requestPathname)
    || isMcpAliasRequest(req.headers.get('host') ?? '', requestPathname);
  // An anonymous plain GET on the transport that names an MCP version is an
  // OAuth discovery probe, not a stream open: rmcp (Codex) sends it with a
  // fixed `2024-11-05` header and reads the 401's `resource_metadata` pointer
  // (RFC 9728 §5.1). Browsers and crawlers never send the header, so they keep
  // the guide. Aliases are excluded: their 308 is cross-origin from `www`,
  // which rmcp's discovery treats as fatal, while the old 400 lets it continue.
  const anonymousAuthProbe = req.method === 'GET'
    && protocolVersion !== null
    && !aliasRequest
    && !WELL_KNOWN_MCP_PATHS.has(requestPathname)
    && !hasCredentials(req)
    && !req.headers.get('last-event-id')
    && !clientAcceptsSse(req);
  // A POST is held until its body is read: `initialize` negotiates the version
  // from params.protocolVersion, and no version is agreed before it answers, so
  // clients that send their newest version in the header while negotiating
  // must still reach negotiation. Every other request is refused here.
  if (unsupportedProtocolVersion && req.method !== 'POST' && !anonymousAuthProbe) return rejectProtocolVersion();

  if (req.method === 'OPTIONS') {
    usage.skip = true;
    return new Response(null, { status: 204, headers: withMcpNoStore(corsHeaders) });
  }

  // The challenge must name a document we actually serve, so the origin comes
  // from the same validated resolver the metadata handlers use — a spoofed Host
  // would otherwise be reflected back as the discovery origin.
  // Path-scoped (RFC 9728 §3.1), and scoped to the transport path the client
  // actually called: the MCP SDK accepts an advertised resource only when the
  // requested path starts with it, so a caller on the deployed `/api/mcp` route
  // must be pointed at that document rather than the one describing `/mcp`.
  // The advertised resource must cover the URL the caller used, so it is chosen
  // by the request's own path — never by a query parameter, which the caller
  // controls. `/mcp` and the well-known aliases are rewritten to `/api/mcp`,
  // and this function still observes the original path: the dual-role branches
  // below serve the guide at `/mcp` and the JSON card at `/.well-known/mcp` by
  // reading that pathname. The aliases sit under neither transport path, so
  // they take the origin-wide document, which covers every path on the host.

  // The middleware catches ordinary browser discovery, but rewritten and
  // dotted well-known requests can bypass it. Keep the enforcement boundary
  // here too, before authentication, quota, sessions, Redis, or dispatch.
  if (aliasRequest && (req.method === 'GET' || req.method === 'HEAD')) {
    if (!req.headers.get('last-event-id') && !clientAcceptsSse(req)) {
      usage.phase = 'migration';
      return new Response(null, {
        status: 308,
        headers: {
          Location: mcpCanonicalLocation(requestPathname),
          Link: MCP_CANONICAL_LINK,
          Vary: DISCOVERY_VARY,
          ...corsHeaders,
          'Cache-Control': 'no-store',
        },
      });
    }
    usage.phase = 'migration';
    return req.method === 'HEAD'
      ? new Response(null, { status: 410, headers: mcpMigrationHeaders(corsHeaders) })
      : mcpAliasRpcError(null, corsHeaders);
  }

  if (aliasRequest && req.method !== 'POST') {
    usage.phase = 'migration';
    return new Response(null, {
      status: 405,
      headers: withMcpNoStore({ Allow: MCP_ALLOW, Link: MCP_CANONICAL_LINK, ...corsHeaders }),
    });
  }

  const transportSuffix = WELL_KNOWN_MCP_PATHS.has(requestPathname)
    ? ''
    : requestPathname === MCP_CLAUDE_DIRECTORY_PATH ? MCP_CLAUDE_DIRECTORY_PATH
    : requestPathname.startsWith('/api/mcp') ? '/api/mcp' : '/mcp';
  const resourceMetadataUrl = `${resolveMetadataOrigin(req)}/.well-known/oauth-protected-resource${transportSuffix}`;

  if (anonymousAuthProbe) {
    usage.phase = 'auth';
    return mcpAnonymousRefusalResponse(req, resourceMetadataUrl, corsHeaders, null, { handshake: true });
  }

  // Plain discovery only. SSE and replay requests keep their transport semantics.
  if ((req.method === 'GET' || req.method === 'HEAD') && !req.headers.get('last-event-id') && !clientAcceptsSse(req)) {
    const head = req.method === 'HEAD';
    if (WELL_KNOWN_MCP_PATHS.has(requestPathname)) {
      usage.skip = true;
      if (!hasCredentials(req)) return serveServerCard(req, corsHeaders);
      // A personalized card needs Redis and possibly Convex. Bound those
      // lookups by IP before trusting any credential, as for notifications.
      // Manifest reads still spend no tool quota and don't touch lastUsedAt.
      if (await applyAnonDiscoveryLimit(req, corsHeaders)) {
        return new Response(null, { status: 429, headers: withMcpNoStore({ ...corsHeaders, 'Retry-After': '60' }) });
      }
      const auth = await resolveAuthContext(req, deps, resourceMetadataUrl, corsHeaders);
      if (!auth.ok) return head ? new Response(null, auth.response) : auth.response;
      if (auth.context.kind === 'pro') {
        const grant = await validateProMcpAuthorization(
          auth.context, deps, resourceMetadataUrl, corsHeaders, ctx, null, { recordUsage: false },
        );
        if (!grant.ok) return head ? new Response(null, grant.response) : grant.response;
      }
      return serveServerCard(req, corsHeaders, auth.context);
    }
    // The general setup guide links the pricing page. Directory discovery uses
    // the same restricted guide as resources/read.
    if (requestPolicy.informOnly) {
      usage.skip = true;
      return new Response(head ? null : catalogForPolicy(requestPolicy).guide, {
        headers: { ...corsHeaders, 'Content-Type': 'text/markdown; charset=utf-8', Vary: DISCOVERY_VARY },
      });
    }
    if (requestPathname === MCP_TRANSPORT_PATH) {
      usage.skip = true;
      return serveMcpGuide(req, corsHeaders, head);
    }
  }

  if (req.method === 'HEAD') {
    // HEAD is GET without a response body. Preserve transport-shaped GET
    // semantics before serving the plain discovery representation metadata.
    if (req.headers.get('last-event-id')) {
      return handleAuthenticatedSseReplay(req, deps, resourceMetadataUrl, corsHeaders, usage, ctx, true);
    }
    if (clientAcceptsSse(req)) {
      usage.phase = 'transport';
      return new Response(null, {
        status: 405,
        headers: withMcpNoStore({ Allow: MCP_ALLOW, ...corsHeaders }),
      });
    }

    usage.skip = true;
    return new Response(null, {
      status: 200,
      headers: withMcpNoStore({ 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders }),
    });
  }

  if (req.method !== 'POST' && req.method !== 'GET') {
    usage.phase = 'transport';
    return new Response(null, { status: 405, headers: withMcpNoStore({ Allow: MCP_ALLOW, ...corsHeaders }) });
  }

  // GET has three roles on the MCP endpoint:
  //   1. A plain GET (no `text/event-stream` Accept, no `Last-Event-ID`) is a
  //      discovery read and has already been answered above — the HTML setup
  //      or Markdown server guide at `/mcp`, the JSON server card at the well-known
  //      aliases. The MCP handshake itself remains POST-only.
  //   2. A GET asking for `text/event-stream` or carrying `Last-Event-ID` is
  //      either a client opening the OPTIONAL server->client SSE stream of the
  //      Streamable HTTP transport, or an authenticated SSE replay. This
  //      stateless edge route offers no server-initiated stream, so the MCP
  //      spec requires HTTP 405 Method Not Allowed here — MCP SDK clients
  //      treat 405 as the graceful "no standalone stream" signal, completing
  //      the handshake cleanly. RFC 9110 §15.5.6 requires the 405 to advertise
  //      `Allow`.
  //   3. A GET WITH `Last-Event-ID` is our authenticated SSE-replay channel —
  //      it re-serves previously-streamed (Pro) tool-result data, so it stays
  //      fully authenticated (never a discovery surface).
  if (req.method === 'GET') {
    if (!req.headers.get('last-event-id')) {
      usage.phase = 'transport';
      return new Response(null, {
        status: 405,
        headers: withMcpNoStore({ Allow: MCP_ALLOW, ...corsHeaders }),
      });
    }
    return handleAuthenticatedSseReplay(req, deps, resourceMetadataUrl, corsHeaders, usage, ctx);
  }

  // Parse body BEFORE auth: the method decides whether credentials are required
  // (public discovery methods are servable anonymously). Malformed/missing-method
  // POSTs are a client error regardless of auth, so returning -32600 here (rather
  // than 401-then-32600) leaks nothing. The byte cap (#7406) sits ahead of
  // JSON.parse so an oversized body never reaches method dispatch — matching
  // api/docs-mcp.ts (HTTP 413 + JSON-RPC -32600).
  let body: JsonRpcRequest;
  let modernEra = false;
  try {
    const bodyBytes = await readBoundedRequestBody(req, MAX_JSON_RPC_BODY_BYTES);
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bodyBytes));
    // MCP 2026-07-28: while MCP_PROTOCOL_2026_07_28 is on, an enveloped body is
    // validated before the #9563 header pre-check, so its -32022/-32020/-32602
    // answers are reachable whatever the header says. Off, or without the
    // envelope, this is `legacy` and nothing below changes.
    const modern = validateModernRequest(req, parsed, usage, corsHeaders);
    if (modern.era === 'modern' && modern.response) return modern.response;
    modernEra = modern.era === 'modern';
    if (unsupportedProtocolVersion && !modernEra && !isInitializeRequest(parsed)) {
      return rejectProtocolVersion();
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      usage.phase = 'malformed';
      return rpcError(null, -32600, 'Invalid request: expected object', corsHeaders);
    }
    body = parsed as JsonRpcRequest;
  } catch (err) {
    if (unsupportedProtocolVersion) return rejectProtocolVersion();
    usage.phase = 'malformed';
    if (err instanceof RequestBodyTooLargeError) {
      // Structured `data` so an agent can self-correct without parsing the
      // message string — same contract as the -32001/-32002 denials and the
      // _jmespath_error envelope. `id` is null because the body was rejected
      // before parsing, so the caller's id was never read.
      return rpcError(
        null,
        -32600,
        err.message,
        corsHeaders,
        { reason: 'body-too-large', maxBytes: err.maxBytes, nextStep: 'Shrink the request body below maxBytes and retry.' },
        413,
      );
    }
    return err instanceof SyntaxError
      ? rpcError(null, -32700, 'Parse error', corsHeaders)
      : rpcError(null, -32600, 'Invalid request: unreadable body', corsHeaders);
  }

  if (body.jsonrpc !== '2.0') {
    usage.phase = 'malformed';
    return rpcError(null, -32600, 'Invalid request: jsonrpc must be "2.0"', corsHeaders);
  }

  if (!validJsonRpcId(body.id)) {
    usage.phase = 'malformed';
    return rpcError(null, -32600, 'Invalid request: invalid id', corsHeaders);
  }

  if (typeof body.method !== 'string') {
    usage.phase = 'malformed';
    return rpcError(body.id ?? null, -32600, 'Invalid request: missing method', corsHeaders);
  }

  if (body.params !== undefined && (body.params === null || typeof body.params !== 'object' || Array.isArray(body.params))) {
    usage.phase = 'malformed';
    return rpcError(body.id ?? null, -32600, 'Invalid request: params must be an object', corsHeaders, undefined, body.id === undefined ? 400 : 200);
  }

  const { id, method } = body;
  exchange.method = method;
  const { informOnly } = requestPolicy;

  // #8403 — attribute JSON-RPC method (and registry-bounded tool name) before
  // any auth/limit return so Axiom can tell initialize / tools/list /
  // tools/call apart even when the call is refused.
  const toolCallName = method === 'tools/call'
    ? ((body.params as { name?: unknown } | null)?.name)
    : undefined;
  setUsageRpc(usage, method, toolCallName);
  usage.clientName = declaredClientName(body);

  if (aliasRequest) {
    usage.phase = 'migration';
    // JSON-RPC notifications deliberately have no response body. Any valid
    // request id, including 0 and the empty string, is echoed by rpcError.
    return id === undefined
      ? new Response(null, { status: 410, headers: mcpMigrationHeaders(corsHeaders) })
      : mcpAliasRpcError(id, corsHeaders);
  }

  // A modern request naming a removed or unknown method is answered 404
  // -32601 here, ahead of the notification 202 and the auth gate below.
  if (modernEra) {
    const notFound = modernMethodNotFound(method, id, corsHeaders);
    if (notFound) {
      usage.phase = 'method_not_found';
      return notFound;
    }
  }

  if (id === undefined) {
    const limited = await applyAnonDiscoveryLimit(req, corsHeaders);
    if (limited) {
      usage.phase = 'limit';
      return new Response(null, { status: 429, headers: limited.headers });
    }
    return new Response(null, { status: 202, headers: withMcpNoStore(corsHeaders) });
  }

  // Anonymous-servable resources/read promotions. Two kinds of resource carry
  // NO data and spend NO quota, so they are served on the anonymous discovery
  // path (like tools/list / resources/list) — an unauthenticated MCP-Apps host
  // or agent-readiness scanner can read them cleanly:
  //   1. MCP Apps (`io.modelcontextprotocol/ui`): a `ui://` read returns a
  //      STATIC, data-free HTML app shell (live data arrives later via host
  //      postMessage after a normal gated tools/call).
  //   2. PUBLIC data resources: a concrete, metadata-only freshness/health
  //      probe (see PUBLIC_RESOURCE_REGISTRY) — exact-matched, so a data-
  //      bearing template instantiation never qualifies.
  // DATA reads (a `worldmonitor://…` template instantiation) stay fully gated +
  // Pro-quota-symmetric via the protected branch below.
  const resourceReadUri = method === 'resources/read'
    ? ((body.params as { uri?: unknown } | null)?.uri)
    : undefined;
  const uiResourceReadUri = typeof resourceReadUri === 'string' && isUiResourceUri(resourceReadUri)
    ? resourceReadUri
    : null;
  const isPublicResourceRead = typeof resourceReadUri === 'string' && isPublicResourceUri(resourceReadUri);
  const isAccountResourceRead = typeof resourceReadUri === 'string' && isAccountResourceUri(resourceReadUri);
  const isSkillResourceRead = isSkillUri(resourceReadUri);
  const isAnonResourceRead = uiResourceReadUri !== null
    || isPublicResourceRead
    || isSkillResourceRead;

  // U7 (R7, R9): a `tools/call` naming a tool in the always-free subset is
  // promoted to the anonymous path per-request, the same shape
  // `isPublicResourceUri` already uses for metadata-only resource reads.
  // Exact-matched against the registry's own `_freeTier` flag, so a tool
  // outside the roster is never promoted and stays fully gated.
  const isFreeTierToolCall = typeof toolCallName === 'string'
    && FREE_TIER_TOOL_NAMES.has(toolCallName);

  // Connect-time challenge. An unauthenticated `initialize` on the transport is
  // refused with the same structured 401 + `WWW-Authenticate` an unauthenticated
  // tool call gets. `initialize` is the handshake every interactive MCP client
  // must open with, and hosted connectors (Cursor's agent backend,
  // grok-connectors-manager) decide whether a server needs sign-in from how it
  // is answered: a 200 recorded "connected, nothing to authenticate", and the
  // 401 a paid call later returned had no authorization server behind it, so
  // their sign-in control never worked. The JSON-RPC id is echoed so an SDK
  // transport correlates the refusal instead of waiting out its timeout.
  //
  // On a legacy request only the handshake is challenged. Stateless callers
  // never send it — the published `worldmonitor` CLI and the SDKs POST
  // `tools/list` and `tools/call get_sources` directly, with no key — so keyless catalog reads
  // and the free tool keep working for every version already installed. A full
  // anonymous handshake remains available on the machine-discovery aliases,
  // which is where agent-readiness scanners POST theirs.
  //
  // A modern request is challenged for every method, not only
  // the handshake: 2026-07-28 has no `initialize`, so `server/discover` is the
  // probe a hosted connector reads sign-in from, and a modern client may open
  // with `tools/list` instead. The modern era has no shipped keyless clients.
  // Two exemptions keep their anonymous promise: the free-tier `get_sources`
  // call and a static `ui://` app-shell read. The aliases stay anonymous.
  const challengeAnonymous = (method === 'initialize' && (modernEra || !isGenericHttpClient(req)))
    || (modernEra && !isFreeTierToolCall && uiResourceReadUri === null);
  const inputErrorsAsToolResults = modernEra || (protocolVersion !== null && protocolVersion >= '2025-11-25');
  if (challengeAnonymous && !hasCredentials(req) && !WELL_KNOWN_MCP_PATHS.has(requestPathname)) {
    const denied = await resolveAuthContext(req, deps, resourceMetadataUrl, corsHeaders, id, {
      handshake: method === 'initialize',
    });
    if (!denied.ok) {
      usage.phase = 'auth';
      return denied.response;
    }
  }

  // Auth gate. `context` is null only on the anonymous discovery path; every
  // data/quota method below runs the full protected path and always sets it.
  let context: McpAuthContext | null = null;
  // Set alongside `context` by the gated branch's pre-check. Stays undefined on
  // the public/anon branch — which never reaches a metered dispatch anyway.
  let budget: McpBudget | undefined;
  let burstPerMinute: number | undefined;
  let freeAccountAllowance = false;
  let paymentFailed = false;
  let planKey: string | undefined;
  let travelRiskAssessment = false;
  if (isPublicMcpMethod(method, modernEra) || isAnonResourceRead || isFreeTierToolCall) {
    if (hasCredentials(req)) {
      // Credentials presented on a public method are still validated so a
      // present-but-invalid key surfaces a 401 instead of a silent anon
      // downgrade; a valid principal is attributed for telemetry + limits.
      const auth = await resolveAuthContext(req, deps, resourceMetadataUrl, corsHeaders, id);
      if (!auth.ok) {
        usage.phase = 'auth';
        return auth.response;
      }
      context = auth.context;
      setUsageContext(usage, context);
      // A bearer-derived Pro context is not authoritative revocation proof.
      // Validate the durable grant before assigning the larger credentialed
      // per-user bucket on any public method. Free tools and metadata methods
      // remain entitlement- and daily-quota-exempt after this identity check.
      if (context.kind === 'pro') {
        const validation = await validateProMcpAuthorization(
          context,
          deps,
          resourceMetadataUrl,
          corsHeaders,
          ctx,
          id,
        );
        if (!validation.ok) {
          usage.phase = 'precheck';
          return validation.response;
        }
      }
      const limited = method === 'tools/call' ? null : await applyPerMinuteLimit(context, corsHeaders, undefined, id, { kind: 'protocol' });
      if (limited) {
        usage.phase = 'limit';
        return limited;
      }
    } else {
      // A free-tier tool call returns DATA, so it takes the tighter
      // fail-CLOSED ceiling instead of the discovery limiter, whose fail-OPEN
      // is justified only by carrying no data. Metadata methods keep the
      // existing limiter unchanged.
      const anonLimited = isFreeTierToolCall
        ? await applyFreeTierLimit(req, corsHeaders, id)
        : await applyAnonDiscoveryLimit(req, corsHeaders, id);
      if (anonLimited) {
        usage.phase = 'limit';
        return anonLimited;
      }
      // The free-tier caller dispatches as an explicit `free` principal: no
      // identity, no quota, and `buildAuthHeaders` throws if a tool tries to
      // reach a credentialed downstream with it.
      if (isFreeTierToolCall) {
        context = { kind: 'free' };
        setUsageContext(usage, context);
      }
    }
  } else {
    const auth = await resolveAuthContext(req, deps, resourceMetadataUrl, corsHeaders, id);
    if (!auth.ok) {
      usage.phase = 'auth';
      return auth.response;
    }
    context = auth.context;
    setUsageContext(usage, context);
    // A cached entitlement written before the flag existed would read as "not
    // included" for up to its TTL, so only a call to the tool that needs the
    // flag pays for a refetch of such an entry.
    const requireTravelRiskShape = typeof toolCallName === 'string' && TRAVEL_RISK_TOOL_NAMES.has(toolCallName);
    const preCheck = await runContextPreChecks(
      context, deps, resourceMetadataUrl, corsHeaders, ctx, id,
      requireTravelRiskShape ? { requireTravelRiskShape } : {},
    );
    setUsageEntitlement(usage, preCheck);
    if (!preCheck.ok) {
      usage.phase = preCheck.response.headers.get('X-Billing-Verification') ? 'billing' : 'precheck';
      if (preCheck.apiPlanRequired) {
        setUsageRefusal(usage, {
          denialReason: 'upgrade-required',
          offerPlan: informOnly ? null : 'api_starter',
          ...(method === 'tools/call' && inputErrorsAsToolResults ? { phase: 'refusal' } : {}),
        });
      }
      if (method === 'tools/call' && preCheck.apiPlanRequired && inputErrorsAsToolResults) {
        usage.noReplay = true;
        let refusalRes = rpcOk(
          id,
          buildMcpToolResultRefusal(
            { reason: 'upgrade-required', apiPlanRequired: true, hasProMcpAccess: preCheck.hasProMcpAccess },
            { informOnly },
          ),
          corsHeaders,
        );
        refusalRes = await attachRequestIdToErrors(refusalRes, deriveRequestId(req));
        if (informOnly) refusalRes = await applyInformOnlyCommercePolicy(refusalRes, requestPolicy.showAccessGuide);
        return modernEra ? refusalRes : maybeStreamJsonRpcResponse(req, null, refusalRes);
      }
      return preCheck.response;
    }
    budget = preCheck.budget;
    burstPerMinute = preCheck.burstPerMinute;
    freeAccountAllowance = preCheck.freeAccountAllowance === true;
    paymentFailed = preCheck.paymentFailed === true;
    planKey = preCheck.planKey;
    travelRiskAssessment = preCheck.travelRiskAssessment === true;
    // Only a data-bearing resources/read spends an Enterprise contract
    // account's burst (shared with its REST requests); the account status
    // read and unsupported methods stay on the per-user limiter. tools/call
    // takes its burst in dispatchToolsCall.
    const dataResourceRead = method === 'resources/read' && !isAccountResourceRead;
    const limited = method === 'tools/call' ? null : await applyPerMinuteLimit(context, corsHeaders, preCheck.burstPerMinute, id, undefined, dataResourceRead ? budget?.account : undefined);
    if (limited) {
      usage.phase = 'limit';
      return limited;
    }
  }

  // Resolved once, after both auth branches have settled `context`, so every
  // SSE replay buffer this request stores is bound to the principal that
  // actually passed the gates above.
  const policy = hostPolicyForRequest(req, body, context);
  const { hiddenTools, chatGpt, claude } = policy;
  const catalog = catalogForPolicy(policy);
  const sseOwner = sseReplayOwner(policy, context);
  // A modern request has no session: it ignores a client Mcp-Session-Id,
  // so its answer is never framed as a replayable SSE stream or stored for
  // Last-Event-ID replay. It goes out as the plain JSON response, which
  // mcpHandler shapes and, for tools/call, frames as session-free SSE.
  // A travel-plan draft is streamed live but never kept for Last-Event-ID
  // replay: the server holds no copy of a trip (#10451).
  const noReplay = method === 'tools/call'
    && TRAVEL_RISK_TOOL_NAMES.has((body.params as { name?: unknown } | undefined)?.name as string);
  const respond = async (response: Response): Promise<Response> => {
    let shaped = await applyViewDomainPolicy(req, method, response, body);
    // Run error-requestId and commerce scrubbing BEFORE legacy SSE
    // framing so HTTP 200 JSON-RPC results (including isError: true refusals)
    // are scrubbed while still application/json.
    shaped = await attachRequestIdToErrors(shaped, deriveRequestId(req));
    if (informOnly) shaped = await applyInformOnlyCommercePolicy(shaped, policy.showAccessGuide);
    return modernEra
      ? shaped
      : maybeStreamJsonRpcResponse(req, (noReplay || usage.noReplay) ? null : sseOwner, shaped);
  };

  if (['tools/list', 'prompts/list', 'resources/list', 'resources/templates/list'].includes(method)) {
    const cursor = (body.params as { cursor?: unknown } | undefined)?.cursor;
    if (cursor !== undefined && typeof cursor !== 'string') {
      return respond(rpcError(id, -32602, 'Invalid params: cursor must be a string', corsHeaders));
    }
  }

  // MCP 2026-07-28 `server/discover`: the modern era's handshake-free view of
  // what `initialize` returns. Modern requests only; a legacy one reaches the
  // switch's unknown-method default exactly as before. serverInfo, resultType
  // and the cache hint are stamped by shapeModernResponse in mcpHandler.
  if (modernEra && method === 'server/discover') {
    return respond(rpcOk(id, {
      supportedVersions: allSupportedProtocolVersionsNewestFirst(),
      capabilities: modernServerCapabilities({ skills: !chatGpt }),
      instructions: catalog.modernInstructions,
    }, corsHeaders));
  }
  if (modernEra && method === 'subscriptions/listen') {
    const listen = modernListenResponse(req, id, body.params, corsHeaders);
    if (listen.status !== 200) usage.phase = 'transport';
    return listen;
  }

  // Dispatch
  switch (method) {
    case 'initialize': {
      const sessionId = mintSessionId((body.params as { clientInfo?: unknown } | null | undefined)?.clientInfo, claude);
      // Bind the server-minted session before content negotiation can return a
      // JSON response. Otherwise a different principal that learns the session
      // id can make the first SSE write and claim the replay bucket.
      if (sseOwner) claimSseSession(sessionId, sseOwner);
      const clientRequestedVersion = (body.params as { protocolVersion?: unknown } | null | undefined)?.protocolVersion;
      const negotiatedVersion = negotiateProtocolVersion(clientRequestedVersion);
      // `tools_array_bytes` is the bare TOOL_LIST_RESPONSE stringify, not the
      // full JSON-RPC envelope (jsonrpc/id/protocolVersion/capabilities add
      // fixed overhead). UA is sliced to 256 chars: a pathological 32 KB
      // custom UA would otherwise inflate every emitted line for that session.
      const clientUserAgent = (req.headers.get('User-Agent') ?? '').slice(0, 256);
      const clientName = sanitizeClientName(
        (body.params as { clientInfo?: { name?: unknown } } | null | undefined)?.clientInfo?.name,
      );
      emitTelemetry('mcp.tools_list_emitted', {
        auth_kind: context?.kind ?? 'anon',
        user_id: context ? principalIdForLog(context) : 'anon',
        tools_array_bytes: catalog.bytes,
        tool_count: catalog.tools.length,
        client_user_agent: clientUserAgent,
        client_name: clientName,
        client_source: classifyAgentClientHints([clientName, clientUserAgent]),
      });
      return respond(rpcOk(id, {
        protocolVersion: negotiatedVersion,
        capabilities: serverCapabilities({ skills: !chatGpt }),
        serverInfo: SERVER_INFO,
        instructions: catalog.instructions,
      }, { 'Mcp-Session-Id': sessionId, ...corsHeaders }));
    }
    case 'notifications/initialized':
      return new Response(null, { status: 202, headers: withMcpNoStore(corsHeaders) });
    case 'ping':
      return respond(rpcOk(id, {}, corsHeaders));
    case 'tools/list':
      return respond(rpcOk(id, { tools: catalog.tools }, corsHeaders));
    case 'tools/call': {
      // context is always set here. tools/call is never a PUBLIC_MCP_METHOD, and
      // since U7 a free-tier call takes the anon branch above but still sets an
      // explicit `{ kind: 'free' }` principal rather than leaving context null.
      // The guard narrows the type and hard-fails closed if that ever changes.
      if (!context) {
        usage.phase = 'auth';
        return authRequiredResponse(id, resourceMetadataUrl, corsHeaders);
      }
      const dispatched = await dispatchToolsCall(
        req,
        context,
        deps,
        body,
        corsHeaders,
        ctx,
        budget,
        freeAccountAllowance,
        resourceMetadataUrl,
        burstPerMinute ?? MCP_DEFAULT_BURST_PER_MINUTE,
        planKey,
        usage,
        inputErrorsAsToolResults,
        travelRiskAssessment,
        paymentFailed,
      );
      classifyDispatchedUsage(usage, dispatched);
      return respond(dispatched);
    }
    // Prompts are metadata-class — they ship a workflow template, not data.
    // Symmetric posture with `describe_tool`: quota-exempt (counting template
    // fetches against the 50/day cap would discourage exploration, which
    // defeats the prompt-discovery point), but the per-minute rate limit
    // applied above still gates abusive loops.
    case 'prompts/list':
      return respond(rpcOk(id, { prompts: chatGpt ? WITHOUT_SUMMARY_TOOLS_PROMPT_LIST_RESPONSE : PROMPT_LIST_RESPONSE }, corsHeaders));
    case 'prompts/get': {
      const params = body.params as { name?: unknown; arguments?: unknown } | null;
      if (!params || typeof params.name !== 'string') {
        return respond(rpcError(id, -32602, 'Invalid params: missing prompt name', corsHeaders));
      }
      const built = buildPromptResponse(params.name, params.arguments, chatGpt ? { hiddenTools } : {});
      if (!built.ok) return respond(rpcError(id, built.code, built.message, corsHeaders));
      return respond(rpcOk(id, { description: built.description, messages: built.messages }, corsHeaders));
    }
    case 'skills/list':
    case 'skills/get':
      // Not offered to ChatGPT (serverCapabilities).
      if (chatGpt) return respond(rpcError(id, -32601, `Method not found: ${method}`, corsHeaders));
      return respond(method === 'skills/list'
        ? buildSkillsListResponse(id, body.params, corsHeaders, claude)
        : buildSkillsGetResponse(id, body.params, corsHeaders, claude));
    // Resources split by data sensitivity. resources/list + the new
    // resources/templates/list are metadata-class — public catalog-enumeration
    // methods (in PUBLIC_MCP_METHODS, quota-exempt, anon-rate-limited) that
    // return only URIs / URI templates + names + descriptions, never data.
    // They use no `context`. resources/list surfaces the concrete PUBLIC
    // resources (metadata-only, anon-readable); resources/templates/list
    // surfaces the data-bearing URI templates.
    case 'resources/list':
      // Concrete DATA resources (worldmonitor://…, the metadata-only PUBLIC
      // freshness probe) lead; the MCP Apps `ui://` app-shell resources follow.
      // Both are metadata-class (URIs/names/descriptions, no data) and read
      // cleanly for an anonymous scanner reading the `resources` capability —
      // including the ui:// surface that signals MCP Apps support. The
      // data-bearing URI templates are surfaced separately via
      // resources/templates/list (a literal `{iso2}` URI can't resolve, so it
      // must not appear in a list an anonymous validator reads back).
      return respond(rpcOk(id, {
        resources: [
          ...RESOURCE_LIST_RESPONSE,
          ...UI_RESOURCE_LIST_RESPONSE,
          ...(context?.kind === 'pro' || context?.kind === 'user_key'
            ? ACCOUNT_RESOURCE_LIST_RESPONSE
            : []),
        ],
      }, corsHeaders));
    case 'resources/templates/list':
      return respond(rpcOk(id, { resourceTemplates: RESOURCE_TEMPLATE_LIST_RESPONSE }, corsHeaders));
    case 'resources/read':
      if (isSkillResourceRead) {
        if (!isSkillResourceUri(resourceReadUri, claude) || chatGpt) {
          return respond(rpcError(
            id,
            -32602,
            `Unknown skill resource uri "${resourceReadUri}".`,
            corsHeaders,
          ));
        }
        return respond(buildSkillResourceRead(id, resourceReadUri, corsHeaders));
      }
      // MCP Apps `ui://` read: a static, data-free HTML app shell served on the
      // public path (no context, no quota, no dispatch). Resolved above into
      // `uiResourceReadUri`.
      if (uiResourceReadUri) {
        return respond(await buildUiResourceRead(id, uiResourceReadUri, corsHeaders, { informOnly }));
      }
      // A PUBLIC data resource read (concrete, metadata-only freshness/health
      // probe) is likewise served anonymously + quota-exempt via its direct
      // reader — no data, no dispatchToolsCall, no Pro reservation.
      if (isPublicResourceRead) {
        return respond(await buildPublicResourceResponse(body, corsHeaders, { agentGuide: catalog.guide }));
      }
      // Account allowance status is authenticated but quota-exempt. The gated
      // branch above already resolved identity, durable token validity, and the
      // entitlement/meter selection. Read the same Redis keys as enforcement;
      // do not route through dispatchToolsCall, which would spend a call merely
      // to ask how many calls remain.
      if (isAccountResourceRead) {
        if (!context) {
          usage.phase = 'auth';
          return authRequiredResponse(id, resourceMetadataUrl, corsHeaders);
        }
        return respond(await buildAccountAllowanceResourceResponse(
          context,
          deps,
          body,
          corsHeaders,
          budget,
          freeAccountAllowance,
          Date.now(),
          { paymentFailed, informOnly },
        ));
      }
      // A data-bearing TEMPLATE instantiation MUST consume the Pro daily quota
      // IDENTICALLY to a tools/call to the equivalent tool. Asymmetric auth
      // here is a known MCP data-leak vector (a Pro user at the daily cap could
      // otherwise keep reading data via resources for free). The symmetry is
      // structural: buildResourceResponse synthesizes a tools/call body and
      // routes through dispatchToolsCall, inheriting the reservation +
      // telemetry path. `context` is always set here — a non-public
      // resources/read runs the gated path above; the guard fails closed.
      if (!context) {
        usage.phase = 'auth';
        return authRequiredResponse(id, resourceMetadataUrl, corsHeaders);
      }
      {
        const resourceRes = await buildResourceResponse(
          req,
          context,
          deps,
          body,
          corsHeaders,
          ctx,
          budget,
          freeAccountAllowance,
          resourceMetadataUrl,
          planKey,
          usage,
          paymentFailed,
        );
        classifyDispatchedUsage(usage, resourceRes);
        return respond(resourceRes);
      }
    case 'logging/setLevel': {
      const level = (body.params as { level?: string } | null)?.level;
      if (typeof level !== 'string' || !MCP_LOG_LEVELS.has(level)) {
        return respond(rpcError(id, -32602,
          `Invalid params: level must be one of ${[...MCP_LOG_LEVELS].join(', ')}`,
          corsHeaders,
        ));
      }
      return respond(rpcOk(id, {}, corsHeaders));
    }
    default:
      // Cap the echoed method name — an arbitrarily long one would otherwise
      // be reflected verbatim into the pre-auth error body (bandwidth
      // amplification). Mirrors the a2a.ts cap (Greptile #4824).
      return respond(rpcError(id, -32601, `Method not found: ${method.slice(0, 100)}`, corsHeaders));
  }
}

// ---------------------------------------------------------------------------
// Default Vercel-edge entry — wires production deps. Tests call mcpHandler
// directly with mock deps.
// ---------------------------------------------------------------------------
export default async function handler(
  req: Request,
  ctx?: { waitUntil: (p: Promise<unknown>) => void },
): Promise<Response> {
  return mcpHandler(req, PRODUCTION_DEPS, ctx);
}
