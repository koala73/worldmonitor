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

// A fence line, optionally inside blockquotes (`> `) and list items (`- `,
// `1. `, or their continuation indent). Group 1 is the container prefix,
// group 2 the fence. Each quantifier is bounded or separated by a literal.
const FENCE_RE = /^((?:[ \t]{0,8}>)*[ \t]{0,8}(?:(?:[-*+]|\d{1,9}[.)])[ \t]{1,4})?)(`{3,}|~{3,})/;

/** The open fence after `line`, given the fence open before it (null when none). */
function nextFence(line: string, fence: string | null): string | null {
  const m = FENCE_RE.exec(line);
  if (!fence) return m ? m[2]! : null;
  const closes = m !== null && m[2]![0] === fence[0] && m[2]!.length >= fence.length
    && line.slice(m[0].length).trim() === '';
  return closes ? null : fence;
}

/**
 * Apply `fn` to the prose of a Markdown answer only. Fenced code blocks
 * (also inside blockquotes and list items) and inline code spans pass through
 * untouched, matching the rendered answer, where markers in code are never
 * linked.
 */
function mapProse(text: string, fn: (prose: string) => string): string {
  let fence: string | null = null;
  return text.split('\n').map((line) => {
    const inCode = fence !== null || FENCE_RE.test(line);
    fence = nextFence(line, fence);
    if (inCode) return line;
    return line.split(/(`[^`\n]*`)/).map((part, i) => (i % 2 === 1 ? part : fn(part))).join('');
  }).join('\n');
}

/** True when offset `at` of `text` sits inside an open fence or inline code span. */
function insideCode(text: string, at: number): boolean {
  const lineStart = text.lastIndexOf('\n', at - 1) + 1;
  let fence: string | null = null;
  if (lineStart > 0) for (const line of text.slice(0, lineStart - 1).split('\n')) fence = nextFence(line, fence);
  const line = text.slice(lineStart, at);
  if (fence !== null || FENCE_RE.test(text.slice(lineStart))) return true;
  let ticks = 0;
  for (const ch of line) if (ch === '`') ticks += 1;
  return ticks % 2 === 1;
}

/**
 * Remove `[n]` markers, with the space before each. A prior assistant turn's
 * numbers point at that turn's article list; left in the history, the model
 * could copy one and it would link to a different article this turn.
 */
export function stripCitationMarkers(text: string): string {
  return mapProse(text, (prose) => prose.replace(/[ \t]*\[(\d{1,2}(?:\s*,\s*\d{1,2})*)\]/g, ''));
}

/** Every number the answer's `[n]` markers name, outside code. */
export function citedNumbers(text: string): Set<number> {
  const out = new Set<number>();
  mapProse(text, (prose) => {
    for (const match of prose.matchAll(CITATION_MARKER_RE)) {
      for (const part of match[1]!.split(',')) out.add(Number(part.trim()));
    }
    return prose;
  });
  return out;
}

/**
 * Drop an unfinished marker (`[`, `[1`, `[1, 2,`) from the end of an answer:
 * a streaming frame, or an answer cut off at the token limit. Text inside
 * code is never cut. A linear scan from the last `[`.
 */
export function trimPartialCitationMarker(text: string): string {
  const at = text.lastIndexOf('[');
  if (at < 0) return text;
  const tail = text.slice(at + 1);
  if (tail.length > MAX_PARTIAL_MARKER_TAIL || !PARTIAL_MARKER_TAIL_RE.test(tail)) return text;
  if (insideCode(text, at)) return text;
  return text.slice(0, at);
}

/** Short date for a source line, e.g. "Dec 5". */
export function formatCitationDate(ms: number | undefined): string {
  if (!ms) return '';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}
