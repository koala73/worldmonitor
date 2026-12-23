/**
 * Numbers, dates and times follow the dashboard language. Without a locale
 * they follow the browser, so a Turkish dashboard on an English browser showed
 * "100,000" beside "2.500" (#12615).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatDemographicsObservation } from '@/components/demographics-capability-view-model';
import { InvestmentsPanel } from '@/components/InvestmentsPanel';
import { MapPopup } from '@/components/MapPopup';
import { MarketPanel } from '@/components/MarketPanel';
import type { Panel } from '@/components/Panel';
import { PredictionPanel } from '@/components/PredictionPanel';
import { SatelliteFiresPanel } from '@/components/SatelliteFiresPanel';
import fa from '@/locales/fa.json';
import tr from '@/locales/tr.json';
import { attributionFooterHtml } from '@/utils/attribution-footer';
import { formatChange, formatDecimal, formatUsdBillions } from '@/utils/market-format';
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

  // #12628: these skipped the locale, so "+1.20%" stood beside "$234,50".
  it('formats percentages, compact values and counts in Turkish', async () => {
    const markets = new MarketPanel();
    markets.renderMarkets([{ symbol: 'AAPL', name: 'Apple', display: 'AAPL', price: 234.5, change: 1.2 }]);
    expect(await textOf(markets, '.market-change')).toBe('+1,20%');
    markets.destroy();

    const predictions = new PredictionPanel();
    predictions.renderPredictions([{ title: 'Test', yesPrice: 50, volume: 2_500_000, source: 'polymarket' } as never]);
    expect(await textOf(predictions, '.prediction-meta')).toContain('$2,5M');
    predictions.destroy();

    const fires = new SatelliteFiresPanel();
    fires.update({
      regions: [{ region: 'Iran', fires: [], fireCount: 1240, totalFrp: 15_300, highIntensityCount: 1100, possibleExplosionCount: 0 }],
      agencyReports: [{ region: 'Canada', fireCount: 2300, oldestDatedAt: 0, newestDatedAt: 0 }],
      sources: [],
      shownCount: 1500,
    } as never, 23_372);
    expect(await textOf(fires, '.fire-row')).toBe('Iran 1.240 1.100 15,3k');
    expect(await textOf(fires, '.fire-totals')).toMatch(/1\.240 1\.100 15,3k$/);
    expect(await textOf(fires, '.fires-agency-table .fire-count')).toBe('2.300');
    expect(await textOf(fires, '.panel-count')).toBe('23.372');
    fires.destroy();

    expect(formatUsdBillions(-188.64)).toBe('-$188,6B');
  });

  it('animates the count badge only when a grouped count goes up', async () => {
    localStorage.setItem('wm-badge-animation', 'true');
    const panel = new SatelliteFiresPanel();
    const badge = panel.getElement().querySelector('.panel-count')!;
    panel.setCount(23_372);
    expect(badge.classList.contains('bump')).toBe(true);
    badge.classList.remove('bump');
    panel.setCount(23_372);
    panel.setCount(1500);
    expect(badge.classList.contains('bump')).toBe(false);
    panel.destroy();
    localStorage.removeItem('wm-badge-animation');
  });

  it('formats panel counts in Turkish', async () => {
    const panel = new SatelliteFiresPanel();
    panel.update({ regions: [{ region: 'Iran', fires: [], fireCount: 1, totalFrp: 10, highIntensityCount: 0, possibleExplosionCount: 0 }], agencyReports: [], sources: [], shownCount: 1500 } as never, 23_372);
    const content = await textOf(panel, '.fires-panel-content');
    expect(content).toContain('1.500');
    expect(content).toContain('23.372');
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

it('shows the investments count in the digits of the dashboard language', async () => {
  localStorage.setItem('wm-badge-animation', 'true');
  await useCatalogue('fa', fa as Record<string, unknown>);
  const panel = new InvestmentsPanel();
  const badge = panel.getElement().querySelector('.panel-count')!;
  const search = async (text: string): Promise<string> => {
    const input = panel.getElement().querySelector<HTMLInputElement>('.fdi-search')!;
    input.value = text;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return textOf(panel, '.panel-count');
  };
  const all = await textOf(panel, '.panel-count');
  expect(all).toMatch(/^[۱-۹][۰-۹]*$/);
  expect(await search('no such asset')).toBe('۰');
  expect(await search('')).toBe(all);
  expect(badge.classList.contains('bump')).toBe(false);
  panel.destroy();
  localStorage.removeItem('wm-badge-animation');
});

it('keeps the digits that English readers already see', () => {
  for (const value of [0, -0.001, 1.005, 0.125, -2.5, 12.345, 999.995, 1234.5]) {
    for (const digits of [0, 1, 2, 4]) expect(formatDecimal(value, digits)).toBe(value.toFixed(digits));
  }
  expect(formatChange(1.2)).toBe('+1.20%');
  expect(formatUsdBillions(-0.004)).toBe('$0.00B');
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
