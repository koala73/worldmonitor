import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import dns from 'node:dns';
import { gzipSync } from 'node:zlib';
import { fetchNaturalEvents, naturalEventsAfterPublish } from '../scripts/seed-natural-events.mjs';

// Skip the real 500 ms sleep between retries (withRetry's test-only knob,
// inert outside node:test); attempt counts and computed waits are unchanged.
// Tests that time the backoff itself opt out with useRealRetryDelay().
process.env.WM_SEED_RETRY_DELAY_MS = '0';
function useRealRetryDelay(t) {
  delete process.env.WM_SEED_RETRY_DELAY_MS;
  t.after(() => { process.env.WM_SEED_RETRY_DELAY_MS = '0'; });
}

// Run the transport's real deadlines `factor` times faster: performance.now()
// advances `factor` ms per real ms, and setTimeout, setInterval and
// AbortSignal.timeout delays (production and fixture server alike) shrink by
// `factor`. Constants and assertions stay in virtual ms, so the 15 s header,
// 5 s idle and 30.5 s budget relationships are unchanged. Math.ceil keeps
// delays integral: AbortSignal.timeout throws on fractional milliseconds.
function compressTime(t, factor = 10) {
  const realNow = performance.now.bind(performance);
  const origin = realNow();
  const { setTimeout: realSetTimeout, setInterval: realSetInterval } = globalThis;
  const realAbortTimeout = AbortSignal.timeout.bind(AbortSignal);
  const scale = ms => Math.ceil(ms / factor);
  t.mock.method(performance, 'now', () => origin + (realNow() - origin) * factor);
  t.mock.method(globalThis, 'setTimeout', (callback, ms = 0, ...args) => realSetTimeout(callback, scale(ms), ...args));
  t.mock.method(globalThis, 'setInterval', (callback, ms = 0, ...args) => realSetInterval(callback, scale(ms), ...args));
  t.mock.method(AbortSignal, 'timeout', ms => realAbortTimeout(scale(ms)));
}

const NOW = Date.parse('2026-09-18T06:00:00Z');
const event = {
  id: 'eonet-recovered', title: 'Volcano', categories: [{ id: 'volcanoes' }],
  geometry: [{ type: 'Point', coordinates: [10, 20], date: new Date(NOW).toISOString() }],
  sources: [], closed: null,
};
const sourceOf = input => {
  const url = new URL(input);
  if (url.hostname.includes('eonet')) return 'eonet';
  if (url.hostname === 'www.gdacs.org') return `gdacs:${url.searchParams.get('eventtype') || url.searchParams.get('eventlist')}`;
  return url.pathname;
};
const flood = {
  type: 'Feature', geometry: { type: 'Point', coordinates: [30, 40] },
  properties: { eventtype: 'FL', eventid: 1, alertlevel: 'Orange', name: 'Flood', fromdate: new Date(NOW).toISOString() },
};
function fixture(fail) {
  const calls = new Map();
  return {
    calls,
    fetchFn: async (input, options) => {
      const source = sourceOf(input);
      const attempt = (calls.get(source) || 0) + 1;
      calls.set(source, attempt);
      const failure = await fail?.(source, attempt, options);
      if (failure) return failure;
      if (source === 'eonet') return Response.json({ events: [event] });
      return Response.json({ type: 'FeatureCollection', features: source === 'gdacs:FL' ? [flood] : [] });
    },
  };
}
const run = transport => fetchNaturalEvents({
  now: NOW, fetchFn: transport.fetchFn,
  fetchHkoWarningsFn: async () => ({ warnings: [], dataAvailable: true, sourceDecision: { status: 'used' } }),
});

function mockTransportClock(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  t.mock.method(performance, 'now', () => Date.now());
  t.mock.method(AbortSignal, 'timeout', ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), ms);
    return controller.signal;
  });
}

test('GDACS tropical cyclones publish as fresh when response headers take 80 seconds', { timeout: 10_000 }, async t => {
  mockTransportClock(t);
  const cyclone = {
    type: 'Feature', geometry: { type: 'Point', coordinates: [10, -20] },
    properties: { eventtype: 'TC', eventid: 8, alertlevel: 'Orange', name: 'Cyclone', fromdate: new Date(NOW).toISOString(), iscurrent: 'true' },
  };
  const transport = fixture((source, _attempt, { signal }) => {
    if (source !== 'gdacs:TC') return;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve(Response.json({ type: 'FeatureCollection', features: [cyclone] }));
      }, 80_000);
      function onAbort() {
        clearTimeout(timer);
        reject(signal.reason);
      }
      signal.addEventListener('abort', onAbort, { once: true });
    });
  });
  const pending = run(transport);
  for (let elapsed = 0; elapsed < 80_000; elapsed += 10_000) {
    t.mock.timers.tick(10_000);
    await new Promise(setImmediate);
  }
  const result = await pending;
  const { sourceHealth } = naturalEventsAfterPublish(result).freshnessMetaPatch;
  assert.equal(sourceHealth['gdacs:TC'].status, 'ok');
  assert.ok(result.events.some(item => item.id === 'gdacs-TC-8'));
  assert.equal(transport.calls.get('gdacs:TC'), 1);
});

test('late EONET headers leave progressing body time within the shared budget', { timeout: 10_000 }, async t => {
  mockTransportClock(t);
  const body = new TextEncoder().encode(JSON.stringify({ events: [event] }));
  const transport = fixture((source, attempt, options) => {
    if (source !== 'eonet') return;
    if (attempt === 1) throw dualFamilyFailure();
    return new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      setTimeout(() => {
        let bodyTimer;
        resolve(new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(body.slice(0, 20));
            bodyTimer = setTimeout(() => { controller.enqueue(body.slice(20)); controller.close(); }, 3_100);
          },
          cancel() { clearTimeout(bodyTimer); },
        })));
      }, 12_900);
    });
  });
  const started = performance.now();
  const pending = run(transport);
  await new Promise(setImmediate);
  t.mock.timers.tick(0); // Release the test-only zero-delay retry.
  await new Promise(setImmediate);
  assert.equal(transport.calls.get('eonet'), 2);
  t.mock.timers.tick(12_900);
  await new Promise(setImmediate);
  t.mock.timers.tick(3_100); // Body completes after the 15 s header deadline.
  const result = await pending;
  assert.ok(result.events.some(item => item.id === event.id));
  assert.equal(result._eonetFailed, false);
  assert.equal(performance.now() - started, 16_000);
  assert.equal(transport.calls.get('eonet'), 2);
});

test('EONET aborts a silent body and retries within the existing source budget', { timeout: 10_000 }, async t => {
  mockTransportClock(t);
  useRealRetryDelay(t);
  t.mock.method(Math, 'random', () => 0); // Select the 500 ms minimum backoff.
  const cancelledAt = [];
  const transport = fixture(source => source === 'eonet' ? new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('{"events":[')); },
    cancel() { cancelledAt.push(performance.now()); },
  })) : undefined);

  const pending = run(transport);
  for (const attempt of [1, 2]) {
    await new Promise(setImmediate);
    assert.equal(transport.calls.get('eonet'), attempt);
    t.mock.timers.tick(4_999);
    assert.equal(cancelledAt.length, attempt - 1);
    t.mock.timers.tick(1);
    assert.equal(cancelledAt.length, attempt);
    if (attempt === 1) {
      await new Promise(setImmediate);
      t.mock.timers.tick(500);
    }
  }
  assert.deepEqual(cancelledAt, [5_000, 10_500]);
  assert.equal((await pending)._eonetFailed, true);
  assert.equal(transport.calls.get('eonet'), 2);
});

test('EONET closes both silent HTTP responses', { timeout: 10_000 }, async t => {
  compressTime(t);
  const closed = [];
  const server = createServer((_req, res) => {
    closed.push(new Promise(resolve => res.once('close', resolve)));
    res.writeHead(200); res.write('{"events":[');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const transport = fixture((source, _attempt, options) => source === 'eonet'
    ? fetch(`http://127.0.0.1:${server.address().port}`, options) : undefined);
  const result = await run(transport);
  assert.equal(result._eonetFailed, true);
  assert.equal(closed.length, 2);
  await Promise.all(closed);
});

test('EONET progressing body cannot renew the total deadline', { timeout: 10_000 }, async t => {
  compressTime(t);
  let interval;
  let disconnected = false;
  const server = createServer((req, res) => {
    res.writeHead(200); res.write('{"events":[');
    interval = setInterval(() => res.write(' '), 250);
    req.on('close', () => { disconnected = true; clearInterval(interval); });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { clearInterval(interval); server.closeAllConnections(); server.close(); });
  const transport = fixture((source, _attempt, options) => source === 'eonet'
    ? fetch(`http://127.0.0.1:${server.address().port}`, options) : undefined);
  const started = performance.now();
  const result = await run(transport);
  const elapsed = performance.now() - started;
  assert.equal(result._eonetFailed, true);
  assert.equal(transport.calls.get('eonet'), 1);
  assert.ok(elapsed >= 30_000 && elapsed < 33_000, `elapsed=${elapsed}`);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(disconnected, true);
});

test('EONET decoded-size rejection cancels acquisition and preserves last-good without retry', async () => {
  let cancelled = false;
  const first = await run(fixture());
  const transport = fixture(source => source === 'eonet' ? new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(2 * 1024 * 1024 + 1)); },
    cancel() { cancelled = true; },
  })) : undefined);
  const result = await fetchNaturalEvents({ now: NOW + 1000, previousSources: first._sourceSnapshots,
    fetchFn: transport.fetchFn, fetchHkoWarningsFn: async () => ({ warnings: [], dataAvailable: true }) });
  assert.equal(result._eonetFailed, true);
  assert.equal(transport.calls.get('eonet'), 1);
  assert.equal(cancelled, true);
  const { consecutiveFailures, firstFailureAt, lastAttemptAt, ...retained } = result._sourceSnapshots.eonet;
  const { consecutiveFailures: _c, firstFailureAt: _f, lastAttemptAt: _l, ...original } = first._sourceSnapshots.eonet;
  assert.deepEqual(retained, original);
  assert.deepEqual({ consecutiveFailures, firstFailureAt, lastAttemptAt },
    { consecutiveFailures: 1, firstFailureAt: NOW + 1000, lastAttemptAt: NOW + 1000 });
});

test('EONET streamed JSON preserves native BOM and invalid UTF-8 decoding', async () => {
  const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify({ events: [event] }).replace('Volcano', 'VolcXno'))]);
  bytes[bytes.indexOf('X')] = 0xff;
  const expected = await new Response(bytes).json();
  const result = await run(fixture(source => source === 'eonet' ? new Response(bytes) : undefined));
  assert.equal(result._eonetFailed, false);
  assert.equal(result.events.find(item => item.id === event.id).title, expected.events[0].title);
});

test('EONET bounds decompressed bytes and rejects a truncated native response', { timeout: 10_000 }, async t => {
  compressTime(t);
  const compressed = gzipSync(JSON.stringify({ events: [], padding: 'x'.repeat(2 * 1024 * 1024) }));
  let mode = 'oversize';
  const server = createServer((_req, res) => {
    if (mode === 'oversize') { res.writeHead(200, { 'Content-Encoding': 'gzip' }); res.end(compressed); }
    else { res.writeHead(200, { 'Content-Length': '1000' }); res.end('{"events":['); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  for (mode of ['oversize', 'truncated']) {
    const transport = fixture((source, _attempt, options) => source === 'eonet'
      ? fetch(`http://127.0.0.1:${server.address().port}`, options) : undefined);
    const result = await run(transport);
    assert.equal(result._eonetFailed, true);
    assert.equal(transport.calls.get('eonet'), mode === 'oversize' ? 1 : 2);
    assert.equal(result._sourceSnapshots.eonet, null);
  }
});

test('EONET success and malformed JSON release header and idle timers', async t => {
  const active = new Set();
  const timer = globalThis.setTimeout;
  const clear = globalThis.clearTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    const handle = timer(callback, delay, ...args);
    if (delay === 5000 || delay === 15000) active.add(handle);
    return handle;
  });
  t.mock.method(globalThis, 'clearTimeout', handle => { active.delete(handle); clear(handle); });
  for (const body of [JSON.stringify({ events: [event] }), '{"events":']) {
    await run(fixture(source => source === 'eonet' ? new Response(body) : undefined));
    assert.equal(active.size, 0);
  }
});

function dualFamilyFailure(wrapped = false) {
  const aggregate = Object.assign(new AggregateError([
    Object.assign(new Error(), { code: 'ETIMEDOUT', syscall: 'connect', address: '127.0.0.1' }),
    Object.assign(new Error(), { code: 'ENETUNREACH', syscall: 'connect', address: '::1' }),
  ]), { code: 'ETIMEDOUT' });
  const cause = wrapped
    ? Object.assign(new Error('connect timeout', { cause: aggregate }), { code: 'UND_ERR_CONNECT_TIMEOUT' })
    : aggregate;
  return new TypeError('fetch failed', { cause });
}

for (const wrapped of [false, true]) {
test(`EONET retries ${wrapped ? 'wrapped' : 'direct'} dual-family connect failure over IPv4 and destroys its dispatcher`, async t => {
  const server = createServer((_req, res) => { res.end(JSON.stringify({ events: [event] })); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const lookup = dns.lookup;
  const families = [];
  t.mock.method(dns, 'lookup', (host, options, callback) => {
    if (host !== 'eonet.fixture.invalid') return lookup(host, options, callback);
    families.push(options.family);
    process.nextTick(callback, null, '127.0.0.1', 4);
  });
  let dispatcher;
  const transport = fixture(async (source, attempt, options) => {
    if (source !== 'eonet') { assert.equal(options.dispatcher, undefined); return; }
    if (attempt === 1) { assert.equal(options.dispatcher, undefined); throw dualFamilyFailure(wrapped); }
    dispatcher = options.dispatcher;
    return fetch(`http://eonet.fixture.invalid:${server.address().port}`, options);
  });
  const result = await run(transport);
  assert.deepEqual(families, [4]);
  await assert.rejects(
    fetch(`http://eonet.fixture.invalid:${server.address().port}`, { dispatcher }),
    error => error.cause?.code === 'UND_ERR_DESTROYED',
  );
  assert.equal(transport.calls.get('eonet'), 2);
  for (const [source, count] of transport.calls) if (source !== 'eonet') assert.equal(count, 1, source);
  assert.ok(result.events.some(item => item.id === event.id));
  assert.equal(result._sourceSnapshots.eonet.fetchedAt, NOW);
});
}

test('IPv4 fallback is limited to EONET and the exact connect failure signature', async () => {
  const wrongFamily = dualFamilyFailure();
  wrongFamily.cause.errors[1].address = '127.0.0.2';
  const wrongCode = dualFamilyFailure();
  wrongCode.cause.errors[1].code = 'ECONNREFUSED';
  const wrongWrapper = dualFamilyFailure(true);
  wrongWrapper.cause.code = 'UND_ERR_SOCKET';
  const wrappedWrongFamily = dualFamilyFailure(true);
  wrappedWrongFamily.cause.cause.errors[1].address = '127.0.0.2';
  for (const [source, failure] of [
    ['gdacs:TC', dualFamilyFailure()],
    ['gdacs:TC', dualFamilyFailure(true)],
    ['eonet', new DOMException('timeout', 'TimeoutError')],
    ['eonet', new TypeError('fetch failed', { cause: { code: 'ETIMEDOUT' } })],
    ['eonet', new TypeError('fetch failed', { cause: new AggregateError([]) })],
    ['eonet', wrongFamily],
    ['eonet', wrongCode],
    ['eonet', wrongWrapper],
    ['eonet', wrappedWrongFamily],
    ['eonet', new TypeError('fetch failed', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } })],
  ]) {
    const transport = fixture((current, _attempt, options) => {
      assert.equal(options.dispatcher, undefined);
      if (current === source) throw failure;
    });
    await run(transport);
    assert.equal(transport.calls.get(source), 2);
  }
});

for (const wrapped of [false, true]) {
test(`failed IPv4 retry for ${wrapped ? 'wrapped' : 'direct'} error destroys its dispatcher and preserves the previous success and expiry`, async () => {
  const initial = await run(fixture());
  let dispatcher;
  const transport = fixture((source, attempt, options) => {
    if (source !== 'eonet') return;
    if (attempt === 1) throw dualFamilyFailure(wrapped);
    dispatcher = options.dispatcher;
    throw new DOMException('timeout', 'TimeoutError');
  });
  const now = NOW + 3_600_000;
  const result = await fetchNaturalEvents({
    now, previousSources: initial._sourceSnapshots, fetchFn: transport.fetchFn,
    fetchHkoWarningsFn: async () => ({ warnings: [], dataAvailable: true, sourceDecision: { status: 'used' } }),
  });
  await assert.rejects(
    fetch('http://eonet.fixture.invalid', { dispatcher }),
    error => error.cause?.code === 'UND_ERR_DESTROYED',
  );
  assert.equal(transport.calls.get('eonet'), 2);
  for (const [source, count] of transport.calls) if (source !== 'eonet') assert.equal(count, 1, source);
  const health = naturalEventsAfterPublish(result).freshnessMetaPatch.sourceHealth.eonet;
  assert.equal(health.status, 'retained');
  assert.equal(health.lastSuccessAt, NOW);
  assert.equal(health.lastAttemptAt, now);
  assert.equal(health.retainedUntil, NOW + 18 * 3_600_000);
});
}

test('a body-stage failure does not select the EONET connect fallback', async () => {
  const transport = fixture((source, _attempt, options) => {
    assert.equal(options.dispatcher, undefined);
    if (source === 'eonet') return { ok: true, json: async () => { throw dualFamilyFailure(); } };
  });
  await run(transport);
  assert.equal(transport.calls.get('eonet'), 2);
});

test('transient EONET request and GDACS body failure recover without replaying companions', async () => {
  const transport = fixture((source, attempt) => {
    if (attempt !== 1) return;
    if (source === 'eonet') throw new TypeError('fetch failed', { cause: Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }) });
    if (source === 'gdacs:TC') return { ok: true, json: async () => { throw new TypeError('terminated', { cause: { code: 'UND_ERR_SOCKET' } }); } };
  });
  const result = await run(transport);
  assert.deepEqual(naturalEventsAfterPublish(result).freshnessMetaPatch.failedSources, []);
  assert.equal(transport.calls.get('eonet'), 2);
  assert.equal(transport.calls.get('gdacs:TC'), 2);
  for (const [source, count] of transport.calls) {
    if (!['eonet', 'gdacs:TC'].includes(source)) assert.equal(count, 1, source);
  }
  assert.deepEqual(result.events.map(item => item.id), ['gdacs-FL-1', 'eonet-recovered']);
  assert.equal(result._sourceSnapshots.eonet.fetchedAt, NOW);
});

test('retryable HTTP errors recover and cancel unread error bodies', async () => {
  for (const status of [408, 429, 500, 502, 503, 504]) {
    let cancelled = 0;
    const transport = fixture((source, attempt) => source === 'eonet' && attempt === 1 ? {
      ok: false, status, headers: new Headers(), body: { cancel: async () => { cancelled++; } },
    } : undefined);
    const result = await run(transport);
    assert.equal(transport.calls.get('eonet'), 2, String(status));
    assert.equal(cancelled, 1);
    assert.ok(result.events.some(item => item.id === event.id));
  }
});

test('GDACS HTTP 404 retries once inside the remaining 110 s budget while EONET 404 stays non-retryable', async t => {
  let clock = 0;
  const durations = [];
  const originalTimeout = AbortSignal.timeout;
  t.mock.method(performance, 'now', () => clock);
  t.mock.method(AbortSignal, 'timeout', ms => {
    durations.push(ms);
    return originalTimeout(ms);
  });
  let cancelled = 0;
  const transport = fixture((source, attempt) => {
    if (source === 'gdacs:FL' && attempt === 1) {
      clock = 57_000;
      return { ok: false, status: 404, headers: new Headers(), body: { cancel: async () => { cancelled++; } } };
    }
  });
  const result = await run(transport);
  assert.equal(transport.calls.get('gdacs:FL'), 2);
  assert.equal(cancelled, 1);
  assert.equal(durations.at(-1), 53_000);
  assert.deepEqual(naturalEventsAfterPublish(result).freshnessMetaPatch.failedSources ?? [], []);
  assert.ok(result.events.some(item => item.id === 'gdacs-FL-1'));

  // A late GDACS 404 with <=500 ms left in the 110 s budget must not retry past the deadline.
  clock = 0;
  const exhausted = fixture(source => {
    if (source === 'gdacs:FL') {
      clock = 109_600;
      return new Response('', { status: 404 });
    }
  });
  const late = await run(exhausted);
  assert.equal(exhausted.calls.get('gdacs:FL'), 1);
  assert.deepEqual(naturalEventsAfterPublish(late).freshnessMetaPatch.failedSources, ['gdacs:FL']);
});

// On the Railway ticks where GDACS MAP answered 404, SEARCH answered 400 with a
// short JSON body (10 VO failures, 2026-12-07..14, #12547). The query is fixed
// and valid, so a SEARCH 400 is the same backend failure and gets one retry.
// A MAP 400 is the documented "Eventtype is required" contract error and stays final.
test('GDACS SEARCH HTTP 400 retries once; a GDACS MAP 400 does not', async () => {
  const transport = fixture((source, attempt) => {
    if ((source === 'gdacs:VO' || source === 'gdacs:FL') && attempt === 1) return new Response('{"message":"error"}', { status: 400 });
  });
  const result = await run(transport);
  assert.equal(transport.calls.get('gdacs:VO'), 2);
  assert.equal(transport.calls.get('gdacs:FL'), 1);
  assert.deepEqual(naturalEventsAfterPublish(result).freshnessMetaPatch.failedSources, ['gdacs:FL']);
});

test('permanent HTTP errors, invalid JSON and malformed source data are not retried', async () => {
  for (const response of [
    () => new Response('', { status: 400 }),
    () => new Response('', { status: 403 }),
    () => new Response('', { status: 404 }),
    () => new Response('broken json'),
    () => Response.json({ events: null }),
    () => Response.json({ events: [{ ...event, geometry: [] }] }),
  ]) {
    const transport = fixture(source => source === 'eonet' ? response() : undefined);
    const result = await run(transport);
    assert.equal(transport.calls.get('eonet'), 1);
    assert.deepEqual(naturalEventsAfterPublish(result).freshnessMetaPatch.failedSources, ['eonet']);
  }
});

test('Retry-After outside the source budget fails immediately without undercutting it', async () => {
  const transport = fixture(source => source === 'eonet'
    ? new Response('', { status: 429, headers: { 'Retry-After': '60' } }) : undefined);
  const result = await run(transport);
  assert.equal(transport.calls.get('eonet'), 1);
  assert.deepEqual(naturalEventsAfterPublish(result).freshnessMetaPatch.failedSources, ['eonet']);
});

test('exhaustion preserves last success and fixed expiry while companions succeed', async () => {
  const initial = await run(fixture());
  const transport = fixture(source => {
    if (source === 'eonet') throw new DOMException('aborted', 'TimeoutError');
  });
  const now = NOW + 3_600_000;
  const result = await fetchNaturalEvents({
    now, previousSources: initial._sourceSnapshots, fetchFn: transport.fetchFn,
    fetchHkoWarningsFn: async () => ({ warnings: [], dataAvailable: true, sourceDecision: { status: 'used' } }),
  });
  assert.equal(transport.calls.get('eonet'), 2);
  assert.equal(transport.calls.get('gdacs:FL'), 1);
  const source = naturalEventsAfterPublish(result).freshnessMetaPatch.sourceHealth.eonet;
  assert.equal(source.status, 'retained');
  assert.equal(source.lastSuccessAt, NOW);
  assert.equal(source.lastAttemptAt, now);
  assert.equal(result._sourceSnapshots.eonet.retainedUntil, NOW + 18 * 3_600_000);
});

test('safe diagnostics retain source, stage and code without raw error content', async t => {
  const logs = [];
  t.mock.method(console, 'warn', (...args) => logs.push(args.join(' ')));
  t.mock.method(console, 'log', (...args) => logs.push(args.join(' ')));
  const transport = fixture(source => {
    if (source === 'eonet') throw new TypeError('https://user:secret@example.test?token=secret', {
      cause: Object.assign(new Error('credential secret'), { code: 'ECONNRESET' }),
    });
  });
  await run(transport);
  assert.match(logs.join('\n'), /eonet request ECONNRESET attempt=2 elapsedMs=\d+/);
  assert.doesNotMatch(logs.join('\n'), /secret|example\.test/);
});

test('elapsed request time reduces the next timeout within the shared deadline', async t => {
  const durations = [];
  const originalTimeout = AbortSignal.timeout;
  let clock = 0;
  t.mock.method(performance, 'now', () => clock);
  t.mock.method(AbortSignal, 'timeout', ms => {
    durations.push(ms);
    return originalTimeout(ms);
  });
  const transport = fixture((source, attempt) => {
    if (source !== 'eonet') return;
    if (attempt === 1) {
      clock = 20_000;
      return new Response('', { status: 503 });
    }
  });
  const result = await run(transport);
  assert.equal(transport.calls.get('eonet'), 2);
  assert.equal(durations.at(-1), 10_500);
  assert.ok(result.events.some(item => item.id === event.id));
});

test('native fetch covers header and body stalls and exhausts within the source deadline', { timeout: 10_000 }, async t => {
  compressTime(t, 20);
  let eonetRequests = 0;
  let tcRequests = 0;
  const server = createServer((req, res) => {
    if (req.url === '/eonet') {
      if (++eonetRequests === 1) return;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ events: [event] }));
    } else {
      tcRequests++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"features":');
    }
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const transport = fixture((source, _attempt, options) => {
    if (source === 'eonet' || source === 'gdacs:TC') {
      return fetch(`${origin}/${source === 'eonet' ? 'eonet' : 'tc'}`, options);
    }
  });
  const started = performance.now();
  const result = await run(transport);
  const elapsed = performance.now() - started;
  assert.equal(eonetRequests, 2);
  assert.equal(tcRequests, 2);
  assert.equal(transport.calls.get('gdacs:FL'), 1);
  assert.ok(result.events.some(item => item.id === event.id));
  assert.deepEqual(naturalEventsAfterPublish(result).freshnessMetaPatch.failedSources, ['gdacs:TC']);
  // The stalled first attempt spends its 100 s; the retry gets only what is
  // left of the 110 s budget, so the type stays bounded.
  assert.ok(elapsed >= 99_000 && elapsed < 115_000, `elapsed ${elapsed}ms`);
});

// GDACS's DR (2.9 MB) and TC (0.8 MB) feeds routinely take 17-32 s end to
// end, with the first byte alone at 6-11 s. A 15 s cap failed them on healthy
// days and published naturalEvents as SEED_ERROR (GDACS_TYPE_COVERAGE_INCOMPLETE).
test('a slow but healthy GDACS feed completes inside its own per-attempt limit', { timeout: 10_000 }, async t => {
  compressTime(t);
  let drRequests = 0;
  const drought = {
    type: 'Feature', geometry: { type: 'Point', coordinates: [12, 8] },
    properties: { eventtype: 'DR', eventid: 7, alertlevel: 'Orange', name: 'Drought', fromdate: new Date(NOW).toISOString() },
  };
  const server = createServer((req, res) => {
    drRequests++;
    setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"type":"FeatureCollection",');
      setTimeout(() => res.end(`"features":${JSON.stringify([drought])}}`), 18_000);
    }, 11_000);
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const transport = fixture((source, _attempt, options) => {
    if (source === 'gdacs:DR') return fetch(`${origin}/dr`, options);
  });
  const result = await run(transport);
  assert.equal(drRequests, 1);
  assert.deepEqual(naturalEventsAfterPublish(result).freshnessMetaPatch.failedSources ?? [], []);
});

test('Retry-After is honored and an elapsed deadline prevents a late retry', async t => {
  const originalDelay = process.env.WM_SEED_RETRY_DELAY_MS;
  delete process.env.WM_SEED_RETRY_DELAY_MS;
  t.after(() => {
    if (originalDelay === undefined) delete process.env.WM_SEED_RETRY_DELAY_MS;
    else process.env.WM_SEED_RETRY_DELAY_MS = originalDelay;
  });
  let clock = 0;
  const waits = [];
  const realTimer = globalThis.setTimeout;
  t.mock.method(performance, 'now', () => clock);
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
    if (delay !== 2000) return realTimer(callback, delay);
    waits.push(delay);
    clock = 31_000;
    queueMicrotask(callback);
  });
  const transport = fixture(source => source === 'eonet'
    ? new Response('', { status: 429, headers: { 'Retry-After': '2' } }) : undefined);
  const result = await run(transport);
  assert.deepEqual(waits, [2000]);
  assert.equal(transport.calls.get('eonet'), 1);
  assert.deepEqual(naturalEventsAfterPublish(result).freshnessMetaPatch.failedSources, ['eonet']);
});

test('an errored response body cannot turn a permanent HTTP status into a retry', async () => {
  const transport = fixture(source => source === 'eonet' ? {
    ok: false, status: 404, headers: new Headers(),
    body: { cancel: async () => { throw new TypeError('stream already errored'); } },
  } : undefined);
  const result = await run(transport);
  assert.equal(transport.calls.get('eonet'), 1);
  assert.deepEqual(naturalEventsAfterPublish(result).freshnessMetaPatch.failedSources, ['eonet']);
});

test('connection diagnostics preserve aggregate members and families without addresses', async t => {
  const logs = [];
  t.mock.method(console, 'warn', (...args) => logs.push(args.join(' ')));
  t.mock.method(console, 'log', (...args) => logs.push(args.join(' ')));
  const aggregate = new AggregateError([
    Object.assign(new Error('private IPv4 details'), { code: 'ETIMEDOUT', syscall: 'connect', address: '127.0.0.1' }),
    Object.assign(new Error('private IPv6 details'), { code: 'ENETUNREACH', syscall: 'connect', address: '::1' }),
  ]);
  aggregate.code = 'ETIMEDOUT';
  const transport = fixture(source => {
    if (source === 'eonet') throw new TypeError('fetch failed with secret URL', { cause: aggregate });
  });
  const result = await run(transport);
  const output = logs.join('\n');
  assert.match(output, /"code":"ETIMEDOUT","syscall":"connect","family":4/);
  assert.match(output, /"code":"ENETUNREACH","syscall":"connect","family":6/);
  assert.match(output, /attemptElapsedMs=\d+/);
  assert.match(output, /"node":"\d+\.\d+\.\d+"/);
  assert.doesNotMatch(output, /127\.0\.0\.1|::1|private|secret URL/);
  assert.deepEqual(naturalEventsAfterPublish(result).freshnessMetaPatch.failedSources, ['eonet']);
  assert.equal(transport.calls.get('eonet'), 2);
  for (const [source, count] of transport.calls) if (source !== 'eonet') assert.equal(count, 1, source);
});

test('connection diagnostics bound cyclic and wide errors and omit unknown sensitive fields', async t => {
  const logs = [];
  t.mock.method(console, 'warn', (...args) => logs.push(args.join(' ')));
  t.mock.method(console, 'log', (...args) => logs.push(args.join(' ')));
  const error = new TypeError('secret message');
  error.cause = error;
  error.errors = Array.from({ length: 30 }, () => ({
    name: 'secret name', code: 'secret code', syscall: 'secret syscall',
    address: 'secret hostname', stack: 'secret stack',
  }));
  const transport = fixture(source => { if (source === 'eonet') throw error; });
  await run(transport);
  const line = logs.find(item => item.includes(' details='));
  const details = JSON.parse(line.split(' details=')[1]);
  assert.equal(details.errors.length, 8);
  assert.equal(details.truncated, true);
  assert.doesNotMatch(logs.join('\n'), /secret/);
  assert.ok(line.length < 2000, `diagnostic length ${line.length}`);
  assert.equal(transport.calls.get('eonet'), 2);
});

test('throwing diagnostic getters preserve bounded failures and the retry limit', async t => {
  const logs = [];
  t.mock.method(console, 'warn', (...args) => logs.push(args.join(' ')));
  t.mock.method(console, 'log', (...args) => logs.push(args.join(' ')));
  const error = new TypeError('private fetch details');
  Object.defineProperty(error, 'errors', { get() { throw new Error('secret getter failure'); } });
  const transport = fixture(source => { if (source === 'eonet') throw error; });
  const result = await run(transport);
  const output = logs.join('\n');
  assert.match(output, /eonet request FETCH_FAILED attempt=2 elapsedMs=\d+ attemptElapsedMs=\d+/);
  assert.match(output, /details=\{"unavailable":true\}/);
  assert.doesNotMatch(output, /secret|private/);
  assert.equal(transport.calls.get('eonet'), 2);
  for (const [source, count] of transport.calls) if (source !== 'eonet') assert.equal(count, 1, source);
  assert.deepEqual(naturalEventsAfterPublish(result).freshnessMetaPatch.failedSources, ['eonet']);
});

test('failure timing separates each request duration from total elapsed time', async t => {
  useRealRetryDelay(t);
  t.mock.method(Math, 'random', () => 0);
  let clock = 0;
  const logs = [];
  t.mock.method(performance, 'now', () => clock);
  t.mock.method(console, 'warn', (...args) => logs.push(args.join(' ')));
  t.mock.method(console, 'log', (...args) => logs.push(args.join(' ')));
  const realTimer = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
    if (delay !== 500) return realTimer(callback, delay);
    clock += 500;
    queueMicrotask(callback);
  });
  const transport = fixture(source => {
    if (source !== 'eonet') return;
    clock += 250;
    throw new TypeError('fetch failed', { cause: { code: 'ETIMEDOUT' } });
  });
  await run(transport);
  assert.match(logs.join('\n'), /attempt=1 elapsedMs=250 attemptElapsedMs=250/);
  assert.match(logs.join('\n'), /attempt=2 elapsedMs=1000 attemptElapsedMs=250/);
});

test('failure phase timings distinguish late headers from a stalled body and reset on retry', async t => {
  useRealRetryDelay(t);
  t.mock.method(Math, 'random', () => 0);
  let clock = 0;
  const logs = [];
  t.mock.method(performance, 'now', () => clock);
  t.mock.method(console, 'warn', (...args) => logs.push(args.join(' ')));
  t.mock.method(console, 'log', (...args) => logs.push(args.join(' ')));
  const realTimer = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
    if (delay !== 500) return realTimer(callback, delay);
    clock += 500; queueMicrotask(callback);
  });
  const initial = await run(fixture());
  const transport = fixture((source, attempt) => {
    if (source !== 'eonet') return;
    clock += attempt === 1 ? 14000 : 100;
    return { ok: true, json: async () => {
      clock += attempt === 1 ? 1000 : 14900;
      throw new DOMException('private body content', 'TimeoutError');
    } };
  });
  const result = await fetchNaturalEvents({
    now: NOW + 1000, previousSources: initial._sourceSnapshots, fetchFn: transport.fetchFn,
    fetchHkoWarningsFn: async () => ({ warnings: [], dataAvailable: true, sourceDecision: { status: 'used' } }),
  });
  const output = logs.join('\n');
  assert.match(output, /attempt=1 elapsedMs=15000 attemptElapsedMs=15000 headersElapsedMs=14000 bodyElapsedMs=1000/);
  assert.match(output, /attempt=2 elapsedMs=30500 attemptElapsedMs=15000 headersElapsedMs=100 bodyElapsedMs=14900/);
  assert.doesNotMatch(output, /private body content/);
  assert.equal(transport.calls.get('eonet'), 2);
  for (const [source, count] of transport.calls) if (source !== 'eonet') assert.equal(count, 1, source);
  assert.equal(result._sourceSnapshots.eonet.fetchedAt, NOW);
  assert.equal(result._sourceSnapshots.eonet.retainedUntil, initial._sourceSnapshots.eonet.retainedUntil);
});

test('request failures omit unobserved phase timings and successful responses add no diagnostics', async t => {
  const logs = [];
  t.mock.method(console, 'warn', (...args) => logs.push(args.join(' ')));
  t.mock.method(console, 'log', (...args) => logs.push(args.join(' ')));
  const transport = fixture((source, attempt) => {
    if (source === 'eonet' && attempt === 1) throw new TypeError('fetch failed');
  });
  const result = await run(transport);
  assert.ok(result.events.some(item => item.id === event.id));
  assert.equal(result._sourceSnapshots.eonet.fetchedAt, NOW);
  assert.doesNotMatch(logs.join('\n'), /headersElapsedMs|bodyElapsedMs|attempt=2/);
});

test('failed native attempts log isolated wire progress without logging response content', async t => {
  const logs = [];
  t.mock.method(console, 'warn', (...args) => logs.push(args.join(' ')));
  t.mock.method(console, 'log', (...args) => logs.push(args.join(' ')));
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', () => timeout(100));
  const body = '{"private":"secret';
  const server = createServer((_req, res) => { res.writeHead(200); res.write(body); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const transport = fixture((source, _attempt, options) => source === 'eonet'
    ? fetch(`http://127.0.0.1:${server.address().port}/private?token=secret`, options) : undefined);
  const result = await run(transport);
  const progress = logs.flatMap(line => [...line.matchAll(/ progress=(\{[^}]+\})/g)].map(match => JSON.parse(match[1])));
  assert.equal(progress.length, 2);
  for (const item of progress) {
    assert.equal(item.observed, true);
    assert.equal(item.requestCount, 1);
    assert.equal(item.requestSendObserved, true);
    assert.equal(item.responseHeadersObserved, true);
    assert.equal(item.wireBodyBytes, Buffer.byteLength(body));
    assert.equal(item.wireBodyComplete, false);
    assert.ok(item.firstBodyByteMs >= 0);
    assert.ok(item.lastBodyByteMs >= item.firstBodyByteMs);
  }
  assert.doesNotMatch(logs.join('\n'), /private|secret|127\.0\.0\.1/);
  assert.equal(transport.calls.get('eonet'), 2);
  for (const [source, count] of transport.calls) if (source !== 'eonet') assert.equal(count, 1, source);
  assert.deepEqual(naturalEventsAfterPublish(result).freshnessMetaPatch.failedSources, ['eonet']);
});
