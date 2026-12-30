import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { SHIPPING_CARRIERS, buildShippingStress } = require('../scripts/lib/shipping-stress.cjs');

const DAY_S = 24 * 60 * 60;
const MON_CLOSE = 1796677200; // 2026-12-07 21:00 UTC
const carrier = (symbol) => SHIPPING_CARRIERS.find((c) => c.symbol === symbol);
const quote = (symbol, change, lastTradeAt = MON_CLOSE) => ({
  carrier: carrier(symbol) ?? { symbol, name: symbol, carrierType: 'carrier' },
  quote: { price: 10, change, sparkline: [10, 10], lastTradeAt },
});

test('the carrier list holds no ticker delisted by Star Bulk’s 2024 Eagle Bulk acquisition', () => {
  assert.deepEqual(SHIPPING_CARRIERS.map((c) => c.symbol), ['BDRY', 'ZIM', 'MATX', 'SBLK', 'GNK']);
});

test('a quote frozen for several sessions is dropped from the carriers and the score', () => {
  const live = buildShippingStress([quote('BDRY', 1.9), quote('ZIM', 0.77), quote('MATX', -1.67), quote('SBLK', -0.16)], MON_CLOSE);
  const withFrozen = buildShippingStress([
    quote('BDRY', 1.9), quote('ZIM', 0.77), quote('MATX', -1.67), quote('SBLK', -0.16),
    quote('EGLE', 0, MON_CLOSE - 6 * DAY_S),
  ], MON_CLOSE);
  assert.deepEqual(withFrozen.carriers.map((c) => c.symbol), ['BDRY', 'ZIM', 'MATX', 'SBLK']);
  assert.equal(withFrozen.stressScore, live.stressScore);
});

test('stale singleton and entirely stale baskets yield no payload instead of re-stamping old quotes', () => {
  assert.equal(buildShippingStress([quote('GNK', 0, MON_CLOSE - 6 * DAY_S)], MON_CLOSE), null);
  assert.equal(buildShippingStress([
    quote('BDRY', 0, MON_CLOSE - 6 * DAY_S),
    quote('ZIM', 0, MON_CLOSE - 7 * DAY_S),
  ], MON_CLOSE), null);
});

test('a quote with no valid trade time is dropped because its freshness cannot be shown', () => {
  const untimed = (symbol, change) => ({ carrier: carrier(symbol), quote: { price: 10, change, sparkline: [10, 10] } });
  const stress = buildShippingStress([
    quote('ZIM', 3),
    quote('EGLE', 0, Number.NaN),
    quote('SBLK', 0, null),
    untimed('MATX', 0),
    quote('BDRY', 0, 0),
  ], MON_CLOSE);
  assert.deepEqual(stress.carriers.map((c) => c.symbol), ['ZIM']);
  assert.equal(stress.stressScore, 31);
  assert.equal(buildShippingStress([untimed('ZIM', 3), quote('SBLK', -1, 0), quote('MATX', 0, null)], MON_CLOSE), null);
});

test('a carrier that last traded on Friday still counts on Tuesday after a 3-day holiday weekend', () => {
  const stress = buildShippingStress([quote('ZIM', 3), quote('BDRY', -1, MON_CLOSE - 4.1 * DAY_S)], MON_CLOSE);
  assert.deepEqual(stress.carriers.map((c) => c.symbol), ['ZIM', 'BDRY']);
  assert.equal(stress.stressScore, 37);
  assert.equal(stress.stressLevel, 'moderate');
});

test('the score averages carrier moves: a flat market is moderate, a sell-off is elevated', () => {
  const flat = buildShippingStress([quote('ZIM', 0), quote('SBLK', 0)], MON_CLOSE);
  assert.equal(flat.stressScore, 40);
  assert.equal(flat.stressLevel, 'moderate');
  assert.equal(buildShippingStress([quote('ZIM', -5), quote('SBLK', -5)], MON_CLOSE).stressLevel, 'elevated');
  assert.deepEqual(buildShippingStress([quote('ZIM', 2.346)], MON_CLOSE).carriers, [
    { symbol: 'ZIM', name: 'ZIM Integrated Shipping', carrierType: 'carrier', price: 10, changePct: 2.35, sparkline: [10, 10] },
  ]);
});

test('no quotes yields no payload so the relay keeps the last good key', () => {
  assert.equal(buildShippingStress([], MON_CLOSE), null);
});
