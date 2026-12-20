import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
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
    const env = compose?.services?.['ais-relay']?.environment;
    assert.equal(
      env?.RELAY_NOTIFICATIONS_ENABLED,
      '${RELAY_NOTIFICATIONS_ENABLED:-false}',
      'ais-relay in docker-compose.yml must default RELAY_NOTIFICATIONS_ENABLED to false',
    );
  });

  it('guards stateful notification callers in scripts/ais-relay.cjs when notifications are disabled', () => {
    const src = readFileSync(relayScript, 'utf8');
    assert.match(
      src,
      /if\s*\(RELAY_NOTIFICATIONS_ENABLED\s*&&\s*!\(await publishNotificationEvent\(airTrafficDetector\.buildCollapseNotification\(event\)\)\)\)\s*continue;/,
      'air traffic detector must still advance state when notification queueing is disabled',
    );
    assert.match(
      src,
      /if\s*\(RELAY_NOTIFICATIONS_ENABLED\)\s*\{\s*(?:\/\/[^\n]*\n\s*)*const alerts = await publishChokepointDisruptionAlerts\(/,
      'chokepoint disruption alerts must skip state persistence when notification queueing is disabled',
    );
    assert.match(
      src,
      /if\s*\(RELAY_NOTIFICATIONS_ENABLED\)\s*\{\s*try\s*\{\s*await publishSaudiCivilDefenseAlerts\(/,
      'Saudi Civil Defense alert classifier must skip when notification queueing is disabled',
    );
  });
});
