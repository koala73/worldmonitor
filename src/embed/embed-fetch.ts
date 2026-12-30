import { createTimeoutSignal, createRequestTimeoutSignal } from '@/services/timeout-signal';
import { getEmbedPanelFreeTier, type EmbedLayerId, type EmbedPanelId } from '../../shared/embed-panels';
import {
  buildPublicEmbedFrameSearch,
  canonicalizeEmbedLayers,
  EMBED_MAP_FRAME_PATH,
  type EmbedMapFrameResponse,
} from '../../shared/embed-map-frame';
import { EMBED_PARENT_ORIGIN_HEADER } from '../../shared/embed-access';
import type { EmbedCredential } from '@/embed/embed-credential';

export interface EmbedGrant {
  token: string;
  expiresAt: number;
}

/**
 * Outcome of the key → grant exchange.
 *
 * `denied` and `unavailable` are deliberately different: a denial is terminal,
 * so the frame drops to the free tier, while an unavailable answer means we
 * could not find out and the frame keeps its last render rather than blanking
 * a customer's wall display over a transient billing lookup.
 */
export type EmbedGrantResult =
  | { status: 'granted'; grant: EmbedGrant }
  | { status: 'denied' }
  | { status: 'unavailable'; retryAfterMs: number };

const DEFAULT_GRANT_RETRY_MS = 60_000;
const DEFAULT_FRAME_RETRY_MS = 60_000;
const MIN_FRAME_RETRY_MS = 1_000;
const MAX_FRAME_RETRY_MS = 60_000;
/** Re-mint slightly early so a poll never races the expiry. */
const GRANT_RENEW_SKEW_MS = 60_000;

export class EmbedMapFrameUnavailableError extends Error {
  constructor(readonly retryAfterMs: number) {
    super('Embed map frame temporarily unavailable');
    this.name = 'EmbedMapFrameUnavailableError';
  }
}

function frameRetryAfterMs(response: Response): number {
  const seconds = Number(response.headers.get('Retry-After'));
  if (!Number.isFinite(seconds) || seconds <= 0) return DEFAULT_FRAME_RETRY_MS;
  return Math.min(MAX_FRAME_RETRY_MS, Math.max(MIN_FRAME_RETRY_MS, seconds * 1_000));
}

export interface EmbedEntitlementResponse {
  allowed: boolean;
  panel?: EmbedPanelId;
  public?: boolean;
  accountId?: string;
  error?: string;
  /** Mirrors `EmbedEntitlementBody.deprecatedCredential` on the edge. */
  deprecatedCredential?: 'user_api_key' | 'enterprise_key';
}

/**
 * Attach the partner key and the origin that posted it. The server refuses a
 * key that declares origins when this origin is missing or not on its list.
 */
function setCredentialHeaders(headers: Headers, credential: EmbedCredential): Headers {
  headers.set('X-WorldMonitor-Key', credential.key);
  if (credential.origin) headers.set(EMBED_PARENT_ORIGIN_HEADER, credential.origin);
  return headers;
}

/**
 * Fetch wrapper for keyed embed RPCs. Always omits cookies so a logged-in
 * World Monitor viewer cannot authenticate the partner's embed as themselves.
 */
export function createKeyedEmbedFetch(credential: EmbedCredential): typeof fetch {
  return (input, init) => {
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => {
        headers.set(key, value);
      });
    }
    setCredentialHeaders(headers, credential);
    return globalThis.fetch(input, { ...init, signal: createRequestTimeoutSignal(input, init, 15_000), headers, credentials: 'omit' });
  };
}

export async function fetchEmbedEntitlement(
  panel: EmbedPanelId,
  credential: EmbedCredential | null,
): Promise<{ ok: boolean; status: number; body: EmbedEntitlementResponse }> {
  const url = new URL('/api/embed/entitlement', window.location.origin);
  url.searchParams.set('panel', panel);
  const headers = new Headers({ Accept: 'application/json' });
  if (credential) setCredentialHeaders(headers, credential);
  const resp = await globalThis.fetch(url.toString(), {
    signal: createTimeoutSignal(15_000),
    method: 'GET',
    headers,
    credentials: 'omit',
  });
  let body: EmbedEntitlementResponse = { allowed: false };
  try {
    const parsed: unknown = await resp.json();
    if (parsed && typeof parsed === 'object') {
      body = parsed as EmbedEntitlementResponse;
    }
  } catch {
    body = { allowed: false, error: 'invalid_entitlement_response' };
  }
  return { ok: resp.ok && body.allowed === true, status: resp.status, body };
}

/**
 * Exchange the embedding account's `wme_` key for a short-lived, panel-scoped
 * grant. Called once at frame boot and again when the grant nears expiry, so
 * the key itself never rides a poll.
 */
export async function mintEmbedGrant(
  panel: EmbedPanelId,
  credential: EmbedCredential,
): Promise<EmbedGrantResult> {
  const url = new URL('/api/embed/session', window.location.origin);
  url.searchParams.set('panel', panel);

  let resp: Response;
  try {
    resp = await globalThis.fetch(url.toString(), {
      signal: createTimeoutSignal(15_000),
      method: 'POST',
      headers: setCredentialHeaders(new Headers({ Accept: 'application/json' }), credential),
      credentials: 'omit',
    });
  } catch {
    // A network failure says nothing about entitlement, so it must not be
    // read as a denial.
    return { status: 'unavailable', retryAfterMs: DEFAULT_GRANT_RETRY_MS };
  }

  if (resp.status === 429 || resp.status >= 500) {
    const header = Number(resp.headers.get('Retry-After'));
    return {
      status: 'unavailable',
      retryAfterMs: Number.isFinite(header) && header > 0 ? header * 1000 : DEFAULT_GRANT_RETRY_MS,
    };
  }
  if (!resp.ok) {
    const denial = await resp.json().catch(() => null) as { error?: unknown } | null;
    if (denial?.error === 'origin_not_allowed') {
      // The map still renders at its free tier, so without this the partner
      // has no signal that a missing www or port in their list is the cause.
      console.warn(
        `[worldmonitor-embed] This embed key does not list ${credential.origin || 'this website'} `
        + 'as an allowed website, so the map shows its free tier. Create a key that lists it: '
        + 'World Monitor dashboard → Settings → Embeds.',
      );
    }
    return { status: 'denied' };
  }

  let body: { grant?: unknown; expiresAt?: unknown };
  try {
    body = await resp.json() as { grant?: unknown; expiresAt?: unknown };
  } catch {
    return { status: 'unavailable', retryAfterMs: DEFAULT_GRANT_RETRY_MS };
  }
  if (typeof body.grant !== 'string' || typeof body.expiresAt !== 'number') {
    return { status: 'unavailable', retryAfterMs: DEFAULT_GRANT_RETRY_MS };
  }
  return { status: 'granted', grant: { token: body.grant, expiresAt: body.expiresAt } };
}

export function isEmbedGrantExpiring(grant: EmbedGrant, now = Date.now()): boolean {
  return grant.expiresAt - now <= GRANT_RENEW_SKEW_MS;
}

/**
 * Fetch the composed map frame.
 *
 * Keyless requests are built through `buildPublicEmbedFrameSearch`, the same
 * module the edge validates against, so the URL this client emits is exactly
 * the one that may be shared-cached. A header could not do that job: a CDN hit
 * is decided before the origin ever sees one (#5386).
 *
 * A keyless request for a layer outside the free tier has no cacheable shape,
 * so it falls through to the uncached URL and the edge answers `not-entitled`
 * for that layer — correct, just not shared.
 */
export async function fetchEmbedMapFrame(
  layerIds: readonly EmbedLayerId[],
  grant: EmbedGrant | null,
): Promise<EmbedMapFrameResponse> {
  const origin = window.location.origin;
  const headers: Record<string, string> = { Accept: 'application/json' };

  let target: string;
  if (grant) {
    headers['X-WorldMonitor-Grant'] = grant.token;
    const url = new URL(EMBED_MAP_FRAME_PATH, origin);
    url.searchParams.set('layers', canonicalizeEmbedLayers(layerIds).join(','));
    target = url.toString();
  } else {
    target = `${origin}${EMBED_MAP_FRAME_PATH}?${publicFrameSearch(layerIds)}`;
  }

  const resp = await globalThis.fetch(target, {
    signal: createTimeoutSignal(15_000),
    method: 'GET',
    headers,
    credentials: 'omit',
  });
  if (resp.status === 429 || resp.status >= 500) {
    throw new EmbedMapFrameUnavailableError(frameRetryAfterMs(resp));
  }
  if (!resp.ok) throw new Error(`Embed map frame request failed: ${resp.status}`);
  return await resp.json() as EmbedMapFrameResponse;
}

/**
 * The cacheable query for the free layers among `layerIds`, falling back to
 * the plain uncacheable query when none qualify.
 *
 * Paid layers are dropped from the keyless URL rather than carried into it:
 * a keyless caller cannot receive them either way, and naming them would
 * multiply the shared key space past its seven free subsets. The frame marks
 * them un-ready from their absence in the response, which is the same outcome
 * an explicit `not-entitled` would produce.
 */
function publicFrameSearch(layerIds: readonly EmbedLayerId[]): string {
  const free = getEmbedPanelFreeTier('map');
  const eligible = free
    ? canonicalizeEmbedLayers(layerIds).filter((id) => free.layers.includes(id))
    : [];
  if (eligible.length === 0) {
    return `layers=${canonicalizeEmbedLayers(layerIds).join(',')}`;
  }
  return buildPublicEmbedFrameSearch(eligible);
}
