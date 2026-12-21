import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  EU_OJ_VERSION, euBaseRegulation, ingestEuOfficialJournal, listingsAlreadyIn, parseEuOfficialJournalAct,
} from '../scripts/_eu-official-journal.mjs';

const UKRAINE = 'Council Implementing Regulation (EU) 2026/9001 of 17 December 2026 implementing Regulation (EU) No 269/2014 concerning restrictive measures in respect of actions undermining or threatening the territorial integrity of Ukraine';
const CYBER = 'Council Implementing Regulation (EU) 2026/9002 of 14 December 2026 implementing Regulation (EU) 2019/796 concerning restrictive measures against cyber-attacks';
const TRADE = 'Council Regulation (EU) 2026/9003 of 17 December 2026 amending Regulation (EU) No 833/2014 concerning restrictive measures in view of Russia’s actions destabilising the situation in Ukraine';

// The markup the Publications Office serves: paragraphs inside table cells, and a
// numbered point laid out as a table that holds the listing table.
const p = text => `<p class="oj-tbl-txt">${text}</p>`;
const cell = value => `<td class="oj-table">${[value].flat().map(p).join('')}</td>`;
const table = (header, ...rows) => `<table class="oj-table"><tbody>${[header, ...rows].map(row => `<tr class="oj-table">${row.map(cell).join('')}</tr>`).join('')}</tbody></table>`;
const point = (label, body) => `<table><tbody><tr><td>${p(label)}</td><td>${body}</td></tr></tbody></table>`;
const HEADER = ['', 'Name', 'Identifying information', 'Reasons', 'Date of listing'];
const act = body => `<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"><body>${p('(4) Twelve persons should be added to the list.')}<p>ANNEX</p>${body}</body></html>`;
const ADDED = p('The following persons and entities are added to the list set out in Annex I to Regulation (EU) No 269/2014:');
const person = (number, name, { cyrillic = 'Иван Иванович ТЕСТОВ', dob = '3.4.1965', extra = [], date = '17.12.2026' } = {}) =>
  [number, [name, `Russian: ${cyrillic}`], [`DOB: ${dob}`, 'Nationality: Russian', 'Gender: male', ...extra], `${name} is a test listing.`, date];
const parse = (body, title = UKRAINE, celex = '32026R9001') => parseEuOfficialJournalAct(act(body), { celex, title });

describe('EU Official Journal parser (#12666)', () => {
  it('reads the regulation an act changes, not the act’s own number', () => {
    assert.equal(euBaseRegulation(UKRAINE), '269/2014');
    assert.equal(euBaseRegulation(CYBER), '2019/796');
    assert.equal(euBaseRegulation('Council Implementing Regulation (EU) 2017/906 of 29 May 2017 implementing Article 17(3) of Regulation (EU) No 224/2014 concerning restrictive measures'), '224/2014');
    assert.equal(euBaseRegulation('Council Regulation (EU) 2026/2796 concerning restrictive measures in view of a new situation'), '');
  });

  it('builds a full record for an added person and an added company', () => {
    const { records, tables } = parse(ADDED + p('Persons')
      + table(HEADER, person('‘2957.', 'Ivan Ivanovich TESTOV', { extra: ['Tax Identification Number: 661201688150', 'Associated entity: Test LLC, INN: 7805711641'] }))
      + p('Entities')
      + table(HEADER, ['1974.', ['JSC “Test Bank”', 'a.k.a. Test Bank; TB Group', '(Russian: АО “Тест Банк”)'],
        ['Type of entity: Joint Stock Company', 'Place of registration: Moscow, Russian Federation', 'Registration number (OGRN): 1021801092158', 'INN: 1829008035'],
        ['First reason.', 'Second reason.'], '17.12.2026’.']));
    assert.equal(tables, 2);
    assert.deepEqual(records, [{
      id: 'eu-fsf:oj-32026R9001-1-2957', name: 'Ivan Ivanovich TESTOV', entityType: 'SANCTIONS_ENTITY_TYPE_INDIVIDUAL',
      countryCodes: ['RU'], countryNames: ['Russia'], programs: ['EU-UKR'], sourceLists: ['eu-fsf'],
      effectiveAt: String(Date.UTC(2026, 11, 17)), isNew: false, note: 'Ivan Ivanovich TESTOV is a test listing.',
      _aliases: ['Иван Иванович ТЕСТОВ'], _identifiers: ['taxid:RU:661201688150'], _dobs: ['1965-04-03'],
    }, {
      id: 'eu-fsf:oj-32026R9001-2-1974', name: 'JSC “Test Bank”', entityType: 'SANCTIONS_ENTITY_TYPE_ENTITY',
      countryCodes: ['RU'], countryNames: ['Russia'], programs: ['EU-UKR'], sourceLists: ['eu-fsf'],
      effectiveAt: String(Date.UTC(2026, 11, 17)), isNew: false, note: 'First reason. Second reason.',
      _aliases: ['Test Bank', 'TB Group', 'АО “Тест Банк”'], _identifiers: ['regnum:RU:1021801092158', 'taxid:RU:1829008035'],
    }], 'an associated company’s tax number never becomes the person’s');
  });

  it('reads the spellings the laws use for the same label', () => {
    const read = lines => parse(ADDED + table(HEADER, ['1.', 'Test NAME', lines, 'A reason.', '17.12.2026'])).records[0];
    for (const label of ['DOB', 'D.O.B', 'D.O.B.', 'Date of birth']) {
      const record = read([`${label}: 22.10.1970`, 'P.O.B: Test village, USSR']);
      assert.deepEqual(record._dobs, ['1970-10-22'], label);
      assert.equal(record.entityType, 'SANCTIONS_ENTITY_TYPE_INDIVIDUAL', label);
    }
    for (const label of ['Tax Identification Number', 'Tax ID', 'Tax-ID', 'Taxpayer Identification Number', 'Individual tax number', 'National Tax ID (Russia)']) {
      assert.deepEqual(read(['Nationality: Russian', `${label}: 614322985391`])._identifiers, ['taxid:RU:614322985391'], label);
    }
    for (const label of ['Registration number', 'Main State Registration Number']) {
      assert.deepEqual(read(['Place of registration: Moscow, Russian Federation', `${label}: 1021801092158`])._identifiers, ['regnum:RU:1021801092158'], label);
    }
    for (const label of ['IMO', 'IMO number', 'IMO-number', 'IMO registration number']) {
      assert.deepEqual(read([`${label}: 9123456`])._identifiers, ['imo:9123456'], label);
    }
  });

  it('keeps names that contain brackets and reads a separate alias column', () => {
    const group = parse(p('the following entry is added under the heading ‘B. Legal persons, entities and bodies’:')
      + table(HEADER, ['‘12.', 'NoName057(16)', ['Aliases: 05716nnm;', 'NoName05716'], 'A group.', '16.11.2026']), CYBER).records[0];
    assert.equal(group.name, 'NoName057(16)');
    assert.deepEqual(group._aliases, ['05716nnm', 'NoName05716']);
    assert.equal(group.entityType, 'SANCTIONS_ENTITY_TYPE_ENTITY');
    const columns = parse(p('under the heading ‘(a) Natural persons’, the following entry is added:')
      + table(['', 'Name (and possible aliases)', 'Alias', 'Identifying information', 'Date of designation', 'Reasons'],
        ['‘40.', ['RI Test', '리성진'], ['RI Song-jin;', 'RI Seong Jin'], 'Nationality: DPRK', '12.10.2026', 'A reason.'])).records[0];
    assert.equal(columns.name, 'RI Test');
    assert.deepEqual(columns._aliases, ['리성진', 'RI Song-jin', 'RI Seong Jin']);
  });

  it('does not mistake the start of a name for an alias label', () => {
    for (const name of ['Aliasghar TESTOV', 'Akademiya Test', 'Fkama Test', 'Local Namespace Test', 'JSC Akademiya Alias-Test']) {
      const [record] = parse(ADDED + table(HEADER, ['1.', name, 'Nationality: Iranian', 'A reason.', '17.12.2026'])).records;
      assert.equal(record.name, name);
      assert.deepEqual(record._aliases, []);
    }
  });

  it('drops label and language lines that stand alone', () => {
    const [record] = parse(ADDED + table(HEADER, ['1.', ['Chen TEST', 'a.k.a.', 'Neak Test', '陈志 (Chinese)', 'Дмитрий ТЕСТ', '(Russian)', '(Burmese/Myanmar)'],
      'Nationality: Chinese', 'A reason.', '17.12.2026'])).records;
    assert.deepEqual(record._aliases, ['Neak Test', '陈志', 'Дмитрий ТЕСТ']);
  });

  it('adds nothing from replaced or deleted entries, and reports the deletions', () => {
    const result = parse(p('Annex I to Regulation (EU) No 269/2014 is amended as follows:')
      + point('(1)', p('in the section ‘A. Persons’, entries 1, 3 and 43 are deleted;'))
      + point('(2)', p('in the section ‘A. Persons’, entry 2 is replaced by the following:') + table(HEADER, person('2.', 'Replaced PERSON')))
      + point('(3)', p('the following entry is deleted:') + p('‘336.') + p('Deleted Test PERSON'))
      + point('(4)', p('the following person is added to Section A (‘Persons’):') + table(HEADER, person('45.', 'Added PERSON'))));
    assert.deepEqual(result.records.map(record => record.name), ['Added PERSON']);
    assert.equal(result.tables, 2);
    assert.deepEqual(result.deletions, [
      { list: '269/2014|I|', type: 'person', numbers: ['1', '3', '43'], names: [] },
      { list: '269/2014|I|', type: null, numbers: ['336'], names: ['deleted test person'] },
    ]);
  });

  it('reads a listing table that heads its reasons as grounds', () => {
    const { records } = parse(ADDED + table(['', 'Name', 'Identifying information', 'Grounds for designation', 'Date of listing'], person('26.', 'Test PERSON')));
    assert.deepEqual(records.map(record => [record.name, record.note]), [['Test PERSON', 'Test PERSON is a test listing.']]);
  });

  it('takes the brackets off an alias that stands in them', () => {
    const [record] = parse(ADDED + table(HEADER, ['1.', ['Test PERSON', '(Тест ПЕРСОН)', 'Test Group (TG)'], 'Gender: male', 'A reason.', '17.12.2026'])).records;
    assert.deepEqual(record._aliases, ['Тест ПЕРСОН', 'Test Group (TG)']);
  });

  it('ignores trade-restriction tables, which freeze no assets', () => {
    const result = parse(p('the following entries are added:')
      + table(['Number', 'Name', 'Identifying Information', 'Date of listing'], ['1.', 'Export Control LLC', 'Russia', '17.12.2026']), TRADE);
    assert.deepEqual([result.tables, result.records.length], [0, 0]);
  });

  it('rejects the whole act when any part of an annex is not understood', () => {
    const good = person('1.', 'Good PERSON');
    const cases = {
      'range of deleted entries': p('in the section ‘A. Persons’, entries 1 to 3 are deleted;'),
      'range with a dash': p('in the section ‘A. Persons’, entries 1–3 and 7 are deleted;'),
      'no date': ADDED + table(HEADER, good, person('2.', 'Bad PERSON', { date: 'see above' })),
      'impossible date': ADDED + table(HEADER, good, person('2.', 'Bad PERSON', { date: '31.2.2026' })),
      'no entry number': ADDED + table(HEADER, good, person('', 'Bad PERSON')),
      'missing cell': ADDED + table(HEADER, good, good.slice(0, 4)),
      'unknown instruction': p('Annex I shall read as follows:') + table(HEADER, good),
      'no instruction': table(HEADER, good),
      'instruction that does not reach the table': ADDED + p('Annex II is amended as follows:') + table(HEADER, good),
      'repeated entry': ADDED + table(HEADER, good, good),
      'second table without its date heading': ADDED + table(HEADER, good) + table(['', 'Name', 'Identifying information', 'Reasons', 'Listed'], person('2.', 'Bad PERSON')),
      'second table with a new reasons heading': ADDED + table(HEADER, good) + table(['', 'Name', 'Identifying information', 'Why', 'Date of listing'], person('2.', 'Bad PERSON')),
      'second table with no name heading': ADDED + table(HEADER, good) + table(['', 'Subject', 'Details', 'Reasons', 'Date of listing'], person('2.', 'Bad PERSON')),
      'second table with no headings': ADDED + table(HEADER, good) + table(person('2.', 'Bad PERSON')),
    };
    for (const [name, body] of Object.entries(cases)) assert.throws(() => parse(body), /EU_OJ_/, name);
    assert.throws(() => parseEuOfficialJournalAct('<html><body><p>cut off', { celex: '32026R9001', title: UKRAINE }));
  });
});

const DAY = 86400000;
const publishedAt = Date.UTC(2026, 11, 16, 16, 36);
const held = (number, name, extra = {}) => ({
  id: `eu-fsf:${number}`, name, entityType: 'SANCTIONS_ENTITY_TYPE_INDIVIDUAL', countryCodes: [], countryNames: [],
  programs: ['EU-UKR'], sourceLists: ['eu-fsf'], effectiveAt: String(Date.UTC(2026, 11, 17)), isNew: false, _aliases: [], _identifiers: [], ...extra,
});

describe('matching a law’s listings to the stored file', () => {
  const [record] = parse(ADDED + table(HEADER, person('1.', 'Ivan Ivanovich TESTOV', { extra: ['INN: 661201688150'] }))).records;
  const known = entry => listingsAlreadyIn([record], [entry]).has(record.id);

  it('recognises the same listing by name, other-script name or number', () => {
    assert.equal(known(held(1, 'Ivan Ivanovich TESTOV')), true);
    assert.equal(known(held(1, 'Ivan Ivanovitch TESTOV', { _aliases: ['Иван Иванович ТЕСТОВ'] })), true);
    assert.equal(known(held(1, 'Another spelling', { _identifiers: ['taxid:RU:661201688150'], effectiveAt: '1' })), true);
    assert.equal(known(held(1, 'Ivan Ivanovich TESTOV', { _dobs: ['1956-04-03'] })), true, 'a birth date mistyped in one copy');
  });

  it('keeps a same-day namesake whose number differs', () => {
    assert.equal(known(held(1, 'Ivan Ivanovich TESTOV', { _identifiers: ['taxid:RU:111111111111'] })), false);
    assert.equal(known(held(1, 'Ivan Ivanovich TESTOV', { _identifiers: ['eu:1'] })), true, 'an EU file number says nothing about the party');
  });

  it('does not take a company for a person of the same name', () => {
    assert.equal(known(held(1, 'Ivan Ivanovich TESTOV', { entityType: 'SANCTIONS_ENTITY_TYPE_ENTITY' })), false);
    assert.equal(known(held(1, 'Ivan Ivanovich TESTOV', { entityType: 'SANCTIONS_ENTITY_TYPE_UNSPECIFIED' })), true, 'type not stated');
  });

  it('recognises a number that the stored file keeps in the wrong field', () => {
    const [company] = parse(ADDED + table(HEADER, ['988.', 'Test Automation', ['Registration number (OGRN): 1022101130314', 'INN: 2128006240'], 'A reason.', '17.12.2026'])).records;
    assert.ok(listingsAlreadyIn([company], [held(1, 'Test Automation', { _identifiers: ['taxid:RU:1022101130314'] })]).has(company.id));
  });

  it('does not let a namesake hide a new listing', () => {
    const earlier = String(Date.UTC(2026, 9, 12));
    const later = String(Date.UTC(2026, 11, 18));
    assert.equal(known(held(1, 'Ivan Ivanovich TESTOV', { effectiveAt: earlier })), false, 'listed before this one');
    assert.equal(known(held(1, 'Ivan Ivanovich TESTOV', { programs: ['EU-CHEM'] })), false, 'listed under another regime');
    assert.equal(known(held(1, 'Ivan Ivanovich TESTOV', { effectiveAt: later, _dobs: ['1980-01-01'] })), false, 'born on another day');
    assert.equal(known(held(1, 'Ivan Ivanovich TESTOV', { effectiveAt: later, _identifiers: ['taxid:RU:111111111111'] })), false, 'another tax number');
    assert.equal(known(held(1, 'Ivan Ivanovich TESTOV', { effectiveAt: later })), true, 'the same listing, amended later');
  });
});

describe('ingestEuOfficialJournal', () => {
  const ukraineAct = act(ADDED + table(HEADER, person('1.', 'Held PERSON', { cyrillic: 'А' }), person('2.', 'Missing PERSON', { cyrillic: 'Б' })));
  // `acts` maps CELEX to { title, body }; a body may be a function that throws or responds.
  function server(acts, { index } = {}) {
    const requests = [];
    const fetchFn = async (url, init) => {
      requests.push(url);
      assert.equal(init.redirect, 'manual');
      assert.ok(init.headers['User-Agent']);
      if (url.includes('/webapi/rdf/sparql')) {
        if (index) return index();
        return Response.json({ results: { bindings: Object.entries(acts).map(([celex, { title }]) => ({ celex: { value: celex }, title: { value: title } })) } });
      }
      const celex = url.match(/3\d{4}R\d{4}/)[0];
      if (url.includes('/resource/celex/')) {
        return new Response(null, { status: 303, headers: { location: `http://publications.europa.eu/resource/cellar/${celex}` } });
      }
      assert.ok(url.startsWith('https://publications.europa.eu/'), 'the http redirect is requested over https');
      const { body } = acts[celex];
      return typeof body === 'function' ? body() : new Response(body, { headers: { 'content-type': 'application/xhtml+xml' } });
    };
    return { fetchFn, requests };
  }
  const run = (options, stub) => ingestEuOfficialJournal({ heldRecords: [held(1, 'Held PERSON')], publishedAt, ...options, fetchFn: stub.fetchFn });
  const names = result => result.supplement.records.map(record => record.name);

  it('returns only the names the stored file lacks, and reads each law once', async () => {
    const acts = { '32026R9001': { title: UKRAINE, body: ukraineAct }, '32026R9003': { title: TRADE, body: () => assert.fail('trade law fetched') } };
    const first = server(acts);
    const result = await run({}, first);
    assert.equal(result.error, null);
    assert.deepEqual(names(result), ['Missing PERSON']);
    assert.deepEqual(result.supplement.acts, ['32026R9001']);
    const query = new URL(first.requests[0]).searchParams.get('query');
    assert.ok(query.includes(`"${new Date(publishedAt - 180 * DAY).toISOString().slice(0, 10)}"^^xsd:date`), 'looks back past the file’s own gaps');

    const second = server(acts);
    const again = await run({ previous: result.supplement }, second);
    assert.deepEqual(again.supplement, result.supplement);
    assert.equal(second.requests.length, 1, 'only the index is asked for again');

    const upgraded = server(acts);
    await run({ previous: { ...result.supplement, version: EU_OJ_VERSION - 1 } }, upgraded);
    assert.equal(upgraded.requests.length, 3, 'a new parser version reads the law again');
  });

  it('keeps earlier names when the Official Journal is down', async () => {
    const { supplement } = await run({}, server({ '32026R9001': { title: UKRAINE, body: ukraineAct } }));
    for (const index of [() => new Response('down', { status: 503 }), () => new Response('<html>'), () => { throw new Error('ECONNRESET'); }]) {
      const result = await run({ previous: supplement }, server({}, { index }));
      assert.ok(result.error);
      assert.deepEqual(result.supplement, supplement);
    }
  });

  it('drops an earlier name once the official file carries it, even when the Official Journal is down', async () => {
    const { supplement } = await run({}, server({ '32026R9001': { title: UKRAINE, body: ukraineAct } }));
    const heldRecords = [held(1, 'Held PERSON'), held(2, 'Missing PERSON')];
    const reachable = server({ '32026R9001': { title: UKRAINE, body: ukraineAct } });
    for (const stub of [reachable, server({}, { index: () => new Response('down', { status: 503 }) })]) {
      const result = await run({ previous: supplement, heldRecords }, stub);
      assert.deepEqual(names(result), []);
      assert.deepEqual(result.supplement.lists, {});
      assert.deepEqual(result.supplement.acts, ['32026R9001'], 'the law stays read');
    }
  });

  it('restores a dropped name when the official file goes back to an older edition', async () => {
    const acts = { '32026R9001': { title: UKRAINE, body: ukraineAct } };
    const { supplement } = await run({}, server(acts));
    const newer = await run({ previous: supplement, publishedAt: publishedAt + DAY,
      heldRecords: [held(1, 'Held PERSON'), held(2, 'Missing PERSON')] }, server(acts));
    assert.deepEqual(names(newer), []);

    // The laws cannot be read on the first run with the older file, so the next one tries again.
    const noIndex = await run({ previous: newer.supplement }, server({}, { index: () => new Response('down', { status: 503 }) }));
    const noLaw = await run({ previous: noIndex.supplement }, server({ '32026R9001': { title: UKRAINE, body: () => new Response('down', { status: 503 }) } }));
    assert.equal(noLaw.error, 'EU_OJ_ACTS_UNREAD');
    const restored = await run({ previous: noLaw.supplement }, server(acts));
    assert.deepEqual(names(restored), ['Missing PERSON']);

    const settled = server(acts);
    assert.deepEqual((await run({ previous: restored.supplement }, settled)).supplement, restored.supplement);
    assert.equal(settled.requests.length, 1, 'the same edition does not read the laws again');
  });

  it('restores a name dropped during an index outage when the file goes back an edition', async () => {
    const acts = { '32026R9001': { title: UKRAINE, body: ukraineAct } };
    const down = () => server({}, { index: () => new Response('down', { status: 503 }) });
    const { supplement } = await run({}, server(acts));
    const newer = await run({ previous: supplement, publishedAt: publishedAt + DAY,
      heldRecords: [held(1, 'Held PERSON'), held(2, 'Missing PERSON')] }, down());
    assert.deepEqual(names(newer), []);
    const older = await run({ previous: newer.supplement }, down());
    assert.deepEqual(names(await run({ previous: older.supplement }, server(acts))), ['Missing PERSON']);
  });

  it('reads a law again without repeating the names it still adds', async () => {
    const acts = { '32026R9001': { title: UKRAINE, body: ukraineAct } };
    const { supplement } = await run({ publishedAt: publishedAt + DAY }, server(acts));
    const older = await run({ previous: supplement }, server(acts));
    assert.deepEqual(names(older), ['Missing PERSON']);
    const failed = await run({ previous: supplement }, server({ '32026R9001': { title: UKRAINE, body: () => new Response('down', { status: 503 }) } }));
    assert.deepEqual(names(failed), ['Missing PERSON'], 'a failed second reading keeps the names from the first');
  });

  it('skips a law it cannot read, keeps the rest, and tries it again', async () => {
    const broken = { title: CYBER, body: act(p('Annex I shall read as follows:') + table(HEADER, person('1.', 'Unclear PERSON'))) };
    const result = await run({}, server({ '32026R9001': { title: UKRAINE, body: ukraineAct }, '32026R9002': broken,
      '32026R9004': { title: UKRAINE, body: () => new Response('', { status: 500 }) } }));
    assert.equal(result.error, 'EU_OJ_ACTS_UNREAD');
    assert.deepEqual(names(result), ['Missing PERSON']);
    assert.deepEqual(result.supplement.acts, ['32026R9001']);
  });

  it('drops a name that a later law of the same regime deletes', async () => {
    const deletes = body => ({ title: UKRAINE, body: act(p('Annex I to Regulation (EU) No 269/2014 is amended as follows:') + body) });
    const listing = { title: UKRAINE, body: ukraineAct };
    const byNumber = p('in the section ‘A. Persons’, entry 2 is deleted;');
    const byName = p('the following entry is deleted:') + p('Missing PERSON');
    for (const body of [byNumber, byName]) {
      assert.deepEqual(names(await run({}, server({ '32026R9001': listing, '32026R9005': deletes(body) }))), [], body);
      const first = await run({}, server({ '32026R9001': listing }));
      assert.deepEqual(names(await run({ previous: first.supplement }, server({ '32026R9001': listing, '32026R9005': deletes(body) }))), []);
      assert.deepEqual(names(await run({}, server({ '32026R9001': listing, '32026R8999': deletes(body) }))), ['Missing PERSON'], 'an earlier law');
    }
    const entity = p('in the section ‘B. Entities’, entry 2 is deleted;');
    assert.deepEqual(names(await run({}, server({ '32026R9001': listing, '32026R9005': deletes(entity) }))), ['Missing PERSON'], 'another section');
    assert.deepEqual(names(await run({}, server({ '32026R9001': listing, '32026R9005': { title: CYBER, body: act(byNumber) } }))), ['Missing PERSON'], 'another regime');
  });

  it('drops an entry by number only from the list that the number belongs to', async () => {
    const of = (base, action) => `Council Implementing Regulation (EU) 2026/9 ${action} Regulation (EU) No ${base} concerning restrictive measures`;
    const IRAN = of('267/2012', 'implementing');
    const IRAN_RIGHTS = of('359/2011', 'implementing');
    const CONGO = of('1183/2005', 'implementing');
    const listed = (title, intro) => ({ title, body: act(p(intro) + p('in the section ‘A. Persons’, the following person is added:') + table(HEADER, person('2.', 'Missing PERSON'))) });
    const deleted = (title, intro, section = 'in the section ‘A. Persons’, ') => ({ title, body: act(p(intro) + p(`${section}entry 2 is deleted;`)) });
    const remaining = async (added, removed) => names(await run({}, server({ '32026R9001': added, '32026R9005': removed })));
    const annex = (number, base) => `Annex ${number} to Regulation (EU) No ${base} is amended as follows:`;

    assert.deepEqual(await remaining(listed(IRAN, annex('IX', '267/2012')), deleted(IRAN, annex('IX', '267/2012'))), [], 'the same list');
    assert.deepEqual(await remaining(listed(IRAN, annex('IX', '267/2012')), deleted(IRAN_RIGHTS, annex('IX', '359/2011'))), ['Missing PERSON'], 'another regulation with the same programme code');
    assert.deepEqual(await remaining(listed(CONGO, annex('I', '1183/2005')), deleted(CONGO, annex('Ia', '1183/2005'))), ['Missing PERSON'], 'another annex');
    assert.deepEqual(await remaining(listed(CONGO, annex('I', '1183/2005')), deleted(CONGO, annex('I', '1183/2005'), '')), ['Missing PERSON'], 'a section the law does not name');
    const heading = number => `Annex IX to Regulation (EU) No 267/2012 is amended as follows, under the heading ‘${number}. Test’:`;
    assert.deepEqual(await remaining(listed(IRAN, heading('I')), deleted(IRAN, heading('II'))), ['Missing PERSON'], 'another heading');
    assert.deepEqual(await remaining(listed(IRAN, heading('II')), deleted(IRAN, heading('II'))), [], 'the same heading');

    const named = (intro, ...lines) => ({ title: IRAN, body: act(p(intro) + p('the following entry is deleted:') + lines.map(p).join('')) });
    for (const lines of [['‘2.', 'Missing PERSON'], ['Missing PERSON']]) {
      assert.deepEqual(await remaining(listed(IRAN, heading('I')), named(heading('II'), ...lines)), ['Missing PERSON'], `${lines} under another heading`);
      assert.deepEqual(await remaining(listed(IRAN, annex('IX', '267/2012')), named(heading('II'), ...lines)), ['Missing PERSON'], `${lines} with the entry's heading unknown`);
      assert.deepEqual(await remaining(listed(IRAN, heading('II')), named(heading('II'), ...lines)), [], `${lines} under the same heading`);
      assert.deepEqual(await remaining(listed(IRAN, heading('II')), named(annex('IX', '267/2012'), ...lines)), [], `${lines} with no heading given`);
    }

    const lettered = (letter, name) => `Annex IX to Regulation (EU) No 267/2012 is amended as follows, under the heading ‘${letter}. ${name}’:`;
    assert.deepEqual(await remaining(listed(IRAN, lettered('B', 'Test')), named(lettered('C', 'Other'), '‘2.', 'Missing PERSON')), ['Missing PERSON'], 'another lettered heading');
    assert.deepEqual(await remaining(listed(IRAN, lettered('B', 'Test')), named(lettered('B', 'Test'), '‘2.', 'Missing PERSON')), [], 'the same lettered heading');
    for (const [b, f] of [['(b)', '(f)'], ['b)', 'f)'], ['(ii)', '(iii)']]) {
      const under = mark => `Annex IX to Regulation (EU) No 267/2012 is amended as follows, under the heading ‘${mark} Test’:`;
      assert.deepEqual(await remaining(listed(IRAN, under(b)), named(under(f), '‘2.', 'Missing PERSON')), ['Missing PERSON'], `${b} is not ${f}`);
      assert.deepEqual(await remaining(listed(IRAN, under(b)), named(under(b), '‘2.', 'Missing PERSON')), [], `${b} again`);
    }
    const twice = { '32026R9001': listed(IRAN, heading('I')), '32026R9003': listed(IRAN, heading('II')), '32026R9005': named(annex('IX', '267/2012'), '‘2.', 'Missing PERSON') };
    assert.deepEqual(names(await run({}, server(twice))), ['Missing PERSON', 'Missing PERSON'], 'one name and number under two headings');

    const byName = { title: IRAN_RIGHTS, body: act(p(annex('I', '359/2011')) + p('the following entry is deleted:') + p('Missing PERSON')) };
    assert.deepEqual(await remaining(listed(IRAN, annex('IX', '267/2012')), byName), ['Missing PERSON'], 'a name under another regulation');
  });

  it('drops an entry by name only when the whole name matches', async () => {
    const annex = p('Annex I to Regulation (EU) No 269/2014 is amended as follows:');
    const added = { title: UKRAINE, body: act(annex + p('the following entity is added:') + table(HEADER, ['7.', 'Test Bank', 'Type of entity: Bank', 'A reason.', '17.12.2026'])) };
    const left = async text => names(await run({}, server({ '32026R9001': added,
      '32026R9005': { title: UKRAINE, body: act(annex + p('the following entry is deleted:') + p(text)) } })));
    for (const text of ['Test Bank', '‘Test Bank’;', 'Test Bank (TB)', 'Test Bank a.k.a. TB Group', 'TEST BANK']) assert.deepEqual(await left(text), [], text);
    for (const text of ['Test Bank Leasing', 'JSC Test Bank Leasing', 'Son of Test Bank']) assert.deepEqual(await left(text), ['Test Bank'], text);

    const other = async (intro, instruction, ...lines) => names(await run({}, server({ '32026R9001': added,
      '32026R9005': { title: UKRAINE, body: act(p(intro) + p(instruction) + lines.map(p).join('')) } })));
    const annexOne = 'Annex I to Regulation (EU) No 269/2014 is amended as follows:';
    assert.deepEqual(await other(annexOne, 'in the section ‘B. Entities’, the following entry is deleted:', '‘7.', 'Test Bank'), [], 'the same entry');
    assert.deepEqual(await other(annexOne, 'the following entry is deleted:', '‘9.', 'Test Bank'), ['Test Bank'], 'a namesake with another number');
    assert.deepEqual(await other(annexOne, 'in the section ‘A. Persons’, the following entry is deleted:', 'Test Bank'), ['Test Bank'], 'a namesake in another section');
    assert.deepEqual(await other('The list is amended as follows:', 'the following entry is deleted:', 'Test Bank'), ['Test Bank'], 'no annex given');
  });

  it('keeps an entry of unknown type when the law deletes the name from a section', async () => {
    const annex = p('Annex I to Regulation (EU) No 269/2014 is amended as follows:');
    const added = { title: UKRAINE, body: act(annex + p('the following entry is added:') + table(HEADER, ['7.', 'Test Name', 'Address: Test Street', 'A reason.', '17.12.2026'])) };
    const left = async (instruction, ...lines) => names(await run({}, server({ '32026R9001': added,
      '32026R9005': { title: UKRAINE, body: act(annex + p(instruction) + lines.map(p).join('')) } })));
    const section = 'in the section ‘B. Entities’, the following entry is deleted:';
    assert.deepEqual(await left(section, 'Test Name'), ['Test Name']);
    assert.deepEqual(await left(section, '‘7.', 'Test Name'), ['Test Name'], 'with its number');
    assert.deepEqual(await left('the following entry is deleted:', 'Test Name'), [], 'no section given');
  });

  it('keeps both namesakes when a deletion does not say which one it means', async () => {
    const annex = p('Annex I to Regulation (EU) No 269/2014 is amended as follows:');
    const law = body => ({ title: UKRAINE, body: act(annex + body) });
    const twins = law(p('in the section ‘A. Persons’, the following persons are added:')
      + table(HEADER, person('7.', 'Same NAME', { dob: '1.1.1960' }), person('8.', 'Same NAME', { dob: '2.2.1980' })));
    const byName = law(p('the following entry is deleted:') + p('Same NAME'));
    const byNumber = law(p('in the section ‘A. Persons’, entry 7 is deleted;'));
    const first = await run({}, server({ '32026R9001': twins, '32026R9005': byName }));
    assert.deepEqual(names(first), ['Same NAME', 'Same NAME']);
    // Once the number settles one of them, the unclear deletion must not take the other.
    const next = await run({ previous: first.supplement }, server({ '32026R9001': twins, '32026R9005': byName, '32026R9006': byNumber }));
    assert.deepEqual(next.supplement.records.map(record => record.id.split('-').at(-1)), ['8']);
    const later = await run({ previous: next.supplement }, server({ '32026R9001': twins, '32026R9005': byName, '32026R9006': byNumber }));
    assert.deepEqual(later.supplement, next.supplement);

    // In the other order the name can only mean the one still listed, however the laws are split between runs.
    const numberFirst = { '32026R9001': twins, '32026R9005': byNumber };
    const nameLast = { '32026R9006': byName, ...numberFirst };
    assert.deepEqual(names(await run({}, server(nameLast))), [], 'read in one run');
    const { supplement } = await run({}, server(numberFirst));
    assert.deepEqual(names(await run({ previous: supplement }, server(nameLast))), [], 'read in two runs');

    const single = law(p('in the section ‘A. Persons’, the following person is added:') + table(HEADER, person('8.', 'Same NAME')));
    const older = held(1, 'Same NAME', { effectiveAt: String(Date.UTC(2020, 0, 1)), _dobs: ['1940-01-01'] });
    assert.deepEqual(names(await run({ heldRecords: [older] }, server({ '32026R9001': single, '32026R9005': byName }))), ['Same NAME'], 'a namesake in the stored file');
  });

  it('applies no deletion while an earlier law of the same regime is unread', async () => {
    const annex = p('Annex I to Regulation (EU) No 269/2014 is amended as follows:');
    const law = body => ({ title: UKRAINE, body: act(annex + body) });
    const adds = (number, dob) => law(p('in the section ‘A. Persons’, the following person is added:') + table(HEADER, person(`${number}.`, 'Same NAME', { dob })));
    const byName = law(p('the following entry is deleted:') + p('Same NAME'));
    const byNumber = law(p('in the section ‘A. Persons’, entry 7 is deleted;'));
    const unread = title => ({ title, body: () => new Response('', { status: 500 }) });
    const numbers = result => result.supplement.records.map(record => record.id.split('-').at(-1));

    const all = { '32026R9001': adds(7, '1.1.1960'), '32026R9003': adds(8, '2.2.1980'), '32026R9005': byName, '32026R9006': byNumber };
    assert.deepEqual(numbers(await run({}, server(all))), ['8'], 'read in one run');
    const first = await run({}, server({ ...all, '32026R9003': unread(UKRAINE) }));
    assert.deepEqual(numbers(first), ['7'], 'the unread law may list a namesake');
    const down = await run({ previous: first.supplement }, server({}, { index: () => new Response('down', { status: 503 }) }));
    assert.deepEqual(down.supplement, first.supplement, 'an outage settles nothing');
    assert.deepEqual(numbers(await run({ previous: down.supplement }, server(all))), ['8'], 'read in two runs');

    // The unread law can also be the deletion that makes a later one clear.
    const ordered = { '32026R9001': adds(7, '1.1.1960'), '32026R9003': adds(8, '2.2.1980'), '32026R9005': byNumber, '32026R9006': byName };
    assert.deepEqual(numbers(await run({}, server(ordered))), [], 'read in one run');
    const partial = await run({}, server({ ...ordered, '32026R9005': unread(UKRAINE) }));
    assert.deepEqual(numbers(partial), ['7', '8'], 'the numbered deletion failed');
    assert.deepEqual(numbers(await run({ previous: partial.supplement }, server(ordered))), [], 'and was read by the next run');

    const single = { '32026R9001': adds(7, '1.1.1960'), '32026R9005': byName };
    assert.deepEqual(numbers(await run({}, server({ ...single, '32026R9003': unread(CYBER) }))), [], 'another regime does not matter');
    assert.deepEqual(numbers(await run({}, server({ ...single, '32026R9006': unread(UKRAINE) }))), [], 'nor does a later law');
  });

  it('never follows a redirect off the Publications Office', async () => {
    const requests = [];
    const result = await run({}, { fetchFn: async url => {
      requests.push(url);
      return url.includes('sparql')
        ? Response.json({ results: { bindings: [{ celex: { value: '32026R9001' }, title: { value: UKRAINE } }] } })
        : new Response(null, { status: 302, headers: { location: 'https://ecas.ec.europa.eu/cas/login' } });
    } });
    assert.equal(result.error, 'EU_OJ_ACTS_UNREAD');
    assert.equal(requests.length, 2);
    assert.deepEqual(result.supplement.records, []);
  });

  it('stops at its time limit', async () => {
    const stalled = { fetchFn: (_url, { signal }) => new Promise((_, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); }) };
    const startedAt = Date.now();
    const keepAlive = setTimeout(() => {}, 5000);
    const result = await run({ timeoutMs: 50 }, stalled);
    clearTimeout(keepAlive);
    assert.ok(result.error);
    assert.ok(Date.now() - startedAt < 2000);
  });
});
