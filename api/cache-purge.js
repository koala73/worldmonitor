import { getCorsHeaders } from './_cors.js';
import { jsonResponse } from './_json-response.js';
import { timingSafeEqualSecret } from './_crypto.js';
// @ts-expect-error — JS module, no declaration file
import { getRedisCredentials } from './_upstash-json.js';

export const config = { runtime: 'edge' };

const MAX_EXPLICIT_KEYS = 20;
const MAX_PATTERNS = 3;
const MAX_DELETIONS = 200;
const MAX_SCAN_ITERATIONS = 5;

// Never purgeable, by key or pattern. Besides rate-limit counters, this is the
// OAuth and connector auth state: deleting it is not a cache refresh but a
// token revocation (or a replay-protection reset), so a leaked relay secret
// must not be able to log every MCP client out.
// `internal-mcp-replay:` holds the nonces that make a signed internal-MCP
// request single-use (server/gateway.ts), so purging it re-opens the replay
// window. `webhook:` holds customers' shipping webhook subscriptions and their
// signing secrets (server/worldmonitor/shipping/v2/webhook-shared.ts); that is
// durable tenant data, not a cache.
const BLOCKLIST_PREFIXES = [
  'rl:', '__', 'oauth:', 'mcp-grant:', 'wm:slack:oauth:', 'wm:discord:oauth:',
  'internal-mcp-replay:', 'webhook:', 'desktop-auth:',
];
const DURABLE_DATA_PREFIXES = ['military:bases:', 'conflict:iran-events:', 'conflict:ucdp-events:'];

function getKeyPrefix() {
  const env = process.env.VERCEL_ENV;
  if (!env || env === 'production') return '';
  const sha = process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 8) || 'dev';
  return `${env}:${sha}:`;
}

// Strip any deployment prefixes getKeyPrefix() writes, so another
// deployment's keys are judged by their logical name.
function logicalKey(key) {
  return key.replace(/^(?:(?:preview|development):[^:]+:)+/, '');
}

function isBlocklisted(key) {
  return BLOCKLIST_PREFIXES.some(p => logicalKey(key).startsWith(p));
}

function isDurableData(key) {
  return DURABLE_DATA_PREFIXES.some(p => logicalKey(key).startsWith(p));
}

async function redisPipeline(commands) {
  const creds = getRedisCredentials();
  if (!creds) throw new Error('Redis not configured');
  const resp = await fetch(`${creds.url}/pipeline`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${creds.token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'worldmonitor-edge/1.0',
    },
    body: JSON.stringify(commands),
    signal: AbortSignal.timeout(10_000),
  });
  if (!resp.ok) throw new Error(`Redis pipeline HTTP ${resp.status}`);
  return resp.json();
}

async function redisScan(pattern, maxIterations) {
  const creds = getRedisCredentials();
  if (!creds) throw new Error('Redis not configured');
  const keys = [];
  let cursor = '0';
  let truncated = false;

  for (let i = 0; i < maxIterations; i++) {
    const resp = await fetch(
      `${creds.url}/scan/${encodeURIComponent(cursor)}/MATCH/${encodeURIComponent(pattern)}/COUNT/100`,
      {
        headers: { Authorization: `Bearer ${creds.token}`, 'User-Agent': 'worldmonitor-edge/1.0' },
        signal: AbortSignal.timeout(5_000),
      }
    );
    if (!resp.ok) throw new Error(`Redis SCAN HTTP ${resp.status}`);
    const data = await resp.json();
    if (!Array.isArray(data?.result) || data.result.length < 2) {
      throw new Error('Redis SCAN returned malformed response');
    }
    const [nextCursor, batch] = data.result;
    if (Array.isArray(batch) && batch.length) keys.push(...batch);
    cursor = String(nextCursor);
    if (cursor === '0') break;
    if (i === maxIterations - 1) truncated = true;
  }

  return { keys, truncated };
}

export default async function handler(req) {
  const corsHeaders = getCorsHeaders(req, 'POST, OPTIONS');

  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405, { ...corsHeaders, Allow: 'POST, OPTIONS' });
  }

  const auth = req.headers.get('authorization') || '';
  const secret = process.env.RELAY_SHARED_SECRET;
  if (!secret || !(await timingSafeEqualSecret(auth, `Bearer ${secret}`))) {
    return jsonResponse({ error: 'Unauthorized' }, 401, corsHeaders);
  }

  let body;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: 'Invalid JSON body' }, 422, corsHeaders);
  }

  const { keys: explicitKeys, patterns, dryRun = false } = body || {};
  const hasKeys = Array.isArray(explicitKeys) && explicitKeys.length > 0;
  const hasPatterns = Array.isArray(patterns) && patterns.length > 0;

  if (!hasKeys && !hasPatterns) {
    return jsonResponse({ error: 'At least one of "keys" or "patterns" required' }, 422, corsHeaders);
  }

  if (hasKeys && explicitKeys.length > MAX_EXPLICIT_KEYS) {
    return jsonResponse({ error: `"keys" exceeds max of ${MAX_EXPLICIT_KEYS}` }, 422, corsHeaders);
  }

  if (hasPatterns && patterns.length > MAX_PATTERNS) {
    return jsonResponse({ error: `"patterns" exceeds max of ${MAX_PATTERNS}` }, 422, corsHeaders);
  }

  if (hasPatterns) {
    for (const p of patterns) {
      if (typeof p !== 'string' || !p.endsWith('*') || p === '*') {
        return jsonResponse({ error: `Invalid pattern "${p}": must end with "*" and cannot be bare "*"` }, 422, corsHeaders);
      }
    }
  }

  const prefix = getKeyPrefix();
  const allKeys = new Set();
  let truncated = false;

  if (hasKeys) {
    for (const k of explicitKeys) {
      if (typeof k !== 'string' || !k) continue;
      if (isBlocklisted(k)) continue;
      allKeys.add(k);
    }
  }

  const ip = req.headers.get('x-real-ip') || req.headers.get('cf-connecting-ip') || 'unknown';
  const ts = new Date().toISOString();

  if (hasPatterns) {
    try {
      for (const p of patterns) {
        const prefixedPattern = prefix ? `${prefix}${p}` : p;
        const scan = await redisScan(prefixedPattern, MAX_SCAN_ITERATIONS);
        if (scan.truncated) truncated = true;
        for (const rawKey of scan.keys) {
          const unprefixed = prefix && rawKey.startsWith(prefix) ? rawKey.slice(prefix.length) : rawKey;
          if (isBlocklisted(unprefixed)) continue;
          if (isDurableData(unprefixed)) continue;
          allKeys.add(unprefixed);
        }
      }
    } catch (err) {
      console.log('[cache-purge]', { mode: 'purge-error', matched: allKeys.size, error: err.message, ip, ts });
      return jsonResponse({ error: 'Redis scan failed' }, 502, corsHeaders);
    }
  }

  const keyList = [...allKeys].slice(0, MAX_DELETIONS);
  if (keyList.length < allKeys.size) truncated = true;

  if (dryRun) {
    console.log('[cache-purge]', { mode: 'dry-run', matched: keyList.length, deleted: 0, truncated, dryRun: true, ip, ts });
    return jsonResponse({ matched: keyList.length, deleted: 0, keys: keyList, dryRun: true, truncated }, 200, corsHeaders);
  }

  if (keyList.length === 0) {
    console.log('[cache-purge]', { mode: 'purge', matched: 0, deleted: 0, truncated, dryRun: false, ip, ts });
    return jsonResponse({ matched: 0, deleted: 0, keys: [], dryRun: false, truncated }, 200, corsHeaders);
  }

  let deleted = 0;
  try {
    const commands = keyList.map(k => ['DEL', prefix ? `${prefix}${k}` : k]);
    const results = await redisPipeline(commands);
    if (!Array.isArray(results) || results.length !== commands.length) {
      throw new Error('Redis pipeline returned malformed response');
    }
    for (const r of results) {
      if (!r || typeof r !== 'object' || r.error) {
        throw new Error(`Redis pipeline command failed: ${r?.error || 'malformed entry'}`);
      }
      deleted += Number(r.result) || 0;
    }
  } catch (err) {
    console.log('[cache-purge]', { mode: 'purge-error', matched: keyList.length, error: err.message, ip, ts });
    return jsonResponse({ error: 'Redis pipeline failed' }, 502, corsHeaders);
  }

  console.log('[cache-purge]', { mode: 'purge', matched: keyList.length, deleted, truncated, dryRun: false, ip, ts });
  return jsonResponse({ matched: keyList.length, deleted, keys: keyList, dryRun: false, truncated }, 200, corsHeaders);
}
