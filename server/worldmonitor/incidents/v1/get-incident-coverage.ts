import type {
  FilteredOutSummary,
  GetIncidentCoverageRequest,
  GetIncidentCoverageResponse,
  IncidentsServiceHandler,
  ServerContext,
} from '../../../../src/generated/server/worldmonitor/incidents/v1/service_server';
import { markNoCacheResponse } from '../../../_shared/response-headers';
import { buildCoverageBreakdown, EXPECTED_INCIDENT_SOURCES } from './coverage';
import { parseChangeFilter } from './filters';
import { getIncidentDataSource, type IncidentDataSource } from './store';

export async function executeGetIncidentCoverage(
  req: GetIncidentCoverageRequest,
  opts: {
    nowMs?: number;
    dataSource?: IncidentDataSource;
  } = {},
): Promise<GetIncidentCoverageResponse> {
  const nowMs = opts.nowMs ?? Date.now();
  const dataSource = opts.dataSource ?? getIncidentDataSource();

  const filter = parseChangeFilter({
    euOnly: req.euOnly,
    countries: req.countries,
    categories: req.categories,
  });

  const snapshot = await dataSource.loadSnapshot(nowMs, { includeRecords: false });
  const emptyFilteredOut: FilteredOutSummary = {
    restrictedRights: 0,
    revoked: 0,
    unknownLocation: 0,
    approximateLocation: 0,
  };

  const targetCountries = filter.countries.length > 0
    ? (filter.euOnly ? filter.effectiveCountries : filter.countries)
    : filter.effectiveCountries;

  const { summary, countries, upstreamUnavailable } = buildCoverageBreakdown(
    targetCountries,
    filter.euOnly,
    filter.categories,
    snapshot.sourceObservations,
    emptyFilteredOut,
    nowMs,
    snapshot.storeUnavailable,
    snapshot.expectedSources ?? EXPECTED_INCIDENT_SOURCES,
  );

  return {
    summary,
    countries,
    generatedAt: nowMs,
    upstreamUnavailable,
  };
}

export const getIncidentCoverage: IncidentsServiceHandler['getIncidentCoverage'] = async (
  ctx: ServerContext,
  req: GetIncidentCoverageRequest,
): Promise<GetIncidentCoverageResponse> => {
  const response = await executeGetIncidentCoverage(req);
  if (response.upstreamUnavailable || response.summary?.state !== 'healthy') {
    markNoCacheResponse(ctx.request);
  }
  return response;
};
