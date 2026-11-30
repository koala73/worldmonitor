import type {
  GetSensorHealthRequest,
  GetSensorHealthResponse,
  InvestigationsServiceHandler,
  ServerContext,
} from '../../../../src/generated/server/worldmonitor/investigations/v1/service_server';
import {
  INVESTIGATIONS_SENSORS_KEY,
  INVESTIGATIONS_SENSOR_KEY_PREFIX,
  assertValidSensorId,
  projectSensorSummary,
  queryConvexInvestigations,
  readRawRedisSeed,
} from '../../../_shared/investigations-client';

export const getSensorHealth: InvestigationsServiceHandler['getSensorHealth'] = async (
  _ctx: ServerContext,
  req: GetSensorHealthRequest,
): Promise<GetSensorHealthResponse> => {
  const sensorId = assertValidSensorId(req.sensorId);

  const direct = projectSensorSummary(
    await readRawRedisSeed(`${INVESTIGATIONS_SENSOR_KEY_PREFIX}${sensorId}`),
  );
  if (direct) {
    return {
      sensor: direct,
      dataAvailable: true,
      unavailable: false,
    };
  }

  const cachedList = await readRawRedisSeed(INVESTIGATIONS_SENSORS_KEY) as {
    sensors?: unknown;
  } | null;
  if (cachedList && Array.isArray(cachedList.sensors)) {
    const match = cachedList.sensors
      .map((entry) => projectSensorSummary(entry))
      .find((entry) => entry?.sensorId === sensorId);
    if (match) {
      return {
        sensor: match,
        dataAvailable: true,
        unavailable: false,
      };
    }
  }

  const convexResult = await queryConvexInvestigations({ kind: 'sensors', limit: 100 });
  if (!convexResult || !Array.isArray(convexResult.sensors)) {
    return {
      dataAvailable: false,
      unavailable: true,
    };
  }

  const match = convexResult.sensors
    .map((entry) => projectSensorSummary(entry))
    .find((entry) => entry?.sensorId === sensorId);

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
