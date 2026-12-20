'use strict';

const net = require('node:net');
const tls = require('node:tls');
const https = require('node:https');
const zlib = require('node:zlib');

const DECODO_GATE_HOST = 'gate.decodo.com';
// Decodo's curl endpoint differs from its CONNECT endpoint.
const DECODO_CURL_HOST = 'us.decodo.com';
// Country endpoints have their own sticky ranges; never wrap into another pool.
const DECODO_STICKY_PORT_RANGES = new Map([
  [DECODO_GATE_HOST, [10_001, 49_999]],
  ['cn.decodo.com', [30_001, 39_999]],
]);

function parseProxyConfig(raw) {
  if (!raw) return null;

  // Standard URL format: http://user:pass@host:port or https://user:pass@host:port
  try {
    const u = new URL(raw);
    if (u.hostname && (u.protocol === 'http:' || u.protocol === 'https:')) {
      const tls = u.protocol === 'https:';
      return {
        host: u.hostname,
        port: u.port ? parseInt(u.port, 10) : (tls ? 443 : 80),
        auth: u.username ? `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}` : null,
        tls,
      };
    }
  } catch { /* fall through */ }

  // Froxy/OREF format: user:pass@host:port
  if (raw.includes('@')) {
    const atIdx = raw.lastIndexOf('@');
    const auth = raw.slice(0, atIdx);
    const hostPort = raw.slice(atIdx + 1);
    const colonIdx = hostPort.lastIndexOf(':');
    if (colonIdx !== -1) {
      const host = hostPort.slice(0, colonIdx);
      const port = parseInt(hostPort.slice(colonIdx + 1), 10);
      if (host && port && auth) return { host, port, auth, tls: true };
    }
  }

  // Decodo/Smartproxy format: host:port:user:pass
  const parts = raw.split(':');
  if (parts.length >= 4) {
    const host = parts[0];
    const port = parseInt(parts[1], 10);
    const user = parts[2];
    const pass = parts.slice(3).join(':');
    if (host && port && user) return { host, port, auth: `${user}:${pass}`, tls: true };
  }

  return null;
}

/**
 * Parse a proxy configuration and, for supported Decodo sticky ports, advance
 * each retry to a distinct sticky session. Other providers and Decodo rotating
 * ports retain their configured route exactly.
 *
 * `attempt` is sanitized HERE rather than at each entry point. It used to be
 * clamped only inside resolveProxyStringForAttempt, which was fine while that
 * was the only caller passing a live retry index — but #7963 exposed this
 * function through httpsProxyFetchRaw's `proxyAttempt` option, and that helper
 * is injected as the fetcher into seeders that run their own 1-based retry
 * loops. An unsanitized index does not fail loudly: `+` concatenates before
 * `%` coerces, so attempt '2' on port 10005 computes `4 + '2'` === `'42'` and
 * silently exits on 10043, while a negative index resolves to 10000 — below
 * the sticky floor and not a sticky exit at all.
 */
function pinDecodoCountryAuth(auth, host, country) {
  if (!country) return auth;
  const code = String(country).trim().toLowerCase();
  if (!/^[a-z]{2}$/.test(code)) throw new Error(`invalid proxy country code: ${country}`);
  const normalizedHost = String(host || '').toLowerCase().replace(/\.$/u, '');
  if (!auth || !/(^|\.)decodo\.com$/.test(normalizedHost)) return auth;
  const colon = auth.indexOf(':');
  if (colon <= 0) return auth;
  const user = auth.slice(0, colon);
  const pass = auth.slice(colon + 1);
  if (/-country-/i.test(user)) return auth;
  const pinnedUser = `${user.startsWith('user-') ? user : `user-${user}`}-country-${code}`;
  return `${pinnedUser}:${pass}`;
}

function parseProxyConfigForAttempt(raw, attempt = 0, { country } = {}) {
  const config = parseProxyConfig(raw);
  if (!config) return null;
  const auth = pinDecodoCountryAuth(config.auth, config.host, country);
  const index = Number.isFinite(Number(attempt)) ? Math.max(0, Math.trunc(Number(attempt))) : 0;
  const port = Number(config.port);
  // Normalize for provider detection only: the host:port:user:pass form keeps
  // whatever casing the operator typed, while the URL form is lowercased by the
  // URL parser. config.host stays verbatim so the connection is unchanged.
  const host = String(config.host || '').toLowerCase().replace(/\.$/u, '');
  const range = DECODO_STICKY_PORT_RANGES.get(host);
  if (
    !range
    || !Number.isInteger(port)
    || port < range[0]
    || port > range[1]
  ) {
    return auth === config.auth ? config : { ...config, auth };
  }

  const [minPort, maxPort] = range;
  const stickyPortCount = maxPort - minPort + 1;
  return {
    ...config,
    auth,
    port: minPort + ((port - minPort + index) % stickyPortCount),
  };
}

/**
 * The curl -x URL for OREF. OREF answers only Israeli IPs, so a Decodo login
 * (normally the shared PROXY_URL) gets Decodo's Israel-targeted username,
 * `user-<name>-country-il`. That lets OREF reuse the one residential login
 * instead of keeping its own copy. A username that already names a country is
 * kept as configured. Other providers keep their legacy pass-through.
 *
 * The route is built by curlProxyString, like every other curl caller, so the
 * configured TLS transport and the Decodo curl host carry over. Credentials
 * are encoded once: URL and host:port:user:pass inputs are encoded here, and
 * the bare user:pass@host form, which is already URL-shaped, is kept as is.
 */
function resolveOrefProxyUrl(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  const legacy = value.includes('://') ? value : `http://${value}`;
  const cfg = parseProxyConfig(value);
  const host = String(cfg?.host || '').toLowerCase().replace(/\.$/u, '');
  if (!cfg?.auth || !/(^|\.)decodo\.com$/.test(host)) return legacy;
  const pinnedAuth = pinDecodoCountryAuth(cfg.auth, cfg.host, 'il');
  const colon = pinnedAuth.indexOf(':');
  let user = pinnedAuth.slice(0, colon);
  let pass = pinnedAuth.slice(colon + 1);
  // A URL's credentials were decoded by the parser and host:port:user:pass
  // carries raw text, so both are encoded here exactly once. Only the bare
  // user:pass@host:port form is already URL-shaped and passes verbatim.
  if (/^https?:\/\//i.test(value) || !value.includes('@')) {
    user = encodeURIComponent(user);
    pass = encodeURIComponent(pass);
  }
  return curlProxyString({ ...cfg, auth: `${user}:${pass}` });
}

/**
 * Resolve proxy from PROXY_URL only. Returns { host, port, auth } or null.
 * Use this for sources where OREF (IL-exit) proxy must NOT be used (e.g. USNI).
 */
function resolveProxyConfig() {
  return parseProxyConfig(process.env.PROXY_URL || '');
}

/**
 * Resolve proxy from PROXY_URL only.
 * OREF_PROXY_AUTH is IL-exit and expensive — reserved exclusively for OREF alerts.
 */
function resolveProxyConfigWithFallback() {
  return parseProxyConfig(process.env.PROXY_URL || '');
}

/**
 * Returns a proxy URL for curl -x, preserving the configured TLS transport.
 * Decodo: gate.decodo.com → us.decodo.com (curl endpoint differs from CONNECT endpoint).
 * Returns empty string if no proxy configured.
 */
function resolveProxyString(raw = process.env.PROXY_URL || '') {
  const cfg = parseProxyConfig(raw);
  if (!cfg) return '';
  // Exact provider match, not a `gate.` prefix rewrite. Two reasons:
  //   - parseProxyConfig's host:port:user:pass branch returns parts[0] verbatim,
  //     so an operator's casing reaches this compare unchanged; a case-sensitive
  //     match silently skipped the rewrite and left a curl caller pointed at the
  //     CONNECT endpoint.
  //   - a prefix match rewrites ANY `gate.*` host, so an unrelated proxy would be
  //     redirected to a Decodo endpoint with its credentials attached. Matching
  //     the one host we actually mean keeps every other provider untouched.
  return curlProxyString(cfg);
}

/** Shared by resolveProxyString and resolveProxyStringForAttempt. */
function curlProxyString(cfg) {
  const normalizedHost = String(cfg.host || '').toLowerCase().replace(/\.$/u, '');
  const host = normalizedHost === DECODO_GATE_HOST ? DECODO_CURL_HOST : cfg.host;
  const base = cfg.auth ? `${cfg.auth}@${host}:${cfg.port}` : `${host}:${cfg.port}`;
  return `${cfg.tls ? 'https' : 'http'}://${base}`;
}

/**
 * resolveProxyString, but advancing Decodo sticky sessions so each attempt lands
 * on a DIFFERENT residential exit IP.
 *
 * Some upstreams answer HTTP 200 with a payload whose completeness depends on
 * the exit IP rather than on the request. Yahoo's quote fundamentals cache is
 * one: measured across 10 rotated Decodo exits, 7 omitted `trailingPE` entirely
 * for a stable subset of ETFs while 3 served it. Retrying a pinned exit re-reads
 * the same partial cache forever, so recovery requires moving exits, not
 * re-requesting.
 *
 * `attempt` is deliberately the FIRST parameter: resolveProxyString takes the
 * raw config first, and a mistaken resolveProxyStringForAttempt(proxyString)
 * must not silently parse the config as an attempt index and return a route
 * built from `undefined`.
 *
 * Non-sticky Decodo ports and every other provider are returned unrotated —
 * advancing their port would point at a closed door.
 */
function resolveProxyStringForAttempt(attempt = 0, raw = process.env.PROXY_URL || '') {
  // No local clamp: parseProxyConfigForAttempt sanitizes `attempt` itself now,
  // with the identical expression. A second copy bought nothing and left two
  // places to drift apart.
  const cfg = parseProxyConfigForAttempt(raw, attempt);
  if (!cfg) return '';
  return curlProxyString(cfg);
}

/**
 * Returns proxy as "user:pass@host:port" string for use with HTTP CONNECT tunneling.
 * Does NOT replace gate.decodo.com → us.decodo.com; CONNECT endpoint is gate.decodo.com.
 * When PROXY_URL uses https:// (TLS proxy), returns "https://user:pass@host:port" so
 * httpsProxyFetchJson uses tls.connect to the proxy instead of plain net.connect.
 * Returns empty string if no proxy configured.
 */
function resolveProxyStringConnect() {
  const cfg = resolveProxyConfigWithFallback();
  if (!cfg) return '';
  const base = cfg.auth ? `${cfg.auth}@${cfg.host}:${cfg.port}` : `${cfg.host}:${cfg.port}`;
  return cfg.tls ? `https://${base}` : base;
}

function recordProxyFailure(error, stage, httpStatus = null, proxyConnectStatus = null) {
  try {
    Object.defineProperty(error, 'proxyFailure', {
      value: { stage, httpStatus, proxyConnectStatus }, configurable: true,
    });
  } catch { /* Frozen errors and primitive abort reasons keep their original identity. */ }
  return error;
}

function proxyConnectTunnel(targetHostname, proxyConfig, { timeoutMs = 20_000, targetPort = 443, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      return reject(signal.reason || new Error('aborted'));
    }

    let proxySock;
    let settled = false;
    let onAbort = null;
    let stage = 'proxy_connection';
    let proxyConnectStatus = null;
    const cleanup = () => {
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    };
    const resolveOnce = (val) => { if (settled) return; settled = true; cleanup(); resolve(val); };
    const rejectOnce = (err) => { if (settled) return; settled = true; cleanup(); reject(recordProxyFailure(err, stage, null, proxyConnectStatus)); };

    const timer = setTimeout(() => {
      if (proxySock) proxySock.destroy();
      rejectOnce(new Error('CONNECT tunnel timeout'));
    }, timeoutMs);

    if (signal) {
      onAbort = () => {
        if (proxySock) proxySock.destroy();
        rejectOnce(signal.reason || new Error('aborted'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const onError = (e) => rejectOnce(e);

    const connectCb = () => {
      stage = 'proxy_connect';
      const authHeader = proxyConfig.auth
        ? `\r\nProxy-Authorization: Basic ${Buffer.from(proxyConfig.auth).toString('base64')}`
        : '';
      proxySock.write(
        `CONNECT ${targetHostname}:${targetPort} HTTP/1.1\r\nHost: ${targetHostname}:${targetPort}${authHeader}\r\n\r\n`
      );

      let buf = '';
      const onData = (chunk) => {
        buf += chunk.toString('ascii');
        if (!buf.includes('\r\n\r\n')) return;
        proxySock.removeListener('data', onData);
        const statusLine = buf.split('\r\n')[0];
        const status = Number(/^HTTP\/1\.[01] (\d{3})(?:\s|$)/.exec(statusLine)?.[1]);
        proxyConnectStatus = status >= 100 && status <= 599 ? status : null;
        if (!statusLine.startsWith('HTTP/1.1 200') && !statusLine.startsWith('HTTP/1.0 200')) {
          proxySock.destroy();
          return rejectOnce(
            Object.assign(new Error(`Proxy CONNECT: ${statusLine}`), {
              status: parseInt(statusLine.split(' ')[1], 10) || 0,
              // Marks a gateway-layer rejection (auth, quota, policy) as opposed
              // to a status the target origin returned through the tunnel. The
              // two are indistinguishable once both collapse to HTTP_<status>,
              // and only the origin case can be helped by a different exit.
              proxyConnect: true,
            })
          );
        }
        proxySock.pause();
        stage = 'target_tls';

        const tlsSocket = tls.connect(
          { socket: proxySock, servername: targetHostname, ALPNProtocols: ['http/1.1'] },
          () => {
            proxySock.resume();
            resolveOnce({
              socket: tlsSocket,
              destroy: () => { tlsSocket.destroy(); proxySock.destroy(); },
            });
          }
        );
        tlsSocket.on('error', onError);
      };
      proxySock.on('data', onData);
    };

    if (proxyConfig.tls) {
      proxySock = tls.connect(
        { host: proxyConfig.host, port: proxyConfig.port, servername: proxyConfig.host, ALPNProtocols: ['http/1.1'] },
        connectCb
      );
    } else {
      proxySock = net.connect({ host: proxyConfig.host, port: proxyConfig.port }, connectCb);
    }
    proxySock.on('error', onError);
  });
}

function readBoundedResponseStream(stream, maxResponseBytes = Infinity, truncateAtLimit = false) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let responseBytes = 0;
    stream.on('data', (chunk) => {
      if (truncateAtLimit && responseBytes + chunk.byteLength >= maxResponseBytes) {
        chunks.push(chunk.subarray(0, maxResponseBytes - responseBytes));
        stream.destroy();
        resolve(Buffer.concat(chunks));
        return;
      }
      responseBytes += chunk.byteLength;
      if (responseBytes > maxResponseBytes) {
        stream.destroy();
        reject(Object.assign(new Error('proxy response too large'), {
          code: 'RESPONSE_TOO_LARGE',
        }));
        return;
      }
      chunks.push(chunk);
    });
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

function proxyFetch(url, proxyConfig, {
  accept = '*/*',
  headers = {},
  method = 'GET',
  body = null,
  maxResponseBytes = Infinity,
  truncateAtLimit = false,
  timeoutMs = 20_000,
  signal,
  connectTunnel = proxyConnectTunnel,
  requestFn = https.request,
} = {}) {
  const targetUrl = new URL(url);

  if (signal && signal.aborted) {
    return Promise.reject(signal.reason || new Error('aborted'));
  }

  return connectTunnel(targetUrl.hostname, proxyConfig, { timeoutMs, signal }).then(({ socket: tlsSocket, destroy }) => {
    return new Promise((resolve, reject) => {
      let settled = false;
      let onAbort = null;
      let stage = 'response_headers';
      let httpStatus = null;
      const cleanup = () => {
        clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      };
      // Both terminal paths destroy the TLS tunnel (mirrors the original
      // behavior where success + failure both released the socket).
      const resolveOnce = (v) => { if (settled) return; settled = true; cleanup(); destroy(); resolve(v); };
      const rejectOnce = (e) => { if (settled) return; settled = true; cleanup(); destroy(); reject(recordProxyFailure(e, stage, httpStatus)); };

      const timer = setTimeout(() => rejectOnce(new Error('proxy fetch timeout')), timeoutMs);

      if (signal) {
        onAbort = () => rejectOnce(signal.reason || new Error('aborted'));
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const reqHeaders = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        Accept: accept,
        'Accept-Encoding': 'gzip, deflate',
        ...headers,
      };
      if (body != null && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
        reqHeaders['Content-Length'] = Buffer.byteLength(body);
      }

      const req = requestFn({
        hostname: targetUrl.hostname,
        // The tunnel is to :443. With only `createConnection` there is no agent,
        // so Node would default to port 80 and send `Host: <host>:80` over TLS,
        // which ENTSO-E rejects as an inconsistent request URL (HTTP 400).
        defaultPort: 443,
        path: targetUrl.pathname + targetUrl.search,
        method,
        headers: reqHeaders,
        createConnection: () => tlsSocket,
      }, (resp) => {
        stage = 'response_body';
        httpStatus = Number.isInteger(resp.statusCode) && resp.statusCode >= 100 && resp.statusCode <= 599
          ? resp.statusCode : null;
        let stream = resp;
        const enc = (resp.headers['content-encoding'] || '').trim().toLowerCase();
        if (enc === 'gzip') stream = resp.pipe(zlib.createGunzip());
        else if (enc === 'deflate') stream = resp.pipe(zlib.createInflate());

        readBoundedResponseStream(stream, maxResponseBytes, truncateAtLimit).then(
          (buffer) => resolveOnce({
            ok: resp.statusCode >= 200 && resp.statusCode < 300,
            status: resp.statusCode,
            location: resp.headers.location || '',
            buffer,
            contentType: resp.headers['content-type'] || '',
            // Additive: callers that only read ok/status/location/buffer/contentType
            // are unaffected. Rate-limit headers (Retry-After and vendor variants)
            // are lost forever otherwise, so a 429 that arrives through the tunnel
            // cannot say how long the lockout lasts (#6241).
            headers: resp.headers,
          }),
          rejectOnce,
        );
      });
      req.on('error', rejectOnce);
      if (body != null) req.write(body);
      req.end();
    });
  });
}

module.exports = {
  parseProxyConfig,
  parseProxyConfigForAttempt,
  resolveProxyConfig,
  resolveProxyConfigWithFallback,
  resolveOrefProxyUrl,
  resolveProxyString,
  resolveProxyStringForAttempt,
  resolveProxyStringConnect,
  proxyConnectTunnel,
  proxyFetch,
  _readBoundedResponseStream: readBoundedResponseStream,
};
