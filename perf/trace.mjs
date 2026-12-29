#!/usr/bin/env node
/**
 * Per-endpoint millisecond tracer: instruments every outbound fetch (Upstash Redis
 * & Convex) and wall-clock request duration so we know exactly where each
 * millisecond of each hot endpoint's p99 goes.
 */
import { startPerfApiServer } from './api-server.mjs';
import { PERF_SESSION_SECRET, USER_A_KEY } from './fixtures.mjs';

async function mintSessionToken() {
  process.env.WM_SESSION_SECRET = PERF_SESSION_SECRET;
  const { issueSessionToken } = await import('../api/_session.js');
  const { token } = await issueSessionToken();
  return token;
}

const srv = await startPerfApiServer({ port: 0, redisDelayMs: 10, convexDelayMs: 25, rebuild: false, quiet: true });
const sessionToken = await mintSessionToken();

// Wrap globalThis.fetch to record exact timing & sequential waves of Redis/Convex calls!
const origFetch = globalThis.fetch;
let activeTrace = null;

globalThis.fetch = async function tracedFetch(input, init) {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const trace = activeTrace;
  if (!trace || !url.startsWith(srv.backendUrl)) {
    return origFetch(input, init);
  }
  const t0 = performance.now();
  let label = url.slice(srv.backendUrl.length);
  if (label === '/pipeline' || label === '/' || label === '/multi-exec') {
    try {
      const parsed = JSON.parse(String(init?.body ?? '[]'));
      if (Array.isArray(parsed) && Array.isArray(parsed[0])) {
        const ops = parsed.map((c) => `${c[0]}(${String(c[1] ?? '').slice(0, 28)})`).slice(0, 3);
        label = `${label}[${ops.join(',')}${parsed.length > 3 ? `,..+${parsed.length - 3}` : ''}]`;
      } else if (Array.isArray(parsed)) {
        label = `${label}[${parsed[0]}(${String(parsed[1] ?? '').slice(0, 32)})]`;
      }
    } catch { /* ignore */ }
  }
  const res = await origFetch(input, init);
  const t1 = performance.now();
  if (!trace.finished) {
    trace.calls.push({
      label,
      startMs: Number((t0 - trace.t0).toFixed(2)),
      endMs: Number((t1 - trace.t0).toFixed(2)),
      durMs: Number((t1 - t0).toFixed(2)),
    });
  }
  return res;
};

async function traceEndpoint(name, path, headers, resetEphemeral = false) {
  if (resetEphemeral) {
    await origFetch(`${srv.backendUrl}/__reset-ephemeral`, { method: 'POST' });
  }
  await origFetch(`${srv.backendUrl}/__reset-stats`, { method: 'POST' });
  const t0 = performance.now();
  const trace = { t0, calls: [], finished: false };
  activeTrace = trace;
  const res = await origFetch(`${srv.apiUrl}${path}`, { headers });
  const body = await res.arrayBuffer();
  const totalMs = Number((performance.now() - t0).toFixed(2));
  trace.finished = true;
  const calls = trace.calls;
  activeTrace = null;
  const stats = await (await origFetch(`${srv.backendUrl}/__stats`)).json();

  // Compute merged busy network intervals (wall-clock time spent waiting on Redis/Convex)
  const sorted = [...calls].sort((a, b) => a.startMs - b.startMs);
  let netWallMs = 0;
  let curStart = -1;
  let curEnd = -1;
  let waves = 0;
  for (const c of sorted) {
    if (c.startMs > curEnd + 0.5) {
      if (curEnd >= 0) netWallMs += curEnd - curStart;
      curStart = c.startMs;
      curEnd = c.endMs;
      waves += 1;
    } else {
      curEnd = Math.max(curEnd, c.endMs);
    }
  }
  if (curEnd >= 0) netWallMs += curEnd - curStart;
  const cpuAndOverheadMs = Number(Math.max(0, totalMs - netWallMs).toFixed(2));

  console.log(`\n=== TRACE: ${name} ===`);
  console.log(
    `status=${res.status} total=${totalMs}ms | netWall=${netWallMs.toFixed(1)}ms (${waves} sequential waves, ${calls.length} HTTP calls) | cpu+parse+serialize=${cpuAndOverheadMs}ms | redisOut=${(stats.redisBytesOut / 1024).toFixed(1)}KB | resBytes=${(body.byteLength / 1024).toFixed(1)}KB`,
  );
  for (const c of calls) {
    console.log(`  [${String(c.startMs).padStart(6)}ms -> ${String(c.endMs).padStart(6)}ms] (${String(c.durMs).padStart(5)}ms) ${c.label}`);
  }
}

const sessionHeaders = { 'X-WorldMonitor-Key': sessionToken, Origin: 'https://www.worldmonitor.app' };
const userKeyHeaders = { 'X-WorldMonitor-Key': USER_A_KEY };
const paths = srv.backend.fixtures.endpointPaths;

// Warmup once
await origFetch(`${srv.apiUrl}${paths['get-pizzint-status'][1]}`, { headers: sessionHeaders });

await traceEndpoint('list-acled-events (session, filtered)', paths['list-acled-events'][1], sessionHeaders);
await traceEndpoint('list-ucdp-events (session, unfiltered 1.15MB)', paths['list-ucdp-events'][0], sessionHeaders);
await traceEndpoint('list-ucdp-events (session, filtered)', paths['list-ucdp-events'][1], sessionHeaders);
await traceEndpoint('list-unrest-events (session, unfiltered)', paths['list-unrest-events'][0], sessionHeaders);
await traceEndpoint('list-military-bases (session, cold bbox)', paths['list-military-bases'][0], sessionHeaders, true);
await traceEndpoint('list-military-bases (session, warm bbox)', paths['list-military-bases'][0], sessionHeaders, false);
await traceEndpoint('get-pizzint-status (session, include_gdelt=true)', paths['get-pizzint-status'][0], sessionHeaders);
await traceEndpoint('list-source-items (session, 3 feeds)', paths['list-source-items'][0], sessionHeaders);
await traceEndpoint('list-source-items (USER API KEY wm_)', paths['list-source-items'][0], userKeyHeaders);
await traceEndpoint('list-unrest-events (USER API KEY wm_)', paths['list-unrest-events'][0], userKeyHeaders);

await srv.close();
