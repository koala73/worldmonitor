// Source credits and coverage gaps for the AIS feeds (#11665).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { resolveAisFeeds } from '../shared/ais-feeds.js';
import {
  AIS_COVERAGE_GAPS,
  aisCreditsForSources,
  chokepointsWithoutAisCoverage,
  lacksAisCoverage,
} from '../shared/ais-source-notices.ts';
import { CHOKEPOINTS } from '../server/worldmonitor/supply-chain/v1/get-chokepoint-status.ts';

const text = (parts: { text: string }[]) => parts.map((p) => p.text).join('');

describe('AIS coverage gaps', () => {
  it('reports no coverage only while every active feed lacks it', () => {
    assert.equal(lacksAisCoverage('hormuz_strait', ['pelyr']), true);
    assert.equal(lacksAisCoverage('hormuz_strait', ['pelyr', 'pelyr']), true);
    assert.equal(lacksAisCoverage('hormuz_strait', ['pelyr', 'aisstream']), false);
    assert.equal(lacksAisCoverage('hormuz_strait', ['aisstream']), false);
    assert.equal(lacksAisCoverage('hormuz_strait', ['openwaters']), false);
  });

  it('treats an unknown source list as covered', () => {
    assert.equal(lacksAisCoverage('hormuz_strait', []), false);
    assert.equal(lacksAisCoverage('hormuz_strait', undefined), false);
    assert.equal(lacksAisCoverage('hormuz_strait', ['']), false);
  });

  it('covers chokepoints outside the table', () => {
    assert.equal(lacksAisCoverage('malacca_strait', ['pelyr']), false);
    assert.equal(lacksAisCoverage('not_a_chokepoint', ['pelyr']), false);
    assert.equal(lacksAisCoverage('toString', ['pelyr']), false);
    assert.equal(lacksAisCoverage('constructor', ['pelyr']), false);
  });

  it('names Hormuz, Suez and Bab el-Mandeb for a Pelyr-only feed', () => {
    assert.deepEqual(chokepointsWithoutAisCoverage(['pelyr']), ['hormuz_strait', 'suez', 'bab_el_mandeb']);
    assert.deepEqual(chokepointsWithoutAisCoverage(['aisstream']), []);
    assert.deepEqual(chokepointsWithoutAisCoverage([]), []);
  });

  it('keys the table by chokepoint-status ids and feed ids that exist', () => {
    const ids = new Set(CHOKEPOINTS.map((cp) => cp.id));
    for (const [id, providers] of Object.entries(AIS_COVERAGE_GAPS)) {
      assert.ok(ids.has(id), `${id} is not a chokepoint id`);
      for (const provider of providers) {
        const [feed] = resolveAisFeeds({ AIS_FEED_PROVIDER: provider }).feeds;
        assert.equal(feed?.id, provider, `${provider} is not a feed id`);
      }
    }
  });
});

describe('AIS source credits', () => {
  it('credits Pelyr and the sources it redistributes', () => {
    const [credit, ...rest] = aisCreditsForSources(['pelyr']);
    assert.equal(rest.length, 0);
    const full = credit!.full.map(text);
    assert.ok(full.includes('AIS data from Pelyr (pelyr.com), Pelyr Data Licence 2.0.'));
    assert.ok(full.some((line) => line.startsWith('Source: Fintraffic / digitraffic.fi, license CC 4.0 BY.')));
    assert.ok(full.some((line) => line.startsWith('Data delivered by BarentsWatch (barentswatch.no), data owner Kystverket, NLOD 2.0.')));
    assert.ok(full.some((line) => line.includes('distributed by Kystverket (Norwegian Coastal Administration)')));
    assert.ok(full.some((line) => line.startsWith('AIS data from Public AIS (publicais.org).')));
    assert.ok(full.every((line, i) => i === 0 || line.includes('Converted and combined by Pelyr')));
    const short = text(credit!.short);
    for (const name of ['Pelyr', 'Fintraffic / digitraffic.fi', 'CC BY 4.0', 'BarentsWatch', 'Kystverket', 'NLOD 2.0', 'Public AIS']) {
      assert.ok(short.includes(name), `short credit misses ${name}`);
    }
  });

  it('links each licence it names', () => {
    for (const credit of aisCreditsForSources(['pelyr', 'openwaters'])) {
      for (const part of [...credit.short, ...credit.full.flat()]) {
        if (/CC BY|CC 4\.0 BY|NLOD|ODbL|Licence 2\.0/.test(part.text) && part.text.length < 60) {
          assert.match(part.href ?? '', /^https:\/\//, `${part.text} has no link`);
        }
      }
    }
  });

  it('credits the Open Waters sources', () => {
    const [credit] = aisCreditsForSources(['openwaters']);
    const full = credit!.full.map(text).join(' ');
    for (const name of ['Norwegian Coastal Administration', 'BarentsWatch', 'Fintraffic / digitraffic.fi', 'Open Waters AIS volunteer database', 'AISHub contributors']) {
      assert.ok(full.includes(name), `Open Waters credit misses ${name}`);
    }
  });

  it('adds nothing for aisstream or an unknown feed, and credits each feed once', () => {
    assert.deepEqual(aisCreditsForSources(['aisstream']), []);
    assert.deepEqual(aisCreditsForSources(['toString', 'constructor', '__proto__']), []);
    assert.deepEqual(aisCreditsForSources([]), []);
    assert.deepEqual(aisCreditsForSources(undefined), []);
    assert.equal(aisCreditsForSources(['pelyr', 'aisstream', 'pelyr']).length, 1);
    assert.deepEqual(aisCreditsForSources(['openwaters', 'pelyr']), [...aisCreditsForSources(['openwaters']), ...aisCreditsForSources(['pelyr'])]);
  });
});
