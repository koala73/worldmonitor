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
