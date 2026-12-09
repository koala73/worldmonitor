/**
 * Country names in a chat-analyst question that is not in English (#12012).
 *
 * `resolveGeoScope` knew English names only, so "Quelle est la situation au
 * Liban ?" and "ما هو الوضع في لبنان اليوم؟" named no place: the answer got no
 * Lebanon headlines and said there was no information on Lebanon. This module
 * finds a country written in any of the dashboard's languages, using the CLDR
 * names in `shared/country-names-localized.json` and the Arabic spelling
 * variants in `shared/country-names-ar.json`.
 *
 * Exact names only. A name inflected by its language's grammar (Russian
 * "в Ливане", Greek "στον Λίβανο", Hungarian "Libanonban") is not resolved.
 * Two attached forms are: an Arabic one-letter prefix ("بلبنان", "ولبنان")
 * and a Korean particle ("레바논의").
 *
 * A wrong country costs more than a missed one here, because the scope also
 * selects risk scores, forecasts and the energy blocks. So a name in Latin
 * script must be spelled as its language spells it, accents included
 * ("Suède", never "suede"), needs four letters when it has no accent ("Anh",
 * Vietnamese for the UK, is left alone), and is skipped when English uses the
 * same word for something else (`ENGLISH_WORD_NAMES`).
 */
import LOCALIZED_NAMES from '../../../../shared/country-names-localized.json';
import { resolveArabicCountryName } from '../../../../shared/country-code-resolve-arabic';
import { resolveCountryCode } from '../../../../shared/country-code-resolve';
import { countryMentionTerms } from '../../../../shared/country-mention.js';

/**
 * Localized names that are English words, given names or other places:
 * "Island" (Iceland in German, Czech and Croatian), "Grenade" (Grenada in
 * French), "Indie" (India in Czech and Polish), "Columbia" (Colombia in
 * Romanian), "Norfolk" (Norfolk Island in Dutch). Found by intersecting the
 * unaccented single-word names with an English dictionary, then by review.
 */
const ENGLISH_WORD_NAMES = new Set([
  'island', 'grenade', 'granada', 'indie', 'columbia', 'norfolk', 'reunion', 'chili',
  'maurice', 'dominique', 'salvador', 'argentine',
]);

const MAX_PHRASE_TOKENS = 6;
const MIN_PLAIN_LATIN_LETTERS = 4;
const MIN_PLAIN_LATIN_PHRASE_LETTERS = 5;

const WORD_RE = /[\p{L}\p{M}\p{N}]+/gu;
const NON_ASCII_LETTER_RE = /[^\p{ASCII}]/u;
const ARABIC_RE = /\p{Script=Arabic}/u;
const HANGUL_RE = /\p{Script=Hangul}/u;
/** Scripts written without spaces between words. */
const UNSPACED_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;
/** Katakana, with the long-vowel mark that katakana words use. */
const KATAKANA_CHAR_RE = /[\p{Script=Katakana}\u30FC]/u;
/**
 * Longer words that contain a country's name and mean another place, or no
 * country (#12041 review). The scan takes the longest name at each position,
 * so these are checked first: 马里乌波尔 is Mariupol, not Mali, and
 * インド太平洋 is the Indo-Pacific, not India.
 */
const UNSPACED_COMPOUNDS = new Map<string, string | null>([
  ['马里乌波尔', 'UA'], ['マリウポリ', 'UA'],
  ['约旦河西岸', 'PS'], ['ヨルダン川西岸', 'PS'],
  ['印度太平洋', null], ['インド太平洋', null],
]);
const MAX_COMPOUND_LENGTH = Math.max(...[...UNSPACED_COMPOUNDS.keys()].map((key) => key.length));
/**
 * Arabic words spelled like a country's name: المالي and المالية are
 * "financial", not Mali. The bare مالي stays Mali.
 */
const ARABIC_NOT_NAMES = new Set(['المالي', 'المالية', 'مالية']);
/** One-letter Arabic prefixes that attach to a name: and, in, to, so, like. */
const ARABIC_PREFIXES = new Set(['و', 'ب', 'ل', 'ف', 'ك']);
/**
 * The Korean particles that attach to a country name: topic, subject, object,
 * possessive, place, direction, "and", "also", "only".
 */
const HANGUL_PARTICLES = [
  '은', '는', '이', '가', '을', '를', '의', '에', '와', '과', '도', '로', '만',
  '에서', '으로', '에게', '까지', '부터', '에는', '에도', '과의', '와의', '이나', '보다', '처럼',
];
/** Nouns built on a country name that still mean the country: its forces, its side, its people, its goods. */
const HANGUL_COUNTRY_NOUNS = ['군', '측', '인', '산'];
/** An ending above is one or two syllables. */
const MAX_HANGUL_ENDING = 2;
/**
 * What may follow a Korean country name. A closed list, because other endings
 * make another word: "프랑스어" is the French language and "프랑스어로" is "in
 * French", not France.
 */
const HANGUL_ENDINGS = new Set([
  ...HANGUL_PARTICLES,
  ...HANGUL_COUNTRY_NOUNS,
  ...HANGUL_COUNTRY_NOUNS.flatMap((noun) => HANGUL_PARTICLES.filter((p) => p.length === 1).map((p) => noun + p)),
]);

function nameKey(name: string): string {
  return (name.normalize('NFC').toLowerCase().match(WORD_RE) ?? []).join(' ');
}

interface NameIndex {
  /** Names in scripts that separate words, keyed by `nameKey`. */
  spaced: Map<string, string>;
  /** Names in scripts written without spaces, for a substring scan. */
  unspaced: Map<string, string>;
  maxUnspacedLength: number;
}

let nameIndex: NameIndex | null = null;

function isUsableLatinName(key: string, englishDemonyms: ReadonlySet<string>): boolean {
  if (NON_ASCII_LETTER_RE.test(key)) return true;
  // A name English shares ("Iran", "Canada") stays with the English resolver,
  // and an English demonym ("Israeli" and "Somali" are Swahili country names)
  // names no place there, so a question in English resolves as it did before.
  if (ENGLISH_WORD_NAMES.has(key) || englishDemonyms.has(key) || resolveCountryCode(key) !== null) return false;
  const words = key.split(' ');
  if (words.length === 1) return key.length >= MIN_PLAIN_LATIN_LETTERS;
  // "R U" (French for the UK) and "S U A" (Romanian for the US) are initials.
  return words.some((word) => word.length >= 3) && key.replace(/ /g, '').length >= MIN_PLAIN_LATIN_PHRASE_LETTERS;
}

function buildIndex(): NameIndex {
  const spaced = new Map<string, string | null>();
  const unspaced = new Map<string, string | null>();
  const add = (map: Map<string, string | null>, key: string, code: string) => {
    const previous = map.get(key);
    // A name two countries share resolves to neither.
    map.set(key, previous === undefined || previous === code ? code : null);
  };
  const locales = LOCALIZED_NAMES.locales as Record<string, Record<string, string[]>>;
  const englishDemonyms = new Set(
    Object.keys(locales.en ?? {}).flatMap((code) => countryMentionTerms(code).demonyms.map((demonym) => demonym.toLowerCase())),
  );
  for (const [locale, names] of Object.entries(locales)) {
    // English is the existing resolver's job, with its own exclusions.
    if (locale === 'en') continue;
    for (const [code, aliases] of Object.entries(names)) {
      if (!/^[A-Z]{2}$/.test(code)) continue;
      // CLDR adds a qualifier some names are rarely written with: "ミャンマー
      // (ビルマ)", "Myanmar (Birmanie)". The name before it is indexed too; a
      // qualifier that told two countries apart ("Конго (Киншаса)") leaves a
      // shared name, which resolves to neither.
      const forms = aliases.flatMap((alias) => {
        const bare = alias.replace(/\s*[(（][^)）]*[)）]\s*$/u, '');
        return bare && bare !== alias ? [alias, bare] : [alias];
      });
      for (const alias of forms) {
        const key = nameKey(alias);
        if (!key) continue;
        if (UNSPACED_RE.test(key)) {
          if (key.length >= 2) add(unspaced, key.replace(/ /g, ''), code);
        } else if (/\p{Script=Latin}/u.test(key) ? isUsableLatinName(key, englishDemonyms) : key.length >= 2) {
          add(spaced, key, code);
        }
      }
    }
  }
  const resolved = <K>(map: Map<K, string | null>) =>
    new Map([...map].filter((entry): entry is [K, string] => entry[1] !== null));
  const unspacedResolved = resolved(unspaced);
  return {
    spaced: resolved(spaced),
    unspaced: unspacedResolved,
    maxUnspacedLength: Math.max(0, ...[...unspacedResolved.keys()].map((key) => key.length)),
  };
}

function resolveArabicPhrase(phrase: string, singleWord: boolean): string | null {
  if (singleWord && (ARABIC_NOT_NAMES.has(phrase) || (ARABIC_PREFIXES.has(phrase[0]!) && ARABIC_NOT_NAMES.has(phrase.slice(1))))) {
    return null;
  }
  const direct = resolveArabicCountryName(phrase);
  if (direct || !singleWord || phrase.length < 4 || !ARABIC_PREFIXES.has(phrase[0]!)) return direct;
  return resolveArabicCountryName(phrase.slice(1));
}

/** Whether `text` is one or more country names written together, as in ロシアウクライナ. */
function tilesIntoNames(text: string, index: NameIndex): boolean {
  const reachable = new Array<boolean>(text.length + 1).fill(false);
  reachable[0] = true;
  for (let from = 0; from < text.length; from += 1) {
    if (!reachable[from]) continue;
    for (let to = from + 2; to <= Math.min(text.length, from + index.maxUnspacedLength); to += 1) {
      if (index.unspaced.has(text.slice(from, to))) reachable[to] = true;
    }
  }
  return reachable[text.length]!;
}

/**
 * The end of the katakana run starting at `at` when that run is a longer
 * word than a name, or null. Japanese writes a foreign word in one katakana
 * run, so タイ inside タイムライン ("timeline") is not Thailand.
 */
function foreignKatakanaWordEnd(word: string, at: number, index: NameIndex): number | null {
  if (at > 0 && KATAKANA_CHAR_RE.test(word[at - 1]!)) return null;
  let end = at;
  while (end < word.length && KATAKANA_CHAR_RE.test(word[end]!)) end += 1;
  if (end === at) return null;
  return tilesIntoNames(word.slice(at, end), index) ? null : end;
}

function resolveHangulWord(word: string, index: NameIndex): string | null {
  for (let cut = 1; cut <= MAX_HANGUL_ENDING && word.length - cut >= 2; cut += 1) {
    if (!HANGUL_ENDINGS.has(word.slice(-cut))) continue;
    const code = index.spaced.get(word.slice(0, -cut));
    if (code) return code;
  }
  return null;
}

export interface LocalizedCountries {
  /** ISO 3166-1 alpha-2 codes, in the order the question names them. */
  codes: string[];
  /** The question with each localized name replaced by a space. */
  text: string;
  /** Where the first localized name starts in the NFC-normalized question, or -1. */
  firstStart: number;
}

/**
 * The countries a question names in a language other than English, and the
 * question without those names. A question in English comes back unchanged
 * with no codes.
 */
export function extractLocalizedCountries(query: string): LocalizedCountries {
  const text = query.normalize('NFC');
  const words = [...text.matchAll(WORD_RE)].map((match) => ({
    word: match[0].toLowerCase(),
    start: match.index,
    end: match.index + match[0].length,
  }));
  if (words.length === 0) return { codes: [], text: query, firstStart: -1 };
  nameIndex ??= buildIndex();
  const index = nameIndex;

  const codes: string[] = [];
  const cuts: Array<[number, number]> = [];
  const found = (code: string, start: number, end: number) => {
    if (!codes.includes(code)) codes.push(code);
    cuts.push([start, end]);
  };

  for (let i = 0; i < words.length;) {
    let consumed = 0;
    for (let n = Math.min(MAX_PHRASE_TOKENS, words.length - i); n >= 1 && consumed === 0; n -= 1) {
      const phrase = words.slice(i, i + n).map((w) => w.word).join(' ');
      const code = index.spaced.get(phrase)
        ?? (ARABIC_RE.test(phrase) ? resolveArabicPhrase(phrase, n === 1) : null)
        ?? (n === 1 && HANGUL_RE.test(phrase) ? resolveHangulWord(phrase, index) : null);
      if (code) {
        found(code, words[i]!.start, words[i + n - 1]!.end);
        consumed = n;
      }
    }
    if (consumed === 0) {
      const { word, start } = words[i]!;
      if (UNSPACED_RE.test(word)) {
        // No spaces to split on: take the longest name at each position.
        for (let at = 0; at < word.length;) {
          let compound = Math.min(MAX_COMPOUND_LENGTH, word.length - at);
          while (compound >= 2 && !UNSPACED_COMPOUNDS.has(word.slice(at, at + compound))) compound -= 1;
          if (compound >= 2) {
            const code = UNSPACED_COMPOUNDS.get(word.slice(at, at + compound));
            if (code) found(code, start + at, start + at + compound);
            at += compound;
            continue;
          }
          const foreignEnd = foreignKatakanaWordEnd(word, at, index);
          if (foreignEnd !== null) {
            at = foreignEnd;
            continue;
          }
          let length = Math.min(index.maxUnspacedLength, word.length - at);
          while (length >= 2 && !index.unspaced.has(word.slice(at, at + length))) length -= 1;
          if (length >= 2) {
            found(index.unspaced.get(word.slice(at, at + length))!, start + at, start + at + length);
            at += length;
          } else {
            at += 1;
          }
        }
      }
      consumed = 1;
    }
    i += consumed;
  }

  if (cuts.length === 0) return { codes, text: query, firstStart: -1 };
  let out = '';
  let from = 0;
  for (const [start, end] of cuts) {
    out += `${text.slice(from, start)} `;
    from = end;
  }
  return { codes, text: out + text.slice(from), firstStart: cuts[0]![0] };
}
