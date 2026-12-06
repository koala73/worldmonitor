import { describe, expect, it } from 'vitest';
import { balanceStreamingMarkdown } from '@/utils/analyst-markdown';
import { ANALYST_PURIFY_CONFIG, buildCitationList, linkCitationMarkers, renderAnalystMarkdown } from '@/utils/analyst-answer';
import { setTrustedHtml } from '@/utils/dom-utils';
import { parseCitations, trimPartialCitationMarker } from '../../shared/analyst-citations';

// #11958: the WM Analyst answer goes through marked + DOMPurify (no <a>
// allowed), then its [n] markers are linked to the server-sent list. Nothing
// the model writes may become an href.

const CITATIONS = parseCitations([
  { n: 1, title: 'Taiwan chip exports climb as export controls tighten', url: 'https://www.reuters.com/world/asia/chips-1', source: 'Reuters', publishedAt: Date.UTC(2026, 11, 5) },
  { n: 2, title: 'Export controls reshape Taiwan supply chain', url: 'http://www.bloomberg.com/news/chips-2', source: 'Bloomberg', publishedAt: Date.UTC(2026, 11, 4) },
  { n: 3, title: 'Unsafe entry', url: 'javascript:alert(1)' },
]);

function render(markdown: string): { el: HTMLElement; cited: number[] } {
  const el = document.createElement('div');
  setTrustedHtml(el, renderAnalystMarkdown(markdown));
  const cited = linkCitationMarkers(el, CITATIONS);
  return { el, cited };
}

function hrefs(el: Element): string[] {
  return Array.from(el.querySelectorAll('a')).map((a) => a.getAttribute('href') ?? '');
}

describe('linkCitationMarkers', () => {
  it('links each [n] to its server entry, in a new tab with noopener noreferrer', () => {
    const { el, cited } = render('**SITUATION**\n\nTaiwan chip exports rose.[1] Supply chains are shifting [2].');
    expect(cited).toEqual([1, 2]);
    const links = Array.from(el.querySelectorAll('sup.chat-cite > a.chat-cite-link'));
    expect(links.map((a) => a.textContent)).toEqual(['1', '2']);
    expect(hrefs(el)).toEqual(['https://www.reuters.com/world/asia/chips-1', 'http://www.bloomberg.com/news/chips-2']);
    for (const a of links) {
      expect(a.getAttribute('target')).toBe('_blank');
      expect(a.getAttribute('rel')).toBe('noopener noreferrer');
    }
    expect(el.textContent).toContain('Taiwan chip exports rose.1 Supply chains are shifting 2.');
  });

  it('links grouped and adjacent markers', () => {
    const { el, cited } = render('Both outlets agree.[1][2] Again [2, 1].');
    expect(cited).toEqual([1, 2]);
    expect(hrefs(el)).toHaveLength(4);
  });

  it('drops a fabricated [9] and a [3] whose entry was rejected, never linking either', () => {
    const { el, cited } = render('Invented claim [9]. Unsafe claim [3]. Real claim.[1]');
    expect(cited).toEqual([1]);
    expect(hrefs(el)).toEqual(['https://www.reuters.com/world/asia/chips-1']);
    expect(el.textContent?.trim()).toBe('Invented claim. Unsafe claim. Real claim.1');
  });

  it('builds every href from the server list, never from the answer text', () => {
    // Text shaped like links the model might write. The sanitizer removes any
    // <a> marked makes of them (ANALYST_PURIFY_CONFIG below); what is left is
    // text, and linking that text may only produce list URLs.
    const el = document.createElement('div');
    el.append(
      document.createTextNode('Click [1](https://evil.example/a) or [here](javascript:alert(1)). '),
      document.createTextNode('[1]: https://evil.example/def and [9](https://evil.example/9)'),
    );
    linkCitationMarkers(el, CITATIONS);
    expect(hrefs(el).length).toBeGreaterThan(0);
    for (const href of hrefs(el)) expect(href).toBe('https://www.reuters.com/world/asia/chips-1');
  });

  it('the sanitizer config admits no anchor or other navigating element', () => {
    // Pinned as config: happy-dom's NodeIterator breaks DOMPurify's walk, so
    // its output under this runner proves nothing (see deduction-purify-config).
    const tags = new Set(ANALYST_PURIFY_CONFIG.ALLOWED_TAGS);
    for (const tag of ['a', 'img', 'iframe', 'form', 'svg', 'use', 'base', 'link', 'script', 'style']) {
      expect(tags.has(tag), tag).toBe(false);
    }
    expect(ANALYST_PURIFY_CONFIG.ALLOWED_ATTR).toEqual(['class']);
  });

  it('leaves markers inside code alone', () => {
    const { el, cited } = render('Inline `arr[1]` and:\n\n```[1]\nvalues[1] = 2\n```\n');
    expect(cited).toEqual([]);
    expect(el.querySelectorAll('a')).toHaveLength(0);
    expect(el.textContent).toContain('arr[1]');
    expect(el.textContent).toContain('values[1] = 2');
  });

  it('with no citations (no articles matched), drops markers and renders no links', () => {
    const el = document.createElement('div');
    setTrustedHtml(el, renderAnalystMarkdown('Rates held steady.[1]'));
    expect(linkCitationMarkers(el, [])).toEqual([]);
    expect(el.querySelectorAll('a')).toHaveLength(0);
    expect(el.textContent?.trim()).toBe('Rates held steady.');
    expect(buildCitationList([], [])).toBeNull();
  });

  it('a partial stream never shows a half-written marker', () => {
    for (const partial of ['Exports rose.[', 'Exports rose.[1', 'Exports rose.[1, ']) {
      const el = document.createElement('div');
      setTrustedHtml(el, renderAnalystMarkdown(balanceStreamingMarkdown(trimPartialCitationMarker(partial))));
      linkCitationMarkers(el, CITATIONS);
      expect(el.textContent?.trim()).toBe('Exports rose.');
      expect(el.innerHTML).not.toContain('[');
    }
  });
});

describe('buildCitationList', () => {
  it('lists only the cited articles, in number order, as safe external links', () => {
    const list = buildCitationList(CITATIONS, [2, 1])!;
    expect(list.querySelector('.chat-citations-label')?.textContent).toBe('Sources');
    const items = Array.from(list.querySelectorAll('li.chat-citation'));
    expect(items.map((li) => li.querySelector('.chat-citation-num')?.textContent)).toEqual(['1', '2']);
    const first = items[0]!.querySelector('a.chat-citation-link')!;
    expect(first.textContent).toBe('Taiwan chip exports climb as export controls tighten');
    expect(first.getAttribute('href')).toBe('https://www.reuters.com/world/asia/chips-1');
    expect(first.getAttribute('target')).toBe('_blank');
    expect(first.getAttribute('rel')).toBe('noopener noreferrer');
    expect(items[0]!.querySelector('.chat-citation-meta')?.textContent).toMatch(/^Reuters · Dec [45]$/);
  });

  it('omits uncited articles and renders nothing when none was cited', () => {
    expect(buildCitationList(CITATIONS, [1])!.querySelectorAll('li')).toHaveLength(1);
    expect(buildCitationList(CITATIONS, [])).toBeNull();
    expect(buildCitationList(CITATIONS, [9])).toBeNull();
  });

  it('renders a hostile title as text, not markup', () => {
    const [hostile] = parseCitations([{ n: 1, title: '<img src=x onerror=alert(1)>', url: 'https://a.example/' }]);
    const list = buildCitationList([hostile!], [1])!;
    expect(list.querySelector('img')).toBeNull();
    expect(list.querySelector('a')?.textContent).toBe('<img src=x onerror=alert(1)>');
  });
});
