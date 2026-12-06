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
]);

/** A question's retrieval words, without the ones that only frame it. */
export function dropGenericQuestionWords(keywords: readonly string[]): string[] {
  return keywords.filter((keyword) => !GENERIC_QUESTION_WORDS.has(keyword));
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

/** The distinct content words of a headline, stemmed. */
export function storyTokens(title: string): Set<string> {
  return headlineStems(title);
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

export function sameStoryTokens(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  if (small.size === 0) return false;
  let shared = 0;
  for (const token of small) if (large.has(token)) shared += 1;
  if (small.size < MIN_STORY_TOKENS) return shared === small.size && large.size === small.size;
  return shared / small.size >= SAME_STORY_OVERLAP;
}

/** Whether two headlines, source suffix already removed, report one story. */
export function sameStory(a: string, b: string): boolean {
  return sameStoryTokens(storyTokens(a), storyTokens(b));
}
