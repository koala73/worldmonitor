#!/usr/bin/env node
import http, { createServer } from 'node:http';
import https from 'node:https';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import dns from 'node:dns/promises';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { brotliCompress, constants as zlibConstants, gunzip, gzipSync } from 'node:zlib';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// The desktop shell sends LOCAL_API_TOKEN and the keychain secrets as one JSON
// object on stdin, then closes the pipe. They never go in the spawn
// environment, because any process of the same OS user can read that
// (`ps eww`, /proc/<pid>/environ) without the macOS keychain prompt. Setting
// process.env here does not change the kernel's copy of the spawn environment.
// This runs before any module-level read of process.env below.
const STDIN_BOOTSTRAP_FLAG = 'LOCAL_API_BOOTSTRAP_STDIN';
const STDIN_BOOTSTRAP_KEY = /^[A-Z][A-Z0-9_]*$/;

async function readStdinBootstrap(stream, { maxBytes = 256 * 1024, timeoutMs = 10_000 } = {}) {
  const chunks = [];
  let total = 0;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('stdin bootstrap timed out')), timeoutMs);
  });
  const read = (async () => {
    for await (const chunk of stream) {
      total += chunk.length;
      if (total > maxBytes) throw new Error('stdin bootstrap too large');
      chunks.push(chunk);
    }
  })();
  try {
    await Promise.race([read, timeout]);
  } finally {
    clearTimeout(timer);
    stream.destroy?.();
  }
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('stdin bootstrap is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('stdin bootstrap must be a JSON object');
  }
  const values = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!STDIN_BOOTSTRAP_KEY.test(key)) throw new Error('stdin bootstrap has an invalid key');
    if (typeof value !== 'string') throw new Error(`stdin bootstrap value for ${key} must be a string`);
    values[key] = value;
  }
  if (!values.LOCAL_API_TOKEN) throw new Error('stdin bootstrap is missing LOCAL_API_TOKEN');
  return values;
}

function applyStdinBootstrap(values, env = process.env) {
  for (const [key, value] of Object.entries(values)) env[key] = value;
}

if (process.env[STDIN_BOOTSTRAP_FLAG] === '1' && isMainModule()) {
  delete process.env[STDIN_BOOTSTRAP_FLAG];
  try {
    applyStdinBootstrap(await readStdinBootstrap(process.stdin));
  } catch (error) {
    console.error(`[local-api] startup failed: ${error.message}`);
    process.exit(1);
  }
}

const sharedResourceRoot = process.env.LOCAL_API_RESOURCE_DIR
  || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { getConfiguredLlmHealthProviders } = await import(
  pathToFileURL(path.join(sharedResourceRoot, 'shared/llm-health-providers.js')).href
);
const { isSelfHostRelayPath } = await import(
  pathToFileURL(path.join(sharedResourceRoot, 'shared/selfhost-relay-paths.js')).href
);
// The hosted /api/rss-proxy feed allowlist, so Docker mode enforces the same
// host set. api/ ships next to shared/ in both the Docker image and the bundle.
const { isAllowedDomain: isAllowedRssDomain } = await import(
  pathToFileURL(path.join(sharedResourceRoot, 'api/_rss-allowed-domain-match.js')).href
);
const { RSS_BROWSER_UA, rssHostExtraHeaders } = createRequire(import.meta.url)(
  path.join(sharedResourceRoot, 'scripts/shared/rss-host-headers.cjs'),
);

const brotliCompressAsync = promisify(brotliCompress);
// Node defaults to quality 11, which is meant for build-time files and takes
// about half a second on a 677 KB response.
const BROTLI_RESPONSE_OPTIONS = { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 } };
const gunzipAsync = promisify(gunzip);
const LOCAL_API_TRANSPORT_HEADER = 'x-worldmonitor-local-token';
const MAX_REGISTRATION_BODY_BYTES = 16 * 1024;
const MAX_REGISTRATION_EMAIL_LENGTH = 254;

// Monkey-patch globalThis.fetch to force IPv4 for HTTPS requests.
// Node.js built-in fetch (undici) tries IPv6 first via Happy Eyeballs.
// Government APIs (EIA, NASA FIRMS, FRED) publish AAAA records but their
// IPv6 endpoints time out, causing ETIMEDOUT. This override ensures ALL
// fetch() calls in dynamically-loaded handler modules (api/*.js) use IPv4.
const _originalFetch = globalThis.fetch;
const ALLOW_PRIVATE_NETWORK_FETCH = Symbol('worldmonitor.allowPrivateNetworkFetch');
// Resolve at response headers with a streaming body instead of buffering the
// whole response. Used by the self-host relay and desktop SSE cloud routes
// (/api/chat-analyst, /api/widget-agent): text/event-stream responses would
// otherwise buffer inside the short headers timeout until the stream closes.
const STREAM_RESPONSE_FETCH = Symbol('worldmonitor.streamResponseFetch');
// Per-request socket idle timeout floor for buffered cloud routes whose outer
// deadline exceeds the generic 12s _upstreamIdleTimeoutMs (e.g. slow LLM RPCs).
const UPSTREAM_IDLE_TIMEOUT_MS_FETCH = Symbol('worldmonitor.upstreamIdleTimeoutMs');
// Socket inactivity bound for a streamed body. An SSE answer can pause while
// the model thinks; this matches nginx's 120s proxy_read_timeout on /api/.
const STREAM_BODY_IDLE_TIMEOUT_MS = 120_000;
const sidecarAllowedPrivateFetchOrigins = new Set();
// Origins exempt from the global 6-slot external upstream semaphore:
// - The sidecar's own listen origins: nested calls into this same process
//   (MCP registry tools calling sibling /api routes) must not hold an upstream
//   slot while the nested handler needs one, or six concurrent self-calls wedge
//   until their timeouts fire (#5449).
// - Docker's configured Redis REST origin (UPSTASH_REDIS_REST_URL): every
//   fail-closed rate-limit check and cache read depends on local Redis, so
//   queuing it behind slow external RSS/API fetches starves the 1s non-Lua
//   rate-limit fallback into HTTP 503s while redis-rest itself is idle (#12452).
// - The configured cloud origin, only while cloud fallback is on: a dashboard
//   load has 24-29 cloud calls in flight, and time spent queued for a slot
//   counts against each call's deadline (CLOUD_PROXY_TIMEOUT_MS), so queued
//   calls fell back to local handlers that have no data.
const sidecarSlotExemptOrigins = new Set();

function normalizeRequestBody(body) {
  if (body == null) return null;
  if (typeof body === 'string' || Buffer.isBuffer(body) || body instanceof Uint8Array) return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  return body;
}

async function resolveRequestBody(input, init, method, isRequest) {
  if (method === 'GET' || method === 'HEAD') return null;

  if (init?.body != null) {
    return normalizeRequestBody(init.body);
  }

  if (isRequest && input?.body) {
    const clone = typeof input.clone === 'function' ? input.clone() : input;
    const buffer = await clone.arrayBuffer();
    return normalizeRequestBody(buffer);
  }

  return null;
}

function buildSafeResponse(statusCode, statusText, headers, bodyBuffer) {
  const status = Number.isInteger(statusCode) ? statusCode : 500;
  const body = (status === 204 || status === 205 || status === 304) ? null : bodyBuffer;
  return new Response(body, { status, statusText, headers });
}

// Constant-time token check. Only the length can differ in timing, and the
// token length is not secret; the content is compared with timingSafeEqual.
function tokenMatches(candidate, expected) {
  if (typeof candidate !== 'string' || !candidate) return false;
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function isTransientVerificationError(error) {
  if (!(error instanceof Error)) return false;
  const code = typeof error.code === 'string' ? error.code : '';
  if (code && ['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)) {
    return true;
  }
  if (error.name === 'AbortError') return true;
  return /timed out|timeout|network|fetch failed|failed to fetch|socket hang up/i.test(error.message);
}

// Global concurrency limiter for upstream requests.
let _activeUpstream = 0;
const _upstreamQueue = [];
const MAX_CONCURRENT_UPSTREAM = 6;
// Inactivity timeout for ipv4Fetch's upstream requests. req.setTimeout fires
// after this many ms with NO socket activity (it resets on data, so a slow
// but active transfer is unaffected) -- protects against a peer that accepts
// the connection and then goes fully silent (no FIN/RST, no more bytes),
// which none of the other terminal-event listeners below ever observe.
// Matches fetchWithTimeout()'s own default timeoutMs for consistency.
// Mutable (not const) only so tests can shrink it -- production always runs
// at the default.
let _upstreamIdleTimeoutMs = 12000;
// The configured Ollama server sends nothing until a non-streaming completion
// ends, so its silence is inference. This bound outlasts the longest server
// LLM deadline (60s), so the caller's own deadline ends a slow completion and
// this only reclaims a slot from a server that truly hangs.
let _ollamaIdleTimeoutMs = 90000;
function acquireUpstreamSlot(signal) {
  if (signal?.aborted) {
    return Promise.reject(new Error('aborted by signal'));
  }
  if (_activeUpstream < MAX_CONCURRENT_UPSTREAM) {
    _activeUpstream++;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      const idx = _upstreamQueue.indexOf(grant);
      if (idx !== -1) _upstreamQueue.splice(idx, 1);
      reject(new Error('aborted by signal'));
    };
    const grant = () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    _upstreamQueue.push(grant);
  });
}
function releaseUpstreamSlot() {
  if (_upstreamQueue.length > 0) {
    _upstreamQueue.shift()();
  } else {
    _activeUpstream--;
  }
}

// JSON literal safe to interpolate into an inline <script>: escapes the
// characters that can close the element or start an HTML comment.
function jsonForScript(value) {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function isYahooFinanceHost(hostname) {
  // URL keeps a DNS-absolute trailing dot, which still names the same host.
  const host = hostname.endsWith('.') ? hostname.slice(0, -1) : hostname;
  return host === 'finance.yahoo.com' || host.endsWith('.finance.yahoo.com');
}

// Global Yahoo Finance rate gate — shared across ALL handler bundles.
let _yahooLastReq = 0;
let _yahooQueue = Promise.resolve();
function sidecarYahooGate() {
  _yahooQueue = _yahooQueue.then(async () => {
    const elapsed = Date.now() - _yahooLastReq;
    if (elapsed < 600) await new Promise(r => setTimeout(r, 600 - elapsed));
    _yahooLastReq = Date.now();
  });
  return _yahooQueue;
}

function redactUrlForLog(rawUrl) {
  try {
    const redacted = new URL(String(rawUrl));
    redacted.username = '';
    redacted.password = '';
    redacted.search = '';
    redacted.hash = '';
    return redacted.toString();
  } catch {
    return String(rawUrl);
  }
}

function makeSsrfBlockedError(reason, rawUrl) {
  const error = new Error(`SSRF blocked: ${reason} (url=${redactUrlForLog(rawUrl)})`);
  error.code = 'ERR_SSRF_BLOCKED';
  return error;
}

function firstIPv4Address(addresses = []) {
  return addresses.find((addr) => isIP(addr) === 4) ?? null;
}

function firstIPv6Address(addresses = []) {
  return addresses.find((addr) => isIP(addr) === 6) ?? null;
}

// IPv4-first, IPv6 fallback. Returning the family alongside the address lets
// the caller pin both the lookup callback AND http(s).request({ family })
// to the same family — otherwise an IPv6-only public hostname would be
// validated against AAAA records but reconnected under family:4 by the OS,
// reopening the TOCTOU window the pinned lookup is meant to close.
function pickPinnedAddress(addresses = []) {
  const v4 = firstIPv4Address(addresses);
  if (v4) return { address: v4, family: 4 };
  const v6 = firstIPv6Address(addresses);
  if (v6) return { address: v6, family: 6 };
  return null;
}

function makePinnedLookup(address, family = 4) {
  return (_hostname, options, callback) => {
    const cb = typeof options === 'function' ? options : callback;
    const lookupOptions = typeof options === 'object' && options !== null ? options : {};
    queueMicrotask(() => {
      if (lookupOptions.all) cb(null, [{ address, family }]);
      else cb(null, address, family);
    });
  };
}

function registerSidecarAllowedPrivateFetchOrigins(port, extraOrigins = [], extraSlotExemptOrigins = []) {
  // Normalize through URL so a default port (80) compares equal to
  // `url.origin`, which omits it: `http://127.0.0.1:80` never matches
  // `new URL('http://127.0.0.1:80/x').origin === 'http://127.0.0.1'`.
  const selfOrigins = [
    new URL(`http://127.0.0.1:${port}`).origin,
    new URL(`http://localhost:${port}`).origin,
  ];
  const origins = [...selfOrigins, ...extraOrigins];
  const slotExemptOrigins = [...selfOrigins, ...extraSlotExemptOrigins];
  for (const origin of origins) sidecarAllowedPrivateFetchOrigins.add(origin);
  for (const origin of slotExemptOrigins) sidecarSlotExemptOrigins.add(origin);
  return () => {
    for (const origin of origins) sidecarAllowedPrivateFetchOrigins.delete(origin);
    for (const origin of slotExemptOrigins) sidecarSlotExemptOrigins.delete(origin);
  };
}

function isConfiguredOllamaOrigin(url) {
  if (!process.env.OLLAMA_API_URL) return false;
  try {
    return url.origin === new URL(process.env.OLLAMA_API_URL).origin;
  } catch {
    return false;
  }
}

function isAllowedPrivateSidecarFetch(url) {
  if (sidecarAllowedPrivateFetchOrigins.has(url.origin)) return true;
  // Desktop users can change Ollama settings without restarting the sidecar.
  // Trust only the current configured origin, never an address from a request.
  // An invalid configuration grants no private-network access.
  return process.env.LOCAL_API_MODE === 'tauri-sidecar' && isConfiguredOllamaOrigin(url);
}

async function assertSafeSidecarFetchUrl(url) {
  if (isAllowedPrivateSidecarFetch(url)) {
    return { safe: true, resolvedAddresses: [url.hostname] };
  }

  const safety = await isSafeUrl(url.toString());
  if (!safety.safe) {
    throw makeSsrfBlockedError(safety.reason, url.toString());
  }
  return safety;
}

globalThis.fetch = async function ipv4Fetch(input, init) {
  const isRequest = input && typeof input === 'object' && 'url' in input;
  let url;
  try { url = new URL(isRequest ? input.url : input); } catch { return _originalFetch(input, init); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return _originalFetch(input, init);
  const allowPrivateNetwork = init?.[ALLOW_PRIVATE_NETWORK_FETCH] === true;
  const safety = allowPrivateNetwork
    ? { safe: true, resolvedAddresses: [url.hostname] }
    : await assertSafeSidecarFetchUrl(url);
  if (isYahooFinanceHost(url.hostname)) await sidecarYahooGate();
  const holdsUpstreamSlot = !sidecarSlotExemptOrigins.has(url.origin);
  if (holdsUpstreamSlot) await acquireUpstreamSlot(init?.signal);
  try {
    const mod = url.protocol === 'https:' ? https : http;
    const method = init?.method || (isRequest ? input.method : 'GET');
    const body = await resolveRequestBody(input, init, method, isRequest);
    const headers = {};
    const rawHeaders = init?.headers || (isRequest ? input.headers : null);
    if (rawHeaders) {
      const h = rawHeaders instanceof Headers ? Object.fromEntries(rawHeaders.entries())
        : Array.isArray(rawHeaders) ? Object.fromEntries(rawHeaders) : rawHeaders;
      Object.assign(headers, h);
    }
    const pinned = isAllowedPrivateSidecarFetch(url) ? null : pickPinnedAddress(safety.resolvedAddresses);
    const requestOptions = {
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: url.pathname + url.search,
      method,
      headers,
      // Default to IPv4 (broken-IPv6 servers like EIA/NASA FIRMS); when we
      // pinned a specific address, use its family so http(s).request and the
      // lookup callback agree.
      family: pinned?.family ?? 4,
    };
    if (pinned) {
      requestOptions.lookup = makePinnedLookup(pinned.address, pinned.family);
    }
    // Settle idempotently and reject on every stream event that can leave a
    // response mid-flight (upstream accepts the connection, sends headers,
    // then stalls) — not just `res 'end'` / `req 'error'`. Without this, a
    // stalled response never settles the Promise, the `finally` below never
    // runs, and one upstream slot leaks permanently (#5441).
    return await new Promise((resolve, reject) => {
      let settled = false;
      const settle = (fn, v) => { if (settled) return; settled = true; fn(v); };
      // Check before ever dispatching to the network: if the caller's signal
      // already fired (e.g. while we were awaiting the SSRF check or the
      // upstream-slot queue above), honor it now instead of wasting a slot
      // on a request nobody wants (#5441 follow-up review).
      if (init?.signal?.aborted) {
        settle(reject, new Error('aborted by signal'));
        return;
      }
      const req = mod.request(requestOptions, (res) => {
        if (init?.[STREAM_RESPONSE_FETCH] === true) {
          const responseHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (v) responseHeaders.set(k, Array.isArray(v) ? v.join(', ') : v);
          }
          const status = Number.isInteger(res.statusCode) ? res.statusCode : 502;
          const bodyless = method === 'HEAD' || status === 204 || status === 205 || status === 304;
          // The caller's deadline covered time to headers; the body is bounded by
          // inactivity and by the client, which destroys it when it goes away.
          req.setTimeout(STREAM_BODY_IDLE_TIMEOUT_MS, () => req.destroy(new Error('upstream stream idle-timed out')));
          if (bodyless) res.resume();
          try {
            settle(resolve, new Response(bodyless ? null : Readable.toWeb(res), {
              status, statusText: res.statusMessage, headers: responseHeaders,
            }));
          } catch (error) {
            res.destroy();
            settle(reject, error);
          }
          return;
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('error', (e) => settle(reject, e));
        res.on('aborted', () => settle(reject, new Error('upstream response aborted mid-body')));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const responseHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (v) responseHeaders.set(k, Array.isArray(v) ? v.join(', ') : v);
          }
          try {
            settle(resolve, buildSafeResponse(res.statusCode, res.statusMessage, responseHeaders, buf));
          } catch (error) {
            settle(reject, error);
          }
        });
      });
      req.on('error', (e) => settle(reject, e));
      req.on('close', () => settle(reject, new Error('request closed before completion')));
      // Catches a peer that accepts the connection and then goes silent
      // forever (no error, no close, no data) -- the only stall shape none
      // of the listeners above ever observe.
      // A streamed (relay/SSE) request carries its own time-to-headers deadline
      // in init.signal, and slow buffered cloud routes carry their own outer
      // deadline in UPSTREAM_IDLE_TIMEOUT_MS_FETCH, so the generic 12s idle
      // limit must not cut either short.
      const requestedIdleTimeoutMs =
        Number.isFinite(init?.[UPSTREAM_IDLE_TIMEOUT_MS_FETCH]) && init[UPSTREAM_IDLE_TIMEOUT_MS_FETCH] > 0
          ? init[UPSTREAM_IDLE_TIMEOUT_MS_FETCH]
          : 0;
      const idleTimeoutMs = init?.[STREAM_RESPONSE_FETCH] === true
        ? STREAM_BODY_IDLE_TIMEOUT_MS
        : Math.max(
            isConfiguredOllamaOrigin(url) ? _ollamaIdleTimeoutMs : _upstreamIdleTimeoutMs,
            requestedIdleTimeoutMs,
          );
      req.setTimeout(idleTimeoutMs, () => {
        req.destroy();
        settle(reject, new Error('upstream request idle-timed out'));
      });
      if (init?.signal) {
        init.signal.addEventListener('abort', () => { req.destroy(); settle(reject, new Error('aborted by signal')); });
      }
      if (body != null) req.write(body);
      req.end();
    });
  } finally {
    if (holdsUpstreamSlot) releaseUpstreamSlot();
  }
};

const ALLOWED_ENV_KEYS = new Set([
  'OPENROUTER_API_KEY', 'EXA_API_KEYS', 'BRAVE_API_KEYS', 'SERPAPI_API_KEYS', 'FRED_API_KEY', 'EIA_API_KEY',
  'CLOUDFLARE_API_TOKEN', 'ACLED_ACCESS_TOKEN', 'URLHAUS_AUTH_KEY',
  'OTX_API_KEY', 'ABUSEIPDB_API_KEY', 'WINGBITS_API_KEY', 'WS_RELAY_URL',
  'VITE_OPENSKY_RELAY_URL', 'OPENSKY_CLIENT_ID', 'OPENSKY_CLIENT_SECRET',
  'AISSTREAM_API_KEY', 'VITE_WS_RELAY_URL', 'FINNHUB_API_KEY', 'ALPHA_VANTAGE_API_KEY', 'NASA_FIRMS_API_KEY',
  'OLLAMA_API_URL', 'OLLAMA_MODEL', 'WORLDMONITOR_API_KEY', 'WTO_API_KEY',
  'AVIATIONSTACK_API', 'ICAO_API_KEY', 'UCDP_ACCESS_TOKEN',
]);

const CHROME_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
// Matches api/rss-proxy.js MAX_FEED_BYTES.
const RSS_PROXY_MAX_BODY_BYTES = 5 * 1024 * 1024;
// Bounds buffered feed memory to RSS_PROXY_MAX_CONCURRENT * RSS_PROXY_MAX_BODY_BYTES.
const RSS_PROXY_MAX_CONCURRENT = 12;
// Docker mode only: nginx authenticates every caller, so limit each client IP.
// A dashboard boot loads every enabled feed at once; this leaves room for
// several viewers behind one NAT.
const RSS_PROXY_CLIENT_LIMIT = 300;
const RSS_PROXY_CLIENT_WINDOW_MS = 60_000;
// Waiting requests are bounded in number and time so one client cannot build
// a backlog that delays every other viewer's feeds.
const RSS_PROXY_MAX_QUEUED = 48;
const RSS_PROXY_QUEUE_WAIT_MS = 10_000;
// Docker mode only: one client key may hold at most half the slots, so a
// single caller cannot keep every viewer's feeds waiting.
const RSS_PROXY_CLIENT_MAX_ACTIVE = 6;
let _rssProxyQueueWaitMs = RSS_PROXY_QUEUE_WAIT_MS;
let _activeRssProxyFetches = 0;
const _rssProxyQueue = [];
const _rssProxyClientActive = new Map();
function rssProxyQueueError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
function rssProxyClientAtShare(client) {
  return client != null && (_rssProxyClientActive.get(client) || 0) >= RSS_PROXY_CLIENT_MAX_ACTIVE;
}
function takeRssProxyClientShare(client) {
  if (client != null) _rssProxyClientActive.set(client, (_rssProxyClientActive.get(client) || 0) + 1);
}
// `client` is the caller's rate-limit key in Docker mode and null otherwise.
function acquireRssProxySlot(req, client = null) {
  if (_activeRssProxyFetches < RSS_PROXY_MAX_CONCURRENT && !rssProxyClientAtShare(client)) {
    _activeRssProxyFetches++;
    takeRssProxyClientShare(client);
    return Promise.resolve();
  }
  if (_rssProxyQueue.length >= RSS_PROXY_MAX_QUEUED) {
    return Promise.reject(rssProxyQueueError('ERSSQUEUEFULL', 'RSS proxy queue full'));
  }
  return new Promise((resolve, reject) => {
    const waiter = { req, client, resolve, reject };
    waiter.timer = setTimeout(() => {
      _rssProxyQueue.splice(_rssProxyQueue.indexOf(waiter), 1);
      reject(rssProxyQueueError('ERSSQUEUETIMEOUT', 'RSS proxy queue wait timed out'));
    }, _rssProxyQueueWaitMs);
    _rssProxyQueue.push(waiter);
  });
}
function releaseRssProxySlot(client = null) {
  if (client != null) {
    const held = (_rssProxyClientActive.get(client) || 1) - 1;
    if (held > 0) _rssProxyClientActive.set(client, held);
    else _rssProxyClientActive.delete(client);
  }
  for (let i = 0; i < _rssProxyQueue.length;) {
    const waiter = _rssProxyQueue[i];
    if (waiter.req.destroyed || waiter.req.socket?.destroyed) {
      _rssProxyQueue.splice(i, 1);
      clearTimeout(waiter.timer);
      waiter.reject(rssProxyQueueError('ERSSCLIENTGONE', 'Client disconnected while queued'));
      continue;
    }
    if (rssProxyClientAtShare(waiter.client)) {
      i++;
      continue;
    }
    _rssProxyQueue.splice(i, 1);
    clearTimeout(waiter.timer);
    takeRssProxyClientShare(waiter.client);
    waiter.resolve();
    return;
  }
  _activeRssProxyFetches--;
}
const RSS_PROXY_SECURITY_HEADERS = Object.freeze({
  // RSS publishers are untrusted. The response must not become a same-origin
  // document if a caller navigates to or frames the proxy URL.
  'content-security-policy': "sandbox; default-src 'none'; script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
  'x-content-type-options': 'nosniff',
});

// ── SSRF protection ──────────────────────────────────────────────────────
// Block requests to private/reserved IP ranges to prevent the RSS proxy
// from being used as a localhost pivot or internal network scanner.

function ipv4ToInt(parts) {
  return (
    ((parts[0] << 24) >>> 0) +
    (parts[1] << 16) +
    (parts[2] << 8) +
    parts[3]
  ) >>> 0;
}

const BLOCKED_IPV4_RANGES = [
  ['0.0.0.0', 8],       // "this" network
  ['10.0.0.0', 8],      // RFC1918 private
  ['100.64.0.0', 10],   // carrier-grade NAT
  ['127.0.0.0', 8],     // loopback
  ['169.254.0.0', 16],  // link-local
  ['172.16.0.0', 12],   // RFC1918 private
  ['192.0.0.0', 24],    // IETF protocol assignments
  ['192.0.2.0', 24],    // documentation
  ['192.88.99.0', 24],  // deprecated 6to4 relay anycast
  ['192.168.0.0', 16],  // RFC1918 private
  ['198.18.0.0', 15],   // benchmark testing
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24],  // documentation
  ['224.0.0.0', 3],     // multicast, reserved, limited broadcast
].map(([base, prefix]) => {
  const baseInt = ipv4ToInt(base.split('.').map(Number));
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return [baseInt, mask];
});

// Expand a valid IPv6 literal (any spelling, brackets optional) into its eight
// 16-bit groups. WHATWG URL parsing canonicalizes first, so an embedded dotted
// quad and a `::` run both come back as plain hextets.
function ipv6Hextets(ip) {
  const normalized = String(ip).replace(/^\[|\]$/g, '');
  if (isIP(normalized) !== 6) return null;

  let canonical;
  try {
    canonical = new URL(`http://[${normalized}]/`).hostname.slice(1, -1);
  } catch {
    return null;
  }

  const [head, tail = ''] = canonical.split('::');
  const headGroups = head ? head.split(':') : [];
  const tailGroups = tail ? tail.split(':') : [];
  const fill = canonical.includes('::') ? 8 - headGroups.length - tailGroups.length : 0;
  if (fill < 0 || headGroups.length + tailGroups.length + fill !== 8) return null;
  const groups = [...headGroups, ...Array(fill).fill('0'), ...tailGroups]
    .map((group) => Number.parseInt(group, 16));
  return groups.some((group) => !Number.isInteger(group) || group < 0 || group > 0xffff) ? null : groups;
}

// IPv6 forms that carry an IPv4 address and are routed by a translator or a
// tunnel: block them by the embedded IPv4, not the IPv6 prefix. Mirrors
// api/_notification-webhook-ssrf.ts embeddedIpv4FromIpv6.
function ipv4EmbeddedInIPv6(ip) {
  const groups = ipv6Hextets(ip);
  if (!groups) return null;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  const dotted = (hi, lo) => [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff].join('.');
  const zeroPrefix = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;

  if (zeroPrefix && g5 === 0xffff) return dotted(g6, g7);                        // ::ffff:0:0/96 IPv4-mapped
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return dotted(g6, g7);                                                        // 64:ff9b::/96 NAT64
  }
  if (g0 === 0x2002) return dotted(g1, g2);                                       // 2002::/16 6to4
  if (zeroPrefix && g5 === 0) return dotted(g6, g7);                              // ::/96 IPv4-compatible
  return null;
}

// Teredo (2001::/32) tunnels to an arbitrary IPv4 chosen by the client, so no
// embedded-address rule can vet it; the whole 2001::/32 block is reserved.
function isTeredoIPv6(ip) {
  const groups = ipv6Hextets(ip);
  return !!groups && groups[0] === 0x2001 && groups[1] === 0;
}

function isPrivateIP(ip) {
  // IPv6 literals that embed an IPv4 (mapped, NAT64, 6to4, compatible) are
  // judged by that IPv4. WHATWG URL parsing canonicalizes mapped literals to
  // hexadecimal (::ffff:127.0.0.1 -> ::ffff:7f00:1), so every valid spelling
  // is normalized before the v4 portion is extracted.
  if (isTeredoIPv6(ip)) return true;
  const addr = ipv4EmbeddedInIPv6(ip) || ip;

  // IPv6 loopback
  if (addr === '::1' || addr === '::') return true;

  // IPv6 link-local / unique-local
  if (/^f[cd][0-9a-f]{2}:/i.test(addr)) return true; // fc00::/7 (ULA)
  if (/^fe[89ab][0-9a-f]:/i.test(addr)) return true;  // fe80::/10 (link-local)
  if (/^ff[0-9a-f]{2}:/i.test(addr)) return true;      // ff00::/8 multicast

  const parts = addr.split('.').map(Number);
  if (parts.length !== 4 || parts.some(p => !Number.isInteger(p) || p < 0 || p > 255)) return false; // not an IPv4

  const ipInt = ipv4ToInt(parts);
  return BLOCKED_IPV4_RANGES.some(([baseInt, mask]) => {
    return (ipInt & mask) === (baseInt & mask);
  });
}

function isOllamaLanAddress(ip) {
  // The desktop setup exception covers private LAN addresses only, including
  // the 100.64.0.0/10 range that Tailscale assigns to tailnet devices.
  return /^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|f[cd][0-9a-f]{2}:)/i.test(ip);
}

function classifyResolvedAddresses(addresses) {
  const blockedAddresses = addresses.filter(isPrivateIP);
  if (blockedAddresses.length > 0) {
    return {
      safe: false,
      privateLan: blockedAddresses.every(isOllamaLanAddress),
      reason: 'Hostname resolves to a private/reserved IP address',
    };
  }
  return { safe: true, resolvedAddresses: addresses };
}

// Public DNS cannot see mDNS (.local) or /etc/hosts names. On the desktop the
// user's own resolver decides what the Ollama host they typed points to.
async function isSafeUrlWithSystemResolver(url, safety) {
  if (!safety.unresolved || isIP(url.hostname.replace(/^\[|\]$/g, ''))) return safety;
  let records;
  try {
    records = await dns.lookup(url.hostname, { all: true, verbatim: true });
  } catch {
    return safety;
  }
  const addresses = (Array.isArray(records) ? records : [records]).map((record) => record.address).filter(Boolean);
  return addresses.length > 0 ? classifyResolvedAddresses(addresses) : safety;
}

async function isSafeUrl(urlString) {
  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    return { safe: false, reason: 'Invalid URL' };
  }

  // Only allow http(s) protocols
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { safe: false, reason: 'Only http and https protocols are allowed' };
  }

  // Block URLs with credentials
  if (parsed.username || parsed.password) {
    return { safe: false, reason: 'URLs with credentials are not allowed' };
  }

  const hostname = parsed.hostname;

  // Quick-reject obvious private hostnames before DNS resolution
  if (hostname === 'localhost' || hostname === '[::1]') {
    return { safe: false, reason: 'Requests to localhost are not allowed' };
  }

  // Check if the hostname is already an IP literal
  const ipLiteral = hostname.replace(/^\[|\]$/g, '');
  if (isPrivateIP(ipLiteral)) {
    return { safe: false, privateLan: isOllamaLanAddress(ipLiteral), reason: 'Requests to private/reserved IP addresses are not allowed' };
  }
  if (isIP(ipLiteral)) {
    return { safe: true, resolvedAddresses: [ipLiteral] };
  }

  // DNS resolution check — resolve the hostname and verify all resolved IPs
  // are public. This prevents DNS rebinding attacks where a public domain
  // resolves to a private IP.
  let addresses = [];
  try {
    try {
      const v4 = await dns.resolve4(hostname);
      addresses = addresses.concat(v4);
    } catch { /* no A records — try AAAA */ }
    try {
      const v6 = await dns.resolve6(hostname);
      addresses = addresses.concat(v6);
    } catch { /* no AAAA records */ }

    if (addresses.length === 0) {
      return { safe: false, unresolved: true, reason: 'Could not resolve hostname' };
    }
  } catch {
    return { safe: false, unresolved: true, reason: 'DNS resolution failed' };
  }

  return classifyResolvedAddresses(addresses);
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', ...extraHeaders },
  });
}

function rssProxyJson(data, status = 200) {
  return json(data, status, RSS_PROXY_SECURITY_HEADERS);
}

function rssProxyResponse(body, status = 200) {
  return new Response(body, {
    status,
    headers: {
      ...RSS_PROXY_SECURITY_HEADERS,
      'content-type': 'application/xml; charset=utf-8',
    },
  });
}

function canCompress(headers, body) {
  if (!(body.length > 1024) || headers['content-encoding']) return false;
  const contentType = String(headers['content-type'] || '').toLowerCase();
  // Already-compressed rasters/media gain nothing from gzip/br and waste CPU (#7382).
  // SVG (image/svg+xml) is text and still compresses — keep it eligible.
  if (
    /^image\/(jpeg|jpg|png|gif|webp|avif|heic|heif|bmp|tiff)(?:;|$)/.test(contentType)
    || contentType.startsWith('audio/')
    || contentType.startsWith('video/')
    || contentType.includes('zip')
    || contentType.includes('gzip')
    || contentType.includes('octet-stream')
  ) {
    return false;
  }
  return true;
}

function appendVary(existing, token) {
  const value = typeof existing === 'string' ? existing : '';
  const parts = value.split(',').map((p) => p.trim()).filter(Boolean);
  if (!parts.some((p) => p.toLowerCase() === token.toLowerCase())) {
    parts.push(token);
  }
  return parts.join(', ');
}

async function maybeCompressResponseBody(body, headers, acceptEncoding = '') {
  if (!canCompress(headers, body)) return body;
  headers['vary'] = appendVary(headers['vary'], 'Accept-Encoding');

  if (acceptEncoding.includes('br')) {
    headers['content-encoding'] = 'br';
    return brotliCompressAsync(body, BROTLI_RESPONSE_OPTIONS);
  }

  if (acceptEncoding.includes('gzip')) {
    headers['content-encoding'] = 'gzip';
    return gzipSync(body);
  }

  return body;
}

function isBracketSegment(segment) {
  return segment.startsWith('[') && segment.endsWith(']');
}

function splitRoutePath(routePath) {
  return routePath.split('/').filter(Boolean);
}

function routePriority(routePath) {
  const parts = splitRoutePath(routePath);
  return parts.reduce((score, part) => {
    if (part.startsWith('[[...') && part.endsWith(']]')) return score + 0;
    if (part.startsWith('[...') && part.endsWith(']')) return score + 1;
    if (isBracketSegment(part)) return score + 2;
    return score + 10;
  }, 0);
}

function matchRoute(routePath, pathname) {
  const routeParts = splitRoutePath(routePath);
  const pathParts = splitRoutePath(pathname.replace(/^\/api/, ''));

  let i = 0;
  let j = 0;

  while (i < routeParts.length && j < pathParts.length) {
    const routePart = routeParts[i];
    const pathPart = pathParts[j];

    if (routePart.startsWith('[[...') && routePart.endsWith(']]')) {
      return true;
    }

    if (routePart.startsWith('[...') && routePart.endsWith(']')) {
      return true;
    }

    if (isBracketSegment(routePart)) {
      i += 1;
      j += 1;
      continue;
    }

    if (routePart !== pathPart) {
      return false;
    }

    i += 1;
    j += 1;
  }

  if (i === routeParts.length && j === pathParts.length) return true;

  if (i === routeParts.length - 1) {
    const tail = routeParts[i];
    if (tail?.startsWith('[[...') && tail.endsWith(']]')) {
      return true;
    }
    if (tail?.startsWith('[...') && tail.endsWith(']')) {
      return j < pathParts.length;
    }
  }

  return false;
}

async function buildRouteTable(root) {
  if (!existsSync(root)) return [];

  const files = [];

  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(absolute);
        continue;
      }
      if (!entry.name.endsWith('.js')) continue;
      if (entry.name.startsWith('_')) continue;

      const relative = path.relative(root, absolute).replace(/\\/g, '/');
      const routePath = relative.replace(/\.js$/, '').replace(/\/index$/, '');
      files.push({ routePath, modulePath: absolute });
    }
  }

  await walk(root);

  files.sort((a, b) => routePriority(b.routePath) - routePriority(a.routePath));
  return files;
}

const REQUEST_BODY_CACHE = Symbol('requestBodyCache');
// Leave time for local fallback within the frontend's 5s request budgets.
const CLOUD_PROXY_TIMEOUT_MS = 3000;

const DEFAULT_MAX_REQUEST_BODY_BYTES = 16 * 1024 * 1024;

async function readBody(req, maxBytes = DEFAULT_MAX_REQUEST_BODY_BYTES) {
  if (Object.prototype.hasOwnProperty.call(req, REQUEST_BODY_CACHE)) {
    const cached = req[REQUEST_BODY_CACHE];
    if (maxBytes != null && cached && cached.length > maxBytes) {
      const error = new Error(`Request body exceeds ${maxBytes} bytes`);
      error.code = 'EBODYTOOLARGE';
      throw error;
    }
    return cached;
  }

  const chunks = [];
  let receivedBytes = 0;
  let tooLarge = false;
  for await (const chunk of req) {
    receivedBytes += chunk.length;
    if (maxBytes != null && receivedBytes > maxBytes) {
      // Drain remaining chunks without buffering so the underlying socket stays
      // open and the handler can send a clean 400 response before closing.
      tooLarge = true;
      chunks.length = 0;
      continue;
    }
    chunks.push(chunk);
  }
  if (tooLarge) {
    const error = new Error(`Request body exceeds ${maxBytes} bytes`);
    error.code = 'EBODYTOOLARGE';
    throw error;
  }
  const body = chunks.length ? Buffer.concat(chunks) : undefined;
  req[REQUEST_BODY_CACHE] = body;
  return body;
}

function toHeaders(nodeHeaders, options = {}) {
  const stripOrigin = options.stripOrigin === true;
  const headers = new Headers();
  Object.entries(nodeHeaders).forEach(([key, value]) => {
    const lowerKey = key.toLowerCase();
    if (lowerKey === 'host') return;
    if (stripOrigin && (lowerKey === 'origin' || lowerKey === 'referer' || lowerKey.startsWith('sec-fetch-'))) {
      return;
    }
    if (Array.isArray(value)) {
      value.forEach(v => headers.append(key, v));
    } else if (typeof value === 'string') {
      headers.set(key, value);
    }
  });
  return headers;
}

// The renderer forwards a signed-in Pro user's Clerk bearer under its own
// header: `Authorization` on the renderer → sidecar hop carries the sidecar
// token, so the user credential cannot share it (#9396).
const CLOUD_USER_AUTHORIZATION_HEADER = 'x-worldmonitor-user-authorization';
const CLOUD_BEARER_SHAPE = /^Bearer [A-Za-z0-9._~+/-]+=*$/;
const CLOUD_SESSION_REFRESH_MARGIN_MS = 5 * 60 * 1000;
const CLOUD_SESSION_RETRY_MS = 30 * 1000;

// The cloud edge 403s missing, short, and library user agents. The renderer's
// hop arrives through Rust with none, and a WebView UA would misreport the caller.
function cloudUserAgent() {
  return `WorldMonitor-Desktop/${process.env.LOCAL_API_APP_VERSION || 'unknown'} (sidecar)`;
}

function cloudUrl(remoteBase, pathname) {
  const target = new URL(remoteBase);
  target.pathname = `${target.pathname.replace(/\/$/, '')}${pathname}`;
  return target;
}

// The gateway authenticates a Pro browser by an anonymous wms_ session plus
// the Clerk bearer; the bearer alone is ignored on routes that are not
// tier-gated. Mint the session the way a browser does and reuse it until
// close to expiry. A failed mint is retried after a pause, not per request.
async function mintCloudSession(remoteBase) {
  try {
    const response = await fetch(cloudUrl(remoteBase, '/api/wm-session'), {
      method: 'POST',
      headers: { Origin: 'https://worldmonitor.app', 'User-Agent': cloudUserAgent() },
      signal: AbortSignal.timeout(CLOUD_PROXY_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const payload = await response.json();
    if (typeof payload?.token !== 'string' || !payload.token.startsWith('wms_') || !Number.isFinite(payload.exp)) {
      return null;
    }
    return { token: payload.token, exp: payload.exp };
  } catch {
    return null;
  }
}

// A failed refresh keeps the current session until it actually expires.
async function getCloudSessionToken(context) {
  const now = Date.now();
  const cached = context.cloudSession;
  const usable = cached?.token && cached.exp > now ? cached.token : null;
  if (usable && cached.exp - now > CLOUD_SESSION_REFRESH_MARGIN_MS) return usable;
  if (cached?.retryAt > now) return usable;
  context.cloudSessionMint ??= mintCloudSession(context.remoteBase).then((session) => {
    context.cloudSession = session ?? { ...cached, token: usable, retryAt: Date.now() + CLOUD_SESSION_RETRY_MS };
    return session?.token ?? usable;
  }).finally(() => {
    context.cloudSessionMint = null;
  });
  return context.cloudSessionMint;
}

// Cookies api/wm-session.js issues and reads.
const CLOUD_SESSION_COOKIES = new Set(['wm-session', '__Host-wm-widget-key', '__Host-wm-pro-key']);

function pickCloudSessionCookies(raw) {
  if (!raw) return '';
  return raw.split(';').map((part) => part.trim()).filter((part) => {
    const eq = part.indexOf('=');
    return eq > 0 && CLOUD_SESSION_COOKIES.has(part.slice(0, eq).trim());
  }).join('; ');
}

// `relayKey` (self-host relay, KTD7): send exactly this key and no other
// credential. `signal` replaces the default 3s deadline; `streamResponse`
// resolves at headers with a streaming body; `idleTimeoutMs` raises the socket
// idle floor for slow buffered routes whose outer deadline exceeds 12s.
async function proxyToCloud(requestUrl, req, context, { relayKey = null, signal = null, streamResponse = false, idleTimeoutMs = null } = {}) {
  // One budget covers session minting and the fetch, so a cold session cannot
  // stretch a request past the renderer's fallback timeout.
  const deadline = signal ?? AbortSignal.timeout(CLOUD_PROXY_TIMEOUT_MS);
  const target = cloudUrl(context.remoteBase, requestUrl.pathname);
  target.search = requestUrl.search;
  const body = ['GET', 'HEAD'].includes(req.method) ? undefined : await readBody(req);
  const headers = toHeaders(req.headers, { stripOrigin: true });
  headers.delete(LOCAL_API_TRANSPORT_HEADER);
  // Strip sidecar auth token — meaningless to cloud API.
  headers.delete('Authorization');
  // A relay sends the key and nothing else. Ordinary cloud fallback forwards
  // only the cloud's own session cookies, never an operator's proxy cookies
  // (dispatch() already removed the desktop-key cookie).
  const cloudCookies = relayKey ? '' : pickCloudSessionCookies(headers.get('Cookie'));
  if (cloudCookies) headers.set('Cookie', cloudCookies);
  else headers.delete('Cookie');
  const userAuthorization = headers.get(CLOUD_USER_AUTHORIZATION_HEADER) ?? '';
  headers.delete(CLOUD_USER_AUTHORIZATION_HEADER);
  const userBearer = !relayKey && CLOUD_BEARER_SHAPE.test(userAuthorization) ? userAuthorization : '';
  headers.set('User-Agent', relayKey ? selfHostRelayUserAgent() : cloudUserAgent());
  if (relayKey) {
    // A browser-set header must not outrank the key the user stored.
    headers.delete('X-Api-Key');
    headers.set('X-WorldMonitor-Key', relayKey);
  }
  // Strip conditional headers so cloud always returns fresh 200, not 304.
  // The browser may have stale ETags from previous sessions with empty data.
  headers.delete('If-None-Match');
  headers.delete('If-Modified-Since');
  // Identify sidecar as trusted origin so the cloud API key validator
  // doesn't reject the request (no origin + no key = 401).
  headers.set('Origin', 'https://worldmonitor.app');
  // Inject the configured enterprise key for cloud calls that pass through the
  // sidecar so auth-gated endpoints (e.g. /api/mcp-proxy per PR #3768, issue
  // #3723) succeed without each renderer call having to attach it. Renderer-
  // supplied X-WorldMonitor-Key (e.g. a wm_ user key from runtime config) wins
  // — don't clobber it.
  if (!headers.has('X-WorldMonitor-Key')) {
    const wmKey = process.env.WORLDMONITOR_API_KEY;
    if (wmKey) headers.set('X-WorldMonitor-Key', wmKey);
  }
  // Only a signed-in Pro desktop forwards a bearer.
  if (userBearer) headers.set('Authorization', userBearer);
  // Without a key the gateway answers 401, so every desktop presents the
  // anonymous session a browser holds (#7548). The gateway rejects that session
  // on tier-gated routes, so it unlocks nothing beyond the public web app.
  if (!headers.has('X-WorldMonitor-Key')) {
    const session = await Promise.race([
      getCloudSessionToken(context),
      new Promise((resolve) => {
        if (deadline.aborted) resolve(null);
        else deadline.addEventListener('abort', () => resolve(null), { once: true });
      }),
    ]);
    if (session) headers.set('X-WorldMonitor-Key', session);
  }
  // The renderer's hop through Rust carries no Accept-Encoding, and without one
  // the cloud sends JSON at 4-6x its gzip size. A caller that states its own
  // encoding gets the cloud's bytes as they are.
  const decodeBody = !streamResponse && req.method !== 'HEAD' && !headers.has('Accept-Encoding');
  if (decodeBody) headers.set('Accept-Encoding', 'gzip');
  const clientAbort = new AbortController();
  const onClientClose = () => clientAbort.abort();
  req.socket.once('close', onClientClose);
  if (req.socket.destroyed) clientAbort.abort();
  try {
    const response = await fetch(target, {
      method: req.method,
      headers,
      body,
      signal: AbortSignal.any([clientAbort.signal, deadline]),
      ...(streamResponse ? { [STREAM_RESPONSE_FETCH]: true } : {}),
      ...(idleTimeoutMs != null ? { [UPSTREAM_IDLE_TIMEOUT_MS_FETCH]: idleTimeoutMs } : {}),
    });
    return decodeBody ? await decodeCloudResponse(response) : response;
  } finally {
    req.socket.off('close', onClientClose);
  }
}

// Decodes a gzip body the sidecar asked for on behalf of a caller that did not.
// A truncated, corrupt or oversized body throws, so the call counts as failed.
async function decodeCloudResponse(response) {
  if (!response.body || response.headers.get('content-encoding')?.trim().toLowerCase() !== 'gzip') return response;
  const body = await gunzipAsync(await response.arrayBuffer(), { maxOutputLength: DEFAULT_MAX_REQUEST_BODY_BYTES });
  const headers = new Headers(response.headers);
  headers.delete('Content-Encoding');
  headers.delete('Content-Length');
  return buildSafeResponse(response.status, response.statusText, headers, body);
}

async function proxyRegisterInterestToCloud(requestUrl, req, context) {
  const target = `${context.remoteBase}${requestUrl.pathname}${requestUrl.search}`;
  const bodyBuffer = await readBody(req);
  let payload = {};
  if (bodyBuffer?.length) {
    try {
      payload = JSON.parse(bodyBuffer.toString('utf8'));
    } catch {
      payload = {};
    }
  }

  const normalizedPayload = {
    ...payload,
    source: 'desktop-settings',
  };
  const body = JSON.stringify(normalizedPayload);
  const headers = toHeaders(req.headers, { stripOrigin: true });
  headers.delete(LOCAL_API_TRANSPORT_HEADER);
  headers.delete(CLOUD_USER_AUTHORIZATION_HEADER);
  headers.delete('Authorization');
  headers.delete('If-None-Match');
  headers.delete('If-Modified-Since');
  headers.delete('Transfer-Encoding');
  headers.delete('Content-Encoding');
  headers.delete('Connection');
  headers.delete('Expect');
  headers.set('Origin', 'https://worldmonitor.app');
  headers.set('User-Agent', CHROME_UA);
  headers.set('Content-Type', 'application/json');
  headers.set('Content-Length', String(Buffer.byteLength(body)));

  const safety = await assertSafeSidecarFetchUrl(new URL(target));
  const pinned = pickPinnedAddress(safety.resolvedAddresses);
  return fetchWithTimeout(target, {
    method: 'POST',
    headers: Object.fromEntries(headers.entries()),
    body,
    ...(pinned ? { resolvedAddress: pinned.address, resolvedFamily: pinned.family } : {}),
  }, 15000);
}

// ── Self-host desktop-key relay (plan 2026-11-04-001, U3/U4) ─────────────
// In docker mode a browser user can store their own desktop key in an
// HttpOnly cookie through /api/selfhost-key. Premium paths then go to the
// cloud with that key, metered on the owner's desktop allocation. The cookie
// is removed from the request at dispatch entry, so only the relay decision
// and /api/selfhost-key ever read it. The raw key is never logged.
const SELFHOST_KEY_COOKIE = 'wm-desktop-key';
const SELFHOST_KEY_SHAPE = /^wm_[a-f0-9]{40}$/;
const SELFHOST_COOKIE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
const SELFHOST_VERDICTS = new Set(['active', 'invalid', 'not_desktop_key', 'over_cap', 'lapsed']);
// Verdicts whose key the browser keeps: the account exists and can recover.
const SELFHOST_COOKIE_VERDICTS = new Set(['active', 'over_cap', 'lapsed']);
// Verdicts that can never turn active again: the stored key is forgotten.
const SELFHOST_FORGET_VERDICTS = new Set(['invalid', 'not_desktop_key']);
const SELFHOST_VERDICT_CACHE_MAX = 1000;
const SELFHOST_VERDICT_TIMEOUT_MS = 5000;
const SELFHOST_POST_LIMIT = 10;
const SELFHOST_POST_WINDOW_MS = 60_000;
const SELFHOST_MAX_BODY_BYTES = 4096;
const DEFAULT_SELFHOST_VERDICT_TTL_MS = 5 * 60 * 1000;
// Time to response headers only; a streamed body is not bounded by it. Vercel
// edge functions must start answering within 25s, so 30s covers every premium
// route's first byte without letting a dead cloud hold the panel forever.
const DEFAULT_SELFHOST_RELAY_TIMEOUT_MS = 30_000;
let selfHostVerdictTtlMs = DEFAULT_SELFHOST_VERDICT_TTL_MS;
let selfHostRelayTimeoutMs = DEFAULT_SELFHOST_RELAY_TIMEOUT_MS;
// Relayed responses bypass the buffering response writer (SSE must stream).
const streamedResponses = new WeakSet();
// The cloud's cookies and host-wide policies (HSTS, Alt-Svc) are for its own
// origin, not the self-hosted one.
const RELAY_DROPPED_RESPONSE_HEADERS = [
  'connection', 'keep-alive', 'transfer-encoding', 'set-cookie', 'strict-transport-security', 'alt-svc',
];

function selfHostRelayUserAgent() {
  return `WorldMonitor-SelfHost/${process.env.LOCAL_API_APP_VERSION || 'unknown'} (relay)`;
}

function hashSelfHostKey(key) {
  return createHash('sha256').update(key).digest('hex');
}

// Removes every wm-desktop-key cookie from the incoming request, so no handler
// or proxied call downstream can read it, and returns the value. Two different
// values (a cookie tossed in from a sibling host beside ours) return '', which
// is never relayed: the browser's own key cannot be told apart from the other.
function takeSelfHostKeyCookie(req) {
  const raw = req.headers.cookie;
  if (typeof raw !== 'string' || !raw.includes(SELFHOST_KEY_COOKIE)) return null;
  let key = null;
  const kept = [];
  for (const part of raw.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    const name = eq === -1 ? trimmed : trimmed.slice(0, eq).trim();
    if (name === SELFHOST_KEY_COOKIE) {
      const value = eq === -1 ? '' : trimmed.slice(eq + 1).trim();
      key = key === null || key === value ? value : '';
    } else {
      kept.push(trimmed);
    }
  }
  if (kept.length) req.headers.cookie = kept.join('; ');
  else delete req.headers.cookie;
  return key;
}

// The cloud verdict contract (api/desktop-key/status.ts): only a 200 whose
// JSON `verdict` is a known value is a verdict. A 403 edge refusal, 404 (a
// cloud without the route), 429, 5xx or a non-JSON answer is "unavailable".
function parseDesktopKeyVerdict(status, bodyText) {
  if (status !== 200) return 'unavailable';
  try {
    const verdict = JSON.parse(bodyText)?.verdict;
    return SELFHOST_VERDICTS.has(verdict) ? verdict : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

async function fetchDesktopKeyVerdict(key, context) {
  try {
    const response = await fetch(cloudUrl(context.remoteBase, '/api/desktop-key/status'), {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Origin: 'https://worldmonitor.app',
        'User-Agent': selfHostRelayUserAgent(),
        'X-WorldMonitor-Key': key,
      },
      signal: AbortSignal.timeout(SELFHOST_VERDICT_TIMEOUT_MS),
    });
    return parseDesktopKeyVerdict(response.status, await response.text());
  } catch {
    return 'unavailable';
  }
}

function freshSelfHostVerdict(context, hash) {
  const entry = context.selfHostVerdicts.get(hash);
  return entry && !entry.recheck && Date.now() - entry.verifiedAt < selfHostVerdictTtlMs ? entry : null;
}

// Cached for the TTL, including invalid verdicts. A failed check keeps the
// last entry so it can be served stale with its original verification time.
async function resolveSelfHostVerdict(key, context) {
  const hash = hashSelfHostKey(key);
  const fresh = freshSelfHostVerdict(context, hash);
  if (fresh) return { status: fresh.status, stale: false, verifiedAt: fresh.verifiedAt };
  let pending = context.selfHostVerdictChecks.get(hash);
  if (!pending) {
    pending = fetchDesktopKeyVerdict(key, context).then((status) => {
      if (status !== 'unavailable') {
        const verdicts = context.selfHostVerdicts;
        verdicts.delete(hash);
        verdicts.set(hash, { status, verifiedAt: Date.now() });
        if (verdicts.size > SELFHOST_VERDICT_CACHE_MAX) verdicts.delete(verdicts.keys().next().value);
      }
      context.logger.log(`[local-api] desktop key ${hash.slice(0, 8)} verdict: ${status}`);
      return status;
    }).finally(() => context.selfHostVerdictChecks.delete(hash));
    context.selfHostVerdictChecks.set(hash, pending);
  }
  const status = await pending;
  if (status !== 'unavailable') {
    const entry = context.selfHostVerdicts.get(hash);
    return { status, stale: false, verifiedAt: entry?.verifiedAt ?? Date.now() };
  }
  const last = context.selfHostVerdicts.get(hash);
  if (last) return { status: last.status, stale: true, verifiedAt: last.verifiedAt };
  return { status: 'unavailable', stale: false, verifiedAt: null };
}

// Relay only while the key is not known to be inactive, so a locked browser
// does not spray denials at the cloud (KTD6). The last verdict counts even when
// stale: a lapsed key keeps getting free local data until a status check (the
// browser polls) finds it active again.
function shouldRelayForSelfHostKey(key, context) {
  if (!SELFHOST_KEY_SHAPE.test(key)) return false;
  const last = context.selfHostVerdicts.get(hashSelfHostKey(key));
  return !last || last.status === 'active';
}

// SameSite=Strict still sends the cookie from a sibling host or another port on
// the same site, so a page there could spend the owner's allowance. Only this
// origin's own pages (or a typed-in navigation) may relay.
//
// Browsers send Fetch Metadata only to HTTPS and localhost. Over plain HTTP
// the request must instead carry a Referer from this install's own origin: a
// sibling page can suppress its Referer but cannot forge ours. nginx passes
// the browser's Host as X-Forwarded-Host; reached directly, Host is the origin.
function selfHostRelayFetchSiteAllowed(req) {
  const fetchSite = req.headers['sec-fetch-site'];
  if (fetchSite !== undefined) return fetchSite === 'same-origin' || fetchSite === 'none';
  // Behind a proxy only X-Forwarded-Host is trustworthy: a proxy's `Host $host`
  // drops the port, so a page on the host's default port would match.
  const proxied = req.headers['x-forwarded-for'] !== undefined || req.headers['x-real-ip'] !== undefined;
  const authority = req.headers['x-forwarded-host'] || (proxied ? '' : req.headers.host);
  const publicHost = String(authority || '').split(',')[0].trim().toLowerCase();
  if (!publicHost) return false;
  try {
    return new URL(String(req.headers.referer || '')).host.toLowerCase() === publicHost;
  } catch {
    return false;
  }
}

function selfHostKeyCookieHeader(req, context, value, maxAgeSeconds) {
  // The bundled nginx stamps its own (http) scheme even behind an outer TLS
  // proxy, so the browser's page origin also counts. Trusting it only ever
  // adds Secure.
  const forwardedHttps = String(req.headers['x-forwarded-proto'] || '')
    .split(',').some((hop) => hop.trim().toLowerCase() === 'https');
  const pageHttps = [req.headers.origin, req.headers.referer]
    .some((value) => String(value || '').trim().toLowerCase().startsWith('https://'));
  const secure = context.publicHttps || forwardedHttps || pageHttps;
  return `${SELFHOST_KEY_COOKIE}=${value}; Path=/api/; Max-Age=${maxAgeSeconds}; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`;
}

function selfHostKeyJson(body, status = 200, extraHeaders = {}) {
  return json(body, status, { 'Cache-Control': 'no-store', ...extraHeaders });
}

const CLIENT_LIMIT_MAX_KEYS = 10_000;

// nginx sets X-Real-IP from the connection (or a trusted proxy's header), so
// the browser cannot choose its own key. One IPv6 /64 is one client: a single
// host commonly owns the whole prefix.
function clientLimitKey(req) {
  const client = String(req.headers['x-real-ip'] || req.socket?.remoteAddress || 'unknown');
  const groups = ipv6Hextets(client);
  if (!groups) return client;
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join('.');
  }
  return `${groups.slice(0, 4).map((group) => group.toString(16)).join(':')}::/64`;
}

// Fixed-window count per client. Every window in one map has the same length
// and is re-inserted when it starts, so the map stays ordered by expiry:
// expired entries are dropped from the front and, past CLIENT_LIMIT_MAX_KEYS,
// the oldest window is evicted. Each call does constant amortized work.
function clientWithinLimit(req, limits, limit, windowMs) {
  const client = clientLimitKey(req);
  const now = Date.now();
  for (const [key, window] of limits) {
    if (window.resetAt > now) break;
    limits.delete(key);
  }
  let window = limits.get(client);
  if (!window) {
    window = { count: 0, resetAt: now + windowMs };
    limits.set(client, window);
    if (limits.size > CLIENT_LIMIT_MAX_KEYS) limits.delete(limits.keys().next().value);
  }
  window.count += 1;
  if (window.count <= limit) return { ok: true };
  return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((window.resetAt - now) / 1000)) };
}

function selfHostClientAllowed(req, context) {
  return clientWithinLimit(req, context.selfHostPostLimits, SELFHOST_POST_LIMIT, SELFHOST_POST_WINDOW_MS);
}

// GET reports the browser's key status; POST stores a key the cloud vouches
// for; DELETE forgets it. Every answer is { enabled, status, stale, verifiedAt }.
async function handleSelfHostKey(req, context, cookieKey) {
  const answer = (status, extra = {}) => ({
    enabled: true, status, stale: false, verifiedAt: null, ...extra,
  });
  if (!['GET', 'POST', 'DELETE'].includes(req.method)) {
    return selfHostKeyJson({ error: 'Method not allowed' }, 405, { Allow: 'GET, POST, DELETE' });
  }
  if (req.method !== 'GET') {
    const contentType = String(req.headers['content-type'] || '');
    if (!/^application\/json\s*(;|$)/i.test(contentType)) {
      return selfHostKeyJson({ error: 'Content-Type must be application/json' }, 415);
    }
    // nginx rewrites Origin, so fetch metadata is the cross-site signal.
    const fetchSite = req.headers['sec-fetch-site'];
    if (fetchSite !== undefined && fetchSite !== 'same-origin') {
      return selfHostKeyJson({ error: 'Cross-site request refused' }, 403);
    }
  }
  if (req.method === 'DELETE') {
    const clear = selfHostKeyCookieHeader(req, context, '', 0);
    const body = context.selfHostRelay
      ? answer('none')
      : { enabled: false, status: 'disabled', stale: false, verifiedAt: null };
    return selfHostKeyJson(body, 200, { 'Set-Cookie': clear });
  }
  if (!context.selfHostRelay) {
    return selfHostKeyJson({ enabled: false, status: 'disabled', stale: false, verifiedAt: null });
  }
  if (req.method === 'GET') {
    if (cookieKey === null) return selfHostKeyJson(answer('none'));
    if (!SELFHOST_KEY_SHAPE.test(cookieKey)) return selfHostKeyJson(answer('invalid'));
    if (!freshSelfHostVerdict(context, hashSelfHostKey(cookieKey))) {
      const allowed = selfHostClientAllowed(req, context);
      if (!allowed.ok) {
        return selfHostKeyJson({ error: 'Too many key checks' }, 429, { 'Retry-After': String(allowed.retryAfterSeconds) });
      }
    }
    // GET only reports, and never sets or clears the cookie: a slow check for an
    // old key can finish after a POST stored a new one, and a clearing
    // Set-Cookie on it would delete the new key. A dead key is not relayed
    // anyway (shouldRelayForSelfHostKey uses the last verdict).
    return selfHostKeyJson({ enabled: true, ...(await resolveSelfHostVerdict(cookieKey, context)) });
  }
  const allowed = selfHostClientAllowed(req, context);
  if (!allowed.ok) {
    return selfHostKeyJson({ error: 'Too many key checks' }, 429, { 'Retry-After': String(allowed.retryAfterSeconds) });
  }
  let raw;
  try {
    raw = await readBody(req, SELFHOST_MAX_BODY_BYTES);
  } catch (err) {
    if (err?.code !== 'EBODYTOOLARGE') throw err;
    raw = null;
  }
  let key = null;
  if (raw && raw.length <= SELFHOST_MAX_BODY_BYTES) {
    try {
      const parsed = JSON.parse(raw.toString('utf8'));
      if (typeof parsed?.key === 'string') key = parsed.key.trim();
    } catch { /* malformed JSON is a malformed key */ }
  }
  // A rejected key also clears any key stored earlier. The browser locks on the
  // rejection, so leaving the old cookie would let the next GET unlock again.
  const clearStored = { 'Set-Cookie': selfHostKeyCookieHeader(req, context, '', 0) };
  if (!key || !SELFHOST_KEY_SHAPE.test(key)) {
    return selfHostKeyJson(answer('invalid', { error: 'malformed_key' }), 400, clearStored);
  }
  const verdict = await resolveSelfHostVerdict(key, context);
  // A stale verdict is an outage answer: storing or clearing on it would let
  // the cookie and the browser's state disagree, so report it as unavailable.
  if (verdict.stale) return selfHostKeyJson(answer('unavailable'));
  const body = { enabled: true, ...verdict };
  if (SELFHOST_COOKIE_VERDICTS.has(verdict.status)) {
    return selfHostKeyJson(body, 200, {
      'Set-Cookie': selfHostKeyCookieHeader(req, context, key, SELFHOST_COOKIE_MAX_AGE_SECONDS),
    });
  }
  if (SELFHOST_FORGET_VERDICTS.has(verdict.status)) {
    return selfHostKeyJson(body, 200, clearStored);
  }
  return selfHostKeyJson(body);
}

async function relayToCloudWithSelfHostKey(requestUrl, req, context, key) {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), selfHostRelayTimeoutMs);
  let response;
  try {
    response = await proxyToCloud(requestUrl, req, context, {
      relayKey: key, signal: deadline.signal, streamResponse: true,
    });
  } catch (error) {
    // A relay failure is not a denial: the client keeps its unlock state (KTD5).
    const timedOut = deadline.signal.aborted;
    logOnce(context.logger, requestUrl.pathname, `self-host relay ${timedOut ? 'timed out' : `failed: ${error?.message || 'error'}`}`);
    return json(
      { error: timedOut ? 'relay_timeout' : 'relay_unreachable' },
      timedOut ? 504 : 502,
      { 'Cache-Control': 'no-store', 'X-Wm-Relay-Error': timedOut ? 'timeout' : 'unreachable' },
    );
  } finally {
    clearTimeout(timer);
  }
  if (response.status === 401 || response.status === 403) {
    // The browser re-checks on a denial; make that check ask the cloud.
    const entry = context.selfHostVerdicts.get(hashSelfHostKey(key));
    if (entry) entry.recheck = true;
  }
  streamedResponses.add(response);
  return response;
}

function pickModule(pathname, routes) {
  const apiPath = pathname.startsWith('/api') ? pathname.slice(4) || '/' : pathname;

  for (const candidate of routes) {
    if (matchRoute(candidate.routePath, apiPath)) {
      return candidate.modulePath;
    }
  }

  return null;
}

const moduleCache = new Map();
const failedImports = new Set();
const fallbackCounts = new Map();
const cloudPreferred = new Set();

// Routes/prefixes that should always proxy to cloud. The sidecar lacks
// WS_RELAY_URL (Yahoo/Finnhub relay) and seeded Redis data. These routes
// return 200-with-empty-data locally, so normal cloudFallback won't trigger.
//
// `/api/market/v1/` covers ListMarketQuotes, so the desktop app gets the same
// seed-first contract as the web dashboard — including custom watchlist
// symbols resolved through the cloud provider adapter (#6305). Serving it
// locally would find no seed snapshot and report every symbol unavailable.
const cloudPreferredPrefixes = !process.env.WS_RELAY_URL
  ? [
    '/api/market/v1/',
    '/api/economic/v1/',
    '/api/infrastructure/v1/',
    '/api/news/v1/',
    '/api/research/v1/',
  ]
  : [];
// These routes read seed-owned Redis snapshots that the local sidecar does not
// hold. They must stay cloud-preferred even when a desktop configures WS relay;
// relay availability does not provide Upstash credentials to local handlers.
// Seed-only RPC routes in families that also have live handlers (#5906); the
// whole-family cases are in cloudPreferredSeedOnlyPrefixes below.
// tests/sidecar-cloud-preferred-seed-only.test.mjs derives this set from the
// generated route tables and fails when an entry is not a real RPC path, when
// its handler reaches an upstream itself, or when a seed-only route is missing.
const cloudPreferredExact = new Set([
  // Orbital reads that only read seed-owned Redis; get-point-passes searches the archives live.
  '/api/orbital/v1/list-imaging-satellites',
  '/api/orbital/v1/get-country-imagery-evidence',
  '/api/orbital/v1/get-watched-site-imagery',
  '/api/cyber/v1/list-cyber-threats',
  '/api/maritime/v1/list-ukmto-incidents',
  '/api/supply-chain/v1/get-hormuz-monitor',
  '/api/bootstrap',
  '/api/aviation/v1/get-airport-ops-summary',
  '/api/displacement/v1/get-displacement-summary',
  '/api/displacement/v1/get-internal-displacement',
  '/api/displacement/v1/get-cross-border-movements',
  '/api/economic/v1/get-bis-credit',
  '/api/economic/v1/get-bis-exchange-rates',
  '/api/economic/v1/get-bis-policy-rates',
  '/api/economic/v1/get-bls-series',
  '/api/economic/v1/get-capital-flows',
  '/api/economic/v1/get-china-macro-snapshot',
  '/api/economic/v1/get-crude-inventories',
  '/api/economic/v1/get-ecb-fx-rates',
  '/api/economic/v1/get-economic-calendar',
  '/api/economic/v1/get-economic-stress',
  '/api/economic/v1/get-energy-capacity',
  '/api/economic/v1/get-energy-crisis-policies',
  '/api/economic/v1/get-energy-prices',
  '/api/economic/v1/get-eu-fsi',
  '/api/economic/v1/get-eu-gas-storage',
  '/api/economic/v1/get-eu-yield-curve',
  '/api/economic/v1/get-eurostat-country-data',
  '/api/economic/v1/get-fao-food-price-index',
  '/api/economic/v1/get-food-prices',
  '/api/economic/v1/get-fred-series',
  '/api/economic/v1/get-fred-series-batch',
  '/api/economic/v1/get-government-yield-curve',
  '/api/economic/v1/get-macro-signals',
  '/api/economic/v1/get-nat-gas-storage',
  '/api/economic/v1/get-national-debt',
  '/api/economic/v1/get-no2-activity',
  '/api/economic/v1/get-oil-inventories',
  '/api/economic/v1/get-oil-stocks-analysis',
  '/api/economic/v1/get-us-cpi-monthly',
  '/api/economic/v1/get-us-interest-rates',
  '/api/economic/v1/get-us-treasury-par-yield-curve',
  '/api/economic/v1/get-world-cpi-monthly',
  '/api/economic/v1/list-bigmac-prices',
  '/api/economic/v1/list-fuel-prices',
  '/api/economic/v1/list-global-tenders',
  '/api/economic/v1/list-grocery-basket-prices',
  '/api/forecast/v1/get-forecasts',
  '/api/forecast/v1/get-simulation-outcome',
  '/api/forecast/v1/get-simulation-package',
  '/api/infrastructure/v1/get-bootstrap-data',
  '/api/infrastructure/v1/get-temporal-baseline',
  '/api/infrastructure/v1/list-internet-connectivity',
  '/api/infrastructure/v1/list-internet-ddos-attacks',
  '/api/infrastructure/v1/list-internet-outages',
  '/api/infrastructure/v1/list-internet-traffic-anomalies',
  '/api/infrastructure/v1/list-temporal-anomalies',
  '/api/intelligence/v1/compute-energy-shock',
  '/api/intelligence/v1/get-china-decision-signals',
  '/api/intelligence/v1/get-country-energy-profile',
  '/api/intelligence/v1/get-country-history',
  '/api/intelligence/v1/get-country-port-activity',
  '/api/intelligence/v1/get-country-risk',
  '/api/intelligence/v1/get-gdelt-topic-timeline',
  '/api/intelligence/v1/get-pizzint-status',
  '/api/intelligence/v1/get-regional-brief',
  '/api/intelligence/v1/get-regional-snapshot',
  '/api/intelligence/v1/get-social-velocity',
  '/api/intelligence/v1/list-cross-source-signals',
  '/api/intelligence/v1/list-gps-interference',
  '/api/intelligence/v1/list-ukraine-alerts',
  '/api/intelligence/v1/list-market-implications',
  '/api/intelligence/v1/list-material-events',
  '/api/intelligence/v1/list-satellites',
  '/api/intelligence/v1/list-security-advisories',
  '/api/intelligence/v1/list-wsb-tickers',
  '/api/market/v1/get-cot-positioning',
  '/api/market/v1/get-fear-greed-index',
  '/api/market/v1/get-gold-intelligence',
  '/api/market/v1/get-hyperliquid-flow',
  '/api/market/v1/get-market-breadth-history',
  '/api/market/v1/get-physical-divergence-index',
  '/api/market/v1/get-physical-premiums',
  '/api/market/v1/get-sector-summary',
  '/api/market/v1/list-ai-tokens',
  '/api/market/v1/list-commodity-quotes',
  '/api/market/v1/list-crypto-sectors',
  '/api/market/v1/list-defi-tokens',
  '/api/market/v1/list-earnings-calendar',
  '/api/market/v1/list-etf-flows',
  '/api/market/v1/list-gulf-quotes',
  '/api/market/v1/list-other-tokens',
  '/api/military/v1/get-defense-industrial-base',
  '/api/military/v1/get-theater-posture',
  '/api/military/v1/get-usni-fleet-report',
  '/api/military/v1/list-defense-patents',
  '/api/military/v1/list-military-bases',
  '/api/news/v1/list-media-perspective',
  '/api/news/v1/list-news-pool',
  // Alert history is written by the cloud relay; the desktop holds none.
  '/api/news/v1/list-sent-alerts',
  '/api/news/v1/list-source-items',
  '/api/news/v1/summarize-article-cache',
  '/api/news/v1/verify-claim-physical',
  '/api/research/v1/list-arxiv-papers',
  '/api/research/v1/list-hackernews-items',
  '/api/research/v1/list-trending-repos',
  '/api/resilience/v1/get-demographics-capability',
  '/api/resilience/v1/get-food-stocks',
  '/api/investigations/v1/get-investigation',
  '/api/investigations/v1/get-sensor-health',
  '/api/investigations/v1/list-investigations',
  '/api/investigations/v1/list-zero-day-sensors',
  '/api/resilience/v1/get-runtime-manifest',
  '/api/scenario/v1/get-scenario-status',
  '/api/supply-chain/v1/get-bypass-options',
  '/api/supply-chain/v1/get-chokepoint-dependencies',
  '/api/supply-chain/v1/get-chokepoint-history',
  '/api/supply-chain/v1/get-country-vulnerabilities',
  '/api/supply-chain/v1/get-fuel-shortage-detail',
  '/api/supply-chain/v1/get-mineral-production',
  '/api/supply-chain/v1/get-multi-sector-cost-shock',
  '/api/supply-chain/v1/get-pipeline-detail',
  '/api/supply-chain/v1/get-shipping-rates',
  '/api/supply-chain/v1/get-shipping-stress',
  '/api/supply-chain/v1/get-storage-facility-detail',
  '/api/supply-chain/v1/list-energy-disruptions',
  '/api/supply-chain/v1/list-fuel-shortages',
  '/api/supply-chain/v1/list-pipelines',
  '/api/supply-chain/v1/list-storage-facilities',
  '/api/supply-chain/v1/list-vulnerability-rankings',
  '/api/trade/v1/get-customs-revenue',
  '/api/trade/v1/get-monthly-sitc-trade',
  '/api/trade/v1/get-tariff-trends',
  '/api/trade/v1/get-trade-barriers',
  '/api/trade/v1/get-trade-flows',
  '/api/trade/v1/get-trade-restrictions',
  '/api/trade/v1/list-comtrade-flows',
  '/api/v2/shipping/route-intelligence',
  '/api/webcam/v1/list-webcams',
]);
// Cloud routes whose server handler budget exceeds the default 3s proxy deadline
// (SSE streams, LLM completions, and remote proxy/multi-source routes).
// Keep numeric literals because tests evaluate the cloudPreferred slice standalone
// via vm.runInNewContext.
const cloudPreferredTimeoutMs = new Map([
  ['/api/chat-analyst', 30_000],
  ['/api/widget-agent', 30_000],
  ['/api/mcp-proxy', 30_000],
  ['/api/travel-risk-assessment', 30_000],
  ['/api/news/v1/verify-claim-physical', 13_000],
  ['/api/intelligence/v1/deduct-situation', 35_000],
  ['/api/intelligence/v1/get-country-intel-brief', 30_000],
  ['/api/intelligence/v1/get-regional-brief', 30_000],
  ['/api/intelligence/v1/classify-event', 15_000],
  ['/api/market/v1/analyze-stock', 30_000],
  ['/api/market/v1/backtest-stock', 30_000],
  ['/api/news/v1/summarize-article', 30_000],
  ['/api/scenario/v1/run-scenario', 30_000],
  ['/api/forecast/v1/trigger-simulation', 30_000],
]);
// Cloud routes that answer text/event-stream SSE. Their timeout bounds only
// time to response headers; once headers arrive, the body streams under
// STREAM_BODY_IDLE_TIMEOUT_MS instead of buffering inside the headers budget.
const cloudStreamedRoutes = new Set([
  '/api/chat-analyst',
  '/api/widget-agent',
]);
// Route families whose EVERY handler only reads seed-owned Redis (#5906). The
// sidecar never holds Upstash credentials (UPSTASH_* is not in
// ALLOWED_ENV_KEYS), a Redis miss degrades to an empty 200, and an empty 200
// never trips the `!response.ok` cloud fallback — so served locally these
// families render blank panels with no error anywhere. Always cloud,
// WS_RELAY_URL or not. A family that gains a live handler moves to exact
// entries; the contract test above enforces that.
const cloudPreferredSeedOnlyPrefixes = [
  '/api/climate/v1/',
  '/api/conflict/v1/',
  '/api/consumer-prices/v1/',
  '/api/health/v1/',
  '/api/natural/v1/',
  '/api/positive-events/v1/',
  '/api/prediction/v1/',
  '/api/radiation/v1/',
  '/api/safety/v1/',
  '/api/sanctions/v1/',
  '/api/seismology/v1/',
  '/api/thermal/v1/',
  '/api/unrest/v1/',
  '/api/wildfire/v1/',
];
const cloudPreferredAlwaysPrefixes = ['/api/scorecard/v1/'];
// Routes whose answer lives in cloud-only state: session signing
// secrets, OAuth client records, operator Redis sets, cross-user aggregates and
// the security-report sink. The sidecar holds none of it, so served locally
// they answer 5xx or empty. Until #9906 they reached the cloud only by accident:
// a static Upstash import kept them from loading on desktop at all.
// reverse-geocode belongs here too: its shared Nominatim limiter fails closed
// without Upstash (503 locally), and its geocode cache is the cloud's Redis.
// Cyber network enrichment also needs cloud authorization and shared budgets.
const cloudPreferredServerStateRoutes = new Set([
  '/api/cyber/v1/get-network-info',
  '/api/analytics-health',
  '/api/chat-analyst',
  '/api/mcp-proxy',
  '/api/notification-suppressions',
  '/api/oauth/authorize',
  '/api/oauth/register',
  '/api/reverse-geocode',
  '/api/security/report',
  '/api/travel-risk-assessment',
  '/api/widget-agent',
  '/api/wm-session',
]);

// Versioned route families (api/v{N}/{domain}) the desktop deliberately never
// bundles — scripts/build-sidecar-handlers.mjs refuses to build an undeclared
// one, and its CLOUD_ONLY_ROUTE_FAMILIES must list exactly these (#5907).
// Routed to the cloud on purpose, WS_RELAY_URL or not: route-intelligence reads
// seed-owned Redis (empty 200 locally, so `!ok` fallback never fires) and the
// webhook family is Pro-gated + server-persisted, so the gate lives upstream.
// Before this list the family reached the cloud only via the 404 "handler
// missing" fallback — undeclared, and invisible when cloudFallback is off.
const cloudOnlyRouteFamilyPrefixes = ['/api/v2/shipping/'];

function isCloudPreferred(pathname) {
  if (cloudPreferred.has(pathname)) return true;
  if (cloudPreferredExact.has(pathname)) return true;
  if (cloudPreferredServerStateRoutes.has(pathname)) return true;
  return cloudPreferredAlwaysPrefixes.some(p => pathname.startsWith(p))
    || cloudPreferredSeedOnlyPrefixes.some(p => pathname.startsWith(p))
    || cloudOnlyRouteFamilyPrefixes.some(p => pathname.startsWith(p))
    || cloudPreferredPrefixes.some(p => pathname.startsWith(p));
}

async function isLocalOnlyRequest(req, pathname) {
  if (req.method !== 'POST' || pathname !== '/api/news/v1/summarize-article') return false;
  const body = await readBody(req);
  if (!body?.length) return false;
  try {
    const parsed = JSON.parse(body.toString('utf8'));
    return parsed?.provider === 'ollama' && parsed?.mode === 'translate';
  } catch {
    return false;
  }
}

const TRAFFIC_LOG_MAX = 200;
const trafficLog = [];
let verboseMode = false;
let _verboseStatePath = null;

function loadVerboseState(dataDir) {
  _verboseStatePath = path.join(dataDir, 'verbose-mode.json');
  try {
    const data = JSON.parse(readFileSync(_verboseStatePath, 'utf-8'));
    verboseMode = !!data.verboseMode;
  } catch { /* file missing or invalid — keep default false */ }
}

function saveVerboseState() {
  if (!_verboseStatePath) return;
  try { writeFileSync(_verboseStatePath, JSON.stringify({ verboseMode })); } catch { /* ignore */ }
}

function recordTraffic(entry) {
  trafficLog.push(entry);
  if (trafficLog.length > TRAFFIC_LOG_MAX) trafficLog.shift();
  if (verboseMode) {
    const ts = entry.timestamp.split('T')[1].replace('Z', '');
    console.log(`[traffic] ${ts} ${entry.method} ${entry.path} → ${entry.status} ${entry.durationMs}ms`);
  }
}

function logOnce(logger, route, message) {
  const key = `${route}:${message}`;
  const count = (fallbackCounts.get(key) || 0) + 1;
  fallbackCounts.set(key, count);
  if (count === 1) {
    logger.warn(`[local-api] ${route} → ${message}`);
  } else if (count === 5 || count % 100 === 0) {
    logger.warn(`[local-api] ${route} → ${message} (x${count})`);
  }
}

async function importHandler(modulePath) {
  if (failedImports.has(modulePath)) {
    throw new Error(`cached-failure:${path.basename(modulePath)}`);
  }

  const cached = moduleCache.get(modulePath);
  if (cached) return cached;

  try {
    const mod = await import(pathToFileURL(modulePath).href);
    moduleCache.set(modulePath, mod);
    return mod;
  } catch (error) {
    if (error.code === 'ERR_MODULE_NOT_FOUND') {
      failedImports.add(modulePath);
    }
    throw error;
  }
}

function remoteBaseLooksPrivate(remoteBase) {
  let parsed;
  try { parsed = new URL(remoteBase); } catch { return false; }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  if (hostname === 'localhost') return true;
  if (isIP(hostname)) return isPrivateIP(hostname);
  return false;
}

function resolveConfig(options = {}) {
  const port = Number(options.port ?? process.env.LOCAL_API_PORT ?? 46123);
  const remoteBase = String(options.remoteBase ?? process.env.LOCAL_API_REMOTE_BASE ?? 'https://api.worldmonitor.app').replace(/\/$/, '');
  const resourceDir = String(options.resourceDir ?? process.env.LOCAL_API_RESOURCE_DIR ?? process.cwd());
  const apiDir = options.apiDir
    ? String(options.apiDir)
    : [
      path.join(resourceDir, 'api'),
      path.join(resourceDir, '_up_', 'api'),
    ].find((candidate) => existsSync(candidate)) ?? path.join(resourceDir, 'api');
  const dataDir = String(options.dataDir ?? process.env.LOCAL_API_DATA_DIR ?? resourceDir);
  const mode = String(options.mode ?? process.env.LOCAL_API_MODE ?? 'desktop-sidecar');
  const requestedFallback = String(options.cloudFallback ?? process.env.LOCAL_API_CLOUD_FALLBACK ?? '') === 'true';
  const cloudFallback = mode === 'docker' ? false : requestedFallback;
  // The relay is on by default in docker mode; an operator who forbids
  // egress sets WORLDMONITOR_SELFHOST_RELAY=off (KTD8).
  const relaySetting = String(options.selfHostRelay ?? process.env.WORLDMONITOR_SELFHOST_RELAY ?? '').trim().toLowerCase();
  const selfHostRelay = mode === 'docker' && !['off', 'false', '0'].includes(relaySetting);
  const publicHttps = String(options.publicHttps ?? process.env.WORLDMONITOR_PUBLIC_HTTPS ?? '').trim() === '1';
  // Programmatic dev/test escape hatch only; CLI/env startup keeps private remoteBase blocked.
  const allowPrivateRemoteBase = options.allowPrivateRemoteBase === true;
  // Programmatic-only test escape hatch for adding extra origins to the
  // private-fetch allowlist (e.g. distinct upstream test servers). Mirrors
  // allowPrivateRemoteBase: no env-var path, so production startup can't
  // widen the SSRF boundary by accident.
  const allowPrivateFetchOrigins = Array.isArray(options.allowPrivateFetchOrigins)
    ? options.allowPrivateFetchOrigins.filter((o) => typeof o === 'string' && o.length > 0)
    : [];
  const logger = options.logger ?? console;
  if (mode === 'docker' && requestedFallback) {
    logger.warn("[local-api] Cloud fallback disabled in Docker mode (only requests carrying the browser user's own desktop key are relayed to api.worldmonitor.app)");
  }
  if (cloudFallback && !allowPrivateRemoteBase && remoteBaseLooksPrivate(remoteBase)) {
    logger.warn(
      `[local-api] cloudFallback enabled but remoteBase=${remoteBase} is private/loopback; ` +
      'requests will be blocked by SSRF protection. Pass allowPrivateRemoteBase=true programmatically for dev/test.'
    );
  }

  return {
    port,
    remoteBase,
    resourceDir,
    dataDir,
    apiDir,
    mode,
    cloudFallback,
    selfHostRelay,
    publicHttps,
    selfHostVerdicts: new Map(),
    selfHostVerdictChecks: new Map(),
    selfHostPostLimits: new Map(),
    rssProxyLimits: new Map(),
    allowPrivateRemoteBase,
    allowPrivateFetchOrigins,
    logger,
  };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  return pathToFileURL(process.argv[1]).href === import.meta.url;
}

async function handleLocalServiceStatus(context) {
  return json({
    success: true,
    timestamp: new Date().toISOString(),
    summary: { operational: 2, degraded: 0, outage: 0, unknown: 0 },
    services: [
      { id: 'local-api', name: 'Local Desktop API', category: 'dev', status: 'operational', description: `Running on 127.0.0.1:${context.port}` },
      { id: 'cloud-pass-through', name: 'Cloud pass-through', category: 'cloud', status: 'operational', description: `Fallback target ${context.remoteBase}` },
    ],
    local: { enabled: true, mode: context.mode, port: context.port, remoteBase: context.remoteBase },
  });
}

function startCloudRequestLog() {
  const startedAt = Date.now();
  const load = `upstream ${_activeUpstream}/${MAX_CONCURRENT_UPSTREAM} active, ${_upstreamQueue.length} queued`;
  return {
    prefix: `[local-api] ${new Date(startedAt).toISOString()}`,
    timing: () => `in ${Date.now() - startedAt}ms (${load})`,
  };
}

let _cloudFallbackTimeoutOverrideMs = null;

async function tryCloudFallback(requestUrl, req, context, reason, failureOut = null) {
  const { prefix, timing } = startCloudRequestLog();
  if (reason) {
    const route = requestUrl.pathname;
    const count = (fallbackCounts.get(route) || 0) + 1;
    fallbackCounts.set(route, count);
    if (count === 1) {
      const brief = reason instanceof Error
        ? (reason.code === 'ERR_MODULE_NOT_FOUND' ? 'missing npm dependency' : reason.message)
        : reason;
      context.logger.warn(`${prefix} ${route} → cloud (${brief})`);
    } else if (count === 5 || count % 100 === 0) {
      context.logger.warn(`${prefix} ${route} → cloud x${count}`);
    }
  }
  const streamResponse = cloudStreamedRoutes.has(requestUrl.pathname);
  const timeoutMs = _cloudFallbackTimeoutOverrideMs
    ?? cloudPreferredTimeoutMs.get(requestUrl.pathname)
    ?? (streamResponse ? DEFAULT_SELFHOST_RELAY_TIMEOUT_MS : CLOUD_PROXY_TIMEOUT_MS);
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  try {
    const resp = await proxyToCloud(
      requestUrl,
      req,
      context,
      {
        signal: deadline.signal,
        // Give the socket idle timer 1s of headroom past the outer deadline so
        // the deadline signal always wins the race and classifies timeouts as 504.
        ...(streamResponse ? { streamResponse: true } : { idleTimeoutMs: timeoutMs + 1000 }),
      },
    );
    if (!resp.ok) {
      context.logger.warn(`${prefix} cloud returned ${resp.status} for ${requestUrl.pathname} ${timing()}`);
    }
    if (streamResponse) streamedResponses.add(resp);
    return resp;
  } catch (error) {
    if (failureOut) {
      failureOut.timedOut = deadline.signal.aborted;
    }
    if (error?.code === 'ERR_SSRF_BLOCKED') {
      // error.message already carries "SSRF blocked: <reason> (url=<redacted>)".
      // Surface the actionable remediation so a misconfigured LOCAL_API_REMOTE_BASE
      // doesn't read as a vague 5xx.
      context.logger.error(
        `[local-api] cloud fallback blocked by SSRF protection for ${requestUrl.pathname}: ${error.message}. ` +
        'If remoteBase intentionally points at a private/loopback host, pass allowPrivateRemoteBase=true programmatically.'
      );
    } else {
      context.logger.error(`${prefix} cloud fallback failed for ${requestUrl.pathname} ${timing()}`, error);
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const SIDECAR_ALLOWED_ORIGINS = [
  /^tauri:\/\/localhost$/,
  /^https?:\/\/localhost(:\d+)?$/,
  /^https?:\/\/127\.0\.0\.1(:\d+)?$/,
  /^https?:\/\/tauri\.localhost(:\d+)?$/,
  // Only allow exact domain or single-level subdomains (e.g. preview-xyz.worldmonitor.app).
  // The previous (.*\.)? pattern was overly broad. Anchored to prevent spoofing
  // via domains like worldmonitorEVIL.vercel.app.
  /^https:\/\/([a-z0-9-]+\.)?worldmonitor\.app$/,
];

function getSidecarCorsOrigin(req) {
  const origin = req.headers?.origin || req.headers?.get?.('origin') || '';
  if (origin && SIDECAR_ALLOWED_ORIGINS.some(p => p.test(origin))) return origin;
  return 'tauri://localhost';
}

function makeCorsHeaders(req) {
  return {
    'Access-Control-Allow-Origin': getSidecarCorsOrigin(req),
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 12000) {
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  // Use node:https with IPv4 by default — Node.js built-in fetch (undici) tries
  // IPv6 first and some servers (EIA, NASA FIRMS) have broken IPv6. Callers
  // with a validated address can instead pin its detected family below.
  const u = new URL(url);
  const allowPrivateNetwork = options.allowPrivateNetwork === true;
  const fetchOptions = { ...options };
  delete fetchOptions.allowPrivateNetwork;
  const resolvedAddress = fetchOptions.resolvedAddress;
  const requestedFamily = fetchOptions.resolvedFamily;
  const maxBodyBytes = fetchOptions.maxBodyBytes;
  delete fetchOptions.resolvedAddress;
  delete fetchOptions.resolvedFamily;
  delete fetchOptions.maxBodyBytes;
  const resolvedFamily = resolvedAddress ? isIP(resolvedAddress) : 0;
  if (resolvedAddress && resolvedFamily === 0) {
    throw new TypeError('resolvedAddress must be an IPv4 or IPv6 address');
  }
  if (requestedFamily != null && requestedFamily !== resolvedFamily) {
    throw new TypeError('resolvedFamily must match resolvedAddress');
  }
  // A body cap needs the streaming request below, so capped plain-HTTP
  // fetches take it too instead of the buffering fetch() fallback.
  if (u.protocol === 'https:' || (maxBodyBytes != null && u.protocol === 'http:')) {
    const mod = u.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
      const reqOpts = {
        signal,
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method: fetchOptions.method || 'GET',
        headers: fetchOptions.headers || {},
        family: resolvedFamily || 4,
      };
      // Pin to a pre-resolved IP to prevent TOCTOU DNS rebinding.
      // The hostname is kept for SNI / TLS certificate validation.
      if (resolvedAddress) {
        reqOpts.lookup = makePinnedLookup(resolvedAddress, resolvedFamily);
      }
      const req = mod.request(reqOpts, (res) => {
        const chunks = [];
        let receivedBytes = 0;
        const rejectOversized = () => {
          const error = new Error(`Response body exceeds ${maxBodyBytes} bytes`);
          error.code = 'EBODYTOOLARGE';
          reject(error);
          req.destroy(error);
        };
        if (maxBodyBytes != null && Number(res.headers['content-length']) > maxBodyBytes) {
          rejectOversized();
          return;
        }
        res.on('error', reject);
        res.on('data', (c) => {
          receivedBytes += c.length;
          if (maxBodyBytes != null && receivedBytes > maxBodyBytes) {
            rejectOversized();
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => {
          const body = Buffer.concat(chunks);
          const headers = new Headers();
          for (const [key, value] of Object.entries(res.headers)) {
            if (value) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
          }
          try {
            resolve(buildSafeResponse(res.statusCode, res.statusMessage, headers, body));
          } catch (error) {
            reject(error);
          }
        });
      });
      req.on('error', reject);
      req.setTimeout(timeoutMs, () => { req.destroy(new Error('Request timed out')); });
      if (fetchOptions.body) {
        const body = normalizeRequestBody(fetchOptions.body);
        if (body != null) req.write(body);
      }
      req.end();
    });
  }
  // HTTP fallback (localhost sidecar, etc.)
  // For pinned addresses on plain HTTP, rewrite the URL to connect to the
  // validated IP and set the Host header so virtual-host routing still works.
  let fetchUrl = url;
  const fetchHeaders = { ...(fetchOptions.headers || {}) };
  if (resolvedAddress && u.protocol === 'http:') {
    const pinned = new URL(url);
    fetchHeaders['Host'] = pinned.host;
    pinned.hostname = resolvedFamily === 6 ? `[${resolvedAddress}]` : resolvedAddress;
    fetchUrl = pinned.toString();
  }
  const requestOptions = { ...fetchOptions, headers: fetchHeaders, signal };
  if (allowPrivateNetwork) requestOptions[ALLOW_PRIVATE_NETWORK_FETCH] = true;
  return fetch(fetchUrl, requestOptions);
}

function relayToHttpUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'ws:') parsed.protocol = 'http:';
    if (parsed.protocol === 'wss:') parsed.protocol = 'https:';
    return parsed.toString().replace(/\/$/, '');
  } catch {
    return null;
  }
}

function isAuthFailure(status, text = '') {
  // Intentionally broad for provider auth responses.
  // Callers MUST check isCloudflareChallenge403() first or CF challenge pages
  // may be misclassified as credential failures.
  if (status === 401 || status === 403) return true;
  return /unauthori[sz]ed|forbidden|invalid api key|invalid token|bad credentials/i.test(text);
}

function isCloudflareChallenge403(response, text = '') {
  if (response.status !== 403 || !response.headers.get('cf-ray')) return false;
  const contentType = String(response.headers.get('content-type') || '').toLowerCase();
  const body = String(text || '').toLowerCase();
  const looksLikeHtml = contentType.includes('text/html') || body.includes('<html');
  if (!looksLikeHtml) return false;
  const matches = [
    'attention required',
    'cf-browser-verification',
    '__cf_chl',
    'ray id',
  ].filter((marker) => body.includes(marker)).length;
  return matches >= 2;
}

async function validateSecretAgainstProvider(key, rawValue, context = {}) {
  const value = String(rawValue || '').trim();
  if (!value) return { valid: false, message: 'Value is required' };

  const fail = (message) => ({ valid: false, message });
  const ok = (message) => ({ valid: true, message });

  try {
    switch (key) {
    case 'OPENROUTER_API_KEY': {
      const response = await fetchWithTimeout('https://openrouter.ai/api/v1/models', {
        headers: { Authorization: `Bearer ${value}`, 'User-Agent': CHROME_UA },
      });
      const text = await response.text();
      if (isCloudflareChallenge403(response, text)) return ok('OpenRouter key stored (Cloudflare blocked verification)');
      if (isAuthFailure(response.status, text)) return fail('OpenRouter rejected this key');
      if (!response.ok) return fail(`OpenRouter probe failed (${response.status})`);
      return ok('OpenRouter key verified');
    }

    case 'FRED_API_KEY': {
      const response = await fetchWithTimeout(
        `https://api.stlouisfed.org/fred/series?series_id=GDP&api_key=${encodeURIComponent(value)}&file_type=json`,
        { headers: { Accept: 'application/json', 'User-Agent': CHROME_UA } }
      );
      const text = await response.text();
      if (!response.ok) return fail(`FRED probe failed (${response.status})`);
      let payload = null;
      try { payload = JSON.parse(text); } catch { /* ignore */ }
      if (payload?.error_code || payload?.error_message) return fail('FRED rejected this key');
      if (!Array.isArray(payload?.seriess)) return fail('Unexpected FRED response');
      return ok('FRED key verified');
    }

    case 'EIA_API_KEY': {
      const response = await fetchWithTimeout(
        `https://api.eia.gov/v2/?api_key=${encodeURIComponent(value)}`,
        { headers: { Accept: 'application/json', 'User-Agent': CHROME_UA } }
      );
      const text = await response.text();
      if (isCloudflareChallenge403(response, text)) return ok('EIA key stored (Cloudflare blocked verification)');
      if (isAuthFailure(response.status, text)) return fail('EIA rejected this key');
      if (!response.ok) return fail(`EIA probe failed (${response.status})`);
      let payload = null;
      try { payload = JSON.parse(text); } catch { /* ignore */ }
      if (payload?.response?.id === undefined && !payload?.response?.routes) return fail('Unexpected EIA response');
      return ok('EIA key verified');
    }

    case 'CLOUDFLARE_API_TOKEN': {
      const response = await fetchWithTimeout(
        'https://api.cloudflare.com/client/v4/radar/annotations/outages?dateRange=1d&limit=1',
        { headers: { Authorization: `Bearer ${value}`, 'User-Agent': CHROME_UA } }
      );
      const text = await response.text();
      if (isCloudflareChallenge403(response, text)) return ok('Cloudflare token stored (Cloudflare blocked verification)');
      if (isAuthFailure(response.status, text)) return fail('Cloudflare rejected this token');
      if (!response.ok) return fail(`Cloudflare probe failed (${response.status})`);
      let payload = null;
      try { payload = JSON.parse(text); } catch { /* ignore */ }
      if (payload?.success !== true) return fail('Cloudflare Radar API did not return success');
      return ok('Cloudflare token verified');
    }

    case 'ACLED_ACCESS_TOKEN': {
      const now = new Date();
      const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      const fmt = (d) => d.toISOString().split('T')[0];
      const acledProbeUrl = `https://acleddata.com/api/acled/read?event_type=Protests&event_date=${fmt(weekAgo)}|${fmt(now)}&event_date_where=BETWEEN&limit=1&_format=json`;
      const response = await fetchWithTimeout(acledProbeUrl, {
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${value}`,
          'User-Agent': CHROME_UA,
        },
      });
      const text = await response.text();
      if (isCloudflareChallenge403(response, text)) return ok('ACLED token stored (Cloudflare blocked verification)');
      if (isAuthFailure(response.status, text)) return fail('ACLED rejected this token');
      if (!response.ok) return fail(`ACLED probe failed (${response.status})`);
      return ok('ACLED token verified');
    }

    case 'URLHAUS_AUTH_KEY': {
      const response = await fetchWithTimeout('https://urlhaus-api.abuse.ch/v1/urls/recent/limit/1/', {
        headers: {
          Accept: 'application/json',
          'Auth-Key': value,
          'User-Agent': CHROME_UA,
        },
      });
      const text = await response.text();
      if (isCloudflareChallenge403(response, text)) return ok('URLhaus key stored (Cloudflare blocked verification)');
      if (isAuthFailure(response.status, text)) return fail('URLhaus rejected this key');
      if (!response.ok) return fail(`URLhaus probe failed (${response.status})`);
      return ok('URLhaus key verified');
    }

    case 'OTX_API_KEY': {
      const response = await fetchWithTimeout('https://otx.alienvault.com/api/v1/user/me', {
        headers: {
          Accept: 'application/json',
          'X-OTX-API-KEY': value,
          'User-Agent': CHROME_UA,
        },
      });
      const text = await response.text();
      if (isCloudflareChallenge403(response, text)) return ok('OTX key stored (Cloudflare blocked verification)');
      if (isAuthFailure(response.status, text)) return fail('OTX rejected this key');
      if (!response.ok) return fail(`OTX probe failed (${response.status})`);
      return ok('OTX key verified');
    }

    case 'ABUSEIPDB_API_KEY': {
      const response = await fetchWithTimeout('https://api.abuseipdb.com/api/v2/check?ipAddress=8.8.8.8&maxAgeInDays=90', {
        headers: {
          Accept: 'application/json',
          Key: value,
          'User-Agent': CHROME_UA,
        },
      });
      const text = await response.text();
      if (isCloudflareChallenge403(response, text)) return ok('AbuseIPDB key stored (Cloudflare blocked verification)');
      if (isAuthFailure(response.status, text)) return fail('AbuseIPDB rejected this key');
      if (!response.ok) return fail(`AbuseIPDB probe failed (${response.status})`);
      return ok('AbuseIPDB key verified');
    }

    case 'WINGBITS_API_KEY': {
      const response = await fetchWithTimeout('https://customer-api.wingbits.com/v1/flights/details/3c6444', {
        headers: {
          Accept: 'application/json',
          'x-api-key': value,
          'User-Agent': CHROME_UA,
        },
      });
      const text = await response.text();
      if (isCloudflareChallenge403(response, text)) return ok('Wingbits key stored (Cloudflare blocked verification)');
      if (isAuthFailure(response.status, text)) return fail('Wingbits rejected this key');
      if (response.status >= 500) return fail(`Wingbits probe failed (${response.status})`);
      return ok('Wingbits key accepted');
    }

    case 'FINNHUB_API_KEY': {
      const response = await fetchWithTimeout(`https://finnhub.io/api/v1/quote?symbol=AAPL`, {
        headers: { Accept: 'application/json', 'User-Agent': CHROME_UA, 'X-Finnhub-Token': value },
      });
      const text = await response.text();
      if (isCloudflareChallenge403(response, text)) return ok('Finnhub key stored (Cloudflare blocked verification)');
      if (isAuthFailure(response.status, text)) return fail('Finnhub rejected this key');
      if (response.status === 429) return ok('Finnhub key accepted (rate limited)');
      if (!response.ok) return fail(`Finnhub probe failed (${response.status})`);
      let payload = null;
      try { payload = JSON.parse(text); } catch { /* ignore */ }
      if (typeof payload?.error === 'string' && payload.error.toLowerCase().includes('invalid')) {
        return fail('Finnhub rejected this key');
      }
      if (typeof payload?.c !== 'number') return fail('Unexpected Finnhub response');
      return ok('Finnhub key verified');
    }

    case 'NASA_FIRMS_API_KEY': {
      const response = await fetchWithTimeout(
        `https://firms.modaps.eosdis.nasa.gov/api/area/csv/${encodeURIComponent(value)}/VIIRS_SNPP_NRT/22,44,40,53/1`,
        { headers: { Accept: 'text/csv', 'User-Agent': CHROME_UA } }
      );
      const text = await response.text();
      if (isCloudflareChallenge403(response, text)) return ok('NASA FIRMS key stored (Cloudflare blocked verification)');
      if (isAuthFailure(response.status, text)) return fail('NASA FIRMS rejected this key');
      if (!response.ok) return fail(`NASA FIRMS probe failed (${response.status})`);
      if (/invalid api key|not authorized|forbidden/i.test(text)) return fail('NASA FIRMS rejected this key');
      return ok('NASA FIRMS key verified');
    }

    case 'UCDP_ACCESS_TOKEN': {
      const year = new Date().getFullYear() - 2000;
      const candidates = [...new Set([`${year}.1`, `${year - 1}.1`, '25.1', '24.1'])];
      for (const version of candidates) {
        try {
          const response = await fetchWithTimeout(
            `https://ucdpapi.pcr.uu.se/api/gedevents/${version}?pagesize=1`,
            { headers: { Accept: 'application/json', 'x-ucdp-access-token': value, 'User-Agent': CHROME_UA } }
          );
          if (isAuthFailure(response.status)) return fail('UCDP rejected this token');
          if (!response.ok) continue;
          const text = await response.text();
          let payload = null;
          try { payload = JSON.parse(text); } catch { /* ignore */ }
          if (Array.isArray(payload?.Result)) return ok(`UCDP token verified (GED v${version})`);
        } catch { continue; }
      }
      return fail('Could not verify UCDP token (all GED versions failed)');
    }

    case 'OLLAMA_API_URL': {
      let parsed;
      try {
        parsed = new URL(value);
        if (!['http:', 'https:'].includes(parsed.protocol)) return fail('Must be an http(s) URL');
      } catch {
        return fail('Invalid URL');
      }
      if (parsed.username || parsed.password) return fail('URLs with credentials are not allowed');
      // Permit loopback or the already-configured Ollama origin to reach a
      // private address; require public-host validation and IP pinning for any
      // other caller-supplied URL so secret validation cannot scan LAN/metadata.
      const isDesktop = process.env.LOCAL_API_MODE === 'tauri-sidecar';
      let safety = await isSafeUrl(parsed.toString());
      if (isDesktop) safety = await isSafeUrlWithSystemResolver(parsed, safety);
      const isLoopback = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(parsed.hostname.toLowerCase());
      if (!safety.safe && !isLoopback && !isConfiguredOllamaOrigin(parsed)) {
        // Settings saves only after validation. Let it save a LAN URL without
        // making an outbound request before the user has configured that origin.
        if (safety.privateLan && isDesktop) {
          return ok('Private Ollama URL accepted for configuration without a connection check');
        }
        return fail(`Ollama URL blocked: ${safety.reason}`);
      }
      const pinned = safety.safe ? pickPinnedAddress(safety.resolvedAddresses) : null;
      if (safety.safe && !pinned) {
        return fail('Ollama URL blocked: Could not resolve hostname');
      }
      const probeOptions = pinned
        ? { method: 'GET', resolvedAddress: pinned.address, resolvedFamily: pinned.family }
        : { method: 'GET', allowPrivateNetwork: true };
      const probeUrl = new URL('/v1/models', parsed).toString();
      const response = await fetchWithTimeout(probeUrl, probeOptions, 8000);
      if (!response.ok) {
        // Fall back to native Ollama /api/tags endpoint
        try {
          const tagsUrl = new URL('/api/tags', parsed).toString();
          const tagsResponse = await fetchWithTimeout(tagsUrl, probeOptions, 8000);
          if (!tagsResponse.ok) return fail(`Ollama probe failed (${tagsResponse.status})`);
          return ok('Ollama endpoint verified (native API)');
        } catch {
          return fail(`Ollama probe failed (${response.status})`);
        }
      }
      return ok('Ollama endpoint verified');
    }

    case 'OLLAMA_MODEL':
      return ok('Model name stored');

    case 'WS_RELAY_URL':
    case 'VITE_WS_RELAY_URL':
    case 'VITE_OPENSKY_RELAY_URL': {
      const probeUrl = relayToHttpUrl(value);
      if (!probeUrl) return fail('Relay URL is invalid');
      const safety = await isSafeUrl(probeUrl);
      if (!safety.safe) return fail(`Relay URL blocked: ${safety.reason}`);
      const pinned = pickPinnedAddress(safety.resolvedAddresses);
      if (!pinned) return fail('Relay URL blocked: Could not resolve hostname');
      const response = await fetchWithTimeout(probeUrl, {
        method: 'GET',
        resolvedAddress: pinned.address,
        resolvedFamily: pinned.family,
      });
      if (response.status >= 500) return fail(`Relay probe failed (${response.status})`);
      return ok('Relay URL is reachable');
    }

    case 'OPENSKY_CLIENT_ID':
    case 'OPENSKY_CLIENT_SECRET': {
      const contextClientId = typeof context.OPENSKY_CLIENT_ID === 'string' ? context.OPENSKY_CLIENT_ID.trim() : '';
      const contextClientSecret = typeof context.OPENSKY_CLIENT_SECRET === 'string' ? context.OPENSKY_CLIENT_SECRET.trim() : '';
      const clientId = key === 'OPENSKY_CLIENT_ID'
        ? value
        : (contextClientId || String(process.env.OPENSKY_CLIENT_ID || '').trim());
      const clientSecret = key === 'OPENSKY_CLIENT_SECRET'
        ? value
        : (contextClientSecret || String(process.env.OPENSKY_CLIENT_SECRET || '').trim());
      if (!clientId || !clientSecret) {
        return fail('Set both OPENSKY_CLIENT_ID and OPENSKY_CLIENT_SECRET before verification');
      }
      const body = new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: clientId,
        client_secret: clientSecret,
      });
      const response = await fetchWithTimeout(
        'https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': CHROME_UA },
          body,
        }
      );
      const text = await response.text();
      if (isCloudflareChallenge403(response, text)) return ok('OpenSky credentials stored (Cloudflare blocked verification)');
      if (isAuthFailure(response.status, text)) return fail('OpenSky rejected these credentials');
      if (!response.ok) return fail(`OpenSky auth probe failed (${response.status})`);
      let payload = null;
      try { payload = JSON.parse(text); } catch { /* ignore */ }
      if (!payload?.access_token) return fail('OpenSky auth response did not include an access token');
      return ok('OpenSky credentials verified');
    }

    case 'AISSTREAM_API_KEY':
      return ok('AISSTREAM key stored (live verification not available in sidecar)');

    case 'WTO_API_KEY':
      return ok('WTO API key stored (live verification not available in sidecar)');

    case 'AVIATIONSTACK_API': {
      const response = await fetchWithTimeout(
        `https://api.aviationstack.com/v1/flights?access_key=${encodeURIComponent(value)}&limit=1`,
        { headers: { Accept: 'application/json', 'User-Agent': CHROME_UA } }
      );
      const text = await response.text();
      if (isCloudflareChallenge403(response, text)) return ok('AviationStack key stored (Cloudflare blocked verification)');
      let payload = null;
      try { payload = JSON.parse(text); } catch { /* ignore */ }
      if (payload?.error?.code === 101 || payload?.error?.code === 105) return fail('AviationStack rejected this key');
      if (!response.ok && response.status !== 200) return fail(`AviationStack probe failed (${response.status})`);
      return ok('AviationStack key verified');
    }

    case 'ICAO_API_KEY':
      return ok('ICAO API key stored (verification requires NOTAM endpoint access)');

    default:
      return ok('Key stored');
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'provider probe failed';
    if (isTransientVerificationError(error)) {
      return { valid: true, message: `Saved (could not verify: ${message})` };
    }
    return fail(`Verification request failed: ${message}`);
  }
}

async function dispatch(requestUrl, req, routes, context) {
  // Only the relay decision and /api/selfhost-key may read the desktop-key
  // cookie; local handlers and every other cloud call must never see it.
  const selfHostKey = takeSelfHostKeyCookie(req);

  // Docker's public proxy supplies transport auth, not native administration authority.
  if (context.mode === 'docker' && requestUrl.pathname.startsWith('/api/local-')) {
    return json({ error: 'Native administration is unavailable in Docker mode' }, 403);
  }

  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: makeCorsHeaders(req) });
  }

  // Liveness probe — exempt from auth so container/orchestrator healthchecks
  // can hit it without the per-session LOCAL_API_TOKEN. Deliberately minimal
  // and dependency-free: a 200 here proves the sidecar process is up and
  // routing (and, when reached via nginx /api/, that the whole request path
  // works end-to-end). Does not touch cloud, Redis, or any data source.
  if (requestUrl.pathname === '/api/sidecar-health') {
    return json({ status: 'ok', mode: context.mode, port: context.port });
  }

  // Health check — exempt from auth to support external monitoring tools
  if (requestUrl.pathname === '/api/service-status') {
    return handleLocalServiceStatus(context);
  }

  // YouTube embed bridge — exempt from auth because iframe src cannot carry
  // Authorization headers.  Serves a minimal HTML page that loads the YouTube
  // IFrame Player API from a localhost origin (which YouTube accepts, unlike
  // tauri://localhost).  No sensitive data is exposed.
  if (requestUrl.pathname === '/api/youtube-embed') {
    // Exactly one of videoId (that video) or channel (whatever the channel has live right now).
    const videoId = requestUrl.searchParams.get('videoId');
    const channel = requestUrl.searchParams.get('channel');
    if ((videoId === null) === (channel === null)) {
      return new Response('Pass exactly one of videoId or channel', { status: 400, headers: { 'content-type': 'text/plain' } });
    }
    if (videoId !== null && !/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
      return new Response('Invalid videoId', { status: 400, headers: { 'content-type': 'text/plain' } });
    }
    if (channel !== null && !/^UC[A-Za-z0-9_-]{22}$/.test(channel)) {
      return new Response('Invalid channel', { status: 400, headers: { 'content-type': 'text/plain' } });
    }
    const autoplay = requestUrl.searchParams.get('autoplay') === '0' ? '0' : '1';
    const mute = requestUrl.searchParams.get('mute') === '0' ? '0' : '1';
    // The caller's presentation decides the chrome; a tile that draws its own asks for none.
    const controls = requestUrl.searchParams.get('controls') === '0' ? '0' : '1';
    const vq = ['small','medium','large','hd720','hd1080'].includes(requestUrl.searchParams.get('vq') || '') ? requestUrl.searchParams.get('vq') : '';
    const origin = `http://localhost:${context.port}`;
    // parentOrigin is the actual parent window origin (tauri://localhost, asset://localhost, etc.)
    // passed by the frontend so bridge messages reach it. Only accept known desktop origins;
    // an absent or unrecognized origin gets a local no-op bridge.
    const rawParentOrigin = requestUrl.searchParams.get('parentOrigin') || '';
    const isAllowedParentOrigin = /^(tauri|asset):\/\/localhost$/.test(rawParentOrigin)
      || /^https?:\/\/localhost(:\d{1,5})?$/.test(rawParentOrigin)
      || /^https?:\/\/(?:[\w-]+\.)?tauri\.localhost(:\d{1,5})?$/.test(rawParentOrigin);
    // A channel embeds as videoId 'live_stream' with a channel player var.
    const safeVideoId = jsonForScript(videoId ?? 'live_stream');
    const channelPlayerVar = channel ? `channel:${jsonForScript(channel)},` : '';
    const safeOrigin = jsonForScript(origin);
    const safeParentOrigin = jsonForScript(isAllowedParentOrigin ? rawParentOrigin : null);
    const bridgePostMessageScript = isAllowedParentOrigin
      ? `function postToParent(message){window.parent.postMessage(message,${safeParentOrigin})}`
      : 'function postToParent(){}';
    const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="strict-origin-when-cross-origin"><style>html,body{margin:0;padding:0;width:100%;height:100%;background:#000;overflow:hidden}#player{width:100%;height:100%}#play-overlay{position:absolute;inset:0;z-index:10;display:flex;align-items:center;justify-content:center;pointer-events:none;background:rgba(0,0,0,0.15)}#play-overlay svg{width:72px;height:72px;opacity:0.9;filter:drop-shadow(0 2px 8px rgba(0,0,0,0.5))}#play-overlay.hidden{display:none}</style></head><body><div id="player"></div><div id="play-overlay" class="hidden"><svg viewBox="0 0 68 48"><path d="M66.52 7.74c-.78-2.93-2.49-5.41-5.42-6.19C55.79.13 34 0 34 0S12.21.13 6.9 1.55C3.97 2.33 2.27 4.81 1.48 7.74.06 13.05 0 24 0 24s.06 10.95 1.48 16.26c.78 2.93 2.49 5.41 5.42 6.19C12.21 47.87 34 48 34 48s21.79-.13 27.1-1.55c2.93-.78 4.64-3.26 5.42-6.19C67.94 34.95 68 24 68 24s-.06-10.95-1.48-16.26z" fill="red"/><path d="M45 24L27 14v20" fill="#fff"/></svg></div><script>${bridgePostMessageScript}function tryStorageAccess(){if(document.requestStorageAccess){document.requestStorageAccess().catch(function(){})}}tryStorageAccess();var tag=document.createElement('script');tag.src='https://www.youtube.com/iframe_api';document.head.appendChild(tag);var player,overlay=document.getElementById('play-overlay'),started=false,muteSyncId,retryTimers=[];var obs=new MutationObserver(function(muts){for(var i=0;i<muts.length;i++){var nodes=muts[i].addedNodes;for(var j=0;j<nodes.length;j++){if(nodes[j].tagName==='IFRAME'){var a=nodes[j].getAttribute('allow')||'';if(a.indexOf('autoplay')===-1){nodes[j].setAttribute('allow','autoplay; encrypted-media; picture-in-picture; storage-access'+(a?'; '+a:''));console.log('[yt-embed] patched iframe allow=autoplay+storage-access')}obs.disconnect();return}}}});obs.observe(document.getElementById('player'),{childList:true,subtree:true});function hideOverlay(){overlay.classList.add('hidden')}function readMuted(){if(!player)return null;if(typeof player.isMuted==='function')return player.isMuted();if(typeof player.getVolume==='function')return player.getVolume()===0;return null}function stopMuteSync(){if(muteSyncId){clearInterval(muteSyncId);muteSyncId=null}}function startMuteSync(){if(muteSyncId)return;var last=readMuted();if(last!==null)postToParent({type:'yt-mute-state',muted:last});muteSyncId=setInterval(function(){var m=readMuted();if(m!==null&&m!==last){last=m;postToParent({type:'yt-mute-state',muted:m})}},500)}function tryAutoplay(){if(!player||!player.playVideo)return;try{player.mute();player.playVideo();console.log('[yt-embed] tryAutoplay: mute+play')}catch(e){}}function postVideoData(){var d={},duration=null,state=null;try{d=player.getVideoData()||{}}catch(e){}try{duration=player.getDuration()}catch(e){}try{state=player.getPlayerState()}catch(e){}postToParent({type:'yt-video-data',videoId:d.video_id||'',isLive:typeof d.isLive==='boolean'?d.isLive:null,title:d.title||'',author:d.author||'',duration:typeof duration==='number'?duration:null,state:typeof state==='number'?state:null})}function onYouTubeIframeAPIReady(){player=new YT.Player('player',{videoId:${safeVideoId},host:'https://www.youtube.com',playerVars:{${channelPlayerVar}autoplay:${autoplay},mute:${mute},playsinline:1,rel:0,controls:${controls},modestbranding:1,enablejsapi:1,origin:${safeOrigin},widget_referrer:${safeOrigin}},events:{onReady:function(){console.log('[yt-embed] onReady');postToParent({type:'yt-ready'});${vq ? `if(player.setPlaybackQuality)player.setPlaybackQuality(${jsonForScript(vq)});` : ''}if(${autoplay}===1){tryAutoplay();retryTimers.push(setTimeout(function(){if(!started)tryAutoplay()},500));retryTimers.push(setTimeout(function(){if(!started)tryAutoplay()},1500));retryTimers.push(setTimeout(function(){if(!started){console.log('[yt-embed] autoplay failed after retries');postToParent({type:'yt-autoplay-failed'})}},2500))}startMuteSync()},onError:function(e){console.log('[yt-embed] error code='+e.data);stopMuteSync();postToParent({type:'yt-error',code:e.data})},onStateChange:function(e){postToParent({type:'yt-state',state:e.data});if(e.data===1||e.data===3){hideOverlay();started=true;retryTimers.forEach(clearTimeout);retryTimers=[]}}}})}setTimeout(function(){if(!started)overlay.classList.remove('hidden')},4000);window.addEventListener('message',function(e){if(!${isAllowedParentOrigin}||e.origin!==${safeParentOrigin}||e.source!==window.parent)return;if(!player||!player.getPlayerState)return;var m=e.data;if(!m||!m.type)return;switch(m.type){case'play':player.playVideo();break;case'pause':player.pauseVideo();break;case'mute':player.mute();break;case'unmute':player.unMute();break;case'loadVideo':if(m.videoId)player.loadVideoById(m.videoId);break;case'setQuality':if(m.quality&&player.setPlaybackQuality)player.setPlaybackQuality(m.quality);break;case'probe':postVideoData();break}});window.addEventListener('beforeunload',function(){stopMuteSync();obs.disconnect();retryTimers.forEach(clearTimeout)})<\/script></body></html>`;
    return new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'permissions-policy': 'autoplay=*, encrypted-media=*, storage-access=(self "https://www.youtube.com")', ...makeCorsHeaders(req) } });
  }

  // ── Global auth gate ────────────────────────────────────────────────────
  // Every endpoint below requires a valid LOCAL_API_TOKEN.  This prevents
  // other local processes, malicious browser scripts, and rogue extensions
  // from accessing the sidecar API without the per-session token.
  //
  // Default-deny: if LOCAL_API_TOKEN is unset/empty we reject every request.
  // Treating "unset" as "auth disabled" turns any standalone sidecar run
  // (e.g. Docker mode) into an open local-HTTP proxy reachable by other
  // local users, browser tabs on allowed origins, etc. The Tauri Rust
  // shell always sets LOCAL_API_TOKEN at launch; production callers must
  // do the same.
  const expectedToken = process.env.LOCAL_API_TOKEN;
  if (!expectedToken) {
    context.logger.warn(
      `[local-api] LOCAL_API_TOKEN not set — refusing request to ${requestUrl.pathname}. ` +
      `Set LOCAL_API_TOKEN before starting the sidecar.`,
    );
    return json({ error: 'Service misconfigured: LOCAL_API_TOKEN not set' }, 503);
  }
  const authHeader = req.headers.authorization || '';
  const transportToken = req.headers[LOCAL_API_TRANSPORT_HEADER] || '';
  const hasTransportAuth = tokenMatches(transportToken, expectedToken);
  const hasLegacyAuth = tokenMatches(authHeader, `Bearer ${expectedToken}`);
  if (!hasTransportAuth && !hasLegacyAuth) {
    context.logger.warn(`[local-api] unauthorized request to ${requestUrl.pathname}`);
    return json({ error: 'Unauthorized' }, 401);
  }

  if (requestUrl.pathname === '/api/selfhost-key') {
    if (context.mode !== 'docker') return json({ error: 'Not found' }, 404);
    return handleSelfHostKey(req, context, selfHostKey);
  }

  // Self-host relay (KTD6): ahead of local handlers, which cannot validate a
  // desktop key without Convex. A separate decision from cloudFallback, which
  // stays off in docker mode.
  if (
    context.selfHostRelay
    && selfHostKey !== null
    && isSelfHostRelayPath(requestUrl.pathname)
    && selfHostRelayFetchSiteAllowed(req)
    && shouldRelayForSelfHostKey(selfHostKey, context)
  ) {
    return relayToCloudWithSelfHostKey(requestUrl, req, context, selfHostKey);
  }

  if (requestUrl.pathname === '/api/local-status') {
    return json({
      success: true,
      mode: context.mode,
      port: context.port,
      apiDir: context.apiDir,
      remoteBase: context.remoteBase,
      cloudFallback: context.cloudFallback,
      routes: routes.length,
    });
  }
  if (requestUrl.pathname === '/api/llm-health') {
    const PROBE_TIMEOUT = 2000;
    async function probeOrigin(url, options = {}) {
      try {
        await fetchWithTimeout(url, { method: 'GET', allowPrivateNetwork: options.allowPrivateNetwork === true }, PROBE_TIMEOUT);
        return true;
      } catch {
        return false;
      }
    }
    const providers = await Promise.all(
      getConfiguredLlmHealthProviders(process.env).map(async (provider) => ({
        name: provider.name,
        url: provider.url,
        available: await probeOrigin(provider.url, {
          allowPrivateNetwork: provider.allowPrivateNetwork,
        }),
      })),
    );

    const anyAvailable = providers.some(p => p.available);
    return json({ available: anyAvailable, providers, checkedAt: Date.now() });
  }

  if (requestUrl.pathname === '/api/local-traffic-log') {
    if (req.method === 'DELETE') {
      trafficLog.length = 0;
      return json({ cleared: true });
    }
    // Strip query strings from logged paths to avoid leaking feed URLs and
    // user research patterns to anyone who can read the traffic log.
    const sanitized = trafficLog.map(entry => ({
      ...entry,
      path: entry.path?.split('?')[0] ?? entry.path,
    }));
    return json({ entries: sanitized, verboseMode, maxEntries: TRAFFIC_LOG_MAX });
  }
  if (requestUrl.pathname === '/api/local-debug-toggle') {
    if (req.method === 'POST') {
      verboseMode = !verboseMode;
      saveVerboseState();
      context.logger.log(`[local-api] verbose logging ${verboseMode ? 'ON' : 'OFF'}`);
    }
    return json({ verboseMode });
  }
  // Registration — use the authenticated Convex HTTP bridge when CONVEX_URL is
  // available (self-hosted), otherwise proxy to cloud (desktop sidecar never
  // has CONVEX_URL).
  // Keeps the legacy /api/register-interest local path so older desktop builds
  // continue to work; cloud fallback rewrites to the new sebuf RPC path.
  if (requestUrl.pathname === '/api/register-interest' && req.method === 'POST') {
    const convexUrl = process.env.CONVEX_URL;
    if (!convexUrl) {
      const cloudUrl = new URL(requestUrl);
      cloudUrl.pathname = '/api/leads/v1/register-interest';
      const { prefix, timing } = startCloudRequestLog();
      try {
        const cloudResponse = await proxyRegisterInterestToCloud(cloudUrl, req, context);
        if (!cloudResponse.ok) {
          context.logger.warn(`${prefix} cloud returned ${cloudResponse.status} for ${cloudUrl.pathname} ${timing()}`);
        }
        return cloudResponse;
      } catch (error) {
        context.logger.error(`${prefix} register-interest cloud fallback failed ${timing()}`, error);
      }
      return json({ error: 'Registration service unavailable' }, 503);
    }
    try {
      const body = await new Promise((resolve, reject) => {
        if (Number(req.headers['content-length']) > MAX_REGISTRATION_BODY_BYTES) {
          req.resume();
          resolve(null);
          return;
        }
        const chunks = [];
        let bytes = 0;
        const onData = (chunk) => {
          bytes += chunk.length;
          if (bytes > MAX_REGISTRATION_BODY_BYTES) {
            chunks.length = 0;
            req.off('data', onData);
            req.resume();
            resolve(null);
            return;
          }
          chunks.push(chunk);
        };
        req.on('data', onData);
        req.on('end', () => resolve(Buffer.concat(chunks).toString()));
        req.on('error', reject);
      });
      if (body === null) {
        return json({ error: 'Request body too large' }, 413, { Connection: 'close' });
      }
      const parsed = JSON.parse(body);
      const email = parsed?.email;
      if (typeof email !== 'string' || email.length > MAX_REGISTRATION_EMAIL_LENGTH
        || !/^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/.test(email)) {
        return json({ error: 'Invalid email address' }, 400);
      }
      const sharedSecret = process.env.CONVEX_SERVER_SHARED_SECRET;
      if (!sharedSecret) {
        context.logger.warn('[local-api] self-hosted register-interest bridge is not configured');
        return json({ error: 'Registration service unavailable' }, 503);
      }
      const convexSiteUrl = (
        process.env.CONVEX_SITE_URL || convexUrl.replace(/\.convex\.cloud\/?$/, '.convex.site')
      ).replace(/\/$/, '');
      const args = {
        email,
        source: typeof parsed.source === 'string' ? parsed.source : 'desktop',
        appVersion: typeof parsed.appVersion === 'string' ? parsed.appVersion : 'unknown',
      };
      if (typeof parsed.referredBy === 'string') args.referredBy = parsed.referredBy;
      const response = await fetchWithTimeout(`${convexSiteUrl}/api/internal-register-interest`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'worldmonitor-sidecar/1.0',
          'x-convex-shared-secret': sharedSecret,
        },
        body: JSON.stringify(args),
      }, 15000);
      if (!response.ok) {
        context.logger.warn(`[local-api] self-hosted register-interest bridge returned ${response.status}`);
        return json({ error: 'Registration failed' }, 502);
      }
      const responseBody = await response.text();
      let result;
      try {
        result = JSON.parse(responseBody);
      } catch {
        return json({ error: 'Registration failed' }, 502);
      }
      if (!result || (result.status !== 'registered' && result.status !== 'already_registered')) {
        return json({ error: 'Registration failed' }, 502);
      }
      return json({ status: 'registered', referralCode: '', referralCount: 0, position: 0, emailSuppressed: false });
    } catch (e) {
      context.logger.error(`[register-interest] error: ${e.message}`);
      return json({ error: 'Registration service unreachable' }, 502);
    }
  }

  // YouTube video naming for channel management (oEmbed). The cloud edge handler owns the
  // rate limit and the retired channel-detection answer, so always proxy to cloud,
  // bypassing the cloudFallback flag.
  if (requestUrl.pathname === '/api/youtube/live') {
    const cloudResponse = await tryCloudFallback(requestUrl, req, context, 'youtube video names come from the cloud');
    if (cloudResponse) return cloudResponse;
    return json({ error: 'YouTube video lookup unavailable' }, 503);
  }

  // RSS proxy — fetch public feeds with SSRF protection
  if (requestUrl.pathname === '/api/rss-proxy') {
    const feedUrl = requestUrl.searchParams.get('url');
    if (!feedUrl) return rssProxyJson({ error: 'Missing url parameter' }, 400);

    // In Docker mode nginx adds the local token to every caller's request, so
    // the token does not identify the user: hold the route to the hosted
    // proxy's feed allowlist, default ports and a per-client rate limit.
    if (context.mode === 'docker') {
      const allowed = clientWithinLimit(req, context.rssProxyLimits, RSS_PROXY_CLIENT_LIMIT, RSS_PROXY_CLIENT_WINDOW_MS);
      if (!allowed.ok) {
        return json({ error: 'Too many requests' }, 429, {
          ...RSS_PROXY_SECURITY_HEADERS,
          'Retry-After': String(allowed.retryAfterSeconds),
        });
      }
      let target;
      try {
        target = new URL(feedUrl);
      } catch {
        return rssProxyJson({ error: 'Invalid URL' }, 400);
      }
      if (!isAllowedRssDomain(target.hostname) || target.port !== '') {
        return rssProxyJson({ error: 'Domain not allowed' }, 403);
      }
    }

    // SSRF protection: block private IPs, reserved ranges, and DNS rebinding
    const safety = await isSafeUrl(feedUrl);
    if (!safety.safe) {
      context.logger.warn(`[local-api] rss-proxy SSRF blocked: ${safety.reason} (url=${JSON.stringify(feedUrl)})`);
      return rssProxyJson({ error: safety.reason }, 403);
    }

    try {
      const parsed = new URL(feedUrl);
      // Pin to an address validated by isSafeUrl() so the actual TCP
      // connection goes to the same IP and family we checked, closing
      // the TOCTOU DNS-rebinding window for IPv4 and IPv6-only feeds.
      const pinned = pickPinnedAddress(safety.resolvedAddresses);
      if (!pinned) {
        context.logger.warn(`[local-api] rss-proxy SSRF blocked: no validated address (url=${JSON.stringify(feedUrl)})`);
        return rssProxyJson({ error: 'Could not resolve hostname' }, 403);
      }
      const client = context.mode === 'docker' ? clientLimitKey(req) : null;
      await acquireRssProxySlot(req, client);
      // nginx closes its upstream connection when the viewer goes away; stop the
      // feed fetch then instead of holding the slot until it times out.
      const clientGone = new AbortController();
      const onClientGone = () => clientGone.abort();
      req.socket?.once('close', onClientGone);
      let rssBody;
      let status;
      try {
        const response = await fetchWithTimeout(feedUrl, {
          headers: {
            'User-Agent': RSS_BROWSER_UA,
            'Accept': 'application/rss+xml, application/xml, text/xml, */*',
            'Accept-Language': 'en-US,en;q=0.9',
            ...rssHostExtraHeaders(parsed.hostname),
          },
          resolvedAddress: pinned.address,
          resolvedFamily: pinned.family,
          maxBodyBytes: RSS_PROXY_MAX_BODY_BYTES,
          signal: clientGone.signal,
        }, parsed.hostname === 'news.google.com' ? 20000 : 12000);
        status = response.status;
        rssBody = await response.text();
      } finally {
        req.socket?.off('close', onClientGone);
        releaseRssProxySlot(client);
      }
      return rssProxyResponse(rssBody || '', status);
    } catch (e) {
      if (e.code === 'EBODYTOOLARGE') {
        return rssProxyJson({ error: 'Feed too large', url: feedUrl }, 502);
      }
      if (e.code === 'ERSSQUEUEFULL') {
        return json({ error: 'Too many feed requests in progress' }, 503, {
          ...RSS_PROXY_SECURITY_HEADERS,
          'Retry-After': String(Math.ceil(RSS_PROXY_QUEUE_WAIT_MS / 1000)),
        });
      }
      if (e.code === 'ERSSQUEUETIMEOUT' || e.code === 'ERSSCLIENTGONE') {
        return rssProxyJson({ error: 'Feed timeout', url: feedUrl }, 504);
      }
      const isTimeout = e.name === 'AbortError' || e.message?.includes('timeout');
      return rssProxyJson({ error: isTimeout ? 'Feed timeout' : 'Failed to fetch feed', url: feedUrl }, isTimeout ? 504 : 502);
    }
  }

  if (requestUrl.pathname === '/api/local-env-update') {
    if (req.method === 'POST') {
      const body = await readBody(req);
      if (body) {
        try {
          const { key, value } = JSON.parse(body.toString());
          if (typeof key === 'string' && key.length > 0 && ALLOWED_ENV_KEYS.has(key)) {
            if (value == null || value === '') {
              delete process.env[key];
              context.logger.log(`[local-api] env unset: ${key}`);
            } else {
              process.env[key] = String(value);
              context.logger.log(`[local-api] env set: ${key}`);
            }
            moduleCache.clear();
            failedImports.clear();
            cloudPreferred.clear();
            return json({ ok: true, key });
          }
          return json({ error: 'key not in allowlist' }, 403);
        } catch { /* bad JSON */ }
      }
      return json({ error: 'expected { key, value }' }, 400);
    }
    return json({ error: 'POST required' }, 405);
  }

  if (requestUrl.pathname === '/api/local-env-update-batch') {
    if (req.method !== 'POST') return json({ error: 'POST required' }, 405);
    const body = await readBody(req);
    if (!body) return json({ error: 'expected { entries: [{key, value}, ...] }' }, 400);
    try {
      const { entries } = JSON.parse(body.toString());
      if (!Array.isArray(entries)) return json({ error: 'entries must be an array' }, 400);
      if (entries.length > 50) return json({ error: 'too many entries (max 50)' }, 400);
      const results = [];
      for (const { key, value } of entries) {
        if (typeof key !== 'string' || !key.length || !ALLOWED_ENV_KEYS.has(key)) {
          results.push({ key, ok: false, error: 'not in allowlist' });
          continue;
        }
        if (value == null || value === '') {
          delete process.env[key];
          context.logger.log(`[local-api] env unset: ${key}`);
        } else {
          process.env[key] = String(value);
          context.logger.log(`[local-api] env set: ${key}`);
        }
        results.push({ key, ok: true });
      }
      if (results.some(r => r.ok)) {
        moduleCache.clear();
        failedImports.clear();
        cloudPreferred.clear();
      }
      return json({ ok: true, results });
    } catch { /* bad JSON */ }
    return json({ error: 'invalid JSON' }, 400);
  }

  if (requestUrl.pathname === '/api/local-validate-secret') {
    if (req.method !== 'POST') {
      return json({ error: 'POST required' }, 405);
    }
    const body = await readBody(req);
    if (!body) return json({ error: 'expected { key, value }' }, 400);
    try {
      const { key, value, context } = JSON.parse(body.toString());
      if (typeof key !== 'string' || !ALLOWED_ENV_KEYS.has(key)) {
        return json({ error: 'key not in allowlist' }, 403);
      }
      const safeContext = (context && typeof context === 'object') ? context : {};
      const result = await validateSecretAgainstProvider(key, value, safeContext);
      return json(result, result.valid ? 200 : 422);
    } catch {
      return json({ error: 'expected { key, value }' }, 400);
    }
  }

  const cloudFailure = { attempted: false, timedOut: false };
  const localOnly = await isLocalOnlyRequest(req, requestUrl.pathname);
  const cloudPreferredAttempted = !localOnly && context.cloudFallback && isCloudPreferred(requestUrl.pathname);
  if (cloudPreferredAttempted) {
    cloudFailure.attempted = true;
    const cloudResponse = await tryCloudFallback(requestUrl, req, context, 'cloud-preferred', cloudFailure);
    if (cloudResponse) return cloudResponse;
  }
  const allowCloudFallback = !localOnly && context.cloudFallback && !cloudPreferredAttempted;

  const modulePath = pickModule(requestUrl.pathname, routes);
  if (!modulePath || !existsSync(modulePath)) {
    if (allowCloudFallback) {
      cloudFailure.attempted = true;
      const cloudResponse = await tryCloudFallback(requestUrl, req, context, 'handler missing', cloudFailure);
      if (cloudResponse) return cloudResponse;
    }
    if (cloudFailure.attempted) {
      const status = cloudFailure.timedOut ? 504 : 502;
      const error = cloudFailure.timedOut ? 'Cloud upstream timed out' : 'Cloud upstream unavailable';
      return json({ error, endpoint: requestUrl.pathname }, status, { 'Cache-Control': 'no-store' });
    }
    logOnce(context.logger, requestUrl.pathname, 'no local handler');
    return json({ error: 'No local handler for this endpoint', endpoint: requestUrl.pathname }, 404);
  }

  try {
    const mod = await importHandler(modulePath);
    if (typeof mod.default !== 'function') {
      logOnce(context.logger, requestUrl.pathname, 'invalid handler module');
      if (allowCloudFallback) {
        const cloudResponse = await tryCloudFallback(requestUrl, req, context, `invalid handler module`);
        if (cloudResponse) return cloudResponse;
      }
      return json({ error: 'Invalid handler module', endpoint: requestUrl.pathname }, 500);
    }

    const body = ['GET', 'HEAD'].includes(req.method) ? undefined : await readBody(req);
    const hdrs = toHeaders(req.headers, { stripOrigin: true });
    hdrs.set('Origin', `http://127.0.0.1:${context.port}`);
    // The OpenSky route is product-only. Its local handler requires the
    // desktop product key in addition to the native transport token that was
    // verified above. Inject it inside the sidecar so the renderer never sees
    // or handles the key.
    if (requestUrl.pathname === '/api/opensky') {
      const productKey = process.env.WORLDMONITOR_API_KEY;
      if (productKey) hdrs.set('X-WorldMonitor-Key', productKey);
    }
    // The transport credential authenticates the nginx/sidecar hop only. Do
    // not expose it to route handlers, where Authorization is caller identity
    // (OAuth bearer) and X-WorldMonitor-Key is the caller's API key.
    hdrs.delete(LOCAL_API_TRANSPORT_HEADER);
    hdrs.delete(CLOUD_USER_AUTHORIZATION_HEADER);
    if (hdrs.get('Authorization') === `Bearer ${expectedToken}`) {
      hdrs.delete('Authorization');
    }
    const request = new Request(requestUrl.toString(), {
      method: req.method,
      headers: hdrs,
      body,
    });

    const response = await mod.default(request);
    if (!(response instanceof Response)) {
      logOnce(context.logger, requestUrl.pathname, 'handler returned non-Response');
      if (allowCloudFallback) {
        const cloudResponse = await tryCloudFallback(requestUrl, req, context, 'handler returned non-Response');
        if (cloudResponse) return cloudResponse;
      }
      return json({ error: 'Handler returned invalid response', endpoint: requestUrl.pathname }, 500);
    }

    if (!response.ok && allowCloudFallback) {
      const cloudResponse = await tryCloudFallback(requestUrl, req, context, `local status ${response.status}`);
      if (cloudResponse) { cloudPreferred.add(requestUrl.pathname); return cloudResponse; }
    }

    return response;
  } catch (error) {
    const reason = error.code === 'ERR_MODULE_NOT_FOUND' ? 'missing dependency' : error.message;
    logOnce(context.logger, requestUrl.pathname, reason);
    if (allowCloudFallback) {
      const cloudResponse = await tryCloudFallback(requestUrl, req, context, error);
      if (cloudResponse) { cloudPreferred.add(requestUrl.pathname); return cloudResponse; }
    }
    return json({ error: 'Local handler error', reason, endpoint: requestUrl.pathname }, 502);
  }
}

// Test seam: lets tests shrink ipv4Fetch's idle timeouts so a silent-stall
// test doesn't have to wait out the real production values.
// Production code never calls this.
export const __testing__ = {
  readStdinBootstrap,
  applyStdinBootstrap,
  isCloudPreferred,
  canCompress,
  jsonForScript,
  isYahooFinanceHost,
  fetchWithTimeout,
  setUpstreamIdleTimeoutMs(ms) {
    _upstreamIdleTimeoutMs = ms;
  },
  setOllamaIdleTimeoutMs(ms) {
    _ollamaIdleTimeoutMs = ms;
  },
  parseDesktopKeyVerdict,
  setSelfHostVerdictTtlMs(ms) {
    selfHostVerdictTtlMs = ms;
  },
  clientWithinLimit,
  setRssProxyQueueWaitMs(ms) {
    _rssProxyQueueWaitMs = ms;
  },
  setSelfHostRelayTimeoutMs(ms) {
    selfHostRelayTimeoutMs = ms;
  },
  setCloudFallbackTimeoutOverrideMs(ms) {
    _cloudFallbackTimeoutOverrideMs = ms;
  },
  getCloudPreferredTimeoutMs(pathname) {
    return cloudPreferredTimeoutMs.get(pathname) ?? null;
  },
  resetSelfHostTimings() {
    selfHostVerdictTtlMs = DEFAULT_SELFHOST_VERDICT_TTL_MS;
    selfHostRelayTimeoutMs = DEFAULT_SELFHOST_RELAY_TIMEOUT_MS;
    _cloudFallbackTimeoutOverrideMs = null;
  },
};

// Relayed responses pass through as they arrive: status, headers (minus
// hop-by-hop and the cloud's cookies) and body bytes, unbuffered and
// uncompressed by the sidecar.
async function writeStreamedResponse(req, res, response, onHeaders) {
  const headers = {};
  for (const [name, value] of response.headers.entries()) {
    if (!RELAY_DROPPED_RESPONSE_HEADERS.includes(name)) headers[name] = value;
  }
  headers['access-control-allow-origin'] = getSidecarCorsOrigin(req);
  headers.vary = appendVary(headers.vary, 'Origin');
  res.writeHead(response.status, headers);
  onHeaders();
  if (!response.body) {
    res.end();
    return;
  }
  res.flushHeaders();
  try {
    await pipeline(Readable.fromWeb(response.body), res);
  } catch {
    // The client left or the upstream broke mid-stream; headers are sent, so
    // all that is left is to drop the connection.
    res.destroy();
  }
}

export async function createLocalApiServer(options = {}) {
  const context = resolveConfig(options);
  loadVerboseState(context.dataDir);
  const routes = await buildRouteTable(context.apiDir);
  let unregisterSelfFetchOrigins = null;

  const handleRequest = async (req, res) => {
    let requestUrl;
    try {
      requestUrl = new URL(req.url || '/', `http://127.0.0.1:${context.port}`);
    } catch {
      // A raw request-target such as `//` is not a valid relative URL and
      // makes the WHATWG parser throw ERR_INVALID_URL.
      res.writeHead(400, { 'content-type': 'application/json', ...makeCorsHeaders(req) });
      res.end(JSON.stringify({ error: 'Bad request' }));
      return;
    }

    if (!requestUrl.pathname.startsWith('/api/')) {
      res.writeHead(404, { 'content-type': 'application/json', ...makeCorsHeaders(req) });
      res.end(JSON.stringify({ error: 'Not found' }));
      return;
    }

    const start = Date.now();
    const skipRecord = req.method === 'OPTIONS'
      || requestUrl.pathname === '/api/local-traffic-log'
      || requestUrl.pathname === '/api/local-debug-toggle'
      || requestUrl.pathname === '/api/local-env-update'
      || requestUrl.pathname === '/api/local-env-update-batch'
      || requestUrl.pathname === '/api/local-validate-secret';

    try {
      const response = await dispatch(requestUrl, req, routes, context);
      if (streamedResponses.has(response)) {
        await writeStreamedResponse(req, res, response, () => {
          if (skipRecord) return;
          recordTraffic({
            timestamp: new Date().toISOString(),
            method: req.method,
            path: requestUrl.pathname + (requestUrl.search || ''),
            status: response.status,
            durationMs: Date.now() - start,
          });
        });
        return;
      }
      const durationMs = Date.now() - start;
      let body = Buffer.from(await response.arrayBuffer());
      const headers = Object.fromEntries(response.headers.entries());
      const corsOrigin = getSidecarCorsOrigin(req);
      headers['access-control-allow-origin'] = corsOrigin;
      headers['vary'] = appendVary(headers['vary'], 'Origin');

      if (!skipRecord) {
        recordTraffic({
          timestamp: new Date().toISOString(),
          method: req.method,
          path: requestUrl.pathname + (requestUrl.search || ''),
          status: response.status,
          durationMs,
        });
      }

      const acceptEncoding = req.headers['accept-encoding'] || '';
      body = await maybeCompressResponseBody(body, headers, acceptEncoding);

      if (headers['content-encoding']) {
        delete headers['content-length'];
      }

      res.writeHead(response.status, headers);
      res.end(body);
    } catch (error) {
      const durationMs = Date.now() - start;
      context.logger.error('[local-api] fatal', error);

      if (!skipRecord) {
        recordTraffic({
          timestamp: new Date().toISOString(),
          method: req.method,
          path: requestUrl.pathname + (requestUrl.search || ''),
          status: 500,
          durationMs,
          error: error.message,
        });
      }

      res.writeHead(500, { 'content-type': 'application/json', ...makeCorsHeaders(req) });
      res.end(JSON.stringify({ error: 'Internal server error' }));
    }
  };

  // Any throw that escapes handleRequest would be an unhandled rejection,
  // which terminates the sidecar until the app restarts.
  const server = createServer((req, res) => {
    handleRequest(req, res).catch((error) => {
      context.logger.error('[local-api] unhandled request error', error);
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.writeHead(500, { 'content-type': 'application/json', ...makeCorsHeaders(req) });
      res.end(JSON.stringify({ error: 'Internal server error' }));
    });
  });

  return {
    context,
    routes,
    server,
    async start() {
      const tryListen = (port) => new Promise((resolve, reject) => {
        const onListening = () => { server.off('error', onError); resolve(); };
        const onError = (error) => { server.off('listening', onListening); reject(error); };
        server.once('listening', onListening);
        server.once('error', onError);
        server.listen(port, '127.0.0.1');
      });

      try {
        await tryListen(context.port);
      } catch (err) {
        if (err?.code === 'EADDRINUSE') {
          context.logger.log(`[local-api] port ${context.port} busy, falling back to OS-assigned port`);
          await tryListen(0);
        } else {
          throw err;
        }
      }

      const address = server.address();
      const boundPort = typeof address === 'object' && address?.port ? address.port : context.port;
      context.port = boundPort;
      const extraAllowedPrivateOrigins = [];
      const extraSlotExemptOrigins = [];
      if (context.mode === 'docker') {
        const addConfiguredPrivateOrigin = (
          envKey,
          blockedService,
          toFetchUrl = (url) => url,
          { exemptFromUpstreamSlots = false } = {},
        ) => {
          const rawUrl = process.env[envKey];
          if (!rawUrl) return;
          try {
            const origin = new URL(toFetchUrl(rawUrl)).origin;
            extraAllowedPrivateOrigins.push(origin);
            if (exemptFromUpstreamSlots) extraSlotExemptOrigins.push(origin);
          } catch (err) {
            context.logger.warn(
              `[local-api] ${envKey} is not a valid URL; not added to the private-fetch allowlist (${blockedService}): ${err.message}`,
            );
          }
        };

        // Docker self-host ONLY: the Redis REST proxy (UPSTASH_REDIS_REST_URL)
        // points at an internal private host (e.g. http://redis-rest:80 on a
        // docker network). Without trusting it the SSRF guard blocks every Redis
        // call and all /api/* return 503 REDIS_DOWN. Also exempt it from the
        // 6-slot external upstream semaphore so slow RSS/API fan-outs cannot
        // starve local Redis rate-limit and cache calls (#12452). On desktop,
        // UPSTASH_REDIS_REST_URL is a public Upstash https origin that already
        // passes the SSRF check, so this path is docker-only.
        addConfiguredPrivateOrigin(
          'UPSTASH_REDIS_REST_URL',
          'Redis calls will be SSRF-blocked',
          (url) => url,
          { exemptFromUpstreamSlots: true },
        );

        // docker-compose.yml points WS_RELAY_URL at the compose-internal relay
        // (http://ais-relay:3004). Without trusting it, every relay-backed route
        // (x-feed, telegram-feed, rss-proxy) is SSRF-blocked and answers 502
        // "Hostname resolves to a private/reserved IP address".
        // Relay handlers fetch ws(s):// values over http(s):// (getRelayBaseUrl
        // in api/_relay.js), so trust the origin they actually fetch.
        addConfiguredPrivateOrigin('WS_RELAY_URL', 'relay calls will be SSRF-blocked',
          (url) => url.replace(/^ws(s?):\/\//i, 'http$1://'));

        // SELF_HOSTING.md documents LLM_API_URL for compose-network or LAN
        // endpoints; OLLAMA_API_URL is the supported desktop runtime setting.
        // Without trusting their exact configured origins, the global SSRF
        // guard blocks every private LLM probe and silently skips the provider.
        for (const envKey of ['LLM_API_URL', 'OLLAMA_API_URL']) {
          addConfiguredPrivateOrigin(envKey, 'LLM calls will be SSRF-blocked');
        }
      }
      if (context.cloudFallback) {
        try { extraSlotExemptOrigins.push(new URL(context.remoteBase).origin); } catch {}
      }
      if (context.allowPrivateRemoteBase) {
        try { extraAllowedPrivateOrigins.push(new URL(context.remoteBase).origin); } catch {}
      }
      for (const origin of context.allowPrivateFetchOrigins) {
        try { extraAllowedPrivateOrigins.push(new URL(origin).origin); } catch {}
      }
      unregisterSelfFetchOrigins = registerSidecarAllowedPrivateFetchOrigins(
        boundPort,
        extraAllowedPrivateOrigins,
        extraSlotExemptOrigins,
      );

      // The desktop shell learns the bound port from this stdout line, a pipe
      // it owns, never from a file other processes could write. The HMAC over
      // the shell's per-launch nonce and the port, keyed by LOCAL_API_TOKEN,
      // stops a same-user process that writes into the pipe (Linux
      // /proc/<pid>/fd/1) from steering the token to its own listener.
      const portNonce = process.env.LOCAL_API_PORT_NONCE;
      if (portNonce && process.env.LOCAL_API_TOKEN) {
        const proof = createHmac('sha256', process.env.LOCAL_API_TOKEN)
          .update(`worldmonitor-sidecar-port:${portNonce}:${boundPort}`)
          .digest('hex');
        process.stdout.write(`\nWM_LOCAL_API_PORT=${boundPort} ${proof}\n`);
      }

      context.logger.log(`[local-api] listening on http://127.0.0.1:${boundPort} (apiDir=${context.apiDir}, routes=${routes.length}, cloudFallback=${context.cloudFallback})`);

      return { port: boundPort };
    },
    async close() {
      if (unregisterSelfFetchOrigins) {
        unregisterSelfFetchOrigins();
        unregisterSelfFetchOrigins = null;
      }
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

if (isMainModule()) {
  try {
    const app = await createLocalApiServer();
    await app.start();
  } catch (error) {
    console.error('[local-api] startup failed', error);
    process.exit(1);
  }
}
