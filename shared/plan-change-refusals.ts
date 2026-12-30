/**
 * Plan-change outcomes that refuse the change for a reason the account owner
 * can see and act on (Pro → Pro Business, Pro Monthly → Pro Yearly,
 * Pro → API Starter). The /pro relay answers each with a 409 and the dashboard
 * shows its own message for it.
 *
 * They are not failures, so Sentry drops them at ingest:
 * scripts/sync-sentry-convex-probe-filters.mjs generates one inbound filter per
 * kind. A kind that means something broke, such as DODO_PLAN_CHANGE_ERROR,
 * stays out of this list so it keeps reporting.
 */
export const PLAN_CHANGE_REFUSAL_KINDS = [
  "NO_UPGRADEABLE_PRO",
  "ALREADY_PRO_BUSINESS",
  "PRO_CANCEL_SCHEDULED",
  "UPGRADE_IN_PROGRESS",
  "UPGRADE_RATE_LIMITED",
  "ACCOUNT_DELETION_IN_PROGRESS",
  // Pro Monthly → Pro Yearly.
  "ALREADY_PRO_ANNUAL",
  "PROMO_ENDED",
  "PROMO_CODE_REJECTED",
  // The re-checked charge is above the one the user accepted; nothing changed.
  "CHARGE_CHANGED",
  // Pro → API Starter: the account already has an API plan.
  "ALREADY_API_PLAN",
  // Dodo accepted the change, then declined the charge; the old plan stays.
  "PLAN_CHANGE_PAYMENT_FAILED",
] as const;

export type PlanChangeRefusalKind = (typeof PLAN_CHANGE_REFUSAL_KINDS)[number];
