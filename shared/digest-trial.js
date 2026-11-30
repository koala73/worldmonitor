// Pure helpers for the 7-day Pro digest trial (#11548).
// Plain ESM so browser TypeScript, Convex, and Railway Node scripts share one
// source of truth for the trial window, boundary, and "trial day N of 7" label.

export const DIGEST_TRIAL_DAYS = 7;
export const DIGEST_TRIAL_DAY_MS = 24 * 60 * 60 * 1000;
export const DIGEST_TRIAL_DURATION_MS = DIGEST_TRIAL_DAYS * DIGEST_TRIAL_DAY_MS;

/**
 * True while `nowMs` is strictly before `trialEndsAt`.
 * At `nowMs >= trialEndsAt` the trial has ended.
 */
export function isDigestTrialActive(trialEndsAt, nowMs = Date.now()) {
  return (
    typeof trialEndsAt === 'number' &&
    Number.isFinite(trialEndsAt) &&
    trialEndsAt > 0 &&
    nowMs < trialEndsAt
  );
}

/**
 * 1-based trial day (`1..trialDays`) for an active trial, or `null` when
 * inactive/expired.
 */
export function digestTrialDayNumber(
  trialEndsAt,
  nowMs = Date.now(),
  trialDays = DIGEST_TRIAL_DAYS,
) {
  if (!isDigestTrialActive(trialEndsAt, nowMs)) return null;
  const startedAt = trialEndsAt - trialDays * DIGEST_TRIAL_DAY_MS;
  const elapsed = Math.max(0, nowMs - startedAt);
  const day = Math.floor(elapsed / DIGEST_TRIAL_DAY_MS) + 1;
  return Math.min(trialDays, Math.max(1, day));
}

/**
 * Human-readable marker stamped into trial digest emails ("trial day N of 7").
 */
export function formatDigestTrialLabel(day, trialDays = DIGEST_TRIAL_DAYS) {
  return `trial day ${day} of ${trialDays}`;
}
