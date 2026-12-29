/**
 * k6 fixed-arrival-rate load test across WorldMonitor's 6 hottest API endpoints
 * + authenticated user API key mix. Cycle through every fixture for each route.
 *
 * Env vars supplied by perf/run-loadtest.mjs:
 *   BASE_URL       - local production-bundled API server URL
 *   SESSION_TOKEN  - valid wms_ session token
 *   USER_A_KEY     - valid paid wm_ user API key A
 *   USER_B_KEY     - valid paid wm_ user API key B
 *   PATHS_JSON     - path to JSON file containing endpointPaths catalog
 *   RATE           - fixed arrival rate (requests/sec), default 40
 *   DURATION       - test duration (e.g. "20s"), default "20s"
 *   SUMMARY_OUT    - optional path to write machine-readable summary JSON
 */
import http from 'k6/http';
import { check } from 'k6';
import { scenario } from 'k6/execution';
import { Counter, Trend, Rate } from 'k6/metrics';

const BASE_URL = __ENV.BASE_URL || 'http://127.0.0.1:4100';
const SESSION_TOKEN = __ENV.SESSION_TOKEN || '';
const USER_A_KEY = __ENV.USER_A_KEY || '';
const USER_B_KEY = __ENV.USER_B_KEY || '';
const RATE = Number(__ENV.RATE || 40);
const DURATION = __ENV.DURATION || '20s';
// k6 can schedule one last arrival exactly at the end of a whole-second run.
const REQUEST_LIMIT = /^\d+s$/.test(DURATION) ? RATE * parseInt(DURATION, 10) : Infinity;
const SUMMARY_OUT = __ENV.SUMMARY_OUT || '';

const PATHS = JSON.parse(open(__ENV.PATHS_JSON));

const ENDPOINT_NAMES = [
  'list-acled-events',
  'list-ucdp-events',
  'list-unrest-events',
  'list-military-bases',
  'get-pizzint-status',
  'list-source-items',
];

const epTrends = {
  'list-acled-events': new Trend('ep_list_acled_events', true),
  'list-ucdp-events': new Trend('ep_list_ucdp_events', true),
  'list-unrest-events': new Trend('ep_list_unrest_events', true),
  'list-military-bases': new Trend('ep_list_military_bases', true),
  'get-pizzint-status': new Trend('ep_get_pizzint_status', true),
  'list-source-items': new Trend('ep_list_source_items', true),
  'user-api-key': new Trend('ep_user_api_key', true),
};
const epErrors = {
  'list-acled-events': new Rate('err_list_acled_events'),
  'list-ucdp-events': new Rate('err_list_ucdp_events'),
  'list-unrest-events': new Rate('err_list_unrest_events'),
  'list-military-bases': new Rate('err_list_military_bases'),
  'get-pizzint-status': new Rate('err_get_pizzint_status'),
  'list-source-items': new Rate('err_list_source_items'),
  'user-api-key': new Rate('err_user_api_key'),
};

export const options = {
  scenarios: {
    hot_api_mix: {
      executor: 'constant-arrival-rate',
      rate: RATE,
      timeUnit: '1s',
      duration: DURATION,
      preAllocatedVUs: Math.max(20, RATE),
      maxVUs: Math.max(80, RATE * 3),
    },
  },
  summaryTrendStats: ['med', 'p(95)', 'p(99)', 'max', 'count'],
  noConnectionReuse: false,
};

// Counters aggregate across all virtual users, including those added mid-run.
const coverage = {};
for (const ep of ENDPOINT_NAMES) {
  const name = ep.replace(/-/g, '_');
  coverage[ep] = {
    paths: PATHS[ep].map((_, i) => new Counter(`path_${name}_${i}`)),
    paid: [new Counter(`paid_a_${name}`), new Counter(`paid_b_${name}`)],
  };
}

export default function () {
  // The same scenario iteration always uses the same URL and credential,
  // regardless of which virtual user is free. Each route gets a paid visit
  // every seven rounds. Alternate accounts independently of route parity.
  const n = scenario.iterationInTest;
  if (n >= REQUEST_LIMIT) return;
  const ep = ENDPOINT_NAMES[n % ENDPOINT_NAMES.length];
  const round = Math.floor(n / ENDPOINT_NAMES.length);
  const index = round % PATHS[ep].length;
  const path = PATHS[ep][index];
  const isUserKey = (n % 7) === 0;
  const account = Math.floor(round / 7) % 2;

  const headers = isUserKey
    ? { 'X-WorldMonitor-Key': account === 0 ? USER_A_KEY : USER_B_KEY }
    : { 'X-WorldMonitor-Key': SESSION_TOKEN, Origin: 'https://www.worldmonitor.app' };

  const res = http.get(`${BASE_URL}${path}`, { headers, tags: { endpoint: ep, auth: isUserKey ? 'user_key' : 'session' } });
  const ok = check(res, { 'status is 200': (r) => r.status === 200 });

  epTrends[ep].add(res.timings.duration);
  epErrors[ep].add(!ok);
  coverage[ep].paths[index].add(1);
  if (isUserKey) {
    coverage[ep].paid[account].add(1);
    epTrends['user-api-key'].add(res.timings.duration);
    epErrors['user-api-key'].add(!ok);
  }
}

function fmt(v) {
  return typeof v === 'number' ? Number(v.toFixed(2)) : null;
}

export function handleSummary(data) {
  const rows = {};
  const metricMap = [
    ['ALL', 'http_req_duration', 'http_req_failed'],
    ['list-acled-events', 'ep_list_acled_events', 'err_list_acled_events'],
    ['list-ucdp-events', 'ep_list_ucdp_events', 'err_list_ucdp_events'],
    ['list-unrest-events', 'ep_list_unrest_events', 'err_list_unrest_events'],
    ['list-military-bases', 'ep_list_military_bases', 'err_list_military_bases'],
    ['get-pizzint-status', 'ep_get_pizzint_status', 'err_get_pizzint_status'],
    ['list-source-items', 'ep_list_source_items', 'err_list_source_items'],
    ['user-api-key', 'ep_user_api_key', 'err_user_api_key'],
  ];

  const lines = [
    '',
    'Endpoint                 | Count |  p50 ms |  p95 ms |  p99 ms | Err %',
    '-------------------------+-------+---------+---------+---------+------',
  ];

  for (const [label, trendKey, errKey] of metricMap) {
    const t = data.metrics[trendKey]?.values ?? {};
    const e = data.metrics[errKey]?.values ?? {};
    const errPct = ((e.rate ?? e.value ?? 0) * 100);
    const count = label === 'ALL'
      ? (t.count ?? data.metrics.http_reqs?.values?.count ?? 0)
      : (t.count ?? 0);
    rows[label] = {
      count,
      p50: fmt(t.med),
      p95: fmt(t['p(95)']),
      p99: fmt(t['p(99)']),
      max: fmt(t.max),
      errPct: fmt(errPct),
    };
    if (coverage[label]) {
      const samples = metric => data.metrics[metric.name]?.values?.count ?? 0;
      const visited = PATHS[label].filter((_, i) => samples(coverage[label].paths[i]) > 0);
      rows[label].distinctPaths = new Set(visited).size;
      rows[label].paidSamples = coverage[label].paid.map(samples);
    }
    const errDisplay = typeof rows[label].errPct === 'number' ? rows[label].errPct.toFixed(1) : '-';
    lines.push(
      `${label.padEnd(24)} | ${String(rows[label].count).padStart(5)} | ${String(rows[label].p50 ?? '-').padStart(7)} | ${String(rows[label].p95 ?? '-').padStart(7)} | ${String(rows[label].p99 ?? '-').padStart(7)} | ${errDisplay.padStart(5)}`,
    );
  }
  lines.push('');

  const outputs = { stdout: lines.join('\n') + '\n' };
  if (SUMMARY_OUT) {
    outputs[SUMMARY_OUT] = JSON.stringify({
      rate: RATE,
      duration: DURATION,
      droppedIterations: data.metrics.dropped_iterations?.values?.count ?? 0,
      endpoints: rows,
    }, null, 2) + '\n';
  }
  return outputs;
}
