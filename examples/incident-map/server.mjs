import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IncidentMapStore } from './lib/map-sync.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const INDEX_HTML = readFileSync(join(__dirname, 'public', 'index.html'), 'utf8');
export const MAX_WEBHOOK_BODY_BYTES = 256 * 1024;

function redactSecrets(text, secrets) {
  let out = String(text ?? '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return out;
}

function buildQueryParams(query) {
  const params = new URLSearchParams();
  if (query.euOnly) params.set('eu_only', 'true');
  for (const c of query.countries ?? []) params.append('countries', c);
  if (query.bbox) params.set('bbox', query.bbox);
  if (query.lat !== undefined) params.set('lat', String(query.lat));
  if (query.lon !== undefined) params.set('lon', String(query.lon));
  if (query.radiusKm !== undefined) params.set('radius_km', String(query.radiusKm));
  if (query.includeApproximate) params.set('include_approximate', 'true');
  if (query.includeUnknownLocation) params.set('include_unknown_location', 'true');
  if (query.from) params.set('from', String(query.from));
  if (query.to) params.set('to', String(query.to));
  if (query.timeField) params.set('time_field', query.timeField);
  for (const cat of query.categories ?? []) params.append('categories', cat);
  if (query.minSeverity) params.set('min_severity', query.minSeverity);
  for (const st of query.statuses ?? []) params.append('statuses', st);
  if (query.minConfidence) params.set('min_confidence', query.minConfidence);
  if (query.pageSize) params.set('page_size', String(query.pageSize));
  if (query.cursor) params.set('cursor', query.cursor);
  if (query.checkpoint) params.set('checkpoint', query.checkpoint);
  return params;
}

export function createRemoteIncidentClient({ apiBaseUrl = 'https://api.worldmonitor.app', apiKey }) {
  async function getJson(path, query) {
    const url = new URL(path, apiBaseUrl);
    url.search = buildQueryParams(query).toString();
    const res = await fetch(url, {
      method: 'GET',
      signal: AbortSignal.timeout(10_000),
      headers: {
        'X-WorldMonitor-Key': apiKey,
        'User-Agent': 'worldmonitor-incident-map-example/1.0',
      },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}: ${body.slice(0, 200)}`);
    }
    return res.json();
  }

  return {
    fetchListIncidents: (query) => getJson('/api/incidents/v1/list-incidents', query),
    fetchListIncidentChanges: (query) => getJson('/api/incidents/v1/list-incident-changes', query),
  };
}

export function createIncidentMapServer(opts) {
  const store = opts.store ?? new IncidentMapStore();
  const apiKey = opts.apiKey ?? '';
  const webhookSecret = opts.webhookSecret ?? '';
  const secrets = [apiKey, webhookSecret].filter(Boolean);
  const log = opts.log ?? ((line) => console.log(line));
  const safeLog = (msg) => log(redactSecrets(msg, secrets));
  const now = opts.now ?? (() => Date.now());
  const defaultQuery = opts.defaultQuery ?? {
    euOnly: true,
    countries: ['FR'],
    minSeverity: 'medium',
    includeUnknownLocation: true,
    statuses: ['new', 'developing'],
    pageSize: 50,
  };

  const remote = !opts.fetchListIncidents || !opts.fetchListIncidentChanges
    ? createRemoteIncidentClient({ apiBaseUrl: opts.apiBaseUrl, apiKey })
    : null;
  const fetchListIncidents = opts.fetchListIncidents ?? remote.fetchListIncidents;
  const fetchListIncidentChanges = opts.fetchListIncidentChanges ?? remote.fetchListIncidentChanges;

  const server = createServer((req, res) => {
    let reqUrl;
    try {
      reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, reason: 'invalid_request_target' }));
      return;
    }

    // A public tunnel may forward signed deliveries, never the local UI or feed.
    const signedReceiver = req.method === 'POST' && reqUrl.pathname === '/webhooks/incidents';
    if (!signedReceiver) {
      const host = req.headers.host;
      const site = req.headers['sec-fetch-site'];
      const origin = req.headers.origin;
      if (!/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(host ?? '') ||
          ((origin !== undefined || req.method === 'POST') && origin !== `http://${host}`) ||
          (site && site !== 'same-origin' && !(site === 'none' && req.method === 'GET'))) {
        res.writeHead(403, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
    }

    if (req.method === 'GET' && reqUrl.pathname === '/') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(INDEX_HTML);
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/api/map-state') {
      const payload = JSON.stringify(store.getPublicState());
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(payload);
      return;
    }

    if (signedReceiver) {
      const declaredLength = Number(req.headers['content-length']);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_WEBHOOK_BODY_BYTES) {
        res.writeHead(413, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify({ ok: false, reason: 'payload_too_large' }));
        req.resume();
        return;
      }
      const chunks = [];
      let totalBytes = 0;
      let tooLarge = false;
      req.on('data', (chunk) => {
        if (tooLarge) return;
        totalBytes += chunk.length;
        if (totalBytes > MAX_WEBHOOK_BODY_BYTES) {
          tooLarge = true;
          chunks.length = 0;
          res.writeHead(413, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end(JSON.stringify({ ok: false, reason: 'payload_too_large' }));
          req.resume();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (tooLarge) return;
        const rawBody = Buffer.concat(chunks).toString('utf8');
        const result = store.applyWebhook(rawBody, req.headers, webhookSecret, now());
        safeLog(`[incident-map] webhook status=${result.status} duplicate=${Boolean(result.duplicate)} reason=${result.reason ?? 'ok'}`);
        res.writeHead(result.status, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify(result));
      });
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/api/reconcile') {
      store
        .reconcile(fetchListIncidentChanges, fetchListIncidents, defaultQuery, now())
        .then((state) => {
          safeLog(`[incident-map] reconciled mode=${state.syncMode} pins=${state.pinCount} unlocated=${state.unlocatedCount}`);
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end(JSON.stringify(state));
        })
        .catch((err) => {
          safeLog(`[incident-map] reconcile failed: ${err?.message ?? err}`);
          res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'reconcile_failed' }));
        });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });

  server.on('clientError', (_err, socket) => {
    if (socket.writable) {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    }
  });

  return {
    server,
    store,
    backfill: (query = defaultQuery) => store.backfill(fetchListIncidents, query, now()),
    reconcile: (query = defaultQuery) => store.reconcile(fetchListIncidentChanges, fetchListIncidents, query, now()),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const apiKey = process.env.WORLDMONITOR_API_KEY ?? '';
  const webhookSecret = process.env.WORLDMONITOR_WEBHOOK_SECRET ?? '';
  const port = Number(process.env.PORT ?? 8787);
  if (!apiKey) {
    console.error('Set WORLDMONITOR_API_KEY in the server environment (never in browser code).');
    process.exit(1);
  }
  const app = createIncidentMapServer({
    apiBaseUrl: process.env.WORLDMONITOR_API_BASE_URL ?? 'https://api.worldmonitor.app',
    apiKey,
    webhookSecret,
  });
  await app.backfill();
  app.server.listen(port, '127.0.0.1', () => {
    console.log(`[incident-map] listening on http://127.0.0.1:${port}`);
  });
}
