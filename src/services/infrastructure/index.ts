/**
 * Unified infrastructure service module -- replaces two legacy services:
 *   - src/services/outages.ts (Cloudflare Radar internet outages)
 *   - ServiceStatusPanel's direct /api/service-status fetch
 *
 * All data now flows through the InfrastructureServiceClient RPC.
 */

import { getRpcBaseUrl } from '@/services/rpc-client';
import { publicRpcFetch } from '@/services/public-rpc-fetch';
import type { ListInternetConnectivityResponse, ListInternetDdosAttacksResponse, ListInternetOutagesResponse, ListInternetTrafficAnomaliesResponse, ListServiceStatusesResponse, InternetOutage as ProtoOutage, ServiceStatus as ProtoServiceStatus } from '@/generated/client/worldmonitor/infrastructure/v1/service_client';
import type { InternetOutage } from '@/types';
import { createCircuitBreaker, type BreakerDataState } from '@/utils/circuit-breaker';
import { isFeatureAvailable } from '../runtime-config';
import { getHydratedData, getOmittedBootstrapEntry } from '@/services/bootstrap';
import { dataFreshness } from '@/services/data-freshness';
import { InfrastructureServiceClient } from '@/services/generated-rpc-clients';
import { combineAbortSignals, createTimeoutSignal } from '@/services/timeout-signal';

// ---- Client + Circuit Breakers ----

const client = new InfrastructureServiceClient(getRpcBaseUrl(), { fetch: (...args) => globalThis.fetch(...args) });
// Every caller gets the same reachability list, so read the shared public URL that the CDN can serve.
const publicClient = new InfrastructureServiceClient(getRpcBaseUrl(), { fetch: publicRpcFetch });
const outageBreaker = createCircuitBreaker<ListInternetOutagesResponse>({ name: 'Internet Outages', cacheTtlMs: 30 * 60 * 1000, persistCache: true });
const statusBreaker = createCircuitBreaker<ListServiceStatusesResponse>({ name: 'Service Statuses', cacheTtlMs: 30 * 60 * 1000, persistCache: true });
const ddosBreaker = createCircuitBreaker<ListInternetDdosAttacksResponse>({ name: 'DDoS Attacks', cacheTtlMs: 30 * 60 * 1000, persistCache: true });
const trafficAnomaliesBreaker = createCircuitBreaker<ListInternetTrafficAnomaliesResponse>({ name: 'Traffic Anomalies', cacheTtlMs: 30 * 60 * 1000, persistCache: true });
const connectivityBreaker = createCircuitBreaker<ListInternetConnectivityResponse>({ name: 'Internet Connectivity', cacheTtlMs: 30 * 60 * 1000, persistCache: true });

const emptyOutageFallback: ListInternetOutagesResponse = { outages: [], pagination: undefined, fetchedAt: 0 };
const emptyStatusFallback: ListServiceStatusesResponse = { statuses: [] };
const emptyDdosFallback: ListInternetDdosAttacksResponse = {
  protocol: [],
  vector: [],
  dateRangeStart: '',
  dateRangeEnd: '',
  topTargetLocations: [],
  topLayer7TargetLocations: [],
};
const emptyAnomaliesFallback: ListInternetTrafficAnomaliesResponse = { anomalies: [], totalCount: 0 };
const emptyConnectivityFallback: ListInternetConnectivityResponse = { countries: [], fetchedAt: 0 };

function isDdosResponse(value: unknown): value is ListInternetDdosAttacksResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const response = value as Partial<ListInternetDdosAttacksResponse>;
  return Array.isArray(response.protocol)
    && Array.isArray(response.vector)
    && typeof response.dateRangeStart === 'string'
    && typeof response.dateRangeEnd === 'string'
    && Array.isArray(response.topTargetLocations)
    && (response.topLayer7TargetLocations === undefined || Array.isArray(response.topLayer7TargetLocations));
}

function normalizeDdosResponse(response: ListInternetDdosAttacksResponse): ListInternetDdosAttacksResponse {
  return Array.isArray(response.topLayer7TargetLocations)
    ? response
    : { ...response, topLayer7TargetLocations: [] };
}

function isConnectivityResponse(value: unknown): value is ListInternetConnectivityResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const response = value as Partial<ListInternetConnectivityResponse>;
  return Array.isArray(response.countries) && typeof response.fetchedAt === 'number';
}

function isTrafficAnomaliesResponse(value: unknown): value is ListInternetTrafficAnomaliesResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const response = value as Partial<ListInternetTrafficAnomaliesResponse>;
  return Array.isArray(response.anomalies) && typeof response.totalCount === 'number';
}

// ---- Proto enum -> legacy string adapters ----

const SEVERITY_REVERSE: Record<string, 'partial' | 'major' | 'total'> = {
  OUTAGE_SEVERITY_PARTIAL: 'partial',
  OUTAGE_SEVERITY_MAJOR: 'major',
  OUTAGE_SEVERITY_TOTAL: 'total',
};

const STATUS_REVERSE: Record<string, 'operational' | 'degraded' | 'outage' | 'unknown'> = {
  SERVICE_OPERATIONAL_STATUS_OPERATIONAL: 'operational',
  SERVICE_OPERATIONAL_STATUS_DEGRADED: 'degraded',
  SERVICE_OPERATIONAL_STATUS_PARTIAL_OUTAGE: 'degraded',
  SERVICE_OPERATIONAL_STATUS_MAJOR_OUTAGE: 'outage',
  SERVICE_OPERATIONAL_STATUS_MAINTENANCE: 'degraded',
  SERVICE_OPERATIONAL_STATUS_UNSPECIFIED: 'unknown',
};

// ---- Adapter: proto InternetOutage -> legacy InternetOutage ----

function toOutage(proto: ProtoOutage): InternetOutage {
  return {
    id: proto.id,
    title: proto.title,
    link: proto.link,
    description: proto.description,
    pubDate: proto.detectedAt ? new Date(proto.detectedAt) : new Date(),
    country: proto.country,
    region: proto.region || undefined,
    lat: proto.location?.latitude ?? 0,
    lon: proto.location?.longitude ?? 0,
    severity: SEVERITY_REVERSE[proto.severity] || 'partial',
    categories: proto.categories,
    cause: proto.cause || undefined,
    outageType: proto.outageType || undefined,
    endDate: proto.endedAt ? new Date(proto.endedAt) : undefined,
  };
}

// ========================================================================
// Internet Outages -- replaces src/services/outages.ts
// ========================================================================

let outagesConfigured: boolean | null = null;
/** Sticky proof that outage providers have returned real observations. */
let outagesSeen = false;

export function isOutagesConfigured(): boolean | null {
  return outagesConfigured;
}

// A response can settle after the user turns the feature off; availability wins.
function setOutagesConfigured(configured: boolean | null): void {
  outagesConfigured = isFeatureAvailable('internetOutages') ? configured : false;
  dataFreshness.setEnabled('outages', outagesConfigured !== false);
}

export async function fetchOutageReports(): Promise<ProtoOutage[]> {
  if (!isFeatureAvailable('internetOutages')) {
    setOutagesConfigured(false);
    return [];
  }

  const hydrated = getHydratedData('outages') as ListInternetOutagesResponse | undefined;
  let resp: ListInternetOutagesResponse;
  if (hydrated?.outages?.length) {
    outageBreaker.recordSuccess(hydrated);
    resp = hydrated;
  } else {
    resp = await outageBreaker.execute(async () => {
      return await client.listInternetOutages({
        country: '',
        start: 0,
        end: 0,
        pageSize: 0,
        cursor: '',
      });
    }, emptyOutageFallback);
    const saved = getOmittedBootstrapEntry('outages', resp === emptyOutageFallback);
    const rows = (saved?.data as ListInternetOutagesResponse | undefined)?.outages;
    if (Array.isArray(rows) && rows.length) return rows;
  }

  if (resp.outages.length > 0) {
    outagesSeen = true;
    setOutagesConfigured(true);
    return resp.outages;
  }

  // Empty snapshots must not imply missing configuration. Keep unknown until
  // real observations arrive; once seen, retain/recover configured=true even
  // across feature disablement so healthy empty cache can re-enable the layer.
  setOutagesConfigured(outagesSeen ? true : null);
  return [];
}

export async function fetchInternetOutages(): Promise<InternetOutage[]> {
  return (await fetchOutageReports()).map(toOutage);
}

export function getOutagesDataState(): BreakerDataState {
  return outageBreaker.getDataState();
}

// ========================================================================
// DDoS Attacks -- L3/L4 attack summaries from Cloudflare Radar
// ========================================================================

export async function fetchDdosAttacks(): Promise<ListInternetDdosAttacksResponse> {
  const hydrated = getHydratedData('ddosAttacks') as ListInternetDdosAttacksResponse | undefined;
  if (isDdosResponse(hydrated)) {
    const normalized = normalizeDdosResponse(hydrated);
    ddosBreaker.recordSuccess(normalized);
    return normalized;
  }

  const response = await ddosBreaker.execute(async () => {
    const response = await client.listInternetDdosAttacks({}, { signal: createTimeoutSignal(15_000) });
    if (!isDdosResponse(response)) throw new Error('Invalid DDoS attacks response');
    return normalizeDdosResponse(response);
  }, emptyDdosFallback, { shouldCache: isDdosResponse });
  const saved = getOmittedBootstrapEntry('ddosAttacks', response === emptyDdosFallback);
  if (isDdosResponse(saved?.data)) {
    console.warn('[DDoS Attacks] Showing saved targets from', saved.updatedAt);
    return normalizeDdosResponse(saved.data);
  }
  return normalizeDdosResponse(response);
}

// ========================================================================
// Traffic Anomalies -- anomalous traffic patterns from Cloudflare Radar
// ========================================================================

export async function fetchTrafficAnomalies(country?: string): Promise<ListInternetTrafficAnomaliesResponse> {
  const hydrated = getHydratedData('trafficAnomalies') as ListInternetTrafficAnomaliesResponse | undefined;
  if (!country && isTrafficAnomaliesResponse(hydrated)) {
    trafficAnomaliesBreaker.recordSuccess(hydrated);
    return hydrated;
  }

  return trafficAnomaliesBreaker.execute(async () => {
    const response = await client.listInternetTrafficAnomalies({ country: country || '' });
    if (!isTrafficAnomaliesResponse(response)) throw new Error('Invalid traffic anomalies response');
    return response;
  }, emptyAnomaliesFallback, {
    cacheKey: country,
    shouldCache: isTrafficAnomaliesResponse,
  });
}

// ========================================================================
// Internet Connectivity -- IODA country reachability
// ========================================================================

/**
 * IODA reachability for the watchlist countries. `fetchedAt: 0` with no
 * countries means IODA data has never been published, which the panel shows
 * as absent rather than as every country reading normal.
 */
export async function fetchInternetConnectivity(): Promise<ListInternetConnectivityResponse> {
  return connectivityBreaker.execute(async () => {
    const response = await publicClient.listInternetConnectivity({ country: '' }, { signal: createTimeoutSignal(15_000) });
    if (!isConnectivityResponse(response)) throw new Error('Invalid internet connectivity response');
    return response;
  }, emptyConnectivityFallback, { shouldCache: isConnectivityResponse });
}

// ========================================================================
// Service Statuses -- replaces direct /api/service-status fetch
// ========================================================================

export interface ServiceStatusResult {
  id: string;
  name: string;
  category: string;
  status: 'operational' | 'degraded' | 'outage' | 'unknown';
  description: string;
}

export interface ServiceStatusSummary {
  operational: number;
  degraded: number;
  outage: number;
  unknown: number;
}

export interface ServiceStatusResponse {
  success: boolean;
  cached?: boolean;
  timestamp: string;
  summary: ServiceStatusSummary;
  services: ServiceStatusResult[];
}

// Category map for the service IDs (matches the handler's SERVICES list)
const CATEGORY_MAP: Record<string, string> = {
  aws: 'cloud', azure: 'cloud', gcp: 'cloud', cloudflare: 'cloud', vercel: 'cloud',
  netlify: 'cloud', digitalocean: 'cloud', render: 'cloud', railway: 'cloud',
  github: 'dev', gitlab: 'dev', npm: 'dev', docker: 'dev', bitbucket: 'dev',
  circleci: 'dev', jira: 'dev', confluence: 'dev', linear: 'dev',
  slack: 'comm', discord: 'comm', zoom: 'comm', notion: 'comm',
  openai: 'ai', anthropic: 'ai', replicate: 'ai',
  stripe: 'saas', twilio: 'saas', datadog: 'saas', sentry: 'saas', supabase: 'saas',
};

function toServiceResult(proto: ProtoServiceStatus): ServiceStatusResult {
  return {
    id: proto.id,
    name: proto.name,
    category: CATEGORY_MAP[proto.id] || 'saas',
    status: STATUS_REVERSE[proto.status] || 'unknown',
    description: proto.description,
  };
}

function computeSummary(services: ServiceStatusResult[]): ServiceStatusSummary {
  return {
    operational: services.filter((s) => s.status === 'operational').length,
    degraded: services.filter((s) => s.status === 'degraded').length,
    outage: services.filter((s) => s.status === 'outage').length,
    unknown: services.filter((s) => s.status === 'unknown').length,
  };
}

function serviceStatusResult(rows: ProtoServiceStatus[], success: boolean, savedAt?: number): ServiceStatusResponse {
  const services = rows.map(toServiceResult);
  return {
    success,
    cached: savedAt !== undefined,
    timestamp: new Date(savedAt ?? Date.now()).toISOString(),
    summary: computeSummary(services),
    services,
  };
}

export async function fetchServiceStatuses(signal?: AbortSignal): Promise<ServiceStatusResponse> {
  if (signal?.aborted) {
    throw signal.reason instanceof DOMException || signal.reason instanceof Error
      ? signal.reason
      : new DOMException('Aborted', 'AbortError');
  }
  const hydrated = getHydratedData('serviceStatuses') as ListServiceStatusesResponse | undefined;
  if (hydrated?.statuses?.length) {
    // Warm the breaker under the same key a later recurring call reads (#7048);
    // a bare return drained the consume-once slot and forced a refetch.
    statusBreaker.recordSuccess(hydrated);
    return serviceStatusResult(hydrated.statuses, true);
  }

  const timeoutSignal = createTimeoutSignal(15_000);
  const requestSignal = signal ? combineAbortSignals([signal, timeoutSignal]) : timeoutSignal;
  const resp = await statusBreaker.execute(async () => {
    return client.listServiceStatuses({
      status: 'SERVICE_OPERATIONAL_STATUS_UNSPECIFIED',
    }, { signal: requestSignal });
  }, emptyStatusFallback, {
    shouldCache: (r) => r.statuses.length > 0,
    ignoreError: () => signal?.aborted === true,
  });

  const saved = getOmittedBootstrapEntry('serviceStatuses', resp === emptyStatusFallback);
  const rows = (saved?.data as ListServiceStatusesResponse | undefined)?.statuses;
  if (saved && Array.isArray(rows) && rows.length) return serviceStatusResult(rows, true, saved.updatedAt);
  return serviceStatusResult(resp.statuses, resp !== emptyStatusFallback);
}
