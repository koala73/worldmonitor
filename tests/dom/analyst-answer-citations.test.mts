// @vitest-environment jsdom

import { describe, expect, it } from 'vitest';
import { balanceStreamingMarkdown } from '@/utils/analyst-markdown';
import { ANALYST_PURIFY_CONFIG, buildCitationList, linkCitationMarkers, renderAnalystMarkdown } from '@/utils/analyst-answer';
import { exportAnswerMarkdown } from '@/utils/analyst-export';
import { setTrustedHtml } from '@/utils/dom-utils';
import { CITATION_MARKER_RE, auditCitationMarkers, parseCitations, stripCitationMarkers, trimPartialCitationMarker } from '../../shared/analyst-citations';
import type { AnalystCitation } from '../../shared/analyst-citations';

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
      document.createTextNode('Taiwan chip exports climb: click [1](https://evil.example/a) or [here](javascript:alert(1)). '),
      document.createTextNode('[1]: https://evil.example/def and [9](https://evil.example/9)'),
    );
    linkCitationMarkers(el, CITATIONS);
    expect(hrefs(el).length).toBeGreaterThan(0);
    for (const href of hrefs(el)) expect(href).toBe('https://www.reuters.com/world/asia/chips-1');
  });

  it('the sanitizer config admits no anchor or other navigating element', () => {
    const tags = new Set(ANALYST_PURIFY_CONFIG.ALLOWED_TAGS);
    for (const tag of ['a', 'img', 'iframe', 'form', 'svg', 'use', 'base', 'link', 'script', 'style']) {
      expect(tags.has(tag), tag).toBe(false);
    }
    // `start` is a list number: it loads nothing and browsers ignore a non-numeric value.
    expect(ANALYST_PURIFY_CONFIG.ALLOWED_ATTR).toEqual(['class', 'start']);
  });

  it('continues a numbered list that a paragraph interrupts (#11992)', () => {
    const el = document.createElement('div');
    setTrustedHtml(el, renderAnalystMarkdown('1. First\n2. Second\n\nA note between items.\n\n3. Third\n4. Fourth'));
    const lists = [...el.querySelectorAll('ol')];
    expect(lists.map((ol) => ol.start)).toEqual([1, 3]);
    expect(lists[1]?.textContent).toContain('Third');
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
    const LIST = ['https://www.reuters.com/world/asia/chips-1', 'http://www.bloomberg.com/news/chips-2'];

    const refs = render('Rose.[1] Fell.[2]\n\n[1]: https://evil.example/a\n[2]: https://evil.example/b');
    expect(refs.cited).toEqual([1, 2]);
    expect(hrefs(refs.el)).toEqual(LIST);
    expect(refs.el.innerHTML).not.toContain('evil.example');

    const inline = render('Rose.[1](Reuters) and [2](https://evil.example/c).');
    expect(inline.cited).toEqual([1, 2]);
    expect(hrefs(inline.el)).toEqual(LIST);
    expect(inline.el.textContent).toContain('(Reuters)');

    const full = render('Both.[1][2]\n\n[2]: https://evil.example/d');
    expect(full.cited).toEqual([1, 2]);
    expect(hrefs(full.el)).toEqual(LIST);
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
    expect(hrefs(el)).toEqual(['https://www.reuters.com/world/12']);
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
    '[~~1~~] and [<u>2</u>]',
  ];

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

// #12013: on 2026-12-06 seven of fifteen suggested-prompt answers attached an
// article's number to a fact that article does not report. The titles and
// sentences below are from those answers.
describe('linkCitationMarkers drops a marker whose sentence the article does not report', () => {
  const DOGFOOD: AnalystCitation[] = parseCitations([
    { n: 1, title: 'Update 378 – IAEA Director General Statement on Situation in Ukraine', url: 'https://www.iaea.org/update-378' },
    { n: 2, title: "Israeli military kills chief of Hamas' armed wing in Gaza strike - Reuters", url: 'https://www.reuters.com/hamas-chief' },
    { n: 3, title: 'Gold Rate Today in Bokaro, 06 Dec 2026 - Live 18K, 22K & 24K Gold Prices - Kotak Neo', url: 'https://www.kotakneo.com/gold-bokaro' },
    { n: 4, title: 'CIA chief warns Iran of oil revenue collapse, says Putin may delay Ukraine peace talks until spring - Anadolu Ajansı', url: 'https://www.aa.com.tr/cia-iran' },
  ]);

  function renderWith(markdown: string, citations: readonly AnalystCitation[] = DOGFOOD): { el: HTMLElement; cited: number[] } {
    const el = document.createElement('div');
    setTrustedHtml(el, renderAnalystMarkdown(markdown));
    return { el, cited: linkCitationMarkers(el, citations) };
  }

  it('links the sentence the article reports and drops the two it does not', () => {
    const { el, cited } = renderWith([
      "A drone strike hit Riyadh's Faisaliah Tower, though no injuries were reported.[1]",
      "Israeli forces killed the chief of Hamas' armed wing in a Gaza strike.[2]",
      "Russian airstrikes in Ukraine's Zaporizhzhia wounded at least 24 people.[3]",
    ].join(' '));
    expect(cited).toEqual([2]);
    expect(hrefs(el)).toEqual(['https://www.reuters.com/hamas-chief']);
    expect(el.textContent).toContain('no injuries were reported. Israeli forces');
    expect(el.textContent).toContain('wounded at least 24 people.');
    expect(el.textContent).not.toMatch(/\[\d\]/);
  });

  it('judges a marker on its own sentence, read across inline formatting', () => {
    const { cited } = renderWith(
      "Israeli forces killed the chief of **Hamas'** armed wing in a *Gaza* strike.[2] The S&P 500 fell 1.47% on the day.[2]",
    );
    expect(cited).toEqual([2]);
    const { el } = renderWith("The **CIA** chief warned *Iran* that its oil revenue could collapse.[4] Brent is trading at $91.63.[4]");
    expect(hrefs(el)).toEqual(['https://www.aa.com.tr/cia-iran']);
  });

  it('does not count a heading that shares the paragraph with the sentence', () => {
    // A heading and the line under it are one <p>; "situation" is all the IAEA title shares.
    const filler = 'The picture is mixed and the risks are rising across the region.';
    for (const markdown of [
      `**SITUATION**\nUkraine struck a Russian oil depot overnight.[1] ${filler}`,
      `**SITUATION:** Ukraine struck a Russian oil depot overnight.[1] ${filler}`,
      `- **Situation in Ukraine**\n  Kyiv struck a Russian oil depot overnight.[1] ${filler}`,
    ]) {
      expect(renderWith(markdown).cited, markdown).toEqual([]);
      expect(auditCitationMarkers(markdown, DOGFOOD), markdown).toEqual({ markers: 1, unsupported: 1, unlisted: 0 });
    }
  });

  // Review of #12041: the claim was built from text nodes only, so words in
  // inline code were lost and a <br> was no boundary.
  it('counts the words written in inline code, and still links no marker inside it', () => {
    const missile = parseCitations([{ n: 1, title: 'China deploys DF-17 hypersonic missiles near Taiwan Strait', url: 'https://www.reuters.com/df-17' }]);
    const markdown = 'The `DF-17` is now deployed along the coast.[1] The code path `x[1]` is not a citation.';
    const { el, cited } = renderWith(markdown, missile);
    expect(cited).toEqual([1]);
    expect(hrefs(el)).toEqual(['https://www.reuters.com/df-17']);
    expect(el.querySelectorAll('code')[1]?.textContent).toBe('x[1]');
    expect(auditCitationMarkers(markdown, missile)).toEqual({ markers: 1, unsupported: 0, unlisted: 0 });
  });

  it('a line break inside a paragraph ends the sentence above it', () => {
    const filler = 'The picture is mixed and the risks are rising across the region.';
    for (const markdown of [
      // Two trailing spaces, a backslash, and a literal tag are each a <br>.
      `IAEA statement on Ukraine  \nKyiv struck a Russian oil depot overnight.[1] ${filler}`,
      `IAEA statement on Ukraine\\\nKyiv struck a Russian oil depot overnight.[1] ${filler}`,
      `IAEA statement on Ukraine<br>Kyiv struck a Russian oil depot overnight.[1] ${filler}`,
    ]) {
      const { el, cited } = renderWith(markdown);
      expect(el.querySelector('br'), markdown).not.toBeNull();
      expect(cited, markdown).toEqual([]);
      expect(auditCitationMarkers(markdown, DOGFOOD), markdown).toEqual({ markers: 1, unsupported: 1, unlisted: 0 });
    }
    // The sentence under the break still supports its own marker.
    const { cited } = renderWith(`Regional picture<br>The IAEA director general issued a statement on Ukraine.[1] ${filler}`);
    expect(cited).toEqual([1]);
  });

  // Second review of #12041: the server audit read one source line and the
  // panel one rendered block, so the two could disagree on the same answer.
  it('gives the verdict the server audit gives, across lines, bold and code', () => {
    const filler = 'The picture is mixed and the risks are rising across the region.';
    const cia = 'The CIA chief warned Iran of an oil revenue collapse';
    const cases: Array<[string, number[]]> = [
      // A marker on the line under its sentence, and a sentence wrapped over two lines.
      [`${cia}.\n[4] ${filler}`, [4]],
      [`The CIA chief warned Iran of oil revenue collapse\non Sunday.[4] ${filler}`, [4]],
      // Bold closes the first sentence; the marker belongs to the second.
      [`**${cia}.** The port reopened on Sunday.[4] ${filler}`, []],
      [`**${cia}.**[4] ${filler}`, [4]],
      // A bold label line above the sentence is not part of it.
      [`**CIA and Iran oil revenue**\nThe port reopened on Sunday.[4] ${filler}`, []],
      // A literal <br> breaks; the same letters in code are text.
      [`${cia}<br>The port reopened on Sunday.[4] ${filler}`, []],
      [`The CIA chief warned Iran about \`<br>\` and an oil revenue collapse.[4] ${filler}`, [4]],
      // A list item starts over.
      [`- ${cia}\n- The port reopened on Sunday [4]\n\n${filler}`, []],
      // Raw HTML blocks are blocks: the sentence in one does not support a marker in the next.
      [`Regional picture.\n\n<div>${cia}</div>\n<div>The port reopened on Sunday.[4]</div>\n\n${filler}`, []],
      [`Regional picture.\n\n<div>${cia}</div><div>The port reopened on Sunday.[4]</div>\n\n${filler}`, []],
      [`Regional picture.\n\n<div>${cia}</div>\nThe port reopened on Sunday.[4]\n\n${filler}`, []],
      [`${cia}<hr>The port reopened on Sunday.[4]\n\n${filler}`, []],
      [`Regional picture.\n\n<div>${cia}.[4]</div>\n\n${filler}`, [4]],
      // A tag the sanitizer removes leaves its text in the sentence, and an escaped tag is text.
      [`Regional picture.\n\n<div>${cia} <blockquote>on Sunday.[4]</blockquote></div>\n\n${filler}`, [4]],
      [`${cia} \\<div> on Sunday.[4] ${filler}`, [4]],
      [`${cia} \\<br> on Sunday.[4] ${filler}`, [4]],
    ];
    for (const [markdown, expected] of cases) {
      expect(renderWith(markdown).cited, markdown).toEqual(expected);
      expect(auditCitationMarkers(markdown, DOGFOOD), markdown).toEqual({ markers: 1, unsupported: 1 - expected.length, unlisted: 0 });
    }
  });

  it('judges a list item and a paragraph separately', () => {
    const { el } = renderWith([
      "Israeli forces killed the chief of Hamas' armed wing in Gaza.",
      '',
      '- The strike on the tower in Riyadh caused no injuries [2]',
      "- The killing of the Hamas chief in Gaza raises the risk of retaliation [2]",
    ].join('\n'));
    const items = Array.from(el.querySelectorAll('li'));
    expect(items[0]?.querySelector('a')).toBeNull();
    expect(items[1]?.querySelector('a')?.getAttribute('href')).toBe('https://www.reuters.com/hamas-chief');
  });

  it('keeps a table row that names the article\'s subject and drops one that does not', () => {
    const { el } = renderWith([
      'The table below ranks the countries with the highest risk.',
      '',
      '| Country | Score | Coverage |',
      '| --- | --- | --- |',
      '| Iran | 72.0 | Yes [4] |',
      '| Japan | 31.0 | Yes [4] |',
    ].join('\n'));
    const rows = Array.from(el.querySelectorAll('tbody tr'));
    expect(rows[0]?.querySelector('a')?.getAttribute('href')).toBe('https://www.aa.com.tr/cia-iran');
    expect(rows[1]?.querySelector('a')).toBeNull();
    expect(rows[1]?.textContent).not.toContain('[4]');
  });

  it('lists only the articles whose markers were linked', () => {
    const { cited } = renderWith(
      "A drone strike hit Riyadh's Faisaliah Tower, with no injuries reported.[1] Israeli forces killed the chief of Hamas' armed wing in Gaza.[2]",
    );
    const list = buildCitationList(DOGFOOD, cited);
    expect(Array.from(list?.querySelectorAll('.chat-citation-num') ?? []).map((n) => n.textContent)).toEqual(['2']);
  });

  it('keeps every listed marker in an answer that is not in English', () => {
    const french = parseCitations([{ n: 1, title: 'Hezbollah fires rockets at northern Israel after Beirut strike', url: 'https://www.reuters.com/beirut' }]);
    const { cited } = renderWith("Le Hezbollah a tiré des roquettes sur le nord d'Israël après une frappe sur Beyrouth.[1]", french);
    expect(cited).toEqual([1]);
    const arabic = renderWith('أطلق حزب الله صواريخ على شمال إسرائيل بعد غارة على بيروت.[1]', french);
    expect(arabic.cited).toEqual([1]);
  });

  it('the exported answer drops the same markers', () => {
    const answer = "A drone strike hit Riyadh's Faisaliah Tower, with no injuries reported.[1] Israeli forces killed the chief of Hamas' armed wing in Gaza.[2]";
    const { markdown, cited } = exportAnswerMarkdown(answer, DOGFOOD);
    expect(cited).toEqual([2]);
    expect(markdown).toContain('in Gaza.\\[2\\]');
    expect(markdown).not.toContain('1\\]');
  });
});
