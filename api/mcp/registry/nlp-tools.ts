/**
 * On-demand NLP intelligence utilities (issue #5697): classify_event,
 * extract_entities, get_news_clusters, get_keyword_spikes, and verify_claim
 * (#9092), which matches a claim to the same digest clusters.
 *
 * Split out of rpc-tools.ts so the registry file stays a registry: these four
 * tools carry real domain logic — a digest anti-corruption layer, entity
 * aggregation, and direct knowledge of the story-accumulator key layout — that
 * has its own reasons to change, independent of the procurement, brief,
 * flight, and China-signal tools.
 *
 * Appended after RPC_TOOLS in the merged registry, so tools/list ordering for
 * every pre-existing tool is unchanged.
 */

import { readJsonFromUpstash, redisPipeline, setCachedData } from '../../_upstash-json.js';
import { extractEntitiesFromTitle } from '../../../shared/entity-extraction-core.js';
import { getEntityById } from '../../../shared/entity-registry.js';
import {
  DEFAULT_MIN_SPIKE_COUNT,
  DEFAULT_SPIKE_MULTIPLIER,
  computeKeywordSpikesFromStories,
  extractEntities as extractPatternEntities,
} from '../../../shared/keyword-spike-core.js';
import { clusterNewsCore, protoThreatLevelToLabel, topClusterKeywords } from '../../../shared/news-clustering-core.js';
import { tokenize, tokenizeAnyScript } from '../../../shared/text-analysis-core.js';
import type { NewsItemCore } from '../../../shared/news-clustering-core.js';
import { NEWS_POOL_LAYOUT } from '../../../shared/news-pool-layout.generated';
import { getSourceProvenanceState } from '../../../shared/source-provenance.js';
import { OUTLET_PROFILE_OUTPUT_PROPERTIES, OUTLET_PROFILE_REQUIRED, withOutletProfile } from '../../../server/_shared/outlet-profile';
import { computeCredibilityScore } from '../../../shared/news-credibility.js';
import { declaredSourceTier, getSourceTier } from '../../../server/_shared/source-tiers';
import {
  CORROBORATION_OUTPUT_SCHEMA,
  DECLARED_TIER_SCHEMA,
  PUBLISHER_ROSTER_OUTPUT_PROPERTIES,
  assessCorroboration,
  evidenceFromCluster,
  publisherRoster,
  toCorroborationJson,
  toPublisherRosterJson,
} from '../../../server/_shared/corroboration';
import { CLAIM_CARD_MAX_HEADLINES, CLAIM_CARD_STATES, CLAIM_MAX_CHARS, buildClaimCard } from '../../../server/_shared/claim-match';
import { FACT_CHECK_CAVEAT, FACT_CHECK_LABEL } from '../../../server/_shared/fact-checks';
import { lookupFactChecks, type FactCheckLookup } from '../../../server/_shared/fact-check-search';
import { searchClaimPool } from '../../../server/worldmonitor/news/v1/search-claim-headlines';
import {
  PHYSICAL_CLAIM_STATES,
  PHYSICAL_VERDICT_CAVEAT,
} from '../../../shared/physical-corroboration';
import {
  runVerifyClaimPhysical,
  validateVerifyClaimPhysicalInput,
  type ValidatedVerifyClaimPhysicalInput,
} from '../../../server/worldmonitor/news/v1/verify-claim-physical';
import { buildAuthHeaders } from '../auth';
import { fetchMcpDownstream } from '../downstream';
import { assertToolFetchOk } from '../billing-denial';
import { argStr, argStrList, ciIncludes } from '../filters';
import { McpSourceUnavailableError } from '../source-unavailable';
import type { ToolDef, McpToolExecutionContext } from '../types';

// ── #5697 on-demand NLP intelligence utilities ──────────────────────────────
// Four deterministic (classify_event excepted — enum-validated LLM) utilities
// over the shared NLP cores. Hard input caps keep the arbitrary-text surface
// bounded; all four are standard quota-consuming tools/call tools.

const CLASSIFY_TEXT_MAX_CHARS = 500; // mirrors the classify-event handler's own clip
const CLASSIFY_CATEGORIES = [
  'conflict', 'protest', 'disaster', 'diplomatic', 'economic',
  'terrorism', 'cyber', 'health', 'environmental', 'military',
  'crime', 'infrastructure', 'tech', 'general',
];
const CLASSIFY_LEVELS = ['critical', 'high', 'medium', 'low', 'info'];
const CLASSIFY_SEVERITIES = [
  'SEVERITY_LEVEL_HIGH', 'SEVERITY_LEVEL_MEDIUM', 'SEVERITY_LEVEL_LOW',
];
const EXTRACT_TEXT_MAX_CHARS = 2048; // issue #5697's 2 KB arbitrary-text cap
// How long a tool waits for the digest, counted from the tool's start. A cold
// list-feed-digest answers ~15 s after its request starts: its 14 s fetcher
// timeout (DIGEST_RESPONSE_TIMEOUT_MS) ends the build and it serves the stale
// fallback. 18 s covers that with 3 s for network and assembly. The rest of
// the 25 s Edge first-byte ceiling (7 s) is the MCP request's own work: auth,
// rate limit and quota reservation before the tool (a few Redis round trips),
// then parsing and clustering after it. A digest slower than this (its own
// response deadline is 22 s) is reported as a retryable source outage.
const NLP_DIGEST_TIMEOUT_MS = 18_000;
const NLP_UA = 'worldmonitor-mcp-edge/1.0';
/** verify_claim's published fact-checks (#9094): cited ratings, never a WorldMonitor verdict. */
type FactCheckBlock = { state: FactCheckLookup['state']; label: string; caveat: string; items: FactCheckLookup['factChecks'] };

/**
 * Published fact-checks for the claim: the same lookup SearchFactChecks
 * serves /verify, run in-process so it is not a second billed downstream
 * request. Never fails the tool: a lookup that did not run is `unavailable`
 * or `not-configured`, which says nothing about whether a fact-check exists.
 */
async function factCheckBlock(claim: string): Promise<FactCheckBlock> {
  const { state, factChecks } = await lookupFactChecks(claim);
  return { state, label: FACT_CHECK_LABEL, caveat: FACT_CHECK_CAVEAT, items: factChecks };
}
const NLP_DIGEST_SOURCE_MAX_BYTES = 160;
const NLP_DIGEST_TITLE_MAX_BYTES = 512;
const NLP_DIGEST_LINK_MAX_BYTES = 2_048;
// Lead text for same-copy detection (#9095): it compares the first ~60 words.
const NLP_DIGEST_SNIPPET_MAX_BYTES = 2_048;
const NLP_DIGEST_METADATA_MAX_BYTES = 64;
const NLP_DIGEST_NOTE_MAX_BYTES = 2_048;
const KEYWORD_SPIKE_BASELINE_MS = 48 * 60 * 60 * 1000; // digest:accumulator retention
const KEYWORD_SPIKE_CACHE_TTL_S = 600;
const KEYWORD_SPIKE_MAX_STORIES = 800;
const KEYWORD_SPIKE_MAX_STORED = 25;
const KEYWORD_SPIKE_LINK_MAX_BYTES = 384;
const DIGEST_ACCUMULATOR_KEY_MCP = 'digest:accumulator:v1:full:en';

// `variant` is the original single-edition selector (full or tech) and stays
// as an alias of `editions`. Edition category keys and the content languages
// come from the generated news pool layout, so they cannot drift from the
// catalog the digest builds from.
const NLP_DIGEST_VARIANTS = ['full', 'tech'] as const;
type NlpDigestVariant = typeof NLP_DIGEST_VARIANTS[number];
const NEWS_EDITIONS = Object.keys(NEWS_POOL_LAYOUT.editions);
const ALL_DIGEST_CATEGORIES = [...new Set(Object.values(NEWS_POOL_LAYOUT.editions).flat())];
const NEWS_LANGUAGE_LIMIT = 8;
const DIGEST_CATEGORY_DESC =
  'Feed category to keep; it must belong to one of the selected editions. Categories by edition: '
  + Object.entries(NEWS_POOL_LAYOUT.editions).map(([edition, categories]) => `${edition}: ${categories.join(', ')}`).join('; ')
  + '. Echoed as `category` in the result; an unknown value yields headlineCount 0 and a `note` listing categories present in the current digest.';
const NEWS_SCOPE_INPUT_PROPERTIES = {
  languages: {
    type: 'array',
    items: { type: 'string', enum: [...NEWS_POOL_LAYOUT.languages] },
    maxItems: NEWS_LANGUAGE_LIMIT,
    uniqueItems: true,
    description: 'Content languages of the headline pool to read (ISO 639-1). Each language is processed on its own and titles stay untranslated. Omitted means English only.',
  },
  editions: {
    type: 'array',
    items: { type: 'string', enum: NEWS_EDITIONS },
    maxItems: NEWS_EDITIONS.length,
    uniqueItems: true,
    description: 'Dashboard editions whose headline pools to read, e.g. finance or energy. Pass this or variant, not both: the call errors unless editions is exactly [variant]. Omitted means the variant edition, full by default.',
  },
} as const;
const NLP_DIGEST_COVERAGE_STATES = ['complete', 'partial', 'stale', 'unavailable'] as const;
type NlpDigestCoverageState = typeof NLP_DIGEST_COVERAGE_STATES[number];
const NEWS_SCOPE_OUTPUT_PROPERTIES = {
  languages: { type: 'array', items: { type: 'string' }, description: 'Applied languages; present when languages or editions were passed.' },
  editions: { type: 'array', items: { type: 'string' }, description: 'Applied editions; present when languages or editions were passed.' },
  poolCoverage: {
    type: 'object',
    description: 'Present on reads beyond one English edition. state is complete, partial (some sources were not cached; never read partial as quiet), stale or unavailable; cells lists each edition and language read.',
    properties: {
      state: { type: 'string', enum: [...NLP_DIGEST_COVERAGE_STATES] },
      cells: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            edition: { type: 'string' }, language: { type: 'string' },
            state: { type: 'string', enum: ['complete', 'partial', 'stale', 'missing'] },
            items: { type: 'number' }, staleAgeSeconds: { type: 'number' },
          },
        },
      },
    },
  },
} as const;

const SOURCE_PROVENANCE_REQUIRED = [
  'risk', 'type', 'riskDeclared', 'typeDeclared', 'riskReviewed', 'typeReviewed', 'knownBiases', 'summary',
  ...OUTLET_PROFILE_REQUIRED,
];
const SOURCE_PROVENANCE_PROPERTIES = {
  risk: { type: 'string' }, type: { type: 'string' },
  riskDeclared: { type: 'boolean' }, typeDeclared: { type: 'boolean' },
  riskReviewed: { type: 'boolean' }, typeReviewed: { type: 'boolean' },
  stateAffiliated: { type: 'string' }, note: { type: 'string' },
  knownBiases: {
    type: 'array',
    items: { type: 'string' },
    description: 'Curated perspective labels. Recorded for few sources: empty means not assessed, not neutral.',
  },
  summary: { type: 'string', description: 'Every provenance fact as short fixed-order clauses in one string; includes "Perspective: none recorded." when no label exists.' },
  ...OUTLET_PROFILE_OUTPUT_PROPERTIES,
};

/**
 * The claim card with each headline's outlet profile. buildClaimCard stays
 * profile-free because the /verify page bundles it and the outlet table would ride along.
 */
function claimCardWithOutletProfiles(...args: Parameters<typeof buildClaimCard>) {
  const card = buildClaimCard(...args);
  return { ...card, headlines: card.headlines.map((headline) => withOutletProfile(headline.source, headline)) };
}

function nlpTruncateUtf8(value: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (const character of value) {
    const codePoint = character.codePointAt(0)!;
    const characterBytes = codePoint <= 0x7f
      ? 1
      : codePoint <= 0x7ff
        ? 2
        : codePoint <= 0xffff
          ? 3
          : 4;
    if (bytes + characterBytes > maxBytes) break;
    bytes += characterBytes;
    end += character.length;
  }
  return end === value.length ? value : value.slice(0, end);
}

function nlpClampInt(value: unknown, min: number, max: number, fallback: number): number {
  return Number.isInteger(value)
    ? Math.min(max, Math.max(min, value as number))
    : fallback;
}

function patternEntityKind(value: string): 'cve' | 'apt' | 'fin' | 'leader' {
  if (/^cve-/i.test(value)) return 'cve';
  if (/^apt\d+$/i.test(value)) return 'apt';
  if (/^fin\d+$/i.test(value)) return 'fin';
  return 'leader';
}

type NlpDigestRawItem = {
  source?: string; title?: string; snippet?: string; link?: string; publishedAt?: number;
  isAlert?: boolean; credibilityScore?: number; corroborationCount?: number;
  threat?: { level?: string; category?: string; confidence?: number; source?: string };
};

type NlpDigestCategoryGroup = {
  items?: NlpDigestRawItem[];
};


const NLP_DIGEST_COVERAGE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'state',
    'servedItems',
    'servedPublishers',
    'feedsCompleted',
    'feedsTotal',
    'categoriesCompleted',
    'categoriesTotal',
    'missingCategories',
    'stale',
    'staleAgeSeconds',
    'staleReason',
  ],
  properties: {
    state: {
      type: 'string',
      enum: [...NLP_DIGEST_COVERAGE_STATES],
      description: 'Coverage state for the digest attempt: complete, partial, stale, or unavailable.',
    },
    servedItems: { type: 'integer', minimum: 0, description: 'Headlines served in this response.' },
    servedPublishers: { type: 'integer', minimum: 0, description: 'Distinct normalized publishers served.' },
    feedsCompleted: { type: 'integer', minimum: 0 },
    feedsTotal: { type: 'integer', minimum: 0 },
    categoriesCompleted: { type: 'integer', minimum: 0 },
    categoriesTotal: { type: 'integer', minimum: 0 },
    missingCategories: {
      type: 'array',
      maxItems: 12,
      items: { type: 'string' },
      description: 'Digest categories that did not complete in the current attempt.',
    },
    stale: { type: 'boolean', description: 'True when the response serves retained content from an earlier attempt.' },
    staleAgeSeconds: {
      type: 'integer',
      minimum: 0,
      description: 'Age of the replayed content since acceptance, in seconds. 0 when the digest is fresh.',
    },
    staleReason: {
      type: 'string',
      description: 'Why retained content is served: empty-rebuild, build-error, or gate-held. Empty when fresh.',
    },
  },
} as const;

/** A digest item with the language and editions a pool read reports. */
type NlpNewsItem = NewsItemCore & { language?: string; editions?: string[] };

type NlpPoolCoverage = {
  state: 'complete' | 'partial' | 'stale' | 'unavailable';
  cells: Array<{ edition: string; language: string; state: string; items: number; staleAgeSeconds: number }>;
};

/**
 * What to read. One English edition goes to the public digest exactly as
 * before; any other language or several editions go to ListNewsPool.
 * `echo` is set when the caller passed languages or editions, so the result
 * reports them; a call without them returns what it always did.
 */
type NlpNewsScope = { languages: string[]; editions: string[]; echo: boolean };

function isPoolScope(scope: NlpNewsScope): boolean {
  return scope.editions.length > 1 || scope.languages.length !== 1 || scope.languages[0] !== 'en';
}

/** Validates languages, editions and the variant alias. */
function resolveNlpNewsScope(params: Record<string, unknown>): NlpNewsScope | { error: string } {
  const languages = [...new Set(argStrList(params.languages))].sort();
  const editions = [...new Set(argStrList(params.editions))];
  if (languages.length > NEWS_LANGUAGE_LIMIT || languages.some((lang) => !NEWS_POOL_LAYOUT.languages.includes(lang))) {
    return { error: `languages must be at most ${NEWS_LANGUAGE_LIMIT} of: ${NEWS_POOL_LAYOUT.languages.join(', ')}` };
  }
  if (editions.some((edition) => !NEWS_EDITIONS.includes(edition))) {
    return { error: `editions must be from: ${NEWS_EDITIONS.join(', ')}` };
  }
  const variant = resolveNlpDigestVariant(params.variant);
  if (!variant) return { error: `variant must be one of: ${NLP_DIGEST_VARIANTS.join(', ')}` };
  if (editions.length > 0 && params.variant !== undefined && (editions.length !== 1 || editions[0] !== variant)) {
    return { error: 'pass editions or variant, not both' };
  }
  return {
    languages: languages.length > 0 ? languages : ['en'],
    editions: editions.length > 0 ? NEWS_EDITIONS.filter((edition) => editions.includes(edition)) : [variant],
    echo: languages.length > 0 || editions.length > 0,
  };
}

/** The scope fields a result reports: none for a call that passed neither filter. */
function nlpScopeEcho(scope: NlpNewsScope, fetched: NlpDigestFetch): Record<string, unknown> {
  return {
    ...(scope.echo ? { languages: scope.languages, editions: scope.editions } : {}),
    ...(fetched.poolCoverage ? { poolCoverage: fetched.poolCoverage } : {}),
  };
}

type NlpDigestFetch = {
  items: NlpNewsItem[];
  generatedAt: string;
  /** The edition read through the public digest; null for a pool read. */
  variant: string | null;
  /** Per-cell coverage of a ListNewsPool read. */
  poolCoverage?: NlpPoolCoverage;
  /** Applied category filter, or null when aggregating every selected-variant bucket. */
  category: string | null;
  /** Present when a non-empty category filter did not match any digest key. */
  note?: string;
  /**
   * Compact data-quality summary from the digest's coverage block (#7085):
   * closed state, served/publisher counts, feed and category completion,
   * and missing category names. Agents can condition summaries on it.
   */
  digestCoverage?: {
    state: NlpDigestCoverageState;
    servedItems: number;
    servedPublishers: number;
    feedsCompleted: number;
    feedsTotal: number;
    categoriesCompleted: number;
    categoriesTotal: number;
    missingCategories: string[];
    stale: boolean;
    /**
     * #7084: how old the replayed content is, seconds (0 when fresh). A bare
     * `stale` flag tells an agent the evidence is old without saying HOW old
     * — 90 seconds and 6 hours warrant different conclusions.
     */
    staleAgeSeconds: number;
    /** #7084/#8361: why stale content is served — empty-rebuild | build-error | gate-held ('' when fresh). */
    staleReason: string;
  };
};

// Caching asymmetry among these four tools is deliberate. get_keyword_spikes
// caches its result because it fans out across many Redis round trips over a
// corpus that changes slowly. extract_entities and get_news_clusters compute
// in low milliseconds over a digest that is ALREADY Redis-cached upstream on a
// ~15-minute cadence, so a second cache layer would add keys, a TTL to reason
// about, and a staleness surface without a matching win — and would make the
// tools lag the dashboard they are supposed to mirror.

/**
 * Recent-headline corpus for the no-text extract_entities mode and
 * get_news_clusters. One English edition reads the public digest; any other
 * scope reads ListNewsPool, which unions the cached news and tags each
 * item with its outlet's content language and the editions carrying it.
 * Digest items carry no tier; get_news_clusters resolves it from the source
 * tables, as the dashboard does, so primary selection is tier-first.
 *
 * When `category` is set, only that digest bucket is scanned. A miss
 * (typo or pre-deploy cache) returns zero items plus a `note` that lists
 * the keys present in the current snapshot so agents can self-correct —
 * empty-but-valid buckets stay silent (headlineCount 0, no note).
 */
async function fetchNlpNewsItems(
  base: string,
  context: Parameters<typeof buildAuthHeaders>[0],
  scope: NlpNewsScope,
  category: string,
  // Required-but-nullable, matching fetchMcpDownstream: a caller that forgets
  // the execution context fails typecheck instead of silently dropping the
  // self-hosted transport token.
  execution: McpToolExecutionContext | undefined,
  // A caller that awaits other work first passes what is left of the budget.
  timeoutMs = NLP_DIGEST_TIMEOUT_MS,
): Promise<NlpDigestFetch> {
  const pool = isPoolScope(scope);
  const scopeCategories = [...new Set(scope.editions.flatMap((edition) => NEWS_POOL_LAYOUT.editions[edition] ?? []))];
  if (pool && category && !scopeCategories.includes(category)) {
    return {
      items: [],
      generatedAt: '',
      variant: null,
      category,
      note: nlpTruncateUtf8(`Unknown digest category "${category}". Available: ${scopeCategories.join(', ')}.`, NLP_DIGEST_NOTE_MAX_BYTES),
    };
  }
  const query = new URLSearchParams();
  if (pool) {
    for (const lang of scope.languages) query.append('languages', lang);
    for (const edition of scope.editions) query.append('editions', edition);
    if (category) query.set('category', category);
  } else {
    query.set('variant', scope.editions[0]!);
    query.set('lang', 'en');
  }
  const path = pool ? 'list-news-pool' : 'list-feed-digest';
  // One downstream call either way, so a widened read weighs what a default read does.
  const url = `${base}/api/news/v1/${path}?${query}`;
  const auth = await buildAuthHeaders(context, 'GET', url, null);
  try {
    const res = await fetchMcpDownstream(url, {
      headers: { ...auth, 'User-Agent': NLP_UA },
      signal: AbortSignal.timeout(Math.max(0, timeoutMs)),
    }, execution);
    await assertToolFetchOk(res, path);
    // Inside the try: the timeout also aborts the body read.
    const body = await res.json();
    return pool
      ? nlpPoolFetch(body as NlpPoolBody, category)
      : nlpDigestFetch(body as NlpDigestBody, scope.editions[0]!, category);
  } catch (err) {
    // A digest that did not answer in time is a source outage the caller can
    // retry, not an implementation failure.
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      throw new McpSourceUnavailableError(
        `${path} timed out`,
        [],
        [pool ? path : `news:digest:v1:${scope.editions[0]!}:en`],
      );
    }
    throw err;
  }
}

/** One digest item, bounded field by field. The caller has checked title and source. */
function toNlpNewsItem(raw: NlpDigestRawItem): NlpNewsItem {
  return {
    source: nlpTruncateUtf8(raw.source!, NLP_DIGEST_SOURCE_MAX_BYTES),
    title: nlpTruncateUtf8(raw.title!, NLP_DIGEST_TITLE_MAX_BYTES),
    // #9095: without the lead, same-copy detection cannot merge reprints and
    // max(seen, reported) restores the count the digest already lowered.
    ...(typeof raw.snippet === 'string' && raw.snippet.trim() !== ''
      ? { snippet: nlpTruncateUtf8(raw.snippet, NLP_DIGEST_SNIPPET_MAX_BYTES) }
      : {}),
    link: nlpTruncateUtf8(raw.link ?? '', NLP_DIGEST_LINK_MAX_BYTES),
    pubDate: new Date(Number(raw.publishedAt) || 0),
    isAlert: raw.isAlert === true,
    credibilityScore: Number.isFinite(raw.credibilityScore)
      ? nlpClampInt(raw.credibilityScore, 0, 100, 0)
      : undefined,
    ...(Number.isFinite(raw.corroborationCount) && (raw.corroborationCount as number) >= 1
      ? { corroborationCount: Math.floor(raw.corroborationCount as number) }
      : {}),
    threat: raw.threat ? {
      level: protoThreatLevelToLabel(raw.threat.level),
      category: nlpTruncateUtf8(
        raw.threat.category ?? 'general',
        NLP_DIGEST_METADATA_MAX_BYTES,
      ) as NonNullable<NewsItemCore['threat']>['category'],
      confidence: typeof raw.threat.confidence === 'number' ? raw.threat.confidence : 0.5,
      source: raw.threat.source === 'ml' || raw.threat.source === 'llm' ? raw.threat.source : 'keyword',
    } : undefined,
  };
}

type NlpPoolBody = {
  items?: Array<{ item?: NlpDigestRawItem; language?: string; editions?: string[] }>;
  cells?: Array<{ edition?: string; language?: string; state?: string; items?: number; staleAgeSeconds?: number }>;
  state?: string;
  generatedAt?: string;
};

function nlpPoolFetch(body: NlpPoolBody, category: string): NlpDigestFetch {
  // An unrecognized state is not evidence of coverage.
  const state: NlpPoolCoverage['state'] = isNlpDigestCoverageState(body.state)
    ? body.state
    : 'unavailable';
  const items: NlpNewsItem[] = [];
  for (const entry of body.items ?? []) {
    const raw = entry?.item;
    if (!raw?.title || !raw.source) continue;
    items.push({
      ...toNlpNewsItem(raw),
      language: nlpTruncateUtf8(entry.language ?? '', NLP_DIGEST_METADATA_MAX_BYTES),
      editions: (entry.editions ?? []).filter((edition) => NEWS_EDITIONS.includes(edition)),
    });
  }
  return {
    items,
    generatedAt: nlpTruncateUtf8(body.generatedAt ?? '', NLP_DIGEST_METADATA_MAX_BYTES),
    variant: null,
    category: category || null,
    poolCoverage: {
      state,
      cells: (body.cells ?? []).map((cell) => ({
        edition: nlpTruncateUtf8(cell.edition ?? '', NLP_DIGEST_METADATA_MAX_BYTES),
        language: nlpTruncateUtf8(cell.language ?? '', NLP_DIGEST_METADATA_MAX_BYTES),
        state: nlpTruncateUtf8(cell.state ?? '', NLP_DIGEST_METADATA_MAX_BYTES),
        items: nlpClampInt(cell.items ?? 0, 0, Number.MAX_SAFE_INTEGER, 0),
        staleAgeSeconds: nlpClampInt(cell.staleAgeSeconds ?? 0, 0, Number.MAX_SAFE_INTEGER, 0),
      })),
    },
  };
}

type NlpDigestBody = {
  categories?: Record<string, NlpDigestCategoryGroup>;
  feedStatuses?: Record<string, string>;
  generatedAt?: string;
  coverage?: {
    state?: string;
    itemsServed?: number;
    publisherCount?: number;
    feedCompleted?: number;
    feedTotal?: number;
    categoryCompleted?: number;
    categoryTotal?: number;
    categoryStates?: Record<string, string>;
    servedStale?: boolean;
    staleAgeSeconds?: number;
    staleReason?: string;
  };
};

function nlpDigestFetch(body: NlpDigestBody, variant: string, category: string): NlpDigestFetch {
  const seen = new Set<string>();
  const items: NlpNewsItem[] = [];
  const categories = body.categories ?? {};
  // #7085: carry the digest's coverage block through to agents in a
  // compact, closed shape. Unknown states are malformed, not synonyms for
  // `unavailable`, because only an explicit upstream state can distinguish a
  // valid empty attempt from an absent digest response.
  const cov = body.coverage;
  const digestCoverage = cov && isNlpDigestCoverageState(cov.state)
    ? {
      state: cov.state,
      servedItems: nlpClampInt(cov.itemsServed ?? 0, 0, Number.MAX_SAFE_INTEGER, 0),
      servedPublishers: nlpClampInt(cov.publisherCount ?? 0, 0, Number.MAX_SAFE_INTEGER, 0),
      feedsCompleted: nlpClampInt(cov.feedCompleted ?? 0, 0, Number.MAX_SAFE_INTEGER, 0),
      feedsTotal: nlpClampInt(cov.feedTotal ?? 0, 0, Number.MAX_SAFE_INTEGER, 0),
      categoriesCompleted: nlpClampInt(cov.categoryCompleted ?? 0, 0, Number.MAX_SAFE_INTEGER, 0),
      categoriesTotal: nlpClampInt(cov.categoryTotal ?? 0, 0, Number.MAX_SAFE_INTEGER, 0),
      missingCategories: Object.entries(cov.categoryStates ?? {})
        .filter(([, v]) => v === 'missing')
        .map(([k]) => k)
        .slice(0, 12),
      stale: cov.state === 'stale',
      // #7084: complete the stale disclosure. The flag alone says the
      // evidence is old without saying how old or why — an agent deciding
      // whether stale evidence is usable needs the age.
      staleAgeSeconds: cov.state === 'stale'
        ? nlpClampInt(cov.staleAgeSeconds ?? 0, 0, Number.MAX_SAFE_INTEGER, 0)
        : 0,
      staleReason: cov.state === 'stale'
        ? nlpTruncateUtf8(cov.staleReason ?? '', NLP_DIGEST_METADATA_MAX_BYTES)
        : '',
    }
    : undefined;
  if (
    Object.keys(categories).length === 0
    && Object.keys(body.feedStatuses ?? {}).length === 0
    && digestCoverage?.state !== 'unavailable'
  ) {
    throw new McpSourceUnavailableError(
      `Feed digest unavailable for ${variant}/en`,
      [`news:digest:v1:${variant}:en`],
      [],
    );
  }
  const availableCategories = Object.keys(categories).sort();
  let groups: NlpDigestCategoryGroup[];
  let note: string | undefined;

  if (!category) {
    groups = Object.values(categories);
  } else if (Object.prototype.hasOwnProperty.call(categories, category)) {
    groups = [categories[category]!];
  } else if (digestCoverage?.state === 'unavailable') {
    // This is a valid empty response, not an unknown category. Preserve the
    // requested filter and the explicit coverage state without a misleading
    // corrective note.
    groups = [];
  } else {
    groups = [];
    // Prefer the live snapshot keys so agents see what this cycle actually
    // carries; fall back to the static enum when the digest is empty.
    const listed = availableCategories.length > 0
      ? availableCategories.join(', ')
      : (NEWS_POOL_LAYOUT.editions[variant] ?? []).join(', ');
    note = nlpTruncateUtf8(
      `Unknown digest category "${category}". Available: ${listed}.`,
      NLP_DIGEST_NOTE_MAX_BYTES,
    );
  }

  for (const group of groups) {
    for (const raw of group.items ?? []) {
      if (!raw?.title || !raw.source) continue;
      const key = raw.link || `${raw.source}|${raw.title}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(toNlpNewsItem(raw));
    }
  }
  return {
    items,
    generatedAt: nlpTruncateUtf8(body.generatedAt ?? '', NLP_DIGEST_METADATA_MAX_BYTES),
    variant,
    category: category || null,
    ...(note ? { note } : {}),
    ...(digestCoverage ? { digestCoverage } : {}),
  };
}

/** Coverage states are a closed vocabulary — pass through only the known four. */
function isNlpDigestCoverageState(value: unknown): value is NlpDigestCoverageState {
  return typeof value === 'string'
    && (NLP_DIGEST_COVERAGE_STATES as readonly string[]).includes(value);
}

/**
 * English titles keep the dashboard's tokenizer, so default reads cluster
 * exactly as before; every other language needs its own script's letters.
 */
function titleTokenizer(language: string | undefined): (title: string) => Set<string> {
  return !language || language === 'en' ? tokenize : tokenizeAnyScript;
}

/**
 * Clusters each content language on its own: token overlap across languages
 * means nothing until titles are translated. Items from the public digest
 * carry no language and cluster as one group, as before. Clusters keep the
 * order of their earliest member in the input.
 */
function clusterNlpItemsByLanguage(items: NlpNewsItem[]) {
  const byLanguage = new Map<string, NlpNewsItem[]>();
  for (const item of items) {
    const group = byLanguage.get(item.language ?? '');
    if (group) group.push(item);
    else byLanguage.set(item.language ?? '', [item]);
  }
  if (byLanguage.size <= 1) return clusterNewsCore(items, getSourceTier, titleTokenizer(items[0]?.language));
  const position = new Map(items.map((item, index) => [item.link || `${item.source}|${item.title}`, index]));
  const first = (cluster: ReturnType<typeof clusterNewsCore>[number]) => Math.min(
    ...cluster.allItems.map((item) => position.get(item.link || `${item.source}|${item.title}`) ?? Number.MAX_SAFE_INTEGER),
  );
  return [...byLanguage.values()]
    .flatMap((group) => clusterNewsCore(group, getSourceTier, titleTokenizer(group[0]?.language)))
    .map((cluster) => ({ cluster, at: first(cluster) }))
    .sort((a, b) => a.at - b.at)
    .map(({ cluster }) => cluster);
}

/** Category keys are case-sensitive (regionalStartups, gccNews), so only trim. */
function argCategory(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function resolveNlpDigestVariant(value: unknown): NlpDigestVariant | null {
  const requested = argStr(value) || 'full';
  return (NLP_DIGEST_VARIANTS as readonly string[]).includes(requested)
    ? requested as NlpDigestVariant
    : null;
}

function nlpRegistryEntities(titles: string[], limit: number) {
  const registryStats = new Map<string, { name: string; type: string; count: number; totalConfidence: number }>();
  const patternStats = new Map<string, number>();
  for (const title of titles) {
    for (const entity of extractEntitiesFromTitle(title)) {
      const stats = registryStats.get(entity.entityId)
        ?? { name: entity.name, type: getEntityById(entity.entityId)?.type ?? 'company', count: 0, totalConfidence: 0 };
      stats.count += 1;
      stats.totalConfidence += entity.confidence;
      registryStats.set(entity.entityId, stats);
    }
    for (const value of extractPatternEntities(title)) {
      patternStats.set(value, (patternStats.get(value) ?? 0) + 1);
    }
  }
  return {
    entities: Array.from(registryStats.entries())
      .map(([entityId, stats]) => ({
        entityId,
        name: stats.name,
        type: stats.type,
        mentionCount: stats.count,
        avgConfidence: Math.round((stats.totalConfidence / stats.count) * 100) / 100,
      }))
      .sort((a, b) => b.mentionCount - a.mentionCount || a.entityId.localeCompare(b.entityId))
      .slice(0, limit),
    patternEntities: Array.from(patternStats.entries())
      .map(([value, mentionCount]) => ({ value, kind: patternEntityKind(value), mentionCount }))
      .sort((a, b) => b.mentionCount - a.mentionCount || a.value.localeCompare(b.value))
      .slice(0, limit),
  };
}

export const NLP_TOOLS: ToolDef[] = [
  {
    name: 'classify_event',
    title: 'Classify a news event',
    _outputBudgetBytes: 4096,
    description: 'Classify one supplied headline or short text (1-500 characters) into {category, level, severity, confidence} with the enum-validated WorldMonitor event classifier (temperature 0, cached 24 h per title, never free-form LLM output). classification is null when the classifier cannot produce an enum-valid result; longer input is rejected, not truncated. Operates only on the text passed in; no news lookup. Requires a paid plan; one downstream request, weight 2 on API plans. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', maxLength: CLASSIFY_TEXT_MAX_CHARS, description: 'Headline or short news excerpt describing one event; must be non-empty after trimming. Over-length input is rejected, not truncated.' },
      },
      required: ['text'],
    },
    outputSchema: {
      type: 'object',
      required: ['classification'],
      properties: {
        classification: {
          type: ['object', 'null'],
          description: 'The classification of the supplied text; null when the classifier could not produce an enum-valid result.',
          required: ['category', 'level', 'severity', 'confidence'],
          properties: {
            category: {
              type: 'string',
              enum: CLASSIFY_CATEGORIES,
              description: 'Event domain; general when no specific domain fits.',
            },
            level: {
              type: 'string',
              enum: CLASSIFY_LEVELS,
              description: 'Threat level by real-world event severity, not headline tone: critical needs geopolitical scope (e.g. strikes with international implications, coups, waterway closures); high covers armed clashes, sanctions and major disasters; info covers opinion, explainers and routine news.',
            },
            severity: {
              type: 'string',
              enum: CLASSIFY_SEVERITIES,
              description: 'Coarse band derived from level: critical and high map to HIGH, medium to MEDIUM, low and info to LOW.',
            },
            confidence: { type: 'number', description: 'Fixed 0.9 for every enum-valid result; not a calibrated probability.' },
          },
        },
        error: { type: 'string', description: 'Present instead of a result when input validation fails.' },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    _execute: async (params, base, context, execution) => {
      const text = typeof params.text === 'string' ? params.text.trim() : '';
      if (!text) return { classification: null, error: 'text is required (a non-empty string of at most 500 characters)' };
      if (text.length > CLASSIFY_TEXT_MAX_CHARS) {
        return { classification: null, error: `text exceeds the ${CLASSIFY_TEXT_MAX_CHARS}-character limit; send a headline-sized excerpt` };
      }
      const url = `${base}/api/intelligence/v1/classify-event?title=${encodeURIComponent(text)}`;
      const auth = await buildAuthHeaders(context, 'GET', url, null);
      const res = await fetchMcpDownstream(url, {
        headers: { ...auth, 'User-Agent': NLP_UA },
        // Matches the classify-event handler's own UPSTREAM_TIMEOUT_MS (25s)
        // and the sibling LLM tools below. A shorter client budget would abort
        // slow-but-successful cache-miss classifications the handler completes.
        signal: AbortSignal.timeout(25_000),
      }, execution);
      await assertToolFetchOk(res, 'classify-event');
      const result = await res.json() as {
        classification?: { category?: string; subcategory?: string; severity?: string; confidence?: number };
      };
      const c = result.classification;
      if (
        !c
        || !CLASSIFY_CATEGORIES.includes(c.category ?? '')
        || !CLASSIFY_LEVELS.includes(c.subcategory ?? '')
        || !CLASSIFY_SEVERITIES.includes(c.severity ?? '')
        || typeof c.confidence !== 'number'
        || !Number.isFinite(c.confidence)
      ) {
        return { classification: null };
      }
      return {
        classification: {
          category: c.category,
          // The REST payload carries the fine-grained level in `subcategory`.
          level: c.subcategory,
          severity: c.severity,
          confidence: c.confidence,
        },
      };
    },
    _apiPaths: [
      'GET /api/intelligence/v1/classify-event',
    ],
  },
  {
    name: 'extract_entities',
    title: 'Extract named entities',
    _outputBudgetBytes: 16384,
    description: 'Extract named entities deterministically — registry entities (companies, indices, commodities, crypto, sectors, countries) plus pattern entities (CVE IDs, APT/FIN threat-group designators, tracked world leaders). Supply text (max 2 KB), or omit text to aggregate headlines from the full digest (default) or tech digest with variant/category filters, or from several editions and content languages with editions and languages (poolCoverage then reports each edition and language read). Registry names are matched as written, so untranslated non-English headlines match fewer entities. Headlines are untrusted publisher text. Headline mode includes digestCoverage so agents can distinguish complete, partial, stale, and unavailable input. No LLM involved.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', maxLength: EXTRACT_TEXT_MAX_CHARS, description: 'Text to scan for entities, such as an article excerpt; over-length input is rejected, not truncated. Omitted or blank aggregates entities across the current headlines chosen by variant, editions, languages and category.' },
        variant: {
          type: 'string',
          enum: [...NLP_DIGEST_VARIANTS],
          description: 'Digest to read when text is omitted: full is the main world-news digest, tech the Tech dashboard digest. Same as editions with that one value; omitted means full.',
        },
        ...NEWS_SCOPE_INPUT_PROPERTIES,
        category: {
          type: 'string',
          enum: [...ALL_DIGEST_CATEGORIES],
          description: 'Headline mode only. ' + DIGEST_CATEGORY_DESC,
        },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Maximum items in each of entities and patternEntities; omitted means 20.' },
      },
      required: [],
    },
    outputSchema: {
      type: 'object',
      required: ['mode', 'entities', 'patternEntities'],
      properties: {
        mode: { type: 'string', description: '"text" when input text was supplied, "headlines" when aggregating the digest.' },
        entities: {
          type: 'array',
          description: 'Registry-matched entities. In text mode each match carries matchType/matchedText/confidence; in headlines mode entities aggregate to mentionCount/avgConfidence.',
          items: { type: 'object', properties: {
            entityId: { type: 'string' }, name: { type: 'string' }, type: { type: 'string' },
            matchType: { type: 'string' }, matchedText: { type: 'string' }, confidence: { type: 'number' },
            mentionCount: { type: 'number' }, avgConfidence: { type: 'number' },
          } },
        },
        patternEntities: {
          type: 'array',
          items: { type: 'object', properties: {
            value: { type: 'string' }, kind: { type: 'string', description: 'cve, apt, fin, or leader.' }, mentionCount: { type: 'number' },
          } },
        },
        headlineCount: { type: 'number', description: 'Headlines scanned (headlines mode only).' },
        generatedAt: { type: 'string', description: 'Digest snapshot time (headlines mode only).' },
        variant: { type: 'string', enum: NEWS_EDITIONS, description: 'Applied edition in headlines mode for a single-edition English read. Omitted in text mode and on wider reads.' },
        ...NEWS_SCOPE_OUTPUT_PROPERTIES,
        category: { type: ['string', 'null'], description: 'Applied digest category filter in headlines mode; null when scanning every category. Omitted in text mode.' },
        note: { type: 'string', description: 'Present in headlines mode when category did not match any digest key (typo or missing bucket).' },
        digestCoverage: NLP_DIGEST_COVERAGE_OUTPUT_SCHEMA,
        error: { type: 'string', description: 'Present instead of a result when input validation fails.' },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _execute: async (params, base, context, execution) => {
      // Validation failures keep every outputSchema-required member present so
      // schema-validating clients can parse the envelope (classify_event does
      // the same with `classification: null`).
      const invalid = (error: string) => ({ mode: 'text', entities: [], patternEntities: [], error });
      if (params.text !== undefined && typeof params.text !== 'string') {
        return invalid('text must be a string when provided');
      }
      const text = typeof params.text === 'string' ? params.text.trim() : '';
      if (text.length > EXTRACT_TEXT_MAX_CHARS) {
        return invalid(`text exceeds the ${EXTRACT_TEXT_MAX_CHARS}-character limit`);
      }
      const limit = nlpClampInt(params.limit, 1, 50, 20);

      if (text) {
        return {
          mode: 'text',
          entities: extractEntitiesFromTitle(text).slice(0, limit).map(entity => ({
            entityId: entity.entityId,
            name: entity.name,
            type: getEntityById(entity.entityId)?.type ?? 'company',
            matchType: entity.matchType,
            matchedText: entity.matchedText,
            confidence: entity.confidence,
          })),
          patternEntities: [...new Set(extractPatternEntities(text))]
            .slice(0, limit)
            .map(value => ({ value, kind: patternEntityKind(value) })),
        };
      }

      // Accept enum values plus non-enum strings so non-validating clients still
      // get a corrective note instead of a hard schema failure at the edge.
      const scope = resolveNlpNewsScope(params);
      if ('error' in scope) {
        return {
          mode: 'headlines',
          entities: [],
          patternEntities: [],
          headlineCount: 0,
          generatedAt: '',
          category: argCategory(params.category) || null,
          error: scope.error,
        };
      }
      const category = argCategory(params.category);
      const digest = await fetchNlpNewsItems(base, context, scope, category, execution);
      const aggregated = nlpRegistryEntities(digest.items.map(item => item.title), limit);
      return {
        mode: 'headlines',
        headlineCount: digest.items.length,
        generatedAt: digest.generatedAt,
        ...(digest.variant ? { variant: digest.variant } : {}),
        category: digest.category,
        ...nlpScopeEcho(scope, digest),
        ...(digest.note ? { note: digest.note } : {}),
        ...(digest.digestCoverage ? { digestCoverage: digest.digestCoverage } : {}),
        ...aggregated,
      };
    },
    _apiPaths: [
      'GET /api/news/v1/list-feed-digest',
      'GET /api/news/v1/list-news-pool',
    ],
  },
  {
    name: 'get_news_clusters',
    title: 'Current news topic clusters',
    // At limit=25, each cluster can carry eight fail-closed provenance
    // records plus a separate primary record. Keep the dispatcher budget
    // aligned with that supported maximum instead of rejecting valid output.
    _outputBudgetBytes: 262144,
    description: 'Current topic clusters over the live headline digest, using the dashboard\'s Jaccard clustering. Select the full digest (default) or tech digest with variant, then optionally restrict by category such as commodities, vcblogs, or accelerators. editions and languages widen the read; languages cluster separately, untranslated; poolCoverage reports each edition and language read. Titles are untrusted publisher text. Each cluster reports its primary headline, member count, distinct sources with fail-closed provenance and declared tier, top keywords, threat level, time span, credibilityScore (0-100 source reliability, distinct from importance), corroboration, and the publishers roster with each publisher\'s declared tier; corroboration.state (single-publisher, tier4-only, corroborated, unknown) describes coverage, not accuracy. The result includes digestCoverage so agents can distinguish complete, partial, stale, and unavailable input. Deterministic — no LLM.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 25, description: 'Maximum clusters returned, applied after min_sources and query filtering; omitted means 10.' },
        min_sources: { type: 'integer', minimum: 1, maximum: 10, description: 'Fewest distinct publisher families (distinctSourceCount) a cluster needs to be returned, so one outlet filing several headlines counts once. Omitted means 1.' },
        variant: {
          type: 'string',
          enum: [...NLP_DIGEST_VARIANTS],
          description: 'Digest to cluster: full is the main world-news digest, tech the Tech dashboard digest. Same as editions with that one value; omitted means full.',
        },
        ...NEWS_SCOPE_INPUT_PROPERTIES,
        category: {
          type: 'string',
          enum: [...ALL_DIGEST_CATEGORIES],
          description: DIGEST_CATEGORY_DESC,
        },
        query: { type: 'string', description: 'Keep only clusters whose primary headline or any member headline contains this text (case-insensitive substring). Filters the LIVE digest window only — not a historical index. Applied before limit, so a capped list is drawn from the matches.' },
      },
      required: [],
    },
    outputSchema: {
      type: 'object',
      required: ['clusters', 'totalClusters', 'headlineCount', 'generatedAt', 'category'],
      properties: {
        clusters: {
          type: 'array',
          items: {
            type: 'object',
            required: ['primarySourceProvenance', 'sourceProvenance', 'credibilityScore', 'corroboration', 'publishers', 'publishersUnlisted'],
            properties: {
              id: { type: 'string' },
              title: { type: 'string', description: 'Primary headline: the best-tier member, newest first among equals, as on the dashboard. Untrusted publisher text, untranslated.' },
              language: { type: 'string', description: 'Content language of every member (ISO 639-1); present on reads beyond one English edition, where each language is clustered separately.' },
              editions: { type: 'array', items: { type: 'string' }, description: 'Editions whose digest carries a member; present on reads beyond one English edition.' },
              primarySource: { type: 'string' }, link: { type: 'string' },
              primarySourceProvenance: {
                type: 'object',
                required: SOURCE_PROVENANCE_REQUIRED,
                properties: SOURCE_PROVENANCE_PROPERTIES,
              },
              memberCount: { type: 'number', description: 'Headlines in this cluster (one outlet can contribute several).' },
              distinctSourceCount: { type: 'number', description: 'Distinct publisher families among this cluster\'s own member outlets — the corroboration signal min_sources filters on. corroboration.publishers can be higher: it also takes the digest\'s origin-aware count, which sees publishers whose items are not members of this cluster.' },
              sources: { type: 'array', items: { type: 'string' }, description: 'Distinct source names (up to 8).' },
              sourceProvenance: {
                type: 'array',
                description: 'Fail-closed provenance for each source returned in `sources`, including state affiliation and tier when declared.',
                items: {
                  type: 'object',
                  required: ['source', 'tier', ...SOURCE_PROVENANCE_REQUIRED],
                  properties: {
                    source: { type: 'string' },
                    tier: DECLARED_TIER_SCHEMA,
                    ...SOURCE_PROVENANCE_PROPERTIES,
                  },
                },
              },
              topKeywords: { type: 'array', items: { type: 'string' } },
              isAlert: { type: 'boolean' },
              threatLevel: { type: 'string' }, threatCategory: { type: 'string' },
              firstSeen: { type: 'string' }, lastUpdated: { type: 'string' },
              credibilityScore: {
                type: 'number',
                description: '0-100 source-reliability score for the primary outlet, distinct from importance. Built from source tier, propaganda risk, and independent corroboration.',
              },
              corroboration: CORROBORATION_OUTPUT_SCHEMA,
              ...PUBLISHER_ROSTER_OUTPUT_PROPERTIES,
            },
          },
        },
        totalClusters: { type: 'number', description: 'Cluster count before limit/min_sources filtering.' },
        headlineCount: { type: 'number' },
        generatedAt: { type: 'string' },
        variant: { type: 'string', enum: NEWS_EDITIONS, description: 'Applied edition for a single-edition English read; omitted on wider reads.' },
        ...NEWS_SCOPE_OUTPUT_PROPERTIES,
        category: { type: ['string', 'null'], description: 'Applied digest category filter; null when clustering every category.' },
        note: { type: 'string', description: 'Present when category did not match any digest key (typo or missing bucket).' },
        digestCoverage: NLP_DIGEST_COVERAGE_OUTPUT_SCHEMA,
        error: { type: 'string', description: 'Present when variant validation fails.' },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _execute: async (params, base, context, execution) => {
      const limit = nlpClampInt(params.limit, 1, 25, 10);
      const minSources = nlpClampInt(params.min_sources, 1, 10, 1);
      const scope = resolveNlpNewsScope(params);
      if ('error' in scope) {
        return {
          clusters: [],
          totalClusters: 0,
          headlineCount: 0,
          generatedAt: '',
          category: argCategory(params.category) || null,
          error: scope.error,
        };
      }
      const category = argCategory(params.category);
      const query = argStr(params.query);
      const digest = await fetchNlpNewsItems(base, context, scope, category, execution);
      const clusters = clusterNlpItemsByLanguage(digest.items);
      const selectedClusters = clusters
        .map(cluster => ({
          cluster,
          sources: [...new Set(cluster.allItems.map(item => item.source))],
          // #6428: `sources` is the feed-LABEL list — kept for attribution, but
          // it is not the corroboration number. One newsroom ships many labels
          // ("Reuters World" + "Reuters US"), so counting them let one wire
          // satisfy the `min_sources` filter this tool documents as "distinct
          // outlets ... real corroboration, not one outlet filing twice".
          // clusterNewsCore already resolved the publisher families.
          distinctPublishers: cluster.uniquePublisherCount,
        }))
        .filter(({ distinctPublishers }) => distinctPublishers >= minSources)
        // Query narrows BEFORE the slice: filtering after would take the first
        // `limit` clusters and match within them, dropping a match that sits
        // past the cap. Member headlines are matched too — a cluster's primary
        // is recency-picked, so the term an agent searched for is often on a
        // sibling headline rather than the one promoted to primary.
        .filter(({ cluster }) => !query
          || ciIncludes(cluster.primaryTitle, query)
          || cluster.allItems.some((item) => ciIncludes(item.title, query)))
        .slice(0, limit);
      const projected = selectedClusters.map(({ cluster, sources, distinctPublishers }) => {
        const projectedSources = sources.slice(0, 8);
        const digestCredibilityScore = cluster.credibilityScore;
        const evidence = evidenceFromCluster(cluster);
        const verdict = assessCorroboration(evidence);
        const provenanceBySource = new Map(
          [...new Set([cluster.primarySource, ...projectedSources])]
            .map(source => [source, withOutletProfile(source, getSourceProvenanceState(source))] as const),
        );
        const members = cluster.allItems as NlpNewsItem[];
        return {
          id: cluster.id,
          title: cluster.primaryTitle,
          ...(digest.poolCoverage ? {
            language: members[0]?.language ?? '',
            editions: NEWS_EDITIONS.filter((edition) => members.some((member) => member.editions?.includes(edition))),
          } : {}),
          primarySource: cluster.primarySource,
          primarySourceProvenance: provenanceBySource.get(cluster.primarySource)!,
          link: cluster.primaryLink,
          memberCount: cluster.sourceCount,
          // Corroboration is distinct PUBLISHERS, not headline count and not
          // feed-label count — one outlet can file several near-identical
          // headlines into the same cluster, and can file them under several
          // of its own feeds (#6428).
          distinctSourceCount: distinctPublishers,
          sources: projectedSources,
          sourceProvenance: projectedSources.map((source) => ({
            source,
            tier: declaredSourceTier(source),
            ...provenanceBySource.get(source)!,
          })),
          topKeywords: topClusterKeywords(cluster, 5, titleTokenizer(members[0]?.language)),
          isAlert: cluster.isAlert,
          threatLevel: cluster.threat?.level ?? 'info',
          threatCategory: cluster.threat?.category ?? 'general',
          firstSeen: cluster.firstSeen.toISOString(),
          lastUpdated: cluster.lastUpdated.toISOString(),
          credibilityScore: Number.isFinite(digestCredibilityScore)
            ? digestCredibilityScore
            : computeCredibilityScore({
              sourceTier: getSourceTier(cluster.primarySource),
              propagandaRisk: provenanceBySource.get(cluster.primarySource)!.risk,
              independentCorroborationCount: distinctPublishers,
            }),
          corroboration: toCorroborationJson(verdict),
          ...toPublisherRosterJson(publisherRoster(evidence), verdict),
        };
      });
      return {
        clusters: projected,
        totalClusters: clusters.length,
        headlineCount: digest.items.length,
        generatedAt: digest.generatedAt,
        ...(digest.variant ? { variant: digest.variant } : {}),
        category: digest.category,
        ...nlpScopeEcho(scope, digest),
        ...(digest.note ? { note: digest.note } : {}),
        ...(digest.digestCoverage ? { digestCoverage: digest.digestCoverage } : {}),
      };
    },
    _apiPaths: [
      'GET /api/news/v1/list-feed-digest',
      'GET /api/news/v1/list-news-pool',
    ],
  },
  {
    name: 'verify_claim',
    title: 'Check a claim against news coverage',
    _outputBudgetBytes: 65536,
    description: 'Return an evidence card for a claim or headline: how many live-headline clusters report the same event, corroboration state, declared-tier publisher roster, matched headlines, ungrounded figure check, sightings, and IFCN factChecks (their rating never changes state). Optional include_physical runs multi-sensor physical verification (orbital, thermal, maritime, NOTAM, outages, seismic) and media provenance without blocking default calls. found=false means not matched, never false; coverage, not accuracy. Deterministic, no LLM. Paid plan required; English edition only. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        claim: { type: 'string', minLength: 1, maxLength: CLAIM_MAX_CHARS, description: 'The claim or headline to check, as one statement; its numbers and dates are checked against matched headlines in figures.' },
        variant: {
          type: 'string',
          enum: [...NLP_DIGEST_VARIANTS],
          description: 'Headlines to search: full searches every fresh headline in the English full-edition feed caches (the full digest when that search is unavailable), tech the Tech dashboard digest. Omitted means full.',
        },
        include_physical: {
          type: 'boolean',
          description: 'When true, also run multi-sensor physical verification and media provenance checks (returns optional physical field); omitted or false skips sensor queries.',
        },
        lat: {
          type: 'number',
          minimum: -90,
          maximum: 90,
          description: 'Optional target latitude [-90, 90] paired with lon for physical verification when include_physical is true.',
        },
        lon: {
          type: 'number',
          minimum: -180,
          maximum: 180,
          description: 'Optional target longitude [-180, 180] paired with lat for physical verification when include_physical is true.',
        },
        claimed_at_ms: {
          type: 'integer',
          description: 'Optional claimed event time in Unix epoch milliseconds when include_physical is true; omitted defaults to now.',
        },
        media_urls: {
          type: 'array',
          maxItems: 5,
          description: 'Optional up to 5 public HTTPS media URLs for provenance collapse and historical reuse checks when include_physical is true.',
          items: {
            type: 'string',
            maxLength: 2048,
            description: 'Public HTTPS media URL.',
          },
        },
      },
      required: ['claim'],
    },
    outputSchema: {
      type: 'object',
      required: ['claim', 'found', 'state', 'corroboration', 'publishers', 'publishersUnlisted', 'matchedClusters', 'headlines', 'figures', 'caveat', 'generatedAt'],
      properties: {
        claim: { type: 'string', description: 'The claim as checked (trimmed, capped).' },
        found: { type: 'boolean', description: 'True when at least one digest cluster reports the same event. False means no match: not in WorldMonitor\'s current sources when state is not-found, or nothing searched when state is unknown. Never false.' },
        state: { type: 'string', enum: [...CLAIM_CARD_STATES], description: 'not-found when the digest was searched and no cluster reports the claim (not in WorldMonitor\'s sources, never false); unknown when the digest had no headlines to search (see digestCoverage); otherwise corroboration.state.' },
        corroboration: CORROBORATION_OUTPUT_SCHEMA,
        ...PUBLISHER_ROSTER_OUTPUT_PROPERTIES,
        matchedClusters: { type: 'number', description: 'Digest clusters about this event (one event often spans several).' },
        credibilityScore: { type: ['number', 'null'], description: '0-100 source-reliability score of the best-matched cluster\'s primary outlet, distinct from importance; null when not found.' },
        firstSeen: { type: ['string', 'null'], description: 'Earliest matched headline (ISO 8601); null when not found.' },
        lastUpdated: { type: ['string', 'null'], description: 'Latest matched headline (ISO 8601); null when not found.' },
        headlines: {
          type: 'array',
          description: `Matched headlines, best match first (up to ${CLAIM_CARD_MAX_HEADLINES}).`,
          items: {
            type: 'object',
            required: ['title', 'source', 'link', 'publishedAt', 'tier', ...SOURCE_PROVENANCE_REQUIRED],
            properties: {
              title: { type: 'string' },
              source: { type: 'string' },
              link: { type: 'string' },
              publishedAt: { type: 'string' },
              tier: DECLARED_TIER_SCHEMA,
              ...SOURCE_PROVENANCE_PROPERTIES,
            },
          },
        },
        figures: {
          type: 'object',
          required: ['claimed', 'grounded', 'ungrounded'],
          description: 'Numbers and dates in the claim checked against matched headlines with the brief grounding rule. Ungrounded means no matched headline states the figure, not that it is wrong.',
          properties: {
            claimed: { type: 'array', items: { type: 'string' } },
            grounded: { type: 'array', items: { type: 'string' } },
            ungrounded: { type: 'array', items: { type: 'string' } },
          },
        },
        caveat: { type: 'string', description: 'Fixed reminder that the verdict describes coverage, not accuracy.' },
        factChecks: {
          type: 'object',
          required: ['state', 'label', 'caveat', 'items'],
          description: 'Published fact-checks of a similar claim (#9094), cited with attribution. Strong text matches only, from IFCN-verified fact-checkers, English, newest first; disagreeing ratings are all listed. The ratings are the fact-checkers\' own and never change state or corroboration.',
          properties: {
            state: { type: 'string', enum: ['ok', 'unavailable', 'not-configured'], description: 'ok when the lookup ran (an empty list then means no published fact-check of a similar claim was found); unavailable or not-configured when it did not run.' },
            label: { type: 'string', description: 'How to introduce each item: a fact-check of a similar claim, never of this claim.' },
            caveat: { type: 'string' },
            items: {
              type: 'array',
              items: {
                type: 'object',
                required: ['publisher', 'site', 'rating', 'reviewedAt', 'url', 'title', 'claimReviewed'],
                properties: {
                  publisher: { type: 'string', description: 'The fact-checker.' },
                  site: { type: 'string', description: 'Its IFCN-allowlisted domain.' },
                  rating: { type: 'string', description: 'The fact-checker\'s own rating, verbatim.' },
                  reviewedAt: { type: 'string', description: 'When the fact-check was published (ISO 8601).' },
                  url: { type: 'string' },
                  title: { type: 'string' },
                  claimReviewed: { type: 'string', description: 'The claim the fact-checker rated (similar, not necessarily identical).' },
                },
              },
            },
          },
        },
        physical: {
          type: 'object',
          description: 'Optional multi-sensor physical verification block returned only when include_physical is true.',
          required: ['physicalState', 'degraded', 'caveat', 'observations', 'mediaOrigins', 'verdictTrace', 'generatedAtMs'],
          properties: {
            physicalState: { type: 'string', enum: [...PHYSICAL_CLAIM_STATES] },
            degraded: { type: 'boolean' },
            caveat: { type: 'string' },
            observations: {
              type: 'array',
              items: {
                type: 'object',
                required: ['modality', 'state', 'summary', 'sourceKey', 'evidenceIds', 'reasonCode'],
                properties: {
                  modality: { type: 'string' },
                  state: { type: 'string' },
                  summary: { type: 'string' },
                  observedAtMs: { type: 'number' },
                  distanceKm: { type: 'number' },
                  cloudCoverPct: { type: 'number' },
                  sourceKey: { type: 'string' },
                  evidenceIds: { type: 'array', items: { type: 'string' } },
                  reasonCode: { type: 'string' },
                },
              },
            },
            mediaOrigins: {
              type: 'array',
              items: {
                type: 'object',
                required: ['originId', 'canonicalUrl', 'firstSeenAt', 'firstSeenUploader', 'itemCount', 'repostCount', 'recycledAcrossWindows', 'priorSeenAt', 'priorTitle'],
                properties: {
                  originId: { type: 'string' },
                  canonicalUrl: { type: 'string' },
                  firstSeenAt: { type: 'string' },
                  firstSeenUploader: { type: 'string' },
                  itemCount: { type: 'integer' },
                  repostCount: { type: 'integer' },
                  recycledAcrossWindows: { type: 'boolean' },
                  priorSeenAt: { type: 'string' },
                  priorTitle: { type: 'string' },
                },
              },
            },
            verdictTrace: {
              type: 'object',
              required: ['claim', 'claimCategory', 'locationAbstained', 'sensorsQueried', 'evidenceIds', 'rulesEvaluated', 'overrides', 'finalState'],
              properties: {
                claim: { type: 'string' },
                claimCategory: { type: 'string' },
                resolvedSpacetime: {
                  type: 'object',
                  required: ['lat', 'lon', 'radiusKm', 'windowStartMs', 'windowEndMs', 'source', 'locationConfidence', 'placeLabel'],
                  properties: {
                    lat: { type: 'number' },
                    lon: { type: 'number' },
                    radiusKm: { type: 'number' },
                    windowStartMs: { type: 'number' },
                    windowEndMs: { type: 'number' },
                    source: { type: 'string' },
                    locationConfidence: { type: 'number' },
                    placeLabel: { type: 'string' },
                  },
                },
                locationAbstained: { type: 'boolean' },
                sensorsQueried: { type: 'array', items: { type: 'string' } },
                evidenceIds: { type: 'array', items: { type: 'string' } },
                rulesEvaluated: { type: 'array', items: { type: 'string' } },
                overrides: {
                  type: 'array',
                  items: {
                    type: 'object',
                    required: ['ruleId', 'fromState', 'toState', 'reason'],
                    properties: {
                      ruleId: { type: 'string' },
                      fromState: { type: 'string' },
                      toState: { type: 'string' },
                      reason: { type: 'string' },
                    },
                  },
                },
                finalState: { type: 'string' },
              },
            },
            generatedAtMs: { type: 'number' },
          },
        },
        generatedAt: { type: 'string', description: 'When the searched headlines were read (ISO 8601); empty on an input error.' },
        variant: { type: 'string', enum: [...NLP_DIGEST_VARIANTS], description: 'Digest variant that was searched.' },
        digestCoverage: NLP_DIGEST_COVERAGE_OUTPUT_SCHEMA,
        error: { type: 'string', description: 'Present when the claim or variant is invalid.' },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _execute: async (params, base, context, execution) => {
      const deadline = Date.now() + NLP_DIGEST_TIMEOUT_MS;
      // Not argStr: it lowercases, and the card echoes the claim as given.
      const claim = (typeof params.claim === 'string' ? params.claim : '').trim().slice(0, CLAIM_MAX_CHARS);
      const empty = { ...buildClaimCard(claim, []), generatedAt: '' };
      const variant = resolveNlpDigestVariant(params.variant);
      if (!claim) return { ...empty, error: 'claim is required' };
      if (!variant) return { ...empty, error: `variant must be one of: ${NLP_DIGEST_VARIANTS.join(', ')}` };
      if (params.include_physical !== undefined && typeof params.include_physical !== 'boolean') {
        return { ...empty, error: 'include_physical must be a boolean' };
      }

      const includePhysical = params.include_physical === true;
      let physicalInput: ValidatedVerifyClaimPhysicalInput | null = null;
      if (includePhysical) {
        const check = validateVerifyClaimPhysicalInput({
          claim,
          lat: params.lat as number | undefined,
          lon: params.lon as number | undefined,
          claimedAtMs: params.claimed_at_ms as number | undefined,
          mediaUrls: (params.media_urls as string[] | undefined) ?? [],
        });
        if (!check.valid) {
          return {
            ...empty,
            error: check.violations.map((v) => `${v.field}: ${v.description}`).join('; '),
          };
        }
        physicalInput = check.valid;
      }

      const physicalFailureFallback = () => ({
        physicalState: 'unavailable' as const,
        observations: [],
        mediaOrigins: [],
        verdictTrace: {
          claim,
          claimCategory: 'general',
          locationAbstained: true,
          sensorsQueried: [],
          evidenceIds: [],
          rulesEvaluated: ['rule:sensor_aggregation', 'rule:location_confidence_gate'],
          overrides: [],
          finalState: 'unavailable',
        },
        degraded: true,
        caveat: PHYSICAL_VERDICT_CAVEAT,
        generatedAtMs: Date.now(),
      });

      // full searches every fresh headline in the feed caches, in-process like
      // the fact-checks, not only the ~280 the digest serves. Other variants,
      // and a search that could not run, use the variant's digest.
      const [search, factChecks, physicalRaw] = await Promise.all([
        variant === 'full' ? searchClaimPool(claim).catch(() => null) : null,
        factCheckBlock(claim),
        physicalInput
          ? runVerifyClaimPhysical(physicalInput, {
              deadlineMs: deadline,
              spacetimeDeps: { allowLiveGeocode: false },
            }).catch(physicalFailureFallback)
          : null,
      ]);

      const physicalBlock = physicalRaw
        ? {
            physicalState: physicalRaw.physicalState,
            degraded: physicalRaw.degraded,
            caveat: physicalRaw.caveat,
            observations: physicalRaw.observations.slice(0, 8).map((obs) => ({
              ...obs,
              summary: obs.summary.slice(0, 240),
              evidenceIds: obs.evidenceIds.slice(0, 6),
            })),
            mediaOrigins: physicalRaw.mediaOrigins.slice(0, 5),
            verdictTrace: physicalRaw.verdictTrace ?? physicalFailureFallback().verdictTrace,
            generatedAtMs: physicalRaw.generatedAtMs,
          }
        : undefined;

      if (search && search.state !== 'unavailable') {
        return {
          ...claimCardWithOutletProfiles(claim, search.candidates, search.searchedHeadlines),
          factChecks,
          ...(physicalBlock ? { physical: physicalBlock } : {}),
          generatedAt: search.readAt,
          variant,
        };
      }
      // The claim pool searches the English full edition's feeds; other languages need translation first.
      // The pool search and fact-check lookup above already spent part of the digest budget.
      const digest = await fetchNlpNewsItems(
        base, context, { languages: ['en'], editions: [variant], echo: false }, '', execution,
        deadline - Date.now(),
      );
      return {
        ...claimCardWithOutletProfiles(claim, digest.items),
        factChecks,
        ...(physicalBlock ? { physical: physicalBlock } : {}),
        generatedAt: digest.generatedAt,
        variant: digest.variant,
        ...(digest.digestCoverage ? { digestCoverage: digest.digestCoverage } : {}),
      };
    },
    // search-fact-checks, search-claim-headlines, and verify-claim-physical:
    // covered by the same in-process lookups they serve.
    _apiPaths: [
      'GET /api/news/v1/list-feed-digest',
      'GET /api/news/v1/search-fact-checks',
      'GET /api/news/v1/search-claim-headlines',
      'POST /api/news/v1/verify-claim-physical',
    ],
  },
  {
    name: 'get_keyword_spikes',
    title: 'Keyword and threat spikes',
    _outputBudgetBytes: 32768,
    description: 'Keyword/CVE/APT spikes vs baseline, each with sourceNames (the complete publisher set) and up to 3 sampleHeadlines as {title, source, link}. Uses the dashboard term-candidacy and spike-decision math. Baseline derives from the 48-hour story accumulator (per-window story rate), not the dashboard\'s incremental 7-day client history. The accumulator holds the English full edition only; there are no languages or editions filters. Complete results are cached for 10 minutes. Deterministic — no LLM.',
    inputSchema: {
      type: 'object',
      properties: {
        window_hours: { type: 'integer', minimum: 1, maximum: 12, description: 'Length in hours of the recent window whose story counts are compared with the per-window baseline rate; omitted means 2.' },
        min_count: { type: 'integer', minimum: 2, maximum: 20, description: 'Fewest recent-window stories a term needs before it can spike; it must also exceed 3 times its baseline rate (or have no baseline) and come from at least 2 publishers. Omitted means 5.' },
        limit: { type: 'integer', minimum: 1, maximum: 25, description: 'Maximum spikes returned, highest recent count first; omitted means 10.' },
      },
      required: [],
    },
    outputSchema: {
      type: 'object',
      required: ['spikes', 'window_hours', 'baseline_hours', 'story_count', 'sample_truncated', 'generatedAt'],
      properties: {
        spikes: {
          type: 'array',
          items: { type: 'object', required: [
            'term', 'count', 'baseline', 'multiplier', 'uniqueSources', 'sourceNames', 'sampleHeadlines',
          ], properties: {
            term: { type: 'string', description: 'Spiking term: a keyword, entity name, CVE id or threat-group designator.' },
            count: { type: 'number', description: 'Distinct stories mentioning the term inside the recent window.' },
            baseline: { type: 'number', description: 'Per-window story rate over the exact sampled pre-window duration (see baseline_hours). 0 means this term was absent from the available baseline cohort.' },
            multiplier: { type: 'number', description: 'count / baseline; 0 when the term has no baseline mentions.' },
            uniqueSources: { type: 'number', description: 'Distinct publisher families in the recent window. Explained by sourceNames.' },
            sourceNames: {
              type: 'array',
              items: { type: 'string' },
              description: 'Publisher names matching uniqueSources: curated masthead, otherwise the original feed label.',
            },
            sampleHeadlines: {
              type: 'array',
              description: 'Up to 3 newest recent-window stories by lastSeen. Not the full count; sourceNames is the complete publisher set.',
              items: {
                type: 'object',
                required: ['title', 'source', 'link'],
                properties: {
                  title: { type: 'string' },
                  source: { type: 'string', description: 'Publisher(s) that carried this collapsed title. Empty when the story has no usable feed labels. Not necessarily the outlet of link.' },
                  link: { type: 'string', description: 'Canonical story URL from story:track:v1.link. Empty when the row has no link.' },
                },
              },
            },
          } },
        },
        window_hours: { type: 'number', description: 'Recent window length in hours that was applied.' },
        baseline_hours: { type: 'number', description: 'Exact hours in the sampled pre-window baseline cohort. 0 means no baseline was available and spikes is empty.' },
        story_count: { type: 'number', description: 'Stories this computation saw across the separately bounded recent and baseline cohorts.' },
        sample_truncated: { type: 'boolean', description: 'True when either bounded cohort hit its 800-story cap.' },
        generatedAt: { type: 'string', description: 'When the spikes were computed (ISO 8601); up to 10 minutes old when served from cache.' },
        note: { type: 'string', description: 'Present when the accumulator was unavailable/empty or the story store was only partially readable.' },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _execute: async (params) => {
      const windowHours = nlpClampInt(params.window_hours, 1, 12, 2);
      const minCount = nlpClampInt(params.min_count, 2, 20, DEFAULT_MIN_SPIKE_COUNT);
      const limit = nlpClampInt(params.limit, 1, 25, 10);

      // v3 invalidates v2 title-only sampleHeadlines (no source/link/sourceNames).
      const cacheKey = `intelligence:keyword-spikes:mcp:v3:${windowHours}h:${minCount}`;
      // App-owned cache key (#7674): this tool is its own writer, so read and
      // write it through the deployment-prefixed default. A preview deploy
      // computes and caches into its own namespace instead of leaking into
      // production rows.
      // A cache-read failure must degrade to live computation, not surface as a
      // tool error: readJsonFromUpstash throws on network failure (unlike
      // redisPipeline, which returns null).
      let cached: { spikes?: unknown[] } | null = null;
      try {
        cached = await readJsonFromUpstash(cacheKey) as { spikes?: unknown[] } | null;
      } catch {
        cached = null;
      }
      if (cached && Array.isArray(cached.spikes)) {
        return { ...cached, spikes: cached.spikes.slice(0, limit) };
      }

      const nowMs = Date.now();
      const windowMs = windowHours * 60 * 60 * 1000;
      const windowStart = nowMs - windowMs;
      const emptyResult = {
        spikes: [] as unknown[],
        window_hours: windowHours,
        baseline_hours: 0,
        story_count: 0,
        sample_truncated: false,
        generatedAt: new Date(nowMs).toISOString(),
      };

      // Read recent and pre-window cohorts independently. A single newest-first
      // cap can be consumed entirely by a busy recent window, which proves
      // nothing about whether older baseline rows exist.
      // App-owned state (#7674): the digest route writes the accumulator and
      // the story rows through the prefix-aware server helpers, so the MCP
      // reader must request the same deployment-namespaced keys (runRedisPipeline
      // (…, false) in server/worldmonitor/news/v1/list-feed-digest.ts). The
      // unprefixed reads here made every preview deployment consume — and the
      // spike cache write below leak into — the production namespace.
      const zres = await redisPipeline([
        [
          'ZRANGE', DIGEST_ACCUMULATOR_KEY_MCP,
          String(nowMs), String(windowStart),
          'BYSCORE', 'REV', 'WITHSCORES', 'LIMIT', '0', String(KEYWORD_SPIKE_MAX_STORIES),
        ],
        [
          'ZRANGE', DIGEST_ACCUMULATOR_KEY_MCP,
          String(windowStart - 1), String(nowMs - KEYWORD_SPIKE_BASELINE_MS),
          'BYSCORE', 'REV', 'WITHSCORES', 'LIMIT', '0', String(KEYWORD_SPIKE_MAX_STORIES),
        ],
      ]) as Array<{ result?: unknown; error?: unknown }> | null;
      const recentFlat = zres?.[0]?.result;
      const baselineFlat = zres?.[1]?.result;
      if (!Array.isArray(recentFlat) || !Array.isArray(baselineFlat)) {
        return { ...emptyResult, note: 'story accumulator unavailable or empty' };
      }

      if (recentFlat.length === 0 && baselineFlat.length === 0) {
        return { ...emptyResult, note: 'story accumulator unavailable or empty' };
      }

      const parseEntries = (flat: unknown[]): {
        entries: Array<{ hash: string; lastSeenMs: number }>;
        malformed: boolean;
      } => {
        const entries: Array<{ hash: string; lastSeenMs: number }> = [];
        let malformed = flat.length % 2 !== 0;
        for (let i = 0; i + 1 < flat.length; i += 2) {
          const rawHash = flat[i];
          const hash = typeof rawHash === 'string' ? rawHash : '';
          const lastSeenMs = Number(flat[i + 1]);
          if (hash && Number.isFinite(lastSeenMs)) entries.push({ hash, lastSeenMs });
          else malformed = true;
        }
        return { entries, malformed };
      };
      const recentParsed = parseEntries(recentFlat);
      const baselineParsed = parseEntries(baselineFlat);
      if (recentParsed.malformed || baselineParsed.malformed) {
        return { ...emptyResult, note: 'story accumulator returned an unreadable payload' };
      }

      const recentEntries = recentParsed.entries;
      const baselineEntries = baselineParsed.entries;
      const sampleTruncated = recentEntries.length >= KEYWORD_SPIKE_MAX_STORIES
        || baselineEntries.length >= KEYWORD_SPIKE_MAX_STORIES;
      if (baselineEntries.length === 0) {
        return {
          ...emptyResult,
          story_count: recentEntries.length,
          sample_truncated: sampleTruncated,
          note: 'baseline unavailable: no pre-window stories were present; spikes were not computed or cached',
        };
      }

      const oldestBaselineMs = baselineEntries[baselineEntries.length - 1]!.lastSeenMs;
      const baselineDurationMs = Math.min(
        KEYWORD_SPIKE_BASELINE_MS - windowMs,
        windowStart - oldestBaselineMs,
      );
      const entries = [...recentEntries, ...baselineEntries];

      // Any chunk failure means the corpus is incomplete: spikes computed from
      // it can be both false (missing baseline stories) and missing (dropped
      // recent stories), so the result is reported with a note and never cached.
      let degraded = false;
      const chunkInto = <T,>(items: T[], size: number): T[][] => {
        const chunks: T[][] = [];
        for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
        return chunks;
      };

      const titles = new Map<string, string>();
      const links = new Map<string, string>();
      const HMGET_CHUNK = 200;
      const hmgetChunks = chunkInto(entries, HMGET_CHUNK);
      const hmgetResults = await Promise.all(hmgetChunks.map(chunk => redisPipeline(
        chunk.map(entry => ['HMGET', `story:track:v1:${entry.hash}`, 'title', 'link']),
      ) as Promise<Array<{ result?: unknown }> | null>));
      hmgetChunks.forEach((chunk, chunkIdx) => {
        const res = hmgetResults[chunkIdx];
        if (!Array.isArray(res) || res.length !== chunk.length) degraded = true;
        chunk.forEach((entry, idx) => {
          const reply = res?.[idx];
          const fields = reply?.result;
          if (!reply || Object.prototype.hasOwnProperty.call(reply, 'error')
            || !Array.isArray(fields) || fields.length !== 2) {
            degraded = true;
            return;
          }
          const title = fields[0];
          if (typeof title !== 'string' || !title) {
            degraded = true;
            return;
          }
          titles.set(entry.hash, title);
          const link = fields[1];
          if (typeof link === 'string' && link) links.set(entry.hash, link);
        });
      });

      const recentHashes = entries
        .filter(entry => entry.lastSeenMs >= windowStart && titles.has(entry.hash))
        .map(entry => entry.hash);
      const sourcesByHash = new Map<string, string[]>();
      const SMEMBERS_CHUNK = 200;
      const smembersChunks = chunkInto(recentHashes, SMEMBERS_CHUNK);
      const smembersResults = await Promise.all(smembersChunks.map(chunk => redisPipeline(
        chunk.map(hash => ['SMEMBERS', `story:sources:v1:${hash}`]),
      ) as Promise<Array<{ result?: unknown }> | null>));
      smembersChunks.forEach((chunk, chunkIdx) => {
        const res = smembersResults[chunkIdx];
        if (!Array.isArray(res) || res.length !== chunk.length) degraded = true;
        chunk.forEach((hash, idx) => {
          const reply = res?.[idx];
          const members = reply?.result;
          if (!reply || Object.prototype.hasOwnProperty.call(reply, 'error')
            || !Array.isArray(members) || members.some(member => typeof member !== 'string')) {
            degraded = true;
            return;
          }
          sourcesByHash.set(hash, members);
        });
      });

      const stories = entries
        .filter(entry => titles.has(entry.hash))
        .map(entry => ({
          title: titles.get(entry.hash) as string,
          lastSeenMs: entry.lastSeenMs,
          sources: sourcesByHash.get(entry.hash) ?? [],
          link: links.get(entry.hash) ?? '',
        }));

      const spikes = computeKeywordSpikesFromStories(stories, {
        nowMs,
        windowMs,
        baselineDurationMs,
        minSpikeCount: minCount,
        spikeMultiplier: DEFAULT_SPIKE_MULTIPLIER,
      }).slice(0, KEYWORD_SPIKE_MAX_STORED).map(spike => ({
        term: spike.term,
        count: spike.count,
        baseline: Math.round(spike.baseline * 100) / 100,
        multiplier: Math.round(spike.multiplier * 100) / 100,
        uniqueSources: spike.uniqueSources,
        sourceNames: spike.sourceNames,
        sampleHeadlines: spike.sampleHeadlines.map((sample) => ({
          title: sample.title,
          source: sample.source,
          link: nlpTruncateUtf8(sample.link, KEYWORD_SPIKE_LINK_MAX_BYTES),
        })),
      }));

      const payload = {
        ...emptyResult,
        spikes,
        story_count: stories.length,
        baseline_hours: baselineDurationMs / 3_600_000,
        sample_truncated: sampleTruncated,
      };
      if (degraded) {
        return {
          ...payload,
          spikes: payload.spikes.slice(0, limit),
          note: 'partial story-store read; spikes may be incomplete and were not cached',
        };
      }
      await setCachedData(cacheKey, payload, KEYWORD_SPIKE_CACHE_TTL_S);
      return { ...payload, spikes: payload.spikes.slice(0, limit) };
    },
    // Redis-only computation: no HTTP endpoint is proxied (types.ts case (a)).
    _apiPaths: [],
  },
];
