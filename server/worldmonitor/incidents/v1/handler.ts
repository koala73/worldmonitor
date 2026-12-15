import type { IncidentsServiceHandler } from '../../../../src/generated/server/worldmonitor/incidents/v1/service_server';
import { getIncidentCoverage } from './get-incident-coverage';
import { listIncidentChanges } from './list-incident-changes';
import { listIncidents } from './list-incidents';

export const incidentsHandler: IncidentsServiceHandler = {
  listIncidents,
  listIncidentChanges,
  getIncidentCoverage,
};
