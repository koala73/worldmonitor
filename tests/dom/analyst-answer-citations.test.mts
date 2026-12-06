import { describe, expect, it } from 'vitest';
import { balanceStreamingMarkdown } from '@/utils/analyst-markdown';
import { ANALYST_PURIFY_CONFIG, buildCitationList, linkCitationMarkers, renderAnalystMarkdown } from '@/utils/analyst-answer';
import { exportAnswerMarkdown } from '@/utils/analyst-export';
import { setTrustedHtml } from '@/utils/dom-utils';
import { CITATION_MARKER_RE, parseCitations, stripCitationMarkers, trimPartialCitationMarker } from '../../shared/analyst-citations';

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

  it('links adjacent markers; a bracketed list is text, not a marker', () => {
    const { el, cited } = render('Both outlets agree.[1][2] Again [2, 1].');
    expect(cited).toEqual([1, 2]);
    expect(hrefs(el)).toHaveLength(2);
    expect(el.textContent).toContain('Again [2, 1].');
  });

  it('keeps bracketed figures and ranges, with a citation list and without one', () => {
    const answer = 'Support sits in a range [80, 90] this week, band [55, 65]% and CI [1, 3].';
    const withList = render(answer);
    expect(withList.cited).toEqual([]);
    expect(withList.el.querySelectorAll('a')).toHaveLength(0);
    expect(withList.el.textContent?.trim()).toBe(answer);
    const el = document.createElement('div');
    setTrustedHtml(el, renderAnalystMarkdown(answer));
    expect(linkCitationMarkers(el, [])).toEqual([]);
    expect(el.textContent?.trim()).toBe(answer);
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

  it('a reference definition or link target after a marker cannot swallow the citation', () => {
    // Markdown would turn [1] into a link to the model's own URL, which the
    // sanitizer then unwraps to a bare "1". The marker must stay a marker.
    // Only the marker anchors are checked: a bare URL still autolinks, and
    // removing that <a> is the sanitizer's job, which happy-dom cannot run
    // (see the config pin above).
    const markerHrefs = (el: Element) => Array.from(el.querySelectorAll('sup.chat-cite > a')).map((a) => a.getAttribute('href'));
    const LIST = ['https://www.reuters.com/world/asia/chips-1', 'http://www.bloomberg.com/news/chips-2'];

    const refs = render('Rose.[1] Fell.[2]\n\n[1]: https://evil.example/a\n[2]: https://evil.example/b');
    expect(refs.cited).toEqual([1, 2]);
    expect(markerHrefs(refs.el)).toEqual(LIST);
    expect(refs.el.innerHTML).not.toContain('evil.example');

    const inline = render('Rose.[1](Reuters) and [2](https://evil.example/c).');
    expect(inline.cited).toEqual([1, 2]);
    expect(markerHrefs(inline.el)).toEqual(LIST);
    expect(inline.el.textContent).toContain('(Reuters)');

    const full = render('Both.[1][2]\n\n[2]: https://evil.example/d');
    expect(full.cited).toEqual([1, 2]);
    expect(markerHrefs(full.el)).toEqual(LIST);
    expect(full.el.innerHTML).not.toContain('evil.example');

    // After "!", Markdown would read an image instead.
    for (const answer of ['Exports surged![1]\n\n[1]: https://evil.example/e', 'Exports surged![1](Reuters)']) {
      const image = render(answer);
      expect(image.cited, answer).toEqual([1]);
      expect(image.el.textContent).toContain('Exports surged!');
      expect(image.el.innerHTML).not.toContain('evil.example');
    }

    // Two-digit markers too.
    const twelve = parseCitations([{ n: 12, title: 'Twelfth', url: 'https://www.reuters.com/world/12' }]);
    const el = document.createElement('div');
    setTrustedHtml(el, renderAnalystMarkdown('Rose.[12]\n\n[12]: https://evil.example/f'));
    expect(linkCitationMarkers(el, twelve)).toEqual([12]);
    expect(markerHrefs(el)).toEqual(['https://www.reuters.com/world/12']);
  });

  it('with no citations (no articles matched), drops markers and renders no links', () => {
    const el = document.createElement('div');
    setTrustedHtml(el, renderAnalystMarkdown('Rates held steady.[1] Range [80, 90] in [2024].'));
    expect(linkCitationMarkers(el, [])).toEqual([]);
    expect(el.querySelectorAll('a')).toHaveLength(0);
    expect(el.textContent?.trim()).toBe('Rates held steady. Range [80, 90] in [2024].');
    expect(buildCitationList([], [])).toBeNull();
  });

  it('a partial stream never shows a half-written marker', () => {
    for (const partial of ['Exports rose.[', 'Exports rose.[1', 'Exports rose.[12', 'Exports rose.\\[1']) {
      const el = document.createElement('div');
      setTrustedHtml(el, renderAnalystMarkdown(balanceStreamingMarkdown(trimPartialCitationMarker(partial))));
      linkCitationMarkers(el, CITATIONS);
      expect(el.textContent?.trim()).toBe('Exports rose.');
      expect(el.innerHTML).not.toContain('[');
    }
  });
});

describe('history stripping and export agree with the panel', () => {
  // The panel decides which markers are links. History stripping must remove
  // every one of them (so no stale [n] reaches the next turn), and export must
  // list exactly the sources the panel showed.
  const FIXTURES = [
    'Fact.[1]\n\n<div>\n[2]\n</div>',
    '<div>[1]</div>\n\nFact.[1]',
    '\\[1\\] foo Fact.[2]',
    '<div>\n[2]\n</div>\n\nFact.[1]',
    '`fn[1](x)` Claim.[2]',
    '`callbacks[1](x)` Claim.[2]',
    'See [1](https://example.com) and fact.[2]',
    '| Fact | Source |\n|---|---|\n| Rose | [2] |',
    '> Quoted.[1]\n\n- Item.[2]',
    'Inline `arr[1]` and:\n\n```\nvalues[2] = 2\n```\n\nEnd [1].',
    '    indented [1]\n\nProse.[2]',
    'Range [80, 90] and fact.[1]',
    '&#91;1&#93; and fact.[2]',
    'A.[[1]2] B.[1 [2]]',
    'Fact.[1]\n\n[1]: https://example.com/a',
    'Rose.[1](Reuters) and fact.[2]',
  ];

  // Brackets around emphasis or inline HTML ('[~~1~~]', '[<u>2</u>]') become
  // a marker only once the sanitizer unwraps the tag, which happy-dom cannot
  // run. Their stripping is pinned in tests/analyst-citations.test.mts, and
  // the panel side was checked in Chromium.
  it.each(FIXTURES)('stripping removes every marker the panel links: %s', (answer) => {
    expect(render(answer).cited.length).toBeGreaterThan(0);
    expect(render(stripCitationMarkers(answer)).cited).toEqual([]);
  });

  it.each(FIXTURES)('export cites exactly what the panel linked: %s', (answer) => {
    expect(exportAnswerMarkdown(answer, CITATIONS).cited).toEqual(render(answer).cited);
  });

  it('a stripped answer keeps no text that the next turn could read as a marker', () => {
    for (const answer of FIXTURES) {
      const stripped = stripCitationMarkers(answer);
      expect([...stripped.matchAll(CITATION_MARKER_RE)].map((m) => m[0])).toEqual([]);
    }
  });

  it('export cites nothing without a list', () => {
    expect(exportAnswerMarkdown('Fact.[1]', []).cited).toEqual([]);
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
