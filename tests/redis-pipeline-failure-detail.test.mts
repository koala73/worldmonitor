import assert from 'node:assert/strict';
import { it } from 'node:test';
import { runRedisPipeline, runRedisTransaction } from '../server/_shared/redis.ts';

// A production timeout logged only "aborted due to timeout", so nothing said
// which call stalled, or whether Upstash or the worker was late.
const SECRET = 'user:secret-key';
const SCRIPT = 'return redis.call("GET", KEYS[1])';

for (const [name, run] of [['runRedisPipeline', runRedisPipeline], ['runRedisTransaction', runRedisTransaction]] as const) {
  for (const phase of ['headers', 'body'] as const) {
    it(`${name} names the stalled commands and the ${phase} phase without logging keys`, async (t) => {
      const env = process.env;
      process.env = { ...env, UPSTASH_REDIS_REST_URL: 'https://redis.test', UPSTASH_REDIS_REST_TOKEN: 'token' };
      delete process.env.LOCAL_API_MODE;
      t.after(() => { process.env = env; });
      const warnings: string[] = [];
      t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args.join(' ')); });
      // AbortSignal.timeout() does not keep Node alive on its own.
      const alive = setInterval(() => {}, 5);
      t.after(() => clearInterval(alive));
      t.mock.method(globalThis, 'fetch', (_url: string, init: RequestInit) => {
        const signal = init.signal!;
        if (phase === 'headers') {
          return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
        }
        return Promise.resolve(new Response(new ReadableStream({
          start(controller) { signal.addEventListener('abort', () => controller.error(signal.reason)); },
        })));
      });

      const commands = [['EVAL', SCRIPT, 1, SECRET, 'secret-arg'], ['EVAL', SCRIPT, 1, SECRET], ['get', SECRET]];
      assert.deepEqual(await run(commands, true, 20), []);

      assert.equal(warnings.length, 1);
      assert.match(warnings[0]!, new RegExp(`^\\[redis\\] ${name} failed: .*timeout phase=${phase} elapsed_ms=\\d+ timeout_ms=20 `));
      assert.ok(warnings[0]!.endsWith(` ops=EVAL[${SCRIPT.length}]x2,GETx1`), warnings[0]);
      assert.doesNotMatch(warnings[0]!, /secret/);
    });
  }
}

for (const [name, run] of [['runRedisPipeline', runRedisPipeline], ['runRedisTransaction', runRedisTransaction]] as const) {
  it(`${name} does not log response text when the reply is not JSON`, async (t) => {
    const env = process.env;
    process.env = { ...env, UPSTASH_REDIS_REST_URL: 'https://redis.test', UPSTASH_REDIS_REST_TOKEN: 'token' };
    delete process.env.LOCAL_API_MODE;
    t.after(() => { process.env = env; });
    const warnings: string[] = [];
    t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args.join(' ')); });
    t.mock.method(globalThis, 'fetch', async () => new Response('secret reply'));

    assert.deepEqual(await run([['GET', SECRET]], true), []);

    // V8 quotes the rejected input in its SyntaxError message.
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, new RegExp(`^\\[redis\\] ${name} failed: invalid JSON response phase=body `));
    assert.doesNotMatch(warnings[0]!, /secret/);
  });
}
