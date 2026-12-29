/**
 * Days of headline history kept per digest language, decided by the owner on
 * 2026-11-17 from how many real sessions read each feed language.
 *
 * Measured in Umami, real browser sessions 2026-10-18 to 2026-11-16, browser
 * language mapped to the feed language (unsupported languages count as en):
 * en 66.6%; fr 6.5, de 4.1, zh 3.7, es 3.5, it 3.0, tr 2.1, pt 1.8, ar 1.8,
 * ja 1.65, ru 1.2, pl 0.9, ko 0.7, nl 0.6, vi 0.37, cs 0.33, sv 0.31,
 * th 0.31 (each at least about 1,000 session-days in the 30 days); then uk
 * 0.13, hu 0.12, el 0.12, ro 0.12, fa 0.07, hr 0.04, bg 0.04, hi 0.01, sw
 * 0.00 (each under about 15 session-days a day). Revisit with a fresh
 * measurement before moving a language between tiers.
 */
const HEADLINE_HISTORY_ENGLISH_DAYS = 7;
const HEADLINE_HISTORY_STANDARD_DAYS = 3;
const HEADLINE_HISTORY_RARE_DAYS = 1;
export const HEADLINE_HISTORY_THREE_DAY_LANGUAGES: ReadonlySet<string> = new Set([
  'fr', 'de', 'zh', 'es', 'it', 'tr', 'pt', 'ar', 'ja', 'ru', 'pl', 'ko', 'nl', 'vi', 'cs', 'sv', 'th',
]);
/**
 * The interface languages that keep one day: uk, hu, el, ro, fa, hr, bg, hi,
 * sw. Listed for the record only. Any code in neither list keeps one day too,
 * including feed languages with no interface and codes added later, so a new
 * cell name cannot grow storage until someone puts it in a list.
 */
export const HEADLINE_HISTORY_ONE_DAY_LANGUAGES: ReadonlySet<string> = new Set([
  'uk', 'hu', 'el', 'ro', 'fa', 'hr', 'bg', 'hi', 'sw',
]);

/**
 * Days of history kept for a digest language. The base code decides, so
 * zh-TW follows zh. Editions do not change it.
 */
export function headlineHistoryRetentionDays(lang: string): number {
  const base = (typeof lang === 'string' ? lang : '').toLowerCase().split(/[-_]/)[0] ?? '';
  if (base === 'en') return HEADLINE_HISTORY_ENGLISH_DAYS;
  if (HEADLINE_HISTORY_THREE_DAY_LANGUAGES.has(base)) return HEADLINE_HISTORY_STANDARD_DAYS;
  return HEADLINE_HISTORY_RARE_DAYS;
}

/** The window a route asks for, cut to what the language keeps. */
export function headlineHistoryWindowHours(requestedHours: number, lang: string): number {
  return Math.min(requestedHours, headlineHistoryRetentionDays(lang) * 24);
}
