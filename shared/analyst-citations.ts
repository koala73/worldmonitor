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

import { marked, type Token, type Tokens } from 'marked';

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
 * `[3]` or `[1, 4]`: one or two digits per number. Global, so callers must
 * reset `lastIndex` or use `String.replace` / `matchAll`.
 */
export const CITATION_MARKER_RE = /\[(\d{1,2}(?:\s*,\s*\d{1,2})*)\]/g;

/** Longest tail after `[` that can still become a marker (`[1, 2, … 20`). */
const MAX_PARTIAL_MARKER_TAIL = 96;
/**
 * The tail of an unfinished marker: digits, commas, spaces. One character
 * class, no nesting: nested quantifiers backtracked exponentially on a run
 * of ", " and froze the streaming frame.
 */
const PARTIAL_MARKER_TAIL_RE = /^[\d, \t]*$/;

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
  // Control characters (C0 and DEL) become spaces, then whitespace runs collapse.
  return Array.from(value, (ch) => {
    const code = ch.charCodeAt(0);
    return code < 32 || code === 127 ? ' ' : ch;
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

interface LexedMarker {
  marker: string;
  /** True in prose, where the rendered answer links it; false in code. */
  prose: boolean;
}

/**
 * Every `[n]` marker of a Markdown answer in document order, read with the
 * lexer the panel renders with, so fenced and indented code, fences in
 * quotes and lists, and inline code spans are classified as they display.
 * Sibling text tokens are joined into one run, as the rendered text node
 * is one run (the lexer splits text at `[` and at escapes). A run ends on
 * entering or leaving any element, so `**[1** , 2]` is never one marker.
 */
function lexedMarkers(text: string): LexedMarker[] {
  const out: LexedMarker[] = [];
  let run = '';
  const flush = (): void => {
    for (const match of run.matchAll(CITATION_MARKER_RE)) out.push({ marker: match[0], prose: true });
    run = '';
  };
  const walk = (tokens: readonly Token[]): void => {
    for (const token of tokens) {
      const children = childTokens(token);
      if (children.length === 0 && (token.type === 'text' || token.type === 'escape')) {
        run += (token as Tokens.Text | Tokens.Escape).text;
        continue;
      }
      flush();
      if (token.type === 'code' || token.type === 'codespan') {
        for (const match of token.raw.matchAll(CITATION_MARKER_RE)) out.push({ marker: match[0], prose: false });
        continue;
      }
      for (const group of children) {
        walk(group);
        flush();
      }
    }
  };
  walk(marked.lexer(text));
  flush();
  return out;
}

/** A token's child token lists in document order, one per rendered element. */
function childTokens(token: Token): Token[][] {
  if (token.type === 'table') {
    const table = token as Tokens.Table;
    return [...table.header, ...table.rows.flat()].map((cell) => cell.tokens);
  }
  if (token.type === 'list') return [(token as Tokens.List).items];
  const nested = (token as { tokens?: Token[] }).tokens;
  return nested?.length ? [nested] : [];
}

/** Source ranges of the markers the rendered answer links. */
function proseMarkerRanges(text: string): Array<[number, number]> {
  const lexed = lexedMarkers(text);
  const ranges: Array<[number, number]> = [];
  let next = 0;
  for (const match of text.matchAll(CITATION_MARKER_RE)) {
    const end = match.index + match[0].length;
    // `[1](url)` is a link label, not a marker; the lexer never lists it.
    if (text[end] === '(') continue;
    if (lexed[next]?.marker !== match[0]) continue;
    if (lexed[next]!.prose) ranges.push([match.index, end]);
    next += 1;
  }
  return ranges;
}

/**
 * Remove `[n]` markers, with the space before each. A prior assistant turn's
 * numbers point at that turn's article list; left in the history, the model
 * could copy one and it would link to a different article this turn.
 */
export function stripCitationMarkers(text: string): string {
  let out = '';
  let from = 0;
  for (const [start, end] of proseMarkerRanges(text)) {
    let cut = start;
    while (cut > from && (text[cut - 1] === ' ' || text[cut - 1] === '\t')) cut -= 1;
    out += text.slice(from, cut);
    from = end;
  }
  return out + text.slice(from);
}

/** Every number the answer's `[n]` markers name, outside code. */
export function citedNumbers(text: string): Set<number> {
  const out = new Set<number>();
  for (const { marker, prose } of lexedMarkers(text)) {
    if (!prose) continue;
    for (const part of marker.slice(1, -1).split(',')) out.add(Number(part.trim()));
  }
  return out;
}

/**
 * True when the unfinished marker at `at`, at the end of `text`, is code:
 * the lexer's last token is a code block or span, or the line holds an
 * inline code span still being streamed (an odd backtick count).
 */
function endsInCode(text: string, at: number): boolean {
  const line = text.slice(text.lastIndexOf('\n', at - 1) + 1, at);
  let ticks = 0;
  for (const ch of line) if (ch === '`') ticks += 1;
  if (ticks % 2 === 1) return true;
  let lastType = '';
  marked.walkTokens(marked.lexer(text), (token) => {
    if (token.type !== 'space') lastType = token.type;
  });
  return lastType === 'code' || lastType === 'codespan';
}

/**
 * Drop an unfinished marker (`[`, `[1`, `[1, 2,`) from the end of an answer:
 * a streaming frame, or an answer cut off at the token limit. Text inside
 * code is never cut. A linear scan from the last `[`; the answer is lexed
 * only when its tail can still become a marker.
 */
export function trimPartialCitationMarker(text: string): string {
  const at = text.lastIndexOf('[');
  if (at < 0) return text;
  const tail = text.slice(at + 1);
  if (tail.length > MAX_PARTIAL_MARKER_TAIL || !PARTIAL_MARKER_TAIL_RE.test(tail)) return text;
  if (endsInCode(text, at)) return text;
  return text.slice(0, at);
}

/** Short date for a source line, e.g. "Dec 5". */
export function formatCitationDate(ms: number | undefined): string {
  if (!ms) return '';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}
