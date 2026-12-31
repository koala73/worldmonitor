/** Insider activity in the stock analysis panel: the net figure puts its sign before the dollar sign. */
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { initTestI18n } from './helpers/i18n.mts';
import { StockAnalysisPanel } from '@/components/StockAnalysisPanel';

// Only the fields an expanded row reads.
const ITEM = {
  available: true, symbol: 'AAPL', display: 'AAPL', name: 'Apple', currency: 'USD', currentPrice: 200, changePercent: 1,
  signal: 'Hold', signalScore: 50, trendStatus: '', volumeStatus: '', summary: '', action: '', confidence: '', whyNow: '',
  biasMa5: 0, rsi12: 50, bullishFactors: [], riskFactors: [], headlines: [], recentUpgrades: [],
} as unknown as Parameters<StockAnalysisPanel['renderAnalyses']>[0][number];

const CONTENT_DEBOUNCE_MS = 150;

beforeAll(async () => {
  await initTestI18n();
});

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
});

function netLabel(totalBuys: number, totalSells: number): string | undefined {
  const panel = new StockAnalysisPanel();
  document.body.appendChild(panel.getElement());
  panel.setInsiderData('AAPL', {
    unavailable: false, symbol: 'AAPL', totalBuys, totalSells, netValue: totalBuys - totalSells, transactions: [], fetchedAt: '',
  });
  panel.renderAnalyses([ITEM]);
  vi.advanceTimersByTime(CONTENT_DEBOUNCE_MS);
  panel.getElement().querySelector<HTMLElement>('.watchlist-row')!.click();
  vi.advanceTimersByTime(CONTENT_DEBOUNCE_MS);
  const label = /Net:\s*(\S+)/.exec(panel.getElement().textContent ?? '')?.[1];
  panel.destroy();
  return label;
}

it.each([
  [0, 1_200_000, '-$1.2M'],
  [0, 45_000, '-$45K'],
  [0, 2_500_000_000, '-$2.5B'],
  [0, 500, '-$500'],
  [3_400_000, 0, '+$3.4M'],
])('buys %d, sells %d reads %s', (buys, sells, expected) => {
  expect(netLabel(buys, sells)).toBe(expected);
});
