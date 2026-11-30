import type {
  GetInvestigationRequest,
  GetInvestigationResponse,
  InvestigationsServiceHandler,
  ServerContext,
} from '../../../../src/generated/server/worldmonitor/investigations/v1/service_server';
import { getCachedJson, setCachedJson } from '../../../_shared/redis';
import { isRecord } from '../../../_shared/cache-contract';
import {
  INVESTIGATIONS_DETAIL_KEY_PREFIX,
  INVESTIGATIONS_TALLIES_KEY_PREFIX,
  INVESTIGATIONS_TALLIES_TTL_SECONDS,
  assertValidInvestigationId,
  projectPublicInvestigationRecord,
  projectSensorSummary,
  projectTripwireSummary,
  projectVoteTallies,
  queryConvexInvestigations,
} from '../../../_shared/investigations-client';

function buildPublicDetailResponse(
  detail: unknown,
  overrideTallies?: unknown,
): GetInvestigationResponse | null {
  if (!isRecord(detail)) return null;
  const investigation = projectPublicInvestigationRecord(detail.investigation);
  if (!investigation) return null;
  const voteTallies = projectVoteTallies(overrideTallies) ?? projectVoteTallies(detail.voteTallies);
  return {
    investigation,
    tripwire: projectTripwireSummary(detail.tripwire),
    sensor: projectSensorSummary(detail.sensor),
    voteTallies,
    dataAvailable: true,
    unavailable: false,
  };
}

export const getInvestigation: InvestigationsServiceHandler['getInvestigation'] = async (
  _ctx: ServerContext,
  req: GetInvestigationRequest,
): Promise<GetInvestigationResponse> => {
  const investigationId = assertValidInvestigationId(req.investigationId);
  const [cached, cachedTallies] = await Promise.all([
    getCachedJson(`${INVESTIGATIONS_DETAIL_KEY_PREFIX}${investigationId}`, true),
    getCachedJson(`${INVESTIGATIONS_TALLIES_KEY_PREFIX}${investigationId}`),
  ]);
  if (cached !== null) {
    let resolvedTallies = projectVoteTallies(cachedTallies);
    if (!resolvedTallies && (!isRecord(cached) || !projectVoteTallies(cached.voteTallies))) {
      const convexTalliesRes = await queryConvexInvestigations({ investigationId });
      const liveTallies = isRecord(convexTalliesRes?.detail)
        ? projectVoteTallies(convexTalliesRes.detail.voteTallies)
        : undefined;
      if (liveTallies) {
        resolvedTallies = liveTallies;
        void setCachedJson(
          `${INVESTIGATIONS_TALLIES_KEY_PREFIX}${investigationId}`,
          liveTallies,
          INVESTIGATIONS_TALLIES_TTL_SECONDS,
        );
      }
    }
    return buildPublicDetailResponse(cached, resolvedTallies) ?? {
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

  return buildPublicDetailResponse(convexResult.detail, cachedTallies) ?? {
    dataAvailable: false,
    unavailable: false,
  };
};
