import type { InvestigationsServiceHandler } from '../../../../src/generated/server/worldmonitor/investigations/v1/service_server';

import { listInvestigations } from './list-investigations';
import { getInvestigation } from './get-investigation';
import { listZeroDaySensors } from './list-zero-day-sensors';
import { getSensorHealth } from './get-sensor-health';
import { subscribeInvestigationTripwire } from './subscribe-investigation-tripwire';
import { voteInvestigation } from './vote-investigation';
import { pinInvestigation } from './pin-investigation';
import { getInvestigationUserState } from './get-investigation-user-state';

export const investigationsHandler: InvestigationsServiceHandler = {
  listInvestigations,
  getInvestigation,
  listZeroDaySensors,
  getSensorHealth,
  subscribeInvestigationTripwire,
  voteInvestigation,
  pinInvestigation,
  getInvestigationUserState,
};
