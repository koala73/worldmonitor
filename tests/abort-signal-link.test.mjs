import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { anyAbortSignal, linkAbortSignals } from '../shared/abort-signal.js';

function countingSignal() {
  const controller = new AbortController();
  let listeners = 0;
  const add = controller.signal.addEventListener.bind(controller.signal);
  const remove = controller.signal.removeEventListener.bind(controller.signal);
  controller.signal.addEventListener = (...args) => { listeners++; return add(...args); };
  controller.signal.removeEventListener = (...args) => { listeners--; return remove(...args); };
  return { controller, listeners: () => listeners };
}

describe('linkAbortSignals', () => {
  it('aborts with the reason of whichever source aborts first', () => {
    const a = new AbortController();
    const b = new AbortController();
    const { signal } = linkAbortSignals([a.signal, b.signal]);
    assert.equal(signal.aborted, false);
    const reason = new Error('caller cancelled');
    b.abort(reason);
    assert.equal(signal.aborted, true);
    assert.equal(signal.reason, reason);
    a.abort(new Error('later'));
    assert.equal(signal.reason, reason);
  });

  it('keeps a timeout source reporting as a TimeoutError', async () => {
    const caller = new AbortController();
    const { signal } = linkAbortSignals([AbortSignal.timeout(5), caller.signal]);
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    assert.equal(signal.reason?.name, 'TimeoutError');
  });

  it('returns an already-aborted source as is', () => {
    const live = countingSignal();
    const reason = new Error('gone');
    const { signal } = linkAbortSignals([live.controller.signal, AbortSignal.abort(reason)]);
    assert.equal(signal.aborted, true);
    assert.equal(signal.reason, reason);
    assert.equal(live.listeners(), 0);
  });

  it('skips missing sources and passes a lone source through', () => {
    const only = new AbortController();
    assert.equal(linkAbortSignals([undefined, only.signal, null]).signal, only.signal);
  });

  it('release removes its listeners and stops later aborts from reaching the linked signal', () => {
    const a = countingSignal();
    const b = countingSignal();
    const { signal, release } = linkAbortSignals([a.controller.signal, b.controller.signal]);
    assert.equal(a.listeners(), 1);
    assert.equal(b.listeners(), 1);
    release();
    release();
    assert.equal(a.listeners(), 0);
    assert.equal(b.listeners(), 0);
    a.controller.abort();
    assert.equal(signal.aborted, false);
  });

  it('an abort removes the listeners from the other sources', () => {
    const a = countingSignal();
    const b = countingSignal();
    linkAbortSignals([a.controller.signal, b.controller.signal]);
    a.controller.abort();
    assert.equal(b.listeners(), 0);
  });

  it('never calls AbortSignal.any', () => {
    const original = AbortSignal.any;
    AbortSignal.any = () => { throw new Error('AbortSignal.any was called'); };
    try {
      const a = new AbortController();
      const signal = anyAbortSignal([a.signal, AbortSignal.timeout(60_000)]);
      a.abort();
      assert.equal(signal.aborted, true);
    } finally {
      AbortSignal.any = original;
    }
  });
});
