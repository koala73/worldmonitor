export declare const DIGEST_TRIAL_DAYS: 7;
export declare const DIGEST_TRIAL_DAY_MS: number;
export declare const DIGEST_TRIAL_DURATION_MS: number;

export declare function isDigestTrialActive(
  trialEndsAt: number | null | undefined,
  nowMs?: number,
): boolean;

export declare function digestTrialDayNumber(
  trialEndsAt: number | null | undefined,
  nowMs?: number,
  trialDays?: number,
): number | null;

export declare function formatDigestTrialLabel(
  day: number,
  trialDays?: number,
): string;
