/**
 * Regression coverage for the Clerk UI-open retry/capture state machine
 * (`runClerkSurfaceOpen`) added to fix WORLDMONITOR-SC / WORLDMONITOR-SD.
 *
 * Clerk's `openSignIn` / `openSignUp` throw SYNCHRONOUSLY ("Clerk was not
 * loaded with Ui components") when the session layer loaded but the UI
 * component controller never attached. The old code called the Clerk method
 * unguarded, so the throw escaped as an uncaught error on every Sign In /
 * Create Account click. `runClerkSurfaceOpen` must:
 *   1. swallow the synchronous throw (no uncaught error),
 *   2. retry once on the next frame (absorb the load()-vs-mount race),
 *   3. report exactly one handled event only when the retry ALSO fails.
 *
 * The full openSignIn() path needs a browser + Clerk SDK; this exercises the
 * decoupled state machine, which is the part most likely to regress.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { runClerkSurfaceOpen, waitForClerkSurfaceOpen } from '../src/services/clerk.ts';

describe('runClerkSurfaceOpen', () => {
  it('opens once and never schedules a retry when the surface is ready', () => {
    let opens = 0;
    let retries = 0;
    let failures = 0;
    runClerkSurfaceOpen(
      () => { opens += 1; },
      () => { failures += 1; },
      () => { retries += 1; },
    );
    assert.equal(opens, 1);
    assert.equal(retries, 0);
    assert.equal(failures, 0);
  });

  it('does not let a synchronous throw escape (the WORLDMONITOR-SC/-SD crash)', () => {
    assert.doesNotThrow(() => {
      runClerkSurfaceOpen(
        () => { throw new Error('Clerk was not loaded with Ui components'); },
        () => {},
        // Never run the retry so we isolate the first-call guarantee.
        () => {},
      );
    });
  });

  it('recovers when the surface becomes ready on the retry frame — no capture', () => {
    let opens = 0;
    let failures = 0;
    runClerkSurfaceOpen(
      () => {
        opens += 1;
        if (opens === 1) throw new Error('Clerk was not loaded with Ui components');
        // second call (retry frame) succeeds — components finished mounting
      },
      () => { failures += 1; },
      (cb) => { cb(); }, // run the scheduled retry synchronously
    );
    assert.equal(opens, 2);
    assert.equal(failures, 0);
  });

  it('reports exactly one handled failure when the retry also throws', () => {
    let opens = 0;
    const captured: unknown[] = [];
    runClerkSurfaceOpen(
      () => { opens += 1; throw new Error('Clerk was not loaded with Ui components'); },
      (err) => { captured.push(err); },
      (cb) => { cb(); },
    );
    assert.equal(opens, 2); // initial + one retry
    assert.equal(captured.length, 1);
    assert.ok(captured[0] instanceof Error);
    assert.match((captured[0] as Error).message, /not loaded with Ui components/);
  });

  it('schedules the retry rather than calling open synchronously twice', () => {
    let opens = 0;
    let scheduled: (() => void) | null = null;
    runClerkSurfaceOpen(
      () => { opens += 1; throw new Error('not ready'); },
      () => {},
      (cb) => { scheduled = cb; }, // capture but do not run
    );
    assert.equal(opens, 1, 'retry must be deferred, not run inline');
    assert.equal(typeof scheduled, 'function');
  });
});

describe('waitForClerkSurfaceOpen', () => {
  it('settles false when the first open throws and the retry scheduler never runs', async () => {
    const result = await waitForClerkSurfaceOpen(
      () => { throw new Error('Clerk was not loaded with Ui components'); },
      25,
      () => {},
    );
    assert.equal(result, false);
  });

  it('does not open after the wait cap has already settled', async () => {
    let opens = 0;
    let lateRetry: (() => void) | undefined;
    const result = await waitForClerkSurfaceOpen(
      () => {
        opens += 1;
        throw new Error('not ready');
      },
      20,
      (cb) => { lateRetry = cb; },
    );
    assert.equal(result, false);
    lateRetry?.();
    assert.equal(opens, 1);
  });

  it('does not report opened until isOpen is true', async () => {
    let visible = false;
    let sawPending = false;
    const pending = waitForClerkSurfaceOpen(
      () => {},
      400,
      (cb) => { setTimeout(cb, 15); },
      { isOpen: () => visible },
    );
    const raced = await Promise.race([
      pending.then((opened) => ({ opened })),
      new Promise<{ pending: true }>((resolve) => {
        setTimeout(() => resolve({ pending: true }), 40);
      }),
    ]);
    if ('pending' in raced) {
      sawPending = true;
      visible = true;
    }
    assert.equal(sawPending, true);
    assert.equal(await pending, true);
  });

  it('returns false when open succeeds but the modal never appears', async () => {
    const result = await waitForClerkSurfaceOpen(
      () => {},
      30,
      (cb) => { setTimeout(cb, 5); },
      { isOpen: () => false },
    );
    assert.equal(result, false);
  });

  it('does not open when the signal is already aborted', async () => {
    let opens = 0;
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      waitForClerkSurfaceOpen(
        () => { opens += 1; },
        100,
        () => {},
        { signal: controller.signal },
      ),
      (error: unknown) => error instanceof Error && error.name === 'AbortError',
    );
    assert.equal(opens, 0);
  });

  it('rejects when the signal aborts before the modal is present', async () => {
    const controller = new AbortController();
    const pending = waitForClerkSurfaceOpen(
      () => {},
      400,
      (cb) => { setTimeout(cb, 15); },
      { isOpen: () => false, signal: controller.signal },
    );
    setTimeout(() => controller.abort(), 20);
    await assert.rejects(
      pending,
      (error: unknown) => error instanceof Error && error.name === 'AbortError',
    );
  });

  it('retries via setTimeout even when requestAnimationFrame never fires', async () => {
    const previousRaf = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame');
    Object.defineProperty(globalThis, 'requestAnimationFrame', {
      configurable: true,
      writable: true,
      value: () => 0,
    });
    try {
      let opens = 0;
      const opened = await waitForClerkSurfaceOpen(
        () => {
          opens += 1;
          if (opens === 1) throw new Error('not ready');
        },
        500,
      );
      assert.equal(opens, 2);
      assert.equal(opened, true);
    } finally {
      if (previousRaf) Object.defineProperty(globalThis, 'requestAnimationFrame', previousRaf);
      else delete (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
    }
  });
});

describe('reportClerkSurfaceFailure (#9396)', () => {
  it('tells the user the sign-in failed instead of silently doing nothing', async () => {
    const { reportClerkSurfaceFailure } = await import('../src/services/clerk.ts');
    const notices: string[] = [];
    const captured: string[] = [];
    reportClerkSurfaceFailure('open-sign-in', 'clerk-load-failed', new Error('origin_invalid'), {
      notify: (message) => notices.push(message),
      capture: (_action, _err, reason) => captured.push(reason),
      log: () => {},
    });
    assert.equal(notices.length, 1);
    assert.match(notices[0]!, /sign in/i);
    // Retrying cannot beat an extension or VPN that blocks Clerk's host, so the
    // notice must name that cause and a support route.
    assert.match(notices[0]!, /ad blocker, privacy extension or VPN/);
    assert.match(notices[0]!, /clerk\.worldmonitor\.app/);
    assert.match(notices[0]!, /support@worldmonitor\.app/);
    assert.deepEqual(captured, ['clerk-load-failed']);
  });

  it('tells Sentry whether our own server was reachable', async () => {
    const { reportClerkSurfaceFailure } = await import('../src/services/clerk.ts');
    const captured: unknown[] = [];
    const effects = {
      notify: () => {},
      capture: (_action: string, _err: unknown, _reason: string, serverReached?: boolean) => captured.push(serverReached),
      log: () => {},
    };
    reportClerkSurfaceFailure('open-sign-up', 'clerk-load-failed', new Error('x'), effects, false);
    reportClerkSurfaceFailure('open-sign-up', 'clerk-load-failed', new Error('x'), effects, true);
    reportClerkSurfaceFailure('open-sign-up', 'ui-components-not-ready', new Error('x'), effects);
    assert.deepEqual(captured, [false, true, undefined]);
  });

  it('names account creation for a failed sign-up', async () => {
    const { reportClerkSurfaceFailure } = await import('../src/services/clerk.ts');
    const notices: string[] = [];
    reportClerkSurfaceFailure('open-sign-up', 'ui-components-not-ready', new Error('x'), {
      notify: (message) => notices.push(message),
      capture: () => {},
      log: () => {},
    });
    assert.match(notices[0]!, /create (an )?account/i);
  });
});

describe('Clerk UMD injectScript timeout', () => {
  type FakeScript = {
    src: string;
    async: boolean;
    attrs: Record<string, string>;
    listeners: Record<string, () => void>;
    setAttribute: (k: string, v: string) => void;
    addEventListener: (type: string, fn: () => void) => void;
    remove: () => void;
  };

  function installFakeScriptDocument() {
    const inDocument: FakeScript[] = [];
    const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
    const fakeDoc = {
      createElement: () => {
        const el: FakeScript = {
          src: '',
          async: false,
          attrs: {},
          listeners: {},
          setAttribute: (k, v) => { el.attrs[k] = v; },
          addEventListener: (type, fn) => { el.listeners[type] = fn; },
          remove: () => {
            const i = inDocument.indexOf(el);
            if (i >= 0) inDocument.splice(i, 1);
          },
        };
        return el;
      },
      head: {
        appendChild: (el: FakeScript) => { inDocument.push(el); },
      },
    };
    Object.defineProperty(globalThis, 'document', { configurable: true, writable: true, value: fakeDoc });
    return {
      inDocument,
      restore: () => {
        if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
        else Reflect.deleteProperty(globalThis, 'document');
      },
    };
  }

  for (const [label, loader] of [
    ['dashboard clerk.ts', () => import('../src/services/clerk.ts')],
    ['/pro clerk.ts', () => import('../pro-test/src/services/clerk.ts')],
  ] as const) {
    // A timed-out <script> keeps downloading, and the browser still runs it
    // when it arrives, even if the tag was removed. clerk.browser.js reads its
    // key with document.querySelector('script[data-clerk-publishable-key]'),
    // so removing the tag made the late run throw "Missing publishableKey"
    // (Sentry WORLDMONITOR-1HQ, slow connections after #11771). The tag must
    // stay in the document with its attributes.
    it(`${label} rejects with TimeoutError and leaves the stalled <script> tag in the document`, async () => {
      const { injectScript } = await loader();
      const { resetInFlightClerkScriptsForTests } = await import('../shared/clerk-umd-loader.ts');
      const { inDocument, restore } = installFakeScriptDocument();
      resetInFlightClerkScriptsForTests();
      try {
        await assert.rejects(
          () => injectScript(
            'https://clerk.worldmonitor.app/npm/stalled.js',
            { 'data-clerk-publishable-key': 'pk_test_synthetic' },
            20,
          ),
          (err: unknown) => {
            assert.ok(err instanceof Error);
            assert.equal(err.name, 'TimeoutError');
            assert.match(err.message, /timed out loading/i);
            return true;
          },
        );
        // What clerk.browser.js does when the slow download finally runs.
        const tag = inDocument.find((el) => 'data-clerk-publishable-key' in el.attrs);
        assert.ok(tag, 'the timed-out tag must still be findable by its data-clerk-publishable-key attribute');
        assert.equal(tag.attrs['data-clerk-publishable-key'], 'pk_test_synthetic');
        // The late load event after the timeout is ignored, not thrown.
        assert.doesNotThrow(() => tag.listeners.load?.());
      } finally {
        resetInFlightClerkScriptsForTests();
        restore();
      }
    });

    it(`${label} reuses a timed-out in-flight <script> tag on retry instead of injecting a duplicate`, async () => {
      const { injectScript } = await loader();
      const { resetInFlightClerkScriptsForTests } = await import('../shared/clerk-umd-loader.ts');
      const { inDocument, restore } = installFakeScriptDocument();
      resetInFlightClerkScriptsForTests();
      try {
        const src = 'https://clerk.worldmonitor.app/npm/slow.js';
        await assert.rejects(
          () => injectScript(src, { 'data-clerk-publishable-key': 'pk_test_synthetic' }, 15),
          { name: 'TimeoutError' },
        );
        assert.equal(inDocument.length, 1);

        const retry = injectScript(src, { 'data-clerk-publishable-key': 'pk_test_synthetic' }, 500);
        assert.equal(inDocument.length, 1, 'retry must attach to the existing in-flight <script> tag');
        inDocument[0]!.listeners.load?.();
        await retry;
      } finally {
        resetInFlightClerkScriptsForTests();
        restore();
      }
    });

    it(`${label} clears the failed tag on late error so a subsequent retry injects a fresh <script>`, async () => {
      const { injectScript } = await loader();
      const { resetInFlightClerkScriptsForTests } = await import('../shared/clerk-umd-loader.ts');
      const { inDocument, restore } = installFakeScriptDocument();
      resetInFlightClerkScriptsForTests();
      try {
        const src = 'https://clerk.worldmonitor.app/npm/late-error.js';
        await assert.rejects(() => injectScript(src, undefined, 15), { name: 'TimeoutError' });
        assert.equal(inDocument.length, 1);

        const retry = injectScript(src, undefined, 500);
        assert.equal(inDocument.length, 1);
        inDocument[0]!.listeners.error?.();
        await assert.rejects(retry, /\[clerk\] failed to load/);
        assert.equal(inDocument.length, 0, 'failed <script> tag must be removed on error');

        const third = injectScript(src, undefined, 500);
        assert.equal(inDocument.length, 1, 'subsequent retry after error must inject a fresh <script>');
        inDocument[0]!.listeners.load?.();
        await third;
      } finally {
        resetInFlightClerkScriptsForTests();
        restore();
      }
    });
  }
});

describe('joinOrStartClerkLoad timeout-budget recovery', () => {
  it('retries once with remaining budget when joining an in-flight preload that times out', async () => {
    const { joinOrStartClerkLoad } = await import('../shared/clerk-umd-loader.ts');
    let inFlight: Promise<string> | null = null;
    const timeouts: number[] = [];

    // Preload started earlier; simulate it rejecting with TimeoutError shortly after join.
    inFlight = new Promise<string>((_resolve, reject) => {
      setTimeout(() => {
        inFlight = null;
        const err = new Error('[clerk] timed out loading');
        err.name = 'TimeoutError';
        reject(err);
      }, 20);
    });

    const result = await joinOrStartClerkLoad(
      () => inFlight,
      (timeoutMs) => {
        timeouts.push(timeoutMs);
        inFlight = Promise.resolve('loaded-on-retry');
        return inFlight;
      },
      true,
      100,
    );

    assert.equal(result, 'loaded-on-retry');
    assert.equal(timeouts.length, 1);
    assert.ok(timeouts[0]! > 0 && timeouts[0]! <= 100, `expected remaining budget in (0, 100], got ${timeouts[0]}`);
  });

  it('does not retry when freshTimeout is false or when the joined load fails with a non-TimeoutError', async () => {
    const { joinOrStartClerkLoad } = await import('../shared/clerk-umd-loader.ts');
    let startCalls = 0;

    let preloadTimeout: Promise<string> | null = Promise.reject(Object.assign(new Error('timed out'), { name: 'TimeoutError' }));
    await assert.rejects(
      () => joinOrStartClerkLoad(() => preloadTimeout, () => { startCalls += 1; return Promise.resolve('nope'); }, false, 100),
      { name: 'TimeoutError' },
    );
    assert.equal(startCalls, 0);

    let hardError: Promise<string> | null = Promise.reject(new Error('[clerk] failed to load'));
    await assert.rejects(
      () => joinOrStartClerkLoad(() => hardError, () => { startCalls += 1; return Promise.resolve('nope'); }, true, 100),
      /\[clerk\] failed to load/,
    );
    assert.equal(startCalls, 0);
  });

  it('does not retry a fresh non-joined load on TimeoutError', async () => {
    const { joinOrStartClerkLoad } = await import('../shared/clerk-umd-loader.ts');
    let startCalls = 0;
    await assert.rejects(
      () => joinOrStartClerkLoad(
        () => null,
        () => {
          startCalls += 1;
          return Promise.reject(Object.assign(new Error('timed out'), { name: 'TimeoutError' }));
        },
        true,
        50,
      ),
      { name: 'TimeoutError' },
    );
    assert.equal(startCalls, 1);
  });

  it('keeps a later eager caller waiting through an earlier eager retry timeout until its own budget expires', async () => {
    const { joinOrStartClerkLoad } = await import('../shared/clerk-umd-loader.ts');
    let inFlight: Promise<string> | null = null;
    const retryTimeouts: number[] = [];

    const makeTimeout = () => Object.assign(new Error('[clerk] timed out loading'), { name: 'TimeoutError' });
    const startWithTimeout = (ms: number, resolveAtMs?: number) => {
      const p = new Promise<string>((resolve, reject) => {
        if (resolveAtMs !== undefined && resolveAtMs <= ms) {
          setTimeout(() => resolve('loaded-for-second-caller'), resolveAtMs);
        } else {
          setTimeout(() => {
            if (inFlight === p) inFlight = null;
            reject(makeTimeout());
          }, ms);
        }
      });
      inFlight = p;
      return p;
    };

    // Background preload starts at t=0 (times out at 40ms).
    const preload = joinOrStartClerkLoad(() => inFlight, (ms) => startWithTimeout(ms), false, 40);
    const preloadRejection = assert.rejects(preload, { name: 'TimeoutError' });
    // First eager caller joins at ~10ms (budget 45ms -> expires ~55ms).
    await new Promise((r) => setTimeout(r, 10));
    const firstEager = joinOrStartClerkLoad(
      () => inFlight,
      (ms) => {
        retryTimeouts.push(ms);
        return startWithTimeout(ms);
      },
      true,
      45,
    );
    const firstEagerRejection = assert.rejects(firstEager, { name: 'TimeoutError' });
    // Second eager caller joins at ~32ms (budget 90ms -> expires ~122ms).
    await new Promise((r) => setTimeout(r, 22));
    const secondEager = joinOrStartClerkLoad(
      () => inFlight,
      (ms) => {
        retryTimeouts.push(ms);
        // Scripts arrive 20ms into the second retry (~75ms total), well inside secondEager's budget.
        return startWithTimeout(ms, 20);
      },
      true,
      90,
    );

    await preloadRejection;
    await firstEagerRejection;
    assert.equal(await secondEager, 'loaded-for-second-caller');
    assert.equal(retryTimeouts.length, 2);
  });

  it('bounds a joining caller to its own timeoutMs even when the shared load has a longer timeout', async () => {
    const { joinOrStartClerkLoad } = await import('../shared/clerk-umd-loader.ts');
    let settledShared = false;
    const shared = new Promise<string>((resolve) => {
      setTimeout(() => {
        settledShared = true;
        resolve('slow-shared');
      }, 150);
    });

    await assert.rejects(
      () => joinOrStartClerkLoad(() => shared, () => shared, true, 25),
      { name: 'TimeoutError' },
    );
    assert.equal(settledShared, false, 'joining caller must reject at its own 25ms deadline without waiting 150ms');
    await shared;
  });
});

describe('toDashboardAuthUnavailableReason & auth-unavailable DOM bridge', () => {
  it('maps every dashboard failure reason arm accurately without mislabeling escape hatches', async () => {
    const { toDashboardAuthUnavailableReason } = await import('../src/services/clerk.ts');
    assert.equal(
      toDashboardAuthUnavailableReason('desktop-browser-sign-in', new Error('relay failed')),
      'desktop_sign_in_failed',
    );
    assert.equal(
      toDashboardAuthUnavailableReason('ui-components-not-ready', new Error('not ready')),
      'auth_open_failed',
    );
    assert.equal(
      toDashboardAuthUnavailableReason('sign-up-escape', new Error('modal open threw')),
      'auth_open_failed',
    );
    assert.equal(
      toDashboardAuthUnavailableReason('sign-in-escape', new Error('modal open threw')),
      'auth_open_failed',
    );
    assert.equal(
      toDashboardAuthUnavailableReason('clerk-load-failed', new DOMException('timed out', 'TimeoutError')),
      'clerk_load_timeout',
    );
    assert.equal(
      toDashboardAuthUnavailableReason('clerk-load-failed', new DOMException('aborted', 'AbortError')),
      'clerk_load_timeout',
    );
    assert.equal(
      toDashboardAuthUnavailableReason('clerk-load-failed', new Error('[clerk] failed to load')),
      'clerk_load_failed',
    );
  });

  it('bridges reportClerkSurfaceFailure -> wm:auth-unavailable -> analytics, suppresses CN WebViews, and dedupes per session', async () => {
    const { reportClerkSurfaceFailure } = await import('../src/services/clerk.ts');
    const { AUTH_UNAVAILABLE_DOM_EVENT, AUTH_UNAVAILABLE_EVENT } = await import('../shared/checkout-unavailable-telemetry.ts');
    const { handleAuthUnavailableDomEvent, resetAuthUnavailableDedupeForTesting } = await import('../src/services/analytics.ts');

    const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const tracked: Array<{ event: string; payload: Record<string, unknown> }> = [];
    const dispatched: Event[] = [];

    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        umami: {
          track: (event: string, payload: Record<string, unknown>) => {
            tracked.push({ event, payload });
          },
        },
        dispatchEvent: (event: Event) => {
          dispatched.push(event);
          if (event.type === AUTH_UNAVAILABLE_DOM_EVENT) handleAuthUnavailableDomEvent(event);
          return true;
        },
      },
    });
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/140.0.0.0 Safari/537.36' },
    });

    try {
      resetAuthUnavailableDedupeForTesting();

      // 1. Valid interactive sign-in failure dispatches typed DOM event and reaches analytics once.
      reportClerkSurfaceFailure('open-sign-in', 'clerk-load-failed', new DOMException('timed out', 'TimeoutError'));
      // 2. Repeated rage-click for the same reason in the same session is deduplicated.
      reportClerkSurfaceFailure('open-sign-in', 'clerk-load-failed', new DOMException('timed out', 'TimeoutError'));
      // 3. Distinct reason (escape open failure) still emits once with `auth_open_failed`.
      reportClerkSurfaceFailure('open-sign-in', 'sign-up-escape', new Error('not ready'));
      // 4. Malformed / invalid DOM event detail is ignored safely.
      handleAuthUnavailableDomEvent(new CustomEvent(AUTH_UNAVAILABLE_DOM_EVENT, {
        detail: { reason: 'not_a_real_reason', action: 'open-sign-in' },
      }));
      handleAuthUnavailableDomEvent(new CustomEvent(AUTH_UNAVAILABLE_DOM_EVENT, {
        detail: { reason: 'clerk_load_failed', action: 'mount-sign-up' },
      }));

      assert.equal(dispatched.length, 3);
      assert.deepEqual(tracked, [
        {
          event: AUTH_UNAVAILABLE_EVENT,
          payload: { surface: 'dashboard', reason: 'clerk_load_timeout', action: 'open-sign-in' },
        },
        {
          event: AUTH_UNAVAILABLE_EVENT,
          payload: { surface: 'dashboard', reason: 'auth_open_failed', action: 'open-sign-in' },
        },
      ]);

      // In-app browsers suppress CDN errors and timeouts, but still report blocked site data.
      resetAuthUnavailableDedupeForTesting();
      tracked.length = 0;
      dispatched.length = 0;
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        writable: true,
        value: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) MicroMessenger/8.0.50' },
      });
      reportClerkSurfaceFailure('open-sign-in', 'clerk-load-failed', new Error('[clerk] failed to load'));
      reportClerkSurfaceFailure('open-sign-in', 'clerk-load-failed', new DOMException('timed out', 'TimeoutError'));
      assert.equal(dispatched.length, 0);
      assert.equal(tracked.length, 0);
      const { SiteDataBlockedError } = await import('../shared/clerk-umd-loader.ts');
      reportClerkSurfaceFailure('open-sign-in', 'clerk-load-failed', new SiteDataBlockedError('blocked'));
      assert.equal(dispatched.length, 1);
      assert.deepEqual(tracked, [{
        event: AUTH_UNAVAILABLE_EVENT,
        payload: { surface: 'dashboard', reason: 'site_data_blocked', action: 'open-sign-in' },
      }]);
    } finally {
      resetAuthUnavailableDedupeForTesting();
      if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
      else Reflect.deleteProperty(globalThis, 'window');
      if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav);
      else Reflect.deleteProperty(globalThis, 'navigator');
    }
  });
});
