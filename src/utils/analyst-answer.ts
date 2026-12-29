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
import { h, trustedHtml, type TrustedHtml } from './dom-utils';
import {
  CITATION_MARKER_RE,
  citationSupported,
  formatCitationDate,
  readsAsEnglish,
  type AnalystCitation,
} from '../../shared/analyst-citations';

// Local global regex copy so matchAll() / test() never mutate the imported CITATION_MARKER_RE.
const CITATION_MARKER_GLOBAL_RE = new RegExp(CITATION_MARKER_RE.source, 'g');

// Narrow allowlist: text formatting + tables only. No img/a/iframe so
// prompt-injected or hallucinated URLs cannot trigger third-party requests.
export const ANALYST_PURIFY_CONFIG = {
  ALLOWED_TAGS: ['p', 'strong', 'em', 'b', 'i', 'br', 'hr',
    'ul', 'ol', 'li', 'code', 'pre',
    'table', 'thead', 'tbody', 'tr', 'th', 'td',
    'div', 'span'],
  // `start` keeps a numbered list that a paragraph splits counting on (marked
  // writes <ol start="3">). It is a number: it loads nothing.
  ALLOWED_ATTR: ['class', 'start'],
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
  // Post-process before sanitizing, never after: a regex over serialized HTML
  // can match text inside an attribute value (a browser that leaves `<`
  // unescaped there serializes class="<table>" as is), and the tag it inserts
  // ends the attribute. Sanitizing last means DOMPurify has the final say.
  const sanitized = DOMPurify.sanitize(postProcessAnalystHtml(analystMarked.parse(raw) as string), ANALYST_PURIFY_CONFIG);
  return trustedHtml(sanitized as string, 'Chat analyst markdown is sanitized by DOMPurify before insertion');
}

function externalLink(url: string, className: string, label: string): HTMLElement {
  return h('a', { className, href: url, target: '_blank', rel: 'noopener noreferrer' }, label);
}

/**
 * A stretch of an answer's text, in document order. Markers are linked in
 * text nodes only; the other pieces give a marker's sentence the text the
 * server audit reads in the raw Markdown (`citationClaim`): inline code names
 * things ("The `DF-17` is deployed.[1]"), a `<br>` ends its line hard, and
 * bold is marked, because a line that is all bold labels what follows.
 */
interface Piece {
  node: Node;
  text: string;
  linkable: boolean;
}

const BOLD_TAGS = new Set(['STRONG', 'B']);
// The elements whose text is one unit of an answer: a marker is judged
// against the text of its own paragraph, list item, heading or table row.
const BLOCK_TAGS = new Set(['P', 'LI', 'TR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'DIV']);
const HARD_BREAK = '\n\n';

function collectPieces(node: Node, out: Piece[]): void {
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === 3) {
      out.push({ node: child, text: child.nodeValue ?? '', linkable: true });
      continue;
    }
    if (child.nodeType !== 1) continue;
    const tag = (child as Element).tagName;
    if (tag === 'BR' || tag === 'HR') out.push({ node: child, text: HARD_BREAK, linkable: false });
    // A block inside the marker's block (raw HTML in an answer) is cut off from the text around it.
    else if (BLOCK_TAGS.has(tag)) {
      out.push({ node: child, text: HARD_BREAK, linkable: false });
      collectPieces(child, out);
      out.push({ node: child, text: HARD_BREAK, linkable: false });
    }
    else if (tag === 'CODE') out.push({ node: child, text: child.textContent ?? '', linkable: false });
    else if (BOLD_TAGS.has(tag)) {
      out.push({ node: child, text: '**', linkable: false });
      collectPieces(child, out);
      out.push({ node: child, text: '**', linkable: false });
    }
    // A code block is not prose: nothing in it is linked or read.
    else if (tag !== 'PRE') collectPieces(child, out);
  }
}

function trimTrailingBlanks(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === ' ' || text[end - 1] === '\t')) end -= 1;
  return text.slice(0, end);
}

const CELL_TAGS = new Set(['TD', 'TH']);

interface MarkerContext {
  /** The marker's block, or the answer root when it has none. */
  block: Element;
  /** The table cell holding the text, when the block is a table row. */
  cell: Element | null;
}

function markerContext(node: Node, root: Element): MarkerContext {
  let cell: Element | null = null;
  for (let el = node.parentElement; el && el !== root; el = el.parentElement) {
    if (CELL_TAGS.has(el.tagName)) cell = el;
    else if (BLOCK_TAGS.has(el.tagName)) return { block: el, cell: el.tagName === 'TR' ? cell : null };
  }
  return { block: root, cell: null };
}

/**
 * Replace `[n]` markers in rendered answer text with superscript links to
 * the matching citations. Only a single bracketed number is a marker:
 * `[80, 90]` and `[2024]` stay as written. Text inside code is left alone.
 * Returns the cited numbers in first-use order.
 *
 * A marker is dropped (never linked), with the space before it, when its
 * number has no entry, so a turn with no list shows no numbers, and when its
 * sentence does not report what the article's title says (#12013): on
 * 2026-12-06 seven of fifteen suggested-prompt answers linked a fact to an
 * article about something else. That check reads English only, so an answer
 * in another language keeps every listed marker.
 */
export function linkCitationMarkers(root: Element, citations: readonly AnalystCitation[]): number[] {
  const byNumber = new Map(citations.map((c) => [c.n, c]));
  const cited: number[] = [];
  const pieces: Piece[] = [];
  collectPieces(root, pieces);
  const checked = citations.length > 0 && readsAsEnglish(pieces.map((piece) => piece.text).join(' '));
  // The text of each block before the piece being read, and the cell it ended in.
  const read = new Map<Element, { text: string; cell: Element | null }>();

  for (const { node, text: value, linkable } of pieces) {
    const { block, cell } = markerContext(node, root);
    const previous = read.get(block);
    // Cells are joined with a space, or two cells' words would run together.
    const prefix = previous ? `${previous.text}${previous.cell !== cell ? ' ' : ''}` : '';
    read.set(block, { text: prefix + value, cell });
    if (!linkable) continue;

    CITATION_MARKER_GLOBAL_RE.lastIndex = 0;
    if (!CITATION_MARKER_GLOBAL_RE.test(value)) continue;
    CITATION_MARKER_GLOBAL_RE.lastIndex = 0;

    const frag = document.createDocumentFragment();
    let last = 0;
    for (const match of value.matchAll(CITATION_MARKER_GLOBAL_RE)) {
      const start = match.index ?? 0;
      const listed = byNumber.get(Number(match[1]));
      const citation = listed && (!checked || citationSupported(prefix + value.slice(0, start), listed.title, block.tagName === 'TR'))
        ? listed
        : undefined;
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
            // A title keeps its own script's direction inside the list (#12017).
            Object.assign(externalLink(c.url, 'chat-citation-link', c.title), { dir: 'auto' }),
            meta ? h('span', { className: 'chat-citation-meta' }, meta) : null,
          ),
        );
      }),
    ),
  );
}
