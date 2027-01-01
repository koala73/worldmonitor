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
// When a publisher is already known, a trailing place + "Today" ("Air raid
// sirens - Kyiv Today - Reuters") is headline copy, not a second credit.
const secondaryNonOutlet = /\stoday$/i;
const MAX_GOOGLE_CREDIT_CHARS = 60;
const OTHER_CREDIT_SEPARATORS = /[\u2013\u2014|]/;
// In "Iran-backed Houthis", Iran is not where the story happened.
const sponsor = /[\p{L}.]{1,40}[-\u2010\u2011](?:backed|aligned|allied|linked|led|funded|sponsored)(?!\p{L})/giu;

function googleNewsPublisher(title: string, link: string): string {
  if (!/^https?:\/\/news\.google\.com\/(?:rss\/)?articles\//i.test(link)) return '';
  const candidate = splitGoogleNewsTitle(title).source;
  if (!candidate || candidate.length > MAX_GOOGLE_CREDIT_CHARS) return '';
  if (OTHER_CREDIT_SEPARATORS.test(candidate) || notAnOutlet.test(title.trimEnd())) return '';
  return candidate;
}

function flashHeadline({ title, publisher, source, link }: NewsItem): string {
  const outlet = publisher?.trim();
  // The RSS fallback has a feed label instead of the Google News publisher.
  // Split only once so a location before a repeated credit survives.
  const known = outlet || googleNewsPublisher(title, link);
  const credit = known || source;
  // Feeds disagree on a leading "The".
  const bare = credit.replace(/^the\s+/i, '');
  let headline = title;
  while (true) {
    const exact = [credit, bare, bare && `The ${bare}`].reduce(withoutOwnSourceSuffix, headline);
    if (exact !== headline) {
      headline = exact;
      continue;
    }
    const trimmed = headline.trimEnd();
    const allowFallback = !notAnOutlet.test(trimmed) && !(known && secondaryNonOutlet.test(trimmed));
    const shorter = allowFallback ? withoutPublisherCredit(headline) : headline;
    if (shorter === headline) return headline;
    headline = shorter;
  }
}

const tiers = ['places', 'capitals', 'fallback', 'actors'] as const;

// Merge aliases of the same pin across both catalogs, keeping hotspot order.
function prepareTargets() {
  const pins = new Map<string, FlashKeywords & { lat: number; lon: number; ignore: RegExp[] }>();
  for (const entry of [...INTEL_HOTSPOTS, ...CONFLICT_ZONES]) {
    if (!entry.flashKeywords) continue;
    const [lon, lat] = 'center' in entry ? entry.center : [entry.lon, entry.lat];
    const key = `${lat},${lon}`;
    const pin = pins.get(key) ?? { lat, lon, places: [], capitals: [], fallback: [], actors: [], ignore: [] };
    for (const tier of tiers) pin[tier].push(...entry.flashKeywords[tier].map(flashText));
    // Tokens match exactly, so an actor also needs its plural ("Houthis").
    pin.actors.push(...entry.flashKeywords.actors.map(name => flashText(`${name}s`)));
    for (const name of entry.ignorePhrases ?? []) {
      const pattern = flashText(name).trimEnd();
      if (pattern.trim()) pin.ignore.push(new RegExp(`${pattern}(?= )`, 'g'));
    }
    pins.set(key, pin);
  }
  return [...pins.values()];
}
const targets = prepareTargets();

export function findFlashLocation(item: NewsItem): { lat: number; lon: number } | null {
  const title = flashHeadline(item);
  // Tokenize each segment around a stripped sponsor separately so the break
  // survives tokenization and prevents adjacent words from joining into a place.
  const tokenized = title.split(sponsor).map(flashText).join('|');
  for (const tier of tiers) {
    const matches = new Set<string>();
    for (const target of targets) {
      if (!target.ignore.length) {
        for (const place of target[tier]) {
          if (tokenized.includes(place)) matches.add(place);
        }
        continue;
      }
      let headline: string | null = null;
      for (const place of target[tier]) {
        if (!tokenized.includes(place)) continue;
        headline ??= target.ignore.reduce((text, name) => text.replace(name, ' |'), tokenized);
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
