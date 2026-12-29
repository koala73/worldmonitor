/**
 * Plan-to-features resolution.
 *
 * Features are defined in the canonical product catalog
 * (convex/config/productCatalog.ts). This module re-exports the type
 * and lookup function for backward compatibility.
 */

import {
  type PlanFeatures,
  getEntitlementFeatures,
  PRODUCT_CATALOG,
  SHARED_API_BUDGET,
} from "../config/productCatalog";

export type { PlanFeatures };

/** Free tier defaults — used as fallback for unknown plan keys. */
export const FREE_FEATURES: PlanFeatures = PRODUCT_CATALOG.free!.features;

/**
 * Returns the feature set for a given plan key.
 * Throws on unrecognized keys so misconfigured products fail loudly
 * instead of silently downgrading paid users to free tier.
 */
export function getFeaturesForPlan(planKey: string): PlanFeatures {
  return getEntitlementFeatures(planKey);
}

/** Limit fields the Enterprise catalog owns outright (see mergeEntitlementFeatures). */
const ENTERPRISE_CATALOG_LIMIT_FIELDS = [
  "apiRequestsPerDay",
  "apiBurstRequestsPerMinute",
  "mcpCallsPerDay",
  "dashboardAiCallsPerDay",
  "mcpBurstRequestsPerMinute",
] as const;

/**
 * Another paid source the user holds beside the entitlement's `planKey`, with
 * the end of the access it grants. Stored on the entitlement row as
 * `addonPlans`; read through `liveAddonPlanKeys`.
 */
export type AddonPlan = { planKey: string; validUntil: number };

/**
 * Plan keys of the stored add-ons that still grant access at `now`. The read
 * path filters by each add-on's own end, so an add-on stops granting the
 * moment its paid period ends, without waiting for a recompute.
 */
export function liveAddonPlanKeys(
  entitlement: { addonPlans?: ReadonlyArray<AddonPlan> },
  now: number,
): string[] {
  return (entitlement.addonPlans ?? [])
    .filter((addon) => addon.validUntil >= now)
    .map((addon) => addon.planKey);
}

/** `null` is unlimited and wins; otherwise the larger number. */
function maxNullable(a: number | null, b: number | null): number | null {
  return a === null || b === null ? null : Math.max(a, b);
}

/** `-1` is unlimited and wins; otherwise the larger number. */
function maxUnlimitedMinusOne(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return a === -1 || b === -1 ? -1 : Math.max(a, b);
}

function maxOptional(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.max(a, b);
}

function orOptional(a: boolean | undefined, b: boolean | undefined): boolean | undefined {
  return a === undefined && b === undefined ? undefined : a === true || b === true;
}

function unionOptional(a: string[] | undefined, b: string[] | undefined): string[] | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return [...new Set([...a, ...b])];
}

/**
 * What a user holding both `base` and `addon` may do: every capability either
 * plan grants, and the larger of each allowance. `base` is the entitlement's
 * own plan (the highest-ranked source).
 *
 * The one dimension that is not a maximum is `mcpCallsPerDay`, because it
 * names WHICH counter MCP calls charge. A plan with its own REST budget
 * (`SHARED_API_BUDGET`) charges MCP to that budget, and a dedicated MCP
 * allowance from the other plan does not stack on top of it.
 */
export function combinePlanFeatures(base: PlanFeatures, addon: PlanFeatures): PlanFeatures {
  const combined: PlanFeatures = {
    ...base,
    tier: Math.max(base.tier, addon.tier),
    historyDays: Math.max(base.historyDays, addon.historyDays),
    maxDashboards: maxUnlimitedMinusOne(base.maxDashboards, addon.maxDashboards)!,
    apiAccess: base.apiAccess || addon.apiAccess,
    apiRateLimit: Math.max(base.apiRateLimit, addon.apiRateLimit),
    prioritySupport: base.prioritySupport || addon.prioritySupport,
    exportFormats: unionOptional(base.exportFormats, addon.exportFormats)!,
  };
  const optionalFields = {
    mcpAccess: orOptional(base.mcpAccess, addon.mcpAccess),
    embedAccess: orOptional(base.embedAccess, addon.embedAccess),
    desktopKeyAccess: orOptional(base.desktopKeyAccess, addon.desktopKeyAccess),
    maxDesktopKeys: maxOptional(base.maxDesktopKeys, addon.maxDesktopKeys),
    apiDailyAllowance: maxUnlimitedMinusOne(base.apiDailyAllowance, addon.apiDailyAllowance),
    dataExport: orOptional(base.dataExport, addon.dataExport),
    alertMaxCountries: maxOptional(base.alertMaxCountries, addon.alertMaxCountries),
    alertChannels: unionOptional(base.alertChannels, addon.alertChannels),
    alertSensitivities: unionOptional(base.alertSensitivities, addon.alertSensitivities),
    alertDigestModes: unionOptional(base.alertDigestModes, addon.alertDigestModes),
    aiDigestAccess: orOptional(base.aiDigestAccess, addon.aiDigestAccess),
    tabFocus: orOptional(base.tabFocus, addon.tabFocus),
    travelRiskAssessment: orOptional(base.travelRiskAssessment, addon.travelRiskAssessment),
  };
  for (const [field, value] of Object.entries(optionalFields)) {
    if (value !== undefined) (combined as Record<string, unknown>)[field] = value;
  }
  const a = base.planLimits;
  const b = addon.planLimits;
  if (a && b) {
    const shared = a.mcpCallsPerDay === SHARED_API_BUDGET
      || (b.mcpCallsPerDay === SHARED_API_BUDGET && combined.apiAccess);
    combined.planLimits = {
      apiRequestsPerDay: maxNullable(a.apiRequestsPerDay, b.apiRequestsPerDay),
      apiBurstRequestsPerMinute: maxNullable(a.apiBurstRequestsPerMinute, b.apiBurstRequestsPerMinute),
      mcpCallsPerDay: shared
        ? SHARED_API_BUDGET
        : maxNullable(
          a.mcpCallsPerDay === SHARED_API_BUDGET ? 0 : a.mcpCallsPerDay,
          b.mcpCallsPerDay === SHARED_API_BUDGET ? 0 : b.mcpCallsPerDay,
        ),
      dashboardAiCallsPerDay: maxNullable(a.dashboardAiCallsPerDay, b.dashboardAiCallsPerDay),
      mcpBurstRequestsPerMinute: maxNullable(a.mcpBurstRequestsPerMinute, b.mcpBurstRequestsPerMinute),
      desktopKeyRequestsPerDay: Math.max(a.desktopKeyRequestsPerDay, b.desktopKeyRequestsPerDay),
      desktopKeyBurstPerMinute: Math.max(a.desktopKeyBurstPerMinute, b.desktopKeyBurstPerMinute),
      webhookSubscriptionsMax: Math.max(a.webhookSubscriptionsMax, b.webhookSubscriptionsMax),
      webhookDeliveriesPerDay: maxNullable(a.webhookDeliveriesPerDay, b.webhookDeliveriesPerDay),
    };
  } else if (b) {
    combined.planLimits = b;
  }
  return combined;
}

/**
 * Merge stored per-user overrides with newly added catalog defaults, then add
 * what each live add-on plan grants (`liveAddonPlanKeys`). Add-ons contribute
 * their catalog features; only the entitlement's own plan has a stored row.
 */
export function mergeEntitlementFeatures(
  planKey: string,
  storedFeatures: Omit<PlanFeatures, "planLimits" | "historyDays"> & {
    historyDays?: number;
    planLimits?: Partial<NonNullable<PlanFeatures["planLimits"]>>;
  },
  addonPlanKeys: ReadonlyArray<string> = [],
): PlanFeatures {
  return addonPlanKeys.reduce(
    (features, addonPlanKey) => combinePlanFeatures(features, getFeaturesForPlan(addonPlanKey)),
    mergeStoredWithCatalog(planKey, storedFeatures),
  );
}

/**
 * The features an entitlement row grants at `now`: its plan's, merged with
 * the catalog, plus those of each add-on still live. Every reader of a stored
 * row goes through this, so an add-on is never granted past its own end.
 */
export function rowFeatures(
  row: {
    planKey: string;
    features: Parameters<typeof mergeEntitlementFeatures>[1];
    addonPlans?: ReadonlyArray<AddonPlan>;
  },
  now: number,
): PlanFeatures {
  return mergeEntitlementFeatures(row.planKey, row.features, liveAddonPlanKeys(row, now));
}

function mergeStoredWithCatalog(
  planKey: string,
  storedFeatures: Parameters<typeof mergeEntitlementFeatures>[1],
): PlanFeatures {
  const catalogDefaults = getFeaturesForPlan(planKey);
  const planLimits = {
    ...catalogDefaults.planLimits,
    ...storedFeatures.planLimits,
  } as PlanFeatures["planLimits"];
  // `mcpCallsPerDay` is plan STRUCTURE, not a per-user override: it decides
  // WHICH counter the plan charges, so the catalog has to win when it names the
  // shared budget. Rows written before that move still carry the old numeric
  // (1,000 / 10,000), and a plain spread would let it through — leaving an
  // existing API-tier subscriber on a separate MCP allowance ON TOP of their
  // REST one, twenty times what they have today, until a billing event happened
  // to rewrite the row.
  if (planLimits && catalogDefaults.planLimits?.mcpCallsPerDay === SHARED_API_BUDGET) {
    planLimits.mcpCallsPerDay = SHARED_API_BUDGET;
  }
  // The same structural rule for the retired "unlimited" markers. Rows store
  // the catalog's features at grant time and nothing writes per-user limit
  // overrides, so a stored `null` daily limit or `-1` allowance can only be the
  // Enterprise catalog's old value. Now that the catalog sets a finite ceiling,
  // it wins; otherwise every row granted before the change would stay uncapped
  // until a billing event happened to rewrite it.
  if (planLimits && catalogDefaults.planLimits) {
    for (const field of ["apiRequestsPerDay", "mcpCallsPerDay", "dashboardAiCallsPerDay"] as const) {
      if (planLimits[field] === null && typeof catalogDefaults.planLimits[field] === "number") {
        (planLimits as Record<typeof field, unknown>)[field] = catalogDefaults.planLimits[field];
      }
    }
  }
  // The desktop-key limits are plan structure too (plan 2026-10-25-001, KTD1):
  // the cap and the per-account ceilings are set from measurement and change
  // with the catalog, so a stored row's grant-time copy must never outlive a
  // catalog change. Nothing writes per-user overrides for them.
  if (planLimits && catalogDefaults.planLimits) {
    planLimits.desktopKeyRequestsPerDay = catalogDefaults.planLimits.desktopKeyRequestsPerDay;
    planLimits.desktopKeyBurstPerMinute = catalogDefaults.planLimits.desktopKeyBurstPerMinute;
    planLimits.webhookSubscriptionsMax = catalogDefaults.planLimits.webhookSubscriptionsMax;
    planLimits.webhookDeliveriesPerDay = catalogDefaults.planLimits.webhookDeliveriesPerDay;
  }
  // Catalog Enterprise limits are the contract default, not a grant-time copy:
  // rows written under the old 100,000/day, 1,000/min catalog must read back at
  // the current one. Per-contract allowances come from the enterprise account,
  // never from a stored row, so the catalog wins every limit here.
  const enterpriseCatalogLimits = planKey === "enterprise";
  if (enterpriseCatalogLimits && planLimits && catalogDefaults.planLimits) {
    for (const field of ENTERPRISE_CATALOG_LIMIT_FIELDS) {
      (planLimits as Record<typeof field, unknown>)[field] = catalogDefaults.planLimits[field];
    }
  }
  const apiDailyAllowance =
    enterpriseCatalogLimits ||
    (storedFeatures.apiDailyAllowance === -1 && (catalogDefaults.apiDailyAllowance ?? -1) >= 0)
      ? catalogDefaults.apiDailyAllowance
      : storedFeatures.apiDailyAllowance;
  return {
    ...catalogDefaults,
    ...storedFeatures,
    ...(apiDailyAllowance !== undefined ? { apiDailyAllowance } : {}),
    ...(enterpriseCatalogLimits ? { apiRateLimit: catalogDefaults.apiRateLimit } : {}),
    ...(catalogDefaults.maxDesktopKeys !== undefined
      ? { maxDesktopKeys: catalogDefaults.maxDesktopKeys }
      : {}),
    // Alert-ladder capabilities (#4273) are plan structure, like the
    // desktop-key limits: nothing writes per-user overrides, and a ladder
    // change in the catalog must apply to existing subscribers at read time,
    // never wait for a billing event to rewrite the row.
    ...(catalogDefaults.alertMaxCountries !== undefined
      ? {
        alertMaxCountries: catalogDefaults.alertMaxCountries,
        alertChannels: catalogDefaults.alertChannels,
        alertSensitivities: catalogDefaults.alertSensitivities,
        alertDigestModes: catalogDefaults.alertDigestModes,
        aiDigestAccess: catalogDefaults.aiDigestAccess,
      }
      : {}),
    planLimits,
  };
}
