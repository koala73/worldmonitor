#!/usr/bin/env node
import { runBundle, MIN } from './_bundle-runner.mjs';

await runBundle('market-backup', [
  { label: 'Crypto-Quotes', script: 'seed-crypto-quotes.mjs', seedMetaKey: 'market:crypto', canonicalKey: 'market:crypto:v1', intervalMs: 5 * MIN, timeoutMs: 120_000 },
  { label: 'Hyperliquid-Flow', script: 'seed-hyperliquid-flow.mjs', seedMetaKey: 'market:hyperliquid-flow', canonicalKey: 'market:hyperliquid:flow:v1', completionMetaKey: 'seed-completion:market:hyperliquid-flow', intervalMs: 5 * MIN, timeoutMs: 60_000 },
  { label: 'GMX-Open-Interest', script: 'seed-gmx-open-interest.mjs', seedMetaKey: 'market:gmx-open-interest', canonicalKey: 'market:gmx-open-interest:v1', completionMetaKey: 'seed-completion:market:gmx-open-interest', intervalMs: 5 * MIN, timeoutMs: 60_000 },
  { label: 'Stablecoin-Markets', script: 'seed-stablecoin-markets.mjs', seedMetaKey: 'market:stablecoins', canonicalKey: 'market:stablecoins:v1', intervalMs: 10 * MIN, timeoutMs: 120_000 },
  { label: 'ETF-Flows', script: 'seed-etf-flows.mjs', seedMetaKey: 'market:etf-flows', canonicalKey: 'market:etf-flows:v1', intervalMs: 15 * MIN, timeoutMs: 120_000 },
  { label: 'Market-Correlation-Series', script: 'seed-market-correlation-series.mjs', seedMetaKey: 'market:correlation-series', canonicalKey: 'market:correlation-series:v1', intervalMs: 15 * MIN, timeoutMs: 210_000 },
  { label: 'China-Corporate-Disclosures', script: 'seed-china-corporate-disclosures.mjs', seedMetaKey: 'market:china-corporate-disclosures', canonicalKey: 'market:china:corporate-disclosures:v1', intervalMs: 30 * MIN, timeoutMs: 150_000 },
  // SSE/SZSE publish both series once per session (margin on a T+1 lag), so an
  // hourly cadence is retries, not extra data. timeoutMs clears the adapter's
  // own CHINA_STOCK_CONNECT_MAX_NETWORK_MS worst case (179s). No relay secret:
  // this member reaches the exchanges directly or through the proxy, never
  // through the edge hop.
  { label: 'China-Stock-Connect', script: 'seed-china-stock-connect.mjs', seedMetaKey: 'market:china-stock-connect', canonicalKey: 'market:china:stock-connect:v1', intervalMs: 60 * MIN, timeoutMs: 200_000 },
  { label: 'Gulf-Quotes', script: 'seed-gulf-quotes.mjs', seedMetaKey: 'market:gulf-quotes', canonicalKey: 'market:gulf-quotes:v1', intervalMs: 10 * MIN, timeoutMs: 120_000 },
  { label: 'Token-Panels', script: 'seed-token-panels.mjs', seedMetaKey: 'market:token-panels', canonicalKey: 'market:defi-tokens:v1', completionMetaKey: 'seed-completion:market:token-panels', intervalMs: 30 * MIN, timeoutMs: 120_000 },
  // SPDR GLD publishes holdings once daily (~16:30 ET). 2h cadence = retries on Cloudflare blocks + catches late publish.
  { label: 'Gold-ETF-Flows', script: 'seed-gold-etf-flows.mjs', seedMetaKey: 'market:gold-etf-flows', canonicalKey: 'market:gold-etf-flows:v1', intervalMs: 120 * MIN, timeoutMs: 60_000 },
  // IMF IFS publishes monthly with ~2-3 month lag. Daily cadence is plenty.
  { label: 'Gold-CB-Reserves', script: 'seed-gold-cb-reserves.mjs', seedMetaKey: 'market:gold-cb-reserves', canonicalKey: 'market:gold-cb-reserves:v1', intervalMs: 24 * 60 * MIN, timeoutMs: 180_000 },
  // SEC company_tickers.json updates roughly daily; the 8-K feed is near-real-time (#5695).
  { label: 'SEC-CIK-Map', script: 'seed-sec-cik-map.mjs', seedMetaKey: 'intelligence:sec-cik-map', canonicalKey: 'intelligence:sec-cik-map:v1', intervalMs: 24 * 60 * MIN, timeoutMs: 120_000 },
  { label: 'SEC-8K-Stream', script: 'seed-sec-8k-stream.mjs', seedMetaKey: 'intelligence:sec-8k-stream', canonicalKey: 'intelligence:sec-8k-stream:v1', intervalMs: 30 * MIN, timeoutMs: 120_000 },
]);
