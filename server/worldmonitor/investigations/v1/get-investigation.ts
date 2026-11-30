import type {
  GetInvestigationRequest,
  GetInvestigationResponse,
  InvestigationsServiceHandler,
  ServerContext,
} from '../../../../src/generated/server/worldmonitor/investigations/v1/service_server';
import { getCachedJson } from '../../../_shared/redis';
import { isRecord } from '../../../_shared/cache-contract';
import {
  INVESTIGATIONS_DETAIL_KEY_PREFIX,
  assertValidInvestigationId,
  projectPublicInvestigationRecord,
  projectSensorSummary,
  projectTripwireSummary,
  queryConvexInvestigations,
} from '../../../_shared/investigations-client';

function buildPublicDetailResponse(detail: unknown): GetInvestigationResponse | null {
  if (!isRecord(detail)) return null;
  const investigation = projectPublicInvestigationRecord(detail.investigation);
  if (!investigation) return null;
  return {
    investigation,
    tripwire: projectTripwireSummary(detail.tripwire),
    sensor: projectSensorSummary(detail.sensor),
    dataAvailable: true,
    unavailable: false,
  };
}

export const getInvestigation: InvestigationsServiceHandler['getInvestigation'] = async (
  _ctx: ServerContext,
  req: GetInvestigationRequest,
): Promise<GetInvestigationResponse> => {
  const investigationId = assertValidInvestigationId(req.investigationId);
  const cached = await getCachedJson(`${INVESTIGATIONS_DETAIL_KEY_PREFIX}${investigationId}`, true);
  if (cached !== null) {
    return buildPublicDetailResponse(cached) ?? {
      dataAvailable: false,
      unavailable: false,
    };
  }

  const convexResult = await queryConvexInvestigations({ investigationId });
  if (!convexResult) {
    return {
      dataAvailable: false,
      unavailable: true,
    };
  }

  return buildPublicDetailResponse(convexResult.detail) ?? {
    dataAvailable: false,
    unavailable: false,
  };
};
