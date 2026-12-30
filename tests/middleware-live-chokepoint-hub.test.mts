import { after, afterEach, before, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import middleware from '../middleware';
import { buildCorpus } from '../scripts/build-crawlable-corpus.mjs';
import { CHOKEPOINT_REGISTRY } from '../src/config/chokepoint-registry';

// The hub is built from the weekly pulse. Without a request-time swap it kept
// quoting the Nov 30 snapshot (Hormuz 90) while the live score was 85. These
// tests run the real corpus build so the middleware is held to the markup the
// build actually writes.

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const HUB_URL = 'https://www.worldmonitor.app/chokepoints/';
const BUILT_URL = `${HUB_URL}?wm-built=1`;
let outDir = '';
let builtHub = '';

before(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'wm-hub-live-'));
  await buildCorpus({ rootDir: repoRoot, outDir, baseUrl: 'https://www.worldmonitor.app' });
  builtHub = readFileSync(join(outDir, 'chokepoints/index.html'), 'utf8');
});

after(() => {
  if (outDir) rmSync(outDir, { recursive: true, force: true });
});

afterEach(() => mock.restoreAll());

function statusPayload({ hormuz = 85, other = 15, fetchedAt = new Date(Date.now() - 60_000).toISOString(), drop = '' } = {}) {
  return {
    fetchedAt,
    upstreamUnavailable: false,
    chokepoints: CHOKEPOINT_REGISTRY.filter((entry) => entry.id !== drop).map((entry) => {
      const score = entry.id === 'hormuz_strait' ? hormuz : other;
      return {
        id: entry.id,
        disruptionScore: score,
        status: score >= 50 ? 'red' : score >= 20 ? 'yellow' : 'green',
        congestionLevel: entry.id === 'hormuz_strait' ? 'low' : 'normal',
        activeWarnings: 0,
        navigationalWarningsAvailable: true,
        aisDisruptions: 0,
        aisSnapshotAvailable: true,
        description: '',
        transitSummary: { dataAvailable: false },
      };
    }),
  };
}

function stubFetch(status: () => Response) {
  mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes('/api/supply-chain/v1/get-chokepoint-status')) return status();
    if (url === BUILT_URL) {
      return new Response(builtHub, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8', etag: 'W/"built"', 'last-modified': 'Mon, 30 Nov 2026 07:26:37 GMT' },
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
}

function hubRequest(): Request {
  return new Request(HUB_URL, {
    headers: { accept: 'text/html,*/*;q=0.8', 'user-agent': 'Mozilla/5.0 (compatible; OAI-SearchBot/1.0)' },
  });
}

function ldNodes(html: string) {
  return [...html.matchAll(/<script type="application\/ld\+json">([^<]*)<\/script>/g)].map((match) => JSON.parse(match[1]!));
}

function hormuzCells(html: string) {
  const row = html.match(/<tr data-hub-row><td><a href="\/chokepoints\/strait-of-hormuz\/">.*?<\/tr>/)?.[0] ?? '';
  return {
    score: row.match(/data-hub-score value="([^"]*)"/)?.[1],
    status: row.match(/data-hub-status>([^<]*)</)?.[1],
    congestion: row.match(/data-hub-congestion>([^<]*)</)?.[1],
  };
}

function hubHead(html: string) {
  const meta = (attribute: string, key: string) => html.match(new RegExp(`<meta ${attribute}="${key}" content="([^"]*)">`))?.[1];
  return {
    title: html.match(/<title>([^<]*)<\/title>/)?.[1],
    description: meta('name', 'description'),
    ogTitle: meta('property', 'og:title'),
    ogDescription: meta('property', 'og:description'),
    twitterTitle: meta('name', 'twitter:title'),
    twitterDescription: meta('name', 'twitter:description'),
    lede: html.match(/<p class="lede">([^<]*)<\/p>/)?.[1],
  };
}

describe('live chokepoint hub', () => {
  it('the built hub states its weekly pulse in every place the swap covers', () => {
    assert.match(hormuzCells(builtHub).score ?? '', /^\d+$/, 'built hub must render a numeric Hormuz score');
    assert.match(builtHub, /<!--wm-live:chokepoint-hub-->/);
    assert.match(builtHub, /<!--wm-live:chokepoint-hub-source-->/);
    assert.equal((builtHub.match(/<tr data-hub-row>/g) ?? []).length, CHOKEPOINT_REGISTRY.length);

    const head = hubHead(builtHub);
    for (const [field, value] of Object.entries(head)) {
      assert.ok(value, `built hub must render ${field}`);
      assert.doesNotMatch(value, /\blive\b/i, `built hub ${field} must not claim live status`);
      assert.match(value, /\d{4}-\d{2}-\d{2}/, `built hub ${field} must state the snapshot date`);
    }
    const builtCollection = ldNodes(builtHub).find((node) => node['@type'] === 'CollectionPage');
    assert.doesNotMatch(builtCollection.description, /\blive\b/i);
    assert.match(builtCollection.description, /\d{4}-\d{2}-\d{2}/);
  });

  it('serves the current reading in the table, FAQ answers, source line and JSON-LD', async () => {
    const builtScore = hormuzCells(builtHub).score!;
    // Pick live scores distinct from the committed capture's Hormuz score so
    // the swap is always observable regardless of what weekly pulse is committed.
    const liveHormuzScore = builtScore === '85' ? 80 : 85;
    const otherScore = builtScore === '15' ? 10 : 15;
    assert.notEqual(builtScore, String(liveHormuzScore));
    const fetchedAt = new Date(Date.now() - 60_000).toISOString();
    stubFetch(() => Response.json(statusPayload({ hormuz: liveHormuzScore, other: otherScore, fetchedAt })));
    const response = await middleware(hubRequest());
    assert.ok(response instanceof Response);
    const html = await response.text();

    assert.equal(response.headers.get('x-wm-live-page'), 'chokepoint-hub');
    assert.equal(response.headers.get('etag'), null);
    assert.equal(response.headers.get('last-modified'), null);
    assert.equal(response.headers.get('cache-control'), 'public, max-age=300, must-revalidate');

    const head = hubHead(html);
    assert.equal(head.title, 'Maritime Chokepoints: Live Shipping Status | World Monitor');
    assert.equal(head.ogTitle, head.title);
    assert.equal(head.twitterTitle, head.title);
    assert.match(head.description ?? '', /^Live status of the 13 maritime chokepoints,/);
    assert.equal(head.ogDescription, head.description);
    assert.equal(head.twitterDescription, head.description);
    assert.equal(head.lede, head.description);

    assert.deepEqual(hormuzCells(html), { score: String(liveHormuzScore), status: 'Red', congestion: 'Low' });
    assert.match(html, /<caption>Live chokepoint status reading updated /);
    assert.match(html, new RegExp(`<p>The live [^<]+ reading gives the highest disruption score to Strait of Hormuz, at ${liveHormuzScore}\\/100\\.`));
    assert.match(html, /in this reading all 13 waterways publish an AIS congestion reading/);
    assert.match(html, /Sources: World Monitor live chokepoint status reading \(/);
    assert.doesNotMatch(html, /weekly pulse snapshot and World Monitor chokepoint registry\. Published/);
    assert.doesNotMatch(html, new RegExp(`\\b${builtScore}/100`), 'no trace of the built Hormuz score remains');

    const nodes = ldNodes(html);
    const faq = nodes.find((node) => node['@type'] === 'FAQPage');
    assert.match(faq.mainEntity[0].acceptedAnswer.text, new RegExp(`Strait of Hormuz, at ${liveHormuzScore}\\/100`));
    const list = nodes.find((node) => String(node['@id']).endsWith('#status-list'));
    assert.equal(list.name, 'Live maritime chokepoint status');
    const hormuz = list.itemListElement.find((element: { name: string }) => element.name === 'Strait of Hormuz');
    const properties = Object.fromEntries(hormuz.item.additionalProperty.map((property: { name: string; value: unknown }) => [property.name, property.value]));
    assert.deepEqual(properties, { 'Disruption score': liveHormuzScore, Status: 'Red', 'AIS congestion': 'Low' });
    assert.equal(list.itemListElement.length, CHOKEPOINT_REGISTRY.length);

    const collection = nodes.find((node) => node['@type'] === 'CollectionPage');
    assert.equal(collection.description, head.description);
    assert.deepEqual(collection.mainEntity, { '@id': list['@id'] });
    assert.equal(collection.dateModified, fetchedAt);

    // The Dataset describes the frozen weekly download (status.json), so it
    // keeps its snapshot name and dates, never calls itself live, and no
    // longer claims the live list.
    const builtDataset = ldNodes(builtHub).find((node) => String(node['@id']).endsWith('#status-dataset'));
    const dataset = nodes.find((node) => String(node['@id']).endsWith('#status-dataset'));
    assert.doesNotMatch(dataset.description, /\blive\b/i);
    assert.equal(builtDataset.mainEntity['@id'], list['@id']);
    assert.equal(dataset.mainEntity, undefined);
    const { mainEntity: _builtMain, ...builtRest } = builtDataset;
    assert.deepEqual(dataset, builtRest);
  });

  for (const [name, status] of [
    ['a failed reading', () => new Response('upstream down', { status: 503 })],
    ['a reading missing one waterway', () => Response.json(statusPayload({ drop: 'suez' }))],
    ['a stale reading', () => Response.json(statusPayload({ fetchedAt: new Date(Date.now() - 72 * 3_600_000).toISOString() }))],
    ['a score that disagrees with its status band', () => Response.json({ ...statusPayload(), chokepoints: statusPayload().chokepoints.map((row) => (row.id === 'hormuz_strait' ? { ...row, status: 'green' } : row)) })],
  ] as const) {
    it(`serves the built hub unchanged on ${name}`, async () => {
      stubFetch(status);
      const response = await middleware(hubRequest());
      assert.ok(response instanceof Response);
      assert.equal(await response.text(), builtHub);
      assert.equal(response.headers.get('x-wm-live-page'), null);
    });
  }
});
