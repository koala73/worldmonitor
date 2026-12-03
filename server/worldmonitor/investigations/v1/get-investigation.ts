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
  cacheVoteTallies,
  newerVoteTallies,
  projectRevisionedVoteTallies,
  projectPublicInvestigationRecord,
  projectSensorSummary,
  projectTripwireSummary,
  projectVoteTallies,
  queryConvexInvestigations,
  readCachedVoteTallies,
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
    readCachedVoteTallies(investigationId).catch(() => undefined),
  ]);
  if (cached !== null) {
    let resolvedTallies = cachedTallies?.tallies;
    if (!resolvedTallies && (!isRecord(cached) || !projectVoteTallies(cached.voteTallies))) {
      const convexTalliesRes = await queryConvexInvestigations({ investigationId });
      const rawLiveTallies = isRecord(convexTalliesRes?.detail)
        ? convexTalliesRes.detail.voteTallies
        : undefined;
      const liveTallies = projectVoteTallies(rawLiveTallies);
      if (liveTallies) {
        resolvedTallies = liveTallies;
        void cacheVoteTallies(investigationId, rawLiveTallies).catch(() => undefined);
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

  // Cached tallies win only when they are newer than the live Convex read.
  const liveDetail = isRecord(convexResult.detail) ? convexResult.detail : undefined;
  const newest = newerVoteTallies(
    projectRevisionedVoteTallies(liveDetail?.voteTallies),
    cachedTallies,
  );
  return buildPublicDetailResponse(convexResult.detail, newest?.tallies) ?? {
    dataAvailable: false,
    unavailable: false,
  };
};
