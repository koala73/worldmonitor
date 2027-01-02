// Public trust overlay for curated Telegram channels (#6600).
//
// Add or edit a channel in data/telegram-channels.json, then run `npm run
// generate`. That writes telegram-channel-trust.json, which this module, the
// relay and the strike detectors read. A channel's `trust.tier` is its public
// editorial tier. Its own `tier` is only the poll priority. Wire/gov publishers
// and anonymous OSINT aggregators are not the same source class, so do not copy
// one tier to the other.
//
// Extension point for #6654 Track A: add an analogous X-account overlay and
// spread it the same way. Keep this file Telegram-only.
//
// Types are duplicated (not imported) so this module stays a leaf and
// shared/source-provenance.ts can spread the records without a cycle.

import telegramChannelTrust from './telegram-channel-trust.json';

type SourceType = 'wire' | 'gov' | 'intel' | 'mainstream' | 'market' | 'tech' | 'other' | 'unknown';
type PropagandaRisk = 'low' | 'medium' | 'high' | 'unknown';

interface SourceRiskProfile {
  risk: PropagandaRisk;
  stateAffiliated?: string;
  knownBiases?: string[];
  note?: string;
}

export interface TelegramChannelTrustEntry {
  handle: string;
  /** Public registry key. Matches the Telegram channel `label` (display name). */
  name: string;
  tier: 1 | 2 | 3 | 4;
  type: SourceType;
  risk: PropagandaRisk;
  stateAffiliated?: string;
  knownBiases?: string[];
  note: string;
  /** True for a channel that only repeats other outlets' headlines. It never corroborates a strike. */
  repeatsOtherOutlets: boolean;
}

export const TELEGRAM_CHANNEL_TRUST = telegramChannelTrust as readonly TelegramChannelTrustEntry[];

function telegramRiskProfile(entry: TelegramChannelTrustEntry): SourceRiskProfile {
  return {
    risk: entry.risk,
    ...(entry.stateAffiliated ? { stateAffiliated: entry.stateAffiliated } : {}),
    ...(entry.knownBiases ? { knownBiases: entry.knownBiases } : {}),
    note: entry.note,
  };
}

export const TELEGRAM_SOURCE_TYPES: Record<string, SourceType> = Object.fromEntries(
  TELEGRAM_CHANNEL_TRUST.map((entry) => [entry.name, entry.type]),
);

export const TELEGRAM_SOURCE_PROPAGANDA_RISK: Record<string, SourceRiskProfile> = Object.fromEntries(
  TELEGRAM_CHANNEL_TRUST.map((entry) => [entry.name, telegramRiskProfile(entry)]),
);

export const TELEGRAM_SOURCE_TIERS: Record<string, number> = Object.fromEntries(
  TELEGRAM_CHANNEL_TRUST.map((entry) => [entry.name, entry.tier]),
);

export const TELEGRAM_HANDLE_TO_PUBLIC_NAME: Record<string, string> = Object.fromEntries(
  TELEGRAM_CHANNEL_TRUST.map((entry) => [entry.handle, entry.name]),
);

function normalizeTelegramHandle(handle: string): string {
  return handle.trim().replace(/^@/, '').toLowerCase();
}

const TELEGRAM_NORMALIZED_HANDLE_TO_PUBLIC_NAME: ReadonlyMap<string, string> = (() => {
  const entries = new Map<string, string>();
  for (const entry of TELEGRAM_CHANNEL_TRUST) {
    const normalizedHandle = normalizeTelegramHandle(entry.handle);
    if (entries.has(normalizedHandle)) {
      throw new Error(`Duplicate Telegram trust handle: ${entry.handle}`);
    }
    entries.set(normalizedHandle, entry.name);
  }
  return entries;
})();

/** Resolve a trust-registry key only when the immutable channel handle is registered. */
export function resolveRegisteredTelegramSourceName(handle?: string): string | null {
  const trimmedHandle = handle?.trim();
  if (!trimmedHandle) return null;
  return TELEGRAM_NORMALIZED_HANDLE_TO_PUBLIC_NAME.get(normalizeTelegramHandle(trimmedHandle)) ?? null;
}

/** Resolve the public trust-registry key for a Telegram feed item. */
export function resolveTelegramSourceName(channelTitle?: string, handle?: string): string {
  const trimmedHandle = handle?.trim();
  const mapped = resolveRegisteredTelegramSourceName(trimmedHandle);
  if (mapped) return mapped;
  const title = channelTitle?.trim();
  if (title) return title;
  return trimmedHandle || 'telegram';
}
