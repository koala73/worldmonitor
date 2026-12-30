import { CONFLICT_ZONES, INTEL_HOTSPOTS } from '@/config/geo';
import type { FlashKeywords, NewsItem } from '@/types';
import { withoutOwnSourceSuffix } from '@/utils/headline-title';
import { tokenizeForMatch } from '@/utils/keyword-match';
import { splitGoogleNewsTitle } from '../../shared/country-coverage-rules';
import { withoutPublisherCredit } from '../../shared/non-event-alert.js';

// Pad both sides for whole-token phrases. The general keyword matcher also
// expands "Russia" to "Russian", which can put a strike on Kyiv in Moscow.
function flashText(text: string): string {
  return ` ${tokenizeForMatch(text).ordered.join(' ')} `;
}

function flashHeadline({ title, publisher, source, link }: NewsItem): string {
  const outlet = publisher?.trim();
  // The RSS fallback has a feed label instead of the Google News publisher.
  // Split only once so a location before a repeated credit survives.
  const google = !outlet && /^https?:\/\/news\.google\.com\/(?:rss\/)?articles\//i.test(link)
    ? splitGoogleNewsTitle(title).source : '';
  const credit = outlet || google || source;
  let headline = title;
  while (true) {
    const exact = withoutOwnSourceSuffix(headline, credit);
    const shorter = exact === headline ? withoutPublisherCredit(headline, outlet) : exact;
    if (shorter === headline) return headline;
    headline = shorter;
  }
}

const tiers = ['places', 'fallback'] as const;

// Merge aliases of the same pin across both catalogs, keeping hotspot order.
function prepareTargets() {
  const pins = new Map<string, FlashKeywords & { lat: number; lon: number }>();
  for (const entry of [...INTEL_HOTSPOTS, ...CONFLICT_ZONES]) {
    if (!entry.flashKeywords) continue;
    const [lon, lat] = 'center' in entry ? entry.center : [entry.lon, entry.lat];
    const key = `${lat},${lon}`;
    const pin = pins.get(key) ?? { lat, lon, places: [], fallback: [] };
    for (const tier of tiers) pin[tier].push(...entry.flashKeywords[tier].map(flashText));
    pins.set(key, pin);
  }
  return [...pins.values()];
}
const targets = prepareTargets();

export function findFlashLocation(item: NewsItem): { lat: number; lon: number } | null {
  const headline = flashText(flashHeadline(item));
  for (const tier of tiers) {
    const matches = new Set<string>();
    for (const target of targets) {
      for (const place of target[tier]) {
        if (headline.includes(place)) matches.add(place);
      }
    }
    if (!matches.size) continue;
    // A shared zone can cover multiple names. If no target covers them all,
    // skip the flash instead of choosing between unrelated places by order.
    const names = [...matches];
    return targets.find(target => names.every(name => target[tier].includes(name))) ?? null;
  }
  return null;
}
