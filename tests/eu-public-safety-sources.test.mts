import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  EU_PUBLIC_SAFETY_SOURCES,
  getEuPublicSafetySource,
} from '../shared/eu-public-safety-sources.ts';
import {
  BASE_RETRY_MS,
  canonicalizeReportUrl,
  ingestReports,
  parseFeedReportsForRetention,
  parseSourceTimestamp,
  readRetainedReports,
  runScheduledReportIngestion,
  type IngestionCheckpoint,
  type IngestionReconciliation,
  type RetentionStorageAdapter,
} from '../server/worldmonitor/news/v1/_report-retention.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

function createMemoryRetentionStore(): RetentionStorageAdapter {
  const hashes = new Map<string, Map<string, string>>();
  const checkpoints = new Map<string, IngestionCheckpoint>();
  let lastMetrics: IngestionReconciliation | null = null;
  return {
    async hgetAll(key) {
      const m = hashes.get(key);
      return m ? Object.fromEntries(m.entries()) : {};
    },
    async hsetChunk(key, entries) {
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
}

describe('EU & France public safety sources (#12533)', () => {
  it('registers every approved source across catalog, tiers, outlet profiles, and RSS allowlist', () => {
    const catalog = JSON.parse(readFileSync(join(repoRoot, 'scripts/shared/news-catalog.json'), 'utf8')) as {
      feeds: Array<{ name: string; url: string }>;
    };
    const tiers = JSON.parse(readFileSync(join(repoRoot, 'scripts/shared/source-tiers.json'), 'utf8')) as Record<string, number>;
    const profiles = JSON.parse(readFileSync(join(repoRoot, 'scripts/shared/outlet-profile.json'), 'utf8')) as Record<string, unknown>;
    const allowlist = new Set<string>(
      JSON.parse(readFileSync(join(repoRoot, 'scripts/shared/rss-allowed-domains.json'), 'utf8')) as string[],
    );

    const catalogByName = new Map(catalog.feeds.map((f) => [f.name, f.url]));
    assert.equal(EU_PUBLIC_SAFETY_SOURCES.length, 10);

    for (const spec of EU_PUBLIC_SAFETY_SOURCES) {
      assert.equal(catalogByName.get(spec.sourceId), spec.feedUrl, `${spec.sourceId} must match news-catalog.json`);
      assert.ok(typeof tiers[spec.sourceId] === 'number', `${spec.sourceId} must have a source tier`);
      assert.ok(profiles[spec.sourceId], `${spec.sourceId} must have an outlet profile`);
      const host = new URL(spec.feedUrl).hostname;
      assert.ok(allowlist.has(host), `${host} must be in rss-allowed-domains.json`);
    }
  });

  it('preserves French accents, decodes entities, strips tracking params, and never treats publisher address as event location', async () => {
    const certFr = getEuPublicSafetySource('CERT-FR')!;
    const ouestFrance = getEuPublicSafetySource('Ouest-France')!;
    const nowMs = Date.parse('2026-12-14T15:00:00Z');
    const store = createMemoryRetentionStore();

    const officialXml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel><title>CERT-FR</title>
        <item>
          <title>Vuln&eacute;rabilit&eacute; critique d&apos;ex&eacute;cution &agrave; distance &mdash; &oelig;uvre d&apos;alerte</title>
          <link>https://www.cert.cyber.gouv.fr/alerte/CERTFR-2026-ALE-014/?utm_source=rss&amp;at_medium=lien_RSS</link>
          <guid isPermaLink="false">CERTFR-2026-ALE-014</guid>
          <pubDate>Mon, 14 Dec 2026 14:30:00 +0100</pubDate>
          <description><![CDATA[Alerte de s&eacute;curit&eacute; affectant les &eacute;quipements r&eacute;seau en France.]]></description>
        </item>
      </channel></rss>`;

    const localXml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel><title>Ouest-France</title>
        <item>
          <title>« Incendie à Saint-Nazaire » : évacuation préventive près du port</title>
          <link>https://www.ouest-france.fr/pays-de-la-loire/saint-nazaire-44600/incendie-port?utm_campaign=flux</link>
          <guid>of-article-20261214-01</guid>
          <pubDate>Mon, 14 Dec 2026 13:15:00 GMT</pubDate>
          <description>Les sapeurs-pompiers ont sécurisé le périmètre sans faire de blessé.</description>
        </item>
      </channel></rss>`;

    const officialParsed = parseFeedReportsForRetention(officialXml, certFr, { nowMs });
    const localParsed = parseFeedReportsForRetention(localXml, ouestFrance, { nowMs });

    await ingestReports(
      { sourceId: certFr.sourceId, candidates: officialParsed.candidates, inputCount: officialParsed.inputCount },
      store,
      { nowMs, revokedRead: { readable: true, urls: new Set() } },
    );
    await ingestReports(
      { sourceId: ouestFrance.sourceId, candidates: localParsed.candidates, inputCount: localParsed.inputCount },
      store,
      { nowMs, revokedRead: { readable: true, urls: new Set() } },
    );

    const read = await readRetainedReports({}, store, { nowMs, revokedRead: { readable: true, urls: new Set() } });
    assert.equal(read.state, 'complete');
    assert.equal(read.reports.length, 2);

    const official = read.reports.find((r) => r.sourceId === 'CERT-FR')!;
    const local = read.reports.find((r) => r.sourceId === 'Ouest-France')!;

    assert.equal(official.language, 'fr');
    assert.equal(official.title, "Vulnérabilité critique d'exécution à distance — œuvre d'alerte");
    assert.equal(official.canonicalUrl, 'https://www.cert.cyber.gouv.fr/alerte/CERTFR-2026-ALE-014/');
    assert.equal(official.correctionId, 'CERTFR-2026-ALE-014');
    assert.equal(official.sourcePublishedAt, Date.parse('2026-12-14T13:30:00Z'));
    assert.equal(official.permittedSnippet, 'Alerte de sécurité affectant les équipements réseau en France.');
    assert.equal(official.eventLocation, null);
    assert.deepEqual(official.geographicScope, ['FR']);

    assert.equal(local.language, 'fr');
    assert.equal(local.title, '« Incendie à Saint-Nazaire » : évacuation préventive près du port');
    assert.equal(local.canonicalUrl, 'https://www.ouest-france.fr/pays-de-la-loire/saint-nazaire-44600/incendie-port');
    assert.equal(local.eventLocation, null, 'publisher headquarters (Rennes) must never become eventLocation');
    assert.deepEqual(local.geographicScope, ['FR-BRE', 'FR-PDL', 'FR-NOR']);
  });

  it('handles Europe/Paris winter CET (+0100) and summer CEST (+0200) DST transitions accurately', () => {
    // Winter (CET = UTC+1)
    const winterNow = Date.parse('2026-01-15T12:00:00Z');
    const cetNumeric = parseSourceTimestamp('Thu, 15 Jan 2026 11:30:00 +0100', winterNow);
    const cetAbbrev = parseSourceTimestamp('Thu, 15 Jan 2026 11:30:00 CET', winterNow);
    assert.deepEqual(cetNumeric, { ok: true, timestampMs: Date.parse('2026-01-15T10:30:00Z') });
    assert.deepEqual(cetAbbrev, { ok: true, timestampMs: Date.parse('2026-01-15T10:30:00Z') });

    // Summer (CEST = UTC+2)
    const summerNow = Date.parse('2026-07-15T12:00:00Z');
    const cestNumeric = parseSourceTimestamp('Wed, 15 Jul 2026 13:30:00 +0200', summerNow);
    const cestAbbrev = parseSourceTimestamp('Wed, 15 Jul 2026 13:30:00 CEST', summerNow);
    const cestIso = parseSourceTimestamp('2026-07-15T13:30:00+02:00', summerNow);
    assert.deepEqual(cestNumeric, { ok: true, timestampMs: Date.parse('2026-07-15T11:30:00Z') });
    assert.deepEqual(cestAbbrev, { ok: true, timestampMs: Date.parse('2026-07-15T11:30:00Z') });
    assert.deepEqual(cestIso, { ok: true, timestampMs: Date.parse('2026-07-15T11:30:00Z') });

    // Spring-forward day in Europe/Paris (last Sunday of March 2026: 2026-03-29)
    const dstNow = Date.parse('2026-03-29T06:00:00Z');
    const beforeSwitch = parseSourceTimestamp('Sun, 29 Mar 2026 01:45:00 +0100', dstNow);
    const afterSwitch = parseSourceTimestamp('Sun, 29 Mar 2026 03:15:00 +0200', dstNow);
    assert.equal(beforeSwitch.ok && afterSwitch.ok && afterSwitch.timestampMs - beforeSwitch.timestampMs, 30 * 60 * 1000);
  });

  it('rejects missing dates, future dates, repeated notices, and applies corrections with revision bumps', async () => {
    const sudOuest = getEuPublicSafetySource('Sud Ouest')!;
    const nowMs = Date.parse('2026-12-14T15:00:00Z');
    const store = createMemoryRetentionStore();

    const firstXml = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel>
      <item>
        <title>Inondation en Gironde : route coupée</title>
        <link>https://www.sudouest.fr/gironde/inondation-route-123.php</link>
        <guid>so-123-v1</guid>
        <pubDate>Mon, 14 Dec 2026 14:00:00 +0100</pubDate>
        <description>Bilan provisoire.</description>
      </item>
      <item>
        <title>Article sans date</title>
        <link>https://www.sudouest.fr/gironde/sans-date.php</link>
      </item>
      <item>
        <title>Article dans le futur</title>
        <link>https://www.sudouest.fr/gironde/futur.php</link>
        <pubDate>Tue, 15 Dec 2026 18:00:00 +0100</pubDate>
      </item>
    </channel></rss>`;

    const p1 = parseFeedReportsForRetention(firstXml, sudOuest, { nowMs });
    assert.equal(p1.inputCount, 3);
    assert.equal(p1.candidates.length, 1);
    assert.equal(p1.rejectedByReason.missing_date, 1);
    assert.equal(p1.rejectedByReason.future_date, 1);

    const run1 = await ingestReports(
      {
        sourceId: sudOuest.sourceId,
        candidates: p1.candidates,
        preRejectedByReason: p1.rejectedByReason,
        inputCount: p1.inputCount,
      },
      store,
      { nowMs, revokedRead: { readable: true, urls: new Set() } },
    );
    assert.equal(run1.reconciliation.storedCount, 1);
    assert.equal(run1.reconciliation.rejectedCount, 2);

    // Repeated notice: identical payload -> duplicateCount = 1, storedCount = 0
    const run2 = await ingestReports(
      { sourceId: sudOuest.sourceId, candidates: p1.candidates, inputCount: 1 },
      store,
      { nowMs: nowMs + 60_000, revokedRead: { readable: true, urls: new Set() } },
    );
    assert.equal(run2.reconciliation.duplicateCount, 1);
    assert.equal(run2.reconciliation.storedCount, 0);
    assert.equal(run2.reconciliation.updatedCorrectionCount, 0);

    // Correction notice: same canonical URL with updated title & correctionId -> revision = 2
    const correctionXml = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel>
      <item>
        <title>RECTIFICATIF — Inondation en Gironde : réouverture partielle</title>
        <link>https://www.sudouest.fr/gironde/inondation-route-123.php?utm_source=update</link>
        <guid>so-123-v2</guid>
        <pubDate>Mon, 14 Dec 2026 14:45:00 +0100</pubDate>
        <description>Bilan mis à jour par la préfecture.</description>
      </item>
    </channel></rss>`;

    const p3 = parseFeedReportsForRetention(correctionXml, sudOuest, { nowMs: nowMs + 120_000 });
    const run3 = await ingestReports(
      { sourceId: sudOuest.sourceId, candidates: p3.candidates, inputCount: p3.inputCount },
      store,
      { nowMs: nowMs + 120_000, revokedRead: { readable: true, urls: new Set() } },
    );
    assert.equal(run3.reconciliation.updatedCorrectionCount, 1);
    assert.equal(run3.reconciliation.storedCount, 0);

    const read = await readRetainedReports({ sourceIds: [sudOuest.sourceId] }, store, {
      nowMs: nowMs + 120_000,
      revokedRead: { readable: true, urls: new Set() },
    });
    assert.equal(read.reports.length, 1);
    assert.equal(read.reports[0]!.revision, 2);
    assert.equal(read.reports[0]!.correctionId, 'so-123-v2');
    assert.match(read.reports[0]!.title, /^RECTIFICATIF/);
  });

  it('handles malformed payloads and provider downtime with retry backoff and clean recovery', async () => {
    const niceMatin = getEuPublicSafetySource('Nice-Matin')!;
    const store = createMemoryRetentionStore();
    const t0 = Date.parse('2026-12-14T15:00:00Z');

    // 1. Malformed HTML challenge payload
    const malformedRun = await runScheduledReportIngestion(
      [niceMatin],
      async () => ({ ok: true, xml: '<html><title>Attention Required! | Cloudflare</title></html>' }),
      store,
      { nowMs: t0, revokedRead: { readable: true, urls: new Set() } },
    );
    assert.equal(malformedRun.sources[0]!.status, 'malformed');
    assert.equal(malformedRun.sources[0]!.checkpoint.consecutiveFailures, 1);
    assert.equal(malformedRun.sources[0]!.checkpoint.retryAfterMs, BASE_RETRY_MS);

    // 2. Premature run during backoff is skipped with 0 upstream fetches
    const skippedRun = await runScheduledReportIngestion(
      [niceMatin],
      async () => {
        throw new Error('should not fetch during backoff');
      },
      store,
      { nowMs: t0 + 60_000, revokedRead: { readable: true, urls: new Set() } },
    );
    assert.equal(skippedRun.upstreamFetchCount, 0);
    assert.equal(skippedRun.sources[0]!.status, 'skipped-backoff');

    // 3. After backoff, provider returns HTTP 503 -> consecutiveFailures = 2, doubled backoff
    const downtimeRun = await runScheduledReportIngestion(
      [niceMatin],
      async () => ({ ok: false, errorCode: 'HTTP_503' }),
      store,
      { nowMs: t0 + BASE_RETRY_MS + 1000, revokedRead: { readable: true, urls: new Set() } },
    );
    assert.equal(downtimeRun.sources[0]!.status, 'fetch-error');
    assert.equal(downtimeRun.sources[0]!.checkpoint.consecutiveFailures, 2);
    assert.equal(downtimeRun.sources[0]!.checkpoint.retryAfterMs, BASE_RETRY_MS * 2);

    // 4. After second backoff, provider recovers -> consecutiveFailures resets to 0
    const tRecover = t0 + BASE_RETRY_MS * 3 + 2000;
    const recoveredRun = await runScheduledReportIngestion(
      [niceMatin],
      async () => ({
        ok: true,
        xml: `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><item>
          <title>Coupure électrique résorbée à Nice</title>
          <link>https://www.nicematin.com/faits-divers/coupure-nice-999</link>
          <pubDate>${new Date(tRecover - 120_000).toUTCString()}</pubDate>
        </item></channel></rss>`,
      }),
      store,
      { nowMs: tRecover, revokedRead: { readable: true, urls: new Set() } },
    );
    assert.equal(recoveredRun.sources[0]!.status, 'ok');
    assert.equal(recoveredRun.sources[0]!.checkpoint.consecutiveFailures, 0);
    assert.equal(recoveredRun.sources[0]!.checkpoint.retryAfterMs, 0);
    assert.equal(recoveredRun.storedCount, 1);
  });

  it('rejects non-HTTP and credentialed URLs during canonicalization', () => {
    assert.equal(canonicalizeReportUrl('javascript:alert(1)'), null);
    assert.equal(canonicalizeReportUrl('https://user:pass@www.ici.fr/article'), null);
    assert.equal(
      canonicalizeReportUrl('https://www.ici.fr/infos/test?at_medium=lien_RSS&b=2&a=1#frag'),
      'https://www.ici.fr/infos/test?a=1&b=2',
    );
  });
});
