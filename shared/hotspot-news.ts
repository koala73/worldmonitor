import { matchPreparedKeyword, prepareKeyword, type TokenizedTitle } from './keyword-match';

export interface HotspotKeywords {
  keywords?: string[];
  contextKeywords?: string[];
}

/**
 * Returns a function that counts the hotspot keywords in a headline. The count
 * is 0 unless one of them belongs to the hotspot, so "US airstrikes on Cuba"
 * does not raise the Pakistan-Afghanistan border. Build it once per hotspot,
 * because every headline is matched against every hotspot.
 */
export function hotspotKeywordCounter({ keywords = [], contextKeywords = [] }: HotspotKeywords): (tokens: TokenizedTitle) => number {
  const own = keywords.filter(keyword => !contextKeywords.includes(keyword)).map(prepareKeyword);
  const context = contextKeywords.map(prepareKeyword);
  return (tokens) => {
    const count = own.filter(keyword => matchPreparedKeyword(tokens, keyword)).length;
    return count && count + context.filter(keyword => matchPreparedKeyword(tokens, keyword)).length;
  };
}
