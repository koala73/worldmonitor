/**
 * `startDigestTrial` refusals (convex/digestTrials.ts) that describe the
 * account, not a failure: the trial was already used, the account predates the
 * launch or has had Pro, or it is being deleted. The dashboard shows the
 * account's trial state for each one.
 *
 * Convex reports every thrown ConvexError to Sentry, so
 * scripts/sync-sentry-convex-probe-filters.mjs generates one inbound filter per
 * code. UNAUTHENTICATED and EMAIL_NOT_VERIFIED stay out: the dashboard checks
 * both before it offers the trial, so either one reaching the server means the
 * client and server disagree.
 */
export const DIGEST_TRIAL_REFUSAL_CODES = [
  "TRIAL_ALREADY_USED",
  "ACCOUNT_PRE_LAUNCH",
  "PRO_OR_LAPSED_PRO",
  "ACCOUNT_DELETING",
  "TRIAL_DAY0_DEFERRED",
] as const;

/**
 * Codes moved out of DIGEST_TRIAL_REFUSAL_CODES. The sync removes their live
 * Sentry filters so they report again. Other `"code":` filters are kept.
 */
export const RETIRED_DIGEST_TRIAL_REFUSAL_CODES: readonly string[] = [];

export type DigestTrialRefusalCode = (typeof DIGEST_TRIAL_REFUSAL_CODES)[number];
