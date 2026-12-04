/**
 * Browser entry point for source tiers, provenance risk/type registries,
 * Telegram channel trust, and news credibility scoring.
 *
 * Kept separate from `src/config/feeds.ts` so the dashboard startup graph
 * (which reads feed lists and migrations) does not eagerly pull ~250 KB of
 * provenance declarations and tier tables before news panels or provenance
 * surfaces need them.
 */
import {
  getSourceProvenanceState,
  type SourceProvenanceState,
} from '../../shared/source-provenance';

export { SOURCE_TIERS, declaredSourceTier, getSourceTier } from '../../server/_shared/source-tiers';
export {
  PERSPECTIVE_LABEL_CAVEAT,
  SOURCE_PROPAGANDA_RISK,
  SOURCE_TYPES,
  UNREVIEWED_SOURCE_RISK,
  composeProvenanceSummary,
  describePropagandaBadge,
  getProvenanceFacts,
  getSourcePropagandaRisk,
  getSourceProvenanceState,
  getSourceTierBadgeTitle,
  getSourceType,
  hasDeclaredPropagandaRisk,
  hasDeclaredSourceType,
  hasReviewedPropagandaRisk,
  hasReviewedSourceType,
  isStateAffiliatedSource,
} from '../../shared/source-provenance';
export {
  resolveRegisteredTelegramSourceName,
  resolveTelegramSourceName,
} from '../../shared/telegram-channel-trust';
export { computeCredibilityScore } from '../../shared/news-credibility.js';
export type {
  PropagandaRisk,
  ProvenanceFact,
  SourceProvenanceState,
  SourceRiskProfile,
  SourceType,
} from '../../shared/source-provenance';

/**
 * Provenance state for a configured feed.
 * `reviewed` = present in SOURCE_PROPAGANDA_RISK (any risk including explicit low).
 * `unknown` = not yet reviewed — API still returns a definite profile via getSourcePropagandaRisk.
 */
export function getFeedProvenanceState(sourceName: string): SourceProvenanceState {
  return getSourceProvenanceState(sourceName);
}
