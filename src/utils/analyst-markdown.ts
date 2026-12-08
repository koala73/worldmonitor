/**
 * Pure post-processing for analyst markdown HTML output.
 * Takes the HTML string produced by marked.parse() and promotes ALL-CAPS-only
 * paragraphs to section-header divs, preserving the analyst prompt's SIGNAL /
 * THESIS / RISK / WATCH visual treatment.
 *
 * No DOM dependency — safe to import in Node.js test runners.
 */

import { scanFencedCode } from '../../shared/markdown-code';

// **SIGNAL** → <div class="chat-section-header">SIGNAL</div>
const BOLD_CAPS_RE = /<p><strong>([A-Z][A-Z\s/]{1,29})<\/strong><\/p>/g;
// Plain SIGNAL (4–25 chars, all caps/spaces) → section header
const PLAIN_CAPS_RE = /<p>([A-Z][A-Z\s]{3,24})<\/p>/g;

// The brief headers the analyst prompt asks for, plus the bottom line of a
// requested briefing. The model often writes `**SITUATION**` and a single
// newline, so marked keeps the header and its text in one paragraph (#12022).
// Only these words are split off: a bold lead-in such as **NATO** stays prose.
// The separator is a colon (spaces optional) or a space or line break.
const LEADING_HEADER_RE = /<p><strong>(SITUATION|ANALYSIS|WATCH|SIGNAL|THESIS|RISK|BOTTOM LINE):?<\/strong>(?::(?:\s|<br\s*\/?>)*|(?:\s|<br\s*\/?>)+)(?=\S)(?!<\/p>)/g;

export function postProcessAnalystHtml(html: string): string {
  // Standalone headers first: the text split off a leading header below is a
  // body paragraph, so "**WATCH** FOMC" must not turn FOMC into a header too.
  return html
    .replace(BOLD_CAPS_RE, '<div class="chat-section-header">$1</div>')
    .replace(PLAIN_CAPS_RE, '<div class="chat-section-header">$1</div>')
    .replace(LEADING_HEADER_RE, '<div class="chat-section-header">$1</div><p>')
    // A wide table scrolls inside its own box instead of being clipped by the
    // bubble (#12024). This runs before the sanitizer (renderAnalystMarkdown).
    .replace(/<table\b[^>]*>/g, '<div class="chat-table-scroll">$&')
    .replace(/<\/table>/g, '</table></div>');
}

// Letters only: Arabic-Indic digits are Script=Arabic too, and "GDP ١٢٣" is
// an English answer.
const RTL_LETTER_RE = /(?=\p{L})[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}]/gu;
const LETTER_RE = /\p{L}/gu;

/**
 * The reading direction of a question or answer: rtl when most of its letters
 * are in a right-to-left script (#12017). Counted over the whole text, not the
 * first strong character as `dir="auto"` does, because an Arabic answer often
 * opens with an English header such as SITUATION. Pass the shown text: a
 * Markdown link destination is not displayed and can outweigh its label.
 */
export function textDirection(text: string): 'rtl' | 'ltr' {
  const rtl = text.match(RTL_LETTER_RE)?.length ?? 0;
  if (rtl === 0) return 'ltr';
  const letters = text.match(LETTER_RE)?.length ?? 0;
  return rtl * 2 > letters ? 'rtl' : 'ltr';
}

const INLINE_CODE_RE = /`[^`\n]*`/g;
const BULLET_STAR_RE = /^( {0,3})\*(?=\s)/gm;
const TRAILING_STARS_RE = /\*+$/;

/**
 * Blank out (same length) fenced code, so its asterisks are not paired with
 * prose markers. Reads fences with the same scanner the citation trim uses.
 */
function maskFencedCode(text: string): string {
  const lines = text.split('\n');
  const { codeLines } = scanFencedCode(lines);
  return lines.map((line, i) => (codeLines[i] ? ' '.repeat(line.length) : line)).join('\n');
}

/**
 * Blank out (same length) everything that is not an emphasis marker, so marker
 * positions in the result index straight into the original text: fenced code,
 * inline code spans and `* ` list bullets.
 */
function maskNonEmphasis(text: string): string {
  return maskFencedCode(text)
    .replace(INLINE_CODE_RE, (span) => ' '.repeat(span.length))
    .replace(BULLET_STAR_RE, '$1 ');
}

/** Index of the last unmatched `**` and `*` opener, or -1 when balanced. */
function openEmphasis(text: string): { bold: number; italic: number } {
  const masked = maskNonEmphasis(text);
  const bolds = [...masked.matchAll(/\*\*/g)].map((m) => m.index);
  // Lone `*` markers once every `**` pair is blanked out.
  const singles = [...masked.replace(/\*\*/g, '  ').matchAll(/\*/g)].map((m) => m.index);
  return {
    bold: bolds.length % 2 === 1 ? bolds[bolds.length - 1]! : -1,
    italic: singles.length % 2 === 1 ? singles[singles.length - 1]! : -1,
  };
}

/**
 * Make a partial (still streaming) analyst answer safe to run through marked,
 * so the streaming bubble shows formatted text instead of raw markers.
 *
 * - An open top-level code fence is closed with a matching fence, so the
 *   partial code renders as a block. One inside a quote or list item is left
 *   for its container to close. Markers inside fenced or inline code are ignored.
 * - A trailing run of asterisks that does not close an open `**` or `*` run
 *   (the first half of a `**` split across chunks, or an opener with no text
 *   yet) is dropped.
 * - A `**` or `*` run still open at the end is closed, innermost first. If it
 *   spans a line break, marked could not pair it anyway, so its opener is
 *   dropped instead.
 *
 * Only the display copy is balanced; the accumulated answer is left untouched.
 */
export function balanceStreamingMarkdown(text: string): string {
  const { open: fence } = scanFencedCode(text.split('\n'));
  // A fence inside a quote or list item closes with its container; a closer
  // added at the top level would open a second block instead.
  if (fence) return fence.nested ? text : `${text}\n${fence.ch.repeat(fence.len)}`;

  let out = text.trimEnd();
  const trailing = TRAILING_STARS_RE.exec(out);
  if (trailing) {
    const before = out.slice(0, trailing.index);
    const open = openEmphasis(before);
    const run = trailing[0].length;
    const closes = (run === 1 && open.italic >= 0)
      || (run === 2 && open.bold >= 0)
      || (run >= 3 && (open.bold >= 0 || open.italic >= 0));
    if (!closes) out = before.trimEnd();
  }

  const open = openEmphasis(out);
  // Close the innermost (latest) opener first so nesting stays valid.
  const openers = [
    { index: open.bold, marker: '**' },
    { index: open.italic, marker: '*' },
  ].filter((o) => o.index >= 0).sort((x, y) => y.index - x.index);
  let closers = '';
  for (const { index, marker } of openers) {
    const rest = out.slice(index + marker.length);
    if (rest.includes('\n') || rest.trim() === '') {
      out = out.slice(0, index) + rest;
    } else {
      closers += marker;
    }
  }
  return out + closers;
}
