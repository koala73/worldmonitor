export const PREFERENCE_VARIANTS = ['full', 'tech', 'finance', 'happy', 'commodity', 'energy'] as const;

export type PreferenceVariant = (typeof PREFERENCE_VARIANTS)[number];

export function isPreferenceVariant(value: unknown): value is PreferenceVariant {
  return typeof value === 'string' && (PREFERENCE_VARIANTS as readonly string[]).includes(value);
}

export const ACCOUNT_PROVENANCE_PREFERENCE_KEYS = [
  'worldmonitor-free-tier-source-ownership',
  'worldmonitor-free-tier-layer-ownership',
] as const;

/**
 * Choices that belong to the account, not to one dashboard variant. A write to
 * any variant's row copies the value to the account's other rows, and a
 * variant's first row starts from it. Each needs an explicit value for both
 * states ('1' / '0'), never a removal, so the latest choice always propagates.
 */
export const ACCOUNT_WIDE_PREFERENCE_KEYS = [
  'wm-analytics-opt-out',
] as const;

export const ROLLING_DEPLOYMENT_PREFERENCE_KEYS = [
  ...ACCOUNT_PROVENANCE_PREFERENCE_KEYS,
  ...ACCOUNT_WIDE_PREFERENCE_KEYS,
  'wm-font-scale',
  'wm-live-media-idle-stop',
  'wm-live-news-autoplay',
  'wm-pinned-investigations',
] as const;
