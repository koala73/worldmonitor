import { hotspotKeywordCounter } from '../../shared/hotspot-news';
import { effectivePubDateMs } from '../../shared/news-item-fields.js';
import {
  findMatchingKeywords,
  matchesAnyKeyword,
  normalizeForMatch,
  type TokenizedTitle,
  tokenizeForMatch,
} from './keyword-match';

interface DatedHeadline {
  title: string;
  pubDate?: Date;
  pubDateMissing?: boolean;
}

export interface RelatedNewsTarget {
  name: string;
  keywords?: string[];
  contextKeywords?: string[];
  ignorePhrases?: string[];
  agencies?: string[];
}

export interface ConflictNewsTarget {
  keywords?: string[];
  parties?: string[];
  /** Used instead of `keywords`, which also place news on the map. */
  headlineKeywords?: string[];
  /** Entries of the headline keywords that also name a country in unrelated news, so they need a conflict word; group aliases for the same actor in a nested array. */
  actorKeywords?: (string | readonly string[])[];
  /** Other places or groups whose name contains a keyword, removed before matching. */
  ignorePhrases?: string[];
}

const HOTSPOT_TOPIC_GROUPS: readonly (readonly string[])[] = [
  ['gaza'],
  ['ukraine', 'ukrainian'],
  ['russia', 'russian'],
  ['israel', 'israeli'],
  ['iran', 'iranian'],
  ['china', 'chinese'],
  ['taiwan', 'taiwanese'],
  ['korea', 'korean'],
  ['syria', 'syrian'],
];
// Yemen and Pakistan are left out: Houthi attacks and talks hosted by Pakistan belong on the Iran card.
const CONFLICT_TOPIC_GROUPS: readonly (readonly string[])[] = [
  ...HOTSPOT_TOPIC_GROUPS,
  ['lebanon', 'lebanese'],
  ['sudan', 'sudanese'],
  ['myanmar', 'burma'],
];

const CONFLICT_WORDS = [
  'war', 'wars', 'conflict', 'fight', 'fighting', 'fighter', 'battle', 'clash', 'offensive', 'assault', 'raid', 'incursion',
  'invasion', 'attack', 'attacked', 'strike', 'struck', 'airstrike', 'missile', 'rocket', 'drone', 'shelling', 'shells', 'shelled', 'bomb', 'bombing',
  'blast', 'explosion', 'gunmen', 'gunfire', 'kill', 'killed', 'dead', 'casualties', 'wounded', 'troop', 'soldier', 'military',
  'army', 'navy', 'militant', 'militia', 'insurgent', 'rebel', 'junta', 'ceasefire', 'truce', 'peace', 'hostage', 'prisoner',
  'blockade', 'sanction', 'nuclear', 'weapon', 'arms', 'escalation', 'escalate', 'retaliate', 'retaliation', 'terrorist',
  'occupied', 'occupation', 'displaced', 'hostilities', 'fired on', 'threat', 'threaten', 'sabotage', 'cyberattack', 'nuke',
  'tanker', 'mines', 'exchange fire', 'exchanged fire', 'exchange of fire', 'trade fire', 'traded fire', 'open fire on', 'opens fire on', 'opened fire on', 'open fire at', 'opens fire at', 'opened fire at',
];

function namesCompetingTopic(tokens: TokenizedTitle, groups: readonly (readonly string[])[], ownTerms: string[]): boolean {
  const own = ownTerms.map(term => term.toLowerCase());
  return groups.some(group => matchesAnyKeyword(tokens, [...group]) && !group.some(topic => own.some(term => term.includes(topic))));
}

/** Order by number of matched keywords, then newest first. A score of 0 drops the item. */
function rankNews<T extends DatedHeadline>(news: readonly T[], limit: number, scoreTitle: (title: string) => number): T[] {
  return news
    .map(item => ({ item, score: scoreTitle(item.title) }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || effectivePubDateMs(b.item) - effectivePubDateMs(a.item))
    .slice(0, limit)
    .map(({ item }) => item);
}

export function matchRelatedNews<T extends DatedHeadline>(news: readonly T[], target: RelatedNewsTarget, limit = 5): T[] {
  const keywords = target.keywords ?? [];
  const countKeywords = hotspotKeywordCounter(target);
  return rankNews(news, limit, (title) => {
    const tokens = tokenizeForMatch(title);
    const score = countKeywords(tokens);
    if (score === 0 || !namesCompetingTopic(tokens, HOTSPOT_TOPIC_GROUPS, keywords)) return score;
    return matchesAnyKeyword(tokens, [target.name, ...(target.agencies ?? [])]) ? score : 0;
  });
}

// "South. Sudan" and "south – Sudan" are clause breaks, so a full stop joins only
// an initial ("S. Sudan") and a dash only without spaces.
function removePhrases(title: string, phrases: string[]): string {
  return phrases.reduce((text, phrase) => {
    const words = normalizeForMatch(phrase).replace(/(\S+) /g, (_, word: string) => `${word}(?:[\\s${word.length === 1 ? '.' : ''}']+|[-\u2010-\u2013])`);
    return text.replace(new RegExp(`(^'?|[^\\p{L}\\p{N}']'?)${words}(?![\\p{L}\\p{N}])`, 'gu'), '$1 ');
  }, normalizeForMatch(title));
}

/**
 * Headlines about a conflict. "Pakistan" or "Russia" alone is as often sport or
 * trade, so an actor country needs a conflict word and no other conflict in the
 * headline. A more specific keyword (Houthi, Gaza, Sudan) stands alone, and
 * beside another country only needs the conflict word.
 */
export function matchConflictNews<T extends DatedHeadline>(news: readonly T[], zone: ConflictNewsTarget, limit = 5): T[] {
  const keywords = zone.headlineKeywords ?? zone.keywords ?? [];
  const actorGroups = (zone.actorKeywords ?? []).map(entry => (Array.isArray(entry) ? entry : [entry]));
  const actors = new Set(actorGroups.flat());
  return rankNews(news, limit, (title) => {
    const tokens = tokenizeForMatch(removePhrases(title, zone.ignorePhrases ?? []));
    const matched = findMatchingKeywords(tokens, keywords);
    if (matched.length === 0) return 0;
    const onlyActors = matched.every(keyword => actors.has(keyword));
    const matchedActorGroups = actorGroups.filter(group => group.some(kw => matched.includes(kw))).length;
    const competing = namesCompetingTopic(tokens, CONFLICT_TOPIC_GROUPS, [...keywords, ...(zone.parties ?? [])]);
    if (competing && onlyActors && matchedActorGroups < 2) return 0;
    if ((competing || onlyActors) && !matchesAnyKeyword(tokens, CONFLICT_WORDS)) return 0;
    return matched.length;
  });
}
