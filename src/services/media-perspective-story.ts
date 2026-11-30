import { publisherFamilyFor } from '../../shared/publisher-families.js';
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

export interface StoryPerspective {
  id: string;
  title: string;
  link: string;
  lastUpdated: Date;
  publisherCount: number;
  covered: StoryCoverage[];
  notCovered: OutletGroup[];
  divergent: DivergentHeadline[];
}

export const MIN_STORY_PUBLISHERS = 3;
const MAX_DIVERGENT_TERMS = 4;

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

function divergentHeadlines(cluster: ClusteredEvent): DivergentHeadline[] {
  const langOf = (item: NewsItem) => item.lang ?? feedLanguage(item.source) ?? cluster.lang ?? 'en';
  const familiesByLang = new Map<string, Map<string, NewsItem>>();
  for (const item of cluster.allItems) {
    const lang = langOf(item);
    const families = familiesByLang.get(lang) ?? new Map<string, NewsItem>();
    if (!families.has(familyOf(item))) families.set(familyOf(item), item);
    familiesByLang.set(lang, families);
  }
  const main = [...familiesByLang.values()].sort((a, b) => b.size - a.size)[0];
  if (!main || main.size < MIN_STORY_PUBLISHERS) return [];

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

function storyPerspective(cluster: ClusteredEvent, presentGroups: Set<OutletGroupId>): StoryPerspective {
  const byOutlet = firstHeadlinePerOutlet(cluster.allItems);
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
    divergent: divergentHeadlines(cluster),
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
