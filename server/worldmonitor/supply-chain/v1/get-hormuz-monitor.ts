import type {
  ServerContext,
  GetHormuzMonitorRequest,
  GetHormuzMonitorResponse,
  FujairahCall,
  GulfStsTransfer,
  StraitCrossing,
} from '../../../../src/generated/server/worldmonitor/supply_chain/v1/service_server';
import { getCachedJson } from '../../../_shared/redis';

const HORMUZ_MONITOR_KEY = 'supply_chain:hormuz_monitor:v1';

interface SeedShip {
  name?: string;
  flag?: string | null;
  dwt?: number | null;
  imo?: string | null;
  category?: string | null;
}

interface SeedFujairahCall {
  name?: string;
  mmsi?: string | null;
  flag?: string | null;
  dwt?: number | null;
  barrels?: number;
  hours?: number;
  lat?: number;
  lon?: number;
  status?: string;
  arrived?: string | null;
  left?: string | null;
  sanctioned?: boolean;
}

interface SeedStsTransfer {
  area?: string;
  lat?: number;
  lon?: number;
  barrels?: number;
  hours?: number;
  closestM?: number | null;
  kind?: string;
  open?: boolean;
  start?: string | null;
  end?: string | null;
  big?: SeedShip | null;
  small?: SeedShip | null;
  sanctioned?: boolean;
}

interface SeedCrossing {
  name?: string;
  aisMmsi?: string | null;
  flag?: string | null;
  dwt?: number | null;
  category?: string;
  direction?: string;
  transitPath?: string | null;
  gapHours?: number | null;
  detectedAt?: string | null;
  sanctioned?: boolean;
}

interface SeedHormuzMonitorPayload {
  fetchedAt?: number;
  lastPoll?: string;
  hormuz?: {
    bypass?: {
      activeCalls?: SeedFujairahCall[];
      stsTransfers?: SeedStsTransfer[];
    };
    recentCrossings?: SeedCrossing[];
  };
  bab?: {
    recentCrossings?: SeedCrossing[];
  } | null;
}

const finite = (v: unknown, fallback = 0): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

const HORMUZ_MONITOR_MAX_AGE_MS = 6 * 60 * 60 * 1000; // 6h — matches seeder maxContentAgeMin: 360
const BYPASS_RECENT_WINDOW_MS = 7 * 86_400_000;

const cleanStr = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

function parseCoord(v: unknown, min: number, max: number): number | null {
  if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}

function isFreshPoll(lastPoll: string, fetchedMs: number, nowMs: number): boolean {
  const pollMs = lastPoll ? Date.parse(lastPoll) : NaN;
  const ts = Number.isFinite(pollMs) && pollMs > 0 ? pollMs : (fetchedMs > 0 ? fetchedMs : NaN);
  return Number.isFinite(ts) && nowMs - ts <= HORMUZ_MONITOR_MAX_AGE_MS;
}

function isRecentEvent(ts: unknown, anchorMs: number): boolean {
  if (typeof ts !== 'string' || !ts.trim()) return true;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) && anchorMs - ms <= BYPASS_RECENT_WINDOW_MS;
}

export function normalizeHormuzMonitorResponse(raw: unknown, nowMs = Date.now()): GetHormuzMonitorResponse {
  if (!raw || typeof raw !== 'object') {
    return {
      lastPoll: '',
      fetchedAt: '',
      calls: [],
      stsTransfers: [],
      recentCrossings: [],
      upstreamUnavailable: true,
    };
  }

  const env = raw as Record<string, unknown>;
  const blob = (
    env.data && typeof env.data === 'object' && '_seed' in env
      ? env.data
      : env
  ) as SeedHormuzMonitorPayload;

  const lastPoll = cleanStr(blob.lastPoll);
  const fetchedMs = finite(blob.fetchedAt);
  const fetchedAt = fetchedMs > 0 ? new Date(fetchedMs).toISOString() : '';

  if (!isFreshPoll(lastPoll, fetchedMs, nowMs)) {
    return {
      lastPoll,
      fetchedAt,
      calls: [],
      stsTransfers: [],
      recentCrossings: [],
      upstreamUnavailable: true,
    };
  }

  const pollMs = lastPoll ? Date.parse(lastPoll) : NaN;
  const anchorMs = Number.isFinite(pollMs) && pollMs > 0 ? pollMs : nowMs;

  const rawCalls = Array.isArray(blob.hormuz?.bypass?.activeCalls) ? blob.hormuz.bypass.activeCalls : [];
  const calls: FujairahCall[] = [];
  for (const c of rawCalls) {
    if (calls.length >= 40) break;
    const status = cleanStr(c.status) || 'loading';
    if (status === 'port_midsize') continue;
    const isActive = status === 'loading' || status === 'laden' || !cleanStr(c.left);
    if (!isActive && !isRecentEvent(c.left ?? c.arrived, anchorMs)) continue;
    const lat = parseCoord(c?.lat, -90, 90);
    const lon = parseCoord(c?.lon, -180, 180);
    if (lat === null || lon === null) continue;
    calls.push({
      mmsi: cleanStr(c.mmsi),
      vesselName: cleanStr(c.name) || 'Unknown',
      vesselType: 'Tanker',
      flag: cleanStr(c.flag),
      dwt: Math.max(0, Math.round(finite(c.dwt))),
      estBarrels: Math.max(0, Math.round(finite(c.barrels))),
      durationHours: Math.max(0, Math.round(finite(c.hours) * 10) / 10),
      lat,
      lon,
      sanctioned: Boolean(c.sanctioned),
      status,
    });
  }

  const rawSts = Array.isArray(blob.hormuz?.bypass?.stsTransfers) ? blob.hormuz.bypass.stsTransfers : [];
  const stsTransfers: GulfStsTransfer[] = [];
  for (const t of rawSts) {
    if (stsTransfers.length >= 40) break;
    const open = Boolean(t.open);
    const tRec = t as SeedStsTransfer & { start?: unknown; end?: unknown };
    if (!open && !isRecentEvent(tRec.end ?? tRec.start, anchorMs)) continue;
    const lat = parseCoord(t?.lat, -90, 90);
    const lon = parseCoord(t?.lon, -180, 180);
    if (lat === null || lon === null) continue;
    stsTransfers.push({
      vesselAName: cleanStr(t.big?.name) || cleanStr(t.area) || 'Unknown',
      vesselBName: cleanStr(t.small?.name) || 'Unknown',
      vesselAFlag: cleanStr(t.big?.flag),
      vesselBFlag: cleanStr(t.small?.flag),
      estBarrels: Math.max(0, Math.round(finite(t.barrels))),
      durationHours: Math.max(0, Math.round(finite(t.hours) * 10) / 10),
      closestKm: t.closestM != null && Number.isFinite(Number(t.closestM))
        ? Math.round((Number(t.closestM) / 1000) * 100) / 100
        : 0,
      lat,
      lon,
      sanctioned: Boolean(t.sanctioned),
      status: open ? 'active' : (cleanStr(t.kind) || 'completed'),
    });
  }

  const mapCrossing = (c: SeedCrossing, strait: string): StraitCrossing => ({
    strait,
    vesselName: cleanStr(c.name) || 'Unknown',
    mmsi: cleanStr(c.aisMmsi),
    flag: cleanStr(c.flag),
    direction: cleanStr(c.direction) || 'unknown',
    vesselType: cleanStr(c.category) || 'Unknown',
    dwt: Math.max(0, Math.round(finite(c.dwt))),
    transitPath: cleanStr(c.transitPath),
    gapHours: Math.max(0, Math.round(finite(c.gapHours) * 10) / 10),
    estBarrels: 0,
    sanctioned: Boolean(c.sanctioned),
    timestamp: cleanStr(c.detectedAt),
  });

  const hormuzCrossings = Array.isArray(blob.hormuz?.recentCrossings)
    ? blob.hormuz.recentCrossings.slice(0, 30).map((c) => mapCrossing(c, 'hormuz'))
    : [];
  const babCrossings = Array.isArray(blob.bab?.recentCrossings)
    ? blob.bab.recentCrossings.slice(0, 20).map((c) => mapCrossing(c, 'bab_el_mandeb'))
    : [];

  return {
    lastPoll,
    fetchedAt,
    calls,
    stsTransfers,
    recentCrossings: [...hormuzCrossings, ...babCrossings],
    upstreamUnavailable: false,
  };
}

export async function getHormuzMonitor(
  _ctx: ServerContext,
  _req: GetHormuzMonitorRequest,
): Promise<GetHormuzMonitorResponse> {
  try {
    const raw = await getCachedJson(HORMUZ_MONITOR_KEY, true);
    return normalizeHormuzMonitorResponse(raw);
  } catch {
    return normalizeHormuzMonitorResponse(null);
  }
}
