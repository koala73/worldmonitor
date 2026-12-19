import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import { DigestLifecycle, resetWorkerForTests, traceDigestGateway } from '../server/worldmonitor/news/v1/digest-lifecycle';
import { getUsageScope, runWithUsageScope } from '../server/_shared/usage';

const req = new Request('https://example.org/api/news/v1/list-feed-digest?lang=private');
function observe(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  resetWorkerForTests();
  t.after(resetWorkerForTests);
  const logs: string[] = [];
  // Refresh lines have their own tests below.
  t.mock.method(console, 'info', (line: string) => { if (!line.startsWith('[digest-refresh] ')) logs.push(line); });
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

// Requests that time out come in groups from one worker that stops logging
// (#12439). The request's own line has to say which worker it ran on and what
// else that worker had in hand.
it('names the worker and the work it holds on every lifecycle line', async t => {
  const { ctx, events } = observe(t);
  const held = Promise.withResolvers<void>();
  const other = Promise.withResolvers<Response>();
  const search = traceDigestGateway(async () => other.promise)(
    new Request('https://example.org/api/news/v1/search-headlines?q=private'), ctx);
  const odd = traceDigestGateway(async () => other.promise)(
    new Request('https://example.org/api/news/v1/Private%20Path'), ctx);
  const run = (background?: Promise<void>) => traceDigestGateway(async (_, trace) => {
    assert.ok(trace instanceof DigestLifecycle);
    trace.mark('feeds');
    if (background) trace.waitUntil(background, 'refresh');
    return new Response();
  })(req, ctx);

  await run(held.promise);
  await run();
  const [first, second] = events();
  assert.match(first.worker, /^[0-9a-f]{8}$/);
  assert.equal(second.worker, first.worker, 'one worker keeps one id');
  assert.notEqual(second.lifecycle_id, first.lifecycle_id);
  assert.equal(first.live, 1, 'counts the reporting digest while its background work is pending');
  assert.equal(second.live, 2, 'counts the earlier digest that is still refreshing');
  assert.deepEqual(first.inflight, { 'search-headlines': 1, other: 1, 'list-feed-digest': 1 });

  held.resolve();
  await held.promise;
  other.resolve(new Response());
  await Promise.all([search, odd]);
  await run();
  const drained = events()[2];
  const last = events().at(-1);
  assert.equal(drained.event, 'drained');
  assert.equal(drained.live, 0, 'a drained digest is no longer held');
  assert.equal(last.live, 1);
  assert.deepEqual(last.inflight, { 'list-feed-digest': 1 });
});

it('releases its place on the worker when dispatch throws', async t => {
  const { ctx, events } = observe(t);
  await assert.rejects(traceDigestGateway(async () => { throw new Error('boom'); })(req, ctx));
  await assert.rejects(traceDigestGateway(async () => { throw new Error('boom'); })(
    new Request('https://example.org/api/news/v1/search-headlines'), ctx));
  await traceDigestGateway(async (_, trace) => {
    (trace as DigestLifecycle).mark('feeds');
    return new Response();
  })(req, ctx);
  const last = events().at(-1);
  assert.equal(last.live, 1);
  assert.deepEqual(last.inflight, { 'list-feed-digest': 1 });
});

it('counts a digest again when work is registered after it drained', async t => {
  const { ctx, events } = observe(t);
  let trace!: DigestLifecycle;
  await traceDigestGateway(async (_, scope) => {
    trace = scope as DigestLifecycle;
    trace.mark('feeds');
    return new Response();
  })(req, ctx);
  assert.equal(events().at(-1).live, 1);

  const late = Promise.withResolvers<void>();
  trace.waitUntil(late.promise, 'refresh');
  await traceDigestGateway(async (_, scope) => {
    (scope as DigestLifecycle).mark('feeds');
    return new Response();
  })(req, ctx);
  assert.equal(events().at(-1).live, 2, 'late work puts the first digest back on the worker');

  late.resolve();
  await late.promise;
  assert.equal(events().at(-1).event, 'drained');
  assert.equal(events().at(-1).live, 0);
});

// A worker that times out goes quiet seconds after it starts a refresh
// backlog (#12439). These lines say which feeds held data in those seconds.
function refreshLines(t: TestContext) {
  const { ctx } = observe(t);
  const lines: Array<Record<string, any>> = [];
  t.mock.method(console, 'info', (line: string) => {
    assert.doesNotMatch(line, /private/);
    if (line.startsWith('[digest-refresh] ')) lines.push(JSON.parse(line.slice(line.indexOf(' ') + 1)));
  });
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  return { ctx, lines, advance: (ms: number) => { now += ms; t.mock.timers.tick(ms); }, hold: (ms: number) => { now += ms; } };
}

it('logs once a second what the worker is refreshing, and stops when refreshes are only queued', async t => {
  const { ctx, lines, advance, hold } = refreshLines(t);
  const first = new DigestLifecycle(ctx);
  const second = new DigestLifecycle(ctx);
  const queued = first.beginRefresh('queued.example');
  const waiting = first.beginRefresh('headers.example');
  const body = first.beginRefresh('body.example');
  const parsing = second.beginRefresh('parse.example');
  advance(5_000);
  assert.equal(lines.length, 0, 'queued refreshes do no work');

  waiting.mark('direct_headers');
  body.mark('direct_body');
  parsing.mark('parse', 40_000);
  advance(1_000);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].event, 'tick');
  assert.match(lines[0].worker, /^[0-9a-f]{8}$/);
  assert.equal(lines[0].lag_ms, 0);
  assert.equal(lines[0].live, 2);
  assert.deepEqual(lines[0].stages, { queue: 1, direct_headers: 1, direct_body: 1, parse: 1 });
  assert.deepEqual(lines[0].holding, [['parse.example', 'parse', 40_000], ['body.example', 'direct_body', 0]]);
  assert.deepEqual(lines[0].parsed, { count: 0, chars: 0, ms: 0 });

  // The loop was held for 2.5 s past the next tick.
  hold(2_500);
  advance(1_000);
  assert.equal(lines[1].lag_ms, 2_500);
  assert.equal(lines[1].at - lines[0].at, 3_500, 'each line carries the worker clock');

  parsing.mark('write');
  body.mark('parse', 700);
  body.settle('failed');
  advance(1_000);
  // The first parse stage lasted 4.5 s, so leaving it also logged a slow parse.
  assert.deepEqual(lines.map(line => line.event), ['tick', 'tick', 'slow_parse', 'tick']);
  assert.equal(lines[2].ms, 4_500);
  assert.deepEqual(lines[3].holding, [['parse.example', 'write', 40_000]]);
  assert.deepEqual(lines[3].parsed, { count: 2, chars: 40_700, ms: 4_500, slowest: ['parse.example', 40_000, 4_500] });
  assert.equal(lines[3].settled, 1);

  parsing.settle('updated');
  advance(1_000);
  assert.deepEqual(lines[4].holding, []);
  assert.deepEqual(lines[4].stages, { queue: 1, direct_headers: 1 });
  assert.deepEqual(lines[4].parsed, { count: 0, chars: 0, ms: 0 });
  waiting.settle('failed');
  advance(10_000);
  assert.equal(lines.length, 6, 'one last line reports the settlement, then silence');
  assert.equal(lines[5].settled, 1);
  queued.settle(undefined);
  first.finish(200);
  second.finish(200);
});

it('logs a large body before parsing it and a slow parse after it', async t => {
  const { ctx, lines, hold } = refreshLines(t);
  const trace = new DigestLifecycle(ctx);
  const small = trace.beginRefresh('small.example');
  small.mark('parse', 249_999);
  hold(499);
  small.mark('write');
  assert.equal(lines.length, 0);

  const large = trace.beginRefresh('large.example');
  large.mark('parse', 250_000);
  assert.deepEqual(lines.map(({ event, host, chars }) => ({ event, host, chars })),
    [{ event: 'large', host: 'large.example', chars: 250_000 }]);
  hold(500);
  large.mark('write');
  assert.deepEqual(lines.slice(1).map(({ event, host, chars, ms }) => ({ event, host, chars, ms })),
    [{ event: 'slow_parse', host: 'large.example', chars: 250_000, ms: 500 }]);
  assert.ok(lines.every(line => /^[0-9a-f]{8}$/.test(line.worker)));
  small.settle('updated');
  large.settle('updated');
  trace.finish(200);
});

it('names the slowest parse even when every parse took under a millisecond', async t => {
  const { ctx, lines, advance } = refreshLines(t);
  const trace = new DigestLifecycle(ctx);
  const first = trace.beginRefresh('first.example');
  const second = trace.beginRefresh('second.example');
  first.mark('parse', 300);
  first.mark('write');
  second.mark('parse', 900);
  second.mark('write');
  advance(1_000);
  assert.deepEqual(lines[0].parsed, { count: 2, chars: 1_200, ms: 0, slowest: ['second.example', 900, 0] });
  first.settle('updated');
  second.settle('updated');
  trace.finish(200);
});

it('logs from a stage change when the heartbeat timer never fires, then keeps a fresh timer', async t => {
  const { ctx, lines, advance, hold } = refreshLines(t);
  const trace = new DigestLifecycle(ctx);
  const first = trace.beginRefresh('first.example');
  const second = trace.beginRefresh('second.example');
  first.mark('direct_headers');
  // The runtime dropped the timer: 2.5 s pass and it has not run.
  hold(2_500);
  first.mark('parse', 9_000);
  assert.deepEqual(lines.map(line => [line.event, line.via, line.lag_ms]), [['tick', 'stage', 1_500]]);
  assert.deepEqual(lines[0].holding, [['first.example', 'parse', 9_000]]);

  hold(40);
  first.mark('write');
  second.mark('direct_headers');
  assert.equal(lines.length, 1, 'a stage change inside the second does not log');
  advance(1_000);
  assert.deepEqual(lines.map(line => line.via), ['stage', undefined], 'the dropped timer does not log a second line');
  assert.deepEqual(lines[1].parsed, { count: 1, chars: 9_000, ms: 40, slowest: ['first.example', 9_000, 40] });

  // Dropped again, and only settlements follow.
  hold(2_000);
  first.settle('updated');
  assert.deepEqual([lines[2].via, lines[2].settled, lines[2].lag_ms], ['stage', 1, 1_000]);
  second.settle('failed');
  trace.finish(200);
});

it('waits out the rest of the second when the runtime fires the heartbeat timer early', async t => {
  const { ctx, lines, advance } = refreshLines(t);
  const trace = new DigestLifecycle(ctx);
  const refresh = trace.beginRefresh('feed.example');
  refresh.mark('direct_headers');
  // The timer fires although the worker's clock has not moved.
  t.mock.timers.tick(1_000);
  assert.equal(lines.length, 0);

  // No stage change follows: the refresh settles from the stage it was in.
  refresh.settle('failed');
  advance(1_000);
  assert.deepEqual(lines.map(line => line.event), ['tick']);
  assert.equal(lines[0].settled, 1);
  assert.equal(lines[0].lag_ms, 0);
  trace.finish(200);
});

it('logs from a stage change when the heartbeat timer keeps firing early', async t => {
  const { ctx, lines, advance, hold } = refreshLines(t);
  const trace = new DigestLifecycle(ctx);
  const refresh = trace.beginRefresh('feed.example');
  refresh.mark('direct_headers');
  for (let i = 0; i < 6; i++) t.mock.timers.tick(1_000);
  advance(5_000);
  assert.equal(lines.length, 0, 'the sixth early call leaves no timer');

  // Every later timer fires early too: only stage changes can write the line.
  refresh.mark('direct_body');
  assert.deepEqual(lines.map(line => [line.via, line.lag_ms]), [['stage', 4_000]]);
  assert.deepEqual(lines[0].holding, [['feed.example', 'direct_body', 0]]);
  for (let i = 0; i < 6; i++) t.mock.timers.tick(1_000);
  hold(1_900);
  refresh.mark('parse', 500);
  assert.equal(lines.length, 1, 'under two seconds since the last line');
  hold(100);
  refresh.settle('updated');
  assert.deepEqual([lines[1].via, lines[1].lag_ms, lines[1].settled, lines[1].parsed.count], ['stage', 1_000, 1, 1]);
  trace.finish(200);
});
