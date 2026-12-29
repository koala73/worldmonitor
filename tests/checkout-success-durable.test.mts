/**
 * Durable checkout-success delivery (#4934 round-2 F2).
 *
 * The entitlement watcher reloads the dashboard the moment Pro lands —
 * often before the deferred Umami queue flushes, which would silently drop
 * the terminal funnel event. Contract under test:
 *
 *   1. delivered normally → the sessionStorage marker is cleared, so a
 *      later boot replays nothing (no double-count);
 *   2. reload before delivery → the marker survives, and
 *      replayPendingCheckoutSuccess() re-emits the event (replayed:true);
 *   3. replay after successful delivery is a no-op.
 */
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

const PENDING_KEY = 'wm-checkout-success-pending';

class MemoryStorage {
  private readonly store = new Map<string, string>();
  getItem(key: string): string | null {
    return this.store.has(key) ? (this.store.get(key) as string) : null;
  }
  setItem(key: string, value: string): void {
    this.store.set(key, String(value));
  }
  removeItem(key: string): void {
    this.store.delete(key);
  }
}

type TrackedCall = { name: string; data?: Record<string, unknown> };

function installWindow(
  storage: MemoryStorage,
  opts: { withUmami: boolean; receipts?: boolean },
): TrackedCall[] {
  const calls: TrackedCall[] = [];
  const fakeWindow: Record<string, unknown> = { sessionStorage: storage };
  if (opts.withUmami) {
    if (opts.receipts) fakeWindow.fetch = async (_url: unknown, init: RequestInit) => {
      const { name, data } = JSON.parse(String(init.body)).payload;
      calls.push({ name, data });
      return Response.json({ cache: 'c', sessionId: 's', visitId: 'v' });
    };
    fakeWindow.umami = {
      track: (name: string, data?: Record<string, unknown>) => {
        if (!opts.receipts) calls.push({ name, data });
        if (opts.receipts) return window.fetch('https://abacus.worldmonitor.app/api/send', {
          method: 'POST', body: JSON.stringify({ type: 'event', payload: { name, data } }),
        });
      },
      identify: () => {},
    };
  }
  Object.defineProperty(globalThis, 'window', { configurable: true, value: fakeWindow });
  return calls;
}

describe('checkout-start product bucketing (#4934 round-4 F2)', () => {
  afterEach(() => {
    delete (globalThis as { window?: unknown }).window;
  });

  it('collapses unknown product ids to "unknown" and passes known ids through', async () => {
    const analytics = await import('../src/services/analytics.ts');
    analytics.resetAnalyticsForTesting();
    const calls = installWindow(new MemoryStorage(), { withUmami: true });

    analytics.trackCheckoutStart('pdt_evil_injected_via_url', true, 'dashboard-resume');
    analytics.trackCheckoutStart('pdt_0Nbtt71uObulf7fGXhQup', true);

    assert.equal(calls[0]!.data!.productId, 'unknown', 'crafted id must not reach analytics verbatim');
    assert.equal(calls[1]!.data!.productId, 'pdt_0Nbtt71uObulf7fGXhQup', 'catalog id must pass through');
  });
});

describe('/pro funnel replay across the Dodo redirect (#4934 rounds 5+6)', () => {
  afterEach(() => {
    delete (globalThis as { window?: unknown }).window;
  });

  it('never replays checkout actions taken while opted out after opt-in and reload', async (t) => {
    const analytics = await import('../src/services/analytics.ts');
    analytics.resetAnalyticsForTesting();
    const storage = new MemoryStorage();
    const preferences = new MemoryStorage();
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: preferences });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
      else Reflect.deleteProperty(globalThis, 'localStorage');
    });
    preferences.setItem(analytics.ANALYTICS_OPT_OUT_KEY, '1');
    const calls = installWindow(storage, { withUmami: true });
    analytics.trackCheckoutStart('unknown', true);
    analytics.trackCheckoutHandoff('unknown');
    analytics.trackHostedCheckoutReturn('pending', true);
    assert.deepEqual(calls, []);
    assert.equal(storage.getItem('wm-conversion-pending'), null);

    preferences.setItem(analytics.ANALYTICS_OPT_OUT_KEY, '0');
    analytics.resetAnalyticsForTesting();
    const replay = installWindow(storage, { withUmami: true });
    analytics.replayPendingConversionEvents();
    assert.deepEqual(replay, []);
  });

  it('keeps checkout markers when a tracker resolves without an observable write', async () => {
    const analytics = await import('../src/services/analytics.ts');
    analytics.resetAnalyticsForTesting();
    const storage = new MemoryStorage();
    installWindow(storage, { withUmami: true });
    const key = 'wm-pro-funnel-pending';
    const entry = { event: 'checkout-handoff', data: { productId: 'unknown', surface: 'pro-page' } };
    storage.setItem(key, JSON.stringify([entry]));
    analytics.replayPendingProFunnelEvents();
    analytics.trackCheckoutHandoff('unknown');
    analytics.trackHostedCheckoutReturn('pending', true);
    assert.deepEqual(JSON.parse(storage.getItem(key)!), [entry]);
    assert.equal(JSON.parse(storage.getItem('wm-conversion-pending')!).length, 2);
  });

  it('reserves ten starts when repeated handoffs fill their own slots', async () => {
    const { persistFunnelEventForReplay, acknowledgeProFunnel } = await import('../shared/pro-funnel-replay.ts');
    const storage = new MemoryStorage();
    installWindow(storage, { withUmami: false });
    const data = { productId: 'unknown', surface: 'pro-page' };
    for (let i = 0; i < 10; i++) persistFunnelEventForReplay('checkout-start', data);
    const ids = Array.from({ length: 12 }, () => persistFunnelEventForReplay('checkout-handoff', data));
    acknowledgeProFunnel('checkout-handoff', { ...data, _wmEntry: ids[0] });
    assert.equal(JSON.parse(storage.getItem('wm-pro-funnel-pending')!).length, 20);
    acknowledgeProFunnel('checkout-handoff', { ...data, _wmEntry: ids[11] });
    const entries = JSON.parse(storage.getItem('wm-pro-funnel-pending')!);
    assert.equal(entries.length, 19);
    assert.equal(entries.at(-1).id, ids[10]);
    assert.equal(entries.filter((entry: { event: string }) => entry.event === 'checkout-start').length, 10);
  });

  it('does not clear a newer hosted return when an evicted return receives a late receipt', async () => {
    const analytics = await import('../src/services/analytics.ts');
    analytics.resetAnalyticsForTesting();
    const storage = new MemoryStorage();
    installWindow(storage, { withUmami: true, receipts: true });
    analytics.trackHostedCheckoutReturn('pending', true);
    const newer = { event: 'checkout-hosted-return', data: { outcome: 'success', providerReferrer: true } };
    storage.setItem('wm-conversion-pending', JSON.stringify([newer]));
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(JSON.parse(storage.getItem('wm-conversion-pending')!), [newer]);
  });

  it('retains all five identical replacements after the evicted send receives a receipt', async () => {
    const analytics = await import('../src/services/analytics.ts');
    analytics.resetAnalyticsForTesting();
    const storage = new MemoryStorage();
    installWindow(storage, { withUmami: true, receipts: true });
    analytics.trackHostedCheckoutReturn('pending', true);
    delete (window as { umami?: unknown }).umami;
    for (let i = 0; i < 5; i++) analytics.trackHostedCheckoutReturn('pending', true);
    const before = storage.getItem('wm-conversion-pending')!;
    assert.equal(JSON.parse(before).length, 5);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(storage.getItem('wm-conversion-pending'), before);
  });

  it('keeps the five existing conversion slots when handoffs and returns accumulate', async () => {
    const analytics = await import('../src/services/analytics.ts');
    analytics.resetAnalyticsForTesting();
    const storage = new MemoryStorage();
    installWindow(storage, { withUmami: false });
    for (let i = 0; i < 5; i++) analytics.trackCheckoutStart('unknown', true);
    for (let i = 0; i < 4; i++) {
      analytics.trackCheckoutHandoff('unknown');
      analytics.trackHostedCheckoutReturn('pending', false);
    }
    const items = JSON.parse(storage.getItem('wm-conversion-pending')!);
    assert.equal(items.length, 10);
    assert.equal(items.filter((item: { event: string }) => item.event === 'checkout-start').length, 5);
  });

  it('retains dashboard handoff and hosted return until the next boot delivers them once', async () => {
    const analytics = await import('../src/services/analytics.ts');
    const storage = new MemoryStorage();
    analytics.resetAnalyticsForTesting();
    installWindow(storage, { withUmami: false });
    analytics.trackCheckoutHandoff('crafted');
    analytics.trackHostedCheckoutReturn('pending', true);
    analytics.resetAnalyticsForTesting();
    const calls = installWindow(storage, { withUmami: true, receipts: true });
    analytics.replayPendingConversionEvents();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(storage.getItem('wm-conversion-pending'), null);
    analytics.replayPendingConversionEvents();
    assert.deepEqual(calls, [
      { name: 'checkout-handoff', data: { productId: 'unknown', surface: 'dashboard', replayed: true } },
      { name: 'checkout-hosted-return', data: { outcome: 'pending', providerReferrer: true, replayed: true } },
    ]);
  });

  it('replays sanitized events and clears the marker ON DELIVERY (tracker present)', async () => {
    const analytics = await import('../src/services/analytics.ts');
    analytics.resetAnalyticsForTesting();
    const storage = new MemoryStorage();
    storage.setItem('wm-pro-funnel-pending', JSON.stringify([
      { event: 'checkout-start', data: { productId: 'pdt_0Nbtt71uObulf7fGXhQup', surface: 'pro-resume', authed: true, authArm: 'signup' } },
      { event: 'checkout-start', data: { productId: 'pdt_crafted_junk', surface: 'nonsense', authed: 'yes' } },
      { event: 'checkout-handoff', data: { productId: 'untrusted', vw: 'phone', extra: 'drop', authArm: 'chooser' } },
      { event: 'totally-made-up-event', data: { productId: 'x' } },
      'garbage-entry',
    ]));
    const calls = installWindow(storage, { withUmami: true, receipts: true });

    analytics.replayPendingProFunnelEvents();
    await new Promise<void>(resolve => setImmediate(resolve));

    assert.deepEqual(calls, [
      {
        name: 'checkout-start',
        data: { productId: 'pdt_0Nbtt71uObulf7fGXhQup', surface: 'pro-resume', authed: true, replayed: true },
      },
      {
        name: 'checkout-start',
        data: { productId: 'unknown', surface: 'pro-page', authed: true, replayed: true },
      },
      {
        name: 'checkout-handoff',
        data: { productId: 'unknown', surface: 'pro-page', vw: 'phone', replayed: true },
      },
    ], 'unknown events dropped; crafted fields collapsed to closed vocabularies');
    assert.equal(storage.getItem('wm-pro-funnel-pending'), null,
      'marker must clear once a replayed event actually delivers');
  });

  it('survives a pre-delivery reload: marker persists (sanitized) until delivery (round-6)', async () => {
    const analytics = await import('../src/services/analytics.ts');
    analytics.resetAnalyticsForTesting();
    const storage = new MemoryStorage();
    storage.setItem('wm-pro-funnel-pending', JSON.stringify([
      { event: 'checkout-start', data: { productId: 'pdt_crafted_junk', surface: 'pro-resume', authed: true } },
      { event: 'not-a-real-event', data: {} },
    ]));
    // Tracker NOT loaded yet — replay can only queue in memory.
    installWindow(storage, { withUmami: false });
    analytics.replayPendingProFunnelEvents();

    const persisted = JSON.parse(storage.getItem('wm-pro-funnel-pending') ?? 'null');
    assert.deepEqual(persisted, [
      { event: 'checkout-start', data: { productId: 'unknown', surface: 'pro-resume', authed: true } },
    ], 'marker must survive pre-delivery, rewritten to the sanitized survivors only');

    // Entitlement-watcher reload: in-memory queue dies, storage survives.
    analytics.resetAnalyticsForTesting();
    const calls = installWindow(storage, { withUmami: true, receipts: true });
    analytics.replayPendingProFunnelEvents();
    await new Promise<void>(resolve => setImmediate(resolve));

    assert.deepEqual(calls, [
      { name: 'checkout-start', data: { productId: 'unknown', surface: 'pro-resume', authed: true, replayed: true } },
    ], 'the reload must retry the replay, not drop it');
    assert.equal(storage.getItem('wm-pro-funnel-pending'), null, 'marker clears after the retry delivers');
  });

  it('keeps a boolean newAccount and drops any other value', async () => {
    const analytics = await import('../src/services/analytics.ts');
    analytics.resetAnalyticsForTesting();
    const storage = new MemoryStorage();
    storage.setItem('wm-pro-funnel-pending', JSON.stringify([
      { event: 'checkout-start', data: { productId: 'pdt_0Nbtt71uObulf7fGXhQup', surface: 'pro-resume', authed: true, newAccount: true } },
      { event: 'checkout-start', data: { productId: 'pdt_0Nbtt71uObulf7fGXhQup', surface: 'pro-resume', authed: true, newAccount: false } },
      { event: 'checkout-start', data: { productId: 'pdt_0Nbtt71uObulf7fGXhQup', surface: 'pro-resume', authed: true, newAccount: 'true' } },
    ]));
    const calls = installWindow(storage, { withUmami: true });

    analytics.replayPendingProFunnelEvents();

    assert.deepEqual(calls.map((call) => call.data?.newAccount), [true, false, undefined]);
    assert.equal('newAccount' in (calls[2]?.data ?? {}), false, 'a non-boolean newAccount must not reach analytics');
  });

  it('is a no-op on ordinary boots and clears malformed/unreplayable storage', async () => {
    const analytics = await import('../src/services/analytics.ts');
    analytics.resetAnalyticsForTesting();
    const empty = new MemoryStorage();
    const noCalls = installWindow(empty, { withUmami: true });
    analytics.replayPendingProFunnelEvents();
    assert.deepEqual(noCalls, []);

    analytics.resetAnalyticsForTesting();
    const malformed = new MemoryStorage();
    malformed.setItem('wm-pro-funnel-pending', '{not json');
    const stillNoCalls = installWindow(malformed, { withUmami: true });
    analytics.replayPendingProFunnelEvents();
    assert.deepEqual(stillNoCalls, []);
    assert.equal(malformed.getItem('wm-pro-funnel-pending'), null,
      'unreplayable payload must be cleared so it cannot loop');
  });
});

describe('durable checkout-success', () => {
  afterEach(() => {
    delete (globalThis as { window?: unknown }).window;
  });

  it('clears the marker on actual delivery, so nothing replays later', async () => {
    const analytics = await import('../src/services/analytics.ts');
    analytics.resetAnalyticsForTesting();
    const storage = new MemoryStorage();
    const calls = installWindow(storage, { withUmami: true });

    analytics.trackCheckoutSuccess('url-return');
    assert.deepEqual(calls, [{ name: 'checkout-success', data: { source: 'url-return' } }]);
    assert.equal(storage.getItem(PENDING_KEY), null, 'marker must clear on delivery');

    // Simulated later boot: replay must be a no-op.
    analytics.resetAnalyticsForTesting();
    const laterCalls = installWindow(storage, { withUmami: true });
    analytics.replayPendingCheckoutSuccess();
    assert.deepEqual(laterCalls, [], 'delivered event must not be double-counted');
  });

  it('replays the event on the next boot when a reload beat the queue flush', async () => {
    const analytics = await import('../src/services/analytics.ts');
    analytics.resetAnalyticsForTesting();
    const storage = new MemoryStorage();
    // No umami yet — the tracker had not loaded when the reload happened.
    installWindow(storage, { withUmami: false });

    analytics.trackCheckoutSuccess('url-return');
    assert.equal(storage.getItem(PENDING_KEY), 'url-return', 'marker must persist until delivery');

    // Reload: in-memory queue is gone, sessionStorage survives in the tab.
    analytics.resetAnalyticsForTesting();
    const calls = installWindow(storage, { withUmami: true });
    analytics.replayPendingCheckoutSuccess();

    assert.deepEqual(calls, [
      { name: 'checkout-success', data: { source: 'url-return', replayed: true } },
    ]);
    assert.equal(storage.getItem(PENDING_KEY), null, 'marker must clear once the replay delivers');
  });
});

describe('durable mission return', () => {
  afterEach(() => {
    delete (globalThis as { window?: unknown }).window;
  });

  it('replays after a reload and clears only after delivery', async () => {
    const analytics = await import('../src/services/analytics.ts');
    const returns = await import('../src/services/checkout-return-state.ts');
    analytics.resetAnalyticsForTesting();
    const storage = new MemoryStorage();
    installWindow(storage, { withUmami: false });
    returns.armCheckoutReturnState({
      eventSurface: 'mission-preview',
      origin: {
        kind: 'mission-preview',
        missionId: 'energy-security',
        panelKey: 'pipeline-status',
      },
    }, 'url-return');

    analytics.replayPendingMissionReturn();
    assert.equal(returns.loadCheckoutReturnState()?.delivery.missionReturn, 'pending');

    analytics.resetAnalyticsForTesting();
    const calls = installWindow(storage, { withUmami: true });
    analytics.replayPendingMissionReturn();

    assert.deepEqual(calls, [{
      name: 'mission-returned-after-purchase',
      data: {
        variant: 'full',
        deviceClass: 'desktop',
        missionId: 'energy-security',
        panelKey: 'pipeline-status',
        surface: 'mission-preview',
      },
    }]);
    assert.equal(returns.loadCheckoutReturnState()?.delivery.missionReturn, 'settled');
    assert.equal(returns.loadCheckoutReturnState()?.delivery.panelFocus, 'pending');
  });
});
