export interface TokenizedTitle {
  words: Set<string>;
  ordered: string[];
  /** Indices in `ordered` preceded by clause-breaking punctuation (sentence stop, comma, spaced dash). */
  breaks?: ReadonlySet<number>;
}

const INFLECTION_SUFFIXES = new Set(['s', 'es', 'ian', 'ians', 'ean', 'eans', 'an', 'ans', 'n', 'ns', 'i', 'is', 'ish', 'ese']);
const MIN_SUFFIX_KEYWORD_LEN = 4;

const LATIN_COMBINING_MARKS = /(\p{Script=Latin})\p{M}+/gu;
const APOSTROPHES = /[\u2018\u2019\u02BC\u0060\u00B4]/g;
const DOTTED_INITIALS = /(^|[^\p{L}\p{N}.])((?:\p{L}\.){2,})(?![\p{L}\p{N}])/gu;
const WORD = /[\p{L}\p{N}\p{M}]+/gu;
const NON_WORD = /[^\p{L}\p{N}\p{M}]+/u;
const POSSESSIVE = /'s$/;
const CLAUSE_BREAK = /[.,!?;:\u2013\u2014|]/;
const STANDALONE_CLAUSE_BREAK = /[.,!?;:\-\u2010-\u2014|]/;

/**
 * Normalize headlines and keywords with NFKD, fold Latin accents and curly
 * apostrophes, collapse dotted initialisms, and lowercase. Preserve meaningful
 * marks in non-Latin scripts.
 */
export function normalizeForMatch(text: string): string {
  const normalized = text
    .normalize('NFKD')
    .replace(LATIN_COMBINING_MARKS, '$1')
    .toLowerCase()
    .replace(APOSTROPHES, "'");
  return normalized.includes('.')
    ? normalized.replace(DOTTED_INITIALS, (_, prefix: string, abbr: string) => prefix + abbr.replace(/\./g, ''))
    : normalized;
}

export function tokenizeForMatch(title: string): TokenizedTitle {
  const norm = normalizeForMatch(title);
  const words = new Set<string>();
  const ordered: string[] = [];
  let breaks: Set<number> | undefined;
  let pendingBreak = false;
  for (const raw of norm.split(/\s+/)) {
    // Find the word runs instead of trimming the edges with a regex: that took
    // quadratic time on a long run of punctuation inside a feed title.
    const runs = [...raw.matchAll(WORD)];
    const last = runs[runs.length - 1];
    if (!last) {
      if (ordered.length > 0 && STANDALONE_CLAUSE_BREAK.test(raw)) pendingBreak = true;
      continue;
    }
    const firstIndex = runs[0]!.index;
    const endIndex = last.index! + last[0].length;
    if (ordered.length > 0 && (pendingBreak || CLAUSE_BREAK.test(raw.slice(0, firstIndex)))) {
      (breaks ??= new Set()).add(ordered.length);
    }
    pendingBreak = false;
    const cleaned = raw.slice(firstIndex, endIndex);
    words.add(cleaned);
    const parts = runs.map(([run]) => run);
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
    const trailing = raw.slice(endIndex);
    if (trailing && !(cleaned.length === 1 && trailing === '.') && CLAUSE_BREAK.test(trailing)) {
      pendingBreak = true;
    }
  }
  return breaks ? { words, ordered, breaks } : { words, ordered };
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

export interface PreparedKeyword {
  words: string[];
  /** Words in order for a phrase; empty for a single word. */
  phrase: string[];
}

/** Prepare a keyword once when matching it against many headlines. */
export function prepareKeyword(keyword: string): PreparedKeyword {
  const words = normalizeForMatch(keyword)
    .split(/[^\p{L}\p{N}\p{M}']+/u)
    .map(w => w.replace(/^'+|'+$/g, ''))
    .filter((w): w is string => w.length > 0);
  return { words, phrase: words.length > 1 ? tokenizeForMatch(keyword).ordered : [] };
}

export function matchKeyword(tokens: TokenizedTitle, keyword: string): boolean {
  return matchPreparedKeyword(tokens, prepareKeyword(keyword));
}

export function matchPreparedKeyword(tokens: TokenizedTitle, { words, phrase: parts }: PreparedKeyword): boolean {
  if (words.length === 0) return false;
  if (words.length === 1) return matchSingleWord(tokens.words, words[0]!);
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

/** Return a copy of `tokens` with every occurrence of `phrases` masked out. */
export function withoutTokenizedPhrases(tokens: TokenizedTitle, phrases: readonly (readonly string[])[]): TokenizedTitle {
  if (phrases.length === 0 || tokens.ordered.length === 0) return tokens;
  const { ordered, breaks } = tokens;
  let masked: boolean[] | null = null;
  for (const phrase of phrases) {
    const len = phrase.length;
    if (ordered.length < len || !phrase.every(part => tokens.words.has(part))) continue;
    for (let i = 0; i <= ordered.length - len; i++) {
      let match = true;
      for (let j = 0; j < len; j++) {
        if ((j > 0 && breaks?.has(i + j)) || ordered[i + j] !== phrase[j]) { match = false; break; }
      }
      if (match) {
        masked ??= new Array<boolean>(ordered.length).fill(false);
        for (let j = 0; j < len; j++) masked[i + j] = true;
      }
    }
  }
  if (!masked) return tokens;
  const maskedOrdered = ordered.map((word, index) => (masked[index] ? '' : word));
  const words = new Set<string>();
  for (const word of maskedOrdered) {
    if (word) words.add(word);
  }
  for (const word of tokens.words) {
    if (words.has(word)) continue;
    const parts = word.replace(POSSESSIVE, '').match(WORD);
    if (parts && parts.length > 0 && parts.every(part => words.has(part))) {
      words.add(word);
    }
  }
  return breaks ? { words, ordered: maskedOrdered, breaks } : { words, ordered: maskedOrdered };
}
