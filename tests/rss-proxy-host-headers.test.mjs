import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import dns from 'node:dns/promises';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

// Feed Validation already applies RSS_HOST_EXTRA_HEADERS (see
// tests/feed-validator-config-drift.test.mjs). The desktop sidecar and the
// Vite dev RSS proxy must send the same per-host extras (#13133).
const requireCjs = createRequire(import.meta.url);
const {
  RSS_BROWSER_UA,
  RSS_HOST_EXTRA_HEADERS,
} = requireCjs('../scripts/shared/rss-host-headers.cjs');

const CHROME_131_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

delete process.env.WS_RELAY_URL;
const TEST_LOCAL_API_TOKEN = 'rss-host-headers-test-token';
process.env.LOCAL_API_TOKEN = TEST_LOCAL_API_TOKEN;

// Capture undici before the sidecar patches globalThis.fetch (SSRF guard).
const nativeFetch = globalThis.fetch;
const { createLocalApiServer } = await import('../src-tauri/sidecar/local-api-server.mjs');

function headersOf(raw) {
  if (!raw) return {};
  const entries = raw instanceof Headers ? [...raw.entries()] : Object.entries(raw);
  return Object.fromEntries(entries.map(([name, value]) => [name.toLowerCase(), value]));
}

function lower(headers) {
  return Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
}

async function setupApiDir() {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'wm-rss-host-headers-'));
  const apiDir = path.join(tempRoot, 'api');
  await mkdir(apiDir, { recursive: true });
  return {
    apiDir,
    async cleanup() {
      await rm(tempRoot, { recursive: true, force: true });
    },
  };
}

function stubRssUpstream() {
  const originalResolve4 = dns.resolve4;
  const originalResolve6 = dns.resolve6;
  const originalHttpsRequest = https.request;
  const outbound = [];
  dns.resolve4 = async () => ['93.184.216.34'];
  dns.resolve6 = async () => {
    const error = new Error('No AAAA records');
    error.code = 'ENODATA';
    throw error;
  };
  https.request = (options, onResponse) => {
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.write = () => {};
    req.destroy = (error) => {
      if (error) req.emit('error', error);
    };
    req.end = () => {
      queueMicrotask(() => {
        const res = new EventEmitter();
        res.statusCode = 200;
        res.statusMessage = 'OK';
        res.headers = { 'content-type': 'application/rss+xml' };
        onResponse(res);
        res.emit('data', Buffer.from('<rss />'));
        res.emit('end');
      });
    };
    outbound.push({ options, req });
    return req;
  };
  return {
    outbound,
    restore() {
      dns.resolve4 = originalResolve4;
      dns.resolve6 = originalResolve6;
      https.request = originalHttpsRequest;
    },
  };
}

function authFetch(url) {
  return fetch(url, { headers: { Authorization: `Bearer ${TEST_LOCAL_API_TOKEN}` } });
}

describe('desktop sidecar RSS proxy applies RSS_HOST_EXTRA_HEADERS (#13133)', { concurrency: false }, () => {
  let app;
  let port;
  let localApi;
  let upstream;

  before(async () => {
    localApi = await setupApiDir();
    upstream = stubRssUpstream();
    app = await createLocalApiServer({
      port: 0,
      apiDir: localApi.apiDir,
      logger: { log() {}, warn() {}, error() {} },
    });
    ({ port } = await app.start());
  });

  after(async () => {
    upstream?.restore();
    if (app) await app.close();
    if (localApi) await localApi.cleanup();
  });

  for (const [host, extra] of RSS_HOST_EXTRA_HEADERS) {
    it(`sends ${host} its extra headers`, async () => {
      upstream.outbound.length = 0;
      const response = await authFetch(
        `http://127.0.0.1:${port}/api/rss-proxy?url=${encodeURIComponent(`https://${host}/feed`)}`,
      );
      assert.equal(response.status, 200, await response.clone().text());
      await response.body?.cancel();
      assert.equal(upstream.outbound.length, 1, `${host} must produce one upstream fetch`);
      const sent = headersOf(upstream.outbound[0].options.headers);
      for (const [name, value] of Object.entries(lower(extra))) {
        assert.equal(sent[name], value, `${host} must get ${name}: ${value}`);
      }
    });
  }

  it('uses RSS_BROWSER_UA, not hardcoded Chrome 131, on hosts without a User-Agent override', async () => {
    upstream.outbound.length = 0;
    const response = await authFetch(
      `http://127.0.0.1:${port}/api/rss-proxy?url=${encodeURIComponent('https://www.smartraveller.gov.au/feed')}`,
    );
    assert.equal(response.status, 200);
    await response.body?.cancel();
    const sent = headersOf(upstream.outbound[0].options.headers);
    assert.equal(sent['user-agent'], RSS_BROWSER_UA);
    assert.notEqual(sent['user-agent'], CHROME_131_UA);
    assert.doesNotMatch(sent['user-agent'], /Chrome\/131/);
  });

  it('leaves other hosts on the default browser headers', async () => {
    upstream.outbound.length = 0;
    const response = await authFetch(
      `http://127.0.0.1:${port}/api/rss-proxy?url=${encodeURIComponent('https://feeds.bbci.co.uk/news/rss.xml')}`,
    );
    assert.equal(response.status, 200);
    await response.body?.cancel();
    const sent = headersOf(upstream.outbound[0].options.headers);
    assert.equal(sent['user-agent'], RSS_BROWSER_UA);
    assert.equal(sent['sec-fetch-dest'], undefined);
    assert.equal(sent['sec-fetch-mode'], undefined);
  });
});

describe('Vite RSS proxy applies RSS_HOST_EXTRA_HEADERS (#13133)', { concurrency: false }, () => {
  const viteSrc = readFileSync(new URL('../vite.config.ts', import.meta.url), 'utf8');
  const fetchBlock = viteSrc.match(/response = await fetch\(current\.href, \{[\s\S]*?\}\);/)?.[0];

  it('spreads rssHostExtraHeaders(current.hostname) over the default hop headers', () => {
    assert.ok(fetchBlock, 'Vite RSS proxy must fetch current.href');
    assert.match(fetchBlock, /\.\.\.rssFetchHeadersForHost\(current\.hostname\)/);
    assert.match(fetchBlock, /\.\.\.rssHostExtraHeaders\(current\.hostname\)/);
  });

  let server;
  let base;
  const originalEnv = { ...process.env };
  const sent = [];

  before(async () => {
    process.env.UPSTASH_REDIS_REST_URL = 'https://redis.vite.test';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
    process.env.CONVEX_SITE_URL = 'https://convex.vite.test';
    process.env.CONVEX_SERVER_SHARED_SECRET = 'test-secret';
    process.env.WORLDMONITOR_VALID_KEYS = 'vite-test-operator';
    globalThis.fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      const target = new URL(url);
      if (target.hostname === '127.0.0.1') return nativeFetch(input, init);
      sent.push({ url, headers: headersOf(init?.headers) });
      if (target.hostname === 'redis.vite.test' || target.hostname === 'convex.vite.test') {
        return Response.json({ result: null });
      }
      return new Response('<rss/>');
    };
    const { createServer } = await import('vite');
    server = await createServer({
      mode: 'test',
      logLevel: 'error',
      server: { host: '127.0.0.1', port: 0, hmr: false },
      optimizeDeps: { noDiscovery: true, include: [] },
    });
    await server.listen();
    const address = server.httpServer.address();
    assert.ok(address && typeof address !== 'string');
    base = `http://127.0.0.1:${address.port}`;
  });

  after(async () => {
    await server?.close();
    globalThis.fetch = nativeFetch;
    for (const name of Object.keys(process.env)) if (!(name in originalEnv)) delete process.env[name];
    Object.assign(process.env, originalEnv);
  });

  for (const [host, extra] of RSS_HOST_EXTRA_HEADERS) {
    it(`sends ${host} its extra headers`, async () => {
      sent.length = 0;
      const response = await nativeFetch(
        `${base}/api/rss-proxy?url=${encodeURIComponent(`https://${host}/feed`)}`,
      );
      assert.equal(response.status, 200, await response.clone().text());
      await response.body?.cancel();
      const hop = sent.find((call) => new URL(call.url).hostname === host);
      assert.ok(hop, `${host} must produce one upstream fetch; saw ${sent.map((c) => c.url).join(', ') || 'none'}`);
      for (const [name, value] of Object.entries(lower(extra))) {
        assert.equal(hop.headers[name], value, `${host} must get ${name}: ${value}`);
      }
    });
  }

  it('leaves other hosts on the default browser headers', async () => {
    sent.length = 0;
    const response = await nativeFetch(
      `${base}/api/rss-proxy?url=${encodeURIComponent('https://feeds.bbci.co.uk/news/rss.xml')}`,
    );
    assert.equal(response.status, 200);
    await response.body?.cancel();
    const hop = sent.find((call) => new URL(call.url).hostname === 'feeds.bbci.co.uk');
    assert.ok(hop);
    assert.match(hop.headers['user-agent'], /Chrome/);
    assert.equal(hop.headers['sec-fetch-dest'], undefined);
  });
});

describe('desktop sidecar ships rss-host-headers.cjs (#13133)', () => {
  it('includes the per-host table in the Tauri bundle and the Docker image', () => {
    const config = JSON.parse(readFileSync(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8'));
    const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
    assert.ok(config.bundle.resources.includes('../scripts/shared/rss-host-headers.cjs'));
    assert.match(
      dockerfile,
      /COPY --from=builder (?:--\S+ )*\/app\/scripts\/shared\/rss-host-headers\.cjs \.\/scripts\/shared\/rss-host-headers\.cjs/,
    );
  });
});
