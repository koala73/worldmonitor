import { strict as assert } from 'node:assert';
import { test, describe } from 'node:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createPipelineRoutesLoader } from '../src/services/pipeline-routes.ts';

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

  test('carries the duplicates map from the route file', async () => {
    const loader = createPipelineRoutesLoader(async () => [{ default: { source: 's', release: 'r', routes: {}, duplicates: { 'gem-copy': 'curated' } } }]);
    loader.ensure(() => {});
    await loader.settled();
    assert.deepEqual(loader.getCached()?.duplicates, { 'gem-copy': 'curated' });
  });

  test('DeckGLMap redraws loaded routes through render(), which survives a paused map', () => {
    const src = readFileSync(resolve(import.meta.dirname, '../src/components/DeckGLMap.ts'), 'utf8');
    const cb = src.match(/onPipelineRoutesLoaded = \(\): void => \{([\s\S]*?)\};/);
    assert.ok(cb, 'callback not found');
    assert.match(cb[1], /this\.render\(\)/);
    assert.doesNotMatch(cb[1], /updateLayers/);
  });
});
