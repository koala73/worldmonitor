/**
 * First-touch acquisition source: where a browser first came from (UTM tags,
 * referrer host, landing page family and path), kept so a later checkout can
 * stamp it onto the payment-provider subscription as `wm_acq_*` metadata. With billing
 * country already on every Dodo subscription, that is enough to read
 * conversion and revenue by channel and country from the payment records
 * alone, without the client-side analytics that drop events.
 *
 * Separate from the other attribution modules on purpose:
 *   - content-attribution.ts tags our own blog/use-case handoffs for Umami;
 *   - mcp-attribution.ts is the allowlisted MCP campaign marker;
 *   - `ref` / `affonso_referral` are affiliate codes that drive payouts.
 * None of these values are ever copied into those fields.
 *
 * Pure functions plus an injected storage adapter, so the dashboard, /pro, the
 * create-checkout edge handler and Convex can all import it. No imports: it is
 * bundled into the Convex deploy and scanned as a leaf of the /pro bundle.
 */

export const ACQUISITION_COOKIE_NAME = 'wm-acq';
export const ACQUISITION_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const ACQUISITION_COOKIE_DOMAIN = 'worldmonitor.app';
const MAX_TOKEN_LENGTH = 64;
const MAX_PATH_LENGTH = 120;
const PATH_PATTERN = /^\/[A-Za-z0-9/._~%-]*$/;
const DIRECT = 'direct';
const HOST_PATTERN = /^(?=.{1,253}$)[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const LOCALIZED_HOME_PATHS = new Set(['/es', '/pt', '/ru', '/fr', '/de', '/ar', '/id', '/ja']);
const LANDING_PREFIXES: readonly (readonly [prefix: string, family: string])[] = [
  ['/dashboard', 'dashboard'],
  ['/pro', 'pricing'],
  ['/mcp', 'developer_mcp'],
  ['/api', 'developer_mcp'],
  ['/reference', 'developer_mcp'],
  ['/docs/zh', 'docs_zh'],
  ['/docs', 'documentation'],
  ['/use-cases', 'use-cases'],
  ['/chokepoints', 'chokepoints'],
  ['/countries', 'countries'],
  ['/country-instability-index', 'countries'],
  ['/crises', 'crises'],
  ['/monitor-the-situation', 'crises'],
  ['/compare', 'compare'],
  ['/tools', 'tools'],
  ['/research', 'research'],
  ['/accuracy', 'research'],
  ['/trust', 'research'],
  ['/agent', 'agent'],
  ['/blog', 'blog'],
  ['/sources', 'sources'],
];
const LANDING_FAMILIES = new Set(['homepage', ...LANDING_PREFIXES.map(([, family]) => family)]);

export interface AcquisitionSource {
  source?: string;
  medium?: string;
  campaign?: string;
  /** Referrer hostname without `www.`, or `direct`. */
  referrer?: string;
  landing?: string;
  /** Exact landing pathname, only for a page in a listed family. Never the query or hash. */
  path?: string;
  /** UTC day of the first visit, YYYY-MM-DD. */
  firstSeen?: string;
}

export interface AcquisitionVisit {
  search: string;
  pathname: string;
  referrer: string;
  now: number;
}

export interface AcquisitionStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Lowercase kebab token, bounded; the same shape content-attribution uses. */
function normalizeToken(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const token = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_TOKEN_LENGTH)
    .replace(/-+$/, '');
  return token || undefined;
}

/** Page family of the landing path, or undefined for an unlisted page. */
function landingFamily(pathname: string): string | undefined {
  const path = pathname.toLowerCase().replace(/\/+$/, '') || '/';
  if (path === '/' || LOCALIZED_HOME_PATHS.has(path)) return 'homepage';
  return LANDING_PREFIXES.find(([prefix]) => path === prefix || path.startsWith(`${prefix}/`))?.[1];
}

function normalizeReferrer(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const host = value.trim().toLowerCase().replace(/^www\./, '');
  return host === DIRECT || HOST_PATTERN.test(host) ? host : undefined;
}

/** A path kept only when its family is listed and agrees with the recorded landing, if any. */
function normalizePath(value: unknown, landing: string | undefined): string | undefined {
  if (typeof value !== 'string' || value.length > MAX_PATH_LENGTH || !PATH_PATTERN.test(value)) return undefined;
  const family = landingFamily(value);
  return family && (!landing || family === landing) ? value : undefined;
}

function normalizeDay(value: unknown): string | undefined {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) return undefined;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value) ? value : undefined;
}

/**
 * Validate an untrusted value into a source record. Unknown keys and malformed
 * values are dropped; returns null when nothing usable remains.
 */
export function normalizeAcquisitionSource(input: unknown): AcquisitionSource | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const raw = input as Record<string, unknown>;
  const landing = typeof raw.landing === 'string' && LANDING_FAMILIES.has(raw.landing) ? raw.landing : undefined;
  const fields: AcquisitionSource = {
    source: normalizeToken(raw.source),
    medium: normalizeToken(raw.medium),
    campaign: normalizeToken(raw.campaign),
    referrer: normalizeReferrer(raw.referrer),
    landing,
    path: normalizePath(raw.path, landing),
    firstSeen: normalizeDay(raw.firstSeen),
  };
  const result: AcquisitionSource = {};
  for (const [key, value] of Object.entries(fields) as [keyof AcquisitionSource, string | undefined][]) {
    if (value) result[key] = value;
  }
  return Object.keys(result).length > 0 ? result : null;
}

function referrerHost(referrer: string): string {
  try {
    const url = new URL(referrer);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return DIRECT;
    return normalizeReferrer(url.hostname) ?? DIRECT;
  } catch {
    return DIRECT;
  }
}

/** Build the source record for the current page view. */
export function parseAcquisitionSource(visit: AcquisitionVisit): AcquisitionSource {
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(visit.search.startsWith('?') ? visit.search.slice(1) : visit.search);
  } catch {
    params = new URLSearchParams();
  }
  return normalizeAcquisitionSource({
    source: params.get('utm_source'),
    medium: params.get('utm_medium'),
    campaign: params.get('utm_campaign'),
    referrer: referrerHost(visit.referrer),
    landing: landingFamily(visit.pathname),
    path: visit.pathname,
    firstSeen: new Date(visit.now).toISOString().slice(0, 10),
  }) ?? { referrer: DIRECT };
}

/** The stored first-touch record and its capture time, cleared when stale or malformed. */
function readFirstTouchRecord(
  storage: AcquisitionStorage | null | undefined,
  now: number,
  clockSkewMs = 60_000,
): { source: AcquisitionSource; capturedAt: number } | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(ACQUISITION_COOKIE_NAME);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { capturedAt?: unknown };
    const capturedAt = parsed?.capturedAt;
    const source = normalizeAcquisitionSource(parsed);
    if (!source || typeof capturedAt !== 'number' || now - capturedAt > ACQUISITION_TTL_MS || capturedAt > now + clockSkewMs) {
      storage.removeItem(ACQUISITION_COOKIE_NAME);
      return null;
    }
    return { source, capturedAt };
  } catch {
    try { storage.removeItem(ACQUISITION_COOKIE_NAME); } catch { /* storage unavailable */ }
    return null;
  }
}

/** Read the stored first-touch record, clearing it when stale or malformed. */
export function loadFirstTouchAcquisition(
  storage: AcquisitionStorage | null | undefined,
  now = Date.now(),
): AcquisitionSource | null {
  return readFirstTouchRecord(storage, now)?.source ?? null;
}

/**
 * Store this visit as the first touch unless an unexpired one exists. Returns
 * the stored record (new or existing), or null when storage is unavailable; a
 * write is read back so a silently dropped cookie reports null.
 */
export function captureFirstTouchAcquisition(
  storage: AcquisitionStorage | null | undefined,
  visit: AcquisitionVisit,
): AcquisitionSource | null {
  if (!storage) return null;
  const existing = loadFirstTouchAcquisition(storage, visit.now);
  if (existing) return existing;
  const source = parseAcquisitionSource(visit);
  try {
    storage.setItem(ACQUISITION_COOKIE_NAME, JSON.stringify({ ...source, capturedAt: visit.now }));
  } catch {
    return null;
  }
  return loadFirstTouchAcquisition(storage, visit.now);
}

function isAcquisitionCookieHost(value: unknown): boolean {
  const hostname = typeof value === 'string' ? value.toLowerCase() : '';
  return hostname === ACQUISITION_COOKIE_DOMAIN || hostname.endsWith(`.${ACQUISITION_COOKIE_DOMAIN}`);
}

/**
 * Cookie-backed storage holding only the acquisition record. A cookie on the
 * parent domain rather than localStorage, because the first visit and the
 * checkout can happen on different hosts (www vs finance., tech., ...).
 */
export function acquisitionCookieStorage(
  doc: { cookie: string },
  loc: { hostname: string; protocol: string },
  lifetimeMs = ACQUISITION_TTL_MS,
): AcquisitionStorage {
  const attributes = [
    'path=/',
    isAcquisitionCookieHost(loc?.hostname) ? `domain=.${ACQUISITION_COOKIE_DOMAIN}` : null,
    'SameSite=Lax',
    loc?.protocol === 'https:' ? 'Secure' : null,
  ].filter(Boolean).join('; ');
  const write = (key: string, value: string, maxAgeSeconds: number) => {
    if (key !== ACQUISITION_COOKIE_NAME) return;
    try {
      doc.cookie = `${key}=${encodeURIComponent(value)}; max-age=${maxAgeSeconds}; ${attributes}`;
    } catch { /* cookies blocked: no attribution */ }
  };
  return {
    getItem(key) {
      if (key !== ACQUISITION_COOKIE_NAME) return null;
      try {
        const prefix = `${key}=`;
        const match = String(doc.cookie ?? '').split(';').map((part) => part.trim()).find((part) => part.startsWith(prefix));
        return match ? decodeURIComponent(match.slice(prefix.length)) : null;
      } catch {
        return null;
      }
    },
    setItem(key, value) {
      write(key, value, Math.ceil(lifetimeMs / 1000));
    },
    removeItem(key) {
      write(key, '', 0);
    },
  };
}

/** A request's cookies behind the `document.cookie` interface, keeping each write. */
function requestCookieJar(cookieHeader: string | null): { cookie: string; readonly writes: string[] } {
  const writes: string[] = [];
  return {
    writes,
    // A write replaces the only cookie the storage reads, so the read-back
    // after a write sees the written value, as document.cookie would.
    get cookie() {
      const last = writes[writes.length - 1];
      return last === undefined ? cookieHeader ?? '' : last.split(';')[0] ?? '';
    },
    set cookie(value: string) {
      writes.push(value);
    },
  };
}

/**
 * The Set-Cookie value that records this navigation as the first touch, or
 * null when the request already carries an unexpired record. It runs the
 * browser capture over the request's Cookie header, so an edge handler writes
 * exactly the cookie, attributes included, that page script would.
 */
export function firstTouchSetCookie(input: {
  url: string;
  cookieHeader: string | null;
  referrer: string | null;
  now: number;
}): string | null {
  let url: URL;
  try {
    url = new URL(input.url);
  } catch {
    return null;
  }
  const jar = requestCookieJar(input.cookieHeader);
  captureFirstTouchAcquisition(acquisitionCookieStorage(jar, url), {
    search: url.search,
    pathname: url.pathname,
    referrer: input.referrer ?? '',
    now: input.now,
  });
  // A stale or malformed record is removed before the new one is written.
  return jar.writes[jar.writes.length - 1] ?? null;
}

/**
 * Where a page asks the server to repeat the first-touch cookie it has just
 * written. middleware.ts answers it. Safari deletes a cookie written by page
 * script after 7 days and keeps one set by a response, so the repeat is what
 * makes the record last its 90 days there. The request carries nothing but the
 * cookie itself: there is no other input to trust.
 */
export const FIRST_TOUCH_REISSUE_PATH = '/api/first-touch';

/** The Set-Cookie value repeating the request's own record, or null without a usable one. */
export function reissueFirstTouchSetCookie(input: {
  url: string;
  cookieHeader: string | null;
  now: number;
}): string | null {
  const jar = requestCookieJar(input.cookieHeader);
  const url = new URL(input.url);
  // The page wrote this record a moment ago, by the visitor's clock. One ahead
  // of ours is dated by ours, so later reads on either side accept it. Past the
  // record's lifetime the page would read our date as expired, so leave its own.
  const record = readFirstTouchRecord(acquisitionCookieStorage(jar, url), input.now, ACQUISITION_TTL_MS);
  if (!record) return null;
  const capturedAt = Math.min(record.capturedAt, input.now);
  // Only the time it has left: the privacy page promises 90 days from the visit.
  acquisitionCookieStorage(jar, url, capturedAt + ACQUISITION_TTL_MS - input.now)
    .setItem(ACQUISITION_COOKIE_NAME, JSON.stringify({ ...record.source, capturedAt }));
  return jar.writes[0] ?? null;
}

/**
 * The page's document and location, read through globalThis because Convex
 * also compiles this file and has no DOM types. Null outside a browser.
 */
function browserPage(): {
  doc: { cookie: string; referrer: string };
  loc: { hostname: string; protocol: string; search: string; pathname: string };
} | null {
  const scope = globalThis as {
    document?: { cookie: string; referrer: string };
    location?: { hostname: string; protocol: string; search: string; pathname: string };
  };
  return scope.document && scope.location ? { doc: scope.document, loc: scope.location } : null;
}

/** The cookie storage for this page, or null outside a browser. */
export function browserAcquisitionStorage(): AcquisitionStorage | null {
  const page = browserPage();
  return page ? acquisitionCookieStorage(page.doc, page.loc) : null;
}

/**
 * Capture the current page view as the first touch, if none is stored. Script
 * writes the record so it is readable at once and survives a blocked request;
 * the server then repeats it (see FIRST_TOUCH_REISSUE_PATH). Pass `visit` when
 * the page may have rewritten its URL since it opened.
 */
export function captureFirstTouchAcquisitionFromPage(visit?: AcquisitionVisit): AcquisitionSource | null {
  const page = browserPage();
  if (!page) return null;
  const storage = acquisitionCookieStorage(page.doc, page.loc);
  const existing = loadFirstTouchAcquisition(storage);
  if (existing) return existing;
  const captured = captureFirstTouchAcquisition(storage, visit ?? {
    search: page.loc.search,
    pathname: page.loc.pathname,
    referrer: page.doc.referrer,
    now: Date.now(),
  });
  // Desktop and self-hosted builds have no middleware to answer.
  if (captured && isAcquisitionCookieHost(page.loc.hostname)) {
    try {
      (globalThis as { navigator?: { sendBeacon?: (url: string) => boolean } })
        .navigator?.sendBeacon?.(FIRST_TOUCH_REISSUE_PATH);
    } catch { /* the script-written record stays */ }
  }
  return captured;
}

/** The stored first-touch record to send with a checkout request. */
export function getFirstTouchAcquisitionForCheckout(): AcquisitionSource | undefined {
  return loadFirstTouchAcquisition(browserAcquisitionStorage()) ?? undefined;
}

const METADATA_KEYS: Record<keyof AcquisitionSource, string> = {
  source: 'wm_acq_source',
  medium: 'wm_acq_medium',
  campaign: 'wm_acq_campaign',
  referrer: 'wm_acq_referrer',
  landing: 'wm_acq_landing',
  path: 'wm_acq_path',
  firstSeen: 'wm_acq_first_seen',
};

/** Provider metadata entries for a (re-validated) source record. */
export function acquisitionCheckoutMetadata(input: unknown): Record<string, string> {
  const source = normalizeAcquisitionSource(input);
  const metadata: Record<string, string> = {};
  if (!source) return metadata;
  for (const [key, value] of Object.entries(source) as [keyof AcquisitionSource, string][]) {
    metadata[METADATA_KEYS[key]] = value;
  }
  return metadata;
}

/** The source record a checkout stamped onto provider metadata, re-validated. */
export function acquisitionFromCheckoutMetadata(metadata: unknown): AcquisitionSource | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const raw = metadata as Record<string, unknown>;
  const fields: Record<string, unknown> = {};
  for (const [key, metadataKey] of Object.entries(METADATA_KEYS)) {
    fields[key] = raw[metadataKey];
  }
  return normalizeAcquisitionSource(fields);
}
