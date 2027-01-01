import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { publishUcdpRpc } from '../scripts/shared/ucdp-rpc.cjs';
import { discoverVersion as discoverStandaloneUcdpVersion } from '../scripts/seed-ucdp-events.mjs';
import {
  UCDP_BOOTSTRAP_KEY,
  UCDP_BOOTSTRAP_META_KEY,
  UCDP_COUNTRY_MONTHS_KEY,
  UCDP_COUNTRY_MONTHS_META_KEY,
} from '../scripts/_ucdp-dashboard.mjs';
import ucdpCandidate from '../scripts/shared/ucdp-candidate.cjs';

const EXPECTED_PRESERVED_UCDP_KEYS = [
  'conflict:ucdp-events:v1',
  UCDP_BOOTSTRAP_KEY,
  UCDP_COUNTRY_MONTHS_KEY,
  'seed-meta:conflict:ucdp-events',
  UCDP_BOOTSTRAP_META_KEY,
  UCDP_COUNTRY_MONTHS_META_KEY,
];

const src = readFileSync('scripts/ais-relay.cjs', 'utf8');
const standaloneSrc = readFileSync('scripts/seed-ucdp-events.mjs', 'utf8');
const UCDP_REDIS_KEY = 'conflict:ucdp-events:v1';
const RPC_KEY = 'conflict:ucdp-events-rpc:v1';
const RPC_META = 'seed-meta:conflict:ucdp-events-rpc';

function assertProjection({ _seed, data }, stored) {
  assert.equal(_seed.state, 'OK');
  assert.equal(_seed.recordCount, data.events.length);
  assert.match(_seed.groupId, /^[0-9a-f-]{36}$/);
  assert.equal('groupId' in data, false);
  assert.equal(stored[RPC_KEY].ttl, 86400);
  assert.equal(stored[RPC_META].ttl, 604800);
  assert.deepEqual(stored[RPC_META].value, {
    groupId: _seed.groupId, fetchedAt: data.fetchedAt, recordCount: data.events.length,
  });
  assert.deepEqual(JSON.parse(gunzipSync(Buffer.from(stored[RPC_KEY].value, 'base64'))), {
    groupId: _seed.groupId, events: data.events, candidateVersion: data.candidateVersion ?? '',
  });
}
const EXPECTED_UCDP_WRITER_PATHS = [
  'scripts/ais-relay.cjs',
  'scripts/seed-ucdp-events.mjs',
];
const SOURCE_SCAN_IGNORED_DIRS = new Set([
  '.git',
  '.vercel',
  'blog-site/node_modules',
  'coverage',
  'dist',
  'node_modules',
  'src/generated',
]);

function shouldScanSourceDir(path) {
  if (SOURCE_SCAN_IGNORED_DIRS.has(path)) return false;
  // Parallel tests create short-lived repo-root fixtures such as
  // tmp-times-of-india-feed-test. Those are never source, and they can
  // vanish between readdir and descent (ENOENT under --test-concurrency).
  const top = path.split(/[\\/]/)[0];
  return top !== 'tmp' && !top.startsWith('tmp-');
}

function sourceFilesContaining(rootDir, needle) {
  const matches = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir);
    } catch (err) {
      if (err?.code === 'ENOENT') continue;
      throw err;
    }
    for (const entry of entries) {
      const path = join(dir, entry);
      // The parallel test runner churns short-lived fixtures under scripts/
      // (bundle-runner, seed-utils-sigterm-cleanup), so a file readdirSync
      // just listed can vanish before we stat/read it. Such files are never
      // real source — skip them rather than letting a transient ENOENT crash
      // the whole audit (flaky under --test-concurrency); re-throw anything
      // else so a genuine fs error still surfaces.
      let stat;
      try {
        stat = statSync(path);
      } catch (err) {
        if (err?.code === 'ENOENT') continue;
        throw err;
      }
      if (stat.isDirectory()) {
        if (!shouldScanSourceDir(path)) continue;
        stack.push(path);
        continue;
      }
      if (!/\.(?:cjs|mjs|js|mts|ts)$/.test(path)) continue;
      let text;
      try {
        text = readFileSync(path, 'utf8');
      } catch (err) {
        if (err?.code === 'ENOENT') continue;
        throw err;
      }
      if (text.includes(needle)) matches.push(path);
    }
  }
  return matches.sort();
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function ucdpRedisWriterPaths() {
  return sourceFilesContaining('.', UCDP_REDIS_KEY)
    .filter((path) => !path.endsWith('.test.mjs') && !path.endsWith('.test.mts'))
    .filter((path) => {
      const text = readFileSync(path, 'utf8');
      if (new RegExp(`(?:envelopeWrite|upstashSet)\\(\\s*['"]${escapeRegExp(UCDP_REDIS_KEY)}['"]`).test(text)) {
        return true;
      }
      if (new RegExp(`\\[\\s*['"]SET['"]\\s*,\\s*['"]${escapeRegExp(UCDP_REDIS_KEY)}['"]`).test(text)) {
        return true;
      }
      const keyVars = Array.from(
        text.matchAll(new RegExp(`(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*['"]${escapeRegExp(UCDP_REDIS_KEY)}['"]`, 'g')),
        (match) => match[1],
      );
      return keyVars.some((keyVar) => (
        new RegExp(`(?:envelopeWrite|upstashSet)\\(\\s*${keyVar}\\b`).test(text)
          || new RegExp(`\\[\\s*['"]SET['"]\\s*,\\s*${keyVar}\\b`).test(text)
      ));
    })
    .map((path) => path.replace(/\\/g, '/'))
    .sort();
}

// Extract just the seedUcdpEvents function body for targeted assertions
const fnStart = src.indexOf('async function seedUcdpEvents()');
const fnEnd = src.indexOf('\nasync function startUcdpSeedLoop()');
const fnBody = src.slice(fnStart, fnEnd);

describe('UCDP seed resilience branches', () => {
  it('logs error details on page fetch failures instead of silently swallowing', () => {
    // The .catch must include console.warn with the page number and error
    assert.match(
      fnBody,
      /\.catch\(\(err\)\s*=>\s*\{[^}]*console\.warn\(`\[UCDP\] page/,
      'Page fetch .catch should log error with page number',
    );
  });

  it('does NOT use page 0 as fallback data (would overwrite good cache with stale)', () => {
    // There must be no code path that pushes page0.Result into allEvents
    assert.ok(
      !fnBody.includes('page0.Result'),
      'seedUcdpEvents must not push page0 data into allEvents (would overwrite last known good cache)',
    );
  });

  it('extends existing key TTL when all pages fail instead of overwriting', () => {
    assert.match(
      fnBody,
      /allEvents\.length\s*===\s*0\s*&&\s*failedPages\s*>\s*0/,
      'Should check for all-pages-failed condition',
    );
    assert.match(
      fnBody,
      /upstashExpire\(UCDP_REDIS_KEY/,
      'Should call upstashExpire to extend existing key TTL',
    );
  });

  it('does NOT write seed-meta when all pages fail (would make health lie)', () => {
    // Between the "allEvents.length === 0 && failedPages > 0" check and its return,
    // there must be no upstashSet('seed-meta:...) call
    const failBranch = fnBody.slice(
      fnBody.indexOf('allEvents.length === 0 && failedPages > 0'),
      fnBody.indexOf('allEvents.length === 0 && failedPages > 0') + 300,
    );
    assert.ok(
      !failBranch.includes("upstashSet('seed-meta"),
      'All-pages-failed branch must NOT update seed-meta (health should reflect actual data freshness)',
    );
  });

  it('does NOT write seed-meta when the capped payload is empty after filtering', () => {
    // The "capped.length === 0" branch should also not write seed-meta.
    // indexOf must resolve — a renamed variable would otherwise slice an empty
    // string and make this guard pass vacuously.
    const emptyBranchStart = fnBody.indexOf('capped.length === 0');
    assert.notEqual(emptyBranchStart, -1, 'empty-payload guard must exist in seedUcdpEvents');
    const emptyBranch = fnBody.slice(emptyBranchStart, emptyBranchStart + 300);
    assert.ok(
      !emptyBranch.includes("upstashSet('seed-meta"),
      'Empty-after-filtering branch must NOT update seed-meta',
    );
  });

  it('only writes seed-meta on successful publish with actual events', () => {
    // seed-meta write should appear after upstashSet(UCDP_REDIS_KEY, payload, ...)
    const publishSection = fnBody.slice(fnBody.indexOf('const payload = {'));
    assert.match(
      publishSection,
      // Accept both the pre-contract `upstashSet(KEY, payload, ...)` shape and
      // the post-contract `envelopeWrite(KEY, payload, ...)` shape — dual
      // form is part of the seed-contract PR 2 envelope migration.
      /(?:upstashSet|envelopeWrite)\(UCDP_REDIS_KEY,\s*payload/,
      'Should write payload to UCDP key',
    );
    assert.match(
      publishSection,
      /upstashSet\('seed-meta:conflict:ucdp-events'/,
      'Should write seed-meta after successful publish',
    );
  });
});

// Brace-matched extraction of a top-level function declaration from the source.
function extractFn(name) {
  const start = src.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `missing function ${name}`);
  const open = src.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(start, i + 1); }
  }
  throw new Error(`unbalanced ${name}`);
}

describe('UCDP version selection prefers the newest release', () => {
  const discover = src.slice(
    src.indexOf('async function ucdpDiscoverVersion()'),
    src.indexOf('async function seedUcdpEvents()'),
  );

  it('probes all candidates and does NOT first-responder race (Promise.any)', () => {
    // Promise.any let an older release that merely replied faster win, freezing
    // conflict:ucdp-events:v1 at v24.1 (2023 data) outside the CII 2-year window.
    // Match the CALL form (`Promise.any(`) so the explanatory comment that names
    // the old behavior doesn't trip this guard.
    assert.doesNotMatch(discover, /Promise\.any\(/, 'must not first-responder race');
    assert.match(discover, /Promise\.allSettled\(/, 'must probe all candidates');
  });

  it('selects the newest valid version (sorts by ucdpVersionNewer)', () => {
    assert.match(discover, /ucdpVersionNewer\(/, 'must rank candidates by version recency');
    // only versions that returned a non-empty Result are eligible
    assert.match(discover, /Result\.length === 0\) throw/);
  });

  it('on-demand relay discovery requires a non-empty Result (no empty newer wins)', () => {
    const relayDiscover = src.slice(
      src.indexOf('async function ucdpRelayDiscoverVersion()'),
      src.indexOf('async function ucdpFetchAllEvents()'),
    );
    assert.match(relayDiscover, /Array\.isArray\(page0\?\.Result\) && page0\.Result\.length > 0/);
  });

  it('all UCDP Redis writers are covered by this guard', () => {
    assert.deepEqual(ucdpRedisWriterPaths(), EXPECTED_UCDP_WRITER_PATHS);
  });

  // The bootstrap tier reads the compact projection, and health watches its
  // own seed-meta. The backup cron skips while the canonical seed-meta is
  // fresh, so a writer that refreshes only the canonical key leaves the
  // projection to age past its 420 min budget (Sentry WORLDMONITOR-1DC).
  it('every UCDP writer also refreshes the bootstrap projection and its seed-meta', () => {
    for (const path of ucdpRedisWriterPaths()) {
      const text = readFileSync(path, 'utf8');
      assert.ok(/compactUcdpDashboardPayload\(/.test(text), `${path} must build the compact projection`);
      // Match the write call, not the name: an import alone must not pass.
      assert.ok(/(?:upstashSet\(|\['SET',\s*)UCDP_BOOTSTRAP_KEY,/.test(text), `${path} must write the projection key`);
      assert.ok(/(?:upstashSet\(|\['SET',\s*)UCDP_BOOTSTRAP_META_KEY,/.test(text), `${path} must write the projection seed-meta`);
    }
  });

  it('the shared projection keys are the ones bootstrap and health read', async () => {
    const { UCDP_BOOTSTRAP_KEY, UCDP_BOOTSTRAP_META_KEY } = await import('../scripts/_ucdp-dashboard.mjs');
    const tierKeys = readFileSync('api/_bootstrap-tier-keys.js', 'utf8');
    const health = readFileSync('api/health.js', 'utf8');
    assert.ok(tierKeys.includes(`ucdpEvents: '${UCDP_BOOTSTRAP_KEY}'`));
    assert.ok(health.includes(`ucdpEventsBootstrap: { key: '${UCDP_BOOTSTRAP_META_KEY}'`));
  });

  it('every UCDP writer also publishes the country-months key, its seed-meta, and its activation marker (#12132)', () => {
    for (const path of ucdpRedisWriterPaths()) {
      const text = readFileSync(path, 'utf8');
      assert.ok(/buildUcdpCountryMonthsPayload\(\{ \.\.\.payload, classificationDays: summary\.classificationDays \}\)/.test(text), `${path} must build the country-months projection from reported deaths, not the CII-floored countryDays`);
      assert.ok(/(?:upstashSet\(|\['SET',\s*)UCDP_COUNTRY_MONTHS_KEY,/.test(text), `${path} must write the country-months key`);
      assert.ok(/(?:upstashSet\(|\['SET',\s*)UCDP_COUNTRY_MONTHS_META_KEY,/.test(text), `${path} must write the country-months seed-meta`);
      assert.ok(/(?:upstashSet\(|\['SET',\s*)UCDP_COUNTRY_MONTHS_ACTIVATION_KEY,/.test(text), `${path} must write the durable activation marker`);
    }
  });

  it('registers ucdpCountryMonths in health with activation-marker cutover and TTL outliving maxStaleMin (#12132)', async () => {
    const {
      UCDP_COUNTRY_MONTHS_KEY,
      UCDP_COUNTRY_MONTHS_META_KEY,
      UCDP_COUNTRY_MONTHS_ACTIVATION_KEY,
    } = await import('../scripts/_ucdp-dashboard.mjs');
    const { __testing__: health } = await import('../api/health.js');
    assert.equal(health.STANDALONE_KEYS.ucdpCountryMonths, UCDP_COUNTRY_MONTHS_KEY);
    assert.equal(health.SEED_META.ucdpCountryMonths?.key, UCDP_COUNTRY_MONTHS_META_KEY);
    assert.equal(health.SEED_META.ucdpCountryMonths?.activationKey, UCDP_COUNTRY_MONTHS_ACTIVATION_KEY);
    assert.equal(health.ACTIVATION_MARKERS.ucdpCountryMonths, UCDP_COUNTRY_MONTHS_ACTIVATION_KEY);
    assert.ok(health.ON_DEMAND_KEYS.has('ucdpCountryMonths'));
    assert.ok(86400 > health.SEED_META.ucdpCountryMonths.maxStaleMin * 60, '24h data TTL must outlive health maxStaleMin');
  });

  it('does not treat ephemeral repo-root tmp fixtures as UCDP writers', () => {
    const fixtureDir = 'tmp-ucdp-writer-scan-test';
    mkdirSync(fixtureDir, { recursive: true });
    writeFileSync(
      join(fixtureDir, 'fake-writer.mjs'),
      `envelopeWrite('${UCDP_REDIS_KEY}', '{}');\n`,
    );
    try {
      assert.deepEqual(ucdpRedisWriterPaths(), EXPECTED_UCDP_WRITER_PATHS);
    } finally {
      rmSync(fixtureDir, { recursive: true, force: true });
    }
  });

  it('standalone cron discovery also requires non-empty Result for the same Redis key', async () => {
    assert.match(standaloneSrc, /const REDIS_KEY = 'conflict:ucdp-events:v1'/);
    const standaloneDiscover = standaloneSrc.slice(
      standaloneSrc.indexOf('async function discoverVersion('),
      standaloneSrc.indexOf('function parseDateMs('),
    );
    assert.match(
      standaloneDiscover,
      /!Array\.isArray\(page0\?\.Result\) \|\| page0\.Result\.length === 0/,
      'standalone UCDP seeder must not let an empty newer GED release win',
    );

    const pages = new Map([
      ['26.1', { Result: [], TotalPages: 1 }],
      ['25.1', { Result: [{ id: 'older-populated' }], TotalPages: 1 }],
    ]);
    const originalLog = console.log;
    console.log = () => {};
    try {
      const selected = await discoverStandaloneUcdpVersion(
        '',
        async (version) => pages.get(version),
        ['26.1', '25.1'],
      );
      assert.equal(selected.version, '25.1');
      assert.deepEqual(selected.page0.Result, [{ id: 'older-populated' }]);
    } finally {
      console.log = originalLog;
    }
  });

  it('ucdpVersionNewer ranks GED versions newest-first (behavioral)', () => {
    const ucdpVersionNewer = new Function(
      `${extractFn('ucdpVersionRank')}\n${extractFn('ucdpVersionNewer')}\nreturn ucdpVersionNewer;`,
    )();
    assert.equal(ucdpVersionNewer('25.1', '24.1'), true, '25.1 newer than 24.1');
    assert.equal(ucdpVersionNewer('24.1', '25.1'), false, '24.1 not newer than 25.1');
    assert.equal(ucdpVersionNewer('26.1', '25.1'), true, '26.1 newer than 25.1');
    assert.equal(ucdpVersionNewer('25.0.6', '25.0.5'), true, 'monthly candidate ordering');
    assert.equal(ucdpVersionNewer('24.1', '24.1'), false, 'equal versions are not newer');
  });
});

// A run whose candidate window failed is annual-only: its newest event is the
// annual release's last, up to a year behind. Publishing that re-anchors the
// CII's window there and collapses every UCDP term until the next good run.
describe('a run that cannot complete its window keeps the last good one', () => {
  const DAY_MS = 86_400_000;
  const NOW = Date.now();
  const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
  const ANNUAL_ROW_MS = NOW - 300 * DAY_MS;
  const annualRow = { id: 'annual-1', date_start: isoDay(ANNUAL_ROW_MS), date_end: isoDay(ANNUAL_ROW_MS), country: 'Mexico', best: 2, side_a: 'Government of Mexico', side_b: 'Rebels' };
  const goodWindow = (endMs) => ({ countryDays: { Ukraine: [[1, 1, 1]] }, window: { complete: true, endMs } });
  const recentGood = goodWindow(NOW - 30 * DAY_MS);

  describe('keepLastGoodUcdpWindow', () => {
    const run = { complete: false, endMs: 1_000 };
    const decide = (existing, window = run) => ucdpCandidate.keepLastGoodUcdpWindow(async () => existing, window);

    it('keeps a complete cached window that ends later than this incomplete run', async () => {
      assert.equal(await decide({ window: { complete: true, endMs: 1_001 } }), true);
    });

    it('keeps a complete cached window that ends on the same date as this incomplete run', async () => {
      assert.equal(await decide({ window: { complete: true, endMs: 1_000 } }), true);
    });

    it('keeps a newer complete cached frontier even when discovery reports a complete older run', async () => {
      let reads = 0;
      const keep = await ucdpCandidate.keepLastGoodUcdpWindow(async () => { reads += 1; return recentGood; }, { complete: true, endMs: 1_000 });
      assert.equal(keep, true);
      assert.equal(reads, 1);
    });

    it('never publishes an unparseable frontier, even if labelled complete', async () => {
      for (const endMs of [NaN, null, undefined]) {
        assert.equal(await decide(null, { complete: true, endMs }), true);
      }
    });

    it('publishes complete runs at the same or a newer frontier', async () => {
      for (const endMs of [1_000, 1_001]) {
        assert.equal(await decide({ window: { complete: true, endMs: 1_000 } }, { complete: true, endMs }), false);
      }
    });

    it('publishes an incomplete run when there is nothing better to keep', async () => {
      assert.equal(await decide(null), false, 'no cached value');
      assert.equal(await decide({ events: [] }), false, 'a pre-window payload has no window to protect');
      assert.equal(await decide({ window: { complete: false, endMs: 9_999 } }), false, 'cached window is incomplete');
      assert.equal(await decide({ window: { complete: true, endMs: 999 } }), false, 'cached window ends earlier');
      assert.equal(await decide({ window: { complete: true } }), false, 'cached window has no end');
    });

    it('keeps the cache when it cannot be read: overwriting blind is the failure this guards', async () => {
      assert.equal(await ucdpCandidate.keepLastGoodUcdpWindow(async () => { throw new Error('timeout'); }, run), true);
    });
  });

  describe('ais-relay.cjs writer', () => {
    async function runRelay({ existing = null, readFails = false, writeOk = true, discoverVersion = async () => ({ version: '26.1' }), annualEvents = [annualRow], discover = async () => null, merge = async () => { throw new Error('not reached'); } } = {}) {
      const calls = { writes: [], meta: [], expires: [], stored: {} };
      const quiet = { log() {}, warn() {}, error() {} };
      const deps = {
        console: quiet,
        publishUcdpRpc,
        ucdpDiscoverVersion: discoverVersion,
        ucdpFetchPage: async () => { throw new Error('not reached'); },
        ucdpFetchAnnualWindow: async () => ({ events: annualEvents, failedPages: 0, totalPages: 1, truncated: false, startDate: '', endDate: '' }),
        UCDP_ANNUAL_WINDOW_MAX_PAGES: 50,
        UCDP_ANNUAL_LOOKBACK_MS: ucdpCandidate.ANNUAL_LOOKBACK_MS,
        UCDP_TRAILING_WINDOW_MS: 365 * DAY_MS,
        UCDP_MAX_EVENTS: 2000,
        UCDP_REDIS_KEY,
        UCDP_TTL_SECONDS: 86_400,
        UCDP_VIOLENCE_TYPE_MAP: {},
        ucdpDiscoverCandidateVersion: discover,
        ucdpFetchCandidateWindow: merge,
        ucdpAnnualReleaseEndMs: ucdpCandidate.annualReleaseEndMs,
        currentCandidateVersion: ucdpCandidate.currentCandidateVersion,
        ucdpCapWithAnnualFloor: ucdpCandidate.capWithAnnualFloor,
        ucdpCandidateContentMeta: ucdpCandidate.candidateContentMeta,
        ucdpSummarizeWindow: ucdpCandidate.summarizeUcdpWindow,
        ucdpLocatedCountry: ucdpCandidate.ucdpLocatedCountry,
        hasPreciseUcdpLocation: ucdpCandidate.hasPreciseUcdpLocation,
        ucdpKeepLastGoodWindow: ucdpCandidate.keepLastGoodUcdpWindow,
        ucdpPrevAlertedIds: new Set(),
        normalizeNotificationCountryCode: () => undefined,
        publishNotificationEvent: async () => {},
        envelopeRead: async (_key, onFailure) => {
          if (readFails) { onFailure('timeout'); return null; }
          return existing;
        },
        upstashSet: async (key, value, ttl) => {
          if (key === UCDP_REDIS_KEY) {
            calls.writes.push({ key, payload: value.data, envelope: value });
            return writeOk;
          }
          calls.meta.push(key);
          calls.stored[key] = { value, ttl };
          return true;
        },
        upstashExpire: async (key) => { calls.expires.push(key); return true; },
      };
      const builders = src.slice(src.indexOf('function buildEnvelope('), src.indexOf('// Envelope-aware read.'));
      const seed = new Function(...Object.keys(deps), `${builders}\nreturn (${fnBody});`)(...Object.values(deps));
      await seed();
      return calls;
    }

    const assertPreserved = (calls) => {
      assert.deepEqual(calls.writes, [], 'the annual-only payload must not replace the last good window');
      assert.deepEqual(calls.meta, [], 'seed-meta must keep the age of the data actually served');
      assert.deepEqual(calls.expires, EXPECTED_PRESERVED_UCDP_KEYS);
    };

    it('extends TTL on all UCDP keys when version discovery fails during an upstream outage', async () => {
      assertPreserved(await runRelay({
        discoverVersion: async () => { throw new Error('No valid UCDP GED version found (The operation was aborted)'); },
      }));
    });

    it('extends TTL on all UCDP keys and skips seed-meta when canonical envelopeWrite returns false', async () => {
      const calls = await runRelay({ existing: null, writeOk: false });
      assert.equal(calls.writes.length, 1);
      assert.deepEqual(calls.meta, [], 'must not advance seed-meta when canonical write failed');
      assert.deepEqual(calls.expires, EXPECTED_PRESERVED_UCDP_KEYS);
    });

    it('upstashExpire settles false on aborted/truncated responses and true on complete result=1', async () => {
      const makeExpire = (mode) => new Function(
        'UPSTASH_ENABLED',
        'UPSTASH_REDIS_REST_URL',
        'UPSTASH_REDIS_REST_TOKEN',
        'UPSTASH_HTTP_MODULE',
        `${extractFn('upstashExpire')}\nreturn upstashExpire;`,
      )(true, 'https://redis.invalid', 'test-token', {
        request(_url, _opts, onResponse) {
          const req = new EventEmitter();
          req.destroy = () => {};
          req.end = () => {
            const resp = new EventEmitter();
            resp.complete = mode === 'complete';
            onResponse(resp);
            queueMicrotask(() => {
              if (mode === 'complete') {
                resp.emit('data', '{"result":1}');
                resp.emit('end');
              } else if (mode === 'aborted') {
                resp.emit('data', '{"result":');
                resp.emit('aborted');
                resp.emit('close');
              } else {
                resp.emit('data', '{"result":');
                resp.emit('close');
              }
            });
          };
          return req;
        },
      });
      assert.equal(await makeExpire('complete')('conflict:ucdp-events:v1', 86400), true);
      assert.equal(await makeExpire('aborted')('conflict:ucdp-events:v1', 86400), false);
      assert.equal(await makeExpire('truncated-close')('conflict:ucdp-events:v1', 86400), false);
    });

    it('a null annual row cannot bypass last-good preservation', async () => {
      assertPreserved(await runRelay({ existing: recentGood, annualEvents: [null, annualRow] }));
    });

    it('candidate discovery finding nothing keeps a complete cached window that ends later', async () => {
      assertPreserved(await runRelay({ existing: recentGood }));
    });

    it('a candidate merge that throws keeps a complete cached window that ends later', async () => {
      assertPreserved(await runRelay({
        existing: recentGood,
        discover: async () => ({ version: '26.0.9', first: {} }),
        merge: async () => { throw new Error('merge exploded'); },
      }));
    });

    it('an unreadable cache is not overwritten by an incomplete run', async () => {
      assertPreserved(await runRelay({ readFails: true }));
    });

    it('still publishes an incomplete run when no complete, later window is cached', async () => {
      const groups = new Set();
      for (const existing of [null, { window: { complete: false, endMs: NOW } }, goodWindow(ANNUAL_ROW_MS - DAY_MS)]) {
        const calls = await runRelay({ existing });
        assert.equal(calls.writes.length, 1, `must publish over ${JSON.stringify(existing)}`);
        assert.equal(calls.writes[0].payload.window.complete, false);
        assertProjection(calls.writes[0].envelope, calls.stored);
        groups.add(calls.writes[0].envelope._seed.groupId);
        assert.deepEqual(calls.writes[0].payload.partyMonths, [{ country: 'Mexico', sideA: 'Government of Mexico', sideB: 'Rebels', month: isoDay(ANNUAL_ROW_MS).slice(0, 7), deaths: 2, events: 1 }]);
        assert.deepEqual(calls.expires, []);
      }
      assert.equal(groups.size, 3);
    });
  });

  describe('seed-ucdp-events.mjs writer', () => {
    // Runs the real script with fetch replaced (no network): annual pages
    // answer one row, every candidate release 400s, so discovery returns null.
    function runStandalone(existing, exhaustBudget = false, nullAnnualRow = false, discoveryFails = false, setFails = false) {
      const dir = mkdtempSync(join(tmpdir(), 'ucdp-writer-'));
      const preload = join(dir, 'preload.mjs');
      const outPath = join(dir, 'calls.json');
      writeFileSync(preload, `
import { writeFileSync } from 'node:fs';
const existing = ${JSON.stringify(existing)};
const annualRow = ${JSON.stringify(annualRow)};
const calls = { sets: [], expires: [], payloads: [], stored: {} };
let clock = ${NOW};
if (${exhaustBudget}) Date.now = () => clock;
process.on('exit', () => writeFileSync(${JSON.stringify(outPath)}, JSON.stringify(calls)));
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (u.includes('/api/gedevents/')) {
    if (${exhaustBudget}) { clock += 250_000; throw new Error('upstream timeout'); }
    if (${discoveryFails}) throw new Error('fetch failed');
    const version = u.split('/api/gedevents/')[1].split('?')[0];
    if (version.includes('.0.')) return new Response('{}', { status: 400 });
    return Response.json({ TotalPages: 1, Result: ${nullAnnualRow ? '[null, annualRow]' : '[annualRow]'} });
  }
  if (u.includes('/get/')) return Response.json({ result: existing === null ? null : JSON.stringify(existing) });
  const [command, key, value, , ttl] = JSON.parse(init.body);
  if (${Boolean(setFails)} && command === 'SET' && key === 'conflict:ucdp-events:v1') {
    if (${setFails === 'command'}) return Response.json({ error: 'write rejected' });
    return new Response('unavailable', { status: 503 });
  }
  if (key === '${RPC_KEY}' || key === '${RPC_META}') calls.stored[key] = { value: JSON.parse(value), ttl };
  if (command === 'SET' && key === 'conflict:ucdp-events:v1') calls.payloads.push(JSON.parse(value));
  (command === 'SET' ? calls.sets : calls.expires).push(key);
  return Response.json({ result: command === 'SET' ? 'OK' : 1 });
};
`);
      try {
        const run = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, 'scripts/seed-ucdp-events.mjs'], {
          encoding: 'utf8',
          timeout: 60_000,
          env: { ...process.env, NODE_ENV: 'test', UPSTASH_REDIS_REST_URL: 'https://redis.invalid', UPSTASH_REDIS_REST_TOKEN: 'test-token' },
        });
        assert.equal(run.status, setFails ? 1 : 0, run.stderr);
        return JSON.parse(readFileSync(outPath, 'utf8'));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    it('keeps a complete cached window that ends later, read through the relay\'s envelope', () => {
      const calls = runStandalone({ _seed: { fetchedAt: NOW, recordCount: 1, sourceVersion: 'ucdp', schemaVersion: 1, state: 'OK' }, data: recentGood });
      assert.ok(!calls.sets.includes(UCDP_REDIS_KEY), 'the annual-only payload must not replace the last good window');
      assert.ok(!calls.sets.includes('seed-meta:conflict:ucdp-events'), 'seed-meta must keep the age of the data actually served');
      assert.deepEqual([...calls.expires].sort(), [...EXPECTED_PRESERVED_UCDP_KEYS].sort());
    });

    it('still publishes an incomplete run when no complete, later window is cached', () => {
      const calls = runStandalone(goodWindow(ANNUAL_ROW_MS - DAY_MS));
      assert.ok(calls.sets.includes(UCDP_REDIS_KEY));
      assertProjection(calls.payloads[0], calls.stored);
      assert.ok(calls.sets.indexOf(RPC_KEY) > calls.sets.indexOf(UCDP_REDIS_KEY));
      const payload = calls.payloads[0].data;
      assert.deepEqual(payload.partyMonths, [{ country: 'Mexico', sideA: 'Government of Mexico', sideB: 'Rebels', month: isoDay(ANNUAL_ROW_MS).slice(0, 7), deaths: 2, events: 1 }]);
      assert.ok(calls.sets.includes('seed-meta:conflict:ucdp-events'));
      assert.ok(!calls.expires.includes(UCDP_REDIS_KEY));
    });

    it('a null annual row cannot bypass last-good preservation', () => {
      const calls = runStandalone(recentGood, false, true);
      assert.deepEqual(calls.sets, []);
      assert.deepEqual([...calls.expires].sort(), [...EXPECTED_PRESERVED_UCDP_KEYS].sort());
    });

    it('uses the reserved budget to preserve last-good data after discovery exhausts the deadline', () => {
      const calls = runStandalone(recentGood, true);
      assert.deepEqual(calls.sets, []);
      assert.deepEqual([...calls.expires].sort(), [...EXPECTED_PRESERVED_UCDP_KEYS].sort());
    });

    it('extends TTL on all UCDP keys when version discovery fails during an upstream outage', () => {
      const calls = runStandalone(recentGood, false, false, true);
      assert.deepEqual(calls.sets, []);
      assert.deepEqual([...calls.expires].sort(), [...EXPECTED_PRESERVED_UCDP_KEYS].sort());
    });

    it('extends TTL on all UCDP keys when canonical Redis SET returns HTTP 503', () => {
      const calls = runStandalone(goodWindow(ANNUAL_ROW_MS - DAY_MS), false, false, false, true);
      assert.deepEqual(calls.sets, []);
      assert.deepEqual([...calls.expires].sort(), [...EXPECTED_PRESERVED_UCDP_KEYS].sort());
    });

    it('does not advance projections or health on a Redis command error with HTTP 200', () => {
      const calls = runStandalone(null, false, false, false, 'command');
      assert.deepEqual(calls.sets, []);
      assert.deepEqual([...calls.expires].sort(), [...EXPECTED_PRESERVED_UCDP_KEYS].sort());
    });
  });
});
