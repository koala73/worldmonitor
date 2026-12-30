#!/usr/bin/env node
/**
 * The title and description of every page an SEO experiment freezes, rendered
 * offline from fixed inputs, and a comparison with the heads recorded when the
 * experiment was registered (#12620).
 *
 *   node --import tsx scripts/seo-frozen-heads.mjs --capture <experiment-id>
 *
 * Request-time heads come from the same functions middleware.ts calls, one
 * sample per branch, because most live-page retitles never touch the built
 * page. Built heads come from the corpus build with the test pulse, and their
 * numbers and months are masked, so a weekly data refresh is not a retitle.
 */
import { createHash } from 'node:crypto';
import { globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse as parseYaml } from 'yaml';

import { GLOSSARY_TERMS } from '../blog-site/src/data/glossary.ts';
import { glossaryHead } from '../blog-site/src/lib/glossary-head.ts';
import { CHOKEPOINT_REGISTRY } from '../src/config/chokepoint-registry.ts';
import { buildCorpus, countryMetaDescription } from './build-crawlable-corpus.mjs';
import { chokepointHubHead, replaceChokepointHubHead } from './chokepoint-hub-live.mjs';
import { replaceChokepointAnswerHead } from './crawlable-chokepoint-live.mjs';
import { chokepointAnswerHead } from './crawlable-live-tools.mjs';
import { isMainModule } from './lib/main-module.mjs';
import { classifyUrl } from './lib/seo-url-taxonomy.mjs';
import { replaceLiveTopicHead } from './live-pages/common.mjs';
import { LIVE_TOPIC_PAGES } from './live-pages/index.mjs';
import { PIZZA_INDEX_PAGE_PATH, pizzaIndexLiveMeta } from './live-pages/pentagon-pizza-index.mjs';
import { MIN_REGISTER_COUNTRIES } from './live-pages/travel-advisories.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REGISTER_PATH = 'docs/research/seo-ai-visibility/experiments.json';
const PINS_PATH = 'docs/research/seo-ai-visibility/frozen-heads.json';
const PULSE_FIXTURE = 'tests/fixtures/crawlable-live-pulse-fixture.json';
const NOW = Date.parse('2026-01-16T12:00:00Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const FETCHED = { fetchedAt: NOW - MINUTE, dataAvailable: true };

const STATIONS = {
  denver: { locationName: 'Denver, CO', country: 'United States', source: 'RADIATION_SOURCE_EPA_RADNET', value: 95 },
  tokyo: { locationName: 'Tokyo', country: 'Japan', source: 'RADIATION_SOURCE_SAFECAST', value: 60 },
  // Long enough that the description drops the network names to fit.
  longName: { locationName: 'A monitoring station with a long published name', country: 'Japan', source: 'RADIATION_SOURCE_SAFECAST', value: 99 },
};

function radiation(severity, ageMs, stations = ['denver']) {
  return {
    ...FETCHED,
    observations: stations.map((station) => ({
      ...STATIONS[station], unit: 'nSv/h', observedAt: NOW - ageMs, severity: `RADIATION_SEVERITY_${severity}`,
    })),
  };
}

function fearGreed(cnn) {
  return { seededAt: new Date(NOW - HOUR).toISOString(), compositeScore: 56.8, compositeLabel: 'Neutral', vix: 19.99, ...cnn };
}

function outages(endedAt, countries = ['Namibia']) {
  return {
    ...FETCHED,
    outages: countries.map((country) => ({
      country, severity: 'OUTAGE_SEVERITY_TOTAL', detectedAt: NOW - 48 * HOUR, endedAt, description: '',
    })),
  };
}

function earthquake(place) {
  return { earthquakes: [{ place, magnitude: 6.2, depthKm: 35, occurredAt: NOW - HOUR }] };
}

function debt(source) {
  return {
    seededAt: new Date(NOW - HOUR).toISOString(),
    entries: [{ iso3: 'USA', debtUsd: 39.5e12, gdpUsd: 30e12, debtToGdp: 128.7, perSecondRate: 84_737, baselineTs: NOW, source }],
  };
}

// As many destinations as a register needs to publish, half of them rated differently.
function advisories() {
  const row = (source, sourceCountry, country, level) => ({
    source, sourceCountry, country, level, title: country, link: `https://example.gov/${country}`, pubDate: '',
  });
  return {
    ...FETCHED,
    advisories: [],
    registerLevels: Array.from({ length: MIN_REGISTER_COUNTRIES }, (_, index) => {
      const country = String.fromCharCode(65 + Math.floor(index / 26), 65 + (index % 26));
      return [
        row('US State Dept', 'US', country, index % 2 ? 'do-not-travel' : 'normal'),
        row('Australia DFAT Smartraveller', 'AU', country, 'normal'),
      ];
    }).flat(),
  };
}

// One payload per wording a liveMeta can serve, read through the page's own
// record(). Fallbacks for a title over 60 characters are left out where no real
// reading is that long. A page that gains a liveMeta without a row here fails
// the render.
const LIVE_SAMPLES = Object.freeze({
  'fear-and-greed-index': [fearGreed({ cnnFearGreed: 18, cnnLabel: 'Extreme Fear' }), fearGreed({}), fearGreed({ vix: null })],
  'internet-outages': [
    outages(0), outages(0, ['Namibia', 'Cuba']),
    outages(NOW - 24 * HOUR), outages(NOW - 24 * HOUR, ['Democratic Republic of the Congo']), { ...FETCHED, outages: [] },
  ],
  'prediction-markets': [{
    ...FETCHED,
    markets: [{ title: 'Will it happen?', yesPrice: 0.145, volume: 74_529_597, source: 'MARKET_SOURCE_POLYMARKET' }],
  }],
  'national-debt-clock': [debt('IMF WEO 2027'), debt('IMF WEO 2027 + US Treasury FiscalData')],
  'travel-advisory-map': [advisories()],
  'radiation-monitor': [
    radiation('ELEVATED', HOUR), radiation('ELEVATED', 48 * HOUR), radiation('NORMAL', HOUR), radiation('NORMAL', 48 * HOUR),
    radiation('ELEVATED', HOUR, ['denver', 'tokyo']), radiation('ELEVATED', 48 * HOUR, ['denver', 'longName']),
  ],
  'earthquake-tracker': [
    earthquake('20 km S of Coastal Trench'), earthquake('120 km south-southeast of a trench with a long published name'),
  ],
});

const decodeEntities = (text) => text
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

const maskData = (text) => text
  .replace(/\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\b(?=\s+\d)/g, '<month>')
  .replace(/\d[\d,.]*\d|\d/g, '#');

function pageHead(html, path) {
  const title = html.match(/<title>([^<]*)<\/title>/)?.[1];
  const description = html.match(/<meta name="description" content="([^"]*)">/)?.[1];
  if (title === undefined || description === undefined) throw new Error(`${path}: no title or meta description in the built page`);
  return { title: decodeEntities(title), description: decodeEntities(description) };
}

const masked = ({ title, description }) => ({ title: maskData(title), description: maskData(description) });

/**
 * The head middleware.ts serves after writing `head` into the built page. Its
 * rewriters keep the built head when a tag is missing or repeated (#12619), so
 * a head that did not land is an error here.
 */
export function servedHead(html, head, rewrite, path) {
  const served = pageHead(rewrite(html, head) ?? html, path);
  if (served.title !== head.title || served.description !== head.description) {
    throw new Error(`${path}: the built page would not take its request-time head ${JSON.stringify(head)}`);
  }
  return served;
}

// A country without an instability score is described by its resilience
// standing, which a weekly refresh can change, and by whichever wording fits the
// length. So every standing is rendered, from a fixed rank.
function countryHeads(head) {
  if (!/## of #|low-confidence|unpublished/.test(head.description)) return [head];
  const name = head.description.split(/ country risk| risk and resilience| risk profile| risk:/)[0];
  return [{ rank: 100, rankedCount: 170 }, { lowConfidence: true }, {}]
    .map((standing) => ({ ...head, description: countryMetaDescription({ name, ...standing }) }));
}

async function corpusHeads(live) {
  const outDir = mkdtempSync(join(tmpdir(), 'wm-frozen-heads-'));
  try {
    await buildCorpus({ rootDir: ROOT, outDir, livePulseSnapshotPath: PULSE_FIXTURE, now: NOW });
    return globSync('**/index.html', { cwd: outDir }).map((file) => {
      const path = `/${file.split('\\').join('/').replace(/index\.html$/, '')}`;
      const html = readFileSync(join(outDir, file), 'utf8');
      const head = masked(pageHead(html, path));
      const { heads = [], rewrite } = live.get(path) ?? {};
      return [path, [
        ...(path.startsWith('/countries/') ? countryHeads(head) : [head]),
        ...heads.map((row) => servedHead(html, row, rewrite, path)),
      ]];
    });
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

function sourceHead(fields, path) {
  const title = fields.metaTitle ?? fields.title;
  if (!title || !fields.description) throw new Error(`${path}: no title or description in its source`);
  return { title, description: fields.description };
}

/** A post's or guide's head, from its front matter parsed as the blog build parses it. */
export function frontMatterHead(markdown, path) {
  return sourceHead(parseYaml(markdown.split(/^---$/m)[1] ?? '') ?? {}, path);
}

// The blog is an Astro build, so its heads are read from the fields the
// templates print. Only the glossary template's rules are shared; a change to
// another template is not seen.
function blogHeads() {
  const read = (file) => readFileSync(join(ROOT, file), 'utf8');
  const content = (dir, prefix) => globSync('**/*.md', { cwd: join(ROOT, dir) }).map((file) => {
    const path = `${prefix}${file.split('\\').join('/').replace(/\.md$/, '')}/`;
    return [path, [frontMatterHead(read(join(dir, file)), path)]];
  });
  const indexes = [['/blog/', 'index'], ['/blog/glossary/', 'glossary/index'], ['/blog/guides/', 'guides/index']]
    .map(([path, file]) => {
      const props = read(`blog-site/src/pages/${file}.astro`).match(/<Base\b([^>]*)>/)?.[1] ?? '';
      const fields = [...props.matchAll(/\b(title|metaTitle|description)="([^"]*)"/g)].map(([, key, value]) => [key, value]);
      return [path, [sourceHead(Object.fromEntries(fields), path)]];
    });
  const glossary = GLOSSARY_TERMS.map((term) => {
    const path = `/blog/glossary/${term.slug}/`;
    const live = path === PIZZA_INDEX_PAGE_PATH ? [pizzaIndexLiveMeta({ level: 3, label: 'Elevated Activity' })] : [];
    return [path, [masked(glossaryHead(term)), ...live]];
  });
  return [
    ...indexes,
    ...glossary,
    ...content('blog-site/src/content/blog', '/blog/posts/'),
    ...content('blog-site/src/content/guides', '/blog/'),
  ];
}

/** Request-time heads of the corpus pages, each with the function middleware.ts writes them with. */
function liveHeads() {
  const pulse = JSON.parse(readFileSync(join(ROOT, PULSE_FIXTURE), 'utf8')).chokepoints.suez;
  return new Map([
    ...LIVE_TOPIC_PAGES.filter((page) => page.liveMeta).map((page) => {
      const samples = LIVE_SAMPLES[page.slug];
      if (!samples) throw new Error(`${page.path} has a liveMeta and no sample: add one per wording to LIVE_SAMPLES`);
      return [page.path, { heads: samples.map((payload) => page.liveMeta(page.record(payload, NOW))), rewrite: replaceLiveTopicHead }];
    }),
    ['/chokepoints/', { heads: [chokepointHubHead({ count: CHOKEPOINT_REGISTRY.length, live: true })], rewrite: replaceChokepointHubHead }],
    ['/chokepoints/strait-of-hormuz/', {
      heads: [chokepointAnswerHead({ displayName: 'Strait of Hormuz', pulse })],
      rewrite: (html, head) => replaceChokepointAnswerHead(html, { ...head, dateModified: pulse.asOf.slice(0, 10) }),
    }],
  ]);
}

/** Map of page path to every head it can serve: built first, then request-time. */
export async function renderHeads() {
  const heads = new Map();
  const live = liveHeads();
  for (const [path, rows] of [...await corpusHeads(live), ...blogHeads()]) {
    for (const head of rows) {
      if (!head?.title || !head.description || /undefined|NaN/.test(`${head.title} ${head.description}`)) {
        throw new Error(`${path}: broken head ${JSON.stringify(head)}`);
      }
    }
    heads.set(path, rows.map(({ title, description }) => ({ title, description })));
  }
  for (const path of live.keys()) if (!heads.has(path)) throw new Error(`${path}: has a request-time head and no built page`);
  return heads;
}

export function headDigest(rows) {
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 12);
}

export const pageFamily = (path) => classifyUrl(`https://www.worldmonitor.app${path}`).family;

/** The pages an experiment freezes: its own, then its control family. */
export function experimentPaths(experiment, heads) {
  return [...heads.keys()].filter((path) => {
    const family = pageFamily(path);
    return family === experiment.controlFamily
      || (experiment.pages ? experiment.pages.includes(path) : family === experiment.family);
  }).sort();
}

/** The pages and families of an experiment that renderHeads cannot render. */
export function unrenderedScopes(experiment, heads) {
  const families = new Set([...heads.keys()].map(pageFamily));
  return [
    ...(experiment.pages?.filter((path) => !heads.has(path)) ?? [experiment.family].filter((family) => !families.has(family))),
    ...[experiment.controlFamily].filter((family) => !families.has(family)),
  ];
}

function isFrozen(experiment, today) {
  return experiment.status === 'active' && experiment.shippedAt <= today && today <= experiment.freezeUntil;
}

/**
 * Every frozen page whose head differs from the recorded one. `headChanges` in
 * the register replaces a recorded digest, so a deliberate change needs a dated,
 * referenced note there. A page added to a family later is not frozen.
 */
export function findHeadDrift({ register, pins, heads, today }) {
  return register.experiments.filter((experiment) => isFrozen(experiment, today)).flatMap((experiment) => {
    const pinned = pins.experiments[experiment.id]?.heads;
    if (!pinned) return [{ experiment: experiment.id, path: null, digest: null, rows: null }];
    const expected = Object.assign({}, pinned, ...(experiment.headChanges ?? []).map((change) => change.heads));
    return Object.entries(expected).flatMap(([path, digest]) => {
      const rows = heads.get(path) ?? null;
      const current = rows && headDigest(rows);
      return current === digest ? [] : [{ experiment: experiment.id, path, digest: current, rows }];
    });
  });
}

export function describeHeadDrift(drift, { register, today }) {
  return [...new Set(drift.map((row) => row.experiment))].map((id) => {
    const rows = drift.filter((row) => row.experiment === id);
    if (rows[0].path === null) return `${id} freezes pages but has no recorded heads. Run: node --import tsx scripts/seo-frozen-heads.mjs --capture ${id}`;
    const { freezeUntil } = register.experiments.find((experiment) => experiment.id === id);
    const entry = {
      date: today,
      ref: '#<pull request or issue>',
      note: '<what changed, why it could not wait, and how the readout must treat the page>',
      heads: Object.fromEntries(rows.map((row) => [row.path, row.digest])),
    };
    return [
      `${id} freezes these titles and descriptions until ${freezeUntil}:`,
      ...rows.map((row) => `  ${row.path} now serves ${row.rows ? JSON.stringify(row.rows) : 'no page'}`),
      `Hold the change until after ${freezeUntil}. If it cannot wait, add this to "headChanges" on that experiment in ${REGISTER_PATH}:`,
      JSON.stringify(entry, null, 2),
    ].join('\n');
  }).join('\n\n');
}

const readJson = (path) => JSON.parse(readFileSync(join(ROOT, path), 'utf8'));
const readRegister = () => readJson(REGISTER_PATH);
export const readPins = () => readJson(PINS_PATH);

async function capture(id) {
  const experiment = readRegister().experiments.find((row) => row.id === id);
  if (!experiment) throw new Error(`no experiment ${id} in ${REGISTER_PATH}`);
  const pins = readPins();
  if (pins.experiments[id]) throw new Error(`${id} already has recorded heads. Record a change in its headChanges instead.`);
  const heads = await renderHeads();
  const missing = unrenderedScopes(experiment, heads);
  if (missing.length > 0) throw new Error(`${id}: no rendered page for ${missing.join(', ')}. Teach renderHeads to render it first.`);
  pins.experiments[id] = {
    capturedOn: new Date().toISOString().slice(0, 10),
    heads: Object.fromEntries(experimentPaths(experiment, heads).map((path) => [path, headDigest(heads.get(path))])),
  };
  writeFileSync(join(ROOT, PINS_PATH), `${JSON.stringify(pins, null, 2)}\n`);
  console.log(`${id}: recorded ${Object.keys(pins.experiments[id].heads).length} heads`);
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const [flag, id] = process.argv.slice(2);
  if (flag !== '--capture' || !id) {
    console.error('Usage: node --import tsx scripts/seo-frozen-heads.mjs --capture <experiment-id>');
    process.exit(2);
  }
  await capture(id);
}
