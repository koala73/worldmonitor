import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import {
  API_KEY_HEADER,
  DEFAULT_BASE_URL,
  DEFAULT_MCP_URL,
  USER_AGENT,
  UsageError,
  VERSION,
  formatOutput,
  mcpAuthMessage,
  parseArgs,
  planRequest,
  renderListing,
  resolveConfig,
  summarizeSpec,
} from '../src/core.mjs';
import { run } from '../src/run.mjs';

// Every test home lives under one directory, removed when the file finishes.
const HOMES = mkdtempSync(join(tmpdir(), 'wm-cli-home-'));
after(() => rmSync(HOMES, { recursive: true, force: true }));

describe('version', () => {
  it('escapes terminal controls from a fetched OpenAPI listing', async () => {
    const io = collect();
    const spec = JSON.stringify({ paths: { '/api/news/v1/\u001b]52;c;payload\u0007': { get: { summary: 'Normal é\nFORGED\u001b[2J' } } } });
    const { fetchImpl } = stubFetch({ body: spec });
    assert.equal(await run(['list'], { ...io, fetch: fetchImpl, env: {} }), 0);
    assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(io.out));
    assert.match(io.out, /Normal é\\u000aFORGED\\u001b/);
    assert.equal(io.out.trim().split('\n').length, 2);
  });
  it('escapes bidi controls in fetched listing fields while retaining normal Unicode', async () => {
    const controls = '\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069';
    const io = collect();
    const { fetchImpl } = stubFetch({ body: JSON.stringify({ paths: {
      [`/api/news/v1/${controls}`]: { get: { summary: `Normal é${controls}` } },
    } }) });
    assert.equal(await run(['list'], { ...io, fetch: fetchImpl, env: {} }), 0);
    for (const control of controls) {
      assert.ok(!io.out.includes(control));
      assert.ok(io.out.includes(`\\u${control.charCodeAt(0).toString(16).padStart(4, '0')}`));
    }
    assert.match(io.out, /Normal é/);
  });
  it('core VERSION stays in sync with package.json (guards `npm version` bumps)', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(VERSION, pkg.version);
    assert.ok(USER_AGENT.includes(VERSION), 'User-Agent should embed the version');
  });
});

function rpcOf(plan) {
  return JSON.parse(plan.body);
}

describe('parseArgs', () => {
  it('separates command, positionals, options and params', () => {
    const p = parseArgs(['conflicts', '--country', 'IR', '--limit', '5', '--compact']);
    assert.equal(p.command, 'conflicts');
    assert.deepEqual(p.params, { country: 'IR', limit: '5' });
    assert.equal(p.options.compact, true);
  });

  it('supports --key=value form and value flags', () => {
    const p = parseArgs(['risk', 'DE', '--api-key=wm_abc', '--mcp-url', 'http://x/mcp']);
    assert.deepEqual(p.positionals, ['DE']);
    assert.equal(p.options.apiKey, 'wm_abc');
    assert.equal(p.options.mcpUrl, 'http://x/mcp');
  });

  it('treats a bare unknown flag as boolean true', () => {
    const p = parseArgs(['disasters', '--active_only']);
    assert.equal(p.params.active_only, true);
  });

  it('does not mistake negative numbers for flags', () => {
    const p = parseArgs(['call', 'get_market_data', '--offset', '-5']);
    assert.equal(p.params.offset, '-5');
  });

  it('stops flag parsing at --', () => {
    const p = parseArgs(['get', '--', '/api/health']);
    assert.deepEqual(p.positionals, ['/api/health']);
  });
});

describe('planRequest — MCP curated commands', () => {
  it('maps a curated command to the right tool with a positional argument', () => {
    const plan = planRequest(parseArgs(['risk', 'IR']));
    assert.equal(plan.kind, 'mcp');
    assert.equal(plan.url, DEFAULT_MCP_URL);
    const rpc = rpcOf(plan);
    assert.equal(rpc.method, 'tools/call');
    assert.deepEqual(rpc.params, { name: 'get_country_risk', arguments: { country_code: 'IR' } });
  });

  it('merges --key value flags into the tool arguments', () => {
    const plan = planRequest(parseArgs(['conflicts', '--country', 'IR', '--limit', '5']));
    assert.deepEqual(rpcOf(plan).params.arguments, { country: 'IR', limit: '5' });
  });

  it('accepts a typed --args JSON object', () => {
    const plan = planRequest(parseArgs(['markets', '--args', '{"symbols":["AAPL","MSFT"]}']));
    assert.deepEqual(rpcOf(plan).params.arguments, { symbols: ['AAPL', 'MSFT'] });
  });

  it('throws UsageError when --args is not a JSON object', () => {
    assert.throws(() => planRequest(parseArgs(['risk', 'IR', '--args', 'null'])), UsageError);
  });

  it('sets the User-Agent and (when present) the API key header', () => {
    const plan = planRequest(parseArgs(['world', '--api-key', 'wm_key']));
    assert.equal(plan.headers['user-agent'], USER_AGENT);
    assert.equal(plan.headers[API_KEY_HEADER], 'wm_key');
    assert.match(plan.headers.accept, /text\/event-stream/);
  });

  it('reads the API key from config/env', () => {
    const plan = planRequest(parseArgs(['world']), { apiKey: 'wm_env' });
    assert.equal(plan.headers[API_KEY_HEADER], 'wm_env');
  });

  it('throws UsageError for a missing required positional', () => {
    assert.throws(() => planRequest(parseArgs(['risk'])), UsageError);
  });
});

describe('planRequest — generic MCP', () => {
  it('lists tools (public) with no params', () => {
    const plan = planRequest(parseArgs(['tools']));
    assert.equal(rpcOf(plan).method, 'tools/list');
    assert.equal(rpcOf(plan).params, undefined);
  });

  it('builds a tools/call for an arbitrary tool', () => {
    const plan = planRequest(parseArgs(['call', 'get_market_data', '--asset_class', 'crypto']));
    assert.deepEqual(rpcOf(plan).params, {
      name: 'get_market_data',
      arguments: { asset_class: 'crypto' },
    });
  });

  it('accepts a typed --args JSON object', () => {
    const plan = planRequest(parseArgs(['call', 'get_market_data', '--args', '{"limit":5}']));
    assert.deepEqual(rpcOf(plan).params.arguments, { limit: 5 });
  });

  it('throws UsageError for call without a tool name', () => {
    assert.throws(() => planRequest(parseArgs(['call'])), UsageError);
  });

  it('throws UsageError for invalid --args JSON', () => {
    assert.throws(() => planRequest(parseArgs(['call', 't', '--args', '{bad'])), UsageError);
  });
});

describe('planRequest — REST escape hatch and listing', () => {
  it('builds a health check', () => {
    const plan = planRequest(parseArgs(['health']));
    assert.equal(plan.kind, 'rest');
    assert.equal(plan.url, `${DEFAULT_BASE_URL}/api/health`);
    assert.equal(plan.headers['user-agent'], USER_AGENT);
  });

  it('builds a raw get with query params and --base-url override', () => {
    const plan = planRequest(parseArgs(['get', '/api/health', '--verbose', 'true', '--base-url', 'http://localhost:3000/']));
    assert.equal(plan.url, 'http://localhost:3000/api/health?verbose=true');
  });

  it('throws UsageError for get without a path', () => {
    assert.throws(() => planRequest(parseArgs(['get', 'notapath'])), UsageError);
  });

  it('plans an OpenAPI listing', () => {
    const plan = planRequest(parseArgs(['list', 'cyber']));
    assert.equal(plan.kind, 'list');
    assert.equal(plan.service, 'cyber');
  });

  it('throws UsageError for an unknown command', () => {
    assert.throws(() => planRequest(parseArgs(['nope'])), UsageError);
  });
});

describe('resolveConfig', () => {
  it('reads the API key and hosts from the environment', () => {
    const cfg = resolveConfig({ WORLDMONITOR_API_KEY: 'k', WORLDMONITOR_MCP_URL: 'http://m' });
    assert.equal(cfg.apiKey, 'k');
    assert.equal(cfg.mcpUrl, 'http://m');
  });
});

describe('summarizeSpec / renderListing', () => {
  const spec = {
    paths: {
      '/api/cyber/v1/list-cyber-threats': { get: { summary: 'List threats' } },
      '/api/market/v1/list-market-quotes': { get: {} },
    },
  };

  it('flattens operations', () => {
    assert.equal(summarizeSpec(spec).length, 2);
  });

  it('filters by service', () => {
    const rows = summarizeSpec(spec, 'cyber');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].service, 'cyber');
  });

  it('renders a non-empty listing', () => {
    assert.match(renderListing(summarizeSpec(spec)), /2 operation\(s\)/);
  });
});

describe('formatOutput', () => {
  it('pretty-prints by default', () => {
    assert.equal(formatOutput({ a: 1 }), '{\n  "a": 1\n}');
  });
  it('compacts with --compact', () => {
    assert.equal(formatOutput({ a: 1 }, { compact: true }), '{"a":1}');
  });
  it('passes strings through with --raw', () => {
    assert.equal(formatOutput('hello', { raw: true }), 'hello');
  });

  // A feed title can carry C1 controls (U+009B CSI, U+009D OSC ... U+009C ST)
  // and bidi overrides, which JSON.stringify leaves as raw characters.
  const hostile = 'a\u009d0;x\u009c b\u009b2J c\u202e d\u2066e\u007f\u2028';
  const TERMINAL_CONTROLS = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/;
  for (const [label, opts] of [['pretty', {}], ['compact', { compact: true }]]) {
    it(`escapes terminal controls in ${label} JSON and keeps the same value`, () => {
      const out = formatOutput({ t: hostile, [hostile]: [hostile] }, opts);
      assert.doesNotMatch(out, TERMINAL_CONTROLS);
      assert.deepEqual(JSON.parse(out), { t: hostile, [hostile]: [hostile] });
    });
  }
  it('escapes terminal controls in a JSON-encoded plain string', () => {
    const out = formatOutput(hostile);
    assert.doesNotMatch(out, TERMINAL_CONTROLS);
    assert.equal(JSON.parse(out), hostile);
  });
  it('escapes --raw strings bound for a terminal but keeps newlines and tabs', () => {
    const out = formatOutput(`${hostile}\u001b[2J\r\nline\tend`, { raw: true, terminal: true });
    assert.doesNotMatch(out.replace(/\t/g, ''), TERMINAL_CONTROLS);
    assert.match(out, /\\u009b2J/);
    assert.match(out, /\\u001b\[2J/);
    assert.ok(out.endsWith('\nline\tend'));
  });
  it('keeps --raw strings verbatim when output is not a terminal', () => {
    assert.equal(formatOutput(hostile, { raw: true, terminal: false }), hostile);
  });
  it('escapes --raw JSON only when output is a terminal', () => {
    assert.equal(formatOutput({ t: hostile }, { raw: true, terminal: false }), JSON.stringify({ t: hostile }, null, 2));
    assert.doesNotMatch(formatOutput({ t: hostile }, { raw: true, terminal: true }), TERMINAL_CONTROLS);
  });
});

// A tiny fetch stub so run() can be exercised with no network.
function stubFetch({ ok = true, status = 200, contentType = 'application/json', body = '{}' } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return {
      ok,
      status,
      headers: { get: (k) => (k.toLowerCase() === 'content-type' ? contentType : null) },
      text: async () => body,
    };
  };
  return { fetchImpl, calls };
}

function collect() {
  let out = '';
  let err = '';
  return {
    // An empty home: a sign-in stored on the machine running the tests must
    // never reach a stubbed request.
    home: mkdtempSync(join(HOMES, 'h-')),
    stdout: (s) => {
      out += s;
    },
    stderr: (s) => {
      err += s;
    },
    get out() {
      return out;
    },
    get err() {
      return err;
    },
  };
}

describe('run', () => {
  it('prints version', async () => {
    const io = collect();
    const code = await run(['--version'], { ...io, fetch: undefined, env: {} });
    assert.equal(code, 0);
    assert.match(io.out, /^\d+\.\d+\.\d+/);
  });

  it('prints help with no command', async () => {
    const io = collect();
    const code = await run([], { ...io, env: {}, isTTY: false });
    assert.equal(code, 0);
    assert.match(io.out, /USAGE/);
  });

  it('unwraps an MCP tools/call result', async () => {
    const io = collect();
    const { fetchImpl, calls } = stubFetch({ body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: { score: 42 } }) });
    const code = await run(['risk', 'IR', '--api-key', 'wm_k'], { ...io, fetch: fetchImpl, env: {} });
    assert.equal(code, 0);
    assert.equal(calls[0].init.headers[API_KEY_HEADER], 'wm_k');
    assert.deepEqual(JSON.parse(io.out), { score: 42 });
  });

  it('parses an MCP result delivered as SSE', async () => {
    const io = collect();
    const sse = 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"tools":[]}}\n\n';
    const { fetchImpl } = stubFetch({ contentType: 'text/event-stream', body: sse });
    const code = await run(['tools'], { ...io, fetch: fetchImpl, env: {} });
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(io.out), { tools: [] });
  });

  it('names the rejected key without the OAuth advice when a sent key is refused', async () => {
    const io = collect();
    // The production refusal for an unknown key carries the same OAuth nextStep.
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      error: {
        code: -32001,
        message: 'Invalid API key',
        data: { reason: 'no-account', nextStep: 'Connect via OAuth (see the WWW-Authenticate header) to sign in with a free account.' },
      },
    });
    const { fetchImpl } = stubFetch({ body });
    const code = await run(['risk', 'IR', '--api-key', 'wm_bad'], { ...io, fetch: fetchImpl, env: {} });
    assert.equal(code, 1);
    assert.doesNotMatch(io.err, /OAuth|free account/);
    assert.match(io.err, /^Error: Invalid API key\./);
    assert.match(io.err, /--api-key/);
    assert.match(io.err, /WORLDMONITOR_API_KEY/);
    assert.doesNotMatch(io.err, /needs a key/);
  });

  it('escapes terminal and text-direction controls in a rejected-key reason', async () => {
    const io = collect();
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32001, message: '\u001b]0;pwned\u0007Invalid \u202eAPI key' } });
    const { fetchImpl } = stubFetch({ body });
    const code = await run(['risk', 'IR', '--api-key', 'wm_bad'], { ...io, fetch: fetchImpl, env: {} });
    assert.equal(code, 1);
    assert.doesNotMatch(io.err, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/);
    assert.ok(io.err.startsWith('Error: \\u001b]0;pwned\\u0007Invalid \\u202eAPI key.'), io.err);
  });

  it('trims trailing dots from a rejected-key reason, and stays fast on a long run of dots', () => {
    const rpc = { method: 'tools/call', params: { name: 'get_country_risk' } };
    assert.match(mcpAuthMessage(rpc, { message: 'Key a.b revoked...' }, 'key'), /^Error: Key a\.b revoked\. Check/);
    assert.match(mcpAuthMessage(rpc, { message: '...' }, 'key'), /^Error: API key rejected\. Check/);

    // A dot run that does not end the message took about 3.5 s here when the trim backtracked.
    const reason = `${'.'.repeat(100_000)}x`;
    const started = performance.now();
    const message = mcpAuthMessage(rpc, { message: reason }, 'key');
    const elapsed = performance.now() - started;
    assert.ok(message.startsWith(`Error: ${reason}. Check`));
    assert.ok(elapsed < 1000, `took ${Math.round(elapsed)} ms`);
  });

  it('replaces the OAuth sign-in refusal with login and key instructions when no credential was sent', async () => {
    const io = collect();
    // The production refusal for a keyless call. Its OAuth wording is for MCP
    // hosts; the CLI says which command to run instead.
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      error: {
        code: -32001,
        message: 'Sign-in required. Connect with OAuth (your client opens World Monitor sign-in; a free account works) or send an API key in the X-WorldMonitor-Key header.',
        data: {
          reason: 'no-account',
          nextStep: 'Connect via OAuth (see the WWW-Authenticate header) to sign in with a free account, or call get_sources, which needs no credential.',
        },
      },
    });
    const { fetchImpl } = stubFetch({ body });
    const code = await run(['markets'], { ...io, fetch: fetchImpl, env: {} });
    assert.equal(code, 1);
    assert.equal(io.out, '');
    assert.doesNotMatch(io.err, /OAuth|WWW-Authenticate/);
    assert.match(io.err, /^Error: get_market_data needs sign-in\./);
    assert.match(io.err, /worldmonitor login/);
    assert.match(io.err, /--api-key/);
    assert.match(io.err, /WORLDMONITOR_API_KEY/);
    assert.match(io.err, /worldmonitor tools/);
    assert.match(io.err, /worldmonitor call get_sources/);
  });

  it('returns exit 1 on MCP HTTP transport errors', async () => {
    const io = collect();
    const { fetchImpl } = stubFetch({ ok: false, status: 403, contentType: 'text/html', body: '<html>challenge</html>' });
    const code = await run(['tools'], { ...io, fetch: fetchImpl, env: {} });
    assert.equal(code, 1);
    assert.equal(io.out, '');
    assert.match(io.err, /challenge/);
    assert.doesNotMatch(io.err, /--api-key/);
  });

  it('hints to pass a key on MCP HTTP 401 transport errors', async () => {
    const io = collect();
    const { fetchImpl } = stubFetch({ ok: false, status: 401, body: '{"error":"API key required"}' });
    const code = await run(['tools'], { ...io, fetch: fetchImpl, env: {} });
    assert.equal(code, 1);
    assert.match(io.err, /API key required/);
    assert.match(io.err, /--api-key/);
  });

  it('performs a REST health check', async () => {
    const io = collect();
    const { fetchImpl, calls } = stubFetch({ body: '{"status":"OK"}' });
    const code = await run(['health'], { ...io, fetch: fetchImpl, env: {} });
    assert.equal(code, 0);
    assert.match(calls[0].url, /\/api\/health$/);
    assert.deepEqual(JSON.parse(io.out), { status: 'OK' });
  });

  it('returns exit 1 and writes the body to stderr on REST HTTP error', async () => {
    const io = collect();
    const { fetchImpl } = stubFetch({ ok: false, status: 404, body: '{"error":"not found"}' });
    const code = await run(['get', '/api/nope'], { ...io, fetch: fetchImpl, env: {} });
    assert.equal(code, 1);
    assert.match(io.err, /not found/);
    // A non-auth failure must NOT suggest a key — the hint is 401-scoped.
    assert.doesNotMatch(io.err, /--api-key/);
  });

  it('escapes C1 and bidi controls from a feed headline before printing it', async () => {
    const title = 'Port\u009d0;pwned\u009c closed\u009b2J \u202eevil';
    const body = JSON.stringify({ items: [{ title }] });
    const C1_OR_BIDI = /[\u0080-\u009f\u202a-\u202e\u2066-\u2069]/;
    for (const isTTY of [true, false]) {
      const io = collect();
      const { fetchImpl } = stubFetch({ body });
      assert.equal(await run(['get', '/api/news/v1/list-feed-digest'], { ...io, fetch: fetchImpl, env: {}, isTTY }), 0);
      assert.doesNotMatch(io.out, C1_OR_BIDI);
      assert.equal(JSON.parse(io.out).items[0].title, title);
    }
  });

  it('escapes a --raw text body on a terminal and keeps it verbatim in a pipe', async () => {
    const body = 'headline\u009b2J\u001b]0;x\u0007';
    const { fetchImpl } = stubFetch({ contentType: 'text/plain', body });
    const tty = collect();
    assert.equal(await run(['get', '/api/x', '--raw'], { ...tty, fetch: fetchImpl, env: {}, isTTY: true }), 0);
    assert.equal(tty.out, 'headline\\u009b2J\\u001b]0;x\\u0007\n');
    const pipe = collect();
    assert.equal(await run(['get', '/api/x', '--raw'], { ...pipe, fetch: fetchImpl, env: {}, isTTY: false }), 0);
    assert.equal(pipe.out, `${body}\n`);
  });

  it('escapes a --raw error body by the terminal state of stderr, not stdout', async () => {
    const body = 'bad\u009b2J gateway';
    const { fetchImpl } = stubFetch({ ok: false, status: 502, contentType: 'text/plain', body });
    const errTerminal = collect();
    assert.equal(await run(['get', '/api/x', '--raw'], { ...errTerminal, fetch: fetchImpl, env: {}, stdoutIsTTY: false, stderrIsTTY: true }), 1);
    assert.equal(errTerminal.err, 'bad\\u009b2J gateway\n');
    const errPiped = collect();
    assert.equal(await run(['get', '/api/x', '--raw'], { ...errPiped, fetch: fetchImpl, env: {}, stdoutIsTTY: true, stderrIsTTY: false }), 1);
    assert.equal(errPiped.err, `${body}\n`);
  });

  it('escapes a --raw success body by the terminal state of stdout, not stderr', async () => {
    const body = 'ok\u009b2J';
    const { fetchImpl } = stubFetch({ contentType: 'text/plain', body });
    const outTerminal = collect();
    assert.equal(await run(['get', '/api/x', '--raw'], { ...outTerminal, fetch: fetchImpl, env: {}, stdoutIsTTY: true, stderrIsTTY: false }), 0);
    assert.equal(outTerminal.out, 'ok\\u009b2J\n');
    const outPiped = collect();
    assert.equal(await run(['get', '/api/x', '--raw'], { ...outPiped, fetch: fetchImpl, env: {}, stdoutIsTTY: false, stderrIsTTY: true }), 0);
    assert.equal(outPiped.out, `${body}\n`);
  });

  it('hints to pass a key on a REST 401 (e.g. `health` with no key)', async () => {
    const io = collect();
    const { fetchImpl } = stubFetch({ ok: false, status: 401, body: '{"error":"API key required"}' });
    const code = await run(['health'], { ...io, fetch: fetchImpl, env: {} });
    assert.equal(code, 1);
    assert.match(io.err, /API key required/);
    assert.match(io.err, /--api-key/);
  });

  it('returns exit 2 on a usage error', async () => {
    const io = collect();
    const code = await run(['risk'], { ...io, fetch: stubFetch().fetchImpl, env: {} });
    assert.equal(code, 2);
    assert.match(io.err, /needs <country_code>/);
  });

  it('lists operations from the live spec', async () => {
    const io = collect();
    const spec = JSON.stringify({ paths: { '/api/cyber/v1/list-cyber-threats': { get: { summary: 'x' } } } });
    const { fetchImpl, calls } = stubFetch({ body: spec });
    const code = await run(['list', 'cyber'], { ...io, fetch: fetchImpl, env: {} });
    assert.equal(code, 0);
    assert.equal(calls[0].init.headers['user-agent'], USER_AGENT);
    assert.match(io.out, /list-cyber-threats/);
  });

  it('passes the API key when listing operations from a protected spec URL', async () => {
    const io = collect();
    const spec = JSON.stringify({ paths: { '/api/cyber/v1/list-cyber-threats': { get: { summary: 'x' } } } });
    const { fetchImpl, calls } = stubFetch({ body: spec });
    const code = await run(['list', 'cyber', '--api-key', 'wm_k'], { ...io, fetch: fetchImpl, env: {} });
    assert.equal(code, 0);
    assert.equal(calls[0].init.headers[API_KEY_HEADER], 'wm_k');
  });

  it('hints to pass a key on a protected spec listing 401', async () => {
    const io = collect();
    const { fetchImpl } = stubFetch({ ok: false, status: 401, body: '{"error":"API key required"}' });
    const code = await run(['list'], { ...io, fetch: fetchImpl, env: {} });
    assert.equal(code, 1);
    assert.match(io.err, /API key required/);
    assert.match(io.err, /--api-key/);
  });
});

 it('preserves internal slash runs and removes only trailing slashes', () => {
  for (const base of ['https://example.com/é', 'https://example.com/' + '/'.repeat(20000) + 'x']) {
    const plan = planRequest(parseArgs(['get', '/api/health']), { baseUrl: base + '///' });
    assert.equal(plan.url, new URL(base + '/api/health').href);
  }
});

describe('dashboard dispatch', () => {
  it('launches the TUI for a bare command on a TTY and for `tui`', async () => {
    const launches = [];
    const io = { isTTY: true, launchTui: async (args) => { launches.push(args); return 0; }, stdout() {}, stderr() {}, env: { WORLDMONITOR_API_KEY: 'wm_k' } };
    assert.equal(await run([], io), 0);
    assert.equal(await run(['tui', '--theme', 'matrix', '--no-anim'], io), 0);
    assert.equal(launches.length, 2);
    assert.equal(launches[1].options.theme, 'matrix');
    assert.equal(launches[1].options.noAnim, true);
    assert.equal(launches[1].config.apiKey, 'wm_k');
  });
  it('prints help for a bare command without a TTY and refuses `tui` there', async () => {
    let out = '';
    let err = '';
    const io = { isTTY: false, env: {}, stdout: (s) => (out += s), stderr: (s) => (err += s), launchTui: async () => 0 };
    assert.equal(await run([], io), 0);
    assert.match(out, /USAGE/);
    assert.equal(await run(['tui'], io), 2);
    assert.match(err, /interactive terminal/);
  });
  it('routes `web` to the web launcher with its flags', async () => {
    let got = null;
    const io = { isTTY: true, env: {}, stdout() {}, stderr() {}, runWeb: async (args) => { got = args; return 0; } };
    assert.equal(await run(['web', '--hosted', '--port', '4000', '--no-open'], io), 0);
    assert.equal(got.options.hosted, true);
    assert.equal(got.options.port, '4000');
    assert.equal(got.options.noOpen, true);
  });
  it('prints help for `tui --help` and `web --help` without launching anything', async () => {
    let out = '';
    let launched = 0;
    const io = { isTTY: true, env: {}, stdout: (s) => (out += s), stderr() {}, launchTui: async () => ++launched, runWeb: async () => ++launched };
    for (const argv of [['--help'], ['help'], ['tui', '--help'], ['dashboard', '-h'], ['web', '--help']]) {
      out = '';
      assert.equal(await run(argv, io), 0, argv.join(' '));
      assert.match(out, /USAGE/, argv.join(' '));
    }
    assert.equal(launched, 0);
  });
  it('reports a launcher failure through the CLI error handler', async () => {
    let err = '';
    const boom = async () => {
      throw new Error('terminal went away');
    };
    const io = { isTTY: true, env: {}, stdout() {}, stderr: (s) => (err += s), launchTui: boom, runWeb: boom };
    assert.equal(await run(['tui'], io), 1);
    assert.equal(await run(['web'], io), 1);
    assert.equal(err, 'Error: terminal went away\nError: terminal went away\n');
  });
  it('keeps dashboard flags out of other commands so they still reach the API', async () => {
    const p = parseArgs(['get', '/api/rss-proxy', '--url', 'https://example.com/feed', '--port', '8080', '--theme', 'dark']);
    assert.deepEqual(p.params, { url: 'https://example.com/feed', port: '8080', theme: 'dark' });
    assert.equal(p.options.url, undefined);
    const io = collect();
    const { fetchImpl, calls } = stubFetch({ body: '{"ok":true}' });
    assert.equal(await run(['get', '/api/rss-proxy', '--url', 'https://example.com/feed'], { ...io, fetch: fetchImpl, env: {} }), 0);
    assert.equal(new URL(calls[0].url).searchParams.get('url'), 'https://example.com/feed');
  });
});
