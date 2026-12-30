'use strict';

// Counts the bytes each process exchanges with Upstash Redis, grouped by
// command and key family, so the Upstash bandwidth bill can be attributed.
// Upstash bills bytes in both directions and its REST responses are neither
// compressed nor length-prefixed, so the only way to size a read is to count
// the body as the caller consumes it.
//
// The meter wraps fetch. It never changes a request, and on any internal
// error it hands back the untouched response: accounting must not be able to
// break a Redis call.
//
// CJS so scripts/ais-relay.cjs can require() it and ESM/TS can import it.

const MAX_FAMILY_SEGMENTS = 4;
const MAX_ROWS = 400;
const OVERFLOW_ROW = 'other|other';

/** True for a key segment that names one record (a hash, id, date or URL) instead of a kind of record. */
function isRecordSegment(segment) {
  if (segment.length > 24) return true;
  if (/^\d{4}-\d{2}/.test(segment)) return true;
  if (/^\d{4,}$/.test(segment)) return true;
  if (/^[0-9a-f]{12,}$/i.test(segment)) return true;
  if (/^(user|org|sess|key)_/.test(segment)) return true;
  return /[/?=%@.]/.test(segment);
}

/**
 * The kind of key, with the per-record tail replaced by `*`:
 * `story:track:v1:<hash>` and every other story row count as `story:track:v1:*`.
 */
function keyFamily(key) {
  if (typeof key !== 'string' || key.length === 0) return 'none';
  // Bearer lookups happen before validation. Never depend on the caller
  // supplying a UUID or other recognizable credential format.
  if (key.startsWith('oauth:')) return 'oauth:*';
  if (key.startsWith('mcp-grant:')) return 'mcp-grant:*';
  // Short IDs and IPv6 groups look like ordinary words to isRecordSegment.
  // Drop them before they consume the per-report row budget.
  if (key.startsWith('rl:')) return 'rl:*';
  if (key.startsWith('aviation:status:')) return 'aviation:status:*';
  const aircraft = /^(military:aircraft:v[0-9]+):/.exec(key);
  if (aircraft) return `${aircraft[1]}:*`;
  const segments = key.split(':');
  const kept = [];
  for (const segment of segments) {
    if (kept.length === MAX_FAMILY_SEGMENTS || isRecordSegment(segment)) break;
    kept.push(segment);
  }
  if (kept.length === segments.length) return key;
  return kept.length === 0 ? '*' : `${kept.join(':')}:*`;
}

function utf8Bytes(text) {
  return new TextEncoder().encode(text).length;
}

/** The commands one REST call carries: `[[cmd, key, ...], ...]`, or null when it cannot be read. */
function commandsOf(path, body) {
  const route = path.replace(/^\/+|\/+$/g, '');
  if (route !== '' && route !== 'pipeline' && route !== 'multi-exec') {
    // Path form: /get/<key>, /set/<key>/<value>.
    return [route.split('/').map((part) => {
      try { return decodeURIComponent(part); } catch { return part; }
    })];
  }
  if (typeof body !== 'string') return null;
  let parsed;
  try { parsed = JSON.parse(body); } catch { return null; }
  if (!Array.isArray(parsed)) return null;
  const commands = route === '' ? [parsed] : parsed;
  return commands.every(Array.isArray) ? commands : null;
}

/** The key a command touches. A Lua call is `EVAL script numkeys key...`, so its key is the fourth item. */
function keyOf(command) {
  const name = String(command[0] || '').toUpperCase();
  if (name !== 'EVAL' && name !== 'EVALSHA' && name !== 'EVAL_RO') return command[1];
  return Number(command[2]) > 0 ? command[3] : undefined;
}

/**
 * @param {{ redisUrl: string | (() => string | undefined), fetchImpl: typeof fetch }} options
 * @returns {{ fetch: typeof fetch, wrapNodeHttp: (httpModule: { request: Function }) => { request: Function }, drain: () => Array<Record<string, string | number>> }}
 *   `fetch` meters calls to `redisUrl` and passes every other call through.
 *   `drain` returns the totals since the last drain and resets them.
 */
function createRedisByteMeter({ redisUrl, fetchImpl }) {
  // `redisUrl` may be a function: a seeder loads its credentials after this
  // module starts, so the URL is read when a call is made.
  let originSource = null;
  let redisOrigin = null;
  function currentOrigin() {
    const source = typeof redisUrl === 'function' ? redisUrl() : redisUrl;
    if (source !== originSource) {
      originSource = source;
      try { redisOrigin = new URL(String(source)).origin; } catch { redisOrigin = null; }
    }
    return redisOrigin;
  }

  // The REST path of a call to Redis, or null for any other host. Compared by
  // origin, so a base URL that spells out its default port matches a URL that
  // dropped it.
  function redisPathOf(input) {
    const redisOrigin = currentOrigin();
    if (!redisOrigin) return null;
    try {
      const url = input instanceof URL ? input : new URL(typeof input === 'string' ? input : input.url);
      return url.origin === redisOrigin ? url.pathname : null;
    } catch {
      return null;
    }
  }
  /** @type {Map<string, { calls: number, commands: number, reqBytes: number, resBytes: number }>} */
  let rows = new Map();

  function rowFor(name) {
    let row = rows.get(name);
    if (!row) {
      // Bounded: a caller-shaped key that defeats keyFamily lands in one row.
      if (rows.size >= MAX_ROWS && name !== OVERFLOW_ROW) return rowFor(OVERFLOW_ROW);
      row = { calls: 0, commands: 0, reqBytes: 0, resBytes: 0 };
      rows.set(name, row);
    }
    return row;
  }

  /** Splits one call across its (command, family) groups, by argument size. */
  function sharesOf(path, body) {
    const text = typeof body === 'string' ? body : null;
    const commands = commandsOf(path, text);
    const reqBytes = text !== null ? utf8Bytes(text) : Number(body && body.byteLength) || 0;
    if (!commands || commands.length === 0) {
      return { shares: [{ name: 'unparsed|unparsed', commands: 1, bytes: reqBytes }] };
    }
    const groups = new Map();
    let total = 0;
    for (const command of commands) {
      const name = `${String(command[0] || 'none').toUpperCase()}|${keyFamily(keyOf(command))}`;
      // Only mixed requests need relative sizes. Include JSON escaping and
      // UTF-8 expansion without re-encoding large single-command writes.
      const weight = commands.length === 1 ? 1 : utf8Bytes(JSON.stringify(command));
      const group = groups.get(name) || { name, commands: 0, weight: 0 };
      group.commands += 1;
      group.weight += weight;
      groups.set(name, group);
      total += weight;
    }
    // Round cumulative boundaries so the groups sum to the actual body,
    // including the outer brackets, separators and any whitespace.
    let cumulative = 0;
    let assigned = 0;
    const shares = [...groups.values()].map((group) => {
      cumulative += group.weight;
      const boundary = Math.round(reqBytes * cumulative / total);
      const bytes = boundary - assigned;
      assigned = boundary;
      return { name: group.name, commands: group.commands, bytes };
    });
    return { shares, commandCount: commands.length };
  }

  /** Counts one call's request; null when the call cannot be accounted. */
  function recordRequest(path, body) {
    try {
      const call = sharesOf(path, body);
      call.shares.forEach((share, index) => {
        const row = rowFor(share.name);
        if (index === 0) row.calls += 1;
        row.commands += share.commands;
        row.reqBytes += share.bytes;
      });
      return call;
    } catch {
      return null;
    }
  }

  // A read returns one result per command, so the response is split by
  // command count. That is exact only when every command in the call belongs
  // to one (command, family) group; a mixed pipeline is an even split, and a
  // multi-key command such as MGET is filed under its first key.
  function recordResponseBytes(call, byteLength) {
    if (call.shares.length === 1) {
      rowFor(call.shares[0].name).resBytes += byteLength;
      return;
    }
    // Assign one byte per command in rounds. Carry the position across
    // chunks so a stream of single bytes splits exactly like a single body.
    const previous = call.remainder || 0;
    const available = previous + byteLength;
    const rounds = Math.floor(available / call.commandCount);
    call.remainder = available % call.commandCount;
    let offset = 0;
    for (const share of call.shares) {
      const before = Math.min(share.commands, Math.max(0, previous - offset));
      const after = Math.min(share.commands, Math.max(0, call.remainder - offset));
      rowFor(share.name).resBytes += rounds * share.commands + after - before;
      offset += share.commands;
    }
  }

  /**
   * The same accounting for callers that use node:http(s) instead of fetch.
   * Returns a stand-in for the module whose request() is metered.
   */
  function wrapNodeHttp(httpModule) {
    return {
      request(url, ...rest) {
        const req = httpModule.request(url, ...rest);
        try {
          const path = redisPathOf(url);
          if (path === null) return req;
          const sent = [];
          let call = null;
          const keep = (chunk) => {
            if (typeof chunk === 'string' || Buffer.isBuffer(chunk)) sent.push(String(chunk));
          };
          const { write, end } = req;
          req.write = function meteredWrite(chunk, ...args) {
            keep(chunk);
            return write.call(this, chunk, ...args);
          };
          req.end = function meteredEnd(chunk, ...args) {
            keep(chunk);
            call = recordRequest(path, sent.length > 0 ? sent.join('') : null);
            // The request can outlive the upload while Redis replies. Keep
            // only the accounting result in its closures during that wait.
            sent.length = 0;
            return end.call(this, chunk, ...args);
          };
          req.on('response', (response) => {
            response.on('data', (chunk) => {
              if (call) recordResponseBytes(call, typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length);
            });
          });
        } catch { /* accounting must not break the request */ }
        return req;
      },
    };
  }

  function meteredFetch(input, init) {
    const path = redisPathOf(input);
    if (path === null) return fetchImpl(input, init);

    const call = recordRequest(path, init ? init.body : null);
    const pending = fetchImpl(input, init);
    if (!call) return pending;
    return pending.then((response) => {
      try {
        if (!response.body || typeof TransformStream !== 'function') return response;
        // Allow small write acknowledgements to flow even for status-only
        // callers. Backpressure resumes at 1 KiB (plus at most one chunk).
        const counted = response.body.pipeThrough(new TransformStream({
          transform(chunk, controller) {
            recordResponseBytes(call, chunk.byteLength);
            controller.enqueue(chunk);
          },
        }, undefined, { highWaterMark: 1024, size: (chunk) => chunk.byteLength }));
        return new Response(counted, { status: response.status, statusText: response.statusText, headers: response.headers });
      } catch {
        return response;
      }
    });
  }

  function drain() {
    const drained = rows;
    rows = new Map();
    return [...drained.entries()].map(([name, row]) => {
      const [command, family] = name.split('|');
      return {
        redis_command: command,
        key_family: family,
        calls: row.calls,
        commands: row.commands,
        redis_req_bytes: Math.round(row.reqBytes),
        redis_res_bytes: row.resBytes,
      };
    });
  }

  return { fetch: meteredFetch, wrapNodeHttp, drain };
}

let installed = null;

/**
 * Meters every Upstash call this process makes by replacing globalThis.fetch.
 * A second call returns the first meter. Returns null, and installs nothing,
 * when REDIS_BYTE_METER=0. UPSTASH_REDIS_REST_URL is read per call, so it may
 * be set after this runs.
 */
function installRedisByteMeter() {
  if (installed) return installed;
  if (process.env.REDIS_BYTE_METER === '0') return null;
  const original = globalThis.fetch;
  installed = createRedisByteMeter({
    redisUrl: () => process.env.UPSTASH_REDIS_REST_URL,
    fetchImpl: (input, init) => original(input, init),
  });
  globalThis.fetch = installed.fetch;
  return installed;
}

/** Usage events for the wm_api_usage dataset, one per (command, family) with traffic. */
function buildRedisByteEvents(rows, source) {
  const now = new Date().toISOString();
  return rows
    .filter((row) => row.redis_req_bytes > 0 || row.redis_res_bytes > 0)
    .map((row) => ({ _time: now, event_type: 'redis_bytes', ...source, ...row }));
}

module.exports = { keyFamily, createRedisByteMeter, installRedisByteMeter, buildRedisByteEvents };
