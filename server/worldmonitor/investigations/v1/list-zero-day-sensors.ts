import type {
  InvestigationsServiceHandler,
  ListZeroDaySensorsRequest,
  ListZeroDaySensorsResponse,
  ServerContext,
} from '../../../../src/generated/server/worldmonitor/investigations/v1/service_server';
import { getCachedJson } from '../../../_shared/redis';
import {
  INVESTIGATIONS_SENSORS_KEY,
  clampListLimit,
  collectBounded,
  normalizeSensorStatusFilter,
  projectSensorSummary,
  queryConvexInvestigations,
} from '../../../_shared/investigations-client';

function filterSensors(rawList: unknown, status: string, limit: number) {
  return collectBounded(rawList, limit, (rawItem) => {
    const summary = projectSensorSummary(rawItem);
    if (!summary) return undefined;
    if (status && summary.status !== status) return undefined;
    return summary;
  });
}

export const listZeroDaySensors: InvestigationsServiceHandler['listZeroDaySensors'] = async (
  _ctx: ServerContext,
  req: ListZeroDaySensorsRequest,
): Promise<ListZeroDaySensorsResponse> => {
  const status = normalizeSensorStatusFilter(req.status);
  const limit = clampListLimit(req.limit);

  const cached = await getCachedJson(INVESTIGATIONS_SENSORS_KEY, true) as {
    sensors?: unknown;
    fetchedAt?: unknown;
  } | null;

  if (cached && Array.isArray(cached.sensors)) {
    return {
      sensors: filterSensors(cached.sensors, status, limit),
      fetchedAt: typeof cached.fetchedAt === 'number' && Number.isFinite(cached.fetchedAt)
        ? cached.fetchedAt
        : 0,
      dataAvailable: true,
      unavailable: false,
    };
  }

  const convexResult = await queryConvexInvestigations({
    kind: 'sensors',
    ...(status ? { status } : {}),
    limit,
  });

  if (!convexResult || !Array.isArray(convexResult.sensors)) {
    return {
      sensors: [],
      fetchedAt: 0,
      dataAvailable: false,
      unavailable: true,
    };
  }

  return {
    sensors: filterSensors(convexResult.sensors, status, limit),
    fetchedAt: Date.now(),
    dataAvailable: true,
    unavailable: false,
  };
};
