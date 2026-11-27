/**
 * Structural adapters from dashboard feeds into `OpenWatchSignalInput`.
 *
 * `openwatch-signals.ts` deliberately knows nothing about the app's service
 * shapes. This module is the single place that maps them, so the mapping is
 * unit-testable without a DOM, a network, or a panel lifecycle.
 *
 * Every adapter reads from `unknown` and validates what it needs. A malformed
 * row is skipped rather than guessed at: the evaluator treats a missing
 * magnitude or a NaN percent as "no signal", and silently substituting a
 * default would report a number the source never published.
 *
 * Field names are the source ones, not the evaluator's:
 *   earthquakes  occurredAt → time, sourceUrl → url
 *   crypto       change     → changePercent24h
 *   ECB FX       change1d   → percent (derived, see deriveEcbChangePercent)
 *   news         link       → url, pubDate → time
 */

import type {
  OpenWatchCryptoInput,
  OpenWatchEarthquakeInput,
  OpenWatchFxInput,
  OpenWatchNewsInput,
  OpenWatchServiceInput,
  OpenWatchSignalInput,
} from './openwatch-signals';

export interface OpenWatchAdapterSources {
  /** `Earthquake[]` from `fetchEarthquakes()`. */
  readonly earthquakes?: readonly unknown[];
  /** `CryptoData[]` from `fetchCrypto()`. */
  readonly crypto?: readonly unknown[];
  /** `EcbFxRate[]` from `getEcbFxRatesData().rates`. */
  readonly fx?: readonly unknown[];
  /** `ServiceStatusResult[]` from `fetchServiceStatuses().services`. */
  readonly services?: readonly unknown[];
  /** `NewsItem[]` from the dashboard's retained news list. */
  readonly news?: readonly unknown[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Epoch milliseconds from a Date, an epoch number, or nothing usable. */
function timestampOf(value: unknown): number | undefined {
  const milliseconds = value instanceof Date ? value.getTime() : finiteNumber(value);
  return milliseconds !== null && milliseconds > 0 ? milliseconds : undefined;
}

function rows(value: readonly unknown[] | undefined): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * ECB publishes the day-over-day figure as an absolute rate delta, not a
 * percentage. Percent is measured against the prior rate, `rate - change1d`.
 *
 * Returns `null` for a non-finite input or a prior rate of zero or less: the
 * percent would be infinite or divide by a rate that cannot exist, and the
 * evaluator must not turn that into a signal.
 */
export function deriveEcbChangePercent(rate: unknown, change1d: unknown): number | null {
  const current = finiteNumber(rate);
  const delta = finiteNumber(change1d);
  if (current === null || delta === null) return null;

  const prior = current - delta;
  if (!Number.isFinite(prior) || prior <= 0) return null;

  const percent = (delta / prior) * 100;
  return Number.isFinite(percent) ? percent : null;
}

export function adaptEarthquakes(
  source: readonly unknown[] | undefined,
): OpenWatchEarthquakeInput[] {
  const out: OpenWatchEarthquakeInput[] = [];
  for (const row of rows(source)) {
    if (!isRecord(row)) continue;
    const id = text(row.id);
    const magnitude = finiteNumber(row.magnitude);
    if (id.length === 0 || magnitude === null) continue;

    const place = text(row.place);
    const url = text(row.sourceUrl);
    const attribution = text(row.source);
    const time = timestampOf(row.occurredAt);

    out.push({
      id,
      magnitude,
      ...(place.length > 0 ? { place } : {}),
      ...(time !== undefined ? { time } : {}),
      ...(url.length > 0 ? { url } : {}),
      ...(attribution.length > 0 ? { source: attribution } : {}),
    });
  }
  return out;
}

export function adaptCrypto(source: readonly unknown[] | undefined): OpenWatchCryptoInput[] {
  const out: OpenWatchCryptoInput[] = [];
  for (const row of rows(source)) {
    if (!isRecord(row)) continue;
    const symbol = text(row.symbol);
    const change = finiteNumber(row.change);
    if (symbol.length === 0 || change === null) continue;

    const attribution = text(row.source);
    const url = text(row.url);
    const time = timestampOf(row.time);

    out.push({
      symbol,
      changePercent24h: change,
      ...(time !== undefined ? { time } : {}),
      ...(url.length > 0 ? { url } : {}),
      ...(attribution.length > 0 ? { source: attribution } : {}),
    });
  }
  return out;
}

export function adaptEcbFxRates(source: readonly unknown[] | undefined): OpenWatchFxInput[] {
  const out: OpenWatchFxInput[] = [];
  for (const row of rows(source)) {
    if (!isRecord(row)) continue;
    const pair = text(row.pair);
    if (pair.length === 0) continue;

    const changePercent = deriveEcbChangePercent(row.rate, row.change1d);
    if (changePercent === null) continue;

    const date = text(row.date);
    out.push({
      pair,
      changePercent,
      ...(date.length > 0 ? { date } : {}),
      source: 'ECB',
    });
  }
  return out;
}

export function adaptServiceStatuses(
  source: readonly unknown[] | undefined,
): OpenWatchServiceInput[] {
  const out: OpenWatchServiceInput[] = [];
  for (const row of rows(source)) {
    if (!isRecord(row)) continue;
    const id = text(row.id);
    const status = text(row.status);
    if (id.length === 0 || status.length === 0) continue;

    const name = text(row.name);
    out.push({
      id,
      status,
      ...(name.length > 0 ? { name } : {}),
    });
  }
  return out;
}

export function adaptNewsItems(source: readonly unknown[] | undefined): OpenWatchNewsInput[] {
  const out: OpenWatchNewsInput[] = [];
  for (const row of rows(source)) {
    if (!isRecord(row)) continue;
    const title = text(row.title);
    const url = text(row.link);
    if (title.length === 0 || url.length === 0) continue;

    const attribution = text(row.source);
    const time = timestampOf(row.pubDate);

    out.push({
      title,
      url,
      ...(time !== undefined ? { time } : {}),
      ...(attribution.length > 0 ? { source: attribution } : {}),
    });
  }
  return out;
}

/**
 * Compose every adapter into one evaluator snapshot.
 *
 * Callers pass only the feeds that resolved; a missing or rejected source is
 * simply absent from the snapshot, which keeps one dead feed from blanking the
 * others.
 */
export function buildOpenWatchSignalInput(
  sources: OpenWatchAdapterSources = {},
): OpenWatchSignalInput {
  return {
    earthquakes: adaptEarthquakes(sources.earthquakes),
    crypto: adaptCrypto(sources.crypto),
    fx: adaptEcbFxRates(sources.fx),
    services: adaptServiceStatuses(sources.services),
    news: adaptNewsItems(sources.news),
  };
}
