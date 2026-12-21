import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { __testing__ as healthTesting } from '../api/health.js';
import {
  IMD_RSMC_COASTAL_INDEX_URL,
  highSeasPageBulletin,
  parseImdHighSeasText,
  parseOdishaCoastalText,
  parseRsmcCoastalIndex,
  parseTamilNaduCoastalText,
  recoverImdPages,
} from '../scripts/lib/imd-alternate-sources.mjs';
import {
  IMD_HIGH_SEAS_URL,
  IMD_MAX_CONTENT_AGE_MIN,
  IMD_PRODUCTS,
  assembleImdSnapshot,
  declareImdRecords,
  fetchImdCycloneMarine,
  imdAfterPublish,
  imdContentMeta,
  parseImdBulletinHtml,
  shouldActivateImdSnapshot,
  validateImdEnvelope,
} from '../scripts/lib/imd-cyclone-marine.mjs';

const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures/imd');
const text = (name) => readFileSync(join(fixtures, 'alternate', `${name}.txt`), 'utf8');
const indexHtml = readFileSync(join(fixtures, 'alternate/rsmc-coastal-index.html'), 'utf8');
const iso = (ms) => new Date(ms).toISOString().slice(0, 16);
const HOUR = 60 * 60 * 1000;
// On 21 December the mausam bulletin pages all returned 404. Kerala, Odisha and
// Tamil Nadu had uploaded that morning's PDF; the other offices' last PDF had expired.
const NOW = Date.parse('2026-12-21T15:30:00Z');
const STATION_TEXT = {
  westBengal: 'west-bengal-20261220',
  southKerala: 'kerala-20261221',
  southGuj: 'gujarat-20261220',
  northMaha: 'maharashtra-goa-20261220',
  southOrissa: 'odisha-20261221',
  northTamil: 'tamil-nadu-north-20261221',
  southTamil: 'tamil-nadu-south-20261221',
  northAndhra: 'andhra-pradesh-20261220',
};

function code(run) {
  try {
    run();
  } catch (err) {
    return err.code || err.message;
  }
  return 'PARSED';
}

/** A one-page PDF that prints `content`, one text line per line. */
function pdf(content) {
  const lines = content.split('\n').map((line) => line.replace(/[^\x20-\x7e]/g, ' ').replace(/[\\()]/g, '\\$&'));
  const stream = `BT /F1 9 Tf 12 TL 40 1960 Td ${lines.map((line) => `(${line}) Tj T*`).join('\n')} ET`;
  const objects = [
    '<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 1200 2000]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>',
    `<</Length ${stream.length}>>stream\n${stream}\nendstream`, '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>',
  ];
  let body = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const at = body.length;
    body += `${index + 1} 0 obj${object}endobj\n`;
    return at;
  });
  const xref = body.length;
  body += `xref\n0 6\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, '0')} 00000 n \n`).join('')}`;
  return `${body}trailer<</Size 6/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`;
}

const reply = (body, type) => new Response(body, { status: 200, headers: { 'content-type': type } });

/** mausam answers 404 for every page; the two other official hosts answer from fixtures. */
function outageFetch({ stations = {}, highSeas = 'fqin01-20261221', respond } = {}) {
  const links = parseRsmcCoastalIndex(indexHtml);
  const pdfs = new Map(Object.entries({ ...STATION_TEXT, ...stations }).map(([station, name]) => [links.get(station), name]));
  const calls = [];
  const fetchFn = async (url, options) => {
    calls.push({ url, options });
    const override = respond?.(url);
    if (override) return override;
    if (url === IMD_HIGH_SEAS_URL) return reply(text(highSeas), 'text/plain');
    if (url === IMD_RSMC_COASTAL_INDEX_URL) return reply(indexHtml, 'text/html; charset=UTF-8');
    if (pdfs.has(url)) return reply(pdf(text(pdfs.get(url))), 'application/pdf');
    return new Response('not found', { status: 404 });
  };
  return { fetchFn, calls };
}

const sleep = async () => {};
async function run(t, { now = NOW, previous = null, recover = true, ...options } = {}) {
  t.mock.method(console, 'warn', () => {});
  const { fetchFn, calls } = outageFetch(options);
  const snapshot = await fetchImdCycloneMarine({
    fetchFn, now, previous, sleep, ...(recover ? { recoverPages: recoverImdPages } : {}),
  });
  return { snapshot, calls };
}
const rowsOf = (snapshot, page) => snapshot.records.filter((row) => row.page === page);

test('a mausam outage publishes the current bulletins IMD offers elsewhere, and nothing expired', async (t) => {
  const without = await run(t, { recover: false });
  assert.equal(without.snapshot.coverageState, 'unavailable');
  assert.equal(without.snapshot.records.length, 0);

  const { snapshot, calls } = await run(t);
  assert.equal(snapshot.coverageState, 'degraded');
  assert.equal(shouldActivateImdSnapshot(snapshot), true);
  assert.equal(validateImdEnvelope(snapshot), true, 'the seeder publishes this snapshot');
  assert.equal(declareImdRecords(snapshot), 12);
  assert.deepEqual(snapshot.seaBulletins.map((row) => row.area), [
    'Bay of Bengal, equator to 10°N', 'Bay of Bengal, north of 10°N', 'Arabian Sea, equator to 10°N', 'Arabian Sea, north of 10°N',
  ]);
  assert.deepEqual(snapshot.coastalBulletins.map((row) => row.area), [
    'Karnataka coast', 'North Kerala coast', 'South Kerala coast', 'Lakshadweep area',
    'North Odisha coast', 'South Odisha coast', 'North Tamilnadu coast', 'South Tamilnadu coast',
  ]);
  for (const row of snapshot.records) {
    assert.ok(row.expiresAt > NOW, row.id);
    assert.ok(row.centroid, `${row.area} has a map position`);
    assert.match(row.sourceUrl, /^https:\/\/(?:rsmcnewdelhi\.imd\.gov\.in|tgftp\.nws\.noaa\.gov)\//);
  }

  const { pages } = snapshot.products.coastalBulletin;
  for (const key of ['west-bengal-andaman-nicobar', 'gujarat', 'maharashtra-goa', 'andhra-pradesh']) {
    assert.deepEqual(pages[key], { status: 'failed', reason: 'HTTP 404', fallbackFailure: 'BULLETIN_EXPIRED' }, key);
  }
  assert.equal(pages.odisha.fallbackUsed, true);
  assert.equal(pages.odisha.primaryFailure, 'HTTP 404');
  // The sea-area pages stay failed: the high-seas bulletin is a different, coarser product.
  assert.equal(snapshot.products.seaBulletin.status, 'failed');
  assert.equal(snapshot.products.highSeasBulletin.status, 'ok');

  const alternates = calls.filter(({ url }) => !url.startsWith('https://mausam.imd.gov.in/'));
  assert.equal(alternates.length, 10);
  for (const { options } of alternates) {
    assert.equal(options.redirect, 'error');
    assert.ok(options.headers['User-Agent']);
  }
});

test('health keeps warning about the outage, but contains it once current records exist', async (t) => {
  const { SEED_META, STANDALONE_KEYS, classifyKey, isContainedHealthWarning } = healthTesting;
  const name = 'imdCycloneMarine';
  const classify = (snapshot) => {
    const evidence = new Map();
    const entry = classifyKey(name, STANDALONE_KEYS[name], { allowOnDemand: true }, {
      keyStrens: new Map([[STANDALONE_KEYS[name], 4096]]),
      keyErrors: new Map(),
      keyMetaValues: new Map([[SEED_META[name].key, JSON.stringify({
        fetchedAt: NOW, recordCount: declareImdRecords(snapshot), ...imdAfterPublish(snapshot).freshnessMetaPatch,
        ...imdContentMeta(snapshot, NOW), maxContentAgeMin: IMD_MAX_CONTENT_AGE_MIN,
      })]]),
      keyMetaErrors: new Map(),
      activationStates: new Map([[name, true]]),
      containmentEvidenceByName: evidence,
      now: NOW,
    });
    return { status: entry.status, contained: isContainedHealthWarning(entry, evidence.get(name), NOW) };
  };
  const outage = (await run(t, { recover: false })).snapshot;
  assert.deepEqual(classify(outage), { status: 'SEED_ERROR', contained: false });
  const first = (await run(t, { previous: outage })).snapshot;
  const second = (await run(t, { previous: first })).snapshot;
  assert.deepEqual(classify(second), { status: 'SEED_ERROR', contained: true });
});

test('a readable mausam site makes no alternate requests', async () => {
  const pageResults = {};
  for (const id of ['seaBulletin', 'coastalBulletin']) {
    pageResults[id] = Object.fromEntries(IMD_PRODUCTS[id].pages.map((page) => [page.key, {
      status: 'parsed', bulletin: parseImdBulletinHtml(readFileSync(join(fixtures, `${id}-${page.key}.html`), 'utf8'), id),
    }]));
  }
  const now = Date.parse('2026-10-16T11:00:00Z');
  const results = await recoverImdPages({ pageResults, now, sleep, fetchFn: async () => assert.fail('no request expected') });
  assert.deepEqual(results, pageResults);
  const snapshot = assembleImdSnapshot({ pageResults: results, now });
  assert.equal(snapshot.coverageState, 'ok');
  assert.equal(snapshot.products.highSeasBulletin.status, 'standby');
  assert.equal(validateImdEnvelope(snapshot), true);
});

test('sea-area records that are still valid are kept instead of the high-seas areas', async (t) => {
  const seaRow = (page, area) => ({
    page, area, id: page, issuedAt: NOW - 7 * HOUR, validFrom: NOW - 6 * HOUR, expiresAt: NOW + 5 * HOUR,
  });
  const previous = { coverageState: 'ok', seaBulletins: [seaRow('bay-of-bengal', 'South West Bay')], coastalBulletins: [] };
  const { snapshot } = await run(t, { previous });
  assert.deepEqual(snapshot.seaBulletins.map((row) => row.page), ['bay-of-bengal', 'high-seas-arabian-sea', 'high-seas-arabian-sea']);
});

test('an alternate never replaces a newer saved bulletin', async (t) => {
  const saved = {
    page: 'odisha', area: 'North Odisha coast', id: 'saved', issuedAt: NOW - HOUR, validFrom: NOW, expiresAt: NOW + 10 * HOUR,
  };
  const { snapshot } = await run(t, { previous: { coverageState: 'ok', seaBulletins: [], coastalBulletins: [saved] } });
  assert.deepEqual(rowsOf(snapshot, 'odisha').map((row) => row.id), ['saved']);
  assert.equal(snapshot.products.coastalBulletin.pages.odisha.fallbackFailure, 'BULLETIN_OLDER_THAN_SAVED');
});

test('a bulletin dated in the future is rejected', async (t) => {
  const { snapshot } = await run(t, { now: Date.parse('2026-12-20T15:30:00Z') });
  assert.equal(rowsOf(snapshot, 'odisha').length, 0);
  assert.equal(snapshot.products.coastalBulletin.pages.odisha.fallbackFailure, 'BULLETIN_FUTURE_DATED');
  assert.equal(snapshot.products.highSeasBulletin.pages['high-seas-bay-of-bengal'].reason, 'BULLETIN_FUTURE_DATED');
});

test('Tamil Nadu: each coast\'s own issue time is checked, and small differences are accepted', async (t) => {
  // Chennai types the issue time by hand, so the two PDFs of one issue can differ by some minutes.
  const southUrl = parseRsmcCoastalIndex(indexHtml).get('southTamil');
  const southIssuedAt = async (hhmm) => {
    const south = text('tamil-nadu-south-20261221').replace(/(TIME OF ISSUE ?: ?)\d{4}/, `$1${hhmm}`);
    const { snapshot } = await run(t, {
      now: Date.parse('2026-12-21T12:00:00Z'),
      respond: (url) => (url === southUrl ? reply(pdf(south), 'application/pdf') : null),
    });
    return { page: snapshot.products.coastalBulletin.pages['tamil-nadu'], rows: rowsOf(snapshot, 'tamil-nadu') };
  };
  const near = await southIssuedAt('0830');
  assert.equal(near.page.status, 'ok');
  assert.deepEqual(near.rows.map((row) => iso(row.issuedAt)), ['2026-12-21T08:00', '2026-12-21T08:00']);
  const future = await southIssuedAt('1500');
  assert.equal(future.rows.length, 0);
  assert.equal(future.page.fallbackFailure, 'BULLETIN_FUTURE_DATED');
});

test('an alternate past the 36-hour issue-age limit fails instead of reporting ok with no records', async (t) => {
  // This high-seas bulletin was issued at 08:00 on the 21st and forecasts to 00:00 on the 23rd.
  const at = async (now) => (await run(t, { now: Date.parse(now) })).snapshot;
  const current = await at('2026-12-22T19:59:00Z');
  assert.equal(current.products.highSeasBulletin.status, 'ok');
  assert.equal(current.seaBulletins.length, 4);
  const old = await at('2026-12-22T20:01:00Z');
  assert.equal(old.seaBulletins.length, 0);
  assert.equal(old.products.highSeasBulletin.pages['high-seas-bay-of-bengal'].reason, 'BULLETIN_TOO_OLD');
  assert.equal(old.coverageState, 'unavailable');
});

test('a blocked alternate host leaves the outage as it was', async (t) => {
  const { snapshot } = await run(t, { respond: () => new Response('blocked', { status: 403 }) });
  assert.equal(snapshot.coverageState, 'unavailable');
  assert.equal(snapshot.records.length, 0);
  assert.equal(shouldActivateImdSnapshot(snapshot), false);
  assert.equal(snapshot.products.coastalBulletin.pages.odisha.fallbackFailure, 'HTTP 403');
  assert.equal(snapshot.products.highSeasBulletin.pages['high-seas-arabian-sea'].reason, 'HTTP 403');
});

test('reads cyclone PDFs, which are larger than a quiet day\'s, up to a bounded size', async (t) => {
  // Odisha's PDFs were 526 to 758 KB during the October and November 2025 cyclones, and 269 KB on a quiet day.
  const odisha = parseRsmcCoastalIndex(indexHtml).get('southOrissa');
  const padded = async (bytes) => {
    const body = `${pdf(text('odisha-20261221'))}\n%${' '.repeat(bytes)}`;
    const { snapshot } = await run(t, { respond: (url) => (url === odisha ? reply(body, 'application/pdf') : null) });
    return snapshot.products.coastalBulletin.pages.odisha;
  };
  assert.equal((await padded(1024 * 1024)).status, 'ok');
  assert.equal((await padded(4 * 1024 * 1024)).fallbackFailure, 'BULLETIN_RESPONSE_TOO_LARGE');
});

test('one blocked host does not stop the other', async (t) => {
  const { snapshot } = await run(t, {
    respond: (url) => (url === IMD_HIGH_SEAS_URL ? new Response('blocked', { status: 403 }) : null),
  });
  assert.equal(snapshot.seaBulletins.length, 0);
  assert.equal(snapshot.coastalBulletins.length, 8);
});

test('an error page served with status 200 is not read as a bulletin', async (t) => {
  const { snapshot } = await run(t, {
    respond: (url) => (url.startsWith('https://mausam') ? null : reply('<html>maintenance</html>', 'text/html')),
  });
  assert.equal(snapshot.records.length, 0);
  assert.equal(snapshot.products.highSeasBulletin.pages['high-seas-arabian-sea'].reason, 'BULLETIN_CONTENT_TYPE');
  assert.equal(snapshot.products.coastalBulletin.pages.gujarat.fallbackFailure, 'ALTERNATE_LINK_MISSING');
});

test('recovery stops starting requests when its time budget is spent', async () => {
  const pageResults = Object.fromEntries(['seaBulletin', 'coastalBulletin'].map((id) => [id, Object.fromEntries(
    IMD_PRODUCTS[id].pages.map((page) => [page.key, { status: 'failed', reason: 'HTTP 404' }]),
  )]));
  const { fetchFn, calls } = outageFetch();
  let elapsed = 0;
  const startedAt = [];
  const results = await recoverImdPages({
    pageResults, now: NOW, fetchFn: (...args) => { startedAt.push(elapsed); return fetchFn(...args); }, sleep: async () => { elapsed += 25_000; }, clock: () => elapsed, budgetMs: 90_000,
  });
  assert.deepEqual(startedAt, [25_000, 50_000, 75_000]);
  assert.equal(calls.length, 3);
  assert.equal(results.coastalBulletin['andhra-pradesh'].reason, 'HTTP 404');
  assert.equal(results.coastalBulletin['andhra-pradesh'].fallbackFailure, 'ALTERNATE_TIME_LIMIT');
});

test('reads the latest PDF link of every station from the RSMC index', () => {
  const links = parseRsmcCoastalIndex(indexHtml);
  assert.equal(links.size, 15);
  assert.equal(links.get('southKerala'), 'https://rsmcnewdelhi.imd.gov.in/uploads/archive/49/49_eae37ae7498a576edfad.pdf');
  assert.equal(parseRsmcCoastalIndex(indexHtml.replaceAll('uploads/archive/49/', 'https://example.com/')).size, 0);
});

test('reads the printed layouts of the offices that upload the mausam page', async (t) => {
  const { snapshot } = await run(t, { now: Date.parse('2026-12-21T07:00:00Z') });
  const { pages } = snapshot.products.coastalBulletin;
  assert.deepEqual(['west-bengal-andaman-nicobar', 'maharashtra-goa', 'andhra-pradesh'].map((key) => [
    key, iso(pages[key].issuedAt), iso(pages[key].validFrom), iso(pages[key].validUntil), rowsOf(snapshot, key).map((row) => row.area),
  ]), [
    ['west-bengal-andaman-nicobar', '2026-12-20T16:06', '2026-12-20T21:00', '2026-12-21T09:00', ['Andaman area', 'West Bengal coast']],
    ['maharashtra-goa', '2026-12-20T15:37', '2026-12-20T22:00', '2026-12-21T10:00', ['North Maharashtra coast', 'South Maharashtra and Goa coast']],
    ['andhra-pradesh', '2026-12-20T16:00', '2026-12-20T21:00', '2026-12-21T09:00', ['North Andhra coast', 'South Andhra coast']],
  ]);
  const gujarat = await run(t, { now: Date.parse('2026-12-20T12:00:00Z') });
  assert.deepEqual(rowsOf(gujarat.snapshot, 'gujarat').map((row) => row.area), ['North Gujrath coast', 'South Gujrath coast']);
});

test('a printed bulletin with a blank synoptic row keeps its complete areas', async (t) => {
  const { snapshot } = await run(t, {
    now: Date.parse('2026-12-15T23:00:00Z'), stations: { southKerala: 'kerala-blank-synoptic-20261215' },
  });
  const rows = rowsOf(snapshot, 'kerala-karnataka-lakshadweep');
  assert.equal(rows.length, 4);
  assert.equal(rows[0].synopticSituation, null);
  assert.equal(snapshot.products.coastalBulletin.pages['kerala-karnataka-lakshadweep'].synopticOmitted, true);
});

test('Odisha: reads both coasts, and leaves the storm-surge row it does not print empty', () => {
  const bulletin = parseOdishaCoastalText(text('odisha-20261221'));
  assert.deepEqual([bulletin.issuedAt, bulletin.validFrom, bulletin.validUntil].map(iso), ['2026-12-21T07:30', '2026-12-21T10:00', '2026-12-21T22:00']);
  assert.deepEqual(bulletin.areas[0], {
    name: 'North Odisha coast', wind: 'NORTHERLY TO NORTH-EASTERLY 10-15 KNOTS.', weather: 'FAIR.', visibility: 'MODERATE.',
    seaCondition: 'SLIGHT.', portSignal: 'NIL.',
  });
});

test('Odisha: a cyclone issue keeps its narrative and port signals and raises an alert', async (t) => {
  const bulletin = parseOdishaCoastalText(text('odisha-storm-20251129'));
  assert.match(bulletin.synopticSituation, /^The Cyclonic Storm Ditwah/);
  assert.equal(bulletin.areas[1].weather, 'FAIR.');
  const { snapshot } = await run(t, { now: Date.parse('2025-11-29T22:00:00Z'), stations: { southOrissa: 'odisha-storm-20251129' } });
  assert.deepEqual(rowsOf(snapshot, 'odisha').map((row) => [row.hasPortSignal, row.portSignal]), [
    [true, 'KEEP HOISTED DISTANT WARNING SIGNAL NO-II (DW-II) AT ALL PORTS OF ODISHA.'],
    [true, 'KEEP HOISTED DISTANT WARNING SIGNAL NO-II (DW-II) AT ALL PORTS OF ODISHA.'],
  ]);
  assert.equal(snapshot.marineBulletins.filter((row) => /Odisha/.test(JSON.stringify(row)) && row.severity === 'Severe').length, 2);
});

test('Tamil Nadu: joins the two coast PDFs of one issue', () => {
  const north = text('tamil-nadu-north-20261221');
  const south = text('tamil-nadu-south-20261221');
  const bulletin = parseTamilNaduCoastalText(north, south);
  assert.deepEqual([bulletin.issuedAt, bulletin.validFrom, bulletin.validUntil].map(iso), ['2026-12-21T08:00', '2026-12-21T10:00', '2026-12-21T22:00']);
  assert.equal(bulletin.areas[0].stormSurgeWarning, 'NIL .');
  assert.match(bulletin.areas[1].stormSurgeWarning, /^Swell Surge Alert for the coast of KANNIYAKUMARI/);
  assert.doesNotMatch(bulletin.areas[1].stormSurgeWarning, /Duty Officer/);

  assert.equal(code(() => parseTamilNaduCoastalText(south, north)), 'BULLETIN_VALIDITY_MISSING');
  const nextIssue = south.replace('21/1000 UTC', '21/2200 UTC').replace(/TO\s+21\/2200 UTC/, 'TO 22/1000 UTC');
  assert.notEqual(nextIssue, south);
  assert.equal(code(() => parseTamilNaduCoastalText(north, nextIssue)), 'BULLETIN_VALIDITY_INCONSISTENT');
});

test('Tamil Nadu: a PDF that holds several coasts is read one coast at a time', () => {
  const combined = text('tamil-nadu-combined-20261128');
  const bulletin = parseTamilNaduCoastalText(combined, combined);
  assert.deepEqual(bulletin.areas.map((area) => [area.name, area.seaCondition, area.portSignal]), [
    ['North Tamilnadu coast', 'GENERALLY MODERATE.', 'NIL.'], ['South Tamilnadu coast', 'GENERALLY MODERATE.', 'NIL.'],
  ]);
});

test('Tamil Nadu: a two-page cyclone issue keeps the whole port signal and surge alert', () => {
  const storm = text('tamil-nadu-south-storm-20251129');
  const { areas: [, south], synopticSituation } = parseTamilNaduCoastalText(storm.replace('SOUTH TAMIL NADU COAST', 'NORTH TAMIL NADU COAST'), storm);
  assert.match(synopticSituation, /early morning of 30th November\.$/);
  assert.equal(south.portSignal, 'LOCAL WARNING SIGNAL NUMBER FOUR (IV) KEPT HOISTED AT PAMBAN AND THOOTHUKUDI PORTS. INFORMATORY MESSAGE SENT TO RAMESWARAM AND COLACHAL PORTS.');
  assert.match(south.stormSurgeWarning, /0\.9 - 1\.0 m height/);
});

test('Tamil Nadu: a window that crosses a month or year end is dated correctly', () => {
  const shift = (name) => text(name).replace('21-12-2026', '31-12-2026').replace(/21\/1000 UTC/, '31/2200 UTC').replace(/21\/2200 UTC/, '01/1000 UTC');
  const bulletin = parseTamilNaduCoastalText(shift('tamil-nadu-north-20261221'), shift('tamil-nadu-south-20261221'));
  assert.deepEqual([bulletin.validFrom, bulletin.validUntil].map(iso), ['2026-12-31T22:00', '2027-01-01T10:00']);
});

test('coastal layouts that lose a field, an area or a date fail closed', () => {
  const odisha = text('odisha-20261221');
  const north = text('tamil-nadu-north-20261221');
  const south = text('tamil-nadu-south-20261221');
  const cases = [
    [() => parseOdishaCoastalText(odisha.replace(/PORT WARNING-: NIL\.\n/, '')), 'BULLETIN_AREA_INCOMPLETE'],
    [() => parseOdishaCoastalText(odisha.replace('SOUTH ODISHA COAST', 'SOUTH COAST')), 'BULLETIN_AREAS_MISSING'],
    [() => parseOdishaCoastalText(odisha.replace('MC BHUBANESWAR', 'MC RANCHI')), 'BULLETIN_OFFICE_MISSING'],
    [() => parseOdishaCoastalText(odisha.replaceAll('21.12.2026', '31.02.2026')), 'BULLETIN_VALIDITY_INCONSISTENT'],
    [() => parseTamilNaduCoastalText(north.replace(/VISIBILITY.*\n/, ''), south), 'BULLETIN_AREA_INCOMPLETE'],
    [() => parseTamilNaduCoastalText(north.replace(/OCEAN CURRENT.*\n/, ''), south), 'BULLETIN_AREA_INCOMPLETE'],
    [() => parseTamilNaduCoastalText(north.replace(/TIME OF ISSUE.*/, ''), south), 'BULLETIN_ISSUE_TIME_MISSING'],
  ];
  for (const [parse, expected] of cases) assert.equal(code(parse), expected);
});

test('high seas: reads four areas for two periods and joins wrapped lines', () => {
  const parsed = parseImdHighSeasText(text('fqin01-20261221'));
  assert.equal(iso(parsed.issuedAt), '2026-12-21T08:00');
  assert.equal(parsed.stormWarning, 'NIL.');
  assert.match(parsed.synopticSituation, /WEST-NORTHWESTWARDS AND INTENSIFY INTO A DEPRESSION/);
  assert.match(parsed.synopticSituation, /INDIAN OCEAN & ADJOINING/);
  assert.deepEqual(parsed.forecasts.map((row) => [row.code, iso(row.validFrom), iso(row.validUntil)]), ['A1', 'A2', 'A3', 'A4'].flatMap((area) => [
    [area, '2026-12-21T09:00', '2026-12-22T00:00'], [area, '2026-12-22T00:00', '2026-12-23T00:00'],
  ]));
  assert.deepEqual(parsed.forecasts[4], {
    ...parsed.forecasts[4], wind: 'NE/E-LY 10/20 KTS BEC CYCLONIC 10/20 KTS AT 84 DEG E AND 4 DEG N.',
    waveHeight: '1.5-3.0 MTR.', weather: 'WIDESPREAD RA/TS.', visibility: 'VERY POOR.',
  });
  assert.equal(parsed.forecasts.at(-1).visibility, '1) E OF 87 DEG E: GOOD. 2) REST AREA: GOOD.');
});

test('high seas: accepts the date spellings of older issues, and a missing issue time', () => {
  const winter = parseImdHighSeasText(text('fqin01-20241216'));
  assert.deepEqual([winter.issuedAt, winter.forecasts[0].validUntil].map(iso), ['2024-12-16T17:00', '2024-12-17T12:00']);
  const monsoon = parseImdHighSeasText(text('fqin01-20260714'));
  assert.equal(iso(monsoon.issuedAt), '2026-07-14T18:00');
  assert.equal(monsoon.forecasts.length, 8);
});

test('high seas: publishes the period in force', () => {
  const parsed = parseImdHighSeasText(text('fqin01-20261221'));
  const at = (time) => highSeasPageBulletin(parsed, 'high-seas-bay-of-bengal', Date.parse(time));
  assert.equal(at('2026-12-21T23:59:00Z').areas[0].wind, 'NE/E-LY 10/20 KTS BEC CYCLONIC 10/20 KTS AT 84 DEG E AND 4 DEG N.');
  assert.equal(at('2026-12-22T00:00:00Z').areas[0].wind, 'NE/E-LY 10/20 KTS BEC CYCLONIC 10/20 KTS AT 85 DEG E AND 5 DEG N.');
  assert.equal(iso(at('2026-12-23T06:00:00Z').validUntil), '2026-12-23T00:00');
});

test('high seas: a storm warning alerts the sea it names, or both seas when it names neither', async (t) => {
  const warned = async (warning) => {
    const { snapshot } = await run(t, {
      respond: (url) => (url === IMD_HIGH_SEAS_URL
        ? reply(text('fqin01-20261221').replace('STORM WARNING: NIL.', `STORM WARNING: ${warning}`), 'text/plain') : null),
    });
    return snapshot.seaBulletins.filter((row) => row.hasTttWarning).map((row) => row.page);
  };
  const bay = Array(2).fill('high-seas-bay-of-bengal');
  const arabian = Array(2).fill('high-seas-arabian-sea');
  assert.deepEqual(await warned('CYCLONIC STORM OVER SOUTHWEST BAY OF BENGAL.'), bay);
  assert.deepEqual(await warned('DEPRESSION OVER EASTCENTRAL ARABIAN SEA.'), arabian);
  assert.deepEqual(await warned('CYCLONIC STORM NEAR 10.4 N 80.6 E.'), [...bay, ...arabian]);
});

test('high seas: a changed layout fails closed', () => {
  const raw = text('fqin01-20261221');
  const cases = [
    [raw.replace('FQIN01', 'FQIN02'), 'BULLETIN_TITLE_MISSING'],
    [raw.replace('ISSUED BY: INDIA METEOROLOGICAL', 'ISSUED BY: OTHER'), 'BULLETIN_OFFICE_MISSING'],
    [raw.replace('PART-I STORM WARNING: NIL.', ''), 'BULLETIN_STORM_WARNING_MISSING'],
    [raw.replaceAll('BOB A4-FORECAST', 'BOB A5-FORECAST'), 'BULLETIN_AREAS_MISSING'],
    [raw.replace('II) WAVE HEIGHT: 1.5-4.0 MTR.', ''), 'BULLETIN_AREA_INCOMPLETE'],
    [raw.replace('21-12-2026/0800', '11-12-2026/0800'), 'BULLETIN_ISSUE_TIME_MISSING'],
  ];
  for (const [input, expected] of cases) assert.equal(code(() => parseImdHighSeasText(input)), expected);
});
