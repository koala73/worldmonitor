// Browser sign-in for the CLI: OAuth 2.1 authorization code with PKCE, a
// loopback redirect (RFC 8252), dynamic client registration, and rotating
// refresh tokens. The credentials file holds tokens, so it is written 0600 in
// its own file; tui.json never holds credentials.
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { USER_AGENT, escapeTerminalControls } from './core.mjs';

export const CLIENT_NAME = 'World Monitor CLI';
// The server's authorization nonce lives 600 s; give up before it does.
export const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
// Refresh this long before the access token expires.
const EXPIRY_SKEW_MS = 60 * 1000;

export class AuthError extends Error {
  constructor(message, { invalidGrant = false } = {}) {
    super(message);
    this.name = 'AuthError';
    this.invalidGrant = invalidGrant;
  }
}

export function credentialsPath(env = process.env, home = homedir()) {
  const base = env.XDG_CONFIG_HOME || join(home, '.config');
  return join(base, 'worldmonitor', 'credentials.json');
}

export function loadCredentials(env = process.env, home = homedir()) {
  try {
    const creds = JSON.parse(readFileSync(credentialsPath(env, home), 'utf8'));
    if (!creds || typeof creds !== 'object' || typeof creds.access_token !== 'string' || typeof creds.mcp_url !== 'string') return null;
    return creds;
  } catch {
    return null;
  }
}

// Temp file then rename, so a parallel CLI process reads the old pair or the
// new one, never a torn file.
export function saveCredentials(creds, env = process.env, home = homedir()) {
  const file = credentialsPath(env, home);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(creds, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch { /* Windows: modes are advisory. */ }
  renameSync(tmp, file);
}

export function deleteCredentials(env = process.env, home = homedir()) {
  rmSync(credentialsPath(env, home), { force: true });
}

const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export function pkcePair(random = randomBytes) {
  const verifier = b64url(random(32));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

// The stored login is sent only to the MCP endpoint it was issued for, so a
// --mcp-url or WORLDMONITOR_MCP_URL pointing elsewhere never receives it.
// Tokens travel only over HTTPS, or plain HTTP to this machine (a local
// self-hosted server); anything else would expose them on the network.
export function isSecureEndpoint(url) {
  let u;
  try {
    u = new URL(String(url));
  } catch {
    return false;
  }
  if (u.protocol === 'https:') return true;
  return u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
}

export function bearerFor(creds, mcpUrl) {
  return creds && creds.mcp_url === mcpUrl && isSecureEndpoint(mcpUrl) ? creds.access_token : undefined;
}

export function isExpiring(creds, now = Date.now()) {
  return !Number.isFinite(creds.expires_at) || creds.expires_at - EXPIRY_SKEW_MS <= now;
}

async function readJson(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { error: 'invalid_response', error_description: text.slice(0, 200) };
  }
}

function oauthFailure(step, body) {
  const code = body && typeof body.error === 'string' ? body.error : 'unknown_error';
  const desc = body && typeof body.error_description === 'string' ? `: ${body.error_description}` : '';
  return escapeTerminalControls(`${step} failed (${code}${desc})`);
}

function requireEndpoint(meta, field, issuerOrigin) {
  const value = meta[field];
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new AuthError(`Sign-in metadata has no valid ${field}.`);
  }
  // Endpoints stay on the issuer's origin: the code verifier and tokens are
  // never posted to a host the metadata names elsewhere.
  if (url.origin !== issuerOrigin) throw new AuthError(`Sign-in metadata points ${field} at another host.`);
  return url.toString();
}

export async function discover(fetchImpl, mcpUrl, signal) {
  const origin = new URL(mcpUrl).origin;
  // The metadata, token and revocation endpoints must share this origin, so
  // checking it here keeps every sign-in request on HTTPS.
  if (!isSecureEndpoint(mcpUrl)) throw new AuthError(`Sign-in needs HTTPS: ${origin} is plain HTTP and not this machine.`);
  const res = await fetchImpl(`${origin}/.well-known/oauth-authorization-server`, {
    headers: { 'user-agent': USER_AGENT, accept: 'application/json' },
    redirect: 'manual',
    signal,
  });
  if (!res.ok) throw new AuthError(`Sign-in is not available at ${origin} (HTTP ${res.status}).`);
  const meta = await readJson(res);
  let issuerOrigin = null;
  if (meta && typeof meta.issuer === 'string' && meta.issuer) {
    try {
      issuerOrigin = new URL(meta.issuer, 'http://invalid').origin;
    } catch {
      issuerOrigin = null;
    }
  }
  if (issuerOrigin !== origin) {
    throw new AuthError(`Sign-in metadata at ${origin} names a different issuer.`);
  }
  return {
    issuer: meta.issuer,
    authorization_endpoint: requireEndpoint(meta, 'authorization_endpoint', origin),
    token_endpoint: requireEndpoint(meta, 'token_endpoint', origin),
    registration_endpoint: requireEndpoint(meta, 'registration_endpoint', origin),
    revocation_endpoint: meta.revocation_endpoint ? requireEndpoint(meta, 'revocation_endpoint', origin) : undefined,
  };
}

async function postForm(fetchImpl, url, form, signal) {
  return fetchImpl(url, {
    method: 'POST',
    headers: { 'user-agent': USER_AGENT, 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(form).toString(),
    redirect: 'manual',
    signal,
  });
}

function tokensToCreds(base, body, now) {
  if (!body || typeof body.access_token !== 'string' || !body.access_token) {
    throw new AuthError('Sign-in returned no access token.');
  }
  const expiresIn = Number(body.expires_in);
  return {
    ...base,
    access_token: body.access_token,
    refresh_token: typeof body.refresh_token === 'string' ? body.refresh_token : base.refresh_token,
    scope: typeof body.scope === 'string' ? body.scope : base.scope,
    expires_at: now + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600) * 1000,
  };
}

// Waits for one GET /callback on the loopback server. Resolves with the query
// parameters; the browser gets a short page telling the user to go back.
function waitForCallback(server, { state, timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      fn(value);
    };
    const timer = setTimeout(() => finish(reject, new AuthError('Sign-in timed out. Run `worldmonitor login` again.')), timeoutMs);
    const onAbort = () => finish(reject, new AuthError('Sign-in cancelled.'));
    signal?.addEventListener?.('abort', onAbort, { once: true });
    server.on('request', (req, res) => {
      // A request target such as `//` is not a valid URL and would throw out
      // of this handler and end the process; refuse it like any stray request.
      let url;
      try {
        url = new URL(req.url || '/', 'http://127.0.0.1');
      } catch {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' }).end('Bad request');
        return;
      }
      if (req.method !== 'GET' || url.pathname !== '/callback') {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not found');
        return;
      }
      const params = url.searchParams;
      // A request without our state is not the redirect we started; ignore it
      // so a stray local request cannot end or hijack the sign-in.
      if (params.get('state') !== state) {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' }).end('Unexpected sign-in response.');
        return;
      }
      const ok = !params.get('error');
      // Resolve once the page is flushed: the caller closes every connection
      // next, which would otherwise cut the browser off mid-response.
      res.writeHead(ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', connection: 'close' }).end(
        `<!doctype html><meta charset="utf-8"><title>World Monitor CLI</title><p>${ok ? 'Signed in. You can close this tab and return to the terminal.' : 'Sign-in did not complete. Return to the terminal for details.'}</p>`,
        () => finish(resolve, params),
      );
    });
  });
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve(server.address().port);
    });
  });
}

export async function login({
  fetchImpl,
  mcpUrl,
  port = 0,
  open,
  stderr,
  timeoutMs = LOGIN_TIMEOUT_MS,
  now = Date.now,
  random = randomBytes,
  createServerImpl = createServer,
  signal,
}) {
  const meta = await discover(fetchImpl, mcpUrl, signal);
  const server = createServerImpl();
  try {
    const boundPort = await listen(server, port);
    // DCR clients match the redirect URI exactly, port included, so register
    // the URI of the port actually bound and reuse the same string throughout.
    const redirectUri = `http://127.0.0.1:${boundPort}/callback`;
    const regRes = await fetchImpl(meta.registration_endpoint, {
      method: 'POST',
      headers: { 'user-agent': USER_AGENT, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ client_name: CLIENT_NAME, redirect_uris: [redirectUri] }),
      redirect: 'manual',
      signal,
    });
    const reg = await readJson(regRes);
    if (!regRes.ok || typeof reg.client_id !== 'string') throw new AuthError(oauthFailure('Client registration', reg));

    const { verifier, challenge } = pkcePair(random);
    const state = b64url(random(16));
    const authorize = new URL(meta.authorization_endpoint);
    authorize.search = new URLSearchParams({
      response_type: 'code',
      client_id: reg.client_id,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
      scope: 'mcp',
    }).toString();

    const pending = waitForCallback(server, { state, timeoutMs, signal });
    stderr(`Open this link to sign in to World Monitor:\n\n  ${authorize.toString()}\n\n`);
    if (open) {
      const opened = open(authorize.toString());
      if (opened && opened.ok) stderr('Your browser should open it now. Waiting for you to approve…\n');
      else stderr('Could not open a browser. Open the link above on this machine. Waiting…\n');
    } else {
      stderr(`Waiting… The link redirects to 127.0.0.1:${boundPort}, so open it on this machine, or forward that port (ssh -L ${boundPort}:127.0.0.1:${boundPort}).\n`);
    }

    const params = await pending;
    if (params.get('error')) {
      const desc = params.get('error_description');
      throw new AuthError(escapeTerminalControls(`Sign-in was not approved (${params.get('error')}${desc ? `: ${desc}` : ''}).`));
    }
    // RFC 9207: when the server names itself, it must be the issuer we asked.
    if (params.has('iss') && params.get('iss') !== meta.issuer) throw new AuthError('Sign-in response came from an unexpected issuer.');
    const code = params.get('code');
    if (!code) throw new AuthError('Sign-in response had no authorization code.');

    const tokRes = await postForm(fetchImpl, meta.token_endpoint, {
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: reg.client_id,
      code_verifier: verifier,
    }, signal);
    const tok = await readJson(tokRes);
    if (!tokRes.ok) throw new AuthError(oauthFailure('Token exchange', tok));
    return tokensToCreds({
      version: 1,
      issuer: meta.issuer,
      mcp_url: mcpUrl,
      client_id: reg.client_id,
      token_endpoint: meta.token_endpoint,
      revocation_endpoint: meta.revocation_endpoint,
    }, tok, now());
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
}

// Rotating refresh tokens: the server revokes the whole family when a rotated
// token is replayed after its grace window. Callers re-read the file right
// before refreshing and save the new pair before using it.
export async function refresh(creds, { fetchImpl, now = Date.now, signal }) {
  if (!creds.refresh_token || !creds.token_endpoint) throw new AuthError('This sign-in cannot be renewed.', { invalidGrant: true });
  const res = await postForm(fetchImpl, creds.token_endpoint, {
    grant_type: 'refresh_token',
    refresh_token: creds.refresh_token,
    client_id: creds.client_id,
  }, signal);
  const body = await readJson(res);
  if (!res.ok) {
    const invalidGrant = body && (body.error === 'invalid_grant' || body.error === 'invalid_client');
    throw new AuthError(oauthFailure('Renewing your sign-in', body), { invalidGrant });
  }
  return tokensToCreds(creds, body, now());
}

export async function revoke(creds, { fetchImpl, signal }) {
  if (!creds.revocation_endpoint) return false;
  let ok = true;
  for (const [token, hint] of [[creds.refresh_token, 'refresh_token'], [creds.access_token, 'access_token']]) {
    if (!token) continue;
    try {
      const res = await postForm(fetchImpl, creds.revocation_endpoint, { token, token_type_hint: hint, client_id: creds.client_id }, signal);
      await res.body?.cancel?.();
      ok = ok && res.ok;
    } catch {
      ok = false;
    }
  }
  return ok;
}
