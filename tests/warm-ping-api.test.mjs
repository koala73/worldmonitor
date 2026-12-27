import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_WARM_PING_API_BASE,
  createWarmPingFetch,
  resolveWarmPingApiBase,
  warmPingSkipReason,
} from '../scripts/lib/warm-ping-api.mjs';
import { issueSessionToken } from '../api/_session.js';
import { createDomainGateway } from '../server/gateway.ts';

const RELAY_KEY = 'relay-key-for-tests';
const PATH = '/api/infrastructure/v1/get-cable-health';

describe('warm-ping API target', () => {
  it('defaults to production and honours API_BASE_URL', () => {
    assert.equal(resolveWarmPingApiBase({}), DEFAULT_WARM_PING_API_BASE);
    assert.equal(resolveWarmPingApiBase({ API_BASE_URL: '  http://localhost:3000/  ' }), 'http://localhost:3000');
    assert.equal(resolveWarmPingApiBase({ API_BASE_URL: 'https://gateway.example/api/' }), 'https://gateway.example/api');
  });

  it('skips production warm-pings without a relay key', () => {
    assert.match(warmPingSkipReason({}), /WORLDMONITOR_RELAY_KEY is not set/);
    assert.match(warmPingSkipReason({ WORLDMONITOR_RELAY_KEY: '   ' }), /would answer 401/);
    assert.equal(warmPingSkipReason({ WORLDMONITOR_RELAY_KEY: 'relay-key' }), null);
    assert.equal(warmPingSkipReason({ API_BASE_URL: 'http://localhost:3000' }), null);
  });

  it('recognises production through default ports and host casing', () => {
    for (const base of ['https://api.worldmonitor.app:443', 'HTTPS://API.WorldMonitor.App']) {
      assert.match(warmPingSkipReason({ API_BASE_URL: base }), /would answer 401/);
    }
  });

  it('rejects a base URL that is not absolute HTTP(S)', () => {
    for (const base of ['gateway.example', 'localhost:3000', 'file:///tmp']) {
      assert.match(warmPingSkipReason({ API_BASE_URL: base }), /not a valid http/);
    }
  });
});

// Records every request; answers the session mint like api/wm-session.js.
function recordingFetch() {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init, key: new Headers(init.headers).get('X-WorldMonitor-Key') });
    return String(url).endsWith('/api/wm-session') ? Response.json({ token: 'wms_anonymous' }) : Response.json({});
  };
  return { calls, fetchImpl };
}

describe('warm-ping credential', () => {
  it('sends the relay key to production, in one request, as the Railway seeders do', async () => {
    for (const env of [{}, { API_BASE_URL: 'https://API.worldmonitor.app:443/' }]) {
      const { calls, fetchImpl } = recordingFetch();
      const ping = createWarmPingFetch({ ...env, WORLDMONITOR_RELAY_KEY: RELAY_KEY }, fetchImpl);
      await ping(PATH, { method: 'POST', headers: { 'User-Agent': 'x' }, body: '{}' });
      assert.equal(calls.length, 1);
      assert.equal(new URL(calls[0].url).href, `${DEFAULT_WARM_PING_API_BASE}${PATH}`);
      assert.equal(calls[0].key, RELAY_KEY);
      assert.equal(calls[0].init.method, 'POST');
      assert.equal(calls[0].init.body, '{}');
      assert.equal(calls[0].init.headers['User-Agent'], 'x');
    }
  });

  for (const base of [
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'http://[::1]:3000',
    'http://worldmonitor:8080',
    'https://gateway.example',
    'http://gateway.example',
    // Plain HTTP to production, and hosts that only look local or official.
    'http://api.worldmonitor.app',
    'http://127.evil.example',
    'http://localhost.evil.example',
    'http://worldmonitor.evil.example',
    'http://localhost@evil.example',
    'http://intranet',
    'https://api.worldmonitor.app.evil.example',
    'https://api.worldmonitor.app@evil.example',
    'https://api.worldmonitor.app:8443',
  ]) {
    it(`never sends the relay key to ${base}`, async () => {
      const { calls, fetchImpl } = recordingFetch();
      const ping = createWarmPingFetch({ API_BASE_URL: base, WORLDMONITOR_RELAY_KEY: RELAY_KEY }, fetchImpl);
      await Promise.all([ping(PATH, {}), ping(PATH, {})]);
      assert.deepEqual(calls.map((c) => c.key), [null, 'wms_anonymous', 'wms_anonymous'], 'one mint, then two session pings');
      assert.ok(!JSON.stringify(calls).includes(RELAY_KEY));
    });
  }

  it('retries the session mint on the next ping after a failure', async () => {
    let mints = 0;
    const ping = createWarmPingFetch({ API_BASE_URL: 'http://localhost:3000' }, async (url) => {
      if (!String(url).endsWith('/api/wm-session')) return Response.json({});
      return ++mints === 1 ? new Response('', { status: 429 }) : Response.json({ token: 'wms_anonymous' });
    });
    await assert.rejects(ping(PATH, {}), /session mint failed: HTTP 429/);
    assert.equal((await ping(PATH, {})).status, 200);
    assert.equal(mints, 2);
  });

  it('sends no credential header to production when no relay key is set', async () => {
    const { calls, fetchImpl } = recordingFetch();
    await createWarmPingFetch({}, fetchImpl)(PATH, { headers: { Origin: 'https://worldmonitor.app' } });
    assert.deepEqual(calls.map((c) => c.key), [null]);
  });

  it('reports a failed session mint instead of pinging without a credential', async () => {
    let calls = 0;
    const ping = createWarmPingFetch({ API_BASE_URL: 'http://localhost:3000' }, async () => {
      calls++;
      return new Response('', { status: 503 });
    });
    await assert.rejects(ping(PATH, {}), /session mint failed: HTTP 503/);
    assert.equal(calls, 1);
  });
});

async function listen(handler) {
  const server = createServer(handler);
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((done) => { server.close(done); server.closeAllConnections(); }),
  };
}

// The real seeder process. The environment is explicit so no credential from
// the calling shell reaches it, and NODE_TEST_CONTEXT keeps .env.local unread.
function runSeeder(script, env) {
  return run([fileURLToPath(new URL(`../scripts/${script}`, import.meta.url))], env);
}

function run(args, env) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, args, {
      env: { PATH: process.env.PATH, NODE_TEST_CONTEXT: 'child', WORLDMONITOR_RELAY_KEY: RELAY_KEY, ...env },
    });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.on('error', fail);
    child.on('close', (code) => done({ code, output }));
  });
}

const SEEDERS = {
  'seed-infra.mjs': [
    '/api/infrastructure/v1/list-service-statuses',
    '/api/infrastructure/v1/get-cable-health',
    '/api/infrastructure/v1/list-temporal-anomalies',
  ],
  'seed-military-maritime-news.mjs': ['/api/maritime/v1/list-navigational-warnings'],
  'seed-service-statuses.mjs': ['/api/infrastructure/v1/list-service-statuses'],
};

describe('warm-ping seeders against a self-hosted API', () => {
  for (const [script, paths] of Object.entries(SEEDERS)) {
    it(`${script} passes the real gateway auth with no operator key configured`, async (t) => {
      const saved = { ...process.env };
      t.after(() => {
        for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
        Object.assign(process.env, saved);
      });
      for (const key of ['WORLDMONITOR_VALID_KEYS', 'WORLDMONITOR_RELAY_KEY', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN']) delete process.env[key];
      process.env.WM_SESSION_SECRET = 'test-session-secret-of-at-least-32-characters';
      process.env.LOCAL_API_MODE = 'docker';

      const served = [];
      const gateway = createDomainGateway(paths.map((path) => ({
        method: 'GET',
        path,
        handler: async () => { served.push(path); return Response.json({}); },
      })));
      const seen = [];
      const api = await listen(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        if (req.url === '/api/wm-session') {
          seen.push(req.headers);
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(await issueSessionToken()));
          return;
        }
        if (req.url.startsWith('/get/')) { res.end('{"result":"{}"}'); return; }
        seen.push(req.headers);
        const headers = new Headers(req.headers);
        const response = await gateway(new Request(`http://127.0.0.1${req.url}`, {
          method: req.method, headers, body: Buffer.concat(chunks),
        }), { waitUntil() {} });
        res.statusCode = response.status;
        res.end(await response.text());
      });
      t.after(api.close);

      const { code, output } = await runSeeder(script, {
        API_BASE_URL: api.base, UPSTASH_REDIS_REST_URL: api.base, UPSTASH_REDIS_REST_TOKEN: 'fixture',
      });
      assert.deepEqual(served.sort(), [...paths].sort(), output);
      assert.equal(code, 0, output);
      assert.doesNotMatch(output, /HTTP 401|FETCH FAILED|WARN/);
      assert.ok(!JSON.stringify(seen).includes(RELAY_KEY), 'the relay key must stay off a self-hosted target');
    });

    it(`${script} does not follow a redirect`, async (t) => {
      let followed = 0;
      const other = await listen((_req, res) => { followed++; res.end('{}'); });
      t.after(other.close);
      const api = await listen((req, res) => {
        if (req.url === '/api/wm-session') { res.end('{"token":"wms_anonymous"}'); return; }
        // Serves the last-known-good TTL extension, not a ping.
        if (!req.url.startsWith('/api/')) { res.end('[]'); return; }
        res.writeHead(307, { Location: `${other.base}${req.url}` });
        res.end();
      });
      t.after(api.close);
      const { code, output } = await runSeeder(script, {
        API_BASE_URL: api.base, UPSTASH_REDIS_REST_URL: api.base, UPSTASH_REDIS_REST_TOKEN: 'fixture',
      });
      assert.equal(followed, 0);
      assert.match(output, /HTTP 307/);
      assert.equal(code, 0, output);
    });
  }
});

// seed-insights.mjs warms the news digest through the same API target.
describe('seed-insights digest warm request', () => {
  const DIGEST_PATH = '/api/news/v1/list-feed-digest';
  const warm = async (env) => {
    const code = `import { warmDigestCache } from ${JSON.stringify(new URL('../scripts/seed-insights.mjs', import.meta.url).href)};
      const calls = [];
      globalThis.fetch = async (url, init) => {
        calls.push({ url: String(url), key: new Headers(init.headers).get('X-WorldMonitor-Key'), redirect: init.redirect });
        return String(url).endsWith('/api/wm-session') ? Response.json({ token: 'wms_anonymous' }) : new Response('', { status: 503 });
      };
      await warmDigestCache('en');
      console.log('CALLS' + JSON.stringify(calls));
      process.exit(0);`;
    const { output } = await run(['--input-type=module', '-e', code], env);
    return JSON.parse(output.match(/^CALLS(.*)$/m)?.[1] ?? assert.fail(output));
  };

  it('sends the relay key to production over HTTPS, in one request', async () => {
    const calls = await warm({});
    assert.deepEqual(calls, [{
      url: `${DEFAULT_WARM_PING_API_BASE}${DIGEST_PATH}?variant=full&lang=en`, key: RELAY_KEY, redirect: 'manual',
    }]);
  });

  for (const base of ['http://api.worldmonitor.app', 'http://worldmonitor.evil.example', 'http://worldmonitor:8080', 'http://localhost:3000']) {
    it(`reads the digest from ${base} without the relay key or redirects`, async () => {
      const calls = await warm({ API_BASE_URL: base });
      assert.deepEqual(calls, [
        { url: `${base}/api/wm-session`, key: null, redirect: 'manual' },
        { url: `${base}${DIGEST_PATH}?variant=full&lang=en`, key: 'wms_anonymous', redirect: 'manual' },
      ]);
    });
  }

  it('gets past the real gateway auth with the anonymous session', async (t) => {
    const saved = { ...process.env };
    t.after(() => {
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
    });
    for (const key of ['WORLDMONITOR_VALID_KEYS', 'WORLDMONITOR_RELAY_KEY', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN']) delete process.env[key];
    process.env.WM_SESSION_SECRET = 'test-session-secret-of-at-least-32-characters';
    process.env.LOCAL_API_MODE = 'docker';
    const gateway = createDomainGateway([{ method: 'GET', path: DIGEST_PATH, handler: async () => Response.json({}) }]);
    const request = (key) => gateway(new Request(`http://127.0.0.1${DIGEST_PATH}?variant=full&lang=en`, {
      headers: { 'User-Agent': 'x', Origin: 'https://worldmonitor.app', ...(key && { 'X-WorldMonitor-Key': key }) },
    }), { waitUntil() {} });
    assert.equal((await request()).status, 401, 'control: the digest needs a credential');
    // Past auth, the endpoint's rate limiter fails closed without Redis.
    const admitted = await request((await issueSessionToken()).token);
    assert.equal(admitted.headers.get('X-RateLimit-Mode'), 'degraded', await admitted.text());
  });
});
