import { STORY_SIMILARITY_THRESHOLD, cosineSimilarity, storyVector, type StoryVector } from '../../shared/story-identity.js';
import { publisherFamilyFor } from '../../shared/publisher-families.js';

/**
 * Whether two headlines report one event closely enough for a search to list
 * them as one row. Shared by the headline search (server) and the Cmd+K merge
 * (browser).
 *
 * Similarity is the pipeline's own definition (shared/story-identity.js), held
 * to more than the digest holds it to, because here a wrong merge hides a row:
 *   - numbers must not contradict: each title giving a number the other lacks
 *     is two reports ("1 killed, 2 injured" and "1 killed, 3 injured"), one
 *     title giving fewer is not. The vectors put a 2.2 and a 2.4 magnitude
 *     quake in one town at 0.85, well over the threshold.
 *   - publication within a day. The same words on another day are another event.
 *   - two publishers. One publisher's near-identical titles are mostly separate
 *     items: on a week of full/en history 1,223 of 1,747 such pairs were
 *     templates ("Gold Rate Today in Delhi"), and others were opposites ("FAA
 *     eases", "FAA extends Cuba airspace"). Across publishers it was 20 of 2,905.
 * A caller that keeps a row for several outlets also keeps to one article per
 * publisher in it, for the same reason.
 * Callers compare wording with the listed row only (joinsStory), never through a third headline: the
 * digest's clusters chain, and would fold 35 Iran headlines into one.
 */
export interface StoryHeadline {
  title: string;
  /** The outlet, as shown. */
  source: string;
  /** Unix epoch milliseconds; 0 when unknown, which matches nothing. */
  publishedAt: number;
}

const SAME_STORY_WINDOW_MS = 24 * 60 * 60 * 1000;
const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
const NUMBER_RE = new RegExp(`\\d+(?:[.,]\\d+)*|\\b(?:${NUMBER_WORDS.join('|')})\\b`, 'g');
const MAX_REMEMBERED_TITLES = 1000;

/** Digits of any script as 0-9: a script's digits are consecutive code points, zero first. */
function asciiDigits(text: string): string {
  return text
    .replace(/(?![0-9])\p{Nd}/gu, (digit) => {
      const code = digit.codePointAt(0)!;
      let first = code;
      while (/\p{Nd}/u.test(String.fromCodePoint(first - 1))) first -= 1;
      return String((code - first) % 10);
    })
    .replace(/\u066B/g, '.')
    .replace(/\u066C/g, ',');
}

interface TitleFeatures { vector: StoryVector | null; numbers: Set<number> }
const features = new Map<string, TitleFeatures>();

function titleFeatures(title: string): TitleFeatures {
  let known = features.get(title);
  if (!known) {
    const numbers = new Set((asciiDigits(title.toLowerCase()).match(NUMBER_RE) ?? []).map((text) => {
      const word = NUMBER_WORDS.indexOf(text);
      return word >= 0 ? word : Number(text.replace(/,/g, ''));
    }));
    known = { vector: storyVector(title), numbers };
    if (features.size >= MAX_REMEMBERED_TITLES) features.clear();
    features.set(title, known);
  }
  return known;
}

/** Each title gives a number the other lacks. */
function numbersConflict(a: string, b: string): boolean {
  const left = titleFeatures(a).numbers;
  const right = titleFeatures(b).numbers;
  return [...left].some((n) => !right.has(n)) && [...right].some((n) => !left.has(n));
}

/** Both dated, and close enough to be one event. */
export function publishedTogether(a: Pick<StoryHeadline, 'publishedAt'>, b: Pick<StoryHeadline, 'publishedAt'>): boolean {
  return a.publishedAt > 0 && b.publishedAt > 0 && Math.abs(a.publishedAt - b.publishedAt) <= SAME_STORY_WINDOW_MS;
}

/**
 * Whether a headline belongs in the row that lists members[0]. Wording is
 * compared with the listed headline only; numbers with every member, or a
 * listed headline that gives none would put "3 injured" and "8 injured" in one row.
 */
export function joinsStory(members: readonly StoryHeadline[], headline: StoryHeadline): boolean {
  return members[0] !== undefined
    && isSameStory(members[0], headline)
    && !members.some((member) => numbersConflict(member.title, headline.title));
}

export function isSameStory(a: StoryHeadline, b: StoryHeadline): boolean {
  if (!publishedTogether(a, b)) return false;
  if (publisherFamilyFor(a.source) === publisherFamilyFor(b.source)) return false;
  const left = titleFeatures(a.title);
  const right = titleFeatures(b.title);
  if (!left.vector || !right.vector) return false;
  if (numbersConflict(a.title, b.title)) return false;
  return cosineSimilarity(left.vector, right.vector) >= STORY_SIMILARITY_THRESHOLD;
}
