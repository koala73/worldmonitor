import { retryDegradedDigest } from './digest-retry';
import { isDesktopRuntime, toApiUrl } from '@/services/runtime';
import { SITE_VARIANT } from '@/config/variant';
import { safeStorageGet } from '@/utils/safe-storage';
import {
  paintShellHeadlines,
  setShellHeadlinesExpected,
  shellHeadlinesFromDigest,
} from '@/bootstrap/shell-headlines';
import type { ListFeedDigestResponse } from '@/generated/client/worldmonitor/news/v1/service_client';

/**
 * Asks the news digest for the first panel's category alone, from the
 * dashboard entry script, and paints its rows into the boot skeleton
 * (shell-headlines.ts).
 *
 * The full digest carries every category (~72 KB compressed) and is primed at
 * App.init (news-digest-prefetch.ts), because priming it from the entry script
 * delayed the App chunk. One category is ~5 KB, small enough to start here.
 *
 * Kept free of i18n.ts, i18n-url.ts and public-rpc-cache.ts imports so the
 * entry gains only this file and the painter, and no extra preloaded chunk.
 */

/** FULL_PANELS puts World News (the `politics` digest category) first. */
export const FIRST_HEADLINES_CATEGORY = 'politics';
const PANELS_STORAGE_KEY = 'worldmonitor-panels';
const REQUEST_TIMEOUT_MS = 15_000;
/** EXPLICIT_LOCALE_KEY in utils/i18n-url.ts. */
export const EXPLICIT_LANGUAGE_STORAGE_KEY = 'wm-locale-explicit';

/**
 * Base codes of SUPPORTED_LANGUAGES in i18n.ts, which this file cannot import
 * (it would pull the i18n engine into the entry chunk).
 * tests/dom/shell-headlines.test.mts keeps the two lists equal.
 */
export const DIGEST_UI_LANGUAGES: ReadonlySet<string> = new Set(
  'en bg cs fr de el es hr hu it pl pt nl sv ru uk ar fa zh ja ko ro tr th vi hi sw'.split(' '),
);

/**
 * The digest language the App will ask for: getCurrentLanguage() after
 * initI18n(), which takes the first supported of `?lang=`, the explicit
 * choice, then the browser languages, and drops the region.
 */
export function initialDigestLanguage(): string {
  const candidates: Array<string | null | undefined> = [];
  if (typeof location !== 'undefined') {
    try {
      candidates.push(new URLSearchParams(location.search).get('lang'));
    } catch { /* unparseable query: fall through to the stored choice */ }
  }
  candidates.push(safeStorageGet(EXPLICIT_LANGUAGE_STORAGE_KEY));
  if (typeof navigator !== 'undefined') {
    if (Array.isArray(navigator.languages)) candidates.push(...navigator.languages);
    candidates.push(navigator.language);
  }
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate) continue;
    const base = candidate.toLowerCase().replace(/_/g, '-').split('-')[0] || '';
    if (DIGEST_UI_LANGUAGES.has(base)) return base;
  }
  return 'en';
}

export function firstHeadlinesUrl(variant: string, language: string): string {
  return toApiUrl(`/api/news/v1/list-feed-digest?variant=${variant}&lang=${language}&category=${FIRST_HEADLINES_CATEGORY}&public=1`);
}

/** A visitor who turned World News off should not see it while the dashboard loads. */
function firstPanelDisabled(): boolean {
  const saved = safeStorageGet(PANELS_STORAGE_KEY);
  if (!saved) return false;
  try {
    const panels = JSON.parse(saved) as Record<string, { enabled?: unknown } | undefined> | null;
    return panels?.[FIRST_HEADLINES_CATEGORY]?.enabled === false;
  } catch {
    return false;
  }
}

/** NewsPanel.sortStorageKey for the first panel. */
const sortStorageKey = (): string => `wm_sort_${SITE_VARIANT}_${FIRST_HEADLINES_CATEGORY}`;
/** TABS_STORAGE_KEY in services/tab-store.ts. */
const tabsStorageKey = (): string => `worldmonitor-tabs-v1:${SITE_VARIANT}`;

/**
 * True when the panel will not show the category's top rows as they come:
 * the active tab has a country focus, or the link carries a time range other
 * than the default. Rows painted here would then differ from the panel's, so
 * such a visit keeps the plain skeleton.
 */
function panelViewIsNarrowed(): boolean {
  if (typeof location !== 'undefined') {
    try {
      const range = new URLSearchParams(location.search).get('timeRange');
      if (range && range !== '7d') return true;
    } catch { /* unparseable query: no time range */ }
  }
  const saved = safeStorageGet(tabsStorageKey());
  if (!saved) return false;
  try {
    const state = JSON.parse(saved) as { activeTabId?: unknown; tabs?: Array<{ id?: unknown; scope?: unknown } | null> } | null;
    return Array.isArray(state?.tabs) && state.tabs.some((tab) => tab?.id === state.activeTabId && tab?.scope != null);
  } catch {
    return false;
  }
}

interface PrimedHeadlines {
  language: string;
  digest: ListFeedDigestResponse | null;
}

let primed: PrimedHeadlines | null = null;

export function primeFirstHeadlines(): void {
  if (primed || typeof fetch !== 'function' || typeof document === 'undefined') return;
  if (SITE_VARIANT !== 'full' || isDesktopRuntime()) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  if (firstPanelDisabled() || panelViewIsNarrowed()) return;

  const language = initialDigestLanguage();
  const entry: PrimedHeadlines = { language, digest: null };
  primed = entry;
  setShellHeadlinesExpected(true);
  const fail = (): void => {
    if (primed === entry) primed = null;
    setShellHeadlinesExpected(false);
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  // Same public, credential-less GET as publicRpcFetch.
  const url = firstHeadlinesUrl(SITE_VARIANT, language);
  const read = () => fetch(url, { method: 'GET', credentials: 'omit', signal: controller.signal });
  read()
    .then((resp) => retryDegradedDigest(resp, controller.signal, read))
    .then((resp) => (resp.ok ? resp.json() : null))
    .then((payload: unknown) => {
      const rows = shellHeadlinesFromDigest(payload, FIRST_HEADLINES_CATEGORY, safeStorageGet(sortStorageKey()) === 'newest');
      if (rows.length === 0) return fail();
      entry.digest = payload as ListFeedDigestResponse;
      // The visitor can turn the panel off in another tab while this loads,
      // and every row can be from a source they turned off. With nothing
      // painted, the World Brief takes the first skeleton panel again; the
      // response is still kept for the app.
      if (firstPanelDisabled() || !paintShellHeadlines(document, rows, FIRST_HEADLINES_CATEGORY)) {
        setShellHeadlinesExpected(false);
      }
    })
    .catch(fail)
    .finally(() => clearTimeout(timer));
}

/**
 * The primed one-category digest, for the data loader to show in the real
 * panel while the full digest is still loading. Null until it has arrived, and
 * for any other variant or language than the one it was requested for.
 */
export function primedFirstHeadlines(variant: string, language: string): ListFeedDigestResponse | null {
  if (variant !== 'full' || !primed || primed.language !== language) return null;
  return primed.digest;
}

export function resetFirstHeadlinesForTests(): void {
  primed = null;
  setShellHeadlinesExpected(false);
}
