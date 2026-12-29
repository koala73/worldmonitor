import {
  IncidentsServiceClient as GeneratedIncidentsServiceClient,
  type GetIncidentCoverageRequest,
  type GetIncidentCoverageResponse,
  type IncidentsServiceCallOptions,
  type IncidentsServiceClientOptions,
  type ListIncidentChangesRequest,
  type ListIncidentChangesResponse,
  type ListIncidentsRequest,
  type ListIncidentsResponse,
} from '@/generated/client/worldmonitor/incidents/v1/service_client';
import { premiumFetch } from '@/services/premium-fetch';

type RadiusFields = {
  lat?: number;
  lon?: number;
  radiusKm?: number;
};

/**
 * The generated sebuf GET client skips optional numeric fields equal to 0,
 * which drops explicit `lat=0` (Equator) or `lon=0` (Prime Meridian) on radius
 * queries and triggers server-side partial-radius validation errors.
 */
function appendExplicitZeroRadiusParams(rawUrl: string, req: RadiusFields): string {
  const hasRadiusQuery = req.radiusKm != null && req.radiusKm !== 0;
  if (!hasRadiusQuery) return rawUrl;
  const needsLat = req.lat === 0;
  const needsLon = req.lon === 0;
  if (!needsLat && !needsLon) return rawUrl;

  const qIdx = rawUrl.indexOf('?');
  const base = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
  const params = new URLSearchParams(qIdx >= 0 ? rawUrl.slice(qIdx + 1) : '');
  if (needsLat && !params.has('lat')) params.set('lat', '0');
  if (needsLon && !params.has('lon')) params.set('lon', '0');
  const qs = params.toString();
  return qs ? `${base}?${qs}` : base;
}

export class IncidentsServiceClient {
  private readonly baseURL: string;
  private readonly fetchFn: typeof fetch;
  private readonly defaultHeaders: Record<string, string>;
  private readonly inner: GeneratedIncidentsServiceClient;

  constructor(baseURL: string, options?: IncidentsServiceClientOptions) {
    this.baseURL = baseURL;
    this.fetchFn = options?.fetch ?? globalThis.fetch;
    this.defaultHeaders = { ...options?.defaultHeaders };
    this.inner = new GeneratedIncidentsServiceClient(baseURL, options);
  }

  private clientForRadius(req: RadiusFields): GeneratedIncidentsServiceClient {
    if (!(req.radiusKm != null && req.radiusKm !== 0 && (req.lat === 0 || req.lon === 0))) {
      return this.inner;
    }
    const baseFetch = this.fetchFn;
    const wrappedFetch: typeof fetch = (input, init) => {
      if (typeof input === 'string') {
        return baseFetch(appendExplicitZeroRadiusParams(input, req), init);
      }
      if (input instanceof URL) {
        return baseFetch(appendExplicitZeroRadiusParams(input.toString(), req), init);
      }
      return baseFetch(input, init);
    };
    return new GeneratedIncidentsServiceClient(this.baseURL, {
      fetch: wrappedFetch,
      defaultHeaders: this.defaultHeaders,
    });
  }

  listIncidents(req: ListIncidentsRequest, options?: IncidentsServiceCallOptions): Promise<ListIncidentsResponse> {
    return this.clientForRadius(req).listIncidents(req, options);
  }

  listIncidentChanges(req: ListIncidentChangesRequest, options?: IncidentsServiceCallOptions): Promise<ListIncidentChangesResponse> {
    return this.clientForRadius(req).listIncidentChanges(req, options);
  }

  getIncidentCoverage(req: GetIncidentCoverageRequest, options?: IncidentsServiceCallOptions): Promise<GetIncidentCoverageResponse> {
    return this.inner.getIncidentCoverage(req, options);
  }
}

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
  type GetIncidentCoverageRequest,
  type GetIncidentCoverageResponse,
  type IncidentsServiceCallOptions,
  type IncidentsServiceClientOptions,
  type ListIncidentChangesRequest,
  type ListIncidentChangesResponse,
  type ListIncidentsRequest,
  type ListIncidentsResponse,
};
