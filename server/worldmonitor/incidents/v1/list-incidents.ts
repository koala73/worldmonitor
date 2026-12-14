import type {
  FilteredOutSummary,
  IncidentsServiceHandler,
  ListIncidentsRequest,
  ListIncidentsResponse,
  ServerContext,
} from '../../../../src/generated/server/worldmonitor/incidents/v1/service_server';
import { markNoCacheResponse } from '../../../_shared/response-headers';
import type { IncidentRecord } from '../schema';
import { buildCoverageBreakdown, EXPECTED_INCIDENT_SOURCES } from './coverage';
import { decodeSnapshotCursor, paginateIncidentsSnapshot, verifySnapshotCursor } from './cursors';
import {
  matchIncident,
  parseListIncidentsFilter,
  resolveAccessScope,
  validateRadiusQuery,
  type AccessScope,
} from './filters';
import {
  computeRetentionMeta,
  getIncidentDataSource,
  toProtoIncident,
  type IncidentDataSource,
} from './store';

export async function executeListIncidents(
  req: ListIncidentsRequest,
  opts: {
    nowMs?: number;
    accessScope?: AccessScope;
    dataSource?: IncidentDataSource;
  } = {},
): Promise<ListIncidentsResponse> {
  const nowMs = opts.nowMs ?? Date.now();
  const accessScope = opts.accessScope ?? resolveAccessScope();
  const dataSource = opts.dataSource ?? getIncidentDataSource();

  const decodedCursor = req.cursor ? await decodeSnapshotCursor(req.cursor) : null;
  const effectiveReq: ListIncidentsRequest = decodedCursor
    ? {
        ...req,
        from: req.from && req.from > 0 ? req.from : decodedCursor.fromMs,
        to: req.to && req.to > 0 ? req.to : decodedCursor.toMs,
      }
    : req;

  const parsedFilter = parseListIncidentsFilter(effectiveReq, nowMs);
  const filter = decodedCursor
    ? {
        ...parsedFilter,
        hasExplicitFrom: req.from && req.from > 0 ? true : decodedCursor.hasExplicitFrom,
        hasExplicitTo: req.to && req.to > 0 ? true : decodedCursor.hasExplicitTo,
      }
    : parsedFilter;
  const activeCursor = decodedCursor
    ? await verifySnapshotCursor(decodedCursor, filter, accessScope, nowMs)
    : null;

  const snapshot = await dataSource.loadSnapshot(nowMs);
  const filteredOut: FilteredOutSummary = {
    restrictedRights: 0,
    revoked: 0,
    unknownLocation: 0,
    approximateLocation: 0,
  };

  // Deduplicate by incident id so every map query returns each incident at most once.
  const deduped = new Map<string, IncidentRecord>();
  for (const record of snapshot.records) {
    const existing = deduped.get(record.id);
    if (!existing || record.revision > existing.revision || record.timestamps.updatedAt > existing.timestamps.updatedAt) {
      deduped.set(record.id, record);
    }
  }

  const matched: IncidentRecord[] = [];
  if (!snapshot.storeUnavailable) {
    for (const record of deduped.values()) {
      const result = matchIncident(
        record,
        filter,
        accessScope,
        snapshot.revokedUrls,
        snapshot.restrictedIncidentIds,
      );
      if (result.matched) {
        matched.push(record);
      } else if (result.reason === 'restricted_rights') {
        filteredOut.restrictedRights += 1;
      } else if (result.reason === 'revoked') {
        filteredOut.revoked += 1;
      } else if (result.reason === 'unknown_location') {
        filteredOut.unknownLocation += 1;
      } else if (result.reason === 'approximate_location') {
        filteredOut.approximateLocation += 1;
      }
    }
  }

  const coverageCountries = filter.countries.length > 0
    ? (filter.euOnly ? filter.effectiveCountries : filter.countries)
    : filter.effectiveCountries;

  const { summary: coverage, upstreamUnavailable } = buildCoverageBreakdown(
    coverageCountries,
    filter.euOnly,
    filter.categories,
    snapshot.sourceObservations,
    filteredOut,
    nowMs,
    snapshot.storeUnavailable,
    snapshot.expectedSources ?? EXPECTED_INCIDENT_SOURCES,
  );

  const retention = computeRetentionMeta(
    [...deduped.values()],
    snapshot.retentionDays,
    snapshot.unavailableIntervals,
    nowMs,
  );

  if (snapshot.storeUnavailable) {
    return {
      incidents: [],
      nextCursor: '',
      syncCheckpoint: '',
      snapshotAt: nowMs,
      totalMatched: 0,
      hasMore: false,
      retention,
      coverage,
      upstreamUnavailable: true,
    };
  }

  const page = await paginateIncidentsSnapshot(matched, filter, accessScope, nowMs, activeCursor, snapshot.revokedUrls);

  return {
    incidents: page.pageRecords.map((rec) => toProtoIncident(rec, snapshot.revokedUrls)),
    nextCursor: page.nextCursor,
    syncCheckpoint: page.syncCheckpoint,
    snapshotAt: page.snapshotAt,
    totalMatched: page.totalMatched,
    hasMore: page.hasMore,
    retention,
    coverage,
    upstreamUnavailable,
  };
}

export const listIncidents: IncidentsServiceHandler['listIncidents'] = async (
  ctx: ServerContext,
  req: ListIncidentsRequest,
): Promise<ListIncidentsResponse> => {
  validateRadiusQuery(ctx.request);
  const response = await executeListIncidents(req, {
    accessScope: resolveAccessScope(ctx.request),
  });
  if (response.upstreamUnavailable || response.coverage?.state !== 'healthy') {
    markNoCacheResponse(ctx.request);
  }
  return response;
};
