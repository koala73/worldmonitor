// Western Balkan grid feeds (#10051): EMS (Serbia), NOS BiH (Bosnia and
// Herzegovina) and MEPSO (North Macedonia). Fixtures are unmodified provider
// responses captured on 2026-11-26 (see tests/fixtures/regional-energy/README.md);
// MEPSO's PDF is stored as its extracted text items.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fetchRegionalEnergyFeed, EMS_SEED_OPTIONS, emsFreshnessPatch } from '../scripts/_regional-energy-source.mjs';
import feeds from '../scripts/shared/regional-energy-feeds.json' with { type: 'json' };
import { __testing__ as health } from '../api/health.js';
import {
  localDay, localDayStart, wallClockUtc, emsJson, emsLoadUrl, parseEmsLive, parseEmsConsolidated,
  NOSBIH_AJAX_URL, nosbihForm, parseNosbih, MEPSO_HOME_URL, discoverMepsoPdfs, parseMepso,
} from '../scripts/lib/regional-energy-feeds.mjs';

const raw = name => readFileSync(new URL(`./fixtures/regional-energy/${name}`, import.meta.url), 'utf8');
const json = name => JSON.parse(raw(name));
const NOW = Date.parse('2026-11-26T03:11:00Z');
const at = (points, metric, period, area = '') => {
  const hits = points.filter(p => p.metric === metric && p.period === period && p.area === area);
  assert.equal(hits.length, 1, `${metric} ${period} ${area}`);
  return hits[0].value;
};

describe('Central European local days', () => {
  it('starts a day at local midnight in winter and summer time', () => {
    assert.equal(new Date(localDayStart('2026-11-25')).toISOString(), '2026-11-24T23:00:00.000Z');
    assert.equal(new Date(localDayStart('2026-07-01')).toISOString(), '2026-06-30T22:00:00.000Z');
    assert.equal(new Date(localDayStart('2026-03-28')).toISOString(), '2026-03-27T23:00:00.000Z', 'the day before the change is 24 hours');
  });
  it('refuses the 23- and 25-hour days', () => {
    assert.equal(localDayStart('2026-03-29'), null);
    assert.equal(localDayStart('2026-10-25'), null);
  });
  it('drops wall-clock times the change skips or repeats', () => {
    const iso = (day, minutes) => { const t = wallClockUtc(day, minutes); return t === null ? null : new Date(t).toISOString(); };
    assert.equal(iso('2026-03-29', 120), null, '02:00 does not exist in spring');
    assert.equal(iso('2026-03-29', 180), '2026-03-29T01:00:00.000Z');
    assert.equal(iso('2026-10-25', 120), null, '02:00 occurs twice in autumn');
    assert.equal(iso('2026-10-25', 180), '2026-10-25T02:00:00.000Z');
    assert.equal(iso('2026-11-25', 1440), '2026-11-25T23:00:00.000Z', 'midnight ending the day');
  });
  it('names the local calendar day', () => {
    assert.equal(localDay(Date.parse('2026-11-25T22:59:59Z')), '2026-11-25');
    assert.equal(localDay(Date.parse('2026-11-25T23:00:00Z')), '2026-11-26');
  });
});

describe('EMS Serbia hourly load', () => {
  it('reads today\'s operational hours as provisional load from local midnight', () => {
    const points = parseEmsLive(emsJson(raw('ems-live-2026-11-26.json')), '2026-11-26');
    assert.equal(points.length, 3);
    assert.ok(points.every(p => p.metric === 'demand' && p.unit === 'MW' && p.area === 'provisional'));
    assert.equal(at(points, 'demand', '2026-11-25T23:00:00.000Z', 'provisional'), 4605.65);
    assert.equal(at(points, 'demand', '2026-11-26T01:00:00.000Z', 'provisional'), 4060.72);
  });

  it('keeps publishing the hours EMS has when it skips one', () => {
    // EMS's live day can miss an hour: on 8 December row _14 (13:00) was
    // followed by _16 (15:00). Each row still names its own hour, so the gap
    // costs one point instead of the whole day.
    const live = emsJson(raw('ems-live-2026-12-08-gap.json'));
    assert.equal(live[14].DATUMVREME, '20261208_16');
    const points = parseEmsLive(live, '2026-12-08');
    assert.equal(points.length, live.length);
    assert.equal(points.filter(p => p.period === '2026-12-08T13:00:00.000Z').length, 0, 'the skipped 14:00 local hour has no point');
    assert.equal(at(points, 'demand', '2026-12-08T12:00:00.000Z', 'provisional'), live[13].value);
    assert.equal(at(points, 'demand', '2026-12-08T14:00:00.000Z', 'provisional'), live[14].value);
  });

  it('treats the PHP notice and null of a day without live values as no data', () => {
    assert.match(raw('ems-live-2026-11-25.txt'), /Notice/);
    assert.deepEqual(parseEmsLive(emsJson(raw('ems-live-2026-11-25.txt')), '2026-11-25'), []);
    assert.throws(() => emsJson('<b>Fatal error</b>'), /Invalid EMS response/);
  });

  it('reads no live hours once EMS serves the day in its consolidated shape', () => {
    // For a day it no longer treats as today, aload answers like its own page's
    // "past day" branch: [hourly values S01..S24, signed row]. The values are the
    // realised row dload publishes, so the live reader has nothing to add.
    const consolidated = emsJson(raw('ems-live-2026-11-24-consolidated.json'));
    assert.deepEqual(consolidated[0], emsJson(raw('ems-realised-2026-11-24.json'))[1][0]);
    assert.deepEqual(parseEmsLive(consolidated, '2026-11-24'), []);
    const { S24, ...rest } = consolidated[0];
    assert.throws(() => parseEmsLive([{ ...rest, H24: S24 }, consolidated[1]], '2026-11-24'), /Changed EMS live load row: \{"S01":4419/);
  });

  it('reads only the realised row of a consolidated day, hour 1 to 24', () => {
    const points = parseEmsConsolidated(emsJson(raw('ems-live-2026-11-24-consolidated.json')), '2026-11-24');
    assert.equal(points.length, 24);
    assert.equal(at(points, 'demand', '2026-11-23T23:00:00.000Z'), 4419);
    assert.equal(at(points, 'demand', '2026-11-24T22:00:00.000Z'), 4716);
    assert.ok(points.every(p => p.value > 0 && p.area === ''), 'the unlabelled signed row is not read');
  });

  it('skips the DST change day, whose shifted hour is summed', () => {
    const [realised, signed] = emsJson(raw('ems-realised-2026-10-25.json'))[1];
    assert.equal(realised.S03, 6429);
    assert.deepEqual(parseEmsConsolidated([realised, signed ?? realised], '2026-10-25'), []);
  });

  it('fails closed on changed rows and implausible load', () => {
    const live = emsJson(raw('ems-live-2026-11-26.json'));
    assert.throws(() => parseEmsLive(live, '2026-11-25'), /Changed EMS live load row/);
    assert.throws(() => parseEmsLive([live[1], live[0]], '2026-11-26'), /Changed EMS live load row/);
    assert.throws(() => parseEmsLive([{ ...live[0], time: '2026-11-26 24:00:00' }], '2026-11-26'), /Changed EMS live load row/);
    assert.throws(() => parseEmsLive([{ ...live[0], value: 99999 }], '2026-11-26'), /Implausible EMS load/);
    // A row whose number disagrees with its own hour, a repeated hour and a
    // backwards step are still changes, not gaps.
    assert.throws(() => parseEmsLive([{ ...live[0], DATUMVREME: '20261126_02' }], '2026-11-26'), /Changed EMS live load row/);
    assert.throws(() => parseEmsLive([live[0], live[0]], '2026-11-26'), /Changed EMS live load row/);
    assert.throws(() => parseEmsLive([live[0], live[2], live[1]], '2026-11-26'), /Changed EMS live load row/);
  });
});

describe('NOS BiH hourly production and consumption', () => {
  it('reads actual production and consumption, placing hour-ending labels at their start', () => {
    const points = parseNosbih(json('nosbih-2026-11-24.json'), '2026-11-24');
    assert.equal(points.length, 48);
    assert.equal(at(points, 'generation', '2026-11-23T23:00:00.000Z'), 1497.87, '01:00 is the first hour');
    assert.equal(at(points, 'demand', '2026-11-23T23:00:00.000Z'), 1254.24);
    assert.equal(at(points, 'demand', '2026-11-24T22:00:00.000Z'), 1468.67, '00:00 is the last hour');
    assert.ok(!points.some(p => p.value === 1530), 'planned production is not read');
  });

  it('publishes only the hours already metered today', () => {
    const points = parseNosbih(json('nosbih-2026-11-26.json'), '2026-11-26');
    assert.equal(points.length, 6);
    assert.equal(at(points, 'generation', '2026-11-26T01:00:00.000Z'), 1856.37);
  });

  it('places DST change days by their wall-clock labels, dropping the repeated hour', () => {
    // Spring: 23 rows, "02:00" absent; "03:00" ends at 03:00 CEST.
    const spring = parseNosbih(json('nosbih-2026-03-29.json'), '2026-03-29');
    assert.equal(spring.length, 46);
    assert.equal(at(spring, 'generation', '2026-03-28T23:00:00.000Z'), 1671.3);
    assert.equal(at(spring, 'generation', '2026-03-29T00:00:00.000Z'), 1658.02, 'the "03:00" row follows directly');
    assert.equal(at(spring, 'generation', '2026-03-29T21:00:00.000Z'), 1647.27, '"00:00" is the last hour');
    // Autumn: the provider prints 23 rows for a 25-hour day; "02:00" ends twice and is dropped.
    const autumn = parseNosbih(json('nosbih-2026-10-25.json'), '2026-10-25');
    assert.equal(autumn.length, 44);
    assert.equal(at(autumn, 'generation', '2026-10-24T22:00:00.000Z'), 1304.63);
    assert.ok(!autumn.some(p => p.value === 1162.29), 'the ambiguous 02:00 row');
    assert.equal(at(autumn, 'generation', '2026-10-25T21:00:00.000Z'), 1409.11);
  });

  it('fails closed on a changed table', () => {
    const dst = json('nosbih-2026-10-25.json');
    assert.throws(() => parseNosbih({ ...dst, success: false }, '2026-10-25'), /Invalid NOS BiH response/);
    const day = json('nosbih-2026-11-24.json');
    assert.throws(() => parseNosbih({ ...day, data: day.data.replace('Actual consumption', 'Consumption') }, '2026-11-24'), /Changed NOS BiH production columns/);
    assert.throws(() => parseNosbih({ ...day, data: day.data.replace('>05:00<', '>02:00<') }, '2026-11-24'), /Changed NOS BiH hour row/);
    assert.throws(() => parseNosbih({ ...day, data: day.data.replace('1497.87', '99999') }, '2026-11-24'), /Implausible NOS BiH load/);
    const without = (data, labels) => labels.reduce((d, l) => d.replace(new RegExp(`<tr>\\s*<td class="production-time">${l}[\\s\\S]*?</tr>`), ''), data);
    assert.equal(parseNosbih({ ...day, data: without(day.data, ['00:00']) }, '2026-11-24').length, 46, 'a 23-row table is a DST day shape');
    assert.throws(() => parseNosbih({ ...day, data: without(day.data, ['23:00', '00:00']) }, '2026-11-24'), /Changed NOS BiH hours/);
  });
});

describe('MEPSO North Macedonia daily energy report', () => {
  const items = json('mepso-items-2026-11-23.json');
  const edit = (from, to) => items.map(i => (i.text === from ? { ...i, text: to } : i));

  it('finds the daily reports newest first, with or without a space before .pdf', () => {
    const reports = discoverMepsoPdfs(raw('mepso-home.html'));
    assert.equal(reports.length, 10);
    assert.deepEqual(reports.slice(0, 2).map(r => r.day), ['2026-11-23', '2026-11-22']);
    assert.ok(reports[0].url.startsWith('https://www.mepso.com.mk/files/mk/dnevni/'));
    assert.ok(reports.some(r => r.day === '2026-11-17'), 'the "17.11.2026 .pdf" link');
    assert.throws(() => discoverMepsoPdfs('<a href="/files/mk/mesecni/x.pdf">'), /Missing MEPSO daily report/);
    assert.throws(() => discoverMepsoPdfs(`<a href="/files/mk/dnevni/Info 24.11.2026.pdf">\n${raw('mepso-home.html')}`), /Changed MEPSO daily report link/, 'a renamed newest report is not skipped silently');
  });

  it('publishes daily output by source, delivered energy and net cross-border flow in MWh', () => {
    const points = parseMepso(items, '2026-11-23');
    const value = metric => at(points, metric, '2026-11-23');
    assert.ok(points.every(p => p.unit === 'MWh'));
    assert.equal(value('energy.hydro'), 2100);
    assert.equal(value('energy.thermal'), 4543.5);
    assert.equal(value('energy.gas'), 4691.4);
    assert.equal(value('energy.wind'), 1924.6);
    assert.equal(value('energy.solar'), 231.9);
    assert.equal(value('energy.consumed'), 19255.6);
    assert.equal(value('energy.exchange.net'), 5295, '15,150.5 in less 9,855.5 out');
    assert.equal(points.length, 7);
  });

  it('fails closed when a row does not add up, the balance breaks or the layout changes', () => {
    assert.throws(() => parseMepso(edit('2.100,0', '2.200,0'), '2026-11-23'), /MEPSO row ВКУПНО ХЕЦ does not add up/);
    assert.throws(() => parseMepso(edit('19.255,6', '9.255,6').map(i => (i.text === '721,2' ? { ...i, text: '-9.278,8' } : i)), '2026-11-23'), /energy balance does not add up/);
    assert.throws(() => parseMepso(edit('ВКУПНО ГАС', 'ГАС'), '2026-11-23'), /Changed MEPSO row ВКУПНО ГАС/);
    assert.throws(() => parseMepso(edit('4.543,5', '4543.5'), '2026-11-23'), /Changed MEPSO figure/);
    assert.throws(() => parseMepso(edit('13:00', '13:30'), '2026-11-23'), /Changed MEPSO hour columns/);
    assert.throws(() => parseMepso(items, '2026-11-22'), /does not match its link/);
    assert.throws(() => parseMepso(edit('23.11.2026', '25.10.2026'), '2026-10-25'), /covers a DST change day/);
  });
});

describe('Balkan grid feeds through the regional source', () => {
  const ua = options => assert.match(options.headers['User-Agent'], /^WorldMonitor\/1\.0/);

  it('registers the three feeds', () => {
    assert.deepEqual(['ems', 'nosbih', 'mepso'].map(id => feeds.find(f => f.id === id)?.countryCode), ['RS', 'BA', 'MK']);
  });

  // Today's hours, yesterday not consolidated yet, the day before consolidated.
  const emsServed = () => ({
    [emsLoadUrl('2026-11-26')]: raw('ems-live-2026-11-26.json'),
    [emsLoadUrl('2026-11-25')]: raw('ems-live-2026-11-25.txt'),
    [emsLoadUrl('2026-11-24')]: raw('ems-live-2026-11-24-consolidated.json'),
  });
  const emsFetch = served => async url => {
    const body = served[url] ?? 500;
    if (typeof body === 'function') return body();
    return typeof body === 'number' ? new Response('', { status: body }) : new Response(body);
  };
  const area = (data, name) => data.observations.filter(p => p.area === name);
  const noSnapshot = async () => null;

  it('EMS reads today live and the newest consolidated day before it', async () => {
    const served = emsServed(), calls = [];
    const fetchFn = async (url, options) => {
      ua(options);
      calls.push(url);
      return emsFetch(served)(url);
    };
    const data = await fetchRegionalEnergyFeed('ems', { fetchFn, nowMs: NOW });
    assert.deepEqual(calls, Object.keys(served));
    assert.equal(area(data, 'provisional').length, 3);
    assert.equal(area(data, '').length, 8, 'the snapshot keeps each series\' newest eight hours');
    assert.equal(data.observedAt, '2026-11-26T01:00:00.000Z');
    assert.equal(data._failedPart, undefined);
  });

  it('EMS still publishes after local midnight, before today has a metered hour', async () => {
    // 00:30 local on 26 November: no live hours yet, 25 November not
    // consolidated. EMS has answered that yesterday with null and with [].
    for (const yesterday of [raw('ems-live-2026-11-25.txt'), '[]']) {
      const served = { ...emsServed(), [emsLoadUrl('2026-11-26')]: raw('ems-live-2026-11-25.txt'), [emsLoadUrl('2026-11-25')]: yesterday };
      const data = await fetchRegionalEnergyFeed('ems', { fetchFn: emsFetch(served), nowMs: Date.parse('2026-11-25T23:30:00Z') });
      assert.equal(data.observations.length, 8);
      assert.ok(data.observations.every(p => p.area === ''));
      assert.equal(data.observedAt, '2026-11-24T22:00:00.000Z');
      assert.equal(data._failedPart, undefined, 'no live hours is expected this early');
    }
  });

  // Every EMS incident in December 2026 was one answer the parsers did not
  // know, and each discarded the other part, which had already been read.
  // These answers are deliberately not the shapes EMS has used.
  const BROKEN = {
    'an unreadable page': '<html>maintenance</html>',
    'the PHP crash page': '<br />\n<b>Fatal error</b>:  Uncaught Error: synthetic in x.php:1',
    'a JSON object': '{"error":"maintenance"}',
    'rows of an unknown shape': '[{"hour":1,"load":4000}]',
    'a server error': 500,
    'a dropped connection': () => { throw new TypeError('fetch failed'); },
  };
  const previousSnapshot = () => fetchRegionalEnergyFeed('ems', { fetchFn: emsFetch(emsServed()), nowMs: NOW - 3600000 });

  for (const [what, answer] of Object.entries(BROKEN)) {
    it(`EMS keeps the other part when one request gets ${what}`, async () => {
      const healthy = await fetchRegionalEnergyFeed('ems', { fetchFn: emsFetch(emsServed()), nowMs: NOW });
      const previous = await previousSnapshot();
      for (const [day, failedPart, goodArea, lostArea] of [
        ['2026-11-26', 'live', '', 'provisional'],
        ['2026-11-25', 'realised', 'provisional', ''],
        ['2026-11-24', 'realised', 'provisional', ''],
      ]) {
        const fetchFn = emsFetch({ ...emsServed(), [emsLoadUrl(day)]: answer });
        const data = await fetchRegionalEnergyFeed('ems', { fetchFn, nowMs: NOW, readSnapshot: async () => previous });
        assert.equal(data._failedPart, failedPart, day);
        assert.deepEqual(area(data, goodArea), area(healthy, goodArea), `${day}: the part that was read is unchanged`);
        assert.deepEqual(area(data, lostArea), area(previous, lostArea), `${day}: the failed part keeps its last good hours`);
        const first = await fetchRegionalEnergyFeed('ems', { fetchFn, nowMs: NOW, readSnapshot: noSnapshot });
        assert.deepEqual(first.observations, area(healthy, goodArea), `${day}: with no earlier snapshot the good part publishes alone`);
      }
    });
  }

  it('EMS reads that never answer leave time to publish the other part', async t => {
    const budgets = [];
    t.mock.method(AbortSignal, 'timeout', ms => {
      budgets.push(ms);
      return AbortSignal.abort(new DOMException('The operation timed out', 'TimeoutError'));
    });
    const healthy = emsFetch(emsServed());
    const fetchFn = async (url, { signal }) => {
      if (url !== emsLoadUrl('2026-11-26')) return healthy(url);
      return new Promise((_, reject) => { if (signal.aborted) reject(signal.reason); });
    };
    const data = await fetchRegionalEnergyFeed('ems', { fetchFn, nowMs: NOW, readSnapshot: noSnapshot });
    assert.equal(data._failedPart, 'live');
    assert.equal(area(data, '').length, 8);
    // The bundle gives the section 120 s and runSeed stops fetching 40 s earlier.
    // One live read and three past days is the most a run can make.
    assert.ok(Math.max(...budgets) * 4 < 80000, `4 x ${Math.max(...budgets)} ms must fit in 80 s`);
  });

  it('EMS fails the run, keeping the last snapshot, when neither part can be read', async () => {
    const fetchFn = emsFetch(Object.fromEntries(Object.keys(emsServed()).map(url => [url, '<html>maintenance</html>'])));
    await assert.rejects(fetchRegionalEnergyFeed('ems', { fetchFn, nowMs: NOW, readSnapshot: previousSnapshot }), /Invalid EMS response/);
    // Just after midnight the live part is empty, not failed: with nothing to
    // fall back on, the run reports why the other part failed.
    const early = emsFetch({ ...emsServed(), [emsLoadUrl('2026-11-26')]: '[]', [emsLoadUrl('2026-11-25')]: '<html>maintenance</html>' });
    await assert.rejects(fetchRegionalEnergyFeed('ems', { fetchFn: early, nowMs: Date.parse('2026-11-25T23:30:00Z'), readSnapshot: noSnapshot }), /Invalid EMS response/);
  });

  it('EMS reports a part that goes missing without an error', async () => {
    // 2026-12-05: from 15:18 local the live endpoint answered today in the
    // consolidated shape until midnight, so today had no hours.
    const previous = await previousSnapshot();
    const noToday = { ...emsServed(), [emsLoadUrl('2026-11-26')]: raw('ems-live-2026-11-24-consolidated.json') };
    const live = await fetchRegionalEnergyFeed('ems', { fetchFn: emsFetch(noToday), nowMs: NOW, readSnapshot: async () => previous });
    assert.equal(live._failedPart, 'live');
    assert.equal(area(live, 'provisional').length, 3);
    assert.equal(area(live, '').length, 8);

    const noPast = Object.fromEntries(['2026-11-25', '2026-11-24', '2026-11-23'].map(day => [emsLoadUrl(day), 'null']));
    const past = await fetchRegionalEnergyFeed('ems', { fetchFn: emsFetch({ ...emsServed(), ...noPast }), nowMs: NOW, readSnapshot: async () => previous });
    assert.equal(past._failedPart, 'realised');
    assert.equal(area(past, '').length, 8);
  });

  it('EMS does not publish the failure marker', async () => {
    const { publishTransform } = EMS_SEED_OPTIONS;
    assert.match(readFileSync(new URL('../scripts/seed-regional-energy-ems.mjs', import.meta.url), 'utf8'),
      /\.\.\.regionalEnergySeedOptions\(id\), \.\.\.EMS_SEED_OPTIONS/, 'the seeder passes these options to runSeed');
    const data = { sourceId: 'ems', observations: [], _failedPart: 'live' };
    assert.deepEqual(publishTransform(data), { sourceId: 'ems', observations: [] });
  });

  it('EMS continues the failure count saved by the previous run', async t => {
    const saved = { url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN, fetch: globalThis.fetch };
    t.after(() => {
      globalThis.fetch = saved.fetch;
      for (const [name, value] of [['UPSTASH_REDIS_REST_URL', saved.url], ['UPSTASH_REDIS_REST_TOKEN', saved.token]]) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    });
    process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example.test';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
    const { afterPublish } = EMS_SEED_OPTIONS;
    const requests = [];
    let stored = emsFreshnessPatch('live', emsFreshnessPatch('live', null));
    globalThis.fetch = async (url, options) => {
      requests.push(`${decodeURIComponent(url)} ${options?.body ?? ''}`);
      return stored === null ? new Response('', { status: 400 }) : Response.json({ result: JSON.stringify(stored) });
    };
    const third = await afterPublish({ _failedPart: 'realised' });
    assert.match(requests[0], /seed-meta:energy:regional-ems/);
    assert.equal(third.freshnessMetaPatch.consecutiveSourceFailures, 3);
    assert.equal(third.freshnessMetaPatch.errorCode, 'EMS_REALISED_FAILED');
    assert.equal((await afterPublish({})).freshnessMetaPatch.sourceState, 'ok');
    stored = null;
    assert.equal((await afterPublish({ _failedPart: 'live' })).freshnessMetaPatch.consecutiveSourceFailures, null, 'an unreadable history is not a first failure');
  });

  it('EMS health warns on the third run in a row with a failed part, and clears on a good run', () => {
    const nowMs = NOW, key = 'energy:regional:ems:v1', config = health.SEED_META.regionalEnergyEms;
    const classify = patch => health.classifyKey('regionalEnergyEms', key, { allowOnDemand: true }, {
      keyStrens: new Map([[key, 512]]), keyErrors: new Map(), keyMetaErrors: new Map(),
      keyMetaValues: new Map([[config.key, JSON.stringify({ fetchedAt: nowMs - 60000, recordCount: 11, newestItemAt: nowMs - 7200000, oldestItemAt: nowMs - 86400000, maxContentAgeMin: 4320, ...patch })]]),
      activationStates: new Map([['regionalEnergyEms', true]]), now: nowMs,
    });
    let meta = null;
    const statuses = ['realised', 'live', 'realised', null, 'live'].map(part => {
      meta = emsFreshnessPatch(part, meta);
      return classify(meta).status;
    });
    assert.deepEqual(statuses, ['OK', 'OK', 'SEED_ERROR', 'OK', 'OK'], 'the count spans both parts and restarts after a good run');
    assert.equal(emsFreshnessPatch('live', null).errorCode, 'EMS_LIVE_FAILED');
    assert.equal(classify(emsFreshnessPatch('live', { sourceState: 'degraded' })).status, 'SEED_ERROR', 'an unknown failure history warns at once');
  });

  it('EMS rejects a consolidated live day whose shape changed', () => {
    const consolidated = emsJson(raw('ems-live-2026-11-24-consolidated.json'));
    const { S24, ...short } = consolidated[0];
    assert.throws(() => parseEmsConsolidated([short, consolidated[1]], '2026-11-24'), /Changed EMS consolidated load/);
    assert.throws(() => parseEmsConsolidated([consolidated[0]], '2026-11-24'), /Changed EMS consolidated load/);
    assert.equal(parseEmsConsolidated(consolidated, '2026-11-24').length, 24);
    assert.deepEqual(parseEmsConsolidated(null, '2026-11-25'), [], 'no data for the day');
    assert.deepEqual(parseEmsConsolidated(emsJson(raw('ems-live-2026-11-26.json')), '2026-11-26'), [], 'still served as today');
    // 25 October: 02:00 occurs twice, so its row is dropped, but a damaged value
    // there still means a changed response.
    const dst = [0, 1, 2].map(h => ({ DATUMVREME: `20261025_0${h + 1}`, time: `2026-10-25 0${h}:00:00`, value: 4000 }));
    assert.equal(parseEmsLive(dst, '2026-10-25').length, 2);
    assert.throws(() => parseEmsLive([dst[0], dst[1], { ...dst[2], value: undefined }], '2026-10-25'), /Invalid energy measurement/);
    // The same on the consolidated shape: the 25-hour day is not published, but
    // a damaged value in it is still a changed response.
    const wide = [consolidated[0], consolidated[1]];
    assert.deepEqual(parseEmsConsolidated(wide, '2026-10-25'), []);
    assert.throws(() => parseEmsConsolidated([{ ...consolidated[0], S03: null }, consolidated[1]], '2026-10-25'), /Invalid energy measurement/);
    assert.throws(() => parseEmsConsolidated([{ DATUMVREME: '20261125_01' }], '2026-11-25'), /Changed EMS live load row/,
      'damaged rows of a day still served as today fail rather than skip it');
  });

  it('NOS BiH posts yesterday and today with Connection: close', async () => {
    const forms = [];
    const fetchFn = async (url, options) => {
      ua(options);
      assert.equal(url, NOSBIH_AJAX_URL);
      assert.equal(options.method, 'POST');
      assert.equal(options.headers.Connection, 'close', 'the server only ends a body by closing the connection');
      forms.push(options.body);
      const day = options.body === nosbihForm('2026-11-26') ? '2026-11-26' : '2026-11-25';
      return new Response(raw(day === '2026-11-26' ? 'nosbih-2026-11-26.json' : 'nosbih-2026-11-24.json').replaceAll('24.11.2026', '25.11.2026'));
    };
    // Yesterday's fixture is 24 November's table served for 25 November.
    const data = await fetchRegionalEnergyFeed('nosbih', { fetchFn, nowMs: NOW });
    assert.deepEqual(forms, [nosbihForm('2026-11-25'), nosbihForm('2026-11-26')]);
    assert.equal(decodeURIComponent(forms[1]), 'action=production&production=date=26.11.2026.');
    assert.equal(data.observedAt, '2026-11-26T01:00:00.000Z');
    assert.equal(data.observations.length, 16);
  });

  it('MEPSO reads the newest report and steps past a DST change day', async () => {
    const items = json('mepso-items-2026-11-23.json');
    const read = [];
    const serve = home => async (url, options) => {
      ua(options);
      read.push(decodeURIComponent(url));
      return new Response(url === MEPSO_HOME_URL ? home : 'pdf');
    };
    const dated = day => items.map(i => (i.text === '23.11.2026' ? { ...i, text: day } : i));
    const pdfReader = (bytes, url) => (decodeURIComponent(url).includes('25.10.2026') ? dated('25.10.2026') : items);
    const plain = await fetchRegionalEnergyFeed('mepso', { fetchFn: serve(raw('mepso-home.html')), nowMs: NOW, pdfReader });
    assert.equal(plain.observedAt, '2026-11-23T00:00:00.000Z');
    assert.equal(read.length, 2, 'home page and the newest report');

    // A DST-change report listed first is skipped for the next one.
    read.length = 0;
    const home = ['25.10.2026', '24.10.2026 '].map(day => `<a href="/files/mk/dnevni/Информација за ${day}.pdf">x</a>`).join('\n');
    const stepped = await fetchRegionalEnergyFeed('mepso', { fetchFn: serve(home), nowMs: NOW, pdfReader: (bytes, url) => dated(decodeURIComponent(url).match(/(\d{2}\.\d{2}\.2026)/)[1]) });
    assert.equal(stepped.observedAt, '2026-10-24T00:00:00.000Z');
    assert.equal(read.length, 3, 'home page, the DST report and the one before it');
    assert.equal(stepped.observations.length, 7);
    await assert.rejects(fetchRegionalEnergyFeed('mepso', { fetchFn: serve(raw('mepso-home.html')), nowMs: NOW, pdfReader: () => dated('22.11.2026') }), /does not match its link/, 'other faults are not skipped');
  });
});
