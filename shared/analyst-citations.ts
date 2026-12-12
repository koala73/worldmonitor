/**
 * WM Analyst article citations (#11958), shared by the server that builds the
 * numbered "Matched News Articles" block and the panel that turns the model's
 * `[n]` markers into links.
 *
 * The model only ever writes numbers. Every href comes from the server-sent
 * list, which carries the digest item's own link after revocation filtering.
 * Both sides validate that link, so a list that reaches the client through a
 * proxy or an old cache is checked again before it becomes an anchor.
 */

import { headlineStems, sharedStems, stripSourceSuffix } from './headline-words';
import { scanFencedCode } from './markdown-code';

export interface AnalystCitation {
  /** The number the article carries in the prompt, `[n]`. */
  n: number;
  title: string;
  url: string;
  /** Publisher name as the digest reports it. */
  source?: string;
  /** Epoch milliseconds. */
  publishedAt?: number;
}

// 8 matched articles + 12 World Brief Top Events + 5 Live Headlines.
export const MAX_ANALYST_CITATIONS = 25;
const MAX_CITATION_NUMBER = 99;
const MAX_URL_LENGTH = 2048;
const MAX_TITLE_LENGTH = 300;
const MAX_SOURCE_LENGTH = 80;

/**
 * `[3]`: one number of one or two digits. Two articles are cited as `[1][3]`,
 * so a bracketed list such as `[80, 90]` is a figure, never a marker. Global,
 * so callers must reset `lastIndex` or use `String.replace` / `matchAll`.
 */
export const CITATION_MARKER_RE = /\[(\d{1,2})\]/g;

/**
 * Characters that render as nothing: zero-width spaces and joiners, direction
 * marks (including the Arabic letter mark), bidi embeddings, overrides and
 * isolates, the Mongolian vowel separator, the combining grapheme joiner,
 * variation selectors, Hangul fillers, and the BOM.
 */
const FORMAT_CONTROLS = '\\u034f\\u061c\\u115f\\u1160\\u180e\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u2069\\u3164\\ufe00-\\ufe0f\\uffa0\\ufeff';
const FORMAT_CONTROLS_RE = new RegExp(`[${FORMAT_CONTROLS}]`, 'g');

/**
 * Text that renders as `[n]`, or that a model would read as one: plain or
 * escaped brackets (`\[1\]`), bracket entities (`&#91;1&#93;`), fullwidth
 * and lenticular brackets, fullwidth digits, and padding that renders as
 * nothing or as a space (spaces, invisible characters, emphasis marks, and
 * inline HTML tags or comments). A `<` padding item must open a real tag, so
 * `[<10, >5]` stays. Each padding run is bounded, so a scan stays linear.
 *
 * This is the set a model writes in practice, not every composition HTML
 * allows: a digit spelled as an entity (`[&#49;]`) or split by a tag
 * (`[1</u>2]`) is not covered. Missing one only leaves an old number in the
 * history the model reads; links always come from the current list.
 */
const LOOSE_PAD = `(?:[\\s~*_${FORMAT_CONTROLS}]|<(?:[A-Za-z/][^<>]{0,200}|!--[^<>]{0,200}--)>){0,16}`;
const LOOSE_OPEN = String.raw`(?:\\?\[|\uff3b|\u3010|&#0*91;|&#[xX]0*5[bB];|&lbrack;|&lsqb;)`;
const LOOSE_CLOSE = String.raw`(?:\\?\]|\uff3d|\u3011|&#0*93;|&#[xX]0*5[dD];|&rbrack;|&rsqb;)`;
const LOOSE_DIGITS = '[0-9\\uff10-\\uff19]{1,2}';
/** Group 1 holds the marker's digits; padding and brackets never hold a digit. */
const LOOSE_MARKER_RE = new RegExp(`${LOOSE_OPEN}${LOOSE_PAD}(${LOOSE_DIGITS})${LOOSE_PAD}${LOOSE_CLOSE}`, 'g');

/** A loose marker's digit group in ASCII digits. */
function markerNumber(digits: string): string {
  return Array.from(digits, (ch) => {
    const code = ch.charCodeAt(0);
    return code >= 0xff10 && code <= 0xff19 ? String(code - 0xff10) : ch;
  }).join('');
}

/** Longest tail after `[` that can still become a marker: two digits. */
const MAX_PARTIAL_MARKER_TAIL = 2;
const PARTIAL_MARKER_TAIL_RE = /^\d{0,2}$/;

/** The http(s) URL to link to, re-serialised, or null when it must not become an href. */
export function safeCitationUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw || raw.length > MAX_URL_LENGTH) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (!parsed.hostname || parsed.username || parsed.password) return null;
  // The limit applies to what is sent and linked: percent-encoding can grow a
  // URL, and the client re-checks the serialized form with this same function.
  if (parsed.href.length > MAX_URL_LENGTH) return null;
  return parsed.href;
}

function cleanText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  // Control characters (C0 and DEL) and bidi embedding, override and isolate
  // controls become spaces, then whitespace runs collapse. A bidi override
  // would let a hostile title display reversed in the Sources list.
  return Array.from(value, (ch) => {
    const code = ch.charCodeAt(0);
    const bidi = (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
    return code < 32 || code === 127 || bidi ? ' ' : ch;
  }).join('').replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * Validate a citation list from an untrusted source (the SSE `meta` event).
 * Anything that is not an array yields an empty list; a bad entry is dropped,
 * never repaired into a link.
 */
export function parseCitations(raw: unknown): AnalystCitation[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<number>();
  const out: AnalystCitation[] = [];
  for (const entry of raw.slice(0, MAX_ANALYST_CITATIONS)) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    const n = e.n;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > MAX_CITATION_NUMBER || seen.has(n)) continue;
    const url = safeCitationUrl(e.url);
    const title = cleanText(e.title, MAX_TITLE_LENGTH);
    if (!url || !title) continue;
    const citation: AnalystCitation = { n, title, url };
    const source = cleanText(e.source, MAX_SOURCE_LENGTH);
    if (source) citation.source = source;
    if (typeof e.publishedAt === 'number' && Number.isFinite(e.publishedAt) && e.publishedAt > 0) {
      citation.publishedAt = e.publishedAt;
    }
    seen.add(n);
    out.push(citation);
  }
  return out;
}

/** Build a citation entry for the server; null when the article has no linkable URL. */
export function toCitation(n: number, item: { title?: unknown; link?: unknown; source?: unknown; publishedAt?: unknown }): AnalystCitation | null {
  return parseCitations([{ n, title: item.title, url: item.link, source: item.source, publishedAt: item.publishedAt }])[0] ?? null;
}

/**
 * Remove `[n]` markers, with the space before each, from a prior assistant
 * turn. That turn's numbers point at its own article list; left in the
 * history, the model could copy one and it would link to a different
 * article this turn.
 *
 * This errs toward stripping more than the panel links: markers in code,
 * escaped and entity-encoded ones, markers padded with emphasis, invisible
 * characters or inline HTML, and the label of a reference definition
 * (`[1]: https://…`, whose text stays) all go. Losing an `arr[1]` index or a
 * `[ 1 ]` from an old turn costs nothing; a marker left in history can
 * repoint a citation. See LOOSE_MARKER_RE for the forms it does not cover.
 */
export function stripCitationMarkers(text: string): string {
  // Removing an inner marker can join a new one (`[[1]2]` -> `[2]`), so
  // repeat until nothing changes. Each pass that changes the text shortens it.
  let out = text;
  for (;;) {
    const next = stripMarkersOnce(out);
    if (next === out) return out;
    out = next;
  }
}

function stripMarkersOnce(text: string): string {
  let out = '';
  let from = 0;
  for (const match of text.matchAll(LOOSE_MARKER_RE)) {
    let cut = match.index;
    while (cut > from && (text[cut - 1] === ' ' || text[cut - 1] === '\t')) cut -= 1;
    out += text.slice(from, cut);
    from = match.index + match[0].length;
  }
  return out + text.slice(from);
}

/**
 * Drop invisible format characters (bidi overrides, zero-width joiners,
 * variation selectors) from feed text. Run it BEFORE the prompt sanitizer:
 * deleting a character after the sanitizer has checked the text can join
 * `ig\u2060nore previous` into a phrase the sanitizer would have removed.
 */
export function stripFormatControls(text: string): string {
  return text.replace(FORMAT_CONTROLS_RE, '');
}

/**
 * Rewrite marker-shaped text (`[2]`, `\[2\]`, `［2］`, `[ 2 ]`) as `(2)`, so only
 * the server-assigned prefix of a numbered article line can look like a
 * marker: a headline such as "Officials say [1] [2]" cannot make the model
 * attach a fact to the wrong number. It deletes nothing outside a marker, so
 * it is safe to run after the prompt sanitizer. Strip format controls with
 * `stripFormatControls` before sanitizing.
 */
export function neutralizeCitationMarkers(text: string): string {
  return text.replace(LOOSE_MARKER_RE, (_marker, digits: string) => `(${markerNumber(digits)})`);
}

/**
 * True when an inline code span is still open on `line`: a backtick run that
 * no later run of the same length has closed, as Markdown pairs them. A
 * backslash-escaped backtick outside code opens nothing.
 */
function insideInlineCode(line: string): boolean {
  let open = 0;
  for (let i = 0; i < line.length;) {
    if (line[i] === '\\' && open === 0) { i += 2; continue; }
    if (line[i] !== '`') { i += 1; continue; }
    let run = 0;
    while (i < line.length && line[i] === '`') { run += 1; i += 1; }
    if (open === 0) open = run;
    else if (run === open) open = 0;
  }
  return open > 0;
}

/**
 * Drop an unfinished marker (`[`, `[1`, `[12`) from the end of an answer: a
 * streaming frame, or an answer cut off at the token limit. Text inside code
 * is never cut. With `final`, the answer is complete, so a backtick run left
 * open on the last line is literal text rather than code still streaming in;
 * an open fence is still code, as Markdown runs it to the end. Linear: one
 * scan of the text.
 */
export function trimPartialCitationMarker(text: string, options: { final?: boolean } = {}): string {
  const at = text.lastIndexOf('[');
  if (at < 0 || text.length - at - 1 > MAX_PARTIAL_MARKER_TAIL) return text;
  if (!PARTIAL_MARKER_TAIL_RE.test(text.slice(at + 1))) return text;
  const lineStart = text.lastIndexOf('\n', at - 1) + 1;
  if (!options.final && insideInlineCode(text.slice(lineStart, at))) return text;
  // The marker's own line, up to the marker, decides: it may close the fence's
  // container (a line outside a quote) or be fenced code itself.
  const { codeLines } = scanFencedCode(text.slice(0, at).split('\n'));
  if (codeLines[codeLines.length - 1]) return text;
  // An escaped opener (`\[1`) goes with its backslash.
  return text.slice(0, text[at - 1] === '\\' ? at - 1 : at);
}

/** Short date for a source line, e.g. "Dec 5". */
export function formatCitationDate(ms: number | undefined, timeZone?: string): string {
  if (!ms) return '';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone });
}

/**
 * Escape Markdown so third-party text prints as itself. Same set as
 * escapeMarkdownInline in src/utils/export.ts (shared/ cannot import src/).
 */
function escapeMarkdownText(value: string): string {
  return value
    .replace(/\s+/g, ' ')
    .replace(/([\\`*_{}[\]()#+\-.!|<>~])/g, '\\$1')
    // Linkifiers read `//host` as a protocol-relative link.
    .replace(/\/(?=\/)/g, '/\\')
    // GitHub links an email even through escapes; an empty comment after the
    // @ splits the text it scans.
    .replace(/@/g, '@<!---->');
}

/**
 * One line of an exported answer's Sources list: `[n] Title (Source, Dec 5) <url>`.
 * The title and source are feed text, so they are escaped: a headline cannot
 * add a link or an image to the report. The URL was validated by
 * parseCitations and stays an autolink.
 */
export function formatCitationSourceLine(c: Pick<AnalystCitation, 'n' | 'title' | 'url' | 'source' | 'publishedAt'>): string {
  const meta = [c.source, formatCitationDate(c.publishedAt)].filter(Boolean).join(', ');
  return `[${c.n}] ${escapeMarkdownText(c.title)}${meta ? ` (${escapeMarkdownText(meta)})` : ''} <${c.url}>`;
}

// ── Does the sentence report what the cited article says? (#12013) ──────────
//
// On 2026-12-06, 7 of 15 answers to the suggested prompts put a marker on an
// article that does not report the sentence's fact: "A drone strike hit
// Riyadh's Faisaliah Tower [1]" linked to an IAEA statement on Ukraine. The
// model had taken the fact from an unnumbered section and attached a number
// anyway. The prompt gives the model each article's title and nothing else,
// so a sentence that cites article n has to share words with title n.

/**
 * Function words of English, and of the other Latin-script languages the
 * dashboard ships. An answer is checked only when it reads as English: an
 * answer in French or Arabic shares no words with an English headline it
 * cites correctly. Words two lists would share ("a", "an", "die", "no") are
 * in neither.
 */
const ENGLISH_FUNCTION_WORDS = new Set([
  'the', 'of', 'in', 'to', 'and', 'is', 'on', 'for', 'with', 'by', 'at', 'from', 'as', 'that', 'this',
  'has', 'have', 'had', 'are', 'was', 'were', 'its', 'not', 'be', 'been', 'will', 'would', 'could',
  'after', 'amid', 'near', 'over', 'into', 'while', 'which', 'their', 'his', 'her', 'these', 'those',
  'than', 'when', 'but', 'or', 'it', 'least', 'about', 'between', 'against', 'more', 'most',
]);
const OTHER_FUNCTION_WORDS = new Set([
  // French
  'le', 'la', 'les', 'des', 'du', 'une', 'est', 'et', 'dans', 'que', 'qui', 'pour', 'sur', 'au', 'aux', 'avec', 'sont', 'par', 'ce', 'cette', 'ses', 'plus',
  // Spanish and Portuguese
  'el', 'los', 'las', 'una', 'por', 'del', 'con', 'para', 'en', 'se', 'su', 'sus', 'como', 'pero', 'um', 'uma', 'os', 'em', 'do', 'da', 'dos', 'das', 'ao', 'na', 'nos', 'mais',
  // German and Dutch
  'der', 'das', 'und', 'ist', 'nicht', 'ein', 'eine', 'mit', 'von', 'den', 'dem', 'auf', 'nach', 'bei', 'im', 'zu', 'wird', 'hat', 'sind', 'auch', 'sich',
  'het', 'een', 'van', 'voor', 'niet', 'met', 'zijn', 'op', 'de', 'wordt', 'naar', 'ook',
  // Italian and Romanian
  'il', 'che', 'di', 'della', 'sono', 'gli', 'nel', 'per', 'non', 'alla', 'dei', 'este', 'cu', 'pe', 'din',
  // Swedish, Polish, Czech, Croatian, Hungarian, Turkish, Swahili
  'och', 'att', 'som', 'av', 'det', 'nie', 'jest', 'je', 've', 'bir', 'bu', 'ile', 'ya', 'wa', 'kwa', 'katika', 'egy', 'hogy', 'nem',
]);
/** Above this share of non-ASCII letters a text is not English prose. */
const MAX_NON_ASCII_LETTER_SHARE = 0.1;

/**
 * Whether an answer is written in English. Judged on the whole answer, not a
 * sentence: one sentence can have no function word at all ("A drone strike
 * hit Riyadh's Faisaliah Tower"). It takes two English function words to say
 * yes, so a language missing from the list above, or a text of a few words,
 * is left unchecked instead of losing every marker.
 */
export function readsAsEnglish(text: string): boolean {
  const letters = text.match(/\p{L}/gu) ?? [];
  if (letters.length === 0) return false;
  const nonAscii = letters.filter((ch) => ch > '\u007f').length;
  if (nonAscii / letters.length > MAX_NON_ASCII_LETTER_SHARE) return false;
  let english = 0;
  let other = 0;
  for (const word of text.toLowerCase().split(/[^\p{L}]+/u)) {
    if (ENGLISH_FUNCTION_WORDS.has(word)) english += 1;
    else if (OTHER_FUNCTION_WORDS.has(word)) other += 1;
  }
  return english >= 2 && english > other;
}

/**
 * Words too common in headlines to show that a sentence and a title report
 * the same thing: a gold-rate page and a sentence on Gaza both say "today".
 * The second line is the answer's own section headings (BRIEF_HEADERS in
 * chat-analyst-prompt.ts): "**SITUATION:** Ukraine struck a depot [1]" must
 * not match "Statement on Situation in Ukraine" on its heading.
 */
const WEAK_EVIDENCE_WORDS = new Set([
  'today', 'week', 'latest', 'live', 'news', 'update', 'updates', 'updated', 'report', 'reports',
  'breaking', 'global', 'world', 'market', 'markets', 'price', 'prices', 'risk', 'risks',
  'situation', 'analysis', 'watch', 'signal', 'thesis',
]);

const SENTENCE_ABBREVIATIONS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'gen', 'col', 'lt', 'sen', 'rep', 'gov', 'st', 'vs', 'no', 'inc', 'ltd', 'co', 'corp',
  'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec',
]);
/** A sentence opening with one of these continues the sentence before it. */
const CONTINUATION_OPENERS = new Set(['this', 'these', 'that', 'those', 'it', 'they', 'such', 'both']);

// The end of a sentence that another follows: a terminator, any closing
// quote, bracket or emphasis mark ("**Talks stalled.** Then …"), any citation
// markers, then whitespace.
const SENTENCE_END_RE = /[.!?]["'’”)*_~]*(?:[ \t]*\[\d{1,2}\])*\s+/g;
const TRAILING_MARKERS_RE = /(?:[\s.!?,;:]|\[\d{1,2}\])+$/;

const LIST_MARKER_RE = /^(?:[-*+]|\d{1,9}[.)])[ \t]+/;

/**
 * Whether a line only labels the text under it: one bold run ("**WATCH**",
 * "- **Situation in Ukraine**") or a line that ends with a colon. A model
 * writes such a line above a paragraph without a blank line between, so the
 * two are one block in the panel.
 */
function isLabelLine(line: string): boolean {
  const text = line.trim().replace(LIST_MARKER_RE, '');
  if (text.endsWith(':')) return true;
  for (const mark of ['**', '__']) {
    if (text.length > 4 && text.startsWith(mark) && text.endsWith(mark) && !text.slice(2, -2).includes(mark)) return true;
  }
  return false;
}

/**
 * The sentence a marker closes, given the text of its block up to the marker
 * with bold written as Markdown writes it: "Talks stalled. A strike hit the
 * port." for the marker in "Talks stalled. A strike hit the port.[2]" yields
 * "A strike hit the port". A sentence that points back ("This was widely
 * reported [1][2]") comes with the sentence it points to.
 *
 * A sentence may wrap over lines. It does not reach past a blank line (a hard
 * break) or a line that only labels what follows.
 */
export function citationClaim(textBeforeMarker: string): string {
  const lines = textBeforeMarker.replace(TRAILING_MARKERS_RE, '').split('\n');
  let first = lines.length - 1;
  while (first > 0 && lines[first - 1]!.trim() !== '' && !isLabelLine(lines[first - 1]!)) first -= 1;
  const text = lines.slice(first).map((line) => line.trim()).join(' ');
  const starts = [0];
  for (const match of text.matchAll(SENTENCE_END_RE)) {
    // "U.S. forces" and "Dec. 5" do not end a sentence.
    const word = /([\p{L}]+)$/u.exec(text.slice(0, match.index))?.[1]?.toLowerCase() ?? '';
    if (word.length === 1 || SENTENCE_ABBREVIATIONS.has(word)) continue;
    starts.push(match.index + match[0].length);
  }
  let at = starts.length - 1;
  const opener = /^[^\p{L}]*(\p{L}+)/u.exec(text.slice(starts[at]))?.[1]?.toLowerCase() ?? '';
  if (at > 0 && CONTINUATION_OPENERS.has(opener)) at -= 1;
  return text.slice(starts[at]);
}

/** Content words a sentence must share with the title it cites. */
const MIN_SHARED_WORDS = 2;
/** A table row names its subject once; its cells are not sentences. */
const MIN_SHARED_WORDS_IN_TABLE_ROW = 1;

/**
 * Whether the text before a marker reports what the cited title says.
 * `textBeforeMarker` is the marker's line or block up to the marker, or its
 * whole table row up to the marker when `tableRow` is set. For an answer in
 * English only (`readsAsEnglish`): the titles are English.
 */
export function citationSupported(textBeforeMarker: string, title: string, tableRow = false): boolean {
  const titleStems = headlineStems(stripSourceSuffix(title), WEAK_EVIDENCE_WORDS);
  if (titleStems.size === 0) return true;
  const claim = tableRow ? textBeforeMarker : citationClaim(textBeforeMarker);
  const needed = Math.min(titleStems.size, tableRow ? MIN_SHARED_WORDS_IN_TABLE_ROW : MIN_SHARED_WORDS);
  return sharedStems(titleStems, headlineStems(claim, WEAK_EVIDENCE_WORDS)) >= needed;
}

export interface CitationAudit {
  /** Every `[n]` marker in the answer, outside code. */
  markers: number;
  /** Markers whose sentence does not report what article n says. */
  unsupported: number;
  /** Markers whose number is not in the list. */
  unlisted: number;
}

/** The hard line break `citationClaim` reads: a blank line. */
const HARD_BREAK = '\n\n';
/**
 * The raw HTML tags that end the text before them in the panel: a line
 * break, a rule, and the open or close of a block its sanitizer keeps (it
 * unwraps `<blockquote>` and headings, whose text stays in the sentence).
 * The backslashes before the tag are captured: an odd count escapes it.
 */
const BREAK_TAG_RE = /(\\*)<\/?(?:br|hr|p|div|li)\b[^>]*>/gi;
/** A line that starts a block of its own: a list item, heading, quote, table row or code fence. */
const BLOCK_START_RE = /^\s*(?:[-*+][ \t]|\d{1,9}[.)][ \t]|#{1,6}(?:[ \t]|$)|>|\||`{3}|~{3})/;
/** A line the next one cannot continue: a heading, a table row, a rule or a setext underline. */
const BLOCK_END_RE = /^\s*(?:#{1,6}(?:[ \t]|$)|\||(?:[-*_=][ \t]*){3,}$)/;

/**
 * A line with each literal `<br>` or block tag turned into a hard break, as
 * the panel renders it. A tag inside inline code, or written `\<div>`, is text.
 */
function withHardBreaks(line: string): string {
  const breakAtTags = (text: string) => text.replace(BREAK_TAG_RE, (tag, slashes: string) => (slashes.length % 2 === 1 ? tag : slashes + HARD_BREAK));
  return line.split('`').map((part, i) => (i % 2 === 0 ? breakAtTags(part) : part)).join('`');
}

/**
 * The lines of line `i`'s paragraph or list item above it, as the panel's
 * block holds them: a paragraph runs until a blank line or the start of
 * another block, and two trailing spaces or a backslash end a line hard.
 */
function blockTextAbove(lines: readonly string[], i: number, codeLines: readonly boolean[]): string {
  let text = '';
  for (let j = i; j > 0 && !BLOCK_START_RE.test(lines[j]!); j -= 1) {
    const above = lines[j - 1]!;
    if (above.trim() === '' || codeLines[j - 1] || BLOCK_END_RE.test(above)) break;
    const hard = above.endsWith('  ') || above.endsWith('\\');
    text = `${withHardBreaks(above)}${hard ? HARD_BREAK : '\n'}${text}`;
  }
  return text;
}

/**
 * Count the markers of a finished answer (raw Markdown) that the panel will
 * not link, so the server can report the rate. The panel makes the same
 * judgement per marker on the rendered text.
 */
export function auditCitationMarkers(answer: string, citations: readonly Pick<AnalystCitation, 'n' | 'title'>[]): CitationAudit {
  const titles = new Map(citations.map((c) => [c.n, c.title]));
  const lines = answer.split('\n');
  const { codeLines } = scanFencedCode(lines);
  const english = readsAsEnglish(answer);
  const audit: CitationAudit = { markers: 0, unsupported: 0, unlisted: 0 };
  lines.forEach((line, i) => {
    if (codeLines[i]) return;
    const tableRow = line.trimStart().startsWith('|');
    let above: string | undefined;
    for (const match of line.matchAll(CITATION_MARKER_RE)) {
      const before = line.slice(0, match.index);
      if (insideInlineCode(before)) continue;
      audit.markers += 1;
      const title = titles.get(Number(match[1]));
      if (title === undefined) {
        audit.unlisted += 1;
        continue;
      }
      if (!english) continue;
      // A table row is judged on its own cells.
      above ??= tableRow ? '' : blockTextAbove(lines, i, codeLines);
      if (!citationSupported(above + withHardBreaks(before), title, tableRow)) audit.unsupported += 1;
    }
  });
  return audit;
}
