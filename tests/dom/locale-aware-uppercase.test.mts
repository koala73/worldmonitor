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
import { createDisplacementMarker, displacementFlowMarkers, internalDisplacementMarkers, renderDisplacementPopup } from '@/components/displacement-marker';
import { EarningsCalendarPanel } from '@/components/EarningsCalendarPanel';
import { MapPopup } from '@/components/MapPopup';
import type { CrossBorderPoint } from '@/services/displacement';
import el from '@/locales/el.json';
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

    const thousandsMarker = displacementFlowMarkers([{ ...flow, refugees: 100_000 }])[0]!;
    expect(text(renderDisplacementPopup(thousandsMarker))).toContain('100.000');
    expect(createDisplacementMarker(thousandsMarker).getAttribute('aria-label')).toContain('100.000');

    const crossBorder = text(renderCrossBorderPopup(arrival));
    expect(crossBorder).toContain('SINIR ÖTESİ');
    expect(crossBorder).not.toContain('SINIR ÖTESI');
  });

  it('upper-cases English labels without the Turkish dotted İ on a Turkish system', () => {
    useTurkishRuntimeDefault();
    const popup = text(renderDisplacementPopup(displacementFlowMarkers([flow])[0]!));
    expect(popup).toContain('DISPLACEMENT');
    expect(popup).not.toContain('İ');

    const idpMarker = internalDisplacementMarkers({
      operations: [],
      routes: [],
      regions: [{ pcode: 'SD-01', name: 'Darfur', countryName: 'Sudan', operation: '', reportingDate: '', idps: 500, lat: 13, lon: 25 }],
    })[0]!;
    const idpPopup = text(renderDisplacementPopup(idpMarker));
    expect(idpPopup).toContain('Internally displaced');
    expect(idpPopup).not.toContain('İ');

    const crossBorder = text(renderCrossBorderPopup(arrival));
    expect(crossBorder).toContain('ACCELERATING');
    expect(crossBorder).not.toContain('İ');
  });
});

/** Records the text the story card draws: happy-dom has no canvas renderer. */
function stubStoryCanvas(): Array<{ value: string; right: number; y: number }> {
  const drawn: Array<{ value: string; right: number; y: number }> = [];
  const context = new Proxy({} as Record<PropertyKey, unknown>, {
    get: (target, prop) => {
      if (prop === 'fillText') return (value: string, x: number, y: number) => drawn.push({ value, right: x + value.length * 10, y });
      if (prop === 'measureText') return (value: string) => ({ width: value.length * 10 });
      return prop in target ? target[prop] : () => undefined;
    },
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as never);
  vi.stubGlobal('Image', class {
    onerror: (() => void) | null = null;
    set src(_value: string) { this.onerror?.(); }
  });
  return drawn;
}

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
    country: 'India', lat: 20, lon: 78, severity: 'major', categories: [],
  } };
  const conflict = { type: 'conflict', data: { id: 'c', name: 'Test zone', coords: [], center: [0, 0] } };
  const protests = { type: 'protestCluster', data: { country: 'Greece', items: [], count: 3 } };

  it('upper-cases localized popup headers using the active UI language', async () => {
    await useCatalogue('tr', tr as Record<string, unknown>);
    const outageHeader = mapPopupTitleAndBadge(outage);
    expect(outageHeader).toContain('HİNDİSTAN');
    expect(outageHeader).not.toContain('HINDISTAN');
    expect(mapPopupTitleAndBadge(conflict)).toContain('BİLİNMİYOR');

    // Turkish "kayıt" has only dotless ı (identical under .toUpperCase()); Greek
    // "εγγραφές" drops the tonos only under locale-aware upper-casing.
    await useCatalogue('el', el as Record<string, unknown>);
    const protestHeader = mapPopupTitleAndBadge(protests);
    expect(protestHeader).toContain('3 ΕΓΓΡΑΦΕΣ');
    expect(protestHeader).not.toContain('ΕΓΓΡΑΦΈΣ');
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
    try {
      panel.show('Norway', 'NO', null, null);
      const headline: NewsItem = {
        source: 'Reuters', title: 'Harbor evacuation', link: 'https://example.com/harbor', pubDate: new Date(), isAlert: false,
        threat: { level: 'critical', category: 'disaster', confidence: 0.9, source: 'keyword' },
      };
      panel.updateNews([headline]);
      expect(document.querySelector('.cdp-news-item .cdp-severity-badge')?.textContent).toBe('KRİTİK');
    } finally {
      panel.hide();
    }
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
    const drawn = stubStoryCanvas();
    const story: StoryData = {
      countryCode: 'LB', countryName: 'Lebanon', news: [], theater: null, markets: [], convergence: null,
      cii: { score: 50, level: 'elevated', trend: 'stable', change24h: 0, components: { unrest: 1, conflict: 2, security: 3, information: 4 } },
      threats: { critical: 0, high: 0, medium: 0, categories: [] },
      signals: { protests: 0, militaryFlights: 0, militaryVessels: 0, outages: 0, gpsJammingHexes: 0 },
    };
    await renderStoryToCanvas(story);
    expect(drawn.map(({ value }) => value)).toEqual(expect.arrayContaining(['HUZURSUZLUK', 'ÇATIŞMA', 'ASKERİ FAALİYET', 'BİLGİ']));
    expect(Math.max(...drawn.map(({ right }) => right)), 'every label stays inside the 1080px card').toBeLessThanOrEqual(1080 - 72);
  });
});

describe('story card layout', () => {
  it('keeps every reachable combination of sections above the footer', async () => {
    const drawn = stubStoryCanvas();
    // Avoid tens of thousands of Intl.DateTimeFormat constructions in a pure layout check.
    vi.spyOn(Date.prototype, 'toLocaleDateString').mockReturnValue('Mon, 1 Jan 2026');
    const footer = /^WORLDMONITOR\.APP$|^Real-time global|UTC$/;
    const overlaps: string[] = [];
    const missing: string[] = [];
    const seen = new Set<string>();
    const headline = { title: 'Headline', threatLevel: 'high' as const, sourceCount: 1 };
    const theaterBase = { theaterName: 'Theater', postureLevel: 'critical', totalAircraft: 9, totalVessels: 2, tankers: 0, awacs: 0 };
    const maxBodyY = () => drawn.reduce((max, item) => (footer.test(item.value) ? max : Math.max(max, item.y)), 0);

    const makeStory = (opts: {
      hasCii: boolean; signalTypes: number; signals: number; regions: number; news: number;
      posture: number; markets: number; bars: number; categories: number;
    }): StoryData => ({
      countryCode: 'IR', countryName: 'Iran',
      cii: opts.hasCii ? { score: 50, level: 'elevated', trend: 'stable', change24h: 0, components: { unrest: 1, conflict: 2, security: 3, information: 4 } } : null,
      news: Array.from({ length: opts.news }, () => headline),
      theater: opts.posture === 0 ? null : { ...theaterBase, fighters: (opts.posture - 1) & 1, strikeCapable: opts.posture > 2 },
      markets: Array.from({ length: opts.markets }, () => ({ title: 'Market', yesPrice: 50 })),
      threats: { critical: opts.bars > 0 ? 1 : 0, high: opts.bars > 1 ? 1 : 0, medium: opts.bars > 2 ? 1 : 0, categories: opts.categories ? ['conflict'] : [] },
      signals: { protests: opts.signals, militaryFlights: 0, militaryVessels: 0, outages: 0, gpsJammingHexes: 0 },
      convergence: opts.regions < 0 ? null : { score: 50, signalTypes: opts.signalTypes ? ['protest'] : [], regionalDescriptions: Array.from({ length: opts.regions }, () => 'Region') },
    });

    // Deduplicate upper-section layouts by their observed canvas height before MILITARY POSTURE,
    // then deduplicate again after MILITARY POSTURE, so every reachable height enters the lower sections.
    type Upper = { hasCii: boolean; signalTypes: number; signals: number; regions: number; news: number };
    const prePostureByY = new Map<number, Upper>();
    for (const hasCii of [true, false]) for (const signals of [0, 1]) for (const regions of [-1, 0, 1, 2])
      for (const signalTypes of regions < 0 ? [0] : [0, 1]) for (const news of [0, 1, 2, 3, 4, 5]) {
        drawn.length = 0;
        await renderStoryToCanvas(makeStory({ hasCii, signalTypes, signals, regions, news, posture: 0, markets: 0, bars: 0, categories: 0 }));
        const endY = maxBodyY();
        if (!prePostureByY.has(endY)) prePostureByY.set(endY, { hasCii, signalTypes, signals, regions, news });
      }

    const preMarketsByY = new Map<number, Upper & { posture: number }>();
    for (const upper of prePostureByY.values()) {
      for (const posture of [0, 1, 2, 3, 4]) {
        drawn.length = 0;
        await renderStoryToCanvas(makeStory({ ...upper, posture, markets: 0, bars: 0, categories: 0 }));
        if (posture && !drawn.some(({ value }) => value === 'MILITARY POSTURE')) {
          missing.push(JSON.stringify({ label: 'MILITARY POSTURE', ...upper, posture }));
        }
        const low = drawn.find(({ value, y }) => y > 1810 && !footer.test(value));
        if (low) overlaps.push(JSON.stringify({ ...upper, posture, low }));
        const endY = maxBodyY();
        if (!preMarketsByY.has(endY)) preMarketsByY.set(endY, { ...upper, posture });
      }
    }

    for (const prefix of preMarketsByY.values()) {
      for (const markets of [0, 1, 2, 3, 4]) for (const bars of [0, 1, 2, 3]) for (const categories of bars === 0 ? [0] : [0, 1]) {
        const cfg = { ...prefix, markets, bars, categories };
        drawn.length = 0;
        await renderStoryToCanvas(makeStory(cfg));
        for (const { value } of drawn) seen.add(value);
        const values = drawn.map(({ value }) => value);
        const expected = [cfg.posture && 'MILITARY POSTURE', markets && 'PREDICTION MARKETS', bars && 'THREAT BREAKDOWN', bars && ' Critical', bars > 2 && ' Medium'];
        for (const label of expected) {
          if (label && !values.includes(label)) missing.push(JSON.stringify({ label, ...cfg }));
        }
        const low = drawn.find(({ value, y }) => y > 1810 && !footer.test(value));
        if (low) overlaps.push(JSON.stringify({ ...cfg, low }));
      }
    }
    expect(overlaps.length, overlaps[0]).toBe(0);
    expect(missing.length, missing[0]).toBe(0);
    expect([...seen]).toEqual(expect.arrayContaining(['TOP HEADLINES', 'MILITARY POSTURE', 'PREDICTION MARKETS', 'THREAT BREAKDOWN', 'Conflict']));
  });
});
