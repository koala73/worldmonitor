/**
 * Regional scope for the intel-history timeline: expand a region slug into its
 * member countries and merge per-country timelines into one chronological feed.
 *
 * Region slugs are UN M49 slugs (shared/un-m49-regions.json), which cover the
 * African sub-regions: northern-africa, western-africa, middle-africa (Central
 * Africa), eastern-africa and southern-africa. The dashboard's macro regions
 * ('mena', 'sub-saharan-africa', ...) are accepted as well so the timeline
 * lines up with the regional brief ids (get-regional-brief.ts).
 */

import { unM49RegionCountries } from './un-m49-regions';
import { getForecastMacroRegionMembers } from '../../shared/forecast-macro-regions.js';
import type { ForecastMacroRegionId } from '../../shared/forecast-macro-regions.js';
import type { IntelHistoryRecordView } from './intel-history-client';

/** One Convex read per member country, so wide regions must be narrowed. */
export const MAX_REGION_COUNTRIES = 25;

const MACRO_REGION_IDS = new Set([
  'mena', 'east-asia', 'europe', 'north-america', 'south-asia', 'latam', 'sub-saharan-africa',
]);

/** Friendly aliases for the African sub-regions people actually say. */
const REGION_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  'central-africa': 'middle-africa',
});

/** Member ISO2 codes of a region slug, sorted, or null when the slug is unknown. */
export function resolveRegionCountries(region: string): string[] | null {
  const slug = region.trim().toLowerCase();
  const id = REGION_ALIASES[slug] ?? slug;
  // M49 first: 'sub-saharan-africa' exists in both taxonomies and M49's is canonical.
  const m49 = unM49RegionCountries(id);
  if (m49) return [...m49].sort();
  if (MACRO_REGION_IDS.has(id)) return getForecastMacroRegionMembers(id as ForecastMacroRegionId);
  return null;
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
