/**
 * Word-level rules for matching a chat-analyst question to digest headlines
 * (#12012): which question words can select an article, how a plural question
 * word meets a singular headline, and when two headlines are one story.
 *
 * On 2026-12-06 "What is the situation in Lebanon today?" cited a gold-rate
 * page and an agricultural price list because their titles say "today", and
 * "Top active conflicts and military developments" spent six of its eight
 * article slots on six outlets' wording of one story.
 */
import { headlineStems } from '../../../../shared/headline-words';
import { differingPlaces } from './chat-analyst-geo-scope';

/**
 * Words that frame a question rather than name its subject: when ("today",
 * "hours"), how much ("significant", "biggest"), what kind of answer
 * ("summarize", "timeline"), and the stand-in nouns an analyst question uses
 * for "what is going on" ("situation", "developments"). Every one of them
 * appears in unrelated headlines, so none may select an article. A question
 * left with no other word and no place matches nothing.
 */
const GENERIC_QUESTION_WORDS = new Set([
  // When.
  'today', 'tonight', 'yesterday', 'tomorrow', 'currently', 'current', 'right', 'moment',
  'hour', 'hours', 'day', 'days', 'week', 'weeks', 'month', 'months', 'year', 'years',
  'past', 'last', 'next', 'lately', 'ago', 'since', 'still', 'already', 'ever', 'far',
  // Prepositions and adverbs the stopword list lacks.
  'after', 'before', 'during', 'over', 'under', 'there', 'here', 'around', 'across', 'near',
  'out', 'off', 'per', 'via', 'ahead', 'away', 'back', 'much', 'very', 'really', 'only', 'even',
  // How much.
  'significant', 'major', 'big', 'bigger', 'biggest', 'top', 'key', 'main', 'highest', 'lowest',
  'worst', 'best', 'new', 'newest', 'multiple', 'important', 'notable', 'unusual', 'several',
  // What kind of answer.
  'summarize', 'summarise', 'summary', 'overview', 'picture', 'briefing', 'timeline', 'chart',
  'table', 'compare', 'comparison', 'write', 'page', 'sections', 'section', 'line', 'bottom', 'one',
  // Stand-ins for "what is going on".
  'situation', 'status', 'state', 'developments', 'development', 'events', 'event', 'activity',
  'things', 'thing', 'anything', 'something', 'everything', 'happening', 'happened', 'happen',
  'going', 'doing', 'done', 'know', 'think', 'say', 'says', 'said', 'see', 'look', 'looking',
  'want', 'need', 'get', 'make', 'use', 'set', 'matter', 'matters', 'likely', 'please', 'help',
  'people', 'country', 'countries', 'world', 'global',
  // Entity-class and impact-framing stand-ins ("10 companies that will benefit from X").
  'company', 'companies', 'firm', 'firms', 'business', 'businesses', 'name', 'names',
  'benefit', 'benefits', 'benefiting', 'benefitting', 'beneficiary', 'beneficiaries',
  'winner', 'winners', 'loser', 'losers', 'affected', 'impacted', 'exposed',
  'hurt', 'harmed', 'damaged', 'vulnerable', 'disrupted',
  'impact', 'impacts', 'effect', 'effects',
]);

/** A question's retrieval words, without the ones that only frame it. */
export function dropGenericQuestionWords(keywords: readonly string[]): string[] {
  return keywords.filter((keyword) => !GENERIC_QUESTION_WORDS.has(keyword));
}

// Spaced spellings of cyber compounds whose second word ("security", "attack",
// "threat", "war", "crime", "defense") would otherwise match unrelated military,
// homeland-security or general-crime headlines on its own.

/**
 * Fold spaced cyber compounds into single tokens before keyword extraction so
 * "cyber security" searches for cybersecurity rather than unrelated "security"
 * headlines (homeland security, security forces, security guarantees).
 */
export function normalizeRetrievalQuery(query: string): string {
  return query
    .replace(/\bcyber[\s-]+security\b/gi, 'cybersecurity')
    .replace(/\bcyber[\s-]+(attack|threat)(s?)\b/gi, (_m, noun: string, plural: string) => `cyber${noun.toLowerCase()}${plural.toLowerCase()}`)
    .replace(/\bcyber[\s-]+war(?:fare)?\b/gi, 'cyberwarfare')
    .replace(/\bcyber[\s-]+crimes?\b/gi, 'cybercrime')
    .replace(/\bcyber[\s-]+defen[cs]e\b/gi, 'cyberdefense')
    .replace(/\bcyber[\s-]+espionage\b/gi, 'cyberespionage');
}

const CYBER_RETRIEVAL_KEYWORDS = new Set([
  'cyber', 'cybersecurity', 'cyberattack', 'cyberattacks', 'cyberthreat', 'cyberthreats',
  'cybercrime', 'cyberwarfare', 'cyberdefense', 'cyberespionage',
]);

// Security-relevant cyber forms a cyber/cybersecurity question should match,
// whether written solid or spaced. Bare "cyber" stays out so unrelated crime
// headlines ("cyber grooming") do not match a cybersecurity question.
const CYBER_MATCH_TERMS: readonly string[] = [
  'cybersecurity', 'cyber security',
  'cyberattack', 'cyber attack',
  'cyberthreat', 'cyber threat',
  'cybercrime', 'cyber crime',
  'cyberwarfare', 'cyber warfare', 'cyber war',
  'cyberdefense', 'cyber defense', 'cyber defence',
  'cyberespionage', 'cyber espionage',
  'cyber breach', 'cyber incident', 'cyber resilience', 'cyber command', 'cyber operation', 'cyber risk',
  'ransomware', 'malware', 'phishing', 'botnet', 'ddos',
];

/**
 * Headline matching forms for one retrieval keyword: its singular when plural
 * (and not a proper name), or the cybersecurity term family when the keyword
 * asks about cyber/cybersecurity.
 */
export function retrievalKeywordVariants(
  keyword: string,
  allowSingular: boolean,
  names: ReadonlySet<string> = new Set(),
): readonly string[] {
  if (CYBER_RETRIEVAL_KEYWORDS.has(keyword)) return CYBER_MATCH_TERMS;
  if (!allowSingular) return [keyword];
  const singular = !names.has(keyword) ? singularKeyword(keyword) : null;
  return singular ? [keyword, singular] : [keyword];
}

/**
 * The singular of a plural question word, or null. The headline matcher
 * accepts a headline word that extends the keyword ("sanction" finds
 * "sanctions") but not the reverse, so "earthquakes" missed "Earthquake of
 * 3.8 … shakes Bulgaria" while matching a soccer preview of the Earthquakes.
 */
export function singularKeyword(keyword: string): string | null {
  if (keyword.length < 5 || !keyword.endsWith('s') || keyword.endsWith('ss') || keyword.endsWith('us') || keyword.endsWith('is')) {
    return null;
  }
  if (keyword.endsWith('ies')) return `${keyword.slice(0, -3)}y`;
  if (/(?:ch|sh|x|z|ss)es$/.test(keyword)) return keyword.slice(0, -2);
  return keyword.slice(0, -1);
}

// ── One story, several headlines ─────────────────────────────────────────────

/** A headline prepared for comparison: its text without the source suffix, and its stemmed content words. */
export interface Story {
  title: string;
  tokens: Set<string>;
}

export function toStory(title: string): Story {
  return { title, tokens: headlineStems(title) };
}

/**
 * Share of the shorter headline's words the longer one repeats, at or above
 * which two headlines are one story. Measured on the 2026-12-06 digest (332
 * headlines): every reworded copy of the Hamas-chief story scores 0.83 or
 * more against the Reuters wording, and the nearest different story with the
 * same actors ("Israeli strike kills five aid workers in Gaza City") 0.67.
 */
const SAME_STORY_OVERLAP = 0.75;
/** Below this many content words a headline is too short to compare by overlap. */
const MIN_STORY_TOKENS = 4;

function sameStoryTokens(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  if (small.size === 0) return false;
  let shared = 0;
  for (const token of small) if (large.has(token)) shared += 1;
  if (small.size < MIN_STORY_TOKENS) return shared === small.size && large.size === small.size;
  return shared / small.size >= SAME_STORY_OVERLAP;
}

/** Whether every word of `story` that `other` lacks belongs to one of the place names. */
function lacksOnlyPlaceWords(story: Story, other: Story, placeNames: readonly string[]): boolean {
  const placeWords = headlineStems(placeNames.join(' '));
  for (const token of story.tokens) if (!other.tokens.has(token) && !placeWords.has(token)) return false;
  return true;
}

/**
 * Whether two headlines are one template filled with two places: "Strong
 * earthquake strikes Japan" and "Strong earthquake strikes Taiwan" share
 * three words of four and are two events. The place must be the whole
 * difference of the shorter headline: two wordings of the Riyadh tower attack
 * blame "Yemen's Houthi rebels" and "Iran-backed Houthis", and are one story.
 */
function differOnlyInPlace(a: Story, b: Story): boolean {
  const places = differingPlaces(a.title, b.title);
  if (!places) return false;
  if (a.tokens.size < b.tokens.size) return lacksOnlyPlaceWords(a, b, places.onlyA);
  if (b.tokens.size < a.tokens.size) return lacksOnlyPlaceWords(b, a, places.onlyB);
  return lacksOnlyPlaceWords(a, b, places.onlyA) || lacksOnlyPlaceWords(b, a, places.onlyB);
}

/**
 * Words that say which way a price, an index or a count moved. A closed list:
 * these are the words a market headline swaps when the move reverses.
 */
const UP_WORDS = headlineStems('rise rises rose rising risen climb climbs climbed gain gains gained jump jumps jumped surge surges surged soar soars soared rally rallies rallied rebound rebounds rebounded advance advances advanced increase increases increased up higher');
const DOWN_WORDS = headlineStems('fall falls fell falling fallen drop drops dropped slip slips slipped slide slides slid sink sinks sank tumble tumbles tumbled plunge plunges plunged slump slumps slumped decline declines declined dip dips dipped retreat retreats retreated decrease decreases decreased down lower');

/**
 * Opposite outcomes a headline swaps when the news reverses, besides up and
 * down (#12041 review): "Hamas accepts / rejects ceasefire proposal" share
 * three words of four and are two reports. A closed list, each side in the
 * forms a headline uses.
 */
const OPPOSITE_OUTCOMES: ReadonlyArray<readonly [ReadonlySet<string>, ReadonlySet<string>]> = [
  [UP_WORDS, DOWN_WORDS],
  [
    headlineStems('accept accepts accepted accepting agree agrees agreed agreeing approve approves approved approving endorse endorses endorsed'),
    headlineStems('reject rejects rejected rejecting refuse refuses refused refusing decline declines declined declining veto vetoes vetoed'),
  ],
  [
    headlineStems('confirm confirms confirmed confirming admit admits admitted acknowledge acknowledges acknowledged'),
    headlineStems('deny denies denied denying dismiss dismisses dismissed'),
  ],
  [
    headlineStems('raise raises raised raising hike hikes hiked hiking'),
    headlineStems('cut cuts cutting lower lowers lowered lowering'),
  ],
  [
    headlineStems('pass passes passed passing adopt adopts adopted'),
    headlineStems('block blocks blocked blocking fail fails failed failing defeat defeats defeated'),
  ],
  [
    headlineStems('win wins won winning'),
    headlineStems('lose loses lost losing'),
  ],
  [
    headlineStems('lift lifts lifted lifting ease eases eased easing'),
    headlineStems('impose imposes imposed imposing tighten tightens tightened tightening'),
  ],
  [
    headlineStems('open opens opened opening reopen reopens reopened'),
    headlineStems('close closes closed closing shut shuts'),
  ],
];

/** Which side of `pair` the words only `story` has take: 0, 1, or null when none or both. */
function ownSide(story: Story, other: Story, pair: readonly [ReadonlySet<string>, ReadonlySet<string>]): 0 | 1 | null {
  let first = false;
  let second = false;
  for (const token of story.tokens) {
    if (other.tokens.has(token)) continue;
    first ||= pair[0].has(token);
    second ||= pair[1].has(token);
  }
  if (first === second) return null;
  return first ? 0 : 1;
}

/**
 * Whether one headline reports the opposite outcome of the other: "Oil prices
 * rise after OPEC meeting" and "Oil prices fall after OPEC meeting" share
 * four words of five and are two reports. "Fall" and "drop" are one
 * direction, and "oil falls as dollar gains" and "oil drops as dollar rises"
 * are one report.
 */
function differInOutcome(a: Story, b: Story): boolean {
  return OPPOSITE_OUTCOMES.some((pair) => {
    const ofA = ownSide(a, b, pair);
    const ofB = ownSide(b, a, pair);
    return ofA !== null && ofB !== null && ofA !== ofB;
  });
}

/** Whether two prepared headlines report one story. */
export function isSameStory(a: Story, b: Story): boolean {
  return sameStoryTokens(a.tokens, b.tokens) && !differOnlyInPlace(a, b) && !differInOutcome(a, b);
}

/** Whether two headlines, source suffix already removed, report one story. */
export function sameStory(a: string, b: string): boolean {
  return isSameStory(toStory(a), toStory(b));
}
