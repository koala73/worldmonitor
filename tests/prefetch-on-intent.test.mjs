import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { installChunkReloadGuard } from '../src/bootstrap/chunk-reload.ts';
import { prefetchOnIntent } from '../src/bootstrap/prefetch-on-intent.ts';

// The guard decides in a setTimeout(0) task; a later timer runs after it.
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

// Vite's preload helper dispatches `vite:preloadError` with the failure as
// `payload`, then rejects that import with the same error.
function preloadError(error) {
  const event = new Event('vite:preloadError', { cancelable: true });
  event.payload = error;
  return event;
}

function guardHarness(version) {
  const errors = new EventTarget();
  const storage = new Map();
  const state = { reloads: 0 };
  installChunkReloadGuard(version, {
    eventTarget: errors,
    // The server answers that the chunk is gone, as after a deploy.
    fetch: async () => new Response('', { status: 404 }),
    storages: [{ getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => { storage.set(k, v); } }],
    reload: () => { state.reloads += 1; },
  });
  return { errors, state };
}

// A control whose prefetch fails the way Vite does: event first, then rejection.
function failingControl(errors) {
  const target = new EventTarget();
  const control = { target, fail: null, succeed: null };
  prefetchOnIntent(target, () => new Promise((resolve, reject) => {
    control.succeed = resolve;
    control.fail = (error) => { errors.dispatchEvent(preloadError(error)); reject(error); };
  }));
  return control;
}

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
    const { errors, state } = guardHarness('prefetch-test');
    const settings = failingControl(errors);
    settings.target.dispatchEvent(new Event('pointerenter'));
    settings.fail(new Error('chunk 404'));
    await settle();
    assert.equal(state.reloads, 0, 'a hover must not reload the page');

    // The click path imports again; its failure is its own.
    errors.dispatchEvent(preloadError(new Error('chunk 404')));
    await settle();
    assert.equal(state.reloads, 1, 'a failed click import still gets its one reload');
  });

  it('keeps the click reload when the click import rejects with the same cached error', async () => {
    // A chunk that fails to parse or link keeps its error in the module map, so
    // every later import of it rejects with the same error object.
    const { errors, state } = guardHarness('prefetch-cached-error-test');
    const settings = failingControl(errors);
    const cached = new SyntaxError("does not provide an export named 'x'");
    settings.target.dispatchEvent(new Event('pointerenter'));
    settings.fail(cached);
    await settle();
    assert.equal(state.reloads, 0, 'a hover must not reload the page');
    errors.dispatchEvent(preloadError(cached));
    await settle();
    assert.equal(state.reloads, 1, 'the click import keeps its reload');
  });

  it('skips one event per prefetch when two prefetches share a cached error', async () => {
    // The desktop and mobile search buttons prefetch the same chunk.
    const { errors, state } = guardHarness('prefetch-shared-error-test');
    const desktop = failingControl(errors);
    const mobile = failingControl(errors);
    const cached = new SyntaxError('Unexpected token');
    desktop.target.dispatchEvent(new Event('pointerenter'));
    mobile.target.dispatchEvent(new Event('focusin'));
    desktop.fail(cached);
    mobile.fail(cached);
    await settle();
    assert.equal(state.reloads, 0, 'neither hover may reload the page');
    errors.dispatchEvent(preloadError(cached));
    await settle();
    assert.equal(state.reloads, 1, 'the click import keeps its reload');
  });

  it('does not claim a click import that fails while the prefetch is still in flight', async () => {
    const { errors, state } = guardHarness('prefetch-inflight-test');
    const settings = failingControl(errors);
    settings.target.dispatchEvent(new Event('pointerenter'));
    settings.target.dispatchEvent(new Event('click'));
    errors.dispatchEvent(preloadError(new Error('click import 404')));
    await settle();
    assert.equal(state.reloads, 1, 'the click owns its failure');
    settings.fail(new Error('prefetch 404'));
    await settle();
    assert.equal(state.reloads, 1);
  });

  it('does not claim an unrelated import that fails while a prefetch is pending', async () => {
    const { errors, state } = guardHarness('prefetch-unrelated-test');
    const settings = failingControl(errors);
    settings.target.dispatchEvent(new Event('pointerenter'));
    // Ctrl/Cmd+K loads search through its own import while settings downloads.
    errors.dispatchEvent(preloadError(new Error('search chunk 404')));
    await settle();
    assert.equal(state.reloads, 1, 'search keeps its recovery reload');
  });

  it('keeps each overlapping prefetch claimed after another one settles', async () => {
    const { errors, state } = guardHarness('prefetch-overlap-test');
    const settings = failingControl(errors);
    const search = failingControl(errors);
    settings.target.dispatchEvent(new Event('pointerenter'));
    search.target.dispatchEvent(new Event('pointerenter'));
    settings.succeed({});
    await settle();
    search.fail(new Error('search chunk 404'));
    await settle();
    assert.equal(state.reloads, 0, 'a hover-only failure must not reload the page');
  });
});
