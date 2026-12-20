/**
 * The country-headline matcher the country panel uses.
 *
 * Extracted from `CountryIntelManager` (src/app/country-intel.ts) in #7526 so
 * the country-coverage RPC decides "is this headline about this country?" the
 * same way the panel does. `server/` may not import `src/app/`
 * (scripts/lint-boundaries.mjs), so the rules live here and both surfaces
 * import them. `CountryIntelManager` keeps its static methods as thin
 * delegates, so no UI call site changed.
 *
 * DELIBERATELY NOT `shared/country-mention.js`. That module is the one matcher
 * for grounding a country BRIEF on the news digest: it covers all ~194
 * countries via ICU display names, demonyms and exclusions, and answers a plain
 * "is this country mentioned?". This module answers a different question — "is
 * this headline PRIMARILY about this country?" — using a curated alias list for
 * the ~23 countries the panel tracks plus a first-mention precedence rule that
 * hands "Israel strikes Iran" to Israel, not Iran. Redesigning the panel's
 * matching is an explicit non-goal of #7526, so the two coexist on purpose.
 * Before adding a third, extend one of these.
 *
 * Every other country takes its names, demonyms and exclusions from that
 * module. Its display name alone is not enough: ICU says "Congo - Kinshasa"
 * and "Myanmar (Burma)", which no headline does, so those briefs reported no
 * coverage.
 */
import { countryMentionTerms, mentionsCountry } from './country-mention.js';
import type { CountryMentionTerms } from './country-mention.js';

/**
 * Curated aliases per country: names, demonyms, capitals and the proper nouns
 * that stand in for the state in a headline. A country absent from this map
 * falls back to `country-mention.js` (see `getCountrySearchTerms`).
 */
export const COUNTRY_ALIASES: Record<string, string[]> = {
  IL: ['israel', 'israeli', 'gaza', 'hamas', 'hezbollah', 'netanyahu', 'idf', 'west bank', 'tel aviv', 'jerusalem'],
  IR: ['iran', 'iranian', 'tehran', 'persian', 'irgc', 'khamenei'],
  RU: ['russia', 'russian', 'moscow', 'kremlin', 'putin', 'ukraine war'],
  UA: ['ukraine', 'ukrainian', 'kyiv', 'zelensky', 'zelenskyy'],
  CN: ['china', 'chinese', 'beijing', 'taiwan strait', 'south china sea', 'xi jinping'],
  TW: ['taiwan', 'taiwanese', 'taipei'],
  KP: ['north korea', 'pyongyang', 'kim jong'],
  KR: ['south korea', 'seoul'],
  SA: ['saudi', 'riyadh', 'mbs'],
  SY: ['syria', 'syrian', 'damascus', 'assad'],
  YE: ['yemen', 'houthi', 'sanaa'],
  IQ: ['iraq', 'iraqi', 'baghdad'],
  AF: ['afghanistan', 'afghan', 'kabul', 'taliban'],
  PK: ['pakistan', 'pakistani', 'islamabad'],
  IN: ['india', 'indian', 'new delhi', 'modi'],
  EG: ['egypt', 'egyptian', 'cairo', 'suez'],
  LB: ['lebanon', 'lebanese', 'beirut'],
  TR: ['turkey', 'turkish', 'ankara', 'erdogan', 'türkiye'],
  US: ['united states', 'US', 'u.s.', 'u.s', 'american', 'washington', 'pentagon', 'white house'],
  GB: ['united kingdom', 'british', 'london', 'uk '],
  FR: ['france', 'french', 'paris'],
  BR: ['brazil', 'brazilian', 'brasilia', 'lula', 'bolsonaro'],
  AE: ['united arab emirates', 'uae', 'emirati', 'dubai', 'abu dhabi'],
};

const otherCountryTermsCache = new Map<string, string[]>();

/**
 * Names `country-mention.js` accepts that are mostly other people and places in
 * news: Tom Holland, Holland (Michigan), Trinidad (Colorado). Measured on a
 * week of Google News titles per country.
 */
const LOOSE_HEADLINE_NAMES = new Set(['holland', 'trinidad']);
const uncuratedTermsCache = new Map<string, CountryMentionTerms | null>();

/** Mention terms for a country without curated aliases, or null when it has none. */
function uncuratedTerms(code: string): CountryMentionTerms | null {
  const normalizedCode = code.toUpperCase();
  if (COUNTRY_ALIASES[normalizedCode]) return null;
  let terms = uncuratedTermsCache.get(normalizedCode);
  if (terms === undefined) {
    const all = countryMentionTerms(normalizedCode);
    const names = all.names.filter((name) => !LOOSE_HEADLINE_NAMES.has(name));
    terms = names.length > 0 ? { ...all, names } : null;
    uncuratedTermsCache.set(normalizedCode, terms);
  }
  return terms;
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Index of the first whole-word occurrence of `term` in `text`, or -1.
 *
 * Plain two/three-letter country acronyms are case-sensitive so US does not
 * match the pronoun "us". Dotted forms such as U.S. are unambiguous and remain
 * case-insensitive with every full-name and demonym alias. `matchCase` makes
 * any term case-sensitive.
 */
export function countryTermIndex(text: string, term: string, matchCase = false): number {
  const trimmedTerm = term.trim();
  if (!trimmedTerm) return -1;
  const caseSensitive = matchCase || /^[A-Z]{2,3}$/.test(trimmedTerm);
  // "İ" is the one letter that lowercases to two characters, which would shift
  // every index after it.
  const lower = (value: string) => value.replace(/\u0130/g, 'i').toLowerCase();
  const matchText = caseSensitive ? text : lower(text);
  const matchTerm = caseSensitive ? trimmedTerm : lower(trimmedTerm);
  const match = new RegExp(`(^|[^A-Za-z0-9])${escapeRegExp(matchTerm)}(?=$|[^A-Za-z0-9])`).exec(matchText);
  return match ? match.index + (match[1] ?? '').length : -1;
}

/** Earliest index at which any of `terms` appears in `text`, or `Infinity`. */
export function firstMentionPosition(text: string, terms: readonly string[], matchCase = false): number {
  let earliest = Infinity;
  for (const term of terms) {
    const idx = countryTermIndex(text, term, matchCase);
    if (idx !== -1 && idx < earliest) earliest = idx;
  }
  return earliest;
}

/** Lowercases and drops accents, one character for one character, so offsets still point into `title`. */
function foldTitle(title: string): string {
  return Array.from({ length: title.length }, (_, i) => title.charAt(i).normalize('NFKD').charAt(0).toLowerCase()).join('');
}

/** Replaces part of `title` with spaces, keeping its length. */
function blank(title: string, start: number, end: number): string {
  return title.slice(0, start) + ' '.repeat(end - start) + title.slice(end);
}

/**
 * Blanks the phrases `mentionsCountry` ignores ("South Sudan" for Sudan),
 * keeping the length. As there, `exclusions` match as a prefix ("South
 * Sudanese") and `wordExclusions` only as whole words, and `gap` is what may
 * stand between two words: names are compared without most punctuation,
 * demonyms with it ("in the South, Sudanese officials say").
 */
function blankExclusions(title: string, terms: CountryMentionTerms, gap: string): string {
  const pattern = (phrase: string) => phrase.split(' ').map(escapeRegExp).join(gap);
  const sources = [
    ...terms.exclusions.map(pattern),
    ...(terms.wordExclusions ?? []).map((phrase) => `(?:^|[^a-z0-9])${pattern(phrase)}(?=$|[^a-z0-9])`),
  ];
  let out = title;
  for (const source of sources) {
    for (const match of foldTitle(out).matchAll(new RegExp(source, 'g'))) {
      out = blank(out, match.index, match.index + match[0].length);
    }
  }
  return out;
}

/**
 * Earliest position of any of `names` (as `normalizeMentionText` writes them) in
 * `title`, ignoring accents and punctuation.
 */
function firstNamePosition(title: string, names: readonly string[]): number {
  const folded = foldTitle(title);
  let earliest = Infinity;
  for (const name of names) {
    // "&" needs no spaces around it: "Trinidad&Tobago".
    const pattern = name.split(' and ')
      .map((part) => part.split(' ').map(escapeRegExp).join('[^a-z0-9]+'))
      .join('(?:[^a-z0-9]+and[^a-z0-9]+|[^a-z0-9]*&[^a-z0-9]*)');
    const match = new RegExp(`(^|[^a-z0-9])${pattern}(?=$|[^a-z0-9])`).exec(folded);
    if (match) earliest = Math.min(earliest, match.index + (match[1] ?? '').length);
  }
  return earliest;
}

/**
 * Earliest position of a weak name ("Jordan", "Chad") that `mentionsCountry`
 * accepts as the country. Each occurrence is judged with the others blanked,
 * so "Michael Jordan" does not stand in for a later "Jordan".
 */
function firstWeakNamePosition(title: string, terms: CountryMentionTerms): number {
  const weakOnly = { ...terms, names: terms.weakNames ?? [], demonyms: [] };
  const occurrences = weakOnly.names
    .flatMap((name) => [...foldTitle(title).matchAll(new RegExp(`(^|[^a-z0-9])${escapeRegExp(name)}(?=$|[^a-z0-9])`, 'g'))]
      .map((match) => ({ start: match.index + (match[1] ?? '').length, end: match.index + match[0].length })))
    .sort((a, b) => a.start - b.start);
  const accepted = occurrences.find((kept) => {
    let alone = title;
    for (const other of occurrences) {
      if (other !== kept) alone = blank(alone, other.start, other.end);
    }
    return mentionsCountry(alone, weakOnly);
  });
  return accepted?.start ?? Infinity;
}

/** Every alias belonging to a country other than `code`. Memoized per code. */
export function getOtherCountryTerms(code: string): string[] {
  const normalizedCode = code.toUpperCase();
  const cached = otherCountryTermsCache.get(normalizedCode);
  if (cached) return cached;

  const dedup = new Set<string>();
  Object.entries(COUNTRY_ALIASES).forEach(([countryCode, aliases]) => {
    if (countryCode === normalizedCode) return;
    aliases.forEach((alias) => {
      const trimmed = alias.trim();
      if (trimmed.length > 0) dedup.add(trimmed);
    });
  });

  const terms = [...dedup];
  otherCountryTermsCache.set(normalizedCode, terms);
  return terms;
}

/**
 * Terms that stand for this country in a headline: the curated aliases when the
 * country has them, otherwise its display name, common names and demonyms.
 * Returns `[]` when the caller could only supply the ISO code as the name — a
 * bare code is too collision-prone to search on.
 */
export function getCountrySearchTerms(country: string, code: string): string[] {
  const aliases = COUNTRY_ALIASES[code.toUpperCase()];
  if (aliases) return aliases;
  if (/^[A-Z]{2}$/i.test(country.trim())) return [];
  const terms = uncuratedTerms(code);
  return terms ? [country, ...terms.names, ...terms.demonyms] : [country];
}

/**
 * Names to search news for. One name keeps its display form, so a country whose
 * display name is already how news writes it keeps the same query.
 */
export function getCountryHeadlineNames(country: string, code: string): string[] {
  const names = uncuratedTerms(code)?.names ?? [];
  return names.length > 1 ? names : [country];
}

/** Country-disambiguating terms for news headline queries when the country name is also a person's name. */
export function getCountryHeadlineContextTerms(code: string): string[] {
  return uncuratedTerms(code)?.headlineContext ?? [];
}

/** True when `title` names this country at all, whichever country leads. */
export function isCountryMentioned(title: string, country: string, code: string): boolean {
  const terms = uncuratedTerms(code);
  return terms
    ? mentionsCountry(title, terms)
    : firstMentionPosition(title, getCountrySearchTerms(country, code)) !== Infinity;
}

/**
 * True when `title` is primarily about this country: the country is mentioned,
 * and no OTHER tracked country is mentioned earlier. "Israel strikes Iran"
 * belongs to Israel; "Iran retaliates against Israel" belongs to Iran.
 */
export function isCountryHeadline(title: string, country: string, code: string): boolean {
  if (!isCountryMentioned(title, country, code)) return false;
  // Composed accents, so folding a title keeps its length.
  const text = title.normalize('NFC');
  const otherPos = firstMentionPosition(text, getOtherCountryTerms(code));
  const terms = uncuratedTerms(code);
  let ourPos: number;
  if (terms) {
    const nameText = blankExclusions(text, terms, "[\\s'‘’`.(),/-]+");
    ourPos = Math.min(
      firstNamePosition(nameText, terms.names.filter((name) => !terms.weakNames?.includes(name))),
      firstWeakNamePosition(nameText, terms),
      // As in `mentionsCountry`: "Polish" is a country, "polish" is a verb.
      firstMentionPosition(blankExclusions(text, terms, '[\\s-]+'), terms.demonyms, true),
    );
  } else {
    ourPos = firstMentionPosition(text, getCountrySearchTerms(country, code));
  }
  return ourPos !== Infinity && (otherPos === Infinity || ourPos <= otherPos);
}
