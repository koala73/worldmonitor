/**
 * Canonical per-plan webhook subscription and daily delivery caps.
 *
 * Shared by Convex entitlement helpers, the Shipping v2 webhook registration
 * handler (`server/worldmonitor/shipping/v2/register-webhook.ts`), and tests.
 * `convex/config/productCatalog.ts` stays import-free (consumed by generators)
 * and `scripts/lib/webhook-delivery-quota.cjs` runs under Railway's
 * `rootDirectory: scripts`; `tests/webhook-plan-limits.test.mts` pins all
 * three copies together so they cannot drift.
 */

export interface WebhookPlanLimits {
  /** Max stored v2 programmatic webhook subscriptions per account. */
  maxSubscriptions: number;
  /**
   * Max outbound webhook deliveries per UTC day across the account.
   * `null` means unlimited (custom contract override only).
   */
  dailyDeliveries: number | null;
}

export const FREE_WEBHOOK_LIMITS: WebhookPlanLimits = Object.freeze({
  maxSubscriptions: 0,
  dailyDeliveries: 0,
});

export const PRO_WEBHOOK_LIMITS: WebhookPlanLimits = Object.freeze({
  maxSubscriptions: 0,
  dailyDeliveries: 25,
});

export const PRO_BUSINESS_WEBHOOK_LIMITS: WebhookPlanLimits = Object.freeze({
  maxSubscriptions: 0,
  dailyDeliveries: 50,
});

export const API_STARTER_WEBHOOK_LIMITS: WebhookPlanLimits = Object.freeze({
  maxSubscriptions: 5,
  dailyDeliveries: 500,
});

export const API_BUSINESS_WEBHOOK_LIMITS: WebhookPlanLimits = Object.freeze({
  maxSubscriptions: 25,
  dailyDeliveries: 5_000,
});

export const ENTERPRISE_DEFAULT_WEBHOOK_LIMITS: WebhookPlanLimits = Object.freeze({
  maxSubscriptions: 25,
  dailyDeliveries: 5_000,
});

/** Operator-issued keys (WORLDMONITOR_VALID_KEYS) have no Convex plan row. */
export const OPERATOR_WEBHOOK_LIMITS: WebhookPlanLimits = Object.freeze({
  maxSubscriptions: 25,
  dailyDeliveries: 5_000,
});

const PLAN_KEY_WEBHOOK_LIMITS: Readonly<Record<string, WebhookPlanLimits>> = Object.freeze({
  free: FREE_WEBHOOK_LIMITS,
  pro_monthly: PRO_WEBHOOK_LIMITS,
  pro_annual: PRO_WEBHOOK_LIMITS,
  pro_monthly_mcp: PRO_WEBHOOK_LIMITS,
  pro_business_monthly: PRO_BUSINESS_WEBHOOK_LIMITS,
  pro_business_annual: PRO_BUSINESS_WEBHOOK_LIMITS,
  api_starter: API_STARTER_WEBHOOK_LIMITS,
  api_starter_annual: API_STARTER_WEBHOOK_LIMITS,
  api_business: API_BUSINESS_WEBHOOK_LIMITS,
  api_business_annual: API_BUSINESS_WEBHOOK_LIMITS,
  enterprise: ENTERPRISE_DEFAULT_WEBHOOK_LIMITS,
});

export interface WebhookEntitlementInput {
  planKey?: string | null;
  features?: {
    tier?: number;
    apiAccess?: boolean;
    planLimits?: {
      webhookSubscriptionsMax?: number;
      webhookDeliveriesPerDay?: number | null;
    } | null;
  } | null;
}

function isValidCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/**
 * Resolves effective webhook limits for an entitlement row, falling back to
 * `planKey` and then `tier` when a cached entitlement predates the explicit
 * `planLimits.webhook*` fields.
 */
export function resolveWebhookPlanLimits(
  ent: WebhookEntitlementInput | null | undefined,
): WebhookPlanLimits {
  if (!ent?.features) return FREE_WEBHOOK_LIMITS;

  const byPlanKey =
    typeof ent.planKey === 'string' && Object.prototype.hasOwnProperty.call(PLAN_KEY_WEBHOOK_LIMITS, ent.planKey)
      ? PLAN_KEY_WEBHOOK_LIMITS[ent.planKey]
      : undefined;

  const tier = ent.features.tier ?? 0;
  const byTier: WebhookPlanLimits =
    tier >= 3
      ? ENTERPRISE_DEFAULT_WEBHOOK_LIMITS
      : tier >= 2
        ? API_STARTER_WEBHOOK_LIMITS
        : tier >= 1
          ? PRO_WEBHOOK_LIMITS
          : FREE_WEBHOOK_LIMITS;

  const fallback = byPlanKey ?? byTier;
  const planLimits = ent.features.planLimits;

  const maxSubscriptions = isValidCount(planLimits?.webhookSubscriptionsMax)
    ? planLimits.webhookSubscriptionsMax
    : fallback.maxSubscriptions;

  const rawDaily = planLimits?.webhookDeliveriesPerDay;
  const dailyDeliveries =
    rawDaily === null
      ? null
      : isValidCount(rawDaily)
        ? rawDaily
        : fallback.dailyDeliveries;

  return { maxSubscriptions, dailyDeliveries };
}
