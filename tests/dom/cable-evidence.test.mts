import { afterEach, expect, it, vi } from 'vitest';
import { UNDERSEA_CABLES } from '@/config/geo-map';
import { fetchCableEvidence, type CableObservation } from '@/services/cable-evidence';
import { fetchCableActivity } from '@/services/cable-activity';
import { getCableHealthMap } from '@/services/cable-health';
import { MapPopup } from '@/components/MapPopup';
import { i18nEngine } from '@/services/i18n';
import en from '@/locales/en.json';

const feeds = vi.hoisted(() => ({ radar: vi.fn(), ioda: vi.fn(), nga: vi.fn() }));
vi.mock('@/services/infrastructure', () => ({
  fetchInternetConnectivity: feeds.ioda, fetchOutageReports: feeds.radar,
}));
vi.mock('@/services/generated-rpc-clients', async importOriginal => ({
  ...await importOriginal<typeof import('@/services/generated-rpc-clients')>(),
  MaritimeServiceClient: class { listNavigationalWarnings = feeds.nga; },
}));
vi.mock('globe.gl', () => ({ default: vi.fn() }));

const cable = UNDERSEA_CABLES.find(c => c.id === 'indigo_west')!;
const now = Date.parse('2026-12-15T10:00:00Z');
const ttl = 90 * 60_000;
const update = (created: number) => ({ body: 'Perth–Singapore: Repair activities continue.', created_at: new Date(created).toISOString() });
const notice = (updates: unknown[]) => ({
  page: { id: 'br7szhlnwrsn' },
  incidents: [{ id: 'hw7m3sqmk63l', status: 'identified', incident_updates: updates }],
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('keeps route history apart from unavailable NGA activity and health, then expires live context', async () => {
  vi.useFakeTimers({ now });
  feeds.nga.mockResolvedValue({ dataAvailable: false, warnings: [] });
  expect(await fetchCableActivity()).toEqual({ dataAvailable: false, advisories: [], repairShips: [] });
  feeds.ioda.mockResolvedValue({ countries: [{ countryCode: 'SG', bgp: { latestAt: now - ttl + 100, band: 'outage' } }] });
  feeds.radar.mockReturnValue(new Promise(() => {}));
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(notice([update(now - ttl), update(now + 1), update(now - ttl - 1)]))));
  if (!i18nEngine.isInitialized) i18nEngine.init({ lng: 'en', resources: { en: en as Record<string, unknown> } });
  const service = await import('@/services/cable-health');
  const history = vi.spyOn(service, 'getLastCableIncident').mockReturnValue({
    source: 'NGA', summary: 'Cable repair vessel on station', ts: new Date(now - 86_400_000).toISOString(),
    expiresAt: now - 86_400_000 + ttl, historyUntil: now + 100,
  });
  const popup = new MapPopup(document.body);
  try {
    popup.show({ type: 'cable', data: cable, x: 10, y: 20 });
    await vi.dynamicImportSettled();
    const view = document.querySelector('.map-popup')!;
    expect(view.textContent).toContain('Unknown');
    expect(view.textContent).toContain('ROUTE HISTORY');
    expect(view.textContent).toContain('2026-12-15 08:30 UTC');
    expect(view.textContent).toContain('IODA');
    expect(view.querySelector('a')?.href).toBe('https://status.aarnet.edu.au/incidents/hw7m3sqmk63l');
    expect(view.textContent).toContain('LAST KNOWN NGA ACTIVITY');
    expect(view.textContent).toContain('Cable repair vessel on station');
    vi.advanceTimersByTime(100);
    expect(view.textContent).not.toContain('Cable repair vessel on station');
    expect(view.textContent).not.toContain('IODA');
    expect(view.textContent).toContain('AARNet');
    expect(getCableHealthMap()).toEqual({});
    vi.advanceTimersByTime(90 * 86_400_000 - ttl - 101);
    expect(view.textContent).toContain('AARNet');
    vi.advanceTimersByTime(1);
    expect(view.textContent).not.toContain('AARNet');
  } finally {
    popup.hide();
    history.mockRestore();
  }
});

it('matches only dated route lines and never promotes an operator update to a fault', async () => {
  vi.useFakeTimers({ now });
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(notice([
    { ...update(now), body: 'Guam–Singapore: Cable fault' },
    { ...update(now), created_at: '' }, update(now - 1),
  ]))));
  feeds.ioda.mockResolvedValue({ countries: [] });
  feeds.radar.mockResolvedValue([]);
  const rows: CableObservation[] = [];
  await fetchCableEvidence(cable, row => rows.push(row));
  expect(rows).toEqual([{
    source: 'AARNet', summary: update(now).body, observedAt: now - 1, expiresAt: now - 1 + ttl, historyUntil: now - 1 + 90 * 86_400_000,
    url: 'https://status.aarnet.edu.au/incidents/hw7m3sqmk63l',
  }]);
});

it('settles without a stalled Radar request and ignores reports arriving after the deadline', async () => {
  vi.useFakeTimers({ now });
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(notice([update(now)]))));
  feeds.ioda.mockResolvedValue({ countries: [] });
  const event = { country: 'Singapore', title: 'Internet disruption', categories: ['Cloudflare Radar'], detectedAt: now, endedAt: 0 };
  let release!: (events: typeof event[]) => void;
  feeds.radar.mockReturnValue(new Promise(resolve => { release = resolve; }));
  const show = vi.fn();
  const settled = vi.fn();
  const result = fetchCableEvidence(cable, show).then(settled);
  await vi.advanceTimersByTimeAsync(5999);
  expect(show.mock.calls[0]?.[0].source).toBe('AARNet');
  expect(settled).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(settled).toHaveBeenCalledOnce();
  release([event]);
  await result;
  expect(show).toHaveBeenCalledTimes(1);
});

it('uses original Radar detection time and excludes closed, stale, unrelated and undated reports', async () => {
  vi.useFakeTimers({ now });
  vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })));
  feeds.ioda.mockRejectedValue(new Error('offline'));
  const event = { country: 'Singapore', title: 'Internet disruption', categories: ['Cloudflare Radar'], detectedAt: now, endedAt: 0 };
  feeds.radar.mockResolvedValue([event, { ...event, endedAt: now }, { ...event, detectedAt: 0 },
    { ...event, country: 'France' }, { ...event, detectedAt: now - ttl }, { ...event, detectedAt: now + 1 }]);
  const rows: CableObservation[] = [];
  await fetchCableEvidence(cable, row => rows.push(row));
  expect(rows).toEqual([{
    source: 'Cloudflare Radar', summary: event.title, observedAt: now, expiresAt: now + ttl,
  }]);
});

it('clears map colors at the original deadline even if the next refresh has not run', async () => {
  const { DataLoaderManager } = await import('@/app/data-loader');
  const service = await import('@/services/cable-health');
  vi.useFakeTimers({ now });
  const map = { setCableHealth: vi.fn() };
  const statusPanel = { updateFeed: vi.fn() };
  const ctx = { map, statusPanel, mapLayers: { cables: false } } as unknown as import('@/app/app-context').AppContext;
  const loader = new DataLoaderManager(ctx, { renderCriticalBanner: vi.fn(), refreshOpenCountryBrief: vi.fn() });
  const fetchHealth = vi.spyOn(service, 'fetchCableHealth').mockResolvedValue({
    generatedAt: new Date(now - ttl + 100).toISOString(),
    cables: { test: { status: 'fault', score: 1, confidence: 1, lastUpdated: '', evidence: [] } },
  });
  try {
    await loader.loadCableHealth();
    vi.advanceTimersByTime(99);
    expect(map.setCableHealth).toHaveBeenLastCalledWith({ test: expect.objectContaining({ status: 'fault' }) });
    vi.advanceTimersByTime(1);
    expect(map.setCableHealth).toHaveBeenLastCalledWith({});
    expect(statusPanel.updateFeed).toHaveBeenLastCalledWith('CableHealth', { status: 'error', itemCount: 0 });
  } finally {
    fetchHealth.mockRestore();
  }
});

const ngaWarning = (n: number, text: string) => ({ id: `XII-2026-${n}`, area: 'XII 19', text, issuedAt: now - 3_600_000, authority: 'NGA' });

it('places an NGA cable notice that straddles the antimeridian near 180, not at longitude 0', async () => {
  vi.useFakeTimers({ now });
  feeds.nga.mockResolvedValue({
    dataAvailable: true,
    warnings: [
      ngaWarning(1, 'CABLE OPERATIONS IN PROGRESS BY C/S RESPONDER IN AREA BOUND BY 10-00N 179-00E, 12-00N 179-00W.'),
      ngaWarning(2, 'CABLE OPERATIONS IN PROGRESS BY C/S RESPONDER IN AREA BOUND BY 26-30N 056-30E, 26-40N 056-50E.'),
    ],
  });
  const { advisories } = await fetchCableActivity();
  expect(advisories[0]?.lat).toBeCloseTo(11, 9);
  expect(Math.abs(advisories[0]!.lon)).toBeCloseTo(180, 9);
  expect(advisories[1]?.lat).toBeCloseTo((26.5 + 26 + 40 / 60) / 2, 9);
  expect(advisories[1]?.lon).toBeCloseTo((56.5 + 56 + 50 / 60) / 2, 9);
});

it('rates an NGA cable notice as a fault only on a whole fault word', async () => {
  vi.useFakeTimers({ now });
  feeds.nga.mockResolvedValue({
    dataAvailable: true,
    warnings: [
      ngaWarning(1, 'CABLE OPERATIONS EXECUTED BY C/S RESPONDER IN 26-30N 056-30E.'),
      ngaWarning(2, 'CABLE CUTTER TRIALS BY C/S RESPONDER IN 26-30N 056-30E.'),
      ngaWarning(3, 'SUBMARINE CABLE CUT IN 26-30N 056-30E.'),
      ngaWarning(4, 'SUBMARINE CABLE DAMAGED IN 26-30N 056-30E.'),
      ngaWarning(5, 'SUBMARINE CABLE FAULTS AND BREAKS REPORTED IN 26-30N 056-30E.'),
    ],
  });
  const { advisories } = await fetchCableActivity();
  expect(advisories.map(a => a.severity)).toEqual(['degraded', 'degraded', 'fault', 'fault', 'fault']);
});
