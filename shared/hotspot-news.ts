import {
  matchPreparedKeyword,
  prepareKeyword,
  tokenizeForMatch,
  withoutTokenizedPhrases,
  type PreparedKeyword,
  type TokenizedTitle,
} from './keyword-match';

export interface HotspotKeywords {
  keywords?: string[];
  contextKeywords?: string[];
  ignorePhrases?: string[];
}

function countPreparedMatches(tokens: TokenizedTitle, keywords: readonly PreparedKeyword[]): number {
  let count = 0;
  for (const keyword of keywords) {
    if (matchPreparedKeyword(tokens, keyword)) count++;
  }
  return count;
}

/**
 * Returns a function that counts the hotspot keywords in a headline. The count
 * is 0 unless one of them belongs to the hotspot, so "US airstrikes on Cuba"
 * does not raise the Pakistan-Afghanistan border. Build it once per hotspot,
 * because every headline is matched against every hotspot.
 */
export function hotspotKeywordCounter({ keywords = [], contextKeywords = [], ignorePhrases = [] }: HotspotKeywords): (tokens: TokenizedTitle) => number {
  const own = keywords.filter(keyword => !contextKeywords.includes(keyword)).map(prepareKeyword);
  const context = contextKeywords.map(prepareKeyword);
  const ignored = ignorePhrases
    .map(phrase => tokenizeForMatch(phrase).ordered)
    .filter(parts => parts.length > 0);
  return (tokens) => {
    const effective = withoutTokenizedPhrases(tokens, ignored);
    const count = countPreparedMatches(effective, own);
    return count && count + countPreparedMatches(effective, context);
  };
}
