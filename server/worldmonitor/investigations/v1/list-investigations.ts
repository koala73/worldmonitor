import type {
  InvestigationsServiceHandler,
  ListInvestigationsRequest,
  ListInvestigationsResponse,
  ServerContext,
} from '../../../../src/generated/server/worldmonitor/investigations/v1/service_server';
import {
  INVESTIGATIONS_INDEX_KEY,
  clampListLimit,
  normalizeCountryIso2Filter,
  normalizeInvestigationStatusFilter,
  projectInvestigationRecord,
  queryConvexInvestigations,
  readRawRedisSeed,
} from '../../../_shared/investigations-client';

function filterInvestigations(
  rawList: unknown,
  status: string,
  countryIso2: string,
  limit: number,
) {
  if (!Array.isArray(rawList)) return [];
  const items = [];
  for (const rawItem of rawList) {
    const record = projectInvestigationRecord(rawItem);
    if (!record) continue;
    if (status && record.status !== status) continue;
    if (countryIso2 && record.countryIso2 !== countryIso2) continue;
    items.push(record);
    if (items.length >= limit) break;
  }
  return items;
}

export const listInvestigations: InvestigationsServiceHandler['listInvestigations'] = async (
  _ctx: ServerContext,
  req: ListInvestigationsRequest,
): Promise<ListInvestigationsResponse> => {
  const status = normalizeInvestigationStatusFilter(req.status);
  const countryIso2 = normalizeCountryIso2Filter(req.countryIso2);
  const limit = clampListLimit(req.limit);

  const cached = await readRawRedisSeed(INVESTIGATIONS_INDEX_KEY) as {
    investigations?: unknown;
    fetchedAt?: unknown;
  } | null;

  if (cached && Array.isArray(cached.investigations)) {
    return {
      investigations: filterInvestigations(cached.investigations, status, countryIso2, limit),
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
    investigations: filterInvestigations(convexResult.investigations, status, countryIso2, limit),
    fetchedAt: Date.now(),
    dataAvailable: true,
    unavailable: false,
  };
};
