// Self-host: the relay's cache warm-pings must reach this install's API, not
// production. With the host hard-coded, a self-hosted relay warmed
// api.worldmonitor.app (401 for a local WORLDMONITOR_RELAY_KEY), so the local
// CII, chokepoint, cable-health and service-status caches were never refreshed.
// Same fix as #7437 for Classify: resolve the base from API_BASE_URL.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const relaySrc = readFileSync(resolve(root, 'scripts/ais-relay.cjs'), 'utf-8');
const require = createRequire(import.meta.url);
const classifyLib = require('../scripts/lib/classify-digest-request.cjs');
const { relayApiLoopSkipReason, resolveClassifyApiBase } = classifyLib;

const WARM_PINGS = [
  ['SERVICE_STATUSES_RPC_URL', '/api/infrastructure/v1/list-service-statuses'],
  ['CII_RPC_URL', '/api/intelligence/v1/get-risk-scores'],
  ['CHOKEPOINT_RPC_URL', '/api/supply-chain/v1/get-chokepoint-status'],
  ['CABLE_HEALTH_RPC_URL', '/api/infrastructure/v1/get-cable-health'],
];

describe('relay warm-ping API base', () => {
  for (const [name, path] of WARM_PINGS) {
    it(`${name} is built from RELAY_API_BASE, not a hard-coded host`, () => {
      const decl = relaySrc.match(new RegExp(`const ${name} = ([^;]+);`));
      assert.ok(decl, `${name} declaration not found`);
      assert.equal(decl[1].trim(), `\`\${RELAY_API_BASE}${path}\``);
    });
  }

  it('RELAY_API_BASE comes from API_BASE_URL via the shared resolver', () => {
    assert.match(relaySrc, /const RELAY_API_BASE = resolveClassifyApiBase\(\);/);
    const declaredAt = relaySrc.indexOf('const RELAY_API_BASE =');
    for (const [name] of WARM_PINGS) {
      assert.ok(declaredAt < relaySrc.indexOf(`const ${name} =`), `RELAY_API_BASE must be declared before ${name}`);
    }
  });

  it('resolver uses API_BASE_URL and falls back to production', () => {
    assert.equal(resolveClassifyApiBase({ API_BASE_URL: 'http://worldmonitor:8080/' }), 'http://worldmonitor:8080');
    assert.equal(resolveClassifyApiBase({}), 'https://api.worldmonitor.app');
  });
});

// A relay copy with neither API_BASE_URL nor WORLDMONITOR_RELAY_KEY sent only
// 401s to production: 11,782 of them in a 25-minute window on 2026-12-24.
describe('relay API loops that can only 401', () => {
  it('are skipped only when the base is production and there is no relay key', () => {
    assert.match(relayApiLoopSkipReason({}), /WORLDMONITOR_RELAY_KEY is not set/);
    assert.match(relayApiLoopSkipReason({ WORLDMONITOR_RELAY_KEY: '  ' }), /API_BASE_URL/);
    assert.equal(relayApiLoopSkipReason({ WORLDMONITOR_RELAY_KEY: 'k' }), null);
    assert.equal(relayApiLoopSkipReason({ API_BASE_URL: 'http://worldmonitor:8080' }), null);
    assert.equal(relayApiLoopSkipReason({ API_BASE_URL: 'https://api.worldmonitor.app/' }) === null, false);
  });

  const functionBody = (fn) => {
    const start = relaySrc.search(new RegExp(`(?:async )?function ${fn}\\([^)]*\\) \\{`));
    assert.ok(start >= 0, `${fn} not found`);
    return relaySrc.slice(start, relaySrc.indexOf('\n}\n', start));
  };

  for (const fn of ['startDigestWarmLoop', 'startServiceStatusesSeedLoop', 'startCiiWarmPingLoop', 'startChokepointWarmPingLoop', 'startCableHealthWarmPingLoop', 'startDigestBuildWatch']) {
    it(`${fn} returns before starting when the relay would only 401`, () => {
      assert.match(functionBody(fn).split('\n').slice(1, 6).join('\n'), /if \(RELAY_API_LOOP_SKIP_REASON\) \{\n[^\n]*\n\s+return;/);
    });
  }

  it('keeps the Classify cycle (Saudi Civil Defense alerts need only Redis) and skips its digest reads', () => {
    assert.doesNotMatch(functionBody('startClassifySeedLoop'), /if \(RELAY_API_LOOP_SKIP_REASON\) \{/);
    assert.match(functionBody('seedClassify'), /publishSaudiCivilDefenseAlerts/);
    const perVariant = functionBody('seedClassifyForVariant').split('\n');
    assert.match(perVariant.slice(1, 4).join('\n'), /if \(RELAY_API_LOOP_SKIP_REASON\) return \{[^}]*fetchFailed: true \};/);
    assert.ok(perVariant.findIndex((line) => line.includes('RELAY_API_LOOP_SKIP_REASON')) < perVariant.findIndex((line) => line.includes('buildClassifyDigestUrl')));
  });
});

// Compose starts ais-relay before worldmonitor, so the first ping can be refused
// or answered 502 by nginx. Without a retry the cache waits a whole interval.
describe('relay warm-ping startup retry', () => {
  const SEEDERS = [
    ['seedServiceStatuses', 'SERVICE_STATUSES_RPC_URL'],
    ['seedCiiWarmPing', 'CII_RPC_URL'],
    ['seedChokepointWarmPing', 'CHOKEPOINT_RPC_URL'],
    ['seedCableHealthWarmPing', 'CABLE_HEALTH_RPC_URL'],
  ];

  function functionText(name) {
    const start = relaySrc.search(new RegExp(`(?:async )?function ${name}\\(`));
    assert.notEqual(start, -1, `missing function: ${name}`);
    return relaySrc.slice(start, relaySrc.indexOf('\n}', start) + 2);
  }

  // Runs the relay's own seeder with real fetch; only the retry wait is injected.
  function runSeeder(name, urlConst, url, sleep) {
    const scope = {
      [urlConst]: url,
      warmPingHeaders: () => ({}),
      RELAY_API_KEY: 'test',
      RELAY_NOTIFICATIONS_ENABLED: true,
      // The seeders catch their own errors, so a name missing from this scope
      // would otherwise pass unnoticed.
      console: { log() {}, warn: (...args) => assert.doesNotMatch(args.join(' '), /is not defined/) },
      publishChokepointDisruptionAlerts: async () => ({ stateWritten: true }),
      upstashGet: null,
      upstashSet: null,
      publishNotificationEvent: null,
      fetchWarmPing: (label, request) => classifyLib.fetchWarmPing(label, request, { sleep, warn() {} }),
    };
    const helper = name === 'seedCiiWarmPing' ? functionText('ciiWarmPingUrl') : '';
    return new Function(...Object.keys(scope), `${helper}\n${functionText(name)}\nreturn ${name}();`)(...Object.values(scope));
  }

  async function listen(server, port = 0) {
    await new Promise((done, fail) => server.once('error', fail).listen(port, '127.0.0.1', done));
    return server.address().port;
  }
  const close = (server) => new Promise((done) => { server.close(done); server.closeAllConnections(); });

  for (const [name, urlConst] of SEEDERS) {
    it(`${name} reaches an API that starts listening after the first ping`, async () => {
      const probe = createServer();
      const port = await listen(probe);
      await close(probe);

      let served = 0;
      const api = createServer((_req, res) => { served++; res.setHeader('Content-Type', 'application/json'); res.end('{}'); });
      let waits = 0;
      try {
        await runSeeder(name, urlConst, `http://127.0.0.1:${port}`, async () => {
          if (++waits === 2) await listen(api, port);
        });
        assert.equal(waits, 2);
        assert.equal(served, 1);
      } finally {
        if (api.listening) await close(api);
      }
    });
  }

  async function attempts(outcome) {
    const delays = [];
    let calls = 0;
    let result;
    try {
      result = await classifyLib.fetchWarmPing('X', async () => { calls++; return outcome(calls); }, {
        sleep: async (ms) => { delays.push(ms); },
        warn() {},
      });
    } catch (error) { result = error; }
    return { calls, delays, result };
  }
  const refused = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });

  it('retries 502 and 503, then returns the first usable response', async () => {
    const { calls, result } = await attempts((n) => new Response('{}', { status: [502, 503, 200][n - 1] }));
    assert.equal(calls, 3);
    assert.equal(result.status, 200);
  });

  it('gives up after the Classify retry schedule and surfaces the last failure', async () => {
    const thrown = await attempts(() => { throw refused(); });
    assert.deepEqual(thrown.delays, [...classifyLib.CLASSIFY_DIGEST_RETRY_DELAYS_MS]);
    assert.equal(thrown.calls, thrown.delays.length + 1);
    assert.equal(thrown.result.cause.code, 'ECONNREFUSED');

    const bad = await attempts(() => new Response('', { status: 502 }));
    assert.equal(bad.calls, bad.delays.length + 1);
    assert.equal(bad.result.status, 502);
  });

  // The loop does not wait for the previous run. Two overlapping chokepoint runs
  // could both read the armed alert state and queue the same alert twice.
  it('cannot outlast the shortest warm-ping interval when every attempt is slow', async () => {
    const ATTEMPT_TIMEOUT_MS = 60_000;
    const interval = Number(relaySrc.match(/const CHOKEPOINT_WARM_PING_INTERVAL_MS = (\d+) \* 60 \* 1000;/)[1]) * 60_000;
    let clock = 0;
    const resp = await classifyLib.fetchWarmPing('X', async () => {
      clock += ATTEMPT_TIMEOUT_MS - 1;
      return new Response('', { status: 502 });
    }, { sleep: async (ms) => { clock += ms; }, now: () => clock, warn() {} });
    assert.equal(resp.status, 502);
    assert.ok(clock < interval / 2, `ran ${clock}ms of a ${interval}ms interval`);
  });

  it('starts no retry after the 60s window, counting the wait before it', async () => {
    for (const [firstTakesMs, expectedStarts] of [[58_000, [0, 60_000]], [59_999, [0]]]) {
      const starts = [];
      let clock = 0;
      const resp = await classifyLib.fetchWarmPing('X', async () => {
        starts.push(clock);
        clock += firstTakesMs;
        return new Response('', { status: 502 });
      }, { sleep: async (ms) => { clock += ms; }, now: () => clock, warn() {} });
      assert.deepEqual(starts, expectedStarts);
      assert.equal(resp.status, 502);
    }
  });

  // fetch resends custom headers across origins, so a followed redirect would
  // hand the relay key to a host the operator did not configure.
  for (const [name, urlConst] of SEEDERS) {
    it(`${name} does not carry the relay key across a redirect`, async () => {
      let leaked = 0;
      const other = createServer((_req, res) => { leaked++; res.end('{}'); });
      const otherPort = await listen(other);
      const api = createServer((_req, res) => { res.writeHead(307, { Location: `http://127.0.0.1:${otherPort}/` }); res.end(); });
      const port = await listen(api);
      try {
        await runSeeder(name, urlConst, `http://127.0.0.1:${port}`, async () => {});
        assert.equal(leaked, 0);
      } finally {
        await close(api);
        await close(other);
      }
    });
  }

  // A slow handler already spent up to 60s. Repeating it six times would outlast
  // the 6-minute chokepoint interval and stack pings on a struggling API.
  it('does not retry auth failures, gateway timeouts, or our own 60s timeout', async () => {
    for (const status of [401, 403, 500, 504]) {
      assert.equal((await attempts(() => new Response('', { status }))).calls, 1, `HTTP ${status}`);
    }
    const timedOut = await attempts(() => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); });
    assert.equal(timedOut.calls, 1);
    assert.equal(timedOut.result.name, 'TimeoutError');
  });
});
