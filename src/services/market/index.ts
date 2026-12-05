/**
 * Unified market service module -- replaces legacy service:
 *   - src/services/markets.ts (Finnhub + Yahoo + CoinGecko)
 *
 * All data now flows through the MarketServiceClient RPCs.
 */

import { getRpcBaseUrl } from '@/services/rpc-client';
import type { ListMarketQuotesResponse, ListCommodityQuotesResponse, GetPhysicalDivergenceIndexResponse, GetPhysicalPremiumsResponse, GetSectorSummaryResponse, ListCryptoQuotesResponse, ListCryptoSectorsResponse, CryptoSector, ListDefiTokensResponse, ListAiTokensResponse, ListOtherTokensResponse, MarketQuote as ProtoMarketQuote, MarketQuoteUnavailable, CryptoQuote as ProtoCryptoQuote } from '@/generated/client/worldmonitor/market/v1/service_client';
import type { MarketData, CryptoData, TokenData } from '@/types';
import { createCircuitBreaker } from '@/utils/circuit-breaker';
import { getHydratedData } from '@/services/bootstrap';
import { MarketServiceClient } from '@/services/generated-rpc-clients';
import { proFreshRpcFetch } from '@/services/premium-fetch';
import { combineAbortSignals, createTimeoutSignal } from '@/services/timeout-signal';

// ---- Client + Circuit Breakers ----

const client = new MarketServiceClient(getRpcBaseUrl(), { fetch: proFreshRpcFetch });
const MARKET_QUOTES_CACHE_TTL_MS = 5 * 60 * 1000;
const stockBreaker = createCircuitBreaker<ListMarketQuotesResponse>({ name: 'Market Quotes', cacheTtlMs: MARKET_QUOTES_CACHE_TTL_MS, persistCache: true });
const commodityBreaker = createCircuitBreaker<ListCommodityQuotesResponse>({ name: 'Commodity Quotes', cacheTtlMs: MARKET_QUOTES_CACHE_TTL_MS, persistCache: true });
const physicalPremiumBreaker = createCircuitBreaker<GetPhysicalPremiumsResponse>({ name: 'Physical Premiums', cacheTtlMs: 0 });
const sectorBreaker = createCircuitBreaker<GetSectorSummaryResponse>({ name: 'Sector Summary v2', cacheTtlMs: MARKET_QUOTES_CACHE_TTL_MS, persistCache: true });
const cryptoBreaker = createCircuitBreaker<ListCryptoQuotesResponse>({ name: 'Crypto Quotes', persistCache: true });
const cryptoSectorsBreaker = createCircuitBreaker<ListCryptoSectorsResponse>({ name: 'Crypto Sectors', persistCache: true });
const defiBreaker = createCircuitBreaker<ListDefiTokensResponse>({ name: 'DeFi Tokens', persistCache: true });
const aiBreaker = createCircuitBreaker<ListAiTokensResponse>({ name: 'AI Tokens', persistCache: true });
const otherBreaker = createCircuitBreaker<ListOtherTokensResponse>({ name: 'Other Tokens', persistCache: true });

const emptyStockFallback: ListMarketQuotesResponse = { quotes: [], finnhubSkipped: false, skipReason: '', rateLimited: false, unavailableSymbols: [], asOf: '' };
const emptyCommodityFallback: ListCommodityQuotesResponse = { quotes: [] };
const emptyPhysicalPremiumFallback: GetPhysicalPremiumsResponse = { premiums: [] };
const emptySectorFallback: GetSectorSummaryResponse = { sectors: [] };
const EMPTY_CRYPTO_FALLBACK: ListCryptoQuotesResponse = {
  quotes: [],
  unresolvedIds: [],
  provider: 'degraded',
};
const emptyCryptoSectorsFallback: ListCryptoSectorsResponse = { sectors: [] };
const emptyDefiTokensFallback: ListDefiTokensResponse = { tokens: [] };
const emptyAiTokensFallback: ListAiTokensResponse = { tokens: [] };
const emptyOtherTokensFallback: ListOtherTokensResponse = { tokens: [] };

// ---- Proto -> legacy adapters ----

function toMarketData(proto: ProtoMarketQuote, meta?: { name?: string; display?: string }): MarketData {
  return {
    symbol: proto.symbol,
    name: meta?.name || proto.name,
    display: meta?.display || proto.display || proto.symbol,
    price: proto.price != null ? proto.price : null,
    change: proto.change ?? null,
    sparkline: proto.sparkline.length > 0 ? proto.sparkline : undefined,
  };
}

function toCryptoData(proto: ProtoCryptoQuote): CryptoData {
  return {
    name: proto.name,
    symbol: proto.symbol,
    price: proto.price,
    change: proto.change,
    sparkline: proto.sparkline.length > 0 ? proto.sparkline : undefined,
  };
}

// ========================================================================
// Exported types (preserving legacy interface)
// ========================================================================

export interface MarketFetchResult {
  data: MarketData[];
  skipped?: boolean;
  reason?: string;
  rateLimited?: boolean;
  /**
   * Requested symbols that produced no quote, each with a reason (#6305).
   * A custom watchlist ticker the fixed seed does not carry used to vanish
   * from `data` with no signal at all.
   */
  unavailableSymbols?: MarketQuoteUnavailable[];
  /** ISO-8601 seed-batch timestamp when the RPC supplied one. */
  asOf?: string;
  /** Epoch ms when these quotes were last freshly observed from the server or bootstrap. */
  observedAt?: number;
}

// ========================================================================
// Stocks -- replaces fetchMultipleStocks + fetchStockQuote
// ========================================================================

const lastSuccessfulByKey = new Map<string, MarketFetchResult>();
const lastLiveStockFetchedAt = new Map<string, number>();

function symbolSetKey(symbols: string[]): string {
  return [...new Set(symbols.map((symbol) => symbol.trim()))].sort().join(',');
}

export async function fetchMultipleStocks(
  symbols: readonly { symbol: string; name: string; display: string }[],
  options: { onBatch?: (results: MarketData[]) => void; signal?: AbortSignal } = {},
): Promise<MarketFetchResult> {
  // Preserve exact requested symbols for cache keys and request payloads so
  // case-distinct instruments do not collapse into one cache entry.
  const symbolMetaMap = new Map<string, { symbol: string; name: string; display: string }>();
  // Case-insensitive fallback: maps UPPER(symbol) → first requested candidate.
  // "First wins" is intentional — assumes case-variants are the same instrument
  // (e.g. btc-usd / BTC-USD both refer to the same asset). When the backend
  // normalizes casing (e.g. returns "Btc-Usd"), we still recover metadata
  // rather than silently dropping it as the old null-sentinel approach did.
  const uppercaseMetaMap = new Map<string, { symbol: string; name: string; display: string }>();
  for (const s of symbols) {
    const trimmed = s.symbol.trim();
    if (!symbolMetaMap.has(trimmed)) symbolMetaMap.set(trimmed, s);

    const upper = trimmed.toUpperCase();
    if (!uppercaseMetaMap.has(upper)) {
      uppercaseMetaMap.set(upper, s);
    }
  }
  const allSymbolStrings = [...symbolMetaMap.keys()];
  const setKey = symbolSetKey(allSymbolStrings);

  const resp = await stockBreaker.execute(async () => {
    const live = await client.listMarketQuotes(
      { symbols: allSymbolStrings },
      options.signal ? { signal: options.signal } : undefined,
    );
    if (live.quotes.length > 0) {
      const liveAsOf = live.asOf ? Date.parse(live.asOf) : NaN;
      lastLiveStockFetchedAt.set(setKey, Number.isFinite(liveAsOf) && liveAsOf > 0 ? liveAsOf : Date.now());
    }
    return live;
  }, emptyStockFallback, {
    cacheKey: setKey,
    shouldCache: (r) => r.quotes.length > 0,
    ignoreError: () => options.signal?.aborted === true,
  });

  const results = resp.quotes.map((q) => {
    const trimmed = q.symbol.trim();
    const meta = symbolMetaMap.get(trimmed) ?? uppercaseMetaMap.get(trimmed.toUpperCase()) ?? undefined;
    return toMarketData(q, meta);
  });

  // Fire onBatch with whatever we got
  if (results.length > 0) {
    options.onBatch?.(results);
  }

  const cached = lastSuccessfulByKey.get(setKey);
  const parsedAsOf = resp.asOf ? Date.parse(resp.asOf) : NaN;
  const liveObservedAt = Number.isFinite(parsedAsOf) && parsedAsOf > 0
    ? parsedAsOf
    : (lastLiveStockFetchedAt.get(setKey) ?? stockBreaker.getCacheTimestamp(setKey) ?? undefined);
  const observedAt = results.length > 0
    ? (liveObservedAt ?? cached?.observedAt)
    : cached?.observedAt;

  if (results.length > 0) {
    lastSuccessfulByKey.set(setKey, {
      data: results,
      skipped: resp.finnhubSkipped || undefined,
      reason: resp.skipReason || undefined,
      rateLimited: resp.rateLimited || undefined,
      unavailableSymbols: resp.unavailableSymbols?.length ? resp.unavailableSymbols : undefined,
      asOf: resp.asOf || undefined,
      observedAt,
    });
  }

  const data = results.length > 0 ? results : (cached?.data || []);
  return {
    data,
    skipped: (results.length > 0 ? resp.finnhubSkipped : cached?.skipped) || undefined,
    reason: (results.length > 0 ? resp.skipReason : cached?.reason) || undefined,
    rateLimited: (results.length > 0 ? resp.rateLimited : cached?.rateLimited) || undefined,
    unavailableSymbols: results.length > 0
      ? (resp.unavailableSymbols?.length ? resp.unavailableSymbols : undefined)
      : cached?.unavailableSymbols,
    asOf: results.length > 0 ? (resp.asOf || undefined) : cached?.asOf,
    observedAt,
  };
}

export async function fetchStockQuote(
  symbol: string,
  name: string,
  display: string,
): Promise<MarketData> {
  const result = await fetchMultipleStocks([{ symbol, name, display }]);
  return result.data[0] || { symbol, name, display, price: null, change: null };
}

// ========================================================================
// Commodities -- uses listCommodityQuotes (reads market:commodities-bootstrap:v1)
// ========================================================================

const lastLiveCommodityFetchedAt = new Map<string, number>();

/** Pre-warm the commodity circuit-breaker cache from bootstrap hydration data.
 *  Called from data-loader when bootstrap quotes are consumed so the SWR path
 *  has stale data to serve if the first live RPC call fails. */
export function warmCommodityCache(quotes: ListCommodityQuotesResponse): void {
  const symbols = quotes.quotes.map((q) => q.symbol);
  const cacheKey = [...symbols].sort().join(',');
  commodityBreaker.recordSuccess(quotes, cacheKey);
  lastLiveCommodityFetchedAt.set(cacheKey, Date.now());
}

/**
 * Pre-warm the sector circuit-breaker cache from bootstrap hydration data.
 * Valuations are included in the sector summary payload; clients pick them up
 * on the next breaker refresh (5-min TTL) without a separate cache-bust.
 */
export function warmSectorCache(resp: GetSectorSummaryResponse): void {
  sectorBreaker.recordSuccess(resp);
}

export async function fetchCommodityQuotes(
  commodities: Array<{ symbol: string; name: string; display: string }>,
  options: { onBatch?: (results: MarketData[]) => void } = {},
): Promise<MarketFetchResult> {
  const symbols = commodities.map((c) => c.symbol);
  const meta = new Map(commodities.map((c) => [c.symbol, c]));
  const cacheKey = [...symbols].sort().join(',');

  let liveFetchedAt: number | undefined;
  const resp = await commodityBreaker.execute(async () => {
    const live = await client.listCommodityQuotes({ symbols });
    if (live.quotes.length > 0) {
      liveFetchedAt = Date.now();
      lastLiveCommodityFetchedAt.set(cacheKey, liveFetchedAt);
    }
    return live;
  }, emptyCommodityFallback, {
    cacheKey,
    shouldCache: (r: ListCommodityQuotesResponse) => r.quotes.length > 0,
  });

  const results: MarketData[] = resp.quotes.map((q) => {
    const m = meta.get(q.symbol);
    return {
      symbol: q.symbol,
      name: m?.name ?? q.name,
      display: m?.display ?? q.display ?? q.symbol,
      price: q.price,
      change: q.change,
      sparkline: q.sparkline?.length > 0 ? q.sparkline : undefined,
      sparklineIntervalSeconds: q.sparklineIntervalSeconds,
      sparklineStartAt: q.sparklineStartAt,
      priceSource: q.priceSource,
      priceBasis: q.priceBasis,
      priceAt: q.priceAt,
    };
  });

  if (results.length > 0) options.onBatch?.(results);
  const observedAt = results.length > 0
    ? (liveFetchedAt ?? lastLiveCommodityFetchedAt.get(cacheKey) ?? commodityBreaker.getCacheTimestamp(cacheKey) ?? undefined)
    : undefined;
  return { data: results, observedAt };
}

// Deliberately NOT the breaker's own cache: the premium and divergence responses have to
// stay in the same seed cohort (the panel compares their clocks for strict equality), which
// is why both routes are `no-store`. Retention is a different concern from caching — every
// sibling breaker in this file keeps a `lastSuccessful*` so one failed poll cannot blank a
// panel, and without it a single blip returns the empty fallback, overwrites good premiums,
// and hides the Physical tab until the next markets cycle (12 min, viewport-gated).
let lastSuccessfulPhysicalPremiums: GetPhysicalPremiumsResponse | null = null;

export async function fetchPhysicalPremiums(signal?: AbortSignal): Promise<GetPhysicalPremiumsResponse> {
  const timeoutSignal = createTimeoutSignal(15_000);
  const requestSignal = signal ? combineAbortSignals([signal, timeoutSignal]) : timeoutSignal;
  const response = await physicalPremiumBreaker.execute(async () => {
    return client.getPhysicalPremiums({ metals: [] }, { signal: requestSignal });
  }, emptyPhysicalPremiumFallback, {
    shouldCache: () => false,
    ignoreError: () => signal?.aborted === true,
  });
  if (response.premiums.length > 0) {
    lastSuccessfulPhysicalPremiums = response;
    return response;
  }
  return lastSuccessfulPhysicalPremiums ?? response;
}

export async function fetchPhysicalDivergence(signal?: AbortSignal): Promise<GetPhysicalDivergenceIndexResponse> {
  const timeoutSignal = createTimeoutSignal(15_000);
  const requestSignal = signal ? combineAbortSignals([signal, timeoutSignal]) : timeoutSignal;
  return client.getPhysicalDivergenceIndex({ metals: [] }, { signal: requestSignal });
}

// ========================================================================
// Sectors -- uses getSectorSummary (reads market:sectors:v2)
// ========================================================================

export async function fetchSectors(): Promise<GetSectorSummaryResponse> {
  return sectorBreaker.execute(async () => {
    return client.getSectorSummary({ period: '' });
  }, emptySectorFallback, {
    // Require sectors AND the valuations field to be present (not missing) so
    // pre-PR payloads that lack the valuations key are never cached/replayed
    // as stale data for the session. Empty object {} is OK (API may legitimately
    // return zero valuations after Yahoo failures) but the key must exist.
    shouldCache: (r: GetSectorSummaryResponse) => {
      if (r.sectors.length === 0) return false;
      const withValuations = r as GetSectorSummaryResponse & { valuations?: unknown };
      return Object.prototype.hasOwnProperty.call(withValuations, 'valuations');
    },
  });
}

// ========================================================================
// Crypto -- replaces fetchCrypto
// ========================================================================

let lastSuccessfulCrypto: CryptoData[] = [];
let lastSuccessfulCryptoUpdatedAt = 0;

export function getLastCryptoUpdatedAt(): number {
  return lastSuccessfulCryptoUpdatedAt;
}

export async function fetchCrypto(): Promise<CryptoData[]> {
  const hydrated = getHydratedData('cryptoQuotes') as ListCryptoQuotesResponse | undefined;
  if (hydrated?.quotes?.length) {
    const mapped = hydrated.quotes.map(toCryptoData).filter(c => c.price > 0);
    if (mapped.length > 0) {
      lastSuccessfulCrypto = mapped;
      lastSuccessfulCryptoUpdatedAt = Date.now();
      return mapped;
    }
  }

  const resp = await cryptoBreaker.execute(async () => {
    const live = await client.listCryptoQuotes({ ids: [] }); // empty = all defaults
    if (live.quotes.some(q => q.price > 0)) {
      lastSuccessfulCryptoUpdatedAt = Date.now();
    }
    return live;
  }, EMPTY_CRYPTO_FALLBACK);

  const results = resp.quotes
    .map(toCryptoData)
    .filter(c => c.price > 0);

  if (results.length > 0) {
    lastSuccessfulCrypto = results;
    if (lastSuccessfulCryptoUpdatedAt === 0) {
      const cachedTs = cryptoBreaker.getCacheTimestamp();
      if (cachedTs != null && cachedTs > 0) lastSuccessfulCryptoUpdatedAt = cachedTs;
    }
    return results;
  }

  return lastSuccessfulCrypto;
}

// ========================================================================
// Crypto Sectors
// ========================================================================

let lastSuccessfulSectors: CryptoSector[] = [];

export async function fetchCryptoSectors(): Promise<CryptoSector[]> {
  const hydrated = getHydratedData('cryptoSectors') as ListCryptoSectorsResponse | undefined;
  if (hydrated?.sectors?.length) {
    lastSuccessfulSectors = hydrated.sectors;
    return hydrated.sectors;
  }

  const resp = await cryptoSectorsBreaker.execute(async () => {
    return client.listCryptoSectors({});
  }, emptyCryptoSectorsFallback);

  if (resp.sectors.length > 0) {
    lastSuccessfulSectors = resp.sectors;
    return resp.sectors;
  }
  return lastSuccessfulSectors;
}

// ========================================================================
// Token Panels (DeFi, AI, Other)
// ========================================================================

function toTokenData(q: ProtoCryptoQuote): TokenData {
  // Bootstrap hydration delivers the raw seed shape ({change24h}) while the RPC
  // handler normalises to the proto field name ({change}).  Handle both.
  const raw = q as unknown as { change?: number; change24h?: number };
  return {
    name: q.name,
    symbol: q.symbol,
    price: q.price ?? 0,
    change24h: (raw.change ?? raw.change24h) ?? 0,
    change7d: q.change7d ?? 0,
  };
}

let lastSuccessfulDefi: TokenData[] = [];
let lastSuccessfulAi: TokenData[] = [];
let lastSuccessfulOther: TokenData[] = [];

export async function fetchDefiTokens(): Promise<TokenData[]> {
  const hydrated = getHydratedData('defiTokens') as ListDefiTokensResponse | undefined;
  if (hydrated?.tokens?.length) {
    const mapped = hydrated.tokens.map(toTokenData).filter(t => t.price > 0);
    if (mapped.length > 0) { lastSuccessfulDefi = mapped; return mapped; }
  }

  const resp = await defiBreaker.execute(async () => {
    return client.listDefiTokens({});
  }, emptyDefiTokensFallback);

  const results = resp.tokens.map(toTokenData).filter(t => t.price > 0);
  if (results.length > 0) { lastSuccessfulDefi = results; return results; }
  return lastSuccessfulDefi;
}

export async function fetchAiTokens(): Promise<TokenData[]> {
  const hydrated = getHydratedData('aiTokens') as ListAiTokensResponse | undefined;
  if (hydrated?.tokens?.length) {
    const mapped = hydrated.tokens.map(toTokenData).filter(t => t.price > 0);
    if (mapped.length > 0) { lastSuccessfulAi = mapped; return mapped; }
  }

  const resp = await aiBreaker.execute(async () => {
    return client.listAiTokens({});
  }, emptyAiTokensFallback);

  const results = resp.tokens.map(toTokenData).filter(t => t.price > 0);
  if (results.length > 0) { lastSuccessfulAi = results; return results; }
  return lastSuccessfulAi;
}

export async function fetchOtherTokens(): Promise<TokenData[]> {
  const hydrated = getHydratedData('otherTokens') as ListOtherTokensResponse | undefined;
  if (hydrated?.tokens?.length) {
    const mapped = hydrated.tokens.map(toTokenData).filter(t => t.price > 0);
    if (mapped.length > 0) { lastSuccessfulOther = mapped; return mapped; }
  }

  const resp = await otherBreaker.execute(async () => {
    return client.listOtherTokens({});
  }, emptyOtherTokensFallback);

  const results = resp.tokens.map(toTokenData).filter(t => t.price > 0);
  if (results.length > 0) { lastSuccessfulOther = results; return results; }
  return lastSuccessfulOther;
}
