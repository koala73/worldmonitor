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

  it('colours a storage build the same way in every storage section', async () => {
    const panel = new EnergyComplexPanel();
    document.body.appendChild(panel.getElement());
    panel.updateCrudeInventories([
      { period: '2026-11-28', stocksMb: 430.2, weeklyChangeMb: 2.1 },
      { period: '2026-11-21', stocksMb: 428.1 },
    ]);
    panel.updateNatGas([
      { period: '2026-11-28', storBcf: 3900, weeklyChangeBcf: 12 },
      { period: '2026-11-21', storBcf: 3888 },
    ]);
    panel.updateEuGasStorage({
      fillPct: 80.1, fillPctChange1d: 0.12, gasDaysConsumption: 40, trend: 'injecting',
      history: [{ date: '2026-11-28', fillPct: 80.1, gasTwh: 0 }, { date: '2026-11-27', fillPct: 79.98, gasTwh: 0 }],
      seededAt: '0', updatedAt: '2026-11-28', unavailable: false,
    });
    await flush();
    const changes = [...panel.getElement().querySelectorAll('.energy-tape-section .commodity-change')];
    expect(changes.map(el => el.textContent)).toEqual(['+2.1 WoW', '+12 WoW', '+0.12 pp 1d']);
    for (const el of changes) expect(el.classList.contains('change-positive')).toBe(true);
  });
});
