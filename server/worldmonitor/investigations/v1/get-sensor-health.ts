import type {
  GetSensorHealthRequest,
  GetSensorHealthResponse,
  InvestigationsServiceHandler,
  ServerContext,
} from '../../../../src/generated/server/worldmonitor/investigations/v1/service_server';
import { getCachedJson } from '../../../_shared/redis';
import { isRecord } from '../../../_shared/cache-contract';
import {
  INVESTIGATIONS_SENSORS_KEY,
  INVESTIGATIONS_SENSOR_KEY_PREFIX,
  assertValidSensorId,
  projectSensorSummary,
  queryConvexInvestigations,
} from '../../../_shared/investigations-client';

function findSensorById(rawSensors: unknown[], sensorId: string) {
  for (const entry of rawSensors) {
    if (!isRecord(entry)) continue;
    const specId = isRecord(entry.spec) ? entry.spec.sensorId : undefined;
    if (entry.sensorId === sensorId || specId === sensorId) {
      return projectSensorSummary(entry);
    }
  }
  return undefined;
}

export const getSensorHealth: InvestigationsServiceHandler['getSensorHealth'] = async (
  _ctx: ServerContext,
  req: GetSensorHealthRequest,
): Promise<GetSensorHealthResponse> => {
  const sensorId = assertValidSensorId(req.sensorId);

  const direct = projectSensorSummary(
    await getCachedJson(`${INVESTIGATIONS_SENSOR_KEY_PREFIX}${sensorId}`, true),
  );
  if (direct) {
    return {
      sensor: direct,
      dataAvailable: true,
      unavailable: false,
    };
  }

  const cachedList = await getCachedJson(INVESTIGATIONS_SENSORS_KEY, true) as {
    sensors?: unknown;
  } | null;
  if (cachedList && Array.isArray(cachedList.sensors)) {
    const match = findSensorById(cachedList.sensors, sensorId);
    if (match) {
      return {
        sensor: match,
        dataAvailable: true,
        unavailable: false,
      };
    }
  }

  const convexResult = await queryConvexInvestigations({ sensorId });
  if (!convexResult) {
    return {
      dataAvailable: false,
      unavailable: true,
    };
  }

  let match: ReturnType<typeof projectSensorSummary>;
  if ('sensor' in convexResult) {
    match = projectSensorSummary(convexResult.sensor);
  } else if (Array.isArray(convexResult.sensors)) {
    match = findSensorById(convexResult.sensors, sensorId);
  } else {
    return {
      dataAvailable: false,
      unavailable: true,
    };
  }

  if (!match) {
    return {
      dataAvailable: false,
      unavailable: false,
    };
  }

  return {
    sensor: match,
    dataAvailable: true,
    unavailable: false,
  };
};
