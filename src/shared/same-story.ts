import { STORY_SIMILARITY_THRESHOLD, cosineSimilarity, storyVector, type StoryVector } from '../../shared/story-identity.js';

/**
 * Whether two headlines report one event closely enough for a search to list
 * them as one row. Shared by the headline search (server) and the Cmd+K merge
 * (browser).
 *
 * Similarity is the pipeline's own definition (shared/story-identity.js), held
 * to more than the digest holds it to, because here a wrong merge hides a row:
 *   - numbers must not contradict. The vectors put a 2.2 and a 2.4 magnitude
 *     quake in one town at 0.85, well over the threshold.
 *   - publication within a day. The same words on another day are another event.
 *   - a site name both titles end with is not evidence. Every headline ending
 *     "- Region - World - Ahram Online" is otherwise one story.
 * Callers compare with the listed row only, never through a third headline: the
 * digest's clusters chain, and would fold 35 Iran headlines into one.
 */
export interface StoryHeadline {
  title: string;
  /** Unix epoch milliseconds; 0 when unknown, which matches nothing. */
  publishedAt: number;
}

const SAME_STORY_WINDOW_MS = 24 * 60 * 60 * 1000;
const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
const NUMBER_RE = new RegExp(`\\d+(?:[.,]\\d+)*|\\b(?:${NUMBER_WORDS.join('|')})\\b`, 'g');
const MAX_REMEMBERED_TITLES = 1000;

interface TitleFeatures { vector: StoryVector | null; numbers: Set<number> }
const features = new Map<string, TitleFeatures>();

function titleFeatures(title: string): TitleFeatures {
  let known = features.get(title);
  if (!known) {
    const numbers = new Set((title.toLowerCase().match(NUMBER_RE) ?? []).map((text) => {
      const word = NUMBER_WORDS.indexOf(text);
      return word >= 0 ? word : Number(text.replace(/,/g, ''));
    }));
    known = { vector: storyVector(title), numbers };
    if (features.size >= MAX_REMEMBERED_TITLES) features.clear();
    features.set(title, known);
  }
  return known;
}

const TAIL_SEPARATOR_RE = /\s+[-|\u2013\u2014]\s+/;

/** Both titles without the trailing " - Site name" parts they have in common. */
function withoutSharedTail(a: string, b: string): [string, string] {
  const left = a.split(TAIL_SEPARATOR_RE);
  const right = b.split(TAIL_SEPARATOR_RE);
  let shared = 0;
  while (shared < left.length - 1 && shared < right.length - 1
    && left[left.length - 1 - shared] === right[right.length - 1 - shared]) shared += 1;
  if (shared === 0) return [a, b];
  return [left.slice(0, -shared).join(' - '), right.slice(0, -shared).join(' - ')];
}

export function isSameStory(a: StoryHeadline, b: StoryHeadline): boolean {
  if (!(a.publishedAt > 0) || !(b.publishedAt > 0)) return false;
  if (Math.abs(a.publishedAt - b.publishedAt) > SAME_STORY_WINDOW_MS) return false;
  const [leftTitle, rightTitle] = withoutSharedTail(a.title, b.title);
  const left = titleFeatures(leftTitle);
  const right = titleFeatures(rightTitle);
  if (!left.vector || !right.vector) return false;
  if (left.numbers.size > 0 && right.numbers.size > 0 && ![...left.numbers].some((n) => right.numbers.has(n))) return false;
  return cosineSimilarity(left.vector, right.vector) >= STORY_SIMILARITY_THRESHOLD;
}
