import { effectivePubDateMs } from '../../shared/news-item-fields.js';

export interface TokenizedTitle {
  words: Set<string>;
  ordered: string[];
}

const INFLECTION_SUFFIXES = new Set(['s', 'es', 'ian', 'ians', 'ean', 'eans', 'an', 'ans', 'n', 'ns', 'i', 'is', 'ish', 'ese']);
const MIN_SUFFIX_KEYWORD_LEN = 4;

const LATIN_COMBINING_MARKS = /(\p{Script=Latin})\p{M}+/gu;
const APOSTROPHES = /[\u2018\u2019\u02BC\u0060\u00B4]/g;
const EDGE_NON_WORD = /^[^\p{L}\p{N}\p{M}]+|[^\p{L}\p{N}\p{M}]+$/gu;
const NON_WORD = /[^\p{L}\p{N}\p{M}]+/u;
const POSSESSIVE = /'s$/;

/**
 * Normalize headlines and keywords with NFKD, fold Latin accents and curly
 * apostrophes, and lowercase. Preserve meaningful marks in non-Latin scripts.
 */
export function normalizeForMatch(text: string): string {
  return text.normalize('NFKD').replace(LATIN_COMBINING_MARKS, '$1').toLowerCase().replace(APOSTROPHES, "'");
}

export function tokenizeForMatch(title: string): TokenizedTitle {
  const norm = normalizeForMatch(title);
  const words = new Set<string>();
  const ordered: string[] = [];
  for (const raw of norm.split(/\s+/)) {
    const cleaned = raw.replace(EDGE_NON_WORD, '');
    if (!cleaned) continue;
    words.add(cleaned);
    const parts = cleaned.split(NON_WORD).filter(Boolean);
    for (const part of parts) words.add(part);
    if (parts.length <= 1) {
      ordered.push(cleaned);
    } else {
      // Compound tokens ("north-korea", "assad's") contribute their pieces to
      // the ordered list so phrase keywords match; a trailing possessive 's is
      // dropped from the ordered list only.
      const ord = POSSESSIVE.test(cleaned) ? cleaned.replace(POSSESSIVE, '').split(NON_WORD).filter(Boolean) : parts;
      ordered.push(...ord);
    }
  }
  return { words, ordered };
}

function hasSuffix(word: string, keyword: string): boolean {
  if (word.length <= keyword.length) return false;
  if (word.startsWith(keyword)) {
    const suffix = word.slice(keyword.length);
    if (INFLECTION_SUFFIXES.has(suffix)) return true;
  }
  if (keyword.endsWith('e')) {
    const stem = keyword.slice(0, -1);
    if (word.length > stem.length && word.startsWith(stem)) {
      const suffix = word.slice(stem.length);
      if (INFLECTION_SUFFIXES.has(suffix)) return true;
    }
  }
  return false;
}

function wordMatches(token: string, kwPart: string): boolean {
  if (token === kwPart) return true;
  if (kwPart.length >= MIN_SUFFIX_KEYWORD_LEN) return hasSuffix(token, kwPart);
  return false;
}

function matchSingleWord(words: Set<string>, keyword: string): boolean {
  if (words.has(keyword)) return true;
  if (keyword.length < MIN_SUFFIX_KEYWORD_LEN) return false;
  for (const word of words) {
    if (hasSuffix(word, keyword)) return true;
  }
  return false;
}

export function matchKeyword(tokens: TokenizedTitle, keyword: string): boolean {
  const words = normalizeForMatch(keyword)
    .split(/[^\p{L}\p{N}\p{M}']+/u)
    .map(w => w.replace(/^'+|'+$/g, ''))
    .filter((w): w is string => w.length > 0);
  if (words.length === 0) return false;
  if (words.length === 1) return matchSingleWord(tokens.words, words[0]!);
  const { ordered: parts } = tokenizeForMatch(keyword);
  const { ordered } = tokens;
  for (let i = 0; i <= ordered.length - parts.length; i++) {
    let match = true;
    for (let j = 0; j < parts.length; j++) {
      if (!wordMatches(ordered[i + j]!, parts[j]!)) { match = false; break; }
    }
    if (match) return true;
  }
  return false;
}

export function matchesAnyKeyword(tokens: TokenizedTitle, keywords: string[]): boolean {
  for (const kw of keywords) {
    if (matchKeyword(tokens, kw)) return true;
  }
  return false;
}

export function findMatchingKeywords(tokens: TokenizedTitle, keywords: string[]): string[] {
  return keywords.filter(kw => matchKeyword(tokens, kw));
}

interface DatedHeadline {
  title: string;
  pubDate?: Date;
  pubDateMissing?: boolean;
}

export interface RelatedNewsTarget {
  name: string;
  keywords?: string[];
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
const CONFLICT_TOPIC_GROUPS: readonly (readonly string[])[] = [...HOTSPOT_TOPIC_GROUPS, ['lebanon', 'lebanese']];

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
  return rankNews(news, limit, (title) => {
    const tokens = tokenizeForMatch(title);
    const score = findMatchingKeywords(tokens, keywords).length;
    if (score === 0 || !namesCompetingTopic(tokens, HOTSPOT_TOPIC_GROUPS, keywords)) return score;
    return matchesAnyKeyword(tokens, [target.name, ...(target.agencies ?? [])]) ? score : 0;
  });
}

// A spaced dash separates clauses ("moves south – Sudan says"), so only a bare dash joins a name.
function removePhrases(title: string, phrases: string[]): string {
  return phrases.reduce((text, phrase) => {
    const words = normalizeForMatch(phrase).split(' ').join("(?:[\\s.']+|[-\u2010-\u2013])");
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
