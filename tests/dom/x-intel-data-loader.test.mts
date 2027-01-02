import { describe, expect, it, vi } from 'vitest';
import type { AppContext } from '@/app/app-context';
import type { XFeedResponse } from '@/services/x-intel';

const mocks = vi.hoisted(() => ({
  fetchXFeed: vi.fn(),
  getHydratedData: vi.fn(),
}));

vi.mock('@/services/x-intel', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/x-intel')>(),
  fetchXFeed: mocks.fetchXFeed,
}));

vi.mock('@/services/bootstrap', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/bootstrap')>(),
  getHydratedData: mocks.getHydratedData,
}));

vi.mock('@/services/panel-gating', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/panel-gating')>(),
  hasPremiumAccess: () => true,
}));

// #6677: the first test in this file used to pay for the data-loader module
// graph's transform (data-loader.ts plus the i18n locale glob and generated
// clients) inside its testTimeout, because every case reaches the graph through
// an `await import()` in the test body and the first one to run bears the cost.
// Measured on a quiet machine that first case took 1637ms against the other
// three at 1-3ms; under load it scales past the budget and fails while the rest
// stay instant. Importing the graph at module scope moves the transform into
// the file's import phase, which vitest does not bill to any testTimeout, and
// leaves the in-test imports as cache hits. Same treatment as
// firms-timeout-lock-recovery, global-procurement-data-loader and
// data-loader-digest-coverage.
await import('@/app/data-loader');

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((onResolve) => { resolve = onResolve; });
  return { promise, resolve };
}

const feed = (count: number): XFeedResponse => ({
  source: 'x', earlySignal: true, enabled: true, count, updatedAt: new Date().toISOString(), items: [],
});

describe('X feed DataLoader lifecycle', () => {
  it('hydrates immediately and ignores a late live result after teardown', async () => {
    const panel = { setData: vi.fn() };
    const ctx = { panels: { 'x-intel': panel }, isDestroyed: false } as unknown as AppContext;
    const live = deferred<XFeedResponse>();
    mocks.getHydratedData.mockReset();
    mocks.getHydratedData.mockReturnValue(feed(1));
    mocks.fetchXFeed.mockReset();
    mocks.fetchXFeed.mockImplementationOnce((_limit, signal: AbortSignal) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      live.promise.then(resolve, reject);
    }));
    const { DataLoaderManager } = await import('@/app/data-loader');
    const loader = new DataLoaderManager(ctx, {
      renderCriticalBanner: () => undefined,
      refreshOpenCountryBrief: () => undefined,
    });

    const load = loader.loadXIntel();
    expect(panel.setData).toHaveBeenCalledTimes(1);
    expect(panel.setData).toHaveBeenCalledWith(expect.objectContaining({ count: 1 }));
    ctx.isDestroyed = true;
    loader.destroy();
    live.resolve(feed(2));
    await load;

    expect(panel.setData).toHaveBeenCalledTimes(1);
  });

  it('keeps hydrated X panel data when the live fetch fails', async () => {
    const panel = { setData: vi.fn() };
    const ctx = { panels: { 'x-intel': panel }, isDestroyed: false } as unknown as AppContext;
    mocks.getHydratedData.mockReset();
    mocks.getHydratedData.mockReturnValue(feed(3));
    mocks.fetchXFeed.mockReset();
    mocks.fetchXFeed.mockRejectedValueOnce(new Error('network down'));
    const { DataLoaderManager } = await import('@/app/data-loader');
    const loader = new DataLoaderManager(ctx, {
      renderCriticalBanner: () => undefined,
      refreshOpenCountryBrief: () => undefined,
    });

    await loader.loadXIntel();

    expect(panel.setData).toHaveBeenCalledTimes(1);
    expect(panel.setData).toHaveBeenCalledWith(expect.objectContaining({ count: 3, enabled: true }));
  });

  it('does not render expired hydrated post bodies after a live failure', async () => {
    const panel = { setData: vi.fn(), showError: vi.fn() };
    const ctx = { panels: { 'x-intel': panel }, isDestroyed: false } as unknown as AppContext;
    mocks.getHydratedData.mockReset();
    mocks.getHydratedData.mockReturnValue({
      ...feed(1),
      updatedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
      items: [{ id: 'old', text: 'possibly deleted body' }],
    });
    mocks.fetchXFeed.mockReset();
    mocks.fetchXFeed.mockRejectedValueOnce(new Error('network down'));
    const { DataLoaderManager } = await import('@/app/data-loader');
    const loader = new DataLoaderManager(ctx, {
      renderCriticalBanner: () => undefined,
      refreshOpenCountryBrief: () => undefined,
    });

    await loader.loadXIntel();

    // The load-bearing assertion: an expired hydrated body must never reach the
    // panel. Asserted directly now, rather than inferred from the shape of a
    // blanking setData call.
    expect(panel.setData).not.toHaveBeenCalled();
    expect(JSON.stringify(panel.setData.mock.calls)).not.toContain('possibly deleted body');
    // Nothing good was ever rendered, so the failure must surface rather than
    // leave the panel stuck on its loading state.
    expect(panel.showError).toHaveBeenCalledTimes(1);
  });

  it('keeps a good live render when a later fetch fails, instead of blanking it', async () => {
    const panel = { setData: vi.fn(), showError: vi.fn() };
    const ctx = { panels: { 'x-intel': panel }, isDestroyed: false } as unknown as AppContext;
    mocks.getHydratedData.mockReset();
    mocks.getHydratedData.mockReturnValue(undefined);
    mocks.fetchXFeed.mockReset();
    mocks.fetchXFeed.mockResolvedValueOnce(feed(4));
    const { DataLoaderManager } = await import('@/app/data-loader');
    const loader = new DataLoaderManager(ctx, {
      renderCriticalBanner: () => undefined,
      refreshOpenCountryBrief: () => undefined,
    });

    await loader.loadXIntel();
    expect(panel.setData).toHaveBeenCalledWith(expect.objectContaining({ count: 4 }));

    // A transient failure on the NEXT poll must not wipe the good posts. The old
    // code called setData({ enabled: false, items: [] }) here, which rendered the
    // permanent "relay disabled" copy over live data after a single 502.
    mocks.fetchXFeed.mockRejectedValueOnce(new Error('network down'));
    await loader.loadXIntel();

    expect(panel.setData).toHaveBeenCalledTimes(1);
    expect(panel.showError).not.toHaveBeenCalled();
  });

  it('says updates are paused when refreshes keep failing past the freshness limit', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2027-01-02T08:00:00Z') });
    try {
      const { XIntelPanel } = await import('@/components/XIntelPanel');
      const panel = new XIntelPanel();
      const setContentNodes = vi.spyOn(panel as unknown as { setContentNodes: () => void }, 'setContentNodes');
      const text = () => panel.getElement().textContent ?? '';
      const ctx = { panels: { 'x-intel': panel }, isDestroyed: false } as unknown as AppContext;
      mocks.getHydratedData.mockReset();
      mocks.getHydratedData.mockReturnValue(undefined);
      mocks.fetchXFeed.mockReset();
      mocks.fetchXFeed.mockResolvedValueOnce({
        ...feed(1),
        items: [{
          id: '1', source: 'x', account: 'a', accountTitle: 'A', url: 'https://x.com/a/status/1',
          ts: new Date().toISOString(), text: 'kept post', topic: 'breaking', tags: [], earlySignal: true,
        }],
      });
      const { DataLoaderManager } = await import('@/app/data-loader');
      const loader = new DataLoaderManager(ctx, {
        renderCriticalBanner: () => undefined,
        refreshOpenCountryBrief: () => undefined,
      });
      await loader.loadXIntel();
      const pausedText = 'components.xIntel.updatesPausedWithTime';
      expect(text()).toContain('kept post');

      mocks.fetchXFeed.mockRejectedValue(new Error('network down'));
      const renders = setContentNodes.mock.calls.length;
      vi.setSystemTime(Date.parse('2027-01-02T08:15:00Z'));
      await loader.loadXIntel();
      expect(text()).not.toContain(pausedText);
      expect(setContentNodes.mock.calls.length, 'an unchanged notice must not rebuild the list').toBe(renders);

      vi.setSystemTime(Date.parse('2027-01-02T08:46:00Z'));
      await loader.loadXIntel();
      expect(text()).toContain(pausedText);
      expect(text()).toContain('kept post');
      panel.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('says updates are paused when a restarted relay has lost the last update time', async () => {
    const { XIntelPanel } = await import('@/components/XIntelPanel');
    const panel = new XIntelPanel();
    const text = () => panel.getElement().textContent ?? '';
    const openTab = (topic: string) => panel.getElement().querySelector<HTMLElement>(`[data-topic-id="${topic}"]`)?.click();

    openTab('breaking');
    expect(text(), 'nothing has loaded yet, so there is no outage to report').not.toContain('updatesPaused');

    panel.setData({ ...feed(0), updatedAt: null, lastHealthyAt: null, degraded: true });
    expect(text()).toContain('components.xIntel.updatesPaused');
    expect(text()).not.toContain('degradedResults');
    panel.destroy();
  });
});
