// boundary-ignore: AppContext is an aggregate type that lives in app/ by design
import type { AppContext } from '@/app/app-context';
import type { DomainAdapter, SignalEvidence } from '../types';
import { matchCountryNamesInText } from '@/services/country-geometry';
import { normalizeToCountryCode } from '../country-normalization';
import { oilTapeMaxAgeMs } from '../../../../shared/oil-price-observation';

const WEIGHTS: Record<string, number> = {
  market_move: 0.35,
  sanctions_news: 0.30,
  commodity_spike: 0.35,
};

const SANCTIONS_KEYWORDS = /\b(sanctions?|sanctioned|tariffs?|embargo(?:es|ed)?|trade\s+wars?|bans?|banned|restrict(?:ions?|ed|ing)?|blockades?|blocked|seiz(?:e[ds]?|ures?)|freez(?:e|ing)\s+assets|export\s+controls?|blacklist(?:ed|ing|s)?|decoupl(?:e[ds]?|ing)|subsid(?:y|ies|iz(?:e[ds]?|ing))|dumping|countervail(?:ing)?|quotas?|lev(?:y|ies)|excise|retaliat(?:ion|ing|e[ds]?|ory)|currency\s+manipulat(?:ion|or)|capital\s+controls?|swift|cbdc|petrodollar|de-?dollar(?:iz(?:ation|ing|e[ds]?))?|opec|cartels?|price\s+caps?|oils?|crude|commodit(?:y|ies)|shortages?|stockpiles?|strategic\s+reserves?|supply\s+chains?|rare\s+earths?|chip\s+bans?|semiconductors?|economic\s+warfare|financial\s+weapons?)\b/i;

const COMMODITY_SYMBOLS = new Set([
  'CL=F', 'BZ=F', 'RB=F', 'HO=F', 'NG=F', 'TTF=F', 'MTF=F', 'URA', 'LIT',
  'GC=F', 'SI=F', 'HG=F', 'PL=F', 'PA=F', 'ALI=F',
  'ZW=F', 'ZC=F', 'ZS=F', 'ZR=F', 'KC=F', 'SB=F', 'CC=F', 'CT=F',
]);

const COMMODITY_DISPLAY_NAMES: Record<string, string> = {
  'CL=F': 'WTI Crude',
  'BZ=F': 'Brent Crude',
  'RB=F': 'Gasoline',
  'HO=F': 'Heating Oil',
  'NG=F': 'Natural Gas',
  'TTF=F': 'TTF Natural Gas',
  'MTF=F': 'Coal',
  'URA': 'Uranium',
  'LIT': 'Lithium',
  'GC=F': 'Gold',
  'SI=F': 'Silver',
  'HG=F': 'Copper',
  'PL=F': 'Platinum',
  'PA=F': 'Palladium',
  'ALI=F': 'Aluminum',
  'ZW=F': 'Wheat',
  'ZC=F': 'Corn',
  'ZS=F': 'Soybeans',
  'ZR=F': 'Rice',
  'KC=F': 'Coffee',
  'SB=F': 'Sugar',
  'CC=F': 'Cocoa',
  'CT=F': 'Cotton',
};

const MARKET_SYMBOL_ENTITY: Record<string, string> = {
  'CL=F': 'oil', 'BZ=F': 'oil', 'RB=F': 'oil', 'HO=F': 'oil',
  '0857.HK': 'oil', 'XOM': 'oil', 'CVX': 'oil', 'SHEL': 'oil', 'TTE': 'oil', 'BP': 'oil', '2222.SR': 'oil',
  'NG=F': 'gas', 'TTF=F': 'gas',
  'MTF=F': 'energy', 'URA': 'energy', 'LIT': 'energy',
  'GC=F': 'gold', 'SI=F': 'silver', 'HG=F': 'copper',
  'PL=F': 'commodity', 'PA=F': 'commodity', 'ALI=F': 'commodity',
  'ZW=F': 'wheat', 'ZC=F': 'commodity', 'ZS=F': 'commodity', 'ZR=F': 'commodity',
  'KC=F': 'commodity', 'SB=F': 'commodity', 'CC=F': 'commodity', 'CT=F': 'commodity',
  'EURUSD=X': 'currency', 'GBPUSD=X': 'currency', 'USDJPY=X': 'currency', 'USDCNY=X': 'currency',
  'USDINR=X': 'currency', 'AUDUSD=X': 'currency', 'USDCHF=X': 'currency', 'USDCAD=X': 'currency', 'USDTRY=X': 'currency',
  'NVDA': 'semiconductor', 'TSM': 'semiconductor', 'AVGO': 'semiconductor', 'ASML': 'semiconductor',
  'AMD': 'semiconductor', 'INTC': 'semiconductor', '005930.KS': 'semiconductor', 'MU': 'semiconductor', 'QCOM': 'semiconductor',
  'BTC': 'crypto', 'BTC-USD': 'crypto', 'ETH': 'crypto', 'ETH-USD': 'crypto',
  'BNB': 'crypto', 'SOL': 'crypto', 'XRP': 'crypto', 'ADA': 'crypto', 'DOGE': 'crypto', 'TRX': 'crypto', 'AVAX': 'crypto', 'LINK': 'crypto',
};

const ECONOMIC_ENTITY_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ['oil', /\b(oil\s+prices?|crude|brent|wti|opec|oils?|petroleum|gasoline|heating\s+oil)\b/i],
  ['gas', /\b(gas\s+prices?|natural\s+gas|natgas|lng|gas)\b/i],
  ['semiconductor', /\b(semiconductors?|microchips?|chipmakers?|chip\s+(?:bans?|exports?|shortages?|wars?|curbs?|controls?)|(?:ai|computer|memory|silicon)\s+chips?|tsmc|nvidia|asml)\b/i],
  ['gold', /\b(gold|bullion)\b/i],
  ['silver', /\bsilver\b/i],
  ['copper', /\bcopper\b/i],
  ['wheat', /\b(wheat|grain)\b/i],
  ['crypto', /\b(bitcoin|ethereum|crypto(?:currenc(?:y|ies))?|stablecoins?)\b/i],
  ['energy', /\b(energy|coal|uranium|lithium)\b/i],
  ['commodity', /\b(commodit(?:y|ies)|cocoa|coffee|sugar|cotton|platinum|palladium|aluminum)\b/i],
  ['currency', /\b(currenc(?:y|ies)|fx|forex|exchange\s+rates?|petrodollar|de-?dollar(?:iz\w*)?|cbdc|capital\s+controls?|(?:us\s+|strong\s+|weak\s+)?(?:dollar|euro)\s+(?:index|falls?|rises?|surges?|plunges?|slides?|weakens?|strengthens?|hegemony|dominance|reserves?)|yuan|renminbi|yen|ruble)\b/i],
  ['supply chain', /\b(supply\s+chains?|rare\s+earths?|strategic\s+reserves?|stockpiles?)\b/i],
  ['sanctions', /\b(sanctions?|sanctioned|embargo(?:es|ed)?|blacklist(?:ed|ing|s)?|freez(?:e|ing)\s+assets|swift|economic\s+warfare|financial\s+weapons?)\b/i],
  ['trade', /\b(trade\s+wars?|tariffs?|export\s+controls?|quotas?|dumping|countervail(?:ing)?|trade)\b/i],
  ['central bank', /\b(central\s+banks?|federal\s+reserve|interest\s+rates?|inflation)\b/i],
];

export function matchEconomicEntity(text?: string): string | undefined {
  if (!text) return undefined;
  for (const [key, pattern] of ECONOMIC_ENTITY_PATTERNS) {
    if (pattern.test(text)) return key;
  }
  return undefined;
}

const SIGNIFICANT_CHANGE_PCT = 1.5;

export const economicAdapter: DomainAdapter = {
  domain: 'economic',
  label: 'Economic Warfare',
  clusterMode: 'entity',
  spatialRadius: 0,
  timeWindow: 24,
  threshold: 20,
  weights: WEIGHTS,

  collectSignals(ctx: AppContext): SignalEvidence[] {
    const signals: SignalEvidence[] = [];
    const now = Date.now();
    const windowMs = 24 * 60 * 60 * 1000;

    // Market moves (stocks + commodities + crypto, deduplicated by symbol)
    const marketBuckets: Array<{ quotes?: typeof ctx.latestMarkets; updatedAt?: number }> = [
      { quotes: ctx.latestMarkets, updatedAt: ctx.latestMarketsUpdatedAt },
      { quotes: ctx.latestCommodities, updatedAt: ctx.latestCommoditiesUpdatedAt },
      { quotes: ctx.latestCrypto, updatedAt: ctx.latestCryptoUpdatedAt },
    ];
    const seenSymbols = new Set<string>();
    for (const bucket of marketBuckets) {
      if (bucket.updatedAt != null && now - bucket.updatedAt > windowMs) continue;
      const observedAt = bucket.updatedAt ?? now;
      for (const m of bucket.quotes ?? []) {
        if (!m?.symbol || seenSymbols.has(m.symbol)) continue;
        if (m.change == null || m.price == null) continue;
        const quoteObservedAt = typeof m.priceAt === 'number' && Number.isFinite(m.priceAt) && m.priceAt > 0
          ? m.priceAt
          : observedAt;
        const quoteMaxAgeMs = m.priceBasis === 'spot' || m.priceBasis === 'futures'
          ? Math.max(windowMs, oilTapeMaxAgeMs(m.priceBasis, now))
          : windowMs;
        if (now - quoteObservedAt > quoteMaxAgeMs) continue;
        seenSymbols.add(m.symbol);
        const absPct = Math.abs(m.change);
        if (absPct < SIGNIFICANT_CHANGE_PCT) continue;

        const rawDisplay = m.display && m.display !== m.symbol ? m.display : undefined;
        const display = rawDisplay
          ?? COMMODITY_DISPLAY_NAMES[m.symbol]
          ?? (m.name && m.name !== m.symbol ? m.name : undefined)
          ?? m.display
          ?? m.symbol;
        const entityKey = MARKET_SYMBOL_ENTITY[m.symbol]
          ?? matchEconomicEntity(`${display ?? ''} ${m.name ?? ''}`);
        if (!entityKey) continue;

        const isCommodity = COMMODITY_SYMBOLS.has(m.symbol);
        const type = isCommodity ? 'commodity_spike' : 'market_move';
        const severity = Math.min(100, absPct * 10);

        signals.push({
          type,
          source: 'markets',
          severity,
          entityKey,
          timestamp: quoteObservedAt,
          label: `${display} ${m.change > 0 ? '+' : ''}${m.change.toFixed(1)}%`,
          rawData: { ...m, display },
        });
      }
    }

    // Sanctions/trade news clusters
    const clusters = ctx.latestClusters ?? [];
    for (const c of clusters) {
      const age = now - (c.lastUpdated.getTime());
      if (age > windowMs) continue;
      if (!SANCTIONS_KEYWORDS.test(c.primaryTitle)) continue;

      const severity = c.threat?.level === 'critical' ? 85
        : c.threat?.level === 'high' ? 70
        : 50;

      const matchedCountry = matchCountryNamesInText(c.primaryTitle)[0];
      const country = normalizeToCountryCode(matchedCountry, c.lat, c.lon);

      signals.push({
        type: 'sanctions_news',
        source: 'analysis-core',
        severity,
        country,
        entityKey: matchEconomicEntity(c.primaryTitle),
        timestamp: c.lastUpdated.getTime(),
        label: c.primaryTitle,
        rawData: c,
      });
    }

    return signals;
  },

  generateTitle(cluster: SignalEvidence[], context?: { entityKey?: string; country?: string }): string {
    const types = new Set(cluster.map(s => s.type));
    const entity = context?.entityKey;

    if (types.has('commodity_spike')) {
      const spikes = cluster
        .filter(s => s.type === 'commodity_spike')
        .sort((a, b) => Math.abs((b.rawData as { change?: number })?.change ?? 0) - Math.abs((a.rawData as { change?: number })?.change ?? 0));
      const names = spikes
        .map(s => (s.rawData as { display?: string; symbol?: string })?.display
          ?? (s.rawData as { symbol?: string })?.symbol
          ?? s.label.split(' ')[0])
        .slice(0, 2);
      const pctParts = spikes
        .map(s => {
          const change = (s.rawData as { change?: number })?.change;
          return change != null ? `${change > 0 ? '+' : ''}${change.toFixed(1)}%` : null;
        })
        .filter(Boolean);
      const pctSuffix = pctParts.length > 0 ? ` (${pctParts[0]})` : '';
      const base = `${names.join('/')} spike${pctSuffix}`;
      if (types.has('sanctions_news')) return `${base} + sanctions`;
      return base;
    }

    if (types.has('sanctions_news')) {
      const labels = cluster.filter(s => s.type === 'sanctions_news').map(s => s.label);
      const countries = extractMentionedEntities(labels);
      const qualifier = countries || displayEntity(entity) || '';
      const sanctionsBase = qualifier ? `${qualifier} sanctions activity` : 'Sanctions activity';
      if (types.has('market_move')) {
        const movers = cluster
          .filter(s => s.type === 'market_move')
          .sort((a, b) => Math.abs((b.rawData as { change?: number })?.change ?? 0) - Math.abs((a.rawData as { change?: number })?.change ?? 0));
        const moverNames = movers
          .map(s => (s.rawData as { display?: string; symbol?: string })?.display
            ?? (s.rawData as { symbol?: string })?.symbol
            ?? s.label.split(' ')[0])
          .slice(0, 2);
        return `${sanctionsBase} + ${moverNames.join('/')} disruption`;
      }
      return sanctionsBase;
    }

    if (types.has('market_move')) {
      const movers = cluster
        .filter(s => s.type === 'market_move')
        .sort((a, b) => Math.abs((b.rawData as { change?: number })?.change ?? 0) - Math.abs((a.rawData as { change?: number })?.change ?? 0));
      const names = movers
        .map(s => (s.rawData as { display?: string; symbol?: string })?.display
          ?? (s.rawData as { symbol?: string })?.symbol
          ?? s.label.split(' ')[0])
        .slice(0, 2);
      return `Market disruption: ${names.join('/')}`;
    }

    const fallbackName = displayEntity(entity);
    return fallbackName ? `Economic convergence: ${fallbackName}` : 'Economic convergence detected';
  },
};

const KNOWN_ENTITIES = /\b(Iran|Russia|China|North Korea|Venezuela|Cuba|Syria|Myanmar|Belarus|Turkey|Saudi|OPEC|EU|USA?|United States|India)\b(?![A-Za-z])/gi;
// "us" is also a pronoun, so these count only in upper case.
const UPPERCASE_ONLY_ENTITIES = /^(?:EU|USA?)$/i;

function extractMentionedEntities(labels: string[]): string {
  for (const label of labels) {
    for (const match of label.matchAll(KNOWN_ENTITIES)) {
      const name = match[1]!;
      if (!UPPERCASE_ONLY_ENTITIES.test(name) || name === name.toUpperCase()) return name;
    }
  }
  return '';
}

const GENERIC_ENTITY_KEYS = new Set([
  'sanctions', 'trade', 'tariff', 'commodity', 'currency', 'energy',
  'embargo', 'semiconductor', 'crypto', 'inflation',
]);

function displayEntity(key?: string): string {
  if (!key) return '';
  if (GENERIC_ENTITY_KEYS.has(key)) return '';
  return key.charAt(0).toUpperCase() + key.slice(1);
}
