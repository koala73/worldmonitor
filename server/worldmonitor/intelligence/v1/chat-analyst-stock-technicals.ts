/**
 * Per-stock technical analysis and derived price-history indicators for WM Analyst
 * (#12097).
 *
 * Uses the same Yahoo daily candle source and `buildTechnicalSnapshot` engine
 * as the Stock Analysis panel (`analyze-stock.ts`), without triggering a second
 * nested LLM narrative call on the chat hot path. Pulls 2 years of daily bars
 * (cached in Redis for 15 minutes) so long-horizon indicators like 200-day EMA
 * and rolling z-scores of moving-average distance compute deterministically.
 */

import stockConfig from '../../../../shared/stocks.json';
import { cachedFetchJson } from '../../../_shared/redis';
import { sanitizeForPromptLine } from '../../../_shared/llm-sanitize.js';
import {
  buildTechnicalSnapshot,
  fetchYahooHistoryOutcome,
  type Candle,
} from '../../market/v1/analyze-stock';
import { sanitizeSymbol } from '../../market/v1/_shared';
import { DATASET_SECTION_PREFIX } from './chat-analyst-datasets';

export const MAX_STOCK_TECHNICAL_SYMBOLS = 6;
const HISTORY_CACHE_TTL_SECONDS = 900;
const SIX_MONTHS_MS = 183 * 86_400_000;
const MIN_INDICATOR_PERIOD = 2;
const MAX_MA_PERIOD = 300;
const MAX_Z_LOOKBACK = 252;
// yahooGate enforces a 600ms serial gap across Yahoo calls; 7.5s covers 6 cold
// misses (3.0s spacing) plus RTT and Redis overhead while staying well under
// the analyst route's streaming timeout.
const STOCK_TECHNICALS_BUDGET_MS = process.env.NODE_TEST_CONTEXT ? 300 : 7_500;

export interface StockHistoryResult {
  candles: Candle[];
  currency: string;
}

export type StockHistoryFetcher = (symbol: string) => Promise<StockHistoryResult | null>;

export type ZScoreSeries = 'ma_distance' | 'price' | 'returns' | 'unsupported';

export interface DerivedMetricSpec {
  maType: 'ema' | 'sma' | null;
  maPeriod: number | null;
  zLookback: number | null;
  zSeries?: ZScoreSeries | null;
  unsupportedSeries?: string | null;
}

export interface MaDistanceMetrics {
  maValue: number;
  distancePct: number;
  zScore: number | null;
  zMeanPct: number | null;
  zStdPct: number | null;
  zLookback: number | null;
  neededBarsForZ: number | null;
}

export interface LoadStockTechnicalsInput {
  currentTurn: string;
  prevAssistantTurn?: string;
  prevUserTurn?: string;
  priorUserTurns?: readonly string[];
  nowMs?: number;
  signal?: AbortSignal;
  fetchHistory?: StockHistoryFetcher;
}

export interface AnalystStockTechnicalsResult {
  /** True when at least one ticker's daily history loaded and produced indicators. */
  loaded: boolean;
  /** Resolved symbols attempted, in prompt order. */
  symbols: string[];
  /** Full section text headed by `World Monitor Data: Stock Technicals`. */
  text: string;
}

// ── Intent detection ─────────────────────────────────────────────────────────

const STRONG_TECHNICAL_RE = new RegExp([
  String.raw`\b(?:rsi|macd|ema|sma|vwap|atr|adx|bollinger|stochastic|ichimoku|fibonacci|sharpe|sortino)\b`,
  String.raw`\b(?:average\s+true\s+range|moving\s+averages?|z[\s-]?scores?|overbought|oversold|golden\s+cross|death\s+cross)\b`,
  String.raw`\b(?:ma|ema|sma)\s*\(?\s*(?:5|10|20|50|60|100|200)\s*\)?\b`,
  String.raw`\b\d{1,3}\s*[-]?\s*(?:d|day)\s+(?:ema|sma|ma|moving\s+average)\b`,
  String.raw`\b(?:support\s*(?:and|\/|&)\s*resistance|support\s+levels?|resistance\s+levels?)\b`,
  String.raw`\b(?:technicals?|technical\s+(?:analysis|setup|indicators?|rating|picture|levels?)|stock\s+analysis|signal\s+score|max\s+drawdown|realized\s+volatility|volume\s+ratio|bias\s+ma)\b`,
].join('|'), 'i');

const CONTEXTUAL_TECHNICAL_RE = /\b(?:support|resistance|trend|momentum|volatility|drawdown|pullback|breakout|beta)\b/i;
const EQUITY_CUE_RE = /\$[A-Z]{1,5}\b|\b(?:stocks?|equit(?:y|ies)|tickers?|shares?)\b/i;

const TICKER_FOLLOWUP_FILLER = new Set([
  'what', 'about', 'how', 'and', 'or', 'for', 'of', 'the', 'now', 'check', 'compare', 'vs', 'versus',
  'also', 'too', 'same', 'do', 'does', 'is', 'are', 'with', 'on', 'in', 'to', 'a', 'an', 'give', 'me',
  'show', 'their', 'its', 'them', 'those', 'these', 'please', 's',
]);

export function asksForStockTechnicals(query: string): boolean {
  if (!query || typeof query !== 'string') return false;
  if (STRONG_TECHNICAL_RE.test(query)) return true;
  if (!CONTEXTUAL_TECHNICAL_RE.test(query)) return false;
  return EQUITY_CUE_RE.test(query) || extractSymbolsFromText(query, true).length > 0;
}

function isTickerOnlyFollowUp(currentTurn: string, symbols: readonly string[]): boolean {
  if (symbols.length === 0 || currentTurn.length > 90) return false;
  const symbolTokens = new Set(symbols.flatMap((s) => s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)));
  const companyTokens = new Set(
    KNOWN_COMPANY_ENTRIES
      .filter((entry) => symbols.includes(entry.symbol))
      .flatMap((entry) => entry.lowerName.split(/[^a-z0-9]+/).filter(Boolean)),
  );
  const words = currentTurn.toLowerCase().replace(/['’]s\b/g, '').split(/[^a-z0-9]+/).filter(Boolean);
  return words.length > 0 && words.every((w) => TICKER_FOLLOWUP_FILLER.has(w) || symbolTokens.has(w) || companyTokens.has(w));
}

// ── Ticker extraction ────────────────────────────────────────────────────────

const VALID_SYMBOL_RE = /^[A-Z0-9^][A-Z0-9.&-]{0,19}$/;

// Common non-ticker uppercase tokens, macro/geo acronyms, indicator labels,
// and analyst brief headings that must never be mistaken for equity tickers.
const NON_TICKER_TOKENS = new Set([
  // Common English uppercase words / brief headings
  'A', 'I', 'AM', 'AN', 'AS', 'AT', 'BE', 'BY', 'DO', 'GO', 'HE', 'IF', 'IN', 'IS', 'IT', 'ME', 'MY',
  'NO', 'OF', 'OK', 'ON', 'OR', 'SO', 'TO', 'UP', 'US', 'VS', 'WE',
  'ALL', 'AND', 'ANY', 'ARE', 'BUY', 'CAN', 'DAY', 'END', 'FOR', 'GET', 'HAS', 'HER', 'HIM', 'HIS',
  'HOW', 'ITS', 'LET', 'LOW', 'MAY', 'NEW', 'NOT', 'NOW', 'OFF', 'OLD', 'ONE', 'OUR', 'OUT', 'OWN',
  'PER', 'PUT', 'RAN', 'RUN', 'SAW', 'SAY', 'SEE', 'SET', 'SHE', 'THE', 'TOO', 'TOP', 'TRY', 'TWO',
  'USE', 'WAS', 'WAY', 'WHO', 'WHY', 'WIN', 'YES', 'YET', 'YOU',
  'BACK', 'BEAR', 'BOTH', 'BULL', 'CALL', 'DATA', 'DAYS', 'DOWN', 'EACH', 'FROM', 'GIVE', 'HAVE',
  'HERE', 'HIGH', 'HOLD', 'INTO', 'JUST', 'LAST', 'LINE', 'LIST', 'LONG', 'LOOK', 'MAKE', 'MEAN',
  'MORE', 'MOST', 'MOVE', 'MUCH', 'NAME', 'NEAR', 'NEED', 'NEXT', 'NONE', 'ONLY', 'OPEN', 'OVER',
  'PAST', 'PICK', 'RATE', 'RISK', 'SAME', 'SELL', 'SHOW', 'SOME', 'STOP', 'TAKE', 'TELL', 'THAN',
  'THAT', 'THEM', 'THEN', 'THEY', 'THIS', 'TIME', 'TURN', 'VERY', 'WAIT', 'WANT', 'WEEK', 'WELL',
  'WHAT', 'WHEN', 'WILL', 'WITH', 'WORD', 'WORK', 'YEAR', 'ZERO',
  'PRICE', 'SCORE', 'SHARE', 'SHORT', 'STOCK', 'TABLE', 'TODAY', 'TREND', 'WATCH', 'WHERE', 'WHICH',
  'SIGNAL', 'THESIS', 'SITUATION', 'ANALYSIS', 'TICKER', 'TICKERS',
  // Technical / financial / time / unit acronyms
  'RSI', 'MACD', 'EMA', 'SMA', 'VWAP', 'ATR', 'ADX', 'DIF', 'DEA', 'BAR', 'STD', 'AVG', 'MIN', 'MAX',
  'PCT', 'BPS', 'VOL', 'ROC', 'EOD', 'OTC', 'IPO', 'ETF', 'ETP', 'ADR', 'GDR', 'REIT', 'SPAC', 'NAV',
  'EPS', 'PE', 'PB', 'PS', 'PEG', 'ROE', 'ROA', 'ROI', 'FCF', 'EBITDA', 'EBIT', 'CAPEX', 'OPEX', 'ARR',
  'YOY', 'QOQ', 'MOM', 'WOW', 'YTD', 'MTD', 'QTD', 'TTM', 'LTM', 'NTM', 'FY', 'Q1', 'Q2', 'Q3', 'Q4',
  'USD', 'EUR', 'GBP', 'JPY', 'CNY', 'RMB', 'HKD', 'CAD', 'AUD', 'NZD', 'CHF', 'INR', 'KRW', 'SAR', 'AED', 'FX',
  'UTC', 'GMT', 'EST', 'EDT', 'CST', 'CDT', 'PST', 'PDT', 'CET', 'CEST', 'ET', 'PT', 'CT',
  'MWH', 'KWH', 'GWH', 'TWH', 'MW', 'GW', 'BBL', 'KBD', 'MBBL', 'MMBTU', 'LNG', 'LPG', 'WTI', 'TTF', 'SPR',
  // Geopolitics / orgs / agencies / regions / tech
  'UK', 'EU', 'UN', 'USA', 'UAE', 'GCC', 'MENA', 'APAC', 'EMEA', 'LATAM', 'BRICS', 'G7', 'G20', 'OECD',
  'NATO', 'OPEC', 'OFAC', 'SEMA', 'SEC', 'FED', 'FOMC', 'ECB', 'BOJ', 'BOE', 'PBOC', 'IMF', 'BIS', 'IEA',
  'WTO', 'WHO', 'UNHCR', 'GDP', 'CPI', 'PPI', 'PCE', 'PMI', 'NFP', 'CII', 'IIF', 'FDI', 'SOE', 'SWF',
  'IAEA', 'UNRWA', 'ICC', 'ICJ', 'ISIS', 'ISIL', 'DPRK', 'PRC', 'CCP', 'ASEAN', 'AUKUS', 'SWIFT',
  'FSB', 'GRU', 'PMF', 'SDF', 'PKK', 'SOFR', 'LIBOR',
  'DOD', 'CIA', 'NSA', 'FBI', 'DHS', 'CISA', 'DOJ', 'FTC', 'EPA', 'FDA', 'FAA', 'TSA', 'FCC',
  'IDF', 'IRGC', 'PLA', 'RSF', 'SAF', 'MOD', 'MOFA', 'OSINT', 'SIGINT', 'GEOINT', 'HUMINT', 'DDOS',
  'AI', 'ML', 'API', 'MCP', 'LLM', 'PRO', 'WM', 'CEO', 'CFO', 'COO', 'CTO', 'CIO', 'CISO', 'VP', 'EVP',
  'PR', 'HR', 'IT', 'IP', 'TV', 'EV', 'NA', 'TBD', 'WIP', 'FAQ', 'URL', 'PDF', 'CSV', 'JSON', 'SSE',
  'NYSE', 'NASDAQ', 'AMEX', 'LSE', 'TSX', 'HKEX', 'TSE', 'TYO', 'ETR', 'XETRA', 'SWX', 'SIX', 'KRX', 'NSE', 'BSE', 'ASX',
  'SAAS', 'PAAS', 'IAAS', 'XDR', 'EDR', 'MDR', 'SIEM', 'SOAR', 'IAM', 'PAM', 'ZTNA', 'SASE', 'CNAPP', 'SOC', 'NOC',
  'MA5', 'MA10', 'MA20', 'MA50', 'MA60', 'MA100', 'MA200', 'EMA20', 'EMA50', 'EMA100', 'EMA200', 'SMA20', 'SMA50', 'SMA100', 'SMA200',
  'RSI6', 'RSI12', 'RSI14', 'RSI24',
]);

// Known company names from shared/stocks.json (excludes short/ambiguous labels).
interface CompanyEntry {
  symbol: string;
  lowerName: string;
  pattern: RegExp;
}

const AMBIGUOUS_STOCK_NAMES = new Set(['dax', 'cac', 'aex', 'ibex', 'sabic', 'shell', 'visa', 'meta']);

const EXCHANGE_TO_YAHOO_SUFFIX: ReadonlyMap<string, string> = new Map([
  ['LSE', '.L'],
  ['TSX', '.TO'],
  ['HKEX', '.HK'],
  ['TSE', '.T'],
  ['TYO', '.T'],
  ['EPA', '.PA'],
  ['ETR', '.DE'],
  ['XETRA', '.DE'],
  ['SWX', '.SW'],
  ['SIX', '.SW'],
  ['BIT', '.MI'],
  ['KRX', '.KS'],
  ['NSE', '.NS'],
  ['BSE', '.BO'],
  ['ASX', '.AX'],
  ['TADAWUL', '.SR'],
]);

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const KNOWN_COMPANY_ENTRIES: readonly CompanyEntry[] = [
  ...stockConfig.symbols,
  ...stockConfig.auxiliarySymbols,
]
  .filter((entry) => {
    const name = entry.name.trim();
    if (name.length < 4 || AMBIGUOUS_STOCK_NAMES.has(name.toLowerCase())) return false;
    // Skip pure index names unless explicitly named as a stock/index company
    return !entry.symbol.startsWith('^') || entry.symbol === '^GSPC' || entry.symbol === '^IXIC' || entry.symbol === '^DJI';
  })
  .map((entry) => ({
    symbol: entry.symbol,
    lowerName: entry.name.trim().toLowerCase(),
    pattern: new RegExp(`\\b${escapeRegExp(entry.name.trim())}\\b`, 'i'),
  }))
  .sort((a, b) => b.lowerName.length - a.lowerName.length);

const EXCHANGE_PREFIX_SOURCE = '(?:NYSE(?:\\s+ARCA|\\s+AMERICAN)?|NASDAQ|AMEX|LSE|TSX|HKEX|TSE|TYO|EPA|ETR|XETRA|SWX|SIX|BIT|KRX|NSE|BSE|ASX|TADAWUL)';
const PAREN_TICKER_SOURCE = `\\((?:(${EXCHANGE_PREFIX_SOURCE})\\s*:\\s*)?\\$?([A-Z0-9][A-Z0-9&]{0,11}(?:[.-][A-Z0-9]{1,4})?)\\)`;
const PAREN_TICKER_RE = new RegExp(PAREN_TICKER_SOURCE, 'g');
const LEADING_PAREN_TICKER_RE = new RegExp(`^\\s*${PAREN_TICKER_SOURCE}`);
const DOLLAR_TICKER_RE = /\$([A-Z][A-Z0-9&]{0,11}(?:[.-][A-Z0-9]{1,4})?|\d{1,6}\.(?:NS|SS|SZ|HK|SR|T|TO|SW|MI|KS|AE|L|DE|PA|AS|AX|BO))(?:'s|’s)?\b/g;
const SUFFIXED_TICKER_RE = /(?<![A-Z0-9&])([A-Z0-9][A-Z0-9&]{0,11}\.(?:NS|SS|SZ|HK|SR|T|TO|SW|MI|KS|AE|L|DE|PA|AS|AX|BO))\b/g;
const STANDALONE_TICKER_RE = /(?<![.\w$&])([A-Z]{2,5}(?:-[A-Z])?)(?:'s|’s)?(?![.\w&])/g;

const PROSE_SINGLE_LETTER_PREDECESSORS = new Set([
  'option', 'part', 'section', 'item', 'category', 'grade', 'class', 'series', 'tier', 'group',
  'point', 'step', 'phase', 'stage', 'case', 'type', 'appendix', 'exhibit', 'table', 'figure',
  'annex', 'schedule', 'column', 'row', 'list', 'vitamin', 'hepatitis', 'plan', 'model', 'track',
  'zone', 'sector', 'block', 'level', 'line', 'rating', 'class', 'tranche', 'scenario',
]);

function isSingleLetterCompanyTicker(text: string, matchIndex: number, rawTicker: string): boolean {
  if (rawTicker.length !== 1 || rawTicker === 'A' || rawTicker === 'I') return false;
  const before = text.slice(Math.max(0, matchIndex - 48), matchIndex);
  const prevWord = /\b([A-Z][A-Za-z0-9&.'-]{1,})\s+$/.exec(before)?.[1];
  if (!prevWord) return false;
  return !PROSE_SINGLE_LETTER_PREDECESSORS.has(prevWord.toLowerCase());
}

const ALL_CAPS_PROSE_WORDS = new Set(['WHAT', 'WHY', 'HOW', 'WHERE', 'WHEN', 'WHO', 'WHICH', 'THE', 'IS', 'ARE', 'WAS', 'WERE', 'IN', 'OF', 'FOR', 'ABOUT']);

function isAllCapsProse(text: string): boolean {
  if (/\p{Ll}/u.test(text)) return false;
  const words = text.split(/[^A-Z0-9]+/).filter(Boolean);
  return words.length >= 4 && words.some((w) => ALL_CAPS_PROSE_WORDS.has(w));
}

function applyExchangeSuffix(exchange: string | undefined, rawTicker: string): string {
  const sym = sanitizeSymbol(rawTicker);
  if (!exchange || !sym || sym.includes('.')) return sym;
  const suffix = EXCHANGE_TO_YAHOO_SUFFIX.get(exchange.trim().toUpperCase());
  return suffix ? `${sym}${suffix}` : sym;
}

function normalizeCandidate(raw: string, opts: { allowSingleLetter: boolean; explicit: boolean }): string | null {
  const sym = sanitizeSymbol(raw);
  if (!sym || !VALID_SYMBOL_RE.test(sym)) return null;
  if (/^\d+(?:\.\d+)?$/.test(sym)) return null;
  if (!opts.allowSingleLetter && sym.length < 2) return null;
  if (!opts.explicit && NON_TICKER_TOKENS.has(sym)) return null;
  return sym;
}

function extractSymbolsFromText(text: string, allowStandaloneUppercase: boolean): string[] {
  if (!text) return [];
  const found: string[] = [];
  const add = (sym: string | null) => {
    if (sym && !found.includes(sym)) found.push(sym);
  };

  for (const m of text.matchAll(DOLLAR_TICKER_RE)) {
    add(normalizeCandidate(m[1]!, { allowSingleLetter: true, explicit: true }));
  }
  for (const m of text.matchAll(PAREN_TICKER_RE)) {
    const exchange = m[1];
    const rawTicker = m[2]!;
    const hasExchangePrefix = Boolean(exchange);
    const singleLetterCompany = !hasExchangePrefix && isSingleLetterCompanyTicker(text, m.index ?? 0, rawTicker);
    const qualified = applyExchangeSuffix(exchange, rawTicker);
    add(normalizeCandidate(qualified, {
      allowSingleLetter: hasExchangePrefix || singleLetterCompany,
      explicit: hasExchangePrefix || singleLetterCompany,
    }));
  }
  for (const m of text.matchAll(SUFFIXED_TICKER_RE)) {
    add(normalizeCandidate(m[1]!, { allowSingleLetter: false, explicit: false }));
  }
  if (allowStandaloneUppercase && !isAllCapsProse(text)) {
    const withoutParens = text.replace(PAREN_TICKER_RE, ' ');
    for (const m of withoutParens.matchAll(STANDALONE_TICKER_RE)) {
      add(normalizeCandidate(m[1]!, { allowSingleLetter: false, explicit: false }));
    }
  }
  for (const entry of KNOWN_COMPANY_ENTRIES) {
    const match = entry.pattern.exec(text);
    if (!match) continue;
    // If the text already gave an explicit ticker right after the company name
    // (e.g. "Alibaba (NYSE: BABA)"), keep that explicit listing instead of
    // also adding the catalog default ("9988.HK").
    const afterMatch = text.slice(match.index + match[0].length);
    if (LEADING_PAREN_TICKER_RE.test(afterMatch)) continue;
    add(entry.symbol);
  }
  return found;
}

function resolveAllStockSymbols(
  query: string,
  prevAssistantTurn?: string,
  prevUserTurn?: string,
): string[] {
  const fromCurrent = extractSymbolsFromText(query, true);
  if (fromCurrent.length > 0) return fromCurrent;

  if (prevAssistantTurn) {
    const fromAssistant = extractSymbolsFromText(prevAssistantTurn, false);
    if (fromAssistant.length > 0) return fromAssistant;
  }

  if (prevUserTurn) {
    const fromPrevUser = extractSymbolsFromText(prevUserTurn, true);
    if (fromPrevUser.length > 0) return fromPrevUser;
  }

  return [];
}

/**
 * Resolve target tickers for a stock-technical question, ordered by precedence:
 * current user turn → previous assistant turn (parenthesized/$ tickers and
 * known companies only, never prose headings) → previous user turn.
 */
export function extractStockSymbols(
  query: string,
  prevAssistantTurn?: string,
  prevUserTurn?: string,
): string[] {
  return resolveAllStockSymbols(query, prevAssistantTurn, prevUserTurn).slice(0, MAX_STOCK_TECHNICAL_SYMBOLS);
}

// ── Derived indicator parsing & math ─────────────────────────────────────────

const MA_BEFORE_TYPE_RE = /\b(\d{1,4})\s*[-]?\s*(?:d|day)\s+(ema|sma|ma|exponential\s+moving\s+average|simple\s+moving\s+average|moving\s+average)\b/i;
const MA_AFTER_TYPE_RE = /\b(ema|sma|ma)\s*\(?\s*(\d{1,4})\s*\)?\b/i;
const Z_SCORE_CUE_RE = /\bz[\s-]?scores?\b/i;
const Z_RETURNS_CUE_RE = /\b(?:daily\s+|log\s+)?returns?\b/i;
const Z_PRICE_CUE_RE = /\b(?:closing\s+prices?|close\s+prices?|prices?)\b/i;
const Z_UNSUPPORTED_SERIES_RE = /\bz[\s-]?scores?\s+of\s+(?:(?:its|their|the|a|an)\s+)?([a-z][a-z0-9\s/-]{1,32}?)(?:\s+(?:with|over|for|using|on|in|instead)\b|[?.!,;]|$)/i;
const Z_SUPPORTED_SERIES_HEAD_RE = /^(?:(?:percentage|pct|%)\s+)?(?:distance|deviation)\b|^(?:closing\s+|close\s+)?prices?\b|^(?:daily\s+|log\s+)?returns?\b|^that\s+(?:distance|deviation)\b/i;
const Z_LOOKBACK_RES: readonly RegExp[] = [
  /\b(?:z[\s-]?score\s+)?(?:lookback|window)\s+(?:of\s+)?(\d{1,4})\s*(?:trading\s+)?(?:d|days?)?\b/i,
  /\b(\d{1,4})\s*[-]?\s*(?:d|day)\s+(?:rolling\s+)?(?:lookback|window|z[\s-]?score)\b/i,
  /\bz[\s-]?score\s+(?:over|for|of|using)\s+(?:a\s+)?(\d{1,4})\s*[-]?\s*(?:trading\s+)?(?:d|days?)\b/i,
  /\bz[\s-]?score\s*\(\s*(\d{1,4})\s*d?\s*\)/i,
];

function parsePositiveInt(raw: string): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 ? n : null;
}

export function parseDerivedMetricSpec(query: string): DerivedMetricSpec | null {
  if (!query) return null;
  let maType: 'ema' | 'sma' | null = null;
  let maPeriod: number | null = null;

  const before = MA_BEFORE_TYPE_RE.exec(query);
  if (before) {
    maPeriod = parsePositiveInt(before[1]!);
    const kind = before[2]!.toLowerCase();
    maType = kind === 'ema' || kind.startsWith('exponential') ? 'ema' : 'sma';
  } else {
    const after = MA_AFTER_TYPE_RE.exec(query);
    if (after) {
      maType = after[1]!.toLowerCase() === 'ema' ? 'ema' : 'sma';
      maPeriod = parsePositiveInt(after[2]!);
    }
  }

  const asksZ = Z_SCORE_CUE_RE.test(query);
  let zLookback: number | null = null;
  if (asksZ) {
    for (const re of Z_LOOKBACK_RES) {
      const m = re.exec(query);
      if (m) {
        zLookback = parsePositiveInt(m[1]!);
        break;
      }
    }
    if (zLookback === null) zLookback = 21;
  }

  if (maType === null && zLookback === null) return null;

  let zSeries: ZScoreSeries | null = null;
  let unsupportedSeries: string | null = null;
  if (zLookback !== null) {
    if (maType && maPeriod !== null) {
      zSeries = 'ma_distance';
    } else if (Z_RETURNS_CUE_RE.test(query)) {
      zSeries = 'returns';
    } else {
      const seriesMatch = Z_UNSUPPORTED_SERIES_RE.exec(query)?.[1]?.trim();
      // Ignore ticker/company target phrases like "z-score of AAPL" or "z-score of their..."
      const looksLikeSymbolTarget = !seriesMatch || /^[A-Z0-9^][A-Z0-9.&-]{0,12}$/.test(seriesMatch);
      if (seriesMatch && !looksLikeSymbolTarget && !Z_SUPPORTED_SERIES_HEAD_RE.test(seriesMatch)) {
        zSeries = 'unsupported';
        unsupportedSeries = sanitizeForPromptLine(seriesMatch).slice(0, 32);
      } else if (Z_PRICE_CUE_RE.test(query)) {
        zSeries = 'price';
      } else {
        zSeries = 'price';
      }
    }
  }

  return {
    maType,
    maPeriod,
    zLookback,
    ...(zSeries ? { zSeries } : {}),
    ...(unsupportedSeries ? { unsupportedSeries } : {}),
  };
}

function smaSeededEmaSeries(closes: readonly number[], period: number): number[] {
  const out = new Array<number>(closes.length).fill(Number.NaN);
  if (period < 1 || closes.length < period) return out;
  let sum = 0;
  for (let i = 0; i < period; i += 1) sum += closes[i]!;
  let ema = sum / period;
  out[period - 1] = ema;
  const k = 2 / (period + 1);
  for (let i = period; i < closes.length; i += 1) {
    ema = closes[i]! * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}

function simpleMaSeries(closes: readonly number[], period: number): number[] {
  const out = new Array<number>(closes.length).fill(Number.NaN);
  if (period < 1 || closes.length < period) return out;
  let rolling = 0;
  for (let i = 0; i < closes.length; i += 1) {
    rolling += closes[i]!;
    if (i >= period) rolling -= closes[i - period]!;
    if (i >= period - 1) out[i] = rolling / period;
  }
  return out;
}

function sampleMeanAndStd(values: readonly number[]): { mean: number; std: number } | null {
  if (values.length < 2) return null;
  const mean = values.reduce((acc, v) => acc + v, 0) / values.length;
  const variance = values.reduce((acc, v) => acc + (v - mean) ** 2, 0) / (values.length - 1);
  return { mean, std: Math.sqrt(variance) };
}

/**
 * Compute EMA(P) or SMA(P), latest percentage distance `((close - MA) / MA) * 100`,
 * and optional rolling sample z-score of that percentage distance over `zLookback`
 * trading days.
 */
export function computeMaDistanceMetrics(
  closes: readonly number[],
  maType: 'ema' | 'sma',
  maPeriod: number,
  zLookback: number | null,
): MaDistanceMetrics | null {
  if (maPeriod < 2 || closes.length < maPeriod) return null;
  const ma = maType === 'ema' ? smaSeededEmaSeries(closes, maPeriod) : simpleMaSeries(closes, maPeriod);
  const latestClose = closes[closes.length - 1]!;
  const latestMa = ma[ma.length - 1]!;
  if (!Number.isFinite(latestMa) || latestMa <= 0) return null;

  const distancePct = ((latestClose - latestMa) / latestMa) * 100;
  if (zLookback === null) {
    return {
      maValue: latestMa,
      distancePct,
      zScore: null,
      zMeanPct: null,
      zStdPct: null,
      zLookback: null,
      neededBarsForZ: null,
    };
  }

  const neededBarsForZ = maPeriod + zLookback - 1;
  if (closes.length < neededBarsForZ) {
    return {
      maValue: latestMa,
      distancePct,
      zScore: null,
      zMeanPct: null,
      zStdPct: null,
      zLookback,
      neededBarsForZ,
    };
  }

  const windowStart = closes.length - zLookback;
  const distances: number[] = [];
  for (let i = windowStart; i < closes.length; i += 1) {
    const m = ma[i]!;
    if (!Number.isFinite(m) || m <= 0) {
      return {
        maValue: latestMa,
        distancePct,
        zScore: null,
        zMeanPct: null,
        zStdPct: null,
        zLookback,
        neededBarsForZ,
      };
    }
    distances.push(((closes[i]! - m) / m) * 100);
  }
  const stats = sampleMeanAndStd(distances);
  const zScore = stats && stats.std > 0 ? (distancePct - stats.mean) / stats.std : null;
  return {
    maValue: latestMa,
    distancePct,
    zScore,
    zMeanPct: stats?.mean ?? null,
    zStdPct: stats?.std ?? null,
    zLookback,
    neededBarsForZ,
  };
}

// ── History fetch (cached in Redis) ──────────────────────────────────────────

class StockHistoryFetchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StockHistoryFetchError';
  }
}

// Shared cache loader runs under Yahoo's service-owned UPSTREAM_TIMEOUT_MS,
// NEVER a single caller's AbortSignal: cancelling or timing out one chat must
// not fail coalesced followers or write a 30s negative sentinel for other users.
async function fetchCachedDailyHistory(symbol: string): Promise<StockHistoryResult | null> {
  return cachedFetchJson<StockHistoryResult>(
    `market:stock-candles:v1:${symbol}:2y`,
    HISTORY_CACHE_TTL_SECONDS,
    async () => {
      const outcome = await fetchYahooHistoryOutcome(symbol, '2y');
      if (outcome.status === 'request-failed') {
        throw new StockHistoryFetchError(`Yahoo 2y history failed for ${symbol}`);
      }
      return outcome.status === 'success' ? outcome.history : null;
    },
  );
}

// ── Formatting ───────────────────────────────────────────────────────────────

// Subunit currencies Yahoo returns for London (GBp/GBX), Johannesburg (ZAc),
// and Tel Aviv (ILA). Checked case-sensitively before uppercasing so 11,500p
// is never rendered as £11,500.00.
const SUBUNIT_CURRENCIES = new Set(['GBp', 'GBX', 'ZAc', 'ILA']);

const CURRENCY_SIGNS: ReadonlyMap<string, string> = new Map([
  ['USD', '$'],
  ['EUR', '€'],
  ['GBP', '£'],
  ['JPY', '¥'],
  ['CNY', 'CN¥'],
  ['HKD', 'HK$'],
  ['CAD', 'C$'],
  ['INR', '₹'],
  ['KRW', '₩'],
  ['CHF', 'CHF '],
  ['SAR', 'SAR '],
  ['AED', 'AED '],
]);

function currencySign(rawCurrency: string): string {
  const trimmed = sanitizeForPromptLine(rawCurrency || 'USD').trim();
  if (SUBUNIT_CURRENCIES.has(trimmed)) return `${trimmed} `;
  const code = trimmed.toUpperCase();
  const mapped = CURRENCY_SIGNS.get(code);
  if (mapped !== undefined) return mapped;
  return /^[A-Z]{3}$/.test(code) ? `${code} ` : '$';
}

function fmtSigned(n: number, digits = 2, suffix = ''): string {
  return `${n >= 0 ? '+' : ''}${n.toFixed(digits)}${suffix}`;
}

function fmtPrice(sign: string, value: number): string {
  return `${sign}${value.toFixed(2)}`;
}

function utcDate(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return 'date unknown';
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? 'date unknown' : d.toISOString().slice(0, 10);
}

function utcMinute(ms: number): string {
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? 'time unknown' : `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function formatSymbolTechnicals(
  symbol: string,
  history: StockHistoryResult,
  derived: DerivedMetricSpec | null,
): string {
  const candles = history.candles;
  const latestTs = candles[candles.length - 1]?.timestamp ?? 0;
  const sixMonthSlice = candles.filter((c) => c.timestamp >= latestTs - SIX_MONTHS_MS);
  const panelCandles = sixMonthSlice.length >= 30 ? sixMonthSlice : candles;
  const tech = buildTechnicalSnapshot(panelCandles);
  const sign = currencySign(history.currency);
  const closes = candles.map((c) => c.close);

  const ma60Label = panelCandles.length >= 60
    ? `MA60 ${fmtPrice(sign, tech.ma60)}`
    : 'MA60 unavailable (<60 daily bars)';
  const parts: string[] = [
    `${symbol} (${fmtPrice(sign, tech.currentPrice)}, ${fmtSigned(tech.changePercent, 2, '%')}, latest close ${utcDate(latestTs)}, ${candles.length} daily bars): Rating ${tech.signal} (score ${tech.signalScore}/100)`,
    `Trend ${tech.trendStatus} (MA5 ${fmtPrice(sign, tech.ma5)}, MA10 ${fmtPrice(sign, tech.ma10)}, MA20 ${fmtPrice(sign, tech.ma20)}, ${ma60Label}; bias vs MA5 ${fmtSigned(tech.biasMa5, 2, '%')}, MA20 ${fmtSigned(tech.biasMa20, 2, '%')})`,
  ];

  // Always include 200d EMA / SMA when 200+ bars exist.
  const ema200 = computeMaDistanceMetrics(closes, 'ema', 200, null);
  const sma200 = computeMaDistanceMetrics(closes, 'sma', 200, null);
  if (ema200 && sma200) {
    parts.push(
      `Long MAs: EMA200 ${fmtPrice(sign, ema200.maValue)} (${fmtSigned(ema200.distancePct, 2, '%')}), SMA200 ${fmtPrice(sign, sma200.maValue)} (${fmtSigned(sma200.distancePct, 2, '%')})`,
    );
  }

  if (derived) {
    const maOutOfRange = derived.maPeriod !== null
      && (derived.maPeriod < MIN_INDICATOR_PERIOD || derived.maPeriod > MAX_MA_PERIOD);
    const zOutOfRange = derived.zLookback !== null
      && (derived.zLookback < MIN_INDICATOR_PERIOD || derived.zLookback > MAX_Z_LOOKBACK);

    if (derived.maType && derived.maPeriod !== null) {
      const label = `${derived.maPeriod}d ${derived.maType.toUpperCase()}`;
      if (maOutOfRange) {
        parts.push(`Requested ${label}: unavailable (supported period range is ${MIN_INDICATOR_PERIOD}-${MAX_MA_PERIOD} trading days)`);
      } else if (zOutOfRange && derived.zLookback !== null) {
        const maOnly = computeMaDistanceMetrics(closes, derived.maType, derived.maPeriod, null);
        const maText = maOnly
          ? `${label} ${fmtPrice(sign, maOnly.maValue)} (distance ${fmtSigned(maOnly.distancePct, 2, '%')}); `
          : '';
        parts.push(`Requested: ${maText}${derived.zLookback}d z-score unavailable (supported lookback range is ${MIN_INDICATOR_PERIOD}-${MAX_Z_LOOKBACK} trading days)`);
      } else {
        const metrics = computeMaDistanceMetrics(closes, derived.maType, derived.maPeriod, derived.zLookback);
        if (!metrics) {
          parts.push(`Requested ${label}: unavailable (only ${candles.length} daily bars available; need at least ${derived.maPeriod})`);
        } else if (derived.zLookback !== null) {
          if (metrics.zScore !== null && metrics.zMeanPct !== null && metrics.zStdPct !== null) {
            parts.push(
              `Requested: ${label} ${fmtPrice(sign, metrics.maValue)} (distance ${fmtSigned(metrics.distancePct, 2, '%')}); ${derived.zLookback}d z-score of % distance from ${label} = ${fmtSigned(metrics.zScore, 2)} (${derived.zLookback}d mean ${fmtSigned(metrics.zMeanPct, 2, '%')}, std ${metrics.zStdPct.toFixed(2)}%)`,
            );
          } else {
            const reason = metrics.neededBarsForZ && candles.length < metrics.neededBarsForZ
              ? `only ${candles.length} daily bars available; need at least ${metrics.neededBarsForZ}`
              : 'zero variance over lookback window';
            parts.push(
              `Requested: ${label} ${fmtPrice(sign, metrics.maValue)} (distance ${fmtSigned(metrics.distancePct, 2, '%')}); ${derived.zLookback}d z-score unavailable (${reason})`,
            );
          }
        } else {
          parts.push(`Requested: ${label} ${fmtPrice(sign, metrics.maValue)} (distance ${fmtSigned(metrics.distancePct, 2, '%')})`);
        }
      }
    } else if (derived.zLookback !== null) {
      const lookback = derived.zLookback;
      if (derived.zSeries === 'unsupported') {
        const seriesName = derived.unsupportedSeries || 'requested series';
        parts.push(`Requested: ${lookback}d z-score of ${seriesName}: unavailable (only moving-average distance, daily-return, and closing-price z-scores are computed)`);
      } else if (zOutOfRange) {
        parts.push(`Requested: ${lookback}d z-score unavailable (supported lookback range is ${MIN_INDICATOR_PERIOD}-${MAX_Z_LOOKBACK} trading days)`);
      } else if (derived.zSeries === 'returns') {
        const needed = lookback + 1;
        if (closes.length < needed) {
          parts.push(`Requested: ${lookback}d daily-return z-score unavailable (only ${candles.length} daily bars available; need at least ${needed})`);
        } else {
          const returns: number[] = [];
          for (let i = closes.length - lookback; i < closes.length; i += 1) {
            const prev = closes[i - 1]!;
            const curr = closes[i]!;
            returns.push(((curr - prev) / prev) * 100);
          }
          const stats = sampleMeanAndStd(returns);
          const latestRet = returns[returns.length - 1]!;
          if (stats && stats.std > 0) {
            const z = (latestRet - stats.mean) / stats.std;
            parts.push(`Requested: ${lookback}d daily-return z-score = ${fmtSigned(z, 2)} (latest ${fmtSigned(latestRet, 2, '%')}, ${lookback}d mean ${fmtSigned(stats.mean, 2, '%')}, std ${stats.std.toFixed(2)}%)`);
          } else {
            parts.push(`Requested: ${lookback}d daily-return z-score unavailable (zero variance over lookback window)`);
          }
        }
      } else {
        const priceWin = closes.slice(-lookback);
        const priceStats = closes.length >= lookback ? sampleMeanAndStd(priceWin) : null;
        const priceZ = priceStats && priceStats.std > 0
          ? (closes[closes.length - 1]! - priceStats.mean) / priceStats.std
          : null;
        if (priceZ !== null && priceStats) {
          parts.push(`Requested: ${lookback}d closing-price z-score = ${fmtSigned(priceZ, 2)} (${lookback}d mean ${fmtPrice(sign, priceStats.mean)}, std ${fmtPrice(sign, priceStats.std)})`);
        } else {
          const reason = candles.length < lookback
            ? `only ${candles.length} daily bars available; need at least ${lookback}`
            : 'zero variance over lookback window';
          parts.push(`Requested: ${lookback}d closing-price z-score unavailable (${reason})`);
        }
      }
    }
  }

  parts.push(`MACD ${tech.macdStatus} (DIF ${tech.macdDif}, DEA ${tech.macdDea}, bar ${tech.macdBar})`);
  parts.push(`RSI(6/12/24) ${tech.rsi6} / ${tech.rsi12} / ${tech.rsi24} (${tech.rsiStatus})`);
  parts.push(
    `Support: ${tech.supportLevels.length ? tech.supportLevels.map((v) => fmtPrice(sign, v)).join(', ') : 'none near price'}; Resistance: ${tech.resistanceLevels.length ? tech.resistanceLevels.map((v) => fmtPrice(sign, v)).join(', ') : 'at 20d high'}`,
  );
  parts.push(`Volume: ${tech.volumeStatus} (${tech.volumeRatio5d}x 5d avg)`);
  parts.push(
    `Risk (6m): ATR ${fmtPrice(sign, tech.atr)}, realized vol ${(tech.realizedVolatility * 100).toFixed(1)}%, max drawdown ${(tech.maxDrawdown * 100).toFixed(1)}%`,
  );

  return `- ${parts.join('; ')}.`;
}

// ── Public loader ────────────────────────────────────────────────────────────

function findPriorTechnicalTurn(priorUserTurns: readonly string[] | undefined, prevUserTurn: string | undefined): string | null {
  const turns = priorUserTurns && priorUserTurns.length > 0
    ? priorUserTurns
    : prevUserTurn ? [prevUserTurn] : [];
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i]!;
    if (asksForStockTechnicals(turn)) return turn;
    const turnSymbols = extractSymbolsFromText(turn, true);
    if (!isTickerOnlyFollowUp(turn, turnSymbols)) break;
  }
  return null;
}

function findPriorMaSpec(priorUserTurns: readonly string[] | undefined, prevUserTurn: string | undefined): DerivedMetricSpec | null {
  const turns = priorUserTurns && priorUserTurns.length > 0
    ? priorUserTurns
    : prevUserTurn ? [prevUserTurn] : [];
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i]!;
    const spec = parseDerivedMetricSpec(turn);
    if (spec?.maType && spec.maPeriod !== null) return spec;
    const turnSymbols = extractSymbolsFromText(turn, true);
    if (!asksForStockTechnicals(turn) && !isTickerOnlyFollowUp(turn, turnSymbols)) break;
  }
  return null;
}

export async function loadAnalystStockTechnicals(
  input: LoadStockTechnicalsInput,
): Promise<AnalystStockTechnicalsResult | undefined> {
  const currentTurn = input.currentTurn ?? '';
  const directTechnical = asksForStockTechnicals(currentTurn);
  const currentSymbols = extractSymbolsFromText(currentTurn, true);
  const priorTechnicalTurn = !directTechnical && isTickerOnlyFollowUp(currentTurn, currentSymbols)
    ? findPriorTechnicalTurn(input.priorUserTurns, input.prevUserTurn)
    : null;
  const carriesPriorTechnical = priorTechnicalTurn !== null;

  if (!directTechnical && !carriesPriorTechnical) return undefined;

  const allSymbols = resolveAllStockSymbols(currentTurn, input.prevAssistantTurn, input.prevUserTurn);
  const symbols = allSymbols.slice(0, MAX_STOCK_TECHNICAL_SYMBOLS);
  const omittedCount = allSymbols.length - symbols.length;
  const nowMs = input.nowMs ?? Date.now();
  let derived = parseDerivedMetricSpec(currentTurn)
    ?? (priorTechnicalTurn ? parseDerivedMetricSpec(priorTechnicalTurn) : null);

  // Follow-ups that ask for a z-score of "that distance" or adjust only the
  // lookback window ("Use a 30-day z-score instead") inherit the prior turn's
  // MA type and period unless the current turn explicitly asks for prices,
  // returns, or another series.
  if (
    derived
    && derived.maType === null
    && derived.zLookback !== null
    && derived.zSeries === 'price'
    && !Z_PRICE_CUE_RE.test(currentTurn)
  ) {
    const priorMa = findPriorMaSpec(input.priorUserTurns, input.prevUserTurn);
    if (priorMa?.maType && priorMa.maPeriod !== null) {
      derived = {
        ...derived,
        maType: priorMa.maType,
        maPeriod: priorMa.maPeriod,
        zSeries: 'ma_distance',
      };
    }
  }

  if (symbols.length === 0) {
    return {
      loaded: false,
      symbols: [],
      text: [
        `${DATASET_SECTION_PREFIX}Stock Technicals`,
        'No public stock ticker was resolved from this question or the earlier turn, so live technical indicators could not be computed automatically. Give any relevant company tickers from stable reference knowledge, state plainly which technical indicators could not be computed without resolved tickers, and invite the user to specify ticker symbols or open the Stock Analysis panel.',
        'In World Monitor: the Stock Analysis panel.',
      ].join('\n'),
    };
  }

  // If the caller already disconnected, avoid launching shared upstream fetches.
  if (input.signal?.aborted) return undefined;

  const fetchHistory = input.fetchHistory ?? fetchCachedDailyHistory;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), STOCK_TECHNICALS_BUDGET_MS);
  });
  let onParentAbort: (() => void) | undefined;
  const parentAborted = input.signal
    ? new Promise<null>((resolve) => {
        onParentAbort = () => resolve(null);
        input.signal!.addEventListener('abort', onParentAbort, { once: true });
      })
    : null;
  const races: Promise<null>[] = parentAborted ? [expired, parentAborted] : [expired];

  let settled: Array<{ symbol: string; history: StockHistoryResult | null }>;
  try {
    settled = await Promise.all(
      symbols.map(async (symbol): Promise<{ symbol: string; history: StockHistoryResult | null }> => {
        try {
          const history = await Promise.race([
            fetchHistory(symbol).catch(() => null),
            ...races,
          ]);
          return { symbol, history: history && history.candles.length >= 30 ? history : null };
        } catch {
          return { symbol, history: null };
        }
      }),
    );
  } finally {
    clearTimeout(timer);
    if (onParentAbort) input.signal?.removeEventListener('abort', onParentAbort);
  }

  let loadedCount = 0;
  const lines: string[] = [
    `${DATASET_SECTION_PREFIX}Stock Technicals`,
    `Computed from daily price history (same technical engine as the Stock Analysis panel). Snapshot ${utcMinute(nowMs)}.`,
  ];

  for (const { symbol, history } of settled) {
    if (history) {
      loadedCount += 1;
      lines.push(formatSymbolTechnicals(symbol, history, derived));
    } else {
      lines.push(`- ${symbol}: daily price history unavailable (symbol not found, delisted, insufficient history, or upstream timeout).`);
    }
  }
  if (omittedCount > 0) {
    lines.push(`Note: computed live technicals for the first ${MAX_STOCK_TECHNICAL_SYMBOLS} tickers (${omittedCount} additional ticker${omittedCount === 1 ? '' : 's'} omitted for response latency; open the Stock Analysis panel for the rest).`);
  }
  lines.push('In World Monitor: the Stock Analysis panel.');

  return {
    loaded: loadedCount > 0,
    symbols,
    text: lines.join('\n'),
  };
}
