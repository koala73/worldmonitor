/**
 * Numbers, dates and times follow the dashboard language. Without a locale
 * they follow the browser, so a Turkish dashboard on an English browser showed
 * "100,000" beside "2.500" (#12615).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatDemographicsObservation } from '@/components/demographics-capability-view-model';
import { MapPopup } from '@/components/MapPopup';
import { MarketPanel } from '@/components/MarketPanel';
import type { Panel } from '@/components/Panel';
import { PredictionPanel } from '@/components/PredictionPanel';
import { SatelliteFiresPanel } from '@/components/SatelliteFiresPanel';
import tr from '@/locales/tr.json';
import { attributionFooterHtml } from '@/utils/attribution-footer';
import { initTestI18n, restoreEnglish, useCatalogue } from './helpers/i18n.mts';

/** Model a browser whose default locale is `browserLocale`, whatever this machine uses. */
function useBrowserLocale(browserLocale: string): void {
  const resolve = (locales?: Intl.LocalesArgument): Intl.LocalesArgument =>
    locales === undefined || (Array.isArray(locales) && locales.length === 0) ? browserLocale : locales;
  for (const [prototype, method] of [
    [Number.prototype, 'toLocaleString'],
    [Date.prototype, 'toLocaleString'],
    [Date.prototype, 'toLocaleDateString'],
    [Date.prototype, 'toLocaleTimeString'],
  ] as const) {
    const methods = prototype as unknown as Record<string, (locales?: Intl.LocalesArgument, options?: unknown) => string>;
    const original = methods[method]!;
    vi.spyOn(methods, method).mockImplementation(function (this: unknown, locales, options) {
      return original.call(this as never, resolve(locales), options);
    });
  }
  const { NumberFormat, DateTimeFormat } = Intl;
  vi.stubGlobal('Intl', Object.create(Intl, {
    NumberFormat: { value: function (locales?: Intl.LocalesArgument, options?: Intl.NumberFormatOptions) { return new NumberFormat(resolve(locales), options); } },
    DateTimeFormat: { value: function (locales?: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions) { return new DateTimeFormat(resolve(locales), options); } },
  }));
}

async function textOf(panel: Panel, selector: string): Promise<string> {
  await vi.advanceTimersByTimeAsync(1000);
  return panel.getElement().querySelector(selector)?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
}

beforeAll(initTestI18n);
beforeEach(() => { vi.useFakeTimers({ now: Date.parse('2026-12-17T12:00:00Z') }); });
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  await restoreEnglish();
});

describe('a Turkish dashboard on an en-US browser', () => {
  beforeEach(async () => {
    await useCatalogue('tr', tr as Record<string, unknown>);
    useBrowserLocale('en-US');
  });

  it('formats market prices in Turkish', async () => {
    const panel = new MarketPanel();
    panel.renderMarkets([{ symbol: 'AAPL', name: 'Apple', display: 'AAPL', price: 234.5, change: 1 }]);
    expect(await textOf(panel, '.market-price')).toBe('$234,50');
    panel.renderMarkets([{ symbol: '^GSPC', name: 'S&P 500', display: 'SPX', price: 6812, change: 1 }]);
    expect(await textOf(panel, '.market-price')).toBe('6.812');
    panel.destroy();
  });

  it('formats panel counts in Turkish', async () => {
    const panel = new SatelliteFiresPanel();
    panel.update({ regions: [{ region: 'Iran', fires: [], fireCount: 1, totalFrp: 10, highIntensityCount: 0, possibleExplosionCount: 0 }], agencyReports: [], sources: [], shownCount: 1500 } as never, 23_372);
    const content = await textOf(panel, '.fires-panel-content');
    expect(content).toContain('1.500');
    expect(content).toContain('23.372');
    panel.destroy();
  });

  it('translates the fires header and keeps the totals aligned in Turkish', async () => {
    const panel = new SatelliteFiresPanel();
    panel.update({ regions: [{ region: 'Iran', fires: [], fireCount: 1, totalFrp: 10, highIntensityCount: 0, possibleExplosionCount: 0 }], agencyReports: [], sources: [], shownCount: 1 } as never, 1);
    await vi.advanceTimersByTimeAsync(1000);
    const header = panel.getElement().querySelector('.fires-table thead th:nth-child(4)');
    expect(header?.textContent).toBe('Yangın ısısı (MW)');
    expect(header?.getAttribute('title')).toBe('Yangın ışınım gücü, açığa çıkan ısıyı megavat cinsinden ölçer.');
    const cells = Array.from(panel.getElement().querySelectorAll('.fires-table .fire-totals td'));
    expect(cells.map((cell) => cell.className)).toEqual(['', 'fire-count', 'fire-hi', 'fire-frp']);
    panel.destroy();
  });

  it('formats dates in Turkish', async () => {
    const panel = new PredictionPanel();
    panel.renderPredictions([{ title: 'Test', yesPrice: 50, endDate: '2026-12-31T12:00:00', source: 'polymarket' } as never]);
    expect(await textOf(panel, '.prediction-meta')).toContain('31 Ara 2026');
    panel.destroy();
  });

  it('formats text from helpers that cannot import i18n in Turkish', () => {
    expect(formatDemographicsObservation({ available: true, value: 78.4, year: 2025, source: 'WHO', unit: 'years' }, 'n/a')).toContain('78,4 yıl');
    expect(attributionFooterHtml({ sourceType: 'ais', sampleSize: 12_500 })).toContain('12.500 obs');
  });
});

it('reads market hours on a browser whose digits are not Latin', () => {
  useBrowserLocale('fa-IR');
  const popup = new MapPopup(document.body);
  // 12:00 UTC, inside these hours.
  popup.show({ type: 'economic', x: 0, y: 0, data: {
    id: 'x', name: 'Exchange', type: 'exchange', country: 'UK', lat: 51, lon: 0, marketHours: { open: '08:00', close: '16:30', timezone: 'Europe/London' },
  } } as never);
  expect(document.querySelector('.popup-header .popup-badge')?.textContent).toBe('OPEN');
  popup.hide();
});
