import { strict as assert } from 'node:assert';
import { test, describe } from 'node:test';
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
    assert.ok(loader.getCached()?.a);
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
    assert.equal(notified, 1);
    assert.ok(loader.getCached()?.a);
  });

  test('a concurrent ensure does not start a second load', async () => {
    let calls = 0;
    const loader = createPipelineRoutesLoader(async () => { calls++; return [file({})]; });
    loader.ensure(() => {});
    loader.ensure(() => {});
    await loader.settled();
    assert.equal(calls, 1);
  });
});
