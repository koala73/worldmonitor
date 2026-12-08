'use strict';

// Lives in scripts/lib so tests can execute it: ais-relay.cjs boots on import.

const SHIPPING_CARRIERS = [
  { symbol: 'BDRY', name: 'Breakwave Dry Bulk ETF',  carrierType: 'etf' },
  { symbol: 'ZIM',  name: 'ZIM Integrated Shipping', carrierType: 'carrier' },
  { symbol: 'MATX', name: 'Matson Inc',              carrierType: 'carrier' },
  { symbol: 'SBLK', name: 'Star Bulk Carriers',      carrierType: 'carrier' },
  { symbol: 'GNK',  name: 'Genco Shipping & Trading', carrierType: 'carrier' },
];

// Every carrier is US-listed. Five days covers a 3-day US market holiday
// weekend plus intra-session timing skew, while still dropping quotes frozen
// for a week or more so a 0% move cannot drag the average toward neutral.
const MAX_LAST_TRADE_LAG_S = 5 * 24 * 60 * 60;

function hasValidTradeTime(quote) {
  return Number.isFinite(quote.lastTradeAt) && quote.lastTradeAt > 0;
}

function buildShippingStress(entries, nowSec = Date.now() / 1000) {
  const newestTradeAt = Math.max(...entries.filter(({ quote }) => hasValidTradeTime(quote)).map(({ quote }) => quote.lastTradeAt));
  const referenceTradeAt = Math.max(nowSec, newestTradeAt);
  const carriers = entries
    .filter(({ quote }) => hasValidTradeTime(quote) && referenceTradeAt - quote.lastTradeAt <= MAX_LAST_TRADE_LAG_S)
    .map(({ carrier, quote }) => ({
      symbol: carrier.symbol,
      name: carrier.name,
      carrierType: carrier.carrierType,
      price: quote.price,
      changePct: Number(quote.change.toFixed(2)),
      sparkline: quote.sparkline,
    }));
  if (!carriers.length) return null;
  const avgChange = carriers.reduce((sum, c) => sum + c.changePct, 0) / carriers.length;
  // Neutral market (0% change) → score=40 (moderate). Positive change = lower stress.
  const stressScore = Math.min(100, Math.max(0, Math.round(40 - avgChange * 3)));
  const stressLevel = stressScore >= 75 ? 'critical' : stressScore >= 50 ? 'elevated' : stressScore >= 25 ? 'moderate' : 'low';
  return { carriers, stressScore, stressLevel };
}

module.exports = { SHIPPING_CARRIERS, buildShippingStress };
