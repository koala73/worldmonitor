/**
 * Dashboard SVG charts with a fixed CSS/attribute height must size their
 * viewBox width to the drawn container width; otherwise default
 * preserveAspectRatio="xMidYMid meet" letterboxes the chart into a narrow
 * column in the center of wider panels.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { initTestI18n } from './helpers/i18n.mts';

interface FakeResizeObserver {
  callback: ResizeObserverCallback;
  observed: Set<Element>;
  disconnected: boolean;
}

const observers: FakeResizeObserver[] = [];

class MockResizeObserver implements ResizeObserver {
  private readonly entry: FakeResizeObserver;

  constructor(callback: ResizeObserverCallback) {
    this.entry = { callback, observed: new Set(), disconnected: false };
    observers.push(this.entry);
  }

  observe(target: Element): void {
    this.entry.observed.add(target);
  }

  unobserve(target: Element): void {
    this.entry.observed.delete(target);
  }

  disconnect(): void {
    this.entry.disconnected = true;
    this.entry.observed.clear();
  }
}

function triggerResize(): void {
  for (const obs of observers) {
    if (!obs.disconnected) {
      obs.callback([], {} as ResizeObserver);
    }
  }
}

function setElementWidth(el: Element, width: number): void {
  Object.defineProperty(el, 'clientWidth', { configurable: true, value: width });
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: width,
    bottom: 150,
    width,
    height: 150,
    toJSON: () => ({}),
  });
}

function parseViewBox(svg: Element | null): [number, number, number, number] {
  const raw = svg?.getAttribute('viewBox') ?? '';
  const parts = raw.trim().split(/\s+/).map(Number);
  expect(parts).toHaveLength(4);
  return parts as [number, number, number, number];
}

const hydrated = vi.hoisted(() => ({ aaii: undefined as unknown }));
vi.mock('@/services/bootstrap', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/bootstrap')>()),
  getHydratedData: (key: string) => (key === 'aaiiSentiment' ? hydrated.aaii : undefined),
  ensureHydrated: async (key: string) => (key === 'aaiiSentiment' ? hydrated.aaii : undefined),
}));

const { ThreatTimelinePanel } = await import('@/components/ThreatTimelinePanel');
const { AAIISentimentPanel } = await import('@/components/AAIISentimentPanel');
const { SpeciesComebackPanel } = await import('@/components/SpeciesComebackPanel');
const { SupplyChainPanel } = await import('@/components/SupplyChainPanel');
const { RenewableEnergyPanel } = await import('@/components/RenewableEnergyPanel');

beforeAll(async () => {
  await initTestI18n();
});

beforeEach(() => {
  observers.length = 0;
  vi.stubGlobal('ResizeObserver', MockResizeObserver);
  document.body.innerHTML = '';
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('panel SVG charts match container width and refit on resize', () => {
  it('ThreatTimelinePanel expands its viewBox to the chart wrap width with symmetric margins and refits on resize', async () => {
    vi.useFakeTimers();
    try {
      const panel = new ThreatTimelinePanel();
      const root = panel.getElement();
      document.body.appendChild(root);
      const content = root.querySelector<HTMLElement>('.panel-content')!;
      setElementWidth(content, 440);

      const now = Date.now();
      const days = Array.from({ length: 7 }, (_, i) => {
        const d = new Date(now - (6 - i) * 24 * 60 * 60 * 1000);
        return {
          date: d.toISOString().slice(0, 10),
          counts: { critical: 10 + i, high: 40 + i * 5, medium: 80, low: 50, info: 20 },
        };
      });

      panel.updateFromServerInsights({
        status: 'ok',
        generatedAt: new Date(now).toISOString(),
        worldBrief: '',
        briefProvider: 'test',
        clusterCount: 1,
        multiSourceCount: 1,
        fastMovingCount: 0,
        topStories: [{
          primaryTitle: 'Regional alert escalated',
          primarySource: 'Reuters',
          primaryLink: 'https://example.com/1',
          pubDate: new Date(now - 10 * 60 * 1000).toISOString(),
          sourceCount: 2,
          importanceScore: 80,
          velocity: { level: 'elevated', sourcesPerHour: 3 },
          isAlert: true,
          category: 'conflict',
          threatLevel: 'high',
          countryCode: 'UA',
        }],
        threatTimeline: {
          version: 1,
          days,
          recordingSince: days[0]!.date,
          updatedAt: new Date(now).toISOString(),
        },
      });
      await vi.advanceTimersByTimeAsync(200);

      const wrap = content.querySelector<HTMLElement>('.threat-timeline-chart-wrap')!;
      expect(wrap).not.toBeNull();
      const [, , initialWidth, initialHeight] = parseViewBox(wrap.querySelector('svg'));
      expect(initialWidth).toBe(410);
      expect(initialHeight).toBe(150);

      const axis = wrap.querySelector('.threat-timeline-axis');
      expect(axis?.getAttribute('x1')).toBe('10');
      expect(axis?.getAttribute('x2')).toBe(String(initialWidth - 10));

      // Resize wider: wrap grows to 620px (inner 608px) -> viewBox follows and bars stay bounded.
      setElementWidth(wrap, 620);
      triggerResize();
      const [, , resizedWidth] = parseViewBox(wrap.querySelector('svg'));
      expect(resizedWidth).toBe(608);

      // Resize during a queued 150ms Panel refresh: after commit, afterUpdate repairs to the live wrap width.
      panel.updateFromServerInsights({
        status: 'ok',
        generatedAt: new Date(now + 1000).toISOString(),
        worldBrief: '',
        briefProvider: 'test',
        clusterCount: 2,
        multiSourceCount: 1,
        fastMovingCount: 0,
        topStories: [{
          primaryTitle: 'Follow-up alert update',
          primarySource: 'Reuters',
          primaryLink: 'https://example.com/2',
          pubDate: new Date(now - 5 * 60 * 1000).toISOString(),
          sourceCount: 3,
          importanceScore: 82,
          velocity: { level: 'elevated', sourcesPerHour: 4 },
          isAlert: true,
          category: 'conflict',
          threatLevel: 'high',
          countryCode: 'UA',
        }],
        threatTimeline: {
          version: 1,
          days,
          recordingSince: days[0]!.date,
          updatedAt: new Date(now + 1000).toISOString(),
        },
      });
      // Resize while the new HTML is still queued in Panel's debounce timer.
      setElementWidth(wrap, 520);
      triggerResize();
      expect(parseViewBox(wrap.querySelector('svg'))[2]).toBe(508);
      // When the queued HTML commits, it must still end up at the live 508px width, not the stale 608px.
      await vi.advanceTimersByTimeAsync(200);
      const committedWrap = content.querySelector<HTMLElement>('.threat-timeline-chart-wrap')!;
      setElementWidth(committedWrap, 520);
      triggerResize();
      expect(parseViewBox(committedWrap.querySelector('svg'))[2]).toBe(508);

      const barWidths = [...committedWrap.querySelectorAll('rect')].map(r => Number(r.getAttribute('width')));
      expect(barWidths.length).toBeGreaterThan(0);
      for (const bw of barWidths) expect(bw).toBeLessThanOrEqual(44);

      panel.destroy();
      expect(observers.every(o => o.disconnected)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('AAIISentimentPanel refits its 52-week spread chart viewBox to the host width', async () => {
    vi.useFakeTimers();
    try {
      const weeks = Array.from({ length: 20 }, (_, i) => ({
        date: `2026-0${Math.floor(i / 4) + 1}-${String((i % 4) * 7 + 1).padStart(2, '0')}`,
        bullish: 35 + (i % 5),
        bearish: 32 - (i % 4),
        neutral: 33,
        spread: (i % 2 === 0 ? 1 : -1) * (8 + i),
      }));
      hydrated.aaii = {
        seededAt: '2026-11-20T00:00:00.000Z',
        fallback: false,
        source: 'html',
        latest: weeks[0],
        previous: weeks[1],
        avg8w: null,
        historicalAvg: { bullish: 37.5, bearish: 31, neutral: 31.5 },
        extremes: { spreadBelow20: 1, bullishAbove50: 0, bearishAbove50: 0 },
        weeks,
      };

      const panel = new AAIISentimentPanel();
      const root = panel.getElement();
      document.body.appendChild(root);
      const content = root.querySelector<HTMLElement>('.panel-content')!;
      setElementWidth(content, 440);

      await panel.fetchData();
      await vi.advanceTimersByTimeAsync(200);

      const host = content.querySelector<HTMLElement>('.aaii-spark-host')!;
      expect(host).not.toBeNull();
      const [, , initialWidth, initialHeight] = parseViewBox(host.querySelector('svg'));
      expect(initialWidth).toBe(424);
      expect(initialHeight).toBe(60);

      setElementWidth(host, 560);
      triggerResize();
      const [, , resizedWidth] = parseViewBox(host.querySelector('svg'));
      expect(resizedWidth).toBe(560);

      panel.destroy();
      expect(observers.every(o => o.disconnected)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('SpeciesComebackPanel measures sparkline card width and refits on resize', async () => {
    const panel = new SpeciesComebackPanel();
    const root = panel.getElement();
    document.body.appendChild(root);

    panel.setData([{
      id: 'humpback',
      commonName: 'Humpback Whale',
      scientificName: 'Megaptera novaeangliae',
      populationTrend: 'increasing',
      recoveryStatus: 'recovering',
      iucnCategory: 'LC',
      region: 'Global Oceans',
      photoUrl: 'https://example.com/whale.jpg',
      summaryText: 'Recovered after commercial whaling ban.',
      source: 'IUCN',
      lastUpdated: '2026-01-01',
      populationData: [
        { year: 1980, value: 10000 },
        { year: 2000, value: 40000 },
        { year: 2024, value: 84000 },
      ],
    }]);

    const sparkDiv = root.querySelector<HTMLDivElement>('.species-sparkline')!;
    sparkDiv.style.paddingLeft = '8px';
    sparkDiv.style.paddingRight = '8px';
    setElementWidth(sparkDiv, 420);
    await Promise.resolve();

    const [, , initialWidth] = parseViewBox(sparkDiv.querySelector('svg'));
    expect(initialWidth).toBe(404);

    setElementWidth(sparkDiv, 540);
    triggerResize();
    const [, , resizedWidth] = parseViewBox(sparkDiv.querySelector('svg'));
    expect(resizedWidth).toBe(524);

    panel.destroy();
    expect(observers.every(o => o.disconnected)).toBe(true);
  });

  it('SupplyChainPanel spans shipping sparklines across the full card width and refits on resize', async () => {
    vi.useFakeTimers();
    try {
      const panel = new SupplyChainPanel();
      const root = panel.getElement();
      document.body.appendChild(root);
      const content = root.querySelector<HTMLElement>('.panel-content')!;
      setElementWidth(content, 440);

      panel.updateShippingStress({
        stressScore: 42,
        stressLevel: 'moderate',
        carriers: [{
          symbol: 'ZIM',
          name: 'ZIM Integrated Shipping',
          carrierType: 'carrier',
          price: 18.5,
          changePct: 2.1,
          sparkline: [16, 17, 17.5, 18.2, 18.5],
        }],
      } as Parameters<typeof panel.updateShippingStress>[0]);
      await vi.advanceTimersByTimeAsync(200);

      // Switch to the Shipping Stress tab to render carrier sparklines.
      const stressTab = content.querySelector<HTMLElement>('.panel-tab[data-tab="stress"]')!;
      stressTab.click();
      await vi.advanceTimersByTimeAsync(200);

      const host = content.querySelector<HTMLElement>('.sc-sparkline-host')!;
      expect(host).not.toBeNull();
      const svg = host.querySelector('svg');
      expect(svg?.getAttribute('width')).toBe('100%');
      const [, , initialWidth] = parseViewBox(svg);
      expect(initialWidth).toBe(400);

      setElementWidth(host, 510);
      triggerResize();
      const [, , resizedWidth] = parseViewBox(host.querySelector('svg'));
      expect(resizedWidth).toBe(510);

      panel.destroy();
      expect(observers.every(o => o.disconnected)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('RenewableEnergyPanel renders charts even before layout (clientWidth === 0) and refits on resize', () => {
    const panel = new RenewableEnergyPanel();
    const root = panel.getElement();
    document.body.appendChild(root);

    // Before layout, clientWidth is 0 — charts must still render (not abort on 0 - 16 = -16).
    panel.setData({
      state: 'live',
      cachedAt: null,
      data: {
        globalPercentage: 31.4,
        globalYear: 2024,
        historicalData: [
          { year: 2020, value: 27 },
          { year: 2022, value: 29 },
          { year: 2024, value: 31.4 },
        ],
        regions: [{ code: 'EU', name: 'Europe', percentage: 44, year: 2024 }],
      },
    });
    panel.setCapacityData([
      { source: 'SUN', name: 'Solar', data: [{ year: 2020, capacityMw: 50000 }, { year: 2024, capacityMw: 110000 }] },
      { source: 'WND', name: 'Wind', data: [{ year: 2020, capacityMw: 118000 }, { year: 2024, capacityMw: 150000 }] },
      { source: 'COL', name: 'Coal', data: [{ year: 2020, capacityMw: 215000 }, { year: 2024, capacityMw: 175000 }] },
    ]);

    const sparkHost = root.querySelector<HTMLElement>('.renewable-sparkline-section')!;
    const capHost = root.querySelector<HTMLElement>('.capacity-chart-host')!;
    expect(sparkHost.querySelector('svg')).not.toBeNull();
    expect(capHost.querySelector('svg')).not.toBeNull();

    setElementWidth(sparkHost, 420);
    setElementWidth(capHost, 436);
    triggerResize();

    expect(parseViewBox(sparkHost.querySelector('svg'))[2]).toBe(420);
    expect(parseViewBox(capHost.querySelector('svg'))[2]).toBe(436);

    panel.destroy();
    expect(observers.every(o => o.disconnected)).toBe(true);
  });
});
