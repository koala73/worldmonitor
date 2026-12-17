/**
 * Upper-cased labels must follow the UI language, not the runtime's
 * default locale. `toLocaleUpperCase()` with no argument uses the browser or
 * OS locale, so a Turkish UI on an English system printed "MÜLTECILER"
 * instead of "MÜLTECİLER", and an English UI on a Turkish system printed
 * "DİSPLACEMENT".
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { CountryDeepDivePanel } from '@/components/CountryDeepDivePanel';
import { renderCrossBorderPopup } from '@/components/cross-border-marker';
import { displacementFlowMarkers, renderDisplacementPopup } from '@/components/displacement-marker';
import { EarningsCalendarPanel } from '@/components/EarningsCalendarPanel';
import { MapPopup } from '@/components/MapPopup';
import type { CrossBorderPoint } from '@/services/displacement';
import tr from '@/locales/tr.json';
import type { StoryData } from '@/services/story-data';
import { renderStoryToCanvas } from '@/services/story-renderer';
import type { NewsItem } from '@/types';
import { initTestI18n, restoreEnglish, useCatalogue } from './helpers/i18n.mts';

const { listEarningsCalendar } = vi.hoisted(() => ({ listEarningsCalendar: vi.fn() }));
vi.mock('@/services/generated-rpc-clients', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/generated-rpc-clients')>(),
  MarketServiceClient: class {
    listEarningsCalendar = listEarningsCalendar;
  },
}));

beforeAll(initTestI18n);
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  await restoreEnglish();
});

/**
 * Model a browser whose default locale is Turkish: Node's ICU upper-cases a
 * bare `toLocaleUpperCase()` with root rules, but Chrome and Firefox use the
 * system locale there.
 */
function useTurkishRuntimeDefault(): void {
  const original = String.prototype.toLocaleUpperCase;
  vi.spyOn(String.prototype, 'toLocaleUpperCase').mockImplementation(function (this: string, locales?: Intl.LocalesArgument) {
    return original.call(this, locales ?? 'tr-TR');
  });
}

const flow = {
  originCode: 'SYR', originName: 'Syria', asylumCode: 'TUR', asylumName: 'Türkiye', refugees: 100,
  originLat: 35, originLon: 38, asylumLat: 39, asylumLon: 35,
};
const arrival: CrossBorderPoint = {
  situation: 'test-route', label: 'Controlled arrivals', kind: 'arrival', country: 'ES',
  individuals: 2500, date: '2026-10-19', change: null, changeSince: '', lastMonth: null,
  accelerating: true, lat: 40, lon: -4, source: 'Controlled publisher', sourceUrl: 'https://example.com/report',
  measure: 'daily', last30Days: 2500, changePct: 100,
};

function text(html: string): string {
  const element = document.createElement('div');
  element.innerHTML = html;
  return element.textContent ?? '';
}

describe('locale-aware upper-casing of popup labels', () => {
  it('upper-cases Turkish labels with the dotted capital İ', async () => {
    await useCatalogue('tr', tr as Record<string, unknown>);
    const popup = text(renderDisplacementPopup(displacementFlowMarkers([flow])[0]!));
    expect(popup).toContain(tr.panels.displacement.toLocaleUpperCase('tr'));
    expect(popup).toContain('MÜLTECİLER');
    expect(popup).not.toContain('MÜLTECILER');

    const thousands = text(renderDisplacementPopup(displacementFlowMarkers([{ ...flow, refugees: 100_000 }])[0]!));
    expect(thousands).toContain('100.000');

    const crossBorder = text(renderCrossBorderPopup(arrival));
    expect(crossBorder).toContain('SINIR ÖTESİ');
    expect(crossBorder).not.toContain('SINIR ÖTESI');
  });

  it('upper-cases English labels without the Turkish dotted İ on a Turkish system', () => {
    useTurkishRuntimeDefault();
    const popup = text(renderDisplacementPopup(displacementFlowMarkers([flow])[0]!));
    expect(popup).toContain('DISPLACEMENT');
    expect(popup).not.toContain('İ');

    const crossBorder = text(renderCrossBorderPopup(arrival));
    expect(crossBorder).toContain('ACCELERATING');
    expect(crossBorder).not.toContain('İ');
  });
});

function mapPopupTitleAndBadge(data: unknown): string {
  const popup = new MapPopup(document.body);
  popup.show({ x: 100, y: 100, ...(data as object) } as Parameters<MapPopup['show']>[0]);
  const header = document.querySelector('.map-popup .popup-header')?.textContent ?? '';
  popup.hide();
  return header;
}

describe('locale-aware upper-casing in MapPopup', () => {
  const outage = { type: 'outage', data: {
    id: 'o', title: 'Outage', link: 'https://example.com/outage', description: '', pubDate: new Date('2026-10-19'),
    country: 'Italy', lat: 42, lon: 12, severity: 'major', categories: [],
  } };
  const conflict = { type: 'conflict', data: { id: 'c', name: 'Test zone', coords: [], center: [0, 0] } };
  const protests = { type: 'protestCluster', data: { country: 'Italy', items: [], count: 3 } };

  it('upper-cases Turkish labels with the dotted capital İ', async () => {
    await useCatalogue('tr', tr as Record<string, unknown>);
    expect(mapPopupTitleAndBadge(outage)).toContain('İTALYA');
    expect(mapPopupTitleAndBadge(conflict)).toContain('BİLİNMİYOR');
    expect(mapPopupTitleAndBadge(protests)).toContain('3 KAYIT');
  });

  it('upper-cases English labels without the Turkish dotted İ on a Turkish system', () => {
    useTurkishRuntimeDefault();
    const finland = { ...outage, data: { ...outage.data, country: 'Finland' } };
    expect(mapPopupTitleAndBadge(finland)).toContain('FINLAND');
  });
});

describe('locale-aware upper-casing of panel labels', () => {
  it('upper-cases the translated severity of a country headline', async () => {
    await useCatalogue('tr', tr as Record<string, unknown>);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 503 })));
    const panel = new CountryDeepDivePanel();
    panel.show('Norway', 'NO', null, null);
    const headline: NewsItem = {
      source: 'Reuters', title: 'Harbor evacuation', link: 'https://example.com/harbor', pubDate: new Date(), isAlert: false,
      threat: { level: 'critical', category: 'disaster', confidence: 0.9, source: 'keyword' },
    };
    panel.updateNews([headline]);
    expect(document.querySelector('.cdp-news-item .cdp-severity-badge')?.textContent).toBe('KRİTİK');
  });

  it('upper-cases earnings dates, which are formatted in the UI language', async () => {
    await useCatalogue('tr', tr as Record<string, unknown>);
    vi.useFakeTimers({ now: new Date('2026-04-01T12:00:00') });
    listEarningsCalendar.mockResolvedValue({
      earnings: [{
        symbol: 'AAPL', company: 'Apple Inc.', date: '2026-04-14', hour: 'bmo', epsEstimate: 1, revenueEstimate: 1e9,
        epsActual: 0, revenueActual: 0, hasActuals: false, surpriseDirection: '', revenueCurrency: 'USD',
      }],
      unavailable: false,
    });
    const panel = new EarningsCalendarPanel();
    document.body.appendChild(panel.getElement());
    await panel.fetchData();
    await vi.advanceTimersByTimeAsync(151);
    expect(panel.getElement().textContent).toContain('14 NİS SAL');
  });

  it('upper-cases the component labels of the story card', async () => {
    await useCatalogue('tr', tr as Record<string, unknown>);
    const drawn: string[] = [];
    const right: number[] = [];
    const context = new Proxy({} as Record<PropertyKey, unknown>, {
      get: (target, prop) => {
        if (prop === 'fillText') return (value: string, x: number) => { drawn.push(value); right.push(x + value.length * 10); };
        if (prop === 'measureText') return (value: string) => ({ width: value.length * 10 });
        return prop in target ? target[prop] : () => undefined;
      },
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as never);
    vi.stubGlobal('Image', class {
      onerror: (() => void) | null = null;
      set src(_value: string) { this.onerror?.(); }
    });
    const story: StoryData = {
      countryCode: 'LB', countryName: 'Lebanon', news: [], theater: null, markets: [], convergence: null,
      cii: { score: 50, level: 'elevated', trend: 'stable', change24h: 0, components: { unrest: 1, conflict: 2, security: 3, information: 4 } },
      threats: { critical: 0, high: 0, medium: 0, categories: [] },
      signals: { protests: 0, militaryFlights: 0, militaryVessels: 0, outages: 0, gpsJammingHexes: 0 },
    };
    await renderStoryToCanvas(story);
    expect(drawn).toEqual(expect.arrayContaining(['HUZURSUZLUK', 'ÇATIŞMA', 'ASKERİ FAALİYET', 'BİLGİ']));
    expect(Math.max(...right), 'every label stays inside the 1080px card').toBeLessThanOrEqual(1080 - 72);
  });
});
