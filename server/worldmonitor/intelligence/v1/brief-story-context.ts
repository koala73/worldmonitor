/**
 * Trimmed analyst-context variant for brief whyMatters enrichment.
 *
 * `assembleAnalystContext` in chat-analyst-context.ts does 20+ parallel
 * Redis GETs + GDELT (2.5s) + digest-search — overkill for a single-
 * sentence editorial summary. This variant:
 *   - Drops GDELT and digest-keyword-search entirely.
 *   - Drops energy spine (productSupply/gasFlows/oilStocksCover/electricityMix).
 *   - Drops prediction markets, market implications, SPR, refinery utilization.
 *   - Keeps the 5 bundles the prompt actually uses:
 *       worldBrief, riskScores, forecasts, marketData, macroSignals.
 *   - Has no per-country section. It used to read
 *     intelligence:country-brief:v1:<iso2>, which nothing writes, so the
 *     section was always empty (#12026). The story country's CII row was
 *     tried as a replacement and dropped: in a 6-sample A/B on real stories
 *     the model quoted its numbers in 32 of 47 outputs, against 2 of 44
 *     without it.
 *
 * Reuses the builders already exported from chat-analyst-context.ts to
 * avoid output-format drift between the analyst chat and this flow.
 * `getCachedJson(key, true)` is the same cache-layer Redis adapter.
 */

import { getCachedJson } from '../../../_shared/redis';
import { CII_RISK_SCORE_CACHE_KEYS } from '../../../_shared/cache-keys';

import {
  buildWorldBrief,
  buildRiskScores,
  buildForecasts,
  buildMarketData,
  buildMacroSignals,
} from './chat-analyst-context';

export interface BriefStoryContext {
  worldBrief: string;
  riskScores: string;
  forecasts: string;
  marketData: string;
  macroSignals: string;
  degraded: boolean;
}

/**
 * Parallel-fetch the 5 context bundles the brief whyMatters prompt
 * needs. All failures are swallowed by Promise.allSettled — the
 * function never throws. `degraded` is flipped when more than 2
 * core bundles failed, so the prompt builder can degrade output
 * accordingly.
 */
export async function assembleBriefStoryContext(): Promise<BriefStoryContext> {
  const [
    insightsResult,
    riskResult,
    forecastsResult,
    stocksResult,
    commoditiesResult,
    macroResult,
  ] = await Promise.allSettled([
    getCachedJson('news:insights:v1', true),
    getCachedJson(CII_RISK_SCORE_CACHE_KEYS.stale, true),
    getCachedJson('forecast:predictions:v2', true),
    getCachedJson('market:stocks-bootstrap:v1', true),
    getCachedJson('market:commodities-bootstrap:v1', true),
    getCachedJson('economic:macro-signals:v1', true),
  ]);

  const get = (r: PromiseSettledResult<unknown>): unknown =>
    r.status === 'fulfilled' ? r.value : null;

  const coreResults = [
    insightsResult,
    riskResult,
    forecastsResult,
    stocksResult,
    commoditiesResult,
    macroResult,
  ];
  const failCount = coreResults.filter(
    (r) => r.status === 'rejected' || r.value === null || r.value === undefined,
  ).length;

  return {
    worldBrief: buildWorldBrief(get(insightsResult)),
    // The why-matters prompt clips this section at 250 characters, so keep
    // the bare rows: with the 24h movement it would hold five countries.
    riskScores: buildRiskScores(get(riskResult), [], { detail: false }),
    forecasts: buildForecasts(get(forecastsResult)),
    marketData: buildMarketData(get(stocksResult), get(commoditiesResult)),
    macroSignals: buildMacroSignals(get(macroResult)),
    degraded: failCount > 2,
  };
}
