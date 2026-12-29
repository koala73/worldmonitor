import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { clientKey, loginLimiter } from '../lib/access.mjs';

const fixtureEnv = (extra) => ({
  PATH: process.env.PATH,
  DESK_OFFLINE: '1',
  DESK_HOST: '127.0.0.1',
  DESK_PASSWORD: '',
  DESK_PUBLIC_ORIGIN: '',
  RAILWAY_PUBLIC_DOMAIN: '',
  WORLDMONITOR_API_KEY: '',
  WORLDMONITOR_MCP_TOKEN: '',
  ANTHROPIC_API_KEY: '',
  ELEVENLABS_API_KEY: '',
  ELEVENLABS_VOICE_ID: '',
  LIVEAVATAR_API_KEY: '',
  LIVEAVATAR_AVATAR_ID: '',
  ...extra,
});

async function startDesk(t, extra = {}) {
  const portFinder = createServer();
  await new Promise((resolve) => portFinder.listen(0, '127.0.0.1', resolve));
  const port = portFinder.address().port;
  await new Promise((resolve) => portFinder.close(resolve));
  const child = spawn(process.execPath, ['--import', 'tsx', 'server.mjs'], {
    cwd: new URL('..', import.meta.url),
    env: fixtureEnv({ PORT: String(port), ...extra }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode === null) { child.kill(); await once(child, 'exit'); }
  });
  let output = '';
  const ready = new Promise((resolve, reject) => {
    child.stdout.on('data', (data) => { output += data; if (output.includes('Verification Desk on')) resolve(); });
    child.stderr.on('data', (data) => { output += data; });
    child.once('exit', () => reject(new Error(output)));
  });
  await ready;
  return (pathname, { method = 'GET', headers = {}, body = '' } = {}) => new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path: pathname, method, headers: { Host: `localhost:${port}`, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString(), port }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('desk rejects rebinding Hosts and cross-site API calls before routing', { timeout: 15000 }, async (t) => {
  const call = await startDesk(t);
  const good = await call('/api/config', { headers: { 'Sec-Fetch-Site': 'same-origin' } });
  assert.equal(good.status, 200);
  for (const host of ['rebind.attacker.example', `localhost:${good.port + 1}`, 'localhost.attacker.example', 'localhost:bad']) {
    assert.equal((await call('/api/config', { headers: { Host: host, 'Sec-Fetch-Site': 'same-origin' } })).status, 403, host);
  }
  for (const pathname of ['/api/grade?headline=story', '/api/board?refresh=1', '/api/recap', '/api/reveal', '/api/config', '/api/avatar/token', '/api/tts']) {
    const method = ['/api/avatar/token', '/api/tts'].includes(pathname) ? 'POST' : 'GET';
    assert.equal((await call(pathname, { method, headers: { Origin: 'https://attacker.example', 'Content-Type': 'text/plain' }, body: method === 'POST' ? '{"text":"hello"}' : '' })).status, 403, pathname);
    assert.equal((await call(pathname, { method })).status, 403, `missing origin: ${pathname}`);
  }
  for (const origin of ['null', `http://localhost:${good.port + 1}`, `https://localhost:${good.port}`]) {
    assert.equal((await call('/api/config', { headers: { Origin: origin, 'Sec-Fetch-Site': 'same-origin' } })).status, 403);
  }
  assert.equal((await call('/api/config', { headers: { Origin: `http://localhost:${good.port}`, 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await call('/api/config', { headers: { Origin: `http://localhost:${good.port}` } })).status, 200);
  assert.equal((await call('/api/grade', { headers: { 'Sec-Fetch-Site': 'same-origin' } })).status, 400);
  // A LAN page over plain HTTP sends neither Origin nor Sec-Fetch-Site on a same-origin GET.
  assert.equal((await call('/api/grade', { headers: { Referer: `http://localhost:${good.port}/desk` } })).status, 400);
  assert.equal((await call('/api/grade?headline=story', { headers: { Referer: 'https://attacker.example/' } })).status, 403);
  assert.equal((await call('/api/tts', { method: 'POST', headers: { 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'text/plain' }, body: '{"text":"hello"}' })).status, 415);
  assert.equal((await call('/api/tts', { method: 'POST', headers: { 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json; charset=utf-8' }, body: '{"text":"hello"}' })).status, 204);
  assert.equal((await call('/desk')).status, 200, 'presenter page remains accessible');
});

test('hosted origin and login work through a reverse proxy', { timeout: 15000 }, async (t) => {
  const call = await startDesk(t, { DESK_PASSWORD: 'a-long-stage-password', DESK_PUBLIC_ORIGIN: 'https://desk.example' });
  const headers = { Host: 'desk.example', Origin: 'https://desk.example', 'Content-Type': 'application/x-www-form-urlencoded', 'x-forwarded-proto': 'https' };
  assert.equal((await call('/api/config', { headers })).status, 401);
  const login = await call('/login', { method: 'POST', headers, body: 'password=a-long-stage-password' });
  assert.equal(login.status, 303);
  assert.match(login.headers['set-cookie'][0], /Secure/);
  const cookie = login.headers['set-cookie'][0].split(';')[0];
  assert.equal((await call('/api/config', { headers: { ...headers, Cookie: cookie } })).status, 200);
  assert.equal((await call('/api/config', { headers: { ...headers, Cookie: cookie, Origin: 'https://attacker.example' } })).status, 403);
});

test('parallel wrong passwords from one client hit the per-client limit, and it also holds the right password', { timeout: 15000 }, async (t) => {
  const call = await startDesk(t, { DESK_PASSWORD: 'a-long-stage-password' });
  const headers = { 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/x-www-form-urlencoded' };
  const attempts = await Promise.all(Array.from({ length: 20 }, () => call('/login', { method: 'POST', headers, body: 'password=wrong' })));
  assert.equal(attempts.filter((r) => r.status === 401).length, 10, 'only the first 10 guesses reach the password check');
  assert.equal(attempts.filter((r) => r.status === 429).length, 10);
  assert.ok(attempts.filter((r) => r.status === 429).every((r) => Number(r.headers['retry-after']) > 0));
  const right = await call('/login', { method: 'POST', headers, body: 'password=a-long-stage-password' });
  assert.equal(right.status, 429, 'a limited client is refused even with the right password until the window ends');
});

test('a stalled login upload does not block a complete login and is closed', { timeout: 10000 }, async (t) => {
  const call = await startDesk(t, { DESK_PASSWORD: 'a-long-stage-password' });
  const { port } = await call('/api/config', { headers: { 'Sec-Fetch-Site': 'same-origin' } });
  const slow = request({ hostname: '127.0.0.1', port, path: '/login', method: 'POST', headers: {
    Host: `localhost:${port}`, 'Sec-Fetch-Site': 'same-origin', 'Content-Length': '1000',
  } });
  const closed = new Promise((resolve) => slow.once('error', resolve));
  t.after(() => slow.destroy());
  slow.write('password=x');
  await new Promise((resolve) => setTimeout(resolve, 50));
  const complete = await call('/login', { method: 'POST', headers: { 'Sec-Fetch-Site': 'same-origin' }, body: 'password=a-long-stage-password' });
  assert.equal(complete.status, 303);
  const error = await closed;
  assert.equal(error.code, 'ECONNRESET');
  assert.equal((await call('/login', { method: 'POST', headers: { 'Sec-Fetch-Site': 'same-origin' }, body: 'password=a-long-stage-password' })).status, 303);
});

test('short hosted passwords fail before listening', { timeout: 15000 }, async () => {
  const child = spawn(process.execPath, ['--import', 'tsx', 'server.mjs'], {
    cwd: new URL('..', import.meta.url), env: fixtureEnv({ PORT: '0', DESK_PASSWORD: 'short' }), stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (data) => { output += data; });
  child.stderr.on('data', (data) => { output += data; });
  const timer = setTimeout(() => child.kill(), 2000);
  const [code] = await once(child, 'exit');
  clearTimeout(timer);
  assert.equal(code, 1, output);
  assert.match(output, /DESK_PASSWORD.*16/);
});


test('login limiter: per-client cap, short global cap across clients, window expiry, success reset', () => {
  const logins = loginLimiter({ perClient: 3, clientWindowMs: 10_000, global: 5, globalWindowMs: 1000 });
  for (let i = 0; i < 3; i++) { assert.equal(logins.retryAfter('a', 0), 0); logins.fail('a', 0); }
  assert.equal(logins.retryAfter('a', 0), 10, 'client a is limited for its own window');
  assert.equal(logins.retryAfter('b', 0), 0, 'another client is not');
  logins.fail('b', 0); logins.fail('c', 0);
  assert.equal(logins.retryAfter('d', 500), 1, 'five failures across clients trip the global cap');
  assert.equal(logins.retryAfter('d', 1000), 0, 'the global cap clears after its short window');
  assert.equal(logins.retryAfter('a', 1000), 9, 'the guessing client stays limited');
  assert.equal(logins.retryAfter('a', 10_000), 0);
  logins.fail('e', 20_000); logins.fail('e', 20_000);
  logins.succeed('e');
  logins.fail('e', 20_000); logins.fail('e', 20_000);
  assert.equal(logins.retryAfter('e', 20_000), 0, 'a correct login clears that client\'s count');
});

test('client key: socket peer by default, X-Real-IP behind the proxy', () => {
  const req = { headers: { 'x-real-ip': '203.0.113.9', 'x-forwarded-for': '6.6.6.6' }, socket: { remoteAddress: '10.0.0.1' } };
  assert.equal(clientKey(req, false), '10.0.0.1', 'a direct caller cannot pick its key with a header');
  assert.equal(clientKey(req, true), '203.0.113.9');
  assert.equal(clientKey({ headers: {}, socket: { remoteAddress: '10.0.0.1' } }, true), '10.0.0.1');
});
