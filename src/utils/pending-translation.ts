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

// The download can keep failing while panels redraw a running clock, so only the
// newest sets of values are kept.
const MAX_PENDING = 1000;

const valuesByMark = new Map<string, TranslationValues>();
// Labels are redrawn with the same values on every refresh; store each set once.
const markByValues = new Map<string, string>();
// Never reused, so the mark of a dropped set cannot name other values.
let nextId = 0;

export function markPendingTranslation(key: string, options: TranslationValues): string {
  if (!Object.keys(options).some((name) => !NON_VALUE_OPTIONS.has(name))) return key;
  const identity = JSON.stringify(options);
  let mark = markByValues.get(identity);
  if (!mark) {
    mark = EDGE + (nextId++).toString(2).replace(/0/g, ZERO).replace(/1/g, ONE) + EDGE;
    markByValues.set(identity, mark);
    valuesByMark.set(mark, { ...options });
    if (markByValues.size > MAX_PENDING) {
      const [oldestIdentity, oldestMark] = markByValues.entries().next().value!;
      markByValues.delete(oldestIdentity);
      valuesByMark.delete(oldestMark);
    }
  }
  return key + mark;
}

export function pendingTranslationValues(mark: string): TranslationValues | undefined {
  return valuesByMark.get(mark);
}

export function releasePendingTranslations(): void {
  markByValues.clear();
  valuesByMark.clear();
}
