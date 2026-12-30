/**
 * Premium RPC paths that require either an API key or a Pro session.
 *
 * Single source of truth consumed by both the server gateway (auth enforcement)
 * and the web client runtime (token injection).
 */
export const PREMIUM_RPC_PATHS = new Set<string>([
  '/api/market/v1/analyze-stock',
  '/api/market/v1/get-stock-analysis-history',
  '/api/market/v1/get-insider-transactions',
  '/api/market/v1/backtest-stock',
  '/api/market/v1/list-stored-stock-backtests',
  // Physical-vs-paper metals: the SGE/COMEX premium series (#6436) and the
  // divergence index computed over its history (#6448). The market client
  // wraps proFreshRpcFetch rather than premiumFetch, so these two entries are
  // load-bearing twice over — proFreshRpcFetch delegates premium paths to
  // premiumFetch for the Bearer, and the wm-session interceptor needs the
  // membership to read their 401s as Pro denials rather than a dead cookie.
  '/api/market/v1/get-physical-premiums',
  '/api/market/v1/get-physical-divergence-index',
  // /api/intelligence/v1/classify-event: LLM-backed classifier. Keep in the
  // premium path set so browser Pro callers attach the Clerk Bearer and
  // anonymous wms_ sessions cannot mint cache-miss LLM spend.
  '/api/intelligence/v1/classify-event',
  '/api/intelligence/v1/deduct-situation',
  // Browser calls must attach Clerk auth and bypass wm-session recovery:
  // anonymous 401s here are expected Pro denials, not dead session cookies.
  '/api/intelligence/v1/get-country-intel-brief',
  // Country coverage (#7526) is an agent surface, not a panel dependency — the
  // browser builds its own timeline client-side and never calls this. Each call
  // costs two live outbound feed fetches plus five upstream reads, so it is
  // gated like get-country-intel-brief rather than like the cheap Redis read
  // get-country-risk. This is what makes the Pro decision real on the REST
  // path; the MCP `subscription` class only covers MCP callers.
  //
  // Keep every comment in this block free of single quotes. readPremiumRpcPaths
  // (scripts/lib/openapi-codegen.mjs) recovers these paths with a bare
  // quoted-string regex over the whole block, so one apostrophe in a comment
  // pairs with the next opening quote and silently eats a path out of the
  // published security contract.
  '/api/intelligence/v1/get-country-coverage',
  // Orbital Watch: the in-app point lookup is free and runs in the browser;
  // the per-point API and the per-country satellite evidence API are Pro.
  '/api/orbital/v1/get-point-passes',
  '/api/orbital/v1/get-country-imagery-evidence',
  '/api/intelligence/v1/list-market-implications',
  '/api/intelligence/v1/list-wsb-tickers',
  '/api/intelligence/v1/get-regional-snapshot',
  '/api/intelligence/v1/get-regime-history',
  '/api/intelligence/v1/get-regional-brief',
  // Historical intelligence memory (#5694). Read-only over the Convex history
  // store; the two semantic routes also spend one embeddings call per cache
  // miss, which is why they carry fail-closed rate policies as well.
  '/api/intelligence/v1/search-intel-history',
  '/api/intelligence/v1/get-intel-timeline',
  '/api/intelligence/v1/get-similar-events',
  // The energy shock scenario is the model Pro get-country-cost-shock reports
  // from; left free, it handed out the same deficit and cover figures.
  '/api/intelligence/v1/compute-energy-shock',
  '/api/resilience/v1/get-resilience-score',
  '/api/resilience/v1/get-resilience-indicators',
  '/api/resilience/v1/get-resilience-ranking',
  '/api/resilience/v1/get-food-stocks',
  '/api/resilience/v1/get-demographics-capability',
  // The five-factor scorecard went free (#9742); it is no longer in this set.
  '/api/supply-chain/v1/get-country-chokepoint-index',
  '/api/supply-chain/v1/get-bypass-options',
  '/api/supply-chain/v1/get-country-cost-shock',
  '/api/supply-chain/v1/get-route-explorer-lane',
  '/api/supply-chain/v1/get-route-impact',
  '/api/supply-chain/v1/get-country-products',
  '/api/supply-chain/v1/get-multi-sector-cost-shock',
  '/api/supply-chain/v1/get-sector-dependency',
  // Mineral production & processing concentration (#6439) and the commodity
  // supply-vulnerability scoring built over it (#6449). The supply-chain
  // client already wraps premiumFetch, so these entries switch Bearer
  // injection on for methods that previously fell through anonymous.
  '/api/supply-chain/v1/get-mineral-production',
  '/api/supply-chain/v1/get-country-vulnerabilities',
  '/api/supply-chain/v1/get-chokepoint-dependencies',
  '/api/supply-chain/v1/list-vulnerability-rankings',
  // Global procurement is a Pro product surface. Keep this in the shared
  // registry so premiumFetch attaches the Clerk bearer and the gateway enforces
  // the same route as the entitlement map.
  '/api/economic/v1/list-global-tenders',
  // Outlet-perspective grouping is a Pro MCP tool; the REST route matches it.
  '/api/news/v1/list-media-perspective',
  '/api/news/v1/list-news-pool',
  // Cmd+K headline search over 7 days. The 24-hour sibling
  // /api/news/v1/search-headlines stays off this list: free and signed-out
  // dashboards search that window.
  '/api/news/v1/search-headline-archive',
  // Alerts delivered to the signed-in account, read by the dashboard search.
  // Account-private: the handler reads only the key of the user the gateway
  // authenticated. Listed here so premiumFetch attaches the Clerk bearer.
  '/api/news/v1/list-sent-alerts',
  '/api/trade/v1/list-comtrade-flows',
  // DOSM monthly trade by SITC section: Pro in the app, API key for REST, and
  // the country-view MCP tool's monthlyTrade section.
  '/api/trade/v1/get-monthly-sitc-trade',
  '/api/trade/v1/get-tariff-trends',
  '/api/trade/v1/get-bilateral-tariff',
  '/api/trade/v1/get-us-import-duty',
  '/api/scenario/v1/run-scenario',
  '/api/scenario/v1/get-scenario-status',
  // #3734: PRO-gated mutation that enqueues a simulation task. Companion
  // /get-simulation-outcome remains public (existing convention).
  '/api/forecast/v1/trigger-simulation',
  '/api/v2/shipping/route-intelligence',
  '/api/v2/shipping/webhooks',
  // /api/mcp-proxy: Pro-gated outbound MCP proxy (PR #3768, issue #3723).
  // Path-gated here so premiumFetch attaches the Clerk Bearer for normal
  // web Pro users; the server gate in api/mcp-proxy.ts uses isCallerPremium
  // which validates enterprise key, wm_ user key, or Bearer JWT.
  '/api/mcp-proxy',
  // /api/chat-analyst: Pro-gated streaming SSE endpoint for WM Analyst panel.
  // ChatAnalystPanel.send() calls premiumFetch('/api/chat-analyst', ...) and
  // the server uses isCallerPremium; without this entry premiumFetch never
  // attaches the Clerk Bearer for browser Pro users → every send returned
  // 403 "Pro subscription required" despite a valid subscription. Symptom
  // stayed hidden until PR #3797 fixed the unlock-wipe so users could
  // actually type and click Send.
  '/api/chat-analyst',
  // Single-aircraft Wingbits enrichment is a caller-controlled paid-provider
  // lookup. Keep the batch sibling outside this registry because the map uses
  // that route as its existing anonymous, rate-limited enrichment path; it
  // only spends the credential on aircraft in the published flight snapshot.
  '/api/military/v1/get-aircraft-details',
  // Arms-supplier dependency + World Bank military capacity (#6438). This one
  // also left PUBLIC_SHARED_RPC_PATHS: it had an anonymous `public=1` CDN
  // shape, which is a bypass of any tier gate, not a cache tier. Losing that
  // shared shape costs the CDN shield — the trade accepted when the data
  // became Pro.
  '/api/military/v1/get-defense-industrial-base',
  // The three AviationStack-METERED routes. Each cache miss buys a paid
  // upstream call and get-carrier-ops buys one PER AIRPORT, so anonymous access
  // was a standing invitation: one scripted client took ~1,000 calls/day, ~43%
  // of spend, in August 2026. Registered here for the same reason /api/chat-
  // analyst is — without the entry premiumFetch never attaches the Clerk Bearer
  // and browser Pro users get 403 on a subscription they are paying for.
  // The seeder-backed aviation routes (list-airport-delays,
  // get-airport-ops-summary) stay OFF this list on purpose: they serve
  // aviation:delays:intl:v3, already bought by cron, so gating them would cost
  // the free map its airport-delay layer and save nothing.
  '/api/aviation/v1/list-airport-flights',
  '/api/aviation/v1/get-carrier-ops',
  '/api/aviation/v1/get-flight-status',
  // TravelPayouts, billed per search — a different provider from the three
  // above but the same exposure, and the same scraper was spending on it.
  '/api/aviation/v1/search-flight-prices',
  // Living investigations account-private War Room actions and user state.
  // Gated so browser Pro callers attach the Clerk bearer and anonymous callers fail closed.
  '/api/investigations/v1/subscribe-investigation-tripwire',
  '/api/investigations/v1/vote-investigation',
  '/api/investigations/v1/pin-investigation',
  '/api/investigations/v1/get-investigation-user-state',
  // Unified public safety incidents API (#12538): gated for Pro and API key callers.
  '/api/incidents/v1/list-incidents',
  '/api/incidents/v1/list-incident-changes',
  '/api/incidents/v1/get-incident-coverage',
]);
