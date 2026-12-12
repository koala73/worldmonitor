import type {
  ListUkraineAlertsResponse,
  UkraineOblastAlert,
} from '@/generated/client/worldmonitor/intelligence/v1/service_client';
import { IntelligenceServiceClient } from '@/services/generated-rpc-clients';
import { createLazyClient, getRpcBaseUrl } from '@/services/rpc-client';
import { startSmartPollLoop, type SmartPollLoopHandle } from '@/services/runtime';

export type UkraineAlert = UkraineOblastAlert;
export type UkraineAlertsResponse = ListUkraineAlertsResponse;

const POLL_INTERVAL_MS = 15_000;
const CACHE_TTL_MS = 5_000;
const DEFAULT_MONITORED_OBLASTS = 24;

const getClient = createLazyClient(
  () => new IntelligenceServiceClient(getRpcBaseUrl(), { fetch: (...args) => globalThis.fetch(...args) }),
);

let cachedResponse: UkraineAlertsResponse | null = null;
let lastFetchAt = 0;
let pollingLoop: SmartPollLoopHandle | null = null;
const updateCallbacks = new Set<(data: UkraineAlertsResponse) => void>();

function unavailableFallback(reason: string): UkraineAlertsResponse {
  return {
    available: false,
    unavailableReason: reason,
    alerts: [],
    source: '',
    feedTimestampMs: 0,
    fetchedAtMs: Date.now(),
    totalMonitoredOblasts: DEFAULT_MONITORED_OBLASTS,
  };
}

export async function fetchUkraineAlerts(options: { signal?: AbortSignal } = {}): Promise<UkraineAlertsResponse> {
  const now = Date.now();
  if (cachedResponse && now - lastFetchAt < CACHE_TTL_MS) {
    return cachedResponse;
  }

  try {
    const data = await getClient().listUkraineAlerts({}, { signal: options.signal });
    const normalized: UkraineAlertsResponse = {
      available: Boolean(data?.available),
      unavailableReason: typeof data?.unavailableReason === 'string' ? data.unavailableReason : '',
      alerts: Array.isArray(data?.alerts) ? data.alerts : [],
      source: typeof data?.source === 'string' ? data.source : '',
      feedTimestampMs: Number(data?.feedTimestampMs) || 0,
      fetchedAtMs: Number(data?.fetchedAtMs) || now,
      totalMonitoredOblasts: Number(data?.totalMonitoredOblasts) || DEFAULT_MONITORED_OBLASTS,
    };
    cachedResponse = normalized;
    lastFetchAt = now;
    return normalized;
  } catch (err) {
    if ((err as { name?: string })?.name === 'AbortError') {
      throw err;
    }
    return unavailableFallback('fetch_error');
  }
}

export function onUkraineAlertsUpdate(cb: (data: UkraineAlertsResponse) => void): () => void {
  updateCallbacks.add(cb);
  return () => {
    updateCallbacks.delete(cb);
  };
}

export function startUkraineAlertsPolling(): void {
  if (pollingLoop?.isActive()) return;
  pollingLoop = startSmartPollLoop(async ({ signal }) => {
    const data = await fetchUkraineAlerts({ signal });
    for (const cb of updateCallbacks) cb(data);
  }, {
    intervalMs: POLL_INTERVAL_MS,
    pauseWhenHidden: true,
    refreshOnVisible: true,
    runImmediately: false,
  });
}

export function stopUkraineAlertsPolling(): void {
  pollingLoop?.stop();
  pollingLoop = null;
  updateCallbacks.clear();
  cachedResponse = null;
  lastFetchAt = 0;
}
