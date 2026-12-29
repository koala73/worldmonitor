/**
 * Correlation findings core: the source convergence, intel triangulation and
 * news velocity spike detectors, moved from src/services/analysis-core.ts
 * (which re-exports them) so the
 * intelligence-finding producer (scripts/seed-intelligence-findings.mjs)
 * raises the same findings the dashboard shows (issue #11687).
 *
 * ESM, depends only on ./market-alert-core.js, ./text-analysis-core.js and
 * ./news-clustering-core.js. Types in correlation-findings-core.d.ts.
 */

import { NEWS_VELOCITY_THRESHOLD, generateDedupeKey, generateSignalId } from './market-alert-core.js';
import { SUPPRESSED_TRENDING_TERMS } from './text-analysis-core.js';
import { effectivePubDateMs } from './news-clustering-core.js';

export const TOPIC_BASELINE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const TOPIC_BASELINE_SPIKE_MULTIPLIER = 3;
// Seven days of five-minute samples, so the producer's cap never cuts the
// baseline window short. The dashboard keeps its own smaller cap
// (src/services/analysis-core.ts) because it holds the history in memory.
export const TOPIC_HISTORY_MAX_POINTS = 7 * 24 * 12;
const CONVERGENCE_WINDOW_MS = 60 * 60 * 1000;
const CRITICAL_SOURCE_TYPES = ['wire', 'gov', 'intel'];

export function pruneVelocityHistory(history, now) {
  return history.filter(point => now - point.timestamp <= TOPIC_BASELINE_WINDOW_MS);
}

function averageVelocity(history) {
  if (history.length === 0) return 0;
  const total = history.reduce((sum, point) => sum + point.velocity, 0);
  return total / history.length;
}

/** Appends this tick's velocity per topic to the pruned 7-day history, keeping at most `maxPoints` per topic. */
export function updateTopicVelocityHistory(previousHistory, newsTopics, now, maxPoints = TOPIC_HISTORY_MAX_POINTS) {
  const currentHistory = new Map();
  const topicUniverse = new Set([...previousHistory.keys(), ...newsTopics.keys()]);
  for (const topic of topicUniverse) {
    const prior = pruneVelocityHistory(previousHistory.get(topic) ?? [], now);
    const updated = [...prior, { timestamp: now, velocity: newsTopics.get(topic) ?? 0 }];
    if (updated.length > maxPoints) {
      updated.splice(0, updated.length - maxPoints);
    }
    currentHistory.set(topic, updated);
  }
  return currentHistory;
}

export function detectConvergence(events, getSourceType, isRecentDuplicate, markSignalSeen, now = Date.now()) {
  const signals = [];

  for (const event of events) {
    if (!event.allItems || event.allItems.length < 3) continue;

    const recentItems = event.allItems.filter(
      item => now - effectivePubDateMs(item) < CONVERGENCE_WINDOW_MS
    );
    if (recentItems.length < 3) continue;

    const sourceTypes = new Set();
    for (const item of recentItems) {
      sourceTypes.add(getSourceType(item.source));
    }

    if (sourceTypes.size >= 3) {
      const types = Array.from(sourceTypes).filter(t => t !== 'other' && t !== 'unknown');
      const dedupeKey = generateDedupeKey('convergence', event.id, sourceTypes.size);

      if (!isRecentDuplicate(dedupeKey) && types.length >= 3) {
        markSignalSeen(dedupeKey);
        signals.push({
          id: generateSignalId(),
          type: 'convergence',
          title: 'Source Convergence',
          description: `"${event.primaryTitle.slice(0, 50)}..." reported by ${types.join(', ')} (${recentItems.length} sources in 60m)`,
          confidence: Math.min(0.95, 0.6 + sourceTypes.size * 0.1),
          timestamp: new Date(now),
          data: {
            newsVelocity: recentItems.length,
            relatedTopics: types,
          },
        });
      }
    }
  }

  return signals;
}

export function detectTriangulation(events, getSourceType, isRecentDuplicate, markSignalSeen, now = Date.now()) {
  const signals = [];

  for (const event of events) {
    if (!event.allItems || event.allItems.length < 3) continue;

    const typePresent = new Set();
    for (const item of event.allItems) {
      const t = getSourceType(item.source);
      if (CRITICAL_SOURCE_TYPES.includes(t)) typePresent.add(t);
    }

    if (typePresent.size === 3) {
      const dedupeKey = generateDedupeKey('triangulation', event.id, 3);

      if (!isRecentDuplicate(dedupeKey)) {
        markSignalSeen(dedupeKey);
        signals.push({
          id: generateSignalId(),
          type: 'triangulation',
          title: 'Intel Triangulation',
          description: `Wire + Gov + Intel aligned: "${event.primaryTitle.slice(0, 45)}..."`,
          confidence: 0.9,
          timestamp: new Date(now),
          data: {
            newsVelocity: event.sourceCount,
            relatedTopics: Array.from(typePresent),
          },
        });
      }
    }
  }

  return signals;
}

/**
 * Topics whose velocity this tick exceeds both the absolute threshold and
 * 3x their 7-day baseline (`previousHistory`, as kept by
 * updateTopicVelocityHistory).
 */
export function detectVelocitySpikes(newsTopics, previousHistory, isRecentDuplicate, markSignalSeen, now = Date.now()) {
  const signals = [];
  for (const [topic, velocity] of newsTopics) {
    if (SUPPRESSED_TRENDING_TERMS.has(topic)) continue;
    const baselineHistory = pruneVelocityHistory(previousHistory.get(topic) ?? [], now);
    const baseline = averageVelocity(baselineHistory);
    const exceedsAbsoluteThreshold = velocity > NEWS_VELOCITY_THRESHOLD * 2;
    const exceedsBaseline = baseline > 0
      ? velocity > baseline * TOPIC_BASELINE_SPIKE_MULTIPLIER
      : exceedsAbsoluteThreshold;

    if (!exceedsAbsoluteThreshold || !exceedsBaseline) continue;

    const multiplier = baseline > 0 ? velocity / baseline : 0;
    const dedupeKey = generateDedupeKey('velocity_spike', topic, velocity);
    if (!isRecentDuplicate(dedupeKey)) {
      markSignalSeen(dedupeKey);
      const baselineText = baseline > 0
        ? `${baseline.toFixed(1)} baseline (${multiplier.toFixed(1)}x)`
        : 'cold-start baseline';
      signals.push({
        id: generateSignalId(),
        type: 'velocity_spike',
        title: 'News Velocity Spike',
        description: `"${topic}" coverage surging: ${velocity.toFixed(1)} activity score vs ${baselineText}`,
        confidence: Math.min(0.9, 0.45 + (multiplier > 0 ? multiplier / 8 : velocity / 18)),
        timestamp: new Date(now),
        data: {
          newsVelocity: velocity,
          relatedTopics: [topic],
          baseline,
          multiplier: baseline > 0 ? multiplier : undefined,
          explanation: baseline > 0
            ? `Velocity ${velocity.toFixed(1)} is ${multiplier.toFixed(1)}x above baseline ${baseline.toFixed(1)}`
            : `Velocity ${velocity.toFixed(1)} exceeded cold-start threshold`,
        },
      });
    }
  }
  return signals;
}
