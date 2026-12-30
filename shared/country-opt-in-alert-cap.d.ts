export const UNCORROBORATED_OPT_IN_SCORE_CAP: number;

export function createLocalOptInSourceSet(
  sourceTiers: Record<string, number> | null | undefined,
  countryOptIns: readonly string[] | null | undefined,
  publisherFamilyFor?: (sourceName: string) => string,
): Set<string>;

export function isUncorroboratedLocalOptIn(
  sourceName: string | null | undefined,
  corroborationCount: number | null | undefined,
  localOptInSources: ReadonlySet<string> | null | undefined,
): boolean;

export function effectiveImportanceTier(
  rawTier: number,
  sourceName: string | null | undefined,
  corroborationCount: number | null | undefined,
  localOptInSources: ReadonlySet<string> | null | undefined,
): number;

export function capUncorroboratedLocalOptInScore(
  score: number,
  sourceName: string | null | undefined,
  corroborationCount: number | null | undefined,
  localOptInSources: ReadonlySet<string> | null | undefined,
): number;
