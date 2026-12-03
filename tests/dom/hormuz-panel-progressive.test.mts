import { beforeEach, describe, expect, it, vi } from 'vitest';

const serviceMocks = vi.hoisted(() => ({
  fetchTracker: vi.fn(),
  fetchDependencies: vi.fn(),
}));

const gateMocks = vi.hoisted(() => ({ isPro: true }));

const entitlementMocks = vi.hoisted(() => ({
  authListeners: new Set<() => void>(),
  entitlementListeners: new Set<() => void>(),
}));

vi.mock('@/services/auth-state', () => ({
  getAuthState: () => ({
    user: gateMocks.isPro ? { id: 'user-1', name: 'Pro User', email: 'pro@example.com', role: 'pro' } : null,
    isPending: false,
  }),
  subscribeAuthState: (listener: () => void) => {
    entitlementMocks.authListeners.add(listener);
    listener();
    return () => entitlementMocks.authListeners.delete(listener);
  },
}));

vi.mock('@/services/entitlements', () => ({
  onEntitlementChange: (listener: () => void) => {
    entitlementMocks.entitlementListeners.add(listener);
    return () => entitlementMocks.entitlementListeners.delete(listener);
  },
}));

vi.mock('@/services/panel-gating', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/panel-gating')>(),
  hasPremiumAccess: () => gateMocks.isPro,
}));

// The panel's English copy, interpolated, so the label test reads what a viewer reads.
// `catalogLoaded` false mimics first paint: only the eager en.shell.json subset resolves.
const i18nMocks = vi.hoisted(() => ({ catalogLoaded: true }));
vi.mock('@/services/i18n', async (importOriginal) => {
  const { readFileSync } = await import('node:fs');
  const en = JSON.parse(readFileSync('src/locales/en.json', 'utf8'));
  const shell = JSON.parse(readFileSync('src/locales/en.shell.json', 'utf8'));
  const lookupIn = (catalog: unknown, key: string): unknown => key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown>)?.[part], catalog);
  return {
    ...await importOriginal<typeof import('@/services/i18n')>(),
    t: (key: string, params: Record<string, unknown> = {}) =>
      String(lookupIn(i18nMocks.catalogLoaded ? en : shell, key) ?? key)
        .replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(params[name] ?? '')),
  };
});

vi.mock('@/services/hormuz-tracker', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/hormuz-tracker')>(),
  fetchHormuzTracker: serviceMocks.fetchTracker,
}));

vi.mock('@/services/supply-chain', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/supply-chain')>(),
  fetchChokepointDependencies: serviceMocks.fetchDependencies,
}));

import { HormuzPanel } from '@/components/HormuzPanel';

const tracker = {
  fetchedAt: Date.parse('2026-08-30T00:00:00Z'),
  updatedDate: '2026-08-30',
  title: 'Hormuz tracker',
  summary: null,
  paragraphs: [],
  status: 'open' as const,
  charts: [{
    label: 'crude_oil',
    title: 'Crude oil transit',
    series: [{ date: '2026-08-30', value: 18_000 }],
  }],
  attribution: { source: 'EIA', url: 'https://www.eia.gov/' },
};

const dependencyResponse = {
  chokepointId: 'hormuz_strait',
  chokepoint: 'Strait of Hormuz',
  dependencies: [{
    countryIso2: 'AE',
    countryName: 'United Arab Emirates',
    commodityId: 'wheat',
    commodity: 'Wheat',
    transitShare: 0.4,
    weightedTransitShare: 0.4,
    score: 67,
    band: 'high',
    state: 'ok',
    reasons: [],
    methodologyVersion: 'supply-vulnerability-v2.0.0',
  }],
  generatedAt: '2026-08-30T00:00:00Z',
  methodologyVersion: 'supply-vulnerability-v2.0.0',
  upstreamUnavailable: false,
};

beforeEach(() => {
  i18nMocks.catalogLoaded = true;
  document.body.replaceChildren();
  localStorage.clear();
  gateMocks.isPro = true;
  serviceMocks.fetchTracker.mockReset();
  serviceMocks.fetchDependencies.mockReset();
  entitlementMocks.authListeners.clear();
  entitlementMocks.entitlementListeners.clear();
});

function emitAuthChange(): void {
  for (const listener of [...entitlementMocks.authListeners]) listener();
}

function emitEntitlementChange(): void {
  for (const listener of [...entitlementMocks.entitlementListeners]) listener();
}

describe('HormuzPanel progressive vulnerability loading', () => {
  it('renders the primary tracker before optional dependencies settle', async () => {
    let resolveDependencies!: (value: typeof dependencyResponse) => void;
    const pendingDependencies = new Promise<typeof dependencyResponse>((resolve) => {
      resolveDependencies = resolve;
    });
    serviceMocks.fetchTracker.mockResolvedValue(tracker);
    serviceMocks.fetchDependencies.mockReturnValue(pendingDependencies);

    const panel = new HormuzPanel();
    document.body.append(panel.getElement());
    const fetchPromise = panel.fetchData();
    const firstResult = await Promise.race([
      fetchPromise.then(() => 'rendered'),
      new Promise<'blocked'>((resolve) => setTimeout(() => resolve('blocked'), 0)),
    ]);

    await fetchPromise;
    expect(firstResult).toBe('rendered');
    await vi.waitFor(() => {
      expect(panel.getElement().textContent).toContain('Crude oil transit');
    });
    expect(panel.getElement().querySelector('.hz-dependencies')?.getAttribute('data-state')).toBe('loading');
    resolveDependencies(dependencyResponse);
    await vi.waitFor(() => {
      expect(panel.getElement().textContent).toContain('United Arab Emirates');
    });
  });

  it('ignores an older dependency response after a newer fetch generation renders', async () => {
    let resolveFirst!: (value: typeof dependencyResponse) => void;
    const firstDependencies = new Promise<typeof dependencyResponse>((resolve) => {
      resolveFirst = resolve;
    });
    const newerResponse = {
      ...dependencyResponse,
      dependencies: [{
        ...dependencyResponse.dependencies[0],
        countryIso2: 'JP',
        countryName: 'Japan',
      }],
    };
    serviceMocks.fetchTracker.mockResolvedValue(tracker);
    serviceMocks.fetchDependencies
      .mockReturnValueOnce(firstDependencies)
      .mockResolvedValueOnce(newerResponse);

    const panel = new HormuzPanel();
    document.body.append(panel.getElement());
    await panel.fetchData();
    await panel.fetchData();
    await vi.waitFor(() => {
      expect(panel.getElement().textContent).toContain('Japan');
    });

    resolveFirst(dependencyResponse);
    await Promise.resolve();
    expect(panel.getElement().textContent).toContain('Japan');
    expect(panel.getElement().textContent).not.toContain('United Arab Emirates');
  });

  it('aborts dependency loading and ignores settlement after destroy', async () => {
    let resolveDependencies!: (value: typeof dependencyResponse) => void;
    const pendingDependencies = new Promise<typeof dependencyResponse>((resolve) => {
      resolveDependencies = resolve;
    });
    serviceMocks.fetchTracker.mockResolvedValue(tracker);
    serviceMocks.fetchDependencies.mockReturnValue(pendingDependencies);

    const panel = new HormuzPanel();
    const renderPanel = vi.spyOn(panel as unknown as { renderPanel: () => void }, 'renderPanel');
    document.body.append(panel.getElement());
    await panel.fetchData();

    const requestOptions = serviceMocks.fetchDependencies.mock.calls[0]?.[2] as
      | { signal?: AbortSignal }
      | undefined;
    expect(requestOptions?.signal?.aborted).toBe(false);
    expect(renderPanel).toHaveBeenCalledTimes(1);

    panel.destroy();
    expect(requestOptions?.signal?.aborted).toBe(true);
    resolveDependencies(dependencyResponse);
    await Promise.resolve();
    await Promise.resolve();

    expect(renderPanel).toHaveBeenCalledTimes(1);
  });

  it('keeps the tracker but locks the dependency block for a free viewer (#6449)', async () => {
    gateMocks.isPro = false;
    serviceMocks.fetchTracker.mockResolvedValue(tracker);
    serviceMocks.fetchDependencies.mockResolvedValue(dependencyResponse);

    const panel = new HormuzPanel();
    document.body.append(panel.getElement());
    await panel.fetchData();

    await vi.waitFor(() => {
      expect(panel.getElement().textContent).toContain('Crude oil transit');
    });

    expect(serviceMocks.fetchDependencies).not.toHaveBeenCalled();

    const dependencies = panel.getElement().querySelector('.hz-dependencies');
    expect(dependencies?.getAttribute('data-state')).toBe('pro-locked');
    expect(dependencies?.textContent).not.toContain('United Arab Emirates');
  });

  it('dedupes Clerk and Convex unlock events into one dependency fetch', async () => {
    gateMocks.isPro = false;
    serviceMocks.fetchTracker.mockResolvedValue(tracker);
    serviceMocks.fetchDependencies.mockResolvedValue(dependencyResponse);

    const panel = new HormuzPanel();
    document.body.append(panel.getElement());
    await panel.fetchData();
    expect(serviceMocks.fetchDependencies).not.toHaveBeenCalled();

    gateMocks.isPro = true;
    emitAuthChange();
    emitEntitlementChange();

    await vi.waitFor(() => {
      expect(serviceMocks.fetchDependencies).toHaveBeenCalledTimes(1);
      expect(panel.getElement().textContent).toContain('United Arab Emirates');
    });
  });

  it('clears Pro dependencies immediately on downgrade while retaining the tracker', async () => {
    let resolveDependencies!: (value: typeof dependencyResponse) => void;
    const pendingDependencies = new Promise<typeof dependencyResponse>((resolve) => {
      resolveDependencies = resolve;
    });
    serviceMocks.fetchTracker.mockResolvedValue(tracker);
    serviceMocks.fetchDependencies.mockReturnValue(pendingDependencies);

    const panel = new HormuzPanel();
    document.body.append(panel.getElement());
    await panel.fetchData();
    await vi.waitFor(() => expect(panel.getElement().textContent).toContain('Crude oil transit'));
    const requestOptions = serviceMocks.fetchDependencies.mock.calls[0]?.[2] as { signal?: AbortSignal };

    gateMocks.isPro = false;
    emitEntitlementChange();

    expect(requestOptions.signal?.aborted).toBe(true);
    expect(panel.getElement().textContent).toContain('Crude oil transit');
    await vi.waitFor(() => {
      expect(panel.getElement().querySelector('.hz-dependencies')?.getAttribute('data-state')).toBe('pro-locked');
    });
    resolveDependencies(dependencyResponse);
    await Promise.resolve();
    expect(panel.getElement().textContent).not.toContain('United Arab Emirates');
  });

  it('ignores a stale dependency completion after a downgrade and re-upgrade', async () => {
    let resolveStale!: (value: typeof dependencyResponse) => void;
    const staleDependencies = new Promise<typeof dependencyResponse>((resolve) => {
      resolveStale = resolve;
    });
    serviceMocks.fetchTracker.mockResolvedValue(tracker);
    serviceMocks.fetchDependencies
      .mockReturnValueOnce(staleDependencies)
      .mockResolvedValueOnce(dependencyResponse);

    const panel = new HormuzPanel();
    document.body.append(panel.getElement());
    await panel.fetchData();

    gateMocks.isPro = false;
    emitAuthChange();
    gateMocks.isPro = true;
    emitEntitlementChange();
    await vi.waitFor(() => expect(serviceMocks.fetchDependencies).toHaveBeenCalledTimes(2));

    resolveStale(dependencyResponse);
    await Promise.resolve();
    expect(panel.getElement().textContent).not.toContain('United Arab Emirates');
    await vi.waitFor(() => expect(panel.getElement().textContent).toContain('United Arab Emirates'));
  });

  it('unsubscribes auth listeners and aborts dependencies on destroy', async () => {
    let resolveDependencies!: (value: typeof dependencyResponse) => void;
    const pendingDependencies = new Promise<typeof dependencyResponse>((resolve) => {
      resolveDependencies = resolve;
    });
    serviceMocks.fetchTracker.mockResolvedValue(tracker);
    serviceMocks.fetchDependencies.mockReturnValue(pendingDependencies);

    const panel = new HormuzPanel();
    document.body.append(panel.getElement());
    await panel.fetchData();
    const requestOptions = serviceMocks.fetchDependencies.mock.calls[0]?.[2] as { signal?: AbortSignal };
    expect(entitlementMocks.authListeners.size).toBe(1);
    expect(entitlementMocks.entitlementListeners.size).toBe(1);

    panel.destroy();

    expect(entitlementMocks.authListeners.size).toBe(0);
    expect(entitlementMocks.entitlementListeners.size).toBe(0);
    expect(requestOptions.signal?.aborted).toBe(true);
    resolveDependencies(dependencyResponse);
    await Promise.resolve();
    await Promise.resolve();
  });
});

describe('HormuzPanel dates from a tracker payload stored before the ISO seeder fix', () => {
  const storedPayload = {
    ...tracker,
    updatedDate: '21.09.2026',
    charts: [
      {
        label: 'crude_oil_outbound',
        title: 'Crude Oil Outbound Shipments',
        series: [
          { date: 'November-01-2026', value: 4 },
          { date: 'October-30-2026', value: 12 },
          { date: 'October-31-2026', value: 7 },
        ],
      },
      {
        label: 'agriculture_inbound',
        title: 'Agriculture Inbound Shipments',
        series: [
          { date: '2026-November-01', value: 0 },
          { date: '2026-November-02', value: 5 },
          { date: '2026-October-30', value: 164 },
          { date: '2026-October-31', value: 82 },
        ],
      },
    ],
  };

  async function serveFromRedis(stored: unknown): Promise<unknown> {
    vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://redis.test');
    vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'test-token');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ result: JSON.stringify(stored) }), { status: 200 })));
    try {
      // @ts-expect-error api/ edge handlers are plain JS without declaration files.
      const { default: handler } = await import('../../api/supply-chain/hormuz-tracker.js');
      const response: Response = await handler(new Request('https://www.worldmonitor.app/api/supply-chain/hormuz-tracker'));
      expect(response.status).toBe(200);
      return await response.json();
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }

  it('labels each chart with the latest day as MM-DD and draws bars oldest first', async () => {
    gateMocks.isPro = false;
    serviceMocks.fetchTracker.mockResolvedValue(await serveFromRedis(storedPayload));

    const panel = new HormuzPanel();
    document.body.append(panel.getElement());
    await panel.fetchData();

    await vi.waitFor(() => {
      expect(panel.getElement().querySelectorAll('.hz-chart')).toHaveLength(2);
    });
    const charts = [...panel.getElement().querySelectorAll('.hz-chart')];
    const latestLabels = charts.map((chart) => chart.querySelector(':scope > div > span:last-child')?.textContent?.split('·').pop()?.trim());
    expect(latestLabels).toEqual(['11-01', '11-02']);
    const barDates = charts.map((chart) => [...chart.querySelectorAll('rect.hbar')].map((bar) => bar.getAttribute('data-date')));
    expect(barDates).toEqual([
      ['2026-10-30', '2026-10-31', '2026-11-01'],
      ['2026-10-30', '2026-10-31', '2026-11-01', '2026-11-02'],
    ]);
  });
});

describe('HormuzPanel shipment index labels', () => {
  it('labels the WTO series as a Jan–Mar 2025-based index and dates the WTO commentary', async () => {
    serviceMocks.fetchTracker.mockResolvedValue({
      ...tracker,
      updatedDate: '2026-09-21',
      status: 'disrupted' as const,
      charts: [
        { label: 'crude_oil_outbound', title: 'Crude Oil Outbound Shipments', series: [{ date: '2026-11-01', value: 0 }] },
        { label: 'lng_outbound', title: 'LNG Outbound Shipments', series: [{ date: '2026-11-01', value: 0 }] },
      ],
    });
    serviceMocks.fetchDependencies.mockResolvedValue(dependencyResponse);

    const panel = new HormuzPanel();
    document.body.append(panel.getElement());
    await panel.fetchData();

    await vi.waitFor(() => expect(panel.getElement().textContent).toContain('Crude Oil Outbound Shipments'));
    const text = panel.getElement().textContent ?? '';
    expect(text, 'the WTO series are an index, not tonnage').not.toMatch(/kt\/day|\bunits\b/);
    expect(text, 'WTO bases the index on January–March 2025').toContain('Jan–Mar 2025 average = 100');
    expect(text).toContain('WTO commentary 2026-09-21');
  });

  it('dates the header by the daily series, not by the WTO commentary', async () => {
    serviceMocks.fetchTracker.mockResolvedValue({
      ...tracker,
      updatedDate: '2026-09-21',
      status: 'disrupted' as const,
      charts: [
        { label: 'crude_oil_outbound', title: 'Crude Oil Outbound Shipments', series: [{ date: '2026-11-13', value: 0 }, { date: '2026-11-14', value: 0 }] },
        { label: 'agriculture_inbound', title: 'Agriculture Inbound Shipments', series: [{ date: '2026-11-14', value: 93 }, { date: '2026-11-15', value: 0 }] },
      ],
    });
    serviceMocks.fetchDependencies.mockResolvedValue(dependencyResponse);

    const panel = new HormuzPanel();
    document.body.append(panel.getElement());
    await panel.fetchData();

    await vi.waitFor(() => expect(panel.getElement().textContent).toContain('Crude Oil Outbound Shipments'));
    const text = panel.getElement().textContent ?? '';
    expect(text).toContain('Daily data to 2026-11-15');
    expect(text).toContain('WTO commentary 2026-09-21');
    panel.destroy();
  });

  it('says a series with no shipments has none, instead of drawing an empty chart', async () => {
    serviceMocks.fetchTracker.mockResolvedValue({
      ...tracker,
      status: 'disrupted' as const,
      charts: [
        { label: 'crude_oil_outbound', title: 'Crude Oil Outbound Shipments', series: [{ date: '2026-10-17', value: 0 }, { date: '2026-11-14', value: 0 }] },
        { label: 'agriculture_inbound', title: 'Agriculture Inbound Shipments', series: [{ date: '2026-10-17', value: 81 }, { date: '2026-11-15', value: 0 }] },
      ],
    });
    serviceMocks.fetchDependencies.mockResolvedValue(dependencyResponse);

    const panel = new HormuzPanel();
    document.body.append(panel.getElement());
    await panel.fetchData();

    await vi.waitFor(() => expect(panel.getElement().textContent).toContain('Crude Oil Outbound Shipments'));
    const charts = [...panel.getElement().querySelectorAll<HTMLElement>('.hz-chart')];
    expect(charts).toHaveLength(2);
    expect(charts[0]!.textContent).toContain('No shipments recorded 10-17 to 11-14');
    expect(charts[0]!.querySelector('svg'), 'an all-zero series draws no bars').toBeNull();
    expect(charts[1]!.textContent).not.toContain('No shipments recorded');
    expect(charts[1]!.querySelector('svg')).not.toBeNull();
    panel.destroy();
  });

  it('relabels the tracker when the full English catalog lands after it rendered', async () => {
    const { I18N_RESOURCES_LOADED_EVENT } = await import('@/services/i18n');
    i18nMocks.catalogLoaded = false;
    serviceMocks.fetchTracker.mockResolvedValue({
      ...tracker,
      updatedDate: '2026-09-21',
      charts: [{ label: 'lng_outbound', title: 'LNG Outbound Shipments', series: [{ date: '2026-11-01', value: 0 }] }],
    });
    serviceMocks.fetchDependencies.mockResolvedValue(dependencyResponse);

    const panel = new HormuzPanel();
    document.body.append(panel.getElement());
    await panel.fetchData();
    await vi.waitFor(() => expect(panel.getElement().textContent).toContain('components.hormuzTracker.analysisDate'));

    i18nMocks.catalogLoaded = true;
    window.dispatchEvent(new CustomEvent(I18N_RESOURCES_LOADED_EVENT, { detail: { language: 'en' } }));

    await vi.waitFor(() => expect(panel.getElement().textContent).toContain('WTO commentary 2026-09-21'));
    expect(panel.getElement().textContent).not.toContain('components.hormuzTracker.');
    panel.destroy();
  });

  it('keeps the error and its retry when the catalog lands after a failed refresh', async () => {
    const { I18N_RESOURCES_LOADED_EVENT } = await import('@/services/i18n');
    serviceMocks.fetchTracker.mockResolvedValueOnce({
      ...tracker,
      charts: [{ label: 'lng_outbound', title: 'LNG Outbound Shipments', series: [{ date: '2026-11-01', value: 0 }] }],
    }).mockResolvedValueOnce(null);
    serviceMocks.fetchDependencies.mockResolvedValue(dependencyResponse);

    const panel = new HormuzPanel();
    document.body.append(panel.getElement());
    await panel.fetchData();
    await vi.waitFor(() => expect(panel.getElement().textContent).toContain('LNG Outbound Shipments'));
    expect(await panel.fetchData()).toBe(false);
    await vi.waitFor(() => expect(panel.getElement().textContent).toContain('Hormuz data unavailable'));

    window.dispatchEvent(new CustomEvent(I18N_RESOURCES_LOADED_EVENT, { detail: { language: 'en' } }));
    // Panel content writes commit after a 150ms debounce; let any redraw land.
    await new Promise((resolve) => setTimeout(resolve, 300));

    const text = panel.getElement().textContent ?? '';
    expect(text, 'the failed refresh stays visible').toContain('Hormuz data unavailable');
    expect(text, 'the old snapshot is not shown as current').not.toContain('LNG Outbound Shipments');
    panel.destroy();
  });

  it('leaves an in-flight refresh loading when the catalog lands', async () => {
    const { I18N_RESOURCES_LOADED_EVENT } = await import('@/services/i18n');
    const fresh = {
      ...tracker,
      charts: [{ label: 'lng_outbound', title: 'LNG Fresh Shipments', series: [{ date: '2026-11-02', value: 3 }] }],
    };
    let resolveRefresh: (value: typeof fresh) => void = () => undefined;
    serviceMocks.fetchTracker.mockResolvedValueOnce({
      ...tracker,
      charts: [{ label: 'lng_outbound', title: 'LNG Outbound Shipments', series: [{ date: '2026-11-01', value: 0 }] }],
    }).mockImplementationOnce(() => new Promise((resolve) => { resolveRefresh = resolve; }));
    serviceMocks.fetchDependencies.mockResolvedValue(dependencyResponse);

    const panel = new HormuzPanel();
    document.body.append(panel.getElement());
    await panel.fetchData();
    await vi.waitFor(() => expect(panel.getElement().textContent).toContain('LNG Outbound Shipments'));
    const refresh = panel.fetchData();

    window.dispatchEvent(new CustomEvent(I18N_RESOURCES_LOADED_EVENT, { detail: { language: 'en' } }));
    // Panel content writes commit after a 150ms debounce; let any redraw land.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(panel.getElement().textContent, 'the old snapshot does not replace the loading state').not.toContain('LNG Outbound Shipments');

    resolveRefresh(fresh);
    expect(await refresh).toBe(true);
    await vi.waitFor(() => expect(panel.getElement().textContent).toContain('LNG Fresh Shipments'));
    panel.destroy();
  });
});

describe('HormuzPanel status badge', () => {
  it('renders an unexpected status as text, not markup, in the normal tone', async () => {
    serviceMocks.fetchTracker.mockResolvedValue({
      ...tracker,
      status: '<img src=x onerror="window.__hz=1">' as unknown as 'open',
    });
    serviceMocks.fetchDependencies.mockResolvedValue(dependencyResponse);

    const panel = new HormuzPanel();
    document.body.append(panel.getElement());
    await panel.fetchData();

    await vi.waitFor(() => expect(panel.getElement().querySelector('.wm-badge')).not.toBeNull());
    const badge = panel.getElement().querySelector<HTMLElement>('.wm-badge')!;
    expect(panel.getElement().querySelector('img')).toBeNull();
    expect(badge.textContent).toBe('<IMG SRC=X ONERROR="WINDOW.__HZ=1">');
    expect(badge.getAttribute('style')).toContain('var(--semantic-normal)');
    panel.destroy();
  });
});

describe('HormuzPanel liveMonitor enrichment', () => {
  const liveMonitor = {
    fetchedAt: Date.parse('2026-12-03T03:05:00Z'),
    lastPoll: '2026-12-03T03:01:20+00:00',
    summary: {
      periodHours: 24,
      totalCrossings: 22,
      inbound: 7,
      outbound: 15,
      outboundIran: 3,
      outboundOman: 0,
      outboundUnidentified: 12,
      inStrait: 12,
      persianGulfShips: 1938,
      gulfOfOmanShips: 833,
      totalShips: 2771,
      oilExportBarrels24h: 0,
      oilExportCrudeBarrels24h: 0,
      oilExportPetrochemBarrels24h: 0,
    },
    flows: {
      strait24hMbd: 0,
      strait7dAvgMbd: 0.47,
      fujairah24hMbd: 2.83,
      fujairah7dAvgMbd: 2.94,
      stsExports24hMbd: 0,
      stsExports7dAvgMbd: 1.26,
      totalMeasured24hMbd: 2.83,
      totalMeasured7dAvgMbd: 4.67,
      prewarStraitMbd: 20,
      prewarFujairahMbd: 1.2,
      prewarTotalMbd: 21.2,
      gas7dAvgKt: 18,
      dryCargo24hKt: 183,
      dryCargo7dAvgKt: 195,
      dryCargoIn24hKt: 31,
      dryCargoOut24hKt: 152,
    },
    daily: {
      crossings: [{ date: '2026-12-02', inbound: 9, outbound: 13, inStrait: 36 }],
      oil: [{ date: '2026-12-02', crudeBarrels: 0, petrochemBarrels: 659_938, totalBarrels: 659_938, ships: 3 }],
      gas: [{ date: '2026-12-02', tons: 52_226, ships: 1 }],
      dryCargo: [{ date: '2026-12-02', inTons: 67_365, outTons: 107_697, totalTons: 175_062, ships: 13 }],
      fujairah: [{ date: '2026-12-02', barrels: 2_830_579, calls: 2 }],
      stsExports: [{ date: '2026-12-02', barrels: 833_496, transfers: 2 }],
    },
    sanctionedCrossings24h: 2,
    sanctionsSource: 'OFAC/US-CSL/SEMA (WorldMonitor)',
    attribution: {
      source: 'Hormuz Ship Monitor (hormuz.data-tracking.net)',
      url: 'https://hormuz.data-tracking.net/',
      license: 'CC BY 4.0',
    },
  };

  it('renders Oil Leaving the Gulf flow table, KPI strip, sanctioned badge, and toggles to WTO tab', async () => {
    serviceMocks.fetchTracker.mockResolvedValue({
      ...tracker,
      status: 'disrupted',
      liveMonitor,
    });
    serviceMocks.fetchDependencies.mockResolvedValue(dependencyResponse);

    const panel = new HormuzPanel();
    document.body.append(panel.getElement());
    await panel.fetchData();

    await vi.waitFor(() => expect(panel.getElement().querySelector('.hz-live-summary')).not.toBeNull());
    const text = panel.getElement().textContent ?? '';
    expect(text).toContain('Oil Leaving the Gulf (mb/d)');
    expect(text).toContain('Fujairah Bypass');
    expect(text).toContain('GoO STS Exports');
    expect(text).toContain('4.67');
    expect(text).toContain('Iran 3 · Oman 0 · Dark-gap 12');
    expect(text).toContain('Sanctioned 24h: 2');
    expect(text).toContain('Measured Gulf Oil (Strait + Fujairah + STS)');
    expect(text).toContain('Hormuz Ship Monitor (hormuz.data-tracking.net)');

    const wtoBtn = panel.getElement().querySelector<HTMLButtonElement>('[data-hz-tab="wto"]');
    expect(wtoBtn).not.toBeNull();
    wtoBtn!.click();

    await vi.waitFor(() => expect(panel.getElement().textContent).toContain('Crude oil transit'));
    expect(panel.getElement().textContent).toContain('Shipment index by volume');
    panel.destroy();
  });

  it('defaults to WTO tab and labels live poll as stale when liveMonitor.stale is true', async () => {
    serviceMocks.fetchTracker.mockResolvedValue({
      ...tracker,
      status: 'disrupted',
      liveMonitor: { ...liveMonitor, stale: true },
    });
    serviceMocks.fetchDependencies.mockResolvedValue(dependencyResponse);

    const panel = new HormuzPanel();
    document.body.append(panel.getElement());
    await panel.fetchData();

    await vi.waitFor(() => expect(panel.getElement().querySelector('.hz-live-summary')).not.toBeNull());
    const text = panel.getElement().textContent ?? '';
    expect(text).toContain('(stale)');
    expect(text).toContain('STALE (>6h)');
    expect(text).toContain('Crude oil transit');
    const wtoBtn = panel.getElement().querySelector<HTMLButtonElement>('[data-hz-tab="wto"]');
    expect(wtoBtn?.getAttribute('aria-pressed')).toBe('true');
    panel.destroy();
  });
});
