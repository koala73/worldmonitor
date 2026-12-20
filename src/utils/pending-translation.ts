/**
 * Marks for labels drawn before their English text loads.
 *
 * The entry chunk ships only `en.shell.json`, so `t(key, values)` on any other
 * key returns the bare key and its values are lost. While the full text loads,
 * `t()` appends an invisible mark that points at those values, and the raw-key
 * healer uses it to write each label with its own ones.
 *
 * The mark must survive trimming, whitespace collapsing, case changes and HTML
 * escaping, so it uses only zero-width characters that `\s` does not match.
 */
const EDGE = '\u2060';
const ZERO = '\u200B';
const ONE = '\u200C';

export const PENDING_MARK_SOURCE = `${EDGE}[${ZERO}${ONE}]+${EDGE}`;

export type TranslationValues = Record<string, unknown>;

const NON_VALUE_OPTIONS = new Set(['lng', 'returnObjects']);

const pendingValues: TranslationValues[] = [];
// Labels are redrawn with the same values on every refresh; store each set once.
const markByValues = new Map<string, string>();

export function markPendingTranslation(key: string, options: TranslationValues): string {
  if (!Object.keys(options).some((name) => !NON_VALUE_OPTIONS.has(name))) return key;
  const identity = JSON.stringify(options);
  let mark = markByValues.get(identity);
  if (!mark) {
    const id = pendingValues.push({ ...options }) - 1;
    mark = EDGE + id.toString(2).replace(/0/g, ZERO).replace(/1/g, ONE) + EDGE;
    markByValues.set(identity, mark);
  }
  return key + mark;
}

export function pendingTranslationValues(mark: string): TranslationValues | undefined {
  const bits = Array.from(mark.slice(1, -1), (digit) => (digit === ONE ? '1' : '0')).join('');
  return pendingValues[Number.parseInt(bits, 2)];
}
