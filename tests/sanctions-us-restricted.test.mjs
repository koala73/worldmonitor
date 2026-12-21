// US restricted-party lists that are not in the Consolidated Screening List
// (DoD 1260H, Section 889, FCC Covered List, UFLPA) feed screening and the
// change feed. The fixtures are the agencies' own pages, read on 2026-12-21.
// last-release.json is what production held that day from the feed these pages
// replaced: { source: { id: [name, listedAtMs, ...aliases] } }.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  DHS_UFLPA_URL, FCC_COVERED_LIST_URL, URP_SOURCES, URP_TIMEOUT_MS,
  ingestUsRestrictedEntries, parse1260hNotice, urpFetchBudget,
} from '../scripts/_us-restricted-sanctions.mjs';
import { screenSanctions } from '../server/_shared/sanctions-screen.ts';

const file = name => readFileSync(new URL(`./fixtures/us-restricted-lists/${name}`, import.meta.url), 'utf8');
const lastRelease = JSON.parse(file('last-release.json'));
const now = Date.UTC(2026, 11, 21, 18);
const NOVOGENE = 'US-1260H:us_dod_1260h-novogene-company-limited';

/** Fixture file for an official URL. */
function fixtureFor(url) {
  const { hostname, pathname, searchParams } = new URL(url);
  if (hostname === 'www.federalregister.gov') {
    return searchParams.get('conditions[agencies][]') === 'defense-department' ? 'search-1260h.json' : 'search-uflpa.json';
  }
  if (hostname === 'www.govinfo.gov') return pathname.split('/').at(-1);
  if (hostname === 'www.ecfr.gov') return pathname.endsWith('titles.json') ? 'ecfr-titles.json' : 'ecfr-52.204-25.xml';
  if (url === FCC_COVERED_LIST_URL) return 'fcc-covered-list.html';
  if (url === DHS_UFLPA_URL) return 'dhs-uflpa.html';
  throw new Error(`unexpected request: ${url}`);
}

// `pages` replaces a page by name: a string is its body, a number an HTTP status, a function edits the fixture.
function agencies(pages = {}) {
  const seen = [];
  const fetchFn = async (url, init) => {
    seen.push({ url, init });
    const name = fixtureFor(url);
    const page = pages[name];
    if (typeof page === 'number') return new Response('unavailable', { status: page });
    return new Response(typeof page === 'function' ? page(file(name)) : page ?? file(name));
  };
  return { fetchFn, seen };
}

const ingest = (pages, options = {}) => ingestUsRestrictedEntries({ ...agencies(pages), now, ...options });
const summary = records => Object.fromEntries(records.map(r => [r.id, [r.name, Number(r.effectiveAt), ...r._aliases]]));
const editSearch = change => text => {
  const body = JSON.parse(text);
  change(body);
  return JSON.stringify(body);
};
const addNotice = notice => editSearch(body => {
  body.results.push({ html_url: 'https://www.federalregister.gov/documents/x', ...notice });
  body.count += 1;
});
const notice = (title, body) => `<html><pre>\n${title}\n\n${body}\n\n    Dated: December 18, 2026.\n[FR Doc. 2026-26000 Filed 12-18-26; 8:45 am]\n</pre></html>`;
const removal = name => notice('Removal', `The Deputy Secretary of Defense has decided to delist the following \nentity from the list:\n\n${name}`);
const REMOVAL = { document_number: '2026-26000', title: 'Notice of Removal of Designated Chinese Military Company', publication_date: '2026-12-18' };

describe('US restricted-party lists against the last release of the previous feed', () => {
  it('gives the same rows, except a company the previous feed failed to remove', async () => {
    const { lists, error } = await ingest();
    assert.equal(error, null);
    for (const source of URP_SOURCES) assert.equal(lists[source].error, null, source);
    // DoD listed "Novogene Company Limited" and delisted "Novogene Co., Ltd." (FR Doc 2026-25537).
    const { [NOVOGENE]: removed, ...expected1260h } = lastRelease['US-1260H'];
    assert.ok(removed);
    assert.deepEqual(summary(lists['US-1260H'].records), expected1260h);
    assert.deepEqual(summary(lists['US-889'].records), lastRelease['US-889']);
    assert.deepEqual(summary(lists['US-FCC'].records), lastRelease['US-FCC']);
    assert.deepEqual(lists['US-UFLPA'].records.map(r => [r.id, r.effectiveAt]).sort(),
      Object.entries(lastRelease['US-UFLPA']).map(([id, [, listedAt]]) => [id, String(listedAt)]).sort());
    assert.deepEqual(URP_SOURCES.map(source => new Date(lists[source].publishedAt).toISOString().slice(0, 10)),
      ['2026-12-16', '2026-12-17', '2026-12-02', '2026-10-29']);
  });

  it('gives the same UFLPA rows from the Federal Register notice when the DHS page fails', async () => {
    const heldUflpaRecords = Object.entries(lastRelease['US-UFLPA']).slice(1).map(([id, [, listedAt]]) => ({ id, effectiveAt: String(listedAt) }));
    const { lists } = await ingest({ 'dhs-uflpa.html': 403 }, { heldUflpaRecords });
    assert.equal(lists['US-UFLPA'].error, null);
    const [firstId] = Object.keys(lastRelease['US-UFLPA']);
    const expected = structuredClone(lastRelease['US-UFLPA']);
    expected[firstId][1] = 0; // The notice has no date per company, so a row not held before has none.
    assert.deepEqual(summary(lists['US-UFLPA'].records), expected);
    assert.equal(lists['US-UFLPA'].records[0]._notice, 'FR Doc 2026-22094');
  });

  it('maps a row to the seeder record shape with its alias, citation and source link', async () => {
    const { lists } = await ingest();
    assert.deepEqual(lists['US-1260H'].records.find(r => r.name === '360 Security Technology, Inc.'), {
      id: 'US-1260H:us_dod_1260h-360-security-technology-inc',
      name: '360 Security Technology, Inc.',
      entityType: 'SANCTIONS_ENTITY_TYPE_ENTITY',
      countryCodes: [], countryNames: [], programs: [],
      sourceLists: ['US-1260H'],
      effectiveAt: String(Date.UTC(2026, 5, 10)),
      _aliases: ['Qihoo 360'], _identifiers: [],
      _notice: 'FR Doc 2026-11571',
      _url: 'https://www.federalregister.gov/documents/2026/06/10/2026-11571/notice-of-availability-of-designation-of-chinese-military-companies',
    });
    const [dahua] = lists['US-889'].records;
    assert.equal(dahua._notice, '48 CFR 52.204-25 (eCFR as of 2026-12-17)');
    assert.equal(dahua._url, 'https://www.ecfr.gov/current/title-48/section-52.204-25');
  });
});

describe('Section 1260H notices', () => {
  const apply = (html, extra = {}) => ingest({ 'search-1260h.json': addNotice({ ...REMOVAL, ...extra }), '2026-26000.htm': html });

  it('removes a named subsidiary and leaves its parent', async () => {
    const { 'US-1260H': list } = (await apply(removal('Avicopter PLC'))).lists;
    assert.equal(list.error, null);
    assert.ok(!list.records.some(r => r.name === 'Avicopter PLC'));
    assert.ok(list.records.some(r => r.name === 'Aviation Industry Corporation of China, Ltd.'));
  });

  it('adds a later designation with its own date and citation', async () => {
    const html = notice('Designation', 'The Deputy Secretary has determined that the following \nentity qualifies as a ``Chinese military\n\n[[Page 84548]]\n\ncompany\'\' in accordance with Section 1260H:\n\nExample Drone Co., Ltd. (Example Drone)');
    const { 'US-1260H': list } = (await apply(html, { title: 'Notice of Designation of Chinese Military Company' })).lists;
    const row = list.records.find(r => r.name === 'Example Drone Co., Ltd.');
    assert.deepEqual([row?.effectiveAt, row?._notice, row?._aliases], [String(Date.UTC(2026, 11, 18)), 'FR Doc 2026-26000', ['Example Drone']]);
  });

  it('applies a same-day removal before the new designation, whatever the document numbers', async () => {
    const designation = notice('Designation', 'The following entity qualifies for designation:\n\nAerosun Corporation (Aerosun)');
    const { lists } = await ingest({
      'search-1260h.json': text => addNotice({ ...REMOVAL, document_number: '2026-26003' })(
        addNotice({ ...REMOVAL, title: 'Notice of Designation of Chinese Military Company' })(text)),
      '2026-26000.htm': designation, '2026-26003.htm': removal('Aerosun Corporation (Aerosun)'),
    });
    assert.equal(lists['US-1260H'].records.find(r => r.name === 'Aerosun Corporation')?.effectiveAt, String(Date.UTC(2026, 11, 18)));
  });

  it('fails when a removal names no listed company', async () => {
    const { 'US-1260H': list } = (await apply(removal('Unlisted Example Co., Ltd.'))).lists;
    assert.match(list.error, /^URP_REMOVAL_UNMATCHED: Unlisted Example/);
    assert.deepEqual(list.records, []);
  });

  it('fails on a later notice about the list that has no list block, naming the document', async () => {
    const { 'US-1260H': list } = (await apply(file('2024-25167.htm'), { title: 'Notice; Correction: Chinese Military Companies' })).lists;
    assert.equal(list.error, 'URP_NOTICE_UNRECOGNIZED (FR Doc 2026-26000)');
  });

  it('reads the one-name-per-line layout and a removal that runs names together', () => {
    const full = parse1260hNotice(file('2025-00070.htm'));
    assert.deepEqual([full.add.length, full.remove.length], [134, 6]);
    assert.ok(full.add.includes('AVIC Airborne Systems Co., Ltd. (formerly China Avionics Systems Co., Ltd.)'));
    assert.deepEqual(parse1260hNotice(file('2024-30018.htm')).remove,
      ['IDG Capital Partners Co., Ltd.', 'Advanced Micro-Fabrication Equipment Inc. China.']);
  });

  it('fails when the search returns only part of its results', async () => {
    const { lists } = await ingest({ 'search-1260h.json': editSearch(body => { body.count += 1; }) });
    assert.equal(lists['US-1260H'].error, 'URP_SEARCH_INCOMPLETE');
  });
});

describe('a blocked or changed page fails its own list and no other', () => {
  const captcha = '<html><body><h1>Request Access</h1><p>Complete the CAPTCHA to continue.</p></body></html>';
  const cases = [
    ['1260H text is a CAPTCHA page', 'US-1260H', { '2026-11571.htm': captcha }],
    ['1260H notice is cut short', 'US-1260H', { '2026-11571.htm': text => text.slice(0, text.length / 2) }],
    ['1260H notice loses its wrap markers', 'US-1260H', { '2026-11571.htm': text => text.replace(/ +$/gm, '') }],
    ['1260H notice text is missing', 'US-1260H', { '2026-25537.htm': 404 }],
    ['1260H search has no full list', 'US-1260H', { 'search-1260h.json': '{"count":0,"results":[]}' }],
    ['889 section is a CAPTCHA page', 'US-889', { 'ecfr-52.204-25.xml': captcha }],
    ['889 section names another company', 'US-889', { 'ecfr-52.204-25.xml': text => text.replace('or ZTE Corporation', ', ZTE Corporation, or Example Telecom Company') }],
    ['889 section drops a company', 'US-889', { 'ecfr-52.204-25.xml': text => text.replaceAll('Hytera Communications Corporation, ', '') }],
    ['FCC page is a CAPTCHA page', 'US-FCC', { 'fcc-covered-list.html': captcha }],
    ['FCC row is worded in a new way', 'US-FCC', { 'fcc-covered-list.html': text => text.replace('Telecommunications equipment produced by', 'Telecommunications equipment from') }],
    ['FCC row has no date', 'US-FCC', { 'fcc-covered-list.html': text => text.replace('July 23, 2024', 'Pending') }],
    ['both UFLPA pages are CAPTCHA pages', 'US-UFLPA', { 'dhs-uflpa.html': captcha, '2026-22094.htm': captcha }],
    ['UFLPA notice loses its wrap markers', 'US-UFLPA', { 'dhs-uflpa.html': 403, '2026-22094.htm': text => text.replace(/ +$/gm, '') }],
    ['UFLPA notice has no list', 'US-UFLPA', { 'dhs-uflpa.html': 403, '2026-22094.htm': text => text.replace(/^UFLPA Entity List [A-Z].*$/m, '') }],
  ];
  for (const [name, source, pages] of cases) {
    it(name, async () => {
      const { lists, error } = await ingest(pages);
      assert.equal(error, null);
      for (const other of URP_SOURCES) {
        assert.equal(lists[other].error !== null, other === source, `${other}: ${lists[other].error}`);
        assert.equal(lists[other].records.length > 0, other !== source, other);
      }
    });
  }

  it('reads the notice when the DHS page is missing a table, instead of publishing part of the list', async () => {
    const { lists } = await ingest({ 'dhs-uflpa.html': text => text.replace(/<table[\s\S]*?<\/table>(?=\s*<\/body>)/, '') });
    assert.equal(lists['US-UFLPA'].records.length, 190);
    assert.equal(lists['US-UFLPA'].records[0]._notice, 'FR Doc 2026-22094');
  });
});

describe('US restricted-party list requests', () => {
  it('asks only the agency hosts, with a user agent, manual redirects and one shared deadline', async () => {
    const { fetchFn, seen } = agencies();
    await ingestUsRestrictedEntries({ fetchFn, now });
    assert.deepEqual([...new Set(seen.map(({ url }) => new URL(url).hostname))].sort(),
      ['www.dhs.gov', 'www.ecfr.gov', 'www.fcc.gov', 'www.federalregister.gov', 'www.govinfo.gov']);
    assert.ok(seen.every(({ init }) => init.redirect === 'manual' && init.headers['User-Agent'] && init.signal === seen[0].init.signal));
  });

  it('keeps completed lists when another request runs out of time', async t => {
    const deadline = new AbortController();
    t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
    const fixture = agencies();
    const fetchFn = async (url, init) => {
      if (url !== FCC_COVERED_LIST_URL) return fixture.fetchFn(url, init);
      return new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
        setTimeout(() => deadline.abort(new DOMException('Deadline exceeded', 'TimeoutError')), 200);
      });
    };
    const { lists, error } = await ingestUsRestrictedEntries({ fetchFn, now });
    assert.equal(error, null);
    for (const source of URP_SOURCES) assert.equal(lists[source].error, source === 'US-FCC' ? 'URP_FETCH_DEADLINE' : null);
  });

  it('rejects off-host, non-HTTPS and endless redirects', async () => {
    for (const [location, expected, requests] of [
      ['https://example.com/list', 'URP_UNEXPECTED_HOST', 1],
      ['http://www.fcc.gov/supplychain/coveredlist', 'URP_UNEXPECTED_HOST', 1],
      [FCC_COVERED_LIST_URL, 'URP_INVALID_REDIRECT', 4],
    ]) {
      const fixture = agencies();
      let seen = 0;
      const fetchFn = async (url, init) => {
        if (new URL(url).hostname !== 'www.fcc.gov') return fixture.fetchFn(url, init);
        seen += 1;
        return Response.redirect(location, 302);
      };
      const { lists } = await ingestUsRestrictedEntries({ fetchFn, now });
      assert.equal(lists['US-FCC'].error, expected);
      assert.equal(seen, requests);
    }
  });

  it('skips the download when the deadline leaves too little time', async () => {
    assert.equal(urpFetchBudget(Date.now() + 1_000, Date.now()), 0);
    assert.equal(urpFetchBudget(Infinity, Date.now()), URP_TIMEOUT_MS);
    const { fetchFn, seen } = agencies();
    assert.deepEqual(await ingestUsRestrictedEntries({ fetchFn, deadlineAt: Date.now() + 1_000 }), { lists: {}, error: 'URP_FETCH_DEADLINE' });
    assert.equal(seen.length, 0);
  });
});

describe('screening with the US restricted-party rows', () => {
  // The same fields the seeder writes into sanctions:entities:v1.
  const indexRow = e => ({ id: e.id, name: e.name, et: 'entity', cc: e.countryCodes, pr: e.programs, al: e._aliases, ids: [], sl: e.sourceLists });

  it('returns FCC Covered List, UFLPA and 1260H names, including an alias', async () => {
    const { lists } = await ingest();
    const index = Object.values(lists).flatMap(list => list.records).map(indexRow);
    const [fcc] = screenSanctions(index, 'China Mobile International USA');
    assert.equal(fcc.id, 'US-FCC:us_fcc_covered-china-mobile-international-usa-inc');
    assert.equal(fcc.score, 100);
    const [uflpa] = screenSanctions(index, 'Aksu Aodu Sugar Industry');
    assert.deepEqual(uflpa.sl, ['US-UFLPA']);
    const [alias] = screenSanctions(index, 'Qihoo 360');
    assert.equal(alias.matched_on, 'alias');
    assert.deepEqual(alias.sl, ['US-1260H']);
  });
});
