// Drives the real relay process. Cloudflare sits in front of the relay and keys
// its cache on the URL alone, so a `public` or `s-maxage` response to a caller
// holding the relay secret is replayed to any later caller without it. Routes
// that serve R4 post text (Telegram, X) or Pro-gated, per-call-billed
// AviationStack data must therefore never be storable by a shared cache.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const relayScript = fileURLToPath(new URL('../scripts/ais-relay.cjs', import.meta.url));
const preload = fileURLToPath(new URL('./_lib/ais-relay-aviationstack-preload.cjs', import.meta.url));
const SECRET = 'relay-secret';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

function get(port, pathname, { auth = true } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get({
      host: '127.0.0.1', port, path: pathname, timeout: 8000,
      headers: auth ? { authorization: `Bearer ${SECRET}` } : {},
    }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
    });
    req.on('timeout', () => { req.destroy(new Error('relay did not answer')); });
    req.on('error', reject);
  });
}

function waitFor(predicate, description, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (predicate()) { clearInterval(timer); resolve(); }
      else if (Date.now() - started > timeoutMs) { clearInterval(timer); reject(new Error(`timeout: ${description}`)); }
    }, 20);
  });
}

async function startRelay(t) {
  const ws = http.createServer((_req, res) => { res.writeHead(429); res.end(); });
  const wsPort = await listen(ws);
  t.after(() => new Promise((resolve) => ws.close(resolve)));

  const child = spawn(process.execPath, ['--require', preload, relayScript], {
    env: {
      ...process.env,
      AISSTREAM_API_KEY: 'test-key',
      AISSTREAM_URL: `ws://127.0.0.1:${wsPort}/stream`,
      AVIATIONSTACK_API: 'aviationstack-test-key',
      RELAY_SHARED_SECRET: SECRET,
      RELAY_TEST_MODE: 'true',
      NODE_ENV: 'test',
      PORT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { if (child.exitCode == null) child.kill('SIGKILL'); });
  const log = { text: '' };
  child.stdout.on('data', (chunk) => { log.text += chunk; });
  child.stderr.on('data', (chunk) => { log.text += chunk; });
  await waitFor(() => log.text.includes('WebSocket relay on port'), 'relay startup');
  const port = Number(log.text.match(/WebSocket relay on port (\d+)/)[1]);
  return { port, log };
}

function assertNotSharedCacheable(res, label) {
  assert.equal(res.status, 200, `${label}: status`);
  for (const name of ['cache-control', 'cdn-cache-control']) {
    const value = String(res.headers[name] ?? '');
    assert.match(value, /\bno-store\b/, `${label}: ${name} must be no-store, got ${JSON.stringify(value)}`);
    assert.doesNotMatch(value, /\bpublic\b|\bs-maxage\b/, `${label}: ${name} must not allow shared caching, got ${JSON.stringify(value)}`);
  }
}

test('relay: credentialed R4 and Pro routes are never storable by a shared cache', async (t) => {
  const { port, log } = await startRelay(t);

  for (const path of ['/telegram', '/telegram/feed?limit=50', '/x', '/x/feed?limit=50']) {
    assertNotSharedCacheable(await get(port, path), path);
  }

  const flightPath = '/aviationstack?flight_iata=BA117&flight_date=2026-12-08&limit=5';
  const upstream = await get(port, flightPath);
  assert.equal(upstream.headers['x-aviation-source'], 'relay-upstream');
  assertNotSharedCacheable(upstream, 'aviationstack upstream path');
  const cached = await get(port, flightPath);
  assert.equal(cached.headers['x-aviation-source'], 'relay-cache');
  assertNotSharedCacheable(cached, 'aviationstack relay-cache path');
  assert.equal([...log.text.matchAll(/AVIATIONSTACK_UPSTREAM_CALL/g)].length, 1,
    'the relay in-memory cache still absorbs the repeat lookup');

  // Stale fallbacks: an expired entry is served when upstream errors or times out.
  const stalePath = '/aviationstack?flight_iata=STALE1&flight_date=2026-12-08&limit=5';
  assert.equal((await get(port, stalePath)).headers['x-aviation-source'], 'relay-upstream');
  for (const failure of ['network error', 'timeout']) {
    const stale = await get(port, stalePath);
    assert.equal(stale.headers['x-aviation-source'], 'relay-stale', `stale fallback on ${failure}`);
    assertNotSharedCacheable(stale, `aviationstack relay-stale path (${failure})`);
  }

  for (const path of ['/telegram/feed?limit=50', '/x/feed?limit=50', flightPath]) {
    assert.equal((await get(port, path, { auth: false })).status, 401, `${path} without the relay secret`);
  }
});

// Ship positions (MMSI with coordinates) are licensed for World Monitor's own
// apps only (#11665), so a reply carrying them must never sit in Cloudflare's
// URL-keyed cache where a caller without the relay secret could read it. The
// counts-only snapshot carries density and disruptions and may stay cacheable.
test('relay: AIS snapshot replies with ship positions are never storable by a shared cache', async (t) => {
  const { port } = await startRelay(t);

  for (const path of ['/ais/snapshot?candidates=true', '/ais/snapshot?candidates=true&tankers=true', '/ais/snapshot?candidates=false&tankers=true&bbox=20,50,30,60']) {
    assertNotSharedCacheable(await get(port, path), path);
  }
  const counts = await get(port, '/ais/snapshot?candidates=false');
  assert.equal(counts.status, 200);
  assert.match(String(counts.headers['cdn-cache-control'] ?? ''), /\bpublic\b/, 'the counts-only snapshot keeps its short shared cache');
});

// Cloudflare stamps its zone browser TTL (30 minutes) on any response that
// carries no Cache-Control, so a bare 401 or 403 was held by the caller's browser
// long after the caller fixed its credentials (observed live on /opensky).
test('relay: auth rejections are never cacheable', async (t) => {
  const { port } = await startRelay(t);

  for (const path of ['/opensky', '/telegram/feed?limit=50', '/ais/snapshot', '/status']) {
    const res = await get(port, path, { auth: false });
    assert.equal(res.status, 401, `${path}: status`);
    assert.match(String(res.headers['cache-control'] ?? ''), /\bno-store\b/,
      `${path}: a 401 must be no-store, got ${JSON.stringify(res.headers['cache-control'])}`);
  }

  // Not every error goes through one helper: this 404 is written directly.
  const junk = await get(port, '/widget-agent/not-a-route', { auth: false });
  assert.equal(junk.status, 404);
  assert.match(String(junk.headers['cache-control'] ?? ''), /\bno-store\b/, 'a directly written 404 must be no-store');
});

test('relay: defaultErrorsToNoStore preserves explicit Cache-Control policies and leaves 2xx untouched', async (t) => {
  const src = readFileSync(relayScript, 'utf8');
  const start = src.indexOf('function defaultErrorsToNoStore(res)');
  assert.notEqual(start, -1, 'defaultErrorsToNoStore must exist in scripts/ais-relay.cjs');
  const open = src.indexOf('{', start);
  let depth = 0;
  let end = -1;
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) { end = i + 1; break; }
    }
  }
  assert.notEqual(end, -1, 'defaultErrorsToNoStore block must be balanced');
  const defaultErrorsToNoStore = vm.runInNewContext(`(${src.slice(start, end)})`);

  const server = http.createServer((req, res) => {
    defaultErrorsToNoStore(res);
    if (req.url === '/explicit-header') {
      res.setHeader('Cache-Control', 'private, max-age=5');
      res.writeHead(429);
    } else if (req.url === '/explicit-object') {
      res.writeHead(429, { 'cache-control': 'private, max-age=10' });
    } else if (req.url === '/explicit-array') {
      res.writeHead(429, ['Content-Type', 'application/json', 'Cache-Control', 'private, max-age=15']);
    } else if (req.url === '/ok') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
    } else {
      res.writeHead(500);
    }
    res.end();
  });
  const port = await listen(server);
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const fromSetHeader = await get(port, '/explicit-header', { auth: false });
  assert.equal(fromSetHeader.status, 429);
  assert.equal(fromSetHeader.headers['cache-control'], 'private, max-age=5');

  const fromObject = await get(port, '/explicit-object', { auth: false });
  assert.equal(fromObject.status, 429);
  assert.equal(fromObject.headers['cache-control'], 'private, max-age=10');

  const fromArray = await get(port, '/explicit-array', { auth: false });
  assert.equal(fromArray.status, 429);
  assert.equal(fromArray.headers['cache-control'], 'private, max-age=15');

  const ok = await get(port, '/ok', { auth: false });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers['cache-control'], undefined);

  const bareError = await get(port, '/bare-error', { auth: false });
  assert.equal(bareError.status, 500);
  assert.equal(bareError.headers['cache-control'], 'no-store');
});
