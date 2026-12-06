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
 * The numbers an answer cites, decided exactly as the panel decides which
 * markers to link: the answer is rendered and linked off-document. Export
 * uses this so its Sources match what the panel showed.
 */
export function citedInAnswer(content: string, citations: readonly AnalystCitation[]): number[] {
  if (citations.length === 0) return [];
  const probe = document.createElement('div');
  setTrustedHtml(probe, renderAnalystMarkdown(content));
  return linkCitationMarkers(probe, citations);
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
