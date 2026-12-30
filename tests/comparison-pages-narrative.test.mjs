// Narrative-depth contract for the /compare/ family (#7743).
//
// The 13 comparison pages already have the containers engines look for.
// This file asserts they also have content: no empty keyword H2s, no
// verbatim paragraph repeats, enough unique prose, and FAQ depth.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Window } from 'happy-dom';

import {
  COMPARISON_PAGES,
  writeComparisonPages,
} from '../scripts/build-comparison-pages.mjs';
import { CHOKEPOINT_REGISTRY } from '../src/config/chokepoint-registry.ts';
import { computeStats } from '../scripts/docs-stats.mjs';

/** Empty keyword H2s were 0 following characters. A real paragraph clears this. */
const MIN_H2_FOLLOWING_CHARS = 80;
const MIN_VS_UNIQUE_PROSE_WORDS = 1200;
const MIN_MULTI_UNIQUE_PROSE_WORDS = 2000;
const MIN_FAQ_COUNT = 8;
const MAX_FAQ_COUNT = 12;
const MIN_DUPLICATE_PARAGRAPH_CHARS = 40;

const VS_SLUGS = new Set([
  'worldmonitor-vs-liveuamap',
  'worldmonitor-vs-acled',
  'worldmonitor-vs-gdelt',
  'worldmonitor-vs-dataminr',
  'worldmonitor-vs-recorded-future',
  'worldmonitor-vs-deepstatemap',
  'worldmonitor-vs-osiris',
  'worldmonitor-vs-crisis24',
  'worldmonitor-vs-factal',
]);

const MULTI_SLUGS = new Set([
  'liveuamap-alternatives',
  'acled-alternatives',
  'crisis24-alternatives',
  'dataminr-alternatives',
  'factal-alternatives',
  'gdelt-alternatives',
  'recorded-future-alternatives',
  'best-geopolitical-risk-dashboards',
  'mcp-servers-for-geopolitical-data',
  'chokepoint-monitoring-tools',
  'free-geopolitical-risk-dashboards',
  'travel-risk-intelligence-vs-assistance',
]);

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function parseDocument(html) {
  const window = new Window();
  window.document.write(html);
  return window.document;
}

function mainEl(html) {
  const main = parseDocument(html).querySelector('main');
  assert.ok(main, 'generated comparison page must have a <main>');
  return main;
}

function normalizeText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function wordCount(value) {
  const text = normalizeText(value);
  if (!text) return 0;
  return text.split(' ').filter(Boolean).length;
}

function h2Sections(main) {
  const headings = [...main.querySelectorAll('h2')];
  return headings.map((heading) => {
    const parts = [];
    let node = heading.nextElementSibling;
    while (node && node.tagName !== 'H2') {
      parts.push(normalizeText(node.textContent));
      node = node.nextElementSibling;
    }
    const following = parts.filter(Boolean).join(' ');
    return {
      heading: normalizeText(heading.textContent),
      following,
      followingChars: following.length,
    };
  });
}

function visibleParagraphs(main) {
  return [...main.querySelectorAll('p')]
    .map((node) => normalizeText(node.textContent).replace(/^Direct answer:\s*/i, ''))
    .filter((text) => text.length >= MIN_DUPLICATE_PARAGRAPH_CHARS);
}

function duplicateParagraphs(main) {
  const counts = new Map();
  for (const text of visibleParagraphs(main)) {
    counts.set(text, (counts.get(text) || 0) + 1);
  }
  return [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([text, count]) => ({ text, count }));
}

function uniqueProseWordCount(html) {
  const main = mainEl(html).cloneNode(true);
  for (const script of main.querySelectorAll('script')) script.remove();
  for (const table of main.querySelectorAll('table')) table.remove();
  const blocks = [...main.querySelectorAll('p, li, h1, h2, h3')]
    .map((node) => normalizeText(node.textContent))
    .filter(Boolean);
  const seen = new Set();
  const unique = [];
  for (const block of blocks) {
    if (seen.has(block)) continue;
    seen.add(block);
    unique.push(block);
  }
  return wordCount(unique.join(' '));
}

function faqQuestions(main) {
  const faqHeading = [...main.querySelectorAll('h2')]
    .find((node) => normalizeText(node.textContent) === 'Frequently asked questions');
  if (!faqHeading) return [];
  const questions = [];
  let node = faqHeading.nextElementSibling;
  while (node && node.tagName !== 'H2') {
    if (node.tagName === 'H3') questions.push(normalizeText(node.textContent));
    node = node.nextElementSibling;
  }
  return questions;
}

const stubTpl = {
  escapeHtml,
  breadcrumbLd() {
    return { '@type': 'BreadcrumbList' };
  },
  pageDocument({ title, description, body, jsonLd }) {
    const graphs = Array.isArray(jsonLd) ? jsonLd : jsonLd ? [jsonLd] : [];
    const scripts = graphs
      .map((graph) => `<script type="application/ld+json">${JSON.stringify(graph)}</script>`)
      .join('');
    return [
      '<!doctype html><html lang="en"><head>',
      `<title>${escapeHtml(title)}</title>`,
      `<meta name="description" content="${escapeHtml(description)}">`,
      scripts,
      '</head><body><main>',
      body,
      '</main></body></html>',
    ].join('');
  },
};

describe('comparison page narrative depth (#7743)', () => {
  let outDir;
  let hubHtml;
  const pages = new Map();

  before(() => {
    outDir = mkdtempSync(join(tmpdir(), 'wm-compare-narrative-'));
    writeComparisonPages({
      outDir,
      baseUrl: 'https://www.worldmonitor.app',
      tpl: stubTpl,
      snapshotDate: '2026-01-17',
    });
    hubHtml = readFileSync(join(outDir, 'compare', 'index.html'), 'utf8');
    for (const page of COMPARISON_PAGES) {
      pages.set(
        page.slug,
        readFileSync(join(outDir, 'compare', page.slug, 'index.html'), 'utf8'),
      );
    }
  });

  after(() => {
    if (outDir) rmSync(outDir, { recursive: true, force: true });
  });

  it('covers the 21 child pages plus the hub', () => {
    assert.equal(COMPARISON_PAGES.length, 21);
    assert.equal(VS_SLUGS.size + MULTI_SLUGS.size, 21);
    for (const page of COMPARISON_PAGES) {
      assert.ok(
        VS_SLUGS.has(page.slug) || MULTI_SLUGS.has(page.slug),
        page.slug + ' must be classified as vs-* or multi-product',
      );
    }
  });

  it('discloses a topic-specific method, coverage, cadence and dated snapshot on all 13 pages (#7868)', () => {
    const providerCount = computeStats().sourceAttribution.providerCount.toLocaleString('en-US');
    const methods = new Set();
    for (const [slug, html] of [['hub', hubHtml], ...pages]) {
      const main = mainEl(html);
      const sections = h2Sections(main).filter(({ heading }) => heading === 'How World Monitor measures this');
      assert.equal(sections.length, 1, `${slug} needs exactly one measurement section`);
      const copy = sections[0].following;
      assert.ok(wordCount(copy) >= 120 && wordCount(copy) <= 180, `${slug}: ${wordCount(copy)} method words`);
      assert.match(copy, /GDELT|UCDP|AISStream|Feodo|USGS/, `${slug} must name upstream feeds`);
      assert.match(copy, /minute|hour|daily|weekly|monthly|stream/i, `${slug} must describe cadence`);
      assert.ok(copy.includes(`${providerCount} active providers`), `${slug} must use reconciled coverage`);
      const heading = [...main.querySelectorAll('h2')].find((node) => node.textContent === sections[0].heading);
      const firstParagraph = heading.nextElementSibling.textContent;
      assert.ok(!methods.has(firstParagraph), `${slug} must have its own method explanation`);
      methods.add(firstParagraph);
      const snapshot = main.querySelector('[data-measurement-snapshot]');
      assert.equal(snapshot?.querySelector('time')?.getAttribute('datetime'), '2026-01-17');
      assert.match(snapshot.textContent, /2026-01-17/, `${slug} must show the capture date, not publication date`);
      const expectedPath = slug === 'chokepoint-monitoring-tools' ? '/chokepoints/status.json' : '/country-instability-index/cii-ranking.json';
      assert.equal(snapshot.querySelector('a').getAttribute('href'), expectedPath);
      assert.ok(main.querySelector('a[href="/sources/"]'), `${slug} must link the source catalog`);
      if (slug === 'chokepoint-monitoring-tools') {
        for (const source of ['AISStream', 'IMF PortWatch', 'NGA']) assert.ok(copy.includes(source));
        assert.ok(copy.includes(`${CHOKEPOINT_REGISTRY.length} maritime chokepoints`));
        assert.match(copy, /6 hours/);
        const statusLinks = [...main.querySelectorAll('[data-chokepoint-status-links] a')].map((a) => a.getAttribute('href'));
        assert.ok(statusLinks.includes('/chokepoints/strait-of-hormuz/'), 'chokepoint comparison must link the Hormuz status page');
        assert.ok(statusLinks.includes('/chokepoints/'), 'chokepoint comparison must link the chokepoint hub');
      } else {
        assert.equal(main.querySelector('[data-chokepoint-status-links]'), null, `${slug} must not carry chokepoint status links`);
      }
    }
  });

  it('gives every H2 following content, including keyword headings', () => {
    const documents = [
      ['hub', hubHtml],
      ...[...pages.entries()],
    ];
    const empty = [];
    for (const [label, html] of documents) {
      const main = mainEl(html);
      for (const section of h2Sections(main)) {
        if (section.followingChars < MIN_H2_FOLLOWING_CHARS) {
          empty.push(`${label} H2 "${section.heading}" (${section.followingChars} chars)`);
        }
      }
    }
    assert.deepEqual(empty, [], 'empty or stub H2s:\n' + empty.join('\n'));
  });

  it('does not print the same paragraph twice on a page', () => {
    const duplicates = [];
    for (const [slug, html] of pages) {
      for (const dup of duplicateParagraphs(mainEl(html))) {
        duplicates.push(`${slug} repeats (${dup.count}×): ${dup.text.slice(0, 80)}`);
      }
    }
    for (const dup of duplicateParagraphs(mainEl(hubHtml))) {
      duplicates.push(`hub repeats (${dup.count}×): ${dup.text.slice(0, 80)}`);
    }
    assert.deepEqual(duplicates, [], 'verbatim repeats:\n' + duplicates.join('\n'));
  });

  it('replaces the Why-we-win block with copy that is not the Direct answer', () => {
    for (const [slug, html] of pages) {
      const main = mainEl(html);
      const lede = normalizeText(main.querySelector('p.lede')?.textContent);
      if (COMPARISON_PAGES.find((page) => page.slug === slug).layout === 'shortlist') {
        // The shortlist opens on a ranked intro instead of a Direct answer and
        // explains the #1 placement inside the ranking, not in a Why-we-win H2.
        assert.match(lede, /World Monitor/, slug + ' intro must name the #1 entry');
        continue;
      }
      const whyHeading = [...main.querySelectorAll('h2')]
        .find((node) => normalizeText(node.textContent).startsWith('Why World Monitor wins'));
      assert.ok(whyHeading, slug + ' must keep the Why-we-win H2');
      const whyBody = normalizeText(whyHeading.nextElementSibling?.textContent);
      assert.ok(whyBody.length > 40, slug + ' Why-we-win body must have prose');
      assert.notEqual(
        whyBody,
        lede.replace(/^Direct answer:\s*/, ''),
        slug + ' must not reuse the Direct answer under Why-we-win',
      );
    }
  });

  it('expands each child FAQ to 8–12 visible questions with matching FAQPage JSON-LD', () => {
    for (const page of COMPARISON_PAGES) {
      const html = pages.get(page.slug);
      const main = mainEl(html);
      const questions = faqQuestions(main);
      assert.ok(
        questions.length >= MIN_FAQ_COUNT && questions.length <= MAX_FAQ_COUNT,
        page.slug + ' FAQ count must be 8–12, got ' + questions.length,
      );
      assert.equal(
        new Set(questions.map((question) => question.toLowerCase())).size,
        questions.length,
        page.slug + ' FAQ questions must be unique',
      );
      const faqLd = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
        .map(([, raw]) => JSON.parse(raw))
        .find((entry) => entry['@type'] === 'FAQPage');
      assert.equal(
        faqLd?.mainEntity?.length,
        questions.length,
        page.slug + ' FAQPage JSON-LD must match visible questions',
      );
    }
  });

  it('keeps the do-not-publish phrases off generated pages', () => {
    const forbidden = /cyber-only|CC-BY-NC|myACLED free tier|Daily event coding|six figures|\$100K|\$300K|Liveuamap[^.]*no public API/i;
    assert.doesNotMatch(hubHtml, forbidden, 'hub');
    for (const [slug, html] of pages) {
      assert.doesNotMatch(html, forbidden, slug);
    }
  });

  it('helps hub readers choose a comparison without exposing publishing internals', () => {
    const main = mainEl(hubHtml);
    assert.equal(
      normalizeText(main.querySelector('p.lede')?.textContent),
      'Compare tools for conflict monitoring, country risk, shipping disruption, and live geopolitical data. Review their prices, data coverage, update frequency, API access, and limitations, then open a detailed comparison for your use case.',
    );

    const howToChoose = h2Sections(main)
      .find((section) => section.heading === 'How to choose a comparison');
    assert.ok(howToChoose, 'hub must include practical selection guidance');
    assert.match(
      howToChoose.following,
      /Start with the task you need to complete\. Compare tools with the same criteria, then consult the named vendor's current documentation for the capabilities that matter to you\./,
    );

    const choices = [
      ['global multi-domain monitoring', 'best-geopolitical-risk-dashboards'],
      ['structured historical conflict research', 'worldmonitor-vs-acled'],
      ['Ukraine frontline detail', 'worldmonitor-vs-deepstatemap'],
      ['programmatic API or MCP access', 'mcp-servers-for-geopolitical-data'],
      ['monitoring versus travel assistance', 'travel-risk-intelligence-vs-assistance'],
    ];
    for (const [need, slug] of choices) {
      const page = COMPARISON_PAGES.find((candidate) => candidate.slug === slug);
      assert.ok(page, `${slug} must remain in the comparison registry`);
      assert.match(howToChoose.following, new RegExp(`${need}[^.]*${page.h1}`, 'i'));
      assert.ok(
        main.querySelector(`a.card[href="${page.path}"]`),
        `${page.h1} must remain available in the hub navigation`,
      );
    }

    const changedCopy = [
      normalizeText(main.querySelector('p.lede')?.textContent),
      howToChoose.following,
    ].join(' ');
    assert.doesNotMatch(
      changedCopy,
      /questions engines|extractable|search[- ]engine|URL construction|vs-\* URLs|content generation|linked (?:product documentation|source links)/i,
    );

    const sections = new Map(h2Sections(main).map((section) => [section.heading, section.following]));
    assert.ok(main.querySelector('table'), 'hub must retain the master comparison matrix');
    assert.ok(sections.get('What we concede on purpose'), 'hub must retain named limitations');
    assert.match(sections.get('How these figures were checked') ?? '', /checked on 5 September 2026/);
    assert.match(
      sections.get('How these figures were checked') ?? '',
      /confirm the current price or capability in the named vendor's documentation before you buy/i,
    );
    assert.doesNotMatch(
      sections.get('How these figures were checked') ?? '',
      /linked vendor page/i,
    );
    assert.match(
      howToChoose.following,
      /Check the detailed comparison's dated methodology, then confirm the current price or capability with the vendor because both can change\./,
    );
  });

  it('keeps every compare document title within 60 characters', () => {
    const expectedTitle = new Map([
      ['hub', 'Compare World Monitor vs Liveuamap, ACLED, GDELT and More'],
      ['worldmonitor-vs-acled', 'World Monitor vs ACLED | World Monitor'],
      ['worldmonitor-vs-dataminr', 'World Monitor vs Dataminr | World Monitor'],
      ['worldmonitor-vs-recorded-future', 'World Monitor vs Recorded Future | World Monitor'],
    ]);
    const expectedMeta = new Map([
      ['hub', 'Compare World Monitor with Liveuamap, ACLED, GDELT, Dataminr, Recorded Future, and more: one master matrix, honest concessions, and FAQs.'],
      ['worldmonitor-vs-acled', "World Monitor vs ACLED: no-signup live conflict monitoring next to ACLED's coded-event data, compared on access tiers, latency, API and licensing."],
      ['worldmonitor-vs-dataminr', 'A Dataminr alternative with published prices: World Monitor vs Dataminr on alert latency, data domains, API access and cost, and where Dataminr wins.'],
      ['worldmonitor-vs-recorded-future', 'Recorded Future alternatives compared: World Monitor, Flare and MISP on price transparency, public access, domains covered and open-source licensing.'],
    ]);
    const expectedH1 = new Map([
      ['hub', 'Compare World Monitor'],
      ['worldmonitor-vs-acled', 'World Monitor vs ACLED'],
      ['worldmonitor-vs-dataminr', 'World Monitor vs Dataminr'],
      ['worldmonitor-vs-recorded-future', 'World Monitor vs Recorded Future'],
    ]);
    for (const [slug, html] of [['hub', hubHtml], ...pages]) {
      const document = parseDocument(html);
      const title = document.querySelector('title')?.textContent ?? '';
      assert.ok(
        [...title].length <= 60,
        `${slug} document title must be at most 60 characters, got ${[...title].length}: ${title}`,
      );
      if (!expectedTitle.has(slug)) continue;
      assert.equal(title, expectedTitle.get(slug));
      assert.equal(
        document.querySelector('meta[name="description"]')?.getAttribute('content'),
        expectedMeta.get(slug),
      );
      assert.equal(normalizeText(mainEl(html).querySelector('h1')?.textContent), expectedH1.get(slug));
    }
  });

  it('puts unique prose in the word-count bands from the GEO audit', () => {
    for (const page of COMPARISON_PAGES) {
      const words = uniqueProseWordCount(pages.get(page.slug));
      const min = VS_SLUGS.has(page.slug)
        ? MIN_VS_UNIQUE_PROSE_WORDS
        : MIN_MULTI_UNIQUE_PROSE_WORDS;
      assert.ok(
        words >= min,
        `${page.slug} unique prose must be >= ${min} words, got ${words}`,
      );
    }
  });

  it('includes workflow grid, numbered buying criteria, and per-profile Pros/Cons/Best-for/Skip-if on non-shortlist pages', () => {
    for (const page of COMPARISON_PAGES) {
      if (page.layout === 'shortlist') continue;
      const main = mainEl(pages.get(page.slug));
      const workflowGrid = main.querySelector('table[data-workflow-grid]');
      assert.ok(workflowGrid, `${page.slug} must render a workflow quick-pick grid`);
      assert.ok(workflowGrid.querySelectorAll('tbody tr').length >= 3, `${page.slug} workflow grid needs >= 3 rows`);

      const criteria = main.querySelectorAll('ol[data-selection-criteria] > li');
      assert.ok(criteria.length >= 4, `${page.slug} needs >= 4 numbered buying criteria`);

      const evalLists = [...main.querySelectorAll('ul[data-profile-eval]')];
      assert.equal(
        evalLists.length,
        page.competitorProfiles.length,
        `${page.slug} must render Pros/Cons/Fit/Skip-if for every profile`,
      );
      for (const list of evalLists) {
        const text = normalizeText(list.textContent);
        for (const label of ['Pros:', 'Cons:', 'Best for:', 'Skip if:']) {
          assert.ok(text.includes(label), `${page.slug} profile evaluation missing "${label}"`);
        }
      }
    }
  });

  it('dates the OSIRIS page to the 2 December 2026 check and keeps dashes out of that copy', () => {
    const html = pages.get('worldmonitor-vs-osiris');
    assert.ok(html, 'worldmonitor-vs-osiris must render');
    assert.doesNotMatch(html, /[\u2013\u2014]/);
    const main = mainEl(html);
    const text = normalizeText(main.textContent);
    assert.match(text, /2 December 2026/);
    assert.match(text, /MIT/);
    assert.match(text, /0 ships/);
    assert.match(text, /15 curated conflict zones|15 zones/);
    assert.match(text, /keyless/);
    const methodology = h2Sections(main).find((section) => section.heading === 'How these figures were checked');
    assert.match(methodology?.following ?? '', /2 December 2026/);
    const page = COMPARISON_PAGES.find((candidate) => candidate.slug === 'worldmonitor-vs-osiris');
    assert.equal(page.capabilityCheckedOn, '2 December 2026');
  });
});
