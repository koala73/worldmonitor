import type { ListCountryHeadlinesResponse } from '../../../../src/generated/server/worldmonitor/news/v1/service_server';
import { CODE_TOKEN_ALLOWLIST, countryMentionTerms } from '../../../../shared/country-mention.js';
import { hashString, sha256Hex } from '../../../_shared/hash';
import { runRedisPipeline } from '../../../_shared/redis';
import type { ServerFeed } from './_feeds';

export const INDEX_WINDOW_MS = 60_000;
const MAX_BYTES = 512 * 1024;
const READ_TIMEOUT_MS = 500;
// Background waitUntil fills upload ~230 KB off the response path; 500 ms
// routinely aborts before headers arrive under Edge CPU throttling / cross-region RTT.
export const BACKGROUND_WRITE_TIMEOUT_MS = 3_000;

type Index = {
  readAt: number;
  expiresAt: number;
  countries: ListCountryHeadlinesResponse['countries'];
};

// The RPC accepts any two letters. Ask the matcher itself, including ICU
// territories and aliases outside the dashboard's country list.
function buildCatalog(feeds: ServerFeed[], linkSharing: Set<ServerFeed>) {
  const terms = Array.from({ length: 26 * 26 }, (_, i) =>
    countryMentionTerms(String.fromCharCode(65 + Math.floor(i / 26), 65 + i % 26)))
    .filter(t => t.names.length || t.demonyms.length || CODE_TOKEN_ALLOWLIST.has(t.code));
  const sources = feeds.map(feed => [feed.name, feed.url, linkSharing.has(feed)]);
  const fingerprint = hashString(JSON.stringify([sources, terms]));
  return { terms, fingerprint };
}

let catalog: ReturnType<typeof buildCatalog> | undefined;

export function headlineCatalog(feeds: ServerFeed[], linkSharing: Set<ServerFeed>) {
  return catalog ??= buildCatalog(feeds, linkSharing);
}

// GETRANGE bounds even a corrupt value. Bind the checksum to the catalog,
// ranking version and age policy so a damaged or misplaced bucket cannot
// silently turn into an empty country. Only a confirmed miss permits a fill.
export async function readIndex(key: string, now: number): Promise<Index | 'miss' | null> {
  const [reply] = await runRedisPipeline([['GETRANGE', key, 0, MAX_BYTES]], false, READ_TIMEOUT_MS);
  const value = reply?.result;
  if (reply?.error || typeof value !== 'string') return null;
  if (!value) return 'miss';
  if (value.length > MAX_BYTES || new TextEncoder().encode(value).length > MAX_BYTES) return null;
  const json = value.slice(64);
  if (await sha256Hex(key + json) !== value.slice(0, 64)) return null;
  try {
    const index = JSON.parse(json) as Index;
    if (!Number.isSafeInteger(index.readAt) || !Number.isSafeInteger(index.expiresAt)
      || index.readAt > now || index.expiresAt > index.readAt + INDEX_WINDOW_MS
      || index.expiresAt <= Date.now() || !index.countries || typeof index.countries !== 'object'
      || Array.isArray(index.countries)) return null;
    return index;
  } catch {
    return null;
  }
}

export async function writeIndex(key: string, index: Index, timeoutMs = READ_TIMEOUT_MS): Promise<void> {
  const json = JSON.stringify(index);
  if (json.length + 64 > MAX_BYTES || new TextEncoder().encode(json).length + 64 > MAX_BYTES) return;
  const value = await sha256Hex(key + json) + json;
  // Absolute expiry includes scan, transfer and Redis queue time. A slower
  // concurrent reader must never replace a newer snapshot.
  if (index.expiresAt <= Date.now()) return;
  await runRedisPipeline([['SET', key, value, 'PXAT', index.expiresAt, 'NX']], false, timeoutMs);
}
