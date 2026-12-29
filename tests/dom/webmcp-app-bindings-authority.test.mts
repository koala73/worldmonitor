import { describe, expect, it, vi } from 'vitest';

import type { AppContext } from '@/app/app-context';
import { createWebMcpAppBindings, type WebMcpAppBindingsHost } from '@/app/webmcp-app-bindings';

function makeHost(
  getToken: () => number,
  waitForDashboardReady: (requireMap?: boolean) => Promise<void> = async () => {},
): {
  host: WebMcpAppBindingsHost;
  setView: ReturnType<typeof vi.fn>;
  syncUrlStateNow: ReturnType<typeof vi.fn>;
} {
  const setView = vi.fn();
  const syncUrlStateNow = vi.fn();
  const state = {
    isDestroyed: false,
    isMobile: false,
    mapLayers: {} as AppContext['mapLayers'],
    panels: {},
    panelSettings: {},
    map: {
      getViewportAuthorityToken: getToken,
      hasRendererFailed: () => false,
      setView,
      setCenter: vi.fn(),
      whenViewportSettled: async () => true,
      getState: () => ({ view: 'global', zoom: 2, lat: 0, lon: 0, timeRange: '24h' }),
    },
  } as unknown as AppContext;

  const host: WebMcpAppBindingsHost = {
    state,
    panelLayout: {} as WebMcpAppBindingsHost['panelLayout'],
    eventHandlers: {
      syncUrlStateNow,
      applyMapLayerChange: vi.fn(),
    } as unknown as WebMcpAppBindingsHost['eventHandlers'],
    dataLoader: {} as WebMcpAppBindingsHost['dataLoader'],
    freeTierGate: { authSettleDeadlineExceeded: false } as WebMcpAppBindingsHost['freeTierGate'],
    lifecycleSignal: new AbortController().signal,
    getSearchManager: () => null,
    ensureSearchManager: async () => {
      throw new Error('not needed');
    },
    openWebMcpCountryBrief: async () => false,
    openSearch: async () => true,
    waitForUiReady: async () => {},
    waitForDashboardReady,
    getMapLayerRuntimeAvailability: () => ({} as ReturnType<WebMcpAppBindingsHost['getMapLayerRuntimeAvailability']>),
  };

  return { host, setView, syncUrlStateNow };
}

describe('createWebMcpAppBindings applyDashboardAction viewport authority', () => {
  it('denies with viewport_superseded when the live map authority token changed during lazy bindings load', async () => {
    let liveToken = 1;
    const { host, setView, syncUrlStateNow } = makeHost(() => liveToken);
    const bindings = createWebMcpAppBindings(host);

    // Simulate App capturing token=1 before awaiting dynamic import, while a human
    // pan bumps the live map authority token to 2 before the loaded binding runs.
    const capturedAtEntry = liveToken;
    liveToken = 2;

    const result = await bindings.applyDashboardAction(
      { type: 'set_view', view: 'mena' },
      undefined,
      capturedAtEntry,
    );

    expect(result).toMatchObject({
      ok: false,
      status: 'denied',
      reason: 'viewport_superseded',
    });
    expect(setView).not.toHaveBeenCalled();
    expect(syncUrlStateNow).not.toHaveBeenCalled();
  });

  it('denies with viewport_superseded when the live map authority token changes during readiness awaits', async () => {
    let liveToken = 5;
    const { host, setView } = makeHost(
      () => liveToken,
      async (requireMap) => {
        if (requireMap) liveToken = 6;
      },
    );
    const bindings = createWebMcpAppBindings(host);

    const result = await bindings.applyDashboardAction(
      { type: 'set_view', view: 'mena' },
      undefined,
      5,
    );

    expect(result).toMatchObject({
      ok: false,
      status: 'denied',
      reason: 'viewport_superseded',
    });
    expect(setView).not.toHaveBeenCalled();
  });

  it('applies the viewport action when the live map authority token stays unchanged', async () => {
    const liveToken = 7;
    const { host, setView, syncUrlStateNow } = makeHost(() => liveToken);
    const bindings = createWebMcpAppBindings(host);

    const result = await bindings.applyDashboardAction(
      { type: 'set_view', view: 'mena' },
      undefined,
      liveToken,
    );

    expect(result).toMatchObject({
      ok: true,
      status: 'applied',
      actionType: 'set_view',
    });
    expect(setView).toHaveBeenCalledTimes(1);
    expect(setView.mock.calls[0]?.[0]).toBe('mena');
    expect(syncUrlStateNow).toHaveBeenCalledTimes(1);
  });
});
