import { strict as assert } from 'node:assert';
import { test, describe } from 'node:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  createPipelineRoutesLoader,
  isApproximateRoute,
  resolvePipelineRoutes,
  resolvePipelineSegmentColor,
  resolveStaticPipelineRoutes,
  STATIC_PIPELINE_ROUTE_IDS,
  type PipelineRouteSet,
} from '../src/services/pipeline-routes.ts';
import { CHUNK_RELOAD_STORAGE_KEY, installChunkReloadGuard } from '../src/bootstrap/chunk-reload.ts';
import { PIPELINES } from '../shared/pipelines-data.ts';

const file = (routes: Record<string, unknown>) => ({ default: { source: 's', release: 'r', routes } });

describe('createPipelineRoutesLoader', () => {
  test('loads once and serves later calls from the cache', async () => {
    let calls = 0;
    const loader = createPipelineRoutesLoader([async () => { calls++; return file({ a: { accuracy: 'high', lines: [[[0, 0], [1, 1], [2, 0]]] } }); }]);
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
    const loader = createPipelineRoutesLoader([async () => { calls++; throw new Error('offline'); }], 3, { retryDelayMs: 0 });
    let notified = 0;
    for (let i = 0; i < 6; i++) { loader.ensure(() => { notified++; }); await loader.settled(); }
    assert.equal(calls, 3, 'stops after the bound instead of retrying on every render');
    assert.equal(notified, 0);
    assert.equal(loader.getCached(), null);
  });

  test('recovers when a retry succeeds', async () => {
    let calls = 0;
    const loader = createPipelineRoutesLoader([async () => {
      calls++;
      if (calls === 1) throw new Error('offline');
      return file({ a: { accuracy: 'high', lines: [[[0, 0], [1, 1], [2, 0]]] } });
    }], 3, { retryDelayMs: 0 });
    let notified = 0;
    loader.ensure(() => { notified++; });
    await loader.settled();
    loader.ensure(() => { notified++; });
    await loader.settled();
    assert.equal(notified, 2, 'the map that asked during the failed load is told too');
    assert.ok(loader.getCached()?.routes.a);
  });

  test('backs off exponentially between retries so rapid renders do not exhaust maxAttempts', async () => {
    let nowMs = 1_000;
    let calls = 0;
    const loader = createPipelineRoutesLoader(
      [async () => {
        calls++;
        if (calls < 3) throw new Error('transient');
        return file({ a: { accuracy: 'high', lines: [[[0, 0], [1, 1], [2, 0]]] } });
      }],
      3,
      { retryDelayMs: 2_000, now: () => nowMs },
    );
    let notified = 0;
    const onLoaded = () => { notified++; };

    // Attempt 1 fails at t=1000 -> next retry allowed at t=3000 (2s).
    loader.ensure(onLoaded);
    await loader.settled();
    assert.equal(calls, 1);

    // Rapid renders before t=3000 must not burn attempt 2.
    nowMs = 2_999;
    let duringBackoffNotified = 0;
    loader.ensure(() => { duringBackoffNotified++; });
    await loader.settled();
    assert.equal(calls, 1, 'still inside first 2s backoff window');

    // At t=3000 attempt 2 runs and fails -> next retry allowed at t=7000 (4s).
    nowMs = 3_000;
    loader.ensure(onLoaded);
    await loader.settled();
    assert.equal(calls, 2);

    nowMs = 6_999;
    loader.ensure(onLoaded);
    await loader.settled();
    assert.equal(calls, 2, 'still inside doubled 4s backoff window');

    // At t=7000 attempt 3 runs and succeeds; listeners registered during backoff are told too.
    nowMs = 7_000;
    loader.ensure(onLoaded);
    await loader.settled();
    assert.equal(calls, 3);
    assert.equal(notified, 1);
    assert.equal(duringBackoffNotified, 1, 'listener added during backoff receives routes when retry succeeds');
    assert.ok(loader.getCached()?.routes.a);
  });

  test('claims optional route-chunk failures from the chunk-reload guard so a blip does not reload the page', async () => {
    const target = new EventTarget();
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
    };
    let reloads = 0;
    installChunkReloadGuard('test-build-hash', {
      eventTarget: target,
      fetch: async () => new Response('', { status: 404 }),
      storages: [storage],
      reload: () => { reloads++; },
    });

    const loader = createPipelineRoutesLoader(
      [() => {
        const err = new TypeError('Failed to fetch dynamically imported module: pipeline-routes-gas.json');
        const event = Object.assign(new Event('vite:preloadError', { cancelable: true }), { payload: err });
        target.dispatchEvent(event);
        return Promise.reject(err);
      }],
      2,
      { retryDelayMs: 0 },
    );

    loader.ensure(() => {});
    await loader.settled();
    // Wait for installChunkReloadGuard's setTimeout(..., 0) macrotask to run.
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(reloads, 0, 'failed optional route chunk must not trigger a page reload');
    assert.equal(store.get(CHUNK_RELOAD_STORAGE_KEY), undefined, 'must not spend the one-shot reload budget');
  });

  test('a concurrent ensure does not start a second load', async () => {
    let calls = 0;
    const loader = createPipelineRoutesLoader([async () => { calls++; return file({}); }]);
    loader.ensure(() => {});
    loader.ensure(() => {});
    await loader.settled();
    assert.equal(calls, 1);
  });

  test('every instance registered during a load is told, so a rebuilt map gets the routes', async () => {
    let release!: () => void;
    const loader = createPipelineRoutesLoader([() => new Promise((resolve) => { release = () => resolve(file({})); })]);
    const told: string[] = [];
    loader.ensure(() => told.push('destroyed map'));
    loader.ensure(() => told.push('rebuilt map'));
    release();
    await loader.settled();
    assert.deepEqual(told, ['destroyed map', 'rebuilt map']);
  });

  test('the same listener passed on every render is told once', async () => {
    let release!: () => void;
    const loader = createPipelineRoutesLoader([() => new Promise((resolve) => { release = () => resolve(file({})); })]);
    let told = 0;
    const onLoaded = () => { told++; };
    for (let i = 0; i < 5; i++) loader.ensure(onLoaded);
    release();
    await loader.settled();
    assert.equal(told, 1);
  });

  test('a throwing listener does not stop the others', async () => {
    const loader = createPipelineRoutesLoader([async () => file({})]);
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
    ], 2, { retryDelayMs: 0 });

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
    ], 2, { retryDelayMs: 0 });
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
    const loader = createPipelineRoutesLoader([() => new Promise((resolve) => { release = () => resolve(file({})); })]);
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
    const loader = createPipelineRoutesLoader([async () => { throw new Error('offline'); }], 3, { retryDelayMs: 0 });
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

  test('DeckGLMap keeps calling ensure while routes are partial, so a failed gas file is retried after oil loads', () => {
    const src = readFileSync(resolve(import.meta.dirname, '../src/components/DeckGLMap.ts'), 'utf8');
    const guards = [...src.matchAll(/if \(([^)]*)\) \{\s*this\.unsubscribePipelineRoutes = ensurePipelineRoutes\(this\.onPipelineRoutesLoaded\);/g)];
    assert.equal(guards.length, 2, 'both energy-layer paths subscribe');
    for (const g of guards) assert.equal(g[1].trim(), '!this.destroyed', 'a cached route set must not stop the subscription');
  });

  for (const [file, redraw] of [['GlobeMap.ts', /this\.flushPaths\(\)/], ['Map.ts', /this\.render\(\)/]] as const) {
    test(`${file} draws catalog pipelines on their routes, redraws when a route file arrives, and unsubscribes on destroy`, () => {
      const src = readFileSync(resolve(import.meta.dirname, `../src/components/${file}`), 'utf8');
      assert.match(src, /resolveStaticPipelineRoutes\(PIPELINES/, 'catalog pipelines go through the route set');
      assert.match(src, /ensurePipelineRoutes\(this\.onPipelineRoutesLoaded\)/);
      const cb = src.match(/onPipelineRoutesLoaded = \(\): void => \{([\s\S]*?)\n {2}\};/);
      assert.ok(cb, 'callback not found');
      assert.match(cb[1], /this\.destroyed/);
      assert.match(cb[1], redraw);
      const destroy = src.slice(src.indexOf('public destroy(): void {'));
      assert.match(destroy.slice(0, 400), /this\.unsubscribePipelineRoutes\?\.\(\)/, 'destroy() must unsubscribe');
    });
  }

  // ensurePipelineRoutes() returns without notifying once both files are loaded, so a globe
  // whose paths were built before the cache filled (cables on, pipelines off) must rebuild
  // the stale pipeline paths itself when pipelines are switched on.
  test('GlobeMap rebuilds pipeline paths drawn from an older route set when the layer is enabled', () => {
    const src = readFileSync(resolve(import.meta.dirname, '../src/components/GlobeMap.ts'), 'utf8');
    const refresh = src.match(/private refreshPipelinePaths\(\): boolean \{([\s\S]*?)\n {2}\}/);
    assert.ok(refresh, 'refreshPipelinePaths() not found');
    assert.match(refresh[1], /getCachedPipelineRoutes\(\) === this\.globePathsRouteSet/, 'must compare against the cache');
    assert.match(refresh[1], /this\.buildPipelinePaths\(\)/);
    const caseStart = src.lastIndexOf("case 'pipelines':", src.indexOf('ensurePipelineRoutes(this.onPipelineRoutesLoaded)'));
    const block = src.slice(caseStart, src.indexOf('break;', caseStart));
    const rebuild = block.indexOf('this.refreshPipelinePaths()');
    assert.ok(rebuild > 0, 'the pipelines case must refresh stale paths');
    assert.ok(rebuild < block.indexOf('ensurePipelineRoutes(this.onPipelineRoutesLoaded)'), 'refresh before subscribing');
    assert.match(block, /this\.unsubscribePipelineRoutes\?\.\(\);\s*this\.unsubscribePipelineRoutes = ensurePipelineRoutes/, 'replace, not leak, an earlier subscription');
  });

  test('GlobeMap layer-toggle checkbox loads static data and pipeline routes when checked', () => {
    const src = readFileSync(resolve(import.meta.dirname, '../src/components/GlobeMap.ts'), 'utf8');
    const toggleBlock = src.match(/el\.querySelectorAll\('\.layer-toggle input'\)\.forEach\([\s\S]*?this\.flushLayerChannels\(layer\);/);
    assert.ok(toggleBlock, 'checkbox toggle listener not found');
    assert.match(
      toggleBlock[0],
      /if \(checked\) this\.ensureStaticDataForLayer\(layer\);\s*this\.flushLayerChannels\(layer\);/,
      'checking a layer toggle in GlobeMap must call ensureStaticDataForLayer before flushing',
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

describe('resolvePipelineRoutes with sections of a multi-segment route', () => {
  const straight: Array<[number, number]> = [[0, 0], [9, 9]];
  const REST: Array<[number, number]> = [[0, 0], [1, 2], [2, 2]];
  const SEC_A: Array<[number, number]> = [[2, 2], [3, 4], [4, 4]];
  const SEC_B: Array<[number, number]> = [[4, 4], [5, 6], [6, 6]];
  const routeSet: PipelineRouteSet = {
    routes: {
      owner: {
        accuracy: 'high',
        lines: [REST, SEC_A, SEC_B],
        sections: {
          'sec-a': { start: 1, end: 2, accuracy: 'low' },
          'sec-b': { start: 2, end: 3, accuracy: 'high' },
        },
      },
      single: { accuracy: 'high', lines: [REST] },
    },
    duplicates: { 'sec-a': 'owner', 'sec-b': 'owner', 'single-copy': 'single' },
  };
  const draw = (badges: Record<string, string>) =>
    resolvePipelineRoutes(Object.entries(badges).map(([id, badge]) => ({ id, badge, points: straight })), routeSet)
      .map((p) => ({ id: p.id, badge: p.badge, points: p.points, approximate: p.approximate }));

  test('sections in the same state as their route stay part of it', () => {
    assert.deepEqual(draw({ owner: 'offline', 'sec-a': 'offline', 'sec-b': 'offline' }), [
      { id: 'owner', badge: 'offline', points: REST, approximate: false },
      { id: 'owner', badge: 'offline', points: SEC_A, approximate: false },
      { id: 'owner', badge: 'offline', points: SEC_B, approximate: false },
    ]);
  });

  test('a section in a different state draws its own lines with its own badge, and the route skips them', () => {
    assert.deepEqual(draw({ owner: 'offline', 'sec-a': 'flowing', 'sec-b': 'offline' }), [
      { id: 'owner', badge: 'offline', points: REST, approximate: false },
      { id: 'owner', badge: 'offline', points: SEC_B, approximate: false },
      { id: 'sec-a', badge: 'flowing', points: SEC_A, approximate: true },
    ]);
  });

  test('a route whose every line is split off draws nothing under its own id', () => {
    const allSplit: PipelineRouteSet = {
      ...routeSet,
      routes: { ...routeSet.routes, owner: { ...routeSet.routes.owner!, lines: [SEC_A, SEC_B], sections: { 'sec-a': { start: 0, end: 1, accuracy: 'high' }, 'sec-b': { start: 1, end: 2, accuracy: 'high' } } } },
    };
    const out = resolvePipelineRoutes(
      [{ id: 'owner', badge: 'offline', points: straight }, { id: 'sec-a', badge: 'flowing', points: straight }, { id: 'sec-b', badge: 'reduced', points: straight }],
      allSplit,
    );
    assert.deepEqual(out.map((p) => [p.id, p.points]), [['sec-a', SEC_A], ['sec-b', SEC_B]]);
  });

  test('a duplicate of a whole single-project route stays hidden whatever its state', () => {
    assert.deepEqual(draw({ single: 'offline', 'single-copy': 'flowing' }).map((p) => p.id), ['single']);
  });
});

describe('resolvePipelineRoutes with a section shared by two curated routes', () => {
  // Druzhba north and south both start on the Kuibyshev-Unecha-Mozyr trunk (#12322).
  const straight: Array<[number, number]> = [[0, 0], [9, 9]];
  const TRUNK: Array<[number, number]> = [[0, 0], [1, 2], [2, 2]];
  const NORTH: Array<[number, number]> = [[2, 2], [3, 4], [4, 4]];
  const SOUTH: Array<[number, number]> = [[2, 2], [3, 0], [4, 0]];
  const routeSet: PipelineRouteSet = {
    routes: {
      north: { accuracy: 'high', lines: [NORTH, TRUNK], sections: { trunk: { start: 1, end: 2, accuracy: 'high' } } },
      south: { accuracy: 'high', lines: [SOUTH, TRUNK], sections: { trunk: { start: 1, end: 2, accuracy: 'high' } } },
    },
    duplicates: { trunk: 'north' },
  };
  const draw = (badges: Record<string, string>) =>
    resolvePipelineRoutes(Object.entries(badges).map(([id, badge]) => ({ id, badge, points: straight })), routeSet)
      .map((p) => [p.id, p.badge, p.points]);

  test('a section in the state of both routes stays part of each', () => {
    assert.deepEqual(draw({ north: 'flowing', south: 'flowing', trunk: 'flowing' }), [
      ['north', 'flowing', NORTH], ['north', 'flowing', TRUNK],
      ['south', 'flowing', SOUTH], ['south', 'flowing', TRUNK],
    ]);
  });

  test('a section split from the route it duplicates is skipped by the other route too', () => {
    assert.deepEqual(draw({ north: 'offline', south: 'flowing', trunk: 'flowing' }), [
      ['north', 'offline', NORTH],
      ['south', 'flowing', SOUTH],
      ['trunk', 'flowing', TRUNK],
    ]);
  });

  test('a section split from the other route only is drawn on its own as well', () => {
    assert.deepEqual(draw({ north: 'flowing', south: 'offline', trunk: 'flowing' }), [
      ['north', 'flowing', NORTH],
      ['south', 'offline', SOUTH],
      ['trunk', 'flowing', TRUNK],
    ]);
  });
});

describe('shipped multi-segment routes with sections in their own state', () => {
  const load = (path: string) => JSON.parse(readFileSync(resolve(import.meta.dirname, path), 'utf8'));
  const routeSet: PipelineRouteSet = { routes: {}, duplicates: {} };
  const registry: Record<string, { evidence?: { physicalState?: string } }> = {};
  for (const fuel of ['oil', 'gas']) {
    const f = load(`../src/data/pipeline-routes-${fuel}.json`);
    Object.assign(routeSet.routes, f.routes);
    Object.assign(routeSet.duplicates, f.duplicates);
    Object.assign(registry, load(`../scripts/data/pipelines-${fuel}.json`).pipelines);
  }
  // Every registry entry with a route or a duplicate, badged by its registry physical state.
  const ids = new Set([...Object.keys(routeSet.routes), ...Object.keys(routeSet.duplicates), ...Object.values(routeSet.duplicates)]);
  const pipelines = [...ids].map((id) => ({ id, badge: registry[id]?.evidence?.physicalState ?? 'unknown', points: [[0, 0], [1, 1]] as Array<[number, number]> }));
  const drawn = resolvePipelineRoutes(pipelines, routeSet);
  const segmentKeys = (lines: Array<Array<[number, number]>>) => {
    const keys = new Set<string>();
    for (const l of lines) for (let i = 1; i < l.length; i++) {
      const a = l[i - 1]!.join(','), b = l[i]!.join(',');
      keys.add(a < b ? `${a}|${b}` : `${b}|${a}`);
    }
    return keys;
  };

  test('flowing sections of offline routes draw under their own id, on lines the route no longer draws', () => {
    for (const [sectionId, ownerId] of [
      ['bovanenkovo-ukhta-gas-pipeline-pipeline-1-ru', 'yamal-europe'],
      ['druzhba-oil-pipeline-kuibyshev-unecha-mozyr-1-ru', 'druzhba-north'],
      ['druzhba-oil-pipeline-mozyr-brest-oil-pipeline-by', 'druzhba-north'],
    ] as const) {
      const own = drawn.filter((p) => p.id === sectionId);
      assert.ok(own.length > 0, `${sectionId} is drawn`);
      assert.ok(own.every((p) => p.badge === 'flowing'), `${sectionId} keeps its own state`);
      const ownerKeys = segmentKeys(drawn.filter((p) => p.id === ownerId).map((p) => p.points));
      assert.ok(ownerKeys.size > 0, `${ownerId} still draws its other sections`);
      for (const key of segmentKeys(own.map((p) => p.points))) assert.ok(!ownerKeys.has(key), `${ownerId} still draws ${sectionId} segment ${key}`);
    }
  });

  test('no route that marks a section draws its segments once the section is drawn under its own id', () => {
    const drawnIds = new Set(drawn.map((p) => p.id));
    const marked = Object.entries(routeSet.routes).flatMap(([routeId, r]) => Object.keys(r.sections ?? {}).filter((id) => drawnIds.has(id)).map((id) => [id, routeId] as const));
    assert.ok(marked.some(([id, routeId]) => id === 'druzhba-oil-pipeline-kuibyshev-unecha-mozyr-1-ru' && routeId === 'druzhba-south'), 'druzhba-south marks the trunk it shares with druzhba-north');
    for (const [sectionId, routeId] of marked) {
      const own = segmentKeys(drawn.filter((p) => p.id === sectionId).map((p) => p.points));
      for (const key of segmentKeys(drawn.filter((p) => p.id === routeId).map((p) => p.points))) assert.ok(!own.has(key), `${routeId} also draws ${sectionId} segment ${key}`);
    }
  });

  test('duplicates in the same state as their route, and copies of single-project routes, stay hidden', () => {
    const drawnIds = new Set(drawn.map((p) => p.id));
    for (const id of [
      'druzhba-oil-pipeline-mozyr-uzhgorod-oil-pipeline-i-by',
      'eastern-siberia-pacific-ocean-oil-pipeline-phase-i-espo-1-ru',
      'eastern-siberia-pacific-ocean-oil-pipeline-phase-ii-espo-2-ru',
      'keystone-oil-pipeline-mainline-phase-1-ca',
      'keystone-oil-pipeline-phase-2-us',
      'power-of-siberia-gas-pipeline-phase-i-ru',
      'power-of-siberia-gas-pipeline-phase-ii-kovykta-chayanda-gas--ru',
      'maghreb-europe-gas-pipeline-dz',
      'progress-gas-pipeline-ru',
      'urengoy-pomary-uzhgorod-gas-pipeline-ru',
    ]) assert.ok(!drawnIds.has(id), `${id} is drawn`);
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

describe('resolveStaticPipelineRoutes', () => {
  const routeSet: PipelineRouteSet = {
    routes: {
      'tap': { accuracy: 'very high (within meters)', lines: [[[20, 40], [21, 41], [22, 41]]] },
      'keystone': { accuracy: 'low', lines: [[[0, 0], [1, 1], [2, 1]], [[2, 1], [3, 3]]] },
    },
    duplicates: {},
  };
  const straight: Array<[number, number]> = [[0, 0], [9, 9]];

  test('draws a catalog entry on its own-id route or its aliased registry route, else keeps its line', () => {
    const out = resolveStaticPipelineRoutes(
      [{ id: 'keystone', points: straight }, { id: 'trans-adriatic', points: straight }, { id: 'colonial', points: straight }],
      routeSet,
    );
    assert.deepEqual(
      out.map((p) => ({ id: p.id, verts: p.points.length, approximate: p.approximate })),
      [
        { id: 'keystone', verts: 3, approximate: true },
        { id: 'keystone', verts: 2, approximate: true },
        { id: 'trans-adriatic', verts: 3, approximate: false },
        { id: 'colonial', verts: 2, approximate: false },
      ],
    );
  });

  test('keeps drawn lines before routes load', () => {
    assert.deepEqual(resolveStaticPipelineRoutes([{ id: 'keystone', points: straight }], null), [{ id: 'keystone', points: straight, approximate: false }]);
  });
});

describe('STATIC_PIPELINE_ROUTE_IDS', () => {
  const load = (fuel: string) => JSON.parse(readFileSync(resolve(import.meta.dirname, `../src/data/pipeline-routes-${fuel}.json`), 'utf8'));
  const routes = { ...load('oil').routes, ...load('gas').routes };
  const registry = {
    ...JSON.parse(readFileSync(resolve(import.meta.dirname, '../scripts/data/pipelines-oil.json'), 'utf8')).pipelines,
    ...JSON.parse(readFileSync(resolve(import.meta.dirname, '../scripts/data/pipelines-gas.json'), 'utf8')).pipelines,
  };
  const catalog = new Map(PIPELINES.map((p) => [p.id, p]));

  test('every alias maps a catalog entry to a shipped route of the same commodity', () => {
    for (const [catalogId, routeId] of Object.entries(STATIC_PIPELINE_ROUTE_IDS)) {
      const entry = catalog.get(catalogId);
      assert.ok(entry, `alias source ${catalogId} is not in shared/pipelines-data.ts`);
      assert.ok(routes[routeId], `alias target ${routeId} has no shipped route`);
      assert.equal(registry[routeId]?.commodityType, entry.type, `${catalogId} (${entry.type}) -> ${routeId} (${registry[routeId]?.commodityType})`);
      assert.ok(!routes[catalogId], `${catalogId} already has a route under its own id; the alias would hide it`);
    }
  });

  test('no two catalog entries draw the same route', () => {
    const seen = new Map<string, string>();
    for (const p of PIPELINES) {
      const routeId = STATIC_PIPELINE_ROUTE_IDS[p.id] ?? p.id;
      if (!routes[routeId]) continue;
      assert.ok(!seen.has(routeId), `${p.id} and ${seen.get(routeId)} both draw ${routeId}`);
      seen.set(routeId, p.id);
    }
  });
});
