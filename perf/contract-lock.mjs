#!/usr/bin/env node
/**
 * Contract lock for WorldMonitor's hot API endpoints.
 *
 * Records (ONCE with --record) and verifies (--verify, or --verify --concurrent
 * under load) status, key headers, and canonical response bodies across:
 *   - Every hot endpoint across diverse query paths
 *   - Same paths as User A (wm_ user API key 1)
 *   - Same paths as User B (wm_ user API key 2)
 *   - Same paths with browser session token (wms_)
 *   - Without auth (verifying exact 401/public behavior)
 *   - With bad input (verifying exact 400/405/empty validation behavior)
 *
 * Never re-record the snapshot after optimizations begin. If --verify fails,
 * the optimization changed behavior and is WRONG.
 *
 * The one exception is a change that is meant to alter a locked response, such
 * as a new entry in a data file a locked handler reads. Re-record with
 * ALLOW_OVERWRITE_CONTRACT_LOCK=1 and --record, and commit the snapshot only if
 * its diff holds recordedAt and the cases that change was meant to move.
 */
import crypto from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startPerfApiServer } from './api-server.mjs';
import {
  INVALID_USER_KEY,
  PERF_SESSION_SECRET,
  USER_A_KEY,
  USER_B_KEY,
} from './fixtures.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SNAPSHOT_PATH = resolve(__dirname, 'contract-lock.snapshot.json');

const KEY_HEADERS = [
  'content-type',
  'cache-control',
  'cdn-cache-control',
  'vary',
  'x-content-type-options',
  'access-control-allow-origin',
];

async function mintSessionToken() {
  process.env.WM_SESSION_SECRET = PERF_SESSION_SECRET;
  const { issueSessionToken } = await import('../api/_session.js');
  const { token } = await issueSessionToken();
  return token;
}

function normalizeDynamicTimestamps(value, anchorMs) {
  if (typeof value === 'string') {
    // Normalize ISO timestamps like generatedAt / recordedAt that depend on wall clock.
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(value)) {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed) && Math.abs(parsed - anchorMs) < 35 * 86_400_000) {
        return '<ISO_TS>';
      }
    }
    return value;
  }
  if (typeof value === 'number') {
    // Normalize epoch-ms values anchored to the fixture's anchorMs to their
    // exact millisecond delta (zero rounding drift across runs).
    if (value > 1_700_000_000_000 && Math.abs(value - anchorMs) < 220 * 86_400_000) {
      return `<ANCHOR_MS:${value - anchorMs}>`;
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((v) => normalizeDynamicTimestamps(v, anchorMs));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = normalizeDynamicTimestamps(value[key], anchorMs);
    }
    return out;
  }
  return value;
}

function buildCases(endpointPaths, sessionToken) {
  const browserHeaders = {
    'X-WorldMonitor-Key': sessionToken,
    Origin: 'https://www.worldmonitor.app',
  };
  const userAHeaders = { 'X-WorldMonitor-Key': USER_A_KEY };
  const userBHeaders = { 'X-WorldMonitor-Key': USER_B_KEY };
  const badKeyHeaders = { 'X-WorldMonitor-Key': INVALID_USER_KEY };

  const cases = [];

  // 1. Sample 8 diverse paths per endpoint as Browser Session (wms_)
  for (const [ep, paths] of Object.entries(endpointPaths)) {
    const sample = paths.slice(0, Math.min(8, paths.length));
    for (let i = 0; i < sample.length; i++) {
      cases.push({
        id: `${ep}:session:${i}`,
        path: sample[i],
        method: 'GET',
        headers: browserHeaders,
      });
    }
    // Same representative path as User A (wm_ API key 1) and User B (wm_ API key 2)
    cases.push({
      id: `${ep}:userA`,
      path: sample[0],
      method: 'GET',
      headers: userAHeaders,
    });
    cases.push({
      id: `${ep}:userB`,
      path: sample[0],
      method: 'GET',
      headers: userBHeaders,
    });
    // Same path without auth
    cases.push({
      id: `${ep}:unauth`,
      path: sample[0],
      method: 'GET',
      headers: {},
    });
    // Same path with invalid wm_ API key
    cases.push({
      id: `${ep}:badkey`,
      path: sample[0],
      method: 'GET',
      headers: badKeyHeaders,
    });
  }

  // 2. Bad input & edge cases across hot endpoints
  const badInputCases = [
    {
      id: 'bad:acled:unknown-country',
      path: '/api/conflict/v1/list-acled-events?country=NotARealCountryXYZ',
      method: 'GET',
      headers: browserHeaders,
    },
    {
      id: 'bad:ucdp:unknown-country',
      path: '/api/conflict/v1/list-ucdp-events?country=ZZZ',
      method: 'GET',
      headers: browserHeaders,
    },
    {
      id: 'bad:unrest:unknown-country',
      path: '/api/unrest/v1/list-unrest-events?country=ZZZ',
      method: 'GET',
      headers: browserHeaders,
    },
    {
      id: 'bad:bases:invalid-type',
      path: '/api/military/v1/list-military-bases?sw_lat=10&sw_lon=10&ne_lat=20&ne_lon=20&zoom=5&type=spaceship',
      method: 'GET',
      headers: browserHeaders,
    },
    {
      id: 'bad:bases:empty-bbox',
      path: '/api/military/v1/list-military-bases',
      method: 'GET',
      headers: browserHeaders,
    },
    {
      id: 'bad:source-items:unknown-category',
      path: '/api/news/v1/list-source-items?editions=full&category=nonexistent_cat&sources=BBC%20World&lang=en',
      method: 'GET',
      headers: browserHeaders,
    },
    {
      id: 'bad:source-items:bad-lang',
      path: '/api/news/v1/list-source-items?editions=full&category=politics&sources=BBC%20World&lang=xx',
      method: 'GET',
      headers: browserHeaders,
    },
    {
      id: 'bad:jmespath:invalid-syntax',
      path: '/api/intelligence/v1/get-pizzint-status?include_gdelt=false&jmespath=[invalid',
      method: 'GET',
      headers: browserHeaders,
    },
    {
      id: 'valid:jmespath:projection',
      path: '/api/intelligence/v1/get-pizzint-status?include_gdelt=true&jmespath=tensionPairs[*].id',
      method: 'GET',
      headers: browserHeaders,
    },
    {
      id: 'bad:method-not-allowed',
      path: '/api/conflict/v1/list-ucdp-events',
      method: 'DELETE',
      headers: browserHeaders,
    },
  ];
  cases.push(...badInputCases);

  return cases;
}

async function captureCase(apiUrl, c, anchorMs) {
  const resp = await fetch(`${apiUrl}${c.path}`, {
    method: c.method,
    headers: c.headers,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await resp.text();
  const headers = {};
  for (const h of KEY_HEADERS) {
    const val = resp.headers.get(h);
    if (val !== null) headers[h] = val;
  }
  const hasEtag = Boolean(resp.headers.get('etag'));

  let canonicalBody;
  try {
    const parsed = JSON.parse(text);
    canonicalBody = JSON.stringify(normalizeDynamicTimestamps(parsed, anchorMs));
  } catch {
    canonicalBody = text;
  }
  const bodySha256 = crypto.createHash('sha256').update(canonicalBody).digest('hex');

  return {
    id: c.id,
    path: c.path,
    method: c.method,
    status: resp.status,
    headers,
    hasEtag,
    bodyBytes: Buffer.byteLength(canonicalBody),
    bodySha256,
    bodyPreview: canonicalBody.slice(0, 240),
  };
}

export async function runContractLock({
  mode = 'verify',
  apiUrl: existingApiUrl = null,
  endpointPaths: existingPaths = null,
  anchorMs: existingAnchorMs = null,
  concurrent = false,
  rebuild = true,
} = {}) {
  let srv = null;
  let apiUrl = existingApiUrl;
  let endpointPaths = existingPaths;
  let anchorMs = existingAnchorMs;

  if (!apiUrl) {
    srv = await startPerfApiServer({ port: 0, redisDelayMs: 2, convexDelayMs: 5, rebuild, quiet: true });
    apiUrl = srv.apiUrl;
    endpointPaths = srv.backend.fixtures.endpointPaths;
    anchorMs = srv.backend.fixtures.anchorMs;
  }
  anchorMs ??= Date.now();

  try {
    const sessionToken = await mintSessionToken();
    const cases = buildCases(endpointPaths, sessionToken);

    let results;
    if (concurrent) {
      // Exercise concurrent verification (checks for shared-state / race regressions under load)
      results = await Promise.all(cases.map((c) => captureCase(apiUrl, c, anchorMs)));
    } else {
      results = [];
      for (const c of cases) {
        results.push(await captureCase(apiUrl, c, anchorMs));
      }
    }

    if (mode === 'record') {
      if (existsSync(SNAPSHOT_PATH) && !process.env.ALLOW_OVERWRITE_CONTRACT_LOCK) {
        throw new Error(`Contract lock snapshot already exists at ${SNAPSHOT_PATH}. Never re-record!`);
      }
      const snapshot = {
        recordedAt: new Date(anchorMs).toISOString(),
        caseCount: results.length,
        cases: Object.fromEntries(results.map((r) => [r.id, r])),
      };
      writeFileSync(SNAPSHOT_PATH, JSON.stringify(snapshot, null, 2) + '\n');
      console.log(`[contract-lock] Recorded ${results.length} cases to ${SNAPSHOT_PATH}`);
      return { ok: true, checked: results.length, failures: [] };
    }

    if (!existsSync(SNAPSHOT_PATH)) {
      throw new Error(`Missing contract lock snapshot at ${SNAPSHOT_PATH}. Run --record first.`);
    }
    const expected = JSON.parse(readFileSync(SNAPSHOT_PATH, 'utf8'));
    const failures = [];
    const expectedIds = Object.keys(expected.cases ?? {});
    const actualById = new Map();

    if (typeof expected.caseCount === 'number' && expected.caseCount !== expectedIds.length) {
      failures.push({
        id: '__snapshot__',
        reason: `snapshot caseCount mismatch: header says ${expected.caseCount}, cases map has ${expectedIds.length}`,
      });
    }

    for (const actual of results) {
      if (actualById.has(actual.id)) {
        failures.push({ id: actual.id, reason: 'duplicate case ID produced by current run' });
        continue;
      }
      actualById.set(actual.id, actual);
      const exp = expected.cases[actual.id];
      if (!exp) {
        failures.push({ id: actual.id, reason: 'unexpected case not in snapshot' });
        continue;
      }
      if (actual.status !== exp.status) {
        failures.push({ id: actual.id, reason: `status mismatch: expected ${exp.status}, got ${actual.status}` });
      }
      if (actual.hasEtag !== exp.hasEtag) {
        failures.push({ id: actual.id, reason: `hasEtag mismatch: expected ${exp.hasEtag}, got ${actual.hasEtag}` });
      }
      if (JSON.stringify(actual.headers) !== JSON.stringify(exp.headers)) {
        failures.push({
          id: actual.id,
          reason: `headers mismatch:\n  expected: ${JSON.stringify(exp.headers)}\n  actual:   ${JSON.stringify(actual.headers)}`,
        });
      }
      if (actual.bodySha256 !== exp.bodySha256) {
        failures.push({
          id: actual.id,
          reason: `body mismatch (bytes expected=${exp.bodyBytes}, actual=${actual.bodyBytes}):\n  expected preview: ${exp.bodyPreview}\n  actual preview:   ${actual.bodyPreview}`,
        });
      }
    }

    for (const expId of expectedIds) {
      if (!actualById.has(expId)) {
        failures.push({ id: expId, reason: 'locked snapshot case missing from current run' });
      }
    }

    if (results.length !== expectedIds.length) {
      failures.push({
        id: '__count__',
        reason: `case count mismatch: expected ${expectedIds.length} locked cases, ran ${results.length}`,
      });
    }

    if (failures.length > 0) {
      console.error(`[contract-lock] FAILED (${failures.length}/${results.length} cases):`);
      for (const f of failures.slice(0, 10)) {
        console.error(`  - ${f.id}: ${f.reason}`);
      }
      return { ok: false, checked: results.length, failures };
    }

    console.log(`[contract-lock] PASS (${results.length}/${results.length} cases matched snapshot${concurrent ? ' [concurrent]' : ''})`);
    return { ok: true, checked: results.length, failures: [] };
  } finally {
    if (srv) await srv.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const record = process.argv.includes('--record');
  const concurrent = process.argv.includes('--concurrent');
  const noRebuild = process.argv.includes('--no-rebuild');
  const res = await runContractLock({
    mode: record ? 'record' : 'verify',
    concurrent,
    rebuild: !noRebuild,
  });
  if (!res.ok) process.exit(1);
}
