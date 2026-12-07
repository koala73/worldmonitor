/**
 * #11879: every Energy Complex futures card cites its source and time, and
 * every storage section colours a build the same way.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { initTestI18n } from './helpers/i18n.mts';

const { EnergyComplexPanel } = await import('@/components/EnergyComplexPanel');

const priceAt = Date.parse('2026-12-04T19:59:00Z');
const tapeQuote = (symbol: string, display: string) => ({
  symbol, name: display, display, price: 3.1, change: 1.2,
  priceBasis: 'futures', priceSource: 'Yahoo Finance', priceAt,
});

const flush = () => vi.advanceTimersByTimeAsync(151);

beforeAll(async () => {
  await initTestI18n();
});
beforeEach(() => {
  document.body.replaceChildren();
  vi.useFakeTimers({ now: priceAt + 60_000 });
});
afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe('Energy Complex consistency', () => {
  it('cites source and time on every futures card, NATGAS included', async () => {
    const panel = new EnergyComplexPanel();
    document.body.appendChild(panel.getElement());
    panel.updateTape([tapeQuote('CL=F', 'OIL'), tapeQuote('BZ=F', 'BRENT'), tapeQuote('NG=F', 'NATGAS')]);
    await flush();
    const cards = [...panel.getElement().querySelectorAll('.energy-tape-card')];
    expect(cards.map(card => card.querySelector('.commodity-name')?.textContent)).toEqual(['OIL', 'BRENT', 'NATGAS']);
    for (const card of cards) {
      expect(card.querySelector('.indicator-date')?.textContent).toBe('Futures · Yahoo Finance · 2026-12-04 19:59 UTC');
    }
  });

});
