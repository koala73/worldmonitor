import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import { DigestLifecycle, traceDigestGateway, __testing__ as lifecycleTesting } from '../server/worldmonitor/news/v1/digest-lifecycle';
import { getUsageScope, runWithUsageScope } from '../server/_shared/usage';

const req = new Request('https://example.org/api/news/v1/list-feed-digest?lang=private');
function observe(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const logs: string[] = [];
  t.mock.method(console, 'info', (line: string) => logs.push(line));
  const tasks: Promise<unknown>[] = [];
  return {
    ctx: { waitUntil(p: Promise<unknown>) { tasks.push(p); } },
    tasks,
    events: () => logs.map(line => {
      assert.ok(line.startsWith('[digest-lifecycle] '));
      assert.doesNotMatch(line, /private/);
      return JSON.parse(line.slice(line.indexOf(' ') + 1));
    }),
  };
}

it('returns the same response before background work settles and tracks each original promise', async t => {
  const { ctx, tasks, events } = observe(t);
  const response = new Response('ok');
  const probe = Promise.withResolvers<void>();
  const refresh = Promise.withResolvers<void>();
  const gateway = traceDigestGateway(async (_, scope) => {
    assert.ok(scope instanceof DigestLifecycle);
    return runWithUsageScope({ ctx: scope, requestId: 'private', customerId: null, route: 'digest', tier: 0 }, async () => {
      const trace = getUsageScope()?.ctx;
      assert.ok(trace instanceof DigestLifecycle);
      trace.mark('feeds');
      trace.mark('adoption');
      trace.waitUntil(probe.promise, 'probe');
      trace.waitUntil(refresh.promise, 'refresh');
      trace.waitUntil(Promise.resolve(), 'retention');
      return response;
    });
  });
  assert.equal(await gateway(req, ctx), response);
  assert.equal(tasks[0], probe.promise);
  assert.equal(tasks[1], refresh.promise);
  assert.equal(tasks.length, 3);
  assert.equal(events()[0].status, 200);
  assert.equal(events()[0].execution_region, process.env.VERCEL_REGION ?? 'unknown');
  assert.deepEqual(Object.keys(events()[0].stage_start_ms), ['feeds', 'adoption']);
  probe.reject(new Error('private'));
  await assert.rejects(tasks[0]!, /private/);
  t.mock.timers.tick(30_000);
  assert.deepEqual(events()[1].pending, { probe: 0, refresh: 1, retention: 0, other: 0 });
  refresh.resolve();
  await refresh.promise;
  assert.deepEqual(events().map(e => e.event), ['gateway', 'slow', 'drained']);
});

it('snapshots a stuck dispatch independently of concurrent fast hits and propagates errors', async t => {
  const { ctx, events } = observe(t);
  const pending = Promise.withResolvers<Response>();
  const slow = traceDigestGateway(async (_, trace) => {
    assert.ok(trace instanceof DigestLifecycle);
    trace.mark('feeds');
    return pending.promise;
  })(req, ctx);
  await traceDigestGateway(async (_, trace) => {
    trace?.waitUntil(Promise.resolve());
    return new Response();
  })(req, ctx);
  t.mock.timers.tick(30_000);
  assert.equal(events().length, 1);
  assert.equal(events()[0].event, 'slow');
  assert.equal(events()[0].status, undefined);
  pending.reject(new Error('private'));
  await assert.rejects(slow, /private/);
  assert.equal(events()[1].status, 0);
});

it('leaves other routes and absent contexts alone and clears the timer on a failed response', async t => {
  const { ctx, events } = observe(t);
  const gateway = traceDigestGateway(async (request, context) => {
    if (request !== req) assert.equal(context, ctx);
    return new Response(null, { status: 503 });
  });
  await gateway(new Request('https://example.org/api/news/v1/other'), ctx);
  await gateway(req);
  assert.equal(events().length, 0);
  await gateway(req, ctx);
  t.mock.timers.tick(60_000);
  assert.deepEqual(events().map(e => e.status), [503]);
});

it('keeps the original slow deadline for work registered after finish or drain', async t => {
  const { ctx, events } = observe(t);
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const trace = new DigestLifecycle(ctx);
  trace.finish(200);
  const early = Promise.withResolvers<void>();
  trace.waitUntil(early.promise, 'probe');
  early.resolve();
  await early.promise;
  now = 12_000;
  t.mock.timers.tick(now);
  const late = Promise.withResolvers<void>();
  trace.waitUntil(late.promise, 'refresh');
  t.mock.timers.tick(17_999);
  assert.equal(events().length, 0);
  now = 30_000;
  t.mock.timers.tick(1);
  assert.equal(events().length, 1);
  assert.equal(events()[0].event, 'slow');
  assert.equal(events()[0].pending.refresh, 1);
  late.resolve();
  await late.promise;
  const extra = Promise.withResolvers<void>();
  trace.waitUntil(extra.promise);
  t.mock.timers.tick(30_000);
  assert.equal(events().filter(e => e.event === 'slow').length, 1);
  extra.resolve();
  await extra.promise;
});

it('reports pending stage ages, completed maxima and outcomes without holding the response', async t => {
  const { ctx, events, tasks } = observe(t);
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const trace = new DigestLifecycle(ctx);
  trace.mark('feeds');
  const first = trace.beginRefresh();
  const second = trace.beginRefresh();
  const expired = trace.beginRefresh();
  const pending = Promise.withResolvers<void>();
  trace.waitUntil(pending.promise, 'refresh');
  t.mock.method(performance, 'now', () => 0);
  now = 10;
  first.mark('lock');
  now = 25;
  trace.mark('identity');
  second.mark('lock');
  trace.finish(200);
  assert.equal(events()[0].elapsed_ms, 25);
  assert.equal(events()[0].stage_start_ms.identity, 25);
  assert.deepEqual(events()[0].refresh.pending, {
    queue: { count: 1, oldest_ms: 25 }, lock: { count: 2, oldest_ms: 15 },
  });
  now = 30_000;
  second.settle('locked');
  t.mock.timers.tick(now);
  assert.equal(events()[1].refresh.pending.lock.oldest_ms, 29_990);
  now = 60_000;
  expired.settle(undefined);
  now = 240_000;
  t.mock.timers.tick(210_000);
  assert.deepEqual(events()[2].refresh.pending, { lock: { count: 1, oldest_ms: 239_990 } });
  first.settle('failed');
  pending.resolve();
  await Promise.all(tasks);
  assert.deepEqual(events().map(e => e.event), ['gateway', 'slow', 'stalled', 'drained']);
  assert.ok(trace.lifecycleId);
  assert.ok(events().every(event => event.lifecycle_id === trace.lifecycleId));
  assert.deepEqual(events()[3].refresh, {
    pending: {}, max_ms: { queue: 60_000, lock: 239_990 }, outcomes: { locked: 1, expired: 1, failed: 1 },
  });
});

it('rearms the stall snapshot after a drain without resetting the request deadline', async t => {
  const { ctx, events } = observe(t);
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const trace = new DigestLifecycle(ctx);
  const first = trace.beginRefresh();
  const task = Promise.withResolvers<void>();
  trace.waitUntil(task.promise, 'refresh');
  trace.finish(200);
  now = 30_000;
  t.mock.timers.tick(now);
  first.settle('updated');
  task.resolve();
  await task.promise;
  now = 40_000;
  t.mock.timers.tick(10_000);
  const late = trace.beginRefresh();
  late.mark('write');
  const write = Promise.withResolvers<void>();
  trace.waitUntil(write.promise, 'refresh');
  now = 240_000;
  t.mock.timers.tick(200_000);
  assert.deepEqual(events().map(e => e.event), ['slow', 'drained', 'stalled']);
  assert.deepEqual(events()[2].refresh.pending, { write: { count: 1, oldest_ms: 200_000 } });
  late.settle('updated');
  write.resolve();
  await write.promise;
  t.mock.timers.tick(240_000);
  assert.deepEqual(events().map(e => e.event), ['slow', 'drained', 'stalled', 'drained']);
});

it('separates overlapping dispatches even with identical request headers and reverse completion', async t => {
  const { ctx, events } = observe(t);
  const request = new Request(req, { headers: { 'x-request-id': 'private', 'x-vercel-id': 'private' } });
  const work = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let next = 0;
  const gateway = traceDigestGateway(async (_, trace) => {
    assert.ok(trace instanceof DigestLifecycle);
    trace.mark('feeds');
    trace.waitUntil(work[next++]!.promise);
    return new Response();
  });
  await gateway(request, ctx);
  await gateway(request, ctx);
  work[1]!.resolve();
  await work[1]!.promise;
  work[0]!.resolve();
  await work[0]!.promise;
  const logs = events();
  assert.deepEqual(logs.map(e => e.event), ['gateway', 'gateway', 'drained', 'drained']);
  const [first, second] = logs.map(e => e.lifecycle_id);
  assert.ok(first && second);
  assert.notEqual(first, second);
  assert.deepEqual(logs.map(e => e.lifecycle_id), [first, second, second, first]);
});

// Worker vitals (#12439): requests that time out share a worker whose memory
// doubles, which no request-scoped line could show.
function workerVitals(t: TestContext, rss: { mb: number }) {
  const { worker, stopSampling, RSS_ALERT_MB } = lifecycleTesting;
  const readMemory = worker.readMemory;
  worker.readMemory = () => ({ rss: rss.mb, heap: 1, external: 2, buffers: 3 });
  worker.nextAlertMb = RSS_ALERT_MB;
  worker.maxLagMs = 0;
  worker.lastMemoryCheckAt = 0;
  const alerts: Array<Record<string, any>> = [];
  t.mock.method(console, 'warn', (line: string) => {
    if (line.startsWith('[digest-lifecycle] ')) alerts.push(JSON.parse(line.slice(line.indexOf(' ') + 1)));
  });
  t.after(() => {
    worker.readMemory = readMemory;
    worker.live.clear();
    worker.inflight.clear();
    stopSampling();
  });
  return alerts;
}

it('names the worker and its memory on every lifecycle line', async t => {
  const rss = { mb: 640 };
  workerVitals(t, rss);
  const { ctx, events } = observe(t);
  const run = () => traceDigestGateway(async (_, trace) => {
    assert.ok(trace instanceof DigestLifecycle);
    trace.mark('feeds');
    return new Response();
  })(req, ctx);
  await run();
  rss.mb = 700;
  await run();
  const [first, second] = events();
  assert.match(first.worker, /^[0-9a-f]{8}$/);
  assert.equal(second.worker, first.worker);
  assert.notEqual(second.lifecycle_id, first.lifecycle_id);
  assert.deepEqual(first.mem, { rss: 640, heap: 1, external: 2, buffers: 3 });
  assert.equal(second.mem.rss, 700);
  assert.equal(first.live, 0);
});

it('reports what a worker is doing each time its memory crosses an alert step', async t => {
  const rss = { mb: 800 };
  const alerts = workerVitals(t, rss);
  const { sampleWorker, RSS_ALERT_MB, RSS_ALERT_STEP_MB, SAMPLE_MS, worker } = lifecycleTesting;
  const { ctx } = observe(t);
  const background = Promise.withResolvers<void>();
  const building = Promise.withResolvers<Response>();
  await traceDigestGateway(async (_, trace) => {
    assert.ok(trace instanceof DigestLifecycle);
    trace.mark('feeds');
    trace.beginRefresh('queued.example');
    trace.beginRefresh('feeds.example').mark('direct_body');
    trace.waitUntil(background.promise, 'refresh');
    return new Response();
  })(req, ctx);
  const inBuild = traceDigestGateway(async (_, trace) => {
    trace?.waitUntil(Promise.resolve());
    (trace as DigestLifecycle).mark('feeds');
    (trace as DigestLifecycle).mark('identity');
    return building.promise;
  })(req, ctx);
  const other = Promise.withResolvers<Response>();
  const search = traceDigestGateway(async () => other.promise)(
    new Request('https://example.org/api/news/v1/search-headlines?q=private'), ctx);
  const odd = traceDigestGateway(async () => other.promise)(
    new Request('https://example.org/api/news/v1/Private%20Path'), ctx);

  const start = Date.now();
  sampleWorker(start);
  assert.equal(alerts.length, 0, 'a healthy worker stays silent');

  rss.mb = RSS_ALERT_MB + 20;
  sampleWorker(start + SAMPLE_MS + 4_000);
  assert.equal(alerts.length, 1);
  const alert = alerts[0]!;
  assert.equal(alert.event, 'memory');
  assert.equal(alert.mem.rss, RSS_ALERT_MB + 20);
  assert.equal(alert.lag_ms, 4_000);
  assert.deepEqual(alert.inflight, { 'list-feed-digest': 1, 'search-headlines': 1, other: 1 });
  assert.deepEqual(alert.digest_stages, { background: 1, identity: 1 });
  assert.deepEqual(alert.refresh, { queue: { count: 1 }, direct_body: { count: 1, hosts: ['feeds.example'] } });
  assert.doesNotMatch(JSON.stringify(alert), /private/i);

  sampleWorker(start + 2 * SAMPLE_MS + 4_000);
  assert.equal(alerts.length, 1, 'no repeat until the next step');
  rss.mb = RSS_ALERT_MB + 2 * RSS_ALERT_STEP_MB + 1;
  sampleWorker(start + 3 * SAMPLE_MS + 4_000);
  sampleWorker(start + 4 * SAMPLE_MS + 4_000);
  assert.equal(alerts.length, 2, 'one line for a jump over two steps');

  background.resolve();
  building.resolve(new Response());
  other.resolve(new Response());
  await Promise.all([inBuild, search, odd]);
  await background.promise;
  assert.equal(worker.live.size, 0);
  assert.equal(worker.inflight.size, 0);
  sampleWorker();
  assert.equal(worker.timer, undefined, 'an idle worker stops sampling');
});

it('keeps serving when the runtime has no memory reading', async t => {
  workerVitals(t, { mb: 0 });
  lifecycleTesting.worker.readMemory = () => undefined;
  const { ctx, events } = observe(t);
  const response = await traceDigestGateway(async (_, trace) => {
    (trace as DigestLifecycle).mark('feeds');
    return new Response('ok');
  })(req, ctx);
  assert.equal(await response.text(), 'ok');
  lifecycleTesting.sampleWorker();
  assert.equal(events()[0].mem, undefined);
});

it('checks memory at a stage change when the sampling timer cannot run', async t => {
  const rss = { mb: 800 };
  const alerts = workerVitals(t, rss);
  const { RSS_ALERT_MB, worker } = lifecycleTesting;
  const { ctx } = observe(t);
  const building = Promise.withResolvers<Response>();
  let trace!: DigestLifecycle;
  const pending = traceDigestGateway(async (_, scope) => {
    trace = scope as DigestLifecycle;
    trace.mark('feeds');
    return building.promise;
  })(req, ctx);
  await Promise.resolve();
  assert.equal(alerts.length, 0);

  // No sampler tick happens here: only the stage change can see the growth.
  rss.mb = RSS_ALERT_MB + 300;
  worker.lastMemoryCheckAt = 0;
  trace.mark('identity');
  assert.equal(alerts.length, 1);
  assert.deepEqual(alerts[0]!.digest_stages, { identity: 1 });

  // A burst of marks reads the process once per interval.
  let reads = 0;
  const read = worker.readMemory;
  worker.readMemory = () => { reads++; return read(); };
  const cursor = trace.beginRefresh('feeds.example');
  for (const stage of ['lock', 'direct_headers', 'direct_body', 'parse'] as const) cursor.mark(stage);
  assert.equal(reads, 0);

  building.resolve(new Response());
  await pending;
});
