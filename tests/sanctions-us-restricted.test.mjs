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
// The UFLPA rows the seeder holds from its last good fetch.
const HELD_UFLPA = {
  fetchedAt: now - 6 * 3_600_000,
  asOf: now - 6 * 3_600_000,
  records: Object.entries(lastRelease['US-UFLPA']).map(([id, [, listedAt, ...aliases]]) => ({ id, effectiveAt: String(listedAt), _aliases: aliases })),
};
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

const ingest = (pages, options = {}) => ingestUsRestrictedEntries({ ...agencies(pages), now, clock: () => options.now ?? now, ...options });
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
    const heldUflpa = { ...HELD_UFLPA, records: HELD_UFLPA.records.slice(1), asOf: Date.UTC(2026, 9, 28) };
    const { lists } = await ingest({ 'dhs-uflpa.html': 403 }, { heldUflpa });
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

  it('starts a new row for a name like "iFLYTEK" after a page break', () => {
    const html = notice('Designation', 'The following entities qualify for designation:\n\nExample Drone Co., Ltd.\n\n[[Page 100]]\n\niFLYTEK Co., Ltd. (iFLYTEK)');
    assert.deepEqual(parse1260hNotice(html).add, ['Example Drone Co., Ltd.', 'iFLYTEK Co., Ltd. (iFLYTEK)']);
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

  // Each body would otherwise publish a delisted company as listed, or the reverse.
  const designationTitle = 'Notice of Designation of Chinese Military Company';
  const unclear = [
    ['a removal in words not seen before', 'The following entity is no longer designated as a Chinese military company:\n\nAerosun Corporation (Aerosun)'],
    ['"no longer qualifies"', 'The following entity no longer qualifies as a Chinese military company:\n\nAerosun Corporation (Aerosun)'],
    ['a designation that also mentions a removal', 'The following entity qualifies for designation after it was removed from the list:\n\nExample Drone Co., Ltd.', designationTitle],
    ['a removal under a designation title', 'The Secretary has decided to delist the following entity:\n\nAerosun Corporation (Aerosun)', designationTitle],
    ['a designation under a removal title', 'The following entity qualifies for designation:\n\nExample Drone Co., Ltd.'],
    ['a second list that opens without a colon', 'The Secretary has decided to delist the following entity:\n\nAerosun Corporation (Aerosun)\n\n    The list of entities is in the docket.\n    The following entity is also delisted.\n\nAvicopter PLC'],
    ['a company name printed as a bullet', 'The following entities qualify for designation:\n\nExample Drone Co., Ltd.\n\n    <bullet> Example Rocket Co., Ltd. (Example Rocket)', designationTitle],
    ['a name cut by a page break', 'The following entities qualify for designation:\n\nExample Aerospace Science and Technology\n\n[[Page 100]]\n\nInternational Trading Co., Ltd.', designationTitle],
    ['a company after a reason that a page break left without a full stop', 'The following entities qualify for designation:\n\nExample Drone Co., Ltd.\n\n    <bullet> Example Drone is owned by the PLA\n\n[[Page 100]]\n\nExample Rocket Co., Ltd. (Example Rocket)', designationTitle],
    ['a company after a reason with an open parenthesis', 'The following entities qualify for designation:\n\nExample Drone Co., Ltd.\n\n    <bullet> Example Drone is owned by the PLA (Section 1260H.\n\n[[Page 100]]\n\nExample Rocket Co., Ltd. (Example Rocket)', designationTitle],
    ['a name with crossed parentheses', 'The following entity qualifies for designation:\n\nExample Drone) Co., Ltd. (Example Drone', designationTitle],
    ['a full list under another title', `The following entities qualify for designation:\n\n${Array.from({ length: 40 }, (_, i) => `Example Drone ${i} Co., Ltd.`).join('\n')}`, designationTitle],
  ];
  for (const [name, body, title] of unclear) {
    it(`fails on ${name}`, async () => {
      const { 'US-1260H': list } = (await apply(notice('Notice', body), title ? { title } : {})).lists;
      assert.match(list.error ?? 'published', /^URP_(?:NOTICE_UNRECOGNIZED|ENTRY_INVALID)/);
    });
  }

  it('fails when a listed company in the full list is printed as a bullet', async () => {
    const { lists } = await ingest({ '2026-11571.htm': text => text.replace('\nAerosun Corporation (Aerosun)', '\n    <bullet> Aerosun Corporation (Aerosun)') });
    assert.match(lists['US-1260H'].error ?? 'published', /^URP_NOTICE_UNRECOGNIZED/);
  });

  it('applies a notice published on the same day as the full list with a lower number', async () => {
    const { 'US-1260H': list } = (await ingest({
      'search-1260h.json': addNotice({ ...REMOVAL, document_number: '2026-11570', title: designationTitle, publication_date: '2026-06-10' }),
      '2026-11570.htm': notice('Designation', 'The following entity qualifies for designation:\n\nExample Drone Co., Ltd.'),
    })).lists;
    assert.equal(list.error, null);
    assert.ok(list.records.some(r => r.name === 'Example Drone Co., Ltd.'));
  });

  it('ignores the number format of notices older than the full list, and never starts from a correction', async () => {
    const { 'US-1260H': old } = (await ingest({ 'search-1260h.json': addNotice({ ...REMOVAL, document_number: 'C1-2024-06895', publication_date: '2024-04-10' }) })).lists;
    assert.equal(old.error, null);
    const { 'US-1260H': correction } = (await apply(file('2024-25167.htm'),
      { title: 'Notice of Availability of Designation of Chinese Military Companies; Correction' })).lists;
    assert.equal(correction.error, 'URP_NOTICE_UNRECOGNIZED (FR Doc 2026-26000)');
  });

  it('reads a full list of 133 names with a bracket typed for a parenthesis', async () => {
    const { 'US-1260H': list } = (await ingest({ 'search-1260h.json': editSearch(body => {
      body.results = [{ ...body.results[0], document_number: '2025-00070', publication_date: '2025-01-07', title: 'Notice of Availability of Designation of Chinese Military Companies' }];
      body.count = 1;
    }) })).lists;
    assert.equal(list.error, null);
    assert.ok(list.records.length >= 130);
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
    assert.deepEqual([full.add.length, full.remove.length], [133, 6]);
    assert.ok(!full.add.some(name => name.includes('Subsidiaries Listed')));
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

  const dhsRow = (name, date = 'December 21, 2026') => `<tr><td>${name}</td><td>${date}</td></tr>`;
  const addDhsRows = (...rows) => text => text.replace('</tbody>', `${rows.join('')}</tbody>`);
  const nthTable = (n, change) => text => { let i = 0; return text.replace(/<table[\s\S]*?<\/table>/g, table => (i++ === n ? change(table) : table)); };
  const changedDhsPages = [
    ...[0, 1, 2].map(n => [`is missing table ${n + 1}`, nthTable(n, () => '')]),
    ['prints one table in place of another', text => nthTable(1, () => text.match(/<table[\s\S]*?<\/table>/g)[0])(text)],
    ['prints one table in place of another in a different order', text => nthTable(1, () => {
      const [first] = text.match(/<table[\s\S]*?<\/table>/g);
      const rows = first.match(/<tr>[\s\S]*?<\/tr>/g);
      return first.replace(rows.slice(1).join(''), () => rows.slice(1).reverse().join(''));
    })(text)],
    ['has a table of removed companies', text => text.replace('</body>', `<table><tr><th>Name</th><th>Removal Date</th></tr>${dhsRow('Example Textile Co., Ltd.')}</table></body>`)],
    ['has a row with one cell', nthTable(0, table => table.replace(/<td>June 21, 2022<\/td>/, ''))],
    ['has a row inside a comment', nthTable(0, table => table.replace('<tbody>', `<tbody><!-- ${dhsRow('Example Textile Co., Ltd.')} -->`))],
    ['has two companies in one cell', addDhsRows(dhsRow('Example Textile Co., Ltd.<br>Example Cotton Co., Ltd.'))],
    ['has two companies in one cell, joined by "and"', addDhsRows(dhsRow('Example Textile Co., Ltd. and Example Cotton Co., Ltd.'))],
    ['has two names with one row ID', addDhsRows(...['Shanghai', 'Beijing'].map(city =>
      dhsRow(`China Aerospace Science and Technology Corporation International Engineering and Construction ${city} Co., Ltd.`)))],
  ];
  for (const [name, change] of changedDhsPages) {
    it(`reads the notice when the DHS page ${name}, instead of publishing a wrong list`, async () => {
      const { 'US-UFLPA': list } = (await ingest({ 'dhs-uflpa.html': change }, { heldUflpa: HELD_UFLPA })).lists;
      assert.equal(list.error, null);
      assert.equal(list.records.length, 190);
      assert.equal(list.records[0]._notice, 'FR Doc 2026-22094');
    });
  }

  it('reads table rows with uppercase tags or without closing tags', async () => {
    const { lists } = await ingest({
      'dhs-uflpa.html': text => text.replaceAll('</tr>', '').replaceAll('<tr>', '<TR>').replace('</html>', '</HTML>'),
      'fcc-covered-list.html': text => text.replaceAll('<tr>', '<TR>').replaceAll('</td>', '</TD>'),
      '2026-11571.htm': text => text.replace('<pre>', '<PRE>').replace('</pre>', '</PRE>'),
    });
    assert.deepEqual(['US-UFLPA', 'US-FCC', 'US-1260H'].map(source => lists[source].records.length), [190, 14, 185]);
    assert.equal(lists['US-UFLPA'].records[0]._notice, 'DHS UFLPA Entity List');
  });

  it('keeps the held UFLPA rows when the only notice is older than they are and differs', async () => {
    const heldUflpa = { ...HELD_UFLPA, records: [...HELD_UFLPA.records, { id: 'US-UFLPA:us_dhs_uflpa-example-textile-co-ltd', effectiveAt: '0' }] };
    const newAlias = { ...HELD_UFLPA, records: HELD_UFLPA.records.map((row, i) => (i ? row : { ...row, _aliases: ['Example New Name'] })) };
    const splitAlias = { ...HELD_UFLPA, records: HELD_UFLPA.records.map(row => ({ ...row, _aliases: row._aliases.map(alias => alias.replace(/ /, '')) })) };
    // Screening ignores accents, so these are the same aliases and the notice may refresh them.
    const accented = { ...HELD_UFLPA, records: HELD_UFLPA.records.map(row => ({ ...row, _aliases: row._aliases.map(alias => alias.replace(/a/, 'á')) })) };
    assert.ok(accented.records.some(row => row._aliases.some(alias => alias.includes('á'))));
    const refreshed = (await ingest({ 'dhs-uflpa.html': 403 }, { heldUflpa: accented })).lists['US-UFLPA'];
    assert.equal(refreshed.error, null);
    const sameDay = { ...heldUflpa, asOf: Date.UTC(2026, 9, 29, 18) };
    for (const held of [heldUflpa, { ...HELD_UFLPA, records: HELD_UFLPA.records.slice(1) }, newAlias, splitAlias, sameDay]) {
      const { 'US-UFLPA': list } = (await ingest({ 'dhs-uflpa.html': 403 }, { heldUflpa: held })).lists;
      assert.equal(list.error, 'URP_NOTICE_OUTDATED (FR Doc 2026-22094)');
      assert.deepEqual(list.records, []);
    }
  });

  it('accepts a later notice after re-reading an older one, but not one from before the last DHS read', async () => {
    const newer = { document_number: '2026-26100', title: 'Notice Regarding the Uyghur Forced Labor Prevention Act Entity List', publication_date: '2026-12-21' };
    const extra = '\nExample Textile Co., Ltd.\n\n[FR Doc. ';
    const laterPages = { 'dhs-uflpa.html': 403, 'search-uflpa.json': addNotice(newer), '2026-26100.htm': file('2026-22094.htm').replace(/\n\[FR Doc\. /, extra).replace('there are 190 entities', 'there are 191 entities') };
    const read = async (pages, held, at) => (await ingest(pages, { heldUflpa: held, now: at })).lists['US-UFLPA'];
    const morning = Date.UTC(2026, 11, 21, 6);
    const noticeDay = Date.UTC(2026, 9, 29);
    const oldNotice = { 'dhs-uflpa.html': 403 };

    // Held rows from a notice, including those saved before asOf existed.
    for (const held of [await read(oldNotice, null, morning), { ...HELD_UFLPA, asOf: undefined, publishedAt: noticeDay }]) {
      const reread = await read(oldNotice, { ...held, fetchedAt: morning }, morning);
      assert.equal(reread.asOf, noticeDay);
      const later = await read(laterPages, { ...reread, fetchedAt: morning }, now);
      assert.equal(later.error, null);
      assert.equal(later.records.length, 191);
      assert.equal(later.asOf, Date.UTC(2026, 11, 21));
    }

    // Rows read from the DHS page, then found again in the old notice.
    const dhs = await read({}, null, morning);
    assert.equal(dhs.asOf, morning);
    // A run that starts before midnight and reads the DHS page after it.
    const readAt = Date.UTC(2026, 11, 21, 0, 1);
    const overMidnight = (await ingest({}, { now: Date.UTC(2026, 11, 20, 23, 59), clock: () => readAt })).lists['US-UFLPA'];
    assert.equal(overMidnight.asOf, readAt, 'the time the page was read, not the start of the run');
    // The notice dated that day differs and is not newer than the read.
    const sameDayNotice = await read(laterPages, { ...overMidnight, fetchedAt: readAt }, now);
    assert.equal(sameDayNotice.error, 'URP_NOTICE_OUTDATED (FR Doc 2026-26100)');
    const same = await read(oldNotice, { ...dhs, fetchedAt: morning }, now);
    assert.deepEqual([same.error, same.asOf, same.publishedAt], [null, morning, noticeDay]);
    const refused = await read(laterPages, { ...same, fetchedAt: now }, now);
    assert.equal(refused.error, 'URP_NOTICE_OUTDATED (FR Doc 2026-26100)');
  });

  it('reads the notice when one DHS cell holds two companies on separate lines', async () => {
    for (const [cell, source] of [
      ['Ninestar Corporation<br>Western Gold Co., Ltd.', 'FR Doc 2026-22094'],
      ['<p>Ninestar Corporation</p><p>Western Gold Co., Ltd.</p>', 'FR Doc 2026-22094'],
      ['<p>Example Gold Co., Ltd.</p><br/>', 'DHS UFLPA Entity List'],
    ]) {
      const { 'US-UFLPA': list } = (await ingest({ 'dhs-uflpa.html': text => {
        const changed = text.replace(/(<td\b[^>]*>)[^<]+(?=<\/td>)/, `$1${cell}`);
        assert.notEqual(changed, text);
        return changed;
      } }, { heldUflpa: HELD_UFLPA })).lists;
      assert.equal(list.error, null);
      assert.equal(list.records[0]._notice, source, cell);
      assert.ok(!list.records.some(({ name }) => /Corporation.*Gold/.test(name)));
    }
  });

  it('fails on an FCC row whose wording after the company names another one', async () => {
    for (const tail of ['including Example Telecom Inc.', 'including Example Telecom', 'subject to the terms for Example Telecom Inc.',
      'subject to section 214 of the Communications Act of 1934, and Example Telecom Inc.', 'or any of its partners.', 'specifically: Example Telecom.',
      'specifically: (a) internet connectivity services; and (b) hosting by Example Telecom.', 'specifically: (a) hosting services and ZTE.']) {
      const { 'US-FCC': list } = (await ingest({ 'fcc-covered-list.html': text => {
        const changed = text.replace(/(<td\b[^>]*>)(?=International)[\s\S]*?(?=<\/td>)/, `$1International telecommunications services provided by Digitalsystem Technology Inc., ${tail}`);
        assert.notEqual(changed, text);
        return changed;
      } })).lists;
      assert.match(list.error ?? `published: ${tail}`, /^URP_LAYOUT_CHANGED/);
    }
  });

  for (const [name, change] of [
    ['a name cut by a page break', text => text.replace('[[Page 68165]]\n', '').replace(/^(Aksu Aodu Sugar) (Industry Co\., Ltd\.)/m, '$1\n\n[[Page 68165]]\n\n$2')],
    ['a name cut after "Group"', text => text.replace('[[Page 68165]]\n', '').replace(/^(China Cotton Group) (Nangong)/m, '$1\n\n[[Page 68165]]\n\n$2')],
    ['an indented company name', text => text.replace(/^Aksu Aodu Sugar Industry/m, '    $&')],
    ['section (ii) missing its companies', text => text.replace(/^Zhuhai Ninestar Management[\s\S]*?^Zhuhai Seine Printing Technology Co\., Ltd\.\n/m, '')],
    ['section (iv) left out', text => text.replace(/^UFLPA Section 2\(d\)\(2\)\(B\)\(iv\)[\s\S]*?criteria\.\n/m, '')],
    ['a total that does not match its list', text => text.replace('there are 190 entities', 'there are 194 entities')],
    ['a signature after the list', text => text.replace(/\n+\[FR Doc\. 2026-22094/, '\nJane Example,\nActing Deputy Secretary\n[FR Doc. 2026-22094')],
  ]) {
    it(`fails on a UFLPA notice with ${name}`, async () => {
      const { lists } = await ingest({ 'dhs-uflpa.html': 403, '2026-22094.htm': text => {
        const changed = change(text);
        assert.notEqual(changed, text);
        return changed;
      } });
      assert.match(lists['US-UFLPA'].error ?? 'published', /^URP_/);
    });
  }

  for (const [name, change] of [
    ['two companies joined by "or"', text => text.replace(/ZTE Corporation/, 'ZTE Corporation or Example Telecom')],
    ['two companies joined by "and"', text => text.replace(/Digitalsystem Technology Inc\.?/, '$& and Example Telecom Inc.')],
    ['two companies joined by "&"', text => text.replace(/Digitalsystem Technology Inc\.?/, '$& &amp; Example Telecom Inc.')],
    ['a second company after a comma', text => text.replace(/(Digitalsystem Technology Inc\.?)/, '$1, Example Telecom Inc.')],
    ['a category that names a company', text => text.replace('Foreign-produced power inverters', 'Foreign-produced power inverters produced by Example Power Inc.')],
    ['the list split over two tables', text => text.replace('</table>', '</table><table><tr><th>Covered Equipment</th><th>Date of Inclusion on Covered List</th></tr></table>')],
  ]) {
    it(`fails on FCC rows with ${name}`, async () => {
      const { lists } = await ingest({ 'fcc-covered-list.html': text => {
        const changed = change(text);
        assert.notEqual(changed, text);
        return changed;
      } });
      assert.match(lists['US-FCC'].error ?? 'published', /^URP_LAYOUT_CHANGED/);
    });
  }

  it('limits a notice line that page breaks keep extending', () => {
    const started = Date.now();
    const html = notice('Designation', `The following entities qualify for designation:\n\n${'A (\n\n[[Page 1]]\n\n'.repeat(20_000)}`);
    assert.throws(() => parse1260hNotice(html), /^Error: URP_NOTICE_UNREADABLE: line too long$/);
    assert.ok(Date.now() - started < 3_000, `${Date.now() - started} ms`);
  });

  it('rejects malformed pages quickly', async () => {
    const started = Date.now();
    for (const body of ['<tr>'.repeat(100_000), '<'.repeat(400_000), '<table>'.repeat(60_000), '<table><tr>' + '<td'.repeat(130_000)]) {
      const { lists } = await ingest({ 'fcc-covered-list.html': body, 'dhs-uflpa.html': `${body}</html>`, 'ecfr-52.204-25.xml': body, '2026-11571.htm': `<pre>${body}[FR Doc. </pre>` });
      assert.ok(lists['US-FCC'].error && lists['US-889'].error && lists['US-1260H'].error);
    }
    assert.ok(Date.now() - started < 5_000, `${Date.now() - started} ms`);
  });
});

describe('US restricted-party list requests', () => {
  it('asks only the agency hosts, with a user agent and manual redirects', async () => {
    const { fetchFn, seen } = agencies();
    await ingestUsRestrictedEntries({ fetchFn, now });
    assert.deepEqual([...new Set(seen.map(({ url }) => new URL(url).hostname))].sort(),
      ['www.dhs.gov', 'www.ecfr.gov', 'www.fcc.gov', 'www.federalregister.gov', 'www.govinfo.gov']);
    assert.ok(seen.every(({ init }) => init.redirect === 'manual' && init.headers['User-Agent'] && init.signal));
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

  it('reads the DHS page when the deadline is not a round number of milliseconds', async () => {
    for (const ms of [7_341, 12_343, 27_347]) {
      const { lists } = await ingest({}, { deadlineAt: Date.now() + ms });
      assert.equal(lists['US-UFLPA'].records[0]._notice, 'DHS UFLPA Entity List');
    }
  });

  it('leaves time for the UFLPA notice when the DHS page never answers', async t => {
    const timers = [];
    t.mock.method(AbortSignal, 'timeout', ms => {
      const controller = new AbortController();
      timers.push({ ms, controller });
      return controller.signal;
    });
    const fixture = agencies();
    const fetchFn = async (url, init) => {
      init.signal.throwIfAborted();
      if (url !== DHS_UFLPA_URL) return fixture.fetchFn(url, init);
      return new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
        const shortest = timers.reduce((a, b) => (b.ms < a.ms ? b : a));
        setTimeout(() => shortest.controller.abort(new DOMException('Deadline exceeded', 'TimeoutError')), 20);
      });
    };
    const { lists } = await ingestUsRestrictedEntries({ fetchFn, now });
    assert.equal(lists['US-UFLPA'].error, null);
    assert.equal(lists['US-UFLPA'].records[0]._notice, 'FR Doc 2026-22094');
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
