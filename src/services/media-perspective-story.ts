import { WIRE_FAMILIES, publisherFamilyFor } from '../../shared/publisher-families.js';
import { getSourcePropagandaRisk, getSourceType, hasReviewedSourceType, isStateAffiliatedSource } from '../../shared/source-provenance';
import type { ClusteredEvent, NewsItem } from '@/types';
import { BROWSER_NEWS_CATALOG } from '@/config/news-catalog.browser.generated';

export const OUTLET_GROUPS = [
  { id: 'state' },
  { id: 'wire' },
  { id: 'mainstream' },
  { id: 'official' },
  { id: 'specialist' },
  { id: 'other' },
] as const;

export type OutletGroup = typeof OUTLET_GROUPS[number];
export type OutletGroupId = OutletGroup['id'];

export interface StoryHeadline {
  outlet: string;
  title: string;
  link: string;
}

export interface StoryCoverage {
  group: OutletGroup;
  outlets: string[];
  headlines: StoryHeadline[];
}

export interface DivergentHeadline extends StoryHeadline {
  terms: string[];
}

/**
 * A run of words that headlines from two or more newsrooms share. `wire` means
 * a wire service used the run too, or one of the headlines credits a wire, so
 * the match is reused wire copy. `unrelated` means no wire was involved: the
 * newsrooms are different families and none of them is a wire.
 */
export interface SharedWording {
  kind: 'wire' | 'unrelated';
  phrase: string;
  outlets: string[];
}

export interface StoryPerspective {
  id: string;
  title: string;
  link: string;
  lastUpdated: Date;
  publisherCount: number;
  covered: StoryCoverage[];
  notCovered: OutletGroup[];
  divergent: DivergentHeadline[];
  /** At most one example per kind: the run the most newsrooms share. */
  sharedWording: SharedWording[];
}

export const MIN_STORY_PUBLISHERS = 3;
const MAX_DIVERGENT_TERMS = 4;
/** Shorter runs turn up in headlines that never copied each other. */
const MIN_SHARED_WORDS = 5;
const MIN_SHARED_CONTENT_WORDS = 3;
const WIRES: ReadonlySet<string> = new Set(WIRE_FAMILIES);

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'over', 'after', 'about', 'amid', 'are', 'was',
  'were', 'has', 'have', 'had', 'its', 'his', 'her', 'their', 'they', 'will', 'says', 'said', 'say', 'not',
  'but', 'who', 'what', 'why', 'how', 'new', 'more', 'than', 'out', 'off', 'all', 'can', 'could', 'would',
  'should', 'been', 'being', 'also', 'just', 'now', 'live', 'updates', 'update', 'news', 'video', 'watch',
]);

const GROUP_BY_SOURCE_TYPE: Record<ReturnType<typeof getSourceType>, OutletGroupId> = {
  wire: 'wire',
  mainstream: 'mainstream',
  gov: 'official',
  intel: 'specialist',
  market: 'specialist',
  tech: 'specialist',
  other: 'other',
  unknown: 'other',
};

const GROUP_BY_ID = new Map<OutletGroupId, OutletGroup>(OUTLET_GROUPS.map((group) => [group.id, group]));

export function outletNameOf(item: NewsItem): string {
  return item.originPublisher || item.publisher || item.source;
}

export function outletGroupFor(outlet: string): OutletGroupId {
  const sourceType = getSourceType(outlet);
  if (sourceType === 'gov') return 'official';
  if (isStateAffiliatedSource(outlet) || getSourcePropagandaRisk(outlet).risk === 'high') return 'state';
  return GROUP_BY_SOURCE_TYPE[sourceType];
}

function headlineTerms(title: string): Set<string> {
  const terms = new Set<string>();
  for (const token of title.normalize('NFKC').toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (token.length >= 3 && !STOPWORDS.has(token)) terms.add(token);
  }
  return terms;
}

let feedLanguages: Map<string, string> | undefined;

function feedLanguage(outlet: string): string | undefined {
  if (!feedLanguages) {
    feedLanguages = new Map();
    const categories = Object.values(BROWSER_NEWS_CATALOG.editions).flatMap((edition) => Object.values(edition));
    for (const feed of [...categories.flat(), ...BROWSER_NEWS_CATALOG.intel]) {
      if (feed.lang && !feedLanguages.has(feed.name)) feedLanguages.set(feed.name, feed.lang);
    }
  }
  return feedLanguages.get(outlet);
}

function withoutCredit(item: NewsItem): string {
  for (const name of [item.originPublisher, item.publisher, item.source]) {
    const credit = name && ` - ${name}`;
    if (credit && item.title.endsWith(credit)) return item.title.slice(0, -credit.length);
  }
  return item.title;
}

function familyOf(item: NewsItem): string {
  return publisherFamilyFor(outletNameOf(item)) || outletNameOf(item);
}

function firstHeadlinePerOutlet(items: NewsItem[]): Map<string, NewsItem> {
  const byFamily = new Map<string, NewsItem>();
  for (const item of items) {
    const family = familyOf(item);
    const kept = byFamily.get(family);
    if (!kept || (!hasReviewedSourceType(outletNameOf(kept)) && hasReviewedSourceType(outletNameOf(item)))) {
      byFamily.set(family, item);
    }
  }
  return new Map([...byFamily.values()].map((item) => [outletNameOf(item), item]));
}

/**
 * The cluster's items in its main language (the one the most newsrooms wrote
 * in), with the first item of each family. Wording is only compared within
 * one language. Undefined when fewer than three newsrooms wrote in it.
 */
function mainLanguageItems(cluster: ClusteredEvent): { items: NewsItem[]; firstPerFamily: Map<string, NewsItem> } | undefined {
  const langOf = (item: NewsItem) => item.lang ?? feedLanguage(item.source) ?? cluster.lang ?? 'en';
  const byLang = new Map<string, { items: NewsItem[]; firstPerFamily: Map<string, NewsItem> }>();
  for (const item of cluster.allItems) {
    const lang = langOf(item);
    const entry = byLang.get(lang) ?? { items: [], firstPerFamily: new Map<string, NewsItem>() };
    entry.items.push(item);
    if (!entry.firstPerFamily.has(familyOf(item))) entry.firstPerFamily.set(familyOf(item), item);
    byLang.set(lang, entry);
  }
  const main = [...byLang.values()].sort((a, b) => b.firstPerFamily.size - a.firstPerFamily.size)[0];
  return main && main.firstPerFamily.size >= MIN_STORY_PUBLISHERS ? main : undefined;
}

function divergentHeadlines(main: Map<string, NewsItem> | undefined): DivergentHeadline[] {
  if (!main) return [];

  const entries = [...main.values()].map((item) => ({ outlet: outletNameOf(item), item, terms: headlineTerms(withoutCredit(item)) }));
  const outletsPerTerm = new Map<string, number>();
  for (const { terms } of entries) for (const term of terms) outletsPerTerm.set(term, (outletsPerTerm.get(term) ?? 0) + 1);

  const divergent: DivergentHeadline[] = [];
  for (const { outlet, item, terms } of entries) {
    const own = [...terms].filter((term) => outletsPerTerm.get(term) === 1);
    if (own.length >= 3 && own.length * 3 >= terms.size) {
      divergent.push({ outlet, title: item.title, link: item.link, terms: own.slice(0, MAX_DIVERGENT_TERMS) });
    }
  }
  return divergent;
}

function headlineWords(title: string): string[] {
  return title.normalize('NFKC').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/** True when the headline ends with a " - <wire>" credit, as Google News prints a reprint. */
function creditsWire(title: string): boolean {
  const separators = [...title.matchAll(/\s[-–—|]\s+/g)];
  const separator = separators[separators.length - 1];
  return separator !== undefined && WIRES.has(publisherFamilyFor(title.slice(separator.index + separator[0].length)));
}

/** The longest run of consecutive words two lower-cased word lists share, as [start in a, length]. */
function longestSharedRun(a: string[], b: string[]): [number, number] {
  let best: [number, number] = [0, 0];
  let previous = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const current = new Array<number>(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] === b[j - 1]) {
        current[j] = previous[j - 1]! + 1;
        if (current[j]! > best[1]) best = [i - current[j]!, current[j]!];
      }
    }
    previous = current;
  }
  return best;
}

function containsRun(words: string[], run: string[]): boolean {
  outer: for (let i = 0; i + run.length <= words.length; i++) {
    for (let j = 0; j < run.length; j++) if (words[i + j] !== run[j]) continue outer;
    return true;
  }
  return false;
}

/**
 * Runs of five or more words that headlines from different newsrooms share,
 * split by whether a wire service was involved. Editions of one newsroom count
 * once, so a newsroom repeating itself is never a match. This reports that the
 * words match and who used them; it does not say why.
 */
function sharedWording(items: NewsItem[] | undefined): SharedWording[] {
  if (!items) return [];
  const headlines: Array<{ family: string; outlet: string; words: string[]; lower: string[]; wire: boolean }> = [];
  const seen = new Set<string>();
  for (const item of items) {
    const family = familyOf(item);
    const words = headlineWords(withoutCredit(item));
    const lower = words.map((word) => word.toLowerCase());
    const key = `${family}\u0000${lower.join(' ')}`;
    if (lower.length < MIN_SHARED_WORDS || seen.has(key)) continue;
    seen.add(key);
    headlines.push({ family, outlet: outletNameOf(item), words, lower, wire: WIRES.has(family) || creditsWire(item.title) });
  }

  const runs = new Map<string, { phrase: string; lower: string[] }>();
  for (let a = 0; a < headlines.length; a++) {
    for (let b = a + 1; b < headlines.length; b++) {
      const first = headlines[a]!;
      const second = headlines[b]!;
      if (first.family === second.family) continue;
      const [start, length] = longestSharedRun(first.lower, second.lower);
      if (length < MIN_SHARED_WORDS) continue;
      const lower = first.lower.slice(start, start + length);
      if (lower.filter((word) => word.length >= 3 && !STOPWORDS.has(word)).length < MIN_SHARED_CONTENT_WORDS) continue;
      const key = lower.join(' ');
      if (!runs.has(key)) runs.set(key, { phrase: first.words.slice(start, start + length).join(' '), lower });
    }
  }

  const best = new Map<SharedWording['kind'], SharedWording>();
  for (const { phrase, lower } of runs.values()) {
    const users = new Map<string, { outlet: string; wire: boolean }>();
    for (const headline of headlines) {
      if (!containsRun(headline.lower, lower)) continue;
      const known = users.get(headline.family);
      users.set(headline.family, { outlet: known?.outlet ?? headline.outlet, wire: (known?.wire ?? false) || headline.wire });
    }
    const kind = [...users.values()].some((user) => user.wire) ? 'wire' : 'unrelated';
    const candidate: SharedWording = { kind, phrase, outlets: [...users.values()].map((user) => user.outlet) };
    const held = best.get(kind);
    if (!held || candidate.outlets.length > held.outlets.length
      || (candidate.outlets.length === held.outlets.length && candidate.phrase.length > held.phrase.length)) {
      best.set(kind, candidate);
    }
  }
  return (['wire', 'unrelated'] as const).flatMap((kind) => best.get(kind) ?? []);
}

function storyPerspective(cluster: ClusteredEvent, presentGroups: Set<OutletGroupId>): StoryPerspective {
  const byOutlet = firstHeadlinePerOutlet(cluster.allItems);
  const main = mainLanguageItems(cluster);
  const coverage = new Map<OutletGroupId, StoryCoverage>();
  for (const [outlet, item] of byOutlet) {
    const group = GROUP_BY_ID.get(outletGroupFor(outlet))!;
    const entry = coverage.get(group.id) ?? { group, outlets: [], headlines: [] };
    entry.outlets.push(outlet);
    entry.headlines.push({ outlet, title: item.title, link: item.link });
    coverage.set(group.id, entry);
  }
  return {
    id: cluster.id,
    title: cluster.primaryTitle,
    link: cluster.primaryLink,
    lastUpdated: cluster.lastUpdated,
    publisherCount: byOutlet.size,
    covered: OUTLET_GROUPS.flatMap((group) => coverage.get(group.id) ?? []),
    notCovered: OUTLET_GROUPS.filter((group) => presentGroups.has(group.id) && !coverage.has(group.id)),
    divergent: divergentHeadlines(main?.firstPerFamily),
    sharedWording: sharedWording(main?.items),
  };
}

/**
 * Stories covered by at least three distinct outlets, with the outlet groups
 * that covered each one. A group counts as "no coverage" only when it covered
 * some other story in the same set, so a group the feeds never carry is not
 * reported as silent.
 */
export function buildStoryPerspectives(clusters: readonly ClusteredEvent[], limit = 8): StoryPerspective[] {
  const presentGroups = new Set<OutletGroupId>();
  for (const cluster of clusters) {
    for (const outlet of firstHeadlinePerOutlet(cluster.allItems).keys()) presentGroups.add(outletGroupFor(outlet));
  }
  return clusters
    .map((cluster) => storyPerspective(cluster, presentGroups))
    .filter((story) => story.publisherCount >= MIN_STORY_PUBLISHERS)
    .sort((a, b) => b.publisherCount - a.publisherCount || b.lastUpdated.getTime() - a.lastUpdated.getTime())
    .slice(0, limit);
}
