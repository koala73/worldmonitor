/**
 * WM Analyst answers as exported Markdown (#11963). A Markdown viewer renders
 * links, images and raw HTML that the panel never showed, so an answer is
 * exported from the panel's own render, not from the model's raw Markdown:
 * each allowed element becomes its Markdown form (emphasis an inline
 * `<em>`/`<strong>` tag where `*` would not pair as written) and every text
 * run is escaped. The only links in the file are the Sources list the caller
 * adds.
 */
import { setTrustedHtml } from './dom-utils';
import { linkCitationMarkers, renderAnalystMarkdown } from './analyst-answer';
import type { AnalystCitation } from '../../shared/analyst-citations';

/**
 * Escape text so no viewer reads it as Markdown or HTML: link and image
 * brackets, emphasis, code, raw HTML and autolinks (`<…>`, a `//` that
 * starts a scheme or protocol-relative URL, a domain and `user@host`),
 * strikethrough, table pipes and entities. Whitespace collapses to single
 * spaces, as the panel shows it.
 * An escape splits the text a linkifier scans (markdown-it's linkify, as in
 * VS Code's preview), so a bare domain with an escaped dot stays text.
 */
/**
 * GitHub links `user@host` after backslash escapes and entities are applied,
 * so escaping alone leaves an email live. An empty HTML comment right after
 * the `@` splits the text it scans and renders as nothing.
 */
const SPLIT = '<!---->';

function escapeExportText(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .replace(/[\\`*_[\]<>|~@]/g, '\\$&')
    .replace(/\/(?=\/)/g, '/\\')
    .replace(/\.(?=\S)/g, '\\.')
    .replace(/&(?=#?\w+;)/g, '\\&')
    .replace(/@/g, `@${SPLIT}`);
}

/**
 * Plain text (a user's question) as exported Markdown that shows the same
 * text: each line escaped, line breaks kept as hard breaks.
 */
export function exportPlainText(text: string): string {
  return text.split(/\n\s*\n/)
    .map((para) => para.split('\n').map((line) => escapeLineStart(escapeExportText(line).trim())).filter(Boolean).join('\\\n'))
    .filter(Boolean)
    .join('\n\n');
}

function escapeLineStart(line: string): string {
  return line
    .replace(/^([#+=-])/, '\\$1')
    .replace(/^(\d+)([.)])/, '$1\\$2');
}

function longestBacktickRun(text: string): number {
  let longest = 0;
  for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  return longest;
}

/** An odd run of backslashes right before a pipe. */
const ODD_ESCAPED_PIPE = /(?:^|[^\\])\\(?:\\\\)*\|/;

/**
 * Every Markdown line ending. A viewer reads a carriage return as one, so a
 * lone `\r` in code would end the line and let what follows start a block.
 */
const LINE_ENDING = /\r\n?|\n/g;

/**
 * Code as an HTML `<code>` tag with every character but letters, digits and
 * spaces written as a numeric character reference. A table cell's code span
 * loses one backslash before each pipe (GFM's pipe escape), so code with an
 * odd run there has no code-span form; references never split a row, never
 * read as Markdown and keep a linkifier from seeing a domain.
 */
function entityCode(text: string): string {
  const encoded = Array.from(text.replace(LINE_ENDING, ' '), (c) => (/[A-Za-z0-9 ]/.test(c) ? c : `&#${c.codePointAt(0)};${c === '@' ? SPLIT : ''}`)).join('');
  return `<code>${encoded}</code>`;
}

function codeSpan(text: string): string {
  const code = text.replace(LINE_ENDING, ' ');
  if (!code) return '';
  const fence = '`'.repeat(longestBacktickRun(code) + 1);
  // A viewer strips one space from each end of a code span that has both, so
  // those spans get one more; a span that touches a backtick needs one too.
  const pad = code.startsWith('`') || code.endsWith('`')
    || (code.startsWith(' ') && code.endsWith(' ') && code.trim() !== '') ? ' ' : '';
  return `${fence}${pad}${code}${pad}${fence}`;
}

const BLOCK_TAGS = new Set(['P', 'DIV', 'UL', 'OL', 'PRE', 'TABLE', 'HR']);

/** Emphasis waiting for its neighbours, which decide how it can be written. */
interface Emphasis { marker: '*' | '**'; tag: 'em' | 'strong'; inner: string }
type InlinePart = string | Emphasis;

const PUNCTUATION = /[\p{P}\p{S}]/u;
const WHITESPACE = /\s/;

/**
 * Whether `*`/`**` around `inner` pairs as written. A delimiter opens only
 * when the character after it is not whitespace and, if punctuation, follows
 * whitespace or punctuation; closing mirrors that. A `*` next to it would
 * fuse into one run, so that falls back too. Code inside always falls back:
 * marked hides a `*` in a single-backtick code span from emphasis but not one
 * behind a longer fence, so it would close the emphasis inside the code and
 * read the rest of the code as Markdown.
 * `prev`/`next` are '' at a line edge, which counts as whitespace.
 */
function delimitersPair(inner: string, prev: string, next: string): boolean {
  const first = inner[0] ?? '';
  const last = inner[inner.length - 1] ?? '';
  const open = (c: string) => c === '' || WHITESPACE.test(c) || PUNCTUATION.test(c);
  if (!first || inner.includes('`')) return false;
  if (prev === '*' || next === '*') return false;
  if (PUNCTUATION.test(first) && !open(prev)) return false;
  if (PUNCTUATION.test(last) && !open(next)) return false;
  return true;
}

/** Append inline Markdown, keeping two code spans from fusing their fences. */
function appendInline(out: string, part: string): string {
  return out.endsWith('`') && part.startsWith('`') ? `${out} ${part}` : out + part;
}

/**
 * Join inline parts. Emphasis is written as `*`/`**` when CommonMark pairs
 * those delimiters as intended, and as an inline `<em>`/`<strong>` tag when
 * neighbouring text or emphasis would fuse with them or stop them flanking.
 */
function joinInline(parts: readonly InlinePart[]): string {
  let out = '';
  parts.forEach((part, i) => {
    if (typeof part === 'string') { out = appendInline(out, part); return; }
    const after = parts[i + 1];
    // Emphasis next in line starts with a delimiter or a tag; assume `*`.
    const next = after === undefined ? '' : typeof after === 'string' ? after[0] ?? '' : '*';
    const markdown = delimitersPair(part.inner, out.slice(-1), next);
    out = appendInline(out, markdown ? `${part.marker}${part.inner}${part.marker}` : `<${part.tag}>${part.inner}</${part.tag}>`);
  });
  return out;
}

/**
 * Inline Markdown for a run of nodes. Text is escaped per run, not per node,
 * so text split by a tag with no Markdown form (a span, or a tag the
 * sanitizer removed) is escaped as the one string a viewer reads.
 */
function inlineMarkdown(nodes: readonly Node[]): string {
  const parts: InlinePart[] = [];
  let text = '';
  const flush = () => {
    if (text) parts.push(escapeExportText(text));
    text = '';
  };
  const emphasis = (el: Element, marker: Emphasis['marker'], tag: Emphasis['tag']) => {
    const inner = inlineMarkdown(Array.from(el.childNodes));
    // A hard break ending the emphasis moves after it: left inside, its
    // backslash would escape the closing delimiter.
    const tail = /(?:\\\n|\s)+$/.exec(inner)?.[0] ?? '';
    if (inner.startsWith(' ')) text += ' ';
    flush();
    parts.push({ marker, tag, inner: inner.slice(0, inner.length - tail.length).trim() });
    const breaks = tail.match(/\\\n/g) ?? [];
    if (breaks.length) {
      parts.push(...breaks);
    } else if (tail) {
      text += ' ';
    }
  };
  const walk = (node: Node): void => {
    if (node.nodeType === 3) { text += node.nodeValue ?? ''; return; }
    if (node.nodeType !== 1) return;
    const el = node as Element;
    const blank = (el.textContent ?? '').trim() === '';
    switch (el.tagName) {
      case 'STRONG': case 'B':
        if (blank) break;
        emphasis(el, '**', 'strong');
        return;
      case 'EM': case 'I':
        if (blank) break;
        emphasis(el, '*', 'em');
        return;
      case 'CODE':
        if (!el.textContent) return;
        flush();
        parts.push(inlineCode(el.textContent));
        return;
      case 'BR':
        flush();
        parts.push('\\\n');
        return;
      case 'SUP':
        if (el.classList.contains('chat-cite')) {
          flush();
          parts.push(`\\[${escapeExportText((el.textContent ?? '').trim())}\\]`);
          return;
        }
        break;
    }
    el.childNodes.forEach(walk);
  };
  nodes.forEach(walk);
  flush();
  return joinInline(parts);
}

function inlineCode(text: string): string {
  return ODD_ESCAPED_PIPE.test(text) ? entityCode(text) : codeSpan(text);
}

function paragraph(nodes: Node[]): string {
  const inline = inlineMarkdown(nodes);
  const tail = /(?:\\\n|\s)+$/.exec(inline)?.[0] ?? '';
  const text = inline
    .slice(0, inline.length - tail.length)
    .split('\n')
    .map((line) => escapeLineStart(line.trim()))
    .join('\n')
    .trim();
  // Markdown cannot end a paragraph with a break; a trailing backslash would
  // print. One ending break shows nothing, so it is dropped. Two or more show
  // blank lines, so they stay as tags.
  const breaks = tail.match(/\\\n/g)?.length ?? 0;
  return text && breaks > 1 ? text + '<br>'.repeat(breaks) : text;
}

function codeBlock(pre: Element): string {
  const code = (pre.textContent ?? '').replace(LINE_ENDING, '\n').replace(/\n$/, '');
  const lang = /(?:^|\s)language-([\w+-]+)/.exec(pre.querySelector('code')?.className ?? '')?.[1] ?? '';
  const fence = '`'.repeat(Math.max(3, longestBacktickRun(code) + 1));
  return `${fence}${lang}\n${code}\n${fence}`;
}

function listBlock(list: Element, inCell: boolean): string {
  const ordered = list.tagName === 'OL';
  const items = Array.from(list.children).filter((child) => child.tagName === 'LI');
  // A list a paragraph split continues from its `start`. CommonMark list
  // numbers have at most nine digits, so a start it cannot write counts from 1.
  const start = ordered ? (list as HTMLOListElement).start : 1;
  const first = Number.isInteger(start) && start >= 0 && start + items.length - 1 <= 999_999_999 ? start : 1;
  return items.map((item, i) => {
    const marker = ordered ? `${first + i}. ` : '- ';
    const indent = ' '.repeat(marker.length);
    const lines = blockMarkdown(item, inCell).join('\n\n').split('\n');
    return lines.map((line, j) => (j === 0 ? marker + line : line ? indent + line : line)).join('\n');
  }).join('\n');
}

/**
 * A row is one line, so a hard break or a block boundary becomes a space. GFM splits a row on
 * every `|` not preceded by a backslash, even one inside a code span, so a
 * cell's code pipes are escaped too; otherwise the code's tail lands in the
 * next cell as live Markdown. The splitter reads the whole backslash run, so a
 * pipe behind an even run (including none) gets one more backslash.
 */
function tableCell(cell: Element): string {
  return blockMarkdown(cell, true).join(' ').replace(/\\?\n/g, ' ').replace(/(\\*)\|/g, (pipe, slashes: string) => (slashes.length % 2 === 1 ? pipe : `${slashes}\\|`));
}

function tableBlock(table: Element): string {
  const rows = Array.from(table.querySelectorAll('tr')).map((tr) => Array.from(tr.children).map(tableCell));
  if (rows.length === 0) return '';
  const width = Math.max(...rows.map((r) => r.length));
  const line = (cells: string[]) => `| ${Array.from({ length: width }, (_, i) => cells[i] ?? '').join(' | ')} |`;
  return [line(rows[0]!), line(Array(width).fill('---')), ...rows.slice(1).map(line)].join('\n');
}

/**
 * In a table cell, which must stay one line, a code block becomes one code
 * span; the cell's break flattening would otherwise eat the code's own
 * backslashes.
 */
function blockMarkdown(container: Element, inCell = false): string[] {
  const blocks: string[] = [];
  let inline: Node[] = [];
  const flush = () => {
    const text = paragraph(inline);
    if (text) blocks.push(text);
    inline = [];
  };
  for (const node of Array.from(container.childNodes)) {
    const el = node.nodeType === 1 ? node as Element : null;
    if (!el || !BLOCK_TAGS.has(el.tagName)) { inline.push(node); continue; }
    flush();
    let block = '';
    switch (el.tagName) {
      case 'P': block = paragraph(Array.from(el.childNodes)); break;
      case 'DIV':
        if (el.classList.contains('chat-section-header')) {
          const text = paragraph(Array.from(el.childNodes));
          // A model can write this div itself, so its content follows the
          // same emphasis rule as any other bold text.
          block = text ? joinInline([{ marker: '**', tag: 'strong', inner: text }]) : '';
          break;
        }
        blocks.push(...blockMarkdown(el, inCell));
        continue;
      case 'UL': case 'OL': block = listBlock(el, inCell); break;
      case 'PRE': block = inCell ? (el.textContent ? inlineCode(el.textContent.replace(/(?:\r\n?|\n)$/, '')) : '') : codeBlock(el); break;
      case 'TABLE': block = tableBlock(el); break;
      case 'HR': block = '---'; break;
    }
    if (block) blocks.push(block);
  }
  flush();
  return blocks;
}

/**
 * An answer as it goes into the exported Markdown file: rendered and linked
 * exactly as the panel shows it, then written back as Markdown with every
 * text node escaped. Returns the cited numbers too, so the caller lists the
 * same Sources the panel did.
 */
export function exportAnswerMarkdown(content: string, citations: readonly AnalystCitation[]): { markdown: string; cited: number[] } {
  const probe = document.createElement('div');
  setTrustedHtml(probe, renderAnalystMarkdown(content));
  const cited = linkCitationMarkers(probe, citations);
  return { markdown: blockMarkdown(probe).join('\n\n'), cited };
}
