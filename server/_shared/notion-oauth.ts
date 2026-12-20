/**
 * Shared Edge-safe helpers for Notion public OAuth and target discovery.
 *
 * Uses Web Crypto (AES-256-GCM, `v1:<base64(iv[12] | tag[16] | ciphertext)>`)
 * matching `scripts/lib/crypto.cjs` so Edge routes and Node workers share one
 * encryption envelope format.
 */

export const NOTION_API_BASE = 'https://api.notion.com/v1';
export const NOTION_API_VERSION = '2026-12-01';

const NOTION_ID_RE = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;
const IV_LEN = 12;
const TAG_LEN = 16;

export interface NotionTarget {
  id: string;
  type: 'page' | 'data_source';
  title: string;
  titleProperty?: string;
  url?: string;
}

export function isValidNotionId(value: unknown): value is string {
  return typeof value === 'string' && NOTION_ID_RE.test(value.trim());
}

function resolveKeyMaterial(version: string, overrideBase64?: string): Uint8Array {
  if (overrideBase64) {
    return Uint8Array.from(atob(overrideBase64), (c) => c.charCodeAt(0));
  }
  const num = Number.parseInt(version.slice(1), 10);
  if (!num || num < 1) throw new Error(`Unknown key version: ${version}`);
  const raw = process.env[`ENCRYPTION_KEY_V${num}`]
    || (num === 1 ? process.env.NOTIFICATION_ENCRYPTION_KEY : undefined);
  if (!raw) throw new Error(`Encryption key not configured for ${version}`);
  const bytes = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0));
  if (bytes.length !== 32) throw new Error(`Encryption key for ${version} must be 32 bytes`);
  return bytes;
}

export function hasNotificationEncryptionKey(): boolean {
  for (let v = 99; v >= 1; v--) {
    if (process.env[`ENCRYPTION_KEY_V${v}`]) return true;
  }
  return Boolean(process.env.NOTIFICATION_ENCRYPTION_KEY);
}

function getLatestKeyVersion(): string {
  for (let v = 99; v >= 1; v--) {
    if (process.env[`ENCRYPTION_KEY_V${v}`]) return `v${v}`;
  }
  if (process.env.NOTIFICATION_ENCRYPTION_KEY) return 'v1';
  throw new Error('NOTIFICATION_ENCRYPTION_KEY not set');
}

export async function encryptNotificationSecret(
  plaintext: string,
  overrideKeyBase64?: string,
): Promise<string> {
  const version = overrideKeyBase64 ? 'v1' : getLatestKeyVersion();
  const keyBytes = resolveKeyMaterial(version, overrideKeyBase64);
  const key = await crypto.subtle.importKey('raw', keyBytes.buffer as ArrayBuffer, 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(IV_LEN));
  const encoded = new TextEncoder().encode(plaintext);
  const result = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv, tagLength: TAG_LEN * 8 }, key, encoded),
  );
  const ciphertext = result.slice(0, -TAG_LEN);
  const tag = result.slice(-TAG_LEN);
  const payload = new Uint8Array(IV_LEN + TAG_LEN + ciphertext.length);
  payload.set(iv, 0);
  payload.set(tag, IV_LEN);
  payload.set(ciphertext, IV_LEN + TAG_LEN);
  let binary = '';
  for (let i = 0; i < payload.length; i++) binary += String.fromCharCode(payload[i]!);
  return `${version}:${btoa(binary)}`;
}

export async function decryptNotificationSecret(
  envelope: string,
  overrideKeyBase64?: string,
): Promise<string> {
  const colon = envelope.indexOf(':');
  if (colon === -1) throw new Error('Invalid envelope: missing version prefix');
  const version = envelope.slice(0, colon);
  const raw = atob(envelope.slice(colon + 1));
  if (raw.length < IV_LEN + TAG_LEN) throw new Error('Invalid envelope: too short');
  const payload = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) payload[i] = raw.charCodeAt(i);
  const iv = payload.slice(0, IV_LEN);
  const tag = payload.slice(IV_LEN, IV_LEN + TAG_LEN);
  const ciphertext = payload.slice(IV_LEN + TAG_LEN);
  // Web Crypto expects ciphertext || tag concatenated.
  const combined = new Uint8Array(ciphertext.length + tag.length);
  combined.set(ciphertext, 0);
  combined.set(tag, ciphertext.length);
  const keyBytes = resolveKeyMaterial(version, overrideKeyBase64);
  const key = await crypto.subtle.importKey('raw', keyBytes.buffer as ArrayBuffer, 'AES-GCM', false, ['decrypt']);
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, tagLength: TAG_LEN * 8 },
    key,
    combined,
  );
  return new TextDecoder().decode(decrypted);
}

function richTextToPlain(items: unknown): string {
  if (!Array.isArray(items)) return '';
  let out = '';
  for (const part of items) {
    if (!part || typeof part !== 'object') continue;
    const rec = part as { plain_text?: unknown; text?: { content?: unknown } };
    if (typeof rec.plain_text === 'string') out += rec.plain_text;
    else if (typeof rec.text?.content === 'string') out += rec.text.content;
  }
  return out.replace(/\s+/g, ' ').trim();
}

function extractPageTitle(properties: unknown): string {
  if (!properties || typeof properties !== 'object') return '';
  for (const prop of Object.values(properties as Record<string, unknown>)) {
    if (!prop || typeof prop !== 'object') continue;
    const rec = prop as { type?: unknown; title?: unknown };
    if (rec.type === 'title') {
      const text = richTextToPlain(rec.title);
      if (text) return text;
    }
  }
  return '';
}

function extractTitlePropertyId(properties: unknown): string {
  if (properties && typeof properties === 'object') {
    for (const prop of Object.values(properties as Record<string, unknown>)) {
      if (!prop || typeof prop !== 'object') continue;
      const rec = prop as { type?: unknown; id?: unknown };
      if (rec.type === 'title') {
        return typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : 'title';
      }
    }
  }
  return 'title';
}

export function parseNotionTargetFromObject(item: unknown): NotionTarget | null {
  if (!item || typeof item !== 'object') return null;
  const rec = item as Record<string, unknown>;
  if (rec.archived === true || rec.in_trash === true) return null;
  if (!isValidNotionId(rec.id)) return null;
  const id = rec.id.trim();
  const url = typeof rec.url === 'string' && rec.url.startsWith('https://') ? rec.url : undefined;
  if (rec.object === 'page') {
    const title = extractPageTitle(rec.properties) || 'Untitled page';
    return { id, type: 'page', title: title.slice(0, 200), ...(url ? { url } : {}) };
  }
  if (rec.object === 'data_source' || rec.object === 'database') {
    const title = richTextToPlain(rec.title) || 'Untitled database';
    // Notion guarantees the title property's stable ID is 'title', which
    // continues to work even if the user renames the column in the UI.
    const titleProperty = extractTitlePropertyId(rec.properties).slice(0, 100);
    return {
      id,
      type: 'data_source',
      title: title.slice(0, 200),
      titleProperty,
      ...(url ? { url } : {}),
    };
  }
  return null;
}

export function encodeBasicAuth(clientId: string, clientSecret: string): string {
  const bytes = new TextEncoder().encode(`${clientId}:${clientSecret}`);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return `Basic ${btoa(binary)}`;
}

const MAX_SEARCH_PAGES = 5;

export interface SearchNotionTargetsOptions {
  maxPages?: number;
  startCursor?: string;
  query?: string;
  totalBudgetMs?: number;
}

export interface SearchNotionTargetsResult {
  ok: boolean;
  status: number;
  targets: NotionTarget[];
  hasMore?: boolean;
  nextCursor?: string;
}

export async function searchNotionTargets(
  accessToken: string,
  fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
  userAgent = 'worldmonitor-edge/1.0',
  maxPagesOrOptions: number | SearchNotionTargetsOptions = MAX_SEARCH_PAGES,
): Promise<SearchNotionTargetsResult> {
  const opts: SearchNotionTargetsOptions = typeof maxPagesOrOptions === 'number'
    ? { maxPages: maxPagesOrOptions }
    : maxPagesOrOptions;
  const maxPages = opts.maxPages ?? MAX_SEARCH_PAGES;
  const deadline = typeof opts.totalBudgetMs === 'number' && opts.totalBudgetMs > 0
    ? Date.now() + opts.totalBudgetMs
    : null;
  const trimmedQuery = typeof opts.query === 'string' && opts.query.trim() ? opts.query.trim().slice(0, 100) : undefined;

  const targets: NotionTarget[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined = typeof opts.startCursor === 'string' && opts.startCursor.trim()
    ? opts.startCursor.trim()
    : undefined;
  let lastStatus = 200;
  let hasMore = false;

  for (let page = 0; page < maxPages; page += 1) {
    let pageTimeoutMs = 8000;
    if (deadline !== null) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 200) {
        return page === 0
          ? { ok: false, status: 504, targets: [] }
          : { ok: true, status: lastStatus, targets, hasMore: true, ...(cursor ? { nextCursor: cursor } : {}) };
      }
      pageTimeoutMs = Math.min(8000, remainingMs);
    }

    const res = await fetchImpl(`${NOTION_API_BASE}/search`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Notion-Version': NOTION_API_VERSION,
        'Content-Type': 'application/json',
        'User-Agent': userAgent,
      },
      body: JSON.stringify({
        page_size: 100,
        sort: { direction: 'descending', timestamp: 'last_edited_time' },
        ...(trimmedQuery ? { query: trimmedQuery } : {}),
        ...(cursor ? { start_cursor: cursor } : {}),
      }),
      signal: AbortSignal.timeout(pageTimeoutMs),
    }).catch(() => null);

    if (!res) {
      return page === 0
        ? { ok: false, status: 502, targets: [] }
        : { ok: true, status: lastStatus, targets, hasMore: true, ...(cursor ? { nextCursor: cursor } : {}) };
    }
    lastStatus = res.status;
    if (!res.ok) {
      return page === 0
        ? { ok: false, status: res.status, targets: [] }
        : { ok: true, status: lastStatus, targets, hasMore: true, ...(cursor ? { nextCursor: cursor } : {}) };
    }
    const data = await res.json().catch(() => null) as {
      results?: unknown;
      has_more?: unknown;
      next_cursor?: unknown;
    } | null;
    if (!data || !Array.isArray(data.results)) {
      return page === 0
        ? { ok: false, status: 502, targets: [] }
        : { ok: true, status: lastStatus, targets, hasMore: true, ...(cursor ? { nextCursor: cursor } : {}) };
    }
    for (const item of data.results) {
      const parsed = parseNotionTargetFromObject(item);
      if (!parsed || seen.has(parsed.id)) continue;
      seen.add(parsed.id);
      targets.push(parsed);
    }
    const nextCursor = data.has_more === true && typeof data.next_cursor === 'string' && data.next_cursor.length > 0
      ? data.next_cursor
      : null;
    hasMore = nextCursor !== null;
    if (!nextCursor) {
      cursor = undefined;
      break;
    }
    cursor = nextCursor;
  }

  return {
    ok: true,
    status: lastStatus,
    targets,
    hasMore,
    ...(hasMore && cursor ? { nextCursor: cursor } : {}),
  };
}

export async function resolveNotionTargetById(
  accessToken: string,
  targetId: string,
  fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
  userAgent = 'worldmonitor-edge/1.0',
  totalBudgetMs = 4000,
): Promise<NotionTarget | null> {
  if (!isValidNotionId(targetId)) return null;
  const deadline = Date.now() + totalBudgetMs;
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    'Notion-Version': NOTION_API_VERSION,
    'User-Agent': userAgent,
  };
  for (const endpoint of ['data_sources', 'pages'] as const) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 200) break;
    const res = await fetchImpl(`${NOTION_API_BASE}/${endpoint}/${encodeURIComponent(targetId)}`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(Math.min(3000, remainingMs)),
    }).catch(() => null);
    if (res?.ok) {
      const parsed = parseNotionTargetFromObject(await res.json().catch(() => null));
      if (parsed) return parsed;
    }
  }
  return null;
}

export interface NotionTokenRefreshResult {
  ok: boolean;
  status: number;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  errorCode?: string;
}

export async function refreshNotionOAuthToken(params: {
  refreshToken: string;
  clientId: string;
  clientSecret: string;
  fetchImpl?: typeof fetch;
  userAgent?: string;
  timeoutMs?: number;
}): Promise<NotionTokenRefreshResult> {
  const fetchImpl = params.fetchImpl ?? ((...args) => globalThis.fetch(...args));
  const res = await fetchImpl(`${NOTION_API_BASE}/oauth/token`, {
    method: 'POST',
    headers: {
      Authorization: encodeBasicAuth(params.clientId, params.clientSecret),
      'Content-Type': 'application/json',
      'Notion-Version': NOTION_API_VERSION,
      'User-Agent': params.userAgent ?? 'worldmonitor-edge/1.0',
    },
    body: JSON.stringify({
      grant_type: 'refresh_token',
      refresh_token: params.refreshToken,
    }),
    signal: AbortSignal.timeout(params.timeoutMs ?? 10000),
  }).catch(() => null);

  if (!res) return { ok: false, status: 502, errorCode: 'network_error' };
  const data = await res.json().catch(() => null) as {
    access_token?: unknown;
    refresh_token?: unknown;
    expires_in?: unknown;
    error?: unknown;
  } | null;
  if (!res.ok || typeof data?.access_token !== 'string' || !data.access_token) {
    return {
      ok: false,
      status: res.status,
      errorCode: typeof data?.error === 'string' ? data.error : `http_${res.status}`,
    };
  }
  const expiresIn = typeof data.expires_in === 'number' && Number.isFinite(data.expires_in) && data.expires_in > 0
    ? Date.now() + data.expires_in * 1000
    : undefined;
  return {
    ok: true,
    status: res.status,
    accessToken: data.access_token,
    refreshToken: typeof data.refresh_token === 'string' && data.refresh_token ? data.refresh_token : undefined,
    expiresAt: expiresIn,
  };
}
