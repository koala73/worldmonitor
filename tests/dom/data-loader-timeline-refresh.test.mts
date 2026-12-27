import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppContext } from '@/app/app-context';
import { DisplacementServiceClient } from '@/generated/client/worldmonitor/displacement/v1/service_client';
import type { ConflictEvent } from '@/services/conflict';
import { dataFreshness } from '@/services/data-freshness';
import type { Earthquake } from '@/services/earthquakes';
import type { ExposureCoverage, PopulationExposure, SocialUnrestEvent } from '@/types';

// data-loader reads this flag once, when it is imported.
vi.hoisted(() => { vi.stubEnv('VITE_ENABLE_IRAN_ATTACKS', 'true'); });

const mocks = vi.hoisted(() => ({
  fetchEarthquakes: vi.fn(),
  fetchNaturalEvents: vi.fn(),
  fetchImdCycloneMarine: vi.fn(),
  fetchProtestEvents: vi.fn(),
  getProtestStatus: vi.fn(() => ({ acledConfigured: true, gdeltAvailable: true })),
  fetchConflictEvents: vi.fn(),
  fetchIranEvents: vi.fn(),
  fetchUcdpEvents: vi.fn(),
  fetchMilitaryFlights: vi.fn(),
  getMilitaryVesselsModule: vi.fn(),
  fetchInternetOutages: vi.fn(),
  fetchUnhcrPopulation: vi.fn(),
  fetchClimateAnomalies: vi.fn(),
  fetchSecurityAdvisories: vi.fn(),
  fetchUSNIFleetReport: vi.fn(),
  ensureHydrated: vi.fn(),
  getHydratedData: vi.fn(),
  isDesktopRuntime: vi.fn(() => true),
  hasPremiumAccess: vi.fn(() => false),
  isInLearningMode: vi.fn(() => true),
  getCachedScores: vi.fn(() => null),
  getSignalAggregator: vi.fn(),
}));

vi.mock('@/services/earthquakes', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/earthquakes')>(),
  fetchEarthquakes: mocks.fetchEarthquakes,
}));

vi.mock('@/services/eonet', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/eonet')>(),
  fetchNaturalEvents: mocks.fetchNaturalEvents,
}));

vi.mock('@/services/imd-cyclone-marine', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/imd-cyclone-marine')>(),
  fetchImdCycloneMarine: mocks.fetchImdCycloneMarine,
}));

vi.mock('@/services/unrest', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/unrest')>(),
  fetchProtestEvents: mocks.fetchProtestEvents,
  getProtestStatus: mocks.getProtestStatus,
}));

vi.mock('@/services/conflict', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/conflict')>(),
  fetchConflictEvents: mocks.fetchConflictEvents,
  fetchIranEvents: mocks.fetchIranEvents,
  fetchUcdpEvents: mocks.fetchUcdpEvents,
}));

vi.mock('@/services/military-flights', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/military-flights')>(),
  fetchMilitaryFlights: mocks.fetchMilitaryFlights,
}));

vi.mock('@/services/military-vessels-lazy', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/military-vessels-lazy')>(),
  getMilitaryVesselsModule: mocks.getMilitaryVesselsModule,
}));

vi.mock('@/services/infrastructure', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/infrastructure')>(),
  fetchInternetOutages: mocks.fetchInternetOutages,
}));

vi.mock('@/services/displacement', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/displacement')>(),
  fetchUnhcrPopulation: mocks.fetchUnhcrPopulation,
}));

vi.mock('@/services/climate', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/climate')>(),
  fetchClimateAnomalies: mocks.fetchClimateAnomalies,
}));

vi.mock('@/services/security-advisories', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/security-advisories')>(),
  fetchSecurityAdvisories: mocks.fetchSecurityAdvisories,
}));

vi.mock('@/services/cached-theater-posture',()=>({fetchCachedTheaterPosture:async()=>null}));

vi.mock('@/services/usni-fleet', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/usni-fleet')>(),
  fetchUSNIFleetReport: mocks.fetchUSNIFleetReport,
}));

vi.mock('@/services/bootstrap', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/bootstrap')>(),
  ensureHydrated: mocks.ensureHydrated,
  getHydratedData: mocks.getHydratedData,
}));

vi.mock('@/services/runtime', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/runtime')>(),
  isDesktopRuntime: mocks.isDesktopRuntime,
}));

vi.mock('@/services/panel-gating', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/panel-gating')>(),
  hasPremiumAccess: mocks.hasPremiumAccess,
}));

vi.mock('@/services/country-instability', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/country-instability')>(),
  isInLearningMode: mocks.isInLearningMode,
}));

vi.mock('@/services/cached-risk-scores', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/cached-risk-scores')>(),
  getCachedScores: mocks.getCachedScores,
}));

vi.mock('@/app/lazy-services', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/app/lazy-services')>(),
  getSignalAggregator: mocks.getSignalAggregator,
}));

// #6677: move the data-loader graph transform into the file import phase.
await import('@/app/data-loader');

const emptyImd = {
  coverageState: 'unavailable',
  cycloneEvents: [],
  portAlerts: [],
  marineBulletins: [],
  sourceName: 'India Meteorological Department',
  sourceUrl: 'https://api.imd.gov.in/public/api_reference.html',
};

const vesselsModule = {
  isMilitaryVesselTrackingConfigured: () => false,
  initMilitaryVesselStream: vi.fn(),
  fetchMilitaryVessels: vi.fn(async () => ({ vessels: [], clusters: [] })),
};

const earthquake: Earthquake = {
  id: 'eq-1',
  place: 'California',
  magnitude: 4.2,
  depthKm: 10,
  location: { latitude: 34.05, longitude: -118.25 },
  occurredAt: Date.parse('2026-09-01T00:00:00.000Z'),
  sourceUrl: 'https://example.test/eq-1',
  source: 'usgs',
  category: 'earthquake',
  agencyIds: {},
};

const protestEvent = {
  id: 'fr-protest-1',
  title: 'National protest in France',
  eventType: 'protest',
  country: 'France',
  lat: 48.8566,
  lon: 2.3522,
  time: new Date('2026-09-01T12:00:00.000Z'),
  severity: 'medium',
  sources: ['test'],
  sourceType: 'rss',
  confidence: 'high',
  validated: true,
} as SocialUnrestEvent;

const protestData = {
  events: [protestEvent],
  byCountry: new Map<string, SocialUnrestEvent[]>([['France', [protestEvent]]]),
  highSeverityCount: 0,
  sources: { acled: 1, gdelt: 0 },
};

const conflictEvent: ConflictEvent = {
  id: 'ua-conflict-1',
  eventType: 'battle',
  subEventType: '',
  country: 'Ukraine',
  location: 'Kyiv',
  lat: 50.45,
  lon: 30.52,
  time: new Date('2026-09-01T12:00:00.000Z'),
  fatalities: 0,
  actors: [],
  source: 'test',
};

const conflictData = {
  events: [conflictEvent],
  byCountry: new Map<string, ConflictEvent[]>([['Ukraine', [conflictEvent]]]),
  totalFatalities: 0,
  count: 1,
};

const flight = { id: 'flight-1', lat: 51.5, lon: -0.1 } as never;

async function makeLoader() {
  const refreshOpenCountryMilitary = vi.fn();
  const refreshOpenCountryTimeline = vi.fn();
  const ctx = {
    intelligenceCache: {},
    inFlight: new Set<string>(),
    mapLayers: {},
    map: {
      setEarthquakes: vi.fn(),
      setNaturalEvents: vi.fn(),
      setProtests: vi.fn(),
      setLayerLoading: vi.fn(),
      setLayerReady: vi.fn(),
      setMilitaryFlights: vi.fn(),
      setMilitaryVessels: vi.fn(),
      updateMilitaryForEscalation: vi.fn(),
      setCIIScores: vi.fn(),
    },
    statusPanel: { updateApi: vi.fn(), updateFeed: vi.fn() },
    panels: {},
    panelSettings: {},
    isDestroyed: false,
  } as unknown as AppContext;
  const { DataLoaderManager } = await import('@/app/data-loader');
  const loader = new DataLoaderManager(ctx, {
    renderCriticalBanner: () => undefined,
    refreshOpenCountryBrief: () => undefined,
    refreshOpenCountryMilitary,
    refreshOpenCountryTimeline,
  });
  return { loader, ctx, refreshOpenCountryMilitary, refreshOpenCountryTimeline };
}

describe('DataLoaderManager cache-to-timeline callbacks', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('unexpected fetch in timeline callback test');
    }));
    mocks.fetchEarthquakes.mockReset().mockRejectedValue(new Error('earthquakes unused'));
    mocks.fetchNaturalEvents.mockReset().mockResolvedValue([]);
    mocks.fetchImdCycloneMarine.mockReset().mockResolvedValue(emptyImd);
    mocks.fetchProtestEvents.mockReset().mockRejectedValue(new Error('protests unused'));
    mocks.getProtestStatus.mockReset().mockReturnValue({ acledConfigured: true, gdeltAvailable: true });
    mocks.fetchConflictEvents.mockReset().mockRejectedValue(new Error('conflicts unused'));
    mocks.fetchUcdpEvents.mockReset().mockRejectedValue(new Error('ucdp unused'));
    mocks.fetchMilitaryFlights.mockReset().mockRejectedValue(new Error('flights unused'));
    mocks.getMilitaryVesselsModule.mockReset().mockResolvedValue(vesselsModule);
    mocks.fetchInternetOutages.mockReset().mockRejectedValue(new Error('outages unused'));
    mocks.fetchUnhcrPopulation.mockReset().mockRejectedValue(new Error('unhcr unused'));
    mocks.fetchClimateAnomalies.mockReset().mockRejectedValue(new Error('climate unused'));
    mocks.fetchSecurityAdvisories.mockReset().mockRejectedValue(new Error('advisories unused'));
    mocks.fetchUSNIFleetReport.mockReset().mockResolvedValue(null);
    mocks.ensureHydrated.mockReset().mockResolvedValue(undefined);
    mocks.getHydratedData.mockReset().mockReturnValue(undefined);
    mocks.isDesktopRuntime.mockReset().mockReturnValue(true);
    mocks.hasPremiumAccess.mockReset().mockReturnValue(false);
    mocks.isInLearningMode.mockReset().mockReturnValue(true);
    mocks.getCachedScores.mockReset().mockReturnValue(null);
    mocks.getSignalAggregator.mockReset().mockResolvedValue({
      ingestOutages: vi.fn(),
      ingestProtests: vi.fn(),
      ingestFlights: vi.fn(),
      ingestVessels: vi.fn(),
    });
    vesselsModule.fetchMilitaryVessels.mockReset().mockResolvedValue({ vessels: [], clusters: [] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('can recover omitted earthquakes while the partial bootstrap write is still pending', async () => {
    const { loader, ctx } = await makeLoader();
    const bootstrap = await import('@/services/bootstrap');
    const ingest = vi.spyOn(await import('@/services/geo-convergence'), 'ingestEarthquakes');
    const storage = await import('@/services/persistent-cache');
    const saved = { ...earthquake, id: 'pending' };
    const read = vi.spyOn(storage, 'getPersistentCache').mockResolvedValue(null).mockResolvedValueOnce({
      key: 'bootstrap:tier:fast:v2', updatedAt: Date.now(), data: { earthquakes: { earthquakes: [saved] } },
    });
    let finish!: () => void;
    vi.spyOn(storage, 'setPersistentCache').mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ data: { outages: { items: [] } }, missing: ['earthquakes'] }));
    try {
      await bootstrap.fetchBootstrapData();
      await loader.loadNatural();
      expect(ctx.map!.setEarthquakes).toHaveBeenCalledWith([saved]);
      expect(ingest).toHaveBeenCalledWith([saved]);
      expect(read.mock.calls.filter(([key]) => key.startsWith('bootstrap:tier:fast'))).toHaveLength(1);
    } finally {
      finish?.();
      bootstrap.__testing__.resetBootstrapForTests();
    }
  });

  it.each([
    { hours: 1, desktop: false, suffix: '', usable: true },
    { hours: 25, desktop: false, suffix: '', usable: false },
    // The desktop bridge is unavailable in this fixture. Browser storage can
    // supply the current tier but cannot prove a legacy copy is safe to use.
    { hours: 1, desktop: true, suffix: ':v2', usable: true },
    { hours: 1, desktop: true, suffix: '', usable: false },
  ])('checks saved earthquakes after RPC failure ($hours hours, desktop=$desktop, tier=fast$suffix)', async ({ hours, desktop, suffix, usable }) => {
    mocks.isDesktopRuntime.mockReturnValue(desktop);
    const { loader, ctx } = await makeLoader();
    const tier = 'bootstrap:tier:fast' + suffix;
    const key = 'worldmonitor-persistent-cache:' + tier;
    const now = Date.now();
    const saved = { ...earthquake, id: 'cached' };
    const update = vi.spyOn(dataFreshness, 'recordUpdate');
    const error = vi.spyOn(dataFreshness, 'recordError');
    vi.stubGlobal('indexedDB', undefined);
    localStorage.setItem(key, JSON.stringify({
      key: tier, updatedAt: now - 26 * 3600_000,
      data: { earthquakes: { earthquakes: [saved] }, __wmKeyUpdatedAt: { earthquakes: now - hours * 3600_000 } },
    }));
    try {
      await loader.loadNatural();
      const expected = usable ? [saved] : [];
      expect(ctx.map!.setEarthquakes).toHaveBeenLastCalledWith(expected);
      expect(ctx.intelligenceCache.earthquakes).toEqual(expected);
      expect(ctx.statusPanel!.updateApi).toHaveBeenCalledWith('USGS', expect.objectContaining({
        status: usable ? 'warning' : 'error',
      }));
      expect(error).toHaveBeenCalledWith('usgs', expect.any(String));
      expect(update).not.toHaveBeenCalledWith('usgs', expect.any(Number));
      mocks.fetchEarthquakes.mockResolvedValueOnce([]);
      await loader.loadNatural();
      expect(ctx.map!.setEarthquakes).toHaveBeenLastCalledWith([]);
      expect(ctx.statusPanel!.updateApi).toHaveBeenCalledWith('USGS', expect.objectContaining({ status: 'ok' }));
      expect(update).toHaveBeenCalledWith('usgs', 0);
      await loader.loadNatural();
      expect(ctx.map!.setEarthquakes).toHaveBeenLastCalledWith([]);
    } finally {
      localStorage.removeItem(key);
    }
  });

  it('does not let a late earthquake outage replace a newer live result', async () => {
    const { loader, ctx } = await makeLoader();
    let fail!: (reason: Error) => void;
    mocks.fetchEarthquakes.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    const earlier = loader.loadNatural();
    await vi.waitFor(() => expect(mocks.fetchEarthquakes).toHaveBeenCalledOnce());
    mocks.fetchEarthquakes.mockResolvedValueOnce([earthquake]);
    await loader.loadNatural();
    fail(new Error('late outage'));
    await earlier;
    expect(ctx.intelligenceCache.earthquakes).toEqual([earthquake]);
    expect(ctx.map!.setEarthquakes).toHaveBeenCalledOnce();
  });

  it('invokes refreshOpenCountryTimeline after loadNatural assigns earthquakes', async () => {
    mocks.fetchEarthquakes.mockResolvedValueOnce([earthquake]);
    const { loader, ctx, refreshOpenCountryTimeline } = await makeLoader();
    refreshOpenCountryTimeline.mockImplementation(() => {
      expect(ctx.intelligenceCache.earthquakes).toEqual([earthquake]);
    });

    await loader.loadNatural();

    expect(refreshOpenCountryTimeline).toHaveBeenCalledOnce();
    expect(ctx.intelligenceCache.earthquakes).toEqual([earthquake]);
  });

  it('invokes refreshOpenCountryTimeline after loadIranEvents assigns cache', async () => {
    const strike = { id: 'strike-1', latitude: 32, longitude: 53, timestamp: 1 };
    mocks.fetchIranEvents.mockResolvedValueOnce([strike]);
    const { loader, ctx, refreshOpenCountryTimeline } = await makeLoader();
    Object.assign(ctx.map!, { setIranEvents: vi.fn() });
    refreshOpenCountryTimeline.mockImplementation(() => {
      expect(ctx.intelligenceCache.iranEvents).toEqual([strike]);
    });

    await loader.loadIranEvents();

    expect(refreshOpenCountryTimeline).toHaveBeenCalledOnce();
  });

  it('invokes refreshOpenCountryTimeline after loadProtests assigns cache', async () => {
    mocks.fetchProtestEvents.mockResolvedValueOnce(protestData);
    const { loader, ctx, refreshOpenCountryTimeline } = await makeLoader();
    refreshOpenCountryTimeline.mockImplementation(() => {
      expect(ctx.intelligenceCache.protests).toEqual(protestData);
    });

    await loader.loadProtests();

    expect(refreshOpenCountryTimeline).toHaveBeenCalledOnce();
    expect(ctx.intelligenceCache.protests).toEqual(protestData);
  });

  it('invokes refreshOpenCountryTimeline after the intelligence protest path assigns cache', async () => {
    mocks.fetchProtestEvents.mockResolvedValueOnce(protestData);
    const { loader, ctx, refreshOpenCountryTimeline } = await makeLoader();
    refreshOpenCountryTimeline.mockImplementation(() => {
      expect(ctx.intelligenceCache.protests).toEqual(protestData);
    });

    await loader.loadIntelligenceSignals();

    expect(refreshOpenCountryTimeline).toHaveBeenCalledOnce();
    expect(ctx.intelligenceCache.protests).toEqual(protestData);
  });

  it('invokes refreshOpenCountryTimeline after the intelligence conflict path assigns cache', async () => {
    mocks.fetchConflictEvents.mockResolvedValueOnce(conflictData);
    const { loader, ctx, refreshOpenCountryTimeline } = await makeLoader();
    refreshOpenCountryTimeline.mockImplementation(() => {
      expect(ctx.intelligenceCache.conflicts).toEqual(conflictData.events);
    });

    await loader.loadIntelligenceSignals();

    expect(refreshOpenCountryTimeline).toHaveBeenCalledOnce();
    expect(ctx.intelligenceCache.conflicts).toEqual(conflictData.events);
  });

  it.each([
    { panel: false, layer: false, requests: 0 },
    { panel: true, layer: false, requests: 1 },
    { panel: false, layer: true, requests: 1 },
    { panel: true, layer: true, requests: 1 },
  ])('loads UNHCR for country data and DTM on demand (panel=$panel, layer=$layer)', async ({ panel, layer, requests }) => {
    const { loader, ctx } = await makeLoader();
    // Empty responses stay uncached, so each case observes its own RPC.
    const dtm = vi.spyOn(DisplacementServiceClient.prototype, 'getInternalDisplacement')
      .mockResolvedValue({ dataAvailable: false, operations: [], fetchedAt: 0 });
    // An enabled panel can still be waiting for its lazy mount.
    ctx.panelSettings.displacement = { name: 'Displacement', enabled: panel };
    ctx.mapLayers.displacement = layer;

    await loader.loadIntelligenceSignals();

    expect(mocks.fetchUnhcrPopulation).toHaveBeenCalledOnce();
    expect(dtm).toHaveBeenCalledTimes(requests);
  });

  it('limits only eligible locations and keeps UCDP estimates after a failed refresh', async () => {
    const acled = {
      ...protestEvent, id: 'aden', city: 'Aden', country: 'Yemen', lat: 12.8, lon: 45,
      hasPreciseLocation: true,
    };
    const ucdp = {
      id: 'taiz', locationName: 'Taiz', country: 'Yemen', latitude: 13.58, longitude: 44.02,
      type_of_violence: 'state-based', hasPreciseLocation: true,
    };
    const unsupportedAcled = Array.from({ length: 10 }, (_, i) => ({
      ...acled, id: `unsupported-acled-${i}`, country: 'Chile', lat: -33.45, lon: -70.67,
    }));
    const unsupportedUcdp = Array.from({ length: 10 }, (_, i) => ({
      ...ucdp, id: `unsupported-ucdp-${i}`, latitude: 91,
    }));
    mocks.fetchProtestEvents.mockResolvedValue({ ...protestData, events: [...unsupportedAcled, acled] });
    const fullFeed = (data: unknown[], fromCache: boolean) => ({
      success: true, data, fromCache, exposure: { source: 'full-feed', events: data },
    });
    mocks.fetchUcdpEvents
      .mockResolvedValueOnce(fullFeed([...unsupportedUcdp, ucdp], false))
      .mockResolvedValueOnce({ success: false, data: [] })
      .mockResolvedValueOnce(fullFeed([ucdp], true))
      .mockResolvedValueOnce(fullFeed([ucdp], false));
    const { loader, ctx } = await makeLoader();
    const recordUpdate = vi.spyOn(dataFreshness, 'recordUpdate');
    const recordError = vi.spyOn(dataFreshness, 'recordError');
    const setExposures = vi.fn<(exposures: PopulationExposure[], hasCachedUcdp: boolean, coverage?: ExposureCoverage) => void>();
    ctx.panels['population-exposure'] = { setExposures } as unknown as AppContext['panels'][string];

    await loader.loadIntelligenceSignals();
    // App replaces this cache before each scheduled intelligence refresh.
    ctx.intelligenceCache = {};
    await loader.loadIntelligenceSignals();
    ctx.intelligenceCache = {};
    await loader.loadIntelligenceSignals();
    ctx.intelligenceCache = {};
    await loader.loadIntelligenceSignals();

    expect(setExposures.mock.calls.map(([, hasCachedUcdp]) => hasCachedUcdp)).toEqual([false, true, true, false]);
    expect(setExposures.mock.calls[0]?.[2]).toEqual({
      totalEvents: 22, withoutPreciseLocation: 0, withoutEstimate: 20, atOtherPlaces: 0,
    });
    for (const [exposures] of setExposures.mock.calls) {
      expect(exposures.map(exposure => exposure.eventId)).toEqual(['aden', 'taiz']);
    }
    expect(recordUpdate.mock.calls.filter(([source]) => source === 'worldpop')).toEqual([['worldpop', 2], ['worldpop', 2]]);
    expect(recordError).toHaveBeenCalledWith('worldpop', 'Exposure source data unavailable');
  });

  it('uses separate UCDP exposure rows while preserving the UCDP panel projection', async () => {
    const point = {
      id: 'eligible', locationName: 'Taiz', country: 'Yemen', latitude: 13.58, longitude: 44.02,
      type_of_violence: 'state-based', hasPreciseLocation: true,
    };
    const projected = Array.from({ length: 50 }, (_, i) => ({
      ...point, id: `projected-${i}`, hasPreciseLocation: false,
    }));
    const aggregates = { UCDP_VIOLENCE_TYPE_STATE_BASED: { count: 51, totalDeaths: 0 } };
    const hydrated = { events: projected, totalEvents: 51, aggregates, exposureEvents: [point] };
    mocks.ensureHydrated.mockImplementation(async (key: string) => (key === 'ucdpEvents' ? hydrated : undefined));
    mocks.fetchProtestEvents.mockResolvedValue({ ...protestData, events: [] });
    const exposureCoverage = { totalEvents: 51, withoutPreciseLocation: 50, withoutEstimate: 0, atOtherPlaces: 0 };
    mocks.fetchUcdpEvents.mockResolvedValueOnce({
      success: true, data: projected, fromCache: false, aggregates,
      exposure: { source: 'projection', events: [point], coverage: exposureCoverage },
    });
    const { loader, ctx } = await makeLoader();
    const setExposures = vi.fn();
    const setEvents = vi.fn();
    ctx.panels['population-exposure'] = { setExposures } as unknown as AppContext['panels'][string];
    ctx.panels['ucdp-events'] = { setEvents } as unknown as AppContext['panels'][string];

    await loader.loadIntelligenceSignals();

    expect(mocks.fetchUcdpEvents.mock.calls).toEqual([[hydrated]]);
    expect(setEvents).toHaveBeenCalledExactlyOnceWith(projected, aggregates);
    expect(setExposures).toHaveBeenCalledExactlyOnceWith(
      [expect.objectContaining({ eventId: 'eligible' })], false, exposureCoverage,
      expect.objectContaining({ ucdpIsProjection: true, ucdp: [expect.objectContaining({ id: 'eligible' })] }),
    );
  });

  it('drops a late UCDP projection refresh after a newer full-feed layer load finishes', async () => {
    const point = {
      id: 'eligible', locationName: 'Taiz', country: 'Yemen', latitude: 13.58, longitude: 44.02,
      type_of_violence: 'state-based', hasPreciseLocation: true,
    };
    const projected = [{ ...point, id: 'projected-late' }];
    const full = [{ ...point, id: 'full-current' }];
    const aggregates = { UCDP_VIOLENCE_TYPE_STATE_BASED: { count: 50, totalDeaths: 100 } };
    let resolveProjection!: (value: unknown) => void;
    const projectionPending = new Promise<unknown>((resolve) => { resolveProjection = resolve; });

    mocks.fetchProtestEvents.mockResolvedValue({ ...protestData, events: [] });
    mocks.ensureHydrated.mockImplementation((key: string) => (
      key === 'ucdpEvents' ? projectionPending : Promise.resolve(undefined)
    ));
    mocks.fetchUcdpEvents.mockImplementation(async (hydrated?: unknown) => (
      hydrated
        ? {
          success: true, data: projected, fromCache: false, aggregates,
          exposure: { source: 'projection', events: projected, coverage: { totalEvents: 50, withoutPreciseLocation: 0, withoutEstimate: 0, atOtherPlaces: 0 } },
        }
        : {
          success: true, data: full, fromCache: false, aggregates: undefined,
          exposure: { source: 'full-feed', events: full },
        }
    ));

    const { loader, ctx } = await makeLoader();
    const recordError = vi.spyOn(dataFreshness, 'recordError');
    const setExposures = vi.fn();
    const setEvents = vi.fn();
    const setUcdpEvents = vi.fn();
    ctx.panels['population-exposure'] = { setExposures } as unknown as AppContext['panels'][string];
    ctx.panels['ucdp-events'] = { setEvents } as unknown as AppContext['panels'][string];
    (ctx.map as unknown as { setUcdpEvents: typeof setUcdpEvents }).setUcdpEvents = setUcdpEvents;

    // 1. Scheduled refresh starts with the map layer off and parks on ensureHydrated.
    ctx.mapLayers.ucdpEvents = false;
    const slowProjectionRun = loader.loadIntelligenceSignals();
    await vi.waitFor(() => {
      expect(mocks.ensureHydrated).toHaveBeenCalledWith('ucdpEvents');
      expect(mocks.fetchConflictEvents).toHaveBeenCalledTimes(1);
      expect(mocks.fetchProtestEvents).toHaveBeenCalledTimes(1);
    });

    // 2. User turns the map layer on; its full-feed load completes first.
    ctx.mapLayers.ucdpEvents = true;
    await loader.loadIntelligenceSignals();
    expect(setEvents).toHaveBeenCalledExactlyOnceWith(full, undefined);
    expect(setUcdpEvents).toHaveBeenCalledExactlyOnceWith(full);
    expect(setExposures).toHaveBeenCalledTimes(1);
    expect(setExposures.mock.calls[0]?.[3]).toEqual(expect.objectContaining({ ucdpIsProjection: false }));

    // 3. The earlier projection refresh finally settles: it must NOT overwrite
    // the panel, map, or exposure state, and must NOT record a worldpop error.
    resolveProjection({ events: projected, aggregates });
    await slowProjectionRun;

    expect(setEvents).toHaveBeenCalledTimes(1);
    expect(setUcdpEvents).toHaveBeenCalledTimes(1);
    expect(setExposures).toHaveBeenCalledTimes(1);
    expect(recordError.mock.calls.filter(([source]) => source === 'worldpop')).toEqual([]);
  });

  it('replays a skipped ucdpEvents re-enable after a superseded locked layer load clears', async () => {
    const point = {
      id: 'eligible', locationName: 'Taiz', country: 'Yemen', latitude: 13.58, longitude: 44.02,
      type_of_violence: 'state-based', hasPreciseLocation: true,
    };
    const staleFull = [{ ...point, id: 'stale-full' }];
    const projected = [{ ...point, id: 'projected' }];
    const freshFull = [{ ...point, id: 'fresh-full' }];
    const aggregates = { UCDP_VIOLENCE_TYPE_STATE_BASED: { count: 50, totalDeaths: 100 } };

    let resolveLoadA!: (value: unknown) => void;
    const loadAPending = new Promise<unknown>((resolve) => { resolveLoadA = resolve; });
    let resolveLoadBProjection!: (value: unknown) => void;
    const loadBProjectionPending = new Promise<unknown>((resolve) => { resolveLoadBProjection = resolve; });

    let fullFeedCall = 0;
    mocks.fetchProtestEvents.mockResolvedValue({ ...protestData, events: [] });
    mocks.ensureHydrated.mockImplementation((key: string) => (
      key === 'ucdpEvents' ? loadBProjectionPending : Promise.resolve(undefined)
    ));
    mocks.fetchUcdpEvents.mockImplementation((hydrated?: unknown) => {
      if (hydrated) {
        return Promise.resolve({
          success: true, data: projected, fromCache: false, aggregates,
          exposure: { source: 'projection', events: projected },
        });
      }
      fullFeedCall += 1;
      if (fullFeedCall === 1) return loadAPending;
      return Promise.resolve({
        success: true, data: freshFull, fromCache: false, aggregates: undefined,
        exposure: { source: 'full-feed', events: freshFull },
      });
    });

    const { loader, ctx } = await makeLoader();
    const setEvents = vi.fn();
    const setUcdpEvents = vi.fn();
    ctx.panels['ucdp-events'] = { setEvents } as unknown as AppContext['panels'][string];
    (ctx.map as unknown as { setUcdpEvents: typeof setUcdpEvents }).setUcdpEvents = setUcdpEvents;

    // 1. Enable UCDP, starting full-feed load A under the 'ucdpEvents' inFlight lock.
    ctx.mapLayers.ucdpEvents = true;
    const loadA = loader.loadDataForLayer('ucdpEvents');
    await vi.waitFor(() => {
      expect(mocks.fetchUcdpEvents).toHaveBeenCalledTimes(1);
    });

    // 2. Disable UCDP and enable climate; load B increments ucdpLoadGeneration.
    ctx.mapLayers.ucdpEvents = false;
    ctx.mapLayers.climate = true;
    const loadB = loader.loadDataForLayer('climate');
    await vi.waitFor(() => {
      expect(mocks.ensureHydrated).toHaveBeenCalledWith('ucdpEvents');
    });

    // 3. Re-enable UCDP while load A still holds the 'ucdpEvents' lock.
    ctx.mapLayers.ucdpEvents = true;
    await loader.loadDataForLayer('ucdpEvents');

    // 4. Both A (older generation) and B (started with layer off) settle and are
    // discarded; releasing A's lock must replay the queued full-feed load.
    resolveLoadA({
      success: true, data: staleFull, fromCache: false, aggregates: undefined,
      exposure: { source: 'full-feed', events: staleFull },
    });
    resolveLoadBProjection({ events: projected, aggregates });
    await Promise.all([loadA, loadB]);

    expect(setEvents).toHaveBeenCalledExactlyOnceWith(freshFull, undefined);
    expect(setUcdpEvents).toHaveBeenCalledExactlyOnceWith(freshFull);
  });

  it('publishes independent unrest recovery against the latest accepted UCDP snapshot when UCDP is superseded', async () => {
    const ucdpPoint = {
      id: 'taiz', locationName: 'Taiz', country: 'Yemen', latitude: 13.58, longitude: 44.02,
      type_of_violence: 'state-based', hasPreciseLocation: true,
    };
    const unrestPoint = {
      ...protestEvent, id: 'aden', city: 'Aden', country: 'Yemen', lat: 12.8, lon: 45,
      hasPreciseLocation: true,
    };
    const projected = [{ ...ucdpPoint, id: 'projected-late' }];
    const full = [ucdpPoint];

    let resolveRunAProtests!: (value: unknown) => void;
    const runAProtestsPending = new Promise<unknown>((resolve) => { resolveRunAProtests = resolve; });
    let resolveRunAProjection!: (value: unknown) => void;
    const runAProjectionPending = new Promise<unknown>((resolve) => { resolveRunAProjection = resolve; });

    let protestCalls = 0;
    mocks.fetchProtestEvents.mockImplementation(() => {
      protestCalls += 1;
      return protestCalls === 1 ? runAProtestsPending : Promise.reject(new Error('run B unrest failed'));
    });
    mocks.ensureHydrated.mockImplementation((key: string) => (
      key === 'ucdpEvents' ? runAProjectionPending : Promise.resolve(undefined)
    ));
    mocks.fetchUcdpEvents.mockImplementation(async (hydrated?: unknown) => (
      hydrated
        ? {
          success: true, data: projected, fromCache: false,
          exposure: { source: 'projection', events: projected },
        }
        : {
          success: true, data: full, fromCache: false,
          exposure: { source: 'full-feed', events: full },
        }
    ));

    const { loader, ctx } = await makeLoader();
    const recordError = vi.spyOn(dataFreshness, 'recordError');
    const recordUpdate = vi.spyOn(dataFreshness, 'recordUpdate');
    const setExposures = vi.fn();
    const setEvents = vi.fn();
    const setUcdpEvents = vi.fn();
    ctx.panels['population-exposure'] = { setExposures } as unknown as AppContext['panels'][string];
    ctx.panels['ucdp-events'] = { setEvents } as unknown as AppContext['panels'][string];
    (ctx.map as unknown as { setUcdpEvents: typeof setUcdpEvents }).setUcdpEvents = setUcdpEvents;

    // 1. Run A starts with layer off; both unrest and UCDP projection stay pending.
    ctx.mapLayers.ucdpEvents = false;
    const runA = loader.loadIntelligenceSignals();
    await vi.waitFor(() => {
      expect(mocks.ensureHydrated).toHaveBeenCalledWith('ucdpEvents');
      expect(mocks.fetchConflictEvents).toHaveBeenCalledTimes(1);
      expect(mocks.fetchProtestEvents).toHaveBeenCalledTimes(1);
    });

    // 2. Run B enables UCDP; its unrest fails, its full-feed UCDP succeeds.
    ctx.mapLayers.ucdpEvents = true;
    await loader.loadIntelligenceSignals();
    expect(setEvents).toHaveBeenCalledExactlyOnceWith(full, undefined);
    expect(setExposures).toHaveBeenCalledTimes(1);
    expect(setExposures.mock.calls[0]?.[0].map((e: { eventId: string }) => e.eventId)).toEqual(['taiz']);

    recordError.mockClear();
    recordUpdate.mockClear();

    // 3. Run A's unrest recovers while its UCDP projection is superseded.
    resolveRunAProtests({ ...protestData, events: [unrestPoint] });
    resolveRunAProjection({ events: projected });
    await runA;

    // Panel still keeps B's full-feed UCDP, and exposure now includes A's recovered
    // unrest alongside B's live UCDP snapshot (not marked cached, no worldpop error).
    expect(setEvents).toHaveBeenCalledTimes(1);
    expect(setUcdpEvents).toHaveBeenCalledTimes(1);
    expect(setExposures).toHaveBeenCalledTimes(2);
    const [exposures, hasCachedUcdp, , meta] = setExposures.mock.calls[1] ?? [];
    expect(exposures.map((e: { eventId: string }) => e.eventId)).toEqual(expect.arrayContaining(['aden', 'taiz']));
    expect(hasCachedUcdp).toBe(false);
    expect(meta).toEqual(expect.objectContaining({ ucdpIsProjection: false }));
    expect(recordError.mock.calls.filter(([source]) => source === 'worldpop')).toEqual([]);
    expect(recordUpdate.mock.calls.filter(([source]) => source === 'worldpop')).toEqual([['worldpop', 2]]);
  });

  it('keeps unrest coverage when the projection predates UCDP coverage', async () => {
    const point = {
      id: 'eligible', locationName: 'Taiz', country: 'Yemen', latitude: 13.58, longitude: 44.02,
      type_of_violence: 'state-based', hasPreciseLocation: true, eventCount: 2,
    };
    mocks.fetchProtestEvents.mockResolvedValue({ ...protestData, events: [
      { ...protestEvent, id: 'aden', city: 'Aden', country: 'Yemen', lat: 12.8, lon: 45, hasPreciseLocation: true },
    ] });
    mocks.fetchUcdpEvents.mockResolvedValueOnce({
      success: true, data: [point], fromCache: false, exposure: { source: 'projection', events: [point] },
    });
    const { loader, ctx } = await makeLoader();
    const setExposures = vi.fn();
    ctx.panels['population-exposure'] = { setExposures } as unknown as AppContext['panels'][string];

    await loader.loadIntelligenceSignals();

    expect(setExposures).toHaveBeenCalledExactlyOnceWith(
      expect.arrayContaining([expect.objectContaining({ eventId: 'eligible', eventCount: 2 })]), false,
      { totalEvents: 1, withoutPreciseLocation: 0, withoutEstimate: 0, atOtherPlaces: 0, ucdpPending: true },
      expect.any(Object),
    );
  });

  it('keeps legacy UCDP rows pending through the real adapter and excludes explicit imprecision', async () => {
    const { fetchUcdpEvents } = await vi.importActual<typeof import('@/services/conflict')>('@/services/conflict');
    const point = {
      id: 'legacy', country: 'Yemen', locationName: 'Taiz', location: { latitude: 13.58, longitude: 44.02 },
      dateStart: 0, dateEnd: 0, sideA: 'A', sideB: 'B', deathsBest: 0, deathsLow: 0, deathsHigh: 0,
      violenceType: 'UCDP_VIOLENCE_TYPE_STATE_BASED', sourceOriginal: '',
    };
    const response = await fetchUcdpEvents({
      events: [point, { ...point, id: 'broad', hasPreciseLocation: false }],
    } as Parameters<typeof fetchUcdpEvents>[0]);
    expect(response.data.map(e => e.hasPreciseLocation)).toEqual([undefined, false]);
    mocks.fetchUcdpEvents.mockResolvedValueOnce(response);
    mocks.fetchProtestEvents.mockResolvedValue({ ...protestData, events: [] });
    const { loader, ctx } = await makeLoader();
    const setExposures = vi.fn();
    ctx.panels['population-exposure'] = { setExposures } as unknown as AppContext['panels'][string];
    await loader.loadIntelligenceSignals();
    expect(setExposures).toHaveBeenCalledExactlyOnceWith(
      [expect.objectContaining({ eventId: 'legacy', locationPending: true })], false,
      { totalEvents: 0, withoutPreciseLocation: 0, withoutEstimate: 0, atOtherPlaces: 0, ucdpPending: true }, expect.any(Object),
    );
  });

  it('counts UCDP coverage alone when the unrest feed is unavailable', async () => {
    const point = {
      id: 'eligible', locationName: 'Taiz', country: 'Yemen', latitude: 13.58, longitude: 44.02,
      type_of_violence: 'state-based', hasPreciseLocation: true, eventCount: 2,
    };
    const coverage = { totalEvents: 9, withoutPreciseLocation: 4, withoutEstimate: 3, atOtherPlaces: 0 };
    mocks.fetchUcdpEvents.mockResolvedValueOnce({
      success: true, data: [point], fromCache: false, exposure: { source: 'projection', events: [point], coverage },
    });
    const { loader, ctx } = await makeLoader();
    const setExposures = vi.fn();
    ctx.panels['population-exposure'] = { setExposures } as unknown as AppContext['panels'][string];

    await loader.loadIntelligenceSignals();

    expect(ctx.intelligenceCache.protests).toBeUndefined();
    expect(setExposures).toHaveBeenCalledExactlyOnceWith(
      [expect.objectContaining({ eventId: 'eligible' })], false, coverage, expect.any(Object),
    );
  });

  it.each(['unrest', 'ucdp', 'neither'] as const)(
    'distinguishes a cold source failure from a successful empty exposure result: %s',
    async (failedSource) => {
      if (failedSource !== 'unrest') {
        mocks.fetchProtestEvents.mockResolvedValue({ ...protestData, events: [] });
      }
      const data = failedSource === 'ucdp' ? [] : [{
        id: 'imprecise-row', country: 'Yemen', latitude: 13.58, longitude: 44.02, hasPreciseLocation: false,
        side_a: 'Side A', side_b: 'Side B', type_of_violence: 'state-based',
      }];
      mocks.fetchUcdpEvents.mockResolvedValue({
        success: failedSource !== 'ucdp', data, exposure: { source: 'full-feed', events: data },
      });
      const { loader, ctx } = await makeLoader();
      const setExposures = vi.fn();
      const showError = vi.fn();
      ctx.panels['population-exposure'] = { setExposures, showError } as unknown as AppContext['panels'][string];

      await loader.loadIntelligenceSignals();

      if (failedSource === 'neither') {
        expect(showError).not.toHaveBeenCalled();
        expect(setExposures).toHaveBeenCalledExactlyOnceWith([], false, expect.objectContaining({ withoutPreciseLocation: 1 }), expect.any(Object));
      } else {
        expect(showError).toHaveBeenCalledOnce();
        expect(setExposures).not.toHaveBeenCalled();
      }
    },
  );

  it('invokes refreshOpenCountryTimeline after loadMilitary assigns tracks', async () => {
    mocks.fetchMilitaryFlights.mockResolvedValueOnce({ flights: [flight], clusters: [],dataState:{mode:'cached',timestamp:1000,offline:false} });
    vesselsModule.fetchMilitaryVessels.mockResolvedValueOnce({vessels:[],clusters:[],dataState:{mode:'live',timestamp:2000,offline:false},negativeEvidenceConfirmed:false,coverageNotes:['partial roster']} as never);
    const { loader, ctx, refreshOpenCountryMilitary, refreshOpenCountryTimeline } = await makeLoader();
    refreshOpenCountryTimeline.mockImplementation(() => {
      expect(ctx.intelligenceCache.military).toEqual({
        flights: [flight],
        flightClusters: [],
        vessels: [],
        vesselClusters: [],
        flightDataState: {mode:'cached',timestamp:1000,offline:false},
        vesselDataState: {mode:'live',timestamp:2000,offline:false},
        vesselNegativeEvidenceConfirmed: false,
        vesselCoverageNotes: ['partial roster'],
      });
    });

    await loader.loadMilitary();

    expect(refreshOpenCountryTimeline).toHaveBeenCalledOnce();
    expect(refreshOpenCountryMilitary).toHaveBeenCalledOnce();
    expect(ctx.intelligenceCache.military?.flights).toEqual([flight]);
  });

  it('invokes refreshOpenCountryTimeline after the intelligence military path assigns cache', async () => {
    mocks.fetchMilitaryFlights.mockResolvedValueOnce({ flights: [flight], clusters: [],dataState:{mode:'cached',timestamp:1000,offline:false} });
    vesselsModule.fetchMilitaryVessels.mockResolvedValueOnce({vessels:[],clusters:[],dataState:{mode:'live',timestamp:2000,offline:false},negativeEvidenceConfirmed:false,coverageNotes:['partial roster']} as never);
    const { loader, ctx, refreshOpenCountryMilitary, refreshOpenCountryTimeline } = await makeLoader();
    refreshOpenCountryTimeline.mockImplementation(() => {
      expect(ctx.intelligenceCache.military).toEqual({
        flights: [flight],
        flightClusters: [],
        vessels: [],
        vesselClusters: [],
        flightDataState: {mode:'cached',timestamp:1000,offline:false},
        vesselDataState: {mode:'live',timestamp:2000,offline:false},
        vesselNegativeEvidenceConfirmed: false,
        vesselCoverageNotes: ['partial roster'],
      });
    });

    await loader.loadIntelligenceSignals();

    expect(refreshOpenCountryTimeline).toHaveBeenCalledOnce();
    expect(refreshOpenCountryMilitary).toHaveBeenCalledOnce();
    expect(ctx.intelligenceCache.military?.flights).toEqual([flight]);
  });
  it('warm military cache retains observation metadata and performs no new source reads',async()=>{
    const {loader,ctx}=await makeLoader();
    const cached={flights:[flight],flightClusters:[],vessels:[],vesselClusters:[],flightDataState:{mode:'cached' as const,timestamp:1000,offline:false},vesselDataState:{mode:'unavailable' as const,timestamp:null,offline:false},vesselNegativeEvidenceConfirmed:false,vesselCoverageNotes:['retained partial']};
    ctx.intelligenceCache.military=cached;await loader.loadMilitary();
    expect(ctx.intelligenceCache.military).toBe(cached);expect(mocks.fetchMilitaryFlights).not.toHaveBeenCalled();expect(vesselsModule.fetchMilitaryVessels).not.toHaveBeenCalled();expect(ctx.intelligenceCache.military?.vesselCoverageNotes).toEqual(['retained partial']);
  });

});
