/**
 * Market analysis panel defects (#11271): crypto sector period label, ETF
 * volume order, non-negative news-volume axis, and rounded-zero positioning.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { initTestI18n } from './helpers/i18n.mts';

const { hydrated, rpcCalls, rpcState } = vi.hoisted(() => ({
  hydrated: new Map<string, unknown>(),
  rpcCalls: [] as string[],
  rpcState: { gmx: { unavailable: true, markets: [] } as unknown, hyperliquid: { unavailable: true, assets: [] } as unknown },
}));

vi.mock('@/services/bootstrap', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/bootstrap')>(),
  getHydratedData: (key: string) => hydrated.get(key),
  ensureHydrated: async (key: string) => hydrated.get(key),
}));

vi.mock('@/services/generated-rpc-clients', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/generated-rpc-clients')>(),
  MarketServiceClient: class {
    async listEtfFlows() { return { etfs: [] }; }
    async getHyperliquidFlow() { rpcCalls.push('getHyperliquidFlow'); return rpcState.hyperliquid; }
    async getGmxOpenInterest() { rpcCalls.push('getGmxOpenInterest'); if (rpcState.gmx === 'throw') throw new Error('GMX down'); return rpcState.gmx; }
  },
}));

import { ETFFlowsPanel } from '@/components/ETFFlowsPanel';
import { buildNewsMarketChart, NewsMarketCorrelationPanel } from '@/components/NewsMarketCorrelationPanel';
import { PositioningPanel } from '@/components/PositioningPanel';

const CONTENT_DEBOUNCE_MS = 150;

beforeAll(async () => {
  await initTestI18n();
});

beforeEach(() => {
  vi.useFakeTimers();
  hydrated.clear();
  rpcCalls.length = 0;
  rpcState.gmx = { unavailable: true, markets: [] };
  rpcState.hyperliquid = { unavailable: true, assets: [] };
});

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe('ETFFlowsPanel', () => {
  it('renders rows by descending volume even when the cached array is unsorted', async () => {
    const etf = (ticker: string, volume: number) => ({
      ticker, issuer: ticker, price: 50, priceChange: -2.45, volume, avgVolume: volume,
      volumeRatio: 1, direction: 'outflow', estFlow: -volume * 5,
    });
    hydrated.set('etfFlows', {
      timestamp: '2026-11-25T00:00:00.000Z',
      summary: { etfCount: 4, totalVolume: 4_099_500, totalEstFlow: -1, netDirection: 'NET OUTFLOW', inflowCount: 0, outflowCount: 4 },
      etfs: [etf('GBTC', 1_365_400), etf('HODL', 2_530_100), etf('BRRR', 47_900), etf('EZBC', 156_100)],
      rateLimited: false,
    });
    const panel = new ETFFlowsPanel();
    document.body.appendChild(panel.getElement());
    await panel.fetchData();
    vi.advanceTimersByTime(CONTENT_DEBOUNCE_MS);

    const tickers = [...panel.getElement().querySelectorAll('.etf-ticker')].map((cell) => cell.textContent);
    expect(tickers).toEqual(['HODL', 'GBTC', 'EZBC', 'BRRR']);
  });
});

describe('buildNewsMarketChart', () => {
  it('keeps the news-volume axis at or above zero', () => {
    const day = 24 * 60 * 60 * 1000;
    const start = Date.parse('2026-11-18T00:00:00.000Z');
    const at = (i: number, value: number) => ({ timestamp: new Date(start + i * day).toISOString(), value });
    const news = [1, 12, 38, 20, 5, 9, 14, 3].map((value, i) => at(i, value));
    const market = [100, 101, 99, 102, 103, 101, 104, 105].map((value, i) => at(i, value));

    const host = document.createElement('div');
    host.innerHTML = buildNewsMarketChart(news, market, 168);
    const newsTicks = [...host.querySelectorAll('text[style*="--semantic-elevated"]')].map((label) => label.textContent ?? '');

    expect(newsTicks).toHaveLength(5);
    expect(newsTicks[newsTicks.length - 1]).toBe('0.00');
    expect(newsTicks.some((tick) => tick.startsWith('-'))).toBe(false);
  });

  it('sizes the viewBox to the drawn width so 10px labels stay near 10px on a phone', () => {
    const day = 24 * 60 * 60 * 1000;
    const start = Date.parse('2026-11-18T00:00:00.000Z');
    const at = (i: number, value: number) => ({ timestamp: new Date(start + i * day).toISOString(), value });
    const news = [1, 12, 38, 20, 5, 9, 14, 3].map((value, i) => at(i, value));
    const market = [100, 101, 99, 102, 103, 101, 104, 105].map((value, i) => at(i, value));
    const viewBox = (width?: number) => {
      const host = document.createElement('div');
      host.innerHTML = buildNewsMarketChart(news, market, 168, width);
      return host.querySelector('svg')?.getAttribute('viewBox');
    };

    expect(viewBox()).toBe('0 0 560 210');
    expect(viewBox(358)).toBe('0 0 358 134');
    expect(viewBox(900)).toBe('0 0 560 210');
    expect(viewBox(120)).toBe('0 0 280 105');
    expect(viewBox(0)).toBe('0 0 560 210');
  });

  it('rebuilds the chart for the new width when the panel is resized', () => {
    let onResize: (() => void) | null = null;
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: () => void) { onResize = cb; }
      observe() {}
      disconnect() {}
    });
    const day = 24 * 60 * 60 * 1000;
    const start = Date.parse('2026-11-18T00:00:00.000Z');
    const at = (i: number, value: number) => ({ timestamp: new Date(start + i * day).toISOString(), value });
    const news = [1, 12, 38, 20, 5, 9, 14, 3].map((value, i) => at(i, value));
    const market = { symbol: '^GSPC', label: 'S&P 500', points: [100, 101, 99, 102, 103, 101, 104, 105].map((value, i) => at(i, value)) };
    const analysis = { coefficient: 0.5, confidenceInterval: null, relationship: 'moderate-positive', sampleSize: 7, leadLag: { relationship: 'neither', hours: 0, coefficient: null, sampleSize: 0 } };

    const panel = new NewsMarketCorrelationPanel();
    document.body.appendChild(panel.getElement());
    const content = panel.getElement().querySelector('.panel-content') as HTMLElement;
    let width = 560;
    Object.defineProperty(content, 'clientWidth', { configurable: true, get: () => width });
    (panel as unknown as { renderPanel: (...a: unknown[]) => void }).renderPanel(news, { series: [market] }, market, analysis, 168);
    vi.advanceTimersByTime(CONTENT_DEBOUNCE_MS);
    const viewBox = () => content.querySelector('svg.news-market-correlation__chart')?.getAttribute('viewBox');
    expect(viewBox()).toBe('0 0 560 210');

    width = 358;
    expect(onResize).not.toBeNull();
    onResize!();
    expect(viewBox()).toBe('0 0 358 134');
    panel.destroy();
    vi.unstubAllGlobals();
  });
});

describe('PositioningPanel', () => {
  it('shows tiny negative funding and OI changes as unsigned zero', async () => {
    const sparkOi = [...Array.from({ length: 12 }, () => 1_000_000), 999_999.9];
    hydrated.set('hyperliquidFlow', {
      assets: [{ symbol: 'BTC', display: 'BTC', group: 'crypto', funding: -0.0000047493, composite: 9, sparkOi }],
    });
    const panel = new PositioningPanel();
    document.body.appendChild(panel.getElement());
    await panel.fetchData();
    vi.advanceTimersByTime(CONTENT_DEBOUNCE_MS);

    const [funding, oi] = [...panel.getElement().querySelectorAll('.pos-card__metrics span')];
    expect(funding?.textContent).toBe('0.000%');
    expect(funding?.className).toBe('change-positive');
    expect(oi?.textContent).toBe('+0.0%');
    expect(oi?.className).toBe('change-positive');
  });

  it('renders GMX long and short share for each market and suppresses unavailable or stale ones', async () => {
    const now = Date.now();
    hydrated.set('hyperliquidFlow', {
      assets: [{ symbol: 'BTC', display: 'BTC', group: 'crypto', funding: 0.0001, composite: 10, sparkOi: [] }],
    });
    hydrated.set('gmxOpenInterest', {
      network: 'arbitrum',
      ts: now,
      markets: [
        { symbol: 'BTC', display: 'BTC', longInterest: '1', shortInterest: '1', longShare: 0.5198, updatedAt: now, stale: false, unavailable: false },
        { symbol: 'ETH', display: 'ETH', longInterest: '1', shortInterest: '1', longShare: 0.3869, updatedAt: now, stale: true, unavailable: false },
      ],
    });
    const panel = new PositioningPanel();
    document.body.appendChild(panel.getElement());
    await panel.fetchData();
    vi.advanceTimersByTime(CONTENT_DEBOUNCE_MS);

    const rows = [...panel.getElement().querySelectorAll('.pos-gmx__row')];
    expect(rows.map((row) => row.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
      'BTC Long 51.98% / Short 48.02%',
      'ETH stale --',
    ]);
    expect(rows[1]?.querySelector('.pos-gmx__split')?.textContent).toBe('--');
  });

  it('suppresses an aged GMX share and flags it stale while keeping raw totals', async () => {
    const now = Date.now();
    const old = now - 16 * 60_000;
    hydrated.set('hyperliquidFlow', {
      assets: [{ symbol: 'BTC', display: 'BTC', group: 'crypto', funding: 0.0001, composite: 10, sparkOi: [] }],
    });
    hydrated.set('gmxOpenInterest', {
      network: 'arbitrum',
      ts: old,
      markets: [
        { symbol: 'BTC', display: 'BTC', longInterest: '1', shortInterest: '1', longShare: 0.5198, updatedAt: old, stale: false, unavailable: false },
      ],
    });
    const panel = new PositioningPanel();
    document.body.appendChild(panel.getElement());
    await panel.fetchData();
    vi.advanceTimersByTime(CONTENT_DEBOUNCE_MS);

    const row = panel.getElement().querySelector('.pos-gmx__row');
    expect(row?.textContent?.replace(/\s+/g, ' ').trim()).toBe('BTC stale --');
  });

  it('keeps GMX rows visible when Hyperliquid is unavailable', async () => {
    const now = Date.now();
    hydrated.set('hyperliquidFlow', { unavailable: true, assets: [] });
    hydrated.set('gmxOpenInterest', {
      network: 'arbitrum',
      ts: now,
      markets: [
        { symbol: 'BTC', display: 'BTC', longInterest: '1', shortInterest: '1', longShare: 0.5198, updatedAt: now, stale: false, unavailable: false },
      ],
    });
    const panel = new PositioningPanel();
    document.body.appendChild(panel.getElement());
    await panel.fetchData();
    vi.advanceTimersByTime(CONTENT_DEBOUNCE_MS);

    const rows = [...panel.getElement().querySelectorAll('.pos-gmx__row')];
    expect(rows.map((row) => row.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
      'BTC Long 51.98% / Short 48.02%',
    ]);
    expect(panel.getElement().querySelector('.pos-warmup')).not.toBeNull();
  });

  it('falls back to the GMX RPC when Hyperliquid hydration succeeds but GMX bootstrap is absent', async () => {
    const now = Date.now();
    hydrated.set('hyperliquidFlow', {
      assets: [{ symbol: 'BTC', display: 'BTC', group: 'crypto', funding: 0.0001, composite: 10, sparkOi: [] }],
    });
    rpcState.gmx = {
      unavailable: false,
      network: 'arbitrum',
      ts: now,
      markets: [{ symbol: 'BTC', display: 'BTC', longInterest: '1', shortInterest: '1', longShare: 0.5198, updatedAt: now, stale: false, unavailable: false }],
    };
    const panel = new PositioningPanel();
    document.body.appendChild(panel.getElement());
    await panel.fetchData();
    vi.advanceTimersByTime(CONTENT_DEBOUNCE_MS);

    expect(rpcCalls).toContain('getGmxOpenInterest');
    expect(panel.getElement().querySelectorAll('.pos-card').length).toBeGreaterThan(0);
    expect(panel.getElement().querySelector('.pos-gmx__split')?.textContent).toBe('Long 51.98% / Short 48.02%');
  });

  it('keeps Hyperliquid rows when the GMX RPC fails and GMX bootstrap is absent', async () => {
    hydrated.set('hyperliquidFlow', {
      assets: [{ symbol: 'BTC', display: 'BTC', group: 'crypto', funding: 0.0001, composite: 10, sparkOi: [] }],
    });
    rpcState.gmx = 'throw';
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const panel = new PositioningPanel();
    document.body.appendChild(panel.getElement());
    await panel.fetchData();
    vi.advanceTimersByTime(CONTENT_DEBOUNCE_MS);
    expect(rpcCalls).toContain('getGmxOpenInterest');
    expect(panel.getElement().querySelectorAll('.pos-card').length).toBeGreaterThan(0);
    errorSpy.mockRestore();
  });

  it('renders hydrated Hyperliquid cards before a slow GMX fallback settles', async () => {
    hydrated.set('hyperliquidFlow', {
      assets: [{ symbol: 'BTC', display: 'BTC', group: 'crypto', funding: 0.0001, composite: 10, sparkOi: [] }],
    });
    let releaseGmx: (value: unknown) => void = () => {};
    rpcState.gmx = new Promise((resolve) => { releaseGmx = resolve; });
    const panel = new PositioningPanel();
    document.body.appendChild(panel.getElement());
    const pending = panel.fetchData();
    await vi.advanceTimersByTimeAsync(CONTENT_DEBOUNCE_MS);

    expect(rpcCalls).toContain('getGmxOpenInterest');
    expect(panel.getElement().querySelectorAll('.pos-card').length).toBeGreaterThan(0);

    releaseGmx({ unavailable: true, markets: [] });
    await pending;
  });

  it('renders Hyperliquid RPC cards while a GMX request never settles', async () => {
    rpcState.hyperliquid = {
      unavailable: false,
      warmup: false,
      assets: [{ symbol: 'BTC', display: 'BTC', group: 'crypto', funding: 0.0001, composite: 10, sparkOi: [] }],
    };
    rpcState.gmx = new Promise(() => {});
    const panel = new PositioningPanel();
    document.body.appendChild(panel.getElement());
    const pending = panel.fetchData();
    await vi.advanceTimersByTimeAsync(CONTENT_DEBOUNCE_MS);

    expect(rpcCalls).toContain('getHyperliquidFlow');
    expect(panel.getElement().querySelectorAll('.pos-card').length).toBeGreaterThan(0);

    // A second refresh is not blocked by the still-pending GMX chain, and the
    // rendered Hyperliquid cards remain.
    const second = panel.fetchData();
    await vi.advanceTimersByTimeAsync(CONTENT_DEBOUNCE_MS);
    expect(panel.getElement().querySelectorAll('.pos-card').length).toBeGreaterThan(0);
    void pending;
    void second;
  });

  it('rechecks retained GMX rows at render time and suppresses an expired split', async () => {
    const now = Date.now();
    hydrated.set('hyperliquidFlow', {
      assets: [{ symbol: 'BTC', display: 'BTC', group: 'crypto', funding: 0.0001, composite: 10, sparkOi: [] }],
    });
    hydrated.set('gmxOpenInterest', {
      network: 'arbitrum',
      ts: now,
      markets: [
        { symbol: 'BTC', display: 'BTC', longInterest: '1', shortInterest: '1', longShare: 0.5198, updatedAt: now, stale: false, unavailable: false },
      ],
    });
    const panel = new PositioningPanel();
    document.body.appendChild(panel.getElement());
    await panel.fetchData();
    vi.advanceTimersByTime(CONTENT_DEBOUNCE_MS);
    expect(panel.getElement().querySelector('.pos-gmx__split')?.textContent).toBe('Long 51.98% / Short 48.02%');

    // Refresh with no fresh venue data: the panel retains its rows, but the
    // 15-minute limit has passed so the split must be suppressed.
    hydrated.clear();
    vi.setSystemTime(now + 16 * 60_000);
    await panel.fetchData();
    vi.advanceTimersByTime(CONTENT_DEBOUNCE_MS);

    const row = panel.getElement().querySelector('.pos-gmx__row');
    expect(row?.textContent?.replace(/\s+/g, ' ').trim()).toBe('BTC stale --');
  });

  it('keeps previously shown GMX rows when a GMX refresh returns nothing', async () => {
    const now = Date.now();
    hydrated.set('hyperliquidFlow', {
      assets: [{ symbol: 'BTC', display: 'BTC', group: 'crypto', funding: 0.0001, composite: 10, sparkOi: [] }],
    });
    hydrated.set('gmxOpenInterest', {
      network: 'arbitrum',
      ts: now,
      markets: [
        { symbol: 'BTC', display: 'BTC', longInterest: '1', shortInterest: '1', longShare: 0.5198, updatedAt: now, stale: false, unavailable: false },
      ],
    });
    const panel = new PositioningPanel();
    document.body.appendChild(panel.getElement());
    await panel.fetchData();
    vi.advanceTimersByTime(CONTENT_DEBOUNCE_MS);
    expect(panel.getElement().querySelector('.pos-gmx__split')?.textContent).toBe('Long 51.98% / Short 48.02%');

    // A later refresh: Hyperliquid still hydrates, GMX bootstrap is gone and
    // the GMX RPC fails. The earlier rows stay on screen.
    hydrated.delete('gmxOpenInterest');
    rpcState.gmx = 'throw';
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await panel.fetchData();
    vi.advanceTimersByTime(CONTENT_DEBOUNCE_MS);
    errorSpy.mockRestore();

    expect(panel.getElement().querySelectorAll('.pos-gmx__row').length).toBe(1);
    expect(panel.getElement().querySelector('.pos-gmx__split')?.textContent).toBe('Long 51.98% / Short 48.02%');
  });

  it('preserves prior Hyperliquid cards when a refresh fails but GMX succeeds', async () => {
    const now = Date.now();
    hydrated.set('hyperliquidFlow', {
      assets: [{ symbol: 'BTC', display: 'BTC', group: 'crypto', funding: 0.0001, composite: 10, sparkOi: [] }],
    });
    const panel = new PositioningPanel();
    document.body.appendChild(panel.getElement());
    await panel.fetchData();
    vi.advanceTimersByTime(CONTENT_DEBOUNCE_MS);
    expect(panel.getElement().querySelectorAll('.pos-card').length).toBe(1);

    hydrated.set('hyperliquidFlow', { unavailable: true, assets: [] });
    hydrated.set('gmxOpenInterest', {
      network: 'arbitrum',
      ts: now,
      markets: [{ symbol: 'BTC', display: 'BTC', longInterest: '1', shortInterest: '1', longShare: 0.5198, updatedAt: now, stale: false, unavailable: false }],
    });
    await panel.fetchData();
    vi.advanceTimersByTime(CONTENT_DEBOUNCE_MS);

    expect(panel.getElement().querySelectorAll('.pos-card').length).toBe(1);
    expect(panel.getElement().querySelector('.pos-gmx__split')?.textContent).toBe('Long 51.98% / Short 48.02%');
  });
});
