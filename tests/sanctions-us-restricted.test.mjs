// US restricted-party lists that are not in the Consolidated Screening List
// (DoD 1260H, Section 889, FCC Covered List, UFLPA) feed screening and the
// change feed. The fixture is a real excerpt of the 2026-11-18 release.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  URP_MANIFEST_URL, URP_PREMIUM_MANIFEST_SHARE, URP_PREMIUM_URL, URP_RELEASE_URL, URP_SOURCES, URP_TIMEOUT_MS,
  ingestUsRestrictedEntries, parseUrpList, sha256Hex, urpFetchBudget,
} from '../scripts/_us-restricted-sanctions.mjs';
import { screenSanctions } from '../server/_shared/sanctions-screen.ts';

const file = name => readFileSync(new URL(`./fixtures/us-restricted-parties/${name}`, import.meta.url));
const manifest = JSON.parse(file('manifest.json').toString('utf8'));
const now = Date.UTC(2026, 10, 18, 12);

// Serves the fixture release the way GitHub does: latest/download lands on the asset host.
function release({ files = {}, status = {} } = {}) {
  const seen = [];
  const assetOrigin = 'https://release-assets.githubusercontent.com/';
  const fetchFn = async (url, init) => {
    seen.push({ url, init });
    if (url.startsWith(URP_RELEASE_URL)) {
      return Response.redirect(assetOrigin + url.slice(URP_RELEASE_URL.length), 302);
    }
    assert.ok(url.startsWith(assetOrigin));
    const name = url.slice(assetOrigin.length);
    if (status[name]) return new Response('unavailable', { status: status[name] });
    return new Response(files[name] ?? file(name));
  };
  return { fetchFn, seen };
}

describe('US restricted-party list parsing', () => {
  it('maps a 1260H row to the seeder record shape with its alias, citation and source link', () => {
    const { records, error, publishedAt } = parseUrpList('us_dod_1260h', file('us_dod_1260h.jsonl'), manifest.lists.us_dod_1260h, now);
    assert.equal(error, null);
    assert.equal(publishedAt, Date.parse('2026-11-18T02:14:50Z'));
    const qihoo = records.find(r => r.name === '360 Security Technology, Inc.');
    assert.equal(qihoo.id, 'US-1260H:us_dod_1260h-360-security-technology-inc');
    assert.deepEqual(qihoo.sourceLists, ['US-1260H']);
    assert.equal(qihoo.entityType, 'SANCTIONS_ENTITY_TYPE_ENTITY');
    assert.deepEqual(qihoo._aliases, ['Qihoo 360']);
    assert.equal(qihoo.effectiveAt, String(Date.UTC(2026, 5, 10)));
    assert.equal(qihoo._notice, 'FR Doc 2026-11571');
    assert.match(qihoo._url, /^https:\/\/www\.federalregister\.gov\/documents\/2026\/06\/10\/2026-11571\//);
    assert.ok(records.some(r => r.name === '14th Research Institute of CETC'), 'named subsidiaries are their own rows');
  });

  it('keeps a citation that is not a Federal Register document number as written', () => {
    const [dahua] = parseUrpList('us_far_889', file('us_far_889.jsonl'), manifest.lists.us_far_889, now).records;
    assert.match(dahua._notice, /^48 CFR 52\.204-25/);
    assert.equal(dahua._url, 'https://www.ecfr.gov/current/title-48/section-52.204-25');
  });

  it('rejects a file whose bytes or row count do not match the manifest', () => {
    const body = file('us_dhs_uflpa.jsonl');
    const entry = manifest.lists.us_dhs_uflpa;
    assert.equal(parseUrpList('us_dhs_uflpa', Buffer.concat([body, Buffer.from('\n')]), entry, now).error, 'URP_HASH_MISMATCH');
    assert.equal(parseUrpList('us_dhs_uflpa', body, { ...entry, records: 3 }, now).error, 'URP_COUNT_MISMATCH');
    for (const records of [undefined, '2', 2.5, 0]) {
      assert.equal(parseUrpList('us_dhs_uflpa', body, { ...entry, records }, now).error, 'URP_COUNT_MISMATCH');
    }
    assert.equal(parseUrpList('us_dhs_uflpa', body, undefined, now).error, 'URP_LIST_MISSING');
  });

  it('drops a row whose RECORD_ID belongs to another list or is malformed', () => {
    const rows = [
      { RECORD_ID: 'us_dod_1260h-acme', NAME_ORG: 'Acme', RECORD_TYPE: 'ORGANIZATION' },
      { RECORD_ID: 'us_dhs_uflpa-other-list', NAME_ORG: 'Other', RECORD_TYPE: 'ORGANIZATION' },
      { RECORD_ID: 'us_dod_1260h-Bad Id', NAME_ORG: 'Bad', RECORD_TYPE: 'ORGANIZATION' },
    ];
    const body = Buffer.from(`${rows.map(r => JSON.stringify(r)).join('\n')}\n`);
    const { records } = parseUrpList('us_dod_1260h', body, { sha256: sha256Hex(body), records: 3, fetched_at: '2026-11-18T00:00:00Z' }, now);
    assert.deepEqual(records.map(r => r.name), ['Acme']);
  });

  it('leaves the listing date unset when LISTED_ON is not a real calendar day', () => {
    const rows = [
      { RECORD_ID: 'us_dod_1260h-real', NAME_ORG: 'Real', RECORD_TYPE: 'ORGANIZATION', LISTED_ON: '2024-02-29' },
      { RECORD_ID: 'us_dod_1260h-feb', NAME_ORG: 'Feb', RECORD_TYPE: 'ORGANIZATION', LISTED_ON: '2026-02-30' },
      { RECORD_ID: 'us_dod_1260h-apr', NAME_ORG: 'Apr', RECORD_TYPE: 'ORGANIZATION', LISTED_ON: '2026-04-31' },
    ];
    const body = Buffer.from(`${rows.map(r => JSON.stringify(r)).join('\n')}\n`);
    const { records } = parseUrpList('us_dod_1260h', body, { sha256: sha256Hex(body), records: 3, fetched_at: '2026-11-18T00:00:00Z' }, now);
    assert.deepEqual(Object.fromEntries(records.map(r => [r.name, r.effectiveAt])), {
      Real: String(Date.UTC(2024, 1, 29)), Feb: '0', Apr: '0',
    });
  });

  it('rejects lists without a valid upstream fetch timestamp', () => {
    const list = 'us_far_889';
    const entry = manifest.lists[list];
    const body = file(entry.file);
    for (const fetched_at of [null, 'invalid', '2027-01-01T00:00:00Z']) {
      const result = parseUrpList(list, body, { ...entry, fetched_at }, now);
      assert.equal(result.error, 'URP_FETCH_UNCONFIRMED');
      assert.deepEqual(result.records, []);
    }
  });
});

describe('US restricted-party list ingest', () => {
  it('fetches the manifest and the four list files, skipping the interim BIOSECURE file', async () => {
    const { fetchFn, seen } = release();
    const { lists, error } = await ingestUsRestrictedEntries({ fetchFn, now, premiumKey: '' });
    assert.equal(error, null);
    assert.deepEqual(URP_SOURCES.slice().sort(), ['US-1260H', 'US-889', 'US-FCC', 'US-UFLPA']);
    assert.deepEqual(Object.keys(lists).sort(), [...URP_SOURCES].sort());
    assert.ok(Object.values(lists).every(list => list.error === null && list.records.length > 0));
    assert.equal(seen[0].url, URP_MANIFEST_URL);
    assert.ok(!seen.some(({ url }) => url.includes('biosecure')));
    assert.equal(seen.length, 10);
    assert.ok(seen.every(({ init }) => init.redirect === 'manual' && init.headers['User-Agent'] && init.signal === seen[0].init.signal));
  });

  it('fails only the list whose file is unavailable or altered', async () => {
    const { fetchFn } = release({ status: { 'us_fcc_covered.jsonl': 502 }, files: { 'us_far_889.jsonl': Buffer.from('{}\n') } });
    const { lists, error } = await ingestUsRestrictedEntries({ fetchFn, now, premiumKey: '' });
    assert.equal(error, null);
    assert.equal(lists['US-FCC'].error, 'URP_FETCH_FAILED');
    assert.equal(lists['US-889'].error, 'URP_HASH_MISMATCH');
    assert.equal(lists['US-1260H'].error, null);
    assert.equal(lists['US-UFLPA'].error, null);
  });

  it('rejects a reported upstream failure while keeping the other lists from an older release', async () => {
    const reportedFailure = { ...manifest, errors: { us_fcc_covered: 'agency request failed' } };
    const { fetchFn, seen } = release({ files: { 'manifest.json': JSON.stringify(reportedFailure) } });
    const { lists, error } = await ingestUsRestrictedEntries({ fetchFn, now: now + 30 * 86400_000, premiumKey: '' });
    assert.equal(error, null);
    assert.equal(lists['US-FCC'].error, 'URP_UPSTREAM_FAILED');
    assert.ok(!seen.some(({ url }) => url.endsWith('us_fcc_covered.jsonl')));
    for (const source of ['US-1260H', 'US-889', 'US-UFLPA']) {
      const verified = lists[source];
      assert.equal(verified.error, null);
      assert.ok(verified.records.length > 0);
    }
  });

  it('keeps completed lists when another request runs out of time', async t => {
    const deadline = new AbortController();
    t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
    const fixture = release();
    const fetchFn = async (url, init) => {
      if (!url.endsWith('us_fcc_covered.jsonl')) return fixture.fetchFn(url, init);
      return new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
        setImmediate(() => deadline.abort(new DOMException('Deadline exceeded', 'TimeoutError')));
      });
    };
    const { lists, error } = await ingestUsRestrictedEntries({ fetchFn, now, premiumKey: '' });
    assert.equal(error, null);
    assert.equal(lists['US-FCC'].error, 'URP_FETCH_DEADLINE');
    for (const source of ['US-1260H', 'US-889', 'US-UFLPA']) {
      assert.equal(lists[source].error, null);
      assert.ok(lists[source].records.length > 0);
    }
  });

  it('fails every list when the manifest is unavailable', async () => {
    const { fetchFn } = release({ status: { 'manifest.json': 503 } });
    assert.deepEqual(await ingestUsRestrictedEntries({ fetchFn, now, premiumKey: '' }), { lists: {}, error: 'HTTP 503' });
  });

  it('rejects off-host and non-HTTPS redirects before making another request', async () => {
    for (const location of ['https://example.com/manifest.json', 'http://github.com/manifest.json']) {
      const seen = [];
      const fetchFn = async url => {
        seen.push(url);
        return Response.redirect(location, 302);
      };
      assert.deepEqual(await ingestUsRestrictedEntries({ fetchFn, now, premiumKey: '' }), { lists: {}, error: 'URP_UNEXPECTED_HOST' });
      assert.deepEqual(seen, [URP_MANIFEST_URL]);
    }
  });

  it('caps redirects even when they stay on an allowed host', async () => {
    let requests = 0;
    const fetchFn = async () => {
      requests += 1;
      return new Response(null, { status: 302, headers: { Location: './manifest.json' } });
    };
    assert.deepEqual(await ingestUsRestrictedEntries({ fetchFn, now, premiumKey: '' }), { lists: {}, error: 'URP_INVALID_REDIRECT' });
    assert.equal(requests, 4);
  });

  it('skips the download when the deadline leaves too little time', async () => {
    assert.equal(urpFetchBudget(Date.now() + 1_000, Date.now()), 0);
    assert.equal(urpFetchBudget(Infinity, Date.now()), URP_TIMEOUT_MS);
    const { fetchFn, seen } = release();
    assert.deepEqual(await ingestUsRestrictedEntries({ fetchFn, deadlineAt: Date.now() + 1_000, premiumKey: '' }), { lists: {}, error: 'URP_FETCH_DEADLINE' });
    assert.equal(seen.length, 0);
  });
});

// Rows the premium build adds to the 889 file, in its shape: a company under the
// listed Dahua row (not listed itself) with identifiers, and one whose listed
// party is not in the file.
const PARENT = 'us_far_889-dahua-technology-company';
const UNDER = {
  DATA_SOURCE: 'US_FAR_889', RECORD_ID: 'us_far_889-us-example-usa-inc', RECORD_TYPE: 'ORGANIZATION', NAME_ORG: 'Example USA Inc',
  NAMES: [{ NAME_TYPE: 'PRIMARY', NAME_ORG: 'Example USA Inc' }], LISTED: false, LIST_RELATION: 'us_entity_of_listed_party',
  LISTED_ON: '2019-08-13', PARENT_NAME: 'Dahua Technology Company',
  RELATIONSHIPS: [{ REL_POINTER_DOMAIN: 'US_FAR_889', REL_POINTER_KEY: PARENT, REL_POINTER_ROLE: 'UNDER_LISTED_PARTY' }],
  IDENTIFIERS: [
    { TRUSTED_ID_TYPE: 'US_UEI', TRUSTED_ID_NUMBER: 'ABCDEFGH1234' },
    { TRUSTED_ID_TYPE: 'LEI', TRUSTED_ID_NUMBER: '5493001NTNQJDH60PM02' },
    { TRUSTED_ID_TYPE: 'US_EIN', TRUSTED_ID_NUMBER: '12-3456789' },
    { TRUSTED_ID_TYPE: 'SEC_CIK', TRUSTED_ID_NUMBER: '0001577552' },
    { TRUSTED_ID_TYPE: 'TICKER', TRUSTED_ID_NUMBER: 'EXMP' },
  ],
};
const ORPHAN = {
  ...UNDER, RECORD_ID: 'us_far_889-us-orphan-inc', NAME_ORG: 'Orphan Inc', NAMES: [{ NAME_TYPE: 'PRIMARY', NAME_ORG: 'Orphan Inc' }],
  RELATIONSHIPS: [{ REL_POINTER_DOMAIN: 'US_FAR_889', REL_POINTER_KEY: 'us_far_889-not-in-this-file', REL_POINTER_ROLE: 'UNDER_LISTED_PARTY' }],
};

// The premium build: the fixture release with those rows added to the 889 file, under a manifest whose hash and count match.
function premium({ status = {} } = {}) {
  const body = Buffer.concat([file('us_far_889.jsonl'), Buffer.from([UNDER, ORPHAN].map(row => `${JSON.stringify(row)}\n`).join(''))]);
  const records = body.toString('utf8').split('\n').filter(line => line.trim()).length;
  const lists = { ...manifest.lists, us_far_889: { ...manifest.lists.us_far_889, sha256: sha256Hex(body), records } };
  const files = { 'manifest.json': JSON.stringify({ ...manifest, lists }), 'us_far_889.jsonl': body };
  const free = release();
  const seen = [];
  const fetchFn = async (url, init) => {
    seen.push({ url, init });
    if (!url.startsWith(URP_PREMIUM_URL)) return free.fetchFn(url, init);
    const name = url.slice(URP_PREMIUM_URL.length);
    if (status[name]) return new Response('unauthorized', { status: status[name] });
    return new Response(files[name] ?? file(name));
  };
  return { fetchFn, seen };
}

describe('optional premium source (US_RESTRICTED_PARTIES_KEY)', () => {
  it('reads the premium build with the key and keeps the hash and count checks', async () => {
    const { fetchFn, seen } = premium();
    const { lists, error, premium: used } = await ingestUsRestrictedEntries({ fetchFn, now, premiumKey: 'urp_test' });
    assert.equal(error, null);
    assert.equal(used, true);
    for (const source of URP_SOURCES) assert.equal(lists[source].error, null);
    assert.ok(!seen.some(({ url }) => url.startsWith(URP_RELEASE_URL)));
    for (const { url, init } of seen) assert.equal(init.headers.Authorization, url.startsWith(URP_PREMIUM_URL) ? 'Bearer urp_test' : undefined);
  });

  it('keeps a company under a listed party out of the listings, tied to that party, with its identifiers', async () => {
    const { fetchFn } = premium();
    const { lists } = await ingestUsRestrictedEntries({ fetchFn, now, premiumKey: 'urp_test' });
    const list = lists['US-889'];
    assert.deepEqual(list.records.map(r => r.id), [`US-889:${PARENT}`]);
    assert.deepEqual(list.related.map(r => r.id), ['US-889:us_far_889-us-example-usa-inc'], 'a row whose listed party is not in the file is dropped');
    const [row] = list.related;
    assert.deepEqual(row.sourceLists, []);
    assert.deepEqual(row._listedParents, [`US-889:${PARENT}`]);
    // Prefixed like imo: ids; dashes and CIK zero-padding dropped; types screening does not match are not kept.
    assert.deepEqual(row._identifiers, ['uei:ABCDEFGH1234', 'lei:5493001NTNQJDH60PM02', 'ein:123456789', 'cik:1577552']);
  });

  it('falls back to the free release when the premium manifest is refused', async () => {
    const { fetchFn, seen } = premium({ status: { 'manifest.json': 401 } });
    const { lists, error, premium: used } = await ingestUsRestrictedEntries({ fetchFn, now, premiumKey: 'urp_test' });
    assert.equal(error, null);
    assert.equal(used, false);
    assert.equal(lists['US-889'].error, null);
    assert.deepEqual(lists['US-889'].related, []);
    for (const { url, init } of seen) if (init.headers.Authorization) assert.ok(url.startsWith(URP_PREMIUM_URL));
  });

  it('gives a stalled premium manifest only its share of the deadline, then reads the free release', async t => {
    const deadlines = new Map();
    t.mock.method(AbortSignal, 'timeout', ms => {
      const controller = new AbortController();
      deadlines.set(ms, controller);
      return controller.signal;
    });
    const share = Math.floor(URP_TIMEOUT_MS * URP_PREMIUM_MANIFEST_SHARE);
    const expire = ms => deadlines.get(ms).abort(new DOMException('Deadline exceeded', 'TimeoutError'));
    const fixture = premium();
    const fetchFn = async (url, init) => {
      if (url !== `${URP_PREMIUM_URL}manifest.json`) return fixture.fetchFn(url, init);
      return new Promise((_, reject) => {
        let stalled = true;
        init.signal.addEventListener('abort', () => { stalled = false; reject(init.signal.reason); }, { once: true });
        // The premium host never answers. Its share expires first; a request
        // still waiting after that would run out the whole budget.
        setImmediate(() => {
          expire(share);
          setImmediate(() => { if (stalled) expire(URP_TIMEOUT_MS); });
        });
      });
    };
    const { lists, error, premium: used } = await ingestUsRestrictedEntries({ fetchFn, now, premiumKey: 'urp_test' });
    assert.deepEqual([...deadlines.keys()], [URP_TIMEOUT_MS, share]);
    assert.ok(share < URP_TIMEOUT_MS);
    assert.equal(deadlines.get(URP_TIMEOUT_MS).signal.aborted, false);
    assert.equal(error, null);
    assert.equal(used, false);
    for (const source of URP_SOURCES) assert.equal(lists[source].error, null);
    assert.ok(fixture.seen.some(({ url }) => url === URP_MANIFEST_URL));
    for (const { init } of fixture.seen) assert.equal(init.signal.aborted, false);
  });

  it('never contacts the premium host without a key', async () => {
    const { fetchFn, seen } = premium();
    const { error, premium: used } = await ingestUsRestrictedEntries({ fetchFn, now, premiumKey: '' });
    assert.equal(error, null);
    assert.equal(used, false);
    assert.ok(!seen.some(({ url }) => url.startsWith(URP_PREMIUM_URL)));
  });
});

describe('screening with the US restricted-party rows', () => {
  // The same fields the seeder writes into sanctions:entities:v1.
  const indexRow = e => ({
    id: e.id, name: e.name, et: 'entity', cc: e.countryCodes, pr: e.programs, al: e._aliases, ids: e._identifiers, sl: e.sourceLists,
    ...(e._listedParents ? { lp: e._listedParents } : {}),
  });
  const index = lists => Object.values(lists).flatMap(list => [...list.records, ...(list.related ?? [])]).map(indexRow);

  it('returns FCC Covered List, UFLPA and 1260H names, including an alias', async () => {
    const { fetchFn } = release();
    const { lists } = await ingestUsRestrictedEntries({ fetchFn, now, premiumKey: '' });
    const rows = index(lists);
    const [fcc] = screenSanctions(rows, 'China Mobile International USA');
    assert.equal(fcc.id, 'US-FCC:us_fcc_covered-china-mobile-international-usa-inc');
    assert.equal(fcc.score, 100);
    const [uflpa] = screenSanctions(rows, 'Aksu Aodu Sugar Industry');
    assert.deepEqual(uflpa.sl, ['US-UFLPA']);
    const [alias] = screenSanctions(rows, 'Qihoo 360');
    assert.equal(alias.matched_on, 'alias');
    assert.deepEqual(alias.sl, ['US-1260H']);
  });

  it('matches a premium row by LEI, UEI, EIN or CIK, bare or prefixed, and names the listed party it is under', async () => {
    const { lists } = await ingestUsRestrictedEntries({ fetchFn: premium().fetchFn, now, premiumKey: 'urp_test' });
    const rows = index(lists);
    for (const [query, matched] of [
      ['LEI 5493001NTNQJDH60PM02', 'lei:5493001NTNQJDH60PM02'],
      ['5493001ntnqjdh60pm02', 'lei:5493001NTNQJDH60PM02'],
      ['uei:ABCDEFGH1234', 'uei:ABCDEFGH1234'],
      ['ABCDEFGH1234', 'uei:ABCDEFGH1234'],
      ['EIN 12-3456789', 'ein:123456789'],
      ['123456789', 'ein:123456789'],
      ['CIK 0001577552', 'cik:1577552'],
      ['1577552', 'cik:1577552'],
    ]) {
      const matches = screenSanctions(rows, query);
      assert.equal(matches.length, 1, query);
      const [hit] = matches;
      assert.deepEqual({ id: hit.id, score: hit.score, matched_on: hit.matched_on, matched_text: hit.matched_text },
        { id: 'US-889:us_far_889-us-example-usa-inc', score: 100, matched_on: 'identifier', matched_text: matched }, query);
      assert.deepEqual(hit.sl, [], 'not listed itself');
      assert.deepEqual(hit.lp, [`US-889:${PARENT}`]);
    }
    // A value under another type's prefix is not that identifier.
    assert.deepEqual(screenSanctions(rows, 'EIN 5493001NTNQJDH60PM02'), []);
    assert.deepEqual(screenSanctions(rows, 'CIK 123456789'), []);
    // The name still screens; the listed party stays a direct listing.
    const [byName] = screenSanctions(rows, 'Example USA');
    assert.equal(byName.matched_on, 'name');
    assert.deepEqual(byName.lp, [`US-889:${PARENT}`]);
    const [listed] = screenSanctions(rows, 'Dahua Technology Company');
    assert.deepEqual(listed.sl, ['US-889']);
    assert.equal(listed.lp, undefined);
  });

  it('matches a prefixed id exactly and only as its own type, and a one-character query only as a CIK', () => {
    const rows = [
      { id: 'US-889:us_far_889-alpha', name: 'Alpha 9 Holdings', et: 'entity', cc: [], pr: [], al: ['UEI ABCDEFGH1234'], ids: ['cik:9', 'ein:123456789'], sl: ['US-889'] },
      { id: 'US-889:us_far_889-bravo', name: 'Bravo 90 Group', et: 'entity', cc: [], pr: [], al: [], ids: ['uei:EIN123456789'], sl: ['US-889'] },
      { id: 'US-889:us_far_889-a-inc', name: 'A Inc', et: 'entity', cc: [], pr: [], al: [], ids: [], sl: ['US-889'] },
      { id: 'US-889:us_far_889-lei-jun', name: 'Lei Jun', et: 'individual', cc: [], pr: [], al: [], ids: [], sl: ['US-889'] },
      { id: 'US-889:us_far_889-letters', name: 'Letters Only Ltd', et: 'entity', cc: [], pr: [], al: [], ids: ['uei:ABCDEFGHJKLM'], sl: ['US-889'] },
    ];
    const hits = query => screenSanctions(rows, query).map(m => [m.id, m.matched_on]);
    assert.deepEqual(hits('UEI ABCDEFGH1235'), [], 'one character off an alias is not that identifier');
    assert.deepEqual(hits('UEI ABCDEFGH123'), [], 'a prefixed value that fits no UEI is still not a name');
    assert.deepEqual(hits('EIN-123456789'), [['US-889:us_far_889-alpha', 'identifier']], 'an EIN query is not also read as a UEI');
    assert.equal(screenSanctions(rows, 'ABCDEFGH1235')[0]?.matched_on, 'alias', 'a bare value can still be a name token');
    assert.deepEqual(hits('9'), [['US-889:us_far_889-alpha', 'identifier']]);
    assert.deepEqual(hits('A Inc'), [['US-889:us_far_889-a-inc', 'name']], 'a two-character query is a name even when it normalizes to one');
    assert.deepEqual(hits('Lei Jun'), [['US-889:us_far_889-lei-jun', 'name']], 'a name that starts with a type word is a name');
    for (const query of ['UEI:ABCDEFGHJKLM', 'uei abcdefghjklm']) {
      assert.deepEqual(hits(query), [['US-889:us_far_889-letters', 'identifier']], `an all-letter UEI, ${query}`);
    }
    // Bare, it is also screened as a name, after the identifier match.
    assert.deepEqual(hits('ABCDEFGHJKLM')[0], ['US-889:us_far_889-letters', 'identifier']);
  });
});
