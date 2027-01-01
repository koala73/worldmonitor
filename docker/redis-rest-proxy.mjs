#!/usr/bin/env node
/**
 * Upstash-compatible Redis REST proxy.
 * Translates REST URL paths to raw Redis commands via redis npm package.
 *
 * Supports:
 *   GET  /{command}/{arg1}/{arg2}/...  → Redis command
 *   POST /                            → JSON body ["COMMAND", "arg1", ...]
 *   POST /pipeline                    → JSON body [["CMD1",...], ["CMD2",...]]
 *   POST /multi-exec                  → JSON body [["CMD1",...], ["CMD2",...]]
 *
 * Env:
 *   REDIS_URL           - Redis connection string (default: redis://redis:6379)
 *   SRH_TOKEN           - Required bearer token (nonempty visible ASCII, no spaces)
 *   PORT                - Listen port (default: 80)
 *   SRH_MAX_BODY_BYTES  - Max request body size (default: 16777216 / 16 MB)
 */

import http from 'node:http';
import crypto from 'node:crypto';
import { createClient } from 'redis';

const REDIS_URL = process.env.SRH_CONNECTION_STRING || process.env.REDIS_URL || 'redis://redis:6379';
const TOKEN = process.env.SRH_TOKEN || '';
const PORT = parseInt(process.env.PORT || '80', 10);
// All interfaces by default: inside Docker the container network is the
// boundary and compose publishes only 127.0.0.1:8079. A native install has no
// such boundary, so it sets SRH_BIND_HOST=127.0.0.1.
const BIND_HOST = (process.env.SRH_BIND_HOST || '').trim() || '0.0.0.0';

// Reject unusable HTTP credentials before creating a Redis client or listener.
if (!/^[\x21-\x7e]+$/.test(TOKEN)) {
  throw new Error('SRH_TOKEN must contain only visible ASCII characters without spaces');
}

// Redact userinfo before a connection string ever reaches stdout — REDIS_URL
// carries the Redis password (SRH_CONNECTION_STRING: redis://:<password>@host:port)
// and docker logs are readable by anyone with docker/compose access.
function maskRedisUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.password) parsed.password = '***';
    if (parsed.username) parsed.username = '***';
    return parsed.toString();
  } catch {
    return '<unparsable redis URL>';
  }
}

const client = createClient({ url: REDIS_URL });
client.on('error', (err) => console.error('Redis error:', err.message));
await client.connect();
console.log(`Connected to Redis at ${maskRedisUrl(REDIS_URL)}`);

// Compare BYTE lengths, not String.length. String.length counts UTF-16 code
// units while timingSafeEqual compares bytes, and Node parses header values as
// latin1 — so `Bearer aaa…<0xFF>` matches TOKEN.length while Buffer.from() makes
// it one byte longer, and timingSafeEqual throws RangeError
// ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH. That throw happens above the request
// handler's try block, so it became an unhandled rejection and Node exited:
// one unauthenticated request killed the container. Verified on node 24.
function checkAuth(req) {
  if (!TOKEN) return false;
  const auth = req.headers.authorization || '';
  const prefix = 'Bearer ';
  if (!auth.startsWith(prefix)) return false;
  const provided = Buffer.from(auth.slice(prefix.length));
  const expected = Buffer.from(TOKEN);
  if (provided.length !== expected.length) return false;
  return crypto.timingSafeEqual(provided, expected);
}

// Command safety: allowlist of expected Redis commands.
// Blocks dangerous operations like FLUSHALL, CONFIG SET, EVAL, DEBUG, SLAVEOF.
const ALLOWED_COMMANDS = new Set([
  'GET', 'GETDEL', 'SET', 'DEL', 'MGET', 'MSET', 'SCAN',
  // EXPIREAT sets the same TTL EXPIRE does, from an absolute time. The air
  // traffic series pins each day hash to day end plus its retention.
  'TTL', 'EXPIRE', 'EXPIREAT', 'PEXPIRE', 'EXISTS', 'TYPE',
  'HGET', 'HSET', 'HSETNX', 'HINCRBY', 'HDEL', 'HGETALL', 'HSCAN', 'HMGET', 'HMSET', 'HKEYS', 'HVALS', 'HEXISTS', 'HLEN',
  'LPUSH', 'RPUSH', 'LPOP', 'RPOP', 'LRANGE', 'LLEN', 'LTRIM', 'LREM',
  'SADD', 'SREM', 'SMEMBERS', 'SISMEMBER', 'SCARD',
  // SSCAN is key-scoped set iteration; SMEMBERS already dumps the same set.
  'SSCAN',
  // ZREMRANGEBY* are the retention trims (#7087 accumulator + forecast-evidence
  // prune, resilience 30-day history trim). Without them a self-hosted install
  // answers the prune with a per-command error inside an HTTP 200 pipeline, so
  // the caller only sees `*_confirmed=false` and the ZSET grows without bound.
  'ZADD', 'ZREM', 'ZRANGE', 'ZRANGEBYSCORE', 'ZREMRANGEBYSCORE', 'ZREMRANGEBYRANK',
  'ZREVRANGE', 'ZREVRANGEBYSCORE', 'ZSCORE', 'ZCARD', 'ZRANDMEMBER',
  // COPY is key-scoped (replay-digest-cooldown snapshots one key to another);
  // it reaches no state the already-allowed GET+SET pair cannot.
  'COPY',
  'GEOADD', 'GEOSEARCH', 'GEOPOS', 'GEODIST',
  'INCR', 'DECR', 'INCRBY', 'DECRBY',
  'PING', 'ECHO', 'INFO', 'DBSIZE',
  'PUBLISH',
  'SETNX', 'SETEX', 'PSETEX', 'GETSET',
  'APPEND', 'STRLEN',
  // GETRANGE returns part of what GET already returns. The bundle runner reads
  // only the envelope header with it.
  'GETRANGE',
]);

// EVAL stays blocked as a class — arbitrary server-side Lua is exactly what
// the allowlist exists to prevent. The handlers below need atomic last-good
// replacement, fenced story-alias publication, and MCP quota reservation.
// The only sound way to allow them through a command allowlist is to pin the
// exact script text.
//
// PINNED COPY of shared/digest-lastgood-publish-script.mjs. This image
// bundles only this file, so it cannot import the shared module — a parity
// test (tests/digest-lastgood.test.mts) asserts the two stay byte-identical.
// Change them together or that test goes red.
const DIGEST_LASTGOOD_PUBLISH_SCRIPT = [
  'local revoked = {}',
  "for _, url in ipairs(redis.call('SMEMBERS', KEYS[2])) do revoked[url] = true end",
  'local exempt = {}',
  'if ARGV[11] and ARGV[11] ~= \'\' then',
  '  local okExempt, exemptList = pcall(cjson.decode, ARGV[11])',
  "  if okExempt and type(exemptList) == 'table' then",
  "    for _, name in ipairs(exemptList) do if type(name) == 'string' then exempt[name] = true end end",
  '  end',
  'end',
  "local fingerprint = ARGV[12] and string.match(ARGV[12], '^[a-z0-9]+$') or nil",
  'local function countData(data)',
  "  if type(data) ~= 'table' or type(data.categories) ~= 'table' then return nil end",
  '  local categories = 0',
  '  local total = 0',
  '  local items = 0',
  '  for name, bucket in pairs(data.categories) do',
  '    total = total + 1',
  '    if not exempt[name] then categories = categories + 1 end',
  "    if type(bucket) == 'table' and type(bucket.items) == 'table' then",
  '      for _, item in ipairs(bucket.items) do',
  "        local isRevoked = type(item) == 'table' and type(item.link) == 'string' and revoked[item.link]",
  '        if not isRevoked then items = items + 1 end',
  '      end',
  '    end',
  '  end',
  '  return { categories = categories, total = total, items = items }',
  'end',
  'local okCandidate, candidateData = pcall(cjson.decode, ARGV[5])',
  'local candidate = nil',
  'if okCandidate then candidate = countData(candidateData) end',
  'if not candidate or candidate.total < 1 or candidate.items < 1 then return -1 end',
  'local canonicalRaw = nil',
  "if KEYS[4] then canonicalRaw = redis.call('GET', KEYS[4]) end",
  'local function rejectNarrower()',
  `  local attempt = '{"ts":' .. ARGV[1] .. ',"outcome":"gate-held"}'`,
  "  redis.call('SET', KEYS[3], attempt, 'EX', ARGV[10])",
  "  if KEYS[4] and not canonicalRaw then redis.call('SET', KEYS[4], '\"__WM_NEG__\"', 'EX', ARGV[9]) end",
  '  return 0',
  'end',
  'local function isNarrower(nextData, currentData)',
  '  return nextData.categories < currentData.categories or nextData.items * 100 < currentData.items * 80',
  'end',
  'local function isLiveCanonicalClock(value)',
  "  if type(value) ~= 'string' then return false end",
  "  local year, month, day, hour, minute, second = string.match(value, '^(%d%d%d%d)%-(%d%d)%-(%d%d)T(%d%d):(%d%d):(%d%d)%.%d%d%dZ$')",
  '  if not year then return false end',
  '  year, month, day = tonumber(year), tonumber(month), tonumber(day)',
  '  hour, minute, second = tonumber(hour), tonumber(minute), tonumber(second)',
  '  if month < 1 or month > 12 or hour > 23 or minute > 59 or second > 59 then return false end',
  '  local leap = year % 4 == 0 and (year % 100 ~= 0 or year % 400 == 0)',
  '  local monthDays = { 31, leap and 29 or 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31 }',
  '  if day < 1 or day > monthDays[month] then return false end',
  '  return value >= ARGV[7] and value <= ARGV[8]',
  'end',
  'local carriedPeak, carriedPeakAt = nil, nil',
  'local catalogChanged = false',
  "local currentRaw = redis.call('GET', KEYS[1])",
  'if currentRaw then',
  '  local okCurrent, snapshot = pcall(cjson.decode, currentRaw)',
  "  if okCurrent and type(snapshot) == 'table' then",
  "    catalogChanged = fingerprint ~= nil and type(snapshot.catalogFingerprint) == 'string' and snapshot.catalogFingerprint ~= fingerprint",
  '    local current = countData(snapshot.data)',
  '    if current and not catalogChanged then',
  '      local delta = tonumber(ARGV[1]) - (tonumber(snapshot.acceptedAt) or 0)',
  '      local live = delta >= 0 and delta <= tonumber(ARGV[2])',
  '      if live then',
  '        local peak, peakAt = current.items, tonumber(snapshot.acceptedAt) or 0',
  '        local storedPeak, storedPeakAt = tonumber(snapshot.peakItemCount), tonumber(snapshot.peakAt) or 0',
  '        local peakDelta = tonumber(ARGV[1]) - storedPeakAt',
  '        local peakLive = storedPeak and peakDelta >= 0 and peakDelta <= tonumber(ARGV[2])',
  '        if peakLive and tonumber(snapshot.itemCount) == current.items and storedPeak > peak then',
  '          peak, peakAt = storedPeak, storedPeakAt',
  '        end',
  '        if isNarrower(candidate, { categories = current.categories, items = peak }) then return rejectNarrower() end',
  '        if peak > candidate.items then carriedPeak, carriedPeakAt = peak, peakAt end',
  '      end',
  '    end',
  '  end',
  'end',
  'if KEYS[4] and not catalogChanged then',
  '  if canonicalRaw then',
  '    local okCanonical, canonicalData = pcall(cjson.decode, canonicalRaw)',
  "    if okCanonical and type(canonicalData) == 'table' then",
  '      local currentCanonical = countData(canonicalData)',
  '      local live = isLiveCanonicalClock(canonicalData.generatedAt)',
  '      local usable = currentCanonical and currentCanonical.total >= 1 and currentCanonical.items >= 1',
  '      if live and usable and isNarrower(candidate, currentCanonical) then return rejectNarrower() end',
  '    end',
  '  end',
  'end',
  // String-splice, never cjson.encode: ARGV[5] must reach Redis unchanged.
  // '%.0f' rather than '%d': Redis ships Lua 5.1 (where a float coerces) but
  // 5.3+ rejects '%d' on a non-integer-representable number, and tonumber on
  // a string yields a float. '%.0f' is exact for every ms timestamp and count
  // we produce, and behaves identically on both.
  "local stored = '{\"acceptedAt\":' .. string.format('%.0f', tonumber(ARGV[3]) or 0)",
  "  .. ',\"categoryCount\":' .. string.format('%.0f', candidate.categories)",
  "  .. ',\"itemCount\":' .. string.format('%.0f', candidate.items)",
  "  .. ',\"peakItemCount\":' .. string.format('%.0f', carriedPeak or candidate.items)",
  "  .. ',\"peakAt\":' .. string.format('%.0f', carriedPeakAt or tonumber(ARGV[3]) or 0)",
  "  .. (fingerprint and (',\"catalogFingerprint\":\"' .. fingerprint .. '\"') or '')",
  '  .. \',"data":\' .. ARGV[5] .. \'}\'',
  "redis.call('SET', KEYS[1], stored, 'EX', ARGV[4])",
  "if KEYS[4] then redis.call('SET', KEYS[4], ARGV[5], 'EX', ARGV[6]) end",
  'return 1',
].join('\n');

// PINNED COPY of shared/story-alias-publish-script.mjs. The script verifies
// a short publication-lease token inside Redis before it writes any aliases,
// so a delayed older Edge request cannot overwrite a newer alias cohort.
const STORY_ALIAS_PUBLISH_SCRIPT = [
  "if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end",
  'for index = 2, #KEYS do',
  "  redis.call('SET', KEYS[index], ARGV[2], 'EX', ARGV[3])",
  'end',
  'return 1',
].join('\n');

// PINNED COPY of shared/story-alias-publish-script.mjs. Upgrade the proxy
// before the digest writer. Older writers still use the single-cohort script.
const STORY_ALIAS_SINGLETONS_SCRIPT = [
  'local n = #KEYS',
  "if n < 3 or n > 33 or #ARGV ~= n+1 or ARGV[1] == '' then return 0 end",
  'local ttl = ARGV[n+1]',
  "if #ttl > 9 or not ttl:match('^[1-9]%d*$') then return 0 end",
  "local prefix = KEYS[1]:match('^(.*)story:alias:publish%-lock:v1$')",
  "if not prefix or redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end",
  "local base = prefix .. 'story:alias:v1:'",
  'for i = 2, n do',
  "  if KEYS[i]:sub(1, #base) ~= base or #KEYS[i] == #base or ARGV[i] == '' then return 0 end",
  'end',
  'for i = 2, n do',
  "  redis.call('SET', KEYS[i], ARGV[i], 'EX', ttl)",
  'end',
  'return 1',
].join('\n');

// PINNED COPY of shared/rss-feed-renew-script.mjs. A 304 renews a cached feed
// parse only while Redis still holds that parse, so a delayed refresh cannot
// put an older entry back over a newer parse and its country pool.
const RSS_FEED_RENEW_SCRIPT = [
  "local current = redis.call('GET', KEYS[1])",
  'if not current then return 0 end',
  'local ok, entry = pcall(cjson.decode, current)',
  "if not ok or type(entry) ~= 'table' or entry.parsedAt ~= tonumber(ARGV[1]) then return 0 end",
  "redis.call('SET', KEYS[1], ARGV[2], 'PXAT', ARGV[3])",
  'return 1',
].join('\n');

// PINNED COPY of shared/mcp-quota-reserve-script.mjs. The script atomically
// reserves a Pro MCP daily-quota slot, rolls back only the rejecting request,
// and — when the caller enables the clamp via ARGV[4] — clamps failed-rollback
// residue without dropping below a higher successful same-day allowance.
// Regenerate this block from the source array literal; do not hand-edit it.
const MCP_QUOTA_RESERVE_SCRIPT = [
  'local ttl = tonumber(ARGV[2])',
  'local weight = tonumber(ARGV[3])',
  'if weight == nil or weight < 1 then weight = 1 end',
  'local clamp_enabled = tonumber(ARGV[4]) ~= 0',
  "local n = redis.call('INCRBY', KEYS[1], weight)",
  'if ttl ~= nil and ttl > 0 then',
  "  redis.call('EXPIRE', KEYS[1], ttl)",
  'end',
  '',
  'local function read_floor()',
  "  local raw = redis.call('GET', KEYS[2])",
  "  if raw == false or raw == nil or raw == '' then return nil end",
  '  return tonumber(raw)',
  'end',
  '',
  'local function write_floor(value)',
  "  redis.call('SET', KEYS[2], value)",
  '  if ttl ~= nil and ttl > 0 then',
  "    redis.call('EXPIRE', KEYS[2], ttl)",
  '  end',
  'end',
  '',
  'local function remember_success(limit)',
  '  local seen = read_floor()',
  '  if seen == -1 then return end',
  '  if seen == nil or limit > seen then',
  '    write_floor(limit)',
  '  end',
  'end',
  '',
  'local limit_raw = ARGV[1]',
  "if limit_raw == nil or limit_raw == false or limit_raw == '' then",
  '  write_floor(-1)',
  '  return {1, n}',
  'end',
  '',
  'local limit = tonumber(limit_raw)',
  'if limit == nil or limit < 0 then',
  "  redis.call('DECRBY', KEYS[1], weight)",
  '  return {-1, 0}',
  'end',
  '',
  'if n <= limit then',
  '  remember_success(limit)',
  '  return {1, n}',
  'end',
  '',
  "n = redis.call('DECRBY', KEYS[1], weight)",
  'if clamp_enabled then',
  '  local seen = read_floor()',
  '  if seen ~= -1 then',
  '    local clamp_to = limit',
  '    if seen ~= nil and seen > clamp_to then clamp_to = seen end',
  '    if n > clamp_to then',
  "      redis.call('SET', KEYS[1], clamp_to)",
  '      if ttl ~= nil and ttl > 0 then',
  "        redis.call('EXPIRE', KEYS[1], ttl)",
  '      end',
  '      n = clamp_to',
  '    end',
  '  end',
  'end',
  'return {0, n}',
].join('\n');

// The proxy allowlists EVAL by exact script text, so this must match scripts/lib/x-post-budget.cjs.
const X_POST_BUDGET_RESERVE_SCRIPT = [
  'local requested = tonumber(ARGV[1])',
  'local coverageTotal = tonumber(ARGV[2]) or 0',
  'local dailyLimit = tonumber(ARGV[3])',
  'local monthlyLimit = tonumber(ARGV[4])',
  'local coverageUnit = tonumber(ARGV[9]) or 0',
  'local hasCoverageUnit = ARGV[10] == "1"',
  'local hasReceipt = ARGV[11] == "1"',
  'local coverageModel = ARGV[12] or ""',
  'local deadlineMs = tonumber(ARGV[13]) or 0',
  'local dayUsed = tonumber(redis.call("get", KEYS[1]) or "0")',
  'local monthUsed = tonumber(redis.call("get", KEYS[2]) or "0")',
  'local coverageRaw = redis.call("get", KEYS[5])',
  'local coverageHeld = tonumber(coverageRaw or "0") or 0',
  'local coverageModelRaw = redis.call("get", KEYS[9])',
  'local ownReservation = redis.call("get", KEYS[3])',
  'if ownReservation ~= false and string.match(ownReservation, "^settled:") then return {0, dayUsed, monthUsed, 3, coverageHeld, ""} end',
  'local isReplay = ownReservation == ARGV[1]',
  'if hasReceipt and not isReplay then',
  '  local pendingReceipt = redis.call("get", KEYS[7])',
  '  if pendingReceipt ~= false then return {0, dayUsed, monthUsed, 4, coverageHeld, pendingReceipt} end',
  '  if redis.call("exists", KEYS[8]) == 1 then return {0, dayUsed, monthUsed, 5, coverageHeld, ""} end',
  'end',
  'if deadlineMs > 0 then',
  '  local serverTime = redis.call("time")',
  '  local serverNowMs = (tonumber(serverTime[1]) * 1000) + math.floor(tonumber(serverTime[2]) / 1000)',
  '  if serverNowMs >= deadlineMs then return {0, dayUsed, monthUsed, 7, coverageHeld, ""} end',
  'end',
  'if isReplay then return {1, dayUsed, monthUsed, 0, coverageHeld, ""} end',
  'local coverageEffectiveHeld = coverageHeld',
  'local coverageShouldWrite = false',
  'local hasCoverageState = coverageRaw ~= false or coverageModelRaw ~= false',
  'if hasCoverageState then',
  '  if (coverageRaw == false) ~= (coverageModelRaw == false) then return {0, dayUsed, monthUsed, 6, coverageHeld, ""} end',
  '  local canonicalHeld = coverageRaw == "0" or string.match(coverageRaw, "^[1-9]%d*$") ~= nil',
  '  local storedTotalRaw = string.match(coverageModelRaw, "^fixed%-slots%-v1:([1-9]%d*)$")',
  '  local storedTotal = tonumber(storedTotalRaw)',
  '  if not canonicalHeld or storedTotal == nil or storedTotal > dailyLimit then return {0, dayUsed, monthUsed, 6, coverageHeld, ""} end',
  '  if coverageHeld > storedTotal then return {0, dayUsed, monthUsed, 6, coverageHeld, ""} end',
  '  if coverageTotal > 0 then',
  '    local requestedTotalRaw = string.match(coverageModel, "^fixed%-slots%-v1:([1-9]%d*)$")',
  '    local requestedTotal = tonumber(requestedTotalRaw)',
  '    if requestedTotal == nil or requestedTotal ~= coverageTotal or requestedTotal > dailyLimit or storedTotal < coverageTotal then return {0, dayUsed, monthUsed, 6, coverageHeld, ""} end',
  '    local spent = storedTotal - coverageHeld',
  '    if spent > coverageTotal then return {0, dayUsed, monthUsed, 6, coverageHeld, ""} end',
  '    coverageEffectiveHeld = coverageTotal - spent',
  '    coverageShouldWrite = storedTotal > coverageTotal',
  '  end',
  'elseif coverageTotal > 0 then',
  '  local requestedTotalRaw = string.match(coverageModel, "^fixed%-slots%-v1:([1-9]%d*)$")',
  '  local requestedTotal = tonumber(requestedTotalRaw)',
  '  if requestedTotal == nil or requestedTotal ~= coverageTotal or requestedTotal > dailyLimit then return {0, dayUsed, monthUsed, 6, coverageHeld, ""} end',
  '  coverageEffectiveHeld = coverageTotal',
  '  coverageShouldWrite = true',
  'end',
  'local coverageAccounted = hasCoverageUnit and redis.call("exists", KEYS[6]) == 1',
  'if coverageAccounted then return {0, dayUsed, monthUsed, 3, coverageHeld, ""} end',
  'if hasCoverageUnit and coverageEffectiveHeld < coverageUnit then return {0, dayUsed, monthUsed, 6, coverageHeld, ""} end',
  'local coverageAfter = coverageEffectiveHeld',
  'if hasCoverageUnit then coverageAfter = coverageEffectiveHeld - coverageUnit end',
  'local oncePerDay = ARGV[8] == "1"',
  'if oncePerDay and redis.call("exists", KEYS[4]) == 1 then return {0, dayUsed, monthUsed, 3, coverageHeld} end',
  'if dayUsed + requested + coverageAfter > dailyLimit then return {0, dayUsed, monthUsed, 1, coverageEffectiveHeld} end',
  'if monthUsed + requested + coverageAfter > monthlyLimit then return {0, dayUsed, monthUsed, 2, coverageEffectiveHeld} end',
  'dayUsed = redis.call("incrby", KEYS[1], requested)',
  'monthUsed = redis.call("incrby", KEYS[2], requested)',
  'redis.call("expireat", KEYS[1], tonumber(ARGV[5]))',
  'redis.call("expireat", KEYS[2], tonumber(ARGV[6]))',
  'if coverageShouldWrite or hasCoverageUnit then',
  '  redis.call("set", KEYS[5], coverageAfter, "EXAT", tonumber(ARGV[5]))',
  'end',
  'if coverageShouldWrite then',
  '  redis.call("set", KEYS[9], coverageModel, "EXAT", tonumber(ARGV[5]))',
  'end',
  'if hasCoverageUnit then',
  '  redis.call("set", KEYS[6], "1", "EXAT", tonumber(ARGV[5]))',
  'end',
  'redis.call("set", KEYS[3], requested, "EX", tonumber(ARGV[7]))',
  'if hasReceipt then redis.call("set", KEYS[8], KEYS[3], "EX", tonumber(ARGV[7])) end',
  'if oncePerDay then redis.call("set", KEYS[4], "done", "EXAT", tonumber(ARGV[5])) end',
  'return {1, dayUsed, monthUsed, 0, coverageAfter, ""}',
].join('\n');

const X_POST_BUDGET_SETTLE_SCRIPT = [
  'local actual = tonumber(ARGV[1])',
  'local hasReceiptScope = ARGV[3] == "1"',
  'local receiptJson = ARGV[4]',
  'local receiptHash = ARGV[5]',
  'local storeReceipt = ARGV[6] == "1"',
  'local dayUsed = tonumber(redis.call("get", KEYS[1]) or "0")',
  'local monthUsed = tonumber(redis.call("get", KEYS[2]) or "0")',
  'local coverageHeld = tonumber(redis.call("get", KEYS[4]) or "0") or 0',
  'local raw = redis.call("get", KEYS[3])',
  'if raw == false or raw == nil then return {0, dayUsed, monthUsed, 0, actual, coverageHeld} end',
  'local priorActual, priorHash = string.match(raw, "^settled:(%d+):([%x%-]+)$")',
  'if priorActual ~= nil then',
  '  priorActual = tonumber(priorActual)',
  '  if priorActual ~= actual or priorHash ~= receiptHash then return {-2, dayUsed, monthUsed, 0, priorActual, coverageHeld} end',
  '  return {2, dayUsed, monthUsed, 0, priorActual, coverageHeld}',
  'end',
  'local reserved = tonumber(raw)',
  'if reserved == nil or actual == nil or actual < 0 or actual > reserved then',
  '  return {-1, dayUsed, monthUsed, reserved or 0, actual or 0, coverageHeld}',
  'end',
  'if storeReceipt then',
  '  if not hasReceiptScope then return {-1, dayUsed, monthUsed, reserved, actual, coverageHeld} end',
  '  local pendingReceipt = redis.call("get", KEYS[5])',
  '  if receiptJson == "" or receiptHash == "" then return {-1, dayUsed, monthUsed, reserved, actual, coverageHeld} end',
  '  if pendingReceipt ~= false and pendingReceipt ~= receiptJson then return {-3, dayUsed, monthUsed, reserved, actual, coverageHeld} end',
  'end',
  'local refund = reserved - actual',
  'if refund > 0 then',
  '  dayUsed = redis.call("incrby", KEYS[1], -refund)',
  '  monthUsed = redis.call("incrby", KEYS[2], -refund)',
  'end',
  'if storeReceipt then redis.call("set", KEYS[5], receiptJson) end',
  'if hasReceiptScope and redis.call("get", KEYS[6]) == KEYS[3] then redis.call("del", KEYS[6]) end',
  'redis.call("set", KEYS[3], "settled:" .. actual .. ":" .. receiptHash, "EXAT", tonumber(ARGV[2]))',
  'return {1, dayUsed, monthUsed, reserved, actual, coverageHeld}',
].join('\n');

const X_POST_BUDGET_ACK_RECEIPTS_SCRIPT = [
  'local acknowledged = 0',
  'for index = 1, #KEYS do',
  '  local current = redis.call("get", KEYS[index])',
  '  if current == false then',
  '    acknowledged = acknowledged + 1',
  '  elseif current == ARGV[index] then',
  '    redis.call("del", KEYS[index])',
  '    acknowledged = acknowledged + 1',
  '  end',
  'end',
  'return acknowledged',
].join('\n');

const X_POST_BUDGET_STATUS_SCRIPT = [
  'local dayUsed = tonumber(redis.call("get", KEYS[1]) or "0")',
  'local monthUsed = tonumber(redis.call("get", KEYS[2]) or "0")',
  'local coverageRaw = redis.call("get", KEYS[3])',
  'local coverageHeld = 0',
  'local coverageState = 0',
  'if coverageRaw ~= false then',
  '  local canonicalHeld = coverageRaw == "0" or string.match(coverageRaw, "^[1-9]%d*$") ~= nil',
  '  local parsedHeld = tonumber(coverageRaw)',
  '  if canonicalHeld and parsedHeld ~= nil and parsedHeld <= 9007199254740991 then',
  '    coverageHeld = parsedHeld',
  '    coverageState = 1',
  '  else',
  '    coverageState = -1',
  '  end',
  'end',
  'local coverageModel = redis.call("get", KEYS[4])',
  'if (coverageRaw == false) ~= (coverageModel == false) then coverageState = -1 end',
  'return {dayUsed, monthUsed, coverageHeld, coverageState, coverageModel or ""}',
].join('\n');

// The proxy rolls out independently from its callers. Keep the immediately
// prior read and reserve scripts pinned until every caller runs the new model.
const LEGACY_X_POST_BUDGET_RESERVE_SCRIPT = [
  'local requested = tonumber(ARGV[1])',
  'local coverageTotal = tonumber(ARGV[2]) or 0',
  'local dailyLimit = tonumber(ARGV[3])',
  'local monthlyLimit = tonumber(ARGV[4])',
  'local coverageUnit = tonumber(ARGV[9]) or 0',
  'local hasCoverageUnit = ARGV[10] == "1"',
  'local hasReceipt = ARGV[11] == "1"',
  'local coverageModel = ARGV[12] or ""',
  'local deadlineMs = tonumber(ARGV[13]) or 0',
  'local dayUsed = tonumber(redis.call("get", KEYS[1]) or "0")',
  'local monthUsed = tonumber(redis.call("get", KEYS[2]) or "0")',
  'local coverageRaw = redis.call("get", KEYS[5])',
  'local coverageHeld = tonumber(coverageRaw or "0") or 0',
  'local coverageModelRaw = redis.call("get", KEYS[9])',
  'if hasReceipt then',
  '  local pendingReceipt = redis.call("get", KEYS[7])',
  '  if pendingReceipt ~= false then return {0, dayUsed, monthUsed, 4, coverageHeld, pendingReceipt} end',
  '  if redis.call("exists", KEYS[8]) == 1 then return {0, dayUsed, monthUsed, 5, coverageHeld, ""} end',
  'end',
  'if deadlineMs > 0 then',
  '  local serverTime = redis.call("time")',
  '  local serverNowMs = (tonumber(serverTime[1]) * 1000) + math.floor(tonumber(serverTime[2]) / 1000)',
  '  if serverNowMs >= deadlineMs then return {0, dayUsed, monthUsed, 7, coverageHeld, ""} end',
  'end',
  'local coverageEffectiveHeld = coverageHeld',
  'local coverageShouldWrite = false',
  'local hasCoverageState = coverageRaw ~= false or coverageModelRaw ~= false',
  'if hasCoverageState then',
  '  if (coverageRaw == false) ~= (coverageModelRaw == false) then return {0, dayUsed, monthUsed, 6, coverageHeld, ""} end',
  '  local canonicalHeld = coverageRaw == "0" or string.match(coverageRaw, "^[1-9]%d*$") ~= nil',
  '  local storedTotalRaw = string.match(coverageModelRaw, "^fixed%-slots%-v1:([1-9]%d*)$")',
  '  local storedTotal = tonumber(storedTotalRaw)',
  '  if not canonicalHeld or storedTotal == nil or storedTotal > dailyLimit then return {0, dayUsed, monthUsed, 6, coverageHeld, ""} end',
  '  if coverageHeld > storedTotal then return {0, dayUsed, monthUsed, 6, coverageHeld, ""} end',
  '  if coverageTotal > 0 then',
  '    local requestedTotalRaw = string.match(coverageModel, "^fixed%-slots%-v1:([1-9]%d*)$")',
  '    local requestedTotal = tonumber(requestedTotalRaw)',
  '    if requestedTotal == nil or requestedTotal ~= coverageTotal or requestedTotal > dailyLimit or storedTotal < coverageTotal then return {0, dayUsed, monthUsed, 6, coverageHeld, ""} end',
  '    local spent = storedTotal - coverageHeld',
  '    if spent > coverageTotal then return {0, dayUsed, monthUsed, 6, coverageHeld, ""} end',
  '    coverageEffectiveHeld = coverageTotal - spent',
  '    coverageShouldWrite = storedTotal > coverageTotal',
  '  end',
  'elseif coverageTotal > 0 then',
  '  local requestedTotalRaw = string.match(coverageModel, "^fixed%-slots%-v1:([1-9]%d*)$")',
  '  local requestedTotal = tonumber(requestedTotalRaw)',
  '  if requestedTotal == nil or requestedTotal ~= coverageTotal or requestedTotal > dailyLimit then return {0, dayUsed, monthUsed, 6, coverageHeld, ""} end',
  '  coverageEffectiveHeld = coverageTotal',
  '  coverageShouldWrite = true',
  'end',
  'local coverageAccounted = hasCoverageUnit and redis.call("exists", KEYS[6]) == 1',
  'if coverageAccounted then return {0, dayUsed, monthUsed, 3, coverageHeld, ""} end',
  'if hasCoverageUnit and coverageEffectiveHeld < coverageUnit then return {0, dayUsed, monthUsed, 6, coverageHeld, ""} end',
  'local coverageAfter = coverageEffectiveHeld',
  'if hasCoverageUnit then coverageAfter = coverageEffectiveHeld - coverageUnit end',
  'local oncePerDay = ARGV[8] == "1"',
  'if oncePerDay and redis.call("exists", KEYS[4]) == 1 then return {0, dayUsed, monthUsed, 3, coverageHeld} end',
  'if dayUsed + requested + coverageAfter > dailyLimit then return {0, dayUsed, monthUsed, 1, coverageEffectiveHeld} end',
  'if monthUsed + requested + coverageAfter > monthlyLimit then return {0, dayUsed, monthUsed, 2, coverageEffectiveHeld} end',
  'dayUsed = redis.call("incrby", KEYS[1], requested)',
  'monthUsed = redis.call("incrby", KEYS[2], requested)',
  'redis.call("expireat", KEYS[1], tonumber(ARGV[5]))',
  'redis.call("expireat", KEYS[2], tonumber(ARGV[6]))',
  'if coverageShouldWrite or hasCoverageUnit then',
  '  redis.call("set", KEYS[5], coverageAfter, "EXAT", tonumber(ARGV[5]))',
  'end',
  'if coverageShouldWrite then',
  '  redis.call("set", KEYS[9], coverageModel, "EXAT", tonumber(ARGV[5]))',
  'end',
  'if hasCoverageUnit then',
  '  redis.call("set", KEYS[6], "1", "EXAT", tonumber(ARGV[5]))',
  'end',
  'redis.call("set", KEYS[3], requested, "EX", tonumber(ARGV[7]))',
  'if hasReceipt then redis.call("set", KEYS[8], KEYS[3], "EX", tonumber(ARGV[7])) end',
  'if oncePerDay then redis.call("set", KEYS[4], "done", "EXAT", tonumber(ARGV[5])) end',
  'return {1, dayUsed, monthUsed, 0, coverageAfter, ""}',
].join('\n');

const LEGACY_X_POST_BUDGET_STATUS_SCRIPT = [
  'local dayUsed = tonumber(redis.call("get", KEYS[1]) or "0")',
  'local monthUsed = tonumber(redis.call("get", KEYS[2]) or "0")',
  'local coverageRaw = redis.call("get", KEYS[3])',
  'local coverageHeld = tonumber(coverageRaw or "0") or 0',
  'local coverageModel = redis.call("get", KEYS[4])',
  'return {dayUsed, monthUsed, coverageHeld, coverageRaw == false and 0 or 1, coverageModel or ""}',
].join('\n');

// PINNED COPY of scripts/seed-physical-premiums.mjs APPEND_HISTORY_LUA.
// The daily publisher uses this script to replace a print-date duplicate,
// append one point, and trim the history as one atomic Redis operation.
const PHYSICAL_PREMIUM_HISTORY_APPEND_SCRIPT = [
  "local existing = redis.call('LRANGE', KEYS[1], 0, -1)",
  'for _, encoded in ipairs(existing) do',
  '  local ok, item = pcall(cjson.decode, encoded)',
  '  if ok and item.date == ARGV[1] then',
  "    redis.call('LREM', KEYS[1], 0, encoded)",
  '  end',
  'end',
  "redis.call('LPUSH', KEYS[1], ARGV[2])",
  "redis.call('LTRIM', KEYS[1], 0, tonumber(ARGV[3]) - 1)",
  "return redis.call('LRANGE', KEYS[1], 0, tonumber(ARGV[4]) - 1)",
].join('\n');
// PINNED COPY of scripts/seed-physical-premiums.mjs PUBLISH_PHYSICAL_PREMIUM_LUA.
// The raw premium snapshot and its durable production activation marker must
// become visible together so health cannot mistake a partial publish for a
// producer that has never run.
const PHYSICAL_PREMIUM_PUBLISH_SCRIPT = [
  "redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])",
  "if ARGV[3] == '1' then",
  "  redis.call('SET', KEYS[2], '1')",
  'end',
  'return 1',
].join('\n');
// PINNED COPY of scripts/seed-physical-premiums.mjs PUBLISH_DIVERGENCE_LUA.
// The derived snapshot, health metadata, activation marker, and transition
// cooldowns must become visible together.
const PHYSICAL_DIVERGENCE_PUBLISH_SCRIPT = [
  "redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[3])",
  "redis.call('SET', KEYS[2], ARGV[2], 'EX', ARGV[3])",
  "if ARGV[5] == '1' then",
  "  redis.call('SET', KEYS[3], '1')",
  'end',
  'for index = 4, #KEYS do',
  "  redis.call('SET', KEYS[index], ARGV[index + 2], 'EX', ARGV[4])",
  'end',
  'return #KEYS',
].join('\n');
// PINNED COPY of scripts/seed-no2-activity.mjs PUBLISH_NO2_ACTIVITY_LUA.
// The NO2 activity dataset and its activation marker must become visible
// together, so health never sees a dataset without its marker or the reverse.
const NO2_ACTIVITY_PUBLISH_SCRIPT = [
  "redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])",
  "redis.call('SET', KEYS[2], '1')",
  'return 1',
].join('\n');
const SOURCE_RETRY_CLAIM_SCRIPT = [
  "if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end",
  "redis.call('SET', KEYS[1], ARGV[2], 'XX', 'KEEPTTL')",
  'return 1',
].join('\n');
// Pinned copy of shared/cable-health-repair-script.mjs; command-parity tests check exact bytes.
const CABLE_HEALTH_REPAIR_SCRIPT = [
  "if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end",
  "local clock = redis.call('TIME')",
  'local now = tonumber(clock[1]) * 1000.0 + tonumber(clock[2]) / 1000',
  'if tonumber(ARGV[2]) <= now then return 0 end',
  "redis.call('PEXPIREAT', KEYS[1], ARGV[2])",
  "if redis.call('GET', KEYS[2]) ~= ARGV[3] then",
  "  redis.call('SET', KEYS[2], ARGV[3], 'EX', 604800)",
  'end',
  'return 1',
].join('\n');
// PINNED COPY of server/worldmonitor/shipping/v2/webhook-owner-index.ts
// REMOVE_EXPIRED_MEMBER. Exact-text pin: whitespace changes must land in both.
const WEBHOOK_OWNER_INDEX_REMOVE_EXPIRED_SCRIPT = [
  "if redis.call('EXISTS', KEYS[2]) == 0 then return redis.call('SREM', KEYS[1], ARGV[1]) else return 0 end",
].join('\n');
// PINNED COPY of shared/free-account-allowance-scripts.mjs
// RESERVE_FREE_ACCOUNT_ALLOWANCE_SCRIPT. Regenerate this block from the source
// array literal; do not hand-edit it.
const RESERVE_FREE_ACCOUNT_ALLOWANCE_SCRIPT = [
  'local function non_negative_integer(raw)',
  '  if raw == false or raw == nil then return 0 end',
  '  local value = tonumber(raw)',
  '  if value == nil or value < 0 or value ~= math.floor(value) then return nil end',
  '  return value',
  'end',
  '',
  "local calls_raw = redis.call('GET', KEYS[1])",
  "local requests_raw = redis.call('GET', KEYS[2])",
  "local last_raw = redis.call('GET', KEYS[3])",
  'local calls = non_negative_integer(calls_raw)',
  'local requests = non_negative_integer(requests_raw)',
  'local last = nil',
  'if last_raw ~= false and last_raw ~= nil then',
  '  last = non_negative_integer(last_raw)',
  'end',
  'local calls_missing = calls_raw == false or calls_raw == nil',
  'local requests_missing = requests_raw == false or requests_raw == nil',
  'local last_present = last_raw ~= false and last_raw ~= nil',
  'if calls == nil or requests == nil or (last_present and last == nil) then',
  '  return {-1}',
  'end',
  'if calls_missing ~= requests_missing or requests > calls or (last_present and calls == 0) then',
  '  return {-1}',
  'end',
  '',
  'local now_ms = tonumber(ARGV[1])',
  'local idle_gap_ms = tonumber(ARGV[2])',
  'local calls_limit = tonumber(ARGV[3])',
  'local requests_limit = tonumber(ARGV[4])',
  'local opens_window = last == nil or now_ms - last >= idle_gap_ms',
  'local activity_value = ARGV[1]',
  'if last ~= nil and last > now_ms then activity_value = last_raw end',
  '',
  'if calls >= calls_limit then return {0} end',
  'if opens_window and requests >= requests_limit then return {0} end',
  '',
  'calls = calls + 1',
  'if opens_window then requests = requests + 1 end',
  "redis.call('SET', KEYS[1], tostring(calls), 'EX', ARGV[5])",
  'if opens_window then',
  "  redis.call('SET', KEYS[2], tostring(requests), 'EX', ARGV[5])",
  'end',
  "redis.call('SET', KEYS[3], activity_value, 'PX', ARGV[2])",
  'return {1}',
].join('\n');
// Dual-pinned V2 allowance reservation script (adds {calls, requests} tuple
// return ahead of shared/free-account-allowance-scripts.mjs rollout).
const RESERVE_FREE_ACCOUNT_ALLOWANCE_V2_SCRIPT = [
  'local function non_negative_integer(raw)',
  '  if raw == false or raw == nil then return 0 end',
  '  local value = tonumber(raw)',
  '  if value == nil or value < 0 or value ~= math.floor(value) then return nil end',
  '  return value',
  'end',
  '',
  "local calls_raw = redis.call('GET', KEYS[1])",
  "local requests_raw = redis.call('GET', KEYS[2])",
  "local last_raw = redis.call('GET', KEYS[3])",
  'local calls = non_negative_integer(calls_raw)',
  'local requests = non_negative_integer(requests_raw)',
  'local last = nil',
  'if last_raw ~= false and last_raw ~= nil then',
  '  last = non_negative_integer(last_raw)',
  'end',
  'local calls_missing = calls_raw == false or calls_raw == nil',
  'local requests_missing = requests_raw == false or requests_raw == nil',
  'local last_present = last_raw ~= false and last_raw ~= nil',
  'if calls == nil or requests == nil or (last_present and last == nil) then',
  '  return {-1}',
  'end',
  'if calls_missing ~= requests_missing or requests > calls or (last_present and calls == 0) then',
  '  return {-1}',
  'end',
  '',
  'local now_ms = tonumber(ARGV[1])',
  'local idle_gap_ms = tonumber(ARGV[2])',
  'local calls_limit = tonumber(ARGV[3])',
  'local requests_limit = tonumber(ARGV[4])',
  'local opens_window = last == nil or now_ms - last >= idle_gap_ms',
  'local activity_value = ARGV[1]',
  'if last ~= nil and last > now_ms then activity_value = last_raw end',
  '',
  'if calls >= calls_limit then return {0, calls, requests} end',
  'if opens_window and requests >= requests_limit then return {0, calls, requests} end',
  '',
  'calls = calls + 1',
  'if opens_window then requests = requests + 1 end',
  "redis.call('SET', KEYS[1], tostring(calls), 'EX', ARGV[5])",
  'if opens_window then',
  "  redis.call('SET', KEYS[2], tostring(requests), 'EX', ARGV[5])",
  'end',
  "redis.call('SET', KEYS[3], activity_value, 'PX', ARGV[2])",
  'return {1, calls, requests}',
].join('\n');
// PINNED COPY of shared/free-account-allowance-scripts.mjs
// READ_FREE_ACCOUNT_ALLOWANCE_SCRIPT. Read-only GET/PTTL snapshot; same pin
// contract as the reserve script above.
const READ_FREE_ACCOUNT_ALLOWANCE_SCRIPT = [
  "local calls = redis.call('GET', KEYS[1])",
  "local requests = redis.call('GET', KEYS[2])",
  "local activityPttl = redis.call('PTTL', KEYS[3])",
  'return {calls or false, requests or false, activityPttl}',
].join('\n');
// Pinned to shared/compare-and-delete-script.cjs. Kept inline: this file
// connects to Redis at import time, and the command-gate tests eval the
// source instead of importing it.
const COMPARE_AND_DELETE_SCRIPT = [
  "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end",
].join('\n');
// Seed lock release before the shared pin (#8490). Same compare-and-delete,
// different bytes. Rewrite onto the pin so a proxy-only rollout still
// releases locks held by the previous seeder text.
const LEGACY_COMPARE_AND_DELETE_SCRIPT = [
  'if redis.call("get",KEYS[1]) == ARGV[1] then return redis.call("del",KEYS[1]) else return 0 end',
].join('\n');
// Exact copy from notification-relay.cjs. Only the current drain can retire its delivered prefix.
const RETIRE_HELD_PREFIX_SCRIPT = [
  "if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end",
  "for i = 2, #ARGV do redis.call('LREM', KEYS[2], 1, ARGV[i]) end",
  'return 1',
].join('\n');

// PINNED COPIES of SEED_LOCK_RENEW_SCRIPT and SEED_LOCK_FENCED_SET_SCRIPT in
// scripts/_seed-utils.mjs. runSeed renews its seed lock and fences the
// canonical and seed-meta writes on lock ownership with these (SM-122);
// unpinned, every self-hosted runSeed publish would 403.
const SEED_LOCK_RENEW_SCRIPT = [
  "local current = redis.call('GET', KEYS[1])",
  'if current ~= ARGV[1] then',
  "  return {0, current or ''}",
  'end',
  "redis.call('PEXPIRE', KEYS[1], ARGV[2])",
  "return {1, ''}",
].join('\n');
const SEED_LOCK_FENCED_PAIR_SCRIPT = [
  "local current = redis.call('GET', KEYS[1])",
  "if current ~= ARGV[1] then return {0, current or ''} end",
  "redis.call('PEXPIRE', KEYS[1], ARGV[2])",
  "redis.call('MSET', KEYS[2], ARGV[3], KEYS[3], ARGV[4])",
  "redis.call('EXPIRE', KEYS[2], ARGV[5])",
  "redis.call('EXPIRE', KEYS[3], ARGV[5])",
  "return {1, ''}",
].join('\n');

const SEED_LOCK_FENCED_SET_SCRIPT = [
  "local current = redis.call('GET', KEYS[1])",
  'if current ~= ARGV[1] then',
  "  return {0, current or ''}",
  'end',
  "redis.call('PEXPIRE', KEYS[1], ARGV[2])",
  "if ARGV[4] == '' then",
  "  redis.call('SET', KEYS[2], ARGV[3])",
  'else',
  "  redis.call('SET', KEYS[2], ARGV[3], 'EX', ARGV[4])",
  'end',
  "return {1, ''}",
].join('\n');
// PINNED COPY of WRITE_LUA in scripts/shared/pizzint-history.cjs. Kept inline:
// this file connects to Redis at import time, and the command-gate tests eval
// the source instead of importing it. The EVAL gate matches script text exactly,
// so a one-character divergence here rejects every archive write at runtime.
// Do not hand-edit: regenerate from the module and let
// tests/redis-rest-proxy-command-parity.test.mjs prove the bytes still match.
const PIZZINT_HISTORY_WRITE_SCRIPT = [
  "",
  "local missing = 0",
  "local seen = {}",
  "for i = 1, #ARGV - 3, 3 do",
  "  if not seen[ARGV[i]] and redis.call('HEXISTS', KEYS[1], ARGV[i]) == 0 then missing = missing + 1 end",
  "  seen[ARGV[i]] = true",
  "end",
  "if redis.call('HLEN', KEYS[1]) + missing > tonumber(ARGV[#ARGV]) then",
  "  return {err = 'history_bucket_cap'}",
  "end",
  "local inserted = 0",
  "local replaced = 0",
  "local skipped = 0",
  "for i = 1, #ARGV - 3, 3 do",
  "  local field = ARGV[i]",
  "  local captured = tonumber(ARGV[i + 1])",
  "  local value = ARGV[i + 2]",
  "  local current = redis.call('HGET', KEYS[1], field)",
  "  if current then",
  "    local ok, decoded = pcall(cjson.decode, current)",
  "    local prior = ok and type(decoded) == 'table' and tonumber(decoded.c) or nil",
  "    if prior and prior >= captured then",
  "      skipped = skipped + 1",
  "    else",
  "      redis.call('HSET', KEYS[1], field, value)",
  "      replaced = replaced + 1",
  "    end",
  "  else",
  "    redis.call('HSET', KEYS[1], field, value)",
  "    inserted = inserted + 1",
  "  end",
  "end",
  "redis.call('EXPIREAT', KEYS[1], tonumber(ARGV[#ARGV - 2]))",
  "local latest = 0",
  "for i = 1, #ARGV - 3, 3 do latest = math.max(latest, tonumber(ARGV[i + 1])) end",
  "local metaRaw = redis.call('GET', KEYS[2])",
  "if metaRaw then",
  "  local ok, meta = pcall(cjson.decode, metaRaw)",
  "  if ok and type(meta) == 'table' then latest = math.max(latest, tonumber(meta.fetchedAt) or 0) end",
  "end",
  "local fields = redis.call('HLEN', KEYS[1])",
  "redis.call('SET', KEYS[2], cjson.encode({ fetchedAt = latest, recordCount = fields }))",
  "redis.call('EXPIREAT', KEYS[2], tonumber(ARGV[#ARGV - 1]))",
  "local beat = latest",
  "local beatRaw = redis.call('GET', KEYS[3])",
  "if beatRaw then",
  "  local okBeat, prior = pcall(cjson.decode, beatRaw)",
  "  if okBeat and type(prior) == 'table' then beat = math.max(beat, tonumber(prior.fetchedAt) or 0) end",
  "end",
  "redis.call('SET', KEYS[3], cjson.encode({ fetchedAt = beat, recordCount = fields }))",
  "redis.call('EXPIRE', KEYS[3], 604800)",
  "if fields > 0 then redis.call('SET', KEYS[4], '1') end",
  "return {inserted, replaced, skipped, fields}",
  "",
].join('\n');


const PANEL_REQUEST_RESERVE_SCRIPT = [
  "local current = tonumber(redis.call('GET', KEYS[3]))",
  "local expires = current or tonumber(redis.call('GET', KEYS[4]))",
  'if expires ~= nil then',
  "  local n = tonumber(redis.call('GET', KEYS[1]))",
  '  if n == nil or n < 0 then return {-1, 0} end',
  '  return {current and 2 or 3, n, expires}',
  'end',
  MCP_QUOTA_RESERVE_SCRIPT.replaceAll('return {1, n}', "redis.call('SET', KEYS[3], ARGV[6], 'EX', ARGV[5])\n  return {1, n, tonumber(ARGV[6])}"),
].join('\n');

const PANEL_REQUEST_READ_SCRIPT = [
  "if redis.call('GET', KEYS[1]) ~= ARGV[3] then return {-1, 0} end",
  "local n = redis.call('INCRBY', KEYS[2], 1)",
  "redis.call('EXPIRE', KEYS[2], ARGV[2])",
  'if n > tonumber(ARGV[1]) then',
  "  redis.call('DECRBY', KEYS[2], 1)",
  '  return {0, n - 1}',
  'end',
  'return {1, n}',
].join('\n');

// Pinned copy of CII_DAILY_WRITE_LUA in server/worldmonitor/intelligence/v1/get-risk-scores.ts.
const CII_DAILY_HISTORY_WRITE_SCRIPT = [
  "",
  "local count = #KEYS - 3",
  "local day = tonumber(ARGV[1])",
  "local ttl = tonumber(ARGV[2])",
  "local captured = tonumber(ARGV[3])",
  "for i, key in ipairs(KEYS) do",
  "  local kind = redis.call('TYPE', key).ok",
  "  local expected = i <= count and 'zset' or 'string'",
  "  if kind ~= 'none' and kind ~= expected then return redis.error_reply('cii_history_wrong_type') end",
  "end",
  "local previous = redis.call('GET', KEYS[count + 2])",
  "if previous and tonumber(cjson.decode(previous).fetchedAt) > captured then return 0 end",
  "for i = 1, count do",
  "  redis.call('ZREMRANGEBYSCORE', KEYS[i], day, day)",
  "  redis.call('ZADD', KEYS[i], day, ARGV[5 + i])",
  "  redis.call('ZREMRANGEBYSCORE', KEYS[i], '-inf', day - 365)",
  "  redis.call('EXPIRE', KEYS[i], ttl)",
  "end",
  "redis.call('SET', KEYS[count + 1], ARGV[4], 'EX', ttl)",
  "redis.call('SET', KEYS[count + 2], ARGV[5], 'EX', ttl + 86400)",
  "redis.call('SET', KEYS[count + 3], captured)",
  "return count",
  "",
].join('\n');

// Pinned to scripts/lib/intel-history-cost.mjs; this image bundles only this file.
const HISTORY_COST_UPDATE_SCRIPT = [
  '',
  'local increments = cjson.decode(ARGV[1])',
  'local totals = {}',
  "local first = tonumber(redis.call('HGET', KEYS[1], 'firstObservedAt') or ARGV[2])",
  "local last = tonumber(redis.call('HGET', KEYS[1], 'lastObservedAt') or ARGV[2])",
  'if not first or not last then',
  "  return redis.error_reply('invalid history cost timestamp')",
  'end',
  'for field, increment in pairs(increments) do',
  "  local current = tonumber(redis.call('HGET', KEYS[1], field) or '0')",
  '  if not current or current < 0 then',
  "    return redis.error_reply('invalid history cost counter ' .. field)",
  '  end',
  '  totals[field] = current + increment',
  'end',
  'for field, total in pairs(totals) do',
  "  redis.call('HSET', KEYS[1], field, string.format('%.17g', total))",
  'end',
  "redis.call('HSET', KEYS[1], 'firstObservedAt', math.min(first, tonumber(ARGV[2])),",
  "  'lastObservedAt', math.max(last, tonumber(ARGV[2])))",
  "redis.call('EXPIREAT', KEYS[1], ARGV[3])",
  "return 'OK'",
  '',
].join('\n');

// Pinned copy of scripts/_global-tender-receipts.mjs for the single-file proxy image.
const TENDER_RECEIPT_UPSERT_SCRIPT = [
  "",
  "local entries = redis.call('LRANGE', KEYS[1], 0, -1)",
  "for index, value in ipairs(entries) do",
  "  if cjson.decode(value).runId == ARGV[1] then",
  "    redis.call('LSET', KEYS[1], index - 1, ARGV[2])",
  "    redis.call('EXPIRE', KEYS[1], ARGV[4])",
  "    return 1",
  "  end",
  "end",
  "redis.call('LPUSH', KEYS[1], ARGV[2])",
  "redis.call('LTRIM', KEYS[1], 0, tonumber(ARGV[3]) - 1)",
  "redis.call('EXPIRE', KEYS[1], ARGV[4])",
  "return 1",
  "",
].join('\n');

// Pinned copy of scripts/lib/sent-alert-history.cjs for the single-file proxy
// image. The notification relay stores a delivered alert only while the
// recipient's account-deletion marker is absent; command-parity tests check
// exact bytes.
const SENT_ALERT_WRITE_SCRIPT = [
  "if redis.call('EXISTS', KEYS[2]) == 1 then",
  '  return 0',
  'end',
  "redis.call('LPUSH', KEYS[1], ARGV[1])",
  "redis.call('LTRIM', KEYS[1], 0, tonumber(ARGV[2]) - 1)",
  "redis.call('EXPIRE', KEYS[1], ARGV[3])",
  'return 1',
].join('\n');

// PINNED COPIES of scripts/seed-military-bases.mjs version-switch scripts.
// The seeder publishes a new bases version, sweeps leaked version keys, arms
// staging TTLs and backfills seed-meta with these; command-parity tests check
// exact bytes.
const MILITARY_BASES_PUBLISH_ACTIVE_AND_META_SCRIPT = [
  "local current = redis.call('GET', KEYS[1])",
  "if (current or '') ~= ARGV[3] then",
  "  return {0, current or ''}",
  'end',
  "redis.call('PERSIST', KEYS[3])",
  "redis.call('PERSIST', KEYS[4])",
  'if current and current ~= ARGV[1] then',
  "  redis.call('EXPIRE', KEYS[5], ARGV[4])",
  "  redis.call('EXPIRE', KEYS[6], ARGV[4])",
  'end',
  "redis.call('SET', KEYS[1], ARGV[1])",
  "redis.call('SET', KEYS[2], ARGV[2])",
  "return {1, ARGV[1], current or ''}",
].join('\n');
const MILITARY_BASES_ARM_LEAKED_KEY_IF_INACTIVE_SCRIPT = [
  "local active = redis.call('GET', KEYS[1])",
  'if active == ARGV[1] then',
  "  return {0, 'active', active}",
  'end',
  "local ttl = redis.call('TTL', KEYS[2])",
  'if ttl ~= -1 then',
  "  return {0, 'ttl', tostring(ttl)}",
  'end',
  "local armed = redis.call('EXPIRE', KEYS[2], ARGV[2])",
  "return {armed, 'armed', active or ''}",
].join('\n');
const MILITARY_BASES_ARM_STAGING_KEY_TTL_IF_INACTIVE_SCRIPT = [
  "local active = redis.call('GET', KEYS[1])",
  'if active == ARGV[1] then',
  '  return 0',
  'end',
  "return redis.call('EXPIRE', KEYS[2], ARGV[2])",
].join('\n');
const MILITARY_BASES_BACKFILL_META_IF_ACTIVE_SCRIPT = [
  "local current = redis.call('GET', KEYS[1])",
  'if current ~= ARGV[1] then',
  "  return {0, current or ''}",
  'end',
  "redis.call('SET', KEYS[2], ARGV[2])",
  'return {1, current}',
].join('\n');

// PINNED COPY of shared/chokepoint-transit-store.js. The AIS relay merges
// chokepoint transit gates through one EVAL so overlapping relay runs cannot
// drop one another's observations (#10931).
const MERGE_TRANSIT_GATES_SCRIPT = [
  "",
  "local now = tonumber(ARGV[1])",
  "local gap = tonumber(ARGV[2])",
  "local cooldown = tonumber(ARGV[3])",
  "local countRetention = tonumber(ARGV[4])",
  "local cutoff = now - gap - countRetention",
  "local total = tonumber(redis.call('HGET', KEYS[1], '_rows') or '0')",
  "local incomplete = cjson.decode(redis.call('HGET', KEYS[1], '_incomplete') or '{}')",
  "for name, deadline in pairs(cjson.decode(ARGV[9])) do",
  "  incomplete[name] = math.max(incomplete[name] or 0, deadline)",
  "end",
  "for name, deadline in pairs(incomplete) do",
  "  if deadline <= now then incomplete[name] = nil end",
  "end",
  "local function saveMetadata()",
  "  redis.call('HSET', KEYS[1], '_rows', total, '_incomplete', cjson.encode(incomplete))",
  "  redis.call('EXPIRE', KEYS[1], math.ceil((gap + countRetention) / 1000) + 3600)",
  "  redis.call('EXPIRE', KEYS[2], math.ceil((gap + countRetention) / 1000) + 3600)",
  "end",
  "local expired = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', '(' .. cutoff, 'LIMIT', 0, 4)",
  "for _, id in ipairs(expired) do",
  "  local raw = redis.call('HGET', KEYS[1], id)",
  "  if raw then total = total - #cjson.decode(raw).observations end",
  "  redis.call('HDEL', KEYS[1], id)",
  "  redis.call('ZREM', KEYS[2], id)",
  "end",
  "local vessels = redis.call('ZCARD', KEYS[2])",
  "local groups = {}",
  "for _, row in ipairs(cjson.decode(ARGV[5])) do",
  "  local ts = tonumber(row[5])",
  "  if ts <= now and ts >= cutoff then",
  "    local id = cjson.encode({row[1], row[2]})",
  "    if not groups[id] then groups[id] = {name=row[1], mmsi=row[2], rows={}} end",
  "    table.insert(groups[id].rows, {row[3], row[4], ts})",
  "  end",
  "end",
  "for id, group in pairs(groups) do",
  "  local raw = redis.call('HGET', KEYS[1], id)",
  "  local previous = raw and cjson.decode(raw) or {observations={}, crossings={}, anchor={ts=0, crossedAt=0}}",
  "  local observations, unique = {}, {}",
  "  for _, rows in ipairs({previous.observations, group.rows}) do",
  "    for _, row in ipairs(rows) do",
  "      local key = row[1] .. ':' .. row[3]",
  "      if row[3] > previous.anchor.ts and not unique[key] then",
  "        unique[key] = true",
  "        table.insert(observations, row)",
  "      end",
  "    end",
  "  end",
  "  table.sort(observations, function(a,b)",
  "    if a[3] == b[3] then return a[1] < b[1] end",
  "    return a[3] < b[3]",
  "  end)",
  "  local state = previous.anchor",
  "  local anchor = previous.anchor",
  "  local retained, crossings = {}, {}",
  "  for _, row in ipairs(observations) do",
  "    local side, kind, ts = row[1], row[2], row[3]",
  "    if ts > state.ts then",
  "      local crossedAt = state.crossedAt",
  "      if state.side and state.side ~= side and ts - state.ts <= gap",
  "          and (crossedAt == 0 or ts - crossedAt >= cooldown) then",
  "        crossedAt = ts",
  "        if ts > now - countRetention then",
  "          table.insert(crossings, {group.name, group.mmsi, kind, ts})",
  "        end",
  "      end",
  "      state = {side=side, ts=ts, crossedAt=crossedAt}",
  "      if ts < cutoff then anchor = state else table.insert(retained, row) end",
  "    end",
  "  end",
  "  local nextTotal = total - #previous.observations + #retained",
  "  local nextVessels = vessels + (raw and 0 or 1)",
  "  if nextVessels > tonumber(ARGV[6]) or #retained > tonumber(ARGV[7]) or nextTotal > tonumber(ARGV[8]) then",
  "    -- Drop only this vessel's journal, freeing capacity for other vessels.",
  "    -- Its waterway is explicitly unavailable until all affected input ages out.",
  "    local newest = state.ts",
  "    for _, row in ipairs(group.rows) do newest = math.max(newest, row[3]) end",
  "    incomplete[group.name] = math.max(incomplete[group.name] or 0, newest + gap + countRetention)",
  "    if raw then",
  "      redis.call('HDEL', KEYS[1], id)",
  "      redis.call('ZREM', KEYS[2], id)",
  "      total = total - #previous.observations",
  "      vessels = vessels - 1",
  "    end",
  "  else",
  "    for _, event in ipairs(previous.crossings) do",
  "      redis.call('ZREM', KEYS[3], cjson.encode(event))",
  "    end",
  "    for _, event in ipairs(crossings) do",
  "      redis.call('ZADD', KEYS[3], event[4], cjson.encode(event))",
  "    end",
  "    redis.call('HSET', KEYS[1], id, cjson.encode({observations=retained, crossings=crossings, anchor=anchor}))",
  "    redis.call('ZADD', KEYS[2], state.ts, id)",
  "    total = nextTotal",
  "    vessels = nextVessels",
  "  end",
  "end",
  "saveMetadata()",
  "redis.call('EXPIRE', KEYS[3], 25 * 60 * 60)",
  "return {1, cjson.encode(incomplete)}",
  "",
].join('\n');

// PINNED COPY of shared/chokepoint-transit-window.js. Same relay, same EVAL
// reason: the 24h crossing window is merged, trimmed and read atomically.
const MERGE_TRANSIT_WINDOW_SCRIPT = [
  "",
  "local now = tonumber(ARGV[1])",
  "local cutoff = now - tonumber(ARGV[2])",
  "local events = cjson.decode(ARGV[4])",
  "for _, event in ipairs(events) do",
  "  local ts = tonumber(event[4])",
  "  if ts > cutoff and ts <= now then",
  "    redis.call('ZADD', KEYS[1], ts, cjson.encode(event))",
  "  end",
  "end",
  "redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', cutoff)",
  "redis.call('EXPIRE', KEYS[1], tonumber(ARGV[3]))",
  "return redis.call('ZRANGEBYSCORE', KEYS[1], '(' .. cutoff, now)",
  "",
].join('\n');

// Pinned copy of CLAIM_DELIVERY in scripts/lib/digest-redis-batch.mjs.
const DIGEST_DELIVERY_CLAIM_SCRIPT = [
  "",
  "local raw = redis.call('GET', KEYS[1])",
  "if raw then",
  "  local sentAt = cjson.decode(raw).sentAt",
  "  if type(sentAt) ~= 'number' then return redis.error_reply('invalid sentAt') end",
  "  if ARGV[1] == '' or sentAt > tonumber(ARGV[1]) then return 0 end",
  "end",
  "if redis.call('SET', KEYS[2], '1', 'NX', 'EX', 900) then return 1 end",
  "return 0",
  "",
].join('\n');

const READ_REPORTS_SCRIPT = [
  "",
  "local key, prefix = KEYS[1], ARGV[1]",
  "if redis.call('HLEN', key) > 8192 then return redis.error_reply('too many reports') end",
  "local rows, bytes = {}, 0",
  "local limit = prefix == '' and 4194304 or 419430",
  "for _, field in ipairs(redis.call('HKEYS', key)) do",
  "  if string.sub(field, 1, #prefix) == prefix then",
  "    bytes = bytes + #field + redis.call('HSTRLEN', key, field)",
  "    if bytes > limit then return redis.error_reply('report bucket too large') end",
  "    table.insert(rows, field)",
  "    table.insert(rows, redis.call('HGET', key, field))",
  "  end",
  "end",
  "return rows",
].join('\n');
const WRITE_REPORTS_SCRIPT = [
  "",
  "local key = KEYS[1]",
  "local prefix = string.match(ARGV[1], '^[^:]+:')",
  "if not prefix or #ARGV % 3 ~= 0 then return redis.error_reply('invalid reports') end",
  "local count = redis.call('HLEN', key)",
  "if count > 8192 then return redis.error_reply('too many reports') end",
  "local bytes, total = 0, 0",
  "for _, field in ipairs(redis.call('HKEYS', key)) do",
  "  local size = #field + redis.call('HSTRLEN', key, field)",
  "  total = total + size",
  "  if string.sub(field, 1, #prefix) == prefix then bytes = bytes + size end",
  "end",
  "local other = total - bytes",
  "for i = 1, #ARGV, 3 do",
  "  local field = ARGV[i]",
  "  if string.sub(field, 1, #prefix) ~= prefix then return redis.error_reply('mixed sources') end",
  "  bytes = bytes + #ARGV[i+1] - redis.call('HSTRLEN', key, field)",
  "  if redis.call('HEXISTS', key, field) == 0 then bytes = bytes + #field; count = count + 1 end",
  "end",
  "if count > 8192 or bytes > 419430 or other + bytes > 4194304 then return redis.error_reply('report source budget exceeded') end",
  "redis.call('HPEXPIREAT', key, ARGV[3], 'FIELDS', 1, '')",
  "for i = 1, #ARGV, 3 do",
  "  local field, value, deadline = ARGV[i], ARGV[i+1], ARGV[i+2]",
  "  redis.call('HSET', key, field, value)",
  "  local result = redis.pcall('HPEXPIREAT', key, deadline, 'FIELDS', 1, field)",
  "  if result.err or (result[1] ~= 1 and result[1] ~= 2) then",
  "    redis.call('HDEL', key, field)",
  "    return redis.error_reply('report field expiry failed')",
  "  end",
  "end",
  "return 1",
].join('\n');

// PINNED COPY of CLAIM_AND_PUSH_NOTIFICATION_SCRIPT in
// scripts/shared/notification-dedup.cjs (#12785). Atomic dedup check + queue
// LPUSH + EX claim so a relay restart between claim and push cannot drop an alert.
const NOTIFICATION_CLAIM_AND_PUSH_SCRIPT = [
  "local held = redis.call('GET', KEYS[1])",
  "if held == ARGV[3] then return 'OK' end",
  "if held then return 'DUP' end",
  "redis.call('LPUSH', KEYS[2], ARGV[1])",
  "redis.call('SET', KEYS[1], ARGV[3], 'EX', ARGV[2])",
  "return 'OK'",
].join('\n');

// Pinned copy of api/health.js. Only the fixed deadline claim is allowed.
const HEALTH_ROLLOUT_DEADLINE_SCRIPT = [
  "local owner = redis.call('get', KEYS[1])",
  "return redis.call('get', KEYS[2]) or",
  "  (owner == ARGV[1] and redis.call('set', KEYS[2], ARGV[2], 'NX') and ARGV[2])",
].join('\n');

const ALLOWED_EVAL_SCRIPTS = new Set([
  HEALTH_ROLLOUT_DEADLINE_SCRIPT,
  READ_REPORTS_SCRIPT,
  WRITE_REPORTS_SCRIPT,
  DIGEST_DELIVERY_CLAIM_SCRIPT,
  TENDER_RECEIPT_UPSERT_SCRIPT,
  HISTORY_COST_UPDATE_SCRIPT,
  CII_DAILY_HISTORY_WRITE_SCRIPT,
  PANEL_REQUEST_RESERVE_SCRIPT,
  PANEL_REQUEST_READ_SCRIPT,
  PIZZINT_HISTORY_WRITE_SCRIPT,
  COMPARE_AND_DELETE_SCRIPT,
  LEGACY_COMPARE_AND_DELETE_SCRIPT,
  SEED_LOCK_RENEW_SCRIPT,
  RETIRE_HELD_PREFIX_SCRIPT,
  SEED_LOCK_FENCED_SET_SCRIPT,
  SEED_LOCK_FENCED_PAIR_SCRIPT,
  CABLE_HEALTH_REPAIR_SCRIPT,
  WEBHOOK_OWNER_INDEX_REMOVE_EXPIRED_SCRIPT,
  SOURCE_RETRY_CLAIM_SCRIPT,
  DIGEST_LASTGOOD_PUBLISH_SCRIPT,
  STORY_ALIAS_PUBLISH_SCRIPT,
  STORY_ALIAS_SINGLETONS_SCRIPT,
  RSS_FEED_RENEW_SCRIPT,
  MCP_QUOTA_RESERVE_SCRIPT,
  RESERVE_FREE_ACCOUNT_ALLOWANCE_SCRIPT,
  RESERVE_FREE_ACCOUNT_ALLOWANCE_V2_SCRIPT,
  READ_FREE_ACCOUNT_ALLOWANCE_SCRIPT,
  X_POST_BUDGET_RESERVE_SCRIPT,
  X_POST_BUDGET_SETTLE_SCRIPT,
  X_POST_BUDGET_ACK_RECEIPTS_SCRIPT,
  X_POST_BUDGET_STATUS_SCRIPT,
  LEGACY_X_POST_BUDGET_RESERVE_SCRIPT,
  LEGACY_X_POST_BUDGET_STATUS_SCRIPT,
  PHYSICAL_PREMIUM_HISTORY_APPEND_SCRIPT,
  PHYSICAL_PREMIUM_PUBLISH_SCRIPT,
  PHYSICAL_DIVERGENCE_PUBLISH_SCRIPT,
  NO2_ACTIVITY_PUBLISH_SCRIPT,
  MILITARY_BASES_PUBLISH_ACTIVE_AND_META_SCRIPT,
  MILITARY_BASES_ARM_LEAKED_KEY_IF_INACTIVE_SCRIPT,
  MILITARY_BASES_ARM_STAGING_KEY_TTL_IF_INACTIVE_SCRIPT,
  MILITARY_BASES_BACKFILL_META_IF_ACTIVE_SCRIPT,
  SENT_ALERT_WRITE_SCRIPT,
  NOTIFICATION_CLAIM_AND_PUSH_SCRIPT,
  MERGE_TRANSIT_GATES_SCRIPT,
  MERGE_TRANSIT_WINDOW_SCRIPT,
]);
const LEGACY_EVAL_REPLACEMENTS = new Map([
  [LEGACY_COMPARE_AND_DELETE_SCRIPT, COMPARE_AND_DELETE_SCRIPT],
  [LEGACY_X_POST_BUDGET_RESERVE_SCRIPT, X_POST_BUDGET_RESERVE_SCRIPT],
  [LEGACY_X_POST_BUDGET_STATUS_SCRIPT, X_POST_BUDGET_STATUS_SCRIPT],
]);

// Exact-text pin, not a pattern: any change to the script — including
// whitespace — must land in both copies deliberately.
function isAllowedEval(args) {
  return args.length >= 2 && ALLOWED_EVAL_SCRIPTS.has(String(args[1]));
}

// THE authorization decision, in one place. /multi-exec used to carry its own
// `ALLOWED_COMMANDS.has(cmd)` copy with no pinned-script branch, so membership
// in that Set granted strictly more authority there than here: anything added
// to the Set — including EVAL — would have run unpinned inside a MULTI. Two
// copies of a security gate drift; one does not. Every request path must call
// this and nothing else.
//
// It also logs the rejection: /pipeline reports a blocked command as a
// per-entry {error} inside an HTTP 200 (Upstash wire compatibility, so the
// status cannot change), which means callers branching on `response.ok` see
// nothing at all. Server-side stderr is the operator's only signal, and its
// absence is why the HSETNX/HINCRBY gap survived unnoticed (#6937).
//
// The `commandNotAllowed` tag is what lets a caller answer 403 for THIS
// decision and nothing else. Without it a caller can only catch every throw
// from this function, and `String(args[0])` throws a TypeError on a null or
// undefined body element — so a malformed request comes back as an
// authorization failure, which is precisely the misdirection #8265 was. Tagged
// on the error object rather than raised as a named subclass because
// tests/redis-rest-proxy-command-parity.test.mjs extracts this function's
// source and evals it standalone; a class declared elsewhere in this file
// would be undefined there.
function assertCommandAllowed(args) {
  // Shape first, authorization second. String(args[0]) turns a missing verb
  // into "undefined" and a null one into "null", and the allowlist then
  // refuses those as if they were commands — so `[[]]` and `[[null]]` came
  // back as 403 "Command not allowed: UNDEFINED"/"NULL" while a null ELEMENT
  // (which throws before this line) came back as 500. Same malformed body,
  // two status classes, two of them in the authorization channel. A
  // well-formed command that is simply not allowed is the only thing past
  // this point.
  if (!Array.isArray(args) || typeof args[0] !== 'string' || args[0].trim() === '') {
    throw new TypeError('Malformed command: expected an array whose first element is the command name');
  }
  const cmd = args[0].toUpperCase();
  if (cmd === 'EVAL') {
    if (!isAllowedEval(args)) {
      console.error('Command not allowed: EVAL (script not in the pinned allowlist)');
      throw Object.assign(new Error('Command not allowed: EVAL (script not in the pinned allowlist)'), { commandNotAllowed: true });
    }
  } else if (!ALLOWED_COMMANDS.has(cmd)) {
    console.error(`Command not allowed: ${cmd}`);
    throw Object.assign(new Error(`Command not allowed: ${cmd}`), { commandNotAllowed: true });
  }
  return cmd;
}

function commandForExecution(args) {
  const cmd = assertCommandAllowed(args);
  const command = [cmd, ...args.slice(1).map(String)];
  if (cmd === 'EVAL') {
    command[1] = LEGACY_EVAL_REPLACEMENTS.get(command[1]) || command[1];
  }
  return command;
}

async function runCommand(args) {
  return client.sendCommand(commandForExecution(args));
}

// Every seeder that publishes through atomicPublish (scripts/_seed-utils.mjs) is
// capped at MAX_PAYLOAD_BYTES (5 MB) per key, and atomicPublish sends that payload
// as a JSON *string* nested inside ["SET", key, <payload>, "EX", ttl] — so escaping
// makes the wire body strictly larger than the payload (~1.14x on real fire data,
// 2x in the worst case of a payload that is nothing but quotes). 16 MB clears that
// 2x worst case with room to spare; the previous 1 MB cap sat below the ceiling of
// every such seeder, not just the fire seeder's, so on a self-hosted install
// `wildfire:fires:v1` was simply never written (#7099).
//
// The 5 MB bound covers atomicPublish only. seed-forecasts.mjs and
// backtest-resilience-outcomes.mjs each keep a local redisSet() that writes to this
// proxy with no size check, so they are outside the arithmetic above — both
// already degrade gracefully on a 4xx (nonRetryable + warn), and both write small
// cache values in practice.
const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024; // 16 MB

function resolveMaxBodyBytes(env = process.env) {
  const raw = env.SRH_MAX_BODY_BYTES;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return DEFAULT_MAX_BODY_BYTES;
  }
  const parsed = Number(String(raw).trim());
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    console.warn(`Ignoring invalid SRH_MAX_BODY_BYTES=${JSON.stringify(String(raw))} — using ${DEFAULT_MAX_BODY_BYTES} bytes`);
    return DEFAULT_MAX_BODY_BYTES;
  }
  return parsed;
}

const MAX_BODY_BYTES = resolveMaxBodyBytes();

// How much of an over-cap body we are willing to read and throw away so the caller
// can finish writing and actually read our 413. Discarded, never buffered — but
// still bounded, so a hostile client cannot use the proxy as an unbounded sink.
//
// The floor matters: derived purely from the cap, lowering SRH_MAX_BODY_BYTES would
// shrink the window in which a 413 is still deliverable, so a 2 MB cap would answer
// a normal 5.98 MB atomicPublish body with a destroyed socket — the exact #7099
// symptom, re-created by the very knob SELF_HOSTING.md offers as the safe way to
// tune this. Draining buffers nothing, so holding the floor at the default costs
// bandwidth only.
const OVERSIZE_DRAIN_BYTES = Math.max(MAX_BODY_BYTES * 2, DEFAULT_MAX_BODY_BYTES);

class PayloadTooLargeError extends Error {
  constructor(limit) {
    super(`Request body too large: limit is ${limit} bytes`);
    this.name = 'PayloadTooLargeError';
    this.statusCode = 413;
  }
}

// The over-cap path used to call req.destroy() and throw, which destroys the
// underlying socket before any response is written. The caller then saw a
// transport failure with no HTTP status at all — `write EPIPE` /
// `other side closed` — which reads as an upstream outage rather than a proxy
// limit, and cost six scheduled seed-fire-detections runs misdiagnosed as a NASA
// FIRMS connectivity problem. Keep reading and discarding instead so the request
// completes normally and the 413 the handler writes is actually delivered.
//
// Event-driven rather than the shorter `for await (const chunk of req)` for one
// reason: draining to 'end' lets the request COMPLETE, so the connection stays
// reusable. Measured — a second request on the same socket after a 413 succeeds.
// Abandoning the body instead (a `break`) does deliver the status, but ends the
// connection. The single req.destroy() is also explicit and greppable here, and
// a test pins it to the drain-cap branch and nowhere else — which matters,
// because destroying before a response is written is the whole #7099 bug.
function readBody(req, limit = MAX_BODY_BYTES, drainLimit = OVERSIZE_DRAIN_BYTES) {
  return new Promise((resolve, reject) => {
    // Well-behaved clients declare Content-Length, so the cheapest and most
    // reliable rejection is before a single byte is buffered: no drain budget is
    // spent, and the 413 is deliverable no matter how far over the cap the body
    // is. Node's own resOnFinish dumps the unread body once the response
    // finishes, so the caller reads the status instead of a reset. Without this,
    // anything past drainLimit falls to the destroy branch below and the caller
    // is back to a statusless EPIPE — the #7099 symptom.
    //
    // Accepted trade-off: Node's dump is not bounded by drainLimit, so a client
    // that declares a huge body still gets those bytes read and discarded. That
    // costs bandwidth, not memory (nothing is buffered), and reaching it needs
    // both SRH_TOKEN and access to a port compose binds to 127.0.0.1 — a caller
    // who has those can issue Redis commands anyway. Bounding it instead would
    // mean closing the connection on every oversize request, losing the
    // keep-alive property the drain below exists to preserve.
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      const err = new PayloadTooLargeError(limit);
      err.remoteAddress = req.socket?.remoteAddress;
      reject(err);
      return;
    }

    let chunks = [];
    let totalLength = 0;
    let overflowed = false;
    let settled = false;

    const settle = (err, value) => {
      if (settled) return;
      settled = true;
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      if (err) reject(err);
      else resolve(value);
    };

    const onData = (chunk) => {
      totalLength += chunk.length;
      if (!overflowed && totalLength > limit) {
        overflowed = true;
        chunks = []; // release what was buffered; it can never be used now
      }
      if (overflowed) {
        if (totalLength > drainLimit) {
          // Read the peer address BEFORE destroying — afterwards req.socket is
          // gone, and this is exactly the branch where the client receives no
          // response and the log line is the only surviving record.
          const err = new PayloadTooLargeError(limit);
          err.remoteAddress = req.socket?.remoteAddress;
          req.destroy();
          settle(err);
        }
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      if (overflowed) settle(new PayloadTooLargeError(limit));
      else settle(null, Buffer.concat(chunks).toString());
    };
    const onError = (err) => settle(err);

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

// Errors that carry a statusCode answer with it, so the caller gets a diagnosable
// HTTP status (413 is already in the seeder's PERMANENT_4XX_STATUSES, so
// atomicPublish aborts immediately instead of burning its retries on a limit that
// will never pass). Everything else stays a 500.
function respondError(res, err) {
  const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
  // Log BEFORE any guard that can return early: when the response can no longer
  // be written the client gets nothing, and this line is then the only surviving
  // record of the rejection. #7099 was a six-run misdiagnosis precisely because
  // the container log said nothing while the caller saw an unexplained transport
  // failure — `docker compose logs redis-rest` must corroborate every rejection.
  if (status === 413) {
    const from = err.remoteAddress || res.socket?.remoteAddress || 'unknown';
    console.warn(`Rejected oversized request body from ${from}: ${err.message}`);
  } else if (status >= 500) {
    // Same reasoning one status class over. A blocked command already logs
    // itself in assertCommandAllowed; a 500 logged nothing, and the primary
    // caller discards the body (`console.warn('[redis] runRedisTransaction HTTP
    // ' + response.status)` in server/_shared/redis.ts), so a re-run of #8265
    // would leave `docker compose logs redis-rest` silent and the app log
    // holding a bare status with no cause. That is the same blind spot the
    // HSETNX/HINCRBY gap sat in for months (#6937).
    console.error(`Request failed (HTTP ${status}): ${err?.message || 'Internal error'}`);
  }
  // headersSent is checked separately from the writability guard below: if
  // something threw between writeHead() and end(), the response is neither ended
  // nor destroyed, so that guard passes and a second writeHead() throws
  // ERR_HTTP_HEADERS_SENT — from inside an async handler's catch, i.e. an
  // unhandled rejection that exits the process. No current path reaches it (every
  // writeHead/end pair here is synchronous and adjacent); this keeps a future one
  // from turning a handled error into a crash.
  if (res.headersSent) {
    res.destroy();
    return;
  }
  if (res.writableEnded || res.destroyed || res.socket?.destroyed) return;
  res.writeHead(status);
  res.end(JSON.stringify({ error: err?.message || 'Internal error' }));
}

const server = http.createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json');

  if (!checkAuth(req)) {
    res.writeHead(401);
    res.end(JSON.stringify({ error: 'Unauthorized' }));
    return;
  }

  try {
    // POST / — single command
    if (req.method === 'POST' && (req.url === '/' || req.url === '')) {
      const body = JSON.parse(await readBody(req));
      const result = await runCommand(body);
      res.writeHead(200);
      res.end(JSON.stringify({ result }));
      return;
    }

    // POST /pipeline — batch commands
    if (req.method === 'POST' && req.url === '/pipeline') {
      const commands = JSON.parse(await readBody(req));
      const results = [];
      for (const cmd of commands) {
        try {
          const result = await runCommand(cmd);
          results.push({ result });
        } catch (err) {
          results.push({ error: err.message });
        }
      }
      res.writeHead(200);
      res.end(JSON.stringify(results));
      return;
    }

    // POST /multi-exec — transaction
    if (req.method === 'POST' && req.url === '/multi-exec') {
      const commands = JSON.parse(await readBody(req));
      const multi = client.multi();
      for (const cmd of commands) {
        // 403 means one thing: the gate refused this command. It used to mean
        // "something threw somewhere in here" — the try wrapped the queueing
        // call too, so the TypeError below was reported to operators as an
        // authorization failure, and #8265 read as a misconfigured REDIS_TOKEN
        // for as long as it did.
        //
        // Narrowing the try is not enough on its own: commandForExecution
        // itself throws a TypeError, not a gate rejection, when a body element
        // is null or undefined (`String(args[0])`). Keying on the tag rather
        // than on "this line threw" is what keeps a malformed body out of the
        // 403 channel. Everything untagged falls through to respondError().
        let queuedCommand;
        try {
          queuedCommand = commandForExecution(cmd);
        } catch (err) {
          if (!err?.commandNotAllowed) throw err;
          res.writeHead(403);
          res.end(JSON.stringify({ error: err.message }));
          return;
        }
        // addCommand, not sendCommand: sendCommand is a method on the node-redis
        // CLIENT, and the v4 transaction chain (redis@4, per
        // docker/Dockerfile.redis-rest) queues raw commands with addCommand. The
        // wrong one made every /multi-exec fail, so both seeders that publish
        // exclusively through it — seed-fred-rates, seed-bis-extended — never
        // wrote a key on a self-hosted install (#8265).
        multi.addCommand(queuedCommand);
      }
      // exec() rejects two different ways, and only one of them is a response
      // rather than a failure. Both were unreachable until #8265 was fixed —
      // nothing was ever queued — so neither has run in production.
      //
      // MultiErrorReply means the transaction RAN and some commands replied
      // with an error; node-redis hides the ordered replies on err.replies
      // instead of returning them. Upstash answers that with HTTP 200 and an
      // ordered array carrying {error} for the failed entries — the shape
      // /pipeline above emits and the shape server/_shared/redis.ts already
      // scans (`data.find((item) => item.error || item.result === 'ERR')`), a
      // branch that could never fire while this route always threw. Before
      // this, one WRONGTYPE turned a transaction that DID run into an opaque
      // 500 naming neither the command nor the error.
      //
      // Everything else — a bare ErrorReply from Redis refusing a command at
      // QUEUE time, a dropped socket, a closed client — stays a 500, on
      // purpose. It is tempting to split the queue-time refusal off as a
      // permanent 4xx so a deterministic mistake (bad arity) stops burning the
      // caller's retry budget, but node-redis raises `-LOADING`, `-BUSY`,
      // `-MASTERDOWN` and other transient states through that exact same bare
      // type. A self-hosted Redis restarting answers `-LOADING` for a few
      // seconds; classifying that as permanent would make atomicPublish skip
      // the whole publication instead of retrying past it, so the mistake
      // costs a stale cycle while the one it avoids costs two retries. Failing
      // toward retryable is the cheaper error here.
      let results;
      try {
        results = await multi.exec();
      } catch (err) {
        if (Array.isArray(err?.replies)) {
          res.writeHead(200);
          res.end(JSON.stringify(err.replies.map((reply) => (
            reply instanceof Error ? { error: reply.message } : { result: reply }
          ))));
          return;
        }
        throw err;
      }
      res.writeHead(200);
      res.end(JSON.stringify(results.map((r) => ({ result: r }))));
      return;
    }

    // GET / — welcome
    if (req.method === 'GET' && (req.url === '/' || req.url === '')) {
      res.writeHead(200);
      res.end('"Welcome to Serverless Redis HTTP!"');
      return;
    }

    // GET /{command}/{args...} — REST style
    if (req.method === 'GET') {
      const pathname = new URL(req.url, 'http://localhost').pathname;
      const parts = pathname.slice(1).split('/').map(decodeURIComponent);
      if (parts.length === 0 || !parts[0]) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'No command specified' }));
        return;
      }
      const result = await runCommand(parts);
      res.writeHead(200);
      res.end(JSON.stringify({ result }));
      return;
    }

    // POST /{command}/{args...} — Upstash-compatible path-based POST
    // Used by setCachedJson(): POST /set/<key>/<value>/EX/<ttl>
    if (req.method === 'POST') {
      const pathname = new URL(req.url, 'http://localhost').pathname;
      const parts = pathname.slice(1).split('/').map(decodeURIComponent);
      if (parts.length === 0 || !parts[0]) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'No command specified' }));
        return;
      }
      const result = await runCommand(parts);
      res.writeHead(200);
      res.end(JSON.stringify({ result }));
      return;
    }

    // OPTIONS
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(404);
    res.end(JSON.stringify({ error: 'Not found' }));
  } catch (err) {
    respondError(res, err);
  }
});

server.listen(PORT, BIND_HOST, () => {
  console.log(`Redis REST proxy listening on ${BIND_HOST}:${PORT}`);
});
