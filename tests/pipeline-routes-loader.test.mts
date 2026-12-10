import { strict as assert } from 'node:assert';
import { test, describe } from 'node:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  createPipelineRoutesLoader,
  isApproximateRoute,
  resolvePipelineRoutes,
  resolvePipelineSegmentColor,
  type PipelineRouteSet,
} from '../src/services/pipeline-routes.ts';

const file = (routes: Record<string, unknown>) => ({ default: { source: 's', release: 'r', routes } });

describe('createPipelineRoutesLoader', () => {
  test('loads once and serves later calls from the cache', async () => {
    let calls = 0;
    const loader = createPipelineRoutesLoader(async () => { calls++; return [file({ a: { accuracy: 'high', lines: [[[0, 0], [1, 1], [2, 0]]] } })]; });
    let notified = 0;
    loader.ensure(() => { notified++; });
    await loader.settled();
    loader.ensure(() => { notified++; });
    assert.equal(calls, 1);
    assert.equal(notified, 1, 'caller is told once, when routes first arrive');
    assert.ok(loader.getCached()?.routes.a);
  });

  test('a failed load can be retried by a later render, up to a bound', async () => {
    let calls = 0;
    const loader = createPipelineRoutesLoader(async () => { calls++; throw new Error('offline'); }, 3);
    let notified = 0;
    for (let i = 0; i < 6; i++) { loader.ensure(() => { notified++; }); await loader.settled(); }
    assert.equal(calls, 3, 'stops after the bound instead of retrying on every render');
    assert.equal(notified, 0);
    assert.equal(loader.getCached(), null);
  });

  test('recovers when a retry succeeds', async () => {
    let calls = 0;
    const loader = createPipelineRoutesLoader(async () => {
      calls++;
      if (calls === 1) throw new Error('offline');
      return [file({ a: { accuracy: 'high', lines: [[[0, 0], [1, 1], [2, 0]]] } })];
    });
    let notified = 0;
    loader.ensure(() => { notified++; });
    await loader.settled();
    loader.ensure(() => { notified++; });
    await loader.settled();
    assert.equal(notified, 2, 'the map that asked during the failed load is told too');
    assert.ok(loader.getCached()?.routes.a);
  });

  test('a concurrent ensure does not start a second load', async () => {
    let calls = 0;
    const loader = createPipelineRoutesLoader(async () => { calls++; return [file({})]; });
    loader.ensure(() => {});
    loader.ensure(() => {});
    await loader.settled();
    assert.equal(calls, 1);
  });

  test('every instance registered during a load is told, so a rebuilt map gets the routes', async () => {
    let release!: () => void;
    const loader = createPipelineRoutesLoader(() => new Promise((resolve) => { release = () => resolve([file({})]); }));
    const told: string[] = [];
    loader.ensure(() => told.push('destroyed map'));
    loader.ensure(() => told.push('rebuilt map'));
    release();
    await loader.settled();
    assert.deepEqual(told, ['destroyed map', 'rebuilt map']);
  });

  test('the same listener passed on every render is told once', async () => {
    let release!: () => void;
    const loader = createPipelineRoutesLoader(() => new Promise((resolve) => { release = () => resolve([file({})]); }));
    let told = 0;
    const onLoaded = () => { told++; };
    for (let i = 0; i < 5; i++) loader.ensure(onLoaded);
    release();
    await loader.settled();
    assert.equal(told, 1);
  });

  test('a throwing listener does not stop the others', async () => {
    const loader = createPipelineRoutesLoader(async () => [file({})]);
    let told = 0;
    loader.ensure(() => { throw new Error('boom'); });
    loader.ensure(() => { told++; });
    await loader.settled();
    assert.equal(told, 1);
    assert.ok(loader.getCached());
  });

  test('carries and merges routes and duplicates across oil and gas route files', async () => {
    const loader = createPipelineRoutesLoader([
      async () => ({ default: { source: 'oil', release: 'r1', routes: { cpc: { accuracy: 'high', lines: [[[0, 0], [1, 1], [2, 0]]] } }, duplicates: { 'oil-copy': 'cpc' } } }),
      async () => ({ default: { source: 'gas', release: 'r2', routes: { turkstream: { accuracy: 'high', lines: [[[3, 3], [4, 5], [5, 4]]] } }, duplicates: { 'gas-copy': 'turkstream' } } }),
    ]);
    loader.ensure(() => {});
    await loader.settled();
    assert.deepEqual(Object.keys(loader.getCached()?.routes ?? {}).sort(), ['cpc', 'turkstream']);
    assert.deepEqual(loader.getCached()?.duplicates, { 'oil-copy': 'cpc', 'gas-copy': 'turkstream' });
    assert.equal(loader.listenerCount(), 0, 'clears listeners once all fuel files have loaded');
  });

  test('retains successful fuel routes when another fuel fails and retries the failed fuel independently', async () => {
    let oilCalls = 0;
    let gasCalls = 0;
    const loader = createPipelineRoutesLoader([
      async () => {
        oilCalls++;
        return { default: { source: 'oil', release: 'r1', routes: { cpc: { accuracy: 'high', lines: [[[0, 0], [1, 1], [2, 0]]] } } } };
      },
      async () => {
        gasCalls++;
        if (gasCalls === 1) throw new Error('gas chunk failed');
        return { default: { source: 'gas', release: 'r2', routes: { turkstream: { accuracy: 'high', lines: [[[3, 3], [4, 5], [5, 4]]] } } } };
      },
    ], 2);

    let notifications = 0;
    const onLoaded = () => { notifications++; };
    loader.ensure(onLoaded);
    await loader.settled();

    const firstCache = loader.getCached();
    assert.equal(oilCalls, 1);
    assert.equal(gasCalls, 1);
    assert.equal(notifications, 1, 'notified immediately when oil succeeds');
    assert.deepEqual(Object.keys(firstCache?.routes ?? {}), ['cpc'], 'oil routes are preserved despite gas failure');
    assert.equal(loader.listenerCount(), 1, 'keeps listener for remaining retryable fuel');

    // Subsequent render retries ONLY gas
    loader.ensure(onLoaded);
    await loader.settled();
    const secondCache = loader.getCached();
    assert.equal(oilCalls, 1, 'already-loaded oil file is not re-imported');
    assert.equal(gasCalls, 2, 'failed gas file is retried');
    assert.equal(notifications, 2, 'notified again when gas succeeds');
    assert.notEqual(secondCache, firstCache, 'produces a new cache reference so memoized map layers invalidate');
    assert.deepEqual(Object.keys(secondCache?.routes ?? {}).sort(), ['cpc', 'turkstream']);
    assert.equal(loader.listenerCount(), 0, 'clears listeners once all fuels settle');
  });

  test('clears listeners when one fuel succeeds and the other exhausts maxAttempts', async () => {
    const loader = createPipelineRoutesLoader([
      async () => ({ default: { source: 'oil', release: 'r1', routes: { cpc: { accuracy: 'high', lines: [[[0, 0], [1, 1], [2, 0]]] } } } }),
      async () => { throw new Error('permanent gas failure'); },
    ], 2);
    const onLoaded = () => {};
    loader.ensure(onLoaded);
    await loader.settled();
    assert.equal(loader.listenerCount(), 1);
    loader.ensure(onLoaded);
    await loader.settled();
    assert.equal(loader.listenerCount(), 0, 'listeners dropped once failed fuel exhausts retries');
    assert.deepEqual(Object.keys(loader.getCached()?.routes ?? {}), ['cpc'], 'oil remains cached');
  });

  test('unsubscribe removes a listener before the load resolves so destroyed maps are not retained or called', async () => {
    let release!: () => void;
    const loader = createPipelineRoutesLoader(() => new Promise((resolve) => { release = () => resolve([file({})]); }));
    const told: string[] = [];
    const unsubscribeDead = loader.ensure(() => told.push('destroyed map'));
    loader.ensure(() => told.push('live map'));
    assert.equal(loader.listenerCount(), 2);
    unsubscribeDead();
    assert.equal(loader.listenerCount(), 1);
    release();
    await loader.settled();
    assert.deepEqual(told, ['live map']);
    assert.equal(loader.listenerCount(), 0);
  });

  test('clears all listeners when retries exhaust maxAttempts so failed loads do not leak closures', async () => {
    const loader = createPipelineRoutesLoader(async () => { throw new Error('offline'); }, 3);
    const cb1 = () => {};
    const cb2 = () => {};
    loader.ensure(cb1);
    await loader.settled();
    assert.equal(loader.listenerCount(), 1, 'retained while retries remain');
    loader.ensure(cb2);
    await loader.settled();
    assert.equal(loader.listenerCount(), 2);
    loader.ensure(cb2);
    await loader.settled();
    assert.equal(loader.listenerCount(), 0, 'cleared once maxAttempts is exhausted');
    loader.ensure(() => {});
    assert.equal(loader.listenerCount(), 0, 'does not retain new listeners after exhaustion');
  });

  test('DeckGLMap redraws loaded routes through render() and cleans up on destroy()', () => {
    const src = readFileSync(resolve(import.meta.dirname, '../src/components/DeckGLMap.ts'), 'utf8');
    const cb = src.match(/onPipelineRoutesLoaded = \(\): void => \{([\s\S]*?)\};/);
    assert.ok(cb, 'callback not found');
    assert.match(cb[1], /this\.render\(\)/);
    assert.match(cb[1], /!this\.destroyed/);
    assert.doesNotMatch(cb[1], /updateLayers/);
    assert.match(src, /this\.unsubscribePipelineRoutes\?\.\(\)/, 'destroy() must unsubscribe pending route listener');
    assert.match(
      src,
      /nowMs <= this\.cachedEnergyPipelineBadgeExpiryMs/,
      'createEnergyPipelinesLayer() must invalidate cached badges at the next 14-day expiry boundary',
    );
    assert.match(
      src,
      /pipelineBadgeExpiryMs\(raw\.evidence,\s*badge\)/,
      'createEnergyPipelinesLayer() must compute badge expiry via pipelineBadgeExpiryMs',
    );
  });
});

describe('isApproximateRoute', () => {
  test('flags low and very-low grades as approximate and treats higher grades as accurate', () => {
    assert.equal(isApproximateRoute('low'), true);
    assert.equal(isApproximateRoute('very low'), true);
    assert.equal(isApproximateRoute('very low (straight line/schematic)'), true);
    assert.equal(isApproximateRoute('medium'), false);
    assert.equal(isApproximateRoute('high'), false);
    assert.equal(isApproximateRoute('very high (within meters)'), false);
    assert.equal(isApproximateRoute(''), false);
  });
});

describe('resolvePipelineRoutes', () => {
  const straightA: Array<[number, number]> = [[0, 0], [10, 10]];
  const straightB: Array<[number, number]> = [[1, 1], [2, 2]];
  const routeSet: PipelineRouteSet = {
    routes: {
      curated: {
        accuracy: 'high',
        lines: [[[0, 0], [5, 6], [10, 10]], [[10, 10], [12, 11]]],
      },
      approx: {
        accuracy: 'low',
        lines: [[[1, 1], [1.5, 2], [2, 2]]],
      },
      empty: {
        accuracy: 'high',
        lines: [],
      },
    },
    duplicates: {
      'gem-copy': 'curated',
    },
  };

  test('keeps straight lines with approximate=false before routes finish loading', () => {
    const out = resolvePipelineRoutes([{ id: 'curated', points: straightA }], null);
    assert.deepEqual(out, [{ id: 'curated', points: straightA, approximate: false }]);
  });

  test('expands multi-polyline routes, marks approximate grades, and skips GEM duplicates when curated entry is present', () => {
    const out = resolvePipelineRoutes(
      [
        { id: 'curated', points: straightA },
        { id: 'gem-copy', points: straightA },
        { id: 'approx', points: straightB },
        { id: 'unrouted', points: straightB },
        { id: 'empty', points: straightB },
      ],
      routeSet,
    );
    assert.deepEqual(
      out.map((p) => ({ id: p.id, verts: p.points.length, approximate: p.approximate })),
      [
        { id: 'curated', verts: 3, approximate: false },
        { id: 'curated', verts: 2, approximate: false },
        { id: 'approx', verts: 3, approximate: true },
        { id: 'unrouted', verts: 2, approximate: false },
        { id: 'empty', verts: 2, approximate: false },
      ],
    );
  });

  test('keeps a GEM duplicate when its curated counterpart is absent from the registry snapshot', () => {
    const out = resolvePipelineRoutes([{ id: 'gem-copy', points: straightA }], routeSet);
    assert.deepEqual(out, [{ id: 'gem-copy', points: straightA, approximate: false }]);
  });
});

describe('resolvePipelineSegmentColor', () => {
  const BASE: [number, number, number, number] = [46, 204, 113, 200];
  const HIGHLIGHT: [number, number, number, number] = [255, 100, 100, 240];

  test('dims approximate routes to 55% alpha unless highlighted', () => {
    assert.deepEqual(resolvePipelineSegmentColor('p1', new Set(), BASE, false, HIGHLIGHT), BASE);
    assert.deepEqual(resolvePipelineSegmentColor('p1', new Set(), BASE, true, HIGHLIGHT), [46, 204, 113, 110]);
    assert.deepEqual(resolvePipelineSegmentColor('p1', new Set(['p1']), BASE, true, HIGHLIGHT), HIGHLIGHT);
  });
});
