// Drives the real relay process: an allowlisted feed host whose DNS flips to a
// private address after a good body was cached, concurrent followers, the
// negative cache, a mixed public/private answer set, the body cap, every
// redirect hop shape, and the request headers an edge requires before it
// answers. The relay is spawned with a transport shim
// (tests/_lib/ais-relay-rss-ssrf-preload.cjs) so no real DNS or network is used.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { RSS_BROWSER_UA } from '../api/_rss-fetch-headers.js';

const relayScript = fileURLToPath(new URL('../scripts/ais-relay.cjs', import.meta.url));
const preload = fileURLToPath(new URL('./_lib/ais-relay-rss-ssrf-preload.cjs', import.meta.url));
const TARGET = 'feeds.bbci.co.uk';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

function get(port, pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname, headers, timeout: 8000 }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function startRelay(t, upstreamPort, ctl, envOverrides = {}) {
  const ws = http.createServer((_req, res) => { res.writeHead(429); res.end(); });
  const wsPort = await listen(ws);
  t.after(() => new Promise((resolve) => ws.close(resolve)));

  const child = spawn(process.execPath, ['--require', preload, relayScript], {
    env: {
      ...process.env,
      AISSTREAM_API_KEY: 'test-key',
      AISSTREAM_URL: `ws://127.0.0.1:${wsPort}/stream`,
      RELAY_SHARED_SECRET: 'relay-secret',
      RELAY_EDGE_PROOF_SECRET: '',
      RELAY_TEST_MODE: 'true',
      NODE_ENV: 'test',
      PORT: '0',
      RELAY_TEST_RSS_CACHE_TTL_MS: '50',
      RSS_TEST_TARGET: TARGET,
      RSS_TEST_LOCAL_PORT: String(upstreamPort),
      RSS_TEST_CTL: ctl,
      ...envOverrides,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { if (child.exitCode == null) child.kill('SIGKILL'); });
  const log = { text: '' };
  child.stdout.on('data', (chunk) => { log.text += chunk; });
  child.stderr.on('data', (chunk) => { log.text += chunk; });
  await waitFor(() => log.text.includes('WebSocket relay on port'), 'relay startup');
  const port = Number(log.text.match(/WebSocket relay on port (\d+)/)[1]);
  return { child, port, log };
}

const feed = (pathname) => `/rss?url=${encodeURIComponent(`http://${TARGET}${pathname}`)}`;

test('relay /rss: rotating forged IP headers cannot bypass the origin rate limit', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rss-rate-limit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ctl = path.join(dir, 'mode');
  fs.writeFileSync(ctl, 'reroute');
  let upstreamHits = 0;
  const upstream = http.createServer((_req, res) => {
    upstreamHits += 1;
    res.writeHead(200, { 'Content-Type': 'application/xml', Connection: 'close' });
    res.end('<rss/>');
  });
  const upstreamPort = await listen(upstream);
  t.after(() => new Promise((resolve) => upstream.close(resolve)));
  const { port } = await startRelay(t, upstreamPort, ctl, {
    RELAY_RSS_RATE_LIMIT_MAX: '2',
    RELAY_RATE_LIMIT_WINDOW_MS: '60000',
  });

  for (let i = 1; i <= 4; i++) {
    const response = await get(port, feed(`/good?cache-bust=${i}`), {
      'CF-Connecting-IP': `203.0.113.${i}`,
      'X-Real-IP': `198.51.100.${i}`,
      'X-Forwarded-For': `192.0.2.${i}`,
    });
    assert.equal(response.status, i <= 2 ? 200 : 429, `request ${i}`);
    if (i > 2) {
      assert.equal(response.headers['x-ratelimit-limit'], '2');
      assert.equal(response.headers['x-ratelimit-remaining'], '0');
      assert.ok(Number(response.headers['retry-after']) > 0);
    }
  }
  assert.equal(upstreamHits, 2, 'throttled cache-busting requests never reach the publisher');
  assert.equal((await get(port, feed('/good?no-headers'))).status, 429,
    'removing the headers does not create another bucket');
  assert.equal((await get(port, '/health')).status, 200, 'health stays exempt');
});

test('relay public routes: anonymous callers cannot exhaust the bucket the relay-secret callers use', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rss-rate-limit-split-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ctl = path.join(dir, 'mode');
  fs.writeFileSync(ctl, 'reroute');
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/xml', Connection: 'close' });
    res.end('<rss/>');
  });
  const upstreamPort = await listen(upstream);
  t.after(() => new Promise((resolve) => upstream.close(resolve)));
  const { port } = await startRelay(t, upstreamPort, ctl, {
    RELAY_EDGE_PROOF_SECRET: 'edge-test-only',
    RELAY_RSS_RATE_LIMIT_MAX: '2',
    RELAY_RATE_LIMIT_MAX: '2',
    RELAY_RATE_LIMIT_WINDOW_MS: '60000',
  });
  const secret = { 'x-relay-key': 'relay-secret' };

  // Unknown widget-agent paths answer 404 without spending anyone's quota.
  for (let i = 0; i < 4; i++) {
    assert.equal((await get(port, '/widget-agent/x')).status, 404, `junk widget path ${i}`);
  }

  // The anonymous caller fills both public buckets for its socket peer.
  for (let i = 1; i <= 3; i++) {
    assert.equal((await get(port, feed(`/good?anon=${i}`))).status, i <= 2 ? 200 : 429, `anon rss ${i}`);
    assert.equal((await get(port, '/widget-agent/health')).status === 429, i > 2, `anon widget ${i}`);
  }
  // A wrong secret is still anonymous.
  assert.equal((await get(port, feed('/good?wrong'), { 'x-relay-key': 'nope' })).status, 429);
  assert.equal((await get(port, '/widget-agent/health', { 'x-relay-key': 'nope' })).status, 429);

  const visitor = (ip) => ({ 'x-wm-relay-edge-proof': 'edge-test-only', 'cf-connecting-ip': ip });
  for (const headers of [
    { ...visitor('192.0.2.1'), 'x-wm-relay-edge-proof': 'invalid' },
    visitor('192.0.2.1, 192.0.2.2'),
    { 'x-wm-relay-edge-proof': 'edge-test-only' },
  ]) {
    assert.equal((await get(port, feed('/good'), headers)).status, 429);
  }

  for (const [ip, expected] of [
    ['192.0.2.1', 200], ['::ffff:c000:201', 200], ['192.0.2.1', 429], ['192.0.2.2', 200],
  ]) {
    assert.equal((await get(port, feed('/good'), visitor(ip))).status, expected);
  }
  assert.notEqual((await get(port, '/widget-agent/health', visitor('192.0.2.1'))).status, 429);
  for (const [ip, expected] of [
    ['2001:db8::1', 200], ['2001:0db8:0:0::2', 200], ['2001:db8::3', 429], ['2001:db8:0:1::1', 200],
  ]) {
    assert.equal((await get(port, feed('/good'), visitor(ip))).status, expected);
  }
  assert.equal((await get(port, feed('/good'), { ...secret, ...visitor('192.0.2.1') })).status, 200);

  // The same peer holding the relay secret (the Vercel edge proxies) still gets through.
  assert.equal((await get(port, feed('/good?edge=1'), secret)).status, 200, 'secret-holding rss caller');
  assert.notEqual((await get(port, '/widget-agent/health', secret)).status, 429, 'secret-holding widget caller');
});

test('relay /rss: a blocked DNS answer is a terminal 403 for every caller and nothing stale leaks', async (t) => {
  const ctl = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rss-ssrf-')), 'mode');
  fs.writeFileSync(ctl, 'reroute');
  let upstreamHits = 0;
  const upstream = http.createServer((req, res) => {
    upstreamHits += 1;
    if (req.url === '/good') {
      res.writeHead(200, { 'Content-Type': 'application/xml', Connection: 'close' });
      return res.end('<rss><channel><title>ok</title></channel></rss>');
    }
    if (req.url === '/big') {
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      const chunk = Buffer.alloc(256 * 1024, 'a');
      let sent = 0;
      const pump = () => {
        while (sent < 8 * 1024 * 1024) {
          sent += chunk.length;
          if (!res.write(chunk)) return res.once('drain', pump);
        }
        res.end();
      };
      res.on('error', () => {});
      return pump();
    }
    res.writeHead(404);
    res.end();
  });
  const upstreamPort = await listen(upstream);
  t.after(() => new Promise((resolve) => upstream.close(resolve)));
  const { child, port, log } = await startRelay(t, upstreamPort, ctl);

  const seed = await get(port, feed('/good'));
  assert.equal(seed.status, 200);
  assert.equal(seed.headers['content-type'], 'text/plain');
  assert.equal(seed.headers['x-cache'], 'MISS');
  const hitsAfterSeed = upstreamHits;
  await sleep(120);

  fs.writeFileSync(ctl, 'private');
  const [first, follower] = await Promise.all([get(port, feed('/good')), get(port, feed('/good'))]);
  assert.equal(first.status, 403);
  assert.equal(first.headers['cache-control'], 'no-store');
  assert.equal(first.headers['cdn-cache-control'], 'no-store');
  assert.equal(follower.status, 403);
  assert.ok(!first.body.includes('<rss') && !follower.body.includes('<rss'), 'the cached body must not leak');

  const later = await get(port, feed('/good'));
  assert.equal(later.status, 403, 'a caller inside the negative TTL gets the 403 without a lookup');
  assert.ok(!later.body.includes('<rss'));
  assert.ok(!log.text.includes('BACKOFF-STALE'), 'a block must not enter backoff');
  assert.equal(upstreamHits, hitsAfterSeed, 'the upstream is never contacted on a blocked answer');

  fs.writeFileSync(ctl, 'mixed');
  const mixed = await get(port, feed('/good?v=2'));
  assert.equal(mixed.status, 403, 'one private answer in a mixed set blocks the fetch');

  fs.writeFileSync(ctl, 'reroute');
  const big = await get(port, feed('/big'));
  assert.equal(big.status, 502);
  assert.match(big.body, /Feed too large/);
  const health = await get(port, '/health');
  assert.equal(child.exitCode, null, 'the relay survives the body cap');
  assert.equal(health.status, 200);
  const suspicious = log.text.split('\n').filter((line) => /ERR_HTTP_HEADERS_SENT|Unhandled|uncaught|TypeError|write after end/i.test(line));
  assert.deepEqual(suspicious, []);
});

test('relay /rss: redirect hops are gated and a malformed Location cannot exit the relay', async (t) => {
  const ctl = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rss-ssrf-')), 'mode');
  fs.writeFileSync(ctl, 'reroute');
  const upstream = http.createServer((req, res) => {
    const headers = { Connection: 'close' };
    if (req.url === '/ftp') { res.writeHead(302, { ...headers, Location: `ftp://${TARGET}/x` }); return res.end(); }
    if (req.url === '/js') { res.writeHead(302, { ...headers, Location: 'javascript:alert(1)' }); return res.end(); }
    if (req.url === '/httpx') { res.writeHead(302, { ...headers, Location: 'httpx://10.0.0.5/x' }); return res.end(); }
    if (req.url === '/elsewhere') { res.writeHead(302, { ...headers, Location: 'http://169.254.169.254/latest' }); return res.end(); }
    if (req.url === '/rel') { res.writeHead(302, { ...headers, Location: '/good' }); return res.end(); }
    if (req.url === '/bad') { res.writeHead(302, { ...headers, Location: 'http://[bad' }); return res.end(); }
    if (req.url === '/good') { res.writeHead(200, { ...headers, 'Content-Type': 'application/xml' }); return res.end('<rss/>'); }
    res.writeHead(404, headers);
    res.end();
  });
  const upstreamPort = await listen(upstream);
  t.after(() => new Promise((resolve) => upstream.close(resolve)));
  const { child, port, log } = await startRelay(t, upstreamPort, ctl);

  const initialFtp = await get(port, `/rss?url=${encodeURIComponent(`ftp://${TARGET}/x`)}`);
  assert.equal(initialFtp.status, 403, 'the initial URL is protocol gated');

  for (const hop of ['/ftp', '/js', '/httpx', '/elsewhere']) {
    const res = await get(port, feed(hop));
    assert.equal(res.status, 403, `redirect to ${hop} target must be refused`);
    await sleep(80);
  }

  const relative = await get(port, feed('/rel'));
  assert.equal(relative.status, 200, 'a relative Location resolves against the hop and is followed');
  assert.match(relative.body, /<rss\/>/);

  const malformed = await get(port, feed('/bad'));
  assert.equal(malformed.status, 502);
  assert.match(malformed.body, /Malformed redirect/);
  const health = await get(port, '/health');
  assert.equal(child.exitCode, null, 'a malformed Location must not exit the relay');
  assert.equal(health.status, 200);
  assert.ok(!/Invalid URL|uncaught/i.test(log.text));
});

// Smartraveller's Akamai edge completes TLS and then never answers a request
// that carries no Accept-Encoding header (measured 2026-10-23: 100 s with no
// response; any Accept-Encoding value answers in under a second). The relay's
// Railway logs showed `read ETIMEDOUT` about 11 s after every Smartraveller
// miss, and the advisory seed stored no Australian item from at least
// 2026-09-23. This upstream reproduces that edge.
test('relay /rss: an edge that stalls without Accept-Encoding gets one and the gzip body is decoded', async (t) => {
  const ctl = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rss-ssrf-')), 'mode');
  fs.writeFileSync(ctl, 'reroute');
  const fixture = fs.readFileSync(new URL('./fixtures/smartraveller-advisories-2026-10-23.rss', import.meta.url));
  const seen = [];
  const stalled = new Set();
  const upstream = http.createServer((req, res) => {
    seen.push(req.headers['accept-encoding']);
    if (!req.headers['accept-encoding']) { stalled.add(res); return; }
    res.writeHead(200, { 'Content-Type': 'application/rss+xml', 'Content-Encoding': 'gzip', Connection: 'close' });
    res.end(zlib.gzipSync(fixture));
  });
  const upstreamPort = await listen(upstream);
  t.after(() => new Promise((resolve) => {
    for (const res of stalled) res.destroy();
    upstream.close(resolve);
  }));
  const { port } = await startRelay(t, upstreamPort, ctl);

  const res = await get(port, feed('/countries/documents/index.rss'));
  assert.match(String(seen[0]), /\bgzip\b/, 'the relay must send Accept-Encoding upstream');
  assert.equal(res.status, 200);
  assert.equal(res.body, fixture.toString('utf8'), 'the relay serves the decoded feed');
});

// From 2026-12-04 the same edge also stalled every relay request that claimed
// to be Chrome without Chrome's Sec-Fetch-Mode header: `read ETIMEDOUT` from
// Railway and from a laptop, while the identical request with
// `Sec-Fetch-Mode: cors` answered 200 with the full register in under 0.5 s
// (measured from the ais-relay container on 2026-12-05, 3 of 3 each way).
// Cloudflare then kept serving an Akamai 403 page from before the stall, so the
// advisory seed logged HTTP 403 and published no Australian level.
test('relay /rss: Smartraveller gets the Sec-Fetch-Mode header its edge requires', async (t) => {
  const target = 'www.smartraveller.gov.au';
  const ctl = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rss-ssrf-')), 'mode');
  fs.writeFileSync(ctl, 'reroute');
  const fixture = fs.readFileSync(new URL('./fixtures/smartraveller-advisories-2026-10-23.rss', import.meta.url));
  const seen = [];
  const stalled = new Set();
  const upstream = http.createServer((req, res) => {
    seen.push(req.headers['sec-fetch-mode']);
    if (req.headers['sec-fetch-mode'] !== 'cors') { stalled.add(res); return; }
    res.writeHead(200, { 'Content-Type': 'application/rss+xml', 'Content-Encoding': 'gzip', Connection: 'close' });
    res.end(zlib.gzipSync(fixture));
  });
  const upstreamPort = await listen(upstream);
  t.after(() => new Promise((resolve) => {
    for (const res of stalled) res.destroy();
    upstream.close(resolve);
  }));
  const { port } = await startRelay(t, upstreamPort, ctl, { RSS_TEST_TARGET: target });

  const res = await get(port, `/rss?url=${encodeURIComponent(`http://${target}/countries/documents/index.rss`)}`);
  assert.equal(seen[0], 'cors', 'the relay must send Sec-Fetch-Mode: cors to Smartraveller');
  assert.equal(res.status, 200);
  assert.equal(res.body, fixture.toString('utf8'));
});

// Measured from a Mac on 2026-12-11 with the relay's own header set:
// cyber.gov.au stalled with no Sec-Fetch headers and with Sec-Fetch-Mode alone,
// and answered 200 with Mode, Dest and Site; BleepingComputer's Cloudflare edge
// answered the Chrome UA with a 403 challenge and an honest UA with the feed.
const EDGE_HEADER_CASES = [
  {
    target: 'www.cyber.gov.au',
    feedPath: '/rss/alerts',
    required: { 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty', 'sec-fetch-site': 'cross-site' },
    refuse: 'stall',
  },
  {
    target: 'www.bleepingcomputer.com',
    feedPath: '/feed/',
    required: { 'user-agent': 'WorldMonitor/1.0 (+https://www.worldmonitor.app)' },
    refuse: 'challenge',
  },
  {
    target: 'newsroom.co.nz',
    feedPath: '/feed/',
    required: { 'user-agent': 'WorldMonitor/1.0 (+https://www.worldmonitor.app)' },
    refuse: 'challenge',
  },
  // Every other host gets the validator's browser. Some edges refuse older
  // Chrome versions, so a second string here fails feeds the validator reads.
  {
    target: TARGET,
    feedPath: '/news/rss.xml',
    required: { 'user-agent': RSS_BROWSER_UA },
    refuse: 'challenge',
  },
];

test('relay /rss: keeps the feed charset on a miss and a cache hit', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rss-charset-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ctl = path.join(dir, 'mode');
  fs.writeFileSync(ctl, 'reroute');
  let requests = 0;
  const upstream = http.createServer((req, res) => {
    requests++;
    res.writeHead(200, { 'Content-Type': 'application/rss+xml; other="; charset=windows-1252"; Charset="utf-16"', Connection: 'close' });
    res.end(Buffer.from('<?xml version="1.0"?><rss><channel/></rss>', 'utf16le'));
  });
  const upstreamPort = await listen(upstream);
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const { port } = await startRelay(t, upstreamPort, ctl, { RELAY_TEST_RSS_CACHE_TTL_MS: '60000' });
  const pathname = `/rss?url=${encodeURIComponent(`http://${TARGET}/charset.xml`)}`;
  for (const cache of ['MISS', 'HIT']) {
    const res = await get(port, pathname);
    assert.equal(res.status, 200);
    assert.equal(res.headers['x-cache'], cache);
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['content-security-policy'], "sandbox; default-src 'none'");
    assert.equal(res.headers['content-type'], 'text/plain; charset=utf-16');
  }
  assert.equal(requests, 1);
});

test('relay /rss: upstream errors and stale feeds retain plain-text response headers', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rss-stale-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ctl = path.join(dir, 'mode');
  fs.writeFileSync(ctl, 'reroute');
  let healthy = true;
  const upstream = http.createServer((_req, res) => {
    res.writeHead(healthy ? 200 : 503, { 'Content-Type': 'text/html' });
    res.end(healthy ? '<rss/>' : 'unavailable');
  });
  const upstreamPort = await listen(upstream);
  t.after(() => upstream.close());
  const { port } = await startRelay(t, upstreamPort, ctl);
  assert.equal((await get(port, feed('/cached'))).status, 200);
  healthy = false;
  await sleep(120);
  const stale = await get(port, feed('/cached'));
  const error = await get(port, feed('/uncached'));
  assert.equal(stale.headers['x-relay-stale'], '1');
  assert.equal(stale.body, '<rss/>');
  assert.equal(error.status, 503);
  assert.equal(error.body, 'unavailable');
  for (const { headers } of [stale, error]) {
    assert.equal(headers['content-type'], 'text/plain');
    assert.equal(headers['x-content-type-options'], 'nosniff');
    assert.equal(headers['content-security-policy'], "sandbox; default-src 'none'");
  }
});

test('relay /rss: a 304 can correct the charset without replacing the feed body', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rss-revalidate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ctl = path.join(dir, 'mode');
  fs.writeFileSync(ctl, 'reroute');
  const body = '<rss><channel><title>café</title></channel></rss>';
  const upstream = http.createServer((req, res) => {
    if (req.headers['if-none-match'] === '"v1"') {
      res.writeHead(304, { 'Content-Type': 'application/rss+xml; charset=utf-8' });
      return res.end();
    }
    res.writeHead(200, { ETag: '"v1"', 'Content-Type': 'application/rss+xml; charset=utf-16' });
    res.end(body);
  });
  const upstreamPort = await listen(upstream);
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const { port } = await startRelay(t, upstreamPort, ctl);
  const pathname = `/rss?url=${encodeURIComponent(`http://${TARGET}/revalidate.xml`)}`;
  const first = await get(port, pathname);
  assert.equal(first.headers['content-type'], 'text/plain; charset=utf-16');
  await new Promise(resolve => setTimeout(resolve, 100));
  const refreshed = await get(port, pathname);
  assert.equal(refreshed.headers['x-cache'], 'REVALIDATED');
  assert.equal(refreshed.headers['content-type'], 'text/plain; charset=utf-8');
  assert.equal(refreshed.body, body);
});

for (const { target, feedPath, required, refuse } of EDGE_HEADER_CASES) {
  test(`relay /rss: ${target} gets the headers its edge requires`, async (t) => {
    const ctl = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rss-ssrf-')), 'mode');
    fs.writeFileSync(ctl, 'reroute');
    const body = '<?xml version="1.0"?><rss version="2.0"><channel><title>feed</title></channel></rss>';
    const seen = [];
    const stalled = new Set();
    const upstream = http.createServer((req, res) => {
      seen.push(req.headers);
      const accepted = Object.entries(required).every(([name, value]) => req.headers[name] === value);
      if (!accepted && refuse === 'stall') { stalled.add(res); return; }
      if (!accepted) { res.writeHead(403, { 'Content-Type': 'text/html', Connection: 'close' }); res.end('<html>Just a moment...</html>'); return; }
      res.writeHead(200, { 'Content-Type': 'application/rss+xml', Connection: 'close' });
      res.end(body);
    });
    const upstreamPort = await listen(upstream);
    t.after(() => new Promise((resolve) => {
      for (const res of stalled) res.destroy();
      upstream.close(resolve);
    }));
    const { port } = await startRelay(t, upstreamPort, ctl, { RSS_TEST_TARGET: target });

    const res = await get(port, `/rss?url=${encodeURIComponent(`http://${target}${feedPath}`)}`);
    for (const [name, value] of Object.entries(required)) {
      assert.equal(seen[0]?.[name], value, `the relay must send ${name}: ${value} to ${target}`);
    }
    assert.equal(res.status, 200);
    assert.equal(res.body, body);
  });
}
