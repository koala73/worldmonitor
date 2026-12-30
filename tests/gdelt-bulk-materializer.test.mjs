import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { readFileSync } from 'node:fs';

import {
  buildGdeltCountryIndex,
  carriedOutletMatcher,
  extractGdeltBulkCsv,
  GDELT_COUNTRY_INDEX_WINDOW_MS,
  GDELT_TOPIC_GATE,
  gdeltHeadlineDedupeKey,
  MAX_ARTICLES_PER_COUNTRY,
  materializeGdeltBulk,
  parseGdeltBulkDescriptors,
  parseGdeltGkgCsv,
  recordCountryMentions,
  toArticle as gdeltArticleForTests,
} from '../scripts/_gdelt-bulk-materializer.mjs';
import { GDELT_FIPS_TO_ISO2 } from '../scripts/_gdelt-country-codes.mjs';
import { GDELT_FIPS_TO_ISO2 as REEXPORTED_FIPS_TO_ISO2 } from '../scripts/_conflict-gdelt-bulk.mjs';
import { extraKeyPayloadBytes, MAX_PAYLOAD_BYTES } from '../scripts/_seed-utils.mjs';

function gkgRow({
  id,
  timestamp = '20260730120000',
  domain = 'reuters.com',
  url,
  title,
  themes,
  tone = '3.5,10,2,8,1,2,3',
  locations = '1#Cairo, Egypt#EG#EG11#30.0444#31.2357#-290692',
  // V2ENHANCEDLOCATIONS carries an EXTRA ADM2 sub-field (9 total) and must not
  // be read with the V1 offsets — reading it as V1 puts ADM2 in latitude and
  // the real latitude in longitude (#5863 review, P0 on live data).
  enhancedLocations = '1#Cairo, Egypt#EG#EG11#3086#30.0444#31.2357#-290692#128',
  image = 'https://images.example.test/photo.jpg',
}) {
  const fields = Array.from({ length: 27 }, () => '');
  fields[0] = id;
  fields[1] = timestamp;
  fields[3] = domain;
  fields[4] = url;
  fields[8] = themes;
  fields[9] = locations;
  fields[10] = enhancedLocations;
  fields[15] = tone;
  fields[18] = image;
  fields[26] = `<PAGE_TITLE>${title}</PAGE_TITLE>`;
  return fields.join('\t');
}

function makeStoredZip(filename, text) {
  const name = Buffer.from(filename);
  const body = Buffer.from(text);
  const zip = Buffer.alloc(30 + name.length + body.length);
  zip.writeUInt32LE(0x04034b50, 0);
  zip.writeUInt16LE(20, 4);
  zip.writeUInt16LE(0, 6);
  zip.writeUInt16LE(0, 8);
  zip.writeUInt32LE(body.length, 18);
  zip.writeUInt32LE(body.length, 22);
  zip.writeUInt16LE(name.length, 26);
  zip.writeUInt16LE(0, 28);
  name.copy(zip, 30);
  body.copy(zip, 30 + name.length);
  return zip;
}

describe('GDELT bulk manifest selection', () => {
  it('selects only unseen gkg/export snapshots and rewrites them to the GCS mirror', () => {
    const manifest = [
      '100 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa http://data.gdeltproject.org/gdeltv2/20260730114500.gkg.csv.zip',
      '200 bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb http://data.gdeltproject.org/gdeltv2/20260730114500.export.CSV.zip',
      '110 cccccccccccccccccccccccccccccccc http://data.gdeltproject.org/gdeltv2/20260730120000.gkg.csv.zip',
      '210 dddddddddddddddddddddddddddddddd http://data.gdeltproject.org/gdeltv2/20260730120000.export.CSV.zip',
    ].join('\n');

    const selected = parseGdeltBulkDescriptors(manifest, {
      afterTimestamp: '20260730114500',
    });

    assert.deepEqual(selected.map(({ kind, timestamp }) => ({ kind, timestamp })), [
      { kind: 'gkg', timestamp: '20260730120000' },
      { kind: 'export', timestamp: '20260730120000' },
    ]);
    assert.ok(selected.every(({ url }) =>
      url.startsWith('https://storage.googleapis.com/data.gdeltproject.org/gdeltv2/')));
  });

  it('fails closed on a descriptor hosted outside the official GDELT origin', () => {
    assert.throws(
      () => parseGdeltBulkDescriptors(
        '100 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa https://evil.example/gdeltv2/20260730120000.gkg.csv.zip',
      ),
      /untrusted GDELT bulk URL/,
    );
  });

  it('tracks GKG and export cursors independently when one feed lags', () => {
    const manifest = [
      '100 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa http://data.gdeltproject.org/gdeltv2/20260730120000.gkg.csv.zip',
      '200 bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb http://data.gdeltproject.org/gdeltv2/20260730120000.export.CSV.zip',
      '110 cccccccccccccccccccccccccccccccc http://data.gdeltproject.org/gdeltv2/20260730121500.gkg.csv.zip',
    ].join('\n');

    const selected = parseGdeltBulkDescriptors(manifest, {
      afterTimestamp: {
        gkg: '20260730121500',
        export: '20260730114500',
      },
    });

    assert.deepEqual(selected.map(({ kind, timestamp }) => ({ kind, timestamp })), [
      { kind: 'export', timestamp: '20260730120000' },
    ]);
  });

  it('ignores only the incomplete first line from a suffix-range manifest read', () => {
    const selected = parseGdeltBulkDescriptors([
      'deltproject.org/gdeltv2/20260730114500.gkg.csv.zip',
      '110 cccccccccccccccccccccccccccccccc http://data.gdeltproject.org/gdeltv2/20260730120000.gkg.csv.zip',
    ].join('\n'));
    assert.deepEqual(selected.map(({ timestamp }) => timestamp), ['20260730120000']);
  });

  it('caps each feed independently to the newest requested descriptors', () => {
    const manifest = [
      '100 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa http://data.gdeltproject.org/gdeltv2/20260730113000.gkg.csv.zip',
      '200 bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb http://data.gdeltproject.org/gdeltv2/20260730113000.export.CSV.zip',
      '110 cccccccccccccccccccccccccccccccc http://data.gdeltproject.org/gdeltv2/20260730114500.gkg.csv.zip',
      '210 dddddddddddddddddddddddddddddddd http://data.gdeltproject.org/gdeltv2/20260730114500.export.CSV.zip',
      '120 eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee http://data.gdeltproject.org/gdeltv2/20260730120000.gkg.csv.zip',
      '220 ffffffffffffffffffffffffffffffff http://data.gdeltproject.org/gdeltv2/20260730120000.export.CSV.zip',
    ].join('\n');

    const selected = parseGdeltBulkDescriptors(manifest, { maxPerKind: 2 });

    assert.deepEqual(selected.map(({ kind, timestamp }) => ({ kind, timestamp })), [
      { kind: 'gkg', timestamp: '20260730114500' },
      { kind: 'export', timestamp: '20260730114500' },
      { kind: 'gkg', timestamp: '20260730120000' },
      { kind: 'export', timestamp: '20260730120000' },
    ]);
  });
});

describe('GDELT GKG bulk parsing', () => {
  it('extracts a bounded GKG ZIP only when its descriptor filename matches', () => {
    const descriptor = {
      kind: 'gkg',
      timestamp: '20260730120000',
      size: 1,
      md5: 'a'.repeat(32),
      url: 'https://storage.googleapis.com/data.gdeltproject.org/gdeltv2/20260730120000.gkg.csv.zip',
    };
    const csv = gkgRow({
      id: 'zip-row',
      url: 'https://example.com/zip',
      title: 'ZIP title',
      themes: 'MILITARY,1',
    });
    assert.equal(
      extractGdeltBulkCsv(
        makeStoredZip('20260730120000.gkg.csv', csv),
        descriptor,
      ),
      csv,
    );
    assert.throws(
      () => extractGdeltBulkCsv(
        makeStoredZip('20260730121500.gkg.csv', csv),
        descriptor,
      ),
      /unexpected GDELT bulk filename/,
    );
  });

  it('extracts title, URL, tone, themes, and validated locations', () => {
    const [record] = parseGdeltGkgCsv(gkgRow({
      id: '20260730120000-1',
      url: 'https://reuters.com/world/example',
      title: 'Peace deal &amp; medical breakthrough',
      themes: 'PEACEKEEPING,12;MEDICAL,33;PROTEST,77',
    }));

    assert.equal(record.title, 'Peace deal & medical breakthrough');
    assert.equal(record.url, 'https://reuters.com/world/example');
    assert.equal(record.source, 'reuters.com');
    assert.equal(record.tone, 3.5);
    assert.deepEqual(record.themes, ['PEACEKEEPING', 'MEDICAL', 'PROTEST']);
    assert.deepEqual(record.locations, [{
      name: 'Cairo, Egypt',
      countryCode: 'EG',
      latitude: 30.0444,
      longitude: 31.2357,
    }]);
  });

  it('drops unsafe URLs and out-of-range locations', () => {
    const records = parseGdeltGkgCsv(gkgRow({
      id: 'bad',
      url: 'javascript:alert(1)',
      title: 'Unsafe',
      themes: 'PROTEST,1',
      locations: '1#Nowhere#ZZ#ZZ00#95#200#x',
    }));
    assert.deepEqual(records, []);
  });
});

describe('GDELT bulk derived products', () => {
  it('materializes topic articles and rolling tone/volume buckets without DOC API data', () => {
    const timestamp = '20260730120000';
    const records = parseGdeltGkgCsv([
      gkgRow({
        id: 'mil-1',
        url: 'https://reuters.com/military',
        title: 'Naval exercise expands',
        themes: 'MILITARY,1;MARITIME,2',
        tone: '-4.5,1,2,3',
      }),
      gkgRow({
        id: 'cyber-1',
        url: 'https://example.com/cyber',
        title: 'Ransomware attack disrupts port',
        themes: 'CYBER_ATTACK,1',
        tone: '-2,1,2,3',
      }),
    ].join('\n'));

    const result = materializeGdeltBulk({
      batches: [{ timestamp, records }],
      previous: {},
      nowMs: Date.parse('2026-07-30T12:05:00Z'),
    });

    assert.deepEqual(result.intel.topics.map((topic) => topic.id), [
      'military', 'cyber', 'nuclear', 'sanctions', 'intelligence', 'maritime',
    ]);
    assert.equal(result.intel.topics.find((topic) => topic.id === 'military').articles.length, 1);
    assert.equal(result.intel.topics.find((topic) => topic.id === 'cyber').articles.length, 1);
    assert.deepEqual(result.timelines.military.tone, [{
      date: '2026-07-30T12:00:00.000Z',
      value: -4.5,
    }]);
    assert.deepEqual(result.timelines.military.vol, [{
      date: '2026-07-30T12:00:00.000Z',
      value: 1,
    }]);
    assert.equal(
      result.timelines.military.fetchedAt,
      '2026-07-30T12:00:00.000Z',
    );
    assert.deepEqual(result.reference.articles.map((article) => article.url), [
      'https://example.com/cyber',
      'https://reuters.com/military',
    ]);
  });

  it('derives unrest and positive geo events from the same records', () => {
    const timestamp = '20260730120000';
    const protestRows = Array.from({ length: 5 }, (_, index) => gkgRow({
      id: `protest-${index}`,
      url: `https://news.example/protest-${index}`,
      title: `Protest report ${index}`,
      themes: 'PROTEST,1',
      tone: '-3,1,2,3',
    }));
    const positiveRows = Array.from({ length: 3 }, (_, index) => gkgRow({
      id: `positive-${index}`,
      url: `https://health.example/positive-${index}`,
      title: `Medical breakthrough ${index}`,
      themes: 'MEDICAL,1',
      tone: '4,1,2,3',
    }));

    const result = materializeGdeltBulk({
      batches: [{
        timestamp,
        records: parseGdeltGkgCsv([...protestRows, ...positiveRows].join('\n')),
      }],
      previous: {},
      nowMs: Date.parse('2026-07-30T12:05:00Z'),
    });

    assert.equal(result.unrest.events.length, 1);
    assert.equal(result.unrest.events[0].sourceType, 'UNREST_SOURCE_TYPE_GDELT');
    assert.match(result.unrest.events[0].title, /5 reports/);
    assert.equal(
      result.unrest.events[0].occurredAt,
      Date.parse('2026-07-30T12:00:00Z'),
      'rolling evidence must retain source time instead of looking fresh on every publish',
    );
    assert.equal(result.positive.events.length, 1);
    assert.equal(result.positive.events[0].category, 'science-health');
    assert.equal(result.positive.events[0].count, 3);
    assert.equal(result.positive.events[0].timestamp, Date.parse('2026-07-30T12:00:00Z'));
  });

  it('merges prior articles and timeline buckets while pruning beyond the rolling windows', () => {
    const nowMs = Date.parse('2026-07-30T12:05:00Z');
    const current = parseGdeltGkgCsv(gkgRow({
      id: 'current',
      url: 'https://example.com/current',
      title: 'Military exercise today',
      themes: 'MILITARY,1',
      tone: '-1,1,2,3',
    }));
    const previous = {
      intel: {
        topics: [{
          id: 'military',
          fetchedAt: '2026-07-30T11:45:00.000Z',
          articles: [
            {
              title: 'Prior military report',
              url: 'https://example.com/prior',
              source: 'example.com',
              date: '2026-07-30T11:45:00.000Z',
              image: '',
              language: 'English',
              tone: -2,
            },
            {
              title: 'Expired report',
              url: 'https://example.com/expired',
              source: 'example.com',
              date: '2026-07-28T11:45:00.000Z',
              image: '',
              language: 'English',
              tone: -3,
            },
          ],
        }],
      },
      timelines: {
        military: {
          tone: [
            { date: '2026-07-29T12:00:00.000Z', value: -2 },
            { date: '2026-07-01T12:00:00.000Z', value: -9 },
          ],
          vol: [{ date: '2026-07-29T12:00:00.000Z', value: 4 }],
        },
      },
    };

    const result = materializeGdeltBulk({
      batches: [{ timestamp: '20260730120000', records: current }],
      previous,
      nowMs,
    });

    const military = result.intel.topics.find((topic) => topic.id === 'military');
    assert.deepEqual(military.articles.map((article) => article.url), [
      'https://example.com/current',
      'https://example.com/prior',
    ]);
    assert.deepEqual(result.timelines.military.tone.map((point) => point.date), [
      '2026-07-29T12:00:00.000Z',
      '2026-07-30T12:00:00.000Z',
    ]);
  });

  it('deduplicates verbatim syndicated headlines across domains and trailing publisher suffixes (#11064)', () => {
    const nowMs = Date.parse('2026-07-30T12:05:00Z');
    const records = parseGdeltGkgCsv([
      gkgRow({
        id: 'syn-1',
        timestamp: '20260730120000',
        domain: 'milwaukeesun.com',
        url: 'https://milwaukeesun.com/news/xi-protectionism',
        title: 'Xi vows to resist protectionism as Putin attacks Western tariffs',
        themes: 'MILITARY,1',
      }),
      gkgRow({
        id: 'syn-2',
        timestamp: '20260730120000',
        domain: 'birminghamstar.com',
        url: 'https://birminghamstar.com/news/xi-protectionism',
        title: 'Xi vows to resist protectionism as Putin attacks Western tariffs - Birmingham Star',
        themes: 'MILITARY,1',
      }),
      gkgRow({
        id: 'syn-3',
        timestamp: '20260730120000',
        domain: 'irishsun.com',
        url: 'https://irishsun.com/news/xi-protectionism',
        title: 'Xi vows to resist protectionism as Putin attacks Western tariffs | Irish Sun',
        themes: 'MILITARY,1',
      }),
      gkgRow({
        id: 'syn-nonlatin-1',
        timestamp: '20260730120000',
        domain: 'arabic1.example',
        url: 'https://arabic1.example/a',
        title: 'مناورات بحرية في البحر الأحمر',
        themes: 'MILITARY,1',
      }),
      gkgRow({
        id: 'syn-nonlatin-2',
        timestamp: '20260730120000',
        domain: 'arabic2.example',
        url: 'https://arabic2.example/b',
        title: 'تحركات عسكرية على الحدود الشمالية',
        themes: 'MILITARY,1',
      }),
      gkgRow({
        id: 'distinct-1',
        timestamp: '20260730115900',
        domain: 'reuters.com',
        url: 'https://reuters.com/world/iran-us-talks',
        title: 'Iran - US talks resume',
        themes: 'MILITARY,1',
      }),
      gkgRow({
        id: 'clause-ukraine',
        timestamp: '20260730115800',
        domain: 'reuters.com',
        url: 'https://reuters.com/world/aid-ukraine',
        title: 'Military aid package approved today - Ukraine',
        themes: 'MILITARY,1',
      }),
      gkgRow({
        id: 'clause-israel',
        timestamp: '20260730115800',
        domain: 'apnews.com',
        url: 'https://apnews.com/world/aid-israel',
        title: 'Military aid package approved today - Israel',
        themes: 'MILITARY,1',
      }),
      gkgRow({
        id: 'hindi-1',
        timestamp: '20260730115700',
        domain: 'hindi1.example',
        url: 'https://hindi1.example/pul',
        title: 'भारत में पुल गिरा',
        themes: 'MILITARY,1',
      }),
      gkgRow({
        id: 'hindi-2',
        timestamp: '20260730115700',
        domain: 'hindi2.example',
        url: 'https://hindi2.example/pol',
        title: 'भारत में पोल गिरा',
        themes: 'MILITARY,1',
      }),
    ].join('\n'));

    // The reference list runs the same merge and dedupe as a topic list but
    // has no headline gate (#12042), so the non-English and topic-less titles
    // below still reach the dedupe step.
    const previous = {
      reference: {
        articles: [{
          title: 'Xi vows to resist protectionism as Putin attacks Western tariffs',
          url: 'https://dailyadvance.com/news/xi-protectionism-earlier',
          source: 'dailyadvance.com',
          date: '20260730T114500Z',
          image: '',
          language: 'English',
          tone: -1,
        }],
      },
    };

    const result = materializeGdeltBulk({
      batches: [{ timestamp: '20260730120000', records }],
      previous,
      nowMs,
    });

    const reference = result.reference;
    // All 4 copies of the Xi story (3 fresh across domains + 1 prior) collapse to 1,
    // while distinct trailing clauses (- Ukraine vs - Israel), Hindi vowel marks
    // (पुल vs पोल), distinct Arabic stories, and short hyphenated titles are preserved.
    assert.deepEqual(reference.articles.map((article) => article.url), [
      'https://arabic1.example/a',
      'https://arabic2.example/b',
      'https://birminghamstar.com/news/xi-protectionism',
      'https://reuters.com/world/iran-us-talks',
      'https://apnews.com/world/aid-israel',
      'https://reuters.com/world/aid-ukraine',
      'https://hindi1.example/pul',
      'https://hindi2.example/pol',
    ]);
  });

  it('strips an acronym publisher label ("- BBC News") only for its own domain', () => {
    const headline = 'Military leaders announce new border deployment';
    const key = gdeltHeadlineDedupeKey(headline, 'example.com');
    assert.equal(gdeltHeadlineDedupeKey(`${headline} - BBC News`, 'bbc.com'), key);
    assert.equal(gdeltHeadlineDedupeKey(`${headline} | BBC News`, 'bbc.co.uk'), key);
    assert.equal(gdeltHeadlineDedupeKey(`${headline} - CNN`, 'cnn.com'), key);
    // A label after a different outlet's acronym, or a non-label word, is not stripped.
    assert.notEqual(gdeltHeadlineDedupeKey(`${headline} - BBC News`, 'cnn.com'), key);
    assert.notEqual(gdeltHeadlineDedupeKey(`${headline} - BBC Verify`, 'bbc.com'), key);
  });

  it('keys publisher suffixes on the registrable domain label and keeps topical suffixes', () => {
    const headline = 'Military aid package approved today by lawmakers';
    const key = gdeltHeadlineDedupeKey(headline, 'example.com');
    // Subdomains and hyphenated names still identify the publisher.
    assert.equal(gdeltHeadlineDedupeKey(`${headline} - BBC News`, 'news.bbc.co.uk'), key);
    assert.equal(gdeltHeadlineDedupeKey(`${headline} - CNN`, 'edition.cnn.com'), key);
    // A short outlet name under a country TLD is the publisher, not a second-level suffix.
    assert.equal(gdeltHeadlineDedupeKey(`${headline} - CNN`, 'news.cnn.gr'), key);
    assert.equal(gdeltHeadlineDedupeKey(`${headline} - ABC News`, 'abc.net.au'), key);
    assert.equal(gdeltHeadlineDedupeKey(`${headline} - Al-Jazeera`, 'aljazeera.com'), key);
    assert.equal(gdeltHeadlineDedupeKey(`${headline} - The Times of Israel`, 'timesofisrael.com'), key);
    // A subject word that merely appears inside the domain is not a publisher tag.
    assert.notEqual(gdeltHeadlineDedupeKey(`${headline} - Israel`, 'timesofisrael.com'), key);
    assert.notEqual(gdeltHeadlineDedupeKey(`${headline} - Kyiv`, 'kyivindependent.com'), key);
  });

  it('folds Latin accents but keeps marks that distinguish words in other scripts', () => {
    assert.equal(
      gdeltHeadlineDedupeKey('Côte d’Ivoire holds a presidential election today'),
      gdeltHeadlineDedupeKey('Cote d’Ivoire holds a presidential election today'),
    );
    assert.notEqual(
      gdeltHeadlineDedupeKey('Мой друзья пошли на рынок вчера'),
      gdeltHeadlineDedupeKey('Мои друзья пошли на рынок вчера'),
    );
  });

  it('keeps an unchanged topic timeline and its source freshness old', () => {
    const previousFetchedAt = '2026-07-29T11:45:00.000Z';
    const previousCyber = {
      fetchedAt: previousFetchedAt,
      tone: [{ date: previousFetchedAt, value: -3 }],
      vol: [{ date: previousFetchedAt, value: 2 }],
    };
    const priorSanctionsToneAt = '2026-07-28T10:00:00.000Z';
    const priorSanctionsVolAt = '2026-07-28T11:00:00.000Z';
    const current = parseGdeltGkgCsv(gkgRow({
      id: 'military-only',
      url: 'https://example.com/military-only',
      title: 'Military exercise today',
      themes: 'MILITARY,1',
      tone: '-1,1,2,3',
    }));

    const result = materializeGdeltBulk({
      batches: [{ timestamp: '20260730120000', records: current }],
      previous: {
        timelines: {
          cyber: previousCyber,
          sanctions: {
            tone: [{ date: priorSanctionsToneAt, value: -2 }],
            vol: [{ date: priorSanctionsVolAt, value: 3 }],
          },
        },
      },
      nowMs: Date.parse('2026-07-30T12:05:00Z'),
    });

    assert.deepEqual(result.timelines.cyber.tone, previousCyber.tone);
    assert.deepEqual(result.timelines.cyber.vol, previousCyber.vol);
    assert.equal(result.timelines.cyber.toneFetchedAt, previousFetchedAt);
    assert.equal(result.timelines.cyber.volFetchedAt, previousFetchedAt);
    assert.equal(result.timelines.cyber.fetchedAt, previousFetchedAt);
    assert.equal(
      result.timelines.sanctions.toneFetchedAt,
      priorSanctionsToneAt,
      'legacy tone freshness falls back to the latest retained tone point',
    );
    assert.equal(
      result.timelines.sanctions.volFetchedAt,
      priorSanctionsVolAt,
      'legacy volume freshness falls back to the latest retained volume point',
    );
    assert.equal(
      result.timelines.sanctions.fetchedAt,
      priorSanctionsVolAt,
      'compatibility freshness remains the newest series freshness',
    );
    assert.equal(
      result.timelines.military.toneFetchedAt,
      '2026-07-30T12:00:00.000Z',
      'a current match uses the newest source bucket rather than run time',
    );
  });

  it('does not re-date old tone freshness when only volume freshness is current', () => {
    const oldToneAt = '2026-07-28T10:00:00.000Z';
    const currentVolumeAt = '2026-07-30T11:45:00.000Z';
    const current = parseGdeltGkgCsv(gkgRow({
      id: 'military-only',
      url: 'https://example.com/military-only',
      title: 'Military exercise today',
      themes: 'MILITARY,1',
      tone: '-1,1,2,3',
    }));

    const result = materializeGdeltBulk({
      batches: [{ timestamp: '20260730120000', records: current }],
      previous: {
        timelines: {
          cyber: {
            tone: [{ date: oldToneAt, value: -4 }],
            vol: [{ date: currentVolumeAt, value: 8 }],
            toneFetchedAt: oldToneAt,
            volFetchedAt: currentVolumeAt,
            fetchedAt: currentVolumeAt,
          },
        },
      },
      nowMs: Date.parse('2026-07-30T12:05:00Z'),
    });

    assert.equal(result.timelines.cyber.toneFetchedAt, oldToneAt);
    assert.equal(result.timelines.cyber.volFetchedAt, currentVolumeAt);
    assert.equal(result.timelines.cyber.fetchedAt, currentVolumeAt);
  });
});


describe('GKG column layout — #5863 review round', () => {
  it('reads coordinates from V1LOCATIONS, not the V2 enhanced column whose layout differs', () => {
    // Verbatim-shaped real rows: V1LOCATIONS is 7 '#'-fields
    // (Type#FullName#CC#ADM1#Lat#Lon#FeatureID); V2ENHANCEDLOCATIONS is 9
    // (Type#FullName#CC#ADM1#ADM2#Lat#Lon#FeatureID#Offset). On a live cohort
    // reading the V2 column with V1 offsets produced latitude 0 for 2831/2831
    // locations, with the real latitude shifted into longitude.
    const numericAdm2 = gkgRow({
      id: 'gkg-v2-numeric-adm2',
      url: 'https://reuters.com/brussels',
      title: 'Brussels summit opens',
      themes: 'TAX_FNCACT',
      locations: '4#Brussels, Bruxelles-Brussel, Belgium#BE#BE11#50.8333#4.33333#-1955538',
      enhancedLocations: '4#Brussels, Bruxelles-Brussel, Belgium#BE#BE11#5850#50.8333#4.33333#-1955538#8',
    });
    const emptyAdm2 = gkgRow({
      id: 'gkg-v2-empty-adm2',
      url: 'https://reuters.com/minnesota',
      title: 'Minnesota storm warning',
      themes: 'NATURAL_DISASTER',
      locations: '2#Minnesota, United States#US#USMN#45.7326#-93.9196#MN',
      // The empty-ADM2 shape is what survived the mis-parse as latitude 0.
      enhancedLocations: '2#Minnesota, United States#US#USMN##45.7326#-93.9196#MN#153',
    });

    const [brussels, minnesota] = parseGdeltGkgCsv([numericAdm2, emptyAdm2].join('\n'));

    assert.deepEqual(brussels.locations, [{
      name: 'Brussels, Bruxelles-Brussel, Belgium',
      countryCode: 'BE',
      latitude: 50.8333,
      longitude: 4.33333,
    }], 'a numeric ADM2 must never be read as latitude');
    assert.deepEqual(minnesota.locations, [{
      name: 'Minnesota, United States',
      countryCode: 'US',
      latitude: 45.7326,
      longitude: -93.9196,
    }], 'an empty ADM2 must not collapse latitude to 0 and shift longitude');
    for (const record of [brussels, minnesota]) {
      assert.notEqual(record.locations[0].latitude, 0, 'derived geo events must not land on the equator');
    }
  });

  it('publishes article dates in the GDELT compact seendate format the UI parses', () => {
    // src/services/gdelt-intel.ts formatArticleDate slices positionally
    // (YYYYMMDDTHHMMSSZ). An ISO date parses to '' there and every UI age
    // label renders blank (#5863 review).
    const [record] = parseGdeltGkgCsv([gkgRow({
      id: 'gkg-date-format',
      url: 'https://reuters.com/date',
      title: 'Date format check',
      themes: 'TAX_FNCACT',
      timestamp: '20260730123000',
    })].join('\n'));
    const article = gdeltArticleForTests(record);
    assert.equal(article.date, '20260730T123000Z', 'artlist parity: compact seendate, not ISO');
    // Mirror the consumer's positional parse to prove it resolves.
    const d = article.date;
    const parsed = Date.parse(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T${d.slice(9, 11)}:${d.slice(11, 13)}:${d.slice(13, 15)}Z`);
    assert.ok(Number.isFinite(parsed), `the UI positional parser must resolve ${d}`);
  });

  it('caps per-record themes and locations so one degenerate row cannot bloat the state key', () => {
    const manyThemes = Array.from({ length: 400 }, (_, i) => `THEME_${i},10`).join(';');
    const manyLocations = Array.from({ length: 200 }, (_, i) =>
      `1#Place ${i}${'x'.repeat(300)}#EG#EG11#${(10 + (i % 70)).toFixed(4)}#${(20 + (i % 100)).toFixed(4)}#${i}`).join(';');
    const [record] = parseGdeltGkgCsv([gkgRow({
      id: 'gkg-degenerate',
      url: 'https://reuters.com/degenerate',
      title: 'Degenerate row',
      themes: manyThemes,
      locations: manyLocations,
    })].join('\n'));
    assert.ok(record.themes.length <= 60, `themes must be capped, got ${record.themes.length}`);
    assert.ok(record.locations.length <= 20, `locations must be capped, got ${record.locations.length}`);
    for (const location of record.locations) {
      assert.ok(location.name.length <= 200, 'location names must be bounded');
    }
  });
});

// Per-country article index (#7748). The crawlable country pages' "Recent
// developments" were grounded on the news digest alone, which names roughly a
// third of indexed countries in any week. GKG V1LOCATIONS names every country
// an article mentions, so the materializer keeps a rolling per-country index
// the freeze can top up the tail from.
describe('GDELT per-country article index (#7748)', () => {
  const NOW = Date.parse('2026-07-30T12:05:00Z');
  const stamp = (offsetMs) => new Date(NOW - offsetMs).toISOString().replace(/\D/g, '').slice(0, 14);

  function record({
    id,
    url = `https://example.com/${id}`,
    title = `Story ${id}`,
    ageMs = 3600_000,
    locations = [],
    source = 'example.com',
    tone = 1,
  }) {
    return parseGdeltGkgCsv(gkgRow({
      id,
      url,
      title,
      themes: 'GENERAL,1',
      timestamp: stamp(ageMs),
      domain: source,
      tone: `${tone},1,1,1,1,1,1`,
      locations: locations.map(([name, fips]) => `1#${name}#${fips}##10.0#20.0#1`).join(';'),
    }))[0];
  }

  it('maps every corpus country to at least one FIPS 10-4 source code', () => {
    const snapshot = JSON.parse(readFileSync(new URL('./fixtures/crawlable-live-pulse-fixture.json', import.meta.url), 'utf8'));
    const reachable = new Set(Object.values(GDELT_FIPS_TO_ISO2));
    const missing = Object.keys(snapshot.countries).filter((code) => !reachable.has(code));
    assert.deepEqual(missing, [], 'a corpus country without a FIPS source can never receive an index row');
  });

  it('keeps the FIPS collisions that differ from ISO on the FIPS side', () => {
    // These are the pairs a naive "FIPS equals ISO" assumption gets wrong.
    assert.equal(GDELT_FIPS_TO_ISO2.AG, 'DZ', 'FIPS AG is Algeria, not Antigua');
    assert.equal(GDELT_FIPS_TO_ISO2.AC, 'AG');
    assert.equal(GDELT_FIPS_TO_ISO2.AS, 'AU', 'FIPS AS is Australia');
    assert.equal(GDELT_FIPS_TO_ISO2.AU, 'AT', 'FIPS AU is Austria');
    assert.equal(GDELT_FIPS_TO_ISO2.CH, 'CN', 'FIPS CH is China');
    assert.equal(GDELT_FIPS_TO_ISO2.SZ, 'CH', 'FIPS SZ is Switzerland');
    assert.equal(GDELT_FIPS_TO_ISO2.GM, 'DE', 'FIPS GM is Germany');
    assert.equal(GDELT_FIPS_TO_ISO2.GA, 'GM', 'FIPS GA is The Gambia');
    assert.equal(GDELT_FIPS_TO_ISO2.NI, 'NG', 'FIPS NI is Nigeria');
    assert.equal(GDELT_FIPS_TO_ISO2.NG, 'NE', 'FIPS NG is Niger');
    assert.equal(GDELT_FIPS_TO_ISO2.UK, 'GB');
    assert.equal(GDELT_FIPS_TO_ISO2.JA, 'JP');
    assert.equal(GDELT_FIPS_TO_ISO2.IS, 'IL', 'FIPS IS is Israel');
    assert.equal(GDELT_FIPS_TO_ISO2.IC, 'IS', 'FIPS IC is Iceland');
    assert.equal(GDELT_FIPS_TO_ISO2.RS, 'RU', 'FIPS RS is Russia');
    assert.equal(GDELT_FIPS_TO_ISO2.RI, 'RS', 'FIPS RI is Serbia');
    assert.equal(GDELT_FIPS_TO_ISO2.PS, 'PW', 'FIPS PS is Palau');
    assert.equal(GDELT_FIPS_TO_ISO2.GZ, 'PS');
    assert.equal(GDELT_FIPS_TO_ISO2.WE, 'PS');
    assert.equal(GDELT_FIPS_TO_ISO2.KV, 'XK');
    // The conflict mapper's original entries are unchanged, and its module
    // still exports the one table.
    assert.equal(REEXPORTED_FIPS_TO_ISO2, GDELT_FIPS_TO_ISO2);
    assert.equal(GDELT_FIPS_TO_ISO2.UP, 'UA');
    assert.equal(GDELT_FIPS_TO_ISO2.SU, 'SD');
    assert.equal(GDELT_FIPS_TO_ISO2.OD, 'SS');
    assert.equal(GDELT_FIPS_TO_ISO2.CG, 'CD');
    assert.equal(GDELT_FIPS_TO_ISO2.BM, 'MM');
  });

  it('indexes an article under the countries its locations name, primary first', () => {
    const records = [
      record({ id: 'palau', title: 'Palau signs maritime pact', locations: [['Koror, Palau', 'PS'], ['Palau', 'PS'], ['Japan', 'JA']] }),
      record({ id: 'nauru', title: 'Nauru opens phosphate talks', ageMs: 7200_000, locations: [['Nauru', 'NR']] }),
      record({ id: 'japan-first', title: 'Tokyo hosts Palau delegation', ageMs: 1800_000, locations: [['Tokyo, Japan', 'JA'], ['Palau', 'PS']] }),
    ];
    const { byCountry } = buildGdeltCountryIndex({ records, previous: null, nowMs: NOW });
    assert.deepEqual(byCountry.PW.map((row) => [row.url, row.primary]), [
      ['https://example.com/palau', true],
      ['https://example.com/japan-first', false],
    ], 'the article that is mostly about Palau outranks a newer one that mentions it');
    assert.deepEqual(byCountry.JP.map((row) => row.url), [
      'https://example.com/japan-first',
      'https://example.com/palau',
    ]);
    assert.deepEqual(byCountry.NR.map((row) => row.url), ['https://example.com/nauru']);
    assert.equal(byCountry.PW[0].countryCount, 2);
    assert.equal(byCountry.PW[0].source, 'example.com');
    assert.match(byCountry.PW[0].date, /^\d{8}T\d{6}Z$/, 'dates use the compact seendate the other products publish');
    assert.equal(byCountry.PW[0].title, 'Palau signs maritime pact');
  });

  it('keeps a roundup only under its primary country', () => {
    // An article that names six countries is a roundup; indexing it under all
    // six would hand every small country the same unrelated story (the Togo
    // "UN world map vote" contamination class, #7748).
    const roundup = record({
      id: 'roundup',
      title: 'Pacific leaders meet',
      locations: [['Fiji', 'FJ'], ['Fiji', 'FJ'], ['Tonga', 'TN'], ['Samoa', 'WS'], ['Nauru', 'NR'], ['Tuvalu', 'TV'], ['Palau', 'PS']],
    });
    const focused = record({
      id: 'focused',
      title: 'Tonga and Samoa sign ferry deal',
      locations: [['Tonga', 'TN'], ['Samoa', 'WS'], ['Fiji', 'FJ']],
    });
    const { byCountry } = buildGdeltCountryIndex({ records: [roundup, focused], previous: null, nowMs: NOW });
    assert.deepEqual(byCountry.FJ.map((row) => row.url), ['https://example.com/roundup', 'https://example.com/focused']);
    assert.equal(byCountry.FJ[0].primary, true);
    assert.equal(byCountry.FJ[0].countryCount, 6);
    assert.deepEqual(byCountry.TO.map((row) => row.url), ['https://example.com/focused'], 'three named countries is focused reporting, six is a roundup');
    assert.equal(byCountry.NR, undefined);
    assert.equal(byCountry.PW, undefined);
  });

  it('ignores locations whose FIPS code has no ISO mapping and records without a country', () => {
    const records = [
      record({ id: 'sea', title: 'Storm crosses the ocean', locations: [['Pacific Ocean', 'OS']] }),
      record({ id: 'none', title: 'Markets steady', locations: [] }),
    ];
    assert.deepEqual(buildGdeltCountryIndex({ records, previous: null, nowMs: NOW }).byCountry, {});
  });

  it('merges the previous index, de-duplicates by URL, prunes beyond the window and caps per country', () => {
    const previous = {
      byCountry: {
        NR: [
          // Same URL as a fresh record: the fresh row wins the slot.
          { title: 'Nauru opens phosphate talks (old title)', url: 'https://example.com/nauru', source: 'example.com', date: stamp(3 * 86_400_000), tone: 0, primary: true, countryCount: 1 },
          { title: 'Nauru budget passes', url: 'https://example.com/nauru-budget', source: 'example.com', date: stamp(6 * 86_400_000), tone: 0, primary: true, countryCount: 1 },
          { title: 'Nauru last year', url: 'https://example.com/nauru-old', source: 'example.com', date: stamp(GDELT_COUNTRY_INDEX_WINDOW_MS + 60_000), tone: 0, primary: true, countryCount: 1 },
          { title: 'malformed', url: '', source: 'example.com', date: stamp(1000), tone: 0, primary: true, countryCount: 1 },
        ],
        TV: [
          { title: 'Tuvalu climate case', url: 'https://example.com/tuvalu', source: 'example.com', date: stamp(2 * 86_400_000), tone: 0, primary: true, countryCount: 1 },
        ],
      },
    };
    const records = [
      record({ id: 'nauru', title: 'Nauru opens phosphate talks', ageMs: 1000, locations: [['Nauru', 'NR']] }),
      ...Array.from({ length: 12 }, (_, index) => record({
        id: `nauru-${index}`,
        title: `Nauru story ${index}`,
        ageMs: 10_000 * (index + 1),
        locations: [['Nauru', 'NR']],
      })),
    ];
    const { byCountry, windowMs } = buildGdeltCountryIndex({ records, previous, nowMs: NOW });
    assert.equal(windowMs, GDELT_COUNTRY_INDEX_WINDOW_MS);
    assert.equal(byCountry.NR.length, MAX_ARTICLES_PER_COUNTRY);
    assert.ok(!byCountry.NR.some((row) => row.url === 'https://example.com/nauru-old'), 'rows older than the window are pruned');
    assert.ok(!byCountry.NR.some((row) => row.url === ''), 'a malformed previous row is dropped');
    const nauru = byCountry.NR.find((row) => row.url === 'https://example.com/nauru');
    assert.equal(nauru.title, 'Nauru opens phosphate talks', 'the fresh row wins a URL tie');
    assert.deepEqual(byCountry.TV.map((row) => row.url), ['https://example.com/tuvalu'], 'a country with no fresh rows keeps its previous ones');
    // Newest first within the primary tier.
    const dates = byCountry.NR.map((row) => row.date);
    assert.deepEqual(dates, [...dates].sort().reverse());
  });

  it('materializes the index alongside the topic products', () => {
    const csv = gkgRow({
      id: 'gkg-index',
      url: 'https://example.com/palau-pact',
      title: 'Palau signs maritime pact',
      themes: 'MILITARY,1',
      timestamp: '20260730120000',
      locations: '1#Palau#PS##7.5#134.5#1',
    });
    const materialized = materializeGdeltBulk({
      batches: [{ timestamp: '20260730120000', records: parseGdeltGkgCsv(csv) }],
      previous: { countryIndex: { byCountry: { NR: [{ title: 'Nauru budget passes', url: 'https://example.com/nauru-budget', source: 'example.com', date: '20260729T120000Z', tone: 0, primary: true, countryCount: 1 }] } } },
      nowMs: NOW,
    });
    assert.deepEqual(Object.keys(materialized.countryIndex.byCountry).sort(), ['NR', 'PW']);
    assert.equal(materialized.countryIndex.byCountry.PW[0].url, 'https://example.com/palau-pact');
    assert.equal(materialized.countryIndex.fetchedAt, new Date(NOW).toISOString());
  });
});

// Review round for #7748: ordering, caps and the persisted payload bound.
describe('GDELT per-country article index ordering and bounds (#7748 review)', () => {
  const NOW = Date.parse('2026-07-30T12:05:00Z');
  const stamp = (offsetMs) => new Date(NOW - offsetMs).toISOString().replace(/\D/g, '').slice(0, 14);

  function record({ id, url = `https://example.com/${id}`, title, ageMs = 3600_000, locations = [], source = 'example.com' }) {
    return parseGdeltGkgCsv(gkgRow({
      id,
      url,
      title,
      themes: 'GENERAL,1',
      timestamp: stamp(ageMs),
      domain: source,
      locations: locations.map(([name, fips]) => `1#${name}#${fips}##10.0#20.0#1`).join(';'),
    }))[0];
  }

  it('never evicts a title-named article behind newer location-only datelines', () => {
    // Ten fresh Koror datelines whose titles never say Palau, plus one
    // older article actually about Palau: the reader can publish only the
    // latter, so the index must keep it (cross-model review of #7748).
    const datelines = Array.from({ length: 10 }, (_, index) => record({
      id: `dateline-${index}`,
      title: `Port expansion approved ${index}`,
      ageMs: 1000 * (index + 1),
      locations: [['Koror, Palau', 'PS']],
    }));
    const about = record({ id: 'about', title: 'Palau signs maritime pact', ageMs: 6 * 86_400_000, locations: [['Koror, Palau', 'PS']] });
    const { byCountry } = buildGdeltCountryIndex({ records: [...datelines, about], previous: null, nowMs: NOW });
    assert.equal(byCountry.PW.length, MAX_ARTICLES_PER_COUNTRY);
    assert.equal(byCountry.PW[0].url, 'https://example.com/about', 'the title mention outranks every newer dateline');
    assert.equal(byCountry.PW[0].titleMention, true);
    assert.equal(byCountry.PW[1].titleMention, false);
    // The same holds when the title-named row is the previous index's and
    // the datelines are this run's.
    const previous = { byCountry: { PW: byCountry.PW.filter((row) => row.titleMention) } };
    const again = buildGdeltCountryIndex({ records: datelines, previous, nowMs: NOW });
    assert.equal(again.byCountry.PW[0].url, 'https://example.com/about');
  });

  it("names the country by GKG's own location name, folding case and accents", () => {
    const [mention] = recordCountryMentions(record({ id: 'a', title: 'CÔTE D’IVOIRE cocoa harvest begins', locations: [["Abidjan, Cote d'Ivoire", 'IV']] }));
    assert.equal(mention.code, 'CI');
    assert.equal(mention.titleMention, true);
    const [plain] = recordCountryMentions(record({ id: 'b', title: 'Cocoa harvest begins', locations: [["Abidjan, Cote d'Ivoire", 'IV']] }));
    assert.equal(plain.titleMention, false);
    const [word] = recordCountryMentions(record({ id: 'c', title: 'Omani ports expand', locations: [['Muscat, Oman', 'MU']] }));
    assert.equal(word.titleMention, false, 'a demonym is a whole-word miss here; the reader\'s matcher still publishes it');
  });

  it('breaks a primary tie toward the first-named country', () => {
    const mentions = recordCountryMentions(record({ id: 'tie', title: 'Talks resume', locations: [['Tokyo, Japan', 'JA'], ['Palau', 'PS']] }));
    assert.deepEqual(mentions.map((mention) => [mention.code, mention.primary]), [['JP', true], ['PW', false]]);
  });

  it('truncates over-long titles and refuses over-long URLs', () => {
    const longTitle = 'Palau '.repeat(60).trim();
    const kept = record({ id: 'long-title', title: longTitle, locations: [['Palau', 'PS']] });
    const longUrl = record({ id: 'long-url', url: `https://example.com/${'p'.repeat(600)}`, title: 'Palau budget', locations: [['Palau', 'PS']] });
    const { byCountry } = buildGdeltCountryIndex({ records: [kept, longUrl], previous: null, nowMs: NOW });
    assert.deepEqual(byCountry.PW.map((row) => row.url), ['https://example.com/long-title']);
    assert.equal(byCountry.PW[0].title.length, 200);
  });

  it('keeps the worst-case persisted index under the extra-key write ceiling', () => {
    // Every FIPS-mapped country full, every row at the title and URL caps:
    // the shape the key can reach after a week, measured with the seeder's
    // own serializer.
    const codes = [...new Set(Object.values(GDELT_FIPS_TO_ISO2))];
    const byCountry = Object.fromEntries(codes.map((code) => [code, Array.from({ length: MAX_ARTICLES_PER_COUNTRY }, (_, index) => ({
      title: 'T'.repeat(200),
      url: `https://example.com/${'u'.repeat(512 - 24 - String(index).length)}${index}`,
      source: 's'.repeat(200),
      date: '20260730T120000Z',
      tone: -12.3456,
      primary: true,
      countryCount: 3,
      titleMention: true,
    }))]));
    const bytes = extraKeyPayloadBytes('gdelt:bulk:country-articles:v1', { byCountry, windowMs: 604_800_000, fetchedAt: '2026-07-30T12:05:00.000Z' });
    assert.ok(bytes < MAX_PAYLOAD_BYTES, `worst case ${bytes} bytes must stay under ${MAX_PAYLOAD_BYTES}`);
  });
});

it('keeps riot articles with unrelated location mentions as unverified media signals', () => {
  const rows = Array.from({ length: 105 }, (_, i) => gkgRow({
    id: `riot-${i}`, url: `https://news.example/riot-${i}`,
    title: 'Riot in Cairo; Paris officials comment', themes: 'VIOLENT_UNREST,1',
    locations: '1#Cairo, Egypt#EG#EG11#30.0444#31.2357#-290692;1#Paris, France#FR#FR11#48.8566#2.3522#123',
  }));
  const result = materializeGdeltBulk({
    batches: [{ timestamp: '20260730120000', records: parseGdeltGkgCsv(rows.join('\n')) }],
    previous: {}, nowMs: Date.parse('2026-07-30T12:05:00Z'),
  });
  assert.equal(result.unrest.events.length, 2);
  for (const event of result.unrest.events) {
    assert.equal(event.eventType, 'UNREST_EVENT_TYPE_UNSPECIFIED');
    assert.equal(event.severity, 'SEVERITY_LEVEL_UNSPECIFIED');
    assert.equal(event.confidence, 'CONFIDENCE_LEVEL_LOW');
    assert.match(event.summary, /not verified/i);
  }
});

describe('GDELT topic membership needs a headline that names the topic (#12042)', () => {
  const fixture = JSON.parse(readFileSync(
    new URL('./fixtures/gdelt-topic-membership-2026-12-06.json', import.meta.url),
    'utf8',
  ));
  const nowMs = Date.parse('2026-12-06T21:30:00Z');
  const batchOf = (records) => {
    const byTimestamp = new Map();
    for (const record of records) {
      const timestamp = record.date.replace(/\D/g, '').slice(0, 14);
      if (!byTimestamp.has(timestamp)) byTimestamp.set(timestamp, []);
      byTimestamp.get(timestamp).push(record);
    }
    return [...byTimestamp].map(([timestamp, batchRecords]) => ({ timestamp, records: batchRecords }));
  };
  const topicUrls = (result) => new Map(
    result.intel.topics.map((topic) => [topic.id, new Set(topic.articles.map((article) => article.url))]),
  );

  it('files recorded on-topic rows under their topics and the leaked rows under none', () => {
    const result = materializeGdeltBulk({
      batches: batchOf(fixture.records.map((row) => row.record)),
      previous: {},
      nowMs,
    });
    const urls = topicUrls(result);
    for (const { expectTopics, record } of fixture.records) {
      const joined = [...urls].filter(([, set]) => set.has(record.url)).map(([id]) => id);
      if (expectTopics.length === 0) {
        assert.deepEqual(joined, [], `${record.title} must join no topic`);
      } else {
        for (const topic of expectTopics) {
          assert.ok(joined.includes(topic), `${record.title} must join ${topic}; joined ${joined}`);
        }
      }
    }
  });

  it('drops a carried-over article whose headline does not name its topic', () => {
    const leaked = fixture.records.find((row) => row.record.title.includes('Brendan Fraser')).record;
    const kept = fixture.records.find((row) => row.record.title.includes('Hamas militant')).record;
    const previousArticle = (record) => ({ ...gdeltArticleForTests(record) });
    const result = materializeGdeltBulk({
      batches: batchOf([fixture.records.find((row) => row.record.title.includes('Gift cards')).record]),
      previous: {
        intel: {
          topics: [{ id: 'military', articles: [previousArticle(leaked), previousArticle(kept)] }],
        },
      },
      nowMs,
    });
    assert.deepEqual([...topicUrls(result).get('military')], [kept.url]);
  });

  it('drops a legacy carried row whose only topic word needs a theme the published row no longer has', () => {
    // Greptile on #12044: a feed published before this gate carries rows that
    // joined on a body theme alone; "surveillance" needs a spy theme that the
    // published row cannot show.
    const dengue = fixture.records.find((row) => row.record.title.includes('Dengue Cases Surge')).record;
    const espionage = fixture.records.find((row) => row.record.title.includes('Espionage Case')).record;
    const result = materializeGdeltBulk({
      batches: batchOf([fixture.records.find((row) => row.record.title.includes('Gift cards')).record]),
      previous: {
        intel: {
          topics: [{ id: 'intelligence', articles: [gdeltArticleForTests(dengue), gdeltArticleForTests(espionage)] }],
        },
      },
      nowMs,
    });
    assert.deepEqual([...topicUrls(result).get('intelligence')], [espionage.url]);
    assert.equal(result.topicGate, GDELT_TOPIC_GATE);
  });

  it('keeps a carried row the gate already admitted on a corroborated word', () => {
    const corroborated = {
      ...gdeltArticleForTests(fixture.records.find((row) => row.record.title.includes('Hamas militant')).record),
      title: 'Israeli strike hits Gaza City',
      url: 'https://example.test/strike',
    };
    const result = materializeGdeltBulk({
      batches: batchOf([fixture.records.find((row) => row.record.title.includes('Gift cards')).record]),
      previous: {
        intel: { topics: [{ id: 'military', articles: [corroborated] }] },
        topicGate: GDELT_TOPIC_GATE,
      },
      nowMs,
    });
    assert.deepEqual([...topicUrls(result).get('military')], [corroborated.url]);
  });

  it('ranks outlets the dashboard carries ahead of others in the same 15-minute file', () => {
    const records = parseGdeltGkgCsv([
      gkgRow({
        id: 'a', domain: 'aa.example', url: 'http://aa.example/one',
        title: 'Troops deploy to the border', themes: 'MILITARY,1',
      }),
      gkgRow({
        id: 'b', domain: 'carried.example', url: 'https://www.carried.example/two',
        title: 'Army reinforces the border', themes: 'MILITARY,1',
      }),
    ].join('\n'));
    const result = materializeGdeltBulk({
      batches: [{ timestamp: '20260730120000', records }],
      previous: {},
      nowMs: Date.parse('2026-07-30T12:05:00Z'),
      isCarriedOutlet: (source) => source === 'carried.example',
    });
    assert.deepEqual(
      result.intel.topics.find((topic) => topic.id === 'military').articles.map((article) => article.source),
      ['carried.example', 'aa.example'],
    );
  });

  it('knows the carried outlets from the RSS allowlist and the news catalog feeds', () => {
    const isCarried = carriedOutletMatcher({
      allowedDomains: JSON.parse(readFileSync(new URL('../scripts/shared/rss-allowed-domains.json', import.meta.url), 'utf8')),
      newsCatalog: JSON.parse(readFileSync(new URL('../scripts/shared/news-catalog.json', import.meta.url), 'utf8')),
    });
    // theguardian.com is an allowlisted feed host, reuters.com a Google News
    // `site:` target, nytimes.com an `rss.` feed host, and edition.cnn.com a
    // subdomain of an allowlisted host.
    for (const source of ['theguardian.com', 'reuters.com', 'nytimes.com', 'edition.cnn.com']) {
      assert.equal(isCarried(source), true, source);
    }
    for (const source of ['collider.com', 'iheart.com', 'theconservativetreehouse.com', 'news.google.com', '']) {
      assert.equal(isCarried(source), false, source);
    }
  });

  it('keeps tone and volume timelines on the GKG theme signal so the series has no step', () => {
    const leaked = fixture.records.find((row) => row.record.title.includes('Brendan Fraser')).record;
    const result = materializeGdeltBulk({ batches: batchOf([leaked]), previous: {}, nowMs });
    assert.deepEqual(result.timelines.military.vol.map((point) => point.value), [1]);
    assert.equal(result.freshTopicCount, 1);
    assert.deepEqual(result.intel.topics.find((topic) => topic.id === 'military').articles, []);
  });
});
