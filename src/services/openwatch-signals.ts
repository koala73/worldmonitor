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

export interface OpenWatchSignalEvent {
  /** Stable dedupe key; identical keys never produce two events. */
  key: string;
  ruleId: OpenWatchSignalRuleId;
  severity: OpenWatchSignalSeverity;
  source: string;
  text: string;
  timestamp: number;
  url?: string;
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
  time?: number;
  url?: string;
  source?: string;
}

export interface OpenWatchCryptoInput {
  symbol: string;
  /** Signed 24h percent change; the evaluator compares its absolute value. */
  changePercent24h: number;
  time?: number;
  url?: string;
  source?: string;
}

export interface OpenWatchFxInput {
  pair: string;
  /** Signed daily percent change; the evaluator compares its absolute value. */
  changePercent: number;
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
  time?: number;
  url?: string;
  source?: string;
}

export interface OpenWatchNewsInput {
  title: string;
  url: string;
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
      push({
        key: `earthquake:${id}`,
        ruleId: 'earthquake',
        severity: magnitude >= EARTHQUAKE_CRITICAL_MAGNITUDE ? 'critical' : 'high',
        source: trimmed(item.source) || 'earthquake',
        text: `M${magnitude.toFixed(1)} earthquake${place.length > 0 ? ` near ${place}` : ''}`,
        timestamp,
        url: trimmed(item.url) || undefined,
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
      push({
        key: `crypto:${symbol}:${utcDay(timestamp)}`,
        ruleId: 'crypto',
        severity: magnitude >= threshold * 2 ? 'critical' : 'high',
        source: trimmed(item.source) || 'crypto',
        text: `${symbol} ${signedPercent(change)}% in 24h`,
        timestamp,
        url: trimmed(item.url) || undefined,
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
      push({
        key: `fx:${pair}:${date.length > 0 ? date : utcDay(timestamp)}`,
        ruleId: 'fx',
        severity: 'high',
        source: trimmed(item.source) || 'fx',
        text: `${pair} ${signedPercent(change)}% today`,
        timestamp,
        url: trimmed(item.url) || undefined,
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
      push({
        key: `service:${id}:${status}:${utcDay(timestamp)}`,
        ruleId: 'service',
        severity: status === 'outage' ? 'critical' : 'high',
        source: trimmed(item.source) || 'service',
        text: `${name} is ${status}`,
        timestamp,
        url: trimmed(item.url) || undefined,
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
        push({
          key: `news:${url}`,
          ruleId: 'news',
          severity: 'info',
          source: trimmed(item.source) || 'news',
          text: title,
          timestamp,
          url,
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

/**
 * Prepend newly evaluated events to the existing list.
 *
 * Only keys not already present are added, so an existing event keeps its
 * object identity and its `read` flag. The result is capped at `maxEvents`
 * (default 300) from the front of the merged list.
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

  return [...fresh, ...current].slice(0, limit);
}
