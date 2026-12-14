import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SOURCE_BYTES, readReportsCommand, writeReportsCommand } from '../scripts/shared/report-retention.mjs';

import {
  getEuPublicSafetySource,
  type EuPublicSafetySourceSpec,
} from '../shared/eu-public-safety-sources.ts';
import {
  reportCheckpointKey,
  ingestReports,
  parseFeedReportsForRetention,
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
  process.env = { ...env };
  t.after(() => { process.env = env; });
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.invalid';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'test';
  const hashes = new Map<string, Map<string, string>>();
  const checkpoints = new Map<string, string>();
  let failDelete = false;
  const readDays = new Set<string>();
  let active = source;
  let xml = bfmtvFeed(now - 86400000);
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === active.feedUrl) return new Response(xml);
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
  await assert.rejects(seedEuPublicSafetyReports(), /interrupted HDEL/);
  failDelete = false;
  assert.equal((await seedEuPublicSafetyReports()).updatedCorrectionCount, 0);
  assert.equal(oldDay.size, 0);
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

it('publishes a refresh while archive capture waits for fresh revocations', { timeout: 3000 }, async t => {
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
  const tasks: Promise<unknown>[] = [];
  let reads = 0;
  let archiveCommands = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === feed.url) return new Response(xml);
    if (url.endsWith('/pipeline')) {
      const [[verb]] = JSON.parse(String(init.body));
      if (verb === 'SMEMBERS') return ++reads === 1 ? Response.json([{ result: [] }]) : pending.promise;
      if (verb === 'EVAL') archiveCommands++;
    }
    return redis.fetchImpl(url, init);
  });
  await readRevokedUrlSet();
  const outcome = await runWithUsageScope({
    ctx: { waitUntil: task => { tasks.push(task); } }, requestId: 'test', customerId: null, route: 'test', tier: 0,
  }, () => refreshFeedCache(feed, 'full', parseRssXml(xml, feed, 'full')!));
  assert.equal(outcome, 'updated');
  assert.equal(reads, 2);
  assert.equal(tasks.length, 1);
  pending.resolve(Response.json([{ result: ['https://www.ici.fr/actualites/revoked-incident-1'] }]));
  await Promise.all(tasks);
  assert.equal(archiveCommands, 0);
});
