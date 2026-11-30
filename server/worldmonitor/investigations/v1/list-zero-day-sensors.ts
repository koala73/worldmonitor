import type {
  InvestigationsServiceHandler,
  ListZeroDaySensorsRequest,
  ListZeroDaySensorsResponse,
  ServerContext,
} from '../../../../src/generated/server/worldmonitor/investigations/v1/service_server';
import {
  INVESTIGATIONS_SENSORS_KEY,
  clampListLimit,
  normalizeSensorStatusFilter,
  projectSensorSummary,
  queryConvexInvestigations,
  readRawRedisSeed,
} from '../../../_shared/investigations-client';

function filterSensors(rawList: unknown, status: string, limit: number) {
  if (!Array.isArray(rawList)) return [];
  const items = [];
  for (const rawItem of rawList) {
    const summary = projectSensorSummary(rawItem);
    if (!summary) continue;
    if (status && summary.status !== status) continue;
    items.push(summary);
    if (items.length >= limit) break;
  }
  return items;
}

export const listZeroDaySensors: InvestigationsServiceHandler['listZeroDaySensors'] = async (
  _ctx: ServerContext,
  req: ListZeroDaySensorsRequest,
): Promise<ListZeroDaySensorsResponse> => {
  const status = normalizeSensorStatusFilter(req.status);
  const limit = clampListLimit(req.limit);

  const cached = await readRawRedisSeed(INVESTIGATIONS_SENSORS_KEY) as {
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
