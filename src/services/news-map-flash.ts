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

// "Kyiv TV Tower" and "Iran Press Conference" read like outlets, but they are
// part of the story.
const notAnOutlet = /\s(?:tower|station|building|headquarters|hq|studios?|cent(?:re|er)|conference)$/i;
// In "Iran-backed Houthis", Iran is not where the story happened.
const sponsor = /[\p{L}.]{1,40}[-\u2010\u2011](?:backed|aligned|allied|linked|led|funded|sponsored)(?!\p{L})/giu;

function flashHeadline({ title, publisher, source, link }: NewsItem): string {
  const outlet = publisher?.trim();
  // The RSS fallback has a feed label instead of the Google News publisher.
  // Split only once so a location before a repeated credit survives.
  const google = !outlet && /^https?:\/\/news\.google\.com\/(?:rss\/)?articles\//i.test(link)
    ? splitGoogleNewsTitle(title).source : '';
  const known = outlet || google;
  const credit = known || source;
  // Feeds disagree on a leading "The". With a known publisher, no other ending
  // is a credit: "Explosion reported - Kyiv TV Tower" keeps its place.
  const bare = credit.replace(/^the\s+/i, '');
  let headline = title;
  while (true) {
    const exact = [credit, bare, bare && `The ${bare}`].reduce(withoutOwnSourceSuffix, headline);
    const shorter = exact === headline && !known && !notAnOutlet.test(headline.trimEnd())
      ? withoutPublisherCredit(headline) : exact;
    if (shorter === headline) return headline;
    headline = shorter;
  }
}

const tiers = ['places', 'capitals', 'fallback', 'actors'] as const;

// Merge aliases of the same pin across both catalogs, keeping hotspot order.
function prepareTargets() {
  const pins = new Map<string, FlashKeywords & { lat: number; lon: number }>();
  for (const entry of [...INTEL_HOTSPOTS, ...CONFLICT_ZONES]) {
    if (!entry.flashKeywords) continue;
    const [lon, lat] = 'center' in entry ? entry.center : [entry.lon, entry.lat];
    const key = `${lat},${lon}`;
    const pin = pins.get(key) ?? { lat, lon, places: [], capitals: [], fallback: [], actors: [] };
    for (const tier of tiers) pin[tier].push(...entry.flashKeywords[tier].map(flashText));
    // Tokens match exactly, so an actor also needs its plural ("Houthis").
    pin.actors.push(...entry.flashKeywords.actors.map(name => flashText(`${name}s`)));
    pins.set(key, pin);
  }
  return [...pins.values()];
}
const targets = prepareTargets();
// "South Sudan" contains a catalog name but is a different place.
// The lookahead leaves the space that a repeated name starts with.
const otherNames = CONFLICT_ZONES.flatMap(zone => zone.ignorePhrases ?? [])
  .map(name => new RegExp(`${flashText(name).trimEnd()}(?= )`, 'g'));

export function findFlashLocation(item: NewsItem): { lat: number; lon: number } | null {
  // The break keeps the words around a removed name from joining into a new one.
  const title = flashHeadline(item)
    .replace(sponsor, ' | ')
    // "U.S. Sudan sanctions" must not read as "S. Sudan".
    .replace(/\b(?:\p{L}\.){2,}/gu, initials => initials.replace(/\./g, ''));
  const headline = otherNames.reduce((text, name) => text.replace(name, ' |'), flashText(title));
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
    const match = targets.find(target => names.every(name => target[tier].includes(name)));
    return match ? { lat: match.lat, lon: match.lon } : null;
  }
  return null;
}
