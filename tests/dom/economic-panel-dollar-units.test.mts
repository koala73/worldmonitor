/**
 * FRED dollar units ($B, $T) put the dollar sign before the number in the
 * Economic panel's indicator values and changes.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/Panel', () => ({ Panel: class {
  content = document.body.appendChild(document.createElement('div'));
  element = this.content;
  setContent(html: string) { this.content.innerHTML = html; }
  setSafeContent(value: unknown) { this.content.innerHTML = String(value); }
  setDataBadge() {}
} }));
vi.mock('@/services/i18n', () => ({ t: (key: string) => key }));

import { EconomicPanel } from '@/components/EconomicPanel';
import { toFredSeries } from '@/services/economic/fred-series';

type BatchResults = Parameters<typeof toFredSeries>[0];

function batch(series: Record<string, Array<[string, number]>>): BatchResults {
  return Object.fromEntries(Object.entries(series).map(([seriesId, observations]) => [seriesId, {
    seriesId, title: seriesId, units: '', frequency: '',
    observations: observations.map(([date, value]) => ({ date, value })),
  }])) as BatchResults;
}

function indicator(panel: EconomicPanel, id: string): { value: string; change: string } {
  const row = (panel as unknown as { content: HTMLElement }).content
    .querySelector<HTMLElement>(`.economic-indicator[data-series="${id}"]`)!;
  return {
    value: row.querySelector('.value')!.textContent!,
    change: row.querySelector('.change')!.textContent!,
  };
}

beforeEach(() => {
  document.body.replaceChildren();
});

// The panel formats numbers in the runtime's default locale; pin it per case.
describe.each([
  { locale: 'en-US', m2: '22.4', m2Fall: '22.3', m2Change: '0.1', walcl: '6,741.5', walclChange: '17.4', unrate: '4.3', unrateChange: '0.1' },
  { locale: 'de-DE', m2: '22,4', m2Fall: '22,3', m2Change: '0,1', walcl: '6.741,5', walclChange: '17,4', unrate: '4,3', unrateChange: '0,1' },
])('with the $locale default locale', (n) => {
  beforeEach(() => {
    const toLocaleString = Number.prototype.toLocaleString;
    vi.spyOn(Number.prototype, 'toLocaleString').mockImplementation(function (this: number, locales, options) {
      return toLocaleString.call(this, locales ?? n.locale, options);
    });
  });

  it('shows M2 supply in trillions with the dollar sign first', () => {
    const panel = new EconomicPanel();
    panel.update(toFredSeries(batch({
      M2SL: [['2026-09-01', 22300.4], ['2026-10-01', 22412.9]],
      WALCL: [['2026-11-11', 6758867], ['2026-11-18', 6741452]],
      UNRATE: [['2026-09-01', 4.4], ['2026-10-01', 4.3]],
    })));

    expect(indicator(panel, 'M2SL')).toEqual({ value: `$${n.m2}T`, change: `+$${n.m2Change}T` });
    expect(indicator(panel, 'WALCL')).toEqual({ value: `$${n.walcl}B`, change: `-$${n.walclChange}B` });
    expect(indicator(panel, 'UNRATE')).toEqual({ value: `${n.unrate}%`, change: `-${n.unrateChange}%` });
  });

  it('signs a falling M2 supply before the dollar sign', () => {
    const panel = new EconomicPanel();
    panel.update(toFredSeries(batch({
      M2SL: [['2026-09-01', 22412.9], ['2026-10-01', 22300.4]],
    })));

    expect(indicator(panel, 'M2SL')).toEqual({ value: `$${n.m2Fall}T`, change: `-$${n.m2Change}T` });
  });
});
