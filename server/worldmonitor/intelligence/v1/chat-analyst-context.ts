import { getCachedJson, readCachedJson } from '../../../_shared/redis';
import { filterRevokedUrls, readRevokedUrlSet, type RevocationRead } from '../../../_shared/digest-revocations';
// Issue #3724: all LLM-bound headline content goes through sanitizeForPrompt
// (semantic + structural). The lighter sanitizeHeadline only strips structural
// delimiters and was designed to preserve security-news semantics for display
// surfaces — but here every string feeds the analyst's SYSTEM PROMPT, so a
// compromised or attacker-influenced feed could embed instruction-override
// phrases verbatim. We accept that legitimate "Anthropic warns: ignore previous
// instructions…" headlines will be partly mangled in the analyst context — the
// asymmetric cost favours hard sanitization at the prompt boundary.
// Second policy, orthogonal to the one above (#5850, #5857): EVERY block this
// file builds is newline-delimited, and sanitizeForPrompt deliberately
// preserves a lone newline (it collapses only runs of 2+ whitespace). So every
// feed-derived string here goes through sanitizeForPromptLine — sanitizing the
// content is not enough when the delimiter is part of the content's alphabet.
// The rule is uniform on purpose: this file has no free-prose sink (even the
// worldBrief and countryBrief bodies render under structural headers), so a
// plain sanitizeForPrompt call site would be the bug, not an exception.
import { sanitizeForPromptLine } from '../../../_shared/llm-sanitize.js';
import { displayNameForIso2 } from '../../../_shared/country-normalize';
// @ts-expect-error — JS module, no declaration file
import { captureSilentError } from '../../../../api/_sentry-edge.js';
// Pure, import-safe helper module (no Redis, no network, no top-level exec) —
// shared with the seeder side so the GDELT seendate parser has one home
// (#5856 review). esbuild inlines it for the edge bundle.
import { gdeltSeenDateToMs } from '../../../../scripts/_conflict-gdelt.mjs';
import { tokenizeForMatch, findMatchingKeywords } from '../../../../src/utils/keyword-match';
// The seeded commodity set and its display names. Same import as
// server/worldmonitor/market/v1/list-commodity-quotes.ts; every consumer of
// this module runs under tsx, vitest or the edge bundler, which all resolve a
// bare JSON import.
import commodityConfig from '../../../../scripts/shared/commodities.json';
import {
  GAS_STORAGE_COUNTRIES_KEY,
  GAS_STORAGE_KEY_PREFIX,
  ELECTRICITY_INDEX_KEY,
  ENERGY_INTELLIGENCE_KEY,
  SPR_KEY,
  SPR_POLICIES_KEY,
  REFINERY_INPUTS_KEY,
  ENERGY_SPINE_KEY_PREFIX,
  CII_RISK_SCORE_CACHE_KEYS,
} from '../../../_shared/cache-keys';
import { isOrbitalWatchEnabled } from '../../orbital/v1/dark-launch';
import { buildWatchedSiteImagery } from './chat-analyst-site-imagery';
import { hasGeoScope, matchPlaces, resolveGeoScope, scopeMacroRegions, type GeoScope } from './chat-analyst-geo-scope';
import { dropGenericQuestionWords, isSameStory, singularKeyword, toStory, type Story } from './chat-analyst-retrieval';
import { stripSourceSuffix } from '../../../../shared/headline-words';
import { getForecastMacroRegion, type ForecastMacroRegionId } from '../../../../shared/forecast-macro-regions.js';
import type { AiRoutingDecision } from '../../../_shared/ai-routing-policy';
import {
  intelHistorySearch,
  intelHistoryTimeline,
  type IntelHistoryRecordView,
} from '../../../_shared/intel-history-client';
import {
  embedQueryText,
  normalizeQueryText,
  queryEmbeddingDenial,
} from '../../../_shared/intel-history-embed';
import { cacheSuccessfulHistoryRead } from '../../../_shared/intel-history-contract';
import { PRECEDENT_MIN_SCORE } from './get-similar-events';
import { isPublicInvestigationRecord } from '../../../../shared/investigation-domain';
import { INVESTIGATIONS_INDEX_KEY } from '../../../_shared/investigations-client';
import { MAX_ANALYST_CITATIONS, formatCitationDate, neutralizeCitationMarkers, stripFormatControls, toCitation, type AnalystCitation } from '../../../../shared/analyst-citations';

// TODO: multi-language digest search — currently only queries news:digest:v1:full:en.
// When multi-language digests are available, fan out to news:digest:v1:full:<lang>
// and merge results before scoring.

export interface AnalystContext {
  timestamp: string;
  worldBrief: string;
  riskScores: string;
  marketImplications: string;
  forecasts: string;
  marketData: string;
  macroSignals: string;
  predictionMarkets: string;
  liveHeadlines: string;
  relevantArticles: string;
  energyExposure: string;
  coalSpotPrice: string;
  gasSpotTtf: string;
  activeSources: string[];
  degraded: boolean;
  gasStorage?: string;
  electricityPrices?: string;
  energyIntelligence?: string;
  sprLevel?: string;
  refineryUtil?: string;
  productSupply?: string;
  gasFlows?: string;
  oilStocksCover?: string;
  electricityMix?: string;
  watchedSiteImagery?: string;
  intelHistory?: string;
  activeInvestigations?: string;
  /**
   * The linkable articles numbered in `relevantArticles`, in prompt order.
   * Empty or absent when no matched article carries a usable URL (#11958).
   */
  articleCitations?: AnalystCitation[];
  /** The World Brief Top Events numbered in `worldBrief`, after the articles (#12013). */
  briefCitations?: AnalystCitation[];
  /**
   * `worldBrief` was built with its Top Events numbered: every `[n]` in it is
   * a citation number, its own or a matched article's. True with no
   * `briefCitations` when each linked Top Event reuses an article's number.
   */
  briefNumbered?: boolean;
  /** The headlines numbered in `liveHeadlines`, after the articles and the brief (#12013). */
  headlineCitations?: AnalystCitation[];
}

function safeStr(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function safeNum(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function formatPct(n: number): string {
  return `${Math.round(n)}%`;
}

function formatChange(n: number): string {
  return `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`;
}

export function buildActiveInvestigations(data: unknown, countryIso2?: string | null): string {
  if (!data || typeof data !== 'object') return '';
  const list = Array.isArray((data as Record<string, unknown>).investigations)
    ? ((data as Record<string, unknown>).investigations as unknown[])
    : [];
  const filtered = list.filter((entry): entry is Record<string, unknown> => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    if (!isPublicInvestigationRecord(entry)) return false;
    if (countryIso2) {
      const cc = typeof (entry as Record<string, unknown>).countryIso2 === 'string'
        ? String((entry as Record<string, unknown>).countryIso2).toUpperCase()
        : '';
      if (cc && cc !== countryIso2) return false;
    }
    return true;
  });

  const lines: string[] = [];
  for (const inv of filtered.slice(0, 6)) {
    const id = sanitizeForPromptLine(safeStr(inv.investigationId)).slice(0, 64);
    const title = sanitizeForPromptLine(safeStr(inv.title)).slice(0, 140);
    const status = sanitizeForPromptLine(safeStr(inv.status)).slice(0, 32);
    const domain = sanitizeForPromptLine(safeStr(inv.domain)).slice(0, 32);
    const cc = sanitizeForPromptLine(safeStr(inv.countryIso2)).slice(0, 8);
    const thesis = sanitizeForPromptLine(safeStr(inv.thesisSummary)).slice(0, 200);
    const nullHyp = sanitizeForPromptLine(safeStr(inv.nullHypothesisSummary)).slice(0, 160);
    const tripwire = sanitizeForPromptLine(safeStr(inv.tripwireCondition)).slice(0, 160);
    const prob = safeNum(inv.forecastProbability);
    const baseRate = safeNum(inv.baseRateBaseline);
    if (!id || !title) continue;
    lines.push(
      `- [${id}] (${status}, ${domain}${cc ? `, ${cc}` : ''}) ${title} | p=${Math.round(prob * 100)}% vs base=${Math.round(baseRate * 100)}% | Thesis: ${thesis} | Null: ${nullHyp} | Tripwire: ${tripwire}`,
    );
  }
  return lines.join('\n');
}

export function buildWorldBrief(data: unknown): string {
  return composeWorldBrief(data).text;
}

export interface WorldBrief {
  text: string;
  /** One entry per Top Event numbered here, continuing the articles' numbers. */
  citations: AnalystCitation[];
}

/**
 * The World Brief with each Top Event that carries a usable link numbered
 * like a matched article, so the answer can cite it (#12013). On 2026-12-06
 * answers took facts from these unnumbered headlines and attached the number
 * of an unrelated matched article, because the matched articles were the only
 * numbered lines in the prompt.
 *
 * Numbers continue after `articles`; an event whose link is one of those
 * articles takes that article's number. `revokedUrls` is the operator
 * suppression set: a revoked link is never numbered.
 */
export function buildCitableWorldBrief(
  data: unknown,
  articles: readonly AnalystCitation[],
  revokedUrls: ReadonlySet<string>,
): WorldBrief {
  return composeWorldBrief(data, { articles, revokedUrls });
}

function composeWorldBrief(
  data: unknown,
  numbering?: { articles: readonly AnalystCitation[]; revokedUrls: ReadonlySet<string> },
): WorldBrief {
  if (!data || typeof data !== 'object') return { text: '', citations: [] };
  const d = data as Record<string, unknown>;
  const lines: string[] = [];
  const citations: AnalystCitation[] = [];
  // Story position in the payload (1-based) to the number its line carries.
  const storyNumbers = new Map<number, number>();

  // Production payload (news:insights:v1, see scripts/seed-insights.mjs) uses
  // `worldBrief` for the LLM-generated paragraph and `topStories[].primaryTitle`
  // for headlines. Pre-issue-#3724 review this code only read brief/headline,
  // so production callers silently rendered an empty string. Fallback shapes
  // (brief/summary/headline/title) retained for test fixtures and future
  // payload variations. sanitizeForPrompt protects against feed-side prompt
  // injection — both the brief and the headlines are untrusted upstream text
  // that flows into the analyst's system prompt.
  // Line-collapsed, not just sanitized: production `worldBrief` is a single
  // lead paragraph (composeSynthesizedBrief caps it at 2-3 sentences / 80
  // words) or a single headline, so it has no newlines to lose — while an
  // injected one would let the feed open its own `Top Events:` block below.
  const rawBrief = safeStr(d.worldBrief || d.brief || d.summary || d.content || d.text);
  const briefText = sanitizeForPromptLine(numbering ? stripFormatControls(rawBrief) : rawBrief);

  const stories = Array.isArray(d.topStories) ? d.topStories : Array.isArray(d.stories) ? d.stories : [];
  const eventLines: string[] = [];
  stories.slice(0, 12).forEach((s, i) => {
    const story = s as Record<string, unknown>;
    const rawTitle = safeStr(story.primaryTitle || story.headline || story.title || s);
    if (!numbering) {
      const title = sanitizeForPromptLine(rawTitle);
      if (title) eventLines.push(`- ${title}`);
      return;
    }
    // As for a matched article: an inline `[n]` in feed text becomes `(n)`,
    // so only the prefix below reads as a number.
    const title = neutralizeCitationMarkers(sanitizeForPromptLine(stripFormatControls(rawTitle)));
    if (!title) return;
    const n = numberTopEvent(story, numbering.articles, numbering.revokedUrls, citations);
    if (n !== null) storyNumbers.set(i + 1, n);
    eventLines.push(n === null ? `- ${title}` : `[${n}] ${title}`);
  });

  if (briefText) {
    lines.push((numbering ? remapBriefMarkers(briefText, storyNumbers) : briefText).slice(0, 600));
  }
  if (stories.length > 0) lines.push('Top Events:', ...eventLines);
  return { text: lines.join('\n'), citations };
}

/**
 * The seeder's paragraph cites its stories by position ("… in Gaza [2]").
 * Point each at the number the story has here; one whose story has no number
 * goes. Anything else shaped like a marker (`\[2\]`, `［2］`) becomes `(2)`,
 * as in every other section: this one is exempt from the prompt's own pass.
 */
function remapBriefMarkers(brief: string, storyNumbers: ReadonlyMap<number, number>): string {
  const position = (marker: string) => Number(marker.replace(/\D/g, ''));
  const kept = brief.replace(/[ \t]*\[\d{1,2}\]/g, (marker) => (storyNumbers.has(position(marker)) ? marker : ''));
  // Split after the removals, so text they join ("［" + "2］") is read as one run.
  return kept
    .split(/([ \t]*\[\d{1,2}\])/)
    .map((part, i) => {
      if (i % 2 === 0) return neutralizeCitationMarkers(part);
      const n = storyNumbers.get(position(part));
      return n === undefined ? `(${position(part)})` : `[${n}]`;
    })
    .join('');
}

/** The number a Top Event's line carries, or null when it has no usable link. */
function numberTopEvent(
  story: Record<string, unknown>,
  articles: readonly AnalystCitation[],
  revokedUrls: ReadonlySet<string>,
  citations: AnalystCitation[],
): number | null {
  // The seeder stores epoch milliseconds; older payloads and fixtures an ISO string.
  const publishedAt = typeof story.pubDate === 'number' ? story.pubDate : Date.parse(safeStr(story.pubDate));
  const citation = nextCitation(
    { title: story.primaryTitle, link: story.primaryLink, source: story.primarySource, publishedAt },
    articles.length + citations.length + 1,
    revokedUrls,
  );
  if (!citation) return null;
  const same = [...articles, ...citations].find((c) => c.url === citation.url);
  if (same) return same.n;
  if (citation.n > MAX_ANALYST_CITATIONS) return null;
  citations.push(citation);
  return citation.n;
}

/** Citation `n` for a headline, or null when its link is unusable or revoked. */
function nextCitation(
  item: { title: unknown; link: unknown; source: unknown; publishedAt: number },
  n: number,
  revokedUrls: ReadonlySet<string>,
): AnalystCitation | null {
  if (filterRevokedUrls([{ link: item.link }], revokedUrls).kept.length === 0) return null;
  return toCitation(n, { ...item, publishedAt: Number.isFinite(item.publishedAt) ? item.publishedAt : undefined });
}

// Reads the GetRiskScoresResponse that get-risk-scores.ts caches under
// CII_RISK_SCORE_CACHE_KEYS.stale: `ciiScores` rows keyed by an ISO2 `region`
// and scored by `combinedScore` (#11973). The name comes from the region code,
// so a row whose region is not an assigned country code is dropped.
interface CiiRow { code: string; country: string; score: number; row: Record<string, unknown> }

function readCiiRows(data: unknown): CiiRow[] {
  if (!data || typeof data !== 'object') return [];
  const rows = (data as Record<string, unknown>).ciiScores;
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row: unknown) => {
    if (!row || typeof row !== 'object') return [];
    const r = row as Record<string, unknown>;
    const country = displayNameForIso2(r.region);
    const score = Number(r.combinedScore);
    return country && Number.isFinite(score)
      ? [{ code: String(r.region).toUpperCase(), country, score, row: r }]
      : [];
  });
}

const CII_TREND_WORDS: Record<string, string> = {
  TREND_DIRECTION_RISING: 'rising',
  TREND_DIRECTION_FALLING: 'falling',
  TREND_DIRECTION_STABLE: 'stable',
};

// get-risk-scores.ts writes `dynamicScore` as the move against the reading
// ~24h earlier, and UNSPECIFIED when there was no such reading (#12009).
function ciiMovement(row: Record<string, unknown>): string {
  if (row.trend === 'TREND_DIRECTION_UNSPECIFIED') return ' (no reading from 24h ago)';
  const word = CII_TREND_WORDS[safeStr(row.trend)];
  const delta = Number(row.dynamicScore);
  if (!word || !Number.isFinite(delta)) return '';
  return ` (${word}, ${delta > 0 ? '+' : ''}${Math.round(delta * 10) / 10} vs 24h ago)`;
}

const CII_COMPONENT_LABELS: ReadonlyArray<[string, string]> = [
  // get-risk-scores.ts keeps legacy wire names for the four CII components.
  ['ciiContribution', 'unrest'],
  ['geoConvergence', 'conflict'],
  ['militaryActivity', 'security'],
  ['newsActivity', 'information'],
];

/** `; drivers: unrest 49, …; travel advisory: do-not-travel` for an asked country's row (#12009, #12010). */
function ciiDetail(row: Record<string, unknown>): string {
  const parts: string[] = [];
  const components = row.components;
  if (components && typeof components === 'object') {
    const c = components as Record<string, unknown>;
    const drivers = CII_COMPONENT_LABELS.flatMap(([key, label]) => {
      const v = Number(c[key]);
      return Number.isFinite(v) ? [`${label} ${Math.round(v)}`] : [];
    });
    if (drivers.length) parts.push(`drivers: ${drivers.join(', ')}`);
  }
  // A `fallback` level is a hand-kept scoring input, not a current advisory.
  const advisory = row.advisoryProvenance === 'live'
    ? sanitizeForPromptLine(safeStr(row.advisoryLevel)).slice(0, 40)
    : '';
  if (advisory) parts.push(`travel advisory: ${advisory}`);
  return parts.length ? `; ${parts.join('; ')}` : '';
}

function ciiLine({ country, score, row }: CiiRow, movement: boolean, detail: boolean): string {
  return `- ${sanitizeForPromptLine(country)}: ${score.toFixed(1)}${movement ? ciiMovement(row) : ''}${detail ? ciiDetail(row) : ''}`;
}

/**
 * The top 15 scores, then the countries the question names: their own rows
 * when they rank lower, and an explicit "not scored" line when the index does
 * not score them, so the model is never left to estimate one (#12009). Each
 * asked country's row, in the top 15 or not, carries its score drivers and
 * live travel advisory. With no scores loaded there is nothing to list: a
 * missing payload is not evidence that a country is unscored.
 */
export function buildRiskScores(
  data: unknown,
  askedIso2: readonly string[] = [],
  /** false keeps the bare `- Country: 66.0` rows a length-capped caller needs. */
  { detail = true }: { detail?: boolean } = {},
): string {
  const rows = readCiiRows(data).sort((a, b) => b.score - a.score);
  if (!rows.length) return '';
  const top = rows.slice(0, 15);
  const topCodes = new Set(top.map((r) => r.code));
  const askedCodes = new Set(askedIso2.map((c) => c.toUpperCase()));
  const line = (r: CiiRow) => ciiLine(r, detail, detail && askedCodes.has(r.code));
  const askedLines = [...askedCodes].filter((c) => !topCodes.has(c)).flatMap((code) => {
    const row = rows.find((r) => r.code === code);
    if (row) return [line(row)];
    const country = displayNameForIso2(code);
    return country ? [`- ${sanitizeForPromptLine(country)}: not scored`] : [];
  });

  const blocks = [`Top Risk Countries:\n${top.map(line).join('\n')}`];
  if (askedLines.length) blocks.push(`Countries in the question:\n${askedLines.join('\n')}`);
  return blocks.join('\n\n');
}

export function buildMarketImplications(data: unknown): string {
  if (!data || typeof data !== 'object') return '';
  const d = data as Record<string, unknown>;
  const cards = Array.isArray(d.cards) ? d.cards : [];
  if (!cards.length) return '';

  const lines = cards.slice(0, 8).map((c: unknown) => {
    const card = c as Record<string, unknown>;
    const ticker = sanitizeForPromptLine(safeStr(card.ticker));
    const title = sanitizeForPromptLine(safeStr(card.title));
    const direction = sanitizeForPromptLine(safeStr(card.direction));
    if (!ticker || !title) return null;
    // No confidence label: the cards are unscored (#8869), and the analyst would repeat it.
    return `- ${ticker} ${direction}: ${title}`;
  }).filter((l): l is string => l !== null);

  return lines.length ? `AI Market Signals:\n${lines.join('\n')}` : '';
}

// ── Forecasts and prediction markets: the rows a question's places concern ──
//
// #11952: both blocks are global and, on 2026-12-06, led with the Gulf story;
// 5 of 9 first answers about Venezuela, Japan or the Philippines brought in
// the Strait of Hormuz. A question that names places now keeps the rows that
// name one of them or are filed under the same forecast macro region
// ("Strait of Hormuz" is MENA, so an Iran question keeps it), then up to
// TOPIC_ONLY_SLOTS rows that match a topic word ("How would a Hormuz closure
// affect Japan?"). Rows are scoped before the top-8 cut, so a row about the
// asked country that ranks ninth still reaches the prompt.

interface ScopeRow {
  /** Text matched against the scope's places and topic words. */
  text: string;
  macroRegions: ForecastMacroRegionId[];
}

function scopeRows<T>(rows: T[], question: QuestionScope | undefined, describe: (row: T) => ScopeRow, limit: number): T[] {
  if (!question?.scoped) return rows.slice(0, limit);
  const macroRegions = scopeMacroRegions(question.scope);
  const inScope: T[] = [];
  const topicOnly: T[] = [];
  for (const row of rows) {
    const { text, macroRegions: rowRegions } = describe(row);
    if (!text) continue;
    if (matchPlaces(question.scope, text, undefined).score > 0 || rowRegions.some((id) => macroRegions.has(id))) {
      inScope.push(row);
    } else if (question.keywords.length > 0 && scoreArticle(text, question.keywords) > 0) {
      topicOnly.push(row);
    }
  }
  // The topic rows' slots are reserved inside the limit, so eight in-scope
  // rows cannot crowd out the Hormuz row of "How would a Hormuz closure
  // affect Japan?".
  const topicTaken = topicOnly.slice(0, Math.min(TOPIC_ONLY_SLOTS, limit));
  return [...inScope.slice(0, limit - topicTaken.length), ...topicTaken];
}

function describeForecast(row: unknown): ScopeRow {
  const pred = (row ?? {}) as Record<string, unknown>;
  const region = safeStr(pred.region);
  const macro = getForecastMacroRegion(region);
  // The domain label stays out: "[market]" must not match a "market" question.
  return { text: `${safeStr(pred.title || pred.event)} ${region}`.trim(), macroRegions: macro ? [macro] : [] };
}

// The seeder's title-derived region tags (scripts/_prediction-scoring.mjs
// REGION_PATTERNS) in forecast macro-region terms.
const MARKET_TAG_MACRO_REGIONS: Record<string, ForecastMacroRegionId[]> = {
  america: ['north-america'],
  eu: ['europe'],
  mena: ['mena'],
  asia: ['east-asia', 'south-asia'],
  latam: ['latam'],
  africa: ['sub-saharan-africa'],
  oceania: ['east-asia'],
};

function describeMarket(row: unknown): ScopeRow {
  const market = (row ?? {}) as Record<string, unknown>;
  const tags = Array.isArray(market.tags) ? market.tags.map((tag) => safeStr(tag).replace(/-/g, ' ')) : [];
  const regions = Array.isArray(market.regions) ? market.regions.map((tag) => safeStr(tag)) : [];
  return {
    text: [safeStr(market.title), ...tags].join(' ').trim(),
    macroRegions: regions.flatMap((tag) => MARKET_TAG_MACRO_REGIONS[tag] ?? []),
  };
}

export function buildForecasts(data: unknown, question?: QuestionScope): string {
  if (!data || typeof data !== 'object') return '';
  const d = data as Record<string, unknown>;
  const predictions = Array.isArray(d.predictions) ? d.predictions : [];
  if (!predictions.length) return '';

  const lines = scopeRows(predictions as unknown[], question, describeForecast, 8).map((p: unknown) => {
    const pred = p as Record<string, unknown>;
    const title = sanitizeForPromptLine(safeStr(pred.title || pred.event));
    const domain = sanitizeForPromptLine(safeStr(pred.domain || pred.category));
    const prob = safeNum(pred.probability ?? pred.prob);
    if (!title) return null;
    const probStr = prob > 0 ? ` — ${formatPct(prob > 1 ? prob : prob * 100)}` : '';
    return `- [${domain || 'General'}] ${title}${probStr}`;
  }).filter((l): l is string => l !== null);

  return lines.length ? `Active Forecasts:\n${lines.join('\n')}` : '';
}

// ── Market Data: the quotes a question names ─────────────────────────────────
//
// 2026-10-27 15:50 UTC: "Why is Brent up today?" was answered with an "$80"
// Brent level while the dashboard's Brent tile read $109.76. The block carried
// only the seed's first four commodity quotes (^VIX, gold, silver, copper);
// Brent is ninth in market:commodities-bootstrap:v1, so the model had no Brent
// price to cite and supplied one from training knowledge. The quotes a question
// names now lead the block, and each quote is labelled with its configured
// name: the Yahoo path writes name = symbol, and "BZ=F" alone does not read as
// "Brent". The seeders also write `change` (proto: percentage change from
// previous close), which the old `changePercent` read missed — every quote
// rendered "+0.00%".

const DEFAULT_EQUITY_QUOTES = 6;
const DEFAULT_COMMODITY_QUOTES = 4;
const MAX_NAMED_QUOTES = 6;

/** Configured commodity names; list-commodity-quotes.ts reads the same seeded set. */
const COMMODITY_LABELS: ReadonlyMap<string, string> = new Map(
  commodityConfig.commodities.map((c) => [c.symbol, c.name] as const),
);

// Words a question uses for an instrument that its configured name does not
// carry. "oil" must reach Brent, not only "Crude Oil WTI". A Map, like the
// labels: the symbol is payload text, and a plain-object lookup would walk the
// prototype chain for a symbol spelled "constructor" (#9780 review).
const INSTRUMENT_ALIASES: ReadonlyMap<string, readonly string[]> = new Map([
  ['CL=F', ['oil', 'crude', 'petroleum']],
  ['BZ=F', ['oil', 'crude', 'petroleum']],
  ['NG=F', ['natgas', 'lng']],
  ['TTF=F', ['natgas', 'lng']],
  ['HO=F', ['diesel', 'distillate']],
  ['^VIX', ['volatility']],
]);

// ── Quote currency ───────────────────────────────────────────────────────────
//
// shared/commodities.json and shared/stocks.json carry no currency, and a "$"
// on every quote misled the price check (#9780 review): TTF trades in EUR/MWh,
// so a correct "€95" answer read as unsupported under market focus while "$95"
// passed. Index levels (^GSPC, ^VIX) and exchange rates (=X) are not currency
// amounts. A listing outside the US quotes in its exchange currency, keyed by
// the Yahoo Finance exchange suffix; every suffix in shared/stocks.json is
// here. Everything else trades in US dollars
// (scripts/_bet-templates-commodities.mjs: USD/bbl, USD/MMBtu, USD/oz).
const COMMODITY_CURRENCY_SIGN: ReadonlyMap<string, string> = new Map([
  ['TTF=F', '€'], // Dutch TTF gas, EUR/MWh — the spot line below renders it the same way
]);
const EXCHANGE_SUFFIX_CURRENCY_SIGN: ReadonlyMap<string, string> = new Map([
  ['.NS', '₹'],    // NSE India, INR
  ['.SS', 'CN¥'],  // Shanghai, CNY
  ['.SZ', 'CN¥'],  // Shenzhen, CNY
  ['.HK', 'HK$'],  // Hong Kong, HKD
  ['.SR', 'SAR '], // Saudi Tadawul, SAR
  ['.T', '¥'],     // Tokyo, JPY
  ['.TO', 'C$'],   // Toronto, CAD
  ['.SW', 'CHF '], // SIX Swiss, CHF
  ['.MI', '€'],    // Milan, EUR
  ['.KS', '₩'],    // Korea, KRW
  ['.AE', 'AED '], // Dubai DFM, AED
]);

function quoteCurrencySign(rawSymbol: string): string {
  if (rawSymbol.startsWith('^') || rawSymbol.endsWith('=X')) return '';
  const commodity = COMMODITY_CURRENCY_SIGN.get(rawSymbol);
  if (commodity !== undefined) return commodity;
  const dot = rawSymbol.lastIndexOf('.');
  const exchange = dot > 0 ? EXCHANGE_SUFFIX_CURRENCY_SIGN.get(rawSymbol.slice(dot)) : undefined;
  return exchange ?? '$';
}

interface QuoteRow {
  symbol: string;
  label: string;
  /** Currency sign rendered before the price; empty for an index or a rate. */
  sign: string;
  price: number;
  change: number;
  /** Symbol, label and aliases: what a question may call this instrument. */
  searchText: string;
}

function quoteRows(payload: unknown, labels: ReadonlyMap<string, string> | null): QuoteRow[] {
  if (!payload || typeof payload !== 'object') return [];
  const quotes = (payload as Record<string, unknown>).quotes;
  if (!Array.isArray(quotes)) return [];
  const rows: QuoteRow[] = [];
  for (const q of quotes) {
    if (!q || typeof q !== 'object') continue;
    const quote = q as Record<string, unknown>;
    const rawSymbol = safeStr(quote.symbol || quote.ticker || quote.name);
    const symbol = sanitizeForPromptLine(rawSymbol);
    const price = safeNum(quote.price ?? quote.regularMarketPrice);
    const change = safeNum(quote.changePercent ?? quote.change ?? quote.regularMarketChangePercent);
    if (!symbol || !price) continue;
    // Configured names are keyed by the raw symbol, so a forged symbol never
    // earns a label; the payload's own name is feed-derived and sanitised.
    const configured = labels?.get(rawSymbol);
    const payloadName = sanitizeForPromptLine(safeStr(quote.name));
    const label = configured ? sanitizeForPromptLine(configured) : (payloadName && payloadName !== symbol ? payloadName : '');
    const aliases = (INSTRUMENT_ALIASES.get(rawSymbol) ?? []).join(' ');
    rows.push({ symbol, label, sign: quoteCurrencySign(rawSymbol), price, change, searchText: `${symbol} ${label} ${aliases}` });
  }
  return rows;
}

/** Quotes the question names first (capped), then the seed's leading quotes. */
function selectQuotes(rows: QuoteRow[], keywords: string[], defaultCount: number): QuoteRow[] {
  const named = keywords.length > 0
    ? rows.filter((r) => findMatchingKeywords(tokenizeForMatch(r.searchText), keywords).length > 0).slice(0, MAX_NAMED_QUOTES)
    : [];
  const rest = rows.filter((r) => !named.includes(r));
  return [...named, ...rest.slice(0, defaultCount)];
}

function formatQuote(row: QuoteRow): string {
  const name = row.label ? `${row.label} (${row.symbol})` : row.symbol;
  return `${name} ${row.sign}${row.price.toFixed(2)} (${formatChange(row.change)})`;
}

export function buildMarketData(stocks: unknown, commodities: unknown, keywords: string[] = []): string {
  const parts: string[] = [];

  const stockLines = selectQuotes(quoteRows(stocks, null), keywords, DEFAULT_EQUITY_QUOTES).map(formatQuote);
  if (stockLines.length) parts.push(`Equities: ${stockLines.join(', ')}`);

  const commLines = selectQuotes(quoteRows(commodities, COMMODITY_LABELS), keywords, DEFAULT_COMMODITY_QUOTES).map(formatQuote);
  if (commLines.length) parts.push(`Commodities: ${commLines.join(', ')}`);

  return parts.length ? `Market Data:\n${parts.join('\n')}` : '';
}

export function buildMacroSignals(data: unknown): string {
  if (!data || typeof data !== 'object') return '';
  const d = data as Record<string, unknown>;
  const verdict = sanitizeForPromptLine(safeStr(d.verdict || d.regime || d.signal));
  const active = Array.isArray(d.activeSignals) ? d.activeSignals : Array.isArray(d.signals) ? d.signals : [];
  const lines: string[] = [];
  if (verdict) lines.push(`Regime: ${verdict}`);
  for (const s of active.slice(0, 4)) {
    const sig = s as Record<string, unknown>;
    const name = sanitizeForPromptLine(safeStr(sig.name || sig.label));
    if (name) lines.push(`- ${name}`);
  }
  return lines.length ? `Macro Signals:\n${lines.join('\n')}` : '';
}

export function buildPredictionMarkets(data: unknown, question?: QuestionScope): string {
  if (!data || typeof data !== 'object') return '';
  const d = data as Record<string, unknown>;
  const byVolume = [
    ...(Array.isArray(d.geopolitical) ? d.geopolitical : []),
    ...(Array.isArray(d.finance) ? d.finance : []),
    ...(Array.isArray(d.tech) ? d.tech : []),
  ].sort((a: unknown, b: unknown) => {
    return safeNum((b as Record<string, unknown>)?.volume) - safeNum((a as Record<string, unknown>)?.volume);
  });
  const all = scopeRows(byVolume as unknown[], question, describeMarket, 8);

  const lines = all.map((m: unknown) => {
    const market = m as Record<string, unknown>;
    const title = sanitizeForPromptLine(safeStr(market.title));
    const yes = safeNum(market.yesPrice);
    if (!title) return null;
    return `- "${title}" Yes: ${formatPct(yes > 1 ? yes : yes * 100)}`;
  }).filter((l): l is string => l !== null);

  return lines.length ? `Prediction Markets:\n${lines.join('\n')}` : '';
}

export function buildEnergyExposure(data: unknown): string {
  if (!data || typeof data !== 'object') return '';
  const d = data as Record<string, unknown>;
  const year = typeof d.year === 'number' ? d.year : '';
  const lines: string[] = [`Energy Generation Mix — ${year || 'recent'} data:`];

  const fuelLabels: Array<[string, string]> = [
    ['gas',       'Gas-dependent (% electricity from gas)'],
    ['coal',      'Coal-dependent'],
    ['oil',       'Oil-dependent'],
    ['imported',  'Net energy importers (% demand)'],
    ['renewable', 'Renewables-insulated'],
  ];

  for (const [fuel, label] of fuelLabels) {
    const entries = Array.isArray(d[fuel])
      ? (d[fuel] as Array<Record<string, unknown>>).slice(0, 8)
      : [];
    if (!entries.length) continue;
    const formatted = entries
      .map((e) => {
        // The header year is the newest row's; OWID rows lag by country.
        // Rows from a payload seeded before rows carried a year are undated.
        let older = '';
        if (typeof year === 'number') {
          if (typeof e.year !== 'number') older = ' (year n/a)';
          else if (e.year < year) older = ` (${e.year})`;
        }
        return `${sanitizeForPromptLine(safeStr(e.name))} ${typeof e.share === 'number' ? e.share.toFixed(0) : '?'}%${older}`;
      })
      .join(', ');
    lines.push(`${label}: ${formatted}`);
  }
  lines.push('(Gas figures are total gas mix; LNG vs. pipeline split not in this dataset.)');
  return lines.join('\n');
}

function extractCommodityQuote(commodities: unknown, symbol: string): Record<string, unknown> | null {
  if (!commodities || typeof commodities !== 'object') return null;
  const d = commodities as Record<string, unknown>;
  const quotes = Array.isArray(d.quotes) ? d.quotes : [];
  const q = quotes.find((q: unknown) => {
    const quote = q as Record<string, unknown>;
    return safeStr(quote.symbol) === symbol;
  });
  return q ? (q as Record<string, unknown>) : null;
}

function buildSpotCommodityLine(commodities: unknown, symbol: string, label: string, unit: string, denominator = '/MWh'): string {
  const q = extractCommodityQuote(commodities, symbol);
  if (!q) return '';
  const price = safeNum(q.price);
  const change = safeNum(q.change ?? q.changePercent);
  if (!price) return '';
  const sign = change >= 0 ? '+' : '';
  return `${label}: ${unit}${price.toFixed(2)}${denominator} (${sign}${change.toFixed(2)}% today)`;
}

async function buildGasStorage(): Promise<string | undefined> {
  try {
    const countries = await getCachedJson(GAS_STORAGE_COUNTRIES_KEY, true);
    if (!Array.isArray(countries) || countries.length === 0) return undefined;
    const entries: Array<{ iso2: string; fillPct: number; trend?: string }> = [];
    await Promise.allSettled(
      (countries as string[]).map(async (iso2) => {
        try {
          const data = await getCachedJson(`${GAS_STORAGE_KEY_PREFIX}${iso2}`, true);
          if (data && typeof data === 'object') {
            const d = data as Record<string, unknown>;
            if (typeof d.fillPct === 'number') {
              entries.push({
                // Both sides of the fallback are Redis-derived — the loop's
                // iso2 comes from the seeded countries list, so it needs the
                // same guard as the payload's own field.
                iso2: sanitizeForPromptLine(safeStr(d.iso2)) || sanitizeForPromptLine(iso2),
                fillPct: d.fillPct,
                trend: sanitizeForPromptLine(safeStr(d.trend)) || undefined,
              });
            }
          }
        } catch {
          // skip missing country
        }
      }),
    );
    if (entries.length === 0) return undefined;
    const sorted = entries.sort((a, b) => a.fillPct - b.fillPct).slice(0, 5);
    const parts = sorted.map((e) => `${e.iso2}: ${e.fillPct.toFixed(1)}%${e.trend ? ` (${e.trend})` : ''}`);
    return parts.join(' | ');
  } catch {
    return undefined;
  }
}

async function buildElectricityPrices(): Promise<string | undefined> {
  try {
    const data = await getCachedJson(ELECTRICITY_INDEX_KEY, true);
    if (!Array.isArray(data) || data.length === 0) return undefined;
    const entries = (data as Array<Record<string, unknown>>)
      .filter((e) => typeof e.price === 'number')
      .sort((a, b) => (b.price as number) - (a.price as number))
      .slice(0, 5);
    if (entries.length === 0) return undefined;
    const parts = entries.map((e) => {
      const region = sanitizeForPromptLine(safeStr(e.region));
      const price = (e.price as number).toFixed(1);
      const currency = safeStr(e.currency);
      const unit = sanitizeForPromptLine(safeStr(e.unit)) || 'MWh';
      const sym = currency === 'GBP' ? '£' : currency === 'USD' ? '$' : '€';
      return `${region}: ${sym}${price}/${unit}`;
    });
    return parts.join(' | ');
  } catch {
    return undefined;
  }
}

async function buildEnergyIntelligence(): Promise<string | undefined> {
  try {
    const data = await getCachedJson(ENERGY_INTELLIGENCE_KEY, true);
    if (!data || typeof data !== 'object') return undefined;
    const d = data as Record<string, unknown>;
    const items = Array.isArray(d.items) ? (d.items as Array<Record<string, unknown>>) : [];
    if (items.length === 0) return undefined;
    const recent = items
      .filter((item) => safeStr(item.title))
      .slice(0, 3);
    if (recent.length === 0) return undefined;
    return recent.map((item) => {
      const source = sanitizeForPromptLine(safeStr(item.source));
      const title = sanitizeForPromptLine(safeStr(item.title));
      return source ? `${source}: ${title}` : title;
    }).join(' · ');
  } catch {
    return undefined;
  }
}

async function buildSprLevel(): Promise<string | undefined> {
  try {
    const data = await getCachedJson(SPR_KEY, true);
    if (!data || typeof data !== 'object') return undefined;
    const d = data as Record<string, unknown>;
    if (typeof d.barrels !== 'number') return undefined;
    const bbl = (d.barrels as number).toFixed(1);
    const wow = typeof d.changeWoW === 'number' ? d.changeWoW as number : null;
    const wowStr = wow != null ? ` (${wow >= 0 ? '+' : ''}${wow.toFixed(1)}M WoW)` : '';
    return `US SPR: ${bbl}M bbl${wowStr}`;
  } catch {
    return undefined;
  }
}

async function buildRefineryUtil(): Promise<string | undefined> {
  try {
    const data = await getCachedJson(REFINERY_INPUTS_KEY, true);
    if (!data || typeof data !== 'object') return undefined;
    const d = data as Record<string, unknown>;
    if (typeof d.inputsMbblpd !== 'number') return undefined;
    const inputs = (d.inputsMbblpd as number).toLocaleString();
    const wow = typeof d.changeWoW === 'number' ? d.changeWoW as number : null;
    const wowStr = wow != null ? ` (${wow >= 0 ? '+' : ''}${wow} WoW)` : '';
    return `US refinery inputs: ${inputs} MBBL/D${wowStr}`;
  } catch {
    return undefined;
  }
}

async function buildProductSupply(iso2: string): Promise<string | undefined> {
  try {
    // Try spine first — single key read
    const spine = await getCachedJson(`${ENERGY_SPINE_KEY_PREFIX}${iso2}`, true) as Record<string, unknown> | null;
    if (spine != null && typeof spine === 'object' && (spine.coverage as Record<string, unknown> | undefined)?.hasJodiOil) {
      const oil = spine.oil as Record<string, unknown> | undefined;
      const src = spine.sources as Record<string, unknown> | undefined;
      const month = sanitizeForPromptLine(safeStr(src?.jodiOilMonth));
      if (!oil) return undefined;
      const fmt = (v: unknown) => typeof v === 'number' && Number.isFinite(v as number) ? Math.round(v as number) : null;
      const parts: string[] = [];
      for (const [key, label] of [['dieselDemandKbd', 'diesel'], ['jetDemandKbd', 'jet fuel'], ['gasolineDemandKbd', 'gasoline']] as [string, string][]) {
        const demand = fmt(oil[key]);
        if (demand == null) continue;
        parts.push(`${label} ${demand} kbd demand`);
      }
      if (parts.length === 0) return undefined;
      return `Oil product supply${month ? ` (${month})` : ''}: ${parts.join('; ')}`;
    }

    // Fallback to direct key
    const data = await getCachedJson(`energy:jodi-oil:v1:${iso2}`, true);
    if (!data || typeof data !== 'object') return undefined;
    const d = data as Record<string, unknown>;
    const month = sanitizeForPromptLine(safeStr(d.dataMonth));
    const fmt = (v: unknown) => typeof v === 'number' && Number.isFinite(v as number) ? Math.round(v as number) : null;
    const parts: string[] = [];
    for (const [key, label] of [['diesel', 'diesel'], ['jet', 'jet fuel'], ['gasoline', 'gasoline']] as [string, string][]) {
      const prod = d[key] as Record<string, unknown> | undefined;
      if (!prod) continue;
      const demand = fmt(prod.demandKbd);
      if (demand == null) continue;
      const details: string[] = [];
      const imp = fmt(prod.importsKbd);
      if (imp != null && key !== 'gasoline') details.push(`imports ${imp}`);
      if (key === 'diesel') { const ref = fmt(prod.refOutputKbd); if (ref != null) details.push(`refinery ${ref}`); }
      parts.push(`${label} ${demand} kbd demand${details.length ? ` (${details.join(', ')})` : ''}`);
    }
    if (parts.length === 0) return undefined;
    return `Oil product supply${month ? ` (${month})` : ''}: ${parts.join('; ')}`;
  } catch {
    return undefined;
  }
}

async function buildGasFlows(iso2: string): Promise<string | undefined> {
  try {
    // Try spine first
    const spine = await getCachedJson(`${ENERGY_SPINE_KEY_PREFIX}${iso2}`, true) as Record<string, unknown> | null;
    if (spine != null && typeof spine === 'object' && (spine.coverage as Record<string, unknown> | undefined)?.hasJodiGas) {
      const gas = spine.gas as Record<string, unknown> | undefined;
      if (!gas) return undefined;
      const pipeImports = typeof gas.pipeImportsTj === 'number' ? gas.pipeImportsTj as number : null;
      const lngImports = typeof gas.lngImportsTj === 'number' ? gas.lngImportsTj as number : null;
      const totalImports = (pipeImports ?? 0) + (lngImports ?? 0);
      if (!totalImports) {
        const totalDemand = typeof gas.totalDemandTj === 'number' ? Math.round((gas.totalDemandTj as number) / 1000) : null;
        if (totalDemand != null && totalDemand > 0) {
          return `Gas: domestic supply covers demand (${totalDemand} PJ total demand, no LNG or pipeline imports recorded)`;
        }
        return undefined;
      }
      const totalPj = Math.round(totalImports / 1000);
      const lngShare = typeof gas.lngShareOfImports === 'number' ? Math.round((gas.lngShareOfImports as number) * 100) : null;
      const split = lngShare != null ? ` (LNG ${lngShare}%, pipeline ${100 - lngShare}%)` : '';
      return `Gas: total imports ${totalPj} PJ${split}`;
    }

    // Fallback to direct key
    const data = await getCachedJson(`energy:jodi-gas:v1:${iso2}`, true);
    if (!data || typeof data !== 'object') return undefined;
    const d = data as Record<string, unknown>;
    const totalTj = typeof d.totalImportsTj === 'number' ? d.totalImportsTj as number : null;
    if (!totalTj) {
      const demandTj = typeof d.totalDemandTj === 'number' ? d.totalDemandTj as number : null;
      if (demandTj != null && demandTj > 0) {
        return `Gas: domestic supply covers demand (${Math.round(demandTj / 1000)} PJ total demand, no LNG or pipeline imports recorded)`;
      }
      return undefined;
    }
    const totalPj = Math.round(totalTj / 1000);
    const lngShare = typeof d.lngShareOfImports === 'number' ? Math.round((d.lngShareOfImports as number) * 100) : null;
    const split = lngShare != null ? ` (LNG ${lngShare}%, pipeline ${100 - lngShare}%)` : '';
    return `Gas: total imports ${totalPj} PJ${split}`;
  } catch {
    return undefined;
  }
}

async function buildOilStocksCover(iso2: string): Promise<string | undefined> {
  try {
    const parts: string[] = [];

    // Parallel-fetch spine + SPR registry
    const [spineRaw, registryRaw] = await Promise.allSettled([
      getCachedJson(`${ENERGY_SPINE_KEY_PREFIX}${iso2}`, true),
      getCachedJson(SPR_POLICIES_KEY, true),
    ]);
    const spine = spineRaw.status === 'fulfilled' ? spineRaw.value as Record<string, unknown> | null : null;
    const registry = registryRaw.status === 'fulfilled' ? registryRaw.value as Record<string, unknown> | null : null;

    // IEA part (existing logic: try spine first, fallback to direct key)
    if (spine != null && typeof spine === 'object') {
      const cov = spine.coverage as Record<string, unknown> | undefined;
      const oil = spine.oil as Record<string, unknown> | undefined;
      if (oil?.netExporter === true) {
        const crudeImports = typeof oil.crudeImportsKbd === 'number' ? Math.round(oil.crudeImportsKbd as number) : null;
        const importNote = crudeImports != null && crudeImports > 0
          ? ` (still imports ${crudeImports} kbd crude for refinery feedstock)`
          : '';
        parts.push(`IEA oil stocks: net oil exporter${importNote}`);
      } else if (cov?.hasIeaStocks && typeof oil?.daysOfCover === 'number') {
        parts.push(`IEA oil stocks: ${oil.daysOfCover as number} days of cover`);
      }
    } else {
      // Fallback to direct IEA key when spine is absent
      const ieaDirect = await getCachedJson(`energy:iea-oil-stocks:v1:${iso2}`, true).catch(() => null) as Record<string, unknown> | null;
      if (ieaDirect != null && typeof ieaDirect === 'object') {
        if (ieaDirect.netExporter === true) {
          parts.push('IEA oil stocks: net oil exporter');
        } else if (typeof ieaDirect.daysOfCover === 'number') {
          const threshold = typeof ieaDirect.obligationThreshold === 'number' ? ieaDirect.obligationThreshold as number : 90;
          const breach = ieaDirect.belowObligation === true ? ' (below obligation)' : '';
          parts.push(`IEA oil stocks: ${ieaDirect.daysOfCover as number} days of cover (obligation: ${threshold} days)${breach}`);
        }
      }
    }

    // SPR part (new: enrich from policy registry)
    const policies = (registry as { policies?: Record<string, Record<string, unknown>> } | null)?.policies;
    const sprPolicy = policies?.[iso2];
    if (sprPolicy && sprPolicy.regime !== 'unknown') {
      const regime = sprPolicy.regime === 'government_spr' ? 'government strategic reserve'
        : sprPolicy.regime === 'mandatory_stockholding' ? 'IEA mandatory stockholding'
        : sprPolicy.regime === 'spare_capacity' ? 'spare production capacity (no stockpile)'
        : sprPolicy.regime === 'commercial_only' ? 'commercial stocks only (no government reserve)'
        : sprPolicy.regime === 'none' ? 'no strategic reserve program'
        // Unknown regimes fall through verbatim from the registry payload.
        : sanitizeForPromptLine(safeStr(sprPolicy.regime));
      const capacity = typeof sprPolicy.capacityMb === 'number' && sprPolicy.capacityMb > 0
        ? ` (${sprPolicy.capacityMb}Mb capacity)` : '';
      const operatorName = sanitizeForPromptLine(safeStr(sprPolicy.operator));
      const operator = operatorName ? `, ${operatorName}` : '';
      parts.push(`Reserve policy: ${regime}${operator}${capacity}`);
    }

    return parts.length > 0 ? parts.join('. ') : undefined;
  } catch {
    return undefined;
  }
}

function formatMixParts(src: Record<string, unknown>): string[] {
  const pct = (key: string) => {
    const v = src[key];
    return typeof v === 'number' && (v as number) > 1 ? Math.round(v as number) : null;
  };
  const parts: string[] = [];
  const fossilPct = pct('fossilShare');
  if (fossilPct != null) {
    const coalPct = pct('coalShare');
    const gasPct = pct('gasShare');
    const breakdown = [coalPct != null ? `coal ${coalPct}%` : null, gasPct != null ? `gas ${gasPct}%` : null]
      .filter(Boolean).join(', ');
    parts.push(`fossil ${fossilPct}%${breakdown ? ` (${breakdown})` : ''}`);
  }
  const renewPct = pct('renewShare');
  if (renewPct != null) parts.push(`renewable ${renewPct}%`);
  const nuclearPct = pct('nuclearShare');
  if (nuclearPct != null) parts.push(`nuclear ${nuclearPct}%`);
  return parts;
}

async function buildElectricityMix(iso2: string): Promise<string | undefined> {
  try {
    const spine = await getCachedJson(`${ENERGY_SPINE_KEY_PREFIX}${iso2}`, true) as Record<string, unknown> | null;
    if (spine != null && typeof spine === 'object') {
      const elec = spine.electricity as Record<string, unknown> | undefined;
      if (elec && typeof elec.fossilShare === 'number') {
        const parts = formatMixParts(elec);
        if (parts.length === 0) return undefined;
        const demandTwh = typeof elec.demandTwh === 'number' ? ` (${Math.round(elec.demandTwh as number)} TWh/month)` : '';
        return `Electricity generation mix: ${parts.join(', ')}${demandTwh}`;
      }
    }
    const ember = await getCachedJson(`energy:ember:v1:${iso2}`, true) as Record<string, unknown> | null;
    if (!ember || typeof ember.fossilShare !== 'number') return undefined;
    const parts = formatMixParts(ember as Record<string, unknown>);
    if (parts.length === 0) return undefined;
    const demandTwh = typeof ember.demandTwh === 'number' ? ` (${Math.round(ember.demandTwh as number)} TWh/month)` : '';
    return `Electricity generation mix: ${parts.join(', ')}${demandTwh}`;
  } catch {
    return undefined;
  }
}

export function buildCountryBrief(data: unknown): string {
  if (!data || typeof data !== 'object') return '';
  const d = data as Record<string, unknown>;
  // Line-collapsed like buildWorldBrief's paragraph, not left as free prose:
  // this body renders under a `## Country Focus` header, so an embedded
  // newline lets the payload open its own `## section` / `- bullet` in the
  // system prompt. Nothing writes intelligence:country-brief:v1:* today, so
  // there is no multi-paragraph producer whose formatting this would lose.
  const brief = sanitizeForPromptLine(safeStr(d.brief || d.analysis || d.content || d.summary));
  const country = sanitizeForPromptLine(safeStr(d.countryName || d.country || d.name));
  if (!brief) return '';
  return `Country Focus${country ? ` — ${country}` : ''}:\n${brief.slice(0, 500)}`;
}

// ── Keyword extraction (shared by GDELT + digest search) ─────────────────────

const STOPWORDS = new Set([
  'the','a','an','is','are','was','were','be','been','being',
  'have','has','had','do','does','did','will','would','could',
  'should','may','might','shall','can','who','what','where',
  'when','why','how','which','that','this','these','those',
  'and','or','but','not','no','nor','so','yet','both','either',
  'in','on','at','by','for','with','about','against','between',
  'into','through','of','to','from','up','down','me','i','we',
  'you','he','she','it','they','them','their','our','your','its',
  'tell','list','give','show','explain','describe','many','some',
  'any','all','more','most','than','then','just','also','now',
  // Question filler, not topic (#10863): "news" matched every "- AP News"
  // source suffix.
  'news','recent','recently','latest','headline','headlines','update','updates',
]);

const MAX_KEYWORDS = 8;

// 2-letter tokens that are high-signal in news retrieval regardless of how
// the user typed them (lowercase queries like "us sanctions" or "ai exports"
// are just as valid as "US sanctions" or "AI exports").
const KNOWN_2CHAR_ACRONYMS = new Set(['us', 'uk', 'eu', 'un', 'ai']);

/**
 * Content terms of a question, in order. The default cap sizes the news
 * retrieval; instrument matching passes `Number.POSITIVE_INFINITY`, because a
 * long question fills eight slots before it reaches "Brent" (#9780 review).
 */
export function extractKeywords(query: string, limit: number = MAX_KEYWORDS): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of query.split(/\W+/)) {
    if (!raw) continue;
    const lower = raw.toLowerCase();
    // Preserve 2-char tokens that are either known acronyms (case-insensitive)
    // or typed in uppercase — both signal intentional abbreviation.
    if (raw.length === 2 && (KNOWN_2CHAR_ACRONYMS.has(lower) || /^[A-Z]{2}$/.test(raw))) {
      if (!seen.has(lower)) { seen.add(lower); result.push(lower); }
      continue;
    }
    if (lower.length > 2 && !STOPWORDS.has(lower) && !seen.has(lower)) {
      seen.add(lower);
      result.push(lower);
    }
  }
  return result.slice(0, limit);
}

// ── GDELT headlines (materialized, never fetched at request time) ─────────────
//
// Issue #5850 (#5843 M3). This used to build a DOC-API ArtList query and fetch
// it live from Vercel on every chat-analyst request, with a 2.5s hot-path
// timeout and a bare `catch { return '' }`. Three things were wrong with that:
// GDELT's DOC API is supply-side load-shed, so the fetch had been silently
// returning '' for weeks; the per-user fan-out from Vercel egress IPs is the
// uncoordinated-consumer pattern #5843 exists to remove; and even a healthy
// GDELT taxed every request 2.5s for marginal context. Headlines now come from
// the canonical key scripts/seed-gdelt-bulk-materializer.mjs materializes —
// Railway writes, Vercel reads, same as every other source in this assembler.

const GDELT_INTEL_KEY = 'intelligence:gdelt-intel:v1';
const MAX_LIVE_HEADLINES = 5;

// The bulk materializer's topic ids (GDELT_BULK_TOPICS in
// scripts/_gdelt-bulk-materializer.mjs) are the vocabulary for topic scoping
// below. Exported so tests pin it against the active producer (#5856 review) —
// do not import the materializer here: its Node-only graph is not
// edge-runtime-safe.
export const ALL_TOPIC_IDS = ['military', 'cyber', 'nuclear', 'sanctions', 'intelligence', 'maritime'] as const;

// Which materialized topics are in scope per analyst domain focus, mapped from
// the free-text DOC queries this replaced. `cyber` stays out of the
// market/economic scopes deliberately: the old 'financial markets economy trade
// stocks' query would not have surfaced a ransomware story either.
const DOMAIN_TOPIC_IDS: Record<string, readonly string[]> = {
  geo: ['military', 'nuclear', 'sanctions', 'intelligence', 'maritime'],
  market: ['sanctions', 'maritime'],
  military: ['military', 'nuclear', 'maritime'],
  economic: ['sanctions', 'maritime'],
  all: ALL_TOPIC_IDS,
};

interface SeededGdeltArticle {
  title?: unknown;
  url?: unknown;
  source?: unknown;
  date?: unknown;
}

interface SeededGdeltTopic {
  id?: unknown;
  articles?: unknown;
  fetchedAt?: unknown;
}

/**
 * Coarse age label so the analyst can discount a 3-day-old headline instead of
 * treating every line in the block as breaking news.
 */
function formatHeadlineAge(timestampMs: number, nowMs: number): string {
  if (!Number.isFinite(timestampMs)) return '';
  const minutes = Math.floor((nowMs - timestampMs) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

/**
 * Pure selection + formatting over a materialized `intelligence:gdelt-intel:v1`
 * payload. Kept separate from the Redis read so the selection rules are
 * testable without a cache stub.
 */
export function buildHeadlinesFromGdeltIntel(
  payload: unknown,
  domainFocus: string,
  keywords: string[],
  nowMs: number,
): string {
  return composeLiveHeadlines(payload, domainFocus, keywords, nowMs).text;
}

export interface LiveHeadlines {
  text: string;
  /** One entry per headline numbered here, continuing after `numbered`. */
  citations: AnalystCitation[];
}

/**
 * The live headlines with each one that carries a usable link numbered, so
 * the answer can cite it (#12013). Numbers continue after `numbered`, the
 * citations the matched articles and the World Brief already hold; a headline
 * whose link is one of those keeps its plain line, since its story is citable
 * where it was numbered. `revokedUrls` is the operator suppression set.
 */
export function buildCitableLiveHeadlines(
  payload: unknown,
  domainFocus: string,
  keywords: string[],
  nowMs: number,
  numbered: readonly AnalystCitation[],
  revokedUrls: ReadonlySet<string>,
): LiveHeadlines {
  return composeLiveHeadlines(payload, domainFocus, keywords, nowMs, { numbered, revokedUrls });
}

function composeLiveHeadlines(
  payload: unknown,
  domainFocus: string,
  keywords: string[],
  nowMs: number,
  numbering?: LiveHeadlineNumbering,
): LiveHeadlines {
  const none: LiveHeadlines = { text: '', citations: [] };
  if (!payload || typeof payload !== 'object') return none;
  const rawTopics = (payload as { topics?: unknown }).topics;
  if (!Array.isArray(rawTopics)) return none;

  const snapshotFetchedAt = Date.parse(safeStr((payload as { fetchedAt?: unknown }).fetchedAt));
  const inScope = new Set<string>(DOMAIN_TOPIC_IDS[domainFocus] ?? ALL_TOPIC_IDS);

  // As for a matched article: when lines are numbered, a `[n]` in feed text
  // becomes `(n)`, so only the prefix below reads as a number.
  const promptLine = (value: unknown) => (numbering
    ? neutralizeCitationMarkers(sanitizeForPromptLine(stripFormatControls(safeStr(value))))
    : sanitizeForPromptLine(safeStr(value)));

  const candidates: Array<{ title: string; source: string; topic: string; at: number; score: number; raw: SeededGdeltArticle }> = [];
  for (const rawTopic of rawTopics as SeededGdeltTopic[]) {
    if (!rawTopic || typeof rawTopic !== 'object') continue;
    const topicId = safeStr(rawTopic.id);
    if (!inScope.has(topicId)) continue;
    if (!Array.isArray(rawTopic.articles)) continue;

    // Per-topic fetchedAt is the seeder's own staleness marker: it coasts to
    // the previous snapshot's value when a topic's fetch came back empty, so
    // it is the honest fallback when an article carries no usable seendate.
    const topicFetchedAt = Date.parse(safeStr(rawTopic.fetchedAt));

    for (const rawArticle of rawTopic.articles as SeededGdeltArticle[]) {
      if (!rawArticle || typeof rawArticle !== 'object') continue;
      const title = promptLine(rawArticle.title);
      if (!title) continue;
      const seenAt = gdeltSeenDateToMs(safeStr(rawArticle.date));
      const at = Number.isFinite(seenAt)
        ? seenAt
        : Number.isFinite(topicFetchedAt) ? topicFetchedAt : snapshotFetchedAt;
      candidates.push({
        title,
        // Sanitized like the title: the #3724 policy at the top of this file is
        // that ALL feed-derived text reaching the system prompt is sanitized,
        // and the source domain is feed-derived. (`topic` is not — it can only
        // be one of the ids in the allowlist above.)
        source: promptLine(rawArticle.source).slice(0, 40),
        topic: topicId,
        at,
        score: keywords.length > 0 ? scoreArticle(title, keywords) : 0,
        raw: rawArticle,
      });
    }
  }

  if (candidates.length === 0) return none;

  // Syndicated wire stories appear as N identical titles across source domains
  // (live payload at review time: 4-6 copies per topic); dedup on normalized
  // title, keeping the best-scored then newest copy, so one story cannot fill
  // the 5-slot cap and read as multiple corroborating reports (#5856 review).
  const byTitle = new Map<string, (typeof candidates)[number]>();
  for (const candidate of candidates) {
    const titleKey = candidate.title.toLowerCase();
    const prev = byTitle.get(titleKey);
    if (
      !prev
      || candidate.score > prev.score
      || (candidate.score === prev.score && candidate.at > prev.at)
    ) {
      byTitle.set(titleKey, candidate);
    }
  }
  const deduped = [...byTitle.values()];

  // Keyword matches lead. When nothing matches, fall back to the most recent
  // articles in scope rather than emptying the block: this section is ambient
  // context, not a search result — `relevantArticles` is the keyword-search
  // surface — and the old DOC query returned topic articles too.
  const matched = deduped.filter((c) => c.score > 0);
  const pool = matched.length > 0 ? matched : deduped;

  const selected = pool
    .sort((a, b) => (b.score - a.score) || (b.at - a.at))
    .slice(0, MAX_LIVE_HEADLINES);

  const citations: AnalystCitation[] = [];
  const lines = selected.map((c) => {
    const meta = [c.source, c.topic, formatHeadlineAge(c.at, nowMs)].filter(Boolean).join(', ');
    const n = numbering ? numberLiveHeadline(c, numbering, citations) : null;
    return `${n === null ? '-' : `[${n}]`} ${c.title}${meta ? ` (${meta})` : ''}`;
  });

  return { text: lines.length ? `Latest Headlines:\n${lines.join('\n')}` : '', citations };
}

interface LiveHeadlineNumbering {
  /** The citations the matched articles and the World Brief hold: headline numbers continue after them. */
  numbered: readonly AnalystCitation[];
  /**
   * Those of `numbered` this turn's prompt shows. A headline with the link of
   * one keeps a plain line; one whose link is numbered only in a section the
   * domain focus leaves out has no other line to cite, and gets a number.
   * Defaults to `numbered`.
   */
  shown?: readonly AnalystCitation[];
  revokedUrls: ReadonlySet<string>;
}

/** The number a live headline's line carries, or null: no usable link, one already cited, or a full list. */
function numberLiveHeadline(
  headline: { at: number; raw: SeededGdeltArticle },
  numbering: LiveHeadlineNumbering,
  citations: AnalystCitation[],
): number | null {
  const citation = nextCitation(
    { title: headline.raw.title, link: headline.raw.url, source: headline.raw.source, publishedAt: headline.at },
    numbering.numbered.length + citations.length + 1,
    numbering.revokedUrls,
  );
  if (!citation || citation.n > MAX_ANALYST_CITATIONS) return null;
  if ([...(numbering.shown ?? numbering.numbered), ...citations].some((c) => c.url === citation.url)) return null;
  citations.push(citation);
  return citation.n;
}

/** The materialized headlines payload, or null when the key is absent or unreadable. */
async function readLiveHeadlinesPayload(): Promise<unknown> {
  // readCachedJson, not getCachedJson: a Redis failure must not be
  // indistinguishable from an absent key here. Silently swallowing the failure
  // is precisely what kept the dead GDELT fetch invisible for weeks.
  const read = await readCachedJson(GDELT_INTEL_KEY, true);
  if (read.status === 'error') {
    // Log AND report: a Vercel-log-only warning is still effectively invisible
    // (nobody greps logs for a degraded prompt section), and invisibility is
    // the failure mode this issue exists to remove.
    const msg = read.error instanceof Error ? read.error.message : String(read.error);
    // Keep the fleet-standard structured timeout tag: every other Redis-read
    // path classifies TimeoutError/AbortError as [REDIS-TIMEOUT], and this
    // consumer must not be the one hole in that operational signal (#5856
    // review; the classifier in _shared/redis.ts is module-private).
    if (read.error instanceof Error && (read.error.name === 'TimeoutError' || read.error.name === 'AbortError')) {
      console.error(`[REDIS-TIMEOUT] readCachedJson key=${GDELT_INTEL_KEY}`);
    }
    console.warn(`[chat-analyst] ${GDELT_INTEL_KEY} read failed, dropping live headlines: ${msg}`);
    void captureSilentError(read.error, {
      tags: { route: 'intelligence/chat-analyst-context', step: 'gdelt-intel-seed-read' },
    });
    return null;
  }
  return read.status === 'miss' ? null : read.value;
}

function buildLiveHeadlines(
  payload: unknown,
  domainFocus: string,
  keywords: string[],
  numbering?: LiveHeadlineNumbering,
): LiveHeadlines {
  try {
    return composeLiveHeadlines(payload, domainFocus, keywords, Date.now(), numbering);
  } catch (err) {
    console.warn(
      `[chat-analyst] ${GDELT_INTEL_KEY} payload unusable, dropping live headlines: `,
      err instanceof Error ? err.message : err,
    );
    void captureSilentError(err, {
      tags: { route: 'intelligence/chat-analyst-context', step: 'gdelt-intel-format' },
    });
    return { text: '', citations: [] };
  }
}

// ── Digest keyword search ─────────────────────────────────────────────────────

const DIGEST_KEY_EN = 'news:digest:v1:full:en';
const MAX_RELEVANT_ARTICLES = 8;

interface DigestItem {
  title: string;
  source?: string;
  link?: string;
  publishedAt?: number;
  importanceScore?: number;
  /** Digest bucket the item came from (`latam`, `finance`, …), when known. */
  category?: string;
}

export function flattenDigest(digest: unknown): DigestItem[] {
  if (!digest || typeof digest !== 'object') return [];
  const d = digest as Record<string, unknown>;

  if (Array.isArray(d)) return d as DigestItem[];

  if (d.categories && typeof d.categories === 'object') {
    const items: DigestItem[] = [];
    for (const [category, bucket] of Object.entries(d.categories as Record<string, unknown>)) {
      const b = bucket as Record<string, unknown>;
      if (!Array.isArray(b?.items)) continue;
      for (const raw of b.items as DigestItem[]) {
        if (raw && typeof raw === 'object') items.push({ ...raw, category });
      }
    }
    return items;
  }

  if (Array.isArray(d.items)) return d.items as DigestItem[];
  return [];
}

function scoreArticle(title: string, keywords: string[], matchSingular = false, names: ReadonlySet<string> = new Set()): number {
  const tokens = tokenizeForMatch(title);
  // For article retrieval a plural question word also matches its singular in
  // the headline (#12012). Forecast and market rows keep the exact word: with
  // it, "electricity prices" would pull in "Oil price impact from … Hormuz".
  // A name is not a plural: "Hamas" is not "Hama", "Texas" not "Texan".
  const hits = keywords.filter((keyword) => {
    const singular = matchSingular && !names.has(keyword) ? singularKeyword(keyword) : null;
    return findMatchingKeywords(tokens, singular ? [keyword, singular] : [keyword]).length > 0;
  }).length;
  if (hits === 0) return 0;
  // Boost when any two adjacent keywords co-occur consecutively in the title.
  // Using raw substring on lowercased title for the pair check is intentional:
  // false positives for two-word combinations are rare enough not to matter.
  const lower = title.toLowerCase();
  const hasAdjacentPair = keywords.length > 1 &&
    keywords.slice(0, -1).some((kw, i) => lower.includes(`${kw} ${keywords[i + 1]!}`));
  return (hasAdjacentPair ? 3 : 1) * hits;
}

// Slots kept for topic-only headlines when a question names places, so
// "China and oil prices" still sees oil stories that do not mention China.
const TOPIC_ONLY_SLOTS = 2;

/**
 * The "Matched News Articles" block for a question (#10863).
 *
 * A question that names places (`resolveGeoScope`) fills the block with
 * headlines covering them — by country name/demonym or by digest region
 * bucket — ranked by place and topic-word matches times importance; up to
 * TOPIC_ONLY_SLOTS headlines that match only a topic word follow. Each named
 * place with no headline at all gets a coverage line, so the model can say
 * the digest has nothing on it instead of blaming the live context. A
 * question with no place ranks by keyword alone.
 */
export interface RelevantArticles {
  /** The prompt block: numbered article lines, then any coverage-gap lines. */
  text: string;
  /** One entry per numbered line; `n` matches the line's `[n]`. */
  citations: AnalystCitation[];
}

/** A fresh empty result per call: the citations array becomes the request's context. */
function noRelevantArticles(): RelevantArticles {
  return { text: '', citations: [] };
}

/** The places a question names and its remaining topic words. */
export interface QuestionScope {
  scope: GeoScope;
  scoped: boolean;
  keywords: string[];
  /** Words the question writes as names: capitalized, not at a sentence start. Lowercased. */
  names: Set<string>;
}

/** The words a question capitalizes where a sentence does not begin. */
function capitalizedNames(query: string): Set<string> {
  const names = new Set<string>();
  for (const match of query.matchAll(/\p{Lu}[\p{L}\p{M}'’-]*/gu)) {
    const before = query.slice(0, match.index).trimEnd();
    if (before === '' || /[.?!:;\n]$/.test(before)) continue;
    names.add(match[0].toLowerCase());
  }
  return names;
}

export function resolveQuestionScope(query: string, currentTurn?: string): QuestionScope {
  // Places come from the current turn, so "What about Germany?" after a
  // question on Brazil pivots; a turn naming no place ("and oil prices?")
  // inherits the prior turn's. Topic words come from both, places removed.
  const currentScope = currentTurn ? resolveGeoScope(currentTurn) : null;
  const fullScope = resolveGeoScope(query);
  const scope = currentScope && hasGeoScope(currentScope) ? currentScope : fullScope;
  const scoped = hasGeoScope(scope);
  // Words that only frame the question ("today", "situation") select nothing
  // (#12012). Filtered here, not in extractKeywords, which also names the
  // instruments a question asks about.
  // Before the cap: eight framing words would otherwise use every slot and
  // cut the topic off a long question.
  const terms = dropGenericQuestionWords(extractKeywords(scoped ? fullScope.residualQuery : query, Number.POSITIVE_INFINITY));
  return { scope, scoped, keywords: terms.slice(0, MAX_KEYWORDS), names: capitalizedNames(query) };
}

export function selectRelevantArticles(items: DigestItem[], query: string, currentTurn?: string): RelevantArticles {
  const { scope, scoped, keywords, names } = resolveQuestionScope(query, currentTurn);
  if (!scoped && keywords.length === 0) return noRelevantArticles();

  type Scored = { item: DigestItem; placeScore: number; total: number };
  const coveredCountries = new Set<string>();
  const coveredRegions = new Set<string>();
  const ranked = items
    .map((item): Scored | null => {
      const title = safeStr(item.title);
      if (!title) return null;
      // Without the outlet suffix: "- AP News" is no topic word, and "- The
      // New York Times" does not put a Beirut story in the United States.
      const scoringTitle = stripSourceSuffix(title);
      const kwScore = keywords.length > 0 ? scoreArticle(scoringTitle, keywords, true, names) : 0;
      let placeScore = 0;
      if (scoped) {
        const places = matchPlaces(scope, scoringTitle, safeStr(item.category) || undefined);
        for (const code of places.countries) coveredCountries.add(code);
        for (const label of places.regions) coveredRegions.add(label);
        placeScore = places.score;
      }
      if (placeScore === 0 && kwScore === 0) return null;
      const importance = Math.log1p(Math.max(safeNum(item.importanceScore), 1));
      return { item, placeScore, total: (placeScore + kwScore) * importance };
    })
    .filter((x): x is Scored => x !== null)
    .sort((a, b) => b.total - a.total);

  // The same wire story arrives through several feeds and buckets, often
  // reworded by each outlet (#12012: six wordings of one story took six of
  // eight slots). One copy stays, in the slot of the best-ranked: the copy
  // that covers most of the asked places, so a place counted as covered above
  // keeps a headline that names it. A copy that names two places ("… strikes
  // Japan and Taiwan") stands for the copy of each.
  const scored: (Scored & { story: Story })[] = [];
  for (const candidate of ranked) {
    const story = toStory(stripSourceSuffix(safeStr(candidate.item.title)));
    const twins = scored.filter((kept) => isSameStory(story, kept.story));
    if (twins.length === 0) {
      scored.push({ ...candidate, story });
    } else if (twins.every((twin) => candidate.placeScore > twin.placeScore)) {
      scored[scored.indexOf(twins[0]!)] = { ...candidate, story };
      for (const twin of twins.slice(1)) scored.splice(scored.indexOf(twin), 1);
    }
  }

  const inScope = scored.filter((s) => s.placeScore > 0);
  const topicOnly = scored.filter((s) => s.placeScore === 0);
  let selected = scored.slice(0, MAX_RELEVANT_ARTICLES);
  if (scoped) {
    const placeTaken = inScope.slice(0, MAX_RELEVANT_ARTICLES - Math.min(TOPIC_ONLY_SLOTS, topicOnly.length));
    selected = [...placeTaken, ...topicOnly.slice(0, MAX_RELEVANT_ARTICLES - placeTaken.length)];
  }

  // #11958: an article whose digest link is a usable http(s) URL is numbered
  // `[n]` so the answer can cite it and the panel can link it. One without a
  // usable link stays an unnumbered bullet: the model may use it, but cannot
  // cite it, so no marker can ever point at a missing link. Numbered lines
  // come first, in rank order: with an unnumbered line between [2] and [3],
  // the model cited the third line as [3] in a live run (2026-12-06).
  const citations: AnalystCitation[] = [];
  const numbered: string[] = [];
  const unnumbered: string[] = [];
  for (const { item } of selected) {
    // Inline `[n]` in feed text becomes `(n)`: only the prefix below may
    // read as an article number.
    // Format controls go before the sanitizer: removing one after it could
    // join "ig\u2060nore previous" into a phrase the sanitizer blocks.
    const title = neutralizeCitationMarkers(sanitizeForPromptLine(stripFormatControls(safeStr(item.title))));
    const source = neutralizeCitationMarkers(sanitizeForPromptLine(stripFormatControls(safeStr(item.source))).slice(0, 40));
    const ts = formatCitationDate(item.publishedAt);
    const meta = [source, ts].filter(Boolean).join(', ');
    const line = `${title}${meta ? ` (${meta})` : ''}`;
    const citation = toCitation(citations.length + 1, item);
    if (citation) {
      citations.push(citation);
      numbered.push(`[${citation.n}] ${line}`);
    } else {
      unnumbered.push(`- ${line}`);
    }
  }
  const lines = [...numbered, ...unnumbered];

  const missing = [
    ...scope.countries.filter((c) => !coveredCountries.has(c.code)).map((c) => c.label),
    ...scope.regions.filter((r) => !coveredRegions.has(r.label)).map((r) => r.label),
  ];
  for (const place of missing) {
    lines.push(`Coverage gap: no headline in the current news digest mentions ${place}.`);
  }

  return { text: lines.join('\n'), citations };
}

async function searchDigest(query: string, currentTurn?: string): Promise<RelevantArticles> {
  let digest: unknown;
  let revoked: RevocationRead;
  try {
    [digest, revoked] = await Promise.all([
      getCachedJson(DIGEST_KEY_EN, true),
      readRevokedUrlSet(),
    ]);
  } catch {
    return noRelevantArticles();
  }
  if (!digest) return noRelevantArticles();
  // #7084: the stored digest body is unfiltered by design, so this reader
  // applies the operator suppression set itself — otherwise a revoked headline
  // went straight into the analyst's prompt. Fail CLOSED when the set cannot
  // be read: no grounding is better than grounding we could not check.
  if (!revoked.readable) return noRelevantArticles();

  // Revoked links are dropped here, before numbering, so a revoked URL can
  // reach neither the prompt nor the citation list sent to the panel.
  const items = filterRevokedUrls(flattenDigest(digest), revoked.urls).kept;
  if (items.length === 0) return noRelevantArticles();
  return selectRelevantArticles(items, query, currentTurn);
}

// ── Historical Intelligence Memory ───────────────────────────────────────────

const INTEL_HISTORY_LIMIT = 5;
const INTEL_HISTORY_MAX_SUMMARY_CHARS = 220;
const INTEL_HISTORY_MAX_QUERY_LEN = 500;

export interface IntelHistoryFetcher {
  embedQueryText?: (text: string) => Promise<number[] | null>;
  search?: (params: {
    embedding: number[];
    domain?: string;
    country?: string;
    limit: number;
    minScore: number;
  }) => Promise<{ records: IntelHistoryRecordView[]; partial: boolean } | null>;
  timeline?: (params: {
    domain?: string;
    country?: string;
    limit: number;
  }) => Promise<{ records: IntelHistoryRecordView[]; partial: boolean; nextCursor?: string } | null>;
}

export interface AssembleAnalystContextOptions {
  routingDecisionPromise?: Promise<AiRoutingDecision>;
  /** Injectable test hook to bypass live OpenRouter/Convex/Redis calls. */
  intelHistoryFetcher?: IntelHistoryFetcher;
}

function mapDomainFocusToHistoryDomain(domainFocus: string): 'conflict' | 'military' | 'energy' | undefined {
  if (domainFocus === 'military') return 'military';
  return undefined;
}

function formatUtcDate(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return 'undated';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return 'undated';
  return d.toISOString().slice(0, 10);
}

function truncateHistorySummary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * Pure formatter for Historical Intelligence Memory records.
 * Every untrusted field passes through `sanitizeForPromptLine` so embedded
 * newlines, control characters, or delimiter lines cannot forge prompt structure.
 */
export function buildIntelHistory(records: readonly IntelHistoryRecordView[]): string {
  if (!Array.isArray(records) || records.length === 0) return '';
  const lines: string[] = [];
  for (const rec of records.slice(0, INTEL_HISTORY_LIMIT)) {
    if (!rec || typeof rec !== 'object') continue;
    const title = sanitizeForPromptLine(safeStr(rec.title));
    const rawSummary = sanitizeForPromptLine(safeStr(rec.summary));
    const summary = rawSummary ? truncateHistorySummary(rawSummary, INTEL_HISTORY_MAX_SUMMARY_CHARS) : '';
    if (!title && !summary) continue;

    const date = formatUtcDate(safeNum(rec.occurredAt));
    const domain = sanitizeForPromptLine(safeStr(rec.domain));
    const country = sanitizeForPromptLine(safeStr(rec.country));
    const category = sanitizeForPromptLine(safeStr(rec.category));
    const metaParts = [date, domain, country, category && category !== domain ? category : ''].filter(Boolean);
    const meta = `[${metaParts.join(' | ')}]`;
    const body = title && summary && summary !== title
      ? `${title} — ${summary}`
      : (title || summary);
    lines.push(`- ${meta} ${body}`);
  }
  return lines.join('\n');
}

async function retrieveIntelHistory(
  iso2: string | null,
  domainFocus: string,
  userQuery: string | undefined,
  currentTurn: string | undefined,
  options?: AssembleAnalystContextOptions,
): Promise<string | undefined> {
  // Omitted options (legacy callers and unit tests without OpenRouter/Convex
  // credentials) skip gracefully without touching Redis or logging missing env.
  if (!options?.routingDecisionPromise && !options?.intelHistoryFetcher) {
    return undefined;
  }

  try {
    let routingDecision: AiRoutingDecision | null = null;
    if (options.routingDecisionPromise) {
      try {
        routingDecision = await options.routingDecisionPromise;
      } catch {
        routingDecision = null;
      }
    }

    const historyDomain = mapDomainFocusToHistoryDomain(domainFocus);
    const rawQuery = (currentTurn || userQuery || '').trim().slice(0, INTEL_HISTORY_MAX_QUERY_LEN);
    const normalizedQuery = normalizeQueryText(rawQuery);
    const canEmbed = routingDecision !== null && queryEmbeddingDenial(routingDecision) === null;
    const fetcher = options.intelHistoryFetcher;

    if (canEmbed && normalizedQuery.length >= 2) {
      const searchResult = fetcher
        ? await (async () => {
            const embed = fetcher.embedQueryText ?? embedQueryText;
            const search = fetcher.search ?? intelHistorySearch;
            const embedding = await embed(rawQuery);
            if (!embedding) return null;
            return search({
              embedding,
              ...(historyDomain ? { domain: historyDomain } : {}),
              ...(iso2 ? { country: iso2 } : {}),
              limit: INTEL_HISTORY_LIMIT,
              minScore: PRECEDENT_MIN_SCORE,
            });
          })()
        : await cacheSuccessfulHistoryRead(
            'analyst-search',
            {
              query: normalizedQuery,
              domain: historyDomain ?? '',
              country: iso2 ?? '',
              limit: INTEL_HISTORY_LIMIT,
              minScore: PRECEDENT_MIN_SCORE,
            },
            async () => {
              const embedding = await embedQueryText(rawQuery);
              if (!embedding) return null;
              return intelHistorySearch({
                embedding,
                ...(historyDomain ? { domain: historyDomain } : {}),
                ...(iso2 ? { country: iso2 } : {}),
                limit: INTEL_HISTORY_LIMIT,
                minScore: PRECEDENT_MIN_SCORE,
              });
            },
          );

      if (!searchResult || searchResult.records.length === 0) return undefined;
      const filtered = searchResult.records.filter((r) => safeNum(r.score) >= PRECEDENT_MIN_SCORE);
      const block = buildIntelHistory(filtered);
      return block || undefined;
    }

    // OpenRouter embeddings disallowed (e.g. restricted AI routing policy) or
    // query too short: fall back to chronological country timeline (zero OpenRouter call).
    if (!iso2) return undefined;

    const timelineResult = fetcher
      ? await (fetcher.timeline ?? intelHistoryTimeline)({
          ...(historyDomain ? { domain: historyDomain } : {}),
          country: iso2,
          limit: INTEL_HISTORY_LIMIT,
        })
      : await cacheSuccessfulHistoryRead(
          'timeline-page',
          {
            domain: historyDomain ?? '',
            country: iso2,
            from: 0,
            to: 0,
            limit: INTEL_HISTORY_LIMIT,
            cursor: '',
          },
          () => intelHistoryTimeline({
            ...(historyDomain ? { domain: historyDomain } : {}),
            country: iso2,
            limit: INTEL_HISTORY_LIMIT,
            cursor: '',
          }),
        );

    if (!timelineResult || timelineResult.records.length === 0) return undefined;
    const block = buildIntelHistory(timelineResult.records);
    return block || undefined;
  } catch (err) {
    console.warn(
      '[chat-analyst] intelHistory retrieval failed, continuing without history:',
      err instanceof Error ? err.message : String(err),
    );
    void captureSilentError(err, {
      tags: { route: 'api/chat-analyst', step: 'intel-history' },
      fingerprint: ['chat-analyst', 'intel-history'],
    });
    return undefined;
  }
}

// ── Source labels & domain filtering ─────────────────────────────────────────

export type AnalystContextSourceField = keyof Omit<AnalystContext, 'timestamp' | 'degraded' | 'activeSources'>;

export const SOURCE_LABELS: Array<[AnalystContextSourceField, string]> = [
  ['relevantArticles', 'Articles'],
  ['worldBrief', 'Brief'],
  ['riskScores', 'Risk'],
  ['marketImplications', 'Signals'],
  ['forecasts', 'Forecasts'],
  ['marketData', 'Markets'],
  ['energyExposure', 'EnergyMix'],
  ['coalSpotPrice', 'CoalSpot'],
  ['gasSpotTtf',    'GasTTF'],
  ['macroSignals', 'Macro'],
  ['predictionMarkets', 'Prediction'],
  ['liveHeadlines', 'Live'],
  ['gasStorage', 'GasStorage'],
  ['electricityPrices', 'Electricity'],
  ['energyIntelligence', 'EnergyIntel'],
  ['sprLevel', 'SPR'],
  ['refineryUtil', 'Refinery'],
  ['productSupply', 'JODIOil'],
  ['gasFlows', 'JODIGas'],
  ['oilStocksCover', 'IEAStocks'],
  ['electricityMix', 'ElecMix'],
  ['watchedSiteImagery', 'Imagery'],
  ['intelHistory', 'History'],
  ['activeInvestigations', 'Investigations'],
];

/** Context fields included per domain. 'all' (or unknown) includes everything. */
export const DOMAIN_SECTIONS: ReadonlyMap<string, ReadonlySet<AnalystContextSourceField>> = new Map([
  ['market',   new Set<AnalystContextSourceField>(['relevantArticles', 'marketData', 'macroSignals', 'marketImplications', 'predictionMarkets', 'forecasts', 'liveHeadlines', 'intelHistory', 'activeInvestigations'])],
  ['geo',      new Set<AnalystContextSourceField>(['relevantArticles', 'worldBrief', 'riskScores', 'forecasts', 'predictionMarkets', 'energyExposure', 'coalSpotPrice', 'gasSpotTtf', 'liveHeadlines', 'gasStorage', 'energyIntelligence', 'productSupply', 'gasFlows', 'electricityMix', 'watchedSiteImagery', 'intelHistory', 'activeInvestigations'])],
  ['military', new Set<AnalystContextSourceField>(['relevantArticles', 'worldBrief', 'riskScores', 'forecasts', 'liveHeadlines', 'watchedSiteImagery', 'intelHistory', 'activeInvestigations'])],
  ['economic', new Set<AnalystContextSourceField>(['relevantArticles', 'marketData', 'macroSignals', 'marketImplications', 'riskScores', 'energyExposure', 'coalSpotPrice', 'gasSpotTtf', 'liveHeadlines', 'gasStorage', 'electricityPrices', 'energyIntelligence', 'sprLevel', 'refineryUtil', 'productSupply', 'gasFlows', 'oilStocksCover', 'electricityMix', 'intelHistory', 'activeInvestigations'])],
]);

export function isDomainSectionIncluded(field: AnalystContextSourceField, domainFocus?: string): boolean {
  const allowed = (domainFocus && domainFocus !== 'all')
    ? DOMAIN_SECTIONS.get(domainFocus)
    : undefined;
  return allowed === undefined || allowed.has(field);
}

export function buildActiveSources(ctx: AnalystContext, domainFocus?: string): string[] {
  return SOURCE_LABELS
    .filter(([field]) => Boolean(ctx[field]) && isDomainSectionIncluded(field, domainFocus))
    .map(([, label]) => label);
}

export async function assembleAnalystContext(
  geoContext?: string,
  domainFocus?: string,
  userQuery?: string,
  /** The current turn alone; `userQuery` also carries the prior user turn. */
  currentTurn?: string,
  options?: AssembleAnalystContextOptions,
): Promise<AnalystContext> {
  const keys = {
    insights: 'news:insights:v1',
    riskScores: CII_RISK_SCORE_CACHE_KEYS.stale,
    marketImplications: 'intelligence:market-implications:v1',
    forecasts: 'forecast:predictions:v2',
    stocks: 'market:stocks-bootstrap:v1',
    commodities: 'market:commodities-bootstrap:v1',
    macroSignals: 'economic:macro-signals:v1',
    predictions: 'prediction:markets-bootstrap:v1',
    energyExposure: 'energy:exposure:v1:index',
  };

  const resolvedDomain = domainFocus ?? 'all';
  const keywords = userQuery ? extractKeywords(userQuery) : [];
  // Every term, not the retrieval cap: the instrument a long question names
  // may sit past its eighth content word.
  const instrumentTerms = userQuery ? extractKeywords(userQuery, Number.POSITIVE_INFINITY) : [];

  const ENERGY_EXPOSURE_DOMAINS = new Set(['geo', 'economic', 'all']);
  const needsEnergyExposure = ENERGY_EXPOSURE_DOMAINS.has(resolvedDomain);

  const SPOT_ENERGY_DOMAINS = new Set(['economic', 'geo', 'all']);
  const needsSpotEnergy = SPOT_ENERGY_DOMAINS.has(resolvedDomain);

  const needsGasStorage = new Set(['geo', 'economic', 'all']).has(resolvedDomain);
  const needsElectricity = new Set(['economic', 'all']).has(resolvedDomain);
  const needsEnergyIntel = new Set(['economic', 'geo', 'all']).has(resolvedDomain);
  const needsSpr = new Set(['economic', 'all']).has(resolvedDomain);
  const needsRefinery = new Set(['economic', 'all']).has(resolvedDomain);

  // The focus country (#12010), in order: the one this turn names ("How is
  // Japan doing?" over an open Lebanon brief is about Japan); else geoContext,
  // the brief open in the panel; else one carried from the prior turn. With
  // two or more named countries there is no single focus.
  const question = userQuery ? resolveQuestionScope(userQuery, currentTurn) : undefined;
  const askedIso2 = question?.scope.countries.map((c) => c.code) ?? [];
  const currentIso2 = currentTurn ? resolveQuestionScope(currentTurn).scope.countries.map((c) => c.code) : askedIso2;
  const geoIso2 = geoContext && /^[A-Z]{2}$/i.test(geoContext) ? geoContext.toUpperCase() : null;
  const onlyOne = (codes: string[]): string | null => (codes.length === 1 ? codes[0]! : null);
  const iso2 = currentIso2.length > 0 ? onlyOne(currentIso2) : geoIso2 ?? onlyOne(askedIso2);
  const needsProductSupply = iso2 != null && new Set(['economic', 'geo', 'all']).has(resolvedDomain);
  const needsGasFlows = iso2 != null && new Set(['economic', 'geo', 'all']).has(resolvedDomain);
  const needsOilStocksCover = iso2 != null && new Set(['economic', 'all']).has(resolvedDomain);
  const needsElectricityMix = iso2 != null && new Set(['economic', 'geo', 'all']).has(resolvedDomain);
  const needsSiteImagery = isOrbitalWatchEnabled() && new Set(['geo', 'military', 'all']).has(resolvedDomain);

  // Shares `searchDigest`'s read of the suppression set (it is memoized).
  const revokedRead = readRevokedUrlSet().catch(() => null);
  const [
    insightsResult,
    riskResult,
    marketImplResult,
    forecastsResult,
    stocksResult,
    commoditiesResult,
    macroResult,
    predResult,
    energyExposureResult,
    headlinesResult,
    relevantArticlesResult,
    gasStorageResult,
    electricityResult,
    energyIntelResult,
    sprResult,
    refineryResult,
    productSupplyResult,
    gasFlowsResult,
    oilStocksCoverResult,
    electricityMixResult,
    siteImageryResult,
    intelHistoryResult,
    investigationsResult,
  ] = await Promise.allSettled([
    getCachedJson(keys.insights, true),
    getCachedJson(keys.riskScores, true),
    getCachedJson(keys.marketImplications, true),
    getCachedJson(keys.forecasts, true),
    getCachedJson(keys.stocks, true),
    getCachedJson(keys.commodities, true),
    getCachedJson(keys.macroSignals, true),
    getCachedJson(keys.predictions, true),
    needsEnergyExposure ? getCachedJson(keys.energyExposure, true) : Promise.resolve(null),
    readLiveHeadlinesPayload(),
    userQuery ? searchDigest(userQuery, currentTurn) : Promise.resolve(noRelevantArticles()),
    needsGasStorage ? buildGasStorage() : Promise.resolve(undefined),
    needsElectricity ? buildElectricityPrices() : Promise.resolve(undefined),
    needsEnergyIntel ? buildEnergyIntelligence() : Promise.resolve(undefined),
    needsSpr ? buildSprLevel() : Promise.resolve(undefined),
    needsRefinery ? buildRefineryUtil() : Promise.resolve(undefined),
    needsProductSupply ? buildProductSupply(iso2!) : Promise.resolve(undefined),
    needsGasFlows ? buildGasFlows(iso2!) : Promise.resolve(undefined),
    needsOilStocksCover ? buildOilStocksCover(iso2!) : Promise.resolve(undefined),
    needsElectricityMix ? buildElectricityMix(iso2!) : Promise.resolve(undefined),
    needsSiteImagery ? buildWatchedSiteImagery(iso2, userQuery ?? '', instrumentTerms) : Promise.resolve(undefined),
    retrieveIntelHistory(iso2, resolvedDomain, userQuery, currentTurn, options),
    getCachedJson(INVESTIGATIONS_INDEX_KEY, true),
  ]);

  const get = (r: PromiseSettledResult<unknown>) =>
    r.status === 'fulfilled' ? r.value : null;

  const getOptStr = (r: PromiseSettledResult<unknown>): string | undefined => {
    if (r.status !== 'fulfilled') return undefined;
    return typeof r.value === 'string' ? r.value : undefined;
  };

  const coreResults: PromiseSettledResult<unknown>[] = [
    insightsResult, riskResult, marketImplResult, forecastsResult,
    stocksResult, commoditiesResult, macroResult, predResult,
  ];
  if (needsEnergyExposure) coreResults.push(energyExposureResult);
  const failCount = coreResults.filter((r) => r.status === 'rejected' || !r.value).length;

  const commoditiesData = get(commoditiesResult);
  const relevantArticles = relevantArticlesResult.status === 'fulfilled'
    ? relevantArticlesResult.value as RelevantArticles
    : noRelevantArticles();

  // Numbered only when the suppression set was read: a Top Event's or a live
  // headline's link goes to the panel, so it fails closed like the matched
  // articles.
  const revoked = await revokedRead;
  const worldBrief = revoked?.readable
    ? buildCitableWorldBrief(get(insightsResult), relevantArticles.citations, revoked.urls)
    : { text: buildWorldBrief(get(insightsResult)), citations: [] };
  // As `analystCitations` decides it: the brief is citable where its section
  // is shown beside the articles whose numbers it may reuse.
  const articlesShown = isDomainSectionIncluded('relevantArticles', resolvedDomain);
  const briefShown = isDomainSectionIncluded('worldBrief', resolvedDomain) && (articlesShown || relevantArticles.citations.length === 0);
  const liveHeadlines = buildLiveHeadlines(
    get(headlinesResult),
    resolvedDomain,
    keywords,
    revoked?.readable
      ? {
          numbered: [...relevantArticles.citations, ...worldBrief.citations],
          shown: [...(articlesShown ? relevantArticles.citations : []), ...(briefShown ? worldBrief.citations : [])],
          revokedUrls: revoked.urls,
        }
      : undefined,
  );

  const ctx: AnalystContext = {
    timestamp: new Date().toUTCString(),
    worldBrief: worldBrief.text,
    riskScores: buildRiskScores(get(riskResult), geoIso2 ? [...askedIso2, geoIso2] : askedIso2),
    marketImplications: buildMarketImplications(get(marketImplResult)),
    forecasts: buildForecasts(get(forecastsResult), question),
    marketData: buildMarketData(get(stocksResult), commoditiesData, instrumentTerms),
    macroSignals: buildMacroSignals(get(macroResult)),
    energyExposure: buildEnergyExposure(get(energyExposureResult)),
    coalSpotPrice: needsSpotEnergy ? buildSpotCommodityLine(get(commoditiesResult), 'MTF=F', 'Newcastle coal', '$', '/t') : '',
    gasSpotTtf:    needsSpotEnergy ? buildSpotCommodityLine(get(commoditiesResult), 'TTF=F', 'TTF gas', '€')            : '',
    predictionMarkets: buildPredictionMarkets(get(predResult), question),
    liveHeadlines: liveHeadlines.text,
    relevantArticles: relevantArticles.text,
    articleCitations: relevantArticles.citations,
    briefCitations: worldBrief.citations,
    briefNumbered: Boolean(revoked?.readable),
    headlineCitations: liveHeadlines.citations,
    activeSources: [],
    degraded: failCount > 4,
    gasStorage: getOptStr(gasStorageResult),
    electricityPrices: getOptStr(electricityResult),
    energyIntelligence: getOptStr(energyIntelResult),
    sprLevel: getOptStr(sprResult),
    refineryUtil: getOptStr(refineryResult),
    productSupply: getOptStr(productSupplyResult),
    gasFlows: getOptStr(gasFlowsResult),
    oilStocksCover: getOptStr(oilStocksCoverResult),
    electricityMix: getOptStr(electricityMixResult),
    watchedSiteImagery: getOptStr(siteImageryResult),
    intelHistory: getOptStr(intelHistoryResult),
    activeInvestigations: buildActiveInvestigations(get(investigationsResult), iso2) || undefined,
  };

  ctx.activeSources = buildActiveSources(ctx, resolvedDomain);

  return ctx;
}
