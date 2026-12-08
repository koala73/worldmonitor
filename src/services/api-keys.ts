import { createTimeoutSignal } from '@/services/timeout-signal';
/**
 * Frontend service for managing user API keys.
 *
 * Uses a live-session-gated edge route for creation and Convex for list/revoke in
 * convex/apiKeys.ts. Key generation + hashing happens client-side so the
 * plaintext key is shown to the user exactly once without a round-trip
 * that could log it.
 */

import {
  getConvexClient,
  getConvexApi,
  waitForConvexAuthForUser,
} from './convex-client';
import { getClerkToken, getClerkSessionToken, getCurrentClerkUser } from './clerk';
import {
  assertAccountStillCurrent,
  settleAccountOperation,
} from './account-operation';
import { isDesktopRuntime } from './desktop-runtime';
import {
  isRetryableProFailoverStatus,
  resolveDashboardApiFallbackUrl,
} from '../../shared/checkout-api-origin';

export interface ApiKeyInfo {
  id: string;
  name: string;
  keyPrefix: string;
  createdAt: number;
  lastUsedAt?: number;
  revokedAt?: number;
  /** Fixed at creation. Convex reports legacy rows as `api`. */
  keyKind?: ApiKeyKind;
}

/**
 * `desktop` keys give the subscriber's own desktop app what a signed-in Pro
 * session gets, minus the API-only surfaces (plan 2026-10-25-001).
 */
export type ApiKeyKind = 'api' | 'desktop';

export interface CreateApiKeyResult {
  id: string;
  name: string;
  keyPrefix: string;
  /** Plaintext key — shown to the user ONCE. */
  key: string;
}

/** Generate a random key: wm_<40 hex chars> (20 bytes = 160 bits). */
export function generateKey(): string {
  const raw = new Uint8Array(20);
  crypto.getRandomValues(raw);
  const hex = Array.from(raw, (b) => b.toString(16).padStart(2, '0')).join('');
  return `wm_${hex}`;
}

/** SHA-256 hex digest of a string. */
async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

// Exceeds the full edge route budget (5s rate-limit + 3s Clerk liveness +
// 15s Convex relay = 23s) plus cold-start JWKS headroom, so the browser does
// not abort a valid in-flight key creation and lose the plaintext key.
export const API_KEY_CREATE_ATTEMPT_TIMEOUT_MS = 30_000;
export const API_KEY_CREATE_RETRY_DELAY_MS = 1_500;
export const API_KEY_CREATE_MAX_RETRY_DELAY_MS = 5_000;

export interface ApiKeyCreateTransportDeps {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  delay: (ms: number) => Promise<void>;
  createTimeoutSignal: (ms: number) => AbortSignal;
  beforeRetry?: () => void;
}

export interface PostCreateApiKeyArgs {
  url: string;
  fallbackUrl?: string;
  token: string;
  payload: Record<string, unknown>;
}

function isTimeoutOrAbort(err: unknown): boolean {
  const name = (err as { name?: unknown } | null)?.name;
  return name === 'TimeoutError' || name === 'AbortError';
}

function isHostSpecificBlock403(result: unknown): boolean {
  if (!result || typeof result !== 'object') return true;
  const body = result as { error?: unknown; code?: unknown };
  // Real application 403s from convex/http.ts carry an error code string (e.g.
  // API_ACCESS_REQUIRED, ACCOUNT_DELETION_IN_PROGRESS) and no Cloudflare
  // `agent_request_blocked` marker. Non-JSON HTML pages parse as null above.
  return typeof body.error !== 'string' || body.code === 'agent_request_blocked';
}

function parseRetryDelayMs(retryAfterHeader: string | null): number {
  const seconds = Number(retryAfterHeader);
  if (!Number.isFinite(seconds) || seconds <= 0) return API_KEY_CREATE_RETRY_DELAY_MS;
  return Math.min(Math.max(Math.ceil(seconds * 1_000), API_KEY_CREATE_RETRY_DELAY_MS), API_KEY_CREATE_MAX_RETRY_DELAY_MS);
}

/**
 * POST /api/user-api-keys with at most one failover/retry.
 *
 * The client generates `keyHash` once and sends the same payload on any retry,
 * so Convex's `assertUniqueKeyHash` guarantees a retry can never mint a second
 * key. Timeouts/aborts stay single-shot, and application 4xx refusals (400,
 * 401, application JSON 403, 409, 429) return immediately without retrying.
 */
export async function postCreateApiKey(
  deps: ApiKeyCreateTransportDeps,
  args: PostCreateApiKeyArgs,
): Promise<{ response: Response; result: Record<string, unknown> | null }> {
  const fallbackUrl =
    typeof args.fallbackUrl === 'string' && args.fallbackUrl.length > 0 && args.fallbackUrl !== args.url
      ? args.fallbackUrl
      : undefined;
  const serializedBody = JSON.stringify(args.payload);

  const attempt = async (targetUrl: string): Promise<{ response: Response; result: Record<string, unknown> | null }> => {
    const response = await deps.fetch(targetUrl, {
      signal: deps.createTimeoutSignal(API_KEY_CREATE_ATTEMPT_TIMEOUT_MS),
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${args.token}` },
      body: serializedBody,
    });
    const raw = await response.json().catch((err: unknown) => {
      if (isTimeoutOrAbort(err)) throw err;
      return null;
    });
    const result = raw && typeof raw === 'object' && !Array.isArray(raw)
      ? raw as Record<string, unknown>
      : null;
    return { response, result };
  };

  let immediateFailover = false;
  let retryDelayMs = API_KEY_CREATE_RETRY_DELAY_MS;

  try {
    const first = await attempt(args.url);
    if (first.response.ok) return first;

    const status = first.response.status;
    // Billing-verification 503s were already retried once by withBillingVerificationRetry.
    if (status === 503 && first.response.headers.get('X-Billing-Verification')) {
      return first;
    }

    if (status === 403) {
      if (!fallbackUrl || !isHostSpecificBlock403(first.result)) return first;
      immediateFailover = true;
    } else if (isRetryableProFailoverStatus(status)) {
      if (fallbackUrl && typeof first.result?.error !== 'string') {
        // Non-JSON 5xx (Cloudflare/proxy error page) on primary host: fail over immediately.
        immediateFailover = true;
      } else {
        retryDelayMs = parseRetryDelayMs(first.response.headers.get('Retry-After'));
      }
    } else {
      return first;
    }
  } catch (err) {
    if (isTimeoutOrAbort(err)) throw err;
    if (fallbackUrl) immediateFailover = true;
  }

  deps.beforeRetry?.();
  if (!immediateFailover) {
    await deps.delay(retryDelayMs);
    deps.beforeRetry?.();
  }
  return attempt(fallbackUrl ?? args.url);
}

/**
 * Create a new API key (or, with `keyKind: 'desktop'`, a desktop key) for the
 * current user. Returns the full plaintext key (shown once) and metadata.
 */
export async function createApiKey(name: string, keyKind: ApiKeyKind = 'api'): Promise<CreateApiKeyResult> {
  const noun = keyKind === 'desktop' ? 'desktop key' : 'API key';
  const action = `creating the ${noun}`;
  const userId = getCurrentClerkUser()?.id;
  if (!userId) throw new Error(`Sign in to create ${keyKind === 'desktop' ? 'a' : 'an'} ${noun}.`);

  const plaintext = generateKey();
  const keyPrefix = plaintext.slice(0, 8);
  const keyHash = await sha256Hex(plaintext);

  const token = await settleAccountOperation(userId, action, getClerkSessionToken);
  if (!token) throw new Error(`Account changed while ${action}. Try again.`);
  assertAccountStillCurrent(userId, action);

  const payload = keyKind === 'desktop'
    ? { name: name.trim(), keyPrefix, keyHash, keyKind }
    : { name: name.trim(), keyPrefix, keyHash };

  const { response, result } = await settleAccountOperation(
    userId,
    action,
    () => postCreateApiKey(
      {
        fetch: (url, init) => fetch(url, init),
        delay: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        createTimeoutSignal,
        beforeRetry: () => assertAccountStillCurrent(userId, action),
      },
      {
        url: '/api/user-api-keys',
        fallbackUrl: resolveDashboardApiFallbackUrl('/user-api-keys', isDesktopRuntime()),
        token,
        payload,
      },
    ),
  );
  assertAccountStillCurrent(userId, action);
  if (!response.ok) throw new Error(typeof result?.error === 'string' ? result.error : 'service_unavailable');
  if (!result || typeof result.id !== 'string' || typeof result.name !== 'string' || typeof result.keyPrefix !== 'string') {
    throw new Error('service_unavailable');
  }

  return { id: result.id, name: result.name, keyPrefix: result.keyPrefix, key: plaintext };
}

/** List all API keys for the current user. */
export async function listApiKeys(): Promise<ApiKeyInfo[]> {
  const userId = getCurrentClerkUser()?.id;
  if (!userId) return [];

  const [client, api] = await Promise.all([getConvexClient(), getConvexApi()]);
  if (!client || !api) return [];
  if (!await waitForConvexAuthForUser(userId)) {
    assertAccountStillCurrent(userId, 'loading API keys');
    throw new Error('Authentication unavailable while loading API keys. Try again.');
  }

  return settleAccountOperation(
    userId,
    'loading API keys',
    () => client.query((api as any).apiKeys.listApiKeys, {}),
  );
}

/** Revoke an API key by its Convex document ID. */
export async function revokeApiKey(keyId: string): Promise<void> {
  const userId = getCurrentClerkUser()?.id;
  if (!userId) throw new Error('Sign in to revoke API keys.');

  const [client, api] = await Promise.all([getConvexClient(), getConvexApi()]);
  if (!client || !api) throw new Error('Convex unavailable');
  if (!await waitForConvexAuthForUser(userId)) {
    assertAccountStillCurrent(userId, 'revoking the API key');
    throw new Error('Authentication unavailable while revoking the API key. Try again.');
  }

  const result = await settleAccountOperation(
    userId,
    'revoking the API key',
    () => client.mutation((api as any).apiKeys.revokeApiKey, { keyId }),
  );
  assertAccountStillCurrent(userId, 'revoking the API key');

  // Await cache bust so the gateway stops accepting the revoked key immediately.
  // If this fails, the 60s cache TTL limits the staleness window.
  if (result?.keyHash) {
    const token = await settleAccountOperation(
      userId,
      'invalidating the API key cache',
      getClerkToken,
    );
    if (token) {
      assertAccountStillCurrent(userId, 'invalidating the API key cache');
      const resp = await settleAccountOperation(
        userId,
        'invalidating the API key cache',
        () => fetch('/api/invalidate-user-api-key-cache', {
          signal: createTimeoutSignal(15_000),
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ keyHash: result.keyHash }),
        }).catch(() => new Response(null, { status: 503 })),
      );
      assertAccountStillCurrent(userId, 'invalidating the API key cache');
      if (!resp.ok) {
        console.warn('[api-keys] cache invalidation failed:', resp.status);
      }
    }
  }
}
