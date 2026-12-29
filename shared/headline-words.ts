/**
 * The content words of a news headline, for comparing one headline with
 * another (is this the same story?) or with a sentence (does this sentence
 * report what the headline says?). Shared by the WM Analyst's article
 * retrieval on the server and its citation check in the panel.
 */

// "… grows to 22 - AP News": Google News appends the outlet after a spaced
// hyphen (or a bar). Strip that tail only when it reads as a name: up to five
// words, each capitalized or a joining word ("Times of India"). "Markets
// rally - Brazil cuts rates" keeps its tail. Hand-scanned rather than a regex:
// a title is untrusted feed text, and an anchored whitespace pattern
// backtracks quadratically on long runs.
const SOURCE_SEPARATORS = [' - ', ' | '];
const SOURCE_JOINING_WORDS = new Set(['of', 'the', 'and', 'de', 'la', 'el', 'du', 'des', '&']);

/** A headline without the outlet name a feed appended to it. */
export function stripSourceSuffix(title: string): string {
  let cut = -1;
  let sepLength = 0;
  for (const sep of SOURCE_SEPARATORS) {
    const at = title.lastIndexOf(sep);
    if (at > cut) {
      cut = at;
      sepLength = sep.length;
    }
  }
  if (cut <= 0) return title;
  const words = title.slice(cut + sepLength).trim().split(' ').filter(Boolean);
  if (words.length === 0 || words.length > 5) return title;
  const nameLike = words.every((word) => SOURCE_JOINING_WORDS.has(word) || /^[\p{Lu}\p{N}]/u.test(word));
  return nameLike ? title.slice(0, cut) : title;
}

const FUNCTION_WORDS = new Set([
  'the', 'a', 'an', 'of', 'in', 'on', 'at', 'to', 'for', 'and', 'or', 'but', 'with', 'from', 'by',
  'as', 'is', 'are', 'was', 'were', 'be', 'been', 'has', 'have', 'had', 'its', 'it', 'this', 'that',
  'after', 'over', 'into', 'amid', 'says', 'said', 'say', 'will', 'not', 'his', 'her', 'their',
  'who', 'what', 'how', 'why', 'new', 'more', 'than',
]);

const LATIN_COMBINING_MARKS = /(\p{Script=Latin})\p{M}+/gu;
const APOSTROPHES = /[‘’ʼ`´]/g;

/**
 * A word reduced to the form its other inflections share: "kills", "killed"
 * and "killing" are "kill"; "Israeli" and "Israel" are "israel". Crude on
 * purpose: it only has to make two wordings of one fact agree.
 */
function stem(word: string): string {
  let out = word.endsWith("'s") ? word.slice(0, -2) : word.replace(/'/g, '');
  if (out.length > 5 && out.endsWith('ing')) out = out.slice(0, -3);
  else if (out.length > 4 && out.endsWith('ed')) out = out.slice(0, -2);
  else if (out.length > 4 && out.endsWith('es')) out = out.slice(0, -2);
  else if (out.length > 3 && out.endsWith('s') && !out.endsWith('ss')) out = out.slice(0, -1);
  if (out.length > 5 && out.endsWith('i')) out = out.slice(0, -1);
  if (out.length > 4 && out.endsWith('e')) out = out.slice(0, -1);
  return out;
}

/** The distinct content words of a headline or sentence, stemmed. */
export function headlineStems(text: string, skip?: ReadonlySet<string>): Set<string> {
  const stems = new Set<string>();
  const normalized = text.normalize('NFKD').replace(LATIN_COMBINING_MARKS, '$1').toLowerCase().replace(APOSTROPHES, "'");
  for (const raw of normalized.split(/[^\p{L}\p{N}']+/u)) {
    const word = raw.replace(/^'+|'+$/g, '');
    if (word.length < 2 || FUNCTION_WORDS.has(word) || skip?.has(word)) continue;
    stems.add(stem(word));
  }
  return stems;
}

/** Longest ending a stem may add to another and still be the same word ("japan", "japanese"). */
const MAX_INFLECTION = 3;
const MIN_PREFIX_STEM = 4;

/**
 * How many of `a`'s stems `b` also has, allowing a short inflection. A stem of
 * `b` answers for one stem of `a`: "Russia" in a sentence does not count for
 * both "Russia" and "Russian" in a title.
 */
export function sharedStems(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  const used = new Set<string>();
  const inflected: string[] = [];
  for (const word of a) {
    if (b.has(word)) used.add(word);
    else if (word.length >= MIN_PREFIX_STEM) inflected.push(word);
  }
  for (const word of inflected) {
    for (const other of b) {
      if (used.has(other) || other.length < MIN_PREFIX_STEM) continue;
      const [short, long] = word.length <= other.length ? [word, other] : [other, word];
      if (long.length - short.length <= MAX_INFLECTION && long.startsWith(short)) {
        used.add(other);
        break;
      }
    }
  }
  return used.size;
}
