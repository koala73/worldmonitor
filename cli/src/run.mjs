// Network + IO wrapper around the pure logic in ./core.mjs. `run()` takes an
// injectable IO bag (fetch/env/stdout/stderr) so it can be exercised offline in
// tests, and returns a numeric exit code:
//   0 success · 1 request/transport error · 2 usage error
import { homedir } from 'node:os';
import { UKHO_URL, parseUkho, renderUkho } from './ukho.mjs';
import {
  AuthError,
  LOGIN_TIMEOUT_MS,
  bearerFor,
  deleteCredentials,
  isExpiring,
  loadCredentials,
  login,
  refresh,
  revoke,
  saveCredentials,
} from './auth.mjs';
import {
  API_KEY_HEADER,
  AUTH_HINT,
  DEFAULT_MCP_URL,
  DEFAULT_SPEC_URL,
  HELP,
  LOGIN_EXPIRED_MESSAGE,
  MCP_AUTH_ERROR_CODE,
  USER_AGENT,
  UsageError,
  VERSION,
  dashboardOptions,
  formatOutput,
  escapeTerminalControls,
  isPublicRpc,
  mcpAuthMessage,
  parseArgs,
  planRequest,
  renderListing,
  resolveConfig,
  summarizeSpec,
} from './core.mjs';

const DEFAULT_TIMEOUT_MS = 30000;

// MCP responses may arrive as Server-Sent Events (Streamable HTTP). Pull the
// last `data:` payload; otherwise parse the whole body as JSON, falling back to
// the raw text when it is not JSON at all.
function parseBody(text, headers) {
  const contentType = (headers && headers.get && headers.get('content-type')) || '';
  let payload = text;
  if (contentType.includes('text/event-stream') || /^(event|data):/m.test(text)) {
    const dataLines = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim());
    payload = dataLines[dataLines.length - 1] || '';
  }
  if (!payload) return text;
  try {
    return JSON.parse(payload);
  } catch {
    return text;
  }
}

async function withTimeout(timeoutOpt, fn) {
  const ms = Number(timeoutOpt) > 0 ? Number(timeoutOpt) : DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`request timed out after ${ms}ms`)), ms);
  try {
    return await fn(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

// The default spec URL redirects (apex -> www), so spec fetches follow
// redirects by hand: the key (a self-hosted spec may be protected) is kept only
// while the redirect stays on the original origin.
async function fetchSpec(fetchImpl, specUrl, headers, signal) {
  const origin = new URL(specUrl).origin;
  let url = specUrl;
  for (let hops = 0; ; hops++) {
    const hopHeaders = { ...headers };
    if (new URL(url).origin !== origin) delete hopHeaders[API_KEY_HEADER];
    const res = await fetchImpl(url, { headers: hopHeaders, redirect: 'manual', signal });
    const location = res.status >= 300 && res.status < 400 && res.headers.get('location');
    if (!location || hops === 5) return res;
    await res.body?.cancel();
    url = new URL(location, url).toString();
  }
}

export async function run(argv, io = {}) {
  const fetchImpl = io.fetch || globalThis.fetch;
  const env = io.env || (typeof process !== 'undefined' ? process.env : {});
  const stdout = io.stdout || ((s) => process.stdout.write(s));
  const stderr = io.stderr || ((s) => process.stderr.write(s));

  const fail = (err) => {
    if (err instanceof UsageError) {
      stderr(`Error: ${err.message}\n`);
      return 2;
    }
    stderr(`Error: ${err && err.message ? err.message : String(err)}\n`);
    return 1;
  };

  const parsed = parseArgs(argv);
  const { command, options } = parsed;

  if (options.version) {
    stdout(`${VERSION}\n`);
    return 0;
  }
  // A bare `worldmonitor` on an interactive terminal opens the dashboard; in a
  // pipe or script it keeps printing help so existing automation is unchanged.
  const interactive = io.isTTY !== undefined ? io.isTTY : Boolean(process.stdout.isTTY && process.stdin.isTTY);
  // `--raw` text is escaped only on a terminal; a pipe gets the body verbatim.
  const streamIsTTY = (override, stream) => override ?? io.isTTY ?? Boolean(stream.isTTY);
  const outOptions = { ...options, terminal: streamIsTTY(io.stdoutIsTTY, process.stdout) };
  const errOptions = { ...options, terminal: streamIsTTY(io.stderrIsTTY, process.stderr) };
  // `--help` always prints help, even after `tui` or `web`.
  const wantsTui = !options.help && (command === 'tui' || command === 'dashboard' || (!command && interactive));
  if (wantsTui) {
    if (!interactive && !env.WM_TUI_FORCE) {
      stderr('The dashboard needs an interactive terminal. Run `worldmonitor tui` from a terminal, or see --help.\n');
      return 2;
    }
    try {
      const launch = io.launchTui || (await import('./tui/index.mjs')).launchTui;
      return await launch({ options: dashboardOptions(parsed), config: resolveConfig(env), env, fetchImpl: io.fetch });
    } catch (err) {
      return fail(err);
    }
  }
  if (command === 'web' && !options.help) {
    try {
      const runWeb = io.runWeb || (await import('./tui/web.mjs')).runWeb;
      return await runWeb({ options: dashboardOptions(parsed), stdout, stderr, env });
    } catch (err) {
      return fail(err);
    }
  }
  if (options.help || !command || command === 'help') {
    stdout(`${HELP}\n`);
    return 0;
  }

  try {
    if (!fetchImpl) {
      throw new Error('global fetch is unavailable — Node 18+ is required');
    }

    if (command === 'ukho') {
      const [region] = parsed.positionals;
      if (!outOptions.terminal || parsed.positionals.length !== 1 || !['navarea-i', 'uk-coastal'].includes(region)
          || Object.keys(parsed.params).length || Object.keys(options).some(key => key !== 'timeout')) {
        throw new UsageError('Use wm ukho <navarea-i|uk-coastal> [--timeout <ms>] on a terminal only.');
      }
      try {
        const html = await withTimeout(options.timeout, async signal => {
          const res = await fetchImpl(UKHO_URL, {
            headers: { 'user-agent': USER_AGENT, accept: 'text/html' },
            credentials: 'omit', redirect: 'error', signal,
          });
          if (res.status !== 200 || res.redirected) {
            await res.body?.cancel();
            throw new Error();
          }
          return res.text();
        });
        stdout(renderUkho(parseUkho(html, (io.now || Date.now)()), region));
        return 0;
      } catch {
        stderr(`UKHO snapshot unavailable or invalid. Consult official broadcasts and ${UKHO_URL}\n`);
        return 1;
      }
    }

    const config = resolveConfig(env);
    const home = io.home || homedir();

    if (command === 'login' || command === 'logout') {
      const mcpUrl = options.mcpUrl || config.mcpUrl || DEFAULT_MCP_URL;
      return command === 'login'
        ? await runLogin({ parsed, mcpUrl, env, home, fetchImpl, stdout, stderr, io, timeout: options.timeout })
        : await runLogout({ env, home, fetchImpl, stdout, timeout: options.timeout });
    }

    const plan = planRequest(parsed, config);

    if (plan.kind === 'list') {
      const specUrl = plan.specUrl || DEFAULT_SPEC_URL;
      const headers = { 'user-agent': USER_AGENT, accept: 'application/json' };
      const apiKey = options.apiKey || config.apiKey;
      if (apiKey) headers[API_KEY_HEADER] = apiKey;
      const { res, spec } = await withTimeout(options.timeout, async (signal) => {
        const res = await fetchSpec(fetchImpl, specUrl, headers, signal);
        return { res, spec: parseBody(await res.text(), res.headers) };
      });
      if (!res.ok) {
        stderr(`${formatOutput(spec, errOptions)}\n`);
        if (res.status === 401) stderr(`${AUTH_HINT}\n`);
        return 1;
      }
      stdout(`${renderListing(summarizeSpec(spec, plan.service))}\n`);
      return 0;
    }

    const send = (headers) => withTimeout(options.timeout, async (signal) => {
      // redirect: 'manual' — fetch forwards X-WorldMonitor-Key to a redirect
      // target on any host. The 3xx is reported as a failed request instead.
      const res = await fetchImpl(plan.url, { method: plan.method, headers, body: plan.body, redirect: 'manual', signal });
      return { res, value: parseBody(await res.text(), res.headers) };
    });

    if (plan.kind !== 'mcp') {
      const { res, value } = await send(plan.headers);
      if (!res.ok) {
        stderr(`${formatOutput(value, errOptions)}\n`);
        if (res.status === 401) stderr(`${AUTH_HINT}\n`);
        return 1;
      }
      stdout(`${formatOutput(value, outOptions)}\n`);
      return 0;
    }

    const keySent = Boolean(plan.headers[API_KEY_HEADER]);
    const session = keySent ? null : new LoginSession({ env, home, fetchImpl, mcpUrl: plan.url, timeout: options.timeout });
    // A renewal that fails for a transient reason (timeout, 5xx) fails a call
    // that needs the sign-in, but a public call goes out without it and the
    // saved sign-in is kept for later.
    const renew = async (opts) => {
      try {
        return await session.token(opts);
      } catch (err) {
        if (!isPublicRpc(plan.rpc)) throw err;
        const reason = escapeTerminalControls(String(err && err.message ? err.message : err).replace(/\.$/, ''));
        stderr(`Note: could not renew your World Monitor sign-in (${reason}); sent this request without it.\n`);
        return null;
      }
    };
    let token = session ? await renew() : undefined;
    const withBearer = (t) => (t ? { ...plan.headers, authorization: `Bearer ${t}` } : plan.headers);
    let { res, value } = await send(withBearer(token));
    if (token && isAuthRefusal(res, value)) {
      // The access token may have been revoked, or rotated by another
      // process: renew once and retry.
      token = await renew({ force: true });
      if (token === null) {
        ({ res, value } = await send(plan.headers));
      } else if (token) {
        ({ res, value } = await send(withBearer(token)));
        if (isAuthRefusal(res, value)) session.dead = true;
      } else {
        session.dead = true;
      }
    }
    let sent = keySent ? 'key' : undefined;
    if (session && session.dead) {
      if (isPublicRpc(plan.rpc)) {
        // A dead login must not break the calls that need no credential.
        if (token || isAuthRefusal(res, value)) ({ res, value } = await send(plan.headers));
        stderr(`${LOGIN_EXPIRED_MESSAGE.replace(/^Error: /, 'Note: ')}\n`);
      } else {
        sent = 'login';
      }
    }

    if (value && typeof value === 'object' && value.error && typeof value.error === 'object') {
      if (value.error.code === MCP_AUTH_ERROR_CODE) {
        stderr(`${mcpAuthMessage(plan.rpc, value.error, sent)}\n`);
        return 1;
      }
      stderr(`${formatOutput(value.error, errOptions)}\n`);
      return 1;
    }
    if (!res.ok) {
      stderr(`${formatOutput(value, errOptions)}\n`);
      if (res.status === 401) stderr(`${sent === 'login' ? LOGIN_EXPIRED_MESSAGE : AUTH_HINT}\n`);
      return 1;
    }
    const result = value && typeof value === 'object' && 'result' in value ? value.result : value;
    stdout(`${formatOutput(result, outOptions)}\n`);
    return 0;
  } catch (err) {
    return fail(err);
  }
}

function isAuthRefusal(res, value) {
  if (value && typeof value === 'object' && value.error && typeof value.error === 'object') {
    return value.error.code === MCP_AUTH_ERROR_CODE;
  }
  return res.status === 401;
}

// The stored login for one MCP endpoint, renewed at most once per invocation.
// Refresh tokens rotate and a late replay revokes the whole family, so the
// file is re-read right before renewing (another process may have renewed it)
// and the new pair is saved before it is used.
class LoginSession {
  constructor({ env, home, fetchImpl, mcpUrl, timeout }) {
    Object.assign(this, { env, home, fetchImpl, mcpUrl, timeout });
    this.creds = loadCredentials(env, home);
    this.renewed = false;
    this.dead = false;
  }

  async token({ force = false } = {}) {
    if (this.dead || !bearerFor(this.creds, this.mcpUrl)) return undefined;
    if (!force && !isExpiring(this.creds)) return this.creds.access_token;
    if (this.renewed) {
      if (force) this.dead = true;
      return force ? undefined : this.creds.access_token;
    }
    this.renewed = true;
    // Adopt a pair from the file only if it is the same sign-in (each
    // `login` registers its own client), so a command never switches accounts.
    const loaded = loadCredentials(this.env, this.home);
    const latest = loaded && loaded.client_id === this.creds.client_id && bearerFor(loaded, this.mcpUrl) ? loaded : null;
    if (latest && latest.access_token !== this.creds.access_token && !isExpiring(latest)) {
      this.creds = latest;
      return latest.access_token;
    }
    if (latest) this.creds = latest;
    try {
      const next = await withTimeout(this.timeout, (signal) => refresh(this.creds, { fetchImpl: this.fetchImpl, signal }));
      // Save only over the pair just renewed: a `login` or `logout` that
      // finished meanwhile wins, and this process uses its pair for this call.
      // No lock spans this read and the rename in saveCredentials. There is no
      // await between them, so only another process's `login` or `logout`
      // landing in that sub-millisecond gap is affected: its new sign-in is
      // replaced, or the file it removed comes back with this renewed pair.
      const onDisk = loadCredentials(this.env, this.home);
      if (onDisk && onDisk.refresh_token === this.creds.refresh_token) saveCredentials(next, this.env, this.home);
      this.creds = next;
      return next.access_token;
    } catch (err) {
      if (err instanceof AuthError && err.invalidGrant) {
        this.dead = true;
        return undefined;
      }
      throw err;
    }
  }
}

async function runLogin({ parsed, mcpUrl, env, home, fetchImpl, stdout, stderr, io, timeout }) {
  const opts = dashboardOptions(parsed);
  const port = opts.port === undefined ? 0 : Number(opts.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError('--port must be a port number (1-65535).');
  let open;
  if (!opts.noOpen) open = io.openUrl || (await import('./tui/video.mjs')).openExternal;
  const controller = new AbortController();
  // The sign-in waits for a person, so it gets its own deadline rather than
  // the per-request --timeout.
  const timer = setTimeout(() => controller.abort(), LOGIN_TIMEOUT_MS + 60_000);
  try {
    const creds = await login({
      fetchImpl,
      mcpUrl,
      port,
      open,
      stderr,
      signal: controller.signal,
      ...(io.loginOverrides || {}),
    });
    // Revoke the sign-in this save replaces, read just before it, not the one
    // on disk before consent: another `login` may have finished meanwhile.
    const displaced = loadCredentials(env, home);
    saveCredentials(creds, env, home);
    if (displaced && displaced.refresh_token !== creds.refresh_token) {
      // Best effort, bounded like logout: the new sign-in is already saved.
      await withTimeout(timeout, (signal) => revoke(displaced, { fetchImpl, signal })).catch(() => false);
    }
  } finally {
    clearTimeout(timer);
  }
  stdout('Signed in to World Monitor. Data commands now use this account; --api-key or WORLDMONITOR_API_KEY still take precedence.\n');
  stdout('A free account covers some data tools with a small daily allowance. Check it with `worldmonitor call get_mcp_allowance`.\n');
  return 0;
}

async function runLogout({ env, home, fetchImpl, stdout, timeout }) {
  const creds = loadCredentials(env, home);
  if (!creds) {
    stdout('Not signed in.\n');
    return 0;
  }
  let revoked = false;
  try {
    revoked = await withTimeout(timeout, (signal) => revoke(creds, { fetchImpl, signal }));
  } catch {
    revoked = false;
  }
  // Remove only the sign-in that was revoked: a `login` that finished while
  // this waited saved a different one, which stays.
  const current = loadCredentials(env, home);
  if (current && current.client_id !== creds.client_id) {
    stdout('Signed out of the previous sign-in. A newer sign-in saved while this ran was kept; run `worldmonitor logout` again to remove it.\n');
    return 0;
  }
  deleteCredentials(env, home);
  stdout(revoked
    ? 'Signed out. The sign-in was revoked and removed from this machine.\n'
    : 'Signed out on this machine. The server could not confirm the revocation; the sign-in stops working when it expires.\n');
  return 0;
}

export default run;
