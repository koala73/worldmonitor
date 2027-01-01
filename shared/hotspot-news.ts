import {
  matchPreparedKeyword,
  prepareKeyword,
  tokenizeForMatch,
  withoutTokenizedPhrases,
  type TokenizedTitle,
} from './keyword-match';

export interface HotspotKeywords {
  keywords?: string[];
  contextKeywords?: string[];
  ignorePhrases?: string[];
}

function containsTokenSequence(haystack: readonly string[], needle: readonly string[]): boolean {
  if (needle.length === 0 || haystack.length < needle.length) return false;
  for (let i = 0; i <= haystack.length - needle.length; i++) {
    let match = true;
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) { match = false; break; }
    }
    if (match) return true;
  }
  return false;
}

/**
 * Returns a function that counts the hotspot keywords in a headline. The count
 * is 0 unless one of them belongs to the hotspot, so "US airstrikes on Cuba"
 * does not raise the Pakistan-Afghanistan border. Build it once per hotspot,
 * because every headline is matched against every hotspot.
 */
export function hotspotKeywordCounter({ keywords = [], contextKeywords = [], ignorePhrases = [] }: HotspotKeywords): (tokens: TokenizedTitle) => number {
  const own = keywords.filter(keyword => !contextKeywords.includes(keyword)).map(prepareKeyword);
  const ownTokens = own.map(keyword => (keyword.phrase.length > 0 ? keyword.phrase : keyword.words));
  const context = contextKeywords.map((keyword) => {
    const prepared = prepareKeyword(keyword);
    const tokens = prepared.phrase.length > 0 ? prepared.phrase : prepared.words;
    const subsumedBy: number[] = [];
    for (let i = 0; i < ownTokens.length; i++) {
      if (containsTokenSequence(ownTokens[i]!, tokens)) subsumedBy.push(i);
    }
    return { prepared, subsumedBy };
  });
  const ignored = ignorePhrases
    .map(phrase => tokenizeForMatch(phrase).ordered)
    .filter(parts => parts.length > 0);
  return (tokens) => {
    const effective = withoutTokenizedPhrases(tokens, ignored);
    let count = 0;
    let matchedOwn: Set<number> | null = null;
    for (let i = 0; i < own.length; i++) {
      if (matchPreparedKeyword(effective, own[i]!)) {
        count++;
        if (context.length > 0) (matchedOwn ??= new Set()).add(i);
      }
    }
    if (count === 0) return 0;
    for (const { prepared, subsumedBy } of context) {
      if (subsumedBy.some(index => matchedOwn!.has(index))) continue;
      if (matchPreparedKeyword(effective, prepared)) count++;
    }
    return count;
  };
}
