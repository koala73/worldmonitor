/**
 * Canonical product catalog — single source of truth.
 *
 * All product IDs, prices, plan features, and marketing copy live here.
 * Convex server functions import directly. Dashboard and /pro page consume
 * auto-generated files produced by scripts/generate-product-config.mjs.
 *
 * To update prices or products:
 *   1. Edit this file
 *   2. Run: npm run product:facts
 *   3. Commit generated files
 *   4. Rebuild /pro: npm run build:pro
 *   5. Deploy Convex: npx convex deploy
 *   6. Re-seed plans: npx convex run payments/seedProductPlans:seedProductPlans
 */

/**
 * Public product lifecycle metadata shared by every acquisition, pricing,
 * structured-data, and agent-discovery surface. Keep operational product IDs
 * in PRODUCT_CATALOG; only deliberately public facts belong here.
 */
export const PUBLIC_PRODUCT_METADATA = {
  name: "World Monitor",
  lifecycle: "launched",
  canonicalUrl: "https://www.worldmonitor.app/",
  pricingUrl: "https://www.worldmonitor.app/pro#pricing",
  primaryCtaLabel: "View Pro plans",
  currency: "USD",
  availability: "https://schema.org/InStock",
} as const;

/**
 * Independent Company Monitoring rollout controls.
 *
 * U1 defines the gates but deliberately keeps every behavior dark. Later
 * units may wire one gate at a time only after their owning promotion gate
 * passes; no aggregate flag may silently enable the entire product.
 */
export const COMPANY_MONITORING_ROLLOUT_FLAGS = {
  exaProvider: false,
  xProvider: false,
  publication: false,
  restWrites: false,
  ui: false,
  alerts: false,
} as const;

/**
 * `mcpCallsPerDay` marker for plans whose MCP calls consume the plan's REST
 * budget rather than a separate allowance. Declared here rather than as a bare
 * string literal so every reader imports the same token.
 */
export const SHARED_API_BUDGET = "shared-api-budget";

/**
 * Per-account daily ceiling on desktop-key traffic (KTD6), shared by Pro and
 * Pro Business. Counted per owner userId and UTC date across every route, so
 * revoking and recreating keys cannot reset it.
 */
// Desktop-key daily ceiling per account: 3x the p99 daily request count of
// desktop-like clients (Axiom wm_api_usage, 2026-10-25), rounded up. Sized to
// a dashboard, not to scripted API traffic, so a key cannot back another app.
export const DESKTOP_KEY_DAILY_CEILING = 7_500;
/** Per-minute burst for desktop keys; covers startup bursts (p99.9 ~200/IP). */
export const DESKTOP_KEY_BURST_PER_MINUTE = 120;

export type PlanLimits = {
  /**
   * Daily REST/gateway request allowance. `null` means unlimited for plans
   * where customer-specific contracts set the real cap outside the catalog.
   */
  apiRequestsPerDay: number | null;
  /**
   * Per-minute REST/gateway burst allowance. Mirrors `apiRateLimit` for
   * current callers while giving plan-limit lifecycle code a named dimension.
   */
  apiBurstRequestsPerMinute: number | null;
  /**
   * Daily MCP tool/resource call allowance.
   *
   * `SHARED_API_BUDGET` means the plan has no separate MCP allowance: its MCP
   * calls charge `apiRequestsPerDay` at a per-tool weight (`api/mcp/quota.ts`).
   * Only plans that own a real REST budget may declare it — Pro and Pro
   * Business are `apiAccess: false` with `apiRequestsPerDay: 0`, so they must
   * keep a number of their own.
   *
   * A number is a dedicated MCP counter; `null` is unlimited.
   */
  mcpCallsPerDay: number | null | typeof SHARED_API_BUDGET;
  /**
   * Daily dashboard-AI/REST LLM allowance. This is deliberately separate from
   * `mcpCallsPerDay`: MCP clients and dashboard/API callers have different
   * workloads and must not share the same product limit by accident.
   */
  dashboardAiCallsPerDay: number | null;
  /**
   * Per-minute MCP burst allowance. Notices stay disabled until limiter-hit
   * telemetry is durable enough to scan.
   */
  mcpBurstRequestsPerMinute: number | null;
  /**
   * Per-account daily ceiling on desktop-key requests, across every route
   * (plan 2026-10-25-001, KTD6). `0` on plans without `desktopKeyAccess`.
   * Plan structure: the catalog value wins over a stored row in
   * `mergeEntitlementFeatures`, so a ceiling change reaches existing rows.
   */
  desktopKeyRequestsPerDay: number;
  /** Per-account per-minute burst on desktop-key requests. Catalog wins, as above. */
  desktopKeyBurstPerMinute: number;
  /**
   * Max stored programmatic v2 webhook subscriptions per account
   * (`/api/v2/shipping/webhooks`). `0` on plans without API access.
   * Plan structure: the catalog value wins over a stored row in
   * `mergeEntitlementFeatures`, so limit changes reach existing subscribers.
   */
  webhookSubscriptionsMax: number;
  /**
   * Max outbound webhook deliveries per UTC day across the account (for both
   * programmatic v2 webhooks and notification-relay custom webhooks). `null`
   * means unlimited (custom contract override only). Plan structure: catalog
   * wins in `mergeEntitlementFeatures`.
   */
  webhookDeliveriesPerDay: number | null;
};

export type PlanLimitDimension =
  | "api_daily_requests"
  | "api_minute_burst"
  | "mcp_daily_calls"
  | "mcp_minute_burst";

export type PlanFeatures = {
  tier: number;
  historyDays: number;
  maxDashboards: number;
  apiAccess: boolean;
  apiRateLimit: number;
  planLimits?: PlanLimits;
  prioritySupport: boolean;
  /**
   * Format allowlist for an entitled export surface. `dataExport` below is
   * the first-stage lock: when it is false the entire surface is unavailable.
   * Once that gate is open, consumers expose only supported CSV/JSON/PDF
   * values declared here and ignore unknown values. Keep the two fields in
   * agreement — a tier with `dataExport: false` advertises no formats.
   */
  exportFormats: string[];
  /**
   * Pro MCP access — bearer-token MCP authorization via Clerk + per-user 50/day
   * quota. See plan 2026-05-10-001. Distinct from `apiAccess` (which gates
   * manual `wm_…` API key issuance for REST callers). All paid tiers grant
   * `mcpAccess: true`; free is `false`.
   *
   * Optional in the type because legacy entitlement rows written before this
   * field was added do not carry it. The Dodo webhook repopulates the field
   * on the next subscription event, and every consumer (`hasFeature`,
   * `isCallerPremium`, the MCP edge handler) treats `undefined` as `false`
   * (fail-closed). Catalog entries below ALWAYS set the field explicitly.
   */
  mcpAccess?: boolean;
  /**
   * Partner-embed key issuance — gates minting `wme_…` keys
   * (`convex/embedKeys.ts`). Deliberately NOT `apiAccess`: an embed key is
   * pasted into the partner's PUBLIC HTML (`data-key` on `public/embed.js`),
   * so it is worthless outside the embed surface and must be reachable by
   * every paid tier — including Pro and Pro Business, which are
   * `apiAccess: false` and therefore cannot mint a `wm_…` key at all.
   *
   * A named flag rather than a bare `tier >= 1` at each call site, for the
   * same reason `mcpAccess` is one: the paywall ledger
   * (`scripts/generate-entitlement-crosswalk.mjs`) can only certify a rule it
   * can see, and a capability spelled out per-plan is what a pricing change
   * edits. `shared/embed-access.ts` holds the single predicate that reads it.
   *
   * Optional for the same reason as `mcpAccess`: rows written before this
   * field existed omit it, and the read-time catalog merge
   * (`convex/entitlements.ts`) supplies the plan default. Consumers treat
   * `undefined` as false (fail-closed). Catalog entries below ALWAYS set the
   * field explicitly.
   */
  embedAccess?: boolean;
  /**
   * Desktop-key issuance and use (plan 2026-10-25-001) — a `wm_` key for the
   * official desktop app or a self-built desktop copy, scoped to what a
   * signed-in Pro session reaches minus the API-only surfaces. True for Pro
   * and Pro Business only; deliberately not `apiAccess`.
   * `shared/desktop-key-access.js` holds the single predicate that reads it.
   *
   * Optional for the same reason as `embedAccess`: rows written before the
   * field existed omit it, the read-time catalog merge supplies the plan
   * default, and consumers treat `undefined` as false (fail-closed). Catalog
   * entries below ALWAYS set the field explicitly.
   */
  desktopKeyAccess?: boolean;
  /**
   * Most active desktop keys one account may hold (R5). `0` where
   * `desktopKeyAccess` is false. Plan structure: catalog wins in
   * `mergeEntitlementFeatures`. Optional only because legacy rows omit it.
   */
  maxDesktopKeys?: number;
  /**
   * Per-account daily REST request allowance (the "included" number). Read by
   * the per-account rate-limit layer (#3199): the daily usage meter counts but
   * never rejects at this value; the hard safety ceiling is 10× this number.
   * `-1` means unlimited (no daily meter/ceiling), mirroring `maxDashboards: -1`.
   *
   * Optional for the same reason as `mcpAccess`: legacy/cached entitlement rows
   * predate it. But unlike `mcpAccess`, consumers treat `undefined` as
   * **no daily limit (fail-OPEN)** — never punish a paying customer for a stale
   * cache; the 15-min cache + Dodo webhook self-heal. Catalog entries below
   * ALWAYS set the field explicitly.
   */
  apiDailyAllowance?: number;
  /**
   * First-stage data-export entitlement for CSV/JSON/PDF export (plan
   * 2026-07-25-001). Once this gate is open, `exportFormats` narrows the
   * actions exposed by each export surface. `tier` cannot stand in for this
   * field: Pro Business shares `tier: 1` with Pro but exports, and Pro does
   * not.
   *
   * Optional for the same reason as `apiDailyAllowance`: rows written before
   * the field existed omit it. Consumers treat `undefined` on a `tier >= 2`
   * row as **entitled (fail-OPEN)**, and that allowance is PERMANENT, not a
   * migration window — the 15-min server-side entitlement cache
   * (`server/_shared/entitlement-check.ts`) does not key its staleness check
   * on this field, so a stale row must never lock a paying customer out of
   * their own data. `undefined` below tier 2 is NOT entitled. Catalog
   * entries below ALWAYS set the field explicitly.
   */
  dataExport?: boolean;
  /**
   * Alert-ladder capabilities (#4273) — what the plan's notification rules
   * may hold: followed-country count, delivery channels, event sensitivities,
   * delivery modes, and whether the AI-composed digest is included. Free is a
   * deliberately small ladder (critical-only, 3 countries, web push + email)
   * so the retention loop forms before the paywall; every paid tier gets the
   * full surface. Read through `resolveAlertCapabilities`
   * (shared/alert-capabilities.ts), whose BY-TIER fallback covers rows
   * written before these fields existed: a paid row without them keeps full
   * access, a free row fails closed to the free ladder.
   *
   * These are plan STRUCTURE, like the desktop-key limits:
   * `mergeEntitlementFeatures` takes them from the catalog regardless of what
   * a stored row carries, so a ladder change here applies to existing
   * subscribers at read time. Catalog entries below ALWAYS set them
   * explicitly.
   */
  alertMaxCountries?: number;
  alertChannels?: string[];
  alertSensitivities?: string[];
  alertDigestModes?: string[];
  aiDigestAccess?: boolean;
  /**
   * Dashboard focus (#10453): scoping a tab to chosen countries (plus their
   * neighbours) and a date window, and sharing a focused team dashboard. True
   * for Pro Business, API Business and Enterprise. `tier` cannot express this:
   * Pro Business shares `tier: 1` with Pro, and API Starter shares `tier: 2`
   * with API Business. `shared/tab-focus-access.ts` holds the predicate.
   *
   * Optional for the same reason as `embedAccess`: rows written before the
   * field existed omit it, the read-time catalog merge supplies the plan
   * default, and consumers treat `undefined` as false (fail-closed). Catalog
   * entries below ALWAYS set the field explicitly.
   */
  tabFocus?: boolean;
  /**
   * Multi-country travel risk assessment drafts (#10451): the
   * `prepare_travel_risk_assessment` MCP tool. Granted to Pro Business, API
   * Business and Enterprise. Neither `tier` nor `dataExport` can express that
   * split: Pro Business shares `tier: 1` with Pro, and API Starter exports
   * but is not entitled.
   *
   * Optional only because rows written before the field existed omit it; the
   * read-time merge supplies the catalog value. Unlike `dataExport`, consumers
   * treat `undefined` as **not entitled (fail-CLOSED)** at every tier. Catalog
   * entries below ALWAYS set the field explicitly.
   */
  travelRiskAssessment?: boolean;
};

export interface CatalogEntry {
  dodoProductId?: string;
  planKey: string;
  displayName: string;
  priceCents: number | null; // fallback only — live prices fetched from Dodo API
  billingPeriod: "monthly" | "annual" | "none";
  tierGroup: string;
  features: PlanFeatures;
  marketingFeatures: string[];
  /** License/commercial-use callouts rendered as green highlighted notes on the
   *  pricing card, visually distinct from the plain (muted) feature bullets. */
  highlightFeatures?: string[];
  selfServe: boolean;
  highlighted: boolean;
  currentForCheckout: boolean;
  // Whether EXISTING customers can self-serve CHANGE their plan to this one.
  // Distinct from `currentForCheckout` (which only means "purchasable at all"):
  // the Dodo customer portal cannot perform a plan change, so the plan-limit
  // upgrade CTA's `billing_portal` path is gated on THIS flag. Keep false until
  // a real self-serve change-plan surface exists; otherwise the CTA leads to a
  // portal that can't upgrade anyone.
  canChangePlanSelfServe?: boolean;
  publicVisible: boolean;
  /**
   * Set on a plan sold only inside one channel and never listed publicly.
   * `"mcp"`: offered in MCP upgrade denials and `start_upgrade`, and accepted
   * at checkout only with MCP attribution. Such a plan keeps
   * `publicVisible: false`, so no pricing page or generated public file names it.
   */
  offerChannel?: "mcp";
  /**
   * Set on a one-time product that sells a fixed number of days of another
   * plan instead of a subscription. Dodo offers WeChat Pay only on one-time
   * checkouts, so this is how a buyer who cannot pay by card gets Pro. The
   * payment itself is the access record: `passCoverageFromPayments` in
   * subscriptionHelpers.ts stacks these payments into one paid-through date.
   */
  pass?: { days: number; grantsPlanKey: string };
}

// ---------------------------------------------------------------------------
// Shared feature sets (avoids duplication across billing variants)
// ---------------------------------------------------------------------------

// Alert ladder (#4273). This catalog stays import-free (the product-config
// generator consumes it), so these literals are the authoritative copy and
// shared/alert-capabilities.ts carries the matching fallback constants;
// convex/__tests__/alertRules-free-ladder.test.ts pins the two together.
// Free `alertDigestModes` opens with realtime only: the digest cron
// (scripts/seed-digest-notifications.mjs) still delivers to tier >= 1, and
// advertising a daily digest it would drop is a silent lie. Widen to
// ["realtime", "daily"] in the change that makes the cron free-aware.
type AlertCapabilityFields = Required<Pick<PlanFeatures,
  "alertMaxCountries" | "alertChannels" | "alertSensitivities" | "alertDigestModes" | "aiDigestAccess">>;

const FREE_ALERT_CAPABILITIES: AlertCapabilityFields = {
  alertMaxCountries: 3,
  alertChannels: ["web_push", "email"],
  alertSensitivities: ["critical"],
  alertDigestModes: ["realtime"],
  aiDigestAccess: false,
};

const PAID_ALERT_CAPABILITIES: AlertCapabilityFields = {
  alertMaxCountries: 50,
  alertChannels: ["telegram", "slack", "email", "discord", "teams", "webhook", "web_push"],
  alertSensitivities: ["all", "high", "critical"],
  alertDigestModes: ["realtime", "daily", "twice_daily", "weekly"],
  aiDigestAccess: true,
};

const FREE_FEATURES: PlanFeatures = {
  tier: 0,
  historyDays: 7,
  maxDashboards: 3,
  apiAccess: false,
  apiRateLimit: 0,
  apiDailyAllowance: 0,
  planLimits: {
    apiRequestsPerDay: 0,
    apiBurstRequestsPerMinute: 0,
    // #6716: stays 0. The free-account allowance is NOT a plan allowance — it
    // is a paid-funnel taste metered at the MCP call site against its own Redis
    // counters, and `FREE_ACCOUNT_CALLS_PER_DAY` (api/mcp/upgrade-constants.ts)
    // is its single source of truth. Publishing 5 here bought nothing —
    // dispatch ignores `mcpDailyLimit` entirely on the free branch — and cost a
    // real bug: it made the settings endpoint advertise a ceiling it reads the
    // wrong counter for. Consumers that must show the free allowance read the
    // constant and the free counter (see api/user/mcp-quota.ts).
    mcpCallsPerDay: 0,
    dashboardAiCallsPerDay: 0,
    mcpBurstRequestsPerMinute: 0,
    desktopKeyRequestsPerDay: 0,
    desktopKeyBurstPerMinute: 0,
    webhookSubscriptionsMax: 0,
    webhookDeliveriesPerDay: 0,
  },
  prioritySupport: false,
  exportFormats: [],
  mcpAccess: false,
  embedAccess: false,
  desktopKeyAccess: false,
  maxDesktopKeys: 0,
  dataExport: false,
  ...FREE_ALERT_CAPABILITIES,
  tabFocus: false,
  travelRiskAssessment: false,
};

const PRO_FEATURES: PlanFeatures = {
  tier: 1,
  historyDays: 90,
  maxDashboards: 10,
  apiAccess: false,
  apiRateLimit: 0,
  apiDailyAllowance: 0,
  planLimits: {
    apiRequestsPerDay: 0,
    apiBurstRequestsPerMinute: 0,
    mcpCallsPerDay: 50,
    dashboardAiCallsPerDay: 500,
    mcpBurstRequestsPerMinute: 60,
    desktopKeyRequestsPerDay: DESKTOP_KEY_DAILY_CEILING,
    desktopKeyBurstPerMinute: DESKTOP_KEY_BURST_PER_MINUTE,
    webhookSubscriptionsMax: 0,
    webhookDeliveriesPerDay: 25,
  },
  prioritySupport: false,
  exportFormats: [],
  mcpAccess: true,
  embedAccess: true,
  desktopKeyAccess: true,
  maxDesktopKeys: 2,
  dataExport: false,
  ...PAID_ALERT_CAPABILITIES,
  tabFocus: false,
  travelRiskAssessment: false,
};

/**
 * Pro Business (plan 2026-07-25-001) — the commercial-use Pro variant.
 *
 * Deliberately `tier: 1` (same as Pro) so every existing Pro gate unlocks
 * generically, and deliberately `apiAccess: false` so it cannot leak `wm_…`
 * API-key issuance. What separates it from Pro is carried by named fields:
 * `dataExport`, `maxDashboards`, `prioritySupport`, and the MCP daily
 * allowance. Because it shares a tier with Pro, BOTH billing variants need
 * their own `PLAN_PRECEDENCE` entry below or the recompute tie-break
 * degrades to `currentPeriodEnd` and can hand a buyer the weaker Pro row.
 */
const PRO_BUSINESS_FEATURES: PlanFeatures = {
  tier: 1,
  historyDays: 90,
  maxDashboards: 25,
  apiAccess: false,
  apiRateLimit: 0,
  apiDailyAllowance: 0,
  planLimits: {
    apiRequestsPerDay: 0,
    apiBurstRequestsPerMinute: 0,
    mcpCallsPerDay: 250,
    dashboardAiCallsPerDay: 2_500,
    mcpBurstRequestsPerMinute: 60,
    desktopKeyRequestsPerDay: DESKTOP_KEY_DAILY_CEILING,
    desktopKeyBurstPerMinute: DESKTOP_KEY_BURST_PER_MINUTE,
    webhookSubscriptionsMax: 0,
    webhookDeliveriesPerDay: 50,
  },
  prioritySupport: true,
  exportFormats: ["csv", "json", "pdf"],
  mcpAccess: true,
  embedAccess: true,
  desktopKeyAccess: true,
  maxDesktopKeys: 3,
  dataExport: true,
  ...PAID_ALERT_CAPABILITIES,
  tabFocus: true,
  travelRiskAssessment: true,
};

const API_STARTER_FEATURES: PlanFeatures = {
  tier: 2,
  historyDays: 365,
  maxDashboards: 25,
  apiAccess: true,
  apiRateLimit: 60,
  apiDailyAllowance: 1000,
  planLimits: {
    apiRequestsPerDay: 1_000,
    apiBurstRequestsPerMinute: 60,
    mcpCallsPerDay: SHARED_API_BUDGET,
    dashboardAiCallsPerDay: 1_000,
    mcpBurstRequestsPerMinute: 60,
    desktopKeyRequestsPerDay: 0,
    desktopKeyBurstPerMinute: 0,
    webhookSubscriptionsMax: 5,
    webhookDeliveriesPerDay: 500,
  },
  prioritySupport: false,
  exportFormats: ["csv", "json", "pdf"],
  mcpAccess: true,
  embedAccess: true,
  desktopKeyAccess: false,
  maxDesktopKeys: 0,
  dataExport: true,
  ...PAID_ALERT_CAPABILITIES,
  tabFocus: false,
  travelRiskAssessment: false,
};

const API_BUSINESS_FEATURES: PlanFeatures = {
  tier: 2,
  historyDays: 365,
  maxDashboards: 100,
  apiAccess: true,
  apiRateLimit: 300,
  apiDailyAllowance: 10000,
  planLimits: {
    apiRequestsPerDay: 10_000,
    apiBurstRequestsPerMinute: 300,
    mcpCallsPerDay: SHARED_API_BUDGET,
    dashboardAiCallsPerDay: 10_000,
    mcpBurstRequestsPerMinute: 300,
    desktopKeyRequestsPerDay: 0,
    desktopKeyBurstPerMinute: 0,
    webhookSubscriptionsMax: 25,
    webhookDeliveriesPerDay: 5_000,
  },
  prioritySupport: true,
  // xlsx removed (#4974): no XLSX exporter exists anywhere in the product.
  exportFormats: ["csv", "json", "pdf"],
  mcpAccess: true,
  embedAccess: true,
  desktopKeyAccess: false,
  maxDesktopKeys: 0,
  dataExport: true,
  ...PAID_ALERT_CAPABILITIES,
  tabFocus: true,
  travelRiskAssessment: true,
};

// Enterprise is sold by contract. These numbers are the contract default —
// 10,000 requests a day and 300 a minute, the same as API Business, with MCP
// charged to the REST budget — and apply to every Enterprise user outside a
// pooled enterprise account. Larger allowances are set per contract, not here.
// An unknown Dodo product also resolves here (FALLBACK_PLAN_KEY in
// payments/subscriptionHelpers.ts), so this must stay a finite, sellable
// default. The read-time merge (lib/entitlements.ts) applies these numbers to
// stored Enterprise rows too. Pinned by tests/high-usage-alarm.test.mts and
// convex/__tests__/entitlement-merge-enterprise.test.ts.
const ENTERPRISE_FEATURES: PlanFeatures = {
  tier: 3,
  historyDays: 365,
  maxDashboards: -1,
  apiAccess: true,
  apiRateLimit: 300,
  apiDailyAllowance: 10_000,
  planLimits: {
    apiRequestsPerDay: 10_000,
    apiBurstRequestsPerMinute: 300,
    mcpCallsPerDay: SHARED_API_BUDGET,
    dashboardAiCallsPerDay: 10_000,
    mcpBurstRequestsPerMinute: 300,
    desktopKeyRequestsPerDay: 0,
    desktopKeyBurstPerMinute: 0,
    webhookSubscriptionsMax: 25,
    webhookDeliveriesPerDay: 5_000,
  },
  prioritySupport: true,
  // xlsx + api-stream removed for the same reason xlsx left API Business
  // (#4974): neither has an exporter, and this array is display truth.
  exportFormats: ["csv", "json", "pdf"],
  mcpAccess: true,
  embedAccess: true,
  desktopKeyAccess: false,
  maxDesktopKeys: 0,
  dataExport: true,
  ...PAID_ALERT_CAPABILITIES,
  tabFocus: true,
  travelRiskAssessment: true,
};

// ---------------------------------------------------------------------------
// The Catalog
// ---------------------------------------------------------------------------

export const PRODUCT_CATALOG: Record<string, CatalogEntry> = {
  free: {
    planKey: "free",
    displayName: "Free",
    priceCents: 0,
    billingPeriod: "none",
    tierGroup: "free",
    features: FREE_FEATURES,
    marketingFeatures: [
      "Core dashboard panels",
      "Global news feed",
      "Earthquake & weather alerts",
      "Every map layer except Resilience",
      "3 dashboard tabs",
      "Open source: self-host it free with your own AI keys",
    ],
    selfServe: false,
    highlighted: false,
    currentForCheckout: false,
    publicVisible: true,
  },

  pro_monthly: {
    dodoProductId: "pdt_0Nbtt71uObulf7fGXhQup",
    planKey: "pro_monthly",
    displayName: "Pro Monthly",
    priceCents: 3999,
    billingPeriod: "monthly",
    tierGroup: "pro",
    features: PRO_FEATURES,
    marketingFeatures: [
      "Everything in Free — panels, sources & followed countries uncapped",
      "WM Analyst chat + AI stock analysis & backtesting",
      "Cost-shock modelling & supply-chain stress tests",
      "Intel memory — historical search, timelines & similar events",
      "Physical metals divergence, minerals concentration & sovereign debt data",
      "Scheduled AI digest + alert rules engine",
      "Live World Monitor data inside ChatGPT, Claude Desktop & other AI clients (MCP, 50 calls/day)",
      "Custom widgets & 10 dashboards (vs 3)",
      "Desktop key for the desktop app (2 keys)",
    ],
    highlightFeatures: ["Personal license", "1 named user"],
    selfServe: true,
    highlighted: true,
    currentForCheckout: true,
    publicVisible: true,
  },

  // Pro sold at $14.99/month only to free accounts that an MCP client refused
  // (owner decision 2026-11-27: a price test for agent-first users). Same
  // features as Pro Monthly; never listed on /pro or any public catalog.
  pro_monthly_mcp: {
    dodoProductId: "pdt_0NsrAhTS4KiZl1LQy8DbS",
    planKey: "pro_monthly_mcp",
    displayName: "Pro Monthly (MCP)",
    priceCents: 1499,
    billingPeriod: "monthly",
    tierGroup: "pro",
    features: PRO_FEATURES,
    marketingFeatures: [],
    selfServe: true,
    highlighted: false,
    currentForCheckout: true,
    publicVisible: false,
    offerChannel: "mcp",
  },

  // 30 days of Pro sold as a one-time payment, so buyers in China can pay
  // with WeChat Pay (Dodo offers it on one-time checkouts only). Owner
  // decision 2026-12-04. The Dodo product is priced like Pro Monthly: USD
  // 39.99 with a CN country price of CNY 199, so the product id sells Pro
  // below list price nowhere outside China. Hidden from every public
  // catalog; /pro shows it as a second button to China visitors.
  pro_pass_30d: {
    dodoProductId: "pdt_0NtLuFPcz8OtmlgBTgVTf",
    planKey: "pro_pass_30d",
    displayName: "Pro, 30 days",
    priceCents: 3999,
    billingPeriod: "none",
    tierGroup: "pro",
    features: PRO_FEATURES,
    marketingFeatures: [],
    selfServe: true,
    highlighted: false,
    currentForCheckout: true,
    publicVisible: false,
    pass: { days: 30, grantsPlanKey: "pro_monthly" },
  },

  pro_annual: {
    dodoProductId: "pdt_0NbttMIfjLWC10jHQWYgJ",
    planKey: "pro_annual",
    displayName: "Pro Annual",
    priceCents: 35999,
    billingPeriod: "annual",
    tierGroup: "pro",
    features: PRO_FEATURES,
    marketingFeatures: [],
    selfServe: true,
    highlighted: true,
    currentForCheckout: true,
    publicVisible: true,
  },

  pro_business_monthly: {
    // Live Dodo product "Pro Business Monthly" (USD 49.99/month), created
    // 2026-07-25 under the activation runbook (plan 2026-07-25-001).
    dodoProductId: "pdt_0NjyFDbhURh2oROgPIU3G",
    planKey: "pro_business_monthly",
    displayName: "Pro Business Monthly",
    priceCents: 4999,
    billingPeriod: "monthly",
    tierGroup: "pro_business",
    features: PRO_BUSINESS_FEATURES,
    marketingFeatures: [
      "Everything in Pro",
      "Use for client work, internal tools & reporting",
      "Data export — CSV, JSON & PDF reports",
      "25 custom dashboards (vs 10)",
      "Live data in your AI clients: 250 MCP calls/day (vs 50)",
      "Desktop key for the desktop app (3 keys)",
      "Priority support",
      "Travel risk assessment drafts in the dashboard and over MCP",
    ],
    highlightFeatures: ["Commercial license included", "1 named user — not a shared login"],
    selfServe: true,
    highlighted: false,
    currentForCheckout: true,
    // Pro and Pro Business are separate Dodo products, not a
    // subscription-updatable collection — the customer portal cannot perform
    // the change, so the plan-limit CTA must not point at it. Pro subscribers
    // upgrade in place through the change-plan API instead
    // (runProBusinessUpgrade in payments/billing.ts).
    canChangePlanSelfServe: false,
    publicVisible: true,
  },

  pro_business_annual: {
    // Live Dodo product "Pro Business Yearly" (USD 449.99/year), created 2026-07-26.
    dodoProductId: "pdt_0Nk072fxPUcHWivZRtlQW",
    planKey: "pro_business_annual",
    displayName: "Pro Business Annual",
    priceCents: 44999,
    billingPeriod: "annual",
    tierGroup: "pro_business",
    features: PRO_BUSINESS_FEATURES,
    marketingFeatures: [],
    selfServe: true,
    highlighted: false,
    currentForCheckout: true,
    canChangePlanSelfServe: false,
    publicVisible: true,
  },

  api_starter: {
    dodoProductId: "pdt_0NbttVmG1SERrxhygbbUq",
    planKey: "api_starter",
    displayName: "API Starter Monthly",
    priceCents: 9999,
    billingPeriod: "monthly",
    tierGroup: "api_starter",
    features: API_STARTER_FEATURES,
    marketingFeatures: [
      "Full Pro dashboard included (1 named user)",
      "REST API + official SDKs (npm, PyPI, RubyGems, Go)",
      "License / API key included",
      "Event webhooks & scheduled alerts",
      "60 requests/minute",
      "1,000 requests/day included (REST + MCP combined; a live MCP call counts as 2-3)",
      "5 webhook subscriptions · 500 deliveries/day",
    ],
    highlightFeatures: ["Commercial use — internal only, not customer-facing"],
    selfServe: true,
    highlighted: false,
    currentForCheckout: true,
    publicVisible: true,
  },

  api_starter_annual: {
    dodoProductId: "pdt_0Nbu2lawHYE3dv2THgSEV",
    planKey: "api_starter_annual",
    displayName: "API Starter Annual",
    priceCents: 89999,
    billingPeriod: "annual",
    tierGroup: "api_starter",
    features: API_STARTER_FEATURES,
    marketingFeatures: [],
    selfServe: true,
    highlighted: false,
    currentForCheckout: true,
    publicVisible: true,
  },

  api_business: {
    dodoProductId: "pdt_0Nbttg7NuOJrhbyBGCius",
    planKey: "api_business",
    displayName: "API Business",
    // Display fallback only — the /pro page and /api/product-catalog prefer
    // the live Dodo price, and checkout always charges Dodo's price. Matches
    // the $299.00/mo Dodo price (raised from $249.99 alongside the commercial-
    // use license + 5 bundled Pro seats).
    priceCents: 29999,
    billingPeriod: "monthly",
    tierGroup: "api_business",
    features: API_BUSINESS_FEATURES,
    marketingFeatures: [
      "Everything in API Starter",
      "R1–R3 redistribution rights for customer-facing products",
      "300 requests/minute · 25 webhook subscriptions (5,000 deliveries/day)",
      "10,000 requests/day included (REST + MCP combined; a live MCP call counts as 2-3)",
      "5 Pro licenses — invite users at any corporate email domain",
      "Shared team dashboards",
      "Priority support",
      "Travel risk assessment drafts in the dashboard and over MCP",
    ],
    // API Business is the paid Embed/OEM tier, so its bundled seats may go to
    // corporate addresses at any domain. The server still rejects free or
    // disposable addresses and enforces the four-invite cap.
    highlightFeatures: ["Commercial use — in your customer-facing products"],
    // Published + self-serve since #4945 (bet B4): the tier existed in the
    // billing system but was invisible on every pricing surface and had
    // zero customers. Starter→Business upgrades for existing subscribers
    // ride the Dodo collection/portal path (#4634/#4672); this flag set
    // covers NEW-customer checkout and pricing-page visibility.
    selfServe: true,
    highlighted: false,
    currentForCheckout: true,
    // Self-serve plan change is live (#4634): api_starter + api_business share a
    // Dodo product COLLECTION with "Allow Subscription Updates" enabled, so the
    // customer portal surfaces the prorated Starter→Business upgrade. Flipping
    // this promotes the plan-limit-notice CTA from contact_support → billing_portal.
    canChangePlanSelfServe: true,
    publicVisible: true,
  },

  api_business_annual: {
    dodoProductId: "pdt_0NkHjzMhGp3m45sZLQ7BQ",
    planKey: "api_business_annual",
    displayName: "API Business Annual",
    priceCents: 269999,
    billingPeriod: "annual",
    tierGroup: "api_business",
    features: API_BUSINESS_FEATURES,
    marketingFeatures: [],
    selfServe: true,
    highlighted: false,
    currentForCheckout: true,
    publicVisible: true,
  },

  enterprise: {
    dodoProductId: "pdt_0Nbttnqrfh51cRqhMdVLx",
    planKey: "enterprise",
    displayName: "Enterprise",
    priceCents: null,
    billingPeriod: "none",
    tierGroup: "enterprise",
    features: ENTERPRISE_FEATURES,
    marketingFeatures: [
      "Everything in Pro + API",
      "Shared team dashboards",
      "10,000 API requests a day & custom webhook/feed limits (more by contract)",
      "Dedicated support",
      "Custom integrations",
      "SLA guarantee (by contract)",
      "On-premise option",
      "Data processing agreement (DPA)",
      "Purchase-order billing",
      "SAML SSO and SCIM (by contract)",
      "Custom security and privacy settings",
      "Fully white-labeled — with or without revenue sharing",
      "Travel risk assessment drafts in the dashboard and over MCP",
    ],
    selfServe: false,
    highlighted: false,
    currentForCheckout: false,
    publicVisible: true,
  },
};

// ---------------------------------------------------------------------------
// Legacy product IDs from test mode (for webhook resolution of existing subs)
// ---------------------------------------------------------------------------

export const LEGACY_PRODUCT_ALIASES: Record<string, string> = {
  "pdt_0NaysSFAQ0y30nJOJMBpg": "pro_monthly",
  "pdt_0NaysWqJBx3laiCzDbQfr": "pro_annual",
  "pdt_0NaysZwxCyk9Satf1jbqU": "api_starter",
  "pdt_0NaysdZLwkMAPEVJQja5G": "api_business",
  "pdt_0NaysgHSQTTqGjJdLtuWP": "enterprise",
  // "API Starter for Education" — created via Dodo dashboard 2026-05-09 with
  // education-discount pricing ($69/mo × 10yr term). Same feature set as
  // api_starter; only the price/term differ. Customer was stuck in webhook
  // 500-retry loop until this mapping was added (sub_0NeQV8vJI0fEwUEDjp3cA).
  // See scripts/audit-dodo-catalog.cjs to detect this class of drift early.
  "pdt_0NeRCJCIwZrExuE1kifHp": "api_starter",
  // "5 × Standard Pro Annual Licenses" — created via Dodo dashboard 2026-07-30
  // for the Legendary 5-seat annual deal ($1,596/yr list, sold with a 15%
  // discount). The payer's subscription (sub_0NlFXgOXerG95LUzA09s4) carries
  // the payer's own Pro entitlement; the other seats are complimentary
  // entitlements aligned to the same period end. A matching productPlans row
  // (isActive: false) was hand-inserted 2026-08-14 so attribution didn't wait
  // on a deploy; this alias is the durable mapping the 2027 renewal resolves
  // through even if that row is ever lost to a reseed.
  "pdt_0NkKmaMPY3grWqiOGtyuG": "pro_annual",
};

// ---------------------------------------------------------------------------
// Derived helpers
// ---------------------------------------------------------------------------

/**
 * Plan-level precedence for entitlement recompute.
 *
 * Higher value = stronger plan. Used by the entitlement-recompute helper in
 * `subscriptionHelpers.ts` as the deterministic tie-breaker when a user has
 * multiple covering subscriptions of the same `tier` (e.g. `api_starter` and
 * `api_business` are both tier 2; monthly and annual variants of the same
 * tier-group share `tier`). The order is:
 *
 *   1. higher `features.tier` wins (always)
 *   2. higher `PLAN_PRECEDENCE` wins (capability tie-breaker within a tier)
 *   3. later `currentPeriodEnd` wins (duration tie-breaker within the same plan)
 *
 * KEEP IN SYNC with PRODUCT_CATALOG. Any new planKey added to the catalog
 * must also appear here, or the recompute helper falls back to 0 and the
 * tie-break degenerates to currentPeriodEnd.
 */
export const PLAN_PRECEDENCE: Record<string, number> = {
  free: 0,
  pro_pass_30d: 8, // never an entitlement plan: a pass grants pro_monthly
  pro_monthly_mcp: 9, // same features as pro_monthly; the list-price plan wins a tie
  pro_monthly: 10,
  pro_annual: 11, // longer commitment outranks monthly at same tier
  // Pro Business shares tier 1 with Pro, so these entries are the ONLY thing
  // that stops a recompute from handing a Pro Business buyer who also holds a
  // Pro sub the weaker Pro feature set.
  pro_business_monthly: 12,
  pro_business_annual: 13,
  api_starter: 20,
  api_starter_annual: 21,
  api_business: 30, // higher capability than api_starter at same tier 2
  api_business_annual: 31,
  enterprise: 40,
};

export function getEntitlementFeatures(planKey: string): PlanFeatures {
  const entry = PRODUCT_CATALOG[planKey];
  if (!entry) {
    throw new Error(
      `[productCatalog] Unknown planKey "${planKey}". Add it to PRODUCT_CATALOG.`,
    );
  }
  return entry.features;
}

/**
 * True when the plan's MCP calls charge its REST budget rather than a counter
 * of their own. Derived from the catalog so a new plan cannot be added to one
 * list and forgotten in another — the drift that left API-tier MCP usage read
 * from an Axiom query that could not answer it.
 */
export function hasSharedApiBudget(planKey: string): boolean {
  return getEntitlementFeatures(planKey).planLimits?.mcpCallsPerDay === SHARED_API_BUDGET;
}

export function getPlanLimit(
  planKey: string,
  dimension: PlanLimitDimension,
): number | null {
  const limits = getEntitlementFeatures(planKey).planLimits;
  if (!limits) return null;
  switch (dimension) {
    case "api_daily_requests":
      return limits.apiRequestsPerDay;
    case "api_minute_burst":
      return limits.apiBurstRequestsPerMinute;
    case "mcp_daily_calls":
      // A shared-budget plan has no MCP ceiling of its own: its MCP calls are
      // charged to the REST budget, so that IS the limit a notice must warn
      // against. Returning the marker (or a stale second number) here is what
      // let the API tiers advertise 1,000 MCP calls/day that never existed.
      return limits.mcpCallsPerDay === SHARED_API_BUDGET
        ? limits.apiRequestsPerDay
        : limits.mcpCallsPerDay;
    case "mcp_minute_burst":
      return limits.mcpBurstRequestsPerMinute;
  }
}

export function resolveProductToPlan(dodoProductId: string): string | null {
  const entry = Object.values(PRODUCT_CATALOG).find(
    (e) => e.dodoProductId === dodoProductId,
  );
  if (entry) return entry.planKey;
  return LEGACY_PRODUCT_ALIASES[dodoProductId] ?? null;
}

/** The pass a Dodo product sells, or null for a subscription product. */
export function resolvePassProduct(
  dodoProductId: string,
): (CatalogEntry & { pass: NonNullable<CatalogEntry["pass"]> }) | null {
  const entry = Object.values(PRODUCT_CATALOG).find((e) => e.dodoProductId === dodoProductId);
  return entry?.pass ? { ...entry, pass: entry.pass } : null;
}

export function getCheckoutProducts(): CatalogEntry[] {
  return Object.values(PRODUCT_CATALOG).filter((e) => e.currentForCheckout);
}

export function getPublicTiers(): CatalogEntry[] {
  return Object.values(PRODUCT_CATALOG).filter((e) => e.publicVisible);
}

export function getSeedableProducts(): Array<{
  dodoProductId: string;
  planKey: string;
  displayName: string;
  isActive: boolean;
}> {
  return Object.values(PRODUCT_CATALOG)
    .filter((e): e is CatalogEntry & { dodoProductId: string } => !!e.dodoProductId)
    .map((e) => ({
      dodoProductId: e.dodoProductId,
      planKey: e.planKey,
      displayName: e.displayName,
      isActive: true,
    }));
}
