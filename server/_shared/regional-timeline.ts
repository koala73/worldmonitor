/**
 * Regional scope for the intel-history timeline: expand a region slug into its
 * member countries and merge per-country timelines into one chronological feed.
 *
 * Region slugs are UN M49 slugs (shared/un-m49-regions.json), which cover the
 * African sub-regions: northern-africa, western-africa, middle-africa (Central
 * Africa), eastern-africa and southern-africa. The dashboard's macro regions
 * are accepted as well so the timeline lines up with the regional brief ids
 * (get-regional-brief.ts); only those within MAX_REGION_COUNTRIES (mena,
 * north-america, south-asia) can be read, the rest get sub-region suggestions.
 */

import { UN_M49_REGION_IDS, unM49RegionCountries } from './un-m49-regions';
import { getForecastMacroRegionMembers } from '../../shared/forecast-macro-regions.js';
import type { ForecastMacroRegionId } from '../../shared/forecast-macro-regions.js';
import type { IntelHistoryRecordView } from './intel-history-client';

/** One Convex read per member country, so wide regions must be narrowed. */
export const MAX_REGION_COUNTRIES = 25;

export const MACRO_REGION_IDS: ReadonlySet<string> = new Set([
  'mena', 'east-asia', 'europe', 'north-america', 'south-asia', 'latam', 'sub-saharan-africa',
]);

/** Friendly aliases for the African sub-regions people actually say. */
export const REGION_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  'central-africa': 'middle-africa',
});

export interface ResolvedRegion {
  /** Canonical slug (alias resolved), used in cache keys. */
  id: string;
  /** Member ISO2 codes, sorted. */
  countries: string[];
}

/** Canonical id and sorted members of a region slug, or null when the slug is unknown. */
export function resolveRegion(region: string): ResolvedRegion | null {
  const slug = region.trim().toLowerCase();
  const id = REGION_ALIASES[slug] ?? slug;
  // M49 first: 'sub-saharan-africa' exists in both taxonomies and M49's is canonical.
  const m49 = unM49RegionCountries(id);
  if (m49) return { id, countries: [...m49].sort() };
  if (MACRO_REGION_IDS.has(id)) {
    return { id, countries: [...getForecastMacroRegionMembers(id as ForecastMacroRegionId)].sort() };
  }
  return null;
}

/** Member ISO2 codes of a region slug, sorted, or null when the slug is unknown. */
export function resolveRegionCountries(region: string): string[] | null {
  return resolveRegion(region)?.countries ?? null;
}

/**
 * Readable M49 regions (mostly) inside an oversized region, largest first, so
 * a rejected `latam` points at south-america rather than at an African example.
 * "Mostly" = at least 75% of the sub-region's members: the macro taxonomy
 * leaves out a few territories (e.g. Falklands) that M49 lists.
 */
export function suggestSubRegions(countries: readonly string[], max = 3): string[] {
  const members = new Set(countries);
  return UN_M49_REGION_IDS
    .map((id) => {
      const list = unM49RegionCountries(id) ?? [];
      return { id, size: list.length, inside: list.filter((c) => members.has(c)).length };
    })
    .filter(({ size, inside }) => size > 0 && size <= MAX_REGION_COUNTRIES && inside >= 0.75 * size)
    .sort((a, b) => b.inside - a.inside || a.id.localeCompare(b.id))
    .slice(0, max)
    .map(({ id }) => id);
}

/**
 * Merge per-country pages into one newest-first list. Records are kept only if
 * their country is a member of the region (guards against an upstream that
 * ignores the scope), de-duplicated by id, and capped at `limit`.
 */
export function mergeRegionalTimeline(
  pages: ReadonlyArray<{ country: string; records: IntelHistoryRecordView[] }>,
  members: ReadonlySet<string>,
  limit: number,
): IntelHistoryRecordView[] {
  const seen = new Set<string>();
  const merged: IntelHistoryRecordView[] = [];
  for (const page of pages) {
    for (const record of page.records) {
      if (!members.has(record.country || page.country)) continue;
      if (record.id && seen.has(record.id)) continue;
      if (record.id) seen.add(record.id);
      merged.push(record);
    }
  }
  merged.sort((a, b) => b.occurredAt - a.occurredAt || a.id.localeCompare(b.id));
  return merged.slice(0, limit);
}
