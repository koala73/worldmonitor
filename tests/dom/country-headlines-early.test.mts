/**
 * Country headlines, the timeline and nearby infrastructure use nothing from
 * the signal reads, which take seconds. They start as soon as the brief opens.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppContext } from '@/app/app-context';
import type { CountryCoverage } from '@/services/country-coverage';
import type { CountryBriefSignals, NewsItem } from '@/types';

interface Deferred<T> { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void }

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((settle, fail) => { resolve = settle; reject = fail; });
  return { promise, resolve, reject };
}

const mocks = vi.hoisted(() => ({
  coverage: vi.fn(),
  premiumFetch: vi.fn(),
  geometryLoaded: true,
  preloadGeometry: vi.fn(async () => {}),
  renders: [] as string[][],
}));

vi.mock('@/services/country-coverage', () => ({
  fetchCountryCoverage: (...args: unknown[]) => mocks.coverage(...args),
}));
vi.mock('@/services/premium-fetch', () => ({
  premiumFetch: (...args: unknown[]) => mocks.premiumFetch(...args),
}));
vi.mock('@/components/CountryTimeline', () => ({
  CountryTimeline: class {
    render(events: Array<{ label: string }>) { mocks.renders.push(events.map(event => event.label).sort()); }
    destroy() {}
  },
}));
vi.mock('@/services/country-geometry', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/country-geometry')>(),
  preloadCountryGeometry: () => mocks.preloadGeometry(),
  isCountryGeometryLoaded: () => mocks.geometryLoaded,
  hasCountryGeometry: () => mocks.geometryLoaded,
  isCoordinateInCountry: (lat: number) => (mocks.geometryLoaded ? lat === 46 : null),
  getCountryCentroid: () => ({ lat: 46, lon: 2 }),
}));
vi.mock('@/utils/after-paint', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/utils/after-paint')>(),
  yieldToMain: async () => {},
}));
vi.mock('@/app/lazy-services', () => ({
  getSignalAggregator: async () => ({ getCountryClusters: () => [], getRegionalConvergence: () => [] }),
}));
vi.mock('@/services/imf-country-data', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/imf-country-data')>(),
  getImfCountryBundle: async () => ({ macro: null, growth: null, labor: null, external: null, fetchedAt: 0 }),
}));
vi.mock('@/services/prediction', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/prediction')>(),
  fetchCountryMarkets: async () => [],
}));
vi.mock('@/services/panel-gating', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/panel-gating')>(),
  hasPremiumAccess: () => false,
}));
vi.mock('@/services/analysis-framework-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/analysis-framework-store')>(),
  subscribeFrameworkChange: () => () => {},
  getActiveFrameworkForPanel: () => ({ systemPromptAppend: 'Focus on energy.' }),
}));
vi.mock('@/services/related-assets', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/related-assets')>(),
  preloadInfrastructureTables: async () => {},
}));
vi.mock('@/services/military-base-config', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/military-base-config')>(),
  preloadMilitaryBases: async () => [],
  getCachedMilitaryBases: () => [],
}));

import { CountryIntelManager } from '@/app/country-intel';

const loaded = newsItem('Chile senate votes on budget');
const late = newsItem('Chile rail strike begins');
const fetched = newsItem('Chile opens energy talks');
const coverageEvent = { timestamp: Date.now() - 3_600_000, lane: 'protest' as const, label: 'Chile farmers protest in Santiago', severity: 'medium' as const };
// Chile has no fallback box, so this event needs the loaded outline.
const quake = { magnitude: 4.2, place: 'Offshore ridge', location: { latitude: 46, longitude: 2 }, occurredAt: Date.now() - 7_200_000 };
const QUAKE_LABEL = 'M4.2 Offshore ridge';
const DETAILS = { critical: 0, high: 1, medium: 0, low: 0, recentHigh: [] };

function newsItem(title: string): NewsItem {
  return { source: 'Test wire', title, link: `https://example.com/${encodeURIComponent(title)}`, pubDate: new Date(), isAlert: false };
}

function createHarness(allNews: NewsItem[] = [loaded]) {
  let visible = false;
  let code = '';
  let close = () => {};
  const log: string[] = [];
  const news: Array<{ code: string; titles: string[] }> = [];
  const mount = document.createElement('div');
  const page = {
    signal: new AbortController().signal,
    onClose: (callback: () => void) => { close = callback; },
    getCode: () => code,
    getName: () => ({ CL: 'Chile', DE: 'Germany' })[code] ?? null,
    isVisible: () => visible,
    hide: () => { visible = false; code = ''; },
    show: (_country: string, next: string) => { visible = true; code = next; },
    showLoading: () => { visible = true; code = '__loading__'; },
    updateNews: (items: NewsItem[]) => { log.push('news'); news.push({ code, titles: items.map(item => item.title) }); },
    updateInfrastructure: () => { log.push('infrastructure'); },
    updateSignalDetails: () => { log.push('signals'); },
    setSectionFailure: (section: string, state: string) => { log.push(`${section} ${state}`); },
    updateBrief: () => { log.push('brief'); },
    updateMilitaryActivity: () => {},
    updateEconomicIndicators: () => {},
    updateStock: () => {},
    updateMarkets: () => {},
    getTimelineMount: () => mount,
  };
  const ctx = {
    countryBriefPage: page,
    countryTimeline: null,
    isDestroyed: false,
    allNews,
    latestClusters: [],
    intelligenceCache: { earthquakes: [quake] },
    map: { clearCountryHighlight() {}, setRenderPaused() {}, highlightCountry() {}, fitCountry() {} },
  } as unknown as AppContext;
  const manager = new CountryIntelManager(ctx);
  const signals = deferred<typeof DETAILS>();
  Reflect.set(manager, 'ensureCountryBriefPage', async () => true);
  Reflect.set(manager, 'getCountrySignals', async () => ({}) as CountryBriefSignals);
  Reflect.set(manager, 'buildSignalDetails', () => signals.promise);
  return {
    ctx, manager, log, news, signals,
    bindClose: async () => {
      const { CountryDeepDivePanel } = await import('@/components/CountryDeepDivePanel');
      const onClose = vi.spyOn(CountryDeepDivePanel.prototype, 'onClose').mockImplementation(callback => { close = callback; });
      await Reflect.get(manager, 'createCountryBriefPage').call(manager);
      onClose.mockRestore();
      ctx.countryBriefPage = page as unknown as AppContext['countryBriefPage'];
    },
    close: () => { page.hide(); close(); },
    open: (next = 'CL', opts = {}) => manager.openCountryBriefByCode(next, next, { trackAnalytics: false, ...opts }),
  };
}

const last = <T,>(items: T[]) => items[items.length - 1];
const coverageSignal = (call = 0) => (mocks.coverage.mock.calls[call]![2] as { signal: AbortSignal }).signal;
const briefContext = () => {
  const call = mocks.premiumFetch.mock.calls.map(([url]) => String(url)).find(url => url.includes('get-country-intel-brief'));
  return new URL(call!, 'https://worldmonitor.app').searchParams.get('context') ?? '';
};

describe('country headlines during the signal reads', () => {
  let coverage: Deferred<CountryCoverage>;
  const rejections: unknown[] = [];
  const onRejection = (error: unknown) => { rejections.push(error); };

  beforeEach(() => {
    coverage = deferred<CountryCoverage>();
    mocks.coverage.mockReset().mockImplementation(() => coverage.promise);
    mocks.premiumFetch.mockReset().mockImplementation(async () => Response.json({}, { status: 503 }));
    mocks.preloadGeometry.mockReset().mockResolvedValue(undefined);
    mocks.geometryLoaded = true;
    mocks.renders.length = 0;
    rejections.length = 0;
    process.on('unhandledRejection', onRejection);
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
    process.off('unhandledRejection', onRejection);
    expect(rejections).toEqual([]);
    vi.restoreAllMocks();
  });

  it('shows headlines, the timeline and infrastructure before the signal reads finish', async () => {
    const { open, log, news, signals } = createHarness();
    const opening = open();
    await vi.waitFor(() => expect(mocks.renders).toEqual([[QUAKE_LABEL]]));
    expect(mocks.coverage).toHaveBeenCalledOnce();
    expect(log).toContain('infrastructure');

    coverage.resolve({ headlines: [fetched], timelineEvents: [] });
    await vi.waitFor(() => expect(news.map(update => update.titles)).toEqual([[loaded.title], [loaded.title, fetched.title]]));
    expect(log).not.toContain('signals');
    expect(log).not.toContain('brief');

    signals.resolve(DETAILS);
    await opening;
    expect(log.indexOf('signals')).toBeLessThan(log.indexOf('brief'));
    expect(news).toHaveLength(2);
    expect(briefContext()).toContain(loaded.title);
  });

  it('keeps the headlines and marks the signals section when the signal reads fail', async () => {
    const { open, log, news, signals } = createHarness();
    const opening = open();
    coverage.resolve({ headlines: [fetched], timelineEvents: [] });
    await vi.waitFor(() => expect(news).toHaveLength(2));
    signals.reject(new Error('dropped connection'));
    await opening;
    expect(log).toContain('signals unavailable');
    expect(news).toHaveLength(2);
    expect(last(log)).toBe('brief');
  });

  it('adds news that loads during the signal reads, beside the fetched headlines', async () => {
    const { ctx, open, news, signals } = createHarness([]);
    const opening = open();
    coverage.resolve({ headlines: [fetched], timelineEvents: [] });
    await vi.waitFor(() => expect(news).toHaveLength(2));
    ctx.allNews = [loaded, late];
    signals.resolve(DETAILS);
    await opening;
    expect([...last(news)!.titles].sort()).toEqual([fetched.title, late.title, loaded.title].sort());
    expect(briefContext()).toContain(late.title);
    expect(briefContext()).toContain(loaded.title);
  });

  it('uses a severity the AI classifier raises in place during the signal reads', async () => {
    const promoted = newsItem('Chile port closes after blast');
    promoted.pubDate = new Date(loaded.pubDate.getTime() - 60_000);
    const { open, news, signals } = createHarness([loaded, promoted]);
    const opening = open();
    coverage.resolve({ headlines: [fetched], timelineEvents: [] });
    await vi.waitFor(() => expect(last(news)!.titles).toEqual([loaded.title, promoted.title, fetched.title]));
    promoted.threat = { level: 'critical', category: 'conflict', confidence: 0.9, source: 'llm' };
    promoted.isAlert = true;
    signals.resolve(DETAILS);
    await opening;
    expect(last(news)!.titles).toEqual([promoted.title, loaded.title, fetched.title]);
    expect(news).toHaveLength(3);
    const context = briefContext();
    expect(context.indexOf(promoted.title)).toBeGreaterThan(-1);
    expect(context.indexOf(promoted.title)).toBeLessThan(context.indexOf(loaded.title));
  });

  it.each<[string, Partial<NewsItem>]>([
    ['severity', { threat: { level: 'critical', category: 'conflict', confidence: 0.9, source: 'llm' } }],
    ['source', { source: 'Other wire' }],
    ['publisher', { publisher: 'Reuters' }],
    ['original publisher', { originPublisher: 'Reuters' }],
    ['source tier', { tier: 1 }],
    ['link', { link: 'https://example.com/moved' }],
    ['date', { pubDate: new Date(Date.now() - 3_600_000) }],
    ['missing date flag', { pubDateMissing: true }],
  ])('redraws a lone headline when only its %s changes', async (_field, change) => {
    const only = newsItem('Chile port closes after blast');
    const { open, news, signals } = createHarness([only]);
    const opening = open();
    await vi.waitFor(() => expect(news).toHaveLength(1));
    Object.assign(only, change);
    signals.resolve(DETAILS);
    await opening;
    expect(news).toHaveLength(2);
  });

  it('does not redraw when a news refresh brings the same headlines', async () => {
    const { ctx, open, news, signals } = createHarness();
    const opening = open();
    await vi.waitFor(() => expect(news).toHaveLength(1));
    ctx.allNews = [{ ...loaded }];
    signals.resolve(DETAILS);
    await opening;
    expect(news).toHaveLength(1);
  });

  it('cancels the headline request when another country opens', async () => {
    const { open, news, signals } = createHarness();
    const first = open('CL');
    await vi.waitFor(() => expect(mocks.coverage).toHaveBeenCalledOnce());
    const second = open('DE');
    expect(coverageSignal().aborted).toBe(true);
    coverage.reject(coverageSignal().reason);
    coverage = deferred<CountryCoverage>();
    await vi.waitFor(() => expect(mocks.coverage).toHaveBeenCalledTimes(2));
    signals.resolve(DETAILS);
    coverage.resolve({ headlines: [], timelineEvents: [] });
    await Promise.all([first, second]);
    expect(coverageSignal(1).aborted).toBe(false);
    expect(news.filter(update => update.code === 'DE').flatMap(update => update.titles)).toEqual([]);
  });

  it.each(['close', 'destroy'] as const)('drops headlines that arrive after %s', async (action) => {
    const harness = createHarness();
    await harness.bindClose();
    const opening = harness.open();
    await vi.waitFor(() => expect(mocks.renders).toHaveLength(1));
    if (action === 'close') harness.close();
    else harness.manager.destroy();
    harness.signals.reject(new DOMException('Country view changed', 'AbortError'));
    coverage.resolve({ headlines: [fetched], timelineEvents: [coverageEvent] });
    await opening;
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(harness.news).toHaveLength(1);
    expect(mocks.renders).toHaveLength(1);
    expect(harness.log).not.toContain('brief');
  });

  it('keeps an agent open visible when its signal aborts after the brief is shown', async () => {
    const { open, news, signals } = createHarness();
    const agent = new AbortController();
    const opening = open('CL', { owner: 'agent', signal: agent.signal });
    await vi.waitFor(() => expect(news).toHaveLength(1));
    agent.abort();
    expect(coverageSignal().aborted).toBe(false);
    coverage.resolve({ headlines: [fetched], timelineEvents: [] });
    signals.resolve(DETAILS);
    await opening;
    expect(last(news)!.titles).toEqual([loaded.title, fetched.title]);
  });

  it.each(['a retry', 'another caller'])('draws the timeline and infrastructure again when the outline fails early and loads by %s', async (by) => {
    mocks.geometryLoaded = false;
    const { log, open, signals } = createHarness();
    const infrastructure = () => log.filter(entry => entry === 'infrastructure').length;
    const opening = open();
    coverage.resolve({ headlines: [], timelineEvents: [coverageEvent] });
    await vi.waitFor(() => expect(last(mocks.renders)).toEqual([coverageEvent.label]));
    const early = infrastructure();
    if (by === 'another caller') mocks.geometryLoaded = true;
    else mocks.preloadGeometry.mockImplementation(async () => { mocks.geometryLoaded = true; });
    signals.resolve(DETAILS);
    await opening;
    await vi.waitFor(() => expect(last(mocks.renders)).toEqual([coverageEvent.label, QUAKE_LABEL]));
    await vi.waitFor(() => expect(infrastructure()).toBeGreaterThan(early));
  });

  it('draws the timeline and infrastructure once more at most when the outline was already loaded', async () => {
    const { log, open, signals } = createHarness();
    const opening = open();
    await vi.waitFor(() => expect(log.filter(entry => entry === 'infrastructure')).toHaveLength(2));
    signals.resolve(DETAILS);
    await opening;
    expect(log.filter(entry => entry === 'infrastructure')).toHaveLength(2);
    expect(mocks.renders).toHaveLength(1);
  });

  it.each([
    'signals coverage',
    'coverage signals',
    'geometry signals coverage',
    'signals geometry coverage',
    'signals coverage geometry',
    'geometry coverage signals',
    'coverage geometry signals',
    'coverage signals geometry',
  ])('ends with every timeline event when they arrive as %s', async (sequence) => {
    const order = sequence.split(' ');
    const geometry = deferred();
    if (order.includes('geometry')) {
      mocks.geometryLoaded = false;
      mocks.preloadGeometry.mockImplementation(() => geometry.promise);
    }
    const { open, signals } = createHarness();
    const opening = open();
    const arrived = new Set<string>();
    const settled = () => vi.waitFor(() => expect(last(mocks.renders)).toEqual([
      ...(arrived.has('coverage') ? [coverageEvent.label] : []),
      ...(mocks.geometryLoaded ? [QUAKE_LABEL] : []),
    ]));
    await settled();
    for (const step of order) {
      if (step === 'signals') signals.resolve(DETAILS);
      else if (step === 'coverage') coverage.resolve({ headlines: [], timelineEvents: [coverageEvent] });
      else { mocks.geometryLoaded = true; geometry.resolve(); }
      arrived.add(step);
      await settled();
    }
    await opening;
    expect(last(mocks.renders)).toEqual([coverageEvent.label, QUAKE_LABEL]);
  });
});
