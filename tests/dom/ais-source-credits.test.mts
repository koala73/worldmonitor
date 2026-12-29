import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { MapContainer } from '@/components/MapContainer';
import { ChokepointStripPanel } from '@/components/ChokepointStripPanel';
import { SupplyChainPanel } from '@/components/SupplyChainPanel';
import { CHOKEPOINT_REGISTRY } from '@/config/chokepoint-registry';
import type { GetChokepointStatusResponse } from '@/generated/client/worldmonitor/supply_chain/v1/service_client';
import { fetchLiveTankers } from '@/services/live-tankers';
import { disconnectAisStream, fetchAisSignals } from '@/services/maritime';
import { getAisSources, onAisSourcesChange, recordAisSources } from '@/services/maritime/ais-sources';
import { initTestI18n } from './helpers/i18n.mts';

let statusResponse: GetChokepointStatusResponse;
vi.mock('@/services/supply-chain', async (original) => ({
  ...(await original<object>()),
  fetchChokepointStatus: async () => statusResponse,
}));

function stubSnapshot(sources: string[], dataAvailable = true) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({
    dataAvailable,
    fetchedAt: Date.now(),
    snapshot: dataAvailable ? {
      snapshotAt: Date.now(),
      sequence: 1,
      status: { connected: true, vessels: 1, messages: 1, sources },
      densityZones: [],
      disruptions: [],
      candidateReports: [],
      tankerReports: [],
    } : undefined,
  }));
}

const zone = (id: string) => CHOKEPOINT_REGISTRY.filter((c) => c.id === id);

beforeAll(async () => {
  await initTestI18n();
});

beforeEach(() => {
  document.body.replaceChildren();
  recordAisSources([]);
});

afterEach(() => {
  disconnectAisStream();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('which feeds are behind the ship data', () => {
  it('is recorded by the density poll', async () => {
    const fetched = stubSnapshot(['pelyr']);
    await fetchAisSignals();
    expect(fetched).toHaveBeenCalled();
    expect(getAisSources()).toEqual(['pelyr']);
  });

  it('is recorded by the tanker layer, which can run without the density poll', async () => {
    const changes: string[][] = [];
    const stop = onAisSourcesChange((sources) => changes.push([...sources]));
    try {
      stubSnapshot(['pelyr']);
      await fetchLiveTankers(zone('suez'));
      await fetchLiveTankers(zone('panama'));
      expect(getAisSources()).toEqual(['pelyr']);
      expect(changes).toEqual([['pelyr']]);
    } finally {
      stop();
    }
  });

  it('keeps the last served feeds when a snapshot is unavailable', async () => {
    recordAisSources(['pelyr']);
    const fetched = stubSnapshot(['aisstream'], false);
    await fetchLiveTankers(zone('malacca_strait'));
    expect(fetched).toHaveBeenCalled();
    expect(getAisSources()).toEqual(['pelyr']);
  });

  it('ignores undefined sources and preserves feed order', () => {
    recordAisSources(['pelyr', 'openwaters']);
    recordAisSources(undefined);
    expect(getAisSources()).toEqual(['pelyr', 'openwaters']);
  });
});

describe('map notice', () => {
  type NoticeMap = { renderAisNotice(): void; stopAisSourcesWatch: (() => void) | null };

  it('shows only while a ship layer is on, follows feed changes, and stops when unsubscribed', () => {
    const container = document.createElement('div');
    const layers = { ais: false };
    const map = Object.assign(Object.create(MapContainer.prototype), {
      container,
      destroyed: false,
      aisNotice: null,
      stopAisSourcesWatch: null,
      getState: () => ({ layers }),
    }) as NoticeMap;
    const notice = () => container.querySelector('.ais-map-notice');

    recordAisSources(['pelyr']);
    map.renderAisNotice();
    expect(notice()).toBeNull();

    layers.ais = true;
    map.renderAisNotice();
    expect(notice()!.textContent).toContain('Pelyr');
    expect(container.querySelectorAll('.ais-map-notice')).toHaveLength(1);

    recordAisSources(['openwaters']);
    expect(notice()!.textContent).toContain('Open Waters AIS');
    expect(notice()!.textContent).not.toContain('Pelyr');

    map.stopAisSourcesWatch!();
    recordAisSources(['pelyr']);
    expect(notice()!.textContent).not.toContain('Pelyr');

    layers.ais = false;
    map.renderAisNotice();
    expect(notice()).toBeNull();
  });
});

describe('chokepoint panels on a feed that does not cover the strait', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-29T06:00:00Z'));
    const chokepoint = (id: string, name: string, aisCoverageGap: boolean) => ({
      id, name, status: 'green', activeWarnings: 0, aisDisruptions: 0,
      navigationalWarningsAvailable: true, aisSnapshotAvailable: !aisCoverageGap, aisCoverageGap,
      affectedRoutes: [], description: '', directions: [], disruptionScore: 0,
      transitSummary: { dataAvailable: true, todayCountsAvailable: !aisCoverageGap, todayTotal: aisCoverageGap ? 0 : 41, wowChangePct: 0, officialLatestDate: '2026-12-26' },
    });
    statusResponse = {
      chokepoints: [chokepoint('suez', 'Suez Canal', true), chokepoint('malacca_strait', 'Strait of Malacca', false)],
      fetchedAt: '2026-12-29T05:55:00Z',
      upstreamUnavailable: false,
      aisSources: ['pelyr'],
    } as unknown as GetChokepointStatusResponse;
  });

  it('labels the gap and credits the feed in the supply chain panel', async () => {
    const panel = new SupplyChainPanel();
    panel.updateChokepointStatus(statusResponse);
    await vi.advanceTimersByTimeAsync(151);
    const el = panel.getElement();
    expect(el.querySelector('[data-cp-id="suez"]')!.textContent).toContain('No AIS coverage');
    expect(el.querySelector('[data-cp-id="malacca_strait"]')!.textContent).not.toContain('No AIS coverage');
    expect(el.querySelector('.ais-panel-credits a[href="https://pelyr.com"]')).not.toBeNull();

    el.querySelector<HTMLElement>('[data-cp-id="suez"]')!.click();
    await vi.advanceTimersByTimeAsync(151);
    expect(el.querySelector('[data-cp-id="suez"] [data-sc-fact="traffic"]')!.textContent).toContain('No AIS coverage');
    panel.destroy();
  });

  it('credits the feed in the chokepoint strip with structured licence text', async () => {
    statusResponse = { ...statusResponse, aisSources: ['openwaters'] } as unknown as GetChokepointStatusResponse;
    const strip = new ChokepointStripPanel();
    document.body.append(strip.getElement());
    await strip.fetchData();
    await vi.advanceTimersByTimeAsync(151);
    const footer = strip.getElement().querySelector('.panel-attribution-footer')!;
    expect(footer.querySelector('a[href*="openwaters.io"]')).not.toBeNull();
    expect(footer.textContent).toContain('volunteer data (ODbL 1.0)');
    strip.destroy();
  });
});
