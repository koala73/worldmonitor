import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ArchiveImageResult } from '@/services/orbital/archive-image';
import type { ImageryTarget, ObjectImagery } from '@/services/orbital/object-imagery';
import { ORBITAL_EVIDENCE_EVENT, type OrbitalEvidenceDetail } from '@/services/orbital/evidence-event';
import { initTestI18n } from './helpers/i18n.mts';

const harness = vi.hoisted(() => ({
  archive: [] as Array<{ resolve: (r: ArchiveImageResult) => void; signal?: AbortSignal }>,
  loads: [] as Array<{ target: ImageryTarget; signal?: AbortSignal; resolve: (v: ObjectImagery) => void; reject: (e: unknown) => void }>,
  rpc: {
    getStorageFacilityDetail: vi.fn<(req: { facilityId: string }) => Promise<unknown>>(),
    listStorageFacilities: vi.fn<(req: { facilityType: string }) => Promise<unknown>>(),
    getPipelineDetail: vi.fn<(req: { pipelineId: string }) => Promise<unknown>>(),
    listPipelines: vi.fn<(req: { commodityType: string }) => Promise<unknown>>(),
    listEnergyDisruptions: vi.fn<(req: { assetId: string; assetType: string; ongoingOnly: boolean }) => Promise<unknown>>(),
  },
}));

vi.mock('@/config/orbital-watch-flag', () => ({ ORBITAL_WATCH_ENABLED: true }));
vi.mock('@/services/orbital/archive-image', () => ({
  loadArchiveImage: vi.fn((_archive: string, _candidates: string[], options: { signal?: AbortSignal } = {}) =>
    new Promise<ArchiveImageResult>((resolve) => harness.archive.push({ resolve, signal: options.signal }))),
}));
vi.mock('@/services/orbital/object-imagery', () => ({
  loadObjectImagery: vi.fn((target: ImageryTarget, signal?: AbortSignal) =>
    new Promise<ObjectImagery>((resolve, reject) => harness.loads.push({ target, signal, resolve, reject }))),
}));
vi.mock('@/services/generated-rpc-clients', () => ({
  SupplyChainServiceClient: class {
    getStorageFacilityDetail(req: { facilityId: string }) {
      return harness.rpc.getStorageFacilityDetail(req);
    }
    listStorageFacilities(req: { facilityType: string }) {
      return harness.rpc.listStorageFacilities(req);
    }
    getPipelineDetail(req: { pipelineId: string }) {
      return harness.rpc.getPipelineDetail(req);
    }
    listPipelines(req: { commodityType: string }) {
      return harness.rpc.listPipelines(req);
    }
    listEnergyDisruptions(req: { assetId: string; assetType: string; ongoingOnly: boolean }) {
      return harness.rpc.listEnergyDisruptions(req);
    }
  },
}));

import { StorageFacilityMapPanel } from '@/components/StorageFacilityMapPanel';
import { PipelineStatusPanel } from '@/components/PipelineStatusPanel';
import {
  __resetStorageFacilityRegistryStoreForTests,
  __setBootstrapReaderForTests as setStorageBootstrapReader,
  __setOnDemandLoaderForTests as setStorageOnDemandLoader,
} from '@/shared/storage-facility-registry-store';
import {
  __resetPipelineRegistryStoreForTests,
  __setBootstrapReaderForTests as setPipelineBootstrapReader,
  __setOnDemandLoaderForTests as setPipelineOnDemandLoader,
} from '@/shared/pipeline-registry-store';

const imagery = (datetime = '2026-11-14T10:00:00Z'): ObjectImagery => ({
  latest: {
    datetime,
    profileId: 'sentinel-2',
    archive: 'planetary-computer',
    candidates: ['https://planetarycomputer.microsoft.com/api/data/v1/item/bbox/1,2,3,4/512x512.png'],
  },
  nextPass: { satellite: 'SENTINEL-2B', profileId: 'sentinel-2', timeMs: Date.now() + 3_600_000 },
});

const okImage = (objectUrl: string, release: () => void): ArchiveImageResult => ({
  status: 'ok',
  image: { objectUrl, index: 0, release },
});

const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };

const panels: Array<{ destroy(): void }> = [];

beforeAll(async () => {
  await initTestI18n();
});

beforeEach(() => {
  harness.archive.length = 0;
  harness.loads.length = 0;
  harness.rpc.getStorageFacilityDetail.mockReset();
  harness.rpc.listStorageFacilities.mockReset();
  harness.rpc.getPipelineDetail.mockReset();
  harness.rpc.listPipelines.mockReset();
  harness.rpc.listEnergyDisruptions.mockReset();
  __resetStorageFacilityRegistryStoreForTests();
  __resetPipelineRegistryStoreForTests();
});

afterEach(() => {
  for (const panel of panels.splice(0)) panel.destroy();
  __resetStorageFacilityRegistryStoreForTests();
  __resetPipelineRegistryStoreForTests();
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe('StorageFacilityMapPanel satellite imagery row', () => {
  it('mounts imagery for above-ground hubs with cropHalfSizeKm, survives timeline re-render without re-fetching, forwards extent on Open evidence, and disposes on close', async () => {
    let resolveEvents!: (v: unknown) => void;
    const rotterdam = {
      id: 'rotterdam-hub',
      name: 'Rotterdam ARA Oil Storage',
      operator: 'Vopak',
      facilityType: 'crude_tank_farm',
      country: 'NL',
      location: { lat: 51.9, lon: 4.0 },
      cropHalfSizeKm: 10,
      capacityMb: 42,
      inService: 1960,
      publicBadge: 'operational',
    };

    const panel = new StorageFacilityMapPanel({
      getStorageFacilityDetail: async () => ({ facility: rotterdam }) as never,
      listEnergyDisruptions: () => new Promise((r) => { resolveEvents = r; }) as never,
    });
    panels.push(panel);
    document.body.append(panel.getElement());
    panel.notifyConnected();

    await panel.presentDetail(
      { facilities: [rotterdam], classifierVersion: 'v1', fetchedAt: '2026-11-25T00:00:00Z', upstreamUnavailable: false } as never,
      'rotterdam-hub',
    );
    await vi.waitFor(() => expect(harness.loads).toHaveLength(1));
    expect(harness.loads[0]!.target).toEqual({ kind: 'point', point: { lat: 51.9, lon: 4.0 }, cropHalfSizeKm: 10 });

    const release = vi.fn();
    harness.loads[0]!.resolve(imagery());
    await flush();
    harness.archive[0]!.resolve(okImage('blob:rotterdam', release));
    await flush();
    expect(panel.getElement().querySelector<HTMLImageElement>('[data-orbital-image] img')?.getAttribute('src')).toBe('blob:rotterdam');

    // Timeline arriving triggers a full panel re-render; live imagery row must be preserved without restarting lookups.
    resolveEvents({ events: [], upstreamUnavailable: false });
    await flush();
    expect(harness.loads).toHaveLength(1);
    expect(release).not.toHaveBeenCalled();
    expect(panel.getElement().querySelector<HTMLImageElement>('[data-orbital-image] img')?.getAttribute('src')).toBe('blob:rotterdam');

    const opened: OrbitalEvidenceDetail[] = [];
    const onEvidence = (ev: Event) => opened.push((ev as CustomEvent<OrbitalEvidenceDetail>).detail);
    window.addEventListener(ORBITAL_EVIDENCE_EVENT, onEvidence);
    panel.getElement().querySelector<HTMLButtonElement>('[data-orbital-open-evidence]')?.click();
    window.removeEventListener(ORBITAL_EVIDENCE_EVENT, onEvidence);
    expect(opened).toEqual([{ lat: 51.9, lon: 4.0, cropHalfSizeKm: 10 }]);

    panel.getElement().querySelector<HTMLButtonElement>('.sf-drawer-close')?.click();
    expect(harness.loads[0]!.signal?.aborted).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('omits the imagery row for underground storage (UGS) and strategic reserves (SPR)', async () => {
    for (const facilityType of ['ugs', 'spr']) {
      const site = {
        id: `site-${facilityType}`,
        name: `Site ${facilityType}`,
        operator: 'Operator',
        facilityType,
        country: 'DE',
        location: { lat: 52.58, lon: 8.44 },
        capacityTwh: 20,
        capacityMb: 20,
        inService: 1995,
        publicBadge: 'operational',
      };
      const panel = new StorageFacilityMapPanel({
        getStorageFacilityDetail: async () => ({ facility: site }) as never,
        listEnergyDisruptions: async () => ({ events: [], upstreamUnavailable: false }) as never,
      });
      panels.push(panel);
      document.body.append(panel.getElement());
      panel.notifyConnected();
      await panel.presentDetail({ facilities: [site], classifierVersion: 'v1', fetchedAt: '', upstreamUnavailable: false } as never, site.id);
      await flush();

      expect(panel.getElement().querySelector('[data-orbital-imagery]')).toBeNull();
      expect(harness.loads).toHaveLength(0);
    }
  });

  it('does not remount imagery if destroy() is called while detail RPC is in flight', async () => {
    let resolveDetail!: (v: unknown) => void;
    const hub = {
      id: 'cushing-hub',
      name: 'Cushing Crude Hub',
      operator: 'Multiple',
      facilityType: 'crude_tank_farm',
      country: 'US',
      location: { lat: 35.98, lon: -96.77 },
      capacityTwh: 0,
      capacityMb: 90,
      inService: 1912,
      publicBadge: 'operational',
      cropHalfSizeKm: 6,
    };
    const panel = new StorageFacilityMapPanel({
      getStorageFacilityDetail: () => new Promise((r) => { resolveDetail = r; }) as never,
      listEnergyDisruptions: async () => ({ events: [], upstreamUnavailable: false }) as never,
    });
    panels.push(panel);
    document.body.append(panel.getElement());
    panel.notifyConnected();

    const pending = panel.presentDetail({ facilities: [hub], classifierVersion: 'v1', fetchedAt: '', upstreamUnavailable: false } as never, hub.id);
    await flush();
    expect(harness.loads).toHaveLength(0);
    panel.destroy();

    resolveDetail({ facility: hub });
    await pending;
    await flush();
    expect(harness.loads).toHaveLength(0);
  });

  it('clears retained rows before mounting replacements when a drawer reopens on the same DOM slot', async () => {
    const hub = {
      id: 'cushing-hub',
      name: 'Cushing Crude Hub',
      operator: 'Multiple',
      facilityType: 'crude_tank_farm',
      country: 'US',
      location: { lat: 35.98, lon: -96.77 },
      capacityTwh: 0,
      capacityMb: 90,
      inService: 1912,
      publicBadge: 'operational',
      cropHalfSizeKm: 6,
    };
    const panel = new StorageFacilityMapPanel({
      getStorageFacilityDetail: async () => ({ facility: hub }) as never,
      listEnergyDisruptions: async () => ({ events: [], upstreamUnavailable: false }) as never,
    });
    panels.push(panel);
    document.body.append(panel.getElement());
    panel.notifyConnected();

    await panel.presentDetail({ facilities: [hub], classifierVersion: 'v1', fetchedAt: '', upstreamUnavailable: false } as never, hub.id);
    await vi.waitFor(() => expect(harness.loads).toHaveLength(1));
    expect(panel.getElement().querySelectorAll('[data-orbital-imagery]')).toHaveLength(1);

    // Close and immediately reopen the same asset; the slot must never accumulate duplicate rows.
    panel.getElement().querySelector<HTMLButtonElement>('.sf-drawer-close')!.click();
    expect(panel.getElement().querySelectorAll('[data-orbital-imagery]')).toHaveLength(0);

    await panel.presentDetail({ facilities: [hub], classifierVersion: 'v1', fetchedAt: '', upstreamUnavailable: false } as never, hub.id);
    await vi.waitFor(() => expect(harness.loads).toHaveLength(2));
    expect(panel.getElement().querySelectorAll('[data-orbital-imagery]')).toHaveLength(1);
  });

  it('mounts and preserves imagery across debounced setSafeContent commits when constructed without a detailSource', async () => {
    vi.useFakeTimers();
    let resolveEvents!: (v: unknown) => void;
    const rotterdam = {
      id: 'rotterdam-hub',
      name: 'Rotterdam ARA Oil Storage',
      operator: 'Vopak',
      facilityType: 'crude_tank_farm',
      country: 'NL',
      location: { lat: 51.9, lon: 4.0 },
      cropHalfSizeKm: 10,
      capacityMb: 42,
      inService: 1960,
      publicBadge: 'operational',
    };
    harness.rpc.getStorageFacilityDetail.mockResolvedValue({ facility: rotterdam });
    harness.rpc.listEnergyDisruptions.mockImplementation(() => new Promise((r) => { resolveEvents = r; }));

    const panel = new StorageFacilityMapPanel();
    panels.push(panel);
    document.body.append(panel.getElement());
    panel.notifyConnected();

    await panel.presentDetail(
      { facilities: [rotterdam], classifierVersion: 'v1', fetchedAt: '2026-11-25T00:00:00Z', upstreamUnavailable: false } as never,
      'rotterdam-hub',
    );
    expect(harness.loads).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(150);
    await flush();
    expect(harness.loads).toHaveLength(1);
    expect(harness.loads[0]!.target).toEqual({ kind: 'point', point: { lat: 51.9, lon: 4.0 }, cropHalfSizeKm: 10 });

    const release = vi.fn();
    harness.loads[0]!.resolve(imagery());
    await flush();
    harness.archive[0]!.resolve(okImage('blob:rotterdam-debounced', release));
    await flush();
    expect(panel.getElement().querySelector<HTMLImageElement>('[data-orbital-image] img')?.getAttribute('src')).toBe('blob:rotterdam-debounced');

    // Timeline arrival schedules a debounced re-render; advancing past 150 ms must keep the live imagery row without restarting lookups.
    resolveEvents({ events: [], upstreamUnavailable: false });
    await flush();
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    expect(panel.getElement().textContent).toContain('No disruption events on file');
    expect(harness.loads).toHaveLength(1);
    expect(release).not.toHaveBeenCalled();
    expect(panel.getElement().querySelector<HTMLImageElement>('[data-orbital-image] img')?.getAttribute('src')).toBe('blob:rotterdam-debounced');

    panel.getElement().querySelector<HTMLButtonElement>('.sf-drawer-close')?.click();
    expect(harness.loads[0]!.signal?.aborted).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    expect(panel.getElement().querySelector('[data-orbital-imagery]')).toBeNull();
    expect(harness.loads).toHaveLength(1);
  });

  it('does not remount imagery if destroy() runs while a fetchData() refresh is pending', async () => {
    vi.useFakeTimers();
    let resolveList!: (v: unknown) => void;
    const rotterdam = {
      id: 'rotterdam-hub',
      name: 'Rotterdam ARA Oil Storage',
      operator: 'Vopak',
      facilityType: 'crude_tank_farm',
      country: 'NL',
      location: { lat: 51.9, lon: 4.0 },
      cropHalfSizeKm: 10,
      capacityMb: 42,
      inService: 1960,
      publicBadge: 'operational',
    };
    setStorageBootstrapReader(() => undefined);
    setStorageOnDemandLoader(async () => undefined);
    harness.rpc.getStorageFacilityDetail.mockResolvedValue({ facility: rotterdam });
    harness.rpc.listEnergyDisruptions.mockResolvedValue({ events: [], upstreamUnavailable: false });
    harness.rpc.listStorageFacilities.mockImplementation(() => new Promise((r) => { resolveList = r; }));

    const panel = new StorageFacilityMapPanel();
    panels.push(panel);
    document.body.append(panel.getElement());
    panel.notifyConnected();

    await panel.presentDetail(
      { facilities: [rotterdam], classifierVersion: 'v1', fetchedAt: '2026-11-25T00:00:00Z', upstreamUnavailable: false } as never,
      'rotterdam-hub',
    );
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    expect(harness.loads).toHaveLength(1);

    const refresh = panel.fetchData();
    await flush();
    panel.destroy();
    expect(harness.loads[0]!.signal?.aborted).toBe(true);

    resolveList({ facilities: [rotterdam], classifierVersion: 'v1', fetchedAt: '2026-11-26T00:00:00Z', upstreamUnavailable: false });
    await refresh;
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    expect(harness.loads).toHaveLength(1);
  });
});

describe('PipelineStatusPanel endpoint satellite imagery rows', () => {
  it('offers imagery at both precise endpoints only (never mid-route waypoints) and survives timeline re-render', async () => {
    let resolveEvents!: (v: unknown) => void;
    const pipeline = {
      id: 'keystone-test',
      name: 'Keystone Pipeline',
      operator: 'South Bow',
      commodityType: 'oil',
      fromCountry: 'CA',
      toCountry: 'US',
      transitCountries: [],
      capacityBcmYr: 0,
      capacityMbd: 0.62,
      lengthKm: 3456,
      inService: 2010,
      startPoint: { lat: 52.671234, lon: -111.304567 },
      endPoint: { lat: 35.981234, lon: -96.774567 },
      waypoints: [{ lat: 44.555555, lon: -102.333333 }],
      publicBadge: 'flowing',
    };
    const panel = new PipelineStatusPanel({
      getPipelineDetail: async () => ({ pipeline }) as never,
      listEnergyDisruptions: () => new Promise((r) => { resolveEvents = r; }) as never,
    });
    panels.push(panel);
    document.body.append(panel.getElement());
    panel.notifyConnected();

    await panel.presentDetail({ pipelines: [pipeline], classifierVersion: 'v1', fetchedAt: '', upstreamUnavailable: false } as never, pipeline.id);
    expect(panel.getElement().querySelectorAll('[data-orbital-imagery]')).toHaveLength(2);
    await vi.waitFor(() => expect(harness.loads).toHaveLength(2));

    expect(harness.loads.map((l) => l.target)).toEqual([
      { kind: 'point', point: { lat: 52.671234, lon: -111.304567 } },
      { kind: 'point', point: { lat: 35.981234, lon: -96.774567 } },
    ]);
    const labels = [...panel.getElement().querySelectorAll('[data-orbital-imagery] .section-label')].map((el) => el.textContent);
    expect(labels).toEqual([
      'Satellite imagery · Start terminal · Canada',
      'Satellite imagery · End terminal · United States',
    ]);

    resolveEvents({ events: [], upstreamUnavailable: false });
    await flush();
    expect(harness.loads).toHaveLength(2);
    expect(harness.loads.every((l) => !l.signal?.aborted)).toBe(true);

    panel.destroy();
    expect(harness.loads.every((l) => l.signal?.aborted)).toBe(true);
  });

  it('offers imagery only for the single precise endpoint when the other endpoint is coarse', async () => {
    const pipeline = {
      id: 'one-precise-end',
      name: 'One Precise Endpoint Pipeline',
      operator: 'Operator',
      commodityType: 'oil',
      fromCountry: 'IQ',
      toCountry: 'IQ',
      transitCountries: [],
      capacityBcmYr: 0,
      capacityMbd: 0.5,
      lengthKm: 400,
      inService: 2005,
      startPoint: { lat: 35.024654, lon: 43.456507 },
      endPoint: { lat: 30.58, lon: 47.53 },
      waypoints: [],
      publicBadge: 'flowing',
    };
    const panel = new PipelineStatusPanel({
      getPipelineDetail: async () => ({ pipeline }) as never,
      listEnergyDisruptions: async () => ({ events: [], upstreamUnavailable: false }) as never,
    });
    panels.push(panel);
    document.body.append(panel.getElement());
    panel.notifyConnected();

    await panel.presentDetail({ pipelines: [pipeline], classifierVersion: 'v1', fetchedAt: '', upstreamUnavailable: false } as never, pipeline.id);
    await vi.waitFor(() => expect(harness.loads).toHaveLength(1));
    expect(harness.loads[0]!.target).toEqual({ kind: 'point', point: { lat: 35.024654, lon: 43.456507 } });
    expect(panel.getElement().querySelectorAll('[data-orbital-imagery]')).toHaveLength(1);
  });

  it('renders no imagery rows when neither pipeline endpoint has four-decimal precision', async () => {
    const pipeline = {
      id: 'nord-stream-1',
      name: 'Nord Stream 1',
      operator: 'Nord Stream AG',
      commodityType: 'gas',
      fromCountry: 'RU',
      toCountry: 'DE',
      transitCountries: [],
      capacityBcmYr: 55,
      capacityMbd: 0,
      lengthKm: 1224,
      inService: 2011,
      startPoint: { lat: 60.08, lon: 29.05 },
      endPoint: { lat: 54.14, lon: 13.66 },
      waypoints: [],
      publicBadge: 'offline',
    };
    const panel = new PipelineStatusPanel({
      getPipelineDetail: async () => ({ pipeline }) as never,
      listEnergyDisruptions: async () => ({ events: [], upstreamUnavailable: false }) as never,
    });
    panels.push(panel);
    document.body.append(panel.getElement());
    panel.notifyConnected();

    await panel.presentDetail({ pipelines: [pipeline], classifierVersion: 'v1', fetchedAt: '', upstreamUnavailable: false } as never, pipeline.id);
    await flush();
    expect(panel.getElement().querySelector('[data-orbital-imagery]')).toBeNull();
    expect(harness.loads).toHaveLength(0);
  });

  it('mounts and preserves endpoint imagery across debounced setSafeContent commits when constructed without a detailSource', async () => {
    vi.useFakeTimers();
    let resolveEvents!: (v: unknown) => void;
    const pipeline = {
      id: 'keystone-debounced',
      name: 'Keystone Pipeline',
      operator: 'South Bow',
      commodityType: 'oil',
      fromCountry: 'CA',
      toCountry: 'US',
      transitCountries: [],
      capacityBcmYr: 0,
      capacityMbd: 0.62,
      lengthKm: 3456,
      inService: 2010,
      startPoint: { lat: 52.671234, lon: -111.304567 },
      endPoint: { lat: 35.981234, lon: -96.774567 },
      waypoints: [{ lat: 44.555555, lon: -102.333333 }],
      publicBadge: 'flowing',
    };
    harness.rpc.getPipelineDetail.mockResolvedValue({ pipeline });
    harness.rpc.listEnergyDisruptions.mockImplementation(() => new Promise((r) => { resolveEvents = r; }));

    const panel = new PipelineStatusPanel();
    panels.push(panel);
    document.body.append(panel.getElement());
    panel.notifyConnected();

    await panel.presentDetail(
      { pipelines: [pipeline], classifierVersion: 'v1', fetchedAt: '', upstreamUnavailable: false } as never,
      pipeline.id,
    );
    expect(harness.loads).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(150);
    await flush();
    expect(panel.getElement().querySelectorAll('[data-orbital-imagery]')).toHaveLength(2);
    expect(harness.loads).toHaveLength(2);

    const releaseStart = vi.fn();
    const releaseEnd = vi.fn();
    harness.loads[0]!.resolve(imagery());
    harness.loads[1]!.resolve(imagery());
    await flush();
    harness.archive[0]!.resolve(okImage('blob:keystone-start', releaseStart));
    harness.archive[1]!.resolve(okImage('blob:keystone-end', releaseEnd));
    await flush();
    expect([...panel.getElement().querySelectorAll<HTMLImageElement>('[data-orbital-image] img')].map((el) => el.getAttribute('src'))).toEqual([
      'blob:keystone-start',
      'blob:keystone-end',
    ]);

    resolveEvents({ events: [], upstreamUnavailable: false });
    await flush();
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    expect(panel.getElement().textContent).toContain('No disruption events on file');
    expect(harness.loads).toHaveLength(2);
    expect(releaseStart).not.toHaveBeenCalled();
    expect(releaseEnd).not.toHaveBeenCalled();
    expect([...panel.getElement().querySelectorAll<HTMLImageElement>('[data-orbital-image] img')].map((el) => el.getAttribute('src'))).toEqual([
      'blob:keystone-start',
      'blob:keystone-end',
    ]);

    panel.getElement().querySelector<HTMLButtonElement>('.pp-drawer-close')?.click();
    expect(harness.loads.every((l) => l.signal?.aborted)).toBe(true);
    expect(releaseStart).toHaveBeenCalledTimes(1);
    expect(releaseEnd).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    expect(panel.getElement().querySelector('[data-orbital-imagery]')).toBeNull();
    expect(harness.loads).toHaveLength(2);
  });

  it('does not remount endpoint imagery if destroy() runs while a fetchData() refresh is pending', async () => {
    vi.useFakeTimers();
    let resolveList!: (v: unknown) => void;
    const pipeline = {
      id: 'keystone-refresh-destroy',
      name: 'Keystone Pipeline',
      operator: 'South Bow',
      commodityType: 'oil',
      fromCountry: 'CA',
      toCountry: 'US',
      transitCountries: [],
      capacityBcmYr: 0,
      capacityMbd: 0.62,
      lengthKm: 3456,
      inService: 2010,
      startPoint: { lat: 52.671234, lon: -111.304567 },
      endPoint: { lat: 35.981234, lon: -96.774567 },
      waypoints: [],
      publicBadge: 'flowing',
    };
    setPipelineBootstrapReader(() => undefined);
    setPipelineOnDemandLoader(async () => undefined);
    harness.rpc.getPipelineDetail.mockResolvedValue({ pipeline });
    harness.rpc.listEnergyDisruptions.mockResolvedValue({ events: [], upstreamUnavailable: false });
    harness.rpc.listPipelines.mockImplementation(() => new Promise((r) => { resolveList = r; }));

    const panel = new PipelineStatusPanel();
    panels.push(panel);
    document.body.append(panel.getElement());
    panel.notifyConnected();

    await panel.presentDetail(
      { pipelines: [pipeline], classifierVersion: 'v1', fetchedAt: '2026-11-25T00:00:00Z', upstreamUnavailable: false } as never,
      pipeline.id,
    );
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    expect(harness.loads).toHaveLength(2);

    const refresh = panel.fetchData();
    await flush();
    panel.destroy();
    expect(harness.loads.every((l) => l.signal?.aborted)).toBe(true);

    resolveList({ pipelines: [pipeline], classifierVersion: 'v1', fetchedAt: '2026-11-26T00:00:00Z', upstreamUnavailable: false });
    await refresh;
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    expect(harness.loads).toHaveLength(2);
  });

  it('renders an imagery row per curated station even when pipeline endpoints are coarse, shows OSM credit in drawer, and orders nearest-first on map click', async () => {
    const keystone = {
      id: 'keystone',
      name: 'Keystone Pipeline System (Phase 1-3)',
      operator: 'South Bow',
      commodityType: 'oil',
      fromCountry: 'CA',
      toCountry: 'US',
      transitCountries: [],
      capacityBcmYr: 0,
      capacityMbd: 0.62,
      lengthKm: 3456,
      inService: 2010,
      startPoint: { lat: 52.67, lon: -111.30 },
      endPoint: { lat: 35.98, lon: -96.77 },
      waypoints: [],
      publicBadge: 'flowing',
    };
    const panel = new PipelineStatusPanel({
      getPipelineDetail: async () => ({ pipeline: keystone }) as never,
      listEnergyDisruptions: async () => ({ events: [], upstreamUnavailable: false }) as never,
    });
    panels.push(panel);
    document.body.append(panel.getElement());
    panel.notifyConnected();

    await panel.presentDetail({ pipelines: [keystone], classifierVersion: 'v1', fetchedAt: '', upstreamUnavailable: false } as never, keystone.id);
    await vi.waitFor(() => expect(harness.loads).toHaveLength(3));
    expect(panel.getElement().querySelectorAll('[data-orbital-imagery]')).toHaveLength(3);
    expect(panel.getElement().querySelector('[data-station-osm-credit]')?.textContent).toContain('OpenStreetMap contributors');

    const labels = [...panel.getElement().querySelectorAll('[data-orbital-imagery] .section-label')].map((el) => el.textContent);
    expect(labels).toEqual([
      'Satellite imagery · Roswell Pumping Station · United States',
      'Satellite imagery · Freeman Pumping Station · United States',
      'Satellite imagery · Hope Pumping Station · United States',
    ]);
    expect(harness.loads.every((l) => l.target.kind === 'point' && l.target.cropHalfSizeKm === undefined)).toBe(true);

    // Map click near Hope, KS (38.68, -97.05) orders Hope Pumping Station first.
    vi.useFakeTimers();
    harness.loads.length = 0;
    harness.rpc.getPipelineDetail.mockResolvedValue({ pipeline: keystone });
    harness.rpc.listEnergyDisruptions.mockResolvedValue({ events: [], upstreamUnavailable: false });

    const mapPanel = new PipelineStatusPanel();
    panels.push(mapPanel);
    document.body.append(mapPanel.getElement());
    mapPanel.notifyConnected();
    await mapPanel.presentDetail(
      { pipelines: [keystone], classifierVersion: 'v1', fetchedAt: '', upstreamUnavailable: false } as never,
      keystone.id,
    );
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    harness.loads.length = 0;

    window.dispatchEvent(new CustomEvent('energy:open-pipeline-detail', {
      detail: { pipelineId: 'keystone', clickPoint: { lat: 38.68, lon: -97.05 } },
    }));
    await flush();
    await vi.advanceTimersByTimeAsync(150);
    await flush();

    const clickOrderedLabels = [...mapPanel.getElement().querySelectorAll('[data-orbital-imagery] .section-label')].map((el) => el.textContent);
    expect(clickOrderedLabels[0]).toBe('Satellite imagery · Hope Pumping Station · United States');
    expect(harness.loads[0]?.target).toEqual({ kind: 'point', point: { lat: 38.6733, lon: -97.0445 } });
  });
});
