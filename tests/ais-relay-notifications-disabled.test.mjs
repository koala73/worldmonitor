import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { parse as parseYaml } from 'yaml';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const relayScript = fileURLToPath(new URL('../scripts/ais-relay.cjs', import.meta.url));
const composePath = fileURLToPath(new URL('../docker-compose.yml', import.meta.url));
const EVENT_QUEUE = 'wm:events:queue';
const API_FANOUT_LIST = 'wm:events:api:v1';

const CRITICAL_HEADLINE = 'Major naval blockade declared across Strait of Hormuz amid regional escalation';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

function get(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname, timeout: 20_000 }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error('relay did not answer')));
    req.on('error', reject);
  });
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

async function startUpstash(t) {
  const store = new Map();
  const queued = [];
  const apiFanout = [];
  const dedupKeys = [];
  const run = (command) => {
    const [name, key, value, ...rest] = command;
    if (name === 'GET') return store.has(key) ? store.get(key) : null;
    if (name === 'SET') {
      if (String(key).startsWith('wm:notif:scan-dedup:')) dedupKeys.push(key);
      if (rest.includes('NX') && store.has(key)) return null;
      store.set(key, value);
      return 'OK';
    }
    if (name === 'DEL') return store.delete(key) ? 1 : 0;
    if (name === 'LPUSH') {
      if (key === EVENT_QUEUE) queued.push(JSON.parse(value));
      return 1;
    }
    if (name === 'EVAL') {
      if (command[3] === API_FANOUT_LIST) apiFanout.push(JSON.parse(command[4]));
      return 1;
    }
    return 'OK';
  };
  const server = http.createServer(async (req, res) => {
    let command = null;
    try { command = JSON.parse(await readBody(req)); } catch { /* ignore */ }
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/pipeline') {
      return res.end(JSON.stringify((Array.isArray(command) ? command : []).map((row) => ({ result: run(row) }))));
    }
    return res.end(JSON.stringify({ result: Array.isArray(command) ? run(command) : null }));
  });
  const port = await listen(server);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${port}`, queued, apiFanout, dedupKeys };
}

async function startDigestApi(t) {
  const state = { items: [] };
  const server = http.createServer((req, res) => {
    const variant = new URL(req.url, 'http://digest.test').searchParams.get('variant');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ categories: { world: { items: variant === 'full' ? state.items : [] } } }));
  });
  const port = await listen(server);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${port}`, state };
}

async function startLlm(t) {
  const server = http.createServer(async (req, res) => {
    const body = JSON.parse(await readBody(req));
    const lines = String(body.messages.at(-1).content).split('\n');
    const labels = lines.map((line) => ({ i: Number(line.split('|')[0]), l: 'critical', c: 'conflict' }));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(labels) } }] }));
  });
  const port = await listen(server);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${port}` };
}

async function startRelay(t, { env = {} } = {}) {
  const upstash = await startUpstash(t);
  const digest = await startDigestApi(t);
  const llm = await startLlm(t);
  const child = spawn(process.execPath, [relayScript], {
    cwd: repoRoot,
    env: {
      PATH: process.env.PATH,
      NODE_ENV: 'test',
      PORT: '0',
      RELAY_BIND_HOST: '127.0.0.1',
      RELAY_TEST_MODE: 'true',
      RELAY_SHARED_SECRET: '',
      I_UNDERSTAND_THIS_DISABLES_AUTH: 'true',
      RELAY_RATE_LIMIT_MAX: '1000',
      UPSTASH_REDIS_REST_URL: upstash.url,
      UPSTASH_REDIS_REST_TOKEN: 'test-upstash-token',
      UPSTASH_ALLOW_INSECURE_HTTP: 'true',
      API_BASE_URL: digest.url,
      OLLAMA_API_URL: llm.url,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { if (child.exitCode == null) child.kill('SIGKILL'); });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const started = Date.now();
  while (!output.includes('Test mode enabled')) {
    if (child.exitCode != null) throw new Error(`relay exited ${child.exitCode}: ${output}`);
    if (Date.now() - started > 20_000) throw new Error(`relay did not start: ${output}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const port = Number(output.match(/WebSocket relay on port (\d+)/)[1]);
  const cycle = async (items) => {
    const now = Date.now();
    digest.state.items = items.map((item) => ({ publishedAt: now, ...item }));
    const trigger = await get(port, '/__test/seed-classify');
    assert.equal(trigger.status, 200, `classify seam failed: ${trigger.body}\n${output}`);
  };
  return { upstash, cycle, output: () => output };
}

describe('ais-relay notification queueing switch (#12779)', () => {
  it('skips wm:events:queue, dedup claims, and API fan-out when RELAY_NOTIFICATIONS_ENABLED=false', async (t) => {
    const { upstash, cycle, output } = await startRelay(t, {
      env: { RELAY_NOTIFICATIONS_ENABLED: 'false' },
    });

    await cycle([{ title: CRITICAL_HEADLINE, source: 'Reuters' }]);

    assert.equal(upstash.queued.length, 0, `expected no queued events when disabled\n${output()}`);
    assert.equal(upstash.dedupKeys.length, 0, `expected no scan-dedup keys when disabled\n${output()}`);
    assert.equal(upstash.apiFanout.length, 0, `expected no API fan-out tee when disabled\n${output()}`);
    assert.match(output(), /\[Notify\] Notification queueing disabled/);
  });

  it('keeps notification queueing enabled by default when RELAY_NOTIFICATIONS_ENABLED is unset', async (t) => {
    const { upstash, cycle, output } = await startRelay(t);

    await cycle([{ title: CRITICAL_HEADLINE, source: 'Reuters' }]);

    assert.equal(upstash.queued.length, 1, `expected default relay to queue critical alert\n${output()}`);
    assert.equal(upstash.queued[0].eventType, 'rss_alert');
  });

  it('defaults RELAY_NOTIFICATIONS_ENABLED to false in docker-compose.yml while allowing .env override', () => {
    const compose = parseYaml(readFileSync(composePath, 'utf8'));
    for (const service of ['ais-relay', 'seeders']) {
      assert.equal(
        compose?.services?.[service]?.environment?.RELAY_NOTIFICATIONS_ENABLED,
        '${RELAY_NOTIFICATIONS_ENABLED:-false}',
        `${service} in docker-compose.yml must default RELAY_NOTIFICATIONS_ENABLED to false`,
      );
    }
  });

  it('run-seeders.sh passes false to every seeder unless the operator sets the switch', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'run-seeders-notify-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, 'scripts'));
    copyFileSync(join(repoRoot, 'scripts/run-seeders.sh'), join(dir, 'scripts/run-seeders.sh'));
    writeFileSync(join(dir, 'scripts/seed-probe.mjs'), `import { writeFileSync } from 'node:fs';
writeFileSync(new URL('./seen', import.meta.url), String(process.env.RELAY_NOTIFICATIONS_ENABLED));`);
    const seen = (dotenv) => {
      writeFileSync(join(dir, '.env'), `REDIS_TOKEN=fixture\n${dotenv}`);
      const result = spawnSync('sh', [join(dir, 'scripts/run-seeders.sh')], { env: { PATH: process.env.PATH }, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      return readFileSync(join(dir, 'scripts/seen'), 'utf8');
    };
    assert.equal(seen(''), 'false');
    assert.equal(seen('RELAY_NOTIFICATIONS_ENABLED=\n'), 'false');
    assert.equal(seen('RELAY_NOTIFICATIONS_ENABLED=true\n'), 'true');
  });

  it('advances air-traffic detector state and health without publishing when notifications are disabled', async () => {
    const src = readFileSync(relayScript, 'utf8');
    const start = src.indexOf('async function runAirTrafficDetector(t)');
    const end = src.indexOf('\n// Sleeps until Date.now reaches targetMs', start);
    assert.ok(start > 0 && end > start);

    const t = Date.UTC(2026, 11, 20, 12, 0, 0);
    const savedStates = [];
    const pipelineWrites = [];
    let publishCalls = 0;

    const context = {
      RELAY_NOTIFICATIONS_ENABLED: false,
      AIR_TRAFFIC_DETECTOR_MAX_WINDOW: 2,
      AIR_TRAFFIC_DETECTOR_STATE_KEY: 'air:detector:state',
      AIR_TRAFFIC_DETECTOR_LEGACY_STATE_KEY: 'air:detector:legacy',
      AIR_TRAFFIC_DETECTOR_STATE_TTL_SECONDS: 3600,
      AIR_TRAFFIC_SERIES: { opensky: 'opensky', wingbits: 'wingbits' },
      waitForWingbitsTick: async () => {},
      airTrafficDayKey: (bin, series) => `${series}:${bin}`,
      upstashPipeline: async (cmds) => {
        if (cmds[0]?.[0] === 'GET') {
          return cmds.map((_, i) => ({ result: i === 2 ? JSON.stringify({ count: 10 }) : null }));
        }
        pipelineWrites.push(...cmds);
        return cmds.map(() => ({ result: 'OK' }));
      },
      loadDetectorBaseline: async () => true,
      trimDetectorPoint: () => undefined,
      detectorPoint: () => undefined,
      detectorWingbitsPoint: () => undefined,
      airTrafficDetector: {
        MARKETS: [{ code: 'US' }],
        HEALTH_KEY: 'air:detector:health',
        HEALTH_ACTIVATION_KEY: 'air:detector:active',
        BLIND_ALERT_BINS: 6,
        peakBaselineFor: () => 100,
        evaluateCollapse: () => ({
          state: { verdict: 'collapse', state: 'collapse', ratio: 0.25, control: 1, coverage: 1, lastT: t },
          event: { kind: 'collapse', market: 'US', ratio: 0.25, onset: t },
        }),
        buildCollapseNotification: () => ({ eventType: 'air_traffic_collapse' }),
        detectorHealth: () => ({ judging: 1, markets: { US: 'collapse' }, blind: [] }),
      },
      publishNotificationEvent: async () => {
        publishCalls += 1;
        return false;
      },
      upstashSet: async (key, value) => {
        savedStates.push({ key, value });
        return true;
      },
      console: { log() {}, warn() {} },
      Date,
      Map,
      Array,
      Object,
      Number,
      String,
      Math,
      JSON,
    };

    vm.createContext(context);
    await vm.runInContext(`${src.slice(start, end)}\nrunAirTrafficDetector(${t})`, context);

    assert.equal(publishCalls, 0, 'detector must not call publishNotificationEvent when disabled');
    assert.equal(savedStates.length, 1, 'detector must still persist advanced state when disabled');
    assert.equal(savedStates[0].key, 'air:detector:state');
    assert.equal(savedStates[0].value.US.state, 'collapse');
    assert.equal(savedStates[0].value.US.lastT, t);
    assert.ok(
      pipelineWrites.some((cmd) => cmd[0] === 'SET' && cmd[1] === 'air:detector:health'),
      'detector must still advance health heartbeat when disabled',
    );
  });

  it('skips chokepoint disruption alerts and state writes when notifications are disabled', async () => {
    const src = readFileSync(relayScript, 'utf8');
    const start = src.indexOf('async function seedChokepointWarmPing()');
    const end = src.indexOf('\nasync function seedCableHealthWarmPing()', start);
    assert.ok(start > 0 && end > start);

    let fetchCalls = 0;
    let chokepointAlertCalls = 0;
    const warnings = [];
    const context = {
      RELAY_NOTIFICATIONS_ENABLED: false,
      CHOKEPOINT_RPC_URL: 'http://chokepoint.test',
      RELAY_API_BASE: 'http://relay-api.test',
      fetchWarmPing: (_label, request) => request(),
      AbortSignal,
      warmPingHeaders: () => ({}),
      fetch: async () => {
        fetchCalls += 1;
        return Response.json({ chokepoints: [{ id: 'hormuz', status: 'red', score: 90, navigationalWarningsAvailable: true }] });
      },
      publishChokepointDisruptionAlerts: async () => {
        chokepointAlertCalls += 1;
        return { published: 1, failed: 0, stateWritten: true };
      },
      upstashGet: async () => { throw new Error('must not read alert state when disabled'); },
      upstashSet: async () => { throw new Error('must not write alert state when disabled'); },
      publishNotificationEvent: async () => { throw new Error('must not publish when disabled'); },
      console: { log() {}, warn: (msg) => warnings.push(String(msg)) },
    };

    vm.createContext(context);
    await vm.runInContext(`${src.slice(start, end)}\nseedChokepointWarmPing()`, context);
    assert.equal(fetchCalls, 1, 'warm ping must execute fetch and process the response');
    assert.deepEqual(warnings, [], 'warm ping must not fail before reaching the notification guard');
    assert.equal(chokepointAlertCalls, 0);
  });

  it('skips Saudi Civil Defense alert classification in seedClassify when notifications are disabled', async () => {
    const src = readFileSync(relayScript, 'utf8');
    const start = src.indexOf('async function seedClassify()');
    const end = src.indexOf('\nasync function startClassifySeedLoop()', start);
    assert.ok(start > 0 && end > start);

    let saudiAlertCalls = 0;
    const context = {
      RELAY_NOTIFICATIONS_ENABLED: false,
      classifyInFlight: false,
      CLASSIFY_LLM_PROVIDERS: [{ envKey: 'TEST_PROVIDER' }],
      process: { env: { TEST_PROVIDER: 'fixture' } },
      Date,
      console: { log() {}, warn() {} },
      telegramState: { items: [{ id: '1', channel: 'SaudiDCD', text: 'alert' }] },
      publishSaudiCivilDefenseAlerts: async () => {
        saudiAlertCalls += 1;
      },
      upstashGet: async () => null,
      upstashSet: async () => true,
      MAX_POST_CHARS: 4096,
      classifyFetchLlm: async () => { throw new Error('must not classify Saudi alerts when disabled'); },
      relayComputeImportanceScore: () => 80,
      publishNotificationEvent: async () => false,
      CLASSIFY_VARIANTS: ['full'],
      seedClassifyForVariant: async () => ({ fetchFailed: true, total: 0, classified: 0, skipped: 0 }),
      shouldWriteClassifySeedMeta: () => false,
      CROSS_WORDING_MAX_CHECKS: 8,
    };

    vm.createContext(context);
    await vm.runInContext(`${src.slice(start, end)}\nseedClassify()`, context);
    assert.equal(saudiAlertCalls, 0);
    assert.equal(context.classifyInFlight, false);
  });
});
