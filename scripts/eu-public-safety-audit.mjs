#!/usr/bin/env node
/**
 * Reproducible EU public safety coverage audit and benchmark runner (#12531).
 *
 * Usage:
 *   node --import tsx scripts/eu-public-safety-audit.mjs
 *   node --import tsx scripts/eu-public-safety-audit.mjs --json
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  __testing__ as digestTesting,
  listFeedDigest,
  toProtoItem,
} from '../server/worldmonitor/news/v1/list-feed-digest';
import { __resetCountryHeadlinePoolForTests, listCountryHeadlines } from '../server/worldmonitor/news/v1/list-country-headlines';
import { rssFeedCacheKey } from '../server/worldmonitor/news/v1/_rss-cache';
import { listUnrestEvents } from '../server/worldmonitor/unrest/v1/list-unrest-events';
import { getIntelTimeline } from '../server/worldmonitor/intelligence/v1/get-intel-timeline';
import { searchIntelHistory } from '../server/worldmonitor/intelligence/v1/search-intel-history';
import { __resetKeyPrefixCacheForTests } from '../server/_shared/redis';
import { __resetRevocationMemoForTest } from '../server/_shared/digest-revocations';
import { EMBED_DIMS } from './lib/brief-dedup-consts.mjs';
import { runSyntheticReplayAudit } from './lib/eu-incident-audit.mjs';
import { evaluateBenchmark } from './lib/eu-public-safety-benchmark.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixtureDir = resolve(__dirname, '../tests/fixtures/eu-public-safety-benchmark');

function readJson(filename) {
  return JSON.parse(readFileSync(resolve(fixtureDir, filename), 'utf8'));
}

async function main() {
  const asJson = process.argv.includes('--json');
  const replayFixture = readJson('replay-fixtures.json');
  const spec = readJson('benchmark-spec.json');
  const devReference = readJson('reference-events.json');
  const baselineFixture = readJson('baseline-candidates.json');

  const replayReport = await runSyntheticReplayAudit(replayFixture, {
    listFeedDigest,
    toProtoItem,
    digestTesting,
    listCountryHeadlines,
    rssFeedCacheKey,
    listUnrestEvents,
    getIntelTimeline,
    searchIntelHistory,
    resetRedisPrefixCache: __resetKeyPrefixCacheForTests,
    resetRevocationMemo: __resetRevocationMemoForTest,
    resetCountryHeadlinePool: __resetCountryHeadlinePoolForTests,
    embedDims: EMBED_DIMS,
  });

  const benchmarkReport = evaluateBenchmark({
    spec,
    referenceSet: devReference,
    candidates: baselineFixture.candidates,
    observationWindows: baselineFixture.observationWindows,
  });

  if (asJson) {
    console.log(JSON.stringify({ replayReport, benchmarkReport }, null, 2));
    return;
  }

  console.log('=== Synthetic EU Map-Integration Replay Audit (#12531) ===');
  console.log(`Reconstruction: ${replayReport.reconstructionType} | Original case reproduced: ${replayReport.originalCaseReproduced}`);
  for (const s of replayReport.scenarios) {
    const missList = s.misses.map((m) => m.missClass).join(', ') || 'none';
    console.log(
      `${s.id} | ${s.readStatus} | raw=${s.stages.rawRows} unique=${s.stages.uniqueStories} coords=${s.stages.usableCoordinates} pins=${s.stages.displayedPins} | misses=${missList}`,
    );
  }

  console.log('\n=== Frozen 7-Day EU-27 Benchmark Baseline (dev split) ===');
  console.log(`Window: ${benchmarkReport.frozenWindowUtc.startUtc} -> ${benchmarkReport.frozenWindowUtc.endUtc}`);
  for (const code of ['FR', 'DE', 'IT', 'ES', 'NL', 'BE', 'PL', 'MT', 'CY']) {
    const c = benchmarkReport.perCountry[code];
    const fmt = (r) => (r.rate === null ? 'n/a' : `${r.numerator}/${r.denominator} (${(r.rate * 100).toFixed(1)}%)`);
    const med = c.publicationToApiDelayMs.median === null ? 'n/a' : `${Math.round(c.publicationToApiDelayMs.median / 60000)}m`;
    const p95 = c.publicationToApiDelayMs.p95 === null ? 'n/a' : `${Math.round(c.publicationToApiDelayMs.p95 / 60000)}m`;
    console.log(
      `${code} (wave ${c.wave}) | obs=${c.observationStatus} (${c.observedHours}h) | recall=${fmt(c.recall)} | prec=${fmt(c.precision)} | dup=${fmt(c.duplicateRate)} | loc=${fmt(c.localityAccuracy)} | delay=${med}/${p95} | verdict=${c.gate.verdict}`,
    );
  }
  console.log(
    `Separate reporting: unobservedWindows=${benchmarkReport.separateReporting.unobservedWindows.length}, thinSamples=${benchmarkReport.separateReporting.thinSamples.length}, missingTimestamps(ref=${benchmarkReport.separateReporting.missingTimestamps.totalReferenceMissing}, cand=${benchmarkReport.separateReporting.missingTimestamps.totalCandidateMissing})`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
