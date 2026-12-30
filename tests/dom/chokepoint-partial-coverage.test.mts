import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { GetChokepointStatusResponse } from '@/generated/client/worldmonitor/supply_chain/v1/service_client';
import { ChokepointStripPanel } from '@/components/ChokepointStripPanel';
import { SupplyChainPanel } from '@/components/SupplyChainPanel';
import { mountEmbedChokepointStrip } from '@/embed/panels/chokepoint-strip';
import { getChokepointStatus } from '../../server/worldmonitor/supply-chain/v1/get-chokepoint-status';
import capture from '../fixtures/chokepoints-routing-advice-2026-09-10.json';
import { initTestI18n } from './helpers/i18n.mts';

const partialResponse = {
  chokepoints: [{
    id: 'suez',
    name: 'Suez Canal',
    status: 'green',
    activeWarnings: 0,
    aisDisruptions: 0,
    navigationalWarningsAvailable: false,
    aisSnapshotAvailable: true,
    affectedRoutes: [],
    description: 'No active disruptions reported by available sources; source coverage incomplete',
    directions: [],
    disruptionScore: 0,
    flowEstimate: { currentMbd: 5, baselineMbd: 5, flowRatio: 1, disrupted: false },
    transitSummary: { dataAvailable: true },
  }],
  fetchedAt: '2026-09-02T00:00:00.000Z',
  upstreamUnavailable: true,
} as unknown as GetChokepointStatusResponse;

beforeAll(async () => {
  await initTestI18n();
});

beforeEach(() => {
  document.body.replaceChildren();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('chokepoint partial coverage', () => {
  it('renders critical Hormuz status without advice or an observed zero after a legacy cache read', async () => {
    vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://redis.test');
    vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'synthetic');
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input);
      if (url.startsWith('https://redis.test/get/')) return Response.json({ result: JSON.stringify(capture.body) });
      return Response.json({});
    });
    try {
      const response = await getChokepointStatus({} as never, {});
      for (const data of [capture.body as unknown as GetChokepointStatusResponse, response]) {
        const panel = new SupplyChainPanel();
        panel.updateChokepointStatus(data);
        await vi.advanceTimersByTimeAsync(151);
        panel.getElement().querySelector<HTMLElement>('[data-cp-id="hormuz_strait"] .trade-restriction-header')!.click();
        await vi.advanceTimersByTimeAsync(151);
        const card = panel.getElement().querySelector('[data-cp-id="hormuz_strait"]')!;
        expect(card.querySelector('.trade-restriction-header')?.getAttribute('aria-expanded')).toBe('true');
        expect(card.textContent).toContain('critical');
        expect(card.textContent).toContain('628');
        expect(card.textContent).toContain('red');
        expect(card.textContent).not.toMatch(/REROUTE|50-80K|Salalah|0 vessels/);
        expect(card.querySelector('.sc-routing-advisory')).toBeNull();
        panel.destroy();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  const CANONICAL: Array<[string, string]> = [
    ['suez', 'Suez Canal'], ['malacca_strait', 'Strait of Malacca'], ['hormuz_strait', 'Strait of Hormuz'],
    ['bab_el_mandeb', 'Bab el-Mandeb'], ['panama', 'Panama Canal'], ['taiwan_strait', 'Taiwan Strait'],
    ['cape_of_good_hope', 'Cape of Good Hope'], ['gibraltar', 'Strait of Gibraltar'], ['bosphorus', 'Bosporus Strait'],
    ['korea_strait', 'Korea Strait'], ['dover_strait', 'Dover Strait'], ['kerch_strait', 'Kerch Strait'],
    ['lombok_strait', 'Lombok Strait'],
  ];
  function coverageResponse(missingTransit: ReadonlySet<string> | 'all'): GetChokepointStatusResponse {
    const [row] = partialResponse.chokepoints;
    return {
      ...partialResponse,
      upstreamUnavailable: true,
      chokepoints: CANONICAL.map(([id, name]) => ({
        ...row!,
        id,
        name,
        navigationalWarningsAvailable: true,
        aisSnapshotAvailable: true,
        transitSummary: { dataAvailable: !(missingTransit === 'all' || missingTransit.has(id)) },
      })),
    } as GetChokepointStatusResponse;
  }

  async function coverageBanners(data: GetChokepointStatusResponse): Promise<string[]> {
    const supplyChain = new SupplyChainPanel();
    supplyChain.updateChokepointStatus(data);
    const strip = new ChokepointStripPanel();
    const harness = strip as unknown as { data: GetChokepointStatusResponse; render(): void };
    harness.data = data;
    harness.render();
    await vi.advanceTimersByTimeAsync(151);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(data));
    const root = document.createElement('div');
    await mountEmbedChokepointStrip(root, { key: 'wm_test_key', origin: '' });
    const banners = [
      supplyChain.getElement().querySelector('.economic-warning')?.textContent ?? null,
      strip.getElement().querySelector('.cp-strip-warning')?.textContent ?? null,
      root.querySelector('.wm-embed-cp-warning')?.textContent ?? null,
    ].map((text) => (text ?? '<none>').trim());
    supplyChain.destroy();
    strip.destroy();
    return banners;
  }

  it('explains the warning outage on both panels and the embed without suggesting recovery', async () => {
    const data = coverageResponse(new Set());
    for (const row of data.chokepoints) row.navigationalWarningsAvailable = false;
    expect(await coverageBanners(data)).toEqual(Array(3).fill(
      'Navigation warnings unavailable. AIS and transit data for 13/13, 0 fully covered. Lower scores may reflect missing warnings.',
    ));
  });

  it('marks scores as lower bounds and keeps confirmed red without showing an all-clear', async () => {
    const data = coverageResponse(new Set());
    for (const row of data.chokepoints) row.navigationalWarningsAvailable = false;
    Object.assign(data.chokepoints[0]!, { disruptionScore: 15 });
    Object.assign(data.chokepoints[2]!, { status: 'red', disruptionScore: 70 });
    const panel = new SupplyChainPanel();
    panel.updateChokepointStatus(data);
    await vi.advanceTimersByTimeAsync(151);
    const el = panel.getElement();
    expect(el.querySelector('[data-cp-id="suez"] .trade-badge')?.textContent).toBe('≥15/100');
    expect(el.querySelector('[data-cp-id="suez"] .trade-status')?.textContent).toBe('unknown');
    expect(el.querySelector('[data-cp-id="hormuz_strait"] .trade-status')?.textContent).toBe('red');
    expect(el.querySelector('.sc-dot-green')).toBeNull();
    el.querySelector<HTMLButtonElement>('[data-tab="shipping"]')!.click();
    await vi.advanceTimersByTimeAsync(151);
    expect(el.querySelector('.sc-disruption-table')?.textContent).toContain('Suez Canal');
    expect(el.querySelector('.economic-warning')?.textContent).toContain('Navigation warnings unavailable');
    expect(el.querySelector('.sc-disruption-table .sc-dot-green')).toBeNull();
    panel.updateChokepointStatus({ ...coverageResponse(new Set()), upstreamUnavailable: false });
    await vi.advanceTimersByTimeAsync(151);
    expect(el.querySelector('.economic-warning')).toBeNull();
    panel.destroy();
  });

  it('names the missing chokepoint instead of the outage banner when the rest are current', async () => {
    const banners = await coverageBanners(coverageResponse(new Set(['korea_strait'])));
    expect(banners).toEqual(Array(3).fill('Korea Strait transit data unavailable'));
  });

  it('names every missing chokepoint when more than one lacks transit data', async () => {
    const banners = await coverageBanners(coverageResponse(new Set(['korea_strait', 'kerch_strait'])));
    expect(banners).toEqual(Array(3).fill('Korea Strait, Kerch Strait transit data unavailable'));
  });

  for (const [source, flags] of [
    ['navigation warnings are', { navigationalWarningsAvailable: false, aisSnapshotAvailable: true }],
    ['the AIS snapshot is', { navigationalWarningsAvailable: true, aisSnapshotAvailable: false }],
  ] as const) {
    it(`keeps the outage banner when ${source} also unavailable`, async () => {
      const data = coverageResponse(new Set(['korea_strait']));
      const banners = await coverageBanners({
        ...data,
        chokepoints: data.chokepoints.map((cp) => ({ ...cp, ...flags })),
      });
      expect(banners).toEqual(Array(3).fill('Supply chain data temporarily unavailable — showing cached data'));
    });
  }

  it('keeps the outage banner when no chokepoint has transit data', async () => {
    const banners = await coverageBanners(coverageResponse('all'));
    expect(banners).toEqual(Array(3).fill('Supply chain data temporarily unavailable — showing cached data'));
  });

  // Nonzero counters are what make this meaningful: with zeros, a surface that
  // ignored the availability flags would still show nothing.
  const WARNINGS = 7;
  const AIS = 13;
  function countersResponse(available: boolean): GetChokepointStatusResponse {
    const [row] = partialResponse.chokepoints;
    return {
      ...partialResponse,
      chokepoints: [{
        ...row!,
        activeWarnings: WARNINGS,
        aisDisruptions: AIS,
        navigationalWarningsAvailable: available,
        aisSnapshotAvailable: available,
      }],
    } as GetChokepointStatusResponse;
  }

  async function supplyChainCardMetrics(data: GetChokepointStatusResponse): Promise<string> {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({}));
    const panel = new SupplyChainPanel();
    panel.updateChokepointStatus(data);
    await vi.advanceTimersByTimeAsync(151);
    panel.getElement().querySelector<HTMLElement>('[data-cp-id="suez"] .trade-restriction-header')!.click();
    await vi.advanceTimersByTimeAsync(151);
    const row = panel.getElement().querySelector('[data-cp-id="suez"] .sc-metric-row');
    const text = row?.textContent ?? '';
    panel.destroy();
    return text;
  }

  it('withholds nonzero warning and AIS counts in the supply-chain card when their sources are unavailable', async () => {
    const shown = await supplyChainCardMetrics(countersResponse(true));
    expect(shown).toContain(`${WARNINGS} `);
    expect(shown).toContain(`${AIS} `);

    const withheld = await supplyChainCardMetrics(countersResponse(false));
    expect(withheld).not.toContain(String(WARNINGS));
    expect(withheld).not.toContain(String(AIS));
  });

  it('withholds nonzero warning and AIS counts in the compact strip when their sources are unavailable', async () => {
    const render = async (data: GetChokepointStatusResponse) => {
      const panel = new ChokepointStripPanel();
      const harness = panel as unknown as { data: GetChokepointStatusResponse; render(): void };
      harness.data = data;
      harness.render();
      await vi.advanceTimersByTimeAsync(151);
      const el = panel.getElement();
      return {
        warn: el.querySelector('.cp-chip-warn')?.textContent ?? null,
        aisSample: el.querySelector('[data-attr-n]')?.getAttribute('data-attr-n') ?? null,
      };
    };

    expect(await render(countersResponse(true))).toEqual({ warn: String(WARNINGS), aisSample: String(AIS) });
    expect(await render(countersResponse(false))).toEqual({ warn: null, aisSample: null });
  });

  it('withholds a nonzero warning count in the partner embed when navigational warnings are unavailable', async () => {
    const mount = async (data: GetChokepointStatusResponse) => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(data));
      const root = document.createElement('div');
      await mountEmbedChokepointStrip(root, { key: 'wm_test_key', origin: '' });
      return root.querySelector('.wm-embed-cp-warn')?.textContent ?? null;
    };

    expect(await mount(countersResponse(true))).toBe(String(WARNINGS));
    expect(await mount(countersResponse(false))).toBeNull();
  });
});
