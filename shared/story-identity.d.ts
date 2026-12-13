/**
 * Types for shared/story-identity.js — the single "same news story?"
 * similarity definition (#4919). See the .js module doc for method
 * details and tuning provenance.
 */

/** Dual-view story vector — opaque; produce with storyVector(), compare
 * with cosineSimilarity(). `u` = uniform-weight view, `b` =
 * entity/number-boosted view; similarity is the min of both cosines. */
export interface StoryVector {
  u: Float64Array;
  b: Float64Array;
  /** Content-token set (lexical vectors only) — drives the containment
   * rescue for truncated headlines; absent on semantic-provider vectors. */
  t?: Set<string>;
  /** Exact lexical weights keep projection collisions out of identity scoring. */
  f?: { u: Map<string, number>; b: Map<string, number> };
}

export const STORY_SIMILARITY_THRESHOLD: number;

export function normalizeStoryText(text: string): string;
export function stripAttributionSuffix(
  text: string,
  options?: { allowPipe?: boolean },
): string;
export function stripOwnSourceTail(title: string, source?: string | null): string;
export function candidateTokens(text: string): Set<string>;
export function setStoryVectorProvider(
  provider: ((text: string) => StoryVector | null) | null,
): void;
export function storyVector(text: string): StoryVector | null;
export function cosineSimilarity(a: StoryVector | null, b: StoryVector | null): number;
export function storySimilarity(textA: string, textB: string): number;
export function isSameStory(textA: string, textB: string, threshold?: number): boolean;
export function clusterTexts(texts: string[], opts?: { threshold?: number }): number[][];

export function deriveFeatureHashSalt(value: unknown): number;
export function setFeatureHashSalt(value: string | null | undefined): number;
export function activeFeatureHashSalt(): number;

export function normalizeNewsStoryTitle(title: string): string;
export function classifyCacheIdentity(title: string): string;
export const NEWS_PUBLISHER_COVERAGE_PREFIX: string;
export function newsPublisherCoverageKey(title: string): string;
export function newsPublisherCoverageKeys(title: string, source?: string | null): string[];
export const NEWS_PUBLISHER_REPRINTS_PREFIX: string;
export function newsPublisherReprintsKey(coverageKey: string): string;
