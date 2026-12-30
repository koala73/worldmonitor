export type BootstrapTier = 'fast' | 'slow' | 'on-demand';

export const BOOTSTRAP_CACHE_KEYS: Readonly<Record<string, string> & {
  chinaMacro: string;
  chinaReleaseCalendar: string;
  weatherAlerts: string;
}>;
export const BOOTSTRAP_TIERS: Readonly<Record<string, BootstrapTier>>;
export const PUBLIC_WEATHER_BOOTSTRAP_KEY: 'weatherAlerts';
export const PUBLIC_UCDP_BOOTSTRAP_KEY: 'ucdpEvents';

export function bootstrapTierKeyNames(
  tier: BootstrapTier,
  options?: { iranEventsEnabled?: boolean },
): string[];

/** Whether a key may share one multi-key read: tiered, or on-demand but slow-tier sized. */
export function isMultiKeyReadableKey(name: string): boolean;

export function resolveBootstrapRegistry(options?: { iranEventsEnabled?: boolean }): {
  cacheKeys: Record<string, string>;
  tiers: Record<string, BootstrapTier>;
};
