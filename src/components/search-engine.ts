import type { Command } from '@/config/commands';
import { headlineTitleKey } from '@/shared/headline-title-key';
import { joinsStory, publishedTogether, type StoryHeadline } from '@/shared/same-story';
import { publisherFamilyFor } from '../../shared/publisher-families.js';
import {
  commandMatchesSearchScope,
  panelCommandTargetId,
  resultMatchesSearchScope,
  type SearchScope,
} from '@/components/search-scope';
import {
  searchMatchIdentity,
  type SearchCommandMatch,
  type SearchEntityMatch,
  type SearchMatch,
  type SearchResult,
  type SearchResultType,
  type SearchableHeadlineOutlet,
  type SearchableSource,
} from '@/components/search-types';

const MAX_COMMANDS = 5;
const DESKTOP_MAX_RESULTS = 24;
const MOBILE_MAX_RESULTS = 5;

const RESULT_TYPE_PRIORITY: readonly SearchResultType[] = [
  'flight',
  // Ahead of news: a user who types a headline from an alert is looking for
  // that alert, and on a phone only the first types fit.
  'alert',
  'news',
  // Directly after loaded news: mobile shows five results, filled in this order.
  'headline',
  'prediction', 'market', 'earthquake', 'outage',
  'conflict', 'hotspot', 'country',
  'base', 'pipeline', 'cable', 'datacenter', 'nuclear', 'irradiator',
  'techcompany', 'ailab', 'startup', 'techevent', 'techhq', 'accelerator',
  'exchange', 'financialcenter', 'centralbank', 'commodityhub',
];

export interface SearchIndexQueryOptions {
  rawInput: string;
  scope: SearchScope;
  sources: readonly SearchableSource[];
  commands: readonly Command[];
  isMobile: boolean;
  flightPrefixEnabled: boolean;
  isPanelCommandVisible(panelId: string): boolean;
  isLayerCommandExecutable(layerKey: string): boolean;
  isCommandVisible(command: Command): boolean;
  isResultVisible(result: SearchResult): boolean;
  resolveCommandLabel(command: Command): string;
  resolveCommandCategoryLabel(command: Command): string;
}

export interface SearchIndexQueryResult {
  query: string;
  commandMatches: SearchCommandMatch[];
  entityMatches: SearchEntityMatch[];
  orderedMatches: SearchMatch[];
  flightCallsign: string | null;
}

/**
 * Compare the fields that define a searchable target, not its live display
 * metadata. Source registration always replaces the payload, so subtitle-only
 * changes must not invalidate an issued capability.
 */
export function searchSourceItemsEqual(
  left: SearchableSource['items'],
  right: SearchableSource['items'],
): boolean {
  return left.length === right.length && left.every((item, index) => {
    const next = right[index];
    return next !== undefined
      && item.id === next.id
      && item.title === next.title
      && item.searchText === next.searchText
      && item.joinOnly === next.joinOnly;
  });
}

const CONNECTIVE_QUERY_WORDS = new Set(['of', 'on', 'in', 'at', 'to', 'for', 'the', 'and']);

/** Lowercase, fold diacritics, and normalize curly apostrophes for matching. */
export function normalizeSearchText(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u2018\u2019]/g, "'");
}

function boundedEditDistance(a: string, b: string, maxDist: number): number {
  if (Math.abs(a.length - b.length) > maxDist) return maxDist + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const curr = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const val = Math.min(
        prev[j]! + 1,
        curr[j - 1]! + 1,
        prev[j - 1]! + cost,
      );
      curr.push(val);
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    prev = curr;
  }
  return prev[b.length]!;
}

/** Suggest up to `limit` visible commands close to a zero-result query (typo/prefix fallback). */
export function suggestZeroResultCommands(
  options: Omit<SearchIndexQueryOptions, 'sources' | 'isMobile' | 'flightPrefixEnabled' | 'isResultVisible'>,
  limit = 5,
): SearchCommandMatch[] {
  const query = normalizeSearchText(options.rawInput).trim();
  if (query.length < 3) return [];
  const words = query.split(/\s+/).filter((w) => w.length >= 3 && !CONNECTIVE_QUERY_WORDS.has(w));
  if (words.length === 0) return [];

  const scored: Array<{ match: SearchCommandMatch; dist: number; prefixHit: number }> = [];
  for (const command of options.commands) {
    if (!commandMatchesSearchScope(options.scope, command.category)) continue;
    if (!options.isCommandVisible(command)) continue;
    const panelId = panelCommandTargetId(command.id);
    if (panelId && !options.isPanelCommandVisible(panelId)) continue;
    if (command.id.startsWith('layer:') && !options.isLayerCommandExecutable(command.id.slice(6))) continue;

    const title = options.resolveCommandLabel(command);
    const terms = [...command.keywords, title].map((term) => normalizeSearchText(term).trim()).filter(Boolean);
    let bestDist = Infinity;
    let prefixHit = 0;

    for (const word of words) {
      const maxDist = word.length >= 5 ? 2 : 1;
      const prefix3 = word.slice(0, 3);
      for (const term of terms) {
        if (term.startsWith(prefix3) && Math.abs(term.length - word.length) <= 4) {
          prefixHit = 1;
        }
        const dist = boundedEditDistance(word, term, maxDist);
        if (dist <= maxDist && dist < bestDist) bestDist = dist;
        if (term.includes(' ')) {
          for (const part of term.split(/\s+/)) {
            if (part.length < 3) continue;
            const partDist = boundedEditDistance(word, part, maxDist);
            if (partDist <= maxDist && partDist < bestDist) bestDist = partDist;
          }
        }
      }
    }

    if (bestDist < Infinity) {
      scored.push({
        match: {
          kind: 'command',
          command,
          score: 3 - bestDist,
          title,
          subtitle: options.resolveCommandCategoryLabel(command),
        },
        dist: bestDist,
        prefixHit,
      });
    }
  }

  return scored
    .sort((a, b) => (a.dist - b.dist) || (b.prefixHit - a.prefixHit))
    .slice(0, limit)
    .map((entry) => entry.match);
}

function matchCommands(
  query: string,
  options: SearchIndexQueryOptions,
): SearchCommandMatch[] {
  const normalizedQuery = normalizeSearchText(query);
  if (normalizedQuery.length < 2) return [];
  const matched: SearchCommandMatch[] = [];
  // Every country's brief command carries "brief", so for "brief china" the
  // whole-query score ties across all of them. Break that tie on how many
  // query words a command matches ("brief south sudan": South Sudan matches
  // three, Sudan two), then on how well: exact beats prefix beats substring,
  // so "brief ukraine" picks Ukraine over Russia, whose aliases mention Ukraine.
  const words = normalizedQuery.split(/\s+/).filter((word) => word.length >= 2);
  // Words a command term rarely carries ("map of france", "brief on china");
  // a command still covers the query without them.
  const requiredWords = words.filter((word) => !CONNECTIVE_QUERY_WORDS.has(word));
  const coverage = new Map<SearchCommandMatch, { matched: number; strength: number; countryNamePrefix: number; coversQuery: boolean }>();
  const wordScore = (terms: string[], word: string): number => Math.max(0, ...terms.map((term) => (
    term === word ? 3 : term.startsWith(word) ? 2 : term.includes(word) ? 1 : 0
  )));
  const wordCoverage = (terms: string[]): { matched: number; strength: number; coversQuery: boolean } => {
    if (words.length < 2) return { matched: 0, strength: 0, coversQuery: false };
    const scores = words.map((word) => wordScore(terms, word));
    return {
      matched: scores.filter((score) => score > 0).length,
      strength: scores.reduce((sum, score) => sum + score, 0),
      coversQuery: requiredWords.length > 0 && requiredWords.every((word) => wordScore(terms, word) > 0),
    };
  };

  for (const command of options.commands) {
    if (!commandMatchesSearchScope(options.scope, command.category)) continue;
    if (!options.isCommandVisible(command)) continue;
    const panelId = panelCommandTargetId(command.id);
    if (panelId && !options.isPanelCommandVisible(panelId)) continue;
    if (
      command.id.startsWith('layer:')
      && !options.isLayerCommandExecutable(command.id.slice(6))
    ) continue;

    const title = options.resolveCommandLabel(command);
    const terms = [...command.keywords, title].map((term) => normalizeSearchText(term));
    let bestScore = 0;
    for (const term of terms) {
      if (term.includes(normalizedQuery) || (term.length >= 3 && normalizedQuery.includes(term))) {
        const score = term.trim() === normalizedQuery ? 3 : term.startsWith(normalizedQuery) ? 2 : 1;
        if (score > bestScore) bestScore = score;
      }
    }
    const cov = wordCoverage(terms);
    // Multi-word queries whose tokens match different keywords/title parts
    // (e.g. "stock market" matching "stocks" + "markets") still qualify.
    if (bestScore === 0 && requiredWords.length >= 2 && cov.coversQuery) {
      bestScore = 1;
    }
    if (bestScore > 0) {
      const match: SearchCommandMatch = {
        kind: 'command',
        command,
        score: bestScore,
        title,
        subtitle: options.resolveCommandCategoryLabel(command),
      };
      matched.push(match);
      const { canonicalCountryName } = command;
      const countryNamePrefix = Number(canonicalCountryName !== undefined && (
        normalizeSearchText(command.label).startsWith(normalizedQuery)
        || normalizeSearchText(canonicalCountryName).startsWith(normalizedQuery)
      ));
      coverage.set(match, { ...cov, countryNamePrefix });
    }
  }

  // For multi-word queries ("brief china", "map france"), drop commands that
  // only matched a subset of words (e.g., boilerplate "brief" across every
  // country) once at least one command covers every non-connective query word.
  const fullCoverage = words.length >= 2
    ? matched.filter((match) => coverage.get(match)!.coversQuery)
    : [];
  const candidates = fullCoverage.length > 0 ? fullCoverage : matched;

  // Break remaining ties in favor of a country whose name starts with the query.
  return candidates
    .sort((left, right) => (right.score - left.score)
      || (coverage.get(right)!.matched - coverage.get(left)!.matched)
      || (coverage.get(right)!.strength - coverage.get(left)!.strength)
      || (coverage.get(right)!.countryNamePrefix - coverage.get(left)!.countryNamePrefix))
    .slice(0, MAX_COMMANDS);
}

// What alert channels put before a headline: the email subject prefix and the
// severity tag that opens a Telegram, Slack or Discord message
// (scripts/notification-relay.cjs formatSubject, formatMessage). A subject or
// message line pasted whole searches for the headline it carries.
const ALERT_WORDING_PREFIX = /^(?:worldmonitor alert:|\[(?:critical|high|medium|low|info)\])\s*/;

function withoutAlertWording(query: string): string {
  return query.replace(ALERT_WORDING_PREFIX, '') || query;
}

function resultPerTypeLimit(type: SearchResultType, isMobile: boolean): number {
  if (isMobile) return 2;
  if (type === 'news') return 6;
  if (type === 'headline') return 8;
  if (type === 'alert') return 5;
  if (type === 'country') return 4;
  return 3;
}

/** Whether a row already has an article of this publisher; a second one is a row of its own. */
function namesPublisher(sources: readonly string[], source: string): boolean {
  const family = publisherFamilyFor(source);
  return sources.some((name) => publisherFamilyFor(name) === family);
}

/** Outlet names, one per publisher: two desks of one newsroom are one source. */
function onePerPublisher(names: readonly string[]): string[] {
  const byFamily = new Map<string, string>();
  for (const name of names) {
    const family = publisherFamilyFor(name);
    if (!byFamily.has(family)) byFamily.set(family, name);
  }
  return [...byFamily.values()];
}

const FLIGHT_TOPIC_WORDS = new Set(['radar', 'news', 'delays', 'tracker', 'status', 'map', 'layer']);

/**
 * Pure matching/ranking implementation shared by the command-deck UI and
 * programmatic dashboard search. It never writes DOM, recent-search, modal,
 * analytics, or dashboard state.
 */
export function querySearchIndex(options: SearchIndexQueryOptions): SearchIndexQueryResult {
  const query = options.rawInput.toLowerCase().trim();
  if (!query) {
    return {
      query,
      commandMatches: [],
      entityMatches: [],
      orderedMatches: [],
      flightCallsign: null,
    };
  }

  const byType = new Map<SearchResultType, (SearchResult & {
    _score: number;
    _newsRank?: number;
    _publishedAt?: number;
    _source?: string;
    _otherSources?: readonly string[];
    _otherHeadlines?: readonly SearchableHeadlineOutlet[];
    _joinOnly?: boolean;
  })[]>();
  let flightCallsign: string | null = null;
  const flightArg = query.startsWith('flight ') ? query.slice(7).trim() : '';
  const flightPrefixAllowed = (
    query.startsWith('flight ')
    && flightArg.length > 0
    && !FLIGHT_TOPIC_WORDS.has(flightArg)
    && options.flightPrefixEnabled
    && resultMatchesSearchScope(options.scope, 'flight')
  );
  const commandMatches = flightPrefixAllowed ? [] : matchCommands(query, options);

  if (flightPrefixAllowed) {
    const callsign = query.slice(7).trim().toUpperCase();
    if (callsign) {
      flightCallsign = callsign;
      const flightSource = options.sources.find((source) => source.type === 'flight');
      if (flightSource?.items.length) {
        byType.set('flight', flightSource.items
          .filter((item) => item.title.toUpperCase().includes(callsign))
          .map((item) => ({
            type: 'flight' as const,
            id: item.id,
            title: item.title,
            subtitle: item.subtitle,
            data: item.data,
            _score: item.title.toUpperCase().startsWith(callsign) ? 2 : 1,
          }))
          .filter((result) => options.isResultVisible({
            type: result.type,
            id: result.id,
            title: result.title,
            subtitle: result.subtitle,
            data: result.data,
          })));
      }
    }
  }

  const entityQuery = normalizeSearchText(withoutAlertWording(query));
  const entityWords = entityQuery
    .split(/\s+/)
    .filter((word) => word.length >= 2 && !CONNECTIVE_QUERY_WORDS.has(word));
  for (const source of options.sources) {
    if (!resultMatchesSearchScope(options.scope, source.type)) continue;
    for (const item of source.items) {
      const titleLower = normalizeSearchText(item.title);
      const subtitleLower = normalizeSearchText(item.matchSubtitle ?? item.subtitle ?? '');
      const searchTextLower = item.searchText ? normalizeSearchText(item.searchText) : '';
      const wholeMatch = (
        titleLower.includes(entityQuery)
        || subtitleLower.includes(entityQuery)
        || searchTextLower.includes(entityQuery)
      );
      let multiWordMatch = false;
      if (
        !wholeMatch
        && entityWords.length >= 2
        && source.type !== 'news'
        && source.type !== 'headline'
        && source.type !== 'alert'
      ) {
        const combined = `${titleLower} ${subtitleLower} ${searchTextLower}`;
        multiWordMatch = entityWords.every((word) => combined.includes(word));
      }
      if (!wholeMatch && !multiWordMatch) continue;

      const isHeadlineType = source.type === 'news' || source.type === 'headline';
      const matches = byType.get(source.type) ?? [];
      const exactTitle = wholeMatch && titleLower.trim() === entityQuery;
      const inTitleOrSubtitle = titleLower.includes(entityQuery) || subtitleLower.includes(entityQuery);
      const result = {
        type: source.type,
        id: item.id,
        title: item.title,
        subtitle: item.subtitle,
        data: item.data,
        // A title that is the whole query outranks a prefix match, so a
        // pasted headline lists the item it names first. Exclude `headline`'s
        // synthetic `searchText` pass-through from prefix scoring.
        _score: wholeMatch
          ? (
            exactTitle ? 3 : (
              titleLower.startsWith(entityQuery)
              || subtitleLower.startsWith(entityQuery)
              || (source.type !== 'headline' && searchTextLower.startsWith(entityQuery))
            ) ? 2 : 1
          )
          : 1,
        // Headlines sort by the server's 3-tier rank (whole title 3 > phrase anywhere
        // in title/subtitle 2 > out-of-order words 1), then newest first, so fresh
        // breaking news beats older items regardless of where the query sits in the title.
        _newsRank: isHeadlineType ? (exactTitle ? 3 : inTitleOrSubtitle ? 2 : 1) : undefined,
        _publishedAt: item.publishedAt ?? 0,
        _source: item.matchSubtitle ?? '',
        _otherSources: item.otherSources,
        _otherHeadlines: item.otherHeadlines,
        _joinOnly: item.joinOnly,
      };
      if (!options.isResultVisible({
        type: result.type,
        id: result.id,
        title: result.title,
        subtitle: result.subtitle,
        data: result.data,
      })) continue;
      matches.push(result);
      byType.set(source.type, matches);
    }
  }

  const maxEntityResults = options.isMobile ? MOBILE_MAX_RESULTS : DESKTOP_MAX_RESULTS;
  const entityMatches: SearchEntityMatch[] = [];
  const seenIdentities = new Set<string>();
  // Headlines listed so far, loaded and from the history alike: another
  // outlet's copy of a listed story adds its name to that row, not a row.
  interface StoryMember extends StoryHeadline {
    link?: string;
    /** Present when this member can stand alone as a headline row if split from a story. */
    standalone?: {
      candidate: SearchEntityMatch;
      identity: string;
      exactTitle: boolean;
    };
  }
  const stories: {
    members: [StoryMember, ...StoryMember[]];
    candidate: SearchEntityMatch;
    result: SearchResult;
    sources: string[];
    exactTitle: boolean;
  }[] = [];
  const sameArticleAs = (member: StoryMember, id: string, title: string, publishedAt: number): boolean =>
    Boolean(id && member.link && member.link === id)
    || (headlineTitleKey(member.title) === headlineTitleKey(title) && publishedTogether(member, { publishedAt }));
  const buildOtherMembers = (outlets: readonly SearchableHeadlineOutlet[]): StoryMember[] =>
    outlets.map((outlet) => {
      let standalone: StoryMember['standalone'];
      if (outlet.link && outlet.data !== undefined) {
        const ohTitleLower = normalizeSearchText(outlet.title);
        const ohSubtitleLower = normalizeSearchText(outlet.source);
        const ohExactTitle = ohTitleLower.trim() === entityQuery;
        const ohScore = ohExactTitle
          ? 3
          : (ohTitleLower.startsWith(entityQuery) || ohSubtitleLower.startsWith(entityQuery)) ? 2 : 1;
        const ohResult: SearchResult = {
          type: 'headline',
          id: outlet.link,
          title: outlet.title,
          subtitle: outlet.subtitle,
          data: outlet.data,
        };
        if (options.isResultVisible(ohResult)) {
          const ohCandidate: SearchEntityMatch = { kind: 'result', score: ohScore, result: ohResult };
          standalone = {
            candidate: ohCandidate,
            identity: searchMatchIdentity(ohCandidate),
            exactTitle: ohExactTitle,
          };
        }
      }
      return {
        title: outlet.title,
        source: outlet.source,
        publishedAt: outlet.publishedAt,
        link: outlet.link,
        standalone,
      };
    });
  for (const type of RESULT_TYPE_PRIORITY) {
    // Loaded news and server headline history both render as "News" to the user:
    // rank them together by match quality then recency so fresh unserved breaking
    // news (or an exact pasted title) is never buried under older loaded items.
    // joinOnly rows run last so they always find their listed loaded row first.
    if (type === 'headline') continue;
    const isNewsPass = type === 'news';
    const matches = isNewsPass
      ? [...(byType.get('news') ?? []), ...(byType.get('headline') ?? [])]
      : (byType.get(type) ?? []);
    if (isNewsPass) {
      matches.sort((left, right) =>
        (Number(Boolean(left._joinOnly)) - Number(Boolean(right._joinOnly)))
        || ((right._newsRank ?? 0) - (left._newsRank ?? 0))
        || ((right._publishedAt ?? 0) - (left._publishedAt ?? 0))
        || (right._score - left._score)
        || (left.type === right.type ? 0 : left.type === 'news' ? -1 : 1));
    } else {
      matches.sort((left, right) => (right._score - left._score) || ((right._publishedAt ?? 0) - (left._publishedAt ?? 0)));
    }
    let acceptedForType = 0;
    const acceptedNewsByType = { news: 0, headline: 0 };
    const rehomeOrphan = (orphan: StoryMember): void => {
      const duplicate = stories.find((listed) =>
        listed.members.some((member) => sameArticleAs(member, orphan.link ?? '', orphan.title, orphan.publishedAt)));
      if (duplicate) return;
      const target = stories.find((listed) => !namesPublisher(listed.sources, orphan.source) && joinsStory(listed.members, orphan));
      if (target) {
        target.members.push(orphan);
        target.sources = onePerPublisher([...target.sources, orphan.source]);
        if (target.sources.length > 1) target.result.storySources = target.sources;
        return;
      }
      if (!orphan.standalone) return;
      if (seenIdentities.has(orphan.standalone.identity)) return;
      if (acceptedNewsByType.headline >= resultPerTypeLimit('headline', options.isMobile)) return;
      const orphanResult: SearchResult = {
        type: orphan.standalone.candidate.result.type,
        id: orphan.standalone.candidate.result.id,
        title: orphan.standalone.candidate.result.title,
        subtitle: orphan.standalone.candidate.result.subtitle,
        data: orphan.standalone.candidate.result.data,
      };
      const orphanCandidate: SearchEntityMatch = {
        kind: 'result',
        score: orphan.standalone.candidate.score,
        result: orphanResult,
      };
      const orphanSources = onePerPublisher([orphan.source]);
      stories.push({
        members: [orphan],
        candidate: orphanCandidate,
        result: orphanResult,
        sources: orphanSources,
        exactTitle: orphan.standalone.exactTitle,
      });
      seenIdentities.add(orphan.standalone.identity);
      entityMatches.push(orphanCandidate);
      acceptedNewsByType.headline += 1;
      acceptedForType += 1;
    };
    for (const match of matches) {
      const candidate: SearchEntityMatch = {
        kind: 'result',
        score: match._score,
        result: {
          type: match.type,
          id: match.id,
          title: match.title,
          subtitle: match.subtitle,
          data: match.data,
        },
      };
      const identity = searchMatchIdentity(candidate);
      if (seenIdentities.has(identity)) continue;
      if (isNewsPass) {
        const headline: StoryHeadline = { title: match.title, source: match._source ?? '', publishedAt: match._publishedAt ?? 0 };
        // A title typed or pasted whole is listed as itself.
        const story = match._joinOnly
          ? stories.find(({ result, members: [lead] }) => result.id === match.id
            || (headlineTitleKey(lead.title) === headlineTitleKey(match.title) && publishedTogether(lead, headline)))
            ?? stories.find((listed) => joinsStory(listed.members, headline))
          : match._score < 3
            ? (match.type === 'news'
              ? stories.find((listed) => listed.result.type === 'headline'
                && listed.members.some((member) => sameArticleAs(member, match.id, match.title, headline.publishedAt)))
              : undefined)
              ?? stories.find((listed) => !namesPublisher(listed.sources, headline.source) && joinsStory(listed.members, headline))
            : undefined;
        if (story) {
          // When a loaded dashboard item joins a newer history row for the same story,
          // keep the story's ranked position but swap in the loaded row so selecting it
          // still scrolls to the dashboard panel (unless the history row is an exact title match).
          // Revalidate every retained outlet against the new lead so no report outside the
          // displayed headline's 24-hour window stays attached.
          if (match.type === 'news' && story.result.type === 'headline' && !story.exactTitle) {
            const newLead: StoryMember = { ...headline, link: match.id };
            const retained: [StoryMember, ...StoryMember[]] = [newLead];
            const evicted: StoryMember[] = [];
            for (const member of story.members) {
              if (sameArticleAs(member, match.id, match.title, headline.publishedAt)) continue;
              if (!namesPublisher(retained.map((m) => m.source), member.source) && joinsStory(retained, member)) {
                retained.push(member);
              } else {
                if (member.standalone) seenIdentities.delete(member.standalone.identity);
                evicted.push(member);
              }
            }
            story.members = retained;
            // Opaque server outlet names without headline metadata cannot be revalidated against a different lead.
            story.sources = onePerPublisher(retained.map((m) => m.source));
            if (story.sources.length > 1) candidate.result.storySources = story.sources;
            else delete candidate.result.storySources;
            story.candidate.result = candidate.result;
            story.result = candidate.result;
            seenIdentities.add(identity);
            acceptedNewsByType.headline -= 1;
            acceptedNewsByType.news += 1;
            for (const orphan of evicted) {
              rehomeOrphan(orphan);
            }
          } else {
            const joinedMember: StoryMember = {
              ...headline,
              link: match.id,
              standalone: match.type === 'headline' && !match._joinOnly
                ? { candidate, identity, exactTitle: match._score === 3 }
                : undefined,
            };
            if (!namesPublisher(story.members.map((m) => m.source), joinedMember.source)) {
              story.members.push(joinedMember);
            }
            story.sources = onePerPublisher([...story.sources, headline.source].filter(Boolean));
            if (match._otherHeadlines !== undefined) {
              const rejected: StoryMember[] = [];
              for (const oh of buildOtherMembers(match._otherHeadlines)) {
                if (namesPublisher(story.sources, oh.source)) continue;
                if (joinsStory(story.members, oh)) {
                  story.members.push(oh);
                  story.sources = onePerPublisher([...story.sources, oh.source]);
                } else {
                  rejected.push(oh);
                }
              }
              for (const orphan of rejected) {
                rehomeOrphan(orphan);
              }
            } else if (match._joinOnly && match._otherSources?.length) {
              // Legacy/mock joinOnly rows without otherHeadlines matched this exact lead on the server.
              story.sources = onePerPublisher([...story.sources, ...match._otherSources]);
            }
            if (story.sources.length > 1) story.result.storySources = story.sources;
          }
          continue;
        }
        const matchKind = match.type === 'headline' ? 'headline' : 'news';
        if (match._joinOnly || acceptedNewsByType[matchKind] >= resultPerTypeLimit(matchKind, options.isMobile)) continue;
        const leadMember: StoryMember = {
          ...headline,
          link: match.id,
          standalone: match.type === 'headline' ? { candidate, identity, exactTitle: match._score === 3 } : undefined,
        };
        const storyMembers: [StoryMember, ...StoryMember[]] = [leadMember];
        let opaqueSources: string[] = [];
        if (match._otherHeadlines !== undefined) {
          for (const oh of buildOtherMembers(match._otherHeadlines)) {
            if (!namesPublisher(storyMembers.map((m) => m.source), oh.source) && joinsStory(storyMembers, oh)) {
              storyMembers.push(oh);
            }
          }
        } else if (match._otherSources?.length) {
          opaqueSources = onePerPublisher(match._otherSources).filter((s) => !namesPublisher([leadMember.source], s));
        }
        const storySources = onePerPublisher([...storyMembers.map((m) => m.source), ...opaqueSources].filter(Boolean));
        if (storySources.length > 1) candidate.result.storySources = storySources;
        stories.push({
          members: storyMembers,
          candidate,
          result: candidate.result,
          sources: storySources,
          exactTitle: match._score === 3,
        });
        acceptedNewsByType[matchKind] += 1;
      }
      seenIdentities.add(identity);
      entityMatches.push(candidate);
      acceptedForType += 1;
      // Headlines past the limit are still read: they may be copies of a listed story.
      if (!isNewsPass && acceptedForType >= resultPerTypeLimit(type, options.isMobile)) break;
    }
    if (entityMatches.length >= maxEntityResults) break;
  }
  entityMatches.splice(maxEntityResults);

  return {
    query,
    commandMatches,
    entityMatches,
    orderedMatches: [...commandMatches, ...entityMatches],
    flightCallsign,
  };
}
