import type {
  GetInvestigationRequest,
  GetInvestigationResponse,
  InvestigationsServiceHandler,
  ServerContext,
} from '../../../../src/generated/server/worldmonitor/investigations/v1/service_server';
import {
  INVESTIGATIONS_DETAIL_KEY_PREFIX,
  assertValidInvestigationId,
  projectInvestigationRecord,
  projectSensorSummary,
  projectTripwireSummary,
  queryConvexInvestigations,
  readRawRedisSeed,
} from '../../../_shared/investigations-client';

function buildDetailResponse(detail: unknown): GetInvestigationResponse | null {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return null;
  const record = detail as {
    investigation?: unknown;
    tripwire?: unknown;
    sensor?: unknown;
  };
  const investigation = projectInvestigationRecord(record.investigation);
  if (!investigation) return null;
  return {
    investigation,
    tripwire: projectTripwireSummary(record.tripwire),
    sensor: projectSensorSummary(record.sensor),
    dataAvailable: true,
    unavailable: false,
  };
}

export const getInvestigation: InvestigationsServiceHandler['getInvestigation'] = async (
  _ctx: ServerContext,
  req: GetInvestigationRequest,
): Promise<GetInvestigationResponse> => {
  const investigationId = assertValidInvestigationId(req.investigationId);
  const cached = await readRawRedisSeed(`${INVESTIGATIONS_DETAIL_KEY_PREFIX}${investigationId}`);
  const fromCache = buildDetailResponse(cached);
  if (fromCache) return fromCache;

  const convexResult = await queryConvexInvestigations({ investigationId });
  if (!convexResult) {
    return {
      dataAvailable: false,
      unavailable: true,
    };
  }

  const fromConvex = buildDetailResponse(convexResult.detail);
  if (!fromConvex) {
    return {
      dataAvailable: false,
      unavailable: false,
    };
  }
  return fromConvex;
};
