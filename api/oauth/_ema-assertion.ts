/**
 * Identity assertion (ID-JAG) checks for the Enterprise Managed Auth
 * jwt-bearer grant in api/oauth/token.ts. Implements the validation list in
 * https://claude.com/docs/connectors/building/enterprise-managed-auth for
 * Claude-issued assertions only.
 *
 * Two passes over the same claim rules:
 *   1. `precheckAssertion` reads the UNVERIFIED header and payload and refuses
 *      anything that cannot pass, before the caller spends a Convex lookup or
 *      a key fetch on it. The issuer shape check pins discovery fetches to
 *      identity.anthropic.com.
 *   2. `verifyAssertion` verifies the signature with jose against the
 *      issuer's published keys and re-applies every claim rule to the
 *      verified payload.
 */

import {
  createRemoteJWKSet,
  customFetch,
  decodeJwt,
  decodeProtectedHeader,
  errors as joseErrors,
  jwtVerify,
  type JWTPayload,
  type JWTVerifyGetKey,
} from 'jose';
import { isClaudeIssuerUrl } from '../../shared/ema-issuer.js';
import { stripTrailingSlashes } from '../../shared/strip-trailing-slashes.js';

export const ID_JAG_TYP = 'oauth-id-jag+jwt';
export const CLOCK_SKEW_SECONDS = 60;
const ALLOWED_ALGS = ['ES256', 'RS256'];
const ISSUER_CONFIG_TTL_MS = 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 3_000;
const USER_AGENT = 'worldmonitor-oauth/1.0 (+https://www.worldmonitor.app)';
// Published MCP resources: the origin-wide document and MCP transports on
// any allowed host (api/oauth-protected-resource.ts, api/_agent-metadata.ts).
const RESOURCE_HOST = /^(?:[a-z0-9-]+\.)?worldmonitor\.app$/;
const RESOURCE_PATHS = new Set(['/', '/mcp', '/mcp/claude', '/api/mcp']);

export interface AssertionClaims {
  iss: string;
  sub: string;
  jti: string;
  exp: number;
  email: string;
  audTenant?: string;
}

export type AssertionCheck =
  | { ok: true; claims: AssertionClaims }
  | { ok: false; reason: string };

export type VerifyResult = AssertionCheck | { ok: 'transient' };

interface ClaimRules {
  expectedAudience: string;
  clientId: string;
  nowSeconds: number;
}

function audienceMatches(aud: unknown, expected: string): boolean {
  if (typeof aud === 'string') return aud === expected;
  return Array.isArray(aud) && aud.length === 1 && aud[0] === expected;
}

function nonEmptyString(value: unknown, max = 2048): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function checkClaims(
  header: { typ?: unknown; alg?: unknown },
  payload: JWTPayload,
  rules: ClaimRules,
): AssertionCheck {
  if (header.typ !== ID_JAG_TYP) return { ok: false, reason: 'typ' };
  if (typeof header.alg !== 'string' || !ALLOWED_ALGS.includes(header.alg)) return { ok: false, reason: 'alg' };
  if (!isClaudeIssuerUrl(payload.iss)) return { ok: false, reason: 'issuer' };
  if (!audienceMatches(payload.aud, rules.expectedAudience)) return { ok: false, reason: 'audience' };
  if (payload.client_id !== rules.clientId) return { ok: false, reason: 'client_id' };
  if (!nonEmptyString(payload.sub)) return { ok: false, reason: 'sub' };
  if (typeof payload.exp !== 'number' || payload.exp + CLOCK_SKEW_SECONDS <= rules.nowSeconds) {
    return { ok: false, reason: 'exp' };
  }
  if (typeof payload.iat !== 'number' || payload.iat > rules.nowSeconds + CLOCK_SKEW_SECONDS) {
    return { ok: false, reason: 'iat' };
  }
  if (!nonEmptyString(payload.jti, 512)) return { ok: false, reason: 'jti' };
  // Claude-issued assertions name the member by their Claude account email.
  if (!nonEmptyString(payload.email, 320) || !payload.email.includes('@')) return { ok: false, reason: 'email' };
  const audTenant = payload.aud_tenant;
  if (audTenant !== undefined && !nonEmptyString(audTenant, 256)) return { ok: false, reason: 'aud_tenant' };
  return {
    ok: true,
    claims: {
      iss: payload.iss,
      sub: payload.sub,
      jti: payload.jti,
      exp: payload.exp,
      email: payload.email,
      ...(audTenant !== undefined ? { audTenant } : {}),
    },
  };
}

/** Unverified pass: refuse what can never verify before any I/O. */
export function precheckAssertion(assertion: string, rules: ClaimRules): AssertionCheck {
  if (assertion.length > 16_384) return { ok: false, reason: 'size' };
  let header: ReturnType<typeof decodeProtectedHeader>;
  let payload: JWTPayload;
  try {
    header = decodeProtectedHeader(assertion);
    payload = decodeJwt(assertion);
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  return checkClaims(header, payload, rules);
}

// ---------------------------------------------------------------------------
// Issuer keys
// ---------------------------------------------------------------------------

type KeySetEntry = { getKey: JWTVerifyGetKey; expiresAt: number };
const keySets = new Map<string, KeySetEntry>();

export function __resetEmaKeySetsForTest(): void {
  keySets.clear();
}

export type KeySetResult = { ok: true; getKey: JWTVerifyGetKey } | { ok: false } | { ok: 'transient' };

/**
 * `<iss>/.well-known/openid-configuration` → `jwks_uri` → a jose remote key
 * set. A Claude issuer's document is not a full OpenID configuration, so only
 * `issuer` and `jwks_uri` are read. Keys come only from this document, never
 * from the assertion header. jose refetches the key set on an unknown `kid`.
 */
export async function loadIssuerKeySet(
  iss: string,
  fetchImpl: typeof fetch,
  nowMs: number,
): Promise<KeySetResult> {
  const cached = keySets.get(iss);
  if (cached && cached.expiresAt > nowMs) return { ok: true, getKey: cached.getKey };

  let resp: Response;
  try {
    resp = await fetchImpl(`${iss}/.well-known/openid-configuration`, {
      headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
      // The edge runtime throws on `redirect: 'error'`; 'manual' plus the
      // check below gives the same guarantee: a redirect is never followed.
      redirect: 'manual',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch {
    return { ok: 'transient' };
  }
  if (isRedirect(resp)) return { ok: false };
  if (resp.status >= 500 || resp.status === 429) return { ok: 'transient' };
  if (!resp.ok) return { ok: false };
  let doc: { issuer?: unknown; jwks_uri?: unknown } | null;
  try {
    doc = (await resp.json()) as { issuer?: unknown; jwks_uri?: unknown } | null;
  } catch {
    return { ok: 'transient' };
  }
  if (!doc || typeof doc !== 'object' || doc.issuer !== iss || typeof doc.jwks_uri !== 'string') return { ok: false };
  let jwksUrl: URL;
  try {
    jwksUrl = new URL(doc.jwks_uri);
  } catch {
    return { ok: false };
  }
  if (jwksUrl.protocol !== 'https:') return { ok: false };

  const getKey = createRemoteJWKSet(jwksUrl, {
    timeoutDuration: FETCH_TIMEOUT_MS,
    headers: { 'User-Agent': USER_AGENT },
    // A redirected key set is answered as an empty one, so the assertion
    // fails verification instead of the redirect being followed.
    [customFetch]: async (url: string, options: RequestInit) => {
      const keysResp = await fetchImpl(url, { ...options, redirect: 'manual' });
      return isRedirect(keysResp) ? Response.json({ keys: [] }) : keysResp;
    },
  });
  keySets.set(iss, { getKey, expiresAt: nowMs + ISSUER_CONFIG_TTL_MS });
  return { ok: true, getKey };
}

function isRedirect(resp: Response): boolean {
  return resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400);
}

/** True when a jose failure says nothing about the assertion itself. */
function isTransientJoseError(err: unknown): boolean {
  if (err instanceof joseErrors.JWKSTimeout) return true;
  if (!(err instanceof joseErrors.JOSEError)) return true;
  // A non-200 or unparsable key set response surfaces as the generic error.
  return err.code === 'ERR_JOSE_GENERIC';
}

/** Verified pass: signature against the issuer's keys, then every claim rule again. */
export async function verifyAssertion(
  assertion: string,
  getKey: JWTVerifyGetKey,
  rules: ClaimRules,
): Promise<VerifyResult> {
  try {
    const { payload, protectedHeader } = await jwtVerify(assertion, getKey, {
      algorithms: ALLOWED_ALGS,
      typ: ID_JAG_TYP,
      clockTolerance: CLOCK_SKEW_SECONDS,
      currentDate: new Date(rules.nowSeconds * 1000),
      requiredClaims: ['iss', 'sub', 'aud', 'exp', 'iat', 'jti', 'client_id'],
    });
    return checkClaims(protectedHeader, payload, rules);
  } catch (err) {
    if (isTransientJoseError(err)) return { ok: 'transient' };
    return { ok: false, reason: err instanceof joseErrors.JOSEError ? err.code : 'verify' };
  }
}

/**
 * RFC 8707 `resource`: the whole value must be one this server publishes,
 * ignoring a trailing slash, host letter case and a default port.
 */
export function isPublishedMcpResource(resource: string): boolean {
  let url: URL;
  try {
    url = new URL(resource);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.port) {
    return false;
  }
  if (!RESOURCE_HOST.test(url.hostname)) return false;
  return RESOURCE_PATHS.has(stripTrailingSlashes(url.pathname));
}
