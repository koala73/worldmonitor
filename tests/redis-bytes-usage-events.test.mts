import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, describe, it } from 'node:test';

// usage.ts installs the meter when it loads, from the environment at that
// moment, so the environment is set before the dynamic import.
describe('takeRedisBytesEvents', () => {
  const originalFetch = globalThis.fetch;
  const saved = { env: process.env.VERCEL_ENV, url: process.env.UPSTASH_REDIS_REST_URL, usage: process.env.USAGE_TELEMETRY };
  const server = createServer((_req, res) => res.end('{"result":"0123456789"}'));
  let base = '';
  let usage: typeof import('../server/_shared/usage');

  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
    process.env.UPSTASH_REDIS_REST_URL = base;
    process.env.USAGE_TELEMETRY = '1';
    usage = await import('../server/_shared/usage');
  });

  after(() => {
    globalThis.fetch = originalFetch;
    if (saved.env === undefined) delete process.env.VERCEL_ENV; else process.env.VERCEL_ENV = saved.env;
    if (saved.url === undefined) delete process.env.UPSTASH_REDIS_REST_URL; else process.env.UPSTASH_REDIS_REST_URL = saved.url;
    if (saved.usage === undefined) delete process.env.USAGE_TELEMETRY; else process.env.USAGE_TELEMETRY = saved.usage;
    server.close();
  });

  it('reports the bytes a Redis call moved, at most once every five minutes', async () => {
    process.env.VERCEL_ENV = 'preview';
    const body = JSON.stringify(['GET', 'conflict:ucdp-events:v1']);
    const response = await fetch(base, { method: 'POST', body });
    assert.equal(await response.text(), '{"result":"0123456789"}');

    assert.deepEqual(usage.takeRedisBytesEvents(Date.now()), [], 'nothing inside the first five minutes');

    const events = usage.takeRedisBytesEvents(Date.now() + 301_000);
    assert.equal(events.length, 1);
    const [event] = events;
    assert.equal(event?.event_type, 'redis_bytes');
    assert.equal(event?.execution_plane, 'vercel');
    assert.equal(event?.deployment_env, 'preview');
    assert.equal(event?.redis_command, 'GET');
    assert.equal(event?.key_family, 'conflict:ucdp-events:v1');
    assert.equal(event?.redis_req_bytes, body.length);
    assert.equal(event?.redis_res_bytes, 23);

    assert.deepEqual(usage.takeRedisBytesEvents(Date.now() + 302_000), [], 'the totals were reset');
    process.env.VERCEL_ENV = 'production';
    await (await fetch(base, { method: 'POST', body })).text();
    assert.equal(usage.takeRedisBytesEvents(Date.now() + 602_000)[0]?.deployment_env, 'production');
  });
});
