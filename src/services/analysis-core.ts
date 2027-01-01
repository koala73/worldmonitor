/**
 * Core analysis functions shared between main thread and worker.
 * All functions here are PURE (no side effects, no external state).
 *
 * The clustering algorithm (clusterNewsCore, aggregateThreats,
 * MAX_CLUSTER_NEWS_ITEMS) and its input/output types now live in
 * shared/news-clustering-core.js (issue #5697) so server-side MCP tools
 * cluster identically; they are re-exported here unchanged. This module keeps
 * the correlation signal detection algorithms, which pull in entity
 * extraction and other client-coupled modules. The market-alert detectors and
 * the pipeline flow-drop detector live in shared/market-alert-core.js
 * (issue #8867) so a Railway seeder emits the same alerts, and the
 * convergence, triangulation and velocity-spike detectors live in
 * shared/correlation-findings-core.js (issue #11687) so the
 * intelligence-finding producer raises the same findings.
 *
 * Both the main-thread services and the Web Worker import from here.
 */

import {
  SIMILARITY_THRESHOLD,
  tokenize,
  jaccardSimilarity,
} from '../../shared/text-analysis-core.js';

import {
  generateSignalId,
  generateDedupeKey,
  predictionChangesSnapshot,
  extractTopics,
  detectPipelineFlowDrops,
  detectMarketAlerts,
} from '../../shared/market-alert-core.js';
import { extractEntitiesFromClusters } from './entity-extraction';
import {
  detectConvergence,
  detectTriangulation,
  detectVelocitySpikes,
  updateTopicVelocityHistory,
  type TopicVelocityPoint,
} from '../../shared/correlation-findings-core.js';

export {
  predictionMarketKey,
  detectPipelineFlowDrops,
} from '../../shared/market-alert-core.js';
export {
  MAX_CLUSTER_NEWS_ITEMS,
  aggregateThreats,
  clusterNewsCore,
} from '../../shared/news-clustering-core.js';
export type {
  NewsItemCore,
  NewsItemWithTier,
  ClusteredEventCore,
} from '../../shared/news-clustering-core.js';
import type { ClusteredEventCore } from '../../shared/news-clustering-core.js';

// Re-export for convenience
export {
  SIMILARITY_THRESHOLD,
  tokenize,
  jaccardSimilarity,
  generateSignalId,
  generateDedupeKey,
};

export interface PredictionMarketCore {
  title: string;
  yesPrice: number;
  volume?: number;
  url?: string;
}

export interface MarketDataCore {
  symbol: string;
  name: string;
  display: string;
  price: number | null;
  change: number | null;
}

export type SignalType =
  | 'prediction_leads_news'
  | 'news_leads_markets'
  | 'silent_divergence'
  | 'velocity_spike'
  | 'keyword_spike'
  | 'convergence'
  | 'triangulation'
  | 'flow_drop'
  | 'flow_price_divergence'
  | 'geo_convergence'
  | 'explained_market_move'
  | 'hotspot_escalation'
  | 'sector_cascade'
  | 'military_surge';

/**
 * One article a signal was built from. `correlatedNews` looks like this but is
 * NOT — it carries cluster IDs, not links (see `correlatedNews` below), so a
 * signal that wants to be drilled into needs this shape instead. Mirrors
 * `HeadlineWithUrl` in shared/analysis-focal-points.ts, plus the source name
 * and publication time the news pipeline already carries.
 */
export interface SignalArticle {
  title: string;
  source: string;
  link?: string;
  publishedAt?: number;
}

export interface CorrelationSignalCore {
  id: string;
  type: SignalType;
  title: string;
  description: string;
  confidence: number;
  timestamp: Date;
  data: {
    newsVelocity?: number;
    marketChange?: number;
    /** Signed change in YES probability, in points: negative when the market fell. */
    predictionShift?: number;
    relatedTopics?: string[];
    correlatedEntities?: string[];
    correlatedNews?: string[];
    explanation?: string;
    term?: string;
    baseline?: number;
    multiplier?: number;
    sourceCount?: number;
    /**
     * Distinct source names behind `sourceCount`. Emitters must derive both
     * from the same set so the count and the names cannot disagree.
     */
    sourceNames?: string[];
    /** Bounded evidence list — the articles the signal was built from. */
    articles?: SignalArticle[];
  };
}

export type SourceType = 'wire' | 'gov' | 'intel' | 'mainstream' | 'market' | 'tech' | 'other' | 'unknown';

export interface StreamSnapshot {
  newsVelocity: Map<string, number>;
  marketChanges: Map<string, number>;
  predictionChanges: Map<string, number>;
  topicVelocityHistory: Map<string, TopicVelocityPoint[]>;
  timestamp: number;
}

// ============================================================================
// CORRELATION FUNCTIONS
// ============================================================================

export { detectConvergence, detectTriangulation };

// The dashboard holds the history in memory per tab, so it keeps its earlier
// cap; the server producer keeps the full 7 days (TOPIC_HISTORY_MAX_POINTS).
export const CLIENT_TOPIC_HISTORY_MAX_POINTS = 1000;

// Signals below this confidence are never returned.
const MIN_SIGNAL_CONFIDENCE = 0.6;

/**
 * Analyze correlations between news, predictions, and markets.
 * Pure function - state management (snapshots, deduplication) handled by caller.
 */
export function analyzeCorrelationsCore(
  events: ClusteredEventCore[],
  predictions: PredictionMarketCore[],
  markets: MarketDataCore[],
  previousSnapshot: StreamSnapshot | null,
  getSourceType: (source: string) => SourceType,
  isRecentDuplicate: (key: string) => boolean,
  markSignalSeen: (key: string) => void
): { signals: CorrelationSignalCore[]; snapshot: StreamSnapshot } {
  const signals: CorrelationSignalCore[] = [];
  const now = Date.now();

  // Mark a dedupe key only once its signal is returned. Candidates dropped by
  // the cold-start return or the confidence/type filters below must stay
  // eligible, not be suppressed for their whole TTL. Each detector marks a key
  // right before pushing its signal, so the k-th key belongs to the k-th signal.
  const dedupeKeys = new Map<CorrelationSignalCore, string>();
  const deferMarks = (detect: (mark: (key: string) => void) => CorrelationSignalCore[]) => {
    const keys: string[] = [];
    const found = detect(key => { keys.push(key); });
    if (keys.length === found.length) found.forEach((signal, i) => dedupeKeys.set(signal, keys[i]!));
    else keys.forEach(markSignalSeen);
    return found;
  };

  const newsTopics = extractTopics(events);
  const pipelineFlowSignals = deferMarks(mark => detectPipelineFlowDrops(events, isRecentDuplicate, mark));
  // Only a flow drop that will be returned counts as flow news; a weak one
  // stays unmarked and would otherwise block flow/price divergence every pass.
  const pipelineFlowMentions = pipelineFlowSignals.filter(s => s.confidence >= MIN_SIGNAL_CONFIDENCE).length;

  const newsEntityContexts = extractEntitiesFromClusters(events);

  const previousHistory = previousSnapshot?.topicVelocityHistory ?? new Map<string, TopicVelocityPoint[]>();
  const currentHistory = updateTopicVelocityHistory(previousHistory, newsTopics, now, CLIENT_TOPIC_HISTORY_MAX_POINTS);

  const currentSnapshot: StreamSnapshot = {
    newsVelocity: newsTopics,
    marketChanges: new Map(markets.map(m => [m.symbol, m.change ?? 0])),
    predictionChanges: predictionChangesSnapshot(predictions),
    topicVelocityHistory: currentHistory,
    timestamp: now,
  };

  if (!previousSnapshot) {
    return { signals: [], snapshot: currentSnapshot };
  }

  signals.push(...deferMarks(mark => detectVelocitySpikes(newsTopics, previousHistory, isRecentDuplicate, mark, now)));

  signals.push(...deferMarks(mark => detectMarketAlerts({
    markets,
    predictions,
    previousPredictionChanges: previousSnapshot.predictionChanges,
    newsTopics,
    newsEntityContexts,
    pipelineFlowMentions,
    isRecentDuplicate,
    markSignalSeen: mark,
  })));

  // Add convergence and triangulation signals
  signals.push(...deferMarks(mark => detectConvergence(events, getSourceType, isRecentDuplicate, mark)));
  signals.push(...deferMarks(mark => detectTriangulation(events, getSourceType, isRecentDuplicate, mark)));
  signals.push(...pipelineFlowSignals);

  // Only return high-confidence signals, one per type to avoid spam. Filter by
  // confidence first so a weak candidate cannot take its type's only slot.
  const confident = signals.filter(s => s.confidence >= MIN_SIGNAL_CONFIDENCE);
  const returned = confident.filter((sig, idx) =>
    confident.findIndex(s => s.type === sig.type) === idx
  );
  for (const signal of returned) {
    const key = dedupeKeys.get(signal);
    if (key !== undefined) markSignalSeen(key);
  }
  return {
    signals: returned,
    snapshot: currentSnapshot,
  };
}
