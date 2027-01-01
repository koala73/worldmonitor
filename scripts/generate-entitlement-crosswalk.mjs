#!/usr/bin/env node
/**
 * generate-entitlement-crosswalk — every enforced free-vs-paid rule in this repo,
 * mapped to a user-facing capability or an explicit exclusion reason.
 *
 * WHY THIS EXISTS. A hand-curated list of "what Pro includes" cannot be validated:
 * you cannot tell a missing capability from a deliberate omission. This walks the
 * entitlement sources mechanically, then requires EVERY raw rule to resolve to
 * either a capability id or a documented exclusion. The checksum is
 * `unmappedGates: 0`. When a new gate lands and nobody classifies it, --check fails.
 *
 *   node scripts/generate-entitlement-crosswalk.mjs          # write the JSON
 *   node scripts/generate-entitlement-crosswalk.mjs --check  # exit 1 if unmapped > 0
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { dirname } from 'node:path';
import { argv } from 'node:process';
import { fileURLToPath } from 'node:url';

const OUT = 'docs/generated/entitlement-crosswalk.json';
const missingSources = [];
const R = (p) => { try { return readFileSync(p, 'utf8'); } catch { missingSources.push(p); return ''; } };

// ---------------------------------------------------------------- raw rules
const rules = [];

const add = (source, id, detail) => rules.push({ rule: `${source}:${id}`, source, detail });

// 1. productCatalog — every (plan × gating field) pair
{
  const s = R('convex/config/productCatalog.ts');
  const FIELDS = ['tier','maxDashboards','apiRateLimit','prioritySupport','mcpAccess','dataExport','apiAccess','embedAccess','tabFocus','desktopKeyAccess','maxDesktopKeys','desktopKeyRequestsPerDay','desktopKeyBurstPerMinute','apiRequestsPerDay','apiBurstRequestsPerMinute','mcpCallsPerDay','mcpBurstRequestsPerMinute','apiDailyAllowance','exportFormats','historyDays','travelRiskAssessment'];
  for (const m of s.matchAll(/const (FREE|PRO|PRO_BUSINESS|API_STARTER|API_BUSINESS|ENTERPRISE)_FEATURES[^=]*=\s*\{([\s\S]*?)\n\};/g)) {
    const [, plan, body] = m;
    for (const f of FIELDS) {
      const arr = body.match(new RegExp(`\\b${f}:\\s*(\\[[^\\]]*\\])`));
      const mm  = arr || body.match(new RegExp(`\\b${f}:\\s*([^,\\n]+)`));
      if (mm) add('catalog', `${plan}.${f}`, mm[1].trim());
    }
  }
}
// 2. premium RPC paths
for (const m of R('src/shared/premium-paths.ts').matchAll(/^\s*'(\/api\/[^']+)',/gm)) add('premiumPath', m[1], 'bearer gate');
// 3. tier-gated endpoints
for (const m of R('server/_shared/entitlement-check.ts').matchAll(/'(\/api\/[^']+)':\s*(\d)/g)) add('tierGated', m[1], `tier>=${m[2]}`);
// 4. pro-fresh paths
for (const m of R('src/shared/pro-fresh-rpc.ts').matchAll(/^\s*'(\/api\/[^']+)',/gm)) add('proFresh', m[1], 'live-browser 30s vs 300s');
// 5. panel premium flags, per variant
{
  const s = R('src/config/panels.ts').split('\n');
  let variant = null;
  for (const ln of s) {
    const v = ln.match(/^const ([A-Z]+)_PANELS: Record<string, PanelConfig>/); if (v) { variant = v[1].toLowerCase(); continue; }
    if (/^\};/.test(ln)) { variant = null; continue; }
    if (!variant) continue;
    const p = ln.match(/^\s*'?([a-zA-Z0-9_-]+)'?:\s*\{\s*name:\s*'([^']+)'/);
    if (!p) continue;
    if (!/premium:/.test(ln)) continue;
    const kind = /premium: 'locked'/.test(ln) ? 'locked' : 'enhanced';
    const desktopOnly = /_desktop &&/.test(ln);
    const enabled = /enabled: true/.test(ln);
    add('panel', `${variant}.${p[1]}`, `${kind}${desktopOnly ? ' (desktop only)' : ''}${enabled ? '' : ' [ships disabled]'} — ${p[2]}`);
  }
}
// 6. map layer premium flags
for (const m of R('src/config/map-layer-definitions.ts').matchAll(/^\s*([a-zA-Z0-9_]+):\s*def\('([^']+)'[^\n]*?,\s*(?:_desktop \? )?'(locked|enhanced)'/gm))
  add('layer', m[2], m[3]);
// 7. FREE_* caps
for (const f of ['src/config/panels.ts','convex/constants.ts','src/services/gates/export-resolver.ts','src/services/followed-countries.ts','api/mcp/upgrade-constants.ts'])
  for (const m of R(f).matchAll(/^export const (FREE_[A-Z_]+)\s*=\s*([^;]+);/gm)) add('cap', m[1], `${m[2].trim()} (${f})`);


// ------------------------------------------------------- code-site gates
const PAT = "features\\.tier\\s*[<>=]|tier\\s*[<>]=?\\s*1|!hasPremiumAccess\\(\\)|features\\.apiAccess|features\\.mcpAccess|features\\.dataExport|features\\.travelRiskAssessment|hasTravelRiskAssessment\\(|requiresPremium|isCallerPremium\\(|has(Account)?EmbedAccess\\(|hasTabFocus\\(|hasDesktopKeyAccess\\(|admitsDesktopKeyPrincipal\\(|resolvePremiumCallerIdentity\\(|!isProUser\\(\\)";
const out = execSync(`grep -rnE "${PAT}" --include="*.ts" --include="*.js" src api convex server 2>/dev/null || true`, { encoding: 'utf8', maxBuffer: 1 << 26 });
const sites = [];
for (const ln of out.split('\n')) {
  if (!ln.trim()) continue;
  const m = ln.match(/^([^:]+):(\d+):(.*)$/); if (!m) continue;
  const [, file, line, text] = m;
  if (/\.test\.|\/generated\//.test(file)) continue;
  const t = text.trim();
  if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) continue;   // comments
  if (/^(import|export type|type |interface )/.test(t)) continue;                 // decls
  // Predicate kind is part of the identity. Keying on filename alone let a NEW
  // gate of a different kind inside an already-mapped file inherit that file's
  // capability silently — a real blind spot found in review.
  const pred =
      /features\.apiAccess/.test(t)  ? 'apiAccess'
    : /features\.mcpAccess/.test(t)  ? 'mcpAccess'
    : /features\.dataExport/.test(t) ? 'dataExport'
    : /features\.travelRiskAssessment|hasTravelRiskAssessment\(/.test(t) ? 'travelRiskAssessment'
    : /has(?:Account)?EmbedAccess\(/.test(t) ? 'embedAccess'
    : /hasTabFocus\(/.test(t) ? 'tabFocus'
    : /hasDesktopKeyAccess\(|admitsDesktopKeyPrincipal\(/.test(t) ? 'desktopKeyAccess'
    : /requiresPremium/.test(t)      ? 'requiresPremium'
    : /isCallerPremium\(/.test(t)    ? 'isCallerPremium'
    : /resolvePremiumCallerIdentity\(/.test(t) ? 'resolvePremiumCallerIdentity'
    : /hasPremiumAccess\(\)/.test(t)  ? 'hasPremiumAccess'
    : /isProUser\(\)/.test(t)         ? 'isProUser'
    : /features\.tier|tier\s*[<>]=?\s*1/.test(t) ? 'tier'
    : 'other';
  sites.push({ rule: `site:${file}:${line}`, source: 'site', file, line: +line, pred, detail: t.slice(0, 130) });
}

// ------------------------------------------------------------- crosswalk
// Ordered crosswalk: first match wins. Each entry -> capability id, or exclude+reason.
const MAP = [
  // ---- catalog: the tier axis itself is not a capability
  [/^catalog:\w+\.tier$/,                    { exclude: 'tier axis, not a capability' }],
  [/^catalog:\w+\.historyDays$/,             { cap: 'intel.country_history', note: 'daily archive retention window' }],
  [/^catalog:\w+\.exportFormats$/,           { cap: 'export.data', note: 'format allowlist' }],
  [/^catalog:\w+\.dataExport$/,              { cap: 'export.data' }],
  [/^catalog:\w+\.apiAccess$/,               { cap: 'api.keys' }],
  [/^catalog:\w+\.embedAccess$/,             { cap: 'embed.panels', note: 'wme_ key issuance' }],
  [/^catalog:\w+\.tabFocus$/,                { cap: 'dashboards.focus', note: 'country/date focus on tabs and shared team dashboards (#10453)' }],
  [/^catalog:\w+\.desktopKeyAccess$/,        { cap: 'desktop.keys', note: 'desktop wm_ key issuance and use' }],
  [/^catalog:\w+\.maxDesktopKeys$/,          { cap: 'desktop.keys', note: 'active desktop keys per account' }],
  [/^catalog:\w+\.desktopKeyRequestsPerDay$/,{ cap: 'desktop.keys', note: 'per-account daily ceiling' }],
  [/^catalog:\w+\.desktopKeyBurstPerMinute$/,{ cap: 'desktop.keys', note: 'per-account burst ceiling' }],
  [/^catalog:\w+\.apiRequestsPerDay$/,       { cap: 'api.rest' }],
  [/^catalog:\w+\.apiRateLimit$/,            { cap: 'api.rest', note: 'rate ceiling' }],
  [/^catalog:\w+\.apiBurstRequestsPerMinute$/,{ cap: 'api.rest', note: 'burst ceiling' }],
  [/^catalog:\w+\.mcpAccess$/,               { cap: 'mcp.access' }],
  [/^catalog:\w+\.mcpCallsPerDay$/,          { cap: 'mcp.access', note: 'daily quota' }],
  [/^catalog:\w+\.mcpBurstRequestsPerMinute$/,{ cap: 'mcp.access', note: 'burst quota' }],
  [/^catalog:\w+\.maxDashboards$/,           { cap: 'limits.dashboards' }],
  [/^catalog:\w+\.prioritySupport$/,         { cap: 'support.priority' }],
  [/^catalog:\w+\.apiDailyAllowance$/,       { cap: 'api.rest', note: 'per-account daily allowance' }],
  [/^catalog:\w+\.travelRiskAssessment$/,    { cap: 'intel.travel_risk' }],

  // ---- caps
  [/^cap:FREE_MAX_PANELS$/,                  { cap: 'limits.panels' }],
  [/^cap:FREE_MAX_SOURCES$/,                 { cap: 'limits.sources' }],
  [/^cap:FREE_TAB_CAP$/,                     { cap: 'limits.dashboards', note: 'anonymous fallback mirroring FREE_FEATURES.maxDashboards (export-resolver.ts:179)' }],
  [/^cap:FREE_TIER_FOLLOW_LIMIT$/,           { cap: 'limits.followed_countries' }],
  [/^cap:FREE_ACCOUNT_CALLS_PER_DAY$/,       { cap: 'mcp.access', note: 'free promo allowance' }],
  [/^cap:FREE_ACCOUNT_REQUESTS_PER_DAY$/,    { cap: 'mcp.access', note: 'free promo windows' }],
  [/^cap:FREE_ACCOUNT_IDLE_GAP_MS$/,         { exclude: 'window mechanics, not a capability' }],
  [/^cap:FREE_CAP_PROTECTED_SOURCES$/,       { cap: 'limits.sources', note: 'exempt list' }],
  [/^cap:FREE_EMAIL_DOMAINS$/,               { exclude: 'seat-domain validation, not an entitlement' }],

  // ---- freshness
  [/^proFresh:/,                             { cap: 'freshness.market_quotes' }],

  // ---- API surfaces by domain
  [/:(\/api\/market\/v1\/analyze-stock|\/api\/market\/v1\/get-stock-analysis-history|\/api\/market\/v1\/get-insider-transactions)$/, { cap: 'markets.stock_analysis' }],
  [/:(\/api\/market\/v1\/backtest-stock|\/api\/market\/v1\/list-stored-stock-backtests)$/, { cap: 'markets.backtest' }],
  [/:\/api\/intelligence\/v1\/list-market-implications$/, { cap: 'markets.implications' }],
  // WSB scanner RPC (#8043): same premium surface as panel wsb-ticker-scanner.
  [/:\/api\/intelligence\/v1\/list-wsb-tickers$/, { cap: 'markets.wsb' }],
  [/:\/api\/intelligence\/v1\/classify-event$/,           { cap: 'news.classification' }],
  [/:\/api\/news\/v1\/list-media-perspective$/,          { cap: 'news.media_perspective' }],
  [/:\/api\/news\/v1\/list-news-pool$/,                   { cap: 'news.pool' }],
  [/:\/api\/news\/v1\/search-headline-archive$/,          { cap: 'news.headline_archive' }],
  // Delivered-alert history behind the dashboard search: part of notifications, no label of its own.
  [/:\/api\/news\/v1\/list-sent-alerts$/,                 { cap: 'notifications.channels' }],
  [/:\/api\/intelligence\/v1\/deduct-situation$/,         { cap: 'intel.deduction' }],
  [/:\/api\/intelligence\/v1\/(search-intel-history|get-intel-timeline|get-similar-events)$/, { cap: 'intel.memory' }],
  [/:\/api\/incidents\/v1\/(list-incidents|list-incident-changes|get-incident-coverage)$/, { cap: 'intel.memory' }],
  // get-country-coverage (#7526) is the agent-facing sibling of the country
  // brief: same country-intelligence depth, same Pro tier, no UI of its own.
  // Grouped here rather than given a new user-facing capability label, which
  // would advertise a paid feature that no panel surfaces.
  [/:\/api\/intelligence\/v1\/(get-country-intel-brief|get-regime-history|get-country-coverage)$/, { cap: 'intel.country_brief' }],
  [/:\/api\/intelligence\/v1\/(get-regional-snapshot|get-regional-brief)$/,   { cap: 'intel.regional' }],
  [/:\/api\/resilience\/v1\//,                            { cap: 'resilience.scores' }],
  // Five-factor scorecard (/api/scorecard/v1/) went free (#9742) — no gate
  // rule is produced for it any more, so it carries no capability here.
  [/:\/api\/supply-chain\/v1\/(get-country-chokepoint-index|get-bypass-options)$/, { cap: 'supplychain.chokepoints' }],
  [/:\/api\/supply-chain\/v1\/(get-route-explorer-lane|get-route-impact)$/,        { cap: 'supplychain.routes' }],
  [/:\/api\/supply-chain\/v1\/(get-country-cost-shock|get-multi-sector-cost-shock|get-sector-dependency|get-country-products)$/, { cap: 'supplychain.costshock' }],
  // The energy shock scenario is the model get-country-cost-shock reports from.
  [/:\/api\/intelligence\/v1\/compute-energy-shock$/,                              { cap: 'supplychain.costshock' }],
  // Gated in the #6436-#6449 pass. Four distinct capabilities rather than
  // folding them into their domain neighbours: each is its own seeded dataset
  // with its own methodology page, and collapsing them would hide four newly
  // paid capabilities inside an unchanged rule count.
  [/:\/api\/supply-chain\/v1\/get-mineral-production$/,                            { cap: 'supplychain.minerals' }],
  [/:\/api\/supply-chain\/v1\/(get-country-vulnerabilities|get-chokepoint-dependencies|list-vulnerability-rankings)$/, { cap: 'supplychain.vulnerability' }],
  [/:\/api\/market\/v1\/(get-physical-premiums|get-physical-divergence-index)$/,   { cap: 'markets.physical_metals' }],
  // Orbital Watch REST: the point lookup is free in the app; the per-point
  // API and per-country watched-site evidence are the paid satellite capability.
  [/:\/api\/orbital\/v1\/(get-point-passes|get-country-imagery-evidence)$/, { cap: 'orbital.imagery' }],
  [/:\/api\/military\/v1\/get-defense-industrial-base$/,                           { cap: 'military.industrial_base' }],
  [/:\/api\/trade\/v1\//,                                 { cap: 'trade.flows' }],
  [/:\/api\/economic\/v1\/get-national-debt$/,            { cap: 'economic.debt' }],
  [/:\/api\/economic\/v1\/list-global-tenders$/,          { cap: 'procurement.tenders' }],
  [/:\/api\/sanctions\/v1\//,                             { cap: 'sanctions.pressure' }],
  [/:\/api\/scenario\/v1\//,                              { cap: 'scenario.engine' }],
  [/:\/api\/forecast\/v1\/trigger-simulation$/,           { cap: 'scenario.engine', note: 'simulation trigger' }],
  [/:\/api\/aviation\/v1\//,                              { cap: 'aviation.data' }],
  [/:\/api\/military\/v1\/get-aircraft-details$/,         { cap: 'military.aircraft' }],
  [/:\/api\/v2\/shipping\//,                              { cap: 'shipping.routes' }],
  [/:\/api\/mcp-proxy$/,                                  { cap: 'mcp.access', note: 'outbound proxy' }],
  [/:\/api\/chat-analyst$/,                               { cap: 'analyst.chat' }],
  [/:\/api\/investigations\/v1\/(subscribe-investigation-tripwire|vote-investigation|pin-investigation|get-investigation-user-state)$/, { cap: 'investigations.actions' }],

  // ---- layers
  // Effective enforcement only. isLayerEntitled(): 'locked' blocks free users;
  // 'enhanced' is a PRO BADGE ONLY and free users may still toggle the layer.
  [/^layer:resilienceScore$/,                { cap: 'layers.resilience' }],
  [/^layer:ciiChoropleth$/,                  { exclude: "premium:'enhanced' — badge only; isLayerEntitled() returns true for free users" }],
  [/^layer:(iranAttacks|gpsJamming)$/,       { exclude: "desktop-only 'locked'; on web the flag is never set and isPanelEntitled/isLayerEntitled grant access — not an effective paid gate" }],

  // ---- panels (per-panel capability; disabled ones excluded)
  [/^panel:\w+\.(regional-intelligence|deduction)$/, { exclude: 'ships enabled:false — gate guards nothing' }],
  // isPanelEntitled(): a 'locked' panel outside apiKeyPanels returns isDesktopRuntime(),
  // so desktop-only markers grant access on desktop and are absent on web. Not a paid gate.
  [/^panel:\w+\.(forecast|oref-sirens|ukraine-sirens|x-intel)$/, { exclude: "desktop-only 'locked' — isPanelEntitled returns isDesktopRuntime(); free users are entitled on both surfaces" }],
  [/^panel:\w+\.(cii|strategic-risk|gdelt-intel|supply-chain)$/, { exclude: "desktop-only 'enhanced' — badge only, never blocks a free user" }],
  [/^panel:\w+\.stock-analysis$/,             { cap: 'markets.stock_analysis' }],
  [/^panel:\w+\.stock-backtest$/,             { cap: 'markets.backtest' }],
  [/^panel:\w+\.daily-market-brief$/,         { cap: 'markets.brief' }],
  [/^panel:\w+\.wsb-ticker-scanner$/,         { cap: 'markets.wsb' }],
  [/^panel:\w+\.market-implications$/,        { cap: 'markets.implications' }],
  [/^panel:\w+\.trade-policy$/,               { cap: 'trade.flows' }],
  [/^panel:\w+\.global-procurement$/,         { cap: 'procurement.tenders' }],
  [/^panel:\w+\.chat-analyst$/,               { cap: 'analyst.chat' }],
  [/^panel:\w+\.latest-brief$/,               { cap: 'digest.scheduled', note: 'latest brief panel' }],
  [/^panel:\w+\.forecast$/,                   { cap: 'scenario.engine', note: 'AI forecasts panel' }],
  [/^panel:\w+\.(cii|strategic-risk)$/,       { cap: 'risk.scores' }],
  [/^panel:\w+\.gdelt-intel$/,                { cap: 'intel.live' }],
  [/^panel:\w+\.supply-chain$/,               { cap: 'supplychain.chokepoints', note: 'panel' }],
  [/^panel:\w+\.(oref-sirens|ukraine-sirens)$/, { cap: 'alerts.sirens' }],
  [/^panel:\w+\.telegram-intel$/,             { cap: 'intel.telegram' }],
  [/^panel:\w+\.x-intel$/,                   { cap: 'intel.x_accounts' }],
];

const SITE_MAP = [
  [/^server\/_shared\/country-history-access\.ts$/, { cap: 'intel.country_history', note: 'verified 7/90/365-day retention ceiling', preds: ['tier'] }],
  [/^src\/components\/TelegramIntelPanel\.ts$/, { cap: 'intel.telegram', note: 'desktop access lifecycle; free web feed remains available', preds: ['hasPremiumAccess'] }],
  // --- capabilities the hand-built ledger never found ---
  [/convex\/companyMonitoring\//,             { cap: 'monitoring.company', note: 'requires planKey!==free && tier>0' , preds: ['tier'] }],
  [/_shared\/direct-llm-quota\.ts/,           { cap: 'llm.direct_quota', note: 'entitlement-derived daily LLM ceiling' , preds: ['tier'] }],
  [/_shared\/embed-entitlement\.ts/,          { cap: 'embed.panels', note: 'entitlement answer for paid-only panels — moved off apiAccess onto embedAccess, so any paid tier carrying the catalog flag may embed' , preds: ['embedAccess'] }],
  [/_shared\/embed-session\.ts/,              { cap: 'embed.panels', note: 'wme_ key -> wmg_ grant exchange — the enforcement point for a keyed embed, since the map frame then polls with the grant instead of the key' , preds: ['embedAccess'] }],
  // Listed BEFORE the broad gateway.ts exclusion below, which covers every
  // other predicate in that file. This one is a real paywall rule: a wme_ key
  // authenticates the two paid embed panels' own RPC paths, and nothing else.
  [/server\/gateway\.ts/,                     { cap: 'embed.panels', note: 'wme_ key accepted on the RPC paths a paid embed panel declares (EMBED_KEY_RPC_PATHS) — the data read behind the entitlement answer' , preds: ['embedAccess'] }],
  // --- false positive: data LOD tier, not an entitlement tier ---
  [/list-military-bases\.ts/,                 { exclude: 'meta.tier is a base-importance LOD tier for zoom filtering, NOT an entitlement tier' , preds: ['tier'] }],
  // --- server route enforcement points of already-mapped API paths ---
  [/server\/worldmonitor\/supply-chain\/v1\/(get-country-chokepoint-index|get-bypass-options)/, { cap: 'supplychain.chokepoints', note: 'enforcement point' , preds: ['isCallerPremium'] }],
  [/server\/worldmonitor\/supply-chain\/v1\/(get-route-explorer-lane|get-route-impact)/,        { cap: 'supplychain.routes', note: 'enforcement point' , preds: ['isCallerPremium'] }],
  [/server\/worldmonitor\/supply-chain\/v1\//,{ cap: 'supplychain.costshock', note: 'enforcement point' , preds: ['isCallerPremium'] }],
  [/server\/worldmonitor\/trade\/v1\//,      { cap: 'trade.flows', note: 'enforcement point' , preds: ['isCallerPremium'] }],
  [/server\/worldmonitor\/economic\/v1\/get-national-debt/, { cap: 'economic.debt', note: 'enforcement point' , preds: ['isCallerPremium'] }],
  [/api\/me\/entitlement\.ts/,               { exclude: 'entitlement read endpoint — reports state, gates nothing' , preds: ['isCallerPremium','tier'] }],
  [/convex\/notificationChannels\.ts/,        { cap: 'notifications.channels' , preds: ['tier'] }],
  [/convex\/alertRules\.ts/,                  { cap: 'alerts.rules' , preds: ['tier'] }],
  [/convex\/investigations\.ts/,              { cap: 'investigations.actions', note: 'requires tier>=1 for tripwire subscription, voting, and Discovery Drop target resolution', preds: ['tier'] }],
  [/convex\/userPreferences\.ts/,             { cap: 'investigations.actions', note: 'requires tier>=1 for pinned investigation preferences', preds: ['tier'] }],
  [/api\/notification-channels\.ts/,          { cap: 'notifications.channels' , preds: ['tier'] }],
  [/api\/widget-agent\.ts/,                   { cap: 'widgets.custom' , preds: ['tier'] }],
  [/summarize-article\.ts/,                   { cap: 'news.summarization' , preds: ['requiresPremium','resolvePremiumCallerIdentity'] }],
  [/gates\/playback/,                         { cap: 'playback.historical' }], // NOTE: matches no current gate
  // --- desktop keys (plan 2026-10-25-001): issuance in Convex, admission at the edge ---
  [/convex\/apiKeys\.ts/,                     { cap: 'desktop.keys', note: 'desktop wm_ key issuance — tier>=1 + desktopKeyAccess on the merged features, capped by maxDesktopKeys' , preds: ['desktopKeyAccess'] }],
  [/server\/_shared\/desktop-key-principal\.ts/, { cap: 'desktop.keys', note: 'scope of a validated wm_ principal: api (owner has apiAccess) vs desktop (desktopKeyAccess or apiAccess, oldest keys up to maxDesktopKeys) — read by the gateway and premium-check; the tier/apiAccess reads in needsDesktopKeyShape only decide whether a pre-deploy cache entry must be refetched for that verdict' , preds: ['apiAccess','desktopKeyAccess','tier'] }],
  [/api\/_user-api-key\.js/,                  { cap: 'desktop.keys', note: 'bootstrap admission of a desktop principal through the shared predicate' , preds: ['desktopKeyAccess'] }],
  [/api\/mcp\/auth\.ts/,                    { cap: 'desktop.keys', note: 'MCP via wm_ key refuses an owner on a desktop-key plan without current apiAccess (KTD5 downgrade case); free owners keep the #6716 allowance' , preds: ['apiAccess'] }],
  [/UnifiedSettings/,                         { cap: 'desktop.keys', note: 'settings chooses the desktop-key box for owners the predicate admits' , preds: ['desktopKeyAccess'] }],
  [/^src\/services\/checkout-access\.ts$/, { exclude: 'Checkout banners observe API access to confirm activation. They grant no access.', preds: ['apiAccess'] }],
  [/convex\/apiKeys\.ts/,                     { cap: 'api.keys' , preds: ['apiAccess'] }],
  [/convex\/embedKeys\.ts/,                   { cap: 'embed.panels', note: 'wme_ key issuance — tier>=1 + embedAccess, deliberately not apiAccess' , preds: ['embedAccess'] }],
  [/src\/services\/entitlements\.ts/,        { cap: 'embed.panels', note: 'browser account-level embed access predicate' , preds: ['embedAccess'] }],
  [/src\/services\/entitlements\.ts/,        { cap: 'intel.travel_risk', note: 'browser predicate for the focus bar Draft assessment action: presentation only, the server route and the MCP tool decide the plan' , preds: ['travelRiskAssessment'] }],
  [/convex\/teamDashboards\.ts/,             { cap: 'dashboards.focus', note: 'publish refuses a focused team dashboard without tabFocus; a seat holder is judged by the team plan' , preds: ['tabFocus'] }],
  [/src\/services\/entitlements\.ts/,        { cap: 'dashboards.focus', note: 'browser predicate for focusing a personal tab — presentation only, the data is already in the plan' , preds: ['tabFocus'] }],
  [/server\/_shared\/travel-risk-export\.ts/, { cap: 'intel.travel_risk', note: 'POST /api/travel-risk-assessment: the dashboard export. The route decides the plan from the merged entitlement before any source is read; a browser session only, no API keys' , preds: ['travelRiskAssessment'] }],
  [/api\/mcp\/auth\.ts/,                    { cap: 'intel.travel_risk', note: 'MCP pre-check reads the named flag for prepare_travel_risk_assessment; dispatch refuses the tool without it, on every credential door' , preds: ['travelRiskAssessment'] }],
  [/pro-mcp-gate\.ts|api\/mcp-proxy\.ts|api\/mcp\//, { cap: 'mcp.access' , preds: ['isCallerPremium','resolvePremiumCallerIdentity','mcpAccess','tier'] }],
  [/gates\/export/,                           { cap: 'export.data' , preds: ['dataExport'] }],
  [/analysis-framework-store\.ts/,            { cap: 'analysis.frameworks' , preds: ['hasPremiumAccess'] }],
  [/correlation-engine\/engine\.ts/,          { cap: 'correlation.llm' , preds: ['hasPremiumAccess'] }],
  [/convex\/followedBeats\.ts/, { cap: 'limits.followed_beats', note: 'free 1 beat, Pro all 6 (shared/beats.ts)' , preds: ['tier'] }],
  [/followedCountries/,    { cap: 'limits.followed_countries' , preds: ['tier'] }],
  [/search-manager\.ts/,                      { cap: 'aviation.data', note: 'callsign search' }], // NOTE: matches no current gate
  [/ChatAnalystPanel|chat-analyst/,           { cap: 'analyst.chat', preds: ['resolvePremiumCallerIdentity'] }],
  [/supply-chain\/index\.ts/,   { cap: 'supplychain.routes' , preds: ['hasPremiumAccess'] }],
  [/services\/scenario\//,                    { cap: 'scenario.engine' }], // NOTE: matches no current gate
  [/sanctions-pressure/,                      { cap: 'sanctions.pressure' , preds: ['hasPremiumAccess','isCallerPremium'] }],
  [/global-tenders/,                          { cap: 'procurement.tenders' }], // NOTE: matches no current gate
  [/stock-analysis|stock-backtest|insider-transactions/, { cap: 'markets.stock_analysis' }], // NOTE: matches no current gate
  [/DailyMarketBriefPanel|daily-market-brief/,{ cap: 'markets.brief' }], // NOTE: matches no current gate
  [/MarketImplicationsPanel/,                 { cap: 'markets.implications' }], // NOTE: matches no current gate
  [/LatestBriefPanel/,                        { cap: 'digest.scheduled' }], // NOTE: matches no current gate
  [/deduct-situation/,         { cap: 'intel.deduction' , preds: ['isCallerPremium'] }],
  [/RegionalIntelligenceBoard/,               { cap: 'intel.regional' , preds: ['hasPremiumAccess'] }],
  [/country-intel/, { cap: 'intel.country_brief' , preds: ['isCallerPremium'] }],
  [/services\/economic\//,                    { cap: 'economic.debt' , preds: ['hasPremiumAccess'] }],
  [/services\/trade\//,                       { cap: 'trade.flows' }], // NOTE: matches no current gate
  [/threat-classifier|classify-gate/,         { cap: 'news.classification' }], // NOTE: matches no current gate
  [/summarization\.ts|summarize-gate/,        { cap: 'news.summarization' }], // NOTE: matches no current gate
  [/panel-layout|settings-window|event-handlers/, { cap: 'limits.panels', note: 'cap + gate CTA plumbing' , preds: ['hasPremiumAccess','isProUser'] }],
  [/widget-store/,                            { cap: 'widgets.custom' }], // NOTE: matches no current gate
  [/^api\/v2\/shipping\/webhooks\//, { exclude: 'consumer of shipping premium gate — preserves billing verification denial', preds: ['resolvePremiumCallerIdentity'] }],
  [/entitlements|entitlement-check|premium-check|pro-entitlement|billing|payments\//, { exclude: 'entitlement plumbing — resolves/propagates state, gates nothing itself' , preds: ['apiAccess','isCallerPremium','resolvePremiumCallerIdentity','tier','travelRiskAssessment'] }],
  [/server\/worldmonitor\/incidents\/v1\/filters\.ts/, { cap: 'intel.memory', preds: ['tier'] }],
  [/UnifiedSettings|data-loader|http\.ts|apiPlanLimitUsage|mcpProTokens|gateway\.ts|shipping/, { exclude: 'consumer of a gate mapped elsewhere — renders or forwards, does not define' , preds: ['apiAccess','hasPremiumAccess','isCallerPremium','isProUser','mcpAccess','tier'] }],
];


/**
 * Resolve one raw rule to a capability id or an exclusion.
 *
 * Exported so tests can assert the property that matters: a gate of a DIFFERENT
 * kind, or in a file nobody mapped, must come back unmapped rather than
 * inheriting a neighbour's capability. Keying sites on filename alone used to
 * break that (a synthetic hasPremiumAccess() gate in src/App.ts was silently
 * absorbed into limits.panels); identity is now file + predicate kind.
 */
export function classify(rule) {
  const table = rule.source === 'site' ? SITE_MAP : MAP;
  const key   = rule.source === 'site' ? rule.file : rule.rule;
  const hit = table.find(([re, v]) =>
    re.test(key) && (rule.source !== 'site' || !v.preds || v.preds.includes(rule.pred)));
  return hit ? hit[1] : null;
}

export { MAP, SITE_MAP, SITE_BASELINE };

/**
 * Compare observed (file::predicate) gate counts against the pinned baseline.
 *
 * Pure so the negative test can drive it directly. This is the guard that
 * catches a SECOND gate of the SAME kind in the SAME file — the case (file,
 * predicate) identity alone cannot see, demonstrated in review by adding an
 * unrelated hasPremiumAccess() call to a file already mapped for it.
 */
export function diffSiteCounts(actual, baseline = SITE_BASELINE) {
  const drift = [];
  for (const k of new Set([...Object.keys(baseline), ...Object.keys(actual)])) {
    const was = baseline[k] ?? 0, now = actual[k] ?? 0;
    if (was !== now) drift.push({ key: k, was, now });
  }
  return drift;
}

// Site COUNT baseline. (file, predicate) identity still cannot tell a second
// gate of the same kind in the same file from the first — review demonstrated
// that by adding an unrelated hasPremiumAccess() call to panel-layout.ts and
// watching the sweep stay green. Pinning the expected count closes it: any
// added or removed gate changes a count and must be re-baselined deliberately.
const SITE_BASELINE = {
  "api/_user-api-key.js::desktopKeyAccess": 1,
  "api/chat-analyst.ts::resolvePremiumCallerIdentity": 1,
  "api/mcp-proxy.ts::resolvePremiumCallerIdentity": 1,
  "api/mcp/auth.ts::apiAccess": 1,
  "api/mcp/auth.ts::tier": 1,
  "api/mcp/skill-extension/generated.ts::tier": 1,
  "api/me/entitlement.ts::isCallerPremium": 1,
  "api/me/entitlement.ts::tier": 1,
  "api/notification-channels.ts::tier": 2,
  "api/v2/shipping/webhooks/[subscriberId].ts::resolvePremiumCallerIdentity": 1,
  "api/v2/shipping/webhooks/[subscriberId]/[action].ts::resolvePremiumCallerIdentity": 1,
  "api/widget-agent.ts::tier": 2,
  "convex/alertRules.ts::tier": 1,
  "convex/apiKeys.ts::apiAccess": 2,
  "convex/apiKeys.ts::desktopKeyAccess": 1,
  "convex/apiPlanLimitUsage.ts::apiAccess": 1,
  "convex/apiPlanLimitUsage.ts::mcpAccess": 1,
  "convex/apiPlanLimitUsage.ts::tier": 2,
  "convex/companyMonitoring/_shared.ts::tier": 1,
  "convex/companyMonitoring/accounts.ts::tier": 1,
  "convex/embedKeys.ts::embedAccess": 1,
  "convex/followedBeats.ts::tier": 2,
  "convex/followedCountries.ts::tier": 2,
  "convex/http.ts::apiAccess": 1,
  "convex/http.ts::mcpAccess": 1,
  "convex/http.ts::tier": 3,
  "convex/investigations.ts::tier": 2,
  "convex/mcpProTokens.ts::tier": 1,
  "convex/payments/billing.ts::apiAccess": 1,
  "convex/payments/billing.ts::tier": 3,
  "convex/teamDashboards.ts::tabFocus": 2,
  "convex/userPreferences.ts::tier": 1,
  "server/_shared/country-history-access.ts::tier": 1,
  "server/_shared/desktop-key-principal.ts::apiAccess": 2,
  "server/_shared/desktop-key-principal.ts::desktopKeyAccess": 1,
  "server/_shared/desktop-key-principal.ts::tier": 1,
  "server/_shared/direct-llm-quota.ts::tier": 1,
  "server/_shared/embed-entitlement.ts::embedAccess": 2,
  "server/_shared/embed-session.ts::embedAccess": 2,
  "server/_shared/entitlement-check.ts::apiAccess": 1,
  "server/_shared/entitlement-check.ts::tier": 2,
  "server/_shared/entitlement-check.ts::travelRiskAssessment": 1,
  "server/_shared/premium-check.ts::isCallerPremium": 1,
  "server/_shared/premium-check.ts::resolvePremiumCallerIdentity": 3,
  "server/_shared/premium-check.ts::tier": 5,
  "server/_shared/pro-entitlement.ts::tier": 1,
  "server/_shared/pro-mcp-gate.ts::mcpAccess": 2,
  "server/_shared/pro-mcp-gate.ts::tier": 1,
  "server/_shared/travel-risk-export.ts::travelRiskAssessment": 1,
  "server/gateway.ts::apiAccess": 1,
  "server/gateway.ts::embedAccess": 1,
  "server/gateway.ts::tier": 5,
  "server/worldmonitor/incidents/v1/filters.ts::tier": 1,
  "server/worldmonitor/intelligence/v1/deduct-situation.ts::isCallerPremium": 1,
  "server/worldmonitor/intelligence/v1/get-country-intel-brief.ts::isCallerPremium": 1,
  "server/worldmonitor/military/v1/list-military-bases.ts::tier": 1,
  "server/worldmonitor/news/v1/summarize-article.ts::requiresPremium": 2,
  "server/worldmonitor/news/v1/summarize-article.ts::resolvePremiumCallerIdentity": 1,
  "server/worldmonitor/supply-chain/v1/get-bypass-options.ts::isCallerPremium": 1,
  "server/worldmonitor/supply-chain/v1/get-country-chokepoint-index.ts::isCallerPremium": 1,
  "server/worldmonitor/supply-chain/v1/get-country-cost-shock.ts::isCallerPremium": 1,
  "server/worldmonitor/supply-chain/v1/get-country-products.ts::isCallerPremium": 1,
  "server/worldmonitor/supply-chain/v1/get-multi-sector-cost-shock.ts::isCallerPremium": 1,
  "server/worldmonitor/supply-chain/v1/get-route-explorer-lane.ts::isCallerPremium": 1,
  "server/worldmonitor/supply-chain/v1/get-route-impact.ts::isCallerPremium": 1,
  "server/worldmonitor/supply-chain/v1/get-sector-dependency.ts::isCallerPremium": 1,
  "server/worldmonitor/trade/v1/get-bilateral-tariff.ts::isCallerPremium": 1,
  "server/worldmonitor/trade/v1/get-tariff-trends.ts::isCallerPremium": 1,
  "server/worldmonitor/trade/v1/get-us-import-duty.ts::isCallerPremium": 1,
  "server/worldmonitor/trade/v1/list-comtrade-flows.ts::isCallerPremium": 1,
  "src/app/data-loader.ts::hasPremiumAccess": 13,
  "src/app/event-handlers.ts::isProUser": 2,
  "src/app/panel-layout.ts::hasPremiumAccess": 1,
  "src/components/RegionalIntelligenceBoard.ts::hasPremiumAccess": 1,
  "src/components/TelegramIntelPanel.ts::hasPremiumAccess": 1,
  "src/components/UnifiedSettings.ts::desktopKeyAccess": 1,
  "src/components/UnifiedSettings.ts::isProUser": 1,
  "src/services/analysis-framework-store.ts::hasPremiumAccess": 1,
  "src/services/checkout-access.ts::apiAccess": 2,
  "src/services/correlation-engine/engine.ts::hasPremiumAccess": 1,
  "src/services/economic/index.ts::hasPremiumAccess": 1,
  "src/services/entitlements.ts::embedAccess": 1,
  "src/services/entitlements.ts::tabFocus": 1,
  "src/services/entitlements.ts::tier": 1,
  "src/services/entitlements.ts::travelRiskAssessment": 1,
  "src/services/gates/export-resolver.ts::dataExport": 4,
  "src/services/gates/export.ts::dataExport": 1,
  "src/services/sanctions-pressure.ts::hasPremiumAccess": 1,
  "src/services/supply-chain/index.ts::hasPremiumAccess": 8,
  "src/settings-window.ts::isProUser": 1
};

const all = [...rules, ...sites];
const caps = new Map(); const exclusions = []; const unmapped = [];
for (const r of all) {
  const v = classify(r);
  if (!v) { unmapped.push(r); continue; }
  if (v.exclude) { exclusions.push({ rule: r.rule, reason: v.exclude }); continue; }
  if (!caps.has(v.cap)) caps.set(v.cap, { id: v.cap, rules: [] });
  caps.get(v.cap).rules.push({ rule: r.rule, detail: r.detail, note: v.note });
}

const actualCounts = {};
for (const st of sites) { const k = `${st.file}::${st.pred}`; actualCounts[k] = (actualCounts[k] || 0) + 1; }
const countDrift = diffSiteCounts(actualCounts);

const payload = {
  _generated: 'scripts/generate-entitlement-crosswalk.mjs — build artifact; do not edit',
  commit: (() => { try { return execSync('git rev-parse --short HEAD', { encoding: 'utf8' }).trim(); } catch { return null; } })(),
  missingSources,
  countDrift,
  totals: { rawRules: all.length, capabilities: caps.size, exclusions: exclusions.length, unmappedGates: unmapped.length },
  capabilities: [...caps.values()].sort((a, b) => a.id.localeCompare(b.id, 'en-US')),
  exclusions,
  unmapped,
};

// Importing this module must not write files or exit — tests import `classify`.
const isCli = argv[1] && fileURLToPath(import.meta.url) === argv[1];
if (!isCli) { /* imported as a library */ }
else if (process.argv.includes('--check')) {
  const { rawRules, capabilities, exclusions: ex, unmappedGates } = payload.totals;
  console.log(`raw rules ${rawRules} · capabilities ${capabilities} · exclusions ${ex} · unmappedGates ${unmappedGates} · countDrift ${countDrift.length}`);
  if (countDrift.length) {
    console.error('\nGATE COUNT DRIFT — a gate was added or removed. Classify it, then re-baseline with --rebaseline:');
    for (const d of countDrift) console.error(`  ${d.key}: expected ${d.was}, found ${d.now}`);
    process.exit(1);
  }
  if (missingSources.length) {
    console.error(`\nMISSING SOURCES (${missingSources.length}) — this tree does not match the generator's expectations:`);
    for (const m of missingSources) console.error(`  ${m}`);
    console.error('Refusing to certify a partial sweep.');
    process.exit(2);
  }
  if (unmappedGates > 0) {
    console.error('\nUNMAPPED GATES — classify each in MAP/SITE_MAP with a capability id or an exclusion reason:');
    for (const u of unmapped) console.error(`  ${u.rule}  ${(u.detail || '').slice(0, 100)}`);
    process.exit(1);
  }
  process.exit(0);
}

else if (process.argv.includes('--rebaseline')) {
  const counts = {};
  for (const st of sites) { const k = `${st.file}::${st.pred}`; counts[k] = (counts[k] || 0) + 1; }
  const self = fileURLToPath(import.meta.url);
  const body = readFileSync(self, 'utf8');
  const literal = JSON.stringify(counts, Object.keys(counts).sort(), 2);
  writeFileSync(self, body.replace(/const SITE_BASELINE = [\s\S]*?;\n/, `const SITE_BASELINE = ${literal};\n`));
  console.log(`re-baselined ${Object.keys(counts).length} (file, predicate) groups`);
}
else {
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(payload, null, 2) + '\n');
console.log(`${OUT}  —  ${payload.totals.rawRules} rules → ${payload.totals.capabilities} capabilities, ${payload.totals.exclusions} excluded, unmappedGates ${payload.totals.unmappedGates}`);
}
