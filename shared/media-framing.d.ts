export type FramingLabel = 'favorable' | 'neutral' | 'critical' | 'hostile';
export const FRAMING_LABELS: readonly FramingLabel[];
export const MEDIA_FRAMING_METHOD: string;
export const MEDIA_FRAMING_PROMPT_VERSION: string;
export const MEDIA_FRAMING_KEY_PREFIX: string;
export const MEDIA_FRAMING_INDEX_KEY: string;
export function mediaFramingKey(subject: string): string;
export function framingUrlHash(link: string): string;
export function framingTitleHash(title: string): string;
export function isFramingLabel(value: unknown): value is FramingLabel;
export function isValidStoredFramingLabel(value: unknown): value is StoredFramingLabel;
export function healthyFeedCacheEntry(value: unknown): { items: unknown[] } | null;
export function isAttributableOutletProfile<T extends { country: string; ownershipClass: string }>(profile: T | null | undefined): profile is T;
export function parsePerspectiveFeedRow(
  value: unknown,
  source: string,
  now: number,
  cutoff: number,
  revoked: ReadonlySet<string>,
  futureToleranceMs?: number,
): PerspectiveFeedRow | null;

export interface PerspectiveFeedRow {
  publisher: string;
  title: string;
  link: string;
  publishedAt: number;
  lang: string | null;
}

export interface StoredFramingLabel {
  framing: FramingLabel;
  model: string;
  link: string;
  titleHash: string;
  publishedAt: number;
}

/** The value under mediaFramingKey(subject). */
export interface StoredFraming {
  promptVersion: string;
  method: string;
  updatedAt: number;
  labels: Record<string, StoredFramingLabel>;
}
