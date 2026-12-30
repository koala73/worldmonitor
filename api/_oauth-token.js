// @ts-expect-error — JS module, no declaration file
import { getOperatorKeys, keyFingerprint, sha256Hex } from './_crypto.js';
// @ts-expect-error — JS module, no declaration file
import { getRedisCredentials } from './_upstash-json.js';
import { validateUserApiKeyHash } from './_user-api-key.js';

/**
 * Bearer-to-context resolver for the OAuth + MCP edge.
 *
 * U6 of plan 2026-05-10-001 (`feat-pro-mcp-clerk-auth-quota-plan`) introduced
 * the discriminated `McpAuthContext` union — the same `oauth:token:<uuid>`
 * Redis namespace stores three identity types. Claude OAuth records also
 * carry claude: true for host policy. For operator keys the hash then lives
 * in { kind: 'env_key', api_key_hash, claude: true }.
 *
 *   Legacy (env-key issued, written by `storeNewTokens` / `storeLegacyToken`
 *   in `api/oauth/token.js`): a bare JSON-string holding either a 64-hex
 *   SHA-256 of a `wm_*` key (authorization_code / refresh) or a 16-char
 *   key-fingerprint (client_credentials).
 *     stored = "abc123..."           // typeof === 'string'
 *
 *   Pro (Clerk-grant issued, written by `storeProTokens` in
 *   `api/oauth/token.js` after U5's `/oauth/authorize-pro` flow): a JSON
 *   object carrying the Convex `mcpProTokens` row id and the user id.
 *     stored = { kind: 'pro', userId: 'user_abc', mcpTokenId: 'k57...' }
 *
 *   Dashboard key: { kind: 'user_key', api_key_hash: '<sha256>' }.
 *   Resolve its current owner through the shared key validator on each use;
 *   MCP applies the same entitlement and quota checks as header-based keys.
 *
 * The shapes coexist without a migration. Resolver dispatches
 * on `typeof raw` then on `raw.kind`. Authorization-code / refresh-token
 * issued access tokens also get `oauth:tokenfam:<uuid>`; when
 * `oauth:famrev:<family_id>` exists, the resolver rejects that bearer so
 * refresh-token reuse containment applies to already-issued access tokens too.
 *
 * Public surface:
 *   - `resolveBearerToContext(token)` — preferred. Returns the discriminated
 *     `McpAuthContext` union, or null on miss / malformed / unknown shape.
 *   - `resolveApiKeyFromBearer(token)` — legacy thin wrapper retained for
 *     callers that only know how to handle the env-key path. Returns the
 *     cleartext `wm_*` key for `kind:'env_key'`, null for `kind:'pro'`
 *     (callers expecting a key string have no contract for the Pro shape).
 *     U7's MCP edge will switch to `resolveBearerToContext` directly.
 */

async function fetchOAuthValue(key) {
  const creds = getRedisCredentials();
  if (!creds) return null;

  // Deliberately cross-deployment namespace (#7674): oauth:token/tokenfam/
  // famrev state is per-principal credential material, and BOTH sides of it
  // bypass the shared helpers — api/oauth/token.ts writes through its own
  // raw fetchers, this file reads through a raw GET. Keeping both bare (like
  // entitlements:* in server/_shared/entitlement-check.ts, P2-3) preserves
  // production-issued bearer resolution on preview deployments without
  // churning the auth surface, so this read must NOT gain the deployment
  // prefix even though the shared pipeline helpers now prefix app-owned keys
  // by default.
  const resp = await fetch(`${creds.url}/get/${encodeURIComponent(key)}`, {
    headers: { Authorization: `Bearer ${creds.token}`, 'User-Agent': 'worldmonitor-edge/1.0' },
    signal: AbortSignal.timeout(3_000),
  });
  // Throw on HTTP error so callers can distinguish Redis failure (→ 503) from missing token (→ 401).
  if (!resp.ok) throw new Error(`Redis HTTP ${resp.status}`);

  const data = await resp.json();
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Redis malformed response');
  }
  if (!data.result) return null;
  try { return JSON.parse(data.result); } catch { return null; }
}

async function fetchOAuthToken(uuid) {
  return fetchOAuthValue(`oauth:token:${uuid}`);
}

async function fetchAccessTokenFamily(uuid) {
  return fetchOAuthValue(`oauth:tokenfam:${uuid}`);
}

async function isRefreshFamilyRevoked(familyId) {
  return (await fetchOAuthValue(`oauth:famrev:${familyId}`)) != null;
}

// Legacy: 16-char fingerprint for client_credentials tokens (backward compat)
export async function resolveApiKeyFromFingerprint(fingerprint) {
  if (typeof fingerprint !== 'string' || !fingerprint) return null;
  const validKeys = getOperatorKeys();
  for (const k of validKeys) {
    if (await keyFingerprint(k) === fingerprint) return k;
  }
  return null;
}

// New: full SHA-256 (64 hex chars) for authorization_code / refresh_token issued tokens
export async function resolveApiKeyFromHash(fullHash) {
  if (typeof fullHash !== 'string' || fullHash.length !== 64) return null;
  const validKeys = getOperatorKeys();
  for (const k of validKeys) {
    if (await sha256Hex(k) === fullHash) return k;
  }
  return null;
}

/**
 * Resolve a bearer token to the `McpAuthContext` discriminated union.
 *
 *   { kind: 'env_key', apiKey: string }
 *   | { kind: 'pro',   userId: string, mcpTokenId: string }
 *   | { kind: 'user_key', userId: string }
 *   | null
 *
 * Branch logic:
 *   - typeof raw === 'string' → legacy bare-string. Length-dispatches to
 *     `resolveApiKeyFromHash` (64) or `resolveApiKeyFromFingerprint` (16).
 *   - raw.kind === 'pro' (with valid string `userId` + `mcpTokenId`) →
 *     `kind:'pro'` context. NOTE: this resolver does NOT call Convex
 *     `validateProMcpToken` — that revocation check belongs at the
 *     dispatcher (U7 / MCP edge / per-tool gate). Resolver only proves
 *     the bearer DECODES to a Pro identity; downstream proves the row
 *     is still active.
 *   - Anything else (bare-string with bad length, object with unknown
 *     `kind`, missing fields, unknown shape) → null. Defensive: future
 *     additions to the union must explicitly opt-in here, not implicitly
 *     leak through as a falsy / undefined branch.
 *
 * Throws on Redis HTTP failure (mirrors `fetchOAuthToken`) — callers map
 * that to 503. Returns null on Redis miss + JSON-parse failure (existing
 * behavior preserved; both indistinguishable from "bad bearer" upstream).
 */
export async function resolveBearerToContext(token) {
  if (!token || typeof token !== 'string') return null;
  const raw = await fetchOAuthToken(token);
  if (raw == null) return null;

  const familyId = await fetchAccessTokenFamily(token);
  if (typeof familyId === 'string' && familyId && await isRefreshFamilyRevoked(familyId)) {
    return null;
  }

  // Legacy bare-string: env-key path.
  if (typeof raw === 'string') {
    if (!raw) return null;
    let apiKey = null;
    if (raw.length === 64) apiKey = await resolveApiKeyFromHash(raw);
    else if (raw.length === 16) apiKey = await resolveApiKeyFromFingerprint(raw);
    return apiKey ? { kind: 'env_key', apiKey } : null;
  }

  const host = raw.claude === true ? { claude: true } : {};
  if (raw.kind === 'env_key' && raw.claude === true) {
    const apiKey = await resolveApiKeyFromHash(raw.api_key_hash);
    return apiKey ? { kind: 'env_key', apiKey, ...host } : null;
  }

  if (raw && typeof raw === 'object' && raw.kind === 'user_key') {
    const result = await validateUserApiKeyHash(raw.api_key_hash);
    if (!result.ok && result.status === 503) throw new Error('API key validation unavailable');
    const scope = typeof raw.scope === 'string' && raw.scope.trim() ? raw.scope.trim() : 'mcp';
    return result.ok ? { kind: 'user_key', userId: result.userId, scope, ...host } : null;
  }

  // New Pro object shape — defensive shape-check before trusting.
  if (raw && typeof raw === 'object' && raw.kind === 'pro') {
    const userId = typeof raw.userId === 'string' ? raw.userId : '';
    const mcpTokenId = typeof raw.mcpTokenId === 'string' ? raw.mcpTokenId : '';
    if (!userId || !mcpTokenId) return null;
    const scope = typeof raw.scope === 'string' && raw.scope.trim() ? raw.scope.trim() : 'mcp_pro';
    return { kind: 'pro', userId, mcpTokenId, scope, ...host };
  }

  // Unknown / future / malformed shape → null (no implicit pass-through).
  return null;
}

/**
 * Backward-compat wrapper. Returns the cleartext `wm_*` API key for the
 * legacy env-key path; null for the Pro path (legacy callers have no
 * contract for `{userId, mcpTokenId}` and would mis-handle a Pro bearer).
 *
 * U7's MCP edge will call `resolveBearerToContext` directly. Until then,
 * the only caller (`api/mcp.ts`) keeps the env-key-only contract — Pro
 * bearers correctly resolve to "no API key" and 401 at that layer, which
 * is a safe interim posture (Pro flow can't reach the MCP server until
 * U7 ships the union-aware path).
 */
export async function resolveApiKeyFromBearer(token) {
  const ctx = await resolveBearerToContext(token);
  if (!ctx) return null;
  if (ctx.kind === 'env_key') return ctx.apiKey;
  return null;
}
