import type {
  CountryIncidentCoverage,
  FilteredOutSummary,
  IncidentClassCoverage,
  IncidentCoverageSummary,
  IncidentSourceHealth,
  IncidentTimeInterval,
} from '../../../../src/generated/server/worldmonitor/incidents/v1/service_server';
import type { IncidentClass } from '../schema';
import { EU27_COUNTRY_CODES, EU27_COUNTRY_SET } from './filters';

export type ExpectedSourceClass =
  | 'official-csirt'
  | 'official-civil-protection'
  | 'public-service-local'
  | 'regional-press'
  | 'public-safety-vertical';

export interface ExpectedIncidentSource {
  readonly sourceId: string;
  readonly sourceClass: ExpectedSourceClass;
  /** ISO-2 country code, or 'EU' for EU-27-wide official notices. */
  readonly country: string;
  readonly classes: readonly IncidentClass[];
  /** Official advisories publish infrequently; quiet content does not imply staleness if checks succeed. */
  readonly infrequentNoticeSource: boolean;
  /** Maximum age of the last successful check before the source is considered failed/stale. */
  readonly checkBudgetMs: number;
  /** Maximum age of usable content before a continuous source is marked stale. */
  readonly contentFreshnessBudgetMs: number;
}

export interface SourceCheckpointObservation {
  readonly sourceId: string;
  readonly lastCheckAt: number | null;
  readonly lastSuccessAt: number | null;
  readonly lastUsableContentAt: number | null;
  readonly locatedByClass?: ReadonlyMap<IncidentClass, number>;
  readonly consecutiveFailures: number;
  readonly lastErrorCode?: string | null;
  readonly missingIntervals?: readonly IncidentTimeInterval[];
}

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

const CONTINUOUS_CHECK_BUDGET_MS = 90 * MINUTE_MS;
const CONTINUOUS_CONTENT_BUDGET_MS = 6 * HOUR_MS;
const OFFICIAL_CHECK_BUDGET_MS = 2 * HOUR_MS;
const OFFICIAL_CONTENT_BUDGET_MS = 72 * HOUR_MS;

export const EXPECTED_INCIDENT_SOURCES: readonly ExpectedIncidentSource[] = Object.freeze([
  {
    sourceId: 'EU Civil Protection',
    sourceClass: 'official-civil-protection',
    country: 'EU',
    classes: ['hazard_weather', 'public_health', 'industrial_accident', 'official_advisory'],
    infrequentNoticeSource: true,
    checkBudgetMs: OFFICIAL_CHECK_BUDGET_MS,
    contentFreshnessBudgetMs: OFFICIAL_CONTENT_BUDGET_MS,
  },
  {
    sourceId: 'CERT-FR',
    sourceClass: 'official-csirt',
    country: 'FR',
    classes: ['infrastructure_outage', 'security_threat', 'official_advisory'],
    infrequentNoticeSource: true,
    checkBudgetMs: OFFICIAL_CHECK_BUDGET_MS,
    contentFreshnessBudgetMs: OFFICIAL_CONTENT_BUDGET_MS,
  },
  {
    sourceId: 'ICI (France Bleu)',
    sourceClass: 'public-service-local',
    country: 'FR',
    classes: ['civil_unrest', 'security_threat', 'transport_disruption', 'infrastructure_outage', 'hazard_weather', 'industrial_accident'],
    infrequentNoticeSource: false,
    checkBudgetMs: CONTINUOUS_CHECK_BUDGET_MS,
    contentFreshnessBudgetMs: CONTINUOUS_CONTENT_BUDGET_MS,
  },
  ...['Ouest-France', 'Sud Ouest', 'La Dépêche du Midi', 'Le Progrès',
    "Dernières Nouvelles d'Alsace", 'Nice-Matin'].map((sourceId): ExpectedIncidentSource => ({
    sourceId,
    sourceClass: 'regional-press',
    country: 'FR',
    classes: ['civil_unrest', 'security_threat', 'transport_disruption', 'hazard_weather', 'industrial_accident'],
    infrequentNoticeSource: false,
    checkBudgetMs: CONTINUOUS_CHECK_BUDGET_MS,
    contentFreshnessBudgetMs: CONTINUOUS_CONTENT_BUDGET_MS,
  })),
  {
    sourceId: 'BFMTV Police-Justice',
    sourceClass: 'public-safety-vertical',
    country: 'FR',
    classes: ['civil_unrest', 'security_threat'],
    infrequentNoticeSource: false,
    checkBudgetMs: CONTINUOUS_CHECK_BUDGET_MS,
    contentFreshnessBudgetMs: CONTINUOUS_CONTENT_BUDGET_MS,
  },
]);

export function expectedSourcesForCountry(
  countryCode: string,
  catalog: readonly ExpectedIncidentSource[] = EXPECTED_INCIDENT_SOURCES,
): readonly ExpectedIncidentSource[] {
  const code = countryCode.trim().toUpperCase();
  const isEu = EU27_COUNTRY_SET.has(code);
  return catalog.filter((src) => src.country === code || (isEu && src.country === 'EU'));
}

/**
 * Classifies one source's health while strictly separating:
 * - `lastSuccessAt` (HTTP/parser check succeeded)
 * - `lastUsableContentAt` (newest usable report timestamp)
 *
 * A successful fetch of old content does NOT mark a continuous source healthy;
 * it transitions to `stale`. Infrequent official notice feeds (CERT / DG ECHO)
 * remain healthy when checks succeed and content is within their longer notice
 * budget (or when no new advisory has been published yet after a healthy check).
 */
export function evaluateSourceHealth(
  spec: ExpectedIncidentSource,
  obs: SourceCheckpointObservation | undefined,
  nowMs: number,
): IncidentSourceHealth {
  if (!obs || (obs.lastCheckAt === null && obs.lastSuccessAt === null)) {
    return {
      sourceId: spec.sourceId,
      sourceClass: spec.sourceClass,
      state: 'failed',
      lastCheckAt: 0,
      lastSuccessAt: 0,
      lastUsableContentAt: 0,
      lagMs: -1,
      consecutiveFailures: obs?.consecutiveFailures ?? 1,
      infrequentNoticeSource: spec.infrequentNoticeSource,
      freshnessBudgetMs: spec.contentFreshnessBudgetMs,
      detail: 'No successful source check recorded',
    };
  }

  const lastCheckAt = obs.lastCheckAt ?? obs.lastSuccessAt ?? 0;
  const lastSuccessAt = obs.lastSuccessAt ?? 0;
  const lastUsableContentAt = obs.lastUsableContentAt ?? 0;
  const checkAgeMs = lastSuccessAt > 0 ? Math.max(0, nowMs - lastSuccessAt) : Number.POSITIVE_INFINITY;
  const contentAgeMs = lastUsableContentAt > 0 ? Math.max(0, nowMs - lastUsableContentAt) : Number.POSITIVE_INFINITY;
  const lagMs = lastUsableContentAt > 0 ? Math.max(0, nowMs - lastUsableContentAt) : -1;

  if (obs.consecutiveFailures > 0 || lastSuccessAt <= 0) {
    return {
      sourceId: spec.sourceId,
      sourceClass: spec.sourceClass,
      state: 'failed',
      lastCheckAt,
      lastSuccessAt,
      lastUsableContentAt,
      lagMs,
      consecutiveFailures: Math.max(1, obs.consecutiveFailures),
      infrequentNoticeSource: spec.infrequentNoticeSource,
      freshnessBudgetMs: spec.contentFreshnessBudgetMs,
      detail: obs.lastErrorCode
        ? `Source fetch failing (${obs.lastErrorCode})`
        : 'Source fetch failing',
    };
  }

  if (checkAgeMs > spec.checkBudgetMs) {
    return {
      sourceId: spec.sourceId,
      sourceClass: spec.sourceClass,
      state: 'stale',
      lastCheckAt,
      lastSuccessAt,
      lastUsableContentAt,
      lagMs,
      consecutiveFailures: 0,
      infrequentNoticeSource: spec.infrequentNoticeSource,
      freshnessBudgetMs: spec.contentFreshnessBudgetMs,
      detail: `Last successful check exceeded ${Math.round(spec.checkBudgetMs / MINUTE_MS)}m budget`,
    };
  }

  if (lastUsableContentAt > 0 && contentAgeMs > spec.contentFreshnessBudgetMs) {
    return {
      sourceId: spec.sourceId,
      sourceClass: spec.sourceClass,
      state: 'stale',
      lastCheckAt,
      lastSuccessAt,
      lastUsableContentAt,
      lagMs,
      consecutiveFailures: 0,
      infrequentNoticeSource: spec.infrequentNoticeSource,
      freshnessBudgetMs: spec.contentFreshnessBudgetMs,
      detail: 'Recent check succeeded, but usable content is older than freshness budget',
    };
  }

  if (lastUsableContentAt === 0 && !spec.infrequentNoticeSource) {
    return {
      sourceId: spec.sourceId,
      sourceClass: spec.sourceClass,
      state: 'stale',
      lastCheckAt,
      lastSuccessAt,
      lastUsableContentAt: 0,
      lagMs: -1,
      consecutiveFailures: 0,
      infrequentNoticeSource: false,
      freshnessBudgetMs: spec.contentFreshnessBudgetMs,
      detail: 'Recent check succeeded, but no usable incident content has been observed yet',
    };
  }

  return {
    sourceId: spec.sourceId,
    sourceClass: spec.sourceClass,
    state: 'healthy',
    lastCheckAt,
    lastSuccessAt,
    lastUsableContentAt,
    lagMs,
    consecutiveFailures: 0,
    infrequentNoticeSource: spec.infrequentNoticeSource,
    freshnessBudgetMs: spec.contentFreshnessBudgetMs,
    detail: '',
  };
}

function aggregateSourceFreshness(
  sources: readonly IncidentSourceHealth[],
  nowMs: number,
): { lastSuccessfulCheckAt: number; lastUsableContentAt: number; measuredLagMs: number } {
  const continuous = sources.filter((s) => !s.infrequentNoticeSource);
  // Reduce across active continuous sources with min() so one fresh feed cannot
  // mask frozen siblings. Infrequent official notice feeds (e.g. CERT / DG ECHO)
  // are only used when no continuous source is present in the scope.
  const pool = continuous.length > 0 ? continuous : sources;
  if (pool.length === 0) {
    return { lastSuccessfulCheckAt: 0, lastUsableContentAt: 0, measuredLagMs: -1 };
  }

  const hasZeroCheckContinuous = continuous.length > 0 && continuous.some((s) => s.lastSuccessAt <= 0);
  const positiveChecks = pool.map((s) => s.lastSuccessAt).filter((ts) => ts > 0);
  const lastSuccessfulCheckAt = hasZeroCheckContinuous
    ? 0
    : positiveChecks.length > 0
      ? Math.min(...positiveChecks)
      : 0;

  const hasZeroBasisContinuous = continuous.length > 0 && continuous.some((s) => s.lastUsableContentAt <= 0);
  const positiveContent = pool.map((s) => s.lastUsableContentAt).filter((ts) => ts > 0);
  const lastUsableContentAt = hasZeroBasisContinuous
    ? 0
    : positiveContent.length > 0
      ? Math.min(...positiveContent)
      : 0;

  const measuredLagMs = lastUsableContentAt > 0 ? Math.max(0, nowMs - lastUsableContentAt) : -1;
  return { lastSuccessfulCheckAt, lastUsableContentAt, measuredLagMs };
}

export function evaluateCountryCoverage(
  countryCode: string,
  observations: ReadonlyMap<string, SourceCheckpointObservation>,
  nowMs: number,
  categoriesFilter: readonly IncidentClass[] = [],
  catalog: readonly ExpectedIncidentSource[] = EXPECTED_INCIDENT_SOURCES,
): CountryIncidentCoverage {
  const code = countryCode.trim().toUpperCase();
  const isEu = EU27_COUNTRY_SET.has(code);
  const allExpected = expectedSourcesForCountry(code, catalog);
  const expected = categoriesFilter.length > 0
    ? allExpected.filter((src) => src.classes.some((c) => categoriesFilter.includes(c)))
    : allExpected;

  if (expected.length === 0) {
    return {
      countryCode: code,
      isEu27: isEu,
      supported: false,
      state: 'unsupported',
      expectedSources: 0,
      healthySources: 0,
      staleSources: 0,
      failedSources: 0,
      lastSuccessfulCheckAt: 0,
      lastUsableContentAt: 0,
      measuredLagMs: -1,
      missingIntervals: [],
      activeOutages: [],
      classCoverage: [],
      sources: [],
    };
  }

  function sourceHealth(spec: ExpectedIncidentSource, classes: readonly IncidentClass[]) {
    const obs = observations.get(spec.sourceId);
    if (!obs?.locatedByClass || !classes.length) return evaluateSourceHealth(spec, obs, nowMs);
    const { locatedByClass } = obs;
    const latest = Math.max(0, ...classes.filter(cls => spec.classes.includes(cls))
      .map(cls => locatedByClass.get(cls) ?? 0));
    return evaluateSourceHealth(spec, { ...obs, lastUsableContentAt: latest || null }, nowMs);
  }
  const sources = expected.map(spec => sourceHealth(spec, categoriesFilter));
  const healthySources = sources.filter((s) => s.state === 'healthy').length;
  const staleSources = sources.filter((s) => s.state === 'stale').length;
  const failedSources = sources.filter((s) => s.state === 'failed').length;
  const activeOutages = sources.filter((s) => s.state === 'failed').map((s) => s.sourceId);

  let state: 'healthy' | 'partial' | 'stale' | 'outage';
  if (healthySources === 0 && staleSources === 0) {
    state = 'outage';
  } else if (healthySources === 0 && staleSources > 0) {
    state = 'stale';
  } else if (failedSources > 0 || staleSources > 0) {
    state = 'partial';
  } else {
    state = 'healthy';
  }

  const missingIntervals: IncidentTimeInterval[] = [];
  for (const src of sources) {
    const obs = observations.get(src.sourceId);
    if (obs?.missingIntervals) {
      for (const interval of obs.missingIntervals) {
        missingIntervals.push(interval);
      }
    }
  }
  const { lastSuccessfulCheckAt, lastUsableContentAt, measuredLagMs } = aggregateSourceFreshness(sources, nowMs);

  const classMap = new Map<
    IncidentClass,
    { expected: number; healthy: number; stale: number; sources: IncidentSourceHealth[] }
  >();
  for (const cls of categoriesFilter) {
    classMap.set(cls, { expected: 0, healthy: 0, stale: 0, sources: [] });
  }
  for (let i = 0; i < expected.length; i++) {
    const spec = expected[i]!;
    for (const cls of spec.classes) {
      if (categoriesFilter.length > 0 && !categoriesFilter.includes(cls)) continue;
      const health = sourceHealth(spec, [cls]);
      const entry = classMap.get(cls) ?? { expected: 0, healthy: 0, stale: 0, sources: [] };
      entry.expected += 1;
      if (health.state === 'healthy') entry.healthy += 1;
      if (health.state === 'stale') entry.stale += 1;
      entry.sources.push(health);
      classMap.set(cls, entry);
    }
  }

  let hasUnsupportedRequestedClass = false;
  const classCoverage: IncidentClassCoverage[] = [...classMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([incidentClass, entry]) => {
      let clsState: string;
      if (entry.expected === 0) {
        clsState = 'unsupported';
        hasUnsupportedRequestedClass = true;
      } else if (entry.healthy === 0 && entry.stale === 0) clsState = 'outage';
      else if (entry.healthy === 0 && entry.stale > 0) clsState = 'stale';
      else if (entry.healthy < entry.expected) clsState = 'partial';
      else clsState = 'healthy';
      const classFreshness = aggregateSourceFreshness(entry.sources, nowMs);
      return {
        incidentClass,
        state: clsState,
        expectedSources: entry.expected,
        healthySources: entry.healthy,
        lastUsableContentAt: classFreshness.lastUsableContentAt,
      };
    });

  if (hasUnsupportedRequestedClass && state === 'healthy') {
    state = 'partial';
  }

  return {
    countryCode: code,
    isEu27: isEu,
    supported: true,
    state,
    expectedSources: expected.length,
    healthySources,
    staleSources,
    failedSources,
    lastSuccessfulCheckAt,
    lastUsableContentAt,
    measuredLagMs,
    missingIntervals,
    activeOutages,
    classCoverage,
    sources,
  };
}

export function buildCoverageBreakdown(
  requestedCountries: readonly string[] | null,
  euOnly: boolean,
  categoriesFilter: readonly IncidentClass[],
  observations: ReadonlyMap<string, SourceCheckpointObservation>,
  filteredOut: FilteredOutSummary,
  nowMs: number,
  storeUnavailable: boolean,
  catalog: readonly ExpectedIncidentSource[] = EXPECTED_INCIDENT_SOURCES,
): { summary: IncidentCoverageSummary; countries: CountryIncidentCoverage[]; upstreamUnavailable: boolean } {
  const targetCountries = requestedCountries !== null
    ? requestedCountries
    : euOnly
      ? EU27_COUNTRY_CODES
      : EU27_COUNTRY_CODES;

  const countries = targetCountries.map((code) =>
    evaluateCountryCoverage(code, observations, nowMs, categoriesFilter, catalog),
  );

  if (storeUnavailable) {
    return {
      summary: {
        state: 'outage',
        degradedCountries: countries.filter((c) => c.supported).map((c) => c.countryCode),
        unsupportedCountries: countries.filter((c) => !c.supported).map((c) => c.countryCode),
        expectedSourceCount: countries.reduce((acc, c) => acc + c.expectedSources, 0),
        healthySourceCount: 0,
        staleSourceCount: 0,
        activeOutageCount: countries.reduce((acc, c) => acc + Math.max(1, c.expectedSources), 0),
        lastSuccessfulCheckAt: 0,
        lastUsableObservationAt: 0,
        measuredLagMs: -1,
        filteredOut,
        detail: 'Incident store or revocation registry is unavailable; results cannot be trusted as quiet',
      },
      countries: countries.map((c) =>
        c.supported ? { ...c, state: 'outage', healthySources: 0 } : c,
      ),
      upstreamUnavailable: true,
    };
  }

  const unsupportedCountries = countries.filter((c) => !c.supported).map((c) => c.countryCode);
  const supported = countries.filter((c) => c.supported);
  const degradedCountries = supported
    .filter((c) => c.state !== 'healthy')
    .map((c) => c.countryCode);

  // Deduplicate source counts across countries (e.g. EU-wide source counts once in summary).
  const uniqueSources = new Map<string, IncidentSourceHealth>();
  for (const country of supported) {
    for (const src of country.sources) {
      if (!uniqueSources.has(src.sourceId)) {
        uniqueSources.set(src.sourceId, src);
      }
    }
  }
  const sourceList = [...uniqueSources.values()];
  const expectedSourceCount = sourceList.length;
  const healthySourceCount = sourceList.filter((s) => s.state === 'healthy').length;
  const staleSourceCount = sourceList.filter((s) => s.state === 'stale').length;
  const activeOutageCount = sourceList.filter((s) => s.state === 'failed').length;

  const {
    lastSuccessfulCheckAt,
    lastUsableContentAt: lastUsableObservationAt,
    measuredLagMs,
  } = aggregateSourceFreshness(sourceList, nowMs);

  const hasUnsupportedRequestedClass = supported.some((c) =>
    c.classCoverage.some((cc) => cc.state === 'unsupported'),
  );

  let state: 'healthy' | 'partial' | 'stale' | 'outage' | 'unsupported';
  let detail = '';
  if (supported.length === 0) {
    state = 'unsupported';
    detail = unsupportedCountries.length > 0
      ? `Requested geography is not currently supported (${unsupportedCountries.join(', ')})`
      : 'No supported countries matched the requested geographic scope';
  } else if (healthySourceCount === 0 && staleSourceCount === 0) {
    state = 'outage';
    detail = 'All expected incident providers for the requested scope are currently failing';
  } else if (healthySourceCount === 0 && staleSourceCount > 0) {
    state = 'stale';
    detail = 'Serving cached records older than the source freshness budget';
  } else if (
    activeOutageCount > 0
    || staleSourceCount > 0
    || unsupportedCountries.length > 0
    || hasUnsupportedRequestedClass
  ) {
    state = 'partial';
    const parts: string[] = [];
    if (activeOutageCount > 0) parts.push(`${activeOutageCount} source outage(s)`);
    if (staleSourceCount > 0) parts.push(`${staleSourceCount} stale source(s)`);
    if (unsupportedCountries.length > 0) parts.push(`unsupported: ${unsupportedCountries.join(', ')}`);
    if (hasUnsupportedRequestedClass) parts.push('unsupported requested incident class(es)');
    detail = `Partial coverage: ${parts.join('; ')}`;
  } else {
    state = 'healthy';
  }

  return {
    summary: {
      state,
      degradedCountries,
      unsupportedCountries,
      expectedSourceCount,
      healthySourceCount,
      staleSourceCount,
      activeOutageCount,
      lastSuccessfulCheckAt,
      lastUsableObservationAt,
      measuredLagMs,
      filteredOut,
      detail,
    },
    countries,
    upstreamUnavailable: state === 'outage',
  };
}
