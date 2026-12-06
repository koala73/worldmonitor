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

export const MAX_ANALYST_CITATIONS = 20;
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
const LOOSE_MARKER_RE = new RegExp(`${LOOSE_OPEN}${LOOSE_PAD}${LOOSE_DIGITS}${LOOSE_PAD}${LOOSE_CLOSE}`, 'g');

/** The number a loose marker holds, in ASCII digits. */
function markerNumber(marker: string): string {
  return Array.from(marker.replace(/&[^;]*;|<[^<>]*>/g, ''))
    .map((ch) => {
      const code = ch.charCodeAt(0);
      if (code >= 0xff10 && code <= 0xff19) return String(code - 0xff10);
      return ch >= '0' && ch <= '9' ? ch : '';
    })
    .join('');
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
 * Prepare feed text (a title or source) for a numbered article line: drop
 * invisible format characters, so a bidi override cannot reverse the line,
 * then rewrite marker-shaped text (`[2]`, `\[2\]`, `［2］`, `[ 2 ]`) as `(2)`.
 * Only the server-assigned prefix may look like a marker, so a headline such
 * as "Officials say [1] [2]" cannot make the model attach a fact to the
 * wrong number.
 */
export function neutralizeCitationMarkers(text: string): string {
  return text
    .replace(FORMAT_CONTROLS_RE, '')
    .replace(LOOSE_MARKER_RE, (marker) => `(${markerNumber(marker)})`);
}

const LIST_MARKER_RE = /^(?:[-*+]|\d{1,9}[.)])[ \t]+/;
const FENCE_RE = /^(`{3,}|~{3,})(.*)$/;

/** The line after its blockquote markers (`> `, nested), found in one pass. */
function stripQuoteMarkers(line: string): string {
  let at = 0;
  for (;;) {
    let i = at;
    while (i < line.length && i - at < 3 && line[i] === ' ') i += 1;
    if (line[i] !== '>') break;
    at = line[i + 1] === ' ' ? i + 2 : i + 1;
  }
  return at === 0 ? line : line.slice(at);
}

/** Columns of leading whitespace (a tab counts as four) and the rest of the line. */
function splitIndent(line: string): [number, string] {
  let width = 0;
  let i = 0;
  for (; i < line.length; i += 1) {
    if (line[i] === ' ') width += 1;
    else if (line[i] === '\t') width += 4;
    else break;
  }
  return [width, line.slice(i)];
}

/**
 * True when a fenced code block is still open at the end of `lines`.
 *
 * Follows CommonMark closely enough for streamed answers: a fence opens with
 * three or more backticks or tildes, indented at most three columns from its
 * container (a blockquote or a list item's content), and closes only with the
 * same character, at least as many of them, and nothing after. A delimiter
 * indented four or more columns outside a list item is indented code, not a
 * fence.
 */
function fenceOpenAfter(lines: readonly string[]): boolean {
  let open: { ch: string; len: number } | null = null;
  let listContent = -1; // content column of the current list item, or -1
  for (const raw of lines) {
    let [indent, body] = splitIndent(stripQuoteMarkers(raw));
    if (!open) {
      const marker = indent <= 3 ? LIST_MARKER_RE.exec(body) : null;
      if (marker) {
        listContent = indent + marker[0].length;
        [indent, body] = [0, body.slice(marker[0].length)];
      } else if (listContent >= 0 && indent >= listContent) {
        indent -= listContent;
      } else if (body !== '' && indent === 0) {
        listContent = -1;
      }
    } else if (listContent >= 0 && indent >= listContent) {
      indent -= listContent;
    }
    if (indent > 3) continue;
    const fence = FENCE_RE.exec(body);
    if (!fence) continue;
    const run = fence[1] ?? '';
    const ch = run[0] ?? '';
    const len = run.length;
    const rest = fence[2] ?? '';
    if (!open) {
      if (ch === '`' && rest.includes('`')) continue;
      open = { ch, len };
    } else if (ch === open.ch && len >= open.len && rest.trim() === '') {
      open = null;
    }
  }
  return open !== null;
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
  if (fenceOpenAfter(text.slice(0, lineStart).split('\n'))) return text;
  // An escaped opener (`\[1`) goes with its backslash.
  return text.slice(0, text[at - 1] === '\\' ? at - 1 : at);
}

/** Short date for a source line, e.g. "Dec 5". */
export function formatCitationDate(ms: number | undefined): string {
  if (!ms) return '';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

/**
 * Escape Markdown so third-party text prints as itself. Same set as
 * escapeMarkdownInline in src/utils/export.ts (shared/ cannot import src/).
 */
function escapeMarkdownText(value: string): string {
  return value.replace(/\s+/g, ' ').replace(/([\\`*_{}[\]()#+\-.!|<>])/g, '\\$1');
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
