/**
 * Lightweight `/pro` user-record sync.
 *
 * `pro-test` intentionally ships without the full Convex browser client.
 * Without this sync, a visitor who signs up on `/pro` and never opens
 * `/dashboard` (or abandons before starting checkout) has a Clerk account
 * with no Convex `users` row, making them invisible to lifecycle emails and
 * broadcast campaigns.
 *
 * Fires at most once per Clerk `userId` per page load, best-effort: failures
 * are swallowed silently so a transient network blip never degrades `/pro`.
 */

import {
  fetchWithProFailover,
  resolveProApiBase,
  resolveProEndpointFallbackUrl,
} from '../../../shared/checkout-api-origin';
import { createTimeoutSignal } from './timeout-signal';

const LOCALE_TAG_RE = /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/;
const LOCALE_PRIMARY_RE = /^[a-z]{2,3}$/;
const MAX_LOCALE_TAG_LEN = 64;
const MAX_TIMEZONE_LEN = 64;

export interface EnsureProUserPayload {
  localeTag: string;
  localePrimary: string;
  timezone?: string;
  signupRef?: string;
}

export function buildEnsureProUserPayload(env?: {
  language?: string | null;
  timeZone?: string | null;
  search?: string | null;
}): EnsureProUserPayload {
  const rawLang =
    env && 'language' in env
      ? env.language
      : typeof navigator !== 'undefined'
        ? navigator.language
        : undefined;
  let localeTag = (rawLang || 'en').trim();
  let localePrimary = (localeTag.split('-')[0] || 'en').toLowerCase();
  if (!LOCALE_TAG_RE.test(localeTag) || localeTag.length > MAX_LOCALE_TAG_LEN) {
    localeTag = 'en';
  }
  if (!LOCALE_PRIMARY_RE.test(localePrimary)) {
    localePrimary = 'en';
  }

  let timezone: string | undefined;
  if (env && 'timeZone' in env) {
    const tz = (env.timeZone ?? '').trim();
    if (tz && tz.length <= MAX_TIMEZONE_LEN) timezone = tz;
  } else {
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (tz && tz.length <= MAX_TIMEZONE_LEN) timezone = tz;
    } catch {
      timezone = undefined;
    }
  }

  let signupRef: string | undefined;
  const rawSearch =
    env && 'search' in env
      ? env.search
      : typeof window !== 'undefined'
        ? window.location.search
        : undefined;
  if (rawSearch) {
    try {
      const ref = new URLSearchParams(rawSearch).get('ref')?.trim();
      if (ref) signupRef = ref.slice(0, 64);
    } catch {
      signupRef = undefined;
    }
  }

  return {
    localeTag,
    localePrimary,
    ...(timezone ? { timezone } : {}),
    ...(signupRef ? { signupRef } : {}),
  };
}

const ensuredUserIds = new Set<string>();
const inFlightUserIds = new Set<string>();

export function __resetEnsureProUserForTests(): void {
  ensuredUserIds.clear();
  inFlightUserIds.clear();
}

export async function ensureProUserRecord(args: {
  userId: string;
  getConvexToken: () => Promise<string | null>;
  fetchFn?: typeof fetch;
  apiBase?: string;
  payload?: EnsureProUserPayload;
}): Promise<boolean> {
  const { userId } = args;
  if (!userId || ensuredUserIds.has(userId) || inFlightUserIds.has(userId)) {
    return false;
  }
  inFlightUserIds.add(userId);
  try {
    let token = await args.getConvexToken().catch(() => null);
    if (!token) {
      await new Promise((r) => setTimeout(r, 1500));
      token = await args.getConvexToken().catch(() => null);
    }
    if (!token) return false;

    const apiBase = args.apiBase ?? resolveProApiBase();
    const fallbackUrl = resolveProEndpointFallbackUrl(apiBase, '/me/ensure-user');
    const body = JSON.stringify(args.payload ?? buildEnsureProUserPayload());
    const doFetch = args.fetchFn ?? fetch;

    const resp = await fetchWithProFailover(
      `${apiBase}/me/ensure-user`,
      fallbackUrl,
      (url) =>
        doFetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body,
          signal: createTimeoutSignal(8_000),
        }),
    );

    if (resp.ok) {
      ensuredUserIds.add(userId);
      return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    inFlightUserIds.delete(userId);
  }
}
