import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { installChunkReloadGuard } from '../src/bootstrap/chunk-reload.ts';
import { prefetchOnIntent } from '../src/bootstrap/prefetch-on-intent.ts';

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('prefetchOnIntent', () => {
  for (const type of ['pointerenter', 'focusin', 'touchstart']) {
    it(`starts the load on ${type}`, () => {
      const target = new EventTarget();
      let loads = 0;
      prefetchOnIntent(target, async () => { loads += 1; });
      target.dispatchEvent(new Event(type));
      assert.equal(loads, 1);
    });
  }

  it('loads once across repeated and mixed intent events', () => {
    const target = new EventTarget();
    let loads = 0;
    prefetchOnIntent(target, async () => { loads += 1; });
    target.dispatchEvent(new Event('pointerenter'));
    target.dispatchEvent(new Event('pointerenter'));
    target.dispatchEvent(new Event('focusin'));
    target.dispatchEvent(new Event('touchstart'));
    assert.equal(loads, 1);
  });

  it('does not load without intent', () => {
    const target = new EventTarget();
    let loads = 0;
    prefetchOnIntent(target, async () => { loads += 1; });
    target.dispatchEvent(new Event('click'));
    assert.equal(loads, 0);
  });

  it('swallows a failed or throwing prefetch so the click path can retry', async () => {
    const unhandled = [];
    const onUnhandled = (reason) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const rejecting = new EventTarget();
      prefetchOnIntent(rejecting, () => Promise.reject(new Error('offline')));
      rejecting.dispatchEvent(new Event('pointerenter'));
      const throwing = new EventTarget();
      prefetchOnIntent(throwing, () => { throw new Error('sync'); });
      assert.doesNotThrow(() => throwing.dispatchEvent(new Event('focusin')));
      await settle();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    assert.deepEqual(unhandled, []);
  });

  it('ignores a missing target', () => {
    assert.doesNotThrow(() => prefetchOnIntent(null, async () => {}));
  });

  it('keeps a failed prefetch from spending the chunk-reload guard, but not a later click', async () => {
    const errors = new EventTarget();
    const storage = new Map();
    let reloads = 0;
    installChunkReloadGuard('prefetch-test', {
      eventTarget: errors,
      storages: [{ getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => { storage.set(k, v); } }],
      reload: () => { reloads += 1; },
    });
    let rejectLoad;
    const target = new EventTarget();
    prefetchOnIntent(target, () => new Promise((_, reject) => { rejectLoad = reject; }), { preloadErrorTarget: errors });
    target.dispatchEvent(new Event('pointerenter'));
    // Vite dispatches the event, then rejects the import.
    errors.dispatchEvent(new Event('vite:preloadError', { cancelable: true }));
    rejectLoad(new Error('chunk 404'));
    await settle();
    assert.equal(reloads, 0, 'a hover must not reload the page');

    // The click path imports again after the prefetch settled; its failure is unclaimed.
    errors.dispatchEvent(new Event('vite:preloadError', { cancelable: true }));
    await settle();
    assert.equal(reloads, 1, 'a failed click import still gets its one reload');
  });

  it('does not claim a click import that fails while the prefetch is still in flight', async () => {
    const errors = new EventTarget();
    const storage = new Map();
    let reloads = 0;
    installChunkReloadGuard('prefetch-inflight-test', {
      eventTarget: errors,
      storages: [{ getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => { storage.set(k, v); } }],
      reload: () => { reloads += 1; },
    });
    let rejectLoad;
    const target = new EventTarget();
    prefetchOnIntent(target, () => new Promise((_, reject) => { rejectLoad = reject; }), { preloadErrorTarget: errors });
    target.dispatchEvent(new Event('pointerenter'));
    // The user clicks before the prefetch settles; the click's import fails first.
    target.dispatchEvent(new Event('click'));
    errors.dispatchEvent(new Event('vite:preloadError', { cancelable: true }));
    await settle();
    assert.equal(reloads, 1, 'the click owns its failure once the user commits');
    rejectLoad(new Error('chunk 404'));
    await settle();
    assert.equal(reloads, 1);
  });
});
