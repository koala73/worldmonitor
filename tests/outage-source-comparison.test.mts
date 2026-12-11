import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { compareOutageSources } from '@/services/infrastructure/outage-source-comparison';
import type { CountryConnectivity } from '@/generated/client/worldmonitor/infrastructure/v1/service_client';
import type { InternetOutage } from '@/types';

const NAMES: Record<string, string> = { Iran: 'IR', Syria: 'SY', Yemen: 'YE', Cuba: 'CU', Narnia: '' };
const codeFor = (name: string) => NAMES[name] || null;

function outage(country: string, severity: InternetOutage['severity'], ended = false): InternetOutage {
  return {
    id: `${country}-${severity}`, title: '', link: '', description: '', pubDate: new Date(0),
    country, lat: 0, lon: 0, severity, categories: [], endDate: ended ? new Date(1) : undefined,
  };
}

function ioda(countryCode: string, band: string, probing = 1, bgp = 1): CountryConnectivity {
  const sig = (ratio: number) => ({ band: ratio < 0.95 ? 'degraded' : 'normal', ratio, latestAt: 1, reason: '' });
  return { countryCode, countryName: countryCode, band, activeProbing: sig(probing), bgp: sig(bgp) };
}

const byCode = (rows: ReturnType<typeof compareOutageSources>) => Object.fromEntries(rows.map((r) => [r.countryCode, r]));

describe('Cloudflare Radar vs IODA comparison', () => {
  it('agrees when both sources see a nationwide disruption', () => {
    const rows = byCode(compareOutageSources([outage('Iran', 'total')], [ioda('IR', 'blackout', 0.04, 0.3)], codeFor));
    assert.equal(rows.IR.verdict, 'agree');
    assert.equal(rows.IR.iodaRatio, 0.04, 'shows the worse datasource ratio');
  });

  it('disagrees only when a live NATIONWIDE Radar outage meets a normal IODA reading', () => {
    const rows = byCode(compareOutageSources(
      [outage('Iran', 'total'), outage('Syria', 'major')],
      [ioda('IR', 'normal'), ioda('SY', 'normal')],
      codeFor,
    ));
    assert.equal(rows.IR.verdict, 'disagree');
    assert.equal(rows.SY.verdict, 'regional', 'a regional outage is not visible at country level');
  });

  it('marks a nationwide outage with only a small IODA dip as partial', () => {
    assert.equal(compareOutageSources([outage('Iran', 'total')], [ioda('IR', 'degraded', 0.9)], codeFor)[0]?.verdict, 'partial');
  });

  it('reports what IODA sees that Radar does not', () => {
    const rows = byCode(compareOutageSources([], [ioda('YE', 'outage', 1, 0.7), ioda('CU', 'degraded', 0.93), ioda('SY', 'normal')], codeFor));
    assert.equal(rows.YE.verdict, 'ioda-only');
    assert.equal(rows.CU.verdict, 'ioda-only');
    assert.equal(rows.SY, undefined, 'a normal country with no Radar outage is not listed');
  });

  it('says not measured, never normal, for a country off the watchlist or that IODA could not read', () => {
    const rows = byCode(compareOutageSources(
      [outage('Iran', 'total'), outage('Cuba', 'total')],
      [ioda('IR', 'unknown')],
      codeFor,
    ));
    assert.equal(rows.IR.ioda, 'unmeasured');
    assert.equal(rows.IR.verdict, 'unmeasured');
    assert.equal(rows.IR.iodaRatio, null);
    assert.equal(rows.CU.verdict, 'unmeasured');
  });

  it('ignores resolved Radar outages and names it cannot resolve', () => {
    const rows = compareOutageSources([outage('Iran', 'total', true), outage('Narnia', 'total')], [ioda('IR', 'normal')], codeFor);
    assert.deepEqual(rows, []);
  });

  it('uses the strongest live Radar outage per country', () => {
    const rows = compareOutageSources([outage('Iran', 'partial'), outage('Iran', 'total')], [ioda('IR', 'normal')], codeFor);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.radar, 'nationwide');
    assert.equal(rows[0]?.verdict, 'disagree');
  });

  it('lists disagreements first, then agreements by severity', () => {
    const rows = compareOutageSources(
      [outage('Iran', 'total'), outage('Syria', 'total'), outage('Yemen', 'total')],
      [ioda('IR', 'outage', 0.7), ioda('SY', 'normal'), ioda('YE', 'blackout', 0.1)],
      codeFor,
    );
    assert.deepEqual(rows.map((r) => r.countryCode), ['SY', 'YE', 'IR']);
  });
});
