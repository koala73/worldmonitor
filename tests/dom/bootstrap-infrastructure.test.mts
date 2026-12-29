import { afterEach, expect, it, vi } from 'vitest';
import type { AppContext } from '@/app/app-context';
import { DataLoaderManager } from '@/app/data-loader';
import { ServiceStatusPanel } from '@/components/ServiceStatusPanel';
import * as bootstrap from '@/services/bootstrap';
import * as storage from '@/services/persistent-cache';
import { dataFreshness } from '@/services/data-freshness';
import { fetchDdosAttacks, fetchInternetOutages, fetchServiceStatuses } from '@/services/infrastructure';
import { initTestI18n } from './helpers/i18n.mts';

vi.mock('@/services/analysis-worker', () => ({ analysisWorker: {} }));
vi.mock('@/app/lazy-services', () => ({ getSignalAggregator: async () => ({ ingestOutages: vi.fn() }) }));

afterEach(() => {
  bootstrap.__testing__.resetBootstrapForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('tries each infrastructure RPC before using omitted rows and retires them on recovery', async () => {
  await initTestI18n();
  const config = await import('@/services/runtime-config');
  vi.spyOn(config, 'isFeatureAvailable').mockReturnValue(true);
  const savedAt = Date.now() - 3600_000;
  const target = { countryCode: 'AU', percentage: 5 };
  const ddos = { topTargetLocations: [target], protocol: [], vector: [], dateRangeStart: '', dateRangeEnd: '' };
  const data = {
    outages: { outages: [{ id: 'saved', country: 'AU', detectedAt: savedAt }] },
    serviceStatuses: { statuses: [{ id: 'aws', name: 'AWS', status: 'SERVICE_OPERATIONAL_STATUS_OPERATIONAL' }] },
    ddosAttacks: ddos,
  };
  vi.spyOn(storage, 'getPersistentCache').mockResolvedValue(null).mockResolvedValueOnce({
    key: 'bootstrap:tier:fast:v2', updatedAt: savedAt, data,
  });
  vi.spyOn(storage, 'setPersistentCache').mockResolvedValue(undefined);
  let failed = true;
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/bootstrap')) return Response.json(url.includes('tier=fast')
      ? { data: { earthquakes: { earthquakes: [] } }, missing: Object.keys(data) }
      : { data: {}, missing: [] });
    if (url.includes('traffic-anomalies')) return Response.json({ anomalies: [], totalCount: 0 });
    if (url.includes('connectivity')) return Response.json({ countries: [], fetchedAt: 0 });
    requests.push(url);
    if (failed) throw new Error('fixture offline');
    if (url.includes('list-internet-outages')) return Response.json({ outages: [] });
    if (url.includes('list-service-statuses')) return Response.json({ statuses: [] });
    return Response.json({ ...ddos, topTargetLocations: [] });
  });
  await bootstrap.fetchBootstrapData();
  const recordUpdate = vi.spyOn(dataFreshness, 'recordUpdate');
  const map = { setOutages: vi.fn(), setLayerReady: vi.fn(), setDdosLocations: vi.fn(), setTrafficAnomalies: vi.fn() };
  const updateFeed = vi.fn();
  const ctx = {
    map, mapLayers: { outages: true }, panels: {}, intelligenceCache: {}, statusPanel: { updateFeed, updateApi: vi.fn() },
  } as unknown as AppContext;
  const loader = new DataLoaderManager(ctx, { renderCriticalBanner: vi.fn(), refreshOpenCountryBrief: vi.fn() });
  const panel = new ServiceStatusPanel();
  document.body.append(panel.getElement());
  try {
    await loader.loadOutages();
    await panel.fetchStatus();
    await vi.waitFor(() => expect(map.setDdosLocations).toHaveBeenCalled());
    expect(requests).toHaveLength(3);
    expect.soft(map.setOutages).toHaveBeenCalledWith([expect.objectContaining({ id: 'saved' })]);
    expect.soft(updateFeed).toHaveBeenCalledWith('NetBlocks', expect.objectContaining({ status: 'warning' }));
    expect.soft(recordUpdate).not.toHaveBeenCalledWith('outages', expect.anything());
    expect.soft(map.setDdosLocations).toHaveBeenCalledWith([target], []);
    expect.soft(panel.getElement().querySelector('.status-name')?.textContent).toBe('AWS');
    expect.soft(panel.getElement().querySelector('.panel-data-badge.cached')).toBeTruthy();
    failed = false;
    expect(await fetchInternetOutages()).toEqual([]);
    expect((await fetchDdosAttacks()).topTargetLocations).toEqual([]);
    expect((await fetchServiceStatuses()).services).toEqual([]);
    expect(requests).toHaveLength(6);
    failed = true;
    expect((await fetchServiceStatuses()).success).toBe(false);
  } finally {
    panel.destroy();
  }
});
