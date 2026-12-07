/**
 * User-customizable market watchlist.
 *
 * Two layers:
 *  1. Catalog selection — user picks symbols from the built-in catalog (full replacement).
 *  2. Custom entries — freeform tickers typed manually (appended on top).
 *
 * When a catalog selection exists the defaults are replaced entirely.
 * Custom entries are always additive on top of whichever base list is active.
 */

import { MARKET_SYMBOLS, STOCK_CATALOG } from '@/config/markets';
import { safeStorageGet } from '@/utils/safe-storage';
import { MARKET_CATALOG_SELECTION_STORAGE_KEY, MARKET_DEVICE_WATCHLIST_KEY, MARKET_WATCHLIST_STORAGE_KEY } from '@/utils/sync-keys';

export { MARKET_CATALOG_SELECTION_STORAGE_KEY, MARKET_WATCHLIST_STORAGE_KEY };

export interface MarketWatchlistEntry {
  symbol: string;
  /** Friendly label shown in the UI (maps to MarketData.name). */
  name?: string;
  /** Optional short display code (maps to MarketData.display). Defaults to symbol. */
  display?: string;
}

/** Shape of an entry in the fixed default symbol universe (`shared/stocks.json`). */
export interface MarketSymbolMeta {
  symbol: string;
  name: string;
  display: string;
}

/**
 * Maximum number of CUSTOM tickers the user may track on top of the defaults.
 *
 * Single source of truth for the storage layer, the watchlist editor, and the
 * dashboard merge. #6305: the merge used to bound the default-plus-custom
 * array by this number instead, and since the default universe is already
 * larger than the cap, all but the first custom ticker were silently dropped.
 */
export const MARKET_WATCHLIST_MAX_ENTRIES = 50;

export const MARKET_WATCHLIST_EVENT = 'wm-market-watchlist-changed';

function safeParseJson<T>(raw: string | null): T | null {
  if (!raw) return null;
  try { return JSON.parse(raw) as T; } catch { return null; }
}

function normalizeSymbol(raw: string): string {
  // Allow common finnhub/yahoo formats: ^GSPC, BRK-B, GC=F, BTCUSD, etc.
  // Only trim whitespace and remove internal spaces.
  return raw.trim().replace(/\s+/g, '');
}

function normalizeName(raw: string | undefined): string | undefined {
  const v = (raw || '').trim();
  return v ? v : undefined;
}

function coerceEntry(v: unknown): MarketWatchlistEntry | null {
  if (typeof v === 'string') {
    const sym = normalizeSymbol(v);
    if (!sym) return null;
    return { symbol: sym };
  }
  if (v && typeof v === 'object') {
    const obj = v as { symbol?: unknown; name?: unknown; display?: unknown };
    if (typeof obj.symbol !== 'string' && typeof obj.symbol !== 'number') return null;
    const sym = normalizeSymbol(String(obj.symbol || ''));
    if (!sym) return null;
    const name = normalizeName(typeof obj.name === 'string' ? obj.name : undefined);
    const display = normalizeName(typeof obj.display === 'string' ? obj.display : undefined);
    return { symbol: sym, ...(name ? { name } : {}), ...(display ? { display } : {}) };
  }
  return null;
}

/**
 * Clean, de-dupe by symbol (order preserved) and bound a raw entry list.
 *
 * Shared by the storage setter and the watchlist editor so the cap and the
 * normalization rules cannot drift apart between the two.
 */
export function normalizeWatchlistEntries(
  entries: readonly MarketWatchlistEntry[] | null | undefined,
  max: number = MARKET_WATCHLIST_MAX_ENTRIES,
): MarketWatchlistEntry[] {
  const seen = new Set<string>();
  const out: MarketWatchlistEntry[] = [];

  for (const raw of entries || []) {
    if (out.length >= max) break;
    const symbol = normalizeSymbol(raw?.symbol || '');
    if (!symbol || seen.has(symbol)) continue;
    seen.add(symbol);

    const name = normalizeName(raw.name);
    const display = normalizeName(raw.display);
    out.push({ symbol, ...(name ? { name } : {}), ...(display ? { display } : {}) });
  }

  return out;
}

/**
 * Merge the user's custom tickers onto the fixed default universe.
 *
 * The bound applies to how many custom tickers are appended — never to the
 * merged length, which starts out above the cap (#6305). A custom entry that
 * duplicates a default is already tracked, so it is skipped without spending
 * cap budget.
 */
export function mergeWatchlistSymbols(
  defaults: readonly MarketSymbolMeta[],
  customEntries: readonly MarketWatchlistEntry[],
  maxCustom: number = MARKET_WATCHLIST_MAX_ENTRIES,
): MarketSymbolMeta[] {
  const merged = defaults.slice();
  if (customEntries.length === 0) return merged;

  const seen = new Set(merged.map((s) => s.symbol));
  let added = 0;
  for (const entry of customEntries) {
    if (added >= maxCustom) break;
    const symbol = entry?.symbol;
    if (!symbol || seen.has(symbol)) continue;
    seen.add(symbol);
    merged.push({ symbol, name: entry.name || symbol, display: entry.display || symbol });
    added += 1;
  }

  return merged;
}

export interface ResolvedMarketWatchlist {
  baseSymbols: MarketSymbolMeta[];
  customEntries: MarketWatchlistEntry[];
  symbols: MarketSymbolMeta[];
  usesCatalogSelection: boolean;
}

/** Resolve the catalog base and additive searchable entries in one pure path. */
export function resolveEffectiveMarketWatchlist(
  catalog: readonly MarketSymbolMeta[],
  defaults: readonly MarketSymbolMeta[],
  catalogSelection: readonly string[] | null | undefined,
  customEntries: readonly MarketWatchlistEntry[] | null | undefined,
  maxCustom: number = MARKET_WATCHLIST_MAX_ENTRIES,
): ResolvedMarketWatchlist {
  const catalogBySymbol = new Map(catalog.map((entry) => [entry.symbol, entry]));
  const selectedBase: MarketSymbolMeta[] = [];
  const seenSelection = new Set<string>();

  for (const raw of catalogSelection ?? []) {
    if (typeof raw !== 'string') continue;
    const symbol = normalizeSymbol(raw);
    if (!symbol || seenSelection.has(symbol)) continue;
    const entry = catalogBySymbol.get(symbol);
    if (!entry) continue;
    seenSelection.add(symbol);
    selectedBase.push(entry);
  }

  const usesCatalogSelection = selectedBase.length > 0;
  const baseSymbols = usesCatalogSelection ? selectedBase : defaults.slice();
  const normalizedCustom = normalizeWatchlistEntries(customEntries, maxCustom);
  return {
    baseSymbols,
    customEntries: normalizedCustom,
    symbols: mergeWatchlistSymbols(baseSymbols, normalizedCustom, maxCustom),
    usesCatalogSelection,
  };
}

export function getMarketWatchlistEntries(): MarketWatchlistEntry[] {
  return parseWatchlistEntries(safeStorageGet(MARKET_WATCHLIST_STORAGE_KEY));
}

function parseWatchlistEntries(value: string | null): MarketWatchlistEntry[] {
  const parsed = safeParseJson<unknown>(value);
  if (!Array.isArray(parsed)) return [];
  const entries: MarketWatchlistEntry[] = [];
  for (const item of parsed) {
    const entry = coerceEntry(item);
    if (entry) entries.push(entry);
  }
  return entries;
}

// ---- Catalog selection (visual picker) ----

export function getCatalogSelection(): string[] | null {
  return parseCatalogSelection(safeStorageGet(MARKET_CATALOG_SELECTION_STORAGE_KEY));
}

function parseCatalogSelection(value: string | null): string[] | null {
  const parsed = safeParseJson<unknown>(value);
  if (!Array.isArray(parsed)) return null;
  const symbols = new Set<string>();
  for (const raw of parsed) {
    if (typeof raw !== 'string') continue;
    const symbol = normalizeSymbol(raw);
    if (symbol) symbols.add(symbol);
  }
  return symbols.size > 0 ? [...symbols] : null;
}

export interface MarketWatchlistPreferences {
  catalogSelection: readonly string[] | null;
  entries: readonly MarketWatchlistEntry[];
}

/** A pre-account device watchlist is available only as an explicit editor draft. */
export function getDeviceWatchlistDraft(): MarketWatchlistPreferences | null {
  const raw = safeParseJson<{ catalog?: unknown; entries?: unknown }>(safeStorageGet(MARKET_DEVICE_WATCHLIST_KEY));
  const catalogSelection = parseCatalogSelection(typeof raw?.catalog === 'string' ? raw.catalog : null);
  const entries = parseWatchlistEntries(typeof raw?.entries === 'string' ? raw.entries : null);
  return catalogSelection || entries.length > 0 ? { catalogSelection, entries } : null;
}

// Match the supported ticker shapes and limit in convex/alertRules.ts.
const WATCHLIST_ALERT_TICKERS_MAX = 50;
const WATCHLIST_ALERT_TICKER_RE = /^[A-Z][A-Z0-9&-]{0,11}(\.[A-Z]{1,3})?$/;

export function normalizeWatchlistAlertTickers(input: readonly string[] | undefined): string[] {
  const tickers = new Set<string>();
  for (const raw of input ?? []) {
    if (typeof raw !== 'string') continue;
    const ticker = raw.trim().toUpperCase();
    if (!WATCHLIST_ALERT_TICKER_RE.test(ticker)) continue;
    tickers.add(ticker);
  }
  return [...tickers];
}

/** Whether two normalized ticker scopes hold the same tickers, in any order. */
export function sameWatchlistAlertTickers(a: readonly string[], b: readonly string[]): boolean {
  const set = new Set(b);
  return a.length === set.size && a.every((ticker) => set.has(ticker));
}

export function getWatchlistAlertScope(
  { catalogSelection, entries }: MarketWatchlistPreferences = {
    catalogSelection: getCatalogSelection(),
    entries: getMarketWatchlistEntries(),
  },
) {
  const { baseSymbols, customEntries } = resolveEffectiveMarketWatchlist(STOCK_CATALOG, MARKET_SYMBOLS, catalogSelection, entries);
  const customTickers = normalizeWatchlistAlertTickers(customEntries.map((entry) => entry.symbol));
  // Preserve custom tickers' priority at the alert scope limit.
  const eligible = normalizeWatchlistAlertTickers([
    ...customTickers,
    ...baseSymbols.map((entry) => entry.symbol),
  ]);
  return {
    customTickers,
    tickers: eligible.slice(0, WATCHLIST_ALERT_TICKERS_MAX),
    excludedTickers: eligible.slice(WATCHLIST_ALERT_TICKERS_MAX),
  };
}

/** Persist both preference layers coherently and emit exactly one change event. */
export function setMarketWatchlistPreferences(preferences: MarketWatchlistPreferences): void {
  const entries = normalizeWatchlistEntries(preferences.entries);
  const catalogSelection = Array.from(new Set(
    (preferences.catalogSelection ?? [])
      .filter((symbol): symbol is string => typeof symbol === 'string')
      .map(normalizeSymbol)
      .filter(Boolean),
  ));

  try {
    if (entries.length > 0) localStorage.setItem(MARKET_WATCHLIST_STORAGE_KEY, JSON.stringify(entries));
    else localStorage.removeItem(MARKET_WATCHLIST_STORAGE_KEY);

    if (catalogSelection.length > 0) {
      localStorage.setItem(MARKET_CATALOG_SELECTION_STORAGE_KEY, JSON.stringify(catalogSelection));
    } else {
      localStorage.removeItem(MARKET_CATALOG_SELECTION_STORAGE_KEY);
    }
  } catch {
    // Keep the in-memory event contract when storage is unavailable.
  }

  window.dispatchEvent(new CustomEvent(MARKET_WATCHLIST_EVENT, {
    detail: {
      entries,
      catalogSelection: catalogSelection.length > 0 ? catalogSelection : null,
    },
  }));
}

/** Clear both stored layers atomically; consumers observe one coherent reset. */
export function resetMarketWatchlistPreferences(): void {
  setMarketWatchlistPreferences({ catalogSelection: null, entries: [] });
}
