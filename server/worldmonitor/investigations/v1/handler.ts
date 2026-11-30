import type { InvestigationsServiceHandler } from '../../../../src/generated/server/worldmonitor/investigations/v1/service_server';

import { listInvestigations } from './list-investigations';
import { getInvestigation } from './get-investigation';
import { listZeroDaySensors } from './list-zero-day-sensors';
import { getSensorHealth } from './get-sensor-health';

export const investigationsHandler: InvestigationsServiceHandler = {
  listInvestigations,
  getInvestigation,
  listZeroDaySensors,
  getSensorHealth,
};
