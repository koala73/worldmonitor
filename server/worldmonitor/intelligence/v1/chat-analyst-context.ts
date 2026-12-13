import { getCachedJson, logCacheReadError, readCachedJson, type CacheReadResult } from '../../../_shared/redis';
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
// worldBrief body renders under a structural header), so a
// plain sanitizeForPrompt call site would be the bug, not an exception.
import { sanitizeForPromptLine } from '../../../_shared/llm-sanitize.js';
import { displayNameForIso2 } from '../../../_shared/country-normalize';
import { getUsEquitySessionAt, isUsEquityTradingDate } from '../../market/v1/analyze-stock';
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
import cryptoConfig from '../../../../scripts/shared/crypto.json';
import {
  EU_GAS_STORAGE_KEY,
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
import { CII_BASELINE_SHARE, CII_COMPONENT_WEIGHTS, CII_DRIVER_SHARE } from './_risk-config';
import { isOrbitalWatchEnabled } from '../../orbital/v1/dark-launch';
import { buildWatchedSiteImagery, type SiteImageryBlock } from './chat-analyst-site-imagery';
import { hasGeoScope, matchPlaces, resolveGeoScope, scopeMacroRegions, type GeoScope } from './chat-analyst-geo-scope';
import { extractLocalizedCountries } from './chat-analyst-localized-places';
import { countryDisplayName, countryMentionTerms } from '../../../../shared/country-mention.js';
import { dropGenericQuestionWords, isSameStory, normalizeRetrievalQuery, retrievalKeywordVariants, toStory, type Story } from './chat-analyst-retrieval';
import { stripSourceSuffix } from '../../../../shared/headline-words';
import { datasetSelectionQuestion, resolveDatasetIntents, routingQuestion, type AnalystDatasetBlock } from './chat-analyst-datasets';
import { loadDatasetBlocksWithRoute, routeDataTools, type DataRoute } from './chat-analyst-data-router';
import { loadAnalystStockTechnicals, type StockHistoryFetcher } from './chat-analyst-stock-technicals';
import { resolveRetrievalQueries } from './chat-analyst-query-translate';
import { asksForTimeline, isNonEnglishQuestion } from './chat-analyst-reply-style';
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
  /** Market bootstrap Redis keys whose reads failed with a transport/Redis error (#12163). */
  marketReadErrors?: string[];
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
  /** Credits the imagery section owes; shown by the panel, never written into the prompt (#12020). */
  imageryCredits?: string[];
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
  /**
   * World Monitor datasets the question asks for (#12011): earthquakes,
   * chokepoints, sanctions and the rest of chat-analyst-datasets.ts. Empty
   * for a question that names none of them.
   */
  datasetBlocks?: AnalystDatasetBlock[];
  /** What the data router did for this question (#12102): whether it ran and the tools it picked. */
  dataRoute?: DataRoute;
  /** Per-stock technicals and derived indicators loaded when the question asks for them (#12097). */
  stockTechnicals?: string;
  /** True when at least one requested ticker's daily history loaded. */
  stockTechnicalsLoaded?: boolean;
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

/**
 * `nowMs` ages each top event the way Latest Headlines are aged (#12014): on
 * Sunday 2026-12-06 an answer that dated the S&P's fall to Friday still gave
 * Saturday's Hamas strike, listed here undated, as its cause.
 */
export function buildWorldBrief(data: unknown, nowMs?: number, lastCloseMs: number | null = null): string {
  return composeWorldBrief(data, undefined, nowMs, lastCloseMs).text;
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
  nowMs?: number,
  lastCloseMs: number | null = null,
): WorldBrief {
  return composeWorldBrief(data, { articles, revokedUrls }, nowMs, lastCloseMs);
}

function composeWorldBrief(
  data: unknown,
  numbering?: { articles: readonly AnalystCitation[]; revokedUrls: ReadonlySet<string> },
  nowMs?: number,
  lastCloseMs: number | null = null,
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
    // The insights seed carries pubDate as epoch ms or as an ISO string.
    const published = typeof story.pubDate === 'string' ? Date.parse(story.pubDate) : Number(story.pubDate);
    const meta = nowMs !== undefined && published > 0
      ? [formatHeadlineAge(published, nowMs), afterCloseTag(published, lastCloseMs)].filter(Boolean).join(', ')
      : '';
    const suffix = meta ? ` (${meta})` : '';
    if (!numbering) {
      const title = sanitizeForPromptLine(rawTitle);
      if (title) eventLines.push(`- ${title}${suffix}`);
      return;
    }
    // As for a matched article: an inline `[n]` in feed text becomes `(n)`,
    // so only the prefix below reads as a number.
    const title = neutralizeCitationMarkers(sanitizeForPromptLine(stripFormatControls(rawTitle)));
    if (!title) return;
    const n = numberTopEvent(story, numbering.articles, numbering.revokedUrls, citations);
    if (n !== null) storyNumbers.set(i + 1, n);
    eventLines.push(n === null ? `- ${title}${suffix}` : `[${n}] ${title}${suffix}`);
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
    .join('')
    // A marker cites the text before it, so a run of them that opens the
    // paragraph cites nothing; kept, it would make the paragraph read as that story's headline
    // under the prompt's cite rule (#12029).
    .replace(/^(?:\s*\[\d{1,2}\])+\s*/, '');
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

const CII_COMPONENT_LABELS: ReadonlyArray<[key: string, label: string, weight: number]> = [
  // get-risk-scores.ts keeps legacy wire names for the four CII components.
  ['ciiContribution', 'unrest', CII_COMPONENT_WEIGHTS.unrest],
  ['geoConvergence', 'conflict', CII_COMPONENT_WEIGHTS.conflict],
  ['militaryActivity', 'security', CII_COMPONENT_WEIGHTS.security],
  ['newsActivity', 'information', CII_COMPONENT_WEIGHTS.information],
];

/** `; drivers: unrest 49, …; score points: …; travel advisory: do-not-travel` for an asked or top-ranked row (#12009, #12010, #12123). */
function ciiDetail(row: Record<string, unknown>, score: number): string {
  const parts: string[] = [];
  const components = row.components;
  if (components && typeof components === 'object') {
    const c = components as Record<string, unknown>;
    const drivers = CII_COMPONENT_LABELS.flatMap(([key, label, weight]) => {
      const v = Number(c[key]);
      return Number.isFinite(v) ? [{ label, v, weight }] : [];
    });
    if (drivers.length) parts.push(`drivers: ${drivers.map((d) => `${d.label} ${Math.round(d.v)}`).join(', ')}`);
    // The raw drivers are weighted unequally and are only part of the score:
    // Ukraine's 86 on 2026-12-07 drew 12 points from them (review on #12107).
    const hasBaseline = typeof row.staticBaseline === 'number'
      || (typeof row.staticBaseline === 'string' && row.staticBaseline.trim() !== '');
    const baseline = hasBaseline ? Number(row.staticBaseline) : Number.NaN;
    if (drivers.length === CII_COMPONENT_LABELS.length && Number.isFinite(baseline)) {
      const roundedScore = Math.round(score);
      const baselinePoints = Math.round(baseline * CII_BASELINE_SHARE);
      let driverPoints = Math.round(drivers.reduce((sum, d) => sum + d.v * d.weight, 0) * CII_DRIVER_SHARE);
      let rest = roundedScore - baselinePoints - driverPoints;
      if (rest < 0) {
        driverPoints = Math.max(0, roundedScore - baselinePoints);
        rest = 0;
      }
      parts.push(`score points: country baseline ${baselinePoints}, drivers ${driverPoints}${rest > 0 ? `, boosts and floors such as war, displacement and travel advisories ${rest}` : ''}`);
    }
  }
  // A `fallback` level is a hand-kept scoring input, not a current advisory.
  const advisory = row.advisoryProvenance === 'live'
    ? sanitizeForPromptLine(safeStr(row.advisoryLevel)).slice(0, 40)
    : '';
  if (advisory) parts.push(`travel advisory: ${advisory}`);
  return parts.length ? `; ${parts.join('; ')}` : '';
}

function ciiLine({ country, score, row }: CiiRow, movement: boolean, detail: boolean): string {
  return `- ${sanitizeForPromptLine(country)}: ${score.toFixed(1)}${movement ? ciiMovement(row) : ''}${detail ? ciiDetail(row, score) : ''}`;
}

/**
 * The top 15 scores, then the countries the question names: their own rows
 * when they rank lower, and an explicit "not scored" line when the index does
 * not score them, so the model is never left to estimate one (#12009). Each
 * asked country's row, in the top 15 or not, and every row tied for the top
 * score carry their score drivers and live travel advisory (#12123). With no
 * scores loaded there is nothing to list: a missing payload is not evidence
 * that a country is unscored.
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
  const topScore = top[0]!.score.toFixed(1);
  const topCodes = new Set(top.map((r) => r.code));
  const askedCodes = new Set(askedIso2.map((c) => c.toUpperCase()));
  const line = (r: CiiRow) =>
    ciiLine(r, detail, detail && (askedCodes.has(r.code) || r.score.toFixed(1) === topScore));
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
const INSTRUMENT_ALIASES: ReadonlyMap<string, readonly string[]> = new Map<string, readonly string[]>([
  ['CL=F', ['oil', 'crude', 'petroleum']],
  ['BZ=F', ['oil', 'crude', 'petroleum']],
  ['NG=F', ['natgas', 'lng']],
  ['TTF=F', ['natgas', 'lng']],
  ['HO=F', ['diesel', 'distillate']],
  ['^VIX', ['volatility']],
  ...['^FTSE', '^GDAXI', '^FCHI', '^SSMI', '^AEX', '^IBEX', 'FTSEMIB.MI'].map((s): [string, string[]] => [s, ['europe', 'european']]),
]);

// ── Named-only quotes: crypto and the dollar index (#12106) ─────────────────
//
// Read and listed only when the question names them. A coin is matched by its
// name; its ticker counts only beside a crypto cue, since "link", "sol" and
// "ada" are words (BTC, ETH and AVAX always count). Each coin's
// change is CoinGecko's 24h move (seed-crypto-quotes.mjs), not a session's.
const CRYPTO_LABELS: ReadonlyMap<string, string> = new Map(
  Object.values(cryptoConfig.meta).map((c) => [c.symbol, c.name] as const),
);
const CRYPTO_ALIASES: ReadonlyMap<string, string> = new Map([
  ['BTC', 'btc'],
  ['ETH', 'eth ether'],
  ['AVAX', 'avax'],
]);
const CRYPTO_WORDS = 'crypto cryptocurrency cryptocurrencies';
const CRYPTO_WORD_TOKENS = tokenizeForMatch(CRYPTO_WORDS);
// A coin whose name is an everyday word ("What is the avalanche risk in the
// Alps?") counts as named only from the current turn beside a crypto word or
// another named coin (#12108 review); its unambiguous ticker (AVAX) always counts.
const CRYPTO_WORD_NAMED: ReadonlySet<string> = new Set(['AVAX']);
const coinNames = (wordNamed: boolean) => [...CRYPTO_LABELS].filter(([symbol]) => CRYPTO_WORD_NAMED.has(symbol) === wordNamed).map(([, name]) => name).join(' ');
const CRYPTO_COIN_CUES = tokenizeForMatch(`${coinNames(false)} ${[...CRYPTO_ALIASES.values()].join(' ')}`);
const CRYPTO_WORD_NAMED_CUES = tokenizeForMatch(coinNames(true));
// Every other ticker ("sol", "link", "doge") counts only from the current turn
// beside a crypto cue: a crypto word, coin or token, a coin's name, or a
// $TICKER, which is its own cue (#12108 review). "coin" and "token" gate
// tickers only; alone they do not list the leading coins.
const CRYPTO_NOUN_TOKENS = tokenizeForMatch(`${CRYPTO_WORDS} coin coins token tokens`);
const TRACKED_COIN_TERMS: ReadonlySet<string> = new Set(
  [...CRYPTO_LABELS].flatMap(([symbol, name]) => [symbol.toLowerCase(), name.toLowerCase()]),
);
const CASHTAG = /\$([A-Za-z]{2,10})\b/g;
// "PEPE crypto": a capitalised ticker right before a crypto noun names a coin,
// except on all-caps turns or common uppercase acronyms ("SEC crypto", "ETF crypto").
const TICKER_BEFORE_CRYPTO_NOUN = /\b([A-Za-z]{3,6})\s+(?:crypto\w*|coins?|tokens?)\b/gi;
const NON_CRYPTO_ACRONYMS: ReadonlySet<string> = new Set([
  'the', 'for', 'and', 'sec', 'etf', 'etfs', 'fed', 'usd', 'eur', 'gbp', 'jpy',
  'usa', 'ecb', 'imf', 'bis', 'cftc', 'fdic', 'occ', 'doj', 'irs', 'gdp', 'cpi',
  'ppi', 'fomc', 'esma', 'fatf', 'mica', 'otc', 'defi', 'nft', 'nfts', 'dao',
  'cbdc', 'ipo', 'esg',
]);

interface CryptoTurnCues {
  /** Tracked coins the current turn names by ticker. */
  tickers: ReadonlySet<string>;
  /** The current turn names a coin the seed does not track. */
  namesUntrackedCoin: boolean;
  hasCue: boolean;
}

function cryptoTurnCues(currentTurnTerms: string[], currentTurn: string): CryptoTurnCues {
  const cashtags = [...currentTurn.matchAll(CASHTAG)].map((m) => m[1]!.toLowerCase());
  const hasLowercase = /[a-z]/.test(currentTurn);
  const tickerShaped = hasLowercase
    ? [...currentTurn.matchAll(TICKER_BEFORE_CRYPTO_NOUN)]
      .map((m) => m[1]!)
      .filter((t) => t === t.toUpperCase())
      .map((t) => t.toLowerCase())
      .filter((t) => !NON_CRYPTO_ACRONYMS.has(t))
    : [];
  const hasCue = cashtags.length > 0
    || findMatchingKeywords(CRYPTO_NOUN_TOKENS, currentTurnTerms).length > 0
    || findMatchingKeywords(CRYPTO_COIN_CUES, currentTurnTerms).length > 0;
  const named = new Set([...cashtags, ...(hasCue ? currentTurnTerms : [])]);
  const tickers = new Set([...CRYPTO_LABELS.keys()].filter((symbol) => named.has(symbol.toLowerCase())));
  const namesUntrackedCoin = [...cashtags, ...tickerShaped].some((t) => !TRACKED_COIN_TERMS.has(t));
  return { tickers, namesUntrackedCoin, hasCue };
}

// The dollar index is a gold driver in market:gold-extended:v1 (seed-commodity-quotes.mjs).
const DXY_SYMBOL = 'DX-Y.NYB';
const DXY_WORDS = 'dxy dollar greenback';
const DXY_CUES = tokenizeForMatch(DXY_WORDS);

function namesCrypto(keywords: string[], currentTurnTerms: string[], currentTurn: string): boolean {
  return findMatchingKeywords(CRYPTO_COIN_CUES, keywords).length > 0 || findMatchingKeywords(CRYPTO_WORD_TOKENS, keywords).length > 0
    || cryptoTurnCues(currentTurnTerms, currentTurn).tickers.size > 0;
}

function namesDollarIndex(keywords: string[]): boolean {
  return findMatchingKeywords(DXY_CUES, keywords).length > 0;
}

function cryptoRows(payload: unknown): QuoteRow[] {
  return quoteRows(payload, CRYPTO_LABELS, false).map((row) => ({
    ...row,
    session: ', 24h change',
    searchText: `${row.label} ${CRYPTO_ALIASES.get(row.rawSymbol) ?? ''}`,
  }));
}

/**
 * The coins a question names, and only those: the seed drops a coin missing
 * upstream, and a neighbour's line must not stand in for it (#12108 review).
 * "crypto" with no coin named lists the seed's leading coins, unless the turn
 * names a coin the seed does not track.
 */
function selectCrypto(payload: unknown, keywords: string[], currentTurnTerms: string[] = keywords, currentTurn = ''): QuoteRow[] {
  const saysCrypto = findMatchingKeywords(CRYPTO_WORD_TOKENS, keywords).length > 0;
  const namesUnambiguousCoin = findMatchingKeywords(CRYPTO_COIN_CUES, keywords).length > 0;
  const cues = cryptoTurnCues(currentTurnTerms, currentTurn);
  const namesWordNamed = cues.hasCue
    && findMatchingKeywords(CRYPTO_WORD_NAMED_CUES, currentTurnTerms).length > 0;
  if (namesUnambiguousCoin || namesWordNamed || cues.tickers.size > 0) {
    const rows = cryptoRows(payload).filter((row) => {
      if (!CRYPTO_WORD_NAMED.has(row.rawSymbol)) return true;
      const tickerAlias = CRYPTO_ALIASES.get(row.rawSymbol);
      return namesWordNamed || (tickerAlias ? matches(tickerAlias, keywords) : false);
    }).map((row) => cues.tickers.has(row.rawSymbol) ? { ...row, searchText: `${row.searchText} ${row.rawSymbol}` } : row);
    return selectQuotes(rows, keywords, 0);
  }
  return saysCrypto && !cues.namesUntrackedCoin ? cryptoRows(payload).slice(0, MAX_NAMED_QUOTES) : [];
}

function dollarIndexRows(goldExtended: unknown): QuoteRow[] {
  const drivers = goldExtended && typeof goldExtended === 'object' ? (goldExtended as Record<string, unknown>).drivers : null;
  if (!Array.isArray(drivers)) return [];
  const dxy = drivers.find((d): d is Record<string, unknown> => !!d && typeof d === 'object' && (d as Record<string, unknown>).symbol === DXY_SYMBOL);
  const price = safeNum(dxy?.value);
  if (!dxy || !price) return [];
  return [{
    symbol: DXY_SYMBOL, rawSymbol: DXY_SYMBOL, label: 'US Dollar Index', sign: '', price, change: safeNum(dxy.changePct),
    priceAt: null, mayBeKept: false, spotDate: null, searchText: DXY_WORDS, aliasText: '',
  }];
}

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

// ── Quote session: which close a change belongs to (#12014) ─────────────────
//
// On Sunday 2026-12-06 "Why is the S&P 500 down today?" was answered "down
// 1.47% today", and the fall was blamed on a drone strike reported that
// weekend. The −1.47% was Friday's session; the block carried no quote time,
// and the system prompt said "as of Sun, 06 Dec". Each quote now names the
// session its change belongs to, as far as that can be proved:
// - US listings follow the NYSE calendar (getUsEquitySessionAt), holidays
//   included, so the close date is exact. A stock row carries its provider
//   observation time (`priceAt`, #12039), and its label names the session
//   that observation belongs to: a row kept from last-good is not today's.
// - Futures and FX: every venue the seed reads is shut from Friday 17:00 ET
//   to Sunday 17:00 ET. Only that weekend window is labelled; the last
//   session is the last NYSE trading day, which also skips Good Friday. A
//   provider quote time (`priceAt`, Brent/WTI/natural gas) is shown as is.
// - Other listings are labelled only on their local weekend, with no date:
//   their holidays are not tracked, and Tadawul trades on Sunday.
// The stock payload's `asOf` is not used: it stops advancing whenever one
// quote is retained from last-good (market-quote-refresh.cjs). A stock row
// with no `priceAt` (written before #12039, or by a provider that reports no
// time) makes no "today" claim during a session: it may be a kept row.

const US_INDEX_SYMBOLS = new Set(['^GSPC', '^DJI', '^IXIC', '^NDX', '^RUT', '^VIX', '^NYA', '^SOX']);

interface LocalWeek { timeZone: string; weekend: readonly string[] }
const SAT_SUN = ['Sat', 'Sun'] as const;
const week = (timeZone: string, weekend: readonly string[] = SAT_SUN): LocalWeek => ({ timeZone, weekend });

// Exchange suffix (as in EXCHANGE_SUFFIX_CURRENCY_SIGN) or non-US index
// symbol → the venue's time zone and weekend days.
const EXCHANGE_SUFFIX_WEEK: ReadonlyMap<string, LocalWeek> = new Map([
  ['.NS', week('Asia/Kolkata')],
  ['.SS', week('Asia/Shanghai')],
  ['.SZ', week('Asia/Shanghai')],
  ['.HK', week('Asia/Hong_Kong')],
  ['.SR', week('Asia/Riyadh', ['Fri', 'Sat'])],
  ['.T', week('Asia/Tokyo')],
  ['.TO', week('America/Toronto')],
  ['.SW', week('Europe/Zurich')],
  ['.MI', week('Europe/Rome')],
  ['.KS', week('Asia/Seoul')],
  ['.AE', week('Asia/Dubai')],
]);
const NON_US_INDEX_WEEK: ReadonlyMap<string, LocalWeek> = new Map([
  ['^HSI', week('Asia/Hong_Kong')],
  ['^NSEI', week('Asia/Kolkata')],
  ['^BSESN', week('Asia/Kolkata')],
  ['^FTSE', week('Europe/London')],
  ['^GDAXI', week('Europe/Berlin')],
  ['^FCHI', week('Europe/Paris')],
  ['^SSMI', week('Europe/Zurich')],
  ['^AEX', week('Europe/Amsterdam')],
  ['^IBEX', week('Europe/Madrid')],
  ['^N225', week('Asia/Tokyo')],
  ['^KS11', week('Asia/Seoul')],
  ['^TWII', week('Asia/Taipei')],
  ['^AXJO', week('Australia/Sydney')],
  ['^STI', week('Asia/Singapore')],
  ['^JKSE', week('Asia/Jakarta')],
  ['^BVSP', week('America/Sao_Paulo')],
  ['^GSPTSE', week('America/Toronto')],
  ['^MXX', week('America/Mexico_City')],
  ['^MERV', week('America/Argentina/Buenos_Aires')],
]);

const ET_FMT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', hourCycle: 'h23', weekday: 'short',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
});

function etClock(ms: number): { date: string; weekday: string; minutes: number } {
  const p: Record<string, string> = {};
  for (const part of ET_FMT.formatToParts(new Date(ms))) p[part.type] = part.value;
  return { date: `${p.year}-${p.month}-${p.day}`, weekday: p.weekday ?? '', minutes: Number(p.hour) * 60 + Number(p.minute) };
}

function shiftIsoDate(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T12:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The last NYSE trading day on or before `isoDate`. */
function lastUsTradingDateOnOrBefore(isoDate: string): string {
  let day = isoDate;
  for (let i = 0; i < 10 && !isUsEquityTradingDate(day); i += 1) day = shiftIsoDate(day, -1);
  return day;
}

/** "Fri 4 Dec" for a YYYY-MM-DD calendar date. */
function sessionDay(isoDate: string): string {
  const d = new Date(`${isoDate}T12:00:00.000Z`);
  return `${d.toLocaleDateString('en-GB', { weekday: 'short', timeZone: 'UTC' })} ${d.getUTCDate()} ${d.toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' })}`;
}

function sessionTime(ms: number): string {
  const d = new Date(ms);
  return `${sessionDay(d.toISOString().slice(0, 10))} ${d.toISOString().slice(11, 16)} UTC`;
}

/** "Sun 6 Dec 2026 16:45 UTC", the instant the block was built. */
function blockTime(ms: number): string {
  const iso = new Date(ms).toISOString();
  return `${sessionDay(iso.slice(0, 10))} ${iso.slice(0, 4)} ${iso.slice(11, 16)} UTC`;
}

/** The last completed US regular session's date, or null while one is in progress. */
function lastUsCloseDate(nowMs: number): string | null {
  const session = getUsEquitySessionAt(new Date(nowMs));
  if (session === 'regular') return null;
  const { date, minutes } = etClock(nowMs);
  // After a trading day's close the quote is that day's close; before its
  // open, and on a closed day, it is the previous trading day's.
  const closedToday = isUsEquityTradingDate(date) && (session === 'post' || (session === 'closed' && minutes >= 13 * 60));
  return closedToday ? date : lastUsTradingDateOnOrBefore(shiftIsoDate(date, -1));
}

function usMarketState(nowMs: number): string {
  const session = getUsEquitySessionAt(new Date(nowMs));
  return session === 'regular' ? 'market open' : session === 'pre' ? 'pre-market' : session === 'post' ? 'after hours' : 'market closed';
}

/**
 * The NYSE trading date whose session an observation belongs to. A trade
 * stamped after the bell, even a few seconds after, is that day's close; one
 * stamped before the open, or on a closed day, belongs to the previous session.
 */
function usSessionDateOf(observedMs: number): string {
  const { date, minutes } = etClock(observedMs);
  if (isUsEquityTradingDate(date) && minutes >= 9 * 60 + 30) return date;
  return lastUsTradingDateOnOrBefore(shiftIsoDate(date, -1));
}

/** A trade this close to the bell is the session's close. */
const CLOSE_TOLERANCE_MS = 5 * 60_000;

/**
 * The label for a US listing. With an observation time it names the session
 * the quote was observed in (#12039). Without one it follows the clock, except
 * that a row which may have been kept from last-good is never called today's.
 */
function usListingLabel(nowMs: number, priceAt: number | null, mayBeKept: boolean): string {
  const state = usMarketState(nowMs);
  const liveDate = lastUsCloseDate(nowMs) === null ? etClock(nowMs).date : null;
  if (priceAt === null) {
    if (liveDate === null) return `, ${sessionDay(lastUsCloseDate(nowMs) as string)} close; ${state}`;
    return mayBeKept ? `, quote time unknown; ${state}` : ' today; market open';
  }
  const observedDate = usSessionDateOf(priceAt);
  if (observedDate === liveDate) return ' today; market open';
  if (priceAt < usCloseInstant(observedDate) - CLOSE_TOLERANCE_MS) {
    return `, ${sessionDay(observedDate)} session as of ${new Date(priceAt).toISOString().slice(11, 16)} UTC; ${state}`;
  }
  return `, ${sessionDay(observedDate)} close; ${state}`;
}

/** 16:00 ET on `isoDate`, or 13:00 ET on an early-close day, as epoch ms. */
function usCloseInstant(isoDate: string): number {
  const [y, m, d] = isoDate.split('-').map(Number) as [number, number, number];
  const guess = Date.UTC(y, m - 1, d, 20, 0);
  // 13:30 ET is after the bell on an early-close day and mid-session otherwise.
  const at1330 = guess + (13 * 60 + 30 - etClock(guess).minutes) * 60_000;
  const closeMinutes = getUsEquitySessionAt(new Date(at1330)) === 'post' ? 13 * 60 : 16 * 60;
  return guess + (closeMinutes - etClock(guess).minutes) * 60_000;
}

// The production answers on 2026-12-06 that dated Friday's move correctly still
// gave a "3m ago" headline as its cause. Headline ages are relative, so the
// close is stated in the same terms: how long before this block it was.
function usCloseNote(nowMs: number): string {
  const closeDate = lastUsCloseDate(nowMs);
  if (closeDate === null) return '';
  const closeMs = usCloseInstant(closeDate);
  const hours = Math.max(0, Math.floor((nowMs - closeMs) / 3_600_000));
  const age = hours < 48 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
  return `The last US close was ${sessionTime(closeMs)}, ${age} ago: a headline published under ${age} ago, or dated after ${sessionDay(closeDate)}, came after it.`;
}

/** The last completed US regular session's close as epoch ms, or null while one is in progress. */
export function lastUsCloseMs(nowMs: number): number | null {
  const closeDate = lastUsCloseDate(nowMs);
  return closeDate === null ? null : usCloseInstant(closeDate);
}

// Branch answers on 2026-12-06 named Friday's close and still gave a 4h-old
// Hamas strike as its cause: the model does not compare ages with the close
// note. On a market question, news lines published after the close say so
// themselves. Other questions get no tag: a Japan risk answer repeated it.
const AFTER_CLOSE_TAG = 'after the last US close';

const MARKET_QUESTION_RE = /\b(markets?|stocks?|shares|equit(?:y|ies)|ind(?:ex|ices)|S&P|Dow|Nasdaq|futures|oil|Brent|WTI|crude|gold|silver|copper|commodit(?:y|ies)|yields?|bonds?|dollar|currenc(?:y|ies)|forex|FX|prices?|trad(?:e|es|ed|ing)|rall(?:y|ied)|sell-?off|VIX)\b/i;

// "Why is NVDA down?": a ticker names no market word (CodeRabbit, #12034
// review). Case sensitive, so the ticker must be written in capitals.
const TICKER_MOVE_RE = /\b[A-Z]{2,5}\b[^.?!\n]{0,40}?\b(?:down|up|fall(?:s|ing)?|fell|drop(?:s|ped|ping)?|ris(?:e|es|ing)|rose|jump(?:s|ed|ing)?|slid(?:e|es|ing)?|plung(?:e|es|ed|ing)|surg(?:e|es|ed|ing)|mov(?:e|es|ed|ing)|rall(?:y|ies|ied|ying))\b/;

/** Whether a question is about a market move, so its news lines carry the after-close tag. */
export function isMarketQuestion(text: string): boolean {
  return MARKET_QUESTION_RE.test(text) || TICKER_MOVE_RE.test(text);
}

function afterCloseTag(publishedMs: number | undefined, lastCloseMs: number | null): string {
  if (lastCloseMs === null || !publishedMs || !Number.isFinite(publishedMs)) return '';
  return publishedMs > lastCloseMs ? AFTER_CLOSE_TAG : '';
}

/** Minutes after midnight ET: Friday's close and Sunday's reopen. */
interface WeekendWindow { fridayClose: number; sundayOpen: number }

// CME (CL, NG, GC and the other =F quotes) closes Friday 17:00 ET and reopens
// Sunday 18:00 ET; ICE Brent closes 18:00 ET and reopens 20:00 ET (01:00
// London); spot FX trades from Sunday 17:00 ET (#12034 review).
const CME_WEEKEND: WeekendWindow = { fridayClose: 17 * 60, sundayOpen: 18 * 60 };
const WEEKEND_BY_SYMBOL = new Map<string, WeekendWindow>([['BZ=F', { fridayClose: 18 * 60, sundayOpen: 20 * 60 }]]);
const FX_WEEKEND: WeekendWindow = { fridayClose: 17 * 60, sundayOpen: 17 * 60 };

/** "Fri 4 Dec close; market closed" while the quote's venue is shut for the weekend. */
function futuresWeekendLabel(rawSymbol: string, nowMs: number, priceAt: number | null, spotDate: string | null): string | null {
  const window = WEEKEND_BY_SYMBOL.get(rawSymbol) ?? (rawSymbol.endsWith('=X') ? FX_WEEKEND : CME_WEEKEND);
  const { date, weekday, minutes } = etClock(nowMs);
  const inWindow = (weekday === 'Fri' && minutes >= window.fridayClose)
    || weekday === 'Sat'
    || (weekday === 'Sun' && minutes < window.sundayOpen);
  if (!inWindow) return null;
  const friday = shiftIsoDate(date, weekday === 'Fri' ? 0 : weekday === 'Sat' ? -1 : -2);
  const closeDate = spotDate ?? (priceAt !== null ? etClock(priceAt).date : lastUsTradingDateOnOrBefore(friday));
  return `, ${sessionDay(closeDate)} close; market closed`;
}

function localWeekFor(rawSymbol: string): LocalWeek | undefined {
  const byIndex = NON_US_INDEX_WEEK.get(rawSymbol);
  if (byIndex) return byIndex;
  const dot = rawSymbol.lastIndexOf('.');
  return dot > 0 ? EXCHANGE_SUFFIX_WEEK.get(rawSymbol.slice(dot)) : undefined;
}

// A plain ticker (AAPL, BRK-B, BRK.B, an ADR such as TSM) is a US listing; an
// exchange suffix or a caret index outside US_INDEX_SYMBOLS is not.
function isUsListing(rawSymbol: string): boolean {
  if (US_INDEX_SYMBOLS.has(rawSymbol)) return true;
  return !rawSymbol.startsWith('^') && !/[=.][A-Za-z]{2,}$/.test(rawSymbol) && !/=[A-Z]$/.test(rawSymbol);
}

/** The session note rendered after a quote's change, or '' when none can be proved. */
function quoteSessionLabel(row: QuoteRow, nowMs: number): string {
  const { rawSymbol, priceAt, spotDate } = row;
  if (rawSymbol.endsWith('=F') || rawSymbol.endsWith('=X') || rawSymbol === DXY_SYMBOL) {
    const weekend = futuresWeekendLabel(rawSymbol, nowMs, priceAt, spotDate);
    if (weekend) return weekend;
    if (spotDate !== null) return `, daily spot for ${sessionDay(spotDate)}`;
    return priceAt !== null ? `, quoted ${sessionTime(priceAt)}` : '';
  }
  const local = localWeekFor(rawSymbol);
  if (local) {
    const weekday = new Date(nowMs).toLocaleDateString('en-US', { weekday: 'short', timeZone: local.timeZone });
    return local.weekend.includes(weekday) ? ', last session; market closed for the weekend' : '';
  }
  return isUsListing(rawSymbol) ? usListingLabel(nowMs, priceAt, row.mayBeKept) : '';
}

interface QuoteRow {
  symbol: string;
  rawSymbol: string;
  label: string;
  /** Currency sign rendered before the price; empty for an index or a rate. */
  sign: string;
  price: number;
  change: number;
  /** Provider observation time, when the seed records one (`priceAt`). */
  priceAt: number | null;
  /** The stock payload keeps a missed symbol's last-good row (market-quote-refresh.cjs); the commodity payload does not. */
  mayBeKept: boolean;
  /**
   * A daily spot observation's date (`priceBasis: 'spot'`). Alpha Vantage
   * stores the date as UTC midnight, which in New York is the evening before.
   */
  spotDate: string | null;
  /** Symbol and label: the instrument's own names. */
  searchText: string;
  /** Words shared with other instruments ("oil", "european"); they rank after the own names. */
  aliasText: string;
  /** A fixed note on what the change covers, in place of a session label. */
  session?: string;
}

function quoteRows(payload: unknown, labels: ReadonlyMap<string, string> | null, mayBeKept: boolean): QuoteRow[] {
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
    const aliasText = (INSTRUMENT_ALIASES.get(rawSymbol) ?? []).join(' ');
    const observedAt = typeof quote.priceAt === 'number' && Number.isFinite(quote.priceAt) && quote.priceAt > 0 ? quote.priceAt : null;
    const spotDate = observedAt !== null && quote.priceBasis === 'spot' ? new Date(observedAt).toISOString().slice(0, 10) : null;
    const priceAt = spotDate === null ? observedAt : null;
    rows.push({ symbol, rawSymbol, label, sign: quoteCurrencySign(rawSymbol), price, change, priceAt, mayBeKept, spotDate, searchText: `${symbol} ${label}`, aliasText });
  }
  return rows;
}

function matches(text: string, keywords: string[]): boolean {
  return findMatchingKeywords(tokenizeForMatch(text), keywords).length > 0;
}

/**
 * Quotes the question names first (capped), then the seed's leading quotes.
 * An instrument named by its own symbol or label ranks ahead of one matched by
 * a shared alias, so "ASML compared with European stocks" keeps ASML when the
 * seven European indices come first in the seed (#12108 review).
 */
function selectQuotes(rows: QuoteRow[], keywords: string[], defaultCount: number): QuoteRow[] {
  const own = keywords.length > 0 ? rows.filter((r) => matches(r.searchText, keywords)) : [];
  const aliased = keywords.length > 0 ? rows.filter((r) => !own.includes(r) && matches(r.aliasText, keywords)) : [];
  const named = [...own, ...aliased].slice(0, MAX_NAMED_QUOTES);
  const rest = rows.filter((r) => !named.includes(r));
  return [...named, ...rest.slice(0, defaultCount)];
}

function formatQuote(row: QuoteRow, nowMs: number | undefined): string {
  const name = row.label ? `${row.label} (${row.symbol})` : row.symbol;
  const session = row.session ?? (nowMs === undefined ? '' : quoteSessionLabel(row, nowMs));
  return `${name} ${row.sign}${row.price.toFixed(2)} (${formatChange(row.change)}${session})`;
}

/**
 * `nowMs` is the instant the context is built, the same one as its timestamp.
 * With it, the block opens with that time and each quote names the session its
 * change belongs to (#12014); without it the block is unlabelled.
 */
export function buildMarketData(
  stocks: unknown,
  commodities: unknown,
  keywords: string[] = [],
  nowMs?: number,
  { crypto, goldExtended, currentTurnTerms, currentTurn }: { crypto?: unknown; goldExtended?: unknown; currentTurnTerms?: string[]; currentTurn?: string } = {},
): string {
  const parts: string[] = [];
  const format = (row: QuoteRow) => formatQuote(row, nowMs);

  const stockLines = selectQuotes(quoteRows(stocks, null, true), keywords, DEFAULT_EQUITY_QUOTES).map(format);
  if (stockLines.length) parts.push(`Equities: ${stockLines.join(', ')}`);

  // DXY sits after every commodity, so it is never one of the default quotes.
  const commRows = [...quoteRows(commodities, COMMODITY_LABELS, false), ...dollarIndexRows(goldExtended)];
  const commLines = selectQuotes(commRows, keywords, DEFAULT_COMMODITY_QUOTES).map(format);
  if (commLines.length) parts.push(`Commodities: ${commLines.join(', ')}`);

  const cryptoLines = selectCrypto(crypto, keywords, currentTurnTerms, currentTurn).map(format);
  if (cryptoLines.length) parts.push(`Crypto: ${cryptoLines.join(', ')}`);

  if (!parts.length) return '';
  if (nowMs !== undefined) {
    const closeNote = usCloseNote(nowMs);
    parts.unshift(`As of ${blockTime(nowMs)}.${closeNote ? ` ${closeNote}` : ''}`);
  }
  return `Market Data:\n${parts.join('\n')}`;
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

function formatEuGasStorageAggregate(data: unknown): string | undefined {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined;
  const d = data as Record<string, unknown>;
  if (d.unavailable === true) return undefined;
  if (typeof d.fillPct !== 'number' || !Number.isFinite(d.fillPct) || d.fillPct <= 0 || d.fillPct > 100) {
    return undefined;
  }
  const details: string[] = [];
  if (typeof d.fillPctChange1d === 'number' && Number.isFinite(d.fillPctChange1d)) {
    const change = Math.abs(d.fillPctChange1d) < 0.005 ? 0 : d.fillPctChange1d;
    details.push(`${change > 0 ? '+' : ''}${change.toFixed(2)} pp 1d`);
  }
  const trend = sanitizeForPromptLine(safeStr(d.trend));
  // The seeder writes 'unknown' when it has no consecutive-day reading.
  if (trend && trend !== 'unknown') details.push(trend);
  const date = sanitizeForPromptLine(safeStr(d.updatedAt));
  if (date) details.push(`as of ${date}`);
  return `EU-wide: ${d.fillPct.toFixed(1)}%${details.length > 0 ? ` (${details.join(', ')})` : ''}`;
}

async function buildGasStorage(): Promise<string | undefined> {
  try {
    const [euResult, countriesResult] = await Promise.allSettled([
      getCachedJson(EU_GAS_STORAGE_KEY, true),
      getCachedJson(GAS_STORAGE_COUNTRIES_KEY, true),
    ]);

    const euSummary = euResult.status === 'fulfilled'
      ? formatEuGasStorageAggregate(euResult.value)
      : undefined;

    const countries = countriesResult.status === 'fulfilled' && Array.isArray(countriesResult.value)
      ? countriesResult.value
      : [];

    const entries: Array<{ label: string; fillPct: number; trend?: string }> = [];
    if (countries.length > 0) {
      await Promise.allSettled(
        countries.map(async (iso2) => {
          if (typeof iso2 !== 'string' || !iso2) return;
          try {
            const data = await getCachedJson(`${GAS_STORAGE_KEY_PREFIX}${iso2}`, true);
            if (data && typeof data === 'object' && !Array.isArray(data)) {
              const d = data as Record<string, unknown>;
              if (typeof d.fillPct === 'number' && Number.isFinite(d.fillPct) && d.fillPct >= 0 && d.fillPct <= 100) {
                // Both the payload fields and the seeded countries-list fallback are
                // Redis-derived, so every path goes through sanitizeForPromptLine.
                const rawIso2 = safeStr(d.iso2) || iso2;
                const label = sanitizeForPromptLine(safeStr(d.countryName))
                  || sanitizeForPromptLine(displayNameForIso2(rawIso2) ?? '')
                  || sanitizeForPromptLine(safeStr(d.iso2))
                  || sanitizeForPromptLine(iso2);
                if (!label) return;
                entries.push({
                  label,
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
    }

    const lowestLine = entries.length > 0
      ? `Lowest countries: ${entries
        .sort((a, b) => a.fillPct - b.fillPct)
        .slice(0, 5)
        .map((e) => `${e.label}: ${e.fillPct.toFixed(1)}%${e.trend ? ` (${e.trend})` : ''}`)
        .join(', ')}`
      : undefined;

    if (!euSummary && !lowestLine) return undefined;
    if (euSummary && lowestLine) return `${euSummary} | ${lowestLine}`;
    if (euSummary) return euSummary;
    return `EU-wide: unavailable | ${lowestLine}`;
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

// Keywords that explicitly ask about one of the materialized GDELT topics.
// When a question names a topic directly (e.g. "cyber" under Market focus),
// that topic joins the scope and its headlines receive a topic-match boost so
// curated topic articles are not crowded out by stray word matches elsewhere.
const GDELT_TOPIC_KEYWORDS: Readonly<Record<(typeof ALL_TOPIC_IDS)[number], ReadonlySet<string>>> = {
  cyber: new Set([
    'cyber', 'cybersecurity', 'cyberattack', 'cyberattacks', 'cyberthreat', 'cyberthreats',
    'cybercrime', 'cyberwarfare', 'cyberdefense', 'cyberespionage',
    'ransomware', 'malware', 'phishing', 'botnet', 'botnets', 'ddos',
  ]),
  sanctions: new Set(['sanction', 'sanctions', 'sanctioned', 'ofac', 'embargo', 'embargoes']),
  nuclear: new Set(['nuclear', 'uranium', 'enrichment', 'warhead', 'warheads']),
  maritime: new Set(['maritime', 'shipping', 'tanker', 'tankers', 'chokepoint', 'chokepoints', 'vessel', 'vessels']),
  military: new Set(['military', 'troops', 'airstrike', 'airstrikes', 'missile', 'missiles', 'warship', 'warships']),
  intelligence: new Set(['espionage', 'intelligence']),
};

function requestedGdeltTopics(keywords: readonly string[]): Set<string> {
  const topics = new Set<string>();
  for (const kw of keywords) {
    const lower = kw.toLowerCase();
    for (const topicId of ALL_TOPIC_IDS) {
      if (GDELT_TOPIC_KEYWORDS[topicId].has(lower)) topics.add(topicId);
    }
  }
  return topics;
}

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
  /** Set on a market question outside a US session: newer lines are tagged (#12014). */
  lastCloseMs: number | null = null,
  names?: ReadonlySet<string>,
  scope?: GeoScope,
): string {
  return composeLiveHeadlines(payload, domainFocus, keywords, nowMs, undefined, lastCloseMs, names, scope).text;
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
  lastCloseMs: number | null = null,
  names?: ReadonlySet<string>,
  scope?: GeoScope,
): LiveHeadlines {
  return composeLiveHeadlines(payload, domainFocus, keywords, nowMs, { numbered, revokedUrls }, lastCloseMs, names, scope);
}

function composeLiveHeadlines(
  payload: unknown,
  domainFocus: string,
  keywords: string[],
  nowMs: number,
  numbering?: LiveHeadlineNumbering,
  lastCloseMs: number | null = null,
  names?: ReadonlySet<string>,
  scope?: GeoScope,
): LiveHeadlines {
  const none: LiveHeadlines = { text: '', citations: [] };
  if (!payload || typeof payload !== 'object') return none;
  const rawTopics = (payload as { topics?: unknown }).topics;
  if (!Array.isArray(rawTopics)) return none;

  const snapshotFetchedAt = Date.parse(safeStr((payload as { fetchedAt?: unknown }).fetchedAt));
  const requestedTopics = requestedGdeltTopics(keywords);
  const inScope = new Set<string>([...(DOMAIN_TOPIC_IDS[domainFocus] ?? ALL_TOPIC_IDS), ...requestedTopics]);

  // As for a matched article: when lines are numbered, a `[n]` in feed text
  // becomes `(n)`, so only the prefix below reads as a number.
  const promptLine = (value: unknown) => (numbering
    ? neutralizeCitationMarkers(sanitizeForPromptLine(stripFormatControls(safeStr(value))))
    : sanitizeForPromptLine(safeStr(value)));

  // `dated`: `at` is the article's own seendate, not a fetch-time fallback.
  const candidates: Array<{
    title: string;
    source: string;
    topic: string;
    at: number;
    dated: boolean;
    titleScore: number;
    topicMatch: boolean;
    raw: SeededGdeltArticle;
  }> = [];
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
      const scoringTitle = stripSourceSuffix(title);
      const kwScore = keywords.length > 0 ? scoreArticle(scoringTitle, keywords, true, names) : 0;
      const placeScore = scope && hasGeoScope(scope) ? matchPlaces(scope, scoringTitle, undefined).score : 0;
      candidates.push({
        title,
        // Sanitized like the title: the #3724 policy at the top of this file is
        // that ALL feed-derived text reaching the system prompt is sanitized,
        // and the source domain is feed-derived. (`topic` is not — it can only
        // be one of the ids in the allowlist above.)
        source: promptLine(rawArticle.source).slice(0, 40),
        topic: topicId,
        at,
        dated: Number.isFinite(seenAt),
        titleScore: kwScore + placeScore,
        topicMatch: requestedTopics.has(topicId),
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
  const rankDiff = (a: (typeof candidates)[number], b: (typeof candidates)[number]) =>
    (b.titleScore - a.titleScore) || (Number(b.topicMatch) - Number(a.topicMatch)) || (b.at - a.at);
  for (const candidate of candidates) {
    const titleKey = candidate.title.toLowerCase();
    const prev = byTitle.get(titleKey);
    if (!prev || rankDiff(prev, candidate) > 0) {
      byTitle.set(titleKey, candidate);
    }
  }
  const deduped = [...byTitle.values()];

  // Keyword matches lead; topic preference breaks ties and never makes an
  // unrelated headline (e.g. a "cyber grooming" crime story in the cyber GDELT
  // bucket) qualify alongside keyword-matched cybersecurity headlines. When no
  // headline matches by keyword, fall back to the requested topic before
  // falling back to all recent articles in scope.
  const keywordMatched = deduped.filter((c) => c.titleScore > 0);
  const topicMatched = keywordMatched.length === 0 ? deduped.filter((c) => c.topicMatch) : [];
  const pool = keywordMatched.length > 0 ? keywordMatched : topicMatched.length > 0 ? topicMatched : deduped;

  const selected = pool
    .sort(rankDiff)
    .slice(0, MAX_LIVE_HEADLINES);

  const citations: AnalystCitation[] = [];
  const lines = selected.map((c) => {
    // An undated article's age is the fetch's: say so, so it is not read as
    // published after the close.
    const age = c.dated ? formatHeadlineAge(c.at, nowMs) : `fetched ${formatHeadlineAge(c.at, nowMs)}, publication time unknown`;
    const meta = [c.source, c.topic, age, c.dated ? afterCloseTag(c.at, lastCloseMs) : ''].filter(Boolean).join(', ');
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
  nowMs: number,
  lastCloseMs: number | null,
  numbering?: LiveHeadlineNumbering,
  names?: ReadonlySet<string>,
  scope?: GeoScope,
): LiveHeadlines {
  try {
    return composeLiveHeadlines(payload, domainFocus, keywords, nowMs, numbering, lastCloseMs, names, scope);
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
  // the headline (#12012), and cyber/cybersecurity terms match the security
  // compound family. Forecast and market rows keep the exact word: with
  // expansion, "electricity prices" would pull in "Oil price impact from … Hormuz".
  // A name is not a plural: "Hamas" is not "Hama", "Texas" not "Texan".
  const hits = keywords.filter((keyword) => (
    findMatchingKeywords(tokens, [...retrievalKeywordVariants(keyword, matchSingular, names)]).length > 0
  )).length;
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
  const terms = dropGenericQuestionWords(
    extractKeywords(normalizeRetrievalQuery(scoped ? fullScope.residualQuery : query), Number.POSITIVE_INFINITY),
  );
  return { scope, scoped, keywords: terms.slice(0, MAX_KEYWORDS), names: capitalizedNames(query) };
}

// A bare "Why?" or "How so?", "why is it…", "its score", "that country", and a
// "there" that is a place. Not the dummy "it" of "Is it safe to invest in oil?"
// or "Why is it risky to invest in oil?", nor the existential "there" of
// "Are there other countries…" or "There could be a recession?".
const REFERS_BACK = new RegExp([
  /^(?:and |so |but )?(?:why|how come|how so|explain(?: that| why)?)(?: is that| so(?: high| low)?)?\W*$/.source,
  /^(?:and |so |but )?why (?:is|was|does|did|has) it\b(?! (?:so |too |very |really |more |less )?(?:risky|safe|hard|difficult|easy|possible|impossible|important|useful|worthwhile|better|worse|common|rare|expensive|cheap|dangerous|wise|smart|foolish|necessary|advisable) to\b)/.source,
  /\bits (?:score|instability|rank(?:ing)?|rating|risk)\b/.source,
  /\b(?:that|this|the same) (?:country|place|nation)\b/.source,
].join('|'), 'i');
const INVERTED_THERE_PRE_RE = /\b(?:is|are|was|were|will|would|could|should|might|may|can|has|have|had|be)\s+$/i;
const CLAUSE_INITIAL_THERE_PRE_RE = /(?:^|[,;:]\s+|\b(?:if|whether|that|because|while|when|where|since|though|although|and|but|or|so|think|believe|know|hear|heard|say|said|told|doubt|fear|hope|expect|predict|suspect|assume|imagine|suppose|wonder|means?|shows?|suggests?|seems?)\s+)$/i;
const EXISTENTIAL_THERE_MODAL_BE_RE = /^(?:['’](?:ll|d)\s+be\b|\s+(?:will|would|could|should|might|may|can|cannot|must|won['’]t|wouldn['’]t|couldn['’]t|shouldn['’]t|can['’]t)(?:\s+not)?\s+(?:be|have\s+been)\b|\s+(?:has|have|had|hasn['’]t|haven['’]t|hadn['’]t)\s+been\b)/i;
const EXISTENTIAL_THERE_POST_RE = /^(?:['’](?:s|re|ll|d|ve)\b|\s+(?:is|are|was|were|be|been|has|have|had|will|would|could|should|might|may|can|cannot|must|seems?|appears?|remains?|exists?|isn['’]t|aren['’]t|wasn['’]t|weren['’]t|won['’]t|wouldn['’]t|couldn['’]t|shouldn['’]t|can['’]t|hasn['’]t|haven['’]t|hadn['’]t)\b)/i;

function hasLocativeThere(text: string): boolean {
  for (const match of text.matchAll(/\bthere\b/gi)) {
    const before = text.slice(0, match.index!);
    const after = text.slice(match.index! + match[0].length);
    if (INVERTED_THERE_PRE_RE.test(before)) continue;
    if (EXISTENTIAL_THERE_MODAL_BE_RE.test(after)) continue;
    if (CLAUSE_INITIAL_THERE_PRE_RE.test(before) && EXISTENTIAL_THERE_POST_RE.test(after)) continue;
    return true;
  }
  return false;
}
const MAX_REFER_BACK_WORDS = 12;

/**
 * The country a text names first. The geo resolver reads each name whole
 * ("Guinea Bissau" is not Guinea) and lists English names in text order, but
 * after them the names in another language: one of those comes first only
 * when no English name precedes it.
 */
function firstCountryNamed(text: string): string | null {
  const localized = extractLocalizedCountries(text);
  const english = resolveGeoScope(localized.firstStart < 0 ? text : text.normalize('NFC').slice(0, localized.firstStart)).countries[0];
  return english?.code ?? localized.codes[0] ?? null;
}

/**
 * A name the geo resolver reads back as this one country, to carry it into a
 * follow-up's scope. A display label is not always one: "Trinidad & Tobago"
 * reads as no country and "Macao SAR China" as two (review on #12107).
 */
export function countryScopeName(code: string): string | null {
  const label = countryDisplayName(code)?.replace(/\s*&\s*/g, ' and ');
  return [label, ...countryMentionTerms(code).names].find((name) => {
    const countries = name ? resolveGeoScope(name).countries : [];
    return countries.length === 1 && countries[0]!.code === code;
  }) ?? null;
}

/**
 * "Which country has the highest instability score?" then "Why?": the
 * country is named only in the answer (#12105). A short follow-up that refers
 * back, in a conversation whose own turns name no place, takes the first
 * country that answer names, never every country it mentions.
 */
function countryAnswerLedWith(currentTurn: string, query: string, prevAssistantTurn: string | undefined): string | null {
  if (!prevAssistantTurn) return null;
  const trimmed = currentTurn.trim();
  if (trimmed.split(/\s+/).length > MAX_REFER_BACK_WORDS || (!REFERS_BACK.test(trimmed) && !hasLocativeThere(trimmed))) return null;
  if (hasGeoScope(resolveGeoScope(query))) return null;
  const code = firstCountryNamed(prevAssistantTurn);
  return code ? countryScopeName(code) : null;
}

export function selectRelevantArticles(
  items: DigestItem[],
  query: string,
  currentTurn?: string,
  lastCloseMs: number | null = null,
): RelevantArticles {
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
    const utcDate = formatCitationDate(item.publishedAt, 'UTC');
    const meta = [source, utcDate ? `${utcDate} UTC` : '', afterCloseTag(item.publishedAt, lastCloseMs)].filter(Boolean).join(', ');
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

async function searchDigest(query: string, currentTurn: string | undefined, lastCloseMs: number | null): Promise<RelevantArticles> {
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
  return selectRelevantArticles(items, query, currentTurn, lastCloseMs);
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
    from?: number;
    to?: number;
    limit: number;
    cursor?: string;
  }) => Promise<{ records: IntelHistoryRecordView[]; partial: boolean; nextCursor?: string } | null>;
}

export interface AssembleAnalystContextOptions {
  routingDecisionPromise?: Promise<AiRoutingDecision>;
  /** Injectable test hook to bypass live OpenRouter/Convex/Redis calls. */
  intelHistoryFetcher?: IntelHistoryFetcher;
  /** Injectable test hook to bypass live Yahoo/Redis daily-candle calls (#12097). */
  stockHistoryFetcher?: StockHistoryFetcher;
  /** Caller principal for the per-user daily Yahoo provider-work quota (#12097). */
  stockTechnicalsQuotaUserId?: string | null;
  /** The conversation's earlier user turns, oldest first: a run of place-only follow-ups keeps its dataset. */
  priorUserTurns?: readonly string[];
  /** The most recent assistant answer, used to resolve tickers on follow-up technical questions (#12097). */
  prevAssistantTurn?: string;
  /** Caller abort signal for request-scoped retrieval helpers (e.g. non-English query translation). */
  signal?: AbortSignal;
  /** Fired if a retrieval-time LLM call (such as query translation) reaches a provider. */
  onProviderAccepted?: () => void;
  /** Keep optional background cache writes alive past response completion on Vercel Edge. */
  waitUntil?: (promise: Promise<unknown>) => void;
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
export function buildIntelHistory(
  records: readonly IntelHistoryRecordView[],
  limit: number = INTEL_HISTORY_LIMIT,
): string {
  if (!Array.isArray(records) || records.length === 0) return '';
  const lines: string[] = [];
  for (const rec of records.slice(0, limit)) {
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

// ── Timeline questions (#12015) ──────────────────────────────────────────────

const DAY_MS = 86_400_000;
const TIMELINE_DEFAULT_DAYS = 7;
const TIMELINE_MAX_DAYS = 30;
const TIMELINE_MAX_SLICES = 10;
const TIMELINE_PAGE_LIMIT = 40;
const TIMELINE_PAGES_PER_SLICE = 2;
const TIMELINE_EVENTS_PER_SLICE = 3;
const TIMELINE_MAX_LINES = TIMELINE_MAX_SLICES * TIMELINE_EVENTS_PER_SLICE;

const NUMBER_WORDS: Readonly<Record<string, number>> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18,
  nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};
const UNIT_DAYS: Readonly<Record<string, number>> = { hour: 1 / 24, day: 1, week: 7, fortnight: 14, month: 30 };
const COUNTED_WINDOW_RE = new RegExp(
  String.raw`\b(?:past|last|previous|recent|over the|in the|for the)\s+(?:few\s+)?(\d{1,3}|${Object.keys(NUMBER_WORDS).join('|')})\s+(hour|day|week|fortnight|month)s?\b`,
);
const BARE_WINDOW_RE = /\b(?:past|last|previous|this)\s+(day|week|fortnight|month)\b/;

function timelineWindowDays(question: string): number {
  const text = question.toLowerCase();
  const counted = COUNTED_WINDOW_RE.exec(text);
  const bare = counted ? null : BARE_WINDOW_RE.exec(text);
  let days = TIMELINE_DEFAULT_DAYS;
  if (counted) {
    const count = /^\d+$/.test(counted[1]!) ? Number(counted[1]) : NUMBER_WORDS[counted[1]!]!;
    days = count * UNIT_DAYS[counted[2]!]!;
  } else if (bare) {
    days = UNIT_DAYS[bare[1]!]!;
  }
  return Math.min(TIMELINE_MAX_DAYS, Math.max(UNIT_DAYS.hour!, days));
}

// Whole UTC days keep the read cache keys stable; the oldest one is partial,
// so a "past 48 hours" read at 01:00 UTC still reaches 48 hours back.
function timelineSlices(days: number, nowMs: number): Array<{ from: number; to: number }> {
  const end = Math.floor(nowMs / DAY_MS) * DAY_MS + DAY_MS - 1;
  const windowStart = Math.floor((nowMs - days * DAY_MS) / DAY_MS) * DAY_MS;
  const spanDays = (end + 1 - windowStart) / DAY_MS;
  const sliceDays = Math.ceil(spanDays / TIMELINE_MAX_SLICES);
  const slices = Math.ceil(spanDays / sliceDays);
  return Array.from({ length: slices }, (_, i) => ({
    from: Math.max(windowStart, end + 1 - (i + 1) * sliceDays * DAY_MS),
    to: end - i * sliceDays * DAY_MS,
  }));
}

const CODE_ONLY_TITLE_RE = /^GDELT \d+(?:\s|$)/;

function isTitledEvent(rec: IntelHistoryRecordView | null | undefined): boolean {
  const title = safeStr(rec?.title).trim();
  return Boolean(title) && !CODE_ONLY_TITLE_RE.test(title);
}

function distinctTimelineEvents(
  records: readonly IntelHistoryRecordView[],
  seenUrls: Set<string>,
): IntelHistoryRecordView[] {
  const titled = records.filter(isTitledEvent);
  const firstReport = new Map<string, IntelHistoryRecordView>();
  for (const rec of titled) {
    const url = safeStr(rec.sourceUrl);
    const earlier = firstReport.get(url);
    if (url && (!earlier || safeNum(rec.occurredAt) < safeNum(earlier.occurredAt))) firstReport.set(url, rec);
  }
  const candidates = titled.filter((rec) => {
    const url = safeStr(rec.sourceUrl);
    return !url || (!seenUrls.has(url) && firstReport.get(url) === rec);
  });

  const kept: IntelHistoryRecordView[] = [];
  const seenStories: Story[] = [];
  const keptDays = new Set<number>();
  for (const newDaysOnly of [true, false]) {
    for (const rec of candidates) {
      if (kept.length >= TIMELINE_EVENTS_PER_SLICE) break;
      const day = Math.floor(safeNum(rec.occurredAt) / DAY_MS);
      if (kept.includes(rec) || (newDaysOnly && keptDays.has(day))) continue;
      const story = toStory(stripSourceSuffix(safeStr(rec.title).trim()));
      if (seenStories.some((seen) => seen.title === story.title || isSameStory(seen, story))) continue;
      seenStories.push(story);
      keptDays.add(day);
      kept.push(rec);
    }
  }
  for (const rec of titled) {
    const url = safeStr(rec.sourceUrl);
    if (url) seenUrls.add(url);
  }
  return kept;
}

async function readTimelineSlice(
  iso2: string,
  domain: string | undefined,
  from: number,
  to: number,
  fetcher: IntelHistoryFetcher | undefined,
): Promise<IntelHistoryRecordView[]> {
  // Pages are read by country and narrowed to the domain here: a domain-scoped
  // read scans that domain across every country before filtering by country,
  // so a busy day elsewhere could use up the page budget.
  const scope = { country: iso2, from, to, limit: TIMELINE_PAGE_LIMIT };
  const readPage = (cursor: string) => (
    fetcher
      ? (fetcher.timeline ?? intelHistoryTimeline)({ ...scope, ...(cursor ? { cursor } : {}) })
      : cacheSuccessfulHistoryRead(
          'timeline-page',
          { domain: '', ...scope, cursor },
          () => intelHistoryTimeline({ ...scope, cursor }),
        )
  );
  const records: IntelHistoryRecordView[] = [];
  let cursor = '';
  for (let page = 0; page < TIMELINE_PAGES_PER_SLICE; page += 1) {
    const result = await readPage(cursor);
    if (!result) break;
    records.push(...(domain ? result.records.filter((rec) => rec?.domain === domain) : result.records));
    if (!result.nextCursor || records.filter(isTitledEvent).length >= TIMELINE_EVENTS_PER_SLICE) break;
    cursor = result.nextCursor;
  }
  return records;
}

async function retrieveTimelineHistory(
  iso2: string,
  domain: string | undefined,
  question: string,
  fetcher: IntelHistoryFetcher | undefined,
): Promise<string | undefined> {
  const days = timelineWindowDays(question);
  const nowMs = Date.now();
  const cutoff = nowMs - days * DAY_MS;
  const slices = timelineSlices(days, nowMs);
  const pages = await Promise.allSettled(slices.map(({ from, to }) => readTimelineSlice(iso2, domain, from, to, fetcher)));
  const seenUrls = new Set<string>();
  const oldestFirst = [...pages].reverse();
  const events = oldestFirst.flatMap((page) => (
    page.status === 'fulfilled'
      ? distinctTimelineEvents(page.value.filter((rec) => safeNum(rec?.occurredAt) >= cutoff), seenUrls)
      : []
  ));
  if (events.length === 0) return undefined;
  events.sort((a, b) => safeNum(a.occurredAt) - safeNum(b.occurredAt));
  return buildIntelHistory(events, TIMELINE_MAX_LINES) || undefined;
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
    const fetcher = options.intelHistoryFetcher;

    // The timeline note calls every history record an event of the window, so
    // undated precedents from the search below must not stand in for them.
    if (asksForTimeline(rawQuery)) {
      return iso2 ? await retrieveTimelineHistory(iso2, historyDomain, rawQuery, fetcher) : undefined;
    }

    const normalizedQuery = normalizeQueryText(rawQuery);
    const canEmbed = routingDecision !== null && queryEmbeddingDenial(routingDecision) === null;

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

export type AnalystContextSourceField = keyof Omit<AnalystContext, 'timestamp' | 'degraded' | 'activeSources' | 'marketReadErrors'>;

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
  const labels = SOURCE_LABELS
    .filter(([field]) => Boolean(ctx[field]) && isDomainSectionIncluded(field, domainFocus))
    .map(([, label]) => label);
  // The question chose these, so no focus hides them. A block that failed to
  // load is in the prompt as a notice, not as a source.
  for (const block of ctx.datasetBlocks ?? []) if (block.loaded) labels.push(block.label);
  if (ctx.stockTechnicalsLoaded) labels.push('StockAnalysis');
  return labels;
}

// ── Energy questions (#12021) ────────────────────────────────────────────────
//
// Under the All focus the global energy blocks (generation mix, coal and TTF
// spot, gas storage, electricity prices, energy news, SPR, refinery runs) load
// only for a question about energy, as buildMarketData quotes only the
// instruments a question names: loaded for every question, TTF gas and German
// storage turned up in Japan risk and internet-outage answers. Whole words, so "turmoil" is not "oil"; "power" and
// "gas" count only in an energy phrase ("power grid", not "power struggle";
// not "tear gas"). Some French, Spanish, German and Arabic words too, since the
// panel takes questions in any language. An explicit focus keeps its own sets.

const ENERGY_WORDS = new Set([
  'energy', 'oil', 'crude', 'brent', 'wti', 'petroleum', 'petrol', 'gasoline', 'diesel', 'fuel', 'fuels',
  'natgas', 'lng', 'lpg', 'ttf', 'coal', 'electricity', 'grid', 'grids', 'blackout', 'blackouts',
  'refinery', 'refineries', 'refining', 'spr', 'opec', 'hormuz', 'tanker', 'tankers', 'pipeline', 'pipelines',
  'commodity', 'commodities', 'kerosene', 'renewable', 'renewables', 'solar', 'hydropower', 'hydroelectric', 'geothermal',
  // French, Spanish, Portuguese, German
  'petrole', 'gaz', 'energie', 'energetique', 'electricite', 'carburant', 'carburants', 'charbon', 'raffinerie',
  'petroleo', 'energia', 'electricidad', 'eletricidade', 'combustible', 'combustibles', 'erdol', 'erdgas', 'strom', 'kohle',
  'renouvelable', 'renouvelables', 'renovable', 'renovables', 'renovavel', 'renovaveis', 'erneuerbare',
]);
const POWER_NOUNS = new Set(['plant', 'plants', 'grid', 'grids', 'outage', 'outages', 'cut', 'cuts', 'station', 'stations', 'price', 'prices', 'supply', 'sector', 'generation', 'shortage', 'shortages']);
// "wind" alone is weather or politics; before these it is power.
const WIND_NOUNS = new Set(['power', 'farm', 'farms', 'turbine', 'turbines', 'generation']);
const NOT_FUEL_GAS = new Set(['tear', 'nerve', 'poison', 'mustard', 'chlorine', 'sarin', 'toxic', 'greenhouse']);
// Arabic attaches articles and prefixes, so these match inside a word.
const ENERGY_FRAGMENTS = ['نفط', 'بترول', 'غاز', 'طاقة', 'كهرباء', 'وقود'];

export function asksAboutEnergy(question: string): boolean {
  const tokens = question
    .normalize('NFKD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  for (let i = 0; i < tokens.length; i += 1) {
    const word = tokens[i]!;
    if (ENERGY_WORDS.has(word)) return true;
    if (word === 'power' && POWER_NOUNS.has(tokens[i + 1] ?? '')) return true;
    if (word === 'wind' && WIND_NOUNS.has(tokens[i + 1] ?? '')) return true;
    if ((word === 'gas' || word === 'gases') && !NOT_FUEL_GAS.has(tokens[i - 1] ?? '')) return true;
  }
  return ENERGY_FRAGMENTS.some((fragment) => question.includes(fragment));
}

async function readMarketBootstrap(key: string): Promise<CacheReadResult> {
  const read = await readCachedJson(key, true);
  if (read.status === 'error') logCacheReadError(key, read.error);
  return read;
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
    crypto: 'market:crypto:v1',
    goldExtended: 'market:gold-extended:v1',
    macroSignals: 'economic:macro-signals:v1',
    predictions: 'prediction:markets-bootstrap:v1',
    energyExposure: 'energy:exposure:v1:index',
  };

  const resolvedDomain = domainFocus ?? 'all';
  // Shares `searchDigest`'s read of the suppression set (it is memoized).
  const revokedRead = readRevokedUrlSet().catch(() => null);
  // Start unconditional Redis reads alongside non-English query translation
  // (#12012) so a cache miss on translation overlaps with the core reads.
  const coreReadsPromise = Promise.allSettled([
    getCachedJson(keys.insights, true),
    getCachedJson(keys.riskScores, true),
    getCachedJson(keys.marketImplications, true),
    getCachedJson(keys.forecasts, true),
    readMarketBootstrap(keys.stocks),
    readMarketBootstrap(keys.commodities),
    getCachedJson(keys.macroSignals, true),
    getCachedJson(keys.predictions, true),
    readLiveHeadlinesPayload(),
    getCachedJson(INVESTIGATIONS_INDEX_KEY, true),
  ]);

  // The data router runs beside the core reads and translation (#12102) on
  // single-turn queries and English conversations. When a multi-turn thread
  // carries a non-English turn, wait for translation first so a follow-up like
  // "Et au Japon ?" or "What about Canada?" after French turns makes one
  // router call on the resolved subject instead of firing and discarding a
  // speculative call (which also avoids burning Pro quota on a discarded pick).
  const routeOptions = {
    signal: options?.signal,
    onProviderAccepted: options?.onProviderAccepted,
    waitUntil: options?.waitUntil,
  };
  const fallbackPrevTurn = currentTurn && userQuery && userQuery.startsWith(currentTurn) && userQuery.length > currentTurn.length
    ? userQuery.slice(currentTurn.length).trim()
    : '';
  const hasPriorTurn = Boolean(options?.priorUserTurns?.length) || Boolean(fallbackPrevTurn);
  const hasNonEnglishTurn = (currentTurn !== undefined && isNonEnglishQuestion(currentTurn))
    || Boolean(options?.priorUserTurns?.some((t) => isNonEnglishQuestion(t)))
    || (fallbackPrevTurn.length > 0 && isNonEnglishQuestion(fallbackPrevTurn));
  const deferRouteUntilTranslated = hasPriorTurn && hasNonEnglishTurn;
  const typedRoutePromise = deferRouteUntilTranslated
    ? null
    : routeDataTools(
      routingQuestion(userQuery, currentTurn, options?.priorUserTurns),
      options?.routingDecisionPromise,
      routeOptions,
    );

  const { effectiveQuery, effectiveCurrentTurn, effectivePriorUserTurns } = await resolveRetrievalQueries(
    userQuery,
    currentTurn,
    options?.routingDecisionPromise,
    options?.priorUserTurns,
    { signal: options?.signal, onProviderAccepted: options?.onProviderAccepted },
  );

  const dataRoutePromise = typedRoutePromise
    ?? routeDataTools(
      routingQuestion(effectiveQuery, effectiveCurrentTurn, effectivePriorUserTurns),
      options?.routingDecisionPromise,
      routeOptions,
    );

  // Every term, not the retrieval cap: the instrument a long question names
  // may sit past its eighth content word.
  const instrumentTerms = effectiveQuery ? extractKeywords(effectiveQuery, Number.POSITIVE_INFINITY) : [];
  const currentTurnTerms = effectiveCurrentTurn
    ? extractKeywords(effectiveCurrentTurn, Number.POSITIVE_INFINITY)
    : instrumentTerms;
  const currentTurnText = effectiveCurrentTurn || effectiveQuery || '';

  // Under All, only an energy question (this turn or the one before) gets the global energy blocks (#12021).
  const energyDomain = (domains: string[]) =>
    domains.includes(resolvedDomain) && (resolvedDomain !== 'all' || asksAboutEnergy(effectiveQuery ?? ''));

  const needsEnergyExposure = energyDomain(['geo', 'economic', 'all']);
  const needsSpotEnergy = energyDomain(['economic', 'geo', 'all']);
  const needsGasStorage = energyDomain(['geo', 'economic', 'all']);
  const needsElectricity = energyDomain(['economic', 'all']);
  const needsEnergyIntel = energyDomain(['economic', 'geo', 'all']);
  const needsSpr = energyDomain(['economic', 'all']);
  const needsRefinery = energyDomain(['economic', 'all']);

  // The focus country (#12010), in order: the one this turn names ("How is
  // Japan doing?" over an open Lebanon brief is about Japan); else geoContext,
  // the brief open in the panel; else one carried from the prior turn. With
  // two or more named countries there is no single focus.
  // A refer-back follow-up reads as if it named the country its previous answer led with (#12105).
  const answerCountry = effectiveQuery && effectiveCurrentTurn
    ? countryAnswerLedWith(effectiveCurrentTurn, effectiveQuery, options?.prevAssistantTurn)
    : null;
  const scopeQuery = answerCountry ? `${effectiveQuery} ${answerCountry}` : effectiveQuery;
  const scopeTurn = answerCountry ? `${effectiveCurrentTurn} ${answerCountry}` : effectiveCurrentTurn;
  const question = scopeQuery ? resolveQuestionScope(scopeQuery, scopeTurn) : undefined;
  const headlineKeywords = question?.keywords ?? [];
  const headlineScope = question?.scoped ? question.scope : undefined;
  const askedIso2 = question?.scope.countries.map((c) => c.code) ?? [];
  const currentIso2 = scopeTurn ? resolveQuestionScope(scopeTurn).scope.countries.map((c) => c.code) : askedIso2;
  const geoIso2 = geoContext && /^[A-Z]{2}$/i.test(geoContext) ? geoContext.toUpperCase() : null;
  const onlyOne = (codes: string[]): string | null => (codes.length === 1 ? codes[0]! : null);
  const iso2 = currentIso2.length > 0 ? onlyOne(currentIso2) : geoIso2 ?? onlyOne(askedIso2);
  // The focus country's own energy data stays with any question about it (#12010):
  // it describes that country, unlike the global blocks above.
  const needsProductSupply = iso2 != null && new Set(['economic', 'geo', 'all']).has(resolvedDomain);
  const needsGasFlows = iso2 != null && new Set(['economic', 'geo', 'all']).has(resolvedDomain);
  const needsOilStocksCover = iso2 != null && new Set(['economic', 'all']).has(resolvedDomain);
  const needsElectricityMix = iso2 != null && new Set(['economic', 'geo', 'all']).has(resolvedDomain);
  const needsSiteImagery = isOrbitalWatchEnabled() && new Set(['geo', 'military', 'all']).has(resolvedDomain);

  // One instant for the prompt's "as of", the quotes' session labels and the
  // news lines' ages and after-close tags.
  const nowMs = Date.now();
  // The current turn decides: after "Why is Brent down?", "Give me Japan's
  // risk picture" is not a market question, but "What drove that move?",
  // which names no place of its own, continues it (#12034 review).
  const turn = effectiveCurrentTurn ?? effectiveQuery ?? '';
  const continuesMarketTurn = effectiveCurrentTurn !== undefined && effectiveQuery !== undefined && effectiveQuery !== effectiveCurrentTurn
    && !hasGeoScope(resolveGeoScope(effectiveCurrentTurn)) && isMarketQuestion(effectiveQuery);
  const lastCloseMs = isMarketQuestion(turn) || continuesMarketTurn ? lastUsCloseMs(nowMs) : null;

  const [
    [
      insightsResult,
      riskResult,
      marketImplResult,
      forecastsResult,
      stocksResult,
      commoditiesResult,
      macroResult,
      predResult,
      headlinesResult,
      investigationsResult,
    ],
    [
      energyExposureResult,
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
      datasetBlocksResult,
      stockTechnicalsResult,
      cryptoResult,
      goldExtendedResult,
    ],
  ] = await Promise.all([
    coreReadsPromise,
    Promise.allSettled([
      needsEnergyExposure ? getCachedJson(keys.energyExposure, true) : Promise.resolve(null),
      scopeQuery ? searchDigest(scopeQuery, scopeTurn, lastCloseMs) : Promise.resolve(noRelevantArticles()),
      needsGasStorage ? buildGasStorage() : Promise.resolve(undefined),
      needsElectricity ? buildElectricityPrices() : Promise.resolve(undefined),
      needsEnergyIntel ? buildEnergyIntelligence() : Promise.resolve(undefined),
      needsSpr ? buildSprLevel() : Promise.resolve(undefined),
      needsRefinery ? buildRefineryUtil() : Promise.resolve(undefined),
      needsProductSupply ? buildProductSupply(iso2!) : Promise.resolve(undefined),
      needsGasFlows ? buildGasFlows(iso2!) : Promise.resolve(undefined),
      needsOilStocksCover ? buildOilStocksCover(iso2!) : Promise.resolve(undefined),
      needsElectricityMix ? buildElectricityMix(iso2!) : Promise.resolve(undefined),
      needsSiteImagery ? buildWatchedSiteImagery(iso2, effectiveQuery ?? '') : Promise.resolve(undefined),
      retrieveIntelHistory(iso2, resolvedDomain, effectiveQuery, effectiveCurrentTurn, options),
      loadDatasetBlocksWithRoute({
        ids: resolveDatasetIntents(effectiveQuery, effectiveCurrentTurn, resolvedDomain, effectivePriorUserTurns),
        route: dataRoutePromise,
        scope: question?.scope ?? null,
        question: datasetSelectionQuestion(effectiveQuery, effectiveCurrentTurn, effectivePriorUserTurns, answerCountry),
      }),
      loadAnalystStockTechnicals({
        currentTurn: effectiveCurrentTurn ?? effectiveQuery ?? '',
        prevAssistantTurn: options?.prevAssistantTurn,
        prevUserTurn: effectivePriorUserTurns?.[effectivePriorUserTurns.length - 1],
        priorUserTurns: effectivePriorUserTurns,
        nowMs,
        signal: options?.signal,
        quotaUserId: options?.stockTechnicalsQuotaUserId,
        fetchHistory: options?.stockHistoryFetcher,
      }),
      namesCrypto(instrumentTerms, currentTurnTerms, currentTurnText) ? readMarketBootstrap(keys.crypto) : Promise.resolve(null),
      namesDollarIndex(instrumentTerms) ? readMarketBootstrap(keys.goldExtended) : Promise.resolve(null),
    ]),
  ]);

  const get = (r: PromiseSettledResult<unknown>) =>
    r.status === 'fulfilled' ? r.value : null;

  const getOptStr = (r: PromiseSettledResult<unknown>): string | undefined => {
    if (r.status !== 'fulfilled') return undefined;
    return typeof r.value === 'string' ? r.value : undefined;
  };

  const getReadHit = (r: PromiseSettledResult<CacheReadResult | null>): unknown =>
    r.status === 'fulfilled' && r.value?.status === 'hit' ? r.value.value : null;

  const marketReadEntries: Array<[string, PromiseSettledResult<CacheReadResult | null>]> = [
    [keys.stocks, stocksResult],
    [keys.commodities, commoditiesResult],
    [keys.crypto, cryptoResult],
    [keys.goldExtended, goldExtendedResult],
  ];
  const marketReadErrors = marketReadEntries
    .filter(([, r]) => r.status === 'rejected' || r.value?.status === 'error')
    .map(([key]) => key);

  const coreResults: PromiseSettledResult<unknown>[] = [
    insightsResult, riskResult, marketImplResult, forecastsResult,
    macroResult, predResult,
  ];
  if (needsEnergyExposure) coreResults.push(energyExposureResult);
  const stocksData = getReadHit(stocksResult);
  const commoditiesData = getReadHit(commoditiesResult);
  const failCount =
    coreResults.filter((r) => r.status === 'rejected' || !r.value).length +
    (stocksData ? 0 : 1) +
    (commoditiesData ? 0 : 1);
  const siteImagery = siteImageryResult.status === 'fulfilled'
    ? siteImageryResult.value as SiteImageryBlock | undefined
    : undefined;
  const relevantArticles = relevantArticlesResult.status === 'fulfilled'
    ? relevantArticlesResult.value as RelevantArticles
    : noRelevantArticles();

  // Numbered only when the suppression set was read: a Top Event's or a live
  // headline's link goes to the panel, so it fails closed like the matched
  // articles.
  const revoked = await revokedRead;
  const worldBrief = revoked?.readable
    ? buildCitableWorldBrief(get(insightsResult), relevantArticles.citations, revoked.urls, nowMs, lastCloseMs)
    : { text: buildWorldBrief(get(insightsResult), nowMs, lastCloseMs), citations: [] };
  // As `analystCitations` decides it: the brief is citable where its section
  // is shown beside the articles whose numbers it may reuse.
  const articlesShown = isDomainSectionIncluded('relevantArticles', resolvedDomain);
  const briefShown = isDomainSectionIncluded('worldBrief', resolvedDomain) && (articlesShown || relevantArticles.citations.length === 0);
  const liveHeadlines = buildLiveHeadlines(
    get(headlinesResult),
    resolvedDomain,
    headlineKeywords,
    nowMs,
    lastCloseMs,
    revoked?.readable
      ? {
          numbered: [...relevantArticles.citations, ...worldBrief.citations],
          shown: [...(articlesShown ? relevantArticles.citations : []), ...(briefShown ? worldBrief.citations : [])],
          revokedUrls: revoked.urls,
        }
      : undefined,
    question?.names,
    headlineScope,
  );

  const ctx: AnalystContext = {
    timestamp: new Date(nowMs).toUTCString(),
    worldBrief: worldBrief.text,
    riskScores: buildRiskScores(get(riskResult), geoIso2 ? [...askedIso2, geoIso2] : askedIso2),
    marketImplications: buildMarketImplications(get(marketImplResult)),
    forecasts: buildForecasts(get(forecastsResult), question),
    marketData: buildMarketData(stocksData, commoditiesData, instrumentTerms, nowMs, {
      crypto: getReadHit(cryptoResult),
      goldExtended: getReadHit(goldExtendedResult),
      currentTurnTerms,
      currentTurn: currentTurnText,
    }),
    macroSignals: buildMacroSignals(get(macroResult)),
    energyExposure: buildEnergyExposure(get(energyExposureResult)),
    coalSpotPrice: needsSpotEnergy ? buildSpotCommodityLine(commoditiesData, 'MTF=F', 'Newcastle coal', '$', '/t') : '',
    gasSpotTtf:    needsSpotEnergy ? buildSpotCommodityLine(commoditiesData, 'TTF=F', 'TTF gas', '€')            : '',
    predictionMarkets: buildPredictionMarkets(get(predResult), question),
    liveHeadlines: liveHeadlines.text,
    relevantArticles: relevantArticles.text,
    articleCitations: relevantArticles.citations,
    briefCitations: worldBrief.citations,
    briefNumbered: Boolean(revoked?.readable),
    headlineCitations: liveHeadlines.citations,
    activeSources: [],
    degraded: failCount > 4 || marketReadErrors.length > 0,
    ...(marketReadErrors.length > 0 ? { marketReadErrors } : {}),
    gasStorage: getOptStr(gasStorageResult),
    electricityPrices: getOptStr(electricityResult),
    energyIntelligence: getOptStr(energyIntelResult),
    sprLevel: getOptStr(sprResult),
    refineryUtil: getOptStr(refineryResult),
    productSupply: getOptStr(productSupplyResult),
    gasFlows: getOptStr(gasFlowsResult),
    oilStocksCover: getOptStr(oilStocksCoverResult),
    electricityMix: getOptStr(electricityMixResult),
    watchedSiteImagery: siteImagery?.text,
    imageryCredits: siteImagery?.credits,
    intelHistory: getOptStr(intelHistoryResult),
    activeInvestigations: buildActiveInvestigations(get(investigationsResult), iso2) || undefined,
    datasetBlocks: datasetBlocksResult.status === 'fulfilled' ? datasetBlocksResult.value : [],
    dataRoute: await dataRoutePromise,
    stockTechnicals: stockTechnicalsResult.status === 'fulfilled' ? stockTechnicalsResult.value?.text : undefined,
    stockTechnicalsLoaded: stockTechnicalsResult.status === 'fulfilled' ? Boolean(stockTechnicalsResult.value?.loaded) : false,
  };

  ctx.activeSources = buildActiveSources(ctx, resolvedDomain);

  return ctx;
}
