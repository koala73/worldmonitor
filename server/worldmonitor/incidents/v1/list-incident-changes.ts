import type {
  FilteredOutSummary,
  IncidentsServiceHandler,
  ListIncidentChangesRequest,
  ListIncidentChangesResponse,
  ServerContext,
} from '../../../../src/generated/server/worldmonitor/incidents/v1/service_server';
import { markNoCacheResponse } from '../../../_shared/response-headers';
import type { IncidentRecord } from '../schema';
import { buildCoverageBreakdown, EXPECTED_INCIDENT_SOURCES } from './coverage';
import { computeIncidentChanges, verifySyncCheckpoint } from './cursors';
import {
  isRecordRevoked,
  isRecordRightsPermitted,
  parseChangeFilter,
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

export async function executeListIncidentChanges(
  req: ListIncidentChangesRequest,
  opts: {
    nowMs?: number;
    accessScope?: AccessScope;
    dataSource?: IncidentDataSource;
  } = {},
): Promise<ListIncidentChangesResponse> {
  const nowMs = opts.nowMs ?? Date.now();
  const accessScope = opts.accessScope ?? resolveAccessScope();
  const dataSource = opts.dataSource ?? getIncidentDataSource();

  const filter = parseChangeFilter(req);
  const checkpoint = await verifySyncCheckpoint(req.checkpoint, filter, accessScope, nowMs);

  const snapshot = await dataSource.loadSnapshot(nowMs);
  const deduped = new Map<string, IncidentRecord>();
  for (const record of snapshot.records) {
    const existing = deduped.get(record.id);
    if (!existing || record.revision > existing.revision || record.timestamps.updatedAt > existing.timestamps.updatedAt) {
      deduped.set(record.id, record);
    }
  }
  const allRecords = [...deduped.values()];

  const filteredOut: FilteredOutSummary = {
    restrictedRights: 0,
    revoked: 0,
    unknownLocation: 0,
    approximateLocation: 0,
  };
  for (const record of allRecords) {
    if (isRecordRevoked(record, snapshot.revokedUrls)) {
      filteredOut.revoked += 1;
    } else if (!isRecordRightsPermitted(record, accessScope, snapshot.restrictedIncidentIds)) {
      filteredOut.restrictedRights += 1;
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
    allRecords,
    snapshot.retentionDays,
    snapshot.unavailableIntervals,
    nowMs,
  );

  if (snapshot.storeUnavailable) {
    return {
      changes: [],
      nextCheckpoint: req.checkpoint,
      hasMore: false,
      caughtUp: false,
      snapshotAt: nowMs,
      retention,
      coverage,
      upstreamUnavailable: true,
    };
  }

  const result = await computeIncidentChanges(
    allRecords,
    checkpoint,
    filter,
    accessScope,
    snapshot.revokedUrls,
    snapshot.restrictedIncidentIds,
    (rec) => toProtoIncident(rec, snapshot.revokedUrls),
    nowMs,
  );

  return {
    changes: result.changes,
    nextCheckpoint: result.nextCheckpoint,
    hasMore: result.hasMore,
    caughtUp: result.caughtUp,
    snapshotAt: result.snapshotAt,
    retention,
    coverage,
    upstreamUnavailable,
  };
}

export const listIncidentChanges: IncidentsServiceHandler['listIncidentChanges'] = async (
  ctx: ServerContext,
  req: ListIncidentChangesRequest,
): Promise<ListIncidentChangesResponse> => {
  validateRadiusQuery(ctx.request);
  markNoCacheResponse(ctx.request);
  return executeListIncidentChanges(req, {
    accessScope: resolveAccessScope(ctx.request),
  });
};
