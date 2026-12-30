/**
 * Country-coverage opt-in feeds (`shared/country-news-opt-ins.json`) are
 * disabled by default in the dashboard and exist to deepen local country
 * coverage. Many carry Tier 2 in `scripts/shared/source-tiers.json`, which would
 * otherwise let a single uncorroborated critical headline score 83 and page
 * every global realtime subscriber worldwide (above NEWS_GLOBAL_IMPORTANCE_SCORE = 82).
 *
 * Opt-in entries whose publisher family already has a non-opt-in feed (e.g.
 * `AP — Bahrain`, `BBC — Angola`, `Reuters — Panama`, `BBC Korean`,
 * `Al Jazeera — Micronesia`, RFE/RL, N1/Danas) are NOT capped because they are
 * regional desks or country queries of global/default newsrooms.
 *
 * Truly local opt-in feeds (no non-opt-in feed in their publisher family, e.g.
 * `Jordan News`, `Arab Times Kuwait`, `Myanmar Now`, `Sun Online`) are capped
 * while uncorroborated (`corroborationCount <= 1`):
 *   - effective source tier is at least 3 (`tierScore <= 50`), so a fresh
 *     critical headline scores 78 — clearing LOCAL_CRITICAL_IMPORTANCE_SCORE (78)
 *     for country-scoped rules and triggering cross-wording corroboration, while
 *     staying below NEWS_GLOBAL_IMPORTANCE_SCORE (82);
 *   - total score is capped at `UNCORROBORATED_OPT_IN_SCORE_CAP` (81) so a
 *     diplomacy flashpoint boost (+5) cannot push an uncorroborated local
 *     opt-in paper over the global realtime bar (82).
 *
 * Once corroborated by a second independent publisher family (`corroborationCount >= 2`),
 * the cap lifts and the source's declared tier applies in full.
 */
export const UNCORROBORATED_OPT_IN_SCORE_CAP = 81;

/**
 * Returns the set of opt-in country feeds that do not share a publisher family
 * with any non-opt-in feed in `sourceTiers`.
 */
export function createLocalOptInSourceSet(sourceTiers, countryOptIns, publisherFamilyFor) {
  const optInSet = new Set(Array.isArray(countryOptIns) ? countryOptIns : []);
  const globalFamilies = new Set();
  if (sourceTiers && typeof sourceTiers === 'object' && typeof publisherFamilyFor === 'function') {
    for (const sourceName of Object.keys(sourceTiers)) {
      if (optInSet.has(sourceName)) continue;
      const family = publisherFamilyFor(sourceName);
      if (family) globalFamilies.add(family);
    }
  }
  const localOptIns = new Set();
  for (const sourceName of optInSet) {
    const family = typeof publisherFamilyFor === 'function' ? publisherFamilyFor(sourceName) : '';
    if (family && globalFamilies.has(family)) continue;
    localOptIns.add(sourceName);
  }
  return localOptIns;
}

export function isUncorroboratedLocalOptIn(sourceName, corroborationCount, localOptInSources) {
  if (!localOptInSources || !localOptInSources.has(sourceName ?? '')) return false;
  const count = Number.isFinite(corroborationCount) ? Number(corroborationCount) : 1;
  return count <= 1;
}

export function effectiveImportanceTier(rawTier, sourceName, corroborationCount, localOptInSources) {
  return isUncorroboratedLocalOptIn(sourceName, corroborationCount, localOptInSources)
    ? Math.max(rawTier, 3)
    : rawTier;
}

export function capUncorroboratedLocalOptInScore(score, sourceName, corroborationCount, localOptInSources) {
  return isUncorroboratedLocalOptIn(sourceName, corroborationCount, localOptInSources)
    ? Math.min(score, UNCORROBORATED_OPT_IN_SCORE_CAP)
    : score;
}
