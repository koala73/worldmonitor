import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as XLSX from '@e965/xlsx';
import { buildEnvelope } from '../scripts/_seed-envelope-source.mjs';

import {
  easternInstant,
  fetchEconomicCalendar,
  fredReleaseAt,
  parseBeaReleaseTimes,
  parseEcbCouncilDates,
  parseFomcDates,
} from '../scripts/seed-economic-calendar.mjs';

function fedRow(month, days, note = '') {
  return `
        <div class="row fomc-meeting" ">
            <div class="fomc-meeting__month col-xs-5 col-sm-3 col-md-2"><strong>${month}</strong></div>
            <div class="fomc-meeting__date col-xs-4 col-sm-9 col-md-10 col-lg-1">${days}</div>
            <div class="col-xs-12 col-md-4 col-lg-2">
               <strong>Statement:</strong><br>
            </div>
            <div class="col-xs-12 col-md-4 col-lg-4 fomc-meeting__minutes">${note}</div>
        </div>`;
}

function fedSection(year, rows) {
  return `<div class="panel-heading"><h4><a id="${year}">${year} FOMC Meetings</a></h4></div>${rows.join('')}`;
}

const FED_PAGE = [
  fedSection(2026, [fedRow('October', '27-28'), fedRow('December', '8-9*')]),
  fedSection(2024, [fedRow('Apr/May', '30-1'), fedRow('September', '22 (notation vote)'), fedRow('November', '6-7')]),
  fedSection(2027, [
    fedRow('January', '26-27', '<a href="/newsevents/pressreleases/monetary20270127b.htm">Statement on Longer-Run Goals and Monetary Policy Strategy</a>'),
    fedRow('October', '26-27', '<p>Monetary Policy Strategy Meeting</p>'),
    fedRow('November', '16-17*'),
  ]),
  '<p>Note: A two-day meeting is scheduled for January 25-26, 2028. Each meeting date is tentative until confirmed at the meeting immediately preceding it.</p>',
].join('\n');

function ecbEntry(date, description) {
  return `<dt> \t\n${date}\n</dt>\n<dd>        \n${description}<br>\n</dd>\t        \t\n`;
}

const ECB_PAGE = `<div class="definition-list -zebra"><dl>
${ecbEntry('25/11/2026', 'Governing Council of the ECB: non-monetary policy meeting (in Frankfurt)')}
${ecbEntry('26/11/2026', 'General Council meeting of the ECB in Frankfurt')}
${ecbEntry('16/12/2026', 'Governing Council of the ECB: monetary policy meeting in Frankfurt (Day 1)')}
${ecbEntry('17/12/2026', 'Governing Council of the ECB: monetary policy meeting in Frankfurt (Day 2), followed by press conference')}
${ecbEntry('03/02/2027', 'Governing Council of the ECB: monetary policy meeting in Frankfurt (Day 1)')}
${ecbEntry('04/02/2027', 'Governing Council of the ECB: monetary policy meeting in Frankfurt (Day 2), followed by press conference')}
</dl></div>`;

describe('economic calendar central bank dates', () => {
  it('reads every scheduled FOMC decision, skipping strategy meetings, even when a note carries an inline future date', () => {
    assert.deepEqual(parseFomcDates(FED_PAGE), [
      '2024-05-01',
      '2024-11-07',
      '2026-10-28',
      '2026-12-09',
      '2027-01-27',
      '2027-11-17',
      '2028-01-26',
    ]);
  });

  it('labels only the ECB Day 2 entry of each monetary policy meeting as a rate decision', () => {
    assert.deepEqual(parseEcbCouncilDates(ECB_PAGE), ['2026-12-17', '2027-02-04']);
  });
});

describe('economic calendar release times', () => {
  it('converts US Eastern wall-clock times to UTC across daylight saving', () => {
    assert.equal(easternInstant('2026-11-25', '08:30'), Date.parse('2026-11-25T13:30:00.000Z'));
    assert.equal(easternInstant('2026-07-15', '08:30'), Date.parse('2026-07-15T12:30:00.000Z'));
    assert.equal(easternInstant('2026-03-08', '14:00'), Date.parse('2026-03-08T18:00:00.000Z'));
    assert.equal(easternInstant('2026-11-01', '08:30'), Date.parse('2026-11-01T13:30:00.000Z'));
  });

  it('takes GDP and PCE times from the BEA schedule, including off-hour releases', () => {
    const bea = {
      'Gross Domestic Product': { release_dates: ['2026-11-25T13:30:00+00:00'] },
      'Personal Income and Outlays': { release_dates: ['2026-01-22T15:00:00+00:00', 'not-a-date'] },
    };
    assert.deepEqual([...parseBeaReleaseTimes(bea, 'Personal Income and Outlays')], [
      ['2026-01-22', Date.parse('2026-01-22T15:00:00Z')],
    ]);
    const gdp = { event: 'GDP', beaRelease: 'Gross Domestic Product' };
    assert.equal(fredReleaseAt(gdp, '2026-11-25', bea), Date.parse('2026-11-25T13:30:00.000Z'));
    assert.equal(fredReleaseAt(gdp, '2026-12-23', bea), 0);
    assert.equal(fredReleaseAt(gdp, '2026-11-25', null), 0);
    assert.equal(fredReleaseAt({ event: 'CPI', etTime: '08:30' }, '2026-12-10', null), Date.parse('2026-12-10T13:30:00.000Z'));
  });
});

const GDP_DATE = '2026-12-23';
const GDP_RELEASE_AT = Date.parse(`${GDP_DATE}T13:30:00Z`);

function gdpVintageWorkbook(headline, { sheet = 'Vintage History', dateColumn = 'Release Date', priorRevisionDate = 'Dec 23, 2026' } = {}) {
  const header = [null, null, 'GDP', 'GDI', 'Real GDP', 'Real GDI', dateColumn];
  const estimate = (stage, rate, releaseDate) => [null, stage, null, null, rate, null, releaseDate];
  const rows = [
    ['2026Q3'],
    header,
    ...(headline == null ? [] : [estimate('Third', headline, 'Dec 23, 2026')]),
    estimate('Second', '4.3', 'Nov 25, 2026'),
    estimate('Advance', '3.4', 'Oct 29, 2026 GDI not published'),
    ['2026Q2'],
    header,
    estimate('Revised', '2.4', priorRevisionDate),
    estimate('Third', '2.2', 'Sep 30, 2026'),
  ];
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), sheet);
  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
}

function gdpSeedFixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: GDP_RELEASE_AT });
  const fixtureEnv = {
    FRED_API_KEY: 'calendar-fixture',
    PROXY_URL: '',
    UPSTASH_REDIS_REST_URL: 'https://calendar-redis.invalid',
    UPSTASH_REDIS_REST_TOKEN: 'calendar-fixture',
    WM_SEED_RETRY_DELAY_MS: '0',
  };
  const savedEnv = Object.fromEntries(Object.keys(fixtureEnv).map((key) => [key, process.env[key]]));
  Object.assign(process.env, fixtureEnv);
  t.after(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  let scenario;
  let vintageRequests;
  let snapshotRequests;
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = new URL(input);
    if (url.hostname === 'calendar-redis.invalid') {
      snapshotRequests++;
      assert.equal(decodeURIComponent(url.pathname), '/get/economic:econ-calendar:v1');
      if (scenario.redisStatus !== 200) return new Response(null, { status: scenario.redisStatus });
      return Response.json({ result: scenario.snapshot === null ? null : JSON.stringify(scenario.snapshot) });
    }
    if (url.pathname.endsWith('/release_dates.json')) {
      if (scenario.beaScheduleStatus !== 200) return new Response(null, { status: scenario.beaScheduleStatus });
      if (scenario.beaScheduleMalformed) {
        return Response.json({ 'Gross Domestic Product': { release_dates: {} } });
      }
      return Response.json(scenario.releaseTimeKnown
        ? { 'Gross Domestic Product': { release_dates: [new Date(scenario.beaReleaseAt).toISOString()] } }
        : {});
    }
    if (url.pathname.endsWith('/gdp-gdi-vintage-history.xlsx')) {
      vintageRequests++;
      if (scenario.workbookStatus !== 200) return new Response(null, { status: scenario.workbookStatus });
      return new Response(gdpVintageWorkbook(scenario.headline, scenario.workbookLayout));
    }
    switch (url.hostname) {
      case 'www.federalreserve.gov': return new Response(FED_PAGE);
      case 'www.ecb.europa.eu': return new Response(ECB_PAGE);
      case 'ec.europa.eu': return Response.json({});
      case 'api.stlouisfed.org':
        if (url.pathname === '/fred/release/dates') {
          assert.equal(url.searchParams.get('limit'), '1000');
          const releaseId = url.searchParams.get('release_id');
          if (releaseId === '53' && scenario.fredGdpStatus !== 200) {
            return new Response(null, { status: scenario.fredGdpStatus });
          }
          if (releaseId === '53' && scenario.fredGdpMissingDates) return Response.json({});
          if (releaseId === '53' && scenario.fredGdpPage) return Response.json(scenario.fredGdpPage);
          const release_dates = (releaseId === '53' && scenario.gdpScheduled) || releaseId === '10'
            ? [{ date: GDP_DATE }]
            : [];
          if (scenario.malformedFredDates && (releaseId === '53' || releaseId === '10')) {
            release_dates.push({ date: null });
          }
          return Response.json({ release_dates });
        }
        return Response.json({
          observations: url.searchParams.get('series_id') === 'A191RL1Q225SBEA' ? [
            { date: '2026-07-01', value: '4.3' },
            { date: '2026-04-01', value: '2.2' },
          ] : [],
        });
      default: assert.fail(`Unexpected calendar source ${url.hostname}`);
    }
  });

  return async ({ now = GDP_RELEASE_AT, ...overrides } = {}) => {
    t.mock.timers.setTime(now);
    vintageRequests = 0;
    snapshotRequests = 0;
    scenario = {
      headline: null, releaseTimeKnown: true, workbookStatus: 200, fredGdpStatus: 200,
      beaScheduleStatus: 200, beaReleaseAt: GDP_RELEASE_AT,
      gdpScheduled: true, snapshot: null, redisStatus: 200, ...overrides,
    };
    const seed = await fetchEconomicCalendar();
    const gdp = seed.events.find(({ event }) => event === 'GDP');
    return { gdp, vintageRequests, snapshotRequests, seed };
  };
}

function cachedCalendar(seed, sourceVersion = 'fred-bea-gdp-v1') {
  return buildEnvelope({
    fetchedAt: Date.parse(seed.asOf),
    recordCount: seed.events.length,
    sourceVersion,
    schemaVersion: 1,
    state: 'OK',
    data: seed,
  });
}

describe('economic calendar GDP actuals', () => {
  it('keeps the row scheduled until its publication time, even when the source is ready early', async (t) => {
    const run = gdpSeedFixture(t);
    const { gdp, vintageRequests, snapshotRequests } = await run({ now: GDP_RELEASE_AT - 1, headline: '4.6' });
    assert.equal(gdp.releaseAt, GDP_RELEASE_AT);
    assert.equal(gdp.actual, '');
    assert.equal(vintageRequests, 0);
    assert.equal(snapshotRequests, 0);
  });

  it('waits for the exact estimate when the published series still has the previous estimate', async (t) => {
    const { gdp, seed } = await gdpSeedFixture(t)({ now: GDP_RELEASE_AT + 1 });
    assert.equal(gdp.actual, '');
    assert.equal(gdp.previous, '');
    assert.equal(seed.recentPrints.find(({ event }) => event === 'GDP')?.actual, '4.3');
  });

  it('fills a confirmed estimate at publication even when its value is unchanged', async (t) => {
    const { gdp, snapshotRequests } = await gdpSeedFixture(t)({ headline: '4.3' });
    assert.equal(gdp.actual, '4.3');
    assert.equal(gdp.previous, '2.4');
    assert.equal(snapshotRequests, 0);
  });

  it('fills the previous day’s release after a delayed update', async (t) => {
    const { gdp } = await gdpSeedFixture(t)({ now: Date.parse('2026-12-24T01:00:00Z'), headline: '4.6' });
    assert.equal(gdp.actual, '4.6');
    assert.equal(gdp.unit, '%');
  });

  it('leaves the actual empty when the authoritative release time is unknown', async (t) => {
    const { gdp, vintageRequests } = await gdpSeedFixture(t)({ now: GDP_RELEASE_AT + 1, headline: '4.6', releaseTimeKnown: false });
    assert.equal(gdp.releaseAt, 0);
    assert.equal(gdp.actual, '');
    assert.equal(vintageRequests, 0);
  });

  it('keeps a confirmed actual through a failed refresh, an older workbook, and a missing schedule', async (t) => {
    const run = gdpSeedFixture(t);
    const confirmed = await run({ headline: '4.6' });
    let snapshot = cachedCalendar(confirmed.seed);
    const now = Date.parse('2026-12-24T01:00:00Z');

    for (const overrides of [{ workbookStatus: 503 }, { headline: null }, { releaseTimeKnown: false }]) {
      const { gdp, seed, snapshotRequests } = await run({ now, snapshot, ...overrides });
      assert.equal(gdp.actual, '4.6');
      assert.equal(gdp.previous, '2.4');
      assert.equal(gdp.releaseAt, GDP_RELEASE_AT);
      assert.equal(snapshotRequests, 1);
      snapshot = cachedCalendar(seed);
    }

    const { gdp, snapshotRequests } = await run({ now, snapshot, headline: '4.7' });
    assert.equal(gdp.actual, '4.7');
    assert.equal(snapshotRequests, 0);
  });

  it('uses BEA’s schedule when FRED’s GDP date list fails', async (t) => {
    const run = gdpSeedFixture(t);
    const scheduled = await run({ now: GDP_RELEASE_AT - 1, fredGdpStatus: 503, headline: '4.6' });
    assert.equal(scheduled.gdp?.releaseAt, GDP_RELEASE_AT);
    assert.equal(scheduled.gdp?.actual, '');
    assert.equal(scheduled.vintageRequests, 0);
    const confirmed = await run({ fredGdpStatus: 503, headline: '4.6' });
    assert.equal(confirmed.gdp?.actual, '4.6');
  });

  it('keeps valid dates from partial FRED schedules when the BEA schedule is unavailable', async (t) => {
    const { gdp, seed } = await gdpSeedFixture(t)({
      now: GDP_RELEASE_AT - 1, malformedFredDates: true, releaseTimeKnown: false,
    });
    assert.equal(gdp?.date, GDP_DATE);
    assert.equal(gdp?.actual, '');
    assert.ok(seed.events.some(({ event, date }) => event === 'CPI' && date === GDP_DATE));
  });

  it('reuses the scheduled GDP time during a partial FRED response and BEA schedule outage', async (t) => {
    const run = gdpSeedFixture(t);
    const scheduled = await run({ now: GDP_RELEASE_AT - 60 * 60_000 });
    const outage = { malformedFredDates: true, beaScheduleStatus: 503, headline: '4.6' };
    const pending = await run({ now: GDP_RELEASE_AT - 10 * 60_000, ...outage, snapshot: cachedCalendar(scheduled.seed) });
    assert.equal(pending.gdp?.releaseAt, GDP_RELEASE_AT);
    assert.equal(pending.gdp?.actual, '');
    assert.equal(pending.gdp?.previous, '');
    assert.equal(pending.vintageRequests, 0);
    assert.equal(pending.snapshotRequests, 1);

    // Once the restored time passes, the vintage BEA published that day fills the row.
    const released = await run({ now: GDP_RELEASE_AT + 1, ...outage, snapshot: cachedCalendar(scheduled.seed) });
    assert.equal(released.gdp?.releaseAt, GDP_RELEASE_AT);
    assert.equal(released.gdp?.actual, '4.6');
    assert.equal(released.gdp?.previous, '2.4');
    assert.equal(released.vintageRequests, 1);
    assert.equal(released.snapshotRequests, 1);

    const unpublished = await run({
      now: GDP_RELEASE_AT + 1, ...outage, headline: null, snapshot: cachedCalendar(scheduled.seed),
    });
    assert.equal(unpublished.gdp?.actual, '');
    assert.equal(unpublished.vintageRequests, 1);

    const { gdp: knownTime } = await run({
      now: GDP_RELEASE_AT - 10 * 60_000, ...outage,
      malformedFredDates: false, snapshot: cachedCalendar(scheduled.seed),
    });
    assert.equal(knownTime?.releaseAt, GDP_RELEASE_AT);

    const { gdp } = await run({
      now: GDP_RELEASE_AT - 10 * 60_000, ...outage, snapshot: cachedCalendar(scheduled.seed, 'fred-v1'),
    });
    assert.equal(gdp?.releaseAt, 0);
    assert.equal(gdp?.actual, '');
  });

  it('retains published GDP when the FRED date list fails and BEA cannot confirm the release again', async (t) => {
    const run = gdpSeedFixture(t);
    const confirmed = await run({ headline: '4.6' });
    const snapshot = cachedCalendar(confirmed.seed);
    const now = Date.parse('2026-12-24T01:00:00Z');

    for (const schedules of [
      { fredGdpStatus: 503 },
      { fredGdpStatus: 503, releaseTimeKnown: false },
      { fredGdpMissingDates: true, beaScheduleMalformed: true },
      { malformedFredDates: true, gdpScheduled: false, releaseTimeKnown: false },
    ]) {
      const { gdp, seed, snapshotRequests } = await run({ now, snapshot, workbookStatus: 503, ...schedules });
      assert.equal(gdp?.actual, '4.6');
      assert.equal(gdp?.previous, '2.4');
      assert.equal(gdp?.releaseAt, GDP_RELEASE_AT);
      assert.equal(seed.events.filter(({ event }) => event === 'GDP').length, 1);
      assert.ok(seed.events.some(({ event }) => event === 'CPI'));
      assert.equal(snapshotRequests, 1);
    }

    const { gdp } = await run({ now, snapshot, gdpScheduled: false });
    assert.equal(gdp, undefined, 'a healthy FRED response can remove a release');
  });

  it('recovers confirmed GDP when a FRED page does not cover the calendar window', async (t) => {
    const run = gdpSeedFixture(t);
    const confirmed = await run({ headline: '4.6' });
    const snapshot = cachedCalendar(confirmed.seed);
    const now = Date.parse('2026-12-24T01:00:00Z');
    const shortPage = { count: 2, offset: 0, limit: 1000, release_dates: [{ date: '2026-11-25' }] };
    for (const fredGdpPage of [
      shortPage,
      { ...shortPage, offset: 1 },
      { ...shortPage, limit: 1, release_dates: [{ date: '2027-02-25' }] },
      { ...shortPage, limit: 1, sort_order: 'asc' },
      {
        ...shortPage, count: 3, limit: 2, sort_order: 'desc',
        release_dates: [{ date: '2026-11-24' }, ...shortPage.release_dates],
      },
    ]) {
      const recovered = await run({ now, snapshot, workbookStatus: 503, fredGdpPage });
      assert.equal(recovered.gdp?.actual, '4.6');
      assert.equal(recovered.gdp?.releaseAt, GDP_RELEASE_AT);
      assert.ok(recovered.seed.events.some(({ event }) => event === 'CPI'));
      assert.equal(recovered.snapshotRequests, 1);
    }

    for (const fredGdpPage of [
      { ...shortPage, limit: 1 },
      { ...shortPage, count: 0, release_dates: [] },
    ]) {
      const complete = await run({ now, snapshot, fredGdpPage });
      assert.equal(complete.gdp, undefined);
      assert.equal(complete.snapshotRequests, 0);
    }
  });

  it('keeps a scheduled GDP release missing from a short FRED page during a BEA outage', async (t) => {
    const run = gdpSeedFixture(t);
    const now = GDP_RELEASE_AT - 10 * 60_000;
    const scheduled = await run({ now });
    const snapshot = cachedCalendar(scheduled.seed);
    const shortPage = { count: 2, offset: 0, limit: 1000, release_dates: [{ date: '2026-11-25' }] };
    const recovered = await run({ now, snapshot, beaScheduleStatus: 503, fredGdpPage: shortPage });
    assert.deepEqual(recovered.gdp, scheduled.gdp);
    assert.equal(recovered.vintageRequests, 0);

    const rescheduledAt = Date.parse('2026-12-28T13:30:00Z');
    const rescheduled = await run({ now, snapshot, beaReleaseAt: rescheduledAt, fredGdpPage: shortPage });
    assert.equal(rescheduled.gdp?.releaseAt, rescheduledAt);
    assert.equal(rescheduled.seed.events.filter(({ event }) => event === 'GDP').length, 1);

    const staleDate = await run({
      now, snapshot, beaReleaseAt: rescheduledAt,
      fredGdpPage: { ...shortPage, release_dates: [{ date: GDP_DATE }] },
    });
    assert.equal(staleDate.gdp?.releaseAt, 0);
    assert.ok(staleDate.seed.events.some(({ event, releaseAt }) => event === 'GDP' && releaseAt === rescheduledAt));

    const complete = await run({
      now, snapshot, beaScheduleStatus: 503, fredGdpPage: { ...shortPage, count: 0, release_dates: [] },
    });
    assert.equal(complete.gdp, undefined);
  });

  it('rejects a cached GDP actual from a different release or an older seeder', async (t) => {
    const run = gdpSeedFixture(t);
    const confirmed = await run({ headline: '4.6' });
    const oldRelease = structuredClone(confirmed.seed);
    oldRelease.events.find(({ event }) => event === 'GDP').date = '2026-11-25';
    const rescheduled = structuredClone(confirmed.seed);
    rescheduled.events.find(({ event }) => event === 'GDP').releaseAt -= 60_000;
    const earlySnapshot = cachedCalendar(confirmed.seed);
    earlySnapshot._seed.fetchedAt = GDP_RELEASE_AT - 1;
    const failedSnapshot = cachedCalendar(confirmed.seed);
    failedSnapshot._seed.state = 'ERROR';
    for (const snapshot of [
      cachedCalendar(rescheduled),
      earlySnapshot,
      failedSnapshot,
      cachedCalendar(confirmed.seed, 'fred-v1'),
      confirmed.seed,
    ]) {
      const { gdp } = await run({ snapshot });
      assert.equal(gdp.actual, '');
      assert.equal(gdp.previous, '');
    }
    for (const snapshot of [cachedCalendar(oldRelease), earlySnapshot, cachedCalendar(confirmed.seed, 'fred-v1')]) {
      const { gdp } = await run({ snapshot, fredGdpStatus: 503, releaseTimeKnown: false });
      assert.equal(gdp, undefined);
    }
  });

  it('skips a vintage whose publication date does not exist instead of rolling it over', async (t) => {
    // Unchecked, "Nov 31, 2026" parses as Dec 1 and becomes the prior quarter's latest vintage.
    const { gdp } = await gdpSeedFixture(t)({ headline: '4.6', workbookLayout: { priorRevisionDate: 'Nov 31, 2026' } });
    assert.equal(gdp.actual, '4.6');
    assert.equal(gdp.previous, '2.2');
  });

  it('leaves GDP unconfirmed when BEA changes the workbook layout, and keeps a confirmed actual', async (t) => {
    const run = gdpSeedFixture(t);
    const confirmed = await run({ headline: '4.6' });
    for (const workbookLayout of [{ sheet: 'Vintages' }, { dateColumn: 'Publication Date' }]) {
      const fresh = await run({ headline: '4.6', workbookLayout });
      assert.equal(fresh.gdp.actual, '', JSON.stringify(workbookLayout));
      assert.equal(fresh.snapshotRequests, 1);

      const kept = await run({ headline: '4.6', workbookLayout, snapshot: cachedCalendar(confirmed.seed) });
      assert.equal(kept.gdp.actual, '4.6', JSON.stringify(workbookLayout));
      assert.equal(kept.gdp.previous, '2.4');
    }
  });

  it('fails the refresh when an unreadable cache could hold the confirmed actual', async (t) => {
    const run = gdpSeedFixture(t);
    await assert.rejects(run({ workbookStatus: 503, redisStatus: 503 }), /Redis snapshot read failed: HTTP 503/);
  });
});
