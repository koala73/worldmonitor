// Epoch rows (ids `dc-N`) in the AI datacenter layer must sit where they say they are (#12331).
// Before the re-pin, the median Epoch row was ~430 km from its site and some sat in the sea.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { feature } from 'topojson-client';
import { AI_DATA_CENTERS } from '../src/config/ai-datacenters.ts';

const epochRows = AI_DATA_CENTERS.filter((dc) => dc.id.startsWith('dc-'));
const byId = Object.fromEntries(epochRows.map((dc) => [dc.id, dc]));

// The 1:50m map borders, not countries.geojson: at 1:110m Lugano falls 30 km outside Switzerland.
const topology = JSON.parse(readFileSync(new URL('../public/data/countries-50m.json', import.meta.url), 'utf8'));
const countries = feature(topology, topology.objects.countries);
const COUNTRY_ALIASES = {
  'Korea (Republic of)': 'South Korea',
  'United Kingdom of Great Britain and Northern Ireland': 'United Kingdom',
};

function haversineKm(a, b) {
  const rad = (d) => (d * Math.PI) / 180;
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2
    + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lon - a.lon) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

function polygonsOf(name) {
  const feature = countries.features.find((f) => f.properties.name === name && f.geometry);
  if (!feature) return null;
  return feature.geometry.type === 'Polygon' ? [feature.geometry.coordinates] : feature.geometry.coordinates;
}

function inRing(lon, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function insideCountry(dc, polygons) {
  return polygons.some(([outer, ...holes]) => inRing(dc.lon, dc.lat, outer) && !holes.some((h) => inRing(dc.lon, dc.lat, h)));
}

/** Distance in km from a point to the nearest edge of the country's polygons (equirectangular, fine at this scale). */
function edgeKm(dc, polygons) {
  const k = Math.cos((dc.lat * Math.PI) / 180);
  let best = Infinity;
  for (const polygon of polygons) {
    for (const ring of polygon) {
      for (let i = 0; i < ring.length - 1; i++) {
        const ax = ring[i][0] * k; const ay = ring[i][1];
        const bx = ring[i + 1][0] * k; const by = ring[i + 1][1];
        const px = dc.lon * k; const py = dc.lat;
        const dx = bx - ax; const dy = by - ay;
        const t = dx === 0 && dy === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
        best = Math.min(best, Math.hypot(px - (ax + t * dx), py - (ay + t * dy)) * 111.2);
      }
    }
  }
  return best;
}

describe('Epoch datacenter locations', () => {
  it('pins the rows the issue found in the wrong place to their facility', () => {
    const cases = [
      ['dc-147', { lat: 37.877, lon: -122.2456 }, 1], // Lawrence Berkeley National Laboratory, not the Gulf of Mexico
      ['dc-208', { lat: 36.6863, lon: -78.377 }, 2], // Microsoft Boydton, VA, not off Yucatán
      ['dc-69', { lat: 33.0152, lon: -96.7648 }, 0.5], // 1000 Coit Rd, Plano, not West Texas
      ['dc-27', { lat: 35.0601, lon: -90.1564 }, 0.5], // xAI Colossus, 3231 Paul R Lowry Rd, Memphis
      // Nebius ISEG2: Verne Global campus, Ásbrú (Keflavík). Epoch's "Netherlands" is TOP500's registered country.
      ['dc-98', { lat: 63.977, lon: -22.5759 }, 0.5],
    ];
    for (const [id, site, maxKm] of cases) {
      const km = haversineKm(byId[id], site);
      assert.ok(km <= maxKm, `${id} ${byId[id].name} is ${km.toFixed(1)} km from its site`);
      assert.equal(byId[id].locationPrecision, 'site', id);
    }
  });

  it('puts every phase of one cluster on the same point', () => {
    const colossus = ['dc-27', 'dc-20', 'dc-16'].map((id) => byId[id]);
    for (const phase of colossus) assert.deepEqual([phase.lat, phase.lon], [colossus[0].lat, colossus[0].lon], phase.id);
  });

  it('states how precise every Epoch row location is', () => {
    const missing = epochRows.filter((dc) => !['site', 'city', 'region', 'country'].includes(dc.locationPrecision)).map((dc) => dc.id);
    assert.deepEqual(missing, []);
  });

  it('keeps every Epoch row inside its own country', () => {
    const wrong = [];
    for (const dc of epochRows) {
      const name = COUNTRY_ALIASES[dc.country] ?? dc.country;
      const polygons = polygonsOf(name);
      assert.ok(polygons, `${dc.id}: no polygon for ${name}`);
      const inside = insideCountry(dc, polygons);
      if (dc.locationPrecision === 'country') {
        // A country-only row has no real site, so it must sit inland, never on a coast or border.
        if (!inside || edgeKm(dc, polygons) < 8) wrong.push(`${dc.id} ${dc.name} (${dc.lat}, ${dc.lon})`);
      } else if (!inside) {
        wrong.push(`${dc.id} ${dc.name} (${dc.lat}, ${dc.lon})`);
      }
    }
    assert.deepEqual(wrong, []);
  });
});

describe('markerStackOffsets', async () => {
  const { markerStackOffsets } = await import('../src/components/marker-stack-offsets.ts');

  it('leaves a lone marker where it is', () => {
    assert.equal(markerStackOffsets([{ id: 'a', lat: 1, lon: 2 }]).size, 0);
  });

  it('gives every marker in a stack its own spot at least the spacing apart', () => {
    const stack = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, lat: 37.68, lon: -121.7 }));
    const offsets = markerStackOffsets([...stack, { id: 'z', lat: 0, lon: 0 }], 12);
    assert.deepEqual([...offsets.keys()].sort(), ['a', 'b', 'c', 'd', 'e']);
    const points = [...offsets.values()];
    for (let i = 0; i < points.length; i++) {
      for (let j = i + 1; j < points.length; j++) {
        const d = Math.hypot(points[i][0] - points[j][0], points[i][1] - points[j][1]);
        assert.ok(d >= 11, `markers ${i} and ${j} are ${d.toFixed(1)} px apart`);
      }
    }
  });

  it('fans out every stack of Epoch rows that share a point', () => {
    const offsets = markerStackOffsets(AI_DATA_CENTERS);
    const llnl = ['dc-38', 'dc-180', 'dc-100', 'dc-255', 'dc-259'].map((id) => offsets.get(id));
    assert.ok(llnl.every(Boolean), 'all five LLNL systems are offset');
    assert.equal(new Set(llnl.map((p) => p.join(','))).size, 5);

    const groups = Map.groupBy(AI_DATA_CENTERS, (dc) => `${dc.lat},${dc.lon}`);
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      const spots = group.map((dc) => offsets.get(dc.id)?.join(','));
      assert.ok(spots.every(Boolean), `${group[0].id}: every row on the shared point is offset`);
      assert.equal(new Set(spots).size, group.length, `${group[0].id}: rows on one point get distinct offsets`);
    }
  });
});

// Epoch AI Frontier Data Centers campuses (ids `edc-*`): only the ones no `dc-`/`sai-` row already covers.
describe('Epoch Frontier Data Centers rows', () => {
  const frontier = AI_DATA_CENTERS.filter((dc) => dc.id.startsWith('edc-'));
  const edc = Object.fromEntries(frontier.map((dc) => [dc.id, dc]));

  it('adds only the campuses the GPU Clusters and Sovereign AI Index rows do not already cover', () => {
    assert.equal(frontier.length, 83);
    // Frontier campuses already on the map as GPU Clusters or CNAS rows stay single rows.
    for (const covered of ['edc-colossus-2', 'edc-openai-stargate-abilene', 'edc-anthropic-amazon-new-carlisle', 'edc-meta-prometheus',
      'edc-microsoft-fairwater-wisconsin', 'edc-microsoft-fairwater-atlanta', 'edc-openai-stargate-uae', 'edc-mistral-bruyeres-le-chatel']) {
      assert.equal(edc[covered], undefined, covered);
    }
  });

  it('pins campuses to their address, decoding plus codes against the town', () => {
    const cases = [
      ['edc-meta-hyperion', { lat: 32.4676, lon: -91.6268 }, 1], // Holly Ridge, LA
      ['edc-openai-stargate-lordstown', { lat: 41.1499, lon: -80.8864 }, 1], // Hallock Young Rd, Lordstown, not Warren County
      ['edc-anthropic-river-bend', { lat: 30.7143, lon: -91.3148 }, 0.1], // PM7P+P3, St. Francisville
      ['edc-dayone-kempas', { lat: 1.5642, lon: 103.7193 }, 0.1], // HP79+MP, Johor Bahru
    ];
    for (const [id, site, maxKm] of cases) {
      const km = haversineKm(edc[id], site);
      assert.ok(km <= maxKm, `${id} is ${km.toFixed(1)} km from its site`);
    }
    // Two tenants of the 7725 Lake Rd campus share one point.
    assert.deepEqual([edc['edc-anthropic-lake-mariner'].lat, edc['edc-anthropic-lake-mariner'].lon],
      [edc['edc-core42-lake-mariner'].lat, edc['edc-core42-lake-mariner'].lon]);
  });

  it('keeps every campus inside its own country with a stated precision', () => {
    const wrong = [];
    for (const dc of frontier) {
      if (!['site', 'city', 'region'].includes(dc.locationPrecision)) wrong.push(`${dc.id}: precision ${dc.locationPrecision}`);
      const polygons = polygonsOf(COUNTRY_ALIASES[dc.country] ?? dc.country);
      if (!polygons || !insideCountry(dc, polygons)) wrong.push(`${dc.id} ${dc.name} (${dc.lat}, ${dc.lon})`);
    }
    assert.deepEqual(wrong, []);
  });

  it('marks campuses with nothing running as planned and keeps Epoch confidence tags', () => {
    assert.equal(edc['edc-meta-hyperion'].status, 'planned');
    assert.equal(edc['edc-google-fort-wayne'].status, 'existing');
    assert.equal(edc['edc-goodnight'].owner, 'Google (speculative)');
    for (const dc of frontier) {
      assert.equal(dc.powerBasis, dc.powerMW == null ? undefined : 'estimated', dc.id);
      assert.ok(!/#(confident|likely|speculative)/.test(`${dc.owner} ${dc.description}`), `${dc.id} carries a raw Epoch tag`);
    }
  });
});
