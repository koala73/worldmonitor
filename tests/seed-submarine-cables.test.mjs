import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CABLE_REGIONS,
  declareRecords,
  fetchSubmarineCables,
  simplifyRouteSegments,
  validate,
} from '../scripts/seed-submarine-cables.mjs';

const ORIGINALS = {
  fetch: globalThis.fetch,
  setTimeout: globalThis.setTimeout,
  log: console.log,
  warn: console.warn,
};

beforeEach(() => {
  console.log = () => {};
  console.warn = () => {};
  globalThis.setTimeout = (callback, ms, ...args) => {
    if (ms === 150) {
      queueMicrotask(() => callback(...args));
      return 0;
    }
    return ORIGINALS.setTimeout(callback, ms, ...args);
  };
});

afterEach(() => {
  globalThis.fetch = ORIGINALS.fetch;
  globalThis.setTimeout = ORIGINALS.setTimeout;
  console.log = ORIGINALS.log;
  console.warn = ORIGINALS.warn;
});

function installSubmarineCableFetchMock({ malformedDetail, geoFeatures = [] }) {
  const detailIds = [];

  globalThis.fetch = async (url) => {
    const href = String(url);
    if (href.endsWith('/cable/cable-geo.json')) {
      return Response.json({ features: geoFeatures });
    }
    if (href.endsWith('/landing-point/landing-point-geo.json')) {
      return Response.json({ features: [] });
    }
    if (href.includes('/cable/')) {
      const id = href.split('/').pop().replace('.json', '');
      detailIds.push(id);
      if (malformedDetail(id)) {
        return new Response('<!DOCTYPE html><html>blocked</html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      return Response.json({
        name: id,
        landing_points: [],
        owners: [],
        rfs_year: null,
      });
    }
    throw new Error(`Unexpected URL: ${href}`);
  };

  return { detailIds };
}

describe('seed-submarine-cables strategic slug list', () => {
  const allIds = CABLE_REGIONS.flatMap(r => r.ids);

  it('has no duplicate slugs across regions', () => {
    const seen = new Set();
    const dupes = [];
    for (const id of allIds) {
      if (seen.has(id)) dupes.push(id);
      seen.add(id);
    }
    assert.deepEqual(dupes, [], `duplicate cable slug(s): ${dupes.join(', ')}`);
  });

  it('uses only well-formed lowercase-kebab slugs', () => {
    const bad = allIds.filter(id => !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id));
    assert.deepEqual(bad, [], `malformed cable slug(s): ${bad.join(', ')}`);
  });

  it('drops the dead unityeac-pacific slug in favour of unity', () => {
    // TeleGeography split the combined "Unity/EAC-Pacific" cable; the old slug
    // now returns HTTP 200 with the SPA's HTML shell (not a 404) — the <!DOCTYPE
    // parse failure that broke the static-ref bundle before #4516 tolerated
    // per-cable fetch failures.
    assert.equal(allIds.includes('unityeac-pacific'), false, 'unityeac-pacific is a dead slug');
    assert.equal(allIds.includes('unity'), true, 'unity is the live replacement slug');
  });
});

describe('seed-submarine-cables detail fetch resilience', () => {
  it('skips a malformed individual detail response when the validation floor still passes', async () => {
    const state = installSubmarineCableFetchMock({
      malformedDetail: (id) => id === 'marea',
    });

    const data = await fetchSubmarineCables();

    assert.ok(state.detailIds.length > 80, 'test should cover the full strategic cable list');
    assert.equal(data.cables.length, state.detailIds.length - 1);
    assert.equal(data.cables.some(cable => cable.id === 'marea'), false);
    assert.equal(validate(data), true);
    assert.equal(declareRecords(data), data.cables.length);
  });

  it('throws when malformed detail responses drop the payload below the validation floor', async () => {
    const state = installSubmarineCableFetchMock({
      malformedDetail: () => true,
    });

    await assert.rejects(
      fetchSubmarineCables(),
      (err) => err instanceof Error
        && err.message.startsWith('Fetched 0/')
        && err.message.includes('below minimum')
        && err.message.includes('failed details:'),
    );
    assert.ok(state.detailIds.length > 80, 'test should cover the full strategic cable list');
  });
});

describe('Submarine-Cables declares a bundle slot it can actually be given (#6799)', () => {
  // seed-bundle-static-ref admits a section only when its DECLARED worst case
  // (timeoutMs + KILL_GRACE_MS) fits the budget still left on the tick — the
  // runner decides before running, so the declaration is all it has to go on.
  //
  // That makes the timeout a reservation, not a ceiling drawn down on use, and
  // over-declaring is a real cost: Submarine-Cables asked for 300s to do ~141s
  // of work, so with 293s left it was refused by 17 seconds and its key was
  // never written at all. Under-declaring is the opposite failure and just as
  // bad — Arms-Suppliers declared 450s for ~547s of work and burned its whole
  // fetch deadline on every run.
  //
  // So this is two-sided: the declaration must cover the measured runtime, and
  // its reservation must still fit the budget that realistically remains.
  //
  // Measured 2026-08-17 against submarinecablemap.com. Note the seeder fetches
  // the CURATED list (CABLE_REGIONS), not the 702 cables in all.json — 86 ids,
  // 18 batches of 5 at ~0.97s, plus ~5s for cable-geo.json (739KB) and
  // landing-point-geo.json (360KB).
  const MEASURED_RUNTIME_S = 22;
  const KILL_GRACE_S = 10;
  // What is left of the 570s budget once Arms-Suppliers has run at its measured
  // ~277s. The ceiling is expressed against this rather than as a ratio because
  // the harm from over-declaring is the absolute reservation, not the multiple.
  const BUDGET_REMAINING_S = 293;

  const root = join(dirname(fileURLToPath(import.meta.url)), '..');

  it('covers the measured run and still fits the budget that remains', () => {
    const bundle = readFileSync(join(root, 'scripts/seed-bundle-static-ref.mjs'), 'utf8');
    const row = /label: 'Submarine-Cables'[^}]*timeoutMs:\s*([\d_]+)/.exec(bundle);
    assert.ok(row, 'seed-bundle-static-ref must declare a Submarine-Cables timeoutMs');
    const declaredS = Number(row[1].replace(/_/g, '')) / 1000;

    assert.ok(
      declaredS >= MEASURED_RUNTIME_S,
      `declared ${declaredS}s is below the measured ${MEASURED_RUNTIME_S}s — the section would be `
      + 'killed mid-run, which is how Arms-Suppliers burned its deadline every tick',
    );
    assert.ok(
      declaredS + KILL_GRACE_S <= BUDGET_REMAINING_S,
      `declared ${declaredS}s reserves ${declaredS + KILL_GRACE_S}s, more than the `
      + `${BUDGET_REMAINING_S}s left after Arms-Suppliers. The bundle admits on the declaration, `
      + 'so a reservation this size locks the section out of every tick (#6799).',
    );
  });

  it('the curated list is what sets that runtime, not all.json', () => {
    // If the seeder ever switched to the full catalogue the measurement above
    // would be ~6x optimistic and the slot too small, so pin what it iterates.
    const ids = CABLE_REGIONS.flatMap((region) => region.ids);
    assert.ok(ids.length > 80 && ids.length < 200, `curated list is ${ids.length} ids`);
  });
});

describe('submarine cable MultiLineString route geometry (#11901)', () => {
  it('preserves separate MultiLineString segments instead of joining branches across land', () => {
    const branchA = [
      [-17.4, 14.7], [-18.2, 18.0], [-17.5, 22.0], [-15.6, 28.0], [-9.3, 38.7],
    ];
    const branchB = [
      [32.3, 31.3], [35.7, 27.4], [39.2, 21.5], [43.2, 11.6], [54.2, 17.1],
    ];
    const simplified = simplifyRouteSegments([branchA, branchB]);
    assert.equal(simplified.length, 2, 'must keep disconnected branches as separate segments');
    assert.deepEqual(simplified[0][0], [-17.4, 14.7]);
    assert.deepEqual(simplified[0][simplified[0].length - 1], [-9.3, 38.7]);
    assert.deepEqual(simplified[1][0], [32.3, 31.3]);
    assert.deepEqual(simplified[1][simplified[1].length - 1], [54.2, 17.1]);
  });

  it('keeps curved routes finer than 6 points when curvature exceeds tolerance', () => {
    // Semi-circular coastal arc around a peninsula: 30 points spanning 180 deg.
    const arc = Array.from({ length: 31 }, (_, i) => {
      const rad = (Math.PI * i) / 30;
      return [Math.cos(rad) * 10, Math.sin(rad) * 10];
    });
    const [simplified] = simplifyRouteSegments([arc]);
    assert.ok(simplified.length > 10, `expected >10 vertices along curved arc, got ${simplified.length}`);
  });

  it('static UNDERSEA_CABLES keeps multi-branch cables as separate marine segments that do not cross the Sahara', async () => {
    const { UNDERSEA_CABLES, getCableSegments } = await import('../src/config/geo-map.ts');
    for (const id of ['2africa', 'west_africa_cable_system_wacs', 'sat_3wasc']) {
      const cable = UNDERSEA_CABLES.find((c) => c.id === id);
      assert.ok(cable, `missing ${id}`);
      const segments = getCableSegments(cable);
      assert.ok(segments.length > 1, `${id} should have multiple marine segments, got ${segments.length}`);
    }

    // Check segment midpoints and vertices do not cut across the interior Sahara
    // (lon -8..25, lat 16..27 is strictly inland desert).
    const inlandSaharaHits = [];
    for (const cable of UNDERSEA_CABLES) {
      for (const seg of getCableSegments(cable)) {
        for (let i = 0; i < seg.length - 1; i++) {
          const [x1, y1] = seg[i];
          const [x2, y2] = seg[i + 1];
          for (const t of [0, 0.25, 0.5, 0.75, 1]) {
            const lon = x1 + (x2 - x1) * t;
            const lat = y1 + (y2 - y1) * t;
            if (lon >= -8 && lon <= 25 && lat >= 16 && lat <= 27) {
              inlandSaharaHits.push(`${cable.id} (${lon.toFixed(1)}, ${lat.toFixed(1)})`);
              break;
            }
          }
        }
      }
    }
    assert.deepEqual(inlandSaharaHits, [], `cable segments crossed the Sahara: ${inlandSaharaHits.slice(0, 5).join(', ')}`);
  });

  it('fetchSubmarineCables resolves aliased upstream slugs for both geometry and detail fetches', async () => {
    const branchWest = [[-17.4, 14.7], [-18.2, 18.0], [-15.6, 28.0], [-9.3, 38.7]];
    const branchSouth = [[18.4, -33.9], [14.5, -22.9], [13.2, -8.8], [3.4, 6.4]];
    const tataRoute = [[-9.1, 38.6], [-10.0, 44.0], [-6.0, 49.0], [-3.0, 51.2]];
    const state = installSubmarineCableFetchMock({
      // Mirror live TeleGeography: the stale curated slugs return HTML while the
      // renamed upstream slugs return JSON.
      malformedDetail: (id) => id === 'sat-3wasc' || id === 'tata-tgn-western-europe',
      geoFeatures: [
        {
          properties: { id: 'sat-3' },
          geometry: { type: 'MultiLineString', coordinates: [branchWest, branchSouth] },
        },
        {
          properties: { id: 'tata-tgn-western-europe-west' },
          geometry: { type: 'LineString', coordinates: tataRoute },
        },
      ],
    });

    const data = await fetchSubmarineCables();

    assert.ok(state.detailIds.includes('sat-3'), 'detail fetch should request upstream slug sat-3');
    assert.equal(state.detailIds.includes('sat-3wasc'), false, 'detail fetch must not request stale sat-3wasc');
    assert.ok(
      state.detailIds.includes('tata-tgn-western-europe-west'),
      'detail fetch should request upstream slug tata-tgn-western-europe-west',
    );
    assert.equal(
      state.detailIds.includes('tata-tgn-western-europe'),
      false,
      'detail fetch must not request stale tata-tgn-western-europe',
    );

    const sat3 = data.cables.find((c) => c.id === 'sat_3wasc');
    assert.ok(sat3, 'aliased sat-3 detail and geometry should populate sat_3wasc');
    assert.equal(sat3.name, 'sat-3');
    assert.equal(sat3.segments?.length, 2, 'sat_3wasc should preserve both MultiLineString branches');
    assert.deepEqual(sat3.segments[0][0], [-17.4, 14.7]);
    assert.deepEqual(sat3.segments[1][0], [18.4, -33.9]);

    const tata = data.cables.find((c) => c.id === 'tata_tgn_western_europe');
    assert.ok(tata, 'aliased tata-tgn-western-europe-west detail and geometry should populate tata_tgn_western_europe');
    assert.equal(tata.name, 'tata-tgn-western-europe-west');
    assert.deepEqual(tata.points[0], [-9.1, 38.6]);
  });

  it('logs a visible warning and failure count when a detail fetch fails', async () => {
    const warnings = [];
    console.warn = (...args) => warnings.push(args.join(' '));
    installSubmarineCableFetchMock({
      malformedDetail: (id) => id === 'sat-3',
    });

    const data = await fetchSubmarineCables();
    assert.equal(data.cables.some((c) => c.id === 'sat_3wasc'), false);
    assert.ok(
      warnings.some((line) => line.includes('sat-3wasc') && line.includes('sat-3')),
      `expected per-cable warning naming curated and upstream slugs, got: ${warnings.join(' | ')}`,
    );
    assert.ok(
      warnings.some((line) => line.includes('Failed details (1):')),
      `expected failure count summary warning, got: ${warnings.join(' | ')}`,
    );
  });
});
