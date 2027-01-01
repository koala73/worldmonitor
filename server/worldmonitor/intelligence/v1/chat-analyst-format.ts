/**
 * Formatting, sanitization and capping helpers shared by the WM Analyst
 * dataset catalog (`chat-analyst-datasets.ts`) and the domain payload builders
 * (`chat-analyst-data-tool-builders*.ts`) (#12161).
 *
 * Every payload carries third-party text, so every string that reaches a block
 * goes through `clean` (`sanitizeForPromptLine`). A cap, a list join or a
 * baseline comparison is worded here once: the wording fix from #12104 was
 * made in the catalog, while the builders carried their own list and cap
 * wording, so the same mistake could recur in a builder block.
 */
import { sanitizeForPromptLine } from '../../../_shared/llm-sanitize.js';
import { displayNameForIso2 } from '../../../_shared/country-normalize';

/** No block's body may exceed this many characters. */
export const MAX_DATASET_BLOCK_CHARS = 1800;

export type Row = Record<string, unknown>;

export function isRow(v: unknown): v is Row {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function rows(v: unknown): Row[] {
  return Array.isArray(v) ? v.filter(isRow) : [];
}

/** Feed text, line-collapsed and capped. */
export function clean(v: unknown, max = 80): string {
  return typeof v === 'string' ? sanitizeForPromptLine(v).slice(0, max).trim() : '';
}

/** A finite number from a number or a numeric string (seeders write both). */
export function num(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function int(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

/** `a`, `a and b`, `a, b and c`. */
export function andList(items: readonly string[]): string {
  return items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/**
 * The heading of a list that may be cut short, saying how many of how many it
 * holds: a capped list was read as complete (#12104). On a ranked list `ranked`
 * says what the unlisted rows are ("are no larger"); otherwise one not named is
 * not ruled out. Worded about the world, not the list: "not itemized" was
 * copied into answers. `floor` marks a total that is only a lower bound, and
 * `detail` breaks down the rows left out.
 */
export function cappedList(order: string, shown: number, total: number, opts: { ranked?: string; floor?: boolean; detail?: string } = {}): string {
  if (shown >= total && !opts.floor) return `${order}:`;
  const rest = opts.ranked
    ? `${opts.floor ? 'the others' : `the other ${total - shown}`} ${opts.ranked}`
    : `${opts.floor ? 'more' : `${total - shown} more`} are tracked${opts.detail ? `: ${opts.detail};` : ':'} one not named below is not ruled out`;
  return `${order}, ${shown} of ${opts.floor ? 'at least ' : ''}${total} (${rest}):`;
}

/** `10% above`, `98% below`, `level with`: the model misjudged the direction itself (#12104). */
export function againstBaseline(value: number, baseline: number): string | null {
  if (!Number.isFinite(value) || !Number.isFinite(baseline) || baseline <= 0) return null;
  const pct = Math.round(((value - baseline) / baseline) * 100);
  return pct === 0 ? 'level with' : `${Math.abs(pct)}% ${pct > 0 ? 'above' : 'below'}`;
}

export function utcMinute(ms: number | null): string {
  if (ms === null || ms <= 0) return 'time unknown';
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? 'time unknown' : `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

export function utcDay(ms: number | null): string {
  if (ms === null || ms <= 0) return 'date unknown';
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? 'date unknown' : d.toISOString().slice(0, 10);
}

export function snapshotLine(fetchedAt: number | null): string {
  return fetchedAt ? `Snapshot ${utcMinute(fetchedAt)}.` : '';
}

export function countryName(code: unknown): string {
  return clean(displayNameForIso2(code) ?? (typeof code === 'string' ? code : ''), 40);
}

/** `+2.1`, `-0.4`, `0.0`. */
export function signed(n: number, digits = 1): string {
  return `${n > 0 ? '+' : ''}${n.toFixed(digits)}`;
}

/** `a 12, b 3`, largest first, capped. */
export function tally(pairs: ReadonlyArray<[string, number]>, cap: number): string {
  return pairs.slice(0, cap).map(([k, n]) => `${k} ${int(n)}`).join(', ');
}

/** The line that keeps a capped list from reading as the whole set. */
export function shownOf(shown: number, total: number, what: string): string[] {
  return shown < total ? [`Shows ${int(shown)} of ${int(total)} ${what}.`] : [];
}

/**
 * `head`, then as many of `rowLines` as the block's size cap and `max` allow,
 * then the line that says how many were left out. The loader cuts a block at
 * the cap, and a list cut there loses that line: this one never reaches it.
 */
export function fitRows(
  head: readonly string[],
  rowLines: readonly string[],
  what: string,
  max = rowLines.length,
  total = rowLines.length,
  reserveExtraChars = 0,
): string[] {
  const budget = Math.max(0, MAX_DATASET_BLOCK_CHARS - reserveExtraChars);
  const candidates = rowLines.slice(0, max);
  if (candidates.length === total && [...head, ...candidates].join('\n').length <= budget) {
    return [...head, ...candidates];
  }
  const out = [...head];
  // Room is kept for the closing line at its longest, so it is never the part that gets cut.
  const closing = shownOf(0, total, what)[0]?.length ?? 0;
  let used = head.reduce((sum, line) => sum + line.length + 1, 0) + closing + int(total).length;
  let shown = 0;
  for (const line of candidates) {
    if (used + line.length + 1 > budget) break;
    out.push(line);
    used += line.length + 1;
    shown += 1;
  }
  return [...out, ...shownOf(shown, total, what)];
}
