import {
  IncidentsServiceClient,
  type GetIncidentCoverageRequest,
  type GetIncidentCoverageResponse,
  type ListIncidentChangesRequest,
  type ListIncidentChangesResponse,
  type ListIncidentsRequest,
  type ListIncidentsResponse,
} from '@/generated/client/worldmonitor/incidents/v1/service_client';
import { premiumFetch } from '@/services/premium-fetch';

const client = new IncidentsServiceClient('', {
  fetch: premiumFetch,
});

export function fetchIncidents(req: ListIncidentsRequest): Promise<ListIncidentsResponse> {
  return client.listIncidents(req);
}

export function fetchIncidentChanges(req: ListIncidentChangesRequest): Promise<ListIncidentChangesResponse> {
  return client.listIncidentChanges(req);
}

export function fetchIncidentCoverage(req: GetIncidentCoverageRequest): Promise<GetIncidentCoverageResponse> {
  return client.getIncidentCoverage(req);
}

export {
  IncidentsServiceClient,
  type GetIncidentCoverageRequest,
  type GetIncidentCoverageResponse,
  type ListIncidentChangesRequest,
  type ListIncidentChangesResponse,
  type ListIncidentsRequest,
  type ListIncidentsResponse,
};
