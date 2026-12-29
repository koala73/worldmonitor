// /monitor-the-situation/ as the corpus build writes it from the committed
// pulse: every registry crisis filed under a region anchor with its frozen
// HAPI figure, three live sections carrying the pulse's own timestamps, and a
// section with no publishable pulse rendering "No current reading" rather
// than a value.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildChokepointHubRows, buildCorpus, loadCorpusData } from '../scripts/build-crawlable-corpus.mjs';
import { CRISIS_REGIONS, crisisFigure, renderSituationPage } from '../scripts/build-situation-page.mjs';
import { headlinesRecord, situationMarkers, situationSections } from '../scripts/situation-page/sections.mjs';
import { CHOKEPOINT_REGISTRY } from '../src/config/chokepoint-registry.ts';
import { UnpublishableReading } from '../scripts/live-pages/common.mjs';

const SITUATION_SECTIONS = situationSections(CHOKEPOINT_REGISTRY);
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BASE_URL = 'https://www.worldmonitor.app';

let outDir;
let data;
let html;

const tpl = {
  escapeHtml: (value) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
  absoluteUrl: (baseUrl, path) => `${baseUrl}${path}`,
  breadcrumbLd: () => ({ '@type': 'BreadcrumbList' }),
  pageDocument: ({ body, jsonLd }) => `<main>${body}</main>${JSON.stringify(jsonLd)}`,
};

function sectionOf(page, section) {
  const { start, end } = situationMarkers(section);
  const from = page.indexOf(start);
  const to = page.indexOf(end, from);
  assert.ok(from !== -1 && to !== -1, `${section.slug} rendered once`);
  assert.equal(page.indexOf(start, from + 1), -1, `${section.slug} rendered once`);
  return page.slice(from, to);
}

before(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'wm-situation-page-'));
  data = await loadCorpusData({ rootDir: repoRoot });
  await buildCorpus({ rootDir: repoRoot, outDir, baseUrl: BASE_URL });
  html = readFileSync(join(outDir, 'monitor-the-situation', 'index.html'), 'utf8');
});

after(() => rmSync(outDir, { recursive: true, force: true }));

describe('/monitor-the-situation/ build', () => {
  it('publishes the page at its canonical URL with one live section per registry entry', () => {
    assert.match(html, /<link rel="canonical" href="https:\/\/www\.worldmonitor\.app\/monitor-the-situation\/">/);
    assert.match(html, /<h1>Monitor the situation with World Monitor<\/h1>/);
    assert.match(html, /<title>Monitor the Situation: Live Conflict Board \| World Monitor<\/title>/);
    const hubRows = buildChokepointHubRows(data.chokepoints, data.livePulse);
    for (const section of SITUATION_SECTIONS) {
      const rendered = sectionOf(html, section);
      const published = section.published(data.livePulse, { hubRows });
      assert.match(rendered, published ? /Published reading/ : /No current reading/, `${section.slug} matches what the pulse holds`);
      assert.doesNotMatch(rendered, /data-live-at-request/, `${section.slug} is not labelled live at build time`);
      assert.doesNotMatch(rendered, /"@type":"FAQPage"/, `${section.slug} leaves the FAQ to the page`);
    }
    assert.equal(html.split('"@type":"FAQPage"').length, 2, 'exactly one FAQPage on the page');
  });

  it('stamps each published section with its own reading time, not the build time', () => {
    const hubRows = buildChokepointHubRows(data.chokepoints, data.livePulse);
    for (const section of SITUATION_SECTIONS) {
      const published = section.published(data.livePulse, { hubRows });
      if (!published) continue;
      assert.match(sectionOf(html, section), new RegExp(`datetime="${new Date(published.asOf).toISOString()}"`), `${section.slug} carries its reading time`);
    }
  });

  it('files every crisis tracker under a region anchor with its tracker and dashboard links', () => {
    for (const region of CRISIS_REGIONS) {
      assert.match(html, new RegExp(`<section class="region" id="${region.id}">`), `#${region.id} anchor`);
    }
    for (const crisis of data.crises) {
      const card = html.match(new RegExp(`<li class="situation" id="${crisis.slug}">([\\s\\S]*?)</li>`));
      assert.ok(card, `${crisis.slug} card`);
      assert.match(card[1], new RegExp(`href="/crises/${crisis.slug}/"`));
      assert.ok(card[1].includes(`href="${tpl.escapeHtml(crisis.dashboardPath)}"`), `${crisis.slug} dashboard link`);
      const regionSection = html.slice(html.indexOf(`id="${crisis.region}"`), html.indexOf(`id="${crisis.slug}"`));
      assert.doesNotMatch(regionSection, /<section class="region"/, `${crisis.slug} sits inside its own region`);
    }
    const figures = data.crises.filter((crisis) => crisisFigure(data.livePulse.crises?.[crisis.slug]));
    assert.ok(figures.length > 0, 'the committed pulse carries at least one combined figure');
    for (const crisis of figures) {
      const pulse = data.livePulse.crises[crisis.slug];
      assert.ok(html.includes(`${pulse.eventsTotal} recorded events and ${pulse.fatalities} fatalities`), `${crisis.slug} figure`);
    }
  });

  it('names the publisher and every region and tracker it covers before the first section', () => {
    // An answer engine that read only the opening credited a product called
    // "Monitor the Situation" and could not confirm Sudan or Sahel coverage.
    const coverage = html.match(/<p class="coverage">([\s\S]*?)<\/p>/)?.[1] ?? '';
    assert.ok(html.indexOf('<p class="coverage">') < html.indexOf('<h2'), 'coverage is stated above the first section');
    assert.match(coverage, /^World Monitor tracks /);
    for (const region of CRISIS_REGIONS) {
      assert.ok(coverage.includes(region.label), `coverage names ${region.label}`);
    }
    for (const crisis of data.crises) {
      assert.ok(coverage.includes(`href="/crises/${crisis.slug}/">${tpl.escapeHtml(crisis.shortTitle)}</a>`), `coverage links ${crisis.slug}`);
    }
    const description = html.match(/<meta name="description" content="([^"]*)"/)?.[1] ?? '';
    assert.match(description, /World Monitor/);
    assert.doesNotMatch(description, /\bthe the\b/, 'each region name supplies its own article');
    for (const region of CRISIS_REGIONS) {
      assert.ok(description.includes(region.label), `description names ${region.label}`);
    }
    const faqs = [...html.matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)]
      .map((match) => JSON.parse(match[1]))
      .flat()
      .find((node) => node['@type'] === 'FAQPage');
    const covered = faqs.mainEntity.find((entry) => entry.name === 'Which conflicts does World Monitor track?');
    assert.ok(covered, 'the FAQ answers which conflicts are covered');
    for (const crisis of data.crises) {
      assert.ok(covered.acceptedAnswer.text.includes(crisis.shortTitle), `FAQ names ${crisis.shortTitle}`);
    }
  });

  it('links to the live map, the chokepoint hub and the outage tracker, and reaches the page from the hubs', () => {
    for (const href of ['/dashboard', '/chokepoints/', '/tools/internet-outages/', '/crises/', '/countries/', '/agent/']) {
      assert.ok(html.includes(`href="${href}"`), `-> ${href}`);
    }
    for (const hub of ['crises/index.html', 'tools/index.html', 'tools/internet-outages/index.html', 'countries/france/index.html']) {
      assert.ok(readFileSync(join(outDir, hub), 'utf8').includes('href="/monitor-the-situation/"'), `${hub} links the board`);
    }
  });

  it('links the Pentagon Pizza Index from the board and the tools hub', () => {
    const pizza = 'href="/blog/glossary/pentagon-pizza-index/"';
    assert.ok(html.includes(pizza), 'board -> pizza index');
    assert.ok(readFileSync(join(outDir, 'tools/index.html'), 'utf8').includes(pizza), 'tools hub -> pizza index');
  });
});

describe('/monitor-the-situation/ readings', () => {
  it('withholds the combined figure when the pulse holds none', () => {
    assert.equal(crisisFigure(null), null);
    assert.equal(crisisFigure({ state: 'missing' }), null);
    assert.equal(crisisFigure({ state: 'partial', eventsTotal: null, fatalities: null, referencePeriod: 'Mixed reference periods' }), null);
    assert.equal(crisisFigure({ state: 'ready', eventsTotal: '1,111', fatalities: '12', referencePeriod: '2026-10-01' }), '1,111 recorded events and 12 fatalities in the October 2026 HAPI summary');
  });

  it('names the countries missing from a partial combined figure', () => {
    const hubRows = buildChokepointHubRows(data.chokepoints, data.livePulse);
    const crisis = data.crises.find((entry) => entry.coverage.length > 1);
    const [missing] = crisis.coverage;
    const partial = { state: 'partial', eventsTotal: '40', fatalities: '3', referencePeriod: '2026-10-01', missingCountries: [missing.name] };
    const livePulse = { ...data.livePulse, crises: { ...data.livePulse.crises, [crisis.slug]: partial } };
    const page = renderSituationPage({ baseUrl: BASE_URL, lastmod: '2026-10-24', tpl, crises: data.crises, livePulse, hubRows, snapshotPath: 'x.json' });
    const card = page.slice(page.indexOf(`id="${crisis.slug}"`), page.indexOf('</li>', page.indexOf(`id="${crisis.slug}"`)));
    assert.match(card, /40 recorded events and 3 fatalities/);
    assert.ok(card.includes(`Unavailable in this snapshot: ${missing.name}.`), 'the card names the country its count leaves out');
  });

  it('renders "No current reading" and no value for a section without a publishable pulse', () => {
    const hubRows = buildChokepointHubRows(data.chokepoints, data.livePulse);
    const bare = { ...data.livePulse, headlines: [], liveTopics: {} };
    const page = renderSituationPage({ baseUrl: BASE_URL, lastmod: '2026-10-24', tpl, crises: data.crises, livePulse: bare, hubRows, snapshotPath: 'x.json' });
    for (const section of [SITUATION_SECTIONS[0], SITUATION_SECTIONS[2]]) {
      const rendered = sectionOf(page, section);
      assert.match(rendered, /No current reading/);
      assert.doesNotMatch(rendered, /<time /, `${section.slug} prints no timestamp without a reading`);
      assert.doesNotMatch(rendered, /As of /, `${section.slug} states no dated value`);
    }
    assert.match(sectionOf(page, SITUATION_SECTIONS[1]), /Published reading/, 'the chokepoint board still renders from the hub rows');
  });

  it('rejects a digest it cannot publish as current', () => {
    const now = Date.parse('2026-10-24T12:00:00Z');
    const fresh = { generatedAt: '2026-10-24T11:50:00Z', coverage: { state: 'complete' }, categories: { world: { items: [
      { title: 'A', source: 'Reuters', link: 'https://www.reuters.com/a', publishedAt: now - 60_000, importanceScore: 5 },
    ] } } };
    assert.equal(headlinesRecord(fresh, now).rows.length, 1);
    assert.throws(() => headlinesRecord({ ...fresh, generatedAt: '2026-10-24T05:00:00Z' }, now), UnpublishableReading);
    assert.throws(() => headlinesRecord({ ...fresh, coverage: { state: 'unavailable' } }, now), UnpublishableReading);
    assert.throws(() => headlinesRecord({ ...fresh, categories: { world: { items: [{ title: 'No source', link: 'https://x.y/z', publishedAt: now }] } } }, now), UnpublishableReading);
    assert.throws(() => headlinesRecord({ ...fresh, categories: null }, now), UnpublishableReading);
    const outOfRange = { title: 'B', source: 'AP', link: 'https://apnews.com/b', publishedAt: 8.64e15 + 1, importanceScore: 9 };
    const mixed = { ...fresh, categories: { world: { items: [...fresh.categories.world.items, outOfRange] } } };
    assert.deepEqual(headlinesRecord(mixed, now).rows.map((row) => row.title), ['A'], 'an unrepresentable time drops only that headline');
  });
});
