#!/usr/bin/env node
/**
 * Local production-bundled HTTP server for the hot WorldMonitor Edge RPC
 * domain gateways. Serves the minified esbuild bundles from perf/.dist/
 * backed by the local mock Upstash/Convex server.
 */
import http from 'node:http';
import { existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildHotDomains, HOT_DOMAINS } from './build-api.mjs';
import { createMockBackend } from './mock-backend.mjs';
import { PERF_CONVEX_SECRET, PERF_REDIS_TOKEN, PERF_SESSION_SECRET } from './fixtures.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const distDir = resolve(__dirname, '.dist');

export async function startPerfApiServer({
  port = Number(process.env.PERF_API_PORT ?? 4100),
  redisDelayMs = Number(process.env.PERF_REDIS_DELAY_MS ?? 10),
  convexDelayMs = Number(process.env.PERF_CONVEX_DELAY_MS ?? 25),
  rebuild = false,
  quiet = false,
} = {}) {
  if (rebuild || !existsSync(resolve(distDir, 'conflict.mjs'))) {
    await buildHotDomains({ quiet });
  }

  const backend = createMockBackend({ redisDelayMs, convexDelayMs });
  const backendPort = await backend.listen(0);
  const backendUrl = `http://127.0.0.1:${backendPort}`;

  // Configure production-like env pointing strictly to our local mock backend.
  process.env.VERCEL_ENV = 'production';
  process.env.DODO_PAYMENTS_ENVIRONMENT = 'live_mode';
  process.env.WM_SESSION_SECRET = PERF_SESSION_SECRET;
  process.env.UPSTASH_REDIS_REST_URL = backendUrl;
  process.env.UPSTASH_REDIS_REST_TOKEN = PERF_REDIS_TOKEN;
  process.env.CONVEX_SITE_URL = backendUrl;
  process.env.CONVEX_SERVER_SHARED_SECRET = PERF_CONVEX_SECRET;
  process.env.API_RATE_LIMIT_ENFORCE = 'true';
  // Disable external telemetry & Sentry so zero packets leave localhost.
  delete process.env.AXIOM_API_TOKEN;
  delete process.env.AXIOM_DATASET;
  delete process.env.SENTRY_DSN;

  // Load production bundles with cache-busting query so sequential runs get fresh isolates.
  const bust = Date.now();
  const handlers = new Map();
  for (const { name } of HOT_DOMAINS) {
    const mod = await import(`${pathToFileURL(resolve(distDir, `${name}.mjs`)).href}?t=${bust}`);
    handlers.set(`/api/${name}/v1/`, mod.default);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
      if (url.pathname === '/__health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, backendUrl }));
        return;
      }

      let domainHandler = null;
      for (const [prefix, h] of handlers) {
        if (url.pathname.startsWith(prefix)) {
          domainHandler = h;
          break;
        }
      }
      if (!domainHandler) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end('{"error":"not_found"}');
        return;
      }

      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) headers.set(k, v.join(', '));
        else headers.set(k, v);
      }

      let body = undefined;
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        if (chunks.length > 0) body = Buffer.concat(chunks);
      }

      const webReq = new Request(url.toString(), {
        method: req.method,
        headers,
        body,
      });

      const pendingBg = [];
      const ctx = {
        waitUntil(p) {
          pendingBg.push(Promise.resolve(p).catch(() => {}));
        },
      };

      const webRes = await domainHandler(webReq, ctx);
      const outHeaders = {};
      webRes.headers.forEach((v, k) => {
        outHeaders[k] = v;
      });
      const buf = webRes.body ? Buffer.from(await webRes.arrayBuffer()) : Buffer.alloc(0);
      res.writeHead(webRes.status, outHeaders);
      res.end(buf);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: String(err?.message ?? err) }));
    }
  });

  server.keepAliveTimeout = 60_000;
  server.headersTimeout = 65_000;

  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const apiUrl = `http://127.0.0.1:${actualPort}`;

  if (!quiet) {
    console.log(`[perf:api-server] listening on ${apiUrl} (mock backend: ${backendUrl}, redis=${redisDelayMs}ms, convex=${convexDelayMs}ms)`);
  }

  return {
    apiUrl,
    backendUrl,
    backend,
    server,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      await backend.close();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await startPerfApiServer({ rebuild: process.argv.includes('--rebuild') });
}
