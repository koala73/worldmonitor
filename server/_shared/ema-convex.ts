/**
 * Edge client for the Enterprise Managed Auth routes in convex/http.ts
 * (/api/internal-ema-*). Every function returns `{ kind: 'transient' }` on a
 * missing env, network error, timeout, non-2xx or malformed body, so callers
 * answer a retryable 503 instead of a definitive OAuth refusal.
 */

import { getConvexSharedSecret, getConvexSiteUrl } from './entitlement-check';

const CONVEX_TIMEOUT_MS = 5_000;

export type EmaTransient = { kind: 'transient' };

async function postConvex(path: string, body: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  const siteUrl = getConvexSiteUrl();
  const secret = getConvexSharedSecret();
  if (!siteUrl || !secret) return null;
  try {
    const resp = await fetch(`${siteUrl}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'worldmonitor-gateway/1.0',
        'x-convex-shared-secret': secret,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(CONVEX_TIMEOUT_MS),
    });
    if (!resp.ok) return null;
    const data = await resp.json().catch(() => null);
    return data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export type EmaResolveResult = { kind: 'found'; accountId?: string } | { kind: 'not_found' } | EmaTransient;

/** Gate key discovery. Shared issuers select the workspace after signature verification. */
export async function resolveEmaWorkspace(issuer: string, audTenant: string | undefined): Promise<EmaResolveResult> {
  const data = await postConvex('/api/internal-ema-resolve', { issuer, audTenant });
  if (audTenant === undefined && data?.memberMatchRequired === true) return { kind: 'found' };
  if (!data || !('accountId' in data)) return { kind: 'transient' };
  return typeof data.accountId === 'string' && data.accountId
    ? { kind: 'found', accountId: data.accountId }
    : { kind: 'not_found' };
}

export type EmaExchangeResult =
  | { kind: 'ok'; userId: string; tokenId: string }
  | { kind: 'refused'; reason: string }
  | EmaTransient;

export async function exchangeEmaAssertion(args: {
  issuer: string;
  audTenant?: string;
  email: string;
  clientId: string;
  name?: string;
}): Promise<EmaExchangeResult> {
  const data = await postConvex('/api/internal-ema-exchange', args);
  if (!data) return { kind: 'transient' };
  if (data.ok === true && typeof data.userId === 'string' && typeof data.tokenId === 'string') {
    return { kind: 'ok', userId: data.userId, tokenId: data.tokenId };
  }
  if (data.ok === false && typeof data.reason === 'string') {
    return data.reason === 'transient' ? { kind: 'transient' } : { kind: 'refused', reason: data.reason };
  }
  return { kind: 'transient' };
}

export type EmaSetupContextResult =
  | { kind: 'admin'; accountId: string; accountName: string }
  | { kind: 'not_admin' }
  | EmaTransient;

/** The Enterprise account `userId` administers and may turn EMA on for. */
export async function getEmaSetupContext(userId: string): Promise<EmaSetupContextResult> {
  const data = await postConvex('/api/internal-ema-setup-context', { userId });
  if (!data || !('context' in data)) return { kind: 'transient' };
  const context = data.context as { accountId?: unknown; accountName?: unknown } | null;
  if (context && typeof context.accountId === 'string' && typeof context.accountName === 'string') {
    return { kind: 'admin', accountId: context.accountId, accountName: context.accountName };
  }
  return { kind: 'not_admin' };
}

export type EmaApplySetupResult =
  | { kind: 'ok'; audTenant: string }
  | { kind: 'refused'; error: 'access_denied' | 'invalid_issuer' }
  | EmaTransient;

export async function applyEmaSetup(userId: string, accountId: string, issuer: string): Promise<EmaApplySetupResult> {
  const data = await postConvex('/api/internal-ema-apply-setup', { userId, accountId, issuer });
  if (!data) return { kind: 'transient' };
  if (data.ok === true && typeof data.audTenant === 'string') return { kind: 'ok', audTenant: data.audTenant };
  if (data.ok === false && (data.error === 'access_denied' || data.error === 'invalid_issuer')) {
    return { kind: 'refused', error: data.error };
  }
  return { kind: 'transient' };
}
