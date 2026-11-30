import type {
  InvestigationsServiceHandler,
  ListInvestigationsRequest,
  ListInvestigationsResponse,
  ServerContext,
} from '../../../../src/generated/server/worldmonitor/investigations/v1/service_server';
import { getCachedJson } from '../../../_shared/redis';
import {
  INVESTIGATIONS_INDEX_KEY,
  clampListLimit,
  collectBounded,
  normalizeCountryIso2Filter,
  normalizePublicInvestigationStatusFilter,
  projectPublicInvestigationRecord,
  queryConvexInvestigations,
} from '../../../_shared/investigations-client';

function filterPublicInvestigations(
  rawList: unknown,
  status: string,
  countryIso2: string,
  limit: number,
) {
  if (status === '__non_public__') return [];
  return collectBounded(rawList, limit, (rawItem) => {
    const record = projectPublicInvestigationRecord(rawItem);
    if (!record) return undefined;
    if (status && record.status !== status) return undefined;
    if (countryIso2 && record.countryIso2 !== countryIso2) return undefined;
    return record;
  });
}

export const listInvestigations: InvestigationsServiceHandler['listInvestigations'] = async (
  _ctx: ServerContext,
  req: ListInvestigationsRequest,
): Promise<ListInvestigationsResponse> => {
  const status = normalizePublicInvestigationStatusFilter(req.status);
  const countryIso2 = normalizeCountryIso2Filter(req.countryIso2);
  const limit = clampListLimit(req.limit);

  if (status === '__non_public__') {
    return {
      investigations: [],
      fetchedAt: Date.now(),
      dataAvailable: true,
      unavailable: false,
    };
  }

  const cached = await getCachedJson(INVESTIGATIONS_INDEX_KEY, true) as {
    investigations?: unknown;
    fetchedAt?: unknown;
  } | null;

  if (cached && Array.isArray(cached.investigations)) {
    return {
      investigations: filterPublicInvestigations(cached.investigations, status, countryIso2, limit),
      fetchedAt: typeof cached.fetchedAt === 'number' && Number.isFinite(cached.fetchedAt)
        ? cached.fetchedAt
        : 0,
      dataAvailable: true,
      unavailable: false,
    };
  }

  const convexResult = await queryConvexInvestigations({
    ...(status ? { status } : {}),
    ...(countryIso2 ? { countryIso2 } : {}),
    publicOnly: true,
    limit,
  });

  if (!convexResult || !Array.isArray(convexResult.investigations)) {
    return {
      investigations: [],
      fetchedAt: 0,
      dataAvailable: false,
      unavailable: true,
    };
  }

  return {
    investigations: filterPublicInvestigations(convexResult.investigations, status, countryIso2, limit),
    fetchedAt: Date.now(),
    dataAvailable: true,
    unavailable: false,
  };
};
