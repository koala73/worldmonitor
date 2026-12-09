// Password gate for a hosted desk (a venue computer opens a URL and logs in).
// Off on the stage laptop: with no DESK_PASSWORD the desk stays localhost-only.
// The session cookie is an HMAC of its expiry, keyed by the password, so
// changing DESK_PASSWORD signs everyone out.

import { createHmac, timingSafeEqual } from 'node:crypto';

const COOKIE = 'desk_session';
const SESSION_MS = 12 * 60 * 60_000;

export const password = () => process.env.DESK_PASSWORD || '';
export const enabled = () => password().length > 0;

const sign = (expires) => createHmac('sha256', password()).update(`desk:${expires}`).digest('base64url');

function same(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

export function sessionCookie(now = Date.now(), secure = true) {
  const expires = now + SESSION_MS;
  return `${COOKIE}=${expires}.${sign(expires)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MS / 1000}${secure ? '; Secure' : ''}`;
}

export function authorized(req, now = Date.now()) {
  if (!enabled()) return true;
  const raw = (req.headers.cookie ?? '').split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`));
  if (!raw) return false;
  const [expires, mac] = raw.slice(COOKIE.length + 1).split('.');
  return Number(expires) > now && same(mac ?? '', sign(expires));
}

export const passwordMatches = (given) => enabled() && same(given ?? '', password());

// Failed logins, counted per client and across all clients. A wrong guess is
// recorded in the same tick as the password check, so parallel requests cannot
// all pass the limit before any failure counts. The per-client cap keeps one
// guesser from locking out the presenter. The global cap bounds guessers that
// rotate addresses; its short window means it clears itself within a minute.
// A presenter already logged in keeps their 12-hour session either way.
export function loginLimiter({
  perClient = 10, clientWindowMs = 15 * 60_000, global = 30, globalWindowMs = 60_000, maxClients = 10_000,
} = {}) {
  const clients = new Map();
  let all = { count: 0, resetAt: 0 };
  const live = (entry, now) => (entry && now < entry.resetAt ? entry : null);
  const seconds = (ms) => Math.max(1, Math.ceil(ms / 1000));
  return {
    /** Seconds until this client may try again, or 0. */
    retryAfter(key, now = Date.now()) {
      const mine = live(clients.get(key), now);
      if (mine && mine.count >= perClient) return seconds(mine.resetAt - now);
      if (live(all, now) && all.count >= global) return seconds(all.resetAt - now);
      return 0;
    },
    fail(key, now = Date.now()) {
      if (!live(all, now)) all = { count: 0, resetAt: now + globalWindowMs };
      all.count++;
      let mine = live(clients.get(key), now);
      if (!mine) {
        if (clients.size >= maxClients) {
          for (const [k, v] of clients) if (!live(v, now)) clients.delete(k);
        }
        // Still full: new clients share the global cap only.
        if (clients.size >= maxClients) return;
        mine = { count: 0, resetAt: now + clientWindowMs };
        clients.set(key, mine);
      }
      mine.count++;
    },
    succeed(key) {
      clients.delete(key);
    },
  };
}

// Behind Railway's edge every socket peer is the proxy. Railway documents
// X-Real-IP as the client address and says its edge replaces any copy the
// caller sends. A forged key would only buy a fresh per-client count, which
// the global cap still bounds. A direct caller cannot choose its key.
export function clientKey(req, behindProxy = Boolean(process.env.RAILWAY_PUBLIC_DOMAIN || process.env.DESK_TRUST_PROXY === '1')) {
  if (behindProxy) {
    const real = String(req.headers['x-real-ip'] ?? '').trim();
    if (real) return real;
  }
  return req.socket?.remoteAddress ?? 'unknown';
}

export const LOGIN_PAGE = (failed) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Verification Desk</title>
<style>
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:#05070a;color:#e8edf2;font:16px/1.4 system-ui,sans-serif}
  form{display:grid;gap:12px;width:min(320px,90vw)}
  h1{font-size:14px;letter-spacing:.2em;text-transform:uppercase;color:#8fa3b5;margin:0 0 8px}
  input,button{font:inherit;padding:12px;border-radius:6px;border:1px solid #2a3540;background:#0d1217;color:inherit}
  button{background:#e8edf2;color:#05070a;border:0;cursor:pointer;font-weight:600}
  p{color:#ff7a6b;margin:0;font-size:14px}
</style></head>
<body><form method="post" action="/login">
  <h1>WorldMonitor · Verification Desk</h1>
  <input type="password" name="password" placeholder="Password" autofocus autocomplete="current-password" required>
  <button type="submit">Open the desk</button>
  ${failed ? '<p>Wrong password.</p>' : ''}
</form></body></html>`;
// Browsers omit Origin on same-origin GETs, and omit Sec-Fetch-Site outside
// secure contexts (a LAN host over plain HTTP), so the Referer is the last
// same-origin signal. A cross-site page can suppress a Referer but not forge one.
// Host is the caller's own claim: a rebound attacker domain sends a Host and a
// matching Origin. Without a password (and without the open-network opt-in),
// answer only the names the desk was configured on.
function isConfiguredHost(host) {
  let hostname;
  try { hostname = new URL(`http://${host}`).hostname.toLowerCase(); } catch { return false; }
  const bind = (process.env.DESK_HOST || '127.0.0.1').toLowerCase();
  return ['localhost', '127.0.0.1', '[::1]'].includes(hostname) ||
    (!/^(0\.0\.0\.0|::|\*)$/.test(bind) && hostname === (bind.includes(':') ? `[${bind}]` : bind));
}

export function hasRequestIntent(req) {
  if (!enabled() && process.env.DESK_ALLOW_OPEN !== '1' && !isConfiguredHost(req.headers.host ?? '')) return false;
  const sameOrigin = (raw) => {
    try {
      const url = new URL(raw);
      const protocol = req.headers['x-forwarded-proto'] === 'https' || req.socket?.encrypted ? 'https:' : 'http:';
      return url.protocol === protocol && url.host === req.headers.host;
    } catch { return false; }
  };
  if (req.headers.origin) return sameOrigin(req.headers.origin);
  if (req.headers['sec-fetch-site']) return req.headers['sec-fetch-site'] === 'same-origin';
  return Boolean(req.headers.referer) && sameOrigin(req.headers.referer);
}
