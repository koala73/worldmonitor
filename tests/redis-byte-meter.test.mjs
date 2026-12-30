import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { keyFamily, createRedisByteMeter, buildRedisByteEvents } = require('../scripts/lib/redis-byte-meter.cjs');

const REDIS = 'https://example-redis.upstash.io';

function meterReturning(bodyFor) {
  const seen = [];
  const meter = createRedisByteMeter({
    redisUrl: `${REDIS}/`,
    fetchImpl: async (input, init) => {
      seen.push({ input, init });
      return new Response(bodyFor(String(input)), { status: 200 });
    },
  });
  return { meter, seen };
}

function row(rows, command, family) {
  return rows.find((r) => r.redis_command === command && r.key_family === family);
}

describe('keyFamily', () => {
  it('replaces the per-record tail of a key with *', () => {
    assert.equal(keyFamily('story:track:v1:f8b3d57da4b06cb62c924c42f15ccce0'), 'story:track:v1:*');
    assert.equal(keyFamily('rss:feed:v11:full:https://example.com/feed/'), 'rss:feed:v11:full:*');
    assert.equal(keyFamily('news:headline-history:v1:finance:en:2026-12-07'), 'news:headline-history:v1:finance:*');
    assert.equal(keyFamily('brief:user_3FmKmtUuFDBrIcNCiGao:2026-12-12-1832'), 'brief:*');
    assert.equal(keyFamily('military:bases:meta:1796961807744'), 'military:bases:meta:*');
  });

  it('keeps a key that names a kind of record whole', () => {
    assert.equal(keyFamily('conflict:ucdp-events:v1'), 'conflict:ucdp-events:v1');
    assert.equal(keyFamily('news:digest:v1:full'), 'news:digest:v1:full');
    assert.equal(keyFamily(undefined), 'none');
  });
});

describe('createRedisByteMeter', () => {
  it('counts the request and the response bytes of a single command', async () => {
    const reply = JSON.stringify({ result: 'x'.repeat(5000) });
    const { meter } = meterReturning(() => reply);
    const body = JSON.stringify(['GET', 'conflict:ucdp-events:v1']);

    const response = await meter.fetch(REDIS, { method: 'POST', body });
    assert.equal(await response.text(), reply, 'the caller reads the same body');

    const rows = meter.drain();
    assert.deepEqual(row(rows, 'GET', 'conflict:ucdp-events:v1'), {
      redis_command: 'GET',
      key_family: 'conflict:ucdp-events:v1',
      calls: 1,
      commands: 1,
      redis_req_bytes: body.length,
      redis_res_bytes: reply.length,
    });
    assert.deepEqual(meter.drain(), [], 'drain resets the totals');
  });

  it('counts multi-byte text as the bytes sent, not the characters', async () => {
    const { meter } = meterReturning(() => '{"result":"OK"}');
    const body = JSON.stringify(['SET', 'news:digest:v1:full', 'خبر']);
    await (await meter.fetch(REDIS, { method: 'POST', body })).text();
    assert.equal(meter.drain()[0].redis_req_bytes, Buffer.byteLength(body));
  });

  it('groups short record IDs before they crowd unrelated keys out of the report', async () => {
    const { meter } = meterReturning(() => '[]');
    const commands = Array.from({ length: 450 }, (_, i) => ['GET', `military:aircraft:v1:${(0xab0000 + i).toString(16)}`]);
    await (await meter.fetch(`${REDIS}/pipeline`, { body: JSON.stringify(commands) })).text();
    await (await meter.fetch(`${REDIS}/get/conflict:ucdp-events:v1`)).text();
    const rows = meter.drain();
    assert.equal(rows.length, 2);
    assert.equal(row(rows, 'GET', 'military:aircraft:v1:*').commands, 450);
    assert.ok(row(rows, 'GET', 'conflict:ucdp-events:v1'));
    assert.equal(keyFamily('aviation:status:EK123:2026-12-14'), 'aviation:status:*');
    assert.equal(keyFamily('rl:2a01:abcd:efab:abcd::/64'), 'rl:*');
  });

  it('allocates pipeline bytes by serialized UTF-8 size and preserves the total', async () => {
    const { meter } = meterReturning(() => '[]');
    const commands = [['SET', 'news:one', '中'.repeat(1000)], ['SET', 'news:two', '"'.repeat(1000)]];
    const body = JSON.stringify(commands);
    await (await meter.fetch(`${REDIS}/multi-exec`, { body })).text();
    const rows = meter.drain();
    assert.equal(rows.reduce((n, r) => n + r.redis_req_bytes, 0), Buffer.byteLength(body));
    for (const command of commands) {
      const overhead = row(rows, 'SET', command[1]).redis_req_bytes - Buffer.byteLength(JSON.stringify(command));
      assert.ok(overhead >= 0 && overhead <= 3, 'only brackets and comma are shared');
    }
  });

  it('counts a small chunked acknowledgement even when only status is checked', async () => {
    const reply = '{"result":"OK"}';
    const { meter } = meterReturning(() => new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(reply.slice(0, 5)));
        controller.enqueue(new TextEncoder().encode(reply.slice(5)));
        controller.close();
      },
    }));
    const response = await meter.fetch(REDIS, { body: '["SET","test","value"]' });
    assert.ok(response.ok);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(meter.drain()[0].redis_res_bytes, reply.length);
    assert.equal(await response.text(), reply);
    assert.deepEqual(meter.drain(), []);
  });

  it('stops reading a large response until the caller consumes or cancels it', async () => {
    let cancelled = false;
    let chunks = 0;
    const { meter } = meterReturning(() => new ReadableStream({
      pull(controller) {
        controller.enqueue(new Uint8Array(1024));
        if (++chunks === 64) controller.close();
      },
      cancel() { cancelled = true; },
    }));
    const response = await meter.fetch(`${REDIS}/get/large`);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(meter.drain()[0].redis_res_bytes, 1024);
    await response.body.cancel();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(cancelled, true);
  });

  it('conserves an odd HSET/EXPIRE reply across chunk boundaries', async () => {
    const body = JSON.stringify([['HSET', 'pool:audit', 'field', '1'], ['EXPIRE', 'pool:audit', 60]]);
    const reply = new TextEncoder().encode('[{"result":1},{"result":1}]');
    for (const size of [reply.length, 1]) {
      const { meter } = meterReturning(() => new ReadableStream({
        start(controller) {
          for (let i = 0; i < reply.length; i += size) controller.enqueue(reply.slice(i, i + size));
          controller.close();
        },
      }));
      await (await meter.fetch(`${REDIS}/pipeline`, { method: 'POST', body })).text();
      assert.deepEqual(meter.drain().map((r) => r.redis_res_bytes), [14, 13]);
    }
  });

  it('groups a pipeline by command and key family', async () => {
    const reply = JSON.stringify([{ result: 'a' }, { result: 'b' }, { result: 1 }]);
    const { meter } = meterReturning(() => reply);
    const body = JSON.stringify([
      ['GET', 'rss:feed:v11:full:https://a.example/feed'],
      ['GET', 'rss:feed:v11:full:https://b.example/feed'],
      ['ZADD', 'digest:accumulator:v1:full:en', '1', 'h'],
    ]);
    await (await meter.fetch(`${REDIS}/pipeline`, { method: 'POST', body })).text();

    const rows = meter.drain();
    const gets = row(rows, 'GET', 'rss:feed:v11:full:*');
    const zadd = row(rows, 'ZADD', 'digest:accumulator:v1:full:*');
    assert.equal(gets.commands, 2);
    assert.equal(zadd.commands, 1);
    assert.equal(gets.calls + zadd.calls, 1, 'one HTTP call is counted once');
    assert.equal(gets.redis_req_bytes + zadd.redis_req_bytes, body.length);
    assert.equal(gets.redis_res_bytes + zadd.redis_res_bytes, reply.length);
    assert.ok(gets.redis_res_bytes > zadd.redis_res_bytes, 'two of the three results belong to the GETs');
  });

  it('redacts even short, unvalidated bearer values before reporting Redis lookups', async () => {
    const { meter, seen } = meterReturning(() => '{"result":null}');
    const url = `${REDIS}/get/${encodeURIComponent('oauth:token:short-fixture')}`;
    await (await meter.fetch(url)).text();
    assert.equal(seen[0].input, url);
    assert.equal(meter.drain()[0].key_family, 'oauth:*');
    assert.equal(keyFamily('oauth:refresh:short-fixture'), 'oauth:*');
    assert.equal(keyFamily('mcp-grant:short-fixture'), 'mcp-grant:*');
  });

  it('reads the command from a path-form call', async () => {
    const { meter } = meterReturning(() => '{"result":"v"}');
    await (await meter.fetch(`${REDIS}/get/${encodeURIComponent('seed-meta:energy:pipelines-gas')}`)).text();
    assert.ok(row(meter.drain(), 'GET', 'seed-meta:energy:pipelines-gas'));
  });

  it('matches Redis by origin, so a default port or a URL object still counts', async () => {
    const meter = createRedisByteMeter({
      redisUrl: 'http://redis-rest:80',
      fetchImpl: async () => new Response('{"result":"v"}'),
    });
    await (await meter.fetch(new URL('/get/a', 'http://redis-rest:80'))).text();
    await (await meter.fetch('http://redis-rest/get/a')).text();
    await (await meter.fetch('http://redis-rest.example/get/a')).text();
    const rows = meter.drain();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].calls, 2, 'the look-alike host is not Redis');
  });

  it('counts a binary request body by its length', async () => {
    const { meter } = meterReturning(() => '{"result":"OK"}');
    await (await meter.fetch(REDIS, { method: 'POST', body: new Uint8Array(1234) })).text();
    const [only] = meter.drain();
    assert.equal(only.key_family, 'unparsed');
    assert.equal(only.redis_req_bytes, 1234);
  });

  it('still fails the read when the body breaks off part-way', async () => {
    const http = await import('node:http');
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"result":"partial');
      setTimeout(() => res.destroy(), 20);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const meter = createRedisByteMeter({ redisUrl: base, fetchImpl: fetch });
      const response = await meter.fetch(base, { method: 'POST', body: '["GET","a"]' });
      await assert.rejects(response.text());
    } finally {
      server.close();
    }
  });

  it('still aborts a read whose signal fires while the body is arriving', async () => {
    const http = await import('node:http');
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"result":"slow');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const meter = createRedisByteMeter({ redisUrl: base, fetchImpl: fetch });
      const response = await meter.fetch(base, { method: 'POST', body: '["GET","a"]', signal: AbortSignal.timeout(50) });
      await assert.rejects(response.text(), /abort|timeout/i);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('passes a call to another host through without counting it', async () => {
    const { meter, seen } = meterReturning(() => 'page');
    const init = { method: 'GET' };
    const response = await meter.fetch('https://example.org/x', init);
    assert.equal(await response.text(), 'page');
    assert.equal(seen[0].init, init);
    assert.deepEqual(meter.drain(), []);
  });

  it('does not change the request it forwards', async () => {
    const { meter, seen } = meterReturning(() => '{"result":null}');
    const init = { method: 'POST', body: '["GET","a"]', headers: { Authorization: 'Bearer t' } };
    await meter.fetch(REDIS, init);
    assert.equal(seen[0].input, REDIS);
    assert.equal(seen[0].init, init);
  });

  it('returns the response untouched when the body cannot be parsed or counted', async () => {
    const plain = { ok: true, status: 200, json: async () => ({ result: 1 }) };
    const meter = createRedisByteMeter({ redisUrl: REDIS, fetchImpl: async () => plain });
    assert.equal(await meter.fetch(REDIS, { method: 'POST', body: 'not json' }), plain);
    assert.equal(meter.drain()[0].key_family, 'unparsed');
  });

  it('still rejects when the Redis call fails', async () => {
    const meter = createRedisByteMeter({ redisUrl: REDIS, fetchImpl: async () => { throw new Error('boom'); } });
    await assert.rejects(meter.fetch(REDIS, { method: 'POST', body: '["GET","a"]' }), /boom/);
  });

  it('bounds the number of rows', async () => {
    const { meter } = meterReturning(() => '{"result":null}');
    for (let i = 0; i < 450; i += 1) {
      await (await meter.fetch(REDIS, { method: 'POST', body: JSON.stringify(['GET', `k${i}`]) })).text();
    }
    const rows = meter.drain();
    assert.equal(rows.length, 401);
    assert.equal(row(rows, 'other', 'other').commands, 50);
  });
});

describe('buildRedisByteEvents', () => {
  it('makes one redis_bytes event per row with traffic', () => {
    const events = buildRedisByteEvents([
      { redis_command: 'GET', key_family: 'a', calls: 1, commands: 1, redis_req_bytes: 10, redis_res_bytes: 20 },
      { redis_command: 'GET', key_family: 'b', calls: 0, commands: 0, redis_req_bytes: 0, redis_res_bytes: 0 },
    ], { execution_plane: 'railway', service: 'ais-relay' });
    assert.equal(events.length, 1);
    assert.equal(events[0].event_type, 'redis_bytes');
    assert.equal(events[0].service, 'ais-relay');
    assert.equal(events[0].redis_res_bytes, 20);
  });
});

describe('wrapNodeHttp', () => {
  it('counts a node:http request and its response without changing either', async () => {
    const http = await import('node:http');
    const reply = JSON.stringify({ result: 'é'.repeat(3000) });
    let received = '';
    const server = http.createServer((req, res) => {
      req.setEncoding('utf8');
      req.on('data', (chunk) => { received += chunk; });
      req.on('end', () => res.end(reply));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const meter = createRedisByteMeter({ redisUrl: base, fetchImpl: fetch });
      const metered = meter.wrapNodeHttp(http);
      const body = JSON.stringify(['SET', 'military:flights:stable-live:v1', 'x'.repeat(200)]);
      const text = await new Promise((resolve, reject) => {
        const req = metered.request(new URL('/', base), { method: 'POST' }, (resp) => {
          resp.setEncoding('utf8');
          let data = '';
          resp.on('data', (chunk) => { data += chunk; });
          resp.on('end', () => resolve(data));
        });
        req.on('error', reject);
        req.end(body);
      });
      assert.equal(text, reply);
      assert.equal(received, body);
      assert.deepEqual(meter.drain(), [{
        redis_command: 'SET',
        key_family: 'military:flights:stable-live:v1',
        calls: 1,
        commands: 1,
        redis_req_bytes: body.length,
        redis_res_bytes: Buffer.byteLength(reply),
      }]);

      const other = meter.wrapNodeHttp(http).request(new URL('/x', 'http://127.0.0.1:1'), { method: 'GET' });
      other.on('error', () => {});
      other.destroy();
      assert.deepEqual(meter.drain(), [], 'another host is not counted');
    } finally {
      server.close();
    }
  });
});

describe('review fixes', () => {
  it('files a Lua call under the key it touches, not under its script', async () => {
    const meter = createRedisByteMeter({ redisUrl: REDIS, fetchImpl: async () => new Response('{"result":1}') });
    const script = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end";
    await (await meter.fetch(REDIS, { method: 'POST', body: JSON.stringify(['EVAL', script, '1', 'seed-lock:market:quotes', 'run-1']) })).text();
    await (await meter.fetch(REDIS, { method: 'POST', body: JSON.stringify(['EVALSHA', 'abc', '0', 'arg']) })).text();
    await (await meter.fetch(REDIS, { method: 'POST', body: JSON.stringify(['EVAL_RO', 'return 1', '1', 'news:digest:v1:full:en']) })).text();
    const rows = meter.drain();
    assert.ok(row(rows, 'EVAL', 'seed-lock:market:quotes'));
    assert.ok(row(rows, 'EVALSHA', 'none'));
    assert.ok(row(rows, 'EVAL_RO', 'news:digest:v1:full:*'));
  });

  it('reads the Redis URL when a call is made, so credentials loaded after start still count', async () => {
    let url = '';
    const meter = createRedisByteMeter({ redisUrl: () => url, fetchImpl: async () => new Response('{"result":"v"}') });
    await (await meter.fetch(`${REDIS}/get/a`)).text();
    assert.deepEqual(meter.drain(), [], 'not configured yet');
    url = REDIS;
    await (await meter.fetch(`${REDIS}/get/a`)).text();
    assert.equal(meter.drain().length, 1);
  });
});
