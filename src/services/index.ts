// market: not re-exported (#4571) — eager service client; kept tree-shakeable out of main.js
export * from './prediction';
export * from './earthquakes';
export * from './clustering';
// related-assets: not re-exported — lazy-loaded via country-intel & NewsPanel
export * from './velocity';
export * from './storage';
export * from './correlation';
export * from './weather';
// canada-roads / canada-alerts: not re-exported — lazy-loaded in data-loader
// economic is NOT re-exported here (#4571): it runs a module-load side effect
// (new EconomicServiceClient() + circuit breakers), so an `export *` re-export
// keeps it un-tree-shakeable in eager main.js. Its consumers import it directly
// (`@/services/economic`) or dynamically (data-loader), so it tree-shakes out.
// infrastructure / maritime / conflict / wildfires / unrest: not re-exported —
// dynamically imported in orbital/GlobeMap; direct callers import from their module.
// cyber: not re-exported (#4649) — eager service client; kept tree-shakeable out of main.js
// cable-activity: not re-exported (#4649) — eager service client; kept tree-shakeable out of main.js
export * from './cable-health';
// displacement: not re-exported — lazy-loaded in data-loader (#11736)
// research: not re-exported (#4649) — eager service client; kept tree-shakeable out of main.js
export * from './climate';
// aviation: not re-exported (#4571) — eager service client; kept tree-shakeable out of main.js
// military-flights / usni-fleet: not re-exported — lazy-loaded via military-flights-lazy & data-loader
export * from './pizzint';
export * from './eonet';
export { analysisWorker } from './analysis-worker';
export { activityTracker } from './activity-tracker';
export * from './geo-convergence';
export * from './country-instability';
// infrastructure-cascade: not re-exported — lazy-loaded in country-intel (#11736)
export * from './data-freshness';
export * from './usa-spending';
// summarization: not re-exported — imported directly by NewsPanel
export * from './cached-theater-posture';
// trade: not re-exported (#4571) — eager service client; kept tree-shakeable out of main.js
// supply-chain: not re-exported (#4571 review) — eager service client; kept tree-shakeable out of main.js
export * from './radiation';
export * from './breaking-news-alerts';
export * from './sanctions-pressure';
export * from './thermal-escalation';
// stock-analysis-history / stock-backtest / imagery: not re-exported — imported directly by consumers
