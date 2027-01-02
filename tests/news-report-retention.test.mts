import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SOURCE_BYTES, decodeHtmlEntities, readReportsCommand, writeReportsCommand } from '../scripts/shared/report-retention.mjs';

import {
  getEuPublicSafetySource,
  type EuPublicSafetySourceSpec,
} from '../shared/eu-public-safety-sources.ts';
import {
  createRedisReportRetentionStore,
  reportCheckpointKey,
  ingestReports,
  parseFeedReportsForRetention,
  parseSourceTimestamp,
  purgeRevokedReports,
  readRetainedReports,
  reportDayBucketKey,
  runScheduledReportIngestion,
  type IngestionCheckpoint,
  type IngestionReconciliation,
  type RetentionStorageAdapter,
} from '../server/worldmonitor/news/v1/_report-retention.ts';
import {
  __testing__ as digestTesting,
} from '../server/worldmonitor/news/v1/list-feed-digest.ts';
import { rssFeedCacheKey } from '../server/worldmonitor/news/v1/_rss-cache.ts';

const { ITEMS_PER_FEED, parseRssXml } = digestTesting;


function createFaultInjectableStore(opts: { failOnChunkWriteNumber?: number } = {}) {
  const hashes = new Map<string, Map<string, string>>();
  const checkpoints = new Map<string, IngestionCheckpoint>();
  let lastMetrics: IngestionReconciliation | null = null;
  let chunkWriteCount = 0;

  const store: RetentionStorageAdapter = {
    async hgetAll(key) {
      const m = hashes.get(key);
      return m ? Object.fromEntries(m.entries()) : {};
    },
    async hsetChunk(key, entries) {
      chunkWriteCount++;
      if (opts.failOnChunkWriteNumber && chunkWriteCount === opts.failOnChunkWriteNumber) {
        throw new Error(`Injected partial write failure on chunk ${chunkWriteCount}`);
      }
      let m = hashes.get(key);
      if (!m) {
        m = new Map();
        hashes.set(key, m);
      }
      for (const [field, value] of entries) m.set(field, value);
    },
    async hdel(key, fields) {
      const m = hashes.get(key);
      if (!m) return 0;
      let removed = 0;
      for (const f of fields) {
        if (m.delete(f)) removed++;
      }
      return removed;
    },
    async getCheckpoint(sourceId) {
      return checkpoints.get(sourceId) ?? null;
    },
    async setCheckpoint(checkpoint) {
      checkpoints.set(checkpoint.sourceId, checkpoint);
    },
    async setLastRunMetrics(metrics) {
      lastMetrics = metrics;
    },
    async getLastRunMetrics() {
      return lastMetrics;
    },
  };

  return { store, hashes, checkpoints, getChunkWrites: () => chunkWriteCount };
}

function buildFeedXml(host: string, count: number, baseMs: number, prefix: string): string {
  const items: string[] = [];
  for (let i = 0; i < count; i++) {
    const pubDate = new Date(baseMs - i * 60_000).toUTCString();
    items.push(`<item>
      <title>${prefix} Incident critique numéro ${i + 1}</title>
      <link>https://${host}/actualites/${prefix.toLowerCase()}-incident-${i + 1}</link>
      <guid>${prefix}-guid-${i + 1}</guid>
      <pubDate>${pubDate}</pubDate>
      <description>Détail de l'incident ${i + 1}.</description>
    </item>`);
  }
  return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>${prefix}</title>${items.join('')}</channel></rss>`;
}

function bfmtvFeed(nowMs: number) {
  return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel>
      <item>
        <title>Intervention policière validée</title>
        <link>https://www.bfmtv.com/police-justice/valid-1</link>
        <pubDate>${new Date(nowMs - 300_000).toUTCString()}</pubDate>
      </item>
      <item>
        <title>Doublon dans le même flux</title>
        <link>https://www.bfmtv.com/police-justice/valid-1?utm_source=dup</link>
        <pubDate>${new Date(nowMs - 300_000).toUTCString()}</pubDate>
      </item>
      <item>
        <title>Contenu révoqué</title>
        <link>https://www.bfmtv.com/police-justice/revoked-item</link>
        <pubDate>${new Date(nowMs - 240_000).toUTCString()}</pubDate>
      </item>
      <item>
        <title>Sans date</title>
        <link>https://www.bfmtv.com/police-justice/no-date</link>
      </item>
      <item>
        <title>Lien hors domaine</title>
        <link>https://evil.example.com/spoofed</link>
        <pubDate>${new Date(nowMs - 180_000).toUTCString()}</pubDate>
      </item>
    </channel></rss>`;
}

describe('Pre-dashboard-cap report retention (#12533)', () => {
  it('retains eligible tail items beyond ITEMS_PER_FEED (5) and MAX_ITEMS_PER_CATEGORY (20) while keeping digest capped and cache keys unchanged', async () => {
    const nowMs = Date.now();
    const laDepeche = getEuPublicSafetySource('La Dépêche du Midi')!;
    const ici = getEuPublicSafetySource('ICI (France Bleu)')!;
    const leProgres = getEuPublicSafetySource('Le Progrès')!;

    // 12 items in one feed (> ITEMS_PER_FEED = 5) and 28 total across 3 feeds in `europe` (> 20 per category)
    const xmlByUrl = new Map<string, string>([
      [laDepeche.feedUrl, buildFeedXml('www.ladepeche.fr', 12, nowMs - 60_000, 'Depeche')],
      [ici.feedUrl, buildFeedXml('www.ici.fr', 8, nowMs - 20 * 60_000, 'ICI')],
      [leProgres.feedUrl, buildFeedXml('www.leprogres.fr', 8, nowMs - 40 * 60_000, 'Progres')],
    ]);

    // 1. Verify existing dashboard RSS digest parser still caps each feed at ITEMS_PER_FEED (5) and keeps cache key unchanged
    assert.equal(ITEMS_PER_FEED, 5);
    assert.equal(rssFeedCacheKey('full', laDepeche.feedUrl), `rss:feed:v11:full:${laDepeche.feedUrl}`);

    const digestParse = parseRssXml(
      xmlByUrl.get(laDepeche.feedUrl)!,
      { name: laDepeche.sourceId, url: laDepeche.feedUrl, lang: 'fr' },
      'full',
    );
    assert.ok(digestParse);
    assert.equal(digestParse.items.length, ITEMS_PER_FEED, 'dashboard digest stays capped at 5 items per feed');
    assert.equal(digestParse.droppedFeedCap, 7, '7 tail items were dropped from the per-feed digest cap');

    const extra = [getEuPublicSafetySource('Nice-Matin')!, getEuPublicSafetySource('Sud Ouest')!];
    for (const spec of extra) {
      xmlByUrl.set(spec.feedUrl, buildFeedXml(spec.allowedLinkHosts[0]!, 5, nowMs - 30_000, 'extra'));
    }
    const allDigestItems = [laDepeche, ici, leProgres, ...extra].flatMap((spec) =>
      parseRssXml(xmlByUrl.get(spec.feedUrl)!, { name: spec.sourceId, url: spec.feedUrl, lang: 'fr' }, 'full')?.items ?? [],
    );
    assert.equal(allDigestItems.length, 25);
    assert.deepEqual(digestTesting.capCategory(allDigestItems), allDigestItems.slice(0, 20));

    // 2. Run pre-cap report ingestion independently of dashboard requests
    const { store } = createFaultInjectableStore();
    const summary = await runScheduledReportIngestion(
      [laDepeche, ici, leProgres],
      async (url) => ({ ok: true, xml: xmlByUrl.get(url)! }),
      store,
      { nowMs, revokedRead: { readable: true, urls: new Set() } },
    );

    assert.equal(summary.inputCount, 28);
    assert.equal(summary.storedCount, 28);
    assert.equal(summary.rejectedCount, 0);

    // 3. API consumer reads strictly from cache (0 upstream fetches) and sees tail item #12 and #28
    const read = await readRetainedReports({}, store, {
      nowMs,
      revokedRead: { readable: true, urls: new Set() },
    });
    assert.equal(read.state, 'complete');
    assert.equal(read.upstreamFetchCount, 0);
    assert.equal(read.reports.length, 28);

    const feedTailItem = read.reports.find(
      (r) => r.canonicalUrl === 'https://www.ladepeche.fr/actualites/depeche-incident-12',
    );
    const categoryTailItem = read.reports.find(
      (r) => r.canonicalUrl === 'https://www.leprogres.fr/actualites/progres-incident-8',
    );
    assert.ok(feedTailItem, 'eligible tail item #12 beyond ITEMS_PER_FEED=5 must survive retention');
    assert.ok(categoryTailItem, 'eligible tail item #28 beyond MAX_ITEMS_PER_CATEGORY=20 must survive retention');
    assert.equal(
      digestParse.items.some((item) => item.link === feedTailItem.canonicalUrl),
      false,
      'tail item remains outside the dashboard digest cap',
    );
  });

  it('proves idempotent replay and converges cleanly after a partial chunk write failure', async () => {
    const nowMs = Date.parse('2026-12-14T15:00:00Z');
    const source = getEuPublicSafetySource('La Dépêche du Midi')!;
    const xml = buildFeedXml('www.ladepeche.fr', 10, nowMs - 60_000, 'Replay');
    const parsed = parseFeedReportsForRetention(xml, source, { nowMs });
    assert.equal(parsed.candidates.length, 10);

    // Inject failure on chunk #2 (chunkSize = 4 -> chunk 1 writes 4 items, chunk 2 throws!)
    const { store, checkpoints } = createFaultInjectableStore({ failOnChunkWriteNumber: 2 });

    await assert.rejects(
      () =>
        ingestReports(
          { sourceId: source.sourceId, candidates: parsed.candidates, inputCount: parsed.inputCount },
          store,
          { nowMs, chunkSize: 4, revokedRead: { readable: true, urls: new Set() } },
        ),
      /Injected partial write failure/,
    );

    // Checkpoint MUST NOT have advanced on partial failure
    assert.equal(checkpoints.get(source.sourceId), undefined);

    // Replay the exact same batch on the partially-written store -> converges to all 10 records!
    const recovery = await ingestReports(
      { sourceId: source.sourceId, candidates: parsed.candidates, inputCount: parsed.inputCount },
      store,
      { nowMs: nowMs + 1000, chunkSize: 4, revokedRead: { readable: true, urls: new Set() } },
    );
    assert.equal(recovery.reconciliation.duplicateCount, 4, '4 items from chunk 1 recognized as idempotent duplicates');
    assert.equal(recovery.reconciliation.storedCount, 6, 'remaining 6 items written cleanly');
    assert.equal(
      recovery.reconciliation.inputCount,
      recovery.reconciliation.rejectedCount +
        recovery.reconciliation.duplicateCount +
        recovery.reconciliation.updatedCorrectionCount +
        recovery.reconciliation.storedCount,
    );
    assert.ok(checkpoints.get(source.sourceId)?.lastSuccessAt === nowMs + 1000);

    // Full replay after convergence -> 10 duplicates, 0 new writes
    const idempotentReplay = await ingestReports(
      { sourceId: source.sourceId, candidates: parsed.candidates, inputCount: parsed.inputCount },
      store,
      { nowMs: nowMs + 2000, chunkSize: 4, revokedRead: { readable: true, urls: new Set() } },
    );
    assert.equal(idempotentReplay.reconciliation.duplicateCount, 10);
    assert.equal(idempotentReplay.reconciliation.storedCount, 0);

    const read = await readRetainedReports({}, store, {
      nowMs: nowMs + 2000,
      revokedRead: { readable: true, urls: new Set() },
    });
    assert.equal(read.reports.length, 10);
  });

  it('removes revoked content from both active and historical day buckets and fails closed when revocations are unreadable', async () => {
    const nowMs = Date.parse('2026-12-14T15:00:00Z');
    const fourDaysAgoMs = nowMs - 4 * 24 * 60 * 60 * 1000;
    const source = getEuPublicSafetySource('ICI (France Bleu)')!;
    const { store } = createFaultInjectableStore();

    const activeXml = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel>
      <item>
        <title>Alerte active révoquée</title>
        <link>https://www.ici.fr/infos/active-revoked</link>
        <pubDate>${new Date(nowMs - 60_000).toUTCString()}</pubDate>
      </item>
      <item>
        <title>Alerte active conservée</title>
        <link>https://www.ici.fr/infos/active-kept</link>
        <pubDate>${new Date(nowMs - 120_000).toUTCString()}</pubDate>
      </item>
    </channel></rss>`;

    const historicalXml = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel>
      <item>
        <title>Alerte historique révoquée</title>
        <link>https://www.ici.fr/infos/historical-revoked</link>
        <pubDate>${new Date(fourDaysAgoMs).toUTCString()}</pubDate>
      </item>
    </channel></rss>`;

    const pActive = parseFeedReportsForRetention(activeXml, source, { nowMs });
    const pHist = parseFeedReportsForRetention(historicalXml, source, { nowMs: fourDaysAgoMs });

    await ingestReports(
      { sourceId: source.sourceId, candidates: pActive.candidates, inputCount: pActive.inputCount },
      store,
      { nowMs, revokedRead: { readable: true, urls: new Set() } },
    );
    await ingestReports(
      { sourceId: source.sourceId, candidates: pHist.candidates, inputCount: pHist.inputCount },
      store,
      { nowMs: fourDaysAgoMs, revokedRead: { readable: true, urls: new Set() } },
    );

    const revokedSet = new Set([
      'https://www.ici.fr/infos/active-revoked',
      'https://www.ici.fr/infos/historical-revoked',
    ]);

    // Before purge: read path still suppresses both active and historical revoked URLs
    const readBeforePurge = await readRetainedReports({ retentionDays: 7 }, store, {
      nowMs,
      revokedRead: { readable: true, urls: revokedSet },
    });
    assert.deepEqual(
      readBeforePurge.reports.map((r) => r.canonicalUrl),
      ['https://www.ici.fr/infos/active-kept'],
    );

    // Purge removes both records from active and historical Redis day buckets
    const purge = await purgeRevokedReports(revokedSet, store, { nowMs, retentionDays: 7 });
    assert.equal(purge.purgedCount, 2);

    // Even with an empty revocation set after physical purge, revoked items are gone from storage
    const readAfterPurge = await readRetainedReports({ retentionDays: 7 }, store, {
      nowMs,
      revokedRead: { readable: true, urls: new Set() },
    });
    assert.deepEqual(
      readAfterPurge.reports.map((r) => r.canonicalUrl),
      ['https://www.ici.fr/infos/active-kept'],
    );

    // Fail-closed when revocations cannot be read
    const readUnreadable = await readRetainedReports({ retentionDays: 7 }, store, {
      nowMs,
      revokedRead: { readable: false, urls: new Set() },
    });
    assert.equal(readUnreadable.state, 'unavailable');
    assert.equal(readUnreadable.reports.length, 0);
  });

  it('reconciles input, rejected, duplicate, correction, and stored counts and proves zero upstream fetches per API read', async () => {
    const nowMs = Date.parse('2026-12-14T15:00:00Z');
    const source: EuPublicSafetySourceSpec = getEuPublicSafetySource('BFMTV Police-Justice')!;
    const { store } = createFaultInjectableStore();
    const revokedUrls = new Set(['https://www.bfmtv.com/police-justice/revoked-item']);

    const mixedXml = bfmtvFeed(nowMs);

    let fetchCalls = 0;
    const summary = await runScheduledReportIngestion(
      [source],
      async () => {
        fetchCalls++;
        return { ok: true, xml: mixedXml };
      },
      store,
      { nowMs, revokedRead: { readable: true, urls: revokedUrls } },
    );

    assert.equal(fetchCalls, 1);
    assert.equal(summary.upstreamFetchCount, 1);
    assert.equal(summary.inputCount, 5);
    assert.equal(summary.storedCount, 1);
    assert.equal(summary.duplicateCount, 1);
    assert.equal(summary.rejectedCount, 3);
    assert.equal(summary.rejectedByReason.revoked, 1);
    assert.equal(summary.rejectedByReason.missing_date, 1);
    assert.equal(summary.rejectedByReason.disallowed_link, 1);
    assert.equal(
      summary.inputCount,
      summary.rejectedCount + summary.duplicateCount + summary.updatedCorrectionCount + summary.storedCount,
      'strict reconciliation invariant must hold',
    );

    // 5 consecutive API consumer reads trigger ZERO upstream fetches
    for (let i = 0; i < 5; i++) {
      const apiRead = await readRetainedReports({ sourceIds: [source.sourceId] }, store, {
        nowMs,
        revokedRead: { readable: true, urls: revokedUrls },
      });
      assert.equal(apiRead.state, 'complete');
      assert.equal(apiRead.upstreamFetchCount, 0);
      assert.equal(apiRead.reports.length, 1);
    }
    assert.equal(fetchCalls, 1, 'API consumer reads must never trigger additional upstream fetches');
  });

  it('blocks tracked revoked URLs, tracks cross-day correction revisions, caps TTL to retentionDays, and scans malformed XML in linear time', async () => {
    const day1Ms = Date.parse('2026-12-13T23:50:00Z');
    const day2Ms = Date.parse('2026-12-14T00:15:00Z');
    const source = getEuPublicSafetySource('ICI (France Bleu)')!;
    const { store, hashes } = createFaultInjectableStore();

    // 1. Tracked revocation URL suppresses and purges canonicalized report
    const trackedRevoked = new Set(['https://www.ici.fr/infos/revoked-story?utm_source=digest&fbclid=abc']);
    const trackedXml = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel>
      <item>
        <title>Story to revoke</title>
        <link>https://www.ici.fr/infos/revoked-story?at_medium=lien_RSS</link>
        <pubDate>${new Date(day2Ms - 60_000).toUTCString()}</pubDate>
      </item>
    </channel></rss>`;
    const parsedRevoked = parseFeedReportsForRetention(trackedXml, source, { nowMs: day2Ms });
    const ingestedRevoked = await ingestReports(
      { sourceId: source.sourceId, candidates: parsedRevoked.candidates, inputCount: 1 },
      store,
      { nowMs: day2Ms, revokedRead: { readable: true, urls: trackedRevoked } },
    );
    assert.equal(ingestedRevoked.reconciliation.rejectedByReason.revoked, 1);
    assert.equal(ingestedRevoked.reconciliation.storedCount, 0);

    // 2. Cross-day correction increments revision to 2 and removes superseded entry from prior UTC day bucket
    const originalXml = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel>
      <item>
        <title>Alerte initiale soir</title>
        <link>https://www.ici.fr/infos/cross-day-1</link>
        <guid>cd-v1</guid>
        <pubDate>${new Date(day1Ms).toUTCString()}</pubDate>
      </item>
    </channel></rss>`;
    const pDay1 = parseFeedReportsForRetention(originalXml, source, { nowMs: day1Ms });
    await ingestReports(
      { sourceId: source.sourceId, candidates: pDay1.candidates, inputCount: 1 },
      store,
      { nowMs: day1Ms, revokedRead: { readable: true, urls: new Set() } },
    );
    assert.equal(hashes.get(reportDayBucketKey('2026-12-13'))?.size, 1);

    const correctionXml = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel>
      <item>
        <title>RECTIFICATIF alerte matin</title>
        <link>https://www.ici.fr/infos/cross-day-1</link>
        <guid>cd-v2</guid>
        <pubDate>${new Date(day2Ms).toUTCString()}</pubDate>
      </item>
    </channel></rss>`;
    const pDay2 = parseFeedReportsForRetention(correctionXml, source, { nowMs: day2Ms });
    const correct = () => ingestReports(
      { sourceId: source.sourceId, candidates: pDay2.candidates, inputCount: 1 },
      store,
      { nowMs: day2Ms, revokedRead: { readable: true, urls: new Set() } },
    );
    const remove = store.hdel;
    store.hdel = async () => { throw new Error('interrupted HDEL'); };
    await assert.rejects(correct(), /interrupted HDEL/);
    const oldWindow = () => readRetainedReports({ untilMs: day1Ms }, store, {
      nowMs: day2Ms, revokedRead: { readable: true, urls: new Set() },
    });
    assert.equal((await oldWindow()).reports.length, 0);
    store.hdel = remove;
    const corrRes = await correct();
    assert.equal(corrRes.reconciliation.duplicateCount, 1);
    assert.equal((await oldWindow()).reports.length, 0);
    assert.equal(hashes.get(reportDayBucketKey('2026-12-13'))?.size ?? 0, 0, 'superseded entry removed from old UTC day bucket');

    const readCorr = await readRetainedReports({ sourceIds: [source.sourceId] }, store, {
      nowMs: day2Ms,
      revokedRead: { readable: true, urls: new Set() },
    });
    assert.equal(readCorr.reports.length, 1);
    assert.equal(readCorr.reports[0]!.revision, 2);

    // 3. Read path also enforces the exact cutoff with a non-expiring test store.
    const afterExpiry = await readRetainedReports({ sourceIds: [source.sourceId], retentionDays: 14 }, store, {
      nowMs: day2Ms + 7 * 24 * 60 * 60 * 1000,
      revokedRead: { readable: true, urls: new Set() },
    });
    assert.equal(afterExpiry.reports.length, 0);

    // 4. Dotted Turkish İ before an item never shifts UTF-16 slice offsets, and pathological unclosed tags run in linear time
    const dottedXml = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel>
      <title>Dépêche İstanbul</title>
      <item>
        <title>Alerte après İstanbul</title>
        <link>https://www.ici.fr/infos/after-istanbul</link>
        <pubDate>${new Date(day2Ms - 60_000).toUTCString()}</pubDate>
      </item>
    </channel></rss>`;
    const dottedParsed = parseFeedReportsForRetention(dottedXml, source, { nowMs: day2Ms });
    assert.equal(dottedParsed.candidates.length, 1);
    assert.equal(dottedParsed.candidates[0]!.canonicalUrl, 'https://www.ici.fr/infos/after-istanbul');

    const adversarialXml = `<rss><channel>${'<item><title>x'.repeat(2000)}</channel></rss>`;
    const startMs = Date.now();
    const advParsed = parseFeedReportsForRetention(adversarialXml, source, { nowMs: day2Ms });
    assert.ok(Date.now() - startMs < 500, 'linear-time XML scanner must not backtrack on unclosed tags');
    assert.equal(advParsed.candidates.length, 0);
  });
});

it('assigns independent seven-day deadlines to early and late UTC publications', async () => {
  const source = getEuPublicSafetySource('ICI (France Bleu)')!;
  const early = Date.parse('2026-12-14T00:01:00Z');
  const late = Date.parse('2026-12-14T23:59:00Z');
  const week = 7 * 86400000;
  const { store } = createFaultInjectableStore();
  const write = store.hsetChunk;
  const deadlines: number[] = [];
  store.hsetChunk = async (key, entries) => {
    for (const [, , deadline] of entries) deadlines.push(deadline);
    await write(key, entries);
  };
  const candidates = [early, late].flatMap(time =>
    parseFeedReportsForRetention(buildFeedXml('www.ici.fr', 1, time, String(time)), source, { nowMs: time }).candidates);
  const revokedRead = { readable: true, urls: new Set<string>() };
  await ingestReports({ sourceId: source.sourceId, candidates }, store, { nowMs: late, revokedRead });
  assert.deepEqual(deadlines, [early + week, late + week]);
  const remaining = await readRetainedReports({}, store, { nowMs: early + week, revokedRead });
  assert.deepEqual(remaining.reports.map(row => row.sourcePublishedAt), [late]);
});

it('Railway replays BFMTV, repairs interrupted moves and rejects all-invalid ingestion', async (t) => {
  const { checkpointKey, seedEuPublicSafetyReports, validate } = await import('../scripts/seed-eu-public-safety-reports.mjs');
  const source = getEuPublicSafetySource('BFMTV Police-Justice')!;
  const now = Date.parse('2026-12-14T23:59:00Z');
  t.mock.method(Date, 'now', () => now);
  const env = process.env;
  process.env = { ...env, PROXY_URL: '' };
  t.after(() => { process.env = env; });
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.invalid';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'test';
  const hashes = new Map<string, Map<string, string>>();
  const checkpoints = new Map<string, string>();
  let failDelete = false;
  const readDays = new Set<string>();
  let active = source;
  let mainStatus = 200;
  let sectionStatus = 200;
  let sectionXml = '';
  let xml = bfmtvFeed(now - 86400000);
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === active.feedUrl) return new Response(xml, { status: mainStatus });
    if (url === active.safetyFeedUrl) return new Response(sectionXml, { status: sectionStatus });
    if (url !== 'https://redis.invalid/pipeline') return new Response(null, { status: 503 });
    const commands = JSON.parse(String(init.body));
    return Response.json(commands.map(([op, key, ...args]: string[]) => {
      if (op === 'GET') return { result: checkpoints.get(key!) ?? null };
      if (op === 'SET') {
        checkpoints.set(key!, args[0]!);
        return { result: 'OK' };
      }
      if (op === 'SMEMBERS') return { result: ['https://www.bfmtv.com/police-justice/revoked-item'] };
      if (op === 'EVAL' && key!.includes('return rows')) {
        readDays.add(args[1]!);
        return { result: [...(hashes.get(args[1]!) ?? [])].flat() };
      }
      if (op === 'HDEL') {
        if (failDelete) return { error: 'interrupted HDEL' };
        for (const field of args) hashes.get(key!)?.delete(field);
        return { result: args.length };
      }
      assert.equal(op, 'EVAL');
      assert.match(key!, /HPEXPIREAT/);
      const bucket = args[1]!;
      const rows = hashes.get(bucket) ?? new Map();
      for (let i = 2; i < args.length; i += 3) {
        const record = JSON.parse(args[i + 1]!);
        assert.equal(args[i + 2], record.sourcePublishedAt + 7 * 86400000);
        rows.set(args[i], args[i + 1]);
      }
      hashes.set(bucket, rows);
      return { result: 1 };
    }));
  });
  active = getEuPublicSafetySource('Le Progrès')!;
  assert.equal(active.safetyFeedUrl, 'https://www.leprogres.fr/faits-divers-justice/rss');
  const items = (...ids: string[]) => '<rss><channel>' + ids.map(id =>
    '<item><title>Accident à Lyon</title><link>https://www.leprogres.fr/' + id +
    '</link><pubDate>Mon, 14 Dec 2026 12:00:00 GMT</pubDate></item>').join('') + '</channel></rss>';
  xml = items('main', 'shared');
  sectionXml = items('shared', 'local');
  const both = await seedEuPublicSafetyReports();
  assert.equal(both.storedCount, 3);
  assert.equal(both.duplicateCount, 1);
  sectionXml = '<rss><channel>';
  xml = items('main-next');
  const partial = await seedEuPublicSafetyReports();
  assert.equal(partial.storedCount, 1);
  const malformedSection = { url: active.safetyFeedUrl, errorCode: 'MALFORMED_FEED' };
  assert.deepEqual(partial.sources.find(s => s.sourceId === active.sourceId)?.failedFeeds, [malformedSection]);
  xml = '<rss>';
  const malformed = (await seedEuPublicSafetyReports()).sources.find(s => s.sourceId === active.sourceId);
  assert.equal(malformed?.status, 'malformed-feed');
  assert.deepEqual(malformed?.failedFeeds, [{ url: active.feedUrl, errorCode: 'MALFORMED_FEED' }, malformedSection]);
  checkpoints.clear();
  mainStatus = 503;
  sectionStatus = 502;
  const failed = (await seedEuPublicSafetyReports()).sources.find(s => s.sourceId === active.sourceId);
  assert.equal(failed?.status, 'fetch-error');
  assert.deepEqual(failed?.failedFeeds, [
    { url: active.feedUrl, errorCode: 'HTTP_503' }, { url: active.safetyFeedUrl, errorCode: 'HTTP_502' },
  ]);
  checkpoints.clear();
  mainStatus = sectionStatus = 200;
  xml = '<html>Unavailable</html>';
  sectionXml = items('local-next');
  assert.equal((await seedEuPublicSafetyReports()).storedCount, 1);
  hashes.clear();
  checkpoints.clear();
  readDays.clear();
  active = getEuPublicSafetySource('CERT-FR')!;
  for (const [suffix, body] of [
    ['rss', '<rss><channel><item><title>Notice</title><link>https://www.cert.cyber.gouv.fr/rss</link><pubDate>Mon, 14 Dec 2026 12:00:00 WET</pubDate><content:encoded>Notice details</content:encoded></item></channel></rss>'],
    ['atom', '<feed><entry><title>Notice</title><link rel="self" href="https://www.cert.cyber.gouv.fr/self"/><link rel = "alternate" data-href="wrong" href\t=\n"https://www.cert.cyber.gouv.fr/atom"/><updated>2026-12-14T12:00:00Z</updated><content>Notice details</content></entry></feed>'],
  ] as const) {
    xml = body;
    const parsed = parseFeedReportsForRetention(xml, active, { nowMs: now });
    assert.equal((await seedEuPublicSafetyReports()).storedCount, 1);
    const saved = [...hashes.get(reportDayBucketKey('2026-12-14'))!.values()].map(value => JSON.parse(value)).find(row => row.canonicalUrl.endsWith('/' + suffix));
    assert.equal(saved.sourcePublishedAt, parsed.candidates[0]!.sourcePublishedAt);
    assert.equal(saved.permittedSnippet, 'Notice details');
    assert.equal(saved.permittedSnippet, parsed.candidates[0]!.permittedSnippet);
  }
  // Observe the input to NFC directly instead of relying on a timing threshold.
  const normalize = String.prototype.normalize;
  const lengths: number[] = [];
  const spy = t.mock.method(String.prototype, 'normalize', function (this: string, form?: string) {
    if (form === 'NFC') lengths.push(this.length);
    return normalize.call(this, form);
  });
  const longText = 'Cafe\u0301 ' + 'x'.repeat(8000);
  xml = `<rss><channel><item><title><![CDATA[${longText}]]></title><link>https://www.cert.cyber.gouv.fr/long</link><pubDate>Mon, 14 Dec 2026 12:00:00 WET</pubDate><guid>${longText}</guid><description>${longText}</description></item></channel></rss>`;
  const bounded = parseFeedReportsForRetention(xml, active, { nowMs: now }).candidates[0]!;
  const edgeCalls = lengths.length;
  assert.equal((await seedEuPublicSafetyReports()).storedCount, 1);
  spy.mock.restore();
  assert.ok(edgeCalls >= 2 && lengths.length >= edgeCalls + 2);
  assert.ok(lengths.every(length => length <= 2000));
  const longRow = [...hashes.get(reportDayBucketKey('2026-12-14'))!.values()].map(value => JSON.parse(value)).find(row => row.canonicalUrl.endsWith('/long'));
  assert.equal(bounded.title.length, 500);
  assert.ok(bounded.title.startsWith('Café '));
  assert.equal(longRow.title, bounded.title);
  assert.equal(longRow.correctionId, bounded.correctionId);
  assert.equal(longRow.permittedSnippet, bounded.permittedSnippet);
  xml = '<feed><entry><title>Notice</title><updated>2026-12-14T12:00:00Z</updated>' + '<link '.repeat(100000) + '</entry></feed>';
  assert.equal((await seedEuPublicSafetyReports()).rejectedCount, 1);
  active = source;
  hashes.clear();
  checkpoints.clear();
  xml = bfmtvFeed(now - 86400000);
  const first = await seedEuPublicSafetyReports();
  assert.equal(readDays.size, 8);
  assert.ok(readDays.has(reportDayBucketKey('2026-12-07')));
  assert.equal(first.storedCount, 1);
  assert.equal(first.updatedCorrectionCount, 0);
  for (const { sourceId } of first.sources) {
    assert.equal(checkpointKey(sourceId), reportCheckpointKey(sourceId));
    assert.ok(checkpoints.has(reportCheckpointKey(sourceId)));
  }
  const replay = await seedEuPublicSafetyReports();
  assert.equal(validate(replay), true);
  assert.equal(replay.updatedCorrectionCount, 0);
  assert.equal(replay.storedCount, 0);
  const oldDay = hashes.get(reportDayBucketKey('2026-12-13'))!;
  assert.equal(JSON.parse([...oldDay.values()][0]!).title, 'Intervention policière validée');
  xml = bfmtvFeed(now);
  failDelete = true;
  const hdelFailSummary = await seedEuPublicSafetyReports();
  assert.equal(hdelFailSummary.sources.find(s => s.sourceId === source.sourceId)?.status, 'write-error');
  assert.equal(JSON.parse(checkpoints.get(reportCheckpointKey(source.sourceId))!).lastErrorCode, 'WRITE_ERROR');
  assert.equal(oldDay.size, 1);
  failDelete = false;
  assert.equal((await seedEuPublicSafetyReports()).updatedCorrectionCount, 0);
  assert.equal(oldDay.size, 0);
  checkpoints.delete(reportCheckpointKey(source.sourceId));
  const current = hashes.get(reportDayBucketKey('2026-12-14'))!;
  assert.equal(JSON.parse([...current.values()][0]!).revision, 2);
  const reportId = [...current.keys()][0]!;
  const filler = reportId.split(':')[0] + ':filler';
  current.set(filler, 'x'.repeat(SOURCE_BYTES));
  xml = xml.replace('Intervention policière validée', 'Intervention policière corrigée');
  assert.equal((await seedEuPublicSafetyReports()).storageBudgetRejected, 1);
  const { store } = createFaultInjectableStore();
  store.hgetAll = async key => Object.fromEntries(hashes.get(key) ?? []);
  const readArchive = () => readRetainedReports({}, store, { nowMs: now, revokedRead: { readable: true, urls: new Set() } });
  assert.equal((await readArchive()).state, 'partial', 'the older revision cannot fill the gap');
  current.delete(filler);
  assert.equal((await seedEuPublicSafetyReports()).updatedCorrectionCount, 1);
  assert.equal((await readArchive()).state, 'complete');
  xml = '<rss><channel><item><title>Undated</title><link>https://www.bfmtv.com/x</link></item></channel></rss>';
  const edge = await runScheduledReportIngestion([source], async () => ({ ok: true, xml }),
    createFaultInjectableStore().store, { nowMs: now, revokedRead: { readable: true, urls: new Set() } });
  assert.equal(edge.sources[0]?.status, 'malformed');
  assert.equal(edge.inputCount, 1);
  assert.equal(edge.rejectedCount, 1);
  assert.equal(edge.rejectedByReason.missing_date, 1);
  checkpoints.clear();
  xml = bfmtvFeed(now).replace('</rss>', '');
  const truncated = await seedEuPublicSafetyReports();
  assert.ok(truncated.inputCount > 0);
  assert.equal(truncated.inputCount, truncated.rejectedCount);
  xml = '<rss><channel><item><title>Undated</title><link>https://www.bfmtv.com/x</link></item></channel></rss>';
  checkpoints.clear();
  assert.equal(validate(await seedEuPublicSafetyReports()), false);
  assert.equal(JSON.parse(checkpoints.get(reportCheckpointKey(source.sourceId))!).lastSuccessAt, null);
});

it('isolates source budgets, releases stale bytes on replay and preserves Railway backoff during capture', async () => {
  const nowMs = Date.parse('2026-12-14T12:00:00Z');
  const { store, hashes, checkpoints } = createFaultInjectableStore();
  const ici = getEuPublicSafetySource('ICI (France Bleu)')!;
  const other = getEuPublicSafetySource('Nice-Matin')!;
  const opts = { nowMs, revokedRead: { readable: true, urls: new Set<string>() } };
  const rows = (source: EuPublicSafetySourceSpec, label: string) =>
    parseFeedReportsForRetention(buildFeedXml(source.allowedLinkHosts[0]!, 1, nowMs, label), source, opts).candidates;
  const first = rows(ici, 'first');
  await ingestReports({ sourceId: ici.sourceId, candidates: first }, store, opts);
  const today = reportDayBucketKey('2026-12-14');
  const [[id, raw]] = [...hashes.get(today)!] as [[string, string]];
  const size = Buffer.byteLength(id + raw);
  const limited = { ...opts, storageBudgetBytes: size + 100 };
  const blocked = await ingestReports({ sourceId: ici.sourceId, candidates: rows(ici, 'second') }, store, limited);
  assert.equal(blocked.reconciliation.rejectedByReason.storage_budget, 1);
  assert.equal((await readRetainedReports({}, store, opts)).state, 'partial');
  const independent = await ingestReports({ sourceId: other.sourceId, candidates: rows(other, 'third') }, store, limited);
  assert.equal(independent.reconciliation.storedCount, 1);
  assert.equal((await readRetainedReports({}, store, opts)).state, 'partial');
  assert.equal((await readRetainedReports({ sourceIds: [other.sourceId] }, store, opts)).state, 'complete');
  assert.equal((await readRetainedReports({}, store, { ...opts, nowMs: nowMs + 7 * 86400000 })).state, 'complete');

  const tomorrow = reportDayBucketKey('2026-12-15');
  hashes.set(tomorrow, new Map([[id, JSON.stringify({ ...JSON.parse(raw), revision: 2, sourcePublishedAt: nowMs + 86400000 })]]));
  const failure = { ...blocked.checkpoint, retryAfterMs: 300000, lastErrorCode: 'HTTP_503', consecutiveFailures: 1 };
  checkpoints.set(ici.sourceId, failure);
  const replay = await ingestReports({ sourceId: ici.sourceId, candidates: rows(ici, 'second') }, store,
    { ...limited, nowMs: nowMs + 86400000, captureOnly: true });
  assert.equal(replay.reconciliation.storedCount, 1);
  assert.equal(hashes.get(today)?.has(id), false);
  assert.equal((await readRetainedReports({}, store, opts)).state, 'complete');
  await ingestReports({ sourceId: ici.sourceId, candidates: rows(ici, 'fourth') }, store,
    { ...limited, captureOnly: true, storageBudgetBytes: 1 });
  assert.equal((await readRetainedReports({}, store, opts)).storageBudgetRejected, 1);
  assert.deepEqual(checkpoints.get(ici.sourceId), failure);
  assert.deepEqual(await store.getLastRunMetrics?.(), independent.reconciliation);
});

for (const disabled of [false, true]) {
  it(`real Redis enforces independent retention deadlines (field expiry disabled: ${disabled})`, async t => {
    const cli = process.env.REDIS_CLI_BIN || 'redis-cli';
    const server = process.env.REDIS_SERVER_BIN || 'redis-server';
    if ([cli, server].some(bin => spawnSync(bin, ['--version']).status !== 0)) {
      return t.skip('redis-server and redis-cli required');
    }
    const dir = mkdtempSync(join(tmpdir(), 'reports-'));
    const socket = join(dir, 'redis.sock');
    t.after(() => {
      spawnSync(cli, ['-s', socket, 'SHUTDOWN', 'NOSAVE']);
      rmSync(dir, { recursive: true, force: true });
    });
    const redis = (...args: Array<string | number>) => execFileSync(cli, ['-s', socket, '--raw', ...args.map(String)], { encoding: 'utf8' }).trim();
    async function start(hideExpiry: boolean) {
      execFileSync(server, ['--port', '0', '--unixsocket', socket, '--save', '', '--appendonly', 'no',
        ...(hideExpiry ? ['--rename-command', 'HPEXPIREAT', ''] : []),
        '--daemonize', 'yes', '--pidfile', join(dir, 'pid'), '--logfile', join(dir, 'log')]);
      for (let i = 0; i < 50 && spawnSync(cli, ['-s', socket, 'PING']).status !== 0; i++) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
    await start(false);
    if (disabled && redis('COMMAND', 'INFO', 'HPEXPIREAT')) {
      redis('SHUTDOWN', 'NOSAVE');
      await start(true);
    }
    const key = 'day';
    const early = Date.now() + 60000;
    const late = early + 3600000;
    const result = redis(...writeReportsCommand(key, [['a:1', 'first', early], ['a:2', 'second', late]]));
    if (disabled || !redis('COMMAND', 'INFO', 'HPEXPIREAT')) {
      assert.notEqual(result, '1');
      assert.equal(redis('HLEN', key), '0');
      return;
    }
    assert.equal(result, '1');
    assert.equal(redis('HPEXPIRETIME', key, 'FIELDS', 2, 'a:1', 'a:2'), [early, late].join('\n'));
    assert.equal(redis('PTTL', key), '-1');
    redis('HSET', key, 'b:1', 'separate');
    assert.equal(redis(...readReportsCommand(key, 'b:')), 'b:1\nseparate');
    redis('EVAL', "redis.call('HSET', KEYS[1], 'a:3', string.rep('x', 420000))", 1, key);
    assert.match(redis(...readReportsCommand(key, 'a:')), /too large/);
    assert.match(redis(...writeReportsCommand(key, [['a:4', 'extra', late]])), /budget exceeded/);
    assert.equal(redis(...writeReportsCommand(key, [['b:2', 'independent', late]])), '1');
  });
}

it('publishes a refresh while archive capture waits for fresh revocations without nested waitUntil', { timeout: 3000 }, async t => {
  const { createRedisFetch } = await import('./helpers/fake-upstash-redis.mts');
  const { runWithUsageScope } = await import('../server/_shared/usage.ts');
  const { __resetRevocationMemoForTest, readRevokedUrlSet } = await import('../server/_shared/digest-revocations.ts');
  const { refreshFeedCache } = await import('../server/worldmonitor/news/v1/list-feed-digest.ts');
  const env = process.env;
  process.env = { ...env, UPSTASH_REDIS_REST_URL: 'https://redis.example', UPSTASH_REDIS_REST_TOKEN: 'test' };
  delete process.env.LOCAL_API_MODE;
  __resetRevocationMemoForTest();
  t.after(() => { process.env = env; __resetRevocationMemoForTest(); });
  const source = getEuPublicSafetySource('ICI (France Bleu)')!;
  const feed = { name: source.sourceId, url: source.feedUrl, lang: 'fr' };
  const xml = buildFeedXml('www.ici.fr', 1, Date.now() - 60000, 'revoked');
  const redis = createRedisFetch({});
  const pending = Promise.withResolvers<Response>();
  const secondReadStarted = Promise.withResolvers<void>();
  const tasks: Promise<unknown>[] = [];
  let reads = 0;
  let archiveCommands = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === feed.url) return new Response(xml);
    if (url.endsWith('/pipeline')) {
      const [[verb]] = JSON.parse(String(init.body));
      if (verb === 'SMEMBERS') {
        if (++reads === 1) return Response.json([{ result: [] }]);
        secondReadStarted.resolve();
        return pending.promise;
      }
      if (verb === 'EVAL') archiveCommands++;
    }
    return redis.fetchImpl(url, init);
  });
  await readRevokedUrlSet();
  const refreshPromise = runWithUsageScope({
    ctx: { waitUntil: task => { tasks.push(task); } }, requestId: 'test', customerId: null, route: 'test', tier: 0,
  }, () => refreshFeedCache(feed, 'full', parseRssXml(xml, feed, 'full')!));
  await secondReadStarted.promise;
  // writeFeedParse must already have published the refreshed feed before archive capture awaits revocations
  assert.equal(redis.redis.has(rssFeedCacheKey('full', feed.url)), true);
  assert.equal(tasks.length, 0, 'background refresh must await retention inline rather than nesting ctx.waitUntil');
  pending.resolve(Response.json([{ result: ['https://www.ici.fr/actualites/revoked-incident-1'] }]));
  const outcome = await refreshPromise;
  assert.equal(outcome, 'updated');
  assert.equal(reads, 2);
  assert.equal(archiveCommands, 0);
});

describe('Report retention hardening regression suite', () => {
  it('createRedisReportRetentionStore round-trips EVAL/hgetAllBatch/HDEL/checkpoints with raw=true unprefixed keys and throws on errors', async (t) => {
    const { __resetKeyPrefixCacheForTests } = await import('../server/_shared/redis.ts');
    const env = process.env;
    process.env = {
      ...env,
      UPSTASH_REDIS_REST_URL: 'https://redis.unit.invalid',
      UPSTASH_REDIS_REST_TOKEN: 'tok-unit',
      VERCEL_ENV: 'preview',
      VERCEL_GIT_COMMIT_SHA: 'deadbeef1234',
    };
    delete process.env.LOCAL_API_MODE;
    __resetKeyPrefixCacheForTests();
    t.after(() => {
      process.env = env;
      __resetKeyPrefixCacheForTests();
    });

    const hashes = new Map<string, Map<string, string>>();
    const kv = new Map<string, string>();
    const seenKeys: string[] = [];
    let forceError: string | null = null;

    t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
      if (url.startsWith('https://redis.unit.invalid/get/')) {
        const key = decodeURIComponent(url.slice('https://redis.unit.invalid/get/'.length));
        seenKeys.push(key);
        return Response.json({ result: kv.get(key) ?? null });
      }
      if (url === 'https://redis.unit.invalid/') {
        const cmd = JSON.parse(String(init?.body)) as string[];
        seenKeys.push(cmd[1]!);
        if (forceError) return Response.json({ error: forceError });
        if (cmd[0] === 'SET') {
          kv.set(cmd[1]!, cmd[2]!);
          return Response.json({ result: 'OK' });
        }
        return Response.json({ result: null });
      }
      if (url === 'https://redis.unit.invalid/pipeline') {
        const commands = JSON.parse(String(init?.body)) as Array<Array<string | number>>;
        return Response.json(commands.map((cmd) => {
          const op = String(cmd[0]);
          if (forceError) return { error: forceError };
          if (op === 'EVAL') {
            const script = String(cmd[1]);
            const key = String(cmd[3]);
            seenKeys.push(key);
            if (script.includes('return rows')) {
              const prefix = String(cmd[4] ?? '');
              const rows: string[] = [];
              for (const [f, v] of (hashes.get(key) ?? new Map()).entries()) {
                if (f.startsWith(prefix)) rows.push(f, v);
              }
              return { result: rows };
            }
            const bucket = hashes.get(key) ?? new Map<string, string>();
            for (let i = 4; i < cmd.length; i += 3) {
              bucket.set(String(cmd[i]), String(cmd[i + 1]));
            }
            hashes.set(key, bucket);
            return { result: 1 };
          }
          if (op === 'HDEL') {
            const key = String(cmd[1]);
            seenKeys.push(key);
            const bucket = hashes.get(key);
            let removed = 0;
            for (const f of cmd.slice(2)) {
              if (bucket?.delete(String(f))) removed++;
            }
            return { result: removed };
          }
          return { error: `unexpected op ${op}` };
        }));
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const store = createRedisReportRetentionStore();
    const day1 = reportDayBucketKey('2026-12-13');
    const day2 = reportDayBucketKey('2026-12-14');
    const deadline = Date.parse('2026-12-21T00:00:00Z');

    await store.hsetChunk(day1, [['src:1', '{"id":1}', deadline]]);
    await store.hsetChunk(day2, [['src:2', '{"id":2}', deadline], ['other:3', '{"id":3}', deadline]]);

    assert.deepEqual(await store.hgetAll(day1, 'src:'), { 'src:1': '{"id":1}' });
    assert.deepEqual(await store.hgetAllBatch!([day1, day2], 'src:'), [
      { 'src:1': '{"id":1}' },
      { 'src:2': '{"id":2}' },
    ]);
    assert.equal(await store.hdel(day2, ['src:2']), 1);
    assert.deepEqual(await store.hgetAll(day2, 'src:'), {});

    const cp: IngestionCheckpoint = {
      sourceId: 'CERT-FR',
      lastRunAt: 1000,
      lastSuccessAt: 1000,
      lastPublishedAt: 900,
      consecutiveFailures: 0,
      retryAfterMs: 0,
      lagMs: 100,
      lastErrorCode: null,
    };
    await store.setCheckpoint(cp, 3600);
    assert.deepEqual(await store.getCheckpoint('CERT-FR'), cp);

    const metrics: IngestionReconciliation = {
      runId: 'r-1',
      startedAt: 1000,
      finishedAt: 1100,
      latencyMs: 100,
      inputCount: 2,
      rejectedCount: 0,
      rejectedByReason: {
        missing_date: 0,
        future_date: 0,
        expired_age: 0,
        malformed: 0,
        disallowed_link: 0,
        revoked: 0,
        backfill_limit: 0,
        rights_ineligible: 0,
        storage_budget: 0,
      },
      duplicateCount: 0,
      updatedCorrectionCount: 0,
      storedCount: 2,
      upstreamFetchCount: 1,
    };
    await store.setLastRunMetrics!(metrics, 3600);
    assert.deepEqual(await store.getLastRunMetrics!(), metrics);

    // Every single Redis key must remain unprefixed under preview VERCEL_ENV (raw=true default)
    assert.ok(seenKeys.length > 0);
    assert.ok(seenKeys.every((k) => !k.startsWith('preview:')), `expected unprefixed keys, got: ${seenKeys.join(', ')}`);

    // Error propagation checks
    forceError = 'ERR simulated';
    await assert.rejects(() => store.hgetAll(day1), /Redis report read failed/);
    await assert.rejects(() => store.hgetAllBatch!([day1, day2]), /Redis report read failed/);
    await assert.rejects(() => store.hsetChunk(day1, [['src:1', '{}', deadline]]), /Redis HSET chunk failed/);
    await assert.rejects(() => store.hdel(day1, ['src:1']), /Redis HDEL failed/);
    await assert.rejects(() => store.setCheckpoint(cp, 3600), /Redis checkpoint SET failed/);
  });

  it('fetchAndParseRss captures unrevoked pre-cap EU public safety items and awaits inline when awaitRetention is true', async (t) => {
    const { createRedisFetch } = await import('./helpers/fake-upstash-redis.mts');
    const { runWithUsageScope } = await import('../server/_shared/usage.ts');
    const { __resetRevocationMemoForTest } = await import('../server/_shared/digest-revocations.ts');
    const { fetchAndParseRss } = await import('../server/worldmonitor/news/v1/list-feed-digest.ts');
    const env = process.env;
    process.env = { ...env, UPSTASH_REDIS_REST_URL: 'https://redis.capture.invalid', UPSTASH_REDIS_REST_TOKEN: 'test' };
    delete process.env.RSS_FEED_COMPRESSION;
    delete process.env.LOCAL_API_MODE;
    __resetRevocationMemoForTest();
    t.after(() => { process.env = env; __resetRevocationMemoForTest(); });

    const source = getEuPublicSafetySource('La Dépêche du Midi')!;
    const feed = { name: source.sourceId, url: source.feedUrl, lang: 'fr' };
    const now = Date.now();
    const xml = buildFeedXml('www.ladepeche.fr', 8, now - 60_000, 'PreCap');
    const redis = createRedisFetch({});
    const retainedByField = new Map<string, string>();
    const waitUntilTasks: Promise<unknown>[] = [];

    t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
      if (url === feed.url) return new Response(xml);
      if (url.endsWith('/pipeline')) {
        const commands = JSON.parse(String(init?.body)) as Array<Array<string | number>>;
        return Response.json(commands.map((cmd) => {
          const op = String(cmd[0]);
          if (op === 'SMEMBERS') return { result: [] };
          if (op === 'EVAL') {
            const script = String(cmd[1]);
            if (script.includes('return rows')) {
              return { result: [...retainedByField.entries()].flat() };
            }
            for (let i = 4; i < cmd.length; i += 3) {
              retainedByField.set(String(cmd[i]), String(cmd[i + 1]));
            }
            return { result: 1 };
          }
          return { result: 0 };
        }));
      }
      return redis.fetchImpl(url, init);
    });

    // Foreground call: schedules retention via ctx.waitUntil, caps digest at ITEMS_PER_FEED=5, retains all 8
    const result = await runWithUsageScope(
      { ctx: { waitUntil: (task) => { waitUntilTasks.push(task); } }, requestId: 'fg', customerId: null, route: 'test', tier: 0 },
      () => fetchAndParseRss(feed, 'full', new AbortController().signal),
    );
    assert.equal(result.items.length, ITEMS_PER_FEED);
    assert.equal(waitUntilTasks.length, 1);
    await Promise.all(waitUntilTasks);
    assert.equal(retainedByField.size, 8);
    for (const json of retainedByField.values()) {
      assert.equal(JSON.parse(json).retainedFrom, 'beyond-feed-cap');
    }

    // Background probe call ({ awaitRetention: true }): awaits retention inline with zero nested waitUntil
    redis.redis.clear();
    retainedByField.clear();
    waitUntilTasks.length = 0;
    const probeResult = await runWithUsageScope(
      { ctx: { waitUntil: (task) => { waitUntilTasks.push(task); } }, requestId: 'probe', customerId: null, route: 'test', tier: 0 },
      () => fetchAndParseRss(feed, 'full', new AbortController().signal, { awaitRetention: true }),
    );
    assert.equal(probeResult.items.length, ITEMS_PER_FEED);
    assert.equal(waitUntilTasks.length, 0, 'awaitRetention must not call nested ctx.waitUntil');
    assert.equal(retainedByField.size, 8);
  });

  it('promotes beyond-feed-cap to scheduled-ingestion preserving revision and never downgrades scheduled-ingestion rows', async (t) => {
    const nowMs = Date.parse('2026-12-14T15:00:00Z');
    const source = getEuPublicSafetySource('ICI (France Bleu)')!;
    const xml = buildFeedXml('www.ici.fr', 1, nowMs - 60_000, 'Promo');
    const { store } = createFaultInjectableStore();
    const revokedRead = { readable: true, urls: new Set<string>() };

    // 1. Edge pre-cap capture writes retainedFrom='beyond-feed-cap' at revision 1
    const edgeParsed = parseFeedReportsForRetention(xml, source, { nowMs, retainedFrom: 'beyond-feed-cap' });
    const edgeIngest = await ingestReports(
      { sourceId: source.sourceId, candidates: edgeParsed.candidates, inputCount: 1 },
      store,
      { nowMs, revokedRead, captureOnly: true },
    );
    assert.equal(edgeIngest.reconciliation.storedCount, 1);
    const afterEdge = await readRetainedReports({ sourceIds: [source.sourceId] }, store, { nowMs, revokedRead });
    assert.equal(afterEdge.reports[0]!.retainedFrom, 'beyond-feed-cap');
    assert.equal(afterEdge.reports[0]!.revision, 1);

    // 2. Scheduled ingestion with identical content promotes to 'scheduled-ingestion' WITHOUT bumping revision
    const schedParsed = parseFeedReportsForRetention(xml, source, { nowMs: nowMs + 60_000, retainedFrom: 'scheduled-ingestion' });
    const promoIngest = await ingestReports(
      { sourceId: source.sourceId, candidates: schedParsed.candidates, inputCount: 1 },
      store,
      { nowMs: nowMs + 60_000, revokedRead },
    );
    assert.equal(promoIngest.reconciliation.updatedCorrectionCount, 1);
    assert.equal(promoIngest.reconciliation.duplicateCount, 0);
    const afterPromo = await readRetainedReports({ sourceIds: [source.sourceId] }, store, { nowMs: nowMs + 60_000, revokedRead });
    assert.equal(afterPromo.reports[0]!.retainedFrom, 'scheduled-ingestion');
    assert.equal(afterPromo.reports[0]!.revision, 1);

    // 3. Subsequent Edge captureOnly replay with identical content is skipped as duplicate
    const edgeDup = await ingestReports(
      { sourceId: source.sourceId, candidates: edgeParsed.candidates, inputCount: 1 },
      store,
      { nowMs: nowMs + 120_000, revokedRead, captureOnly: true },
    );
    assert.equal(edgeDup.reconciliation.duplicateCount, 1);
    assert.equal(edgeDup.reconciliation.updatedCorrectionCount, 0);

    // 4. Subsequent Edge captureOnly correction updates title & revision=2 while PRESERVING 'scheduled-ingestion'
    const correctedXml = xml.replace('Promo Incident critique numéro 1', 'RECTIFICATIF Promo Incident critique numéro 1');
    const edgeCorrParsed = parseFeedReportsForRetention(correctedXml, source, {
      nowMs: nowMs + 180_000,
      retainedFrom: 'beyond-feed-cap',
    });
    const edgeCorr = await ingestReports(
      { sourceId: source.sourceId, candidates: edgeCorrParsed.candidates, inputCount: 1 },
      store,
      { nowMs: nowMs + 180_000, revokedRead, captureOnly: true },
    );
    assert.equal(edgeCorr.reconciliation.updatedCorrectionCount, 1);
    const afterEdgeCorr = await readRetainedReports({ sourceIds: [source.sourceId] }, store, { nowMs: nowMs + 180_000, revokedRead });
    assert.equal(afterEdgeCorr.reports[0]!.revision, 2);
    assert.equal(afterEdgeCorr.reports[0]!.retainedFrom, 'scheduled-ingestion', 'captureOnly correction must never downgrade scheduled-ingestion');

    // 5. Railway seeder also promotes beyond-feed-cap -> scheduled-ingestion while preserving revision
    const { seedEuPublicSafetyReports } = await import('../scripts/seed-eu-public-safety-reports.mjs');
    t.mock.method(Date, 'now', () => nowMs + 300_000);
    const env = process.env;
    process.env = { ...env, PROXY_URL: '', UPSTASH_REDIS_REST_URL: 'https://redis.promo.invalid', UPSTASH_REDIS_REST_TOKEN: 'test' };
    t.after(() => { process.env = env; });
    const dayKey = reportDayBucketKey('2026-12-14');
    const existingEdgeRow = {
      ...afterEdge.reports[0]!,
      revision: 3,
      retainedFrom: 'beyond-feed-cap',
    };
    const hashes = new Map<string, Map<string, string>>([
      [dayKey, new Map([[existingEdgeRow.reportId, JSON.stringify(existingEdgeRow)]])],
    ]);
    t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
      if (url === source.feedUrl) return new Response(xml);
      if (url !== 'https://redis.promo.invalid/pipeline') return new Response(null, { status: 503 });
      const commands = JSON.parse(String(init?.body)) as Array<Array<string | number>>;
      return Response.json(commands.map((cmd) => {
        const op = String(cmd[0]);
        if (op === 'GET') return { result: null };
        if (op === 'SET') return { result: 'OK' };
        if (op === 'SMEMBERS') return { result: [] };
        if (op === 'EVAL' && String(cmd[1]).includes('return rows')) {
          return { result: [...(hashes.get(String(cmd[3])) ?? [])].flat() };
        }
        if (op === 'EVAL') {
          const bucket = hashes.get(String(cmd[3])) ?? new Map();
          for (let i = 4; i < cmd.length; i += 3) bucket.set(String(cmd[i]), String(cmd[i + 1]));
          hashes.set(String(cmd[3]), bucket);
          return { result: 1 };
        }
        return { result: 0 };
      }));
    });
    const seedRes = await seedEuPublicSafetyReports();
    assert.equal(seedRes.updatedCorrectionCount, 1);
    const promoted = JSON.parse(hashes.get(dayKey)!.get(existingEdgeRow.reportId)!);
    assert.equal(promoted.retainedFrom, 'scheduled-ingestion');
    assert.equal(promoted.revision, 3, 'promotion in Railway seeder must preserve existing.revision');
  });

  it('retains 5-6 day old reports under default maxAgeMs instead of cutting off at 96h', () => {
    const nowMs = Date.parse('2026-12-14T15:00:00Z');
    const dayMs = 24 * 60 * 60 * 1000;
    const source = getEuPublicSafetySource('CERT-FR')!;
    const xml = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel>
      <item>
        <title>Rapport âgé de 5 jours</title>
        <link>https://www.cert.cyber.gouv.fr/alerte/5d</link>
        <pubDate>${new Date(nowMs - 5 * dayMs).toUTCString()}</pubDate>
      </item>
      <item>
        <title>Rapport âgé de 6 jours</title>
        <link>https://www.cert.cyber.gouv.fr/alerte/6d</link>
        <pubDate>${new Date(nowMs - 6 * dayMs).toUTCString()}</pubDate>
      </item>
      <item>
        <title>Rapport expiré de 8 jours</title>
        <link>https://www.cert.cyber.gouv.fr/alerte/8d</link>
        <pubDate>${new Date(nowMs - 8 * dayMs).toUTCString()}</pubDate>
      </item>
    </channel></rss>`;

    const parsed = parseFeedReportsForRetention(xml, source, { nowMs });
    assert.equal(parsed.candidates.length, 2);
    assert.deepEqual(
      parsed.candidates.map((c) => c.canonicalUrl),
      ['https://www.cert.cyber.gouv.fr/alerte/5d', 'https://www.cert.cyber.gouv.fr/alerte/6d'],
    );
    assert.equal(parsed.rejectedByReason.expired_age, 1);

    assert.equal(parseSourceTimestamp(new Date(nowMs - 6 * dayMs).toUTCString(), nowMs).ok, true);
    assert.deepEqual(parseSourceTimestamp(new Date(nowMs - 8 * dayMs).toUTCString(), nowMs), {
      ok: false,
      reason: 'expired_age',
    });
  });

  it('routes Sud Ouest and Nice-Matin via France and checks each redirect before proxying', async t => {
    const { fetchFeedXml } = await import('../scripts/seed-eu-public-safety-reports.mjs');
    const { default: proxy } = await import('../scripts/_proxy-utils.cjs');
    const env = process.env;
    process.env = { ...env, PROXY_URL: 'https://fixture:pass@gate.decodo.com:10001' };
    t.after(() => { process.env = env; });
    const signal = new AbortController().signal;
    const source = getEuPublicSafetySource('Sud Ouest')!;
    const direct = t.mock.method(globalThis, 'fetch', async () => new Response('direct'));
    const tunnel = t.mock.method(proxy, 'proxyFetch', async (url, config, options) => {
      assert.equal(config.auth, 'user-fixture-country-fr:pass');
      assert.ok(options.signal instanceof AbortSignal);
      assert.equal(options.signal.aborted, false);
      assert.equal(options.maxResponseBytes, 1_500_000);
      assert.equal(options.truncateAtLimit, true);
      if (url === source.feedUrl) return { status: 302, location: '/next' };
      return { ok: true, status: 200, buffer: Buffer.from('<rss/>') };
    });
    const read = () => fetchFeedXml(source.feedUrl, signal, source.allowedLinkHosts);
    assert.deepEqual(await read(), { ok: true, xml: '<rss/>' });
    assert.equal(tunnel.mock.callCount(), 2);
    const nice = getEuPublicSafetySource('Nice-Matin')!;
    assert.deepEqual(await fetchFeedXml(nice.feedUrl, signal, nice.allowedLinkHosts), { ok: true, xml: '<rss/>' });
    assert.equal(tunnel.mock.callCount(), 3);
    tunnel.mock.mockImplementation(async () => ({ status: 302, location: 'https://example.org/feed' }));
    assert.deepEqual(await read(), { ok: false, errorCode: 'DISALLOWED_REDIRECT' });
    assert.equal(tunnel.mock.callCount(), 4);
    assert.equal(direct.mock.callCount(), 0);
    assert.equal((await fetchFeedXml('https://www.ici.fr/rss', signal)).xml, 'direct');
    delete process.env.PROXY_URL;
    assert.equal((await read()).xml, 'direct');
  });

  it('rotates Decodo FR exits on Nice-Matin/Sud Ouest 406/403/5xx/tunnel failures and fails fast on 404 or gateway auth errors', async t => {
    const { fetchFeedXml } = await import('../scripts/seed-eu-public-safety-reports.mjs');
    const { default: proxy } = await import('../scripts/_proxy-utils.cjs');
    const env = process.env;
    process.env = { ...env, PROXY_URL: 'https://fixture:pass@gate.decodo.com:10001' };
    t.after(() => { process.env = env; });
    const nice = getEuPublicSafetySource('Nice-Matin')!;
    const sud = getEuPublicSafetySource('Sud Ouest')!;
    const signal = new AbortController().signal;

    // 1. 406 on exit 0 -> tunnel timeout on exit 1 -> 200 on exit 2 (distinct sticky ports + split timeout budget)
    const ports: number[] = [];
    const timeouts: number[] = [];
    const tunnel = t.mock.method(proxy, 'proxyFetch', async (_url, config, options) => {
      ports.push(config.port);
      timeouts.push(options.timeoutMs);
      assert.equal(config.auth, 'user-fixture-country-fr:pass');
      assert.equal(options.headers['Accept-Language'], 'fr-FR,fr;q=0.9');
      if (ports.length === 1) return { ok: false, status: 406, location: '' };
      if (ports.length === 2) throw new Error('CONNECT tunnel timeout');
      return { ok: true, status: 200, buffer: Buffer.from('<rss><channel/></rss>') };
    });
    const recovered = await fetchFeedXml(nice.feedUrl, signal, nice.allowedLinkHosts, undefined, {
      firstProxyExit: 10,
      timeoutMs: 15_000,
    });
    assert.deepEqual(recovered, { ok: true, xml: '<rss><channel/></rss>' });
    assert.deepEqual(ports, [10011, 10012, 10013]);
    assert.ok(timeouts[0]! <= 5000, `first exit should share budget, got ${timeouts[0]}`);
    assert.ok(timeouts[1]! <= 7500, `second exit should share budget, got ${timeouts[1]}`);

    // 2. Exhausted 406 across all 3 exits returns HTTP_406
    tunnel.mock.resetCalls();
    const exhaustedPorts: number[] = [];
    tunnel.mock.mockImplementation(async (_url, config) => {
      exhaustedPorts.push(config.port);
      return { ok: false, status: 406, location: '' };
    });
    const exhausted = await fetchFeedXml(nice.feedUrl, signal, nice.allowedLinkHosts, undefined, { firstProxyExit: 20 });
    assert.deepEqual(exhausted, { ok: false, errorCode: 'HTTP_406' });
    assert.deepEqual(exhaustedPorts, [10021, 10022, 10023]);

    // 3. Invalid status 0 does not throw RangeError and recovers on next exit
    tunnel.mock.resetCalls();
    let zeroAttempt = 0;
    tunnel.mock.mockImplementation(async () => {
      zeroAttempt += 1;
      if (zeroAttempt === 1) return { ok: false, status: 0, location: '' };
      return { ok: true, status: 200, buffer: Buffer.from('<rss/>') };
    });
    assert.deepEqual(await fetchFeedXml(sud.feedUrl, signal, sud.allowedLinkHosts, undefined, { firstProxyExit: 30 }), {
      ok: true,
      xml: '<rss/>',
    });
    assert.equal(tunnel.mock.callCount(), 2);

    // 4. Non-retryable 404 fails fast on first exit
    tunnel.mock.resetCalls();
    tunnel.mock.mockImplementation(async () => ({ ok: false, status: 404, location: '' }));
    assert.deepEqual(await fetchFeedXml(sud.feedUrl, signal, sud.allowedLinkHosts, undefined, { firstProxyExit: 40 }), {
      ok: false,
      errorCode: 'HTTP_404',
    });
    assert.equal(tunnel.mock.callCount(), 1);

    // 5. Gateway-level 407 proxy auth rejection fails fast without burning retries
    tunnel.mock.resetCalls();
    tunnel.mock.mockImplementation(async () => {
      throw Object.assign(new Error('Proxy CONNECT: HTTP/1.1 407 Proxy Auth Required'), {
        status: 407,
        proxyConnect: true,
      });
    });
    assert.deepEqual(await fetchFeedXml(nice.feedUrl, signal, nice.allowedLinkHosts, undefined, { firstProxyExit: 50 }), {
      ok: false,
      errorCode: 'FETCH_ERROR',
    });
    assert.equal(tunnel.mock.callCount(), 1);

    // 6. Aborted caller signal stops immediately as TIMEOUT
    tunnel.mock.resetCalls();
    const ac = new AbortController();
    ac.abort(new DOMException('aborted', 'AbortError'));
    assert.deepEqual(await fetchFeedXml(nice.feedUrl, ac.signal, nice.allowedLinkHosts, undefined, { firstProxyExit: 60 }), {
      ok: false,
      errorCode: 'TIMEOUT',
    });
    assert.equal(tunnel.mock.callCount(), 0);

    // 7. A slow CONNECT + stalled response is capped as a single per-attempt deadline via combined AbortSignal,
    // preserving budget for the next exit to recover instead of starving retries.
    tunnel.mock.resetCalls();
    const slowPorts: number[] = [];
    tunnel.mock.mockImplementation(async (_url, config, options) => {
      slowPorts.push(config.port);
      if (slowPorts.length === 1) {
        return await new Promise((_resolve, reject) => {
          const onAbort = () => reject(options.signal.reason || new DOMException('timed out', 'TimeoutError'));
          if (options.signal.aborted) return onAbort();
          options.signal.addEventListener('abort', onAbort, { once: true });
        });
      }
      return { ok: true, status: 200, buffer: Buffer.from('<rss><ok/></rss>') };
    });
    const t0 = Date.now();
    const slowRecovered = await fetchFeedXml(nice.feedUrl, new AbortController().signal, nice.allowedLinkHosts, undefined, {
      firstProxyExit: 70,
      timeoutMs: 300,
    });
    const elapsedMs = Date.now() - t0;
    assert.deepEqual(slowRecovered, { ok: true, xml: '<rss><ok/></rss>' });
    assert.deepEqual(slowPorts, [10071, 10072]);
    assert.ok(elapsedMs < 260, `first exit should abort within its ~100ms share, took ${elapsedMs}ms`);

    // 8. Mid-flight caller abort propagates through the combined signal and does not retry
    tunnel.mock.resetCalls();
    const midFlight = new AbortController();
    tunnel.mock.mockImplementation(async (_url, _config, options) => {
      return await new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
        midFlight.abort(new DOMException('caller cancelled', 'AbortError'));
      });
    });
    assert.deepEqual(await fetchFeedXml(nice.feedUrl, midFlight.signal, nice.allowedLinkHosts, undefined, {
      firstProxyExit: 80,
      timeoutMs: 5_000,
    }), { ok: false, errorCode: 'TIMEOUT' });
    assert.equal(tunnel.mock.callCount(), 1);
  });

  it('fetchFeedXml enforces HTTPS redirect allowlist, hop cap, RSS_MAX_BYTES streaming truncation, and AbortError/TimeoutError classification', async (t) => {
    const { fetchFeedXml } = await import('../scripts/seed-eu-public-safety-reports.mjs');

    // 1. Allowed HTTPS redirect succeeds
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      if (url === 'https://www.ici.fr/rss') {
        return new Response(null, { status: 302, headers: { location: 'https://feeds.ici.fr/final.xml' } });
      }
      if (url === 'https://feeds.ici.fr/final.xml') {
        return new Response('<rss><channel></channel></rss>', { status: 200 });
      }
      throw new Error(`unexpected ${url}`);
    });
    const okRedirect = await fetchFeedXml('https://www.ici.fr/rss', new AbortController().signal, ['ici.fr']);
    assert.deepEqual(okRedirect, { ok: true, xml: '<rss><channel></channel></rss>' });

    // 2. Disallowed redirect host -> DISALLOWED_REDIRECT
    t.mock.method(globalThis, 'fetch', async () =>
      new Response(null, { status: 302, headers: { location: 'https://evil.example.com/feed.xml' } }));
    const badHost = await fetchFeedXml('https://www.ici.fr/rss', new AbortController().signal, ['ici.fr']);
    assert.deepEqual(badHost, { ok: false, errorCode: 'DISALLOWED_REDIRECT' });

    // 3. > 3 redirect hops -> REDIRECT_ERROR
    let hops = 0;
    t.mock.method(globalThis, 'fetch', async () =>
      new Response(null, { status: 302, headers: { location: `https://www.ici.fr/hop-${++hops}` } }));
    const tooManyHops = await fetchFeedXml('https://www.ici.fr/rss', new AbortController().signal, ['ici.fr']);
    assert.deepEqual(tooManyHops, { ok: false, errorCode: 'REDIRECT_ERROR' });

    // 4. RSS_MAX_BYTES streaming truncation
    let chunksPushed = 0;
    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunksPushed >= 10) {
          controller.close();
          return;
        }
        chunksPushed++;
        controller.enqueue(new Uint8Array(400_000).fill(65)); // 'A'
      },
    });
    t.mock.method(globalThis, 'fetch', async () => new Response(hugeStream, { status: 200 }));
    const truncated = await fetchFeedXml('https://www.ici.fr/rss', new AbortController().signal, ['ici.fr']);
    assert.equal(truncated.ok, true);
    if (truncated.ok) assert.equal(truncated.xml.length, 1_500_000);

    // 5. AbortError -> TIMEOUT
    t.mock.method(globalThis, 'fetch', async () => {
      throw new DOMException('aborted', 'AbortError');
    });
    assert.deepEqual(await fetchFeedXml('https://www.ici.fr/rss', new AbortController().signal, ['ici.fr']), {
      ok: false,
      errorCode: 'TIMEOUT',
    });

    // 6. TimeoutError (Node 24 AbortSignal.timeout) -> TIMEOUT
    t.mock.method(globalThis, 'fetch', async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    });
    assert.deepEqual(await fetchFeedXml('https://www.ici.fr/rss', new AbortController().signal, ['ici.fr']), {
      ok: false,
      errorCode: 'TIMEOUT',
    });
  });

  it('isolates single-source Redis write failures in seedEuPublicSafetyReports and fails closed on invalid SMEMBERS revocations', async (t) => {
    const { seedEuPublicSafetyReports, validate } = await import('../scripts/seed-eu-public-safety-reports.mjs');
    const now = Date.parse('2026-12-14T15:00:00Z');
    t.mock.method(Date, 'now', () => now);
    const env = process.env;
    process.env = { ...env, PROXY_URL: '', UPSTASH_REDIS_REST_URL: 'https://redis.iso.invalid', UPSTASH_REDIS_REST_TOKEN: 'test' };
    t.after(() => { process.env = env; });

    const failingSource = getEuPublicSafetySource('CERT-FR')!;
    const healthySource = getEuPublicSafetySource('ICI (France Bleu)')!;
    const failingXml = buildFeedXml('www.cert.cyber.gouv.fr', 1, now - 60_000, 'CertFail');
    const healthyXml = buildFeedXml('www.ici.fr', 1, now - 60_000, 'IciOk');
    const checkpoints = new Map<string, string>();
    const hashes = new Map<string, Map<string, string>>();
    let badRevocations = false;

    t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
      if (url === failingSource.feedUrl) return new Response(failingXml);
      if (url === healthySource.feedUrl) return new Response(healthyXml);
      if (url !== 'https://redis.iso.invalid/pipeline') return new Response(null, { status: 503 });
      const commands = JSON.parse(String(init?.body)) as Array<Array<string | number>>;
      return Response.json(commands.map((cmd) => {
        const op = String(cmd[0]);
        if (op === 'GET') return { result: checkpoints.get(String(cmd[1])) ?? null };
        if (op === 'SET') {
          checkpoints.set(String(cmd[1]), String(cmd[2]));
          return { result: 'OK' };
        }
        if (op === 'SMEMBERS') return { result: badRevocations ? 'corrupted-not-array' : [] };
        if (op === 'EVAL' && String(cmd[1]).includes('return rows')) {
          return { result: [...(hashes.get(String(cmd[3])) ?? [])].flat() };
        }
        if (op === 'EVAL') {
          const field = String(cmd[4] ?? '');
          if (field.startsWith('cert-fr:')) {
            return { error: 'ERR simulated write failure for cert-fr' };
          }
          const bucket = hashes.get(String(cmd[3])) ?? new Map();
          for (let i = 4; i < cmd.length; i += 3) bucket.set(String(cmd[i]), String(cmd[i + 1]));
          hashes.set(String(cmd[3]), bucket);
          return { result: 1 };
        }
        return { result: 0 };
      }));
    });

    // 1. Single-source write failure records failure checkpoint and lets remaining healthy source succeed
    const summary = await seedEuPublicSafetyReports();
    assert.equal(summary.sources.find((s) => s.sourceId === failingSource.sourceId)?.status, 'write-error');
    const failCp = JSON.parse(checkpoints.get(reportCheckpointKey(failingSource.sourceId))!);
    assert.equal(failCp.consecutiveFailures, 1);
    assert.equal(failCp.lastErrorCode, 'WRITE_ERROR');
    assert.equal(summary.sources.find((s) => s.sourceId === healthySource.sourceId)?.status, 'ok');
    assert.equal(summary.storedCount, 1);
    assert.equal(validate(summary), true);

    // 2. Invalid non-array SMEMBERS reply fails closed
    badRevocations = true;
    await assert.rejects(() => seedEuPublicSafetyReports(), /Invalid revocation set/);
  });

  it('decodeHtmlEntities preserves uppercase/lowercase French entities, avoids double-decoding, and rejects surrogates', () => {
    assert.equal(
      decodeHtmlEntities('&Eacute;vacuation &Agrave; l&rsquo;&OElig;il &mdash; &Ccedil;a &AElig;ther &laquo;OK&raquo;'),
      'Évacuation À l’Œil — Ça Æther «OK»',
    );
    assert.equal(
      decodeHtmlEntities('&Egrave;&Ecirc;&Euml;&Acirc;&Ocirc;&Ucirc;&Ugrave;&Icirc;&Iuml;'),
      'ÈÊËÂÔÛÙÎÏ',
    );
    assert.equal(
      decodeHtmlEntities('&eacute;&egrave;&ecirc;&euml;&agrave;&acirc;&ccedil;&ocirc;&ucirc;&ugrave;&icirc;&iuml;&oelig;&aelig;'),
      'éèêëàâçôûùîïœæ',
    );
    // Single-pass: must not double-decode &amp;eacute; or &amp;lt;
    assert.equal(decodeHtmlEntities('&amp;eacute; &amp;lt;script&amp;gt; &amp;#65;'), '&eacute; &lt;script&gt; &#65;');
    // Numeric entities: valid non-BMP decoded; UTF-16 surrogates, zero, and out-of-range rejected
    assert.equal(decodeHtmlEntities('&#x1F6A8; &#65;'), '🚨 A');
    assert.equal(decodeHtmlEntities('&#xD800;&#xDFFF;&#55296;&#57343;'), '&#xD800;&#xDFFF;&#55296;&#57343;');
    assert.equal(decodeHtmlEntities('&#x110000;&#999999999;&#0;'), '&#x110000;&#999999999;&#0;');
    // Unknown and prototype-key names left untouched
    assert.equal(decodeHtmlEntities('&toString;&unknown;'), '&toString;&unknown;');
  });
});
