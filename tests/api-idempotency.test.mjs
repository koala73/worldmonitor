import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';

const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;

function restoreEnv() {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
  globalThis.fetch = originalFetch;
}

function makeRequest(body = JSON.stringify({ action: 'write' })) {
  return new Request('https://worldmonitor.app/api/test-write', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://worldmonitor.app',
    },
    body,
  });
}

async function importFreshIdempotencyModule() {
  return import(`../api/_idempotency.js?test=${Date.now()}-${Math.random()}`);
}

async function sha256Hex(input) {
  const data = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function redisKeyFor({ scope = 'user:user_1', path = '/api/test-write', key = 'k1' } = {}) {
  return `idem:v1:${await sha256Hex(`${scope}\n${path}\n${key}`)}`;
}

function installRedisPipelineMock(handler) {
  process.env.UPSTASH_REDIS_REST_URL = 'https://upstash.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'upstash-token';
  const calls = [];

  globalThis.fetch = mock.fn(async (url, init) => {
    assert.match(String(url), /\/pipeline$/);
    const commands = JSON.parse(String(init?.body ?? '[]'));
    calls.push(commands);
    return Response.json(handler(commands));
  });

  return calls;
}

afterEach(() => {
  mock.restoreAll();
  restoreEnv();
});

describe('api standalone Idempotency-Key helper', () => {
  it('rejects malformed keys without touching Redis', async () => {
    const { beginStandaloneIdempotency, IDEMPOTENCY_HEADER } = await importFreshIdempotencyModule();
    const fetchMock = mock.method(globalThis, 'fetch', async () => {
      throw new Error('Redis should not be called');
    });

    const out = await beginStandaloneIdempotency({
      request: makeRequest(),
      pathname: '/api/test-write',
      scope: 'user:user_1',
      idempotencyKey: '',
      corsHeaders: {},
    });

    assert.equal(out.kind, 'invalid');
    assert.equal(out.response.status, 400);
    assert.equal((await out.response.json()).error, 'invalid_idempotency_key');
    assert.equal(out.response.headers.has(IDEMPOTENCY_HEADER), false);
    assert.equal(fetchMock.mock.calls.length, 0);
  });

  it('fails open when Redis credentials are absent', async () => {
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    const { beginStandaloneIdempotency } = await importFreshIdempotencyModule();

    const out = await beginStandaloneIdempotency({
      request: makeRequest(),
      pathname: '/api/test-write',
      scope: 'user:user_1',
      idempotencyKey: 'k1',
      corsHeaders: {},
    });

    assert.equal(out.kind, 'disabled');
  });

  // A missing/empty scope is a wiring bug, so it must fail CLOSED (500, request
  // refused) and must NOT reuse `disabled` — that is the fail-OPEN value the
  // Redis-outage test above asserts, and reusing it would silently drop
  // duplicate-write protection. Both exported entry points are pinned: `peek`
  // is checked too, so the guard cannot regress into `begin` alone (peek can
  // return a stored body via `replay`, so an unscoped peek is a cross-tenant
  // read, not just a duplicate write).
  const scopeAwareEntryPoints = ['beginStandaloneIdempotency', 'peekStandaloneIdempotency'];

  for (const entryPoint of scopeAwareEntryPoints) {
    it(`${entryPoint} refuses a missing or empty scope instead of deriving one from request headers`, async () => {
      for (const scope of [undefined, null, '', '   ']) {
        const calls = installRedisPipelineMock(() => [{ result: 'OK' }, { result: null }]);
        const mod = await importFreshIdempotencyModule();

        const request = new Request('https://worldmonitor.app/api/test-write', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'cf-connecting-ip': '198.51.100.10',
          },
          body: JSON.stringify({ action: 'write' }),
        });
        const out = await mod[entryPoint]({
          request,
          pathname: '/api/test-write',
          scope,
          idempotencyKey: 'k1',
          corsHeaders: {},
        });

        const label = `${entryPoint} scope=${JSON.stringify(scope)}`;
        assert.equal(out.kind, 'misconfigured', `${label} must not fall through to a fail-open kind`);
        assert.notEqual(out.kind, 'disabled', `${label} must not reuse the Redis fail-open value`);
        assert.equal(out.response.status, 500, label);
        assert.equal((await out.response.json()).error, 'idempotency_scope_missing', label);
        assert.equal(calls.length, 0, `${label} must not reach Redis`);
        mock.restoreAll();
      }
    });
  }

  // Positive control for the test above: without it, a harness that silently
  // stopped reaching fetch would make every `calls.length === 0` assertion pass
  // vacuously. A valid scope must still claim the key and hit Redis exactly once.
  it('a valid scope still reaches Redis and claims the key (positive control)', async () => {
    const calls = installRedisPipelineMock(() => [{ result: 'OK' }, { result: null }]);
    const { beginStandaloneIdempotency } = await importFreshIdempotencyModule();

    const out = await beginStandaloneIdempotency({
      request: makeRequest(),
      pathname: '/api/test-write',
      scope: 'user:user_1',
      idempotencyKey: 'k1',
      corsHeaders: {},
    });

    assert.equal(out.kind, 'proceed');
    assert.equal(calls.length, 1);
  });

  it('claims a new key with SET NX EX and returns a store function', async () => {
    const calls = installRedisPipelineMock((commands) => {
      assert.deepEqual(commands[0].slice(0, 2), ['SET', commands[0][1]]);
      assert.equal(commands[0][3], 'NX');
      assert.equal(commands[0][4], 'EX');
      assert.equal(commands[1][0], 'GET');
      return [{ result: 'OK' }, { result: null }];
    });
    const { beginStandaloneIdempotency } = await importFreshIdempotencyModule();

    const out = await beginStandaloneIdempotency({
      request: makeRequest(),
      pathname: '/api/test-write',
      scope: 'user:user_1',
      idempotencyKey: 'k1',
      corsHeaders: {},
    });

    assert.equal(out.kind, 'proceed');
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0][5], '180');
  });

  it('returns 409 while an identical keyed request is still processing', async () => {
    installRedisPipelineMock(() => [
      { result: null },
      { result: JSON.stringify({ state: 'processing' }) },
    ]);
    const { beginStandaloneIdempotency, IDEMPOTENCY_HEADER } = await importFreshIdempotencyModule();

    const out = await beginStandaloneIdempotency({
      request: makeRequest(),
      pathname: '/api/test-write',
      scope: 'user:user_1',
      idempotencyKey: 'k1',
      corsHeaders: {},
    });

    assert.equal(out.kind, 'conflict');
    assert.equal(out.response.status, 409);
    assert.equal(out.response.headers.get('Retry-After'), '2');
    assert.equal(out.response.headers.get(IDEMPOTENCY_HEADER), 'k1');
  });

  it('replays a completed same-body response without claiming', async () => {
    const reqBody = JSON.stringify({ action: 'write' });
    const reqHash = await sha256Hex(reqBody);
    installRedisPipelineMock(() => [
      { result: null },
      {
        result: JSON.stringify({
          state: 'completed',
          status: 201,
          contentType: 'application/json',
          reqHash,
          body: JSON.stringify({ id: 'original' }),
        }),
      },
    ]);
    const { beginStandaloneIdempotency, IDEMPOTENT_REPLAYED_HEADER } = await importFreshIdempotencyModule();

    const out = await beginStandaloneIdempotency({
      request: makeRequest(reqBody),
      pathname: '/api/test-write',
      scope: 'user:user_1',
      idempotencyKey: 'k1',
      corsHeaders: {},
    });

    assert.equal(out.kind, 'replay');
    assert.equal(out.response.status, 201);
    assert.equal(out.response.headers.get(IDEMPOTENT_REPLAYED_HEADER), 'true');
    assert.deepEqual(await out.response.json(), { id: 'original' });
  });

  it('returns 422 when the same key is reused with a different body', async () => {
    installRedisPipelineMock(() => [
      { result: null },
      {
        result: JSON.stringify({
          state: 'completed',
          status: 200,
          contentType: 'application/json',
          reqHash: 'different-hash',
          body: '{}',
        }),
      },
    ]);
    const { beginStandaloneIdempotency } = await importFreshIdempotencyModule();

    const out = await beginStandaloneIdempotency({
      request: makeRequest(JSON.stringify({ action: 'changed' })),
      pathname: '/api/test-write',
      scope: 'user:user_1',
      idempotencyKey: 'k1',
      corsHeaders: {},
    });

    assert.equal(out.kind, 'mismatch');
    assert.equal(out.response.status, 422);
    assert.equal((await out.response.json()).error, 'idempotency_key_reused');
  });

  it('stores a completed JSON response with the supplied TTL', async () => {
    const storedCommands = [];
    installRedisPipelineMock((commands) => {
      storedCommands.push(commands);
      if (commands[0][0] === 'SET' && commands[0].includes('NX')) {
        return [{ result: 'OK' }, { result: null }];
      }
      return [{ result: 'OK' }];
    });
    const { beginStandaloneIdempotency } = await importFreshIdempotencyModule();

    const out = await beginStandaloneIdempotency({
      request: makeRequest(),
      pathname: '/api/test-write',
      scope: 'user:user_1',
      idempotencyKey: 'k1',
      corsHeaders: {},
      completedTtlSeconds: 600,
    });
    assert.equal(out.kind, 'proceed');

    await out.store(200, new TextEncoder().encode('{"ok":true}').buffer, 'application/json');

    assert.equal(storedCommands[1][0][0], 'SET');
    assert.equal(storedCommands[1][0][3], 'EX');
    assert.equal(storedCommands[1][0][4], '600');
    assert.equal(JSON.parse(storedCommands[1][0][2]).state, 'completed');
  });

  it('releases the processing marker instead of caching retryable failures', async () => {
    const redisKey = await redisKeyFor();
    const commandsSeen = [];
    installRedisPipelineMock((commands) => {
      commandsSeen.push(commands);
      if (commands[0][0] === 'SET' && commands[0].includes('NX')) {
        return [{ result: 'OK' }, { result: null }];
      }
      return [{ result: 1 }];
    });
    const { beginStandaloneIdempotency } = await importFreshIdempotencyModule();

    const out = await beginStandaloneIdempotency({
      request: makeRequest(),
      pathname: '/api/test-write',
      scope: 'user:user_1',
      idempotencyKey: 'k1',
      corsHeaders: {},
    });
    assert.equal(out.kind, 'proceed');

    await out.store(503, new TextEncoder().encode('{"error":"down"}').buffer, 'application/json');

    const [verb, , numKeys, releasedKey, owner] = commandsSeen[1][0];
    assert.deepEqual([verb, numKeys, releasedKey], ['EVAL', '1', redisKey]);
    assert.equal(owner, commandsSeen[0][0][2], 'release names the claim\'s own marker');
  });

  it('releases the processing marker when completed SET returns a command error', async () => {
    const redisKey = await redisKeyFor();
    const commandsSeen = [];
    installRedisPipelineMock((commands) => {
      commandsSeen.push(commands);
      if (commands[0][0] === 'SET' && commands[0].includes('NX')) {
        return [{ result: 'OK' }, { result: null }];
      }
      if (commands[0][0] === 'SET') return [{ error: 'WRONGTYPE' }];
      return [{ result: 1 }];
    });
    const { beginStandaloneIdempotency } = await importFreshIdempotencyModule();

    const out = await beginStandaloneIdempotency({
      request: makeRequest(),
      pathname: '/api/test-write',
      scope: 'user:user_1',
      idempotencyKey: 'k1',
      corsHeaders: {},
    });
    assert.equal(out.kind, 'proceed');

    await out.store(200, new TextEncoder().encode('{"ok":true}').buffer, 'application/json');

    const [verb, , numKeys, releasedKey, owner] = commandsSeen[2][0];
    assert.deepEqual([verb, numKeys, releasedKey], ['EVAL', '1', redisKey]);
    assert.equal(owner, commandsSeen[0][0][2], 'release names the claim\'s own marker');
  });
});

// In-memory Upstash. faults: one entry per upcoming pipeline call. 'fail'
// never runs the commands; 'lost' runs them and drops the reply.
function installFakeUpstash() {
  const redis = { data: new Map(), faults: [], down: false };
  installRedisPipelineMock(() => null);
  globalThis.fetch = mock.fn(async (_url, init) => {
    if (redis.down) return new Response('down', { status: 503 });
    const fault = redis.faults.shift() ?? 'ok';
    if (fault === 'fail') return new Response('down', { status: 503 });
    const commands = JSON.parse(String(init?.body ?? '[]'));
    const out = commands.map(([name, key, value, ...flags]) => {
      if (name === 'GET') return { result: redis.data.get(key) ?? null };
      if (name === 'DEL') return { result: redis.data.delete(key) ? 1 : 0 };
      if (name === 'EVAL') {
        // EVAL script numkeys key owner: compare-and-delete only.
        const [evalKey, owner] = flags;
        assert.match(key, /redis\.call\('DEL'/);
        return { result: redis.data.get(evalKey) === owner && redis.data.delete(evalKey) ? 1 : 0 };
      }
      if (name === 'SET') {
        if (flags.includes('NX') && redis.data.has(key)) return { result: null };
        redis.data.set(key, value);
        return { result: 'OK' };
      }
      throw new Error(`fake upstash: unsupported ${name}`);
    });
    if (fault === 'lost') throw new TypeError('fetch failed: reply lost');
    return Response.json(out);
  });
  return redis;
}

describe('api standalone Idempotency-Key helper: lost Redis replies (#12705)', () => {
  const OK_BODY = () => new TextEncoder().encode('{"ok":true}').buffer;
  async function begin() {
    const { beginStandaloneIdempotency } = await importFreshIdempotencyModule();
    return beginStandaloneIdempotency({
      request: makeRequest(),
      pathname: '/api/test-write',
      scope: 'user:user_1',
      idempotencyKey: 'k1',
      corsHeaders: {},
    });
  }

  it('a claim whose reply was lost still owns its lock: it proceeds and a retry replays', async () => {
    const redis = installFakeUpstash();
    redis.faults.push('lost');
    const first = await begin();
    assert.equal(first.kind, 'proceed');
    await first.store(201, OK_BODY(), 'application/json');
    assert.equal((await begin()).kind, 'replay');
  });

  it('a claim that never reached Redis fails open and leaves no lock', async () => {
    const redis = installFakeUpstash();
    redis.down = true;
    assert.equal((await begin()).kind, 'disabled');
    redis.down = false;
    assert.equal(redis.data.size, 0);
    assert.equal((await begin()).kind, 'proceed');
  });

  it('a lost claim reply on a key another request holds is a conflict', async () => {
    const redis = installFakeUpstash();
    assert.equal((await begin()).kind, 'proceed');
    redis.faults.push('lost');
    assert.equal((await begin()).kind, 'conflict');
  });

  it('a completion whose reply was lost is kept, so a retry replays', async () => {
    const redis = installFakeUpstash();
    const first = await begin();
    redis.faults.push('lost', 'lost');
    await first.store(201, OK_BODY(), 'application/json');
    assert.equal((await begin()).kind, 'replay');
  });

  it('a completion that never reached Redis releases the lock, so a retry executes', async () => {
    const redis = installFakeUpstash();
    const first = await begin();
    redis.faults.push('fail');
    await first.store(201, OK_BODY(), 'application/json');
    assert.equal(redis.data.size, 0);
    assert.equal((await begin()).kind, 'proceed');
  });

  it('a release never deletes a lock a later request now holds', async () => {
    const redis = installFakeUpstash();
    const first = await begin();
    redis.data.clear(); // first's marker expired
    assert.equal((await begin()).kind, 'proceed');
    await first.release();
    assert.equal((await begin()).kind, 'conflict');
  });
});
