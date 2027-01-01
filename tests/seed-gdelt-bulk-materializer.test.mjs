import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

process.env.UPSTASH_REDIS_REST_URL = 'https://redis.test';
process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';

const {
  afterPublish,
  COUNTRY_ARTICLES_ACTIVATION_KEY,
  COUNTRY_ARTICLES_META_KEY,
  countryIndexRecordCount,
  fetchGdeltBulkFiles,
  fetchMaterializedGdelt,
  GDELT_BULK_MAX_CONTENT_AGE_MIN,
  GDELT_BULK_ARTICLES_KEY,
  GDELT_BULK_CONFLICT_KEY,
  GDELT_BULK_COUNTRY_ARTICLES_KEY,
  GDELT_BULK_STATE_KEY,
  GDELT_BULK_UNREST_KEY,
  GDELT_INTEL_KEY,
  gdeltBulkContentMeta,
  POSITIVE_EVENTS_BOOTSTRAP_KEY,
  POSITIVE_EVENTS_RPC_KEY,
  RUN_SEED_OPTS,
} = await import('../scripts/seed-gdelt-bulk-materializer.mjs');
const { __testing__: { classifyKey } } = await import('../api/health.js');

function gkgRow({
  id = 'gkg-1',
  timestamp = '20260730120000',
  url = 'https://example.com/military',
  title = 'Military exercise expands',
  themes = 'MILITARY,1',
}) {
  const fields = Array.from({ length: 27 }, () => '');
  fields[0] = id;
  fields[1] = timestamp;
  fields[3] = 'example.com';
  fields[4] = url;
  fields[8] = themes;
  fields[10] = '1#Cairo, Egypt#EG#EG11#30.0444#31.2357#-290692';
  fields[15] = '-2.5,1,2,3';
  fields[26] = `<PAGE_TITLE>${title}</PAGE_TITLE>`;
  return fields.join('\t');
}

function exportRow({
  id = 'event-1',
  timestamp = '20260730120000',
  country = 'SU',
  url = `https://example.com/${id}`,
}) {
  const fields = Array.from({ length: 61 }, () => '');
  fields[0] = id;
  fields[7] = 'USA';
  fields[17] = 'RUS';
  fields[25] = '1';
  fields[26] = '190';
  fields[28] = '19';
  fields[29] = '4';
  fields[30] = '-5';
  fields[31] = '2';
  fields[34] = '-3';
  fields[53] = country;
  fields[59] = timestamp;
  fields[60] = url;
  return fields.join('\t');
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function storedZip(filename, csv) {
  const name = Buffer.from(filename);
  const data = Buffer.from(csv);
  const checksum = crc32(data);
  const localHeader = Buffer.alloc(30);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt32LE(checksum, 14);
  localHeader.writeUInt32LE(data.length, 18);
  localHeader.writeUInt32LE(data.length, 22);
  localHeader.writeUInt16LE(name.length, 26);

  const centralHeader = Buffer.alloc(46);
  centralHeader.writeUInt32LE(0x02014b50, 0);
  centralHeader.writeUInt16LE(20, 4);
  centralHeader.writeUInt16LE(20, 6);
  centralHeader.writeUInt32LE(checksum, 16);
  centralHeader.writeUInt32LE(data.length, 20);
  centralHeader.writeUInt32LE(data.length, 24);
  centralHeader.writeUInt16LE(name.length, 28);

  const localFile = Buffer.concat([localHeader, name, data]);
  const centralDirectory = Buffer.concat([centralHeader, name]);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(localFile.length, 16);
  return Buffer.concat([localFile, centralDirectory, end]);
}

function bulkDescriptorLine(kind, timestamp, zip, { size = zip.length, md5 } = {}) {
  const filename = kind === 'gkg' ? 'gkg.csv' : 'export.CSV';
  return `${size} ${md5 ?? createHash('md5').update(zip).digest('hex')} `
    + `https://data.gdeltproject.org/gdeltv2/${timestamp}.${filename}.zip`;
}

function bulkFixture({
  gkgTimestamp = '20260730120000',
  exportTimestamp = '20260730120000',
  gkgZip = storedZip(`${gkgTimestamp}.gkg.csv`, gkgRow({ timestamp: gkgTimestamp })),
  exportZip = storedZip(`${exportTimestamp}.export.CSV`, exportRow({ timestamp: exportTimestamp })),
  gkgDescriptor = {},
  exportDescriptor = {},
} = {}) {
  const gkgLine = bulkDescriptorLine('gkg', gkgTimestamp, gkgZip, gkgDescriptor);
  const exportLine = bulkDescriptorLine('export', exportTimestamp, exportZip, exportDescriptor);
  const canonicalDownloadUrl = (line) => line.split(' ')[2].replace(
    'https://data.gdeltproject.org/',
    'https://storage.googleapis.com/data.gdeltproject.org/',
  );
  const files = new Map([
    [canonicalDownloadUrl(gkgLine), gkgZip],
    [canonicalDownloadUrl(exportLine), exportZip],
  ]);
  return { manifest: `${gkgLine}\n${exportLine}\n`, files };
}

function fakeBulkFetch(manifest, files, manifestStatus = 206, rangeStart = 0) {
  let requestNumber = 0;
  return async (url) => {
    requestNumber += 1;
    const body = requestNumber === 1 ? Buffer.from(manifest) : files.get(String(url));
    assert.ok(body, `unexpected bulk request: ${url}`);
    return new Response(body, {
      status: requestNumber === 1 ? manifestStatus : 200,
      headers: {
        'content-length': String(body.length),
        ...(requestNumber === 1 ? {
          'content-range': `bytes ${rangeStart}-${rangeStart + body.length - 1}/${rangeStart + body.length}`,
        } : {}),
      },
    });
  };
}

describe('seed-gdelt-bulk-materializer download boundaries', () => {
  it('downloads a matching current GKG and export cohort from valid stored ZIPs', async () => {
    const fixture = bulkFixture();
    const downloaded = await fetchGdeltBulkFiles({
      fetchImpl: fakeBulkFetch(fixture.manifest, fixture.files),
      nowMs: Date.parse('2026-07-30T12:05:00Z'),
    });

    assert.deepEqual(
      downloaded.map(({ descriptor }) => [descriptor.kind, descriptor.timestamp]),
      [['gkg', '20260730120000'], ['export', '20260730120000']],
    );
    assert.equal(downloaded.find(({ descriptor }) => descriptor.kind === 'gkg').records[0].id, 'gkg-1');
    assert.equal(downloaded.find(({ descriptor }) => descriptor.kind === 'export').events[0].id, 'gdelt-event-event-1');
  });

  it('discards an ambiguous suffix prefix before parsing size or applying cursors', async () => {
    const fixture = bulkFixture();
    for (const size of ['0', '9']) {
      const prefix = `${size} aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa https://data.gdeltproject.org/gdeltv2/20260730114500.export.CSV.zip\n`;
      const downloaded = await fetchGdeltBulkFiles({
        fetchImpl: fakeBulkFetch(prefix + fixture.manifest, fixture.files, 206, 123),
        nowMs: Date.parse('2026-07-30T12:05:00Z'),
      });
      assert.equal(downloaded.length, 2);
    }
  });

  it('still rejects a complete zero-size descriptor after the range prefix or at byte zero', async () => {
    const fixture = bulkFixture({ gkgDescriptor: { size: 0 } });
    for (const rangeStart of [0, 123]) {
      await assert.rejects(fetchGdeltBulkFiles({
        fetchImpl: fakeBulkFetch(
          (rangeStart ? 'partial line\n' : '') + fixture.manifest,
          fixture.files, 206, rangeStart,
        ),
        nowMs: Date.parse('2026-07-30T12:05:00Z'),
      }), /invalid GDELT gkg ZIP size: 0/);
    }
  });

  it('rejects missing or inconsistent range metadata before downloading files', async () => {
    const fixture = bulkFixture();
    for (const contentRange of [null, 'bytes */100', 'bytes 5-4/100', 'bytes 0-9/9', 'bytes 0-9/100']) {
      await assert.rejects(fetchGdeltBulkFiles({
        fetchImpl: async () => new Response(fixture.manifest, {
          status: 206,
          headers: contentRange ? { 'content-range': contentRange } : {},
        }),
        nowMs: Date.parse('2026-07-30T12:05:00Z'),
      }), /invalid Content-Range/);
    }
  });

  it('cannot download a descriptor from a prefix without a line boundary', async () => {
    const fixture = bulkFixture();
    await assert.rejects(fetchGdeltBulkFiles({
      fetchImpl: fakeBulkFetch(fixture.manifest.split('\n')[0], fixture.files, 206, 123),
      nowMs: Date.parse('2026-07-30T12:05:00Z'),
    }), /no newer GKG or export snapshot/);
  });

  it('requires a partial-content manifest response', async () => {
    const fixture = bulkFixture();
    await assert.rejects(
      fetchGdeltBulkFiles({
        fetchImpl: fakeBulkFetch(fixture.manifest, fixture.files, 200),
        nowMs: Date.parse('2026-07-30T12:05:00Z'),
      }),
      /expected HTTP 206, got 200/i,
    );
  });

  it('rejects ZIP size or checksum mismatches before parsing', async () => {
    const sizeMismatch = bulkFixture({
      gkgDescriptor: { size: 999_999 },
    });
    await assert.rejects(
      fetchGdeltBulkFiles({
        fetchImpl: fakeBulkFetch(sizeMismatch.manifest, sizeMismatch.files),
        nowMs: Date.parse('2026-07-30T12:05:00Z'),
      }),
      /gkg download size mismatch/i,
    );

    const checksumMismatch = bulkFixture({
      exportDescriptor: { md5: '00000000000000000000000000000000' },
    });
    await assert.rejects(
      fetchGdeltBulkFiles({
        fetchImpl: fakeBulkFetch(checksumMismatch.manifest, checksumMismatch.files),
        nowMs: Date.parse('2026-07-30T12:05:00Z'),
      }),
      /export checksum mismatch/i,
    );
  });

  it('rejects an asymmetric GKG and export cohort', async () => {
    const fixture = bulkFixture({ exportTimestamp: '20260730114500' });
    await assert.rejects(
      fetchGdeltBulkFiles({
        fetchImpl: fakeBulkFetch(fixture.manifest, fixture.files),
        nowMs: Date.parse('2026-07-30T12:05:00Z'),
      }),
      /symmetric GKG.*export cohort/i,
    );
  });

  it('rejects an interior per-kind manifest gap before downloading the cohort', async () => {
    const descriptors = [
      ['gkg', '20260730113000'],
      ['export', '20260730113000'],
      ['gkg', '20260730114500'],
      ['gkg', '20260730120000'],
      ['export', '20260730120000'],
    ];
    const manifest = descriptors.map(([kind, timestamp]) => {
      const filename = kind === 'gkg' ? 'gkg.csv' : 'export.CSV';
      const csv = kind === 'gkg'
        ? gkgRow({ id: `gkg-${timestamp}`, timestamp })
        : exportRow({ id: `export-${timestamp}`, timestamp });
      const zip = storedZip(`${timestamp}.${filename}`, csv);
      return bulkDescriptorLine(kind, timestamp, zip);
    }).join('\n');
    let requestCount = 0;

    await assert.rejects(
      fetchGdeltBulkFiles({
        fetchImpl: async () => {
          requestCount += 1;
          assert.equal(requestCount, 1, 'cohort validation must run before file downloads');
          return new Response(Buffer.from(manifest), {
            status: 206,
            headers: {
              'content-length': String(Buffer.byteLength(manifest)),
              'content-range': `bytes 0-${Buffer.byteLength(manifest) - 1}/${Buffer.byteLength(manifest)}`,
            },
          });
        },
        nowMs: Date.parse('2026-07-30T12:05:00Z'),
      }),
      /non-contiguous export cohort.*20260730113000.*20260730120000/i,
    );
    assert.equal(requestCount, 1);
  });
});

// The live fetch tests stub history repair out; it is covered on its own below.
const noDyadRepair = async () => ({ days: {}, outcomes: {} });

const TOPICS = ['military', 'cyber', 'nuclear', 'sanctions', 'intelligence', 'maritime'];

function materializationFiles({
  timestamp = '20260730120000',
  records,
  events,
} = {}) {
  return [
    {
      descriptor: { kind: 'gkg', timestamp },
      ...(records ? { records } : { csv: gkgRow({ timestamp }) }),
    },
    {
      descriptor: { kind: 'export', timestamp },
      ...(events ? { events } : { csv: exportRow({ timestamp }) }),
    },
  ];
}

function publicationData() {
  return {
    _dyads: { updatedAt: 1785413100000, tensionPairs: [{ id: 'usa_iran', score: 60 }], days: { '2026-07-29': {} }, cursor: '20260730120000' },
    fetchedAt: '2026-07-30T12:05:00.000Z',
    _timelines: Object.fromEntries(
      TOPICS.map((topic) => [topic, {
        tone: [{ date: '2026-07-30T11:45:00.000Z', value: -1 }],
        vol: [{ date: '2026-07-30T12:00:00.000Z', value: 2 }],
        toneFetchedAt: '2026-07-30T11:45:00.000Z',
        volFetchedAt: '2026-07-30T12:00:00.000Z',
        fetchedAt: '2026-07-30T12:00:00.000Z',
      }]),
    ),
    _conflict: { events: [{ id: 'c1' }] },
    _unrest: { events: [{ id: 'u1' }] },
    _positive: { events: [{ name: 'p1' }] },
    _reference: { articles: [{ title: 'r1' }] },
    _countryIndex: { byCountry: { PW: [{ title: 'Palau signs maritime pact' }] }, fetchedAt: '2026-07-30T12:05:00.000Z' },
    _state: { cursor: { gkg: '20260730120000', export: '20260730120000' } },
  };
}

describe('seed-gdelt-bulk-materializer fetch integration', () => {
  it('replays an export without double-counting an independently published dyad snapshot', async () => {
    let previousDyads = null;
    const deps = {
      _repairDyadHistory: noDyadRepair,
      _repairCountryEventsHistory: noDyadRepair,
      _now: () => Date.parse('2026-07-30T12:05:00Z'),
      _readSnapshot: async key => key === 'gdelt:bulk:dyad-tension:v1' ? previousDyads : null,
      _fetchFiles: async () => materializationFiles(),
    };
    const first = await fetchMaterializedGdelt(deps);
    previousDyads = first._dyads;
    const replay = await fetchMaterializedGdelt(deps);
    assert.deepEqual(replay._dyads, first._dyads);
    assert.equal(first._dyads.days['2026-07-30'].pairs.usa_russia.intensity, 10);
  });
  it('ranks outlets the dashboard carries first in the published topic list (#12042)', async () => {
    const record = (id, source, title) => ({
      id,
      date: '2026-07-30T12:00:00.000Z',
      url: `http://${source}/${id}`,
      source,
      title,
      image: '',
      tone: -1,
      themes: ['MILITARY'],
      locations: [],
    });
    const result = await fetchMaterializedGdelt({
      _repairDyadHistory: noDyadRepair,
      _repairCountryEventsHistory: noDyadRepair,
      _now: () => Date.parse('2026-07-30T12:05:00Z'),
      _readSnapshot: async () => null,
      _fetchFiles: async () => materializationFiles({
        records: [
          record('a', 'aa.example', 'Troops deploy to the border'),
          record('b', 'carried.example', 'Army reinforces the border'),
        ],
      }),
      _loadCarriedOutletMatcher: () => (source) => source === 'carried.example',
    });
    assert.deepEqual(
      result.topics.find((topic) => topic.id === 'military').articles.map((article) => article.source),
      ['carried.example', 'aa.example'],
    );
  });
  it('keeps a row the gate admitted on a corroborated word through the next run (#12042)', async () => {
    const record = (id, timestamp, title) => ({
      id,
      date: `${timestamp.slice(0, 4)}-${timestamp.slice(4, 6)}-${timestamp.slice(6, 8)}T${timestamp.slice(8, 10)}:${timestamp.slice(10, 12)}:00.000Z`,
      url: `https://example.com/${id}`,
      source: 'example.com',
      title,
      image: '',
      tone: -1,
      themes: ['MILITARY'],
      locations: [],
    });
    const first = await fetchMaterializedGdelt({
      _repairDyadHistory: noDyadRepair,
      _repairCountryEventsHistory: noDyadRepair,
      _now: () => Date.parse('2026-07-30T12:05:00Z'),
      _readSnapshot: async () => null,
      _fetchFiles: async () => materializationFiles({
        records: [record('strike', '20260730120000', 'Israeli strike hits Gaza City')],
      }),
    });
    assert.equal(first._state.topicGate, 'headline-v1');
    const second = await fetchMaterializedGdelt({
      _repairDyadHistory: noDyadRepair,
      _repairCountryEventsHistory: noDyadRepair,
      _now: () => Date.parse('2026-07-30T12:20:00Z'),
      _readSnapshot: async (key) => {
        if (key === GDELT_BULK_STATE_KEY) return first._state;
        if (key === GDELT_INTEL_KEY) return first;
        return null;
      },
      _fetchFiles: async () => materializationFiles({
        timestamp: '20260730121500',
        records: [record('troops', '20260730121500', 'Troops reach the border')],
      }),
    });
    assert.deepEqual(
      second.topics.find((topic) => topic.id === 'military').articles.map((article) => article.url),
      ['https://example.com/troops', 'https://example.com/strike'],
    );
  });
  it('accepts a cohort GDELT published before its nominal timestamp', async () => {
    // GDELT lists 193000 at ~19:18:45; a run starting then crashed every
    // retry with "Invalid dyad cohort timestamp" (seed-gdelt-intel, 2026-10-03).
    const nowMs = Date.parse('2026-07-30T11:48:50Z');
    const result = await fetchMaterializedGdelt({
      _repairDyadHistory: noDyadRepair,
      _repairCountryEventsHistory: noDyadRepair,
      _now: () => nowMs,
      _readSnapshot: async () => null,
      _fetchFiles: async () => materializationFiles(),
    });
    assert.equal(result._dyads.cursor, '20260730120000');
    assert.equal(result._dyads.days['2026-07-30'].cohorts, 1);
    assert.deepEqual(gdeltBulkContentMeta(result, nowMs), { newestItemAt: nowMs, oldestItemAt: nowMs });
  });
  it('advances per-kind cursors and merges the rolling conflict window', async () => {
    const previousState = {
      cursor: { gkg: '20260730114500', export: '20260730114500' },
      recentGkgBatches: [{
        timestamp: '20260730114500',
        records: [{
          id: 'prior-geo',
          date: '2026-07-30T11:45:00.000Z',
          url: 'https://example.com/prior-geo',
          source: 'example.com',
          title: 'Prior military protest',
          image: '',
          tone: -9,
          themes: ['PROTEST', 'MILITARY'],
          locations: [{
            name: 'Cairo, Egypt',
            countryCode: 'EG',
            latitude: 30.0444,
            longitude: 31.2357,
          }],
        }],
      }],
      timelines: {
        military: {
          tone: [{ date: '2026-07-30T11:45:00.000Z', value: -7 }],
          vol: [{ date: '2026-07-30T11:45:00.000Z', value: 9 }],
        },
      },
      reference: { articles: [] },
      conflict: {
        source: 'gdelt-bulk',
        events: [{
          id: 'gdelt-event-prior',
          country: 'Ukraine',
          gdeltAddedAt: Date.parse('2026-07-30T11:45:00Z'),
          occurredAt: Date.parse('2026-07-30T11:45:00Z'),
        }],
        pagination: {
          exportTimestamp: '20260730114500',
          rollingWindowStartedAt: Date.parse('2026-07-30T11:30:00Z'),
        },
      },
    };
    const reads = [];
    const result = await fetchMaterializedGdelt({
      _repairDyadHistory: noDyadRepair,
      _repairCountryEventsHistory: noDyadRepair,
      _now: () => Date.parse('2026-07-30T12:05:00Z'),
      _readSnapshot: async (key) => {
        reads.push(key);
        if (key === GDELT_INTEL_KEY) return null;
        if (key === GDELT_BULK_STATE_KEY) return previousState;
        if (key === GDELT_BULK_COUNTRY_ARTICLES_KEY) return null;
        if (key === 'gdelt:bulk:dyad-tension:v1') return null;
        if (key === 'gdelt:bulk:country-events:v1') return null;
        throw new Error(`unexpected key ${key}`);
      },
      _fetchFiles: async ({ afterTimestamp }) => {
        assert.deepEqual(afterTimestamp, previousState.cursor);
        return [
          {
            descriptor: { kind: 'gkg', timestamp: '20260730120000' },
            csv: gkgRow({}),
          },
          {
            descriptor: { kind: 'export', timestamp: '20260730120000' },
            csv: exportRow({}),
          },
        ];
      },
    });

    assert.deepEqual(reads.sort(), [GDELT_BULK_STATE_KEY, GDELT_INTEL_KEY, GDELT_BULK_COUNTRY_ARTICLES_KEY, 'gdelt:bulk:dyad-tension:v1', 'gdelt:bulk:country-events:v1'].sort());
    assert.deepEqual(result._state.cursor, {
      gkg: '20260730120000',
      export: '20260730120000',
    });
    assert.equal(result._dyads.cursor, '20260730120000');
    assert.equal(result._dyads.days['2026-07-30'].cohorts, 1);
    assert.equal(result._dyads.insufficientPairs.length, 8);
    assert.deepEqual(
      result._state.recentGkgBatches.flatMap((batch) =>
        batch.records.map((record) => record.id)),
      ['prior-geo'],
      'topic-only current records stay out while prior geo evidence remains',
    );
    assert.deepEqual(result._timelines.military.tone, [
      { date: '2026-07-30T11:45:00.000Z', value: -7 },
      { date: '2026-07-30T12:00:00.000Z', value: -2.5 },
    ]);
    assert.deepEqual(
      result._conflict.events.map((event) => event.id).sort(),
      ['gdelt-event-event-1', 'gdelt-event-prior'],
    );
    assert.equal(result.topics.find((topic) => topic.id === 'military').articles.length, 1);
  });

  it('gives a conflict event the headline of its source article when the headline names its country (#12015)', async () => {
    const longTail = ' after talks collapse'.repeat(20);
    const result = await fetchMaterializedGdelt({
      _repairDyadHistory: noDyadRepair,
      _repairCountryEventsHistory: noDyadRepair,
      _now: () => Date.parse('2026-07-30T12:05:00Z'),
      _readSnapshot: async () => null,
      _fetchFiles: async () => [
        {
          descriptor: { kind: 'gkg', timestamp: '20260730120000' },
          csv: [
            gkgRow({}),
            gkgRow({ id: 'gkg-sudan', url: 'https://example.com/named', title: 'Sudanese army shells RSF positions in El Fasher' }),
            gkgRow({ id: 'gkg-ohio', url: 'https://example.com/elsewhere', title: 'Family remembers Springfield father shot outside store' }),
            gkgRow({ id: 'gkg-long', url: 'https://example.com/long', title: `Sudan ceasefire breaks down${longTail}` }),
          ].join('\n'),
        },
        {
          descriptor: { kind: 'export', timestamp: '20260730120000' },
          csv: [
            exportRow({ id: 'named' }),
            exportRow({ id: 'elsewhere' }),
            exportRow({ id: 'long' }),
            exportRow({ id: 'no-article' }),
            exportRow({ id: 'fragment', url: 'https://EXAMPLE.com/named#comments' }),
          ].join('\n'),
        },
      ],
    });

    const titles = Object.fromEntries(result._conflict.events.map((event) => [event.id, event.title]));
    assert.equal(titles['gdelt-event-named'], 'Sudanese army shells RSF positions in El Fasher');
    assert.equal(titles['gdelt-event-elsewhere'], undefined, 'a headline that does not name the country is not attached');
    assert.equal(titles['gdelt-event-no-article'], undefined);
    assert.equal(titles['gdelt-event-fragment'], 'Sudanese army shells RSF positions in El Fasher', 'the export URL is matched in the GKG URL form');
    assert.ok(titles['gdelt-event-long'].startsWith('Sudan ceasefire breaks down after talks collapse'));
    assert.ok(titles['gdelt-event-long'].length <= 200, `headline is capped; got ${titles['gdelt-event-long'].length}`);
  });

  it('reads the previous per-country index from its own key and merges the cohort into it (#7748)', async () => {
    const previousIndex = {
      byCountry: {
        NR: [{ title: 'Nauru budget passes', url: 'https://example.com/nauru-budget', source: 'example.com', date: '20260729T120000Z', tone: 0, primary: true, countryCount: 1 }],
      },
      fetchedAt: '2026-07-30T11:50:00.000Z',
    };
    const gkg = Array.from({ length: 27 }, () => '');
    gkg[0] = 'gkg-palau';
    gkg[1] = '20260730120000';
    gkg[3] = 'islandtimes.example';
    gkg[4] = 'https://islandtimes.example/palau-pact';
    gkg[8] = 'MILITARY,1';
    gkg[9] = '1#Palau#PS##7.5#134.5#1';
    gkg[15] = '1.5,1,2,3';
    gkg[26] = '<PAGE_TITLE>Palau signs maritime pact</PAGE_TITLE>';
    const result = await fetchMaterializedGdelt({
      _repairDyadHistory: noDyadRepair,
      _repairCountryEventsHistory: noDyadRepair,
      _now: () => Date.parse('2026-07-30T12:05:00Z'),
      _readSnapshot: async (key) => (key === GDELT_BULK_COUNTRY_ARTICLES_KEY ? previousIndex : null),
      _fetchFiles: async () => [
        { descriptor: { kind: 'gkg', timestamp: '20260730120000' }, csv: gkg.join('\t') },
        { descriptor: { kind: 'export', timestamp: '20260730120000' }, csv: exportRow({}) },
      ],
    });
    assert.deepEqual(Object.keys(result._countryIndex.byCountry).sort(), ['NR', 'PW']);
    assert.equal(result._countryIndex.byCountry.PW[0].url, 'https://islandtimes.example/palau-pact');
    assert.equal(result._countryIndex.byCountry.NR[0].url, 'https://example.com/nauru-budget');
    assert.equal(result._countryIndex.fetchedAt, '2026-07-30T12:05:00.000Z');
    assert.equal(result._state.countryIndex, undefined, 'the index never rides in the state key');
    assert.equal(RUN_SEED_OPTS.publishTransform(result).countryIndex, undefined, 'the canonical intel key keeps its shape');
  });

  it('reads its multi-MB snapshots with a timeout sized for the body, not the 5s default', async () => {
    const originalFetch = globalThis.fetch;
    const originalTimeout = AbortSignal.timeout;
    const reads = [];
    globalThis.fetch = async (url, options) => {
      reads.push({ key: decodeURIComponent(String(url).split('/get/')[1]), timeoutMs: options.signal.timeoutMs });
      return { ok: true, status: 200, json: async () => ({ result: null }) };
    };
    AbortSignal.timeout = (ms) => Object.assign(originalTimeout.call(AbortSignal, ms), { timeoutMs: ms });
    try {
      await assert.rejects(
        fetchMaterializedGdelt({
      _repairDyadHistory: noDyadRepair,
      _repairCountryEventsHistory: noDyadRepair,
          _now: () => Date.parse('2026-07-30T12:05:00Z'),
          _fetchFiles: async () => { throw new Error('stop after the snapshot reads'); },
        }),
        /stop after the snapshot reads/,
      );
    } finally {
      globalThis.fetch = originalFetch;
      AbortSignal.timeout = originalTimeout;
    }
    // The state key is ~3.9MB; a 5s ceiling on its body read timed out the
    // first attempt of every Railway run and crashed 1 in 8 (2026-09-23).
    assert.deepEqual(
      reads.map(({ key }) => key).sort(),
      [GDELT_BULK_COUNTRY_ARTICLES_KEY, GDELT_BULK_STATE_KEY, GDELT_INTEL_KEY, 'gdelt:bulk:dyad-tension:v1', 'gdelt:bulk:country-events:v1'].sort(),
    );
    for (const { key, timeoutMs } of reads) {
      assert.ok(timeoutMs >= 30_000, `${key} read with ${timeoutMs}ms`);
    }
  });

  it('fails closed unless both feeds are current and GKG has usable records', async () => {
    const baseDeps = {
      _now: () => Date.parse('2026-07-30T12:05:00Z'),
      _readSnapshot: async () => null,
    };
    await assert.rejects(
      fetchMaterializedGdelt({
      _repairDyadHistory: noDyadRepair,
      _repairCountryEventsHistory: noDyadRepair,
        ...baseDeps,
        _fetchFiles: async () => materializationFiles().filter(
          ({ descriptor }) => descriptor.kind === 'gkg',
        ),
      }),
      /no current export snapshot/i,
    );
    await assert.rejects(
      fetchMaterializedGdelt({
      _repairDyadHistory: noDyadRepair,
      _repairCountryEventsHistory: noDyadRepair,
        ...baseDeps,
        _fetchFiles: async () => materializationFiles().filter(
          ({ descriptor }) => descriptor.kind === 'export',
        ),
      }),
      /no current GKG snapshot/i,
    );
    await assert.rejects(
      fetchMaterializedGdelt({
      _repairDyadHistory: noDyadRepair,
      _repairCountryEventsHistory: noDyadRepair,
        ...baseDeps,
        _fetchFiles: async () => materializationFiles({ records: [] }),
      }),
      /no usable GKG records/i,
    );
    await assert.rejects(
      fetchMaterializedGdelt({
      _repairDyadHistory: noDyadRepair,
      _repairCountryEventsHistory: noDyadRepair,
        ...baseDeps,
        _fetchFiles: async () => [
          materializationFiles()[0],
          {
            descriptor: { kind: 'export', timestamp: '20260730094500' },
            csv: exportRow({ timestamp: '20260730094500' }),
          },
        ],
      }),
      /export snapshot.*freshness window/i,
    );
    await assert.rejects(
      fetchMaterializedGdelt({
      _repairDyadHistory: noDyadRepair,
      _repairCountryEventsHistory: noDyadRepair,
        ...baseDeps,
        _fetchFiles: async () => [
          {
            descriptor: { kind: 'gkg', timestamp: '20260730094500' },
            csv: gkgRow({ timestamp: '20260730094500' }),
          },
          materializationFiles()[1],
        ],
      }),
      /GKG snapshot.*freshness window/i,
    );
  });

  it('fails closed when fresh GKG records do not match any materialized topic', async () => {
    const cachedArticle = {
      title: 'Cached military report',
      url: 'https://example.com/cached-military',
      source: 'example.com',
      date: '2026-07-30T11:45:00.000Z',
      image: '',
      language: 'English',
      tone: -2,
    };

    await assert.rejects(
      fetchMaterializedGdelt({
      _repairDyadHistory: noDyadRepair,
      _repairCountryEventsHistory: noDyadRepair,
        _now: () => Date.parse('2026-07-30T12:05:00Z'),
        _readSnapshot: async (key) => {
          if (key === GDELT_INTEL_KEY) {
            return {
              topics: [{
                id: 'military',
                fetchedAt: cachedArticle.date,
                articles: [cachedArticle],
              }],
            };
          }
          return null;
        },
        _fetchFiles: async () => materializationFiles({
          records: [{
            id: 'fresh-non-topic',
            date: '2026-07-30T12:00:00.000Z',
            url: 'https://example.com/local-protest',
            source: 'example.com',
            title: 'Local demonstration continues',
            image: '',
            tone: -1,
            themes: ['PROTEST'],
            locations: [],
          }],
        }),
      }),
      /no fresh GDELT topic matches/i,
    );
  });

  it('imports all legacy timelines only when materializer state is absent', async () => {
    const reads = [];
    const legacyTonePoint = { date: '2026-07-28T10:00:00.000Z', value: -3 };
    const legacyVolumePoint = { date: '2026-07-30T11:45:00.000Z', value: 7 };
    const result = await fetchMaterializedGdelt({
      _repairDyadHistory: noDyadRepair,
      _repairCountryEventsHistory: noDyadRepair,
      _now: () => Date.parse('2026-07-30T12:05:00Z'),
      _readSnapshot: async (key) => {
        reads.push(key);
        if (key === GDELT_INTEL_KEY || key === GDELT_BULK_STATE_KEY) return null;
        const tone = key.startsWith('gdelt:intel:tone:');
        return {
          data: [tone ? legacyTonePoint : legacyVolumePoint],
          fetchedAt: tone ? legacyTonePoint.date : legacyVolumePoint.date,
        };
      },
      _fetchFiles: async () => materializationFiles(),
    });

    const legacyKeys = TOPICS.flatMap((topic) => [
      `gdelt:intel:tone:${topic}`,
      `gdelt:intel:vol:${topic}`,
    ]);
    assert.deepEqual(
      reads.filter((key) => key.startsWith('gdelt:intel:tone:')
        || key.startsWith('gdelt:intel:vol:')).sort(),
      legacyKeys.sort(),
    );
    for (const topic of TOPICS) {
      assert.ok(
        result._timelines[topic].tone.some(({ date }) => date === legacyTonePoint.date),
        `missing legacy tone history for ${topic}`,
      );
      assert.ok(
        result._timelines[topic].vol.some(({ date }) => date === legacyVolumePoint.date),
        `missing legacy volume history for ${topic}`,
      );
    }
    assert.equal(result._timelines.cyber.toneFetchedAt, legacyTonePoint.date);
    assert.equal(result._timelines.cyber.volFetchedAt, legacyVolumePoint.date);
    assert.equal(
      result._timelines.cyber.fetchedAt,
      legacyVolumePoint.date,
      'compatibility freshness is allowed to reflect the newest series only',
    );
  });

  it('resets and persists continuous coverage after a capped-descriptor gap', async () => {
    const previousState = {
      cursor: { gkg: '20260730100000', export: '20260730100000' },
      conflict: {
        source: 'gdelt-bulk',
        events: [{
          id: 'gdelt-event-prior',
          country: 'Ukraine',
          gdeltAddedAt: Date.parse('2026-07-30T10:00:00Z'),
          occurredAt: Date.parse('2026-07-30T10:00:00Z'),
        }],
        pagination: {
          exportTimestamp: '20260730100000',
          rollingWindowStartedAt: Date.parse('2026-07-29T11:00:00Z'),
          rollingWindowComplete: true,
        },
      },
    };
    const first = await fetchMaterializedGdelt({
      _repairDyadHistory: noDyadRepair,
      _repairCountryEventsHistory: noDyadRepair,
      _now: () => Date.parse('2026-07-30T11:05:00Z'),
      _readSnapshot: async (key) => key === GDELT_BULK_STATE_KEY ? previousState : null,
      _fetchFiles: async () => materializationFiles({ timestamp: '20260730110000' }),
    });

    assert.equal(first._conflict.pagination.rollingWindowComplete, false);
    assert.equal(
      first._conflict.pagination.rollingWindowStartedAt,
      Date.parse('2026-07-30T11:00:00Z'),
    );
    assert.deepEqual(first._state.coverage.export.lastGap, {
      previousCursor: '20260730100000',
      resumedAt: '20260730110000',
      gapMs: 60 * 60 * 1000,
      detectedAt: Date.parse('2026-07-30T11:05:00Z'),
    });
    assert.equal(first._state.coverage.export.continuousSince, '20260730110000');
    assert.equal(first._state.coverage.gkg.continuousSince, '20260730110000');
    assert.equal(first._state.coverage.gkg.lastGap.gapMs, 60 * 60 * 1000);

    const second = await fetchMaterializedGdelt({
      _repairDyadHistory: noDyadRepair,
      _repairCountryEventsHistory: noDyadRepair,
      _now: () => Date.parse('2026-07-30T11:20:00Z'),
      _readSnapshot: async (key) => key === GDELT_BULK_STATE_KEY ? first._state : null,
      _fetchFiles: async () => materializationFiles({ timestamp: '20260730111500' }),
    });
    assert.equal(second._conflict.pagination.rollingWindowComplete, false);
    assert.equal(second._state.coverage.export.continuousSince, '20260730110000');
    assert.deepEqual(second._state.coverage.export.lastGap, first._state.coverage.export.lastGap);
  });

  it('compacts geo records before aggregation and state persistence', async () => {
    const location = (name, latitude, longitude) => ({
      name,
      countryCode: 'EG',
      latitude,
      longitude,
    });
    const records = [
      ...Array.from({ length: 5 }, (_, index) => ({
        id: `excluded-oldest-${index}`,
        date: '2026-07-30T12:00:00.000Z',
        url: `https://example.com/excluded-oldest-${index}`,
        source: 'example.com',
        title: 'Protest excluded',
        image: '',
        tone: -10,
        themes: ['PROTEST', 'MILITARY'],
        locations: [location('Cairo, Egypt', 30.0444, 31.2357)],
      })),
      ...Array.from({ length: 5_000 }, (_, index) => ({
        id: `kept-${index}`,
        date: '2026-07-30T12:00:00.000Z',
        url: `https://example.com/kept-${index}`,
        source: 'example.com',
        title: 'Protest kept',
        image: '',
        tone: -2,
        themes: ['PROTEST', 'MILITARY'],
        locations: [location('Alexandria, Egypt', 31.2001, 29.9187)],
      })),
    ];
    const result = await fetchMaterializedGdelt({
      _repairDyadHistory: noDyadRepair,
      _repairCountryEventsHistory: noDyadRepair,
      _now: () => Date.parse('2026-07-30T12:05:00Z'),
      _readSnapshot: async () => ({ cursor: {} }),
      _fetchFiles: async () => materializationFiles({ records }),
    });

    assert.equal(
      result._state.recentGkgBatches.flatMap(({ records: batchRecords }) => batchRecords).length,
      5_000,
    );
    assert.equal(result._unrest.events.length, 1);
    assert.equal(result._unrest.events[0].city, 'Alexandria');
    assert.equal(result._unrest.events[0].tone, -2);
  });

  it('publishes only the established intel shape to the canonical key', () => {
    const raw = {
      topics: [{ id: 'military', articles: [], fetchedAt: 'x' }],
      fetchedAt: 'x',
      _state: { cursor: {} },
      _conflict: { events: [] },
    };
    assert.deepEqual(RUN_SEED_OPTS.publishTransform(raw), {
      topics: raw.topics,
      fetchedAt: 'x',
    });
  });
});

describe('seed-gdelt-bulk-materializer publication cohort', () => {
  it('writes every derived key and advances state last', async () => {
    const writes = [];
    const data = publicationData();

    const outcome = await afterPublish(data, undefined, {
      _writeExtraKey: async (...args) => {
        writes.push({ type: 'data', key: args[0], value: args[1], args });
      },
      _writeExtraKeyWithMeta: async (...args) => {
        writes.push({ type: 'meta', key: args[0], args });
      },
    });

    assert.deepEqual(outcome, {
      completionState: 'OK',
      freshnessMetaPatch: {
        sourceState: 'ok',
        errorCode: null,
        lastSourceFailureCode: null,
        consecutiveSourceFailures: 0,
      },
    });
    assert.equal(writes.filter(({ key }) => key.startsWith('gdelt:intel:')).length, 12);
    for (const key of [
      GDELT_BULK_CONFLICT_KEY,
      GDELT_BULK_UNREST_KEY,
      GDELT_BULK_ARTICLES_KEY,
      GDELT_BULK_COUNTRY_ARTICLES_KEY,
      POSITIVE_EVENTS_RPC_KEY,
      POSITIVE_EVENTS_BOOTSTRAP_KEY,
      GDELT_BULK_STATE_KEY,
    ]) {
      assert.ok(writes.some((write) => write.key === key), `missing write for ${key}`);
    }
    assert.deepEqual(writes.at(-1).args, [
      GDELT_BULK_STATE_KEY, data._state, 14 * 86_400, undefined, { compressPayload: true },
    ]);
    const dyadWrite = writes.find(({ key }) => key === 'gdelt:bulk:dyad-tension:v1');
    assert.equal(dyadWrite.type, 'meta');
    assert.equal(dyadWrite.args[2], 92 * 86_400);
    assert.equal(dyadWrite.args[4], 'seed-meta:gdelt:bulk:dyad-tension');
    assert.deepEqual(dyadWrite.args[1], data._dyads);
    const scores = writes.find(({ key }) => key === 'gdelt:bulk:dyad-scores:v1');
    assert.equal(scores.type, 'meta');
    assert.deepEqual(scores.args[1], { updatedAt: data._dyads.updatedAt, tensionPairs: data._dyads.tensionPairs });
    assert.equal(scores.args[2], 45 * 60);
    assert.equal(scores.args[3], 1);
    const countryIndexWrite = writes.find(({ key }) => key === GDELT_BULK_COUNTRY_ARTICLES_KEY);
    assert.equal(countryIndexWrite.type, 'meta', 'the per-country index publishes with its own seed-meta record (#7748)');
    assert.deepEqual(countryIndexWrite.args[1], data._countryIndex);
    assert.equal(countryIndexWrite.args[2], 2 * 86_400);
    assert.equal(countryIndexWrite.args[3], 1, 'recordCount is the row total across countries');
    assert.equal(countryIndexWrite.args[4], COUNTRY_ARTICLES_META_KEY);
    assert.equal(
      writes.find(({ key }) => key === POSITIVE_EVENTS_RPC_KEY).type,
      'meta',
    );
    assert.equal(
      writes.find(({ key }) => key === 'gdelt:intel:tone:military').value.fetchedAt,
      data._timelines.military.toneFetchedAt,
    );
    assert.equal(
      writes.find(({ key }) => key === 'gdelt:intel:vol:military').value.fetchedAt,
      data._timelines.military.volFetchedAt,
    );
  });

  it('resumes the next tick identically from compressed state and legacy JSON', async (t) => {
    let stored;
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      if (options.method === 'POST') {
        const [, key, value] = JSON.parse(options.body);
        if (key === GDELT_BULK_STATE_KEY) stored = value;
        return Response.json({ result: 'OK' });
      }
      return Response.json({ result: url.endsWith('/get/' + encodeURIComponent(GDELT_BULK_STATE_KEY)) ? stored : null });
    });
    const repairs = { _repairDyadHistory: noDyadRepair, _repairCountryEventsHistory: noDyadRepair };
    const first = await fetchMaterializedGdelt({
      ...repairs,
      _now: () => Date.parse('2026-07-30T12:05:00Z'),
      _readSnapshot: async () => null,
      _fetchFiles: async () => materializationFiles(),
    });
    assert.equal((await afterPublish(first)).completionState, 'OK');
    assert.match(stored, /^gz64:/);
    const nextTick = () => fetchMaterializedGdelt({
      ...repairs,
      _now: () => Date.parse('2026-07-30T12:20:00Z'),
      _fetchFiles: async ({ afterTimestamp }) => {
        assert.deepEqual(afterTimestamp, first._state.cursor);
        return materializationFiles({ timestamp: '20260730121500' });
      },
    });
    const resumed = await nextTick();
    stored = JSON.stringify(first._state);
    assert.deepEqual(resumed._state, (await nextTick())._state);
    assert.equal(resumed._state.coverage.export.continuousSince, '20260730120000');
  });

  it('rejects corrupt compressed state before downloading any files', async (t) => {
    t.mock.method(globalThis, 'fetch', async (url) => Response.json({
      result: url.endsWith('/get/' + encodeURIComponent(GDELT_BULK_STATE_KEY)) ? 'gz64:YmFk' : null,
    }));
    const download = t.mock.fn();
    await assert.rejects(fetchMaterializedGdelt({ _fetchFiles: download }), /malformed stored JSON/);
    assert.equal(download.mock.callCount(), 0);
  });

  it('activates the country-index probe only after its own publish lands (#7748)', async () => {
    const data = publicationData();
    let marked = 0;
    await afterPublish(data, undefined, {
      _writeExtraKey: async () => undefined,
      _writeExtraKeyWithMeta: async () => true,
      _writeActivationMarker: async () => { marked += 1; },
    });
    assert.equal(marked, 1, 'a successful index publish writes the durable marker once');

    marked = 0;
    const outcome = await afterPublish(data, undefined, {
      _writeExtraKey: async () => undefined,
      _writeExtraKeyWithMeta: async (key) => (key === GDELT_BULK_COUNTRY_ARTICLES_KEY ? false : true),
      _readExistingSeedMeta: async () => null,
      _writeActivationMarker: async () => { marked += 1; },
    });
    assert.equal(marked, 0, 'a rejected index metadata write must not activate the probe');
    assert.equal(outcome.completionState, 'DEGRADED');

    marked = 0;
    await afterPublish(data, undefined, {
      _writeExtraKey: async (key) => { if (key === GDELT_BULK_UNREST_KEY) throw new Error('unrest down'); },
      _writeExtraKeyWithMeta: async () => true,
      _readExistingSeedMeta: async () => null,
      _writeActivationMarker: async () => { marked += 1; },
    });
    assert.equal(marked, 1, 'a failed sibling write does not hold the index probe pending');
  });

  it('preserves every derived key with its configured freshness TTL', () => {
    const expected = [
      ...TOPICS.flatMap((topic) => [
        { key: `gdelt:intel:tone:${topic}`, ttlSeconds: 7 * 86_400 },
        { key: `gdelt:intel:vol:${topic}`, ttlSeconds: 7 * 86_400 },
      ]),
      { key: GDELT_BULK_CONFLICT_KEY, ttlSeconds: 6 * 60 * 60 },
      { key: GDELT_BULK_UNREST_KEY, ttlSeconds: 4.5 * 60 * 60 },
      { key: GDELT_BULK_ARTICLES_KEY, ttlSeconds: 2 * 86_400 },
      { key: GDELT_BULK_COUNTRY_ARTICLES_KEY, ttlSeconds: 2 * 86_400 },
      { key: COUNTRY_ARTICLES_META_KEY, ttlSeconds: 7 * 86_400 },
      { key: POSITIVE_EVENTS_RPC_KEY, ttlSeconds: 3 * 60 * 60 },
      { key: POSITIVE_EVENTS_BOOTSTRAP_KEY, ttlSeconds: 3 * 60 * 60 },
      { key: 'seed-meta:positive-events:geo', ttlSeconds: 7 * 86_400 },
      { key: GDELT_BULK_STATE_KEY, ttlSeconds: 14 * 86_400 },
    ];
    assert.deepEqual(RUN_SEED_OPTS.preserveKeyTtls, expected);
  });

  it('holds the replay cursor if the compact scores fail to publish', async () => {
    const writes = [];
    const result = await afterPublish(publicationData(), undefined, {
      _writeExtraKey: async key => { writes.push(key); },
      _writeExtraKeyWithMeta: async key => key !== 'gdelt:bulk:dyad-scores:v1',
      _readExistingSeedMeta: async () => null,
    });
    assert.equal(result.completionState, 'DEGRADED');
    assert.ok(!writes.includes(GDELT_BULK_STATE_KEY));
  });

  it('settles all output writes and rejects false metadata writes before state', async () => {
    const data = publicationData();
    let releaseSlowWrite;
    let slowWriteSettled = false;
    let stateWritten = false;
    const slowWrite = new Promise((resolve) => {
      releaseSlowWrite = () => {
        slowWriteSettled = true;
        resolve();
      };
    });
    const publish = afterPublish(data, undefined, {
      _writeExtraKey: async (key) => {
        if (key === 'gdelt:intel:tone:military') return slowWrite;
        if (key === GDELT_BULK_STATE_KEY) stateWritten = true;
        return undefined;
      },
      _writeExtraKeyWithMeta: async () => false,
      _readExistingSeedMeta: async () => null,
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stateWritten, false);
    assert.equal(slowWriteSettled, false);
    releaseSlowWrite();
    // DEGRADE, not reject: the canonical key is already published by the time
    // afterPublish runs, so throwing would FATAL an otherwise-successful run
    // (#5478 / #5863 review). The cursor stays unwritten so the cohort replays.
    const outcome = await publish;
    assert.equal(outcome.completionState, 'DEGRADED');
    assert.equal(outcome.freshnessMetaPatch.sourceState, 'degraded');
    assert.equal(outcome.freshnessMetaPatch.errorCode, 'GDELT_BULK_OUTPUTS_INCOMPLETE');
    assert.equal(outcome.freshnessMetaPatch.consecutiveSourceFailures, 1);
    assert.equal(outcome.freshnessMetaPatch.errorReason, 'gdelt_bulk_outputs_incomplete');
    assert.equal(slowWriteSettled, true);
    assert.equal(stateWritten, false);
  });

  it('settles sibling outputs after a rejection and does not write state', async () => {
    const data = publicationData();
    let releaseSlowWrite;
    let stateWritten = false;
    const slowWrite = new Promise((resolve) => {
      releaseSlowWrite = resolve;
    });
    const publish = afterPublish(data, undefined, {
      _writeExtraKey: async (key) => {
        if (key === 'gdelt:intel:tone:military') {
          throw new Error('timeline failed');
        }
        if (key === 'gdelt:intel:vol:military') return slowWrite;
        if (key === GDELT_BULK_STATE_KEY) stateWritten = true;
        return undefined;
      },
      _writeExtraKeyWithMeta: async () => true,
      _readExistingSeedMeta: async () => null,
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stateWritten, false);
    releaseSlowWrite();
    const outcome = await publish;
    assert.equal(outcome.completionState, 'DEGRADED', 'a failed sibling output degrades, never FATALs');
    assert.equal(outcome.freshnessMetaPatch.errorReason, 'gdelt_bulk_outputs_incomplete');
    assert.equal(stateWritten, false, 'the cursor is held so the cohort replays next tick');
  });

  it('degrades instead of crashing when only the cursor write fails', async () => {
    const data = publicationData();
    const outcome = await afterPublish(data, undefined, {
      _writeExtraKey: async (key) => {
        if (key === GDELT_BULK_STATE_KEY) throw new Error('cursor write failed');
        return undefined;
      },
      _writeExtraKeyWithMeta: async () => true,
      _readExistingSeedMeta: async () => ({
        lastSourceFailureCode: 'GDELT_BULK_OUTPUTS_INCOMPLETE',
        consecutiveSourceFailures: 1,
      }),
    });
    assert.equal(outcome.completionState, 'DEGRADED');
    assert.equal(outcome.freshnessMetaPatch.sourceState, 'degraded');
    assert.equal(outcome.freshnessMetaPatch.errorCode, 'GDELT_BULK_CURSOR_WRITE_FAILED');
    assert.equal(outcome.freshnessMetaPatch.consecutiveSourceFailures, 2);
    assert.equal(outcome.freshnessMetaPatch.errorReason, 'gdelt_bulk_cursor_write_failed');

    const failedHistory = await afterPublish(data, undefined, {
      _writeExtraKey: async (key) => {
        if (key === GDELT_BULK_STATE_KEY) throw new Error('cursor write failed');
        return undefined;
      },
      _writeExtraKeyWithMeta: async () => true,
      _readExistingSeedMeta: async () => { throw new Error('redis read failed'); },
    });
    assert.equal(failedHistory.freshnessMetaPatch.consecutiveSourceFailures, null);

    // Preserves an unknown streak (null) across subsequent degraded ticks until a clean publish.
    const afterUnknown = await afterPublish(data, undefined, {
      _writeExtraKey: async (key) => {
        if (key === GDELT_BULK_STATE_KEY) throw new Error('cursor write failed');
        return undefined;
      },
      _writeExtraKeyWithMeta: async () => true,
      _readExistingSeedMeta: async () => ({
        lastSourceFailureCode: 'GDELT_BULK_CURSOR_WRITE_FAILED',
        consecutiveSourceFailures: null,
      }),
    });
    assert.equal(afterUnknown.freshnessMetaPatch.consecutiveSourceFailures, null);

    // Exercises the production strict reader against an HTTP 500 from Redis (no stubbed throw).
    const priorFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response('down', { status: 500 });
    try {
      const prodReadFailure = await afterPublish(data, undefined, {
        _writeExtraKey: async (key) => {
          if (key === GDELT_BULK_STATE_KEY) throw new Error('cursor write failed');
          return undefined;
        },
        _writeExtraKeyWithMeta: async () => true,
      });
      assert.equal(prodReadFailure.freshnessMetaPatch.consecutiveSourceFailures, null);
    } finally {
      globalThis.fetch = priorFetch;
    }
  });
});

// #5864: three constants must stay in lockstep or the zero-headroom class
// returns — the cron cadence, the seeder's own staleness budget, and the two
// alerting surfaces that read the same seed-meta key.
describe('gdelt materializer freshness constants stay in lockstep (#5864)', () => {
  const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

  it('cron cadence, RUN_SEED_OPTS.maxStaleMin, health and seed-health agree', () => {
    const registry = JSON.parse(read('../scripts/railway-services.json'));
    const entry = registry.find((service) => service.service === 'seed-gdelt-intel');
    assert.ok(entry, 'the materializer service entry must exist');
    assert.match(entry.cronSchedule, /^\*\/15 /, 'the materializer runs every 15 minutes');
    assert.equal(
      entry.entry,
      'scripts/seed-gdelt-bulk-materializer.mjs',
      'the service must run the materializer, not the retired DOC seeder',
    );

    const cronMin = 15;
    const maxStaleMin = RUN_SEED_OPTS.maxStaleMin;
    assert.ok(
      maxStaleMin >= cronMin * 2,
      `maxStaleMin ${maxStaleMin} must allow at least one missed tick (2x ${cronMin}min)`,
    );

    const healthSrc = read('../api/health.js');
    const healthEntry = healthSrc.match(
      /gdeltIntel:\s*\{\s*key:\s*'seed-meta:intelligence:gdelt-intel',\s*maxStaleMin:\s*(\d+)/,
    );
    assert.ok(healthEntry, 'api/health.js must gate gdeltIntel on the seed-meta key');
    assert.equal(
      Number(healthEntry[1]),
      maxStaleMin,
      'api/health.js and RUN_SEED_OPTS must use the same staleness budget',
    );

    const seedHealthSrc = read('../api/seed-health.js');
    const seedHealthEntry = seedHealthSrc.match(
      /'intelligence:gdelt-intel':\s*\{[^}]*intervalMin:\s*(\d+)/,
    );
    assert.ok(seedHealthEntry, 'api/seed-health.js must track the materializer');
    const intervalMin = Number(seedHealthEntry[1]);
    assert.ok(
      intervalMin * 2 >= maxStaleMin && intervalMin * 2 <= maxStaleMin + cronMin,
      `seed-health intervalMin ${intervalMin} (alerts at ${intervalMin * 2}min) must track`
      + ` the ${maxStaleMin}min health budget, not the retired 4h cron`,
    );
  });

  it('dates active materializer content from both required bulk source clocks', () => {
    const nowMs = Date.parse('2026-07-30T12:05:00Z');
    const meta = gdeltBulkContentMeta({
      _state: {
        cursor: {
          gkg: '20260730120000',
          export: '20260730114500',
        },
      },
    }, nowMs);
    const olderRequiredSource = Date.parse('2026-07-30T11:45:00Z');
    assert.deepEqual(meta, {
      newestItemAt: olderRequiredSource,
      oldestItemAt: olderRequiredSource,
    });
    assert.equal(RUN_SEED_OPTS.contentMeta, gdeltBulkContentMeta);
    assert.equal(RUN_SEED_OPTS.maxContentAgeMin, GDELT_BULK_MAX_CONTENT_AGE_MIN);
    assert.equal(GDELT_BULK_MAX_CONTENT_AGE_MIN, 180);
  });

  it('fails content age closed for a missing, malformed, or future source clock', () => {
    const nowMs = Date.parse('2026-07-30T12:05:00Z');
    assert.equal(gdeltBulkContentMeta({ _state: { cursor: { gkg: '20260730120000' } } }, nowMs), null);
    assert.equal(gdeltBulkContentMeta({ _state: { cursor: { gkg: 'bad', export: '20260730120000' } } }, nowMs), null);
    assert.equal(gdeltBulkContentMeta({
      _state: { cursor: { gkg: '20260730120000junk', export: '20260730120000' } },
    }, nowMs), null);
    assert.equal(gdeltBulkContentMeta({
      _state: { cursor: { gkg: 20260730120000, export: '20260730120000' } },
    }, nowMs), null);
    assert.equal(gdeltBulkContentMeta({
      _state: { cursor: { gkg: '20260730122500', export: '20260730122500' } },
    }, nowMs), null);
  });

  it('turns a frozen active GDELT cohort into STALE_CONTENT after the budget', () => {
    const sourceClock = '20260730120000';
    const contentMeta = gdeltBulkContentMeta({
      _state: { cursor: { gkg: sourceClock, export: sourceClock } },
    }, Date.parse('2026-07-30T15:01:00Z'));
    const classifyAt = (now) => classifyKey('gdeltIntel', GDELT_INTEL_KEY, {}, {
      keyStrens: new Map([[GDELT_INTEL_KEY, 1024]]),
      keyErrors: new Map(),
      keyMetaValues: new Map([['seed-meta:intelligence:gdelt-intel', JSON.stringify({
        fetchedAt: now - 60_000,
        recordCount: 6,
        newestItemAt: contentMeta.newestItemAt,
        oldestItemAt: contentMeta.oldestItemAt,
        maxContentAgeMin: GDELT_BULK_MAX_CONTENT_AGE_MIN,
      })]]),
      keyMetaErrors: new Map(),
      now,
    });

    // 90 min of a 180 min budget: fresh, below the 80% pre-warning threshold.
    assert.equal(classifyAt(Date.parse('2026-07-30T13:30:00Z')).status, 'OK');
    // Exactly at the 180 min budget (stale is strict >): the pre-warning owns
    // the boundary instant, not OK.
    assert.equal(classifyAt(Date.parse('2026-07-30T15:00:00Z')).status, 'CONTENT_AGE_PREWARNING');
    assert.equal(classifyAt(Date.parse('2026-07-30T15:01:00Z')).status, 'STALE_CONTENT');
  });

  it('registers the per-country index as a standalone health dataset at the materializer budget (#7748)', () => {
    // No dashboard consumer reads the index, so it is a STANDALONE health key
    // (AGENTS.md) with its own seed-meta record; the gate must track the same
    // 15-minute tick as gdeltIntel, and the 2-day data TTL must outlive it.
    const healthSrc = read('../api/health.js');
    assert.match(healthSrc, /gdeltCountryArticles:\s*'gdelt:bulk:country-articles:v1'/, 'STANDALONE_KEYS must carry the index');
    const gate = healthSrc.match(/gdeltCountryArticles:\s*\{\s*key:\s*'seed-meta:gdelt:bulk:country-articles',\s*maxStaleMin:\s*(\d+)/);
    assert.ok(gate, 'api/health.js must gate the index on its seed-meta key');
    assert.equal(Number(gate[1]), RUN_SEED_OPTS.maxStaleMin);
    // Deploy-order softening: pending until the marker the seeder writes
    // exists, strict afterwards — the same one-way marker the health check
    // lists, so the seeder and the probe cannot name different keys.
    assert.equal(COUNTRY_ARTICLES_ACTIVATION_KEY, 'seed-activated:gdelt:bulk:country-articles');
    assert.match(healthSrc, /gdeltCountryArticles:\s*\{[^}]*activationKey:\s*'seed-activated:gdelt:bulk:country-articles'[^}]*cutover:\s*\{\s*mode:\s*'activation-marker'/);
    assert.match(healthSrc, /gdeltCountryArticles:\s*SEED_META\.gdeltCountryArticles\.activationKey/, 'ACTIVATION_MARKERS must list the probe');
    const seedHealth = read('../api/seed-health.js').match(/'gdelt:bulk:country-articles':\s*\{ key: 'seed-meta:gdelt:bulk:country-articles',\s*intervalMin:\s*(\d+)/);
    assert.ok(seedHealth, 'api/seed-health.js must track the index');
    const intervalMin = Number(seedHealth[1]);
    assert.ok(intervalMin * 2 >= RUN_SEED_OPTS.maxStaleMin && intervalMin * 2 <= RUN_SEED_OPTS.maxStaleMin + 15);
    const ttlByKey = new Map(RUN_SEED_OPTS.preserveKeyTtls.map(({ key, ttlSeconds }) => [key, ttlSeconds]));
    assert.ok(ttlByKey.get(GDELT_BULK_COUNTRY_ARTICLES_KEY) > Number(gate[1]) * 60, 'the index TTL must outlive its health gate');
    assert.ok(ttlByKey.get(COUNTRY_ARTICLES_META_KEY) >= ttlByKey.get(GDELT_BULK_COUNTRY_ARTICLES_KEY), 'the seed-meta record must not expire before the data');
    assert.equal(COUNTRY_ARTICLES_META_KEY, 'seed-meta:gdelt:bulk:country-articles');
    assert.equal(countryIndexRecordCount({ byCountry: { PW: [{}, {}], NR: [{}] } }), 3);
    assert.equal(countryIndexRecordCount({ byCountry: { PW: 'malformed' } }), 0);
    assert.equal(countryIndexRecordCount(null), 0);
  });

  it('every published product outlives the staleness budget that gates it', () => {
    // A TTL at or under its gate expires the payload before the staleness warn
    // can fire, paging EMPTY/crit for a merely-late tick (#5309 / #5864).
    const ttlByKey = new Map(
      RUN_SEED_OPTS.preserveKeyTtls.map(({ key, ttlSeconds }) => [key, ttlSeconds]),
    );
    const positiveTtl = ttlByKey.get(POSITIVE_EVENTS_BOOTSTRAP_KEY);
    assert.ok(positiveTtl, 'the bootstrap key must carry a preserved TTL');
    const healthSrc = read('../api/health.js');
    const gate = healthSrc.match(/positiveGeoEvents:\s*\{[^}]*maxStaleMin:\s*(\d+)/);
    assert.ok(gate, 'api/health.js must gate positiveGeoEvents');
    assert.ok(
      positiveTtl > Number(gate[1]) * 60,
      `positive-events TTL ${positiveTtl}s must outlive its ${gate[1]}min health gate`,
    );
  });
});

describe('dyad health activation', () => {
  for (const succeeds of [false, true]) {
    it(`activates only when its data and metadata publish succeeds (${succeeds})`, async () => {
      let activated = false;
      const outcome = await afterPublish(publicationData(), undefined, {
        _writeExtraKey: async () => {},
        _writeExtraKeyWithMeta: async key => key === 'gdelt:bulk:dyad-tension:v1' ? succeeds : true,
        _writeActivationMarker: async () => {},
        _writeDyadActivationMarker: async () => { activated = true; },
      });
      assert.equal(activated, succeeds);
      assert.equal(outcome.completionState, succeeds ? 'OK' : 'DEGRADED');
    });
  }
});

describe('dyad history repair', async () => {
  const { repairCountryEventsHistory, repairDyadHistory } = await import('../scripts/seed-gdelt-bulk-materializer.mjs');
  const { dyadDayExportTimestamps } = await import('../scripts/_gdelt-dyad-tension.mjs');
  const { default: tensionPairs } = await import('../scripts/shared/gdelt-tension-pairs.json', { with: { type: 'json' } });
  const repairNow = Date.parse('2026-09-28T17:30:00Z');
  // A complete day holds all 96 cohorts, a bucket for every configured pair, and
  // (read only inside the hourly window) 24 complete hours.
  const completeDay = () => ({ cohorts: 96, pairs: Object.fromEntries(tensionPairs
    .map(pair => [pair.id, { total: 0, conflict: 0, intensity: 0, toneSum: 0, toneCount: 0 }])),
  hours: Object.fromEntries(Array.from({ length: 24 }, (_, h) => [String(h).padStart(2, '0'), { cohorts: 4, pairs: {} }])) });
  const live = { cursor: '20260928171500', days: {} };

  // A manifest tail and the files it names. `count` trims a day's cohorts to
  // model an upstream gap; `corrupt` breaks one file's checksum.
  function repairSource(dates, { count = 96, corrupt = null, conflictRows = 1 } = {}) {
    const lines = [];
    const files = new Map();
    for (const date of dates) {
      for (const timestamp of dyadDayExportTimestamps(date).slice(0, count)) {
        const csv = Array.from({ length: conflictRows }, (_, i) => exportRow({ id: `${timestamp}-${i}`, timestamp })).join('\n');
        const zip = storedZip(`${timestamp}.export.CSV`, csv);
        const md5 = timestamp === corrupt ? '0'.repeat(32) : undefined;
        lines.push(bulkDescriptorLine('gkg', timestamp, zip), bulkDescriptorLine('export', timestamp, zip, { md5 }));
        files.set(`https://storage.googleapis.com/data.gdeltproject.org/gdeltv2/${timestamp}.export.CSV.zip`, zip);
      }
    }
    const requests = [];
    const manifestText = lines.length ? `${lines.join('\n')}\n` : '';
    const fetchImpl = fakeBulkFetch(manifestText, files);
    return {
      requests, files, manifestText,
      fetchImpl: async (url, init) => { requests.push(String(url)); return fetchImpl(url, init); },
    };
  }

  it('rebuilds a missing day from its 96 verified exports', async () => {
    const source = repairSource(['2026-09-27']);
    const result = await repairDyadHistory({ snapshot: live, nowMs: repairNow, fetchImpl: source.fetchImpl, maxDays: 1 });
    assert.equal(result.days['2026-09-27'].cohorts, 96);
    assert.equal(result.days['2026-09-27'].pairs.usa_russia.conflict, 96);
    assert.deepEqual(result.outcomes, { repaired: 1 });
    assert.equal(source.requests.length, 97, 'one manifest tail plus 96 exports');
  });

  it('skips a day with an upstream gap without downloading any of it', async () => {
    const source = repairSource(['2026-09-27'], { count: 95 });
    const result = await repairDyadHistory({ snapshot: live, nowMs: repairNow, fetchImpl: source.fetchImpl, maxDays: 1 });
    assert.deepEqual(result.days, {});
    assert.deepEqual(result.outcomes, { upstream_gap: 1, manifest_short: 1 }, 'the walk moves on to 2026-09-26, which predates the tail');
    assert.deepEqual(result.failures, {}, 'a gap is not a failed download');
    assert.equal(source.requests.length, 1, 'only the manifest tail');
  });

  it('a checksum mismatch abandons only that day', async () => {
    const source = repairSource(['2026-09-26', '2026-09-27'], { corrupt: '20260927120000' });
    const result = await repairDyadHistory({ snapshot: live, nowMs: repairNow, fetchImpl: source.fetchImpl, maxDays: 2 });
    assert.equal(result.days['2026-09-27'], undefined);
    assert.equal(result.days['2026-09-26'].cohorts, 96);
    assert.deepEqual(result.outcomes, { verify_failed: 1, repaired: 1 });
  });

  it('an upstream-gap day does not use the download budget', async () => {
    const gap = repairSource(['2026-09-27'], { count: 95 });
    const full = repairSource(['2026-09-26']);
    const requests = [];
    let first = true;
    const fetchImpl = async (url, init) => {
      requests.push(String(url));
      if (first) {
        first = false;
        // One manifest carrying both days: the gap day and the complete day.
        const manifest = [gap, full].map(s => s.manifestText).join('');
        return new Response(Buffer.from(manifest), { status: 206, headers: {
          'content-length': String(Buffer.byteLength(manifest)),
          'content-range': `bytes 0-${Buffer.byteLength(manifest) - 1}/${Buffer.byteLength(manifest)}`,
        } });
      }
      const body = full.files.get(String(url));
      return new Response(body, { status: 200, headers: { 'content-length': String(body.length) } });
    };
    const result = await repairDyadHistory({ snapshot: live, nowMs: repairNow, fetchImpl, maxDays: 1 });
    assert.deepEqual(Object.keys(result.days), ['2026-09-26']);
    assert.deepEqual(result.outcomes, { upstream_gap: 1, repaired: 1 });
    assert.equal(requests.length, 97);
  });

  it('a day that fails verification backs off so older days are repaired, then is retried', async () => {
    const { DYAD_REPAIR_BACKOFF_MS } = await import('../scripts/_gdelt-dyad-tension.mjs');
    const failures = {};
    const tick1 = await repairDyadHistory({
      snapshot: live, nowMs: repairNow, maxDays: 1, failures,
      fetchImpl: repairSource(['2026-09-26', '2026-09-27'], { corrupt: '20260927120000' }).fetchImpl,
    });
    assert.deepEqual(tick1.outcomes, { verify_failed: 1 });
    assert.deepEqual(tick1.failures, { '2026-09-27': repairNow });

    const withFailure = { ...live, repairFailures: tick1.failures };
    const tick2 = await repairDyadHistory({
      snapshot: withFailure, nowMs: repairNow + 15 * 60_000, maxDays: 1,
      fetchImpl: repairSource(['2026-09-26', '2026-09-27'], { corrupt: '20260927120000' }).fetchImpl,
    });
    assert.deepEqual(Object.keys(tick2.days), ['2026-09-26'], 'the failing day no longer holds the slot');

    const retry = repairSource(['2026-09-26', '2026-09-27']);
    const tick3 = await repairDyadHistory({
      snapshot: withFailure, nowMs: repairNow + DYAD_REPAIR_BACKOFF_MS, maxDays: 1, fetchImpl: retry.fetchImpl,
    });
    assert.deepEqual(Object.keys(tick3.days), ['2026-09-27'], 'after the backoff the day is retried');
  });

  it('a live tick persists repair failures and clears them on success', async () => {
    const tick = (repair, previousDyads) => fetchMaterializedGdelt({
      _now: () => Date.parse('2026-07-30T12:05:00Z'),
      _readSnapshot: async key => key === 'gdelt:bulk:dyad-tension:v1' ? previousDyads : null,
      _fetchFiles: async () => materializationFiles(),
      _repairDyadHistory: repair,
      _repairCountryEventsHistory: noDyadRepair,
    });
    const failed = await tick(async ({ failures }) => {
      failures['2026-07-29'] = Date.parse('2026-07-30T12:05:00Z');
      return { days: {}, outcomes: { verify_failed: 1 } };
    }, null);
    assert.deepEqual(failed._dyads.repairFailures, { '2026-07-29': Date.parse('2026-07-30T12:05:00Z') });
    let seen;
    const recovered = await tick(async ({ snapshot }) => {
      seen = snapshot.repairFailures;
      return { days: { '2026-07-29': completeDay() }, outcomes: { repaired: 1 } };
    }, failed._dyads);
    assert.deepEqual(seen, failed._dyads.repairFailures, 'the next tick plans against the stored failures');
    assert.equal(recovered._dyads.repairFailures, undefined);
  });

  it('aborts in-flight downloads and starts no new one once the signal fires', async () => {
    const source = repairSource(['2026-09-27']);
    const controller = new AbortController();
    const signals = [];
    let downloads = 0;
    const fetchImpl = async (url, init) => {
      if (String(url).endsWith('masterfilelist.txt')) return source.fetchImpl(url, init);
      downloads += 1;
      signals.push(init.signal);
      return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
    };
    const pending = repairDyadHistory({ snapshot: live, nowMs: repairNow, fetchImpl, maxDays: 1, signal: controller.signal });
    await new Promise(resolve => setTimeout(resolve, 20));
    const started = downloads;
    assert.equal(started, 4, 'the concurrency limit of downloads is in flight');
    const abortedAt = Date.now();
    controller.abort();
    const result = await pending;
    assert.ok(Date.now() - abortedAt < 2_000, 'the abort ends the downloads, not their 30 s request timeout');
    // The other workers keep draining the queue after the first rejection, so
    // give them time to start one before counting.
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(downloads, started, 'no queued download starts after the abort');
    assert.ok(signals.every(signal => signal.aborted && signal.reason?.name === 'AbortError'),
      'every in-flight download sees the budget abort');
    assert.deepEqual(result.days, {});
    assert.deepEqual(result.outcomes, { over_budget: 1 });
    assert.deepEqual(result.failures, {}, 'an abort is not the day\'s fault');
  });

  it('a download that completes after the abort does not start the next one', async () => {
    const source = repairSource(['2026-09-27']);
    const controller = new AbortController();
    let downloads = 0;
    const fetchImpl = async (url, init) => {
      if (String(url).endsWith('masterfilelist.txt')) return source.fetchImpl(url, init);
      downloads += 1;
      // The budget runs out while this download is in flight, but its body
      // still arrives (a transport that finishes before noticing the abort).
      if (downloads === 1) controller.abort();
      const body = source.files.get(String(url));
      return new Response(body, { status: 200, headers: { 'content-length': String(body.length) } });
    };
    const result = await repairDyadHistory({ snapshot: live, nowMs: repairNow, fetchImpl, maxDays: 1, signal: controller.signal });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(downloads, 1, 'no download starts once the signal has fired');
    assert.deepEqual(result.outcomes, { over_budget: 1 });
    assert.deepEqual(result.failures, {});
  });

  it('the live tick aborts its repair when the budget runs out', async () => {
    let signal;
    await liveTick({
      _repairDyadHistory: (opts) => { signal = opts.signal; return new Promise(() => {}); },
      _dyadRepairBudgetMs: 20,
    });
    assert.equal(signal?.aborted, true);
  });

  it('starts no new day once its deadline has passed', async () => {
    const source = repairSource(['2026-09-26', '2026-09-27']);
    let clock = 0;
    const result = await repairDyadHistory({
      snapshot: live, nowMs: repairNow, fetchImpl: source.fetchImpl, maxDays: 2,
      deadlineAt: 1, clock: () => clock++,
    });
    assert.deepEqual(Object.keys(result.days), ['2026-09-27']);
    assert.deepEqual(result.outcomes, { repaired: 1, over_budget: 1 });
    assert.equal(source.requests.length, 97);
  });

  it('does not repair a day the manifest tail does not reach', async () => {
    const source = repairSource(['2026-09-27']);
    const snapshot = { ...live, days: { '2026-09-27': completeDay() } };
    const result = await repairDyadHistory({ snapshot, nowMs: repairNow, fetchImpl: source.fetchImpl, maxDays: 1 });
    assert.deepEqual(result.days, {});
    assert.deepEqual(result.outcomes, { manifest_short: 1 }, '2026-09-26 predates the tail');
    assert.equal(source.requests.length, 1);
  });

  it('does nothing, not even the manifest read, when history is complete', async () => {
    const days = {};
    for (let i = 1; i <= 90; i++) days[new Date(repairNow - i * 86_400_000).toISOString().slice(0, 10)] = completeDay();
    const source = repairSource([]);
    const result = await repairDyadHistory({ snapshot: { ...live, days }, nowMs: repairNow, fetchImpl: source.fetchImpl });
    assert.deepEqual(result, { days: {}, outcomes: {}, failures: {} });
    assert.equal(source.requests.length, 0);
  });

  const liveTick = (overrides) => fetchMaterializedGdelt({
    _now: () => Date.parse('2026-07-30T12:05:00Z'),
    _readSnapshot: async () => null,
    _fetchFiles: async () => materializationFiles(),
    _repairCountryEventsHistory: noDyadRepair,
    ...overrides,
  });

  it('a failing repair leaves the live publication unchanged', async () => {
    const baseline = await liveTick({ _repairDyadHistory: noDyadRepair });
    const failed = await liveTick({ _repairDyadHistory: async () => { throw new Error('https://secret.invalid/?token=x'); } });
    assert.deepEqual(failed._dyads, baseline._dyads);
    assert.deepEqual(failed._state, baseline._state);
  });

  it('a repair that overruns its budget cannot hold the live publication', async () => {
    const baseline = await liveTick({ _repairDyadHistory: noDyadRepair });
    const started = Date.now();
    const stalled = await liveTick({ _repairDyadHistory: () => new Promise(() => {}), _dyadRepairBudgetMs: 20 });
    assert.ok(Date.now() - started < 2_000);
    assert.deepEqual(stalled._dyads, baseline._dyads);
  });

  it('keeps the days a repair finished before its budget ran out', async () => {
    const stalled = await liveTick({
      _repairDyadHistory: ({ into }) => {
        into['2026-07-29'] = completeDay();
        return new Promise(() => {});
      },
      _dyadRepairBudgetMs: 20,
    });
    assert.equal(stalled._dyads.days['2026-07-29'].cohorts, 96);
  });

  it('merges a repaired day into the published snapshot and rescans it', async () => {
    let seen;
    const result = await liveTick({
      _repairDyadHistory: async ({ snapshot }) => {
        seen = snapshot;
        return { days: { '2026-07-29': completeDay() }, outcomes: { repaired: 1 } };
      },
    });
    assert.equal(seen.cursor, '20260730120000', 'repair plans against the post-merge cursor');
    assert.equal(result._dyads.days['2026-07-29'].cohorts, 96);
    assert.equal(result._dyads.days['2026-07-30'].cohorts, 1, 'the live day is untouched');
  });

  it('gives the country-events history only the day allowance the dyads left', async () => {
    const calls = [];
    const countryRepair = async (opts) => {
      calls.push(opts.maxDays);
      return { days: {}, outcomes: {}, failures: {} };
    };
    await liveTick({ _repairDyadHistory: noDyadRepair, _repairCountryEventsHistory: countryRepair });
    await liveTick({
      _repairDyadHistory: async ({ into }) => {
        into['2026-07-29'] = completeDay();
        return { days: into, outcomes: { repaired: 1 }, failures: {} };
      },
      _repairCountryEventsHistory: countryRepair,
    });
    await liveTick({
      _repairDyadHistory: async ({ into, failures }) => {
        into['2026-07-29'] = completeDay();
        failures['2026-07-28'] = 1;
        return { days: into, outcomes: { repaired: 1, verify_failed: 1 }, failures };
      },
      _repairCountryEventsHistory: countryRepair,
    });
    assert.deepEqual(calls, [2, 1], 'two dyad days spend the whole tick; the country repair does not run');
  });

  it('publishes live country counts and merges a repaired country day under one budget', async () => {
    let seen;
    const result = await liveTick({
      _repairDyadHistory: noDyadRepair,
      _repairCountryEventsHistory: async ({ snapshot, signal, deadlineAt }) => {
        seen = { cursor: snapshot.cursor, signal, deadlineAt };
        return {
          days: { '2026-07-29': { cohorts: 96, strikeCohorts: 96, countries: { SA: [40, 12, 3, 5] } } },
          outcomes: { repaired: 1 },
          failures: {},
        };
      },
    });
    assert.equal(seen.cursor, '20260730120000', 'repair plans against the post-merge cursor');
    assert.ok(seen.signal instanceof AbortSignal, 'the country repair shares the abort signal');
    assert.ok(Number.isFinite(seen.deadlineAt));
    assert.equal(result._countryEvents.days['2026-07-29'].countries.SA[1], 12);
    assert.equal(result._countryEvents.days['2026-07-30'].cohorts, 1, 'the live cohort is counted');
    assert.equal(result._countryEvents.baselineReady, false, 'one day is not a baseline');
    assert.ok(result._countryEvents.byCountry && typeof result._countryEvents.byCountry === 'object');
  });

  it('a failing country repair leaves the live publication unchanged', async () => {
    const baseline = await liveTick({ _repairDyadHistory: noDyadRepair });
    const failed = await liveTick({
      _repairDyadHistory: noDyadRepair,
      _repairCountryEventsHistory: async () => { throw new Error('https://secret.invalid/?token=x'); },
    });
    assert.deepEqual(failed._countryEvents.days, baseline._countryEvents.days);
    assert.deepEqual(failed._state, baseline._state);
  });

  it('repairs a country-events day from the 96 source exports', async () => {
    const source = repairSource(['2026-09-27']);
    // Today already holds every cohort through the cursor, so the past day is next.
    const snapshot = { cursor: live.cursor, days: { '2026-09-28': { cohorts: 70, strikeCohorts: 70, countries: {} } } };
    const result = await repairCountryEventsHistory({ snapshot, nowMs: repairNow, fetchImpl: source.fetchImpl, maxDays: 1 });
    assert.deepEqual(Object.keys(result.days), ['2026-09-27']);
    assert.equal(result.days['2026-09-27'].cohorts, 96);
    assert.equal(result.days['2026-09-27'].strikeCohorts, 96, 'a rebuilt day carries the strike counter');
    assert.deepEqual(result.outcomes, { repaired: 1 });
  });

  it('recovers today\'s cohorts an outage skipped, through the cursor only', async () => {
    // The live downloader kept only the newest 8 cohorts after an outage, so
    // today holds 8 of the 70 published through the 17:15 cursor.
    const source = repairSource(['2026-09-28']);
    const snapshot = { cursor: live.cursor, days: { '2026-09-28': { cohorts: 8, countries: {} } } };
    const result = await repairCountryEventsHistory({ snapshot, nowMs: repairNow, fetchImpl: source.fetchImpl, maxDays: 1 });
    assert.deepEqual(result.outcomes, { repaired: 1 });
    assert.equal(result.days['2026-09-28'].cohorts, 70);
    assert.equal(source.requests.filter((url) => url.endsWith('.export.CSV.zip')).length, 70,
      'only the cohorts through the cursor are downloaded');
  });
});

describe('one unreachable GDELT tick rides on last-good data', () => {
  const connectTimeout = async () => {
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }) });
  };

  it('tags a request GDELT never answered as an outage the seeder may ride out', async () => {
    await assert.rejects(fetchGdeltBulkFiles({ fetchImpl: connectTimeout }),
      (error) => error.preservableFetchFailure === true && /fetch failed/.test(error.message));
  });

  // 2026-11-19 00:03 UTC: GDELT sent headers, then the body stalled until the
  // 30 s request timeout aborted the read.
  const stalledBodyWithStatus = (status) => async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('partial'));
      controller.error(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
    },
  }), { status });
  const stalledBody = stalledBodyWithStatus(206);

  it('tags a body GDELT stopped sending as an outage the seeder may ride out', async () => {
    await assert.rejects(fetchGdeltBulkFiles({ fetchImpl: stalledBody }),
      (error) => error.preservableFetchFailure === true && error.name === 'TimeoutError');
  });

  it('keeps a body over its size cap alarming', async () => {
    const oversized = async () => new Response(new Uint8Array(70_000), { status: 206 });
    await assert.rejects(fetchGdeltBulkFiles({ fetchImpl: oversized }),
      (error) => error.preservableFetchFailure !== true && /exceeds/.test(error.message));
  });

  it('keeps a body over its size cap alarming when cancelling the stream fails', async () => {
    const oversizedUncancellable = async () => new Response(new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(70_000)); },
      cancel() { return Promise.reject(new Error('cancel failed')); },
    }), { status: 206 });
    await assert.rejects(fetchGdeltBulkFiles({ fetchImpl: oversizedUncancellable }),
      (error) => error.preservableFetchFailure !== true && /exceeds/.test(error.message));
  });

  it('keeps an HTTP error that GDELT did answer alarming', async () => {
    const notFound = async () => new Response('missing', { status: 404 });
    await assert.rejects(fetchGdeltBulkFiles({ fetchImpl: notFound }),
      (error) => error.preservableFetchFailure !== true && /HTTP 404/.test(error.message));
  });

  // 2026-12-11 01:32 UTC: a cron tick landed seven minutes after a redeploy's
  // run had consumed the newest 15-minute file, and exit 75 marked the
  // deployment CRASHED.
  const caughtUpFixture = bulkFixture();
  const caughtUpCursor = { gkg: '20260730120000', export: '20260730120000' };
  // Serves the manifest on every request, so runSeed's retries re-read it.
  const caughtUpManifest = async () => new Response(caughtUpFixture.manifest, {
    status: 206,
    headers: { 'content-range': `bytes 0-${caughtUpFixture.manifest.length - 1}/${caughtUpFixture.manifest.length}` },
  });

  it('tags a manifest with nothing newer than the cursor as a wait the seeder may ride out', async () => {
    await assert.rejects(fetchGdeltBulkFiles({
      fetchImpl: caughtUpManifest,
      afterTimestamp: caughtUpCursor,
    }), (error) => error.preservableFetchFailure === true && /no newer GKG or export snapshot/.test(error.message));
  });

  it('keeps a manifest tail with no readable descriptor alarming', async () => {
    await assert.rejects(fetchGdeltBulkFiles({
      // The first line is the discarded range prefix; the retained text has no descriptor.
      fetchImpl: fakeBulkFetch('partial line\nnot a descriptor\n', caughtUpFixture.files, 206, 123),
    }), (error) => error.preservableFetchFailure !== true && /no newer GKG or export snapshot/.test(error.message));
  });

  async function runUnreachableTick(lastGoodAgeMin, fetchImpl = connectTimeout, fetchArgs = {}, {
    fetcher = () => fetchGdeltBulkFiles({ fetchImpl, ...fetchArgs }),
    snapshotResponse = null,
  } = {}) {
    const { runSeed } = await import('../scripts/_seed-utils.mjs');
    const { withSeedLockFence } = await import('./helpers/seed-lock-fence.mjs');
    const originalFetch = globalThis.fetch;
    const originalExit = process.exit;
    const originalRetryDelay = process.env.WM_SEED_RETRY_DELAY_MS;
    const sigtermBefore = new Set(process.rawListeners('SIGTERM'));
    const logs = [];
    const originalLog = console.log;
    process.env.WM_SEED_RETRY_DELAY_MS = '0';
    globalThis.fetch = withSeedLockFence(async (url, opts = {}) => {
      const body = typeof opts.body === 'string' ? JSON.parse(opts.body) : null;
      if (Array.isArray(body) && Array.isArray(body[0])) {
        return new Response(JSON.stringify(body.map(() => ({ result: 1 }))), { status: 200 });
      }
      if (String(url).includes('/get/seed-meta%3Aintelligence%3Agdelt-intel')) {
        const fetchedAt = Date.now() - lastGoodAgeMin * 60_000;
        return new Response(JSON.stringify({ result: JSON.stringify({ fetchedAt, recordCount: 60 }) }), { status: 200 });
      }
      if (snapshotResponse && String(url).includes(`/get/${encodeURIComponent(GDELT_BULK_STATE_KEY)}`)) {
        return snapshotResponse();
      }
      if (snapshotResponse && String(url).includes('/get/')) {
        return new Response(JSON.stringify({ result: null }), { status: 200 });
      }
      return new Response(JSON.stringify({ result: 'OK' }), { status: 200 });
    });
    process.exit = (code) => { throw Object.assign(new Error('__test_exit__'), { exitCode: code }); };
    console.log = (...args) => logs.push(args.join(' '));
    try {
      await runSeed('intelligence', 'gdelt-intel', GDELT_INTEL_KEY, fetcher, RUN_SEED_OPTS);
      return { exitCode: null, logs };
    } catch (error) {
      if (error.message !== '__test_exit__') throw error;
      return { exitCode: error.exitCode, logs };
    } finally {
      console.log = originalLog;
      globalThis.fetch = originalFetch;
      process.exit = originalExit;
      if (originalRetryDelay === undefined) delete process.env.WM_SEED_RETRY_DELAY_MS;
      else process.env.WM_SEED_RETRY_DELAY_MS = originalRetryDelay;
      for (const listener of process.rawListeners('SIGTERM')) {
        if (!sigtermBefore.has(listener)) process.removeListener('SIGTERM', listener);
      }
    }
  }

  it('exits 0 when the last good publish is one tick old', async () => {
    const { exitCode, logs } = await runUnreachableTick(15);
    assert.equal(exitCode, 0, 'Railway must not mark the deployment crashed for one missed tick');
    assert.ok(logs.some((line) => line.includes('=== Refresh failed; last-good retained')));
  });

  it('exits 0 when the body stalls and the last good publish is one tick old', async () => {
    const { exitCode, logs } = await runUnreachableTick(16, stalledBody);
    assert.equal(exitCode, 0, 'a stalled download is the same outage as a refused connect');
    assert.ok(logs.some((line) => line.includes('=== Refresh failed; last-good retained')));
  });

  it('exits 0 when a tick finds no file newer than the last good publish', async () => {
    const { exitCode, logs } = await runUnreachableTick(
      7,
      caughtUpManifest,
      { afterTimestamp: caughtUpCursor },
    );
    assert.equal(exitCode, 0, 'a tick that beat the next GDELT file must not crash the deployment');
    assert.ok(logs.some((line) => line.includes('=== Refresh failed; last-good retained')));
  });

  it('still exits 75 when GDELT has published nothing new past maxStaleMin', async () => {
    const { exitCode } = await runUnreachableTick(
      RUN_SEED_OPTS.maxStaleMin + 5,
      caughtUpManifest,
      { afterTimestamp: caughtUpCursor },
    );
    assert.equal(exitCode, 75);
  });

  it('still exits 75 when GDELT has been unreachable past maxStaleMin', async () => {
    const { exitCode, logs } = await runUnreachableTick(RUN_SEED_OPTS.maxStaleMin + 5);
    assert.equal(exitCode, 75);
    assert.ok(logs.some((line) => line.includes('=== Failed gracefully')));
  });

  // 2026-12-16 13:02 UTC (and 2026-12-11 01:01): Upstash answered 200, then the
  // ~3.7 MB state body stalled past the 30 s read timeout on all four attempts.
  const runSnapshotTick = (lastGoodAgeMin, snapshotResponse) => runUnreachableTick(
    lastGoodAgeMin, undefined, undefined, {
      fetcher: () => fetchMaterializedGdelt({
        _fetchFiles: async () => assert.fail('a failed state read must stop the tick before any download'),
      }),
      snapshotResponse,
    });

  for (const [name, snapshotResponse] of [
    ['stalls mid-body', stalledBodyWithStatus(200)],
    ['is cut off mid-body', async () => new Response(new ReadableStream({
      start(controller) { controller.error(new TypeError('terminated')); },
    }), { status: 200 })],
    ['never connects', connectTimeout],
  ]) {
    it(`exits 0 when the Redis state read ${name} and the last good publish is one tick old`, async () => {
      const { exitCode, logs } = await runSnapshotTick(17, snapshotResponse);
      assert.equal(exitCode, 0, 'one slow Redis read must not crash the deployment');
      assert.ok(logs.some((line) => line.includes('=== Refresh failed; last-good retained')));
    });
  }

  it('still exits 75 when Redis state reads have stalled past maxStaleMin', async () => {
    const { exitCode } = await runSnapshotTick(RUN_SEED_OPTS.maxStaleMin + 5, stalledBodyWithStatus(200));
    assert.equal(exitCode, 75);
  });

  for (const [name, snapshotResponse] of [
    ['is rejected as unauthorized', async () => new Response('{"error":"WRONGPASS"}', { status: 401 })],
    ['holds malformed stored JSON', async () => new Response(JSON.stringify({ result: '{"cursor":' }), { status: 200 })],
    ['answers with a body that is not JSON', async () => new Response('<html>', { status: 200 })],
  ]) {
    it(`keeps alarming when the Redis state read ${name}`, async () => {
      const { exitCode } = await runSnapshotTick(17, snapshotResponse);
      assert.equal(exitCode, 75);
    });
  }
});
