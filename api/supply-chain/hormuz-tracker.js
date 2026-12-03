import { getCorsHeaders, isDisallowedOrigin } from '../_cors.js';
import { jsonResponse } from '../_json-response.js';
import { readJsonFromUpstash } from '../_upstash-json.js';

export const config = { runtime: 'edge' };

const REDIS_KEY = 'supply_chain:hormuz_tracker:v1';
const MONITOR_REDIS_KEY = 'supply_chain:hormuz_monitor:v1';

let cached = null;
let cachedAt = 0;
const CACHE_TTL = 900_000; // 15 min (matches 30m live monitor cadence)

let negUntil = 0;
const NEG_TTL = 60_000;

const MONTH_NAMES = ['january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december'];

function namedDateParts(text) {
  let m = text.match(/^(\d{4})-([A-Za-z]+)-(\d{1,2})$/);
  if (m) return { year: m[1], monthName: m[2], day: m[3] };
  m = text.match(/^([A-Za-z]+)-(\d{1,2})-(\d{4})$/);
  if (m) return { year: m[3], monthName: m[1], day: m[2] };
  return null;
}

function isoDate(value) {
  const text = String(value ?? '');
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  const parts = namedDateParts(text);
  if (!parts) return null;
  const month = MONTH_NAMES.indexOf(parts.monthName.toLowerCase());
  const day = Number(parts.day);
  const date = new Date(Date.UTC(Number(parts.year), month, day));
  if (month < 0 || date.getUTCMonth() !== month || date.getUTCDate() !== day) return null;
  return date.toISOString().slice(0, 10);
}

// Payloads seeded before the ISO fix carry 'October-31-2026' and
// '2026-October-31' dates in month-name order. Serve them as ISO, oldest
// first, until the next seed run overwrites the key.
function withIsoSeries(data) {
  if (!Array.isArray(data?.charts)) return data;
  return {
    ...data,
    charts: data.charts.map((chart) => ({
      ...chart,
      series: (Array.isArray(chart?.series) ? chart.series : [])
        .map((point) => ({ ...point, date: isoDate(point?.date) }))
        .filter((point) => point.date)
        .sort((a, b) => a.date.localeCompare(b.date)),
    })),
  };
}

function unwrapPayload(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return raw.data && typeof raw.data === 'object' && 'schemaVersion' in raw ? raw.data : raw;
}

function deriveStatusFromLiveMonitor(monitor) {
  const flows = monitor?.hormuz?.flows;
  const summary = monitor?.hormuz?.summary;
  if (!flows || !summary) return null;
  const prewar = Number(flows.prewarStraitMbd) || 20;
  const straitRatio = Number(flows.strait7dAvgMbd) / prewar;
  const totalRatio = Number(flows.totalMeasured7dAvgMbd) / (Number(flows.prewarTotalMbd) || 21.2);
  if (summary.totalCrossings === 0 && flows.strait7dAvgMbd === 0) return 'closed';
  if (straitRatio < 0.25 || totalRatio < 0.5) return 'disrupted';
  if (straitRatio < 0.7 || totalRatio < 0.85) return 'restricted';
  return 'open';
}

const MONITOR_MAX_AGE_MS = 6 * 60 * 60 * 1000; // 6h — matches seeder maxContentAgeMin: 360

function isMonitorFresh(liveMonitor, now = Date.now()) {
  if (!liveMonitor?.lastPoll) return false;
  const pollMs = Date.parse(liveMonitor.lastPoll);
  return Number.isFinite(pollMs) && pollMs > 0 && now - pollMs <= MONITOR_MAX_AGE_MS;
}

function extractLiveMonitorSlice(rawMonitor) {
  const monitor = unwrapPayload(rawMonitor);
  if (!monitor?.hormuz?.summary || !monitor?.hormuz?.flows) return null;
  return {
    fetchedAt: monitor.fetchedAt ?? Date.now(),
    lastPoll: monitor.lastPoll ?? null,
    summary: monitor.hormuz.summary,
    flows: monitor.hormuz.flows,
    daily: monitor.hormuz.daily ?? { crossings: [], oil: [], gas: [], dryCargo: [], fujairah: [], stsExports: [] },
    sanctionedCrossings24h: monitor.hormuz.sanctionedCrossings24h ?? null,
    sanctionsSource: monitor.hormuz.sanctionsSource ?? null,
    attribution: monitor.attribution ?? {
      source: 'Hormuz Ship Monitor (hormuz.data-tracking.net)',
      url: 'https://hormuz.data-tracking.net/',
      license: 'CC BY 4.0',
    },
  };
}

function mergePayloads(wtoRaw, monitorRaw, now = Date.now()) {
  const wto = wtoRaw ? withIsoSeries(unwrapPayload(wtoRaw)) : null;
  const liveMonitor = extractLiveMonitorSlice(monitorRaw);
  if (!wto && !liveMonitor) return null;

  const freshLive = isMonitorFresh(liveMonitor, now);
  const liveStatus = freshLive ? deriveStatusFromLiveMonitor({ hormuz: liveMonitor }) : null;
  if (!wto) {
    return {
      fetchedAt: liveMonitor.fetchedAt,
      updatedDate: null,
      title: null,
      summary: null,
      paragraphs: [],
      status: liveStatus ?? 'disrupted',
      charts: [],
      attribution: {
        source: liveMonitor.attribution.source,
        url: liveMonitor.attribution.url,
      },
      liveMonitor,
    };
  }

  // Prefer live flow status only when live poll is fresh AND WTO commentary is older than 14 days.
  let status = wto.status;
  if (liveStatus && liveMonitor?.lastPoll) {
    const pollMs = Date.parse(liveMonitor.lastPoll);
    const wtoMs = wto.updatedDate ? Date.parse(`${wto.updatedDate}T00:00:00Z`) : NaN;
    if (!Number.isFinite(wtoMs) || (Number.isFinite(pollMs) && pollMs - wtoMs > 14 * 86_400_000)) {
      status = liveStatus;
    }
  }

  return liveMonitor ? { ...wto, status, liveMonitor } : wto;
}

async function fetchData() {
  const now = Date.now();
  if (cached && now - cachedAt < CACHE_TTL) return cached;
  if (now < negUntil) return null;
  // Seeder-owned keys (#7674): scripts/seed-hormuz.mjs and seed-hormuz-monitor.mjs
  // publish bare keys — read raw in every environment so preview sees the fleet row.
  const [wtoRaw, monitorRaw] = await Promise.all([
    readJsonFromUpstash(REDIS_KEY, 3_000, true).catch(() => null),
    readJsonFromUpstash(MONITOR_REDIS_KEY, 3_000, true).catch(() => null),
  ]);
  const merged = mergePayloads(wtoRaw, monitorRaw);
  if (!merged) {
    negUntil = now + NEG_TTL;
    return null;
  }
  cached = merged;
  cachedAt = now;
  return cached;
}

export default async function handler(req) {
  const corsHeaders = getCorsHeaders(req, 'GET, OPTIONS');
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }
  if (isDisallowedOrigin(req)) {
    return jsonResponse({ error: 'Origin not allowed' }, 403, corsHeaders);
  }
  const data = await fetchData();
  if (!data) {
    return jsonResponse({ error: 'Hormuz tracker data temporarily unavailable' }, 503, {
      'Cache-Control': 'no-cache, no-store', ...corsHeaders,
    });
  }
  return jsonResponse(data, 200, {
    'Cache-Control': 'public, s-maxage=900, stale-while-revalidate=1800, stale-if-error=7200',
    ...corsHeaders,
  });
}
