/**
 * Rendering for WM Analyst answers: Markdown through marked and DOMPurify,
 * then the `[n]` citation markers linked to the server-sent article list
 * (#11958).
 *
 * The sanitizer allows no `a` tag, so nothing the model writes can become a
 * link: a markdown link or a raw URL in the answer stays text. Citation links
 * are built afterwards with DOM APIs, and only from a validated list entry
 * whose number matches the marker.
 */
import { Marked } from 'marked';
import DOMPurify from 'dompurify';
import { postProcessAnalystHtml } from './analyst-markdown';
import { h, setTrustedHtml, trustedHtml, type TrustedHtml } from './dom-utils';
import {
  CITATION_MARKER_RE,
  formatCitationDate,
  type AnalystCitation,
} from '../../shared/analyst-citations';

// Narrow allowlist: text formatting + tables only. No img/a/iframe so
// prompt-injected or hallucinated URLs cannot trigger third-party requests.
export const ANALYST_PURIFY_CONFIG = {
  ALLOWED_TAGS: ['p', 'strong', 'em', 'b', 'i', 'br', 'hr',
    'ul', 'ol', 'li', 'code', 'pre',
    'table', 'thead', 'tbody', 'tr', 'th', 'td',
    'div', 'span'],
  ALLOWED_ATTR: ['class'],
  ALLOW_DATA_ATTR: false,
  // DOMPurify keeps aria-* even when ALLOWED_ATTR omits them; an injected
  // aria-hidden would hide the analysis from screen readers (parity with DeductionPanel).
  ALLOW_ARIA_ATTR: false,
};

/**
 * Markdown for analyst answers: the defaults, except that a citation marker
 * `[n]` is always plain text. Otherwise Markdown reads `[1]` as a link when
 * the model adds a reference definition (`[1]: https://…`) or a target
 * (`[1](Reuters)`), and `![1]` as an image; the sanitizer unwraps or drops
 * those, and the marker is lost.
 */
const analystMarked = new Marked({
  extensions: [{
    name: 'citationMarker',
    level: 'inline',
    start: (src: string) => src.search(/!?\[/),
    tokenizer(src: string) {
      const match = /^!?\[\d{1,2}\]/.exec(src);
      return match ? { type: 'text', raw: match[0], text: match[0] } : undefined;
    },
  }],
});

export function renderAnalystMarkdown(raw: string): TrustedHtml {
  const sanitized = DOMPurify.sanitize(analystMarked.parse(raw) as string, ANALYST_PURIFY_CONFIG);
  return trustedHtml(
    postProcessAnalystHtml(sanitized as string),
    'Chat analyst markdown is sanitized by DOMPurify before insertion',
  );
}

function externalLink(url: string, className: string, label: string): HTMLElement {
  return h('a', { className, href: url, target: '_blank', rel: 'noopener noreferrer' }, label);
}

const SKIP_TAGS = new Set(['CODE', 'PRE']);

function collectTextNodes(node: Node, out: Text[]): void {
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === 3) out.push(child as Text);
    else if (child.nodeType === 1 && !SKIP_TAGS.has((child as Element).tagName)) collectTextNodes(child, out);
  }
}

function trimTrailingBlanks(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === ' ' || text[end - 1] === '\t')) end -= 1;
  return text.slice(0, end);
}

/**
 * Replace `[n]` markers in rendered answer text with superscript links to
 * the matching citations. A number with no entry is dropped (never linked),
 * with the space before it, so a turn with no list shows no numbers. Only a
 * single bracketed number is a marker: `[80, 90]` and `[2024]` stay as
 * written. Text inside code is left alone. Returns the cited numbers in
 * first-use order.
 */
export function linkCitationMarkers(root: Element, citations: readonly AnalystCitation[]): number[] {
  const byNumber = new Map(citations.map((c) => [c.n, c]));
  const cited: number[] = [];
  const textNodes: Text[] = [];
  collectTextNodes(root, textNodes);

  for (const node of textNodes) {
    const value = node.nodeValue ?? '';
    const re = new RegExp(CITATION_MARKER_RE.source, 'g');
    if (!re.test(value)) continue;
    re.lastIndex = 0;

    const frag = document.createDocumentFragment();
    let last = 0;
    for (const match of value.matchAll(re)) {
      const start = match.index ?? 0;
      const citation = byNumber.get(Number(match[1]));
      let before = value.slice(last, start);
      if (!citation) before = trimTrailingBlanks(before);
      if (before) frag.appendChild(document.createTextNode(before));
      if (citation) {
        if (!cited.includes(citation.n)) cited.push(citation.n);
        frag.appendChild(h('sup', { className: 'chat-cite' },
          externalLink(citation.url, 'chat-cite-link', String(citation.n))));
      }
      last = start + match[0].length;
    }
    const rest = value.slice(last);
    if (rest) frag.appendChild(document.createTextNode(rest));
    node.parentNode?.replaceChild(frag, node);
  }
  return cited;
}

/**
 * The "Sources" list under an answer: the cited articles only, in number
 * order, each as its own numbered link with publisher and date. Null when
 * nothing was cited.
 */
export function buildCitationList(citations: readonly AnalystCitation[], cited: readonly number[]): HTMLElement | null {
  const used = citations
    .filter((c) => cited.includes(c.n))
    .sort((a, b) => a.n - b.n);
  if (used.length === 0) return null;
  return h('div', { className: 'chat-citations' },
    h('div', { className: 'chat-citations-label' }, 'Sources'),
    h('ol', { className: 'chat-citations-list' },
      ...used.map((c) => {
        const meta = [c.source, formatCitationDate(c.publishedAt)].filter(Boolean).join(' · ');
        return h('li', { className: 'chat-citation' },
          h('span', { className: 'chat-citation-num' }, `${c.n}`),
          h('span', { className: 'chat-citation-body' },
            externalLink(c.url, 'chat-citation-link', c.title),
            meta ? h('span', { className: 'chat-citation-meta' }, meta) : null,
          ),
        );
      }),
    ),
  );
}

// ---------------------------------------------------------------------------
// Export (#11963)
//
// The exported `.md` file is read in a Markdown viewer, which renders links,
// images and raw HTML the panel never showed. So the export is written from
// the panel's own render, not from the model's raw Markdown: each allowed
// element becomes its Markdown form and every text node is escaped, so the
// only links in the file are the Sources list the caller adds.
// ---------------------------------------------------------------------------

/**
 * Escape text so no viewer reads it as Markdown or HTML: link and image
 * brackets, emphasis, code, raw HTML and autolinks (`<…>`, a bare
 * `scheme://`, `www.` and `user@host`), strikethrough, table pipes and
 * entities. Whitespace collapses to single spaces, as the panel shows it.
 */
export function escapeExportText(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .replace(/[\\`*_[\]<>|~@]/g, '\\$&')
    .replace(/:\/\//g, '\\://')
    .replace(/\b(www)\./gi, '$1\\.')
    .replace(/&(?=#?\w+;)/g, '\\&');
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

/** Escape a block marker (`#`, `-`, `+`, `=`, `1.`) at the start of a line. */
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

function codeSpan(text: string): string {
  const code = text.replace(/\n/g, ' ');
  if (!code) return '';
  const fence = '`'.repeat(longestBacktickRun(code) + 1);
  const pad = code.startsWith('`') || code.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${code}${pad}${fence}`;
}

/** Wrap trimmed content in a delimiter, keeping its outer spaces outside. */
function wrapInline(inner: string, marker: string): string {
  const trimmed = inner.trim();
  if (!trimmed) return inner;
  const lead = inner.startsWith(' ') ? ' ' : '';
  const trail = inner.endsWith(' ') ? ' ' : '';
  return `${lead}${marker}${trimmed}${marker}${trail}`;
}

const BLOCK_TAGS = new Set(['P', 'DIV', 'UL', 'OL', 'PRE', 'TABLE', 'HR']);

function inlineMarkdown(node: Node): string {
  if (node.nodeType === 3) return escapeExportText(node.nodeValue ?? '');
  if (node.nodeType !== 1) return '';
  const el = node as Element;
  const children = () => Array.from(el.childNodes).map(inlineMarkdown).join('');
  switch (el.tagName) {
    case 'STRONG': case 'B': return wrapInline(children(), '**');
    case 'EM': case 'I': return wrapInline(children(), '*');
    case 'CODE': return codeSpan(el.textContent ?? '');
    case 'BR': return '\\\n';
    case 'SUP':
      // A linked citation marker: its number, as the text the Sources list keys on.
      if (el.classList.contains('chat-cite')) return `\\[${(el.textContent ?? '').trim()}\\]`;
      return children();
    default: return children();
  }
}

function paragraph(nodes: Node[]): string {
  return nodes.map(inlineMarkdown).join('')
    .split('\n')
    .map((line) => escapeLineStart(line.trim()))
    .join('\n')
    .trim();
}

function codeBlock(pre: Element): string {
  const code = (pre.textContent ?? '').replace(/\n$/, '');
  const lang = /(?:^|\s)language-([\w+-]+)/.exec(pre.querySelector('code')?.className ?? '')?.[1] ?? '';
  const fence = '`'.repeat(Math.max(3, longestBacktickRun(code) + 1));
  return `${fence}${lang}\n${code}\n${fence}`;
}

function listBlock(list: Element): string {
  const ordered = list.tagName === 'OL';
  const items = Array.from(list.children).filter((child) => child.tagName === 'LI');
  return items.map((item, i) => {
    const marker = ordered ? `${i + 1}. ` : '- ';
    const indent = ' '.repeat(marker.length);
    const lines = blockMarkdown(item).join('\n\n').split('\n');
    return lines.map((line, j) => (j === 0 ? marker + line : line ? indent + line : line)).join('\n');
  }).join('\n');
}

function tableBlock(table: Element): string {
  const rows = Array.from(table.querySelectorAll('tr')).map((tr) =>
    Array.from(tr.children).map((cell) => paragraph(Array.from(cell.childNodes)).replace(/\n/g, ' ')));
  if (rows.length === 0) return '';
  const width = Math.max(...rows.map((r) => r.length));
  const line = (cells: string[]) => `| ${Array.from({ length: width }, (_, i) => cells[i] ?? '').join(' | ')} |`;
  return [line(rows[0]!), line(Array(width).fill('---')), ...rows.slice(1).map(line)].join('\n');
}

/** The Markdown blocks for a container's children, in order. */
function blockMarkdown(container: Element): string[] {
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
          block = text ? `**${text}**` : '';
        } else {
          blocks.push(...blockMarkdown(el));
        }
        break;
      case 'UL': case 'OL': block = listBlock(el); break;
      case 'PRE': block = codeBlock(el); break;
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
