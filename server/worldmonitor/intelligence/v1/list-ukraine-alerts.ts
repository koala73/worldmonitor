import type {
  IntelligenceServiceHandler,
  ServerContext,
  ListUkraineAlertsRequest,
  ListUkraineAlertsResponse,
  UkraineOblastAlert,
} from '../../../../src/generated/server/worldmonitor/intelligence/v1/service_server';
import { getCachedJson } from '../../../_shared/redis';

const REDIS_KEY = 'alerts:ukraine:v1';
const FEED_MAX_AGE_MS = 10 * 60 * 1000;
const DEFAULT_MONITORED_OBLASTS = 24;

interface CachedUkraineOblastAlert {
  id?: string;
  name?: string;
  nameUk?: string;
  changedAtMs?: number;
  held?: boolean;
}

interface CachedUkraineAlertsPayload {
  available?: boolean;
  unavailableReason?: string;
  alerts?: CachedUkraineOblastAlert[];
  source?: string;
  feedTimestampMs?: number;
  fetchedAtMs?: number;
  totalMonitoredOblasts?: number;
}

function unavailableResponse(
  reason: string,
  extra?: { source?: string; feedTimestampMs?: number; fetchedAtMs?: number; totalMonitoredOblasts?: number },
): ListUkraineAlertsResponse {
  return {
    available: false,
    unavailableReason: reason,
    alerts: [],
    source: extra?.source || '',
    feedTimestampMs: extra?.feedTimestampMs || 0,
    fetchedAtMs: extra?.fetchedAtMs || 0,
    totalMonitoredOblasts: extra?.totalMonitoredOblasts || DEFAULT_MONITORED_OBLASTS,
  };
}

function mapAlert(alert: CachedUkraineOblastAlert): UkraineOblastAlert {
  return {
    id: String(alert.id || ''),
    name: String(alert.name || ''),
    nameUk: String(alert.nameUk || ''),
    changedAtMs: Number.isFinite(alert.changedAtMs) ? Number(alert.changedAtMs) : 0,
    held: Boolean(alert.held),
  };
}

export function normalizeCachedUkraineAlerts(
  cached: CachedUkraineAlertsPayload | null,
  nowMs = Date.now(),
): ListUkraineAlertsResponse {
  if (!cached || typeof cached !== 'object') {
    return unavailableResponse('cache_empty');
  }

  const source = typeof cached.source === 'string' ? cached.source : '';
  const feedTimestampMs = Number.isFinite(cached.feedTimestampMs) ? Number(cached.feedTimestampMs) : 0;
  const fetchedAtMs = Number.isFinite(cached.fetchedAtMs) ? Number(cached.fetchedAtMs) : 0;
  const totalMonitoredOblasts =
    Number.isFinite(cached.totalMonitoredOblasts) && Number(cached.totalMonitoredOblasts) > 0
      ? Number(cached.totalMonitoredOblasts)
      : DEFAULT_MONITORED_OBLASTS;

  if (!cached.available) {
    return unavailableResponse(cached.unavailableReason || 'feed_unavailable', {
      source,
      feedTimestampMs,
      fetchedAtMs,
      totalMonitoredOblasts,
    });
  }

  // Guard against a stopped relay leaving an old snapshot in Redis.
  if (feedTimestampMs <= 0 || (nowMs - feedTimestampMs) > FEED_MAX_AGE_MS) {
    return unavailableResponse('feed_stale', {
      source,
      feedTimestampMs,
      fetchedAtMs,
      totalMonitoredOblasts,
    });
  }

  return {
    available: true,
    unavailableReason: '',
    alerts: Array.isArray(cached.alerts) ? cached.alerts.map(mapAlert) : [],
    source,
    feedTimestampMs,
    fetchedAtMs,
    totalMonitoredOblasts,
  };
}

export const listUkraineAlerts: IntelligenceServiceHandler['listUkraineAlerts'] = async (
  _ctx: ServerContext,
  _req: ListUkraineAlertsRequest,
): Promise<ListUkraineAlertsResponse> => {
  const cached = (await getCachedJson(REDIS_KEY, true)) as CachedUkraineAlertsPayload | null;
  return normalizeCachedUkraineAlerts(cached, Date.now());
};
