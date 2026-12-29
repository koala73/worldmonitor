import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as sema from '../scripts/_sema-sanctions.mjs';

// Named rows from the official HTML table data source; no shifted XML repair.
const fixture = JSON.parse(readFileSync(new URL('./fixtures/sema-table-slice.json', import.meta.url), 'utf8'));
const ingest = (data) => sema.ingestSemaEntries({ fetchFn: async () => new Response(JSON.stringify(data)) });
const fieldMap = {
  Regulation: 'Country', 'Entity or Ship': 'EntityOrShip', 'Title or Ship type': 'TitleOrShip',
  'Last Name': 'LastName', 'Given Names': 'GivenName', Aliases: 'Aliases',
  'Ship IMO number': 'ShipIMONumber', Schedule: 'Schedule', 'Item Number': 'Item',
  'Date of Listing': 'DateOfListing',
};
const escapeXml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

describe('official SEMA table JSON', () => {
  it('ingests named fields with canonical parity to equivalent valid XML', async () => {
    const expectedXml = fixture.data.map(row => `<record>${Object.entries(fieldMap)
      .map(([key, tag]) => `<${tag}>${escapeXml(row[key])}</${tag}>`).join('')}</record>`).join('');
    const expected = sema.parseSemaXml(expectedXml);
    const result = await ingest(fixture);
    assert.equal(result.error, null);
    assert.deepEqual(result.records, expected.records);
    assert.equal(result.publishedAtMs, expected.publishedAtMs);
    assert.equal(result.oldestItemAt, expected.oldestItemAt);
    assert.equal(result.records[0].id, 'sema-ca:belarus:1-part-1:1');
    assert.equal(result.records[0].name, 'Khazalbek Bakhtibekovich Atabekov');
    assert.equal(result.records[2].id, 'sema-ca:russia:1-1:731');
    assert.deepEqual(result.records[2]._identifiers, ['imo:9118355']);
    assert.equal(result.records[4].name, 'Toe Yi');
    assert.ok(result.records[3].id.includes(':unspecified:'));
    assert.deepEqual(result.records[0].countryCodes, []);
    assert.deepEqual(result.records[0]._targetCountryCodes, ['BY']);
    assert.deepEqual(result.records[2].countryCodes, [], 'a SEMA vessel has no flag to attribute');
  });

  it('accepts only positive safe integers for the two numeric identifier fields', async () => {
    for (const key of ['Item Number', 'Ship IMO number']) {
      const result = await ingest({ data: [{ ...fixture.data[0], [key]: 1234567 }] });
      assert.equal(result.error, null);
    }
    for (const key of Object.keys(fieldMap).filter(k => !['Item Number', 'Ship IMO number', 'Schedule'].includes(k))) {
      const result = await ingest({ data: [{ ...fixture.data[0], [key]: 1 }] });
      assert.ok(result.error, key);
    }
  });

  it('reads a numeric Schedule as the same schedule string (live export since 2026-12-10)', async () => {
    // Canada began emitting `"Schedule": 1.1` (733 Russia rows) and `2` / `3`
    // as JSON numbers. They must yield the records the string form yields, so
    // record ids such as sema-ca:russia:1-1:731 stay stable across the change.
    for (const [index, numeric, text] of [[2, 1.1, '1.1'], [8, 1.1, '1.1'], [0, 2, '2'], [1, 3, '3']]) {
      const asNumber = structuredClone(fixture);
      const asText = structuredClone(fixture);
      asNumber.data[index].Schedule = numeric;
      asText.data[index].Schedule = text;
      const result = await ingest(asNumber);
      assert.equal(result.error, null, `${index}: ${numeric}`);
      assert.deepEqual(result.records, (await ingest(asText)).records);
    }
    const live = structuredClone(fixture);
    live.data[2].Schedule = 1.1;
    assert.equal((await ingest(live)).records[2].id, 'sema-ca:russia:1-1:731');
    for (const bad of [0, -1, 1e21]) {
      const data = structuredClone(fixture);
      data.data[2].Schedule = bad;
      const result = await ingest(data);
      assert.equal(result.error, 'SEMA_INVALID_RECORD', String(bad));
      assert.deepEqual(result.records, []);
    }
  });

  it('rejects every missing or non-string named field without partial records', async () => {
    for (const key of Object.keys(fixture.data[0])) {
      // A positive decimal Schedule is a schedule number, covered above.
      const values = key === 'Schedule'
        ? [undefined, null, -1, [], {}]
        : [undefined, null, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, [], {}];
      for (const value of values) {
        const data = structuredClone(fixture);
        data.data[1][key] = value;
        const result = await ingest(data);
        assert.ok(result.error, `${key}: ${JSON.stringify(value)}`);
        assert.deepEqual(result.records, []);
        assert.equal(result.publishedAtMs, 0);
      }
    }
  });

  it('fails the whole source when a small table has a row missing its identity or name', async () => {
    for (const patch of [{ Regulation: ' ' }, { 'Item Number': ' ' }, { 'Item Number': '0' },
      { 'Entity or Ship': ' ', 'Last Name': ' ', 'Given Names': ' ' }]) {
      const data = structuredClone(fixture);
      Object.assign(data.data[1], patch);
      const result = await ingest(data);
      assert.equal(result.error, 'SEMA_INVALID_RECORD');
      assert.deepEqual(result.records, []);
    }
  });

  it('fails the whole source when a small table has a malformed identifier', async () => {
    for (const [key, value] of [
      ['Item Number', '-1'], ['Item Number', 'N/A'], ['Item Number', '1e2'],
      ['Ship IMO number', 'N/A'], ['Ship IMO number', '123'],
      ['Ship IMO number', 'اسکندر مهمی'],
    ]) {
      const data = structuredClone(fixture);
      data.data[0][key] = value;
      const result = await ingest(data);
      assert.equal(result.error, 'SEMA_INVALID_RECORD', `${key}: ${value}`);
      assert.deepEqual(result.records, []);
    }
  });

  it('rejects duplicate normalized canonical identities', async () => {
    const duplicate = { ...fixture.data[0], Regulation: ' Belarus ', Schedule: '1,  Part 1', 'Last Name': 'Different' };
    const result = await ingest({ data: [...fixture.data, duplicate] });
    assert.equal(result.error, 'SEMA_DUPLICATE_ID');
    assert.deepEqual(result.records, []);
  });

  it('collapses a row repeated with identical fields into one record', async () => {
    const rows = validRows(600);
    rows[1]['Ship IMO number'] = 'N/A';
    const repeated = [...rows, { ...rows[0] }, { ...rows[1] }, { ...rows[2], 'Last Name': ` ${rows[2]['Last Name']}  ` }];
    const result = await ingest({ data: repeated });
    assert.equal(result.error, null);
    assert.deepEqual(result.records, (await ingest({ data: rows })).records);
    assert.deepEqual(result.quarantined.map(q => q.id), ['sema-ca:belarus:9:2']);
  });

  it('rejects malformed shapes and empty sources', async () => {
    for (const data of [null, [], {}, { data: {} }, { data: [null] }, { data: [] }]) {
      const result = await ingest(data);
      assert.ok(result.error);
      assert.deepEqual(result.records, []);
    }
  });

  it('requires genuine listing dates, preserves leap days and source time', async () => {
    for (const date of ['', '2026-02-29', '2026-04-31', '2026-13-01', '2026-00-01', '2026-09-00', '2026-9-2', 'yesterday']) {
      const result = await ingest({ data: [{ ...fixture.data[0], 'Date of Listing': date }] });
      assert.equal(result.error, 'SEMA_INVALID_DATE', date);
      assert.deepEqual(result.records, []);
    }
    const result = await ingest({ data: [{ ...fixture.data[0], 'Date of Listing': '2024-02-29' }] });
    assert.equal(result.error, null);
    assert.equal(result.publishedAtMs, Date.UTC(2024, 1, 29));
    assert.equal(result.records[0].effectiveAt, String(Date.UTC(2024, 1, 29)));
  });

  it('fetches only the JSON source with the existing policy and reports HTTP/body failures', async () => {
    const result = await sema.ingestSemaEntries({ fetchFn: async (url, options) => {
      assert.match(url, /sanctions-consolidated-list-eng\.json$/);
      assert.equal(options.headers.Accept, 'application/json');
      assert.equal(options.redirect, 'error');
      assert.ok(options.signal instanceof AbortSignal);
      return new Response(JSON.stringify(fixture));
    } });
    assert.equal(result.error, null);
    for (const response of [new Response('bad', { status: 503 }), new Response('{broken')]) {
      const failed = await sema.ingestSemaEntries({ fetchFn: async () => response });
      assert.ok(failed.error);
      assert.deepEqual(failed.records, []);
    }
  });

  it('rejects streamed overflow and aborts a stalled fetch', async () => {
    const large = await sema.ingestSemaEntries({ maxBytes: 8, fetchFn: async () => new Response('123456789') });
    assert.equal(large.error, 'RESPONSE_TOO_LARGE');
    const keepAlive = setTimeout(() => {}, 1000);
    try {
      const timed = await sema.ingestSemaEntries({ timeoutMs: 5, fetchFn: async (_url, { signal }) =>
        new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })) });
      assert.ok(timed.error);
      assert.deepEqual(timed.records, []);
    } finally { clearTimeout(keepAlive); }
  });
});

// Canada's official table carries five Iran Schedule 1, Part 2 rows (items
// 116-120, listed 2026-09-22) with Persian names in `Ship IMO number` and the
// Latin names shifted one row. Their identities are unrecoverable, so only
// those rows are held back; the rest of the source still publishes.
const LIVE_CORRUPT_ROWS = [
  ['116', 'Davoud Moazami', 'Goudrazi', 'مجتبی خامنه\u200cای'],
  ['117', 'Eskandar', 'Momeni', 'داوود معظمی گودرزی'],
  ['118', 'Rasoul', 'Jalili', '\u00a0اسکندر مهمی'],
  ['119', 'Mohsen', 'Fathizadeh', 'رسول جلیلی'],
  ['120', 'Ruhollah Momen', 'Nasab', '\u00a0· روح الله مؤمن نسب'],
].map(([item, last, given, imo]) => ({
  ...fixture.data[0], Regulation: 'Iran', Schedule: '1, Part 2', 'Item Number': item,
  'Last Name': last, 'Given Names': given, 'Ship IMO number': imo, 'Date of Listing': '2026-09-22',
}));
const validRows = (count) => Array.from({ length: count }, (_, i) => ({
  ...fixture.data[0], Schedule: '9', 'Item Number': String(i + 1),
}));

describe('SEMA row quarantine', () => {
  it('publishes the valid rows and quarantines the five live corrupt Iran rows', async () => {
    const result = await ingest({ data: [...validRows(600), ...LIVE_CORRUPT_ROWS] });
    assert.equal(result.error, null);
    assert.equal(result.records.length, 600);
    assert.ok(result.records.every(r => !r.id.startsWith('sema-ca:iran:')));
    assert.deepEqual(result.quarantined, ['116', '117', '118', '119', '120'].map(item => ({
      id: `sema-ca:iran:1-part-2:${item}`, reason: 'INVALID_IMO',
    })));
  });

  it('names each row-level identity defect without publishing the row', async () => {
    const defects = [
      [{ 'Ship IMO number': '123' }, 'INVALID_IMO'],
      [{ 'Entity or Ship': ' ', 'Last Name': ' ', 'Given Names': ' ' }, 'MISSING_NAME'],
      [{ 'Item Number': 'N/A' }, 'INVALID_ITEM'],
      [{ Regulation: ' ' }, 'MISSING_COUNTRY'],
    ];
    const rows = validRows(600);
    defects.forEach(([patch], i) => Object.assign(rows[i], patch));
    const result = await ingest({ data: rows });
    assert.equal(result.error, null);
    assert.equal(result.records.length, 600 - defects.length);
    assert.deepEqual(result.quarantined.map(q => q.reason), defects.map(([, reason]) => reason));
    assert.equal(result.quarantined[0].id, 'sema-ca:belarus:9:1');
    assert.equal(result.quarantined[2].id, 'sema-ca:row:2');
    assert.equal(result.quarantined[3].id, 'sema-ca:row:3');
  });

  it('fails the whole source once quarantined rows exceed one percent', async () => {
    const rows = validRows(100);
    rows[0]['Ship IMO number'] = 'N/A';
    rows[1]['Ship IMO number'] = 'N/A';
    const result = await ingest({ data: rows });
    assert.equal(result.error, 'SEMA_INVALID_RECORD');
    assert.deepEqual(result.records, []);
  });

  it('still rejects the whole source on schema drift, bad dates and duplicates', async () => {
    for (const [patch, error] of [
      [{ 'Ship IMO number': null }, 'SEMA_INVALID_RECORD'],
      [{ 'Date of Listing': 'yesterday' }, 'SEMA_INVALID_DATE'],
      [{ 'Item Number': '2', 'Last Name': 'Conflicting' }, 'SEMA_DUPLICATE_ID'],
      [{ 'Ship IMO number': 'N/A', 'Date of Listing': 'yesterday' }, 'SEMA_INVALID_DATE'],
      [{ 'Ship IMO number': 'N/A', 'Item Number': '2', 'Last Name': 'Conflicting' }, 'SEMA_DUPLICATE_ID'],
    ]) {
      const rows = validRows(600);
      Object.assign(rows[0], patch);
      const result = await ingest({ data: rows });
      assert.equal(result.error, error, JSON.stringify(patch));
      assert.deepEqual(result.records, []);
    }
    const trailingCopy = validRows(600);
    Object.assign(trailingCopy[599], { 'Item Number': '1', 'Ship IMO number': 'N/A' });
    assert.equal((await ingest({ data: trailingCopy })).error, 'SEMA_DUPLICATE_ID');
  });
});
