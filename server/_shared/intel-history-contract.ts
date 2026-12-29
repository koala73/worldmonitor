/**
 * Runtime contract and successful-read cache for the intelligence-history RPCs.
 * buf.validate annotations describe the public surface, but the Edge gateway
 * does not install a validator, so handlers must enforce the same constraints.
 */

import { ValidationError } from '../../src/generated/server/worldmonitor/intelligence/v1/service_server';
import { cachedFetchJsonWithMeta } from './redis';

/**
 * Domains the intel-history collectors write (scripts/_seed-history.mjs callers).
 * Mirrored by the three request protos' `domain` pattern and the MCP enum in
 * api/mcp/registry/rpc-tools.ts; tests/intel-history-endpoints.test.mts pins
 * all of them to the domains the collectors actually write.
 */
export const HISTORY_DOMAINS: readonly string[] = Object.freeze([
  'conflict', 'military', 'energy', 'unrest', 'cyber', 'maritime', 'natural', 'aviation',
]);
const HISTORY_DOMAIN_SET = new Set(HISTORY_DOMAINS);
const HISTORY_DOMAIN_LIST = `${HISTORY_DOMAINS.slice(0, -1).join(', ')}, or ${HISTORY_DOMAINS[HISTORY_DOMAINS.length - 1]}`;
const SUCCESS_CACHE_TTL_SECONDS = 30 * 60;

export interface ValidatedHistoryScope {
  domain: string;
  country: string;
  from: number;
  to: number;
  limit: number;
}

function invalid(field: string, description: string): never {
  throw new ValidationError([{ field, description }]);
}

function integer(value: unknown, name: string, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max) {
    invalid(name, `${name} must be an integer between 0 and ${max}`);
  }
  return value;
}

/** Validate and normalize the scope and numeric fields shared by all reads. */
export function validateHistoryScope(
  req: { domain?: unknown; country?: unknown; from?: unknown; to?: unknown; limit?: unknown },
  maxLimit: number,
): ValidatedHistoryScope {
  const domain = typeof req.domain === 'string' ? req.domain.trim().toLowerCase() : '';
  const country = typeof req.country === 'string' ? req.country.trim().toUpperCase() : '';
  if (domain && !HISTORY_DOMAIN_SET.has(domain)) {
    invalid('domain', `domain must be one of ${HISTORY_DOMAIN_LIST}`);
  }
  if (country && !/^[A-Z]{2}$/.test(country)) {
    invalid('country', 'country must be an ISO 3166-1 alpha-2 code');
  }
  const from = integer(req.from ?? 0, 'from', Number.MAX_SAFE_INTEGER);
  const to = integer(req.to ?? 0, 'to', Number.MAX_SAFE_INTEGER);
  const limit = integer(req.limit ?? 0, 'limit', maxLimit);
  if (from && to && from > to) invalid('from', 'from must be less than or equal to to');
  return { domain, country, from, to, limit };
}

/** Validate required semantic text without silently truncating paid input. */
export function validateHistoryText(value: unknown, name: string, min: number, max: number): string {
  if (typeof value !== 'string' || value.length < min || value.length > max) {
    invalid(name, `${name} must be between ${min} and ${max} characters`);
  }
  return value;
}

/** Redis key for a history read: the normalized inputs are hashed, never stored raw. */
export async function opaqueCacheKey(kind: string, normalizedInputs: Record<string, unknown>): Promise<string> {
  const canonical = JSON.stringify(normalizedInputs);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  const hash = Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `intel-history:read:v1:${kind}:${hash}`;
}

class UpstreamUnavailable extends Error {}

/**
 * Cache only successful history reads. Failed upstream responses intentionally
 * throw through cachedFetchJsonWithMeta with cacheFetcherErrors disabled, so neither a
 * Redis negative sentinel nor a raw semantic-text cache key is ever created.
 */
export async function cacheSuccessfulHistoryRead<T extends object>(
  kind: string,
  normalizedInputs: Record<string, unknown>,
  read: () => Promise<T | null>,
): Promise<T | null> {
  const key = await opaqueCacheKey(kind, normalizedInputs);
  try {
    const result = await cachedFetchJsonWithMeta<T>(
      key,
      SUCCESS_CACHE_TTL_SECONDS,
      async () => {
        const result = await read();
        if (result === null) throw new UpstreamUnavailable();
        return result;
      },
      0,
      {
        cacheFetcherErrors: false,
        timeoutMs: 12_000,
        isCallerLocalError: (error) => error instanceof ValidationError,
      },
    );
    return result.data;
  } catch (error) {
    if (error instanceof ValidationError) throw error;
    if (error instanceof UpstreamUnavailable || error instanceof Error) return null;
    return null;
  }
}
