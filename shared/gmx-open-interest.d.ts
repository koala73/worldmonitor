export * from '../scripts/shared/gmx-open-interest.js';
export const GMX_NETWORK: 'arbitrum';
export const GMX_SNAPSHOT_MAX_AGE_MS: number;

export interface GmxMarketConfig {
  symbol: string;
  display: string;
  address: string;
}

export const GMX_MARKETS: readonly GmxMarketConfig[];

export interface GmxOpenInterestMarket {
  symbol: string;
  display: string;
  address: string;
  /** Decimal integer string of token units; "" when unavailable. */
  longInterest: string;
  shortInterest: string;
  /** long / (long + short) as 0-1; null when zero total, unavailable or stale. */
  longShare: number | null;
  /** Upstream market update time in epoch milliseconds; 0 when absent. */
  updatedAt: number;
  stale: boolean;
  unavailable: boolean;
}

export interface GmxOpenInterestSnapshot {
  ts: number;
  fetchedAt: string;
  network: 'arbitrum';
  sourceState: string;
  freshness: string;
  markets: GmxOpenInterestMarket[];
}

export function parseIntegerString(value: unknown): { raw: string; value: bigint } | null;
export function computeLongShare(longInterest: unknown, shortInterest: unknown): number | null;
export function isGmxSnapshotStale(updatedAt: number, now: number, maxAgeMs?: number): boolean;
export function buildGmxOpenInterestSnapshot(payload: unknown, now?: number): GmxOpenInterestSnapshot;
export function validateGmxSnapshot(snapshot: unknown): snapshot is GmxOpenInterestSnapshot;
export function applyGmxFreshness<T extends { ts?: number; markets?: readonly { symbol?: string; longShare?: number | null; updatedAt?: number; stale?: boolean; unavailable?: boolean }[] }>(snapshot: T, now?: number): T;
