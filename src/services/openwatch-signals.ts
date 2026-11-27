/**
 * OpenWatch signal rules core.
 *
 * Pure threshold evaluation for local alert feeds: earthquakes, crypto 24h
 * moves, FX daily moves, service status changes, and news keyword hits. The
 * module has no DOM, storage, network, timer, randomness, or dependency
 * access. Callers inject `nowMs` when they need deterministic timestamps.
 *
 * Input types are deliberately small structural adapters. Map a feed record
 * onto one of these shapes at the call site instead of importing an app
 * service or generated proto type here.
 */

export type OpenWatchSignalSeverity = 'critical' | 'high' | 'info';

export type OpenWatchSignalRuleId = 'earthquake' | 'crypto' | 'fx' | 'service' | 'news';

/**
 * Fixed vocabulary for the optional per-event detail rows.
 *
 * A closed union keeps persisted data honest: a detail whose key is not in this
 * list has no label in any build, so `normalizeOpenWatchSignalDetails` drops it
 * instead of rendering a key name to the user.
 */
export const OPENWATCH_DETAIL_KEYS = [
  'depth',
  'coordinates',
  'concernLevel',
  'concernScore',
  'name',
  'price',
  'rate',
  'date',
  'category',
  'description',
  'location',
  'threat',
  'corroboration',
  'snippet',
] as const;

export type OpenWatchSignalDetailKey = typeof OPENWATCH_DETAIL_KEYS[number];

/** One label/value pair on an event; `value` is feed text, never generated copy. */
export interface OpenWatchSignalDetail {
  key: OpenWatchSignalDetailKey;
  value: string;
}

export interface OpenWatchSignalEvent {
  /** Stable dedupe key; identical keys never produce two events. */
  key: string;
  ruleId: OpenWatchSignalRuleId;
  severity: OpenWatchSignalSeverity;
  source: string;
  text: string;
  timestamp: number;
  url?: string;
  /** Optional feed fields already fetched for this event. Absent when the feed omitted them. */
  details?: readonly OpenWatchSignalDetail[];
  read: boolean;
}

export interface OpenWatchEarthquakeRule {
  enabled: boolean;
  /** Magnitude at or above this value raises a signal. */
  minMagnitude: number;
}

export interface OpenWatchCryptoRule {
  enabled: boolean;
  /** Absolute 24h percent move at or above this value raises a signal. */
  minPercent: number;
}

export interface OpenWatchFxRule {
  enabled: boolean;
  /** Absolute daily percent move at or above this value raises a signal. */
  minPercent: number;
}

export interface OpenWatchServiceRule {
  enabled: boolean;
}

export interface OpenWatchNewsRule {
  enabled: boolean;
  /** Lowercase keywords; a title containing any of them raises a signal. */
  keywords: string[];
}

export interface OpenWatchSignalRules {
  earthquake: OpenWatchEarthquakeRule;
  crypto: OpenWatchCryptoRule;
  fx: OpenWatchFxRule;
  service: OpenWatchServiceRule;
  news: OpenWatchNewsRule;
}

export interface OpenWatchEarthquakeInput {
  id: string;
  magnitude: number;
  place?: string;
  /** Source depth in kilometres; `0` is a real surface event. */
  depthKm?: number;
  /** WGS84 latitude from the feed's `location`. */
  latitude?: number;
  /** WGS84 longitude from the feed's `location`. */
  longitude?: number;
  concernLevel?: string;
  concernScore?: number;
  time?: number;
  url?: string;
  source?: string;
}

export interface OpenWatchCryptoInput {
  symbol: string;
  /** Signed 24h percent change; the evaluator compares its absolute value. */
  changePercent24h: number;
  /** Display name from the feed, e.g. "Bitcoin". */
  name?: string;
  /** Feed-quoted price in USD. */
  price?: number;
  time?: number;
  url?: string;
  source?: string;
}

export interface OpenWatchFxInput {
  pair: string;
  /** Signed daily percent change; the evaluator compares its absolute value. */
  changePercent: number;
  /** Feed-quoted rate for the pair. */
  rate?: number;
  /** Feed-supplied trading date. Falls back to the event's UTC day. */
  date?: string;
  time?: number;
  url?: string;
  source?: string;
}

export interface OpenWatchServiceInput {
  id: string;
  name?: string;
  /** Free-form status; only `degraded` and `outage` raise signals. */
  status: string;
  category?: string;
  description?: string;
  time?: number;
  url?: string;
  source?: string;
}

export interface OpenWatchNewsInput {
  title: string;
  url: string;
  /** Inferred or feed-supplied place name for the story. */
  locationName?: string;
  /** Threat level from the classifier, when the item has one. */
  threatLevel?: string;
  /** Independent sources covering the story, when the feed counted them. */
  corroborationCount?: number;
  /** Cleaned article description. */
  snippet?: string;
  time?: number;
  source?: string;
}

export interface OpenWatchSignalInput {
  earthquakes?: OpenWatchEarthquakeInput[];
  crypto?: OpenWatchCryptoInput[];
  fx?: OpenWatchFxInput[];
  services?: OpenWatchServiceInput[];
  news?: OpenWatchNewsInput[];
}

const DEFAULT_EARTHQUAKE_MIN_MAGNITUDE = 6;
const DEFAULT_CRYPTO_MIN_PERCENT = 5;
const DEFAULT_FX_MIN_PERCENT = 1;
const DEFAULT_MAX_EVENTS = 300;
/** Cap on persisted detail rows; the widest rule contributes four. */
const MAX_DETAILS = 8;
/**
 * Detail values are upstream feed text. Cap them at the same order of size as
 * the cleaned news snippet (400 chars) so a malformed or hostile feed cannot
 * turn localStorage or a panel row into an unbounded blob.
 */
const MAX_DETAIL_VALUE_LENGTH = 500;

/** Critical earthquake magnitude, independent of the configured threshold. */
const EARTHQUAKE_CRITICAL_MAGNITUDE = 7;

export const DEFAULT_OPENWATCH_RULES: OpenWatchSignalRules = {
  earthquake: { enabled: true, minMagnitude: DEFAULT_EARTHQUAKE_MIN_MAGNITUDE },
  crypto: { enabled: true, minPercent: DEFAULT_CRYPTO_MIN_PERCENT },
  fx: { enabled: true, minPercent: DEFAULT_FX_MIN_PERCENT },
  service: { enabled: true },
  news: { enabled: true, keywords: [] },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function positiveNumber(value: unknown, fallback: number): number {
  return isFiniteNumber(value) && value > 0 ? value : fallback;
}

function booleanOr(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function trimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** Split a comma- or whitespace-separated keyword list into lowercase tokens. */
function normalizeKeywords(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
  const keywords: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    for (const part of entry.split(/[\s,]+/)) {
      const keyword = part.trim().toLowerCase();
      if (keyword.length > 0 && !keywords.includes(keyword)) keywords.push(keyword);
    }
  }
  return keywords;
}

function isOpenWatchDetailKey(value: unknown): value is OpenWatchSignalDetailKey {
  return typeof value === 'string'
    && (OPENWATCH_DETAIL_KEYS as readonly string[]).includes(value);
}

/**
 * Render a feed number for display without inventing precision.
 *
 * Two decimals suit prices and coordinates, but would flatten a sub-cent token
 * to "0", so values below 0.01 keep four significant digits instead. Trailing
 * zeros are dropped because `Number` round-trips through the shortest form.
 */
function detailNumber(value: number, maxFractionDigits: number): string {
  if (!Number.isFinite(value)) return '';
  const rounded = value !== 0 && Math.abs(value) < 0.01
    ? Number(value.toPrecision(4))
    : Number(value.toFixed(maxFractionDigits));
  return Number.isFinite(rounded) ? String(rounded) : '';
}

function detailValue(value: unknown): string {
  const text = trimmed(value);
  return text.length > MAX_DETAIL_VALUE_LENGTH
    ? text.slice(0, MAX_DETAIL_VALUE_LENGTH)
    : text;
}

/** Collect non-empty detail pairs, or `undefined` when the feed supplied none. */
function detailList(
  entries: ReadonlyArray<readonly [OpenWatchSignalDetailKey, string]>,
): OpenWatchSignalDetail[] | undefined {
  const details: OpenWatchSignalDetail[] = [];
  for (const [key, rawValue] of entries) {
    const value = detailValue(rawValue);
    if (value.length === 0) continue;
    details.push({ key, value });
  }
  return details.length > 0 ? details : undefined;
}

/**
 * Coerce unknown persisted details into the fixed key vocabulary.
 *
 * Storage is user-editable, so a detail list can contain keys this build has no
 * label for, empty values, or duplicates. Those are dropped rather than
 * rendered: an unknown key would surface as a raw i18n key and an empty value
 * as a blank row. One detail per key is kept, first occurrence wins.
 */
export function normalizeOpenWatchSignalDetails(input: unknown): OpenWatchSignalDetail[] {
  if (!Array.isArray(input)) return [];

  const details: OpenWatchSignalDetail[] = [];
  const seen = new Set<OpenWatchSignalDetailKey>();
  for (const entry of input) {
    if (!isRecord(entry)) continue;
    const key = entry.key;
    if (!isOpenWatchDetailKey(key) || seen.has(key)) continue;
    const value = detailValue(entry.value);
    if (value.length === 0) continue;
    seen.add(key);
    details.push({ key, value });
    if (details.length >= MAX_DETAILS) break;
  }
  return details;
}

/**
 * Coerce unknown persisted rules into a complete, valid rule set.
 *
 * Unknown or partial shapes fall back to the defaults. Numeric thresholds are
 * accepted only when they are finite and positive; everything else keeps the
 * default. Keyword strings are split on commas and whitespace.
 */
export function normalizeOpenWatchRules(input?: unknown): OpenWatchSignalRules {
  const source = isRecord(input) ? input : {};
  const earthquake = isRecord(source.earthquake) ? source.earthquake : {};
  const crypto = isRecord(source.crypto) ? source.crypto : {};
  const fx = isRecord(source.fx) ? source.fx : {};
  const service = isRecord(source.service) ? source.service : {};
  const news = isRecord(source.news) ? source.news : {};

  return {
    earthquake: {
      enabled: booleanOr(earthquake.enabled, true),
      minMagnitude: positiveNumber(earthquake.minMagnitude, DEFAULT_EARTHQUAKE_MIN_MAGNITUDE),
    },
    crypto: {
      enabled: booleanOr(crypto.enabled, true),
      minPercent: positiveNumber(crypto.minPercent, DEFAULT_CRYPTO_MIN_PERCENT),
    },
    fx: {
      enabled: booleanOr(fx.enabled, true),
      minPercent: positiveNumber(fx.minPercent, DEFAULT_FX_MIN_PERCENT),
    },
    service: {
      enabled: booleanOr(service.enabled, true),
    },
    news: {
      enabled: booleanOr(news.enabled, true),
      keywords: normalizeKeywords(news.keywords),
    },
  };
}

function resolveNow(nowMs?: number): number {
  return isFiniteNumber(nowMs) ? nowMs : Date.now();
}

function resolveTimestamp(value: unknown, fallback: number): number {
  return isFiniteNumber(value) && value > 0 ? value : fallback;
}

function utcDay(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 10);
}

function signedPercent(value: number): string {
  const magnitude = Math.abs(value).toFixed(2);
  return value < 0 ? `-${magnitude}` : `+${magnitude}`;
}

function readItems<T>(value: T[] | undefined): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * Evaluate the enabled rules against the supplied feed snapshot.
 *
 * Events are deduped by key and sorted newest first (key ascending breaks
 * timestamp ties). Malformed items and non-finite numbers are ignored rather
 * than guessed at.
 */
export function evaluateOpenWatchSignals(
  input: OpenWatchSignalInput,
  rules: OpenWatchSignalRules,
  nowMs?: number,
): OpenWatchSignalEvent[] {
  const now = resolveNow(nowMs);
  const snapshot: OpenWatchSignalInput = isRecord(input) ? input : {};
  const events: OpenWatchSignalEvent[] = [];
  const seen = new Set<string>();

  const push = (event: OpenWatchSignalEvent): void => {
    if (seen.has(event.key)) return;
    seen.add(event.key);
    events.push(event);
  };

  if (rules.earthquake.enabled) {
    for (const item of readItems(snapshot.earthquakes)) {
      if (!isRecord(item)) continue;
      const id = trimmed(item.id);
      const magnitude = item.magnitude;
      if (id.length === 0 || !isFiniteNumber(magnitude)) continue;
      if (magnitude < rules.earthquake.minMagnitude) continue;
      const timestamp = resolveTimestamp(item.time, now);
      const place = trimmed(item.place);
      const depthKm = item.depthKm;
      const latitude = item.latitude;
      const longitude = item.longitude;
      const details = detailList([
        ['depth', isFiniteNumber(depthKm) ? `${detailNumber(depthKm, 1)} km` : ''],
        [
          'coordinates',
          isFiniteNumber(latitude) && isFiniteNumber(longitude)
            ? `${detailNumber(latitude, 2)}, ${detailNumber(longitude, 2)}`
            : '',
        ],
        ['concernLevel', trimmed(item.concernLevel)],
        ['concernScore', isFiniteNumber(item.concernScore) ? detailNumber(item.concernScore, 1) : ''],
      ]);
      push({
        key: `earthquake:${id}`,
        ruleId: 'earthquake',
        severity: magnitude >= EARTHQUAKE_CRITICAL_MAGNITUDE ? 'critical' : 'high',
        source: trimmed(item.source) || 'earthquake',
        text: `M${magnitude.toFixed(1)} earthquake${place.length > 0 ? ` near ${place}` : ''}`,
        timestamp,
        url: trimmed(item.url) || undefined,
        ...(details ? { details } : {}),
        read: false,
      });
    }
  }

  if (rules.crypto.enabled) {
    const threshold = rules.crypto.minPercent;
    for (const item of readItems(snapshot.crypto)) {
      if (!isRecord(item)) continue;
      const symbol = trimmed(item.symbol);
      const change = item.changePercent24h;
      if (symbol.length === 0 || !isFiniteNumber(change)) continue;
      const magnitude = Math.abs(change);
      if (magnitude < threshold) continue;
      const timestamp = resolveTimestamp(item.time, now);
      const details = detailList([
        ['name', trimmed(item.name)],
        ['price', isFiniteNumber(item.price) ? detailNumber(item.price, 2) : ''],
      ]);
      push({
        key: `crypto:${symbol}:${utcDay(timestamp)}`,
        ruleId: 'crypto',
        severity: magnitude >= threshold * 2 ? 'critical' : 'high',
        source: trimmed(item.source) || 'crypto',
        text: `${symbol} ${signedPercent(change)}% in 24h`,
        timestamp,
        url: trimmed(item.url) || undefined,
        ...(details ? { details } : {}),
        read: false,
      });
    }
  }

  if (rules.fx.enabled) {
    const threshold = rules.fx.minPercent;
    for (const item of readItems(snapshot.fx)) {
      if (!isRecord(item)) continue;
      const pair = trimmed(item.pair);
      const change = item.changePercent;
      if (pair.length === 0 || !isFiniteNumber(change)) continue;
      if (Math.abs(change) < threshold) continue;
      const timestamp = resolveTimestamp(item.time, now);
      const date = trimmed(item.date);
      const details = detailList([
        ['rate', isFiniteNumber(item.rate) ? detailNumber(item.rate, 4) : ''],
        ['date', date],
      ]);
      push({
        key: `fx:${pair}:${date.length > 0 ? date : utcDay(timestamp)}`,
        ruleId: 'fx',
        severity: 'high',
        source: trimmed(item.source) || 'fx',
        text: `${pair} ${signedPercent(change)}% today`,
        timestamp,
        url: trimmed(item.url) || undefined,
        ...(details ? { details } : {}),
        read: false,
      });
    }
  }

  if (rules.service.enabled) {
    for (const item of readItems(snapshot.services)) {
      if (!isRecord(item)) continue;
      const id = trimmed(item.id);
      const status = trimmed(item.status).toLowerCase();
      if (id.length === 0) continue;
      if (status !== 'degraded' && status !== 'outage') continue;
      const timestamp = resolveTimestamp(item.time, now);
      const name = trimmed(item.name) || id;
      const details = detailList([
        ['category', trimmed(item.category)],
        ['description', trimmed(item.description)],
      ]);
      push({
        key: `service:${id}:${status}:${utcDay(timestamp)}`,
        ruleId: 'service',
        severity: status === 'outage' ? 'critical' : 'high',
        source: trimmed(item.source) || 'service',
        text: `${name} is ${status}`,
        timestamp,
        url: trimmed(item.url) || undefined,
        ...(details ? { details } : {}),
        read: false,
      });
    }
  }

  if (rules.news.enabled) {
    const keywords = rules.news.keywords;
    if (keywords.length > 0) {
      for (const item of readItems(snapshot.news)) {
        if (!isRecord(item)) continue;
        const title = trimmed(item.title);
        const url = trimmed(item.url);
        if (title.length === 0 || url.length === 0) continue;
        const haystack = title.toLowerCase();
        if (!keywords.some((keyword) => haystack.includes(keyword))) continue;
        const timestamp = resolveTimestamp(item.time, now);
        const details = detailList([
          ['location', trimmed(item.locationName)],
          ['threat', trimmed(item.threatLevel)],
          [
            'corroboration',
            isFiniteNumber(item.corroborationCount)
              ? detailNumber(item.corroborationCount, 0)
              : '',
          ],
          ['snippet', trimmed(item.snippet)],
        ]);
        push({
          key: `news:${url}`,
          ruleId: 'news',
          severity: 'info',
          source: trimmed(item.source) || 'news',
          text: title,
          timestamp,
          url,
          ...(details ? { details } : {}),
          read: false,
        });
      }
    }
  }

  events.sort((left, right) => {
    if (left.timestamp !== right.timestamp) return right.timestamp - left.timestamp;
    if (left.key === right.key) return 0;
    return left.key < right.key ? -1 : 1;
  });

  return events;
}

/** Combine detail rows without overwriting the value first stored for a key. */
function mergeDetailLists(
  existing: readonly OpenWatchSignalDetail[] | undefined,
  incoming: readonly OpenWatchSignalDetail[] | undefined,
): OpenWatchSignalDetail[] | undefined {
  if (!existing?.length) return incoming?.length ? [...incoming] : undefined;
  if (!incoming?.length) return [...existing];

  const merged: OpenWatchSignalDetail[] = [];
  const seen = new Set<OpenWatchSignalDetailKey>();
  for (const detail of [...existing, ...incoming]) {
    if (seen.has(detail.key)) continue;
    seen.add(detail.key);
    merged.push(detail);
    if (merged.length >= MAX_DETAILS) break;
  }
  return merged.length > 0 ? merged : undefined;
}

/**
 * Prepend newly evaluated events to the existing list.
 *
 * Only keys not already present are added, so an existing event keeps its
 * position, timestamp and `read` flag. When the same key is evaluated again
 * with context the stored copy lacks, the merge fills that context instead of
 * re-entering the alert as a fresh unread copy. The result is capped at
 * `maxEvents` (default 300) from the front of the merged list.
 */
export function mergeOpenWatchSignalEvents(
  existing: readonly OpenWatchSignalEvent[],
  evaluated: readonly OpenWatchSignalEvent[],
  maxEvents: number = DEFAULT_MAX_EVENTS,
): OpenWatchSignalEvent[] {
  const limit = isFiniteNumber(maxEvents) && maxEvents >= 0
    ? Math.floor(maxEvents)
    : DEFAULT_MAX_EVENTS;
  const known = new Set<string>();
  const current = Array.isArray(existing) ? existing : [];
  const incoming = Array.isArray(evaluated) ? evaluated : [];
  const incomingByKey = new Map<string, OpenWatchSignalEvent>();

  for (const event of incoming) {
    if (!event || typeof event.key !== 'string') continue;
    if (!incomingByKey.has(event.key)) incomingByKey.set(event.key, event);
  }

  // A persisted event from the first version of the panel has no detail list.
  // When the same logical event is evaluated again, fill those gaps without
  // resetting the read flag or timestamp: the alert still happened when it
  // happened, but clicking it can now show the context the feed already had.
  const enriched = current.map((event) => {
    if (!event || typeof event.key !== 'string') return event;
    const incomingEvent = incomingByKey.get(event.key);
    if (!incomingEvent) return event;

    const details = mergeDetailLists(event.details, incomingEvent.details);
    const url = event.url ?? incomingEvent.url;
    const sameDetails = details === undefined
      ? event.details === undefined
      : JSON.stringify(details) === JSON.stringify(event.details);
    if (sameDetails && url === event.url) return event;
    return {
      ...event,
      ...(url ? { url } : {}),
      ...(details ? { details } : {}),
    };
  });

  for (const event of current) {
    if (isRecord(event) && typeof event.key === 'string') known.add(event.key);
  }

  const fresh: OpenWatchSignalEvent[] = [];
  for (const event of incoming) {
    if (!event || typeof event.key !== 'string') continue;
    if (known.has(event.key)) continue;
    known.add(event.key);
    fresh.push(event);
  }

  return [...fresh, ...enriched].slice(0, limit);
}
