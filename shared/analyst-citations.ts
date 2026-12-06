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

/** A marker as history may hold it: plain, or escaped (`\[1\]`, rendered as `[1]`). */
const HISTORY_MARKER_RE = /\\?\[\d{1,2}\\?\]/g;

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
 * This strips every marker the panel could have linked, and more: markers
 * in code and escaped ones (`\[1\]`, which render as `[1]`) go too. Losing
 * an `arr[1]` index from an old turn's code costs nothing; a marker left in
 * history can repoint a citation.
 */
export function stripCitationMarkers(text: string): string {
  let out = '';
  let from = 0;
  for (const match of text.matchAll(HISTORY_MARKER_RE)) {
    let cut = match.index;
    while (cut > from && (text[cut - 1] === ' ' || text[cut - 1] === '\t')) cut -= 1;
    out += text.slice(from, cut);
    from = match.index + match[0].length;
  }
  return out + text.slice(from);
}

/**
 * Rewrite marker-shaped text in feed content (`[2]`, `\[2\]`) as `(2)` before
 * it enters a numbered article line. Only the server-assigned prefix may
 * look like a marker, so a headline such as "Officials say [1] [2]" cannot
 * make the model attach a fact to the wrong number.
 */
export function neutralizeCitationMarkers(text: string): string {
  return text.replace(HISTORY_MARKER_RE, (marker) => `(${marker.replace(/\D/g, '')})`);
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
 * True when the unfinished marker at `at`, at the end of `text`, is code: the
 * line holds an inline code span still open (a backtick run that no run of
 * the same length has closed, as Markdown pairs them), or a fenced code block
 * opened before this line is still open.
 */
function endsInCode(text: string, at: number): boolean {
  const lineStart = text.lastIndexOf('\n', at - 1) + 1;
  let open = 0;
  for (let i = lineStart; i < at;) {
    if (text[i] !== '`') { i += 1; continue; }
    let run = 0;
    while (i < at && text[i] === '`') { run += 1; i += 1; }
    if (open === 0) open = run;
    else if (run === open) open = 0;
  }
  if (open > 0) return true;
  return fenceOpenAfter(text.slice(0, lineStart).split('\n'));
}

/**
 * Drop an unfinished marker (`[`, `[1`, `[12`) from the end of an answer: a
 * streaming frame, or an answer cut off at the token limit. Text inside code
 * is never cut. Linear: one scan back to the last `[`.
 */
export function trimPartialCitationMarker(text: string): string {
  const at = text.lastIndexOf('[');
  if (at < 0 || text.length - at - 1 > MAX_PARTIAL_MARKER_TAIL) return text;
  if (!PARTIAL_MARKER_TAIL_RE.test(text.slice(at + 1))) return text;
  if (endsInCode(text, at)) return text;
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
