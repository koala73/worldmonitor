#!/usr/bin/env node
/**
 * Local mock Upstash Redis REST + Convex internal API server for deterministic
 * offline API load testing and tracing.
 *
 * Never touches production Upstash, production Convex, or any external host.
 */
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { buildFixtures, PERF_CONVEX_SECRET } from './fixtures.mjs';

function delay(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function createMockBackend({
  redisDelayMs = Number(process.env.PERF_REDIS_DELAY_MS ?? 10),
  convexDelayMs = Number(process.env.PERF_CONVEX_DELAY_MS ?? 25),
} = {}) {
  const fixtures = buildFixtures();
  const { kv, hashes, sets, geo, userEntries, userEntitlements } = fixtures;
  const counters = new Map();
  const stats = {
    redisHttpCalls: 0,
    redisCommands: 0,
    redisBytesOut: 0,
    convexCalls: 0,
    byCommand: {},
  };

  function recordCmd(cmd) {
    const upper = String(cmd).toUpperCase();
    stats.redisCommands += 1;
    stats.byCommand[upper] = (stats.byCommand[upper] ?? 0) + 1;
  }

  function execCommand(cmdArr) {
    if (!Array.isArray(cmdArr) || cmdArr.length === 0) return { error: 'empty command' };
    const op = String(cmdArr[0]).toUpperCase();
    recordCmd(op);

    switch (op) {
      case 'GET': {
        const key = String(cmdArr[1] ?? '');
        const val = kv.get(key) ?? null;
        return { result: val };
      }
      case 'MGET': {
        const keys = cmdArr.slice(1).map(String);
        return { result: keys.map((k) => kv.get(k) ?? null) };
      }
      case 'SET': {
        const key = String(cmdArr[1] ?? '');
        const value = String(cmdArr[2] ?? '');
        const hasNx = cmdArr.slice(3).some((arg) => String(arg).toUpperCase() === 'NX');
        if (hasNx && kv.has(key)) return { result: null };
        kv.set(key, value);
        return { result: 'OK' };
      }
      case 'DEL': {
        let deleted = 0;
        for (const k of cmdArr.slice(1)) {
          if (kv.delete(String(k))) deleted += 1;
        }
        return { result: deleted };
      }
      case 'INCR': {
        const key = String(cmdArr[1] ?? '');
        const next = (counters.get(key) ?? 0) + 1;
        counters.set(key, next);
        return { result: next };
      }
      case 'DECR': {
        const key = String(cmdArr[1] ?? '');
        const next = Math.max(0, (counters.get(key) ?? 0) - 1);
        counters.set(key, next);
        return { result: next };
      }
      case 'EXPIRE':
      case 'PEXPIRE':
        return { result: 1 };
      case 'SMEMBERS': {
        const key = String(cmdArr[1] ?? '');
        return { result: sets.get(key) ?? [] };
      }
      case 'HMGET': {
        const key = String(cmdArr[1] ?? '');
        const hash = hashes.get(key);
        const fields = cmdArr.slice(2).map(String);
        return { result: fields.map((f) => hash?.get(f) ?? null) };
      }
      case 'GEOSEARCH': {
        // ['GEOSEARCH', key, 'FROMLONLAT', lon, lat, 'BYBOX', widthKm, heightKm, 'km', 'ASC', 'COUNT', count]
        const key = String(cmdArr[1] ?? '');
        const points = geo.get(key) ?? [];
        const lon = Number(cmdArr[3] ?? 0);
        const lat = Number(cmdArr[4] ?? 0);
        const widthKm = Number(cmdArr[6] ?? 100);
        const heightKm = Number(cmdArr[7] ?? 100);
        const countIdx = cmdArr.findIndex((x) => String(x).toUpperCase() === 'COUNT');
        const cap = countIdx >= 0 ? Number(cmdArr[countIdx + 1] ?? 1000) : 1000;
        const halfLatDeg = (heightKm / 2) / 111;
        const cosLat = Math.max(0.1, Math.cos((lat * Math.PI) / 180));
        const halfLonDeg = (widthKm / 2) / (111 * cosLat);
        const matches = [];
        for (const p of points) {
          if (Math.abs(p.lat - lat) <= halfLatDeg && Math.abs(p.lon - lon) <= halfLonDeg) {
            matches.push({ id: p.id, d: haversineKm(lat, lon, p.lat, p.lon) });
          }
        }
        matches.sort((a, b) => a.d - b.d);
        return { result: matches.slice(0, cap).map((m) => m.id) };
      }
      case 'EVAL':
      case 'EVALSHA': {
        // @upstash/ratelimit slidingWindow returns [remaining, effectiveLimit]
        // Detect ratelimit script by ARGV[1] (limit) or default to generous allow.
        const numKeys = Number(cmdArr[2] ?? 0);
        const argvStart = 3 + numKeys;
        const limit = Number(cmdArr[argvStart] ?? 600);
        const effectiveLimit = Number.isFinite(limit) && limit > 0 ? limit : 600;
        // Never deny under normal load-test throughput (we test rate-limit mechanics
        // with realistic Redis RTT without falsely 429-ing the constant-arrival-rate run).
        return { result: [effectiveLimit - 1, effectiveLimit] };
      }
      case 'SCRIPT': {
        return { result: '0000000000000000000000000000000000000000' };
      }
      default:
        return { result: null };
    }
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = url.pathname;

      if (pathname === '/__stats') {
        const body = JSON.stringify(stats);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(body);
        return;
      }
      if (pathname === '/__reset-stats' && req.method === 'POST') {
        stats.redisHttpCalls = 0;
        stats.redisCommands = 0;
        stats.redisBytesOut = 0;
        stats.convexCalls = 0;
        stats.byCommand = {};
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }
      if (pathname === '/__reset-ephemeral' && req.method === 'POST') {
        // Clear dynamic computed cache keys (e.g. military:bases:v2:*) without touching seed keys.
        for (const k of [...kv.keys()]) {
          if (k.startsWith('military:bases:v2:')) kv.delete(k);
        }
        counters.clear();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }

      // Convex internal endpoints
      if (pathname === '/api/internal-validate-api-key' && req.method === 'POST') {
        stats.convexCalls += 1;
        await delay(convexDelayMs);
        if (req.headers['x-convex-shared-secret'] !== PERF_CONVEX_SECRET) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end('{"error":"unauthorized"}');
          return;
        }
        const raw = await readBody(req);
        const { keyHash } = JSON.parse(raw || '{}');
        const entry = userEntries[keyHash] ?? null;
        const payload = entry
          ? {
              userId: entry.userId,
              id: entry.keyId,
              name: entry.name,
              keyKind: entry.keyKind,
              activeKeyRank: entry.activeKeyRank,
            }
          : null;
        const out = JSON.stringify(payload);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(out);
        return;
      }

      if (pathname === '/api/internal-entitlements' && req.method === 'POST') {
        stats.convexCalls += 1;
        await delay(convexDelayMs);
        if (req.headers['x-convex-shared-secret'] !== PERF_CONVEX_SECRET) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end('{"error":"unauthorized"}');
          return;
        }
        const raw = await readBody(req);
        const { userId } = JSON.parse(raw || '{}');
        const out = JSON.stringify(userEntitlements[userId] ?? null);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(out);
        return;
      }

      // Upstash Redis REST API
      stats.redisHttpCalls += 1;
      await delay(redisDelayMs);

      if (pathname.startsWith('/get/')) {
        const key = decodeURIComponent(pathname.slice('/get/'.length));
        const result = execCommand(['GET', key]);
        const out = JSON.stringify(result);
        stats.redisBytesOut += Buffer.byteLength(out);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(out);
        return;
      }

      if (pathname.startsWith('/del/')) {
        const key = decodeURIComponent(pathname.slice('/del/'.length));
        const result = execCommand(['DEL', key]);
        const out = JSON.stringify(result);
        stats.redisBytesOut += Buffer.byteLength(out);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(out);
        return;
      }

      if (pathname === '/pipeline' || pathname === '/multi-exec') {
        const raw = await readBody(req);
        const commands = JSON.parse(raw || '[]');
        const results = Array.isArray(commands) ? commands.map(execCommand) : [];
        const out = JSON.stringify(results);
        stats.redisBytesOut += Buffer.byteLength(out);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(out);
        return;
      }

      if (pathname === '/' && req.method === 'POST') {
        const raw = await readBody(req);
        const cmd = JSON.parse(raw || '[]');
        const result = execCommand(cmd);
        const out = JSON.stringify(result);
        stats.redisBytesOut += Buffer.byteLength(out);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(out);
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{"error":"not_found"}');
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: String(err?.message ?? err) }));
    }
  });

  server.keepAliveTimeout = 60_000;
  server.headersTimeout = 65_000;

  return {
    server,
    fixtures,
    stats,
    async listen(port = 0) {
      await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
      const addr = server.address();
      return typeof addr === 'object' && addr ? addr.port : port;
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PERF_MOCK_PORT ?? 4101);
  const backend = createMockBackend();
  const actualPort = await backend.listen(port);
  console.log(`[perf:mock-backend] listening on http://127.0.0.1:${actualPort}`);
}
