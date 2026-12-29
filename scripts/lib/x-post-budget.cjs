'use strict';

const { createHash, randomUUID } = require('node:crypto');

// The daily limit is the scheduled hold below plus 95 spare Posts, one full
// Company Monitoring lease (MAX_COMPANY_MONITORING_X_RETURNED_POSTS). The
// monthly limit covers a 31-day month at the daily limit.
const DEFAULT_X_POST_DAILY_LIMIT = 650;
const DEFAULT_X_POST_MONTHLY_LIMIT = 20_500;
const DEFAULT_X_CURATED_DAILY_COVERAGE_POSTS = 505;
// Japan MOD discovery reads the Joint Staff timeline once per 12-hour UTC slot.
// Without a hold, on-demand Company Monitoring spends the spare capacity first
// and the scheduled read is refused for the rest of the UTC day.
const JAPAN_MOD_X_SLOT_POSTS = 25;
const JAPAN_MOD_X_DAILY_SLOTS = 2;
const DEFAULT_X_DAILY_COVERAGE_POSTS = DEFAULT_X_CURATED_DAILY_COVERAGE_POSTS
  + (JAPAN_MOD_X_SLOT_POSTS * JAPAN_MOD_X_DAILY_SLOTS);
// Every producer builds its budget from this. The previous total keeps a day
// whose stored model predates the Japan hold admissible: RESERVE_LUA refuses an
// upward same-day model change, so that day runs on the lower model instead.
const X_SHARED_COVERAGE_MODEL = Object.freeze({
  dailyCoveragePosts: DEFAULT_X_DAILY_COVERAGE_POSTS,
  previousDailyCoveragePosts: DEFAULT_X_CURATED_DAILY_COVERAGE_POSTS,
});
const X_POST_COST_USD_MICROS = 5_000;
const DEFAULT_RESERVATION_TTL_SECONDS = 60 * 60;
const MAX_RECEIPT_BYTES = 64 * 1024;
const DEFAULT_KEY_PREFIX = 'intelligence:x-post-budget:v1';
const X_POST_RETURNING_PATHS = [
  /^\/2\/tweets$/,
  /^\/2\/tweets\/[1-9]\d{0,18}$/,
  /^\/2\/tweets\/[1-9]\d{0,18}\/quote_tweets$/,
  /^\/2\/tweets\/(?:search\/(?:recent|all|stream)|sample\/stream)$/,
  /^\/2\/users\/[1-9]\d{0,18}\/(?:tweets|mentions|liked_tweets|bookmarks|timelines\/reverse_chronological)$/,
  /^\/2\/lists\/[^/]+\/tweets$/,
  /^\/2\/spaces\/[^/]+\/tweets$/,
];
const unusedTransportAdmissions = new WeakSet();

function isXPostReturningUrl(value) {
  let url;
  try {
    url = value instanceof URL ? value : new URL(String(value), 'https://api.x.com');
  } catch {
    return false;
  }
  return url.origin === 'https://api.x.com'
    && X_POST_RETURNING_PATHS.some((pattern) => pattern.test(url.pathname));
}

function issueXPostBudgetAdmission() {
  const admission = Object.freeze({});
  unusedTransportAdmissions.add(admission);
  return admission;
}

function assertXPostBudgetAdmission(url, admission) {
  if (isXPostReturningUrl(url) && !unusedTransportAdmissions.delete(admission)) {
    throw new Error('X Post-returning request requires unused shared budget admission');
  }
}

// Reservations are conservative until a response is known. Admission consumes
// coverage and once-per-day work so an unknown outcome cannot run twice.
// Settlement releases unused capacity and publishes an optional replay receipt.
//
// ADMISSION IS THE SOLE COMMIT POINT for the coverage marker and the
// once-per-day key. SETTLE_LUA deliberately holds no release branch for either:
// it used to match the once key against the reservation key, which stopped
// matching the moment RESERVE started writing the literal "done", leaving dead
// code that read as a working rollback. A failed once-per-day item therefore
// stays consumed until its EXAT day expiry -- that is the intended trade, since
// an unknown X request outcome must never be retried on the same paid budget.
// Unknown transport outcomes keep their full reservation because X may have
// returned billable Posts before the connection failed.
//
// A lost Redis reply is different: X has not been called yet. Repeating RESERVE
// with the same reservation id returns the committed admission unchanged, so
// the caller can ask again without charging twice or losing the slot.
// A delayed first call that arrives after settlement is refused unchanged.
// A retry refused because the source window ended in the meantime settles its
// own reservation at zero, so the committed charge and lock do not outlive it.
// Repeating SETTLE after a lost reply is also safe: a committed settlement with
// the same count and receipt is returned as already settled, with no second refund.
const RESERVE_LUA = [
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

const SETTLE_LUA = [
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

const ACK_RECEIPTS_LUA = [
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

const STATUS_LUA = [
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

function positiveInteger(value, fallback, name) {
  if (value == null || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error(`${name} must be a positive integer`);
  return parsed;
}

function boundedNonNegativeInteger(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function periodFor(nowMs) {
  const date = new Date(nowMs);
  if (!Number.isFinite(date.getTime())) throw new Error('X Post budget clock returned an invalid time');
  const year = date.getUTCFullYear();
  const monthIndex = date.getUTCMonth();
  const day = date.getUTCDate();
  const dayLabel = `${year}-${String(monthIndex + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const monthLabel = `${year}-${String(monthIndex + 1).padStart(2, '0')}`;
  const nextDayMs = Date.UTC(year, monthIndex, day + 1);
  const nextMonthMs = Date.UTC(year, monthIndex + 1, 1);
  return {
    day: dayLabel,
    month: monthLabel,
    dayExpiresAtSeconds: Math.floor((nextDayMs + 2 * 24 * 60 * 60 * 1000) / 1000),
    monthExpiresAtSeconds: Math.floor((nextMonthMs + 2 * 24 * 60 * 60 * 1000) / 1000),
    dayOfMonth: day,
    daysInMonth: new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate(),
  };
}

function integerAt(result, index) {
  const parsed = Number(Array.isArray(result) ? result[index] : NaN);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function nonNegativeAt(result, index) {
  const parsed = integerAt(result, index);
  return parsed == null || parsed < 0 ? null : parsed;
}

function stringAt(result, index) {
  const value = Array.isArray(result) ? result[index] : null;
  return typeof value === 'string' ? value : null;
}

function budgetStatus({
  available,
  period,
  dailyUsed,
  monthlyUsed,
  dailyCoverageHeld,
  dailyLimit,
  monthlyLimit,
  costUsdMicrosPerPost,
  nextRequestedPosts = 0,
  nextCoverageUnitPosts = 0,
  nextRequestBlockedReason = null,
}) {
  const safeDailyUsed = boundedNonNegativeInteger(dailyUsed);
  const safeMonthlyUsed = boundedNonNegativeInteger(monthlyUsed);
  const safeDailyCoverageHeld = boundedNonNegativeInteger(dailyCoverageHeld);
  const projectedMonthlyPosts = period.dayOfMonth > 0
    ? Math.ceil((safeMonthlyUsed / period.dayOfMonth) * period.daysInMonth)
    : safeMonthlyUsed;
  const safeNextRequestedPosts = boundedNonNegativeInteger(nextRequestedPosts);
  const safeNextCoverageUnitPosts = boundedNonNegativeInteger(nextCoverageUnitPosts);
  const nextCoverageHeld = Math.max(0, safeDailyCoverageHeld - safeNextCoverageUnitPosts);
  const nextRequestDailyProjected = safeDailyUsed + safeNextRequestedPosts + nextCoverageHeld;
  const nextRequestMonthlyProjected = safeMonthlyUsed + safeNextRequestedPosts + nextCoverageHeld;
  return {
    available: Boolean(available),
    day: period.day,
    month: period.month,
    dailyLimit,
    dailyUsed: safeDailyUsed,
    dailyRemaining: Math.max(0, dailyLimit - safeDailyUsed),
    dailyCoverageHeld: safeDailyCoverageHeld,
    dailySpendableRemaining: Math.max(0, dailyLimit - safeDailyUsed - safeDailyCoverageHeld),
    monthlyLimit,
    monthlyUsed: safeMonthlyUsed,
    monthlyRemaining: Math.max(0, monthlyLimit - safeMonthlyUsed),
    monthlyCostUsdMicros: safeMonthlyUsed * costUsdMicrosPerPost,
    projectedMonthlyPosts,
    projectedMonthlyCostUsdMicros: projectedMonthlyPosts * costUsdMicrosPerPost,
    exhausted: safeDailyUsed >= dailyLimit || safeMonthlyUsed >= monthlyLimit,
    ...(safeNextRequestedPosts > 0 ? {
      nextRequestedPosts: safeNextRequestedPosts,
      nextCoverageUnitPosts: safeNextCoverageUnitPosts,
      nextRequestDailyProjected,
      nextRequestMonthlyProjected,
      nextRequestAdmissible: nextRequestBlockedReason == null
        && nextRequestDailyProjected <= dailyLimit
        && nextRequestMonthlyProjected <= monthlyLimit,
      ...(nextRequestBlockedReason ? { nextRequestBlockedReason } : {}),
    } : {}),
  };
}

function projectCoverageHold({
  coverageHeld,
  coverageState,
  coverageModel,
  expectedTotal,
  coverageUnitPosts,
  dailyLimit,
}) {
  const blocked = () => ({ coverageHeld, blockedReason: 'coverage_model_mismatch' });
  if (coverageState === 0 && coverageModel === '') {
    if (expectedTotal === 0) return { coverageHeld: 0, blockedReason: null };
    return expectedTotal <= dailyLimit
      ? { coverageHeld: expectedTotal, blockedReason: null }
      : blocked();
  }
  if (coverageState !== 1 || coverageModel === '') return blocked();
  const modelMatch = /^fixed-slots-v1:([1-9]\d*)$/.exec(coverageModel);
  const storedTotal = Number(modelMatch?.[1]);
  if (!Number.isSafeInteger(storedTotal) || storedTotal > dailyLimit
    || coverageHeld > storedTotal || storedTotal < expectedTotal) return blocked();
  const spent = storedTotal - coverageHeld;
  if (spent > expectedTotal) return blocked();
  const effectiveHeld = expectedTotal - spent;
  return effectiveHeld >= coverageUnitPosts
    ? { coverageHeld: effectiveHeld, blockedReason: null }
    : blocked();
}

function xPostBudgetServiceStatus(value) {
  return value?.available === true
    && value.exhausted !== true
    && value.nextRequestAdmissible !== false
    ? 'ok'
    : 'degraded';
}

function unavailableStatus(period, options) {
  return budgetStatus({
    available: false,
    period,
    dailyUsed: 0,
    monthlyUsed: 0,
    dailyCoverageHeld: 0,
    ...options,
  });
}

async function runBudgetAttempts(run, phase, id, day, trace) {
  const reserve = phase === 'reserve';
  const reservation = trace ? createHash('sha256').update(id).digest('hex').slice(0, 16) : undefined;
  for (let attempt = 1; ; attempt++) {
    trace?.(`${phase}_start`, { reservation, day, attempt });
    const reply = await run();
    const code = reserve ? nonNegativeAt(reply, 0) : integerAt(reply, 0);
    if (trace) {
      let result = 'unknown';
      const validCounters = [1, 2, reserve ? 4 : 5].every(index => nonNegativeAt(reply, index) !== null);
      if (validCounters && code !== null) {
        if (reserve && code === 1) result = 'admitted';
        if (reserve && code === 0) result = 'denied';
        if (!reserve) result = code === 2 ? 'replayed' : code === 1 ? 'settled' : 'refused';
      }
      trace(`${phase}_reply`, { reservation, day, attempt, result });
    }
    if (code !== null || attempt === 2) return reply;
  }
}

function createXPostBudget(options = {}) {
  const evalCommand = options.evalCommand;
  if (typeof evalCommand !== 'function') throw new Error('X Post budget requires evalCommand');
  const now = options.now ?? Date.now;
  const idFactory = options.idFactory ?? randomUUID;
  const keyPrefix = String(options.keyPrefix || DEFAULT_KEY_PREFIX).replace(/:+$/, '');
  const dailyLimit = positiveInteger(options.dailyLimit, DEFAULT_X_POST_DAILY_LIMIT, 'dailyLimit');
  const monthlyLimit = positiveInteger(options.monthlyLimit, DEFAULT_X_POST_MONTHLY_LIMIT, 'monthlyLimit');
  const dailyCoveragePosts = boundedNonNegativeInteger(options.dailyCoveragePosts);
  const previousDailyCoveragePosts = boundedNonNegativeInteger(options.previousDailyCoveragePosts);
  if (previousDailyCoveragePosts >= dailyCoveragePosts && options.previousDailyCoveragePosts != null) {
    throw new Error('previousDailyCoveragePosts must be below dailyCoveragePosts');
  }
  const costUsdMicrosPerPost = positiveInteger(options.costUsdMicrosPerPost, X_POST_COST_USD_MICROS, 'costUsdMicrosPerPost');
  const reservationTtlSeconds = positiveInteger(
    options.reservationTtlSeconds,
    DEFAULT_RESERVATION_TTL_SECONDS,
    'reservationTtlSeconds',
  );
  const keysFor = (period, reservationId, onceScope, coverageId, receiptScope) => ({
    dayKey: `${keyPrefix}:day:${period.day}`,
    monthKey: `${keyPrefix}:month:${period.month}`,
    coverageHoldKey: `${keyPrefix}:coverage-held:${period.day}`,
    coverageModelKey: `${keyPrefix}:coverage-model:${period.day}`,
    ...(reservationId ? { reservationKey: `${keyPrefix}:reservation:${reservationId}` } : {}),
    ...(onceScope ? { onceKey: `${keyPrefix}:once:${period.day}:${onceScope}` } : {}),
    ...(coverageId ? { coverageMarkerKey: `${keyPrefix}:coverage-accounted:${period.day}:${coverageId}` } : {}),
    receiptKey: `${keyPrefix}:receipt:${receiptScope || 'none'}`,
    inflightKey: `${keyPrefix}:receipt-inflight:${receiptScope || 'none'}:${coverageId || 'none'}`,
  });

  const toStatus = (
    period,
    dailyUsed,
    monthlyUsed,
    dailyCoverageHeld = 0,
    available = true,
    nextRequest = {},
  ) => budgetStatus({
    available,
    period,
    dailyUsed,
    monthlyUsed,
    dailyCoverageHeld,
    dailyLimit,
    monthlyLimit,
    costUsdMicrosPerPost,
    nextRequestedPosts: nextRequest.requestedPosts,
    nextCoverageUnitPosts: nextRequest.coverageUnitPosts,
    nextRequestBlockedReason: nextRequest.blockedReason,
  });

  // A coverage unit marked previousModelCoverageUnit: false has no slot in the
  // previous model, so on a previous-model day it reads from spare capacity.
  const previousModelRequest = (request) => {
    if (request.previousModelCoverageUnit !== false) return request;
    const { coverageId: _coverageId, coverageUnitPosts: _coverageUnitPosts, ...spareRequest } = request;
    return spareRequest;
  };

  async function reserve(request = {}) {
    const admission = await reserveAgainst(request, dailyCoveragePosts);
    if (admission.reason !== 'coverage_model_mismatch' || !previousDailyCoveragePosts) return admission;
    // Code 6 returns before RESERVE_LUA writes anything, so retrying is safe.
    return reserveAgainst(previousModelRequest(request), previousDailyCoveragePosts);
  }

  async function reserveAgainst(request, modelCoveragePosts) {
    const requestedPosts = positiveInteger(request.requestedPosts, 0, 'requestedPosts');
    if (!requestedPosts) throw new Error('requestedPosts must be a positive integer');
    const coverageTotal = Math.min(
      dailyLimit,
      Math.max(modelCoveragePosts, boundedNonNegativeInteger(request.coverageTotal)),
    );
    const coverageUnitPosts = boundedNonNegativeInteger(request.coverageUnitPosts);
    const deadlineMs = request.deadlineMs == null ? 0 : Number(request.deadlineMs);
    if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 0) {
      throw new Error('deadlineMs must be a non-negative safe integer');
    }
    const period = periodFor(now());
    const rawId = String(idFactory());
    const reservationId = rawId.replace(/[^A-Za-z0-9:_-]/g, '');
    if (!reservationId) throw new Error('X Post budget reservation id is invalid');
    const scopePart = (value) => String(value || 'unknown').replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 80);
    const onceScope = `${scopePart(request.consumer)}:${scopePart(request.operation)}`;
    const rawCoverageId = request.coverageId == null ? '' : String(request.coverageId);
    const hasCoverageUnit = coverageUnitPosts > 0 || rawCoverageId !== '';
    if (hasCoverageUnit && (!rawCoverageId || coverageTotal <= 0 || coverageUnitPosts <= 0 || coverageUnitPosts > coverageTotal)) {
      throw new Error('X Post budget coverage unit is invalid');
    }
    const coverageId = hasCoverageUnit ? scopePart(rawCoverageId) : 'none';
    const coverageModel = `fixed-slots-v1:${coverageTotal}`;
    const rawReceiptScope = request.receiptScope == null ? '' : String(request.receiptScope);
    const hasReceipt = rawReceiptScope !== '';
    const receiptScope = hasReceipt ? scopePart(rawReceiptScope) : 'none';
    const keys = keysFor(period, reservationId, onceScope, coverageId, receiptScope);
    const runReserve = async () => {
      try {
        return await evalCommand(
          RESERVE_LUA,
          [
            keys.dayKey,
            keys.monthKey,
            keys.reservationKey,
            keys.onceKey,
            keys.coverageHoldKey,
            keys.coverageMarkerKey,
            keys.receiptKey,
            keys.inflightKey,
            keys.coverageModelKey,
          ],
          [
            String(requestedPosts),
            String(coverageTotal),
            String(dailyLimit),
            String(monthlyLimit),
            String(period.dayExpiresAtSeconds),
            String(period.monthExpiresAtSeconds),
            String(reservationTtlSeconds),
            request.oncePerDay === true ? '1' : '0',
            String(coverageUnitPosts),
            hasCoverageUnit ? '1' : '0',
            hasReceipt ? '1' : '0',
            coverageModel,
            String(deadlineMs),
          ],
        );
      } catch {
        return null;
      }
    };
    const result = await runBudgetAttempts(runReserve, 'reserve', reservationId, period.day, request.trace);
    const admitted = nonNegativeAt(result, 0);
    const dailyUsed = nonNegativeAt(result, 1);
    const monthlyUsed = nonNegativeAt(result, 2);
    const reasonCode = nonNegativeAt(result, 3);
    const dailyCoverageHeld = nonNegativeAt(result, 4);
    if (admitted === 0 && reasonCode === 6 && dailyUsed !== null && monthlyUsed !== null) {
      return {
        allowed: false,
        reason: 'coverage_model_mismatch',
        status: unavailableStatus(period, { dailyLimit, monthlyLimit, costUsdMicrosPerPost }),
      };
    }
    if (admitted === null || dailyUsed === null || monthlyUsed === null || dailyCoverageHeld === null) {
      return {
        allowed: false,
        reason: 'budget_unavailable',
        status: unavailableStatus(period, { dailyLimit, monthlyLimit, costUsdMicrosPerPost }),
      };
    }
    const status = toStatus(period, dailyUsed, monthlyUsed, dailyCoverageHeld);
    if (admitted !== 1) {
      if (reasonCode === 4) {
        const receiptRaw = Array.isArray(result) ? result[5] : null;
        if (typeof receiptRaw !== 'string' || !receiptRaw) {
          return {
            allowed: false,
            reason: 'budget_unavailable',
            status: unavailableStatus(period, { dailyLimit, monthlyLimit, costUsdMicrosPerPost }),
          };
        }
        return {
          allowed: false,
          reason: 'pending_receipt',
          receiptRaw,
          receiptKey: keys.receiptKey,
          status,
        };
      }
      const reason = {
        2: 'monthly_limit',
        3: 'already_run',
        5: 'receipt_inflight',
        6: 'coverage_model_mismatch',
        7: 'source_window_expired',
      }[reasonCode] || 'daily_limit';
      if (reasonCode === 7) {
        // A first RESERVE whose reply was lost may have committed this id before
        // the retry was refused here. X was never called, so settle it at zero:
        // that refunds the posts and drops the in-flight receipt lock. Without a
        // committed reservation SETTLE writes nothing. Best effort (#12702).
        const released = await settle({
          id: reservationId,
          reservedPosts: requestedPosts,
          period,
          ...(hasReceipt ? { receiptKey: keys.receiptKey, inflightKey: keys.inflightKey } : {}),
        }, 0, null, { discardReceipt: true }).catch(() => null);
        // Report the counters after the refund, not the ones read before it.
        if (released?.settled) return { allowed: false, reason, status: released.status };
      }
      return { allowed: false, reason, status };
    }
    return {
      allowed: true,
      reservation: {
        id: reservationId,
        reservedPosts: requestedPosts,
        period,
        ...(request.oncePerDay === true ? { onceKey: keys.onceKey } : {}),
        ...(hasCoverageUnit ? {
          coverageMarkerKey: keys.coverageMarkerKey,
          coverageUnitPosts,
        } : {}),
        ...(hasReceipt ? { receiptKey: keys.receiptKey, inflightKey: keys.inflightKey } : {}),
      },
      status,
    };
  }

  async function settle(reservation, actualPosts, receipt = null, settlementOptions = {}) {
    if (!reservation?.id || !reservation?.period?.day || !reservation?.period?.month) {
      throw new Error('X Post budget reservation is invalid');
    }
    const actual = Number(actualPosts);
    if (!Number.isSafeInteger(actual) || actual < 0 || actual > reservation.reservedPosts) {
      return {
        settled: false,
        reason: 'invalid_return_count',
        status: await status(),
      };
    }
    const hasReceiptScope = Boolean(reservation.receiptKey);
    const storeReceipt = hasReceiptScope && settlementOptions.discardReceipt !== true;
    let receiptJson = '';
    let receiptHash = '-';
    if (storeReceipt) {
      try {
        receiptJson = JSON.stringify(receipt);
      } catch {
        receiptJson = '';
      }
      if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)
        || typeof receiptJson !== 'string' || Buffer.byteLength(receiptJson) > MAX_RECEIPT_BYTES) {
        return {
          settled: false,
          reason: 'invalid_receipt',
          status: await status(),
        };
      }
      receiptHash = createHash('sha256').update(receiptJson).digest('hex');
    }
    const keys = keysFor(reservation.period, reservation.id);
    const runSettle = async () => {
      try {
        return await evalCommand(
          SETTLE_LUA,
          [
            keys.dayKey,
            keys.monthKey,
            keys.reservationKey,
            keys.coverageHoldKey,
            reservation.receiptKey || keys.receiptKey,
            reservation.inflightKey || keys.inflightKey,
          ],
          [
            String(actual),
            String(reservation.period.dayExpiresAtSeconds),
            hasReceiptScope ? '1' : '0',
            receiptJson,
            receiptHash,
            storeReceipt ? '1' : '0',
          ],
        );
      } catch {
        return null;
      }
    };
    const result = await runBudgetAttempts(runSettle, 'settle', reservation.id, reservation.period.day, settlementOptions.trace);
    const settlementCode = integerAt(result, 0);
    const dailyUsed = nonNegativeAt(result, 1);
    const monthlyUsed = nonNegativeAt(result, 2);
    const dailyCoverageHeld = nonNegativeAt(result, 5);
    if (settlementCode === null || dailyUsed === null || monthlyUsed === null || dailyCoverageHeld === null) {
      return {
        settled: false,
        reason: 'budget_unavailable',
        status: unavailableStatus(reservation.period, { dailyLimit, monthlyLimit, costUsdMicrosPerPost }),
      };
    }
    return {
      settled: settlementCode === 1 || settlementCode === 2,
      ...(settlementCode === 2 ? { idempotent: true } : {}),
      ...(settlementCode === -3
        ? { reason: 'receipt_conflict' }
        : settlementCode === -2
          ? { reason: 'settlement_conflict' }
          : settlementCode === -1
            ? { reason: 'invalid_return_count' }
          : settlementCode === 0
            ? { reason: 'reservation_missing' }
            : {}),
      ...(storeReceipt && (settlementCode === 1 || settlementCode === 2)
        ? { receiptAck: { key: reservation.receiptKey, expected: receiptJson } }
        : {}),
      status: toStatus(reservation.period, dailyUsed, monthlyUsed, dailyCoverageHeld),
    };
  }

  async function releaseReceiptInflight(reservation) {
    if (!reservation?.id || !reservation?.period || !reservation?.inflightKey) return true;
    const reservationKey = keysFor(reservation.period, reservation.id).reservationKey;
    let result;
    try {
      result = await evalCommand(
        ACK_RECEIPTS_LUA,
        [reservation.inflightKey],
        [reservationKey],
      );
    } catch {
      result = null;
    }
    return Number(result) === 1;
  }

  async function withReturnedPosts(request = {}) {
    if (typeof request.execute !== 'function') throw new Error('X Post budget requires execute');
    const admission = await reserve(request);
    request.trace?.('admission', { result: admission.allowed ? 'allowed' : admission.reason });
    if (!admission.allowed) {
      if (admission.reason !== 'pending_receipt') return admission;
      let receipt;
      try {
        receipt = JSON.parse(admission.receiptRaw);
      } catch {
        receipt = null;
      }
      if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) || receipt.version !== 1) {
        return {
          allowed: true,
          completed: true,
          reusedReceipt: true,
          receipt: null,
          receiptAck: { key: admission.receiptKey, expected: admission.receiptRaw },
          reason: 'invalid_pending_receipt',
          returnedPosts: 0,
          status: admission.status,
        };
      }
      return {
        allowed: true,
        completed: true,
        reusedReceipt: true,
        receipt,
        receiptAck: { key: admission.receiptKey, expected: admission.receiptRaw },
        returnedPosts: 0,
        status: admission.status,
      };
    }

    let result;
    try {
      result = await request.execute(admission, issueXPostBudgetAdmission());
    } catch (error) {
      request.trace?.('settlement', { result: 'skipped_request_failed' });
      await releaseReceiptInflight(admission.reservation);
      if (error && typeof error === 'object') error.xPostBudgetStatus = admission.status;
      throw error;
    }

    const hasCompletedResponse = result?.response && typeof result.response.ok === 'boolean';
    const responseOk = result?.response?.ok === true;
    const body = result?.body;
    let returnedPosts = null;
    if (hasCompletedResponse && !responseOk) {
      returnedPosts = 0;
    } else if (responseOk && result.response.status === 204) {
      returnedPosts = 0;
    } else if (responseOk && body && typeof body === 'object' && !Array.isArray(body)) {
      if (Array.isArray(body.data)) returnedPosts = body.data.length;
      else if (body.data == null && Number(body.meta?.result_count) === 0) returnedPosts = 0;
      else if (body.data == null && Array.isArray(body.errors) && body.errors.length > 0) returnedPosts = 0;
    }
    if (returnedPosts == null || returnedPosts > admission.reservation.reservedPosts) {
      request.trace?.('settlement', { result: 'unsettled_response' });
      await releaseReceiptInflight(admission.reservation);
      return {
        allowed: true,
        completed: false,
        reason: 'unsettled_response',
        result,
        status: admission.status,
      };
    }

    let receipt = null;
    if (responseOk && typeof request.receiptFromResult === 'function') {
      try {
        receipt = await request.receiptFromResult({ result, admission, returnedPosts });
      } catch {
        receipt = null;
      }
    }
    const settlement = await settle(admission.reservation, returnedPosts, receipt, {
      discardReceipt: !responseOk, trace: request.trace,
    });
    request.trace?.('settlement', { result: settlement.settled ? 'settled' : settlement.reason || 'failed', returnedPosts });
    if (!settlement.settled) await releaseReceiptInflight(admission.reservation);
    return {
      allowed: true,
      completed: settlement.settled,
      ...(settlement.settled ? {} : { reason: settlement.reason || 'settlement_failed' }),
      result,
      returnedPosts,
      ...(settlement.settled && responseOk && receipt ? { receipt, receiptAck: settlement.receiptAck } : {}),
      status: settlement.status,
    };
  }

  async function ackReceipts(receipts = []) {
    if (!Array.isArray(receipts) || receipts.length === 0) return true;
    const valid = receipts.every((receipt) => typeof receipt?.key === 'string'
      && receipt.key.startsWith(`${keyPrefix}:receipt:`)
      && typeof receipt.expected === 'string'
      && receipt.expected.length > 0);
    if (!valid) return false;
    let result;
    try {
      result = await evalCommand(
        ACK_RECEIPTS_LUA,
        receipts.map((receipt) => receipt.key),
        receipts.map((receipt) => receipt.expected),
      );
    } catch {
      result = null;
    }
    return Number(result) === receipts.length;
  }

  async function status(nextRequest = {}) {
    const requestedPosts = nextRequest.requestedPosts == null
      ? 0
      : positiveInteger(nextRequest.requestedPosts, 0, 'requestedPosts');
    const coverageUnitPosts = boundedNonNegativeInteger(nextRequest.coverageUnitPosts);
    const period = periodFor(now());
    const keys = keysFor(period);
    let result;
    try {
      result = await evalCommand(
        STATUS_LUA,
        [keys.dayKey, keys.monthKey, keys.coverageHoldKey, keys.coverageModelKey],
        [],
      );
    } catch {
      result = null;
    }
    const dailyUsed = nonNegativeAt(result, 0);
    const monthlyUsed = nonNegativeAt(result, 1);
    const dailyCoverageHeld = nonNegativeAt(result, 2);
    const coverageState = integerAt(result, 3);
    const coverageModel = stringAt(result, 4);
    if (
      dailyUsed === null
      || monthlyUsed === null
      || dailyCoverageHeld === null
      || ![-1, 0, 1].includes(coverageState)
      || coverageModel === null
    ) {
      return unavailableStatus(period, { dailyLimit, monthlyLimit, costUsdMicrosPerPost });
    }
    const project = (expectedTotal, unitPosts) => projectCoverageHold({
      coverageHeld: dailyCoverageHeld,
      coverageState,
      coverageModel,
      expectedTotal,
      coverageUnitPosts: unitPosts,
      dailyLimit,
    });
    let projectedUnitPosts = coverageUnitPosts;
    let projection = requestedPosts > 0
      ? project(dailyCoveragePosts, coverageUnitPosts)
      : { coverageHeld: dailyCoverageHeld, blockedReason: null };
    if (projection.blockedReason && previousDailyCoveragePosts) {
      // Mirror reserve(): a unit without a previous-model slot reads from spare.
      if (nextRequest.previousModelCoverageUnit === false) projectedUnitPosts = 0;
      projection = project(previousDailyCoveragePosts, projectedUnitPosts);
    }
    return toStatus(period, dailyUsed, monthlyUsed, projection.coverageHeld, true, {
      requestedPosts,
      coverageUnitPosts: projectedUnitPosts,
      blockedReason: projection.blockedReason,
    });
  }

  return { reserve, settle, withReturnedPosts, ackReceipts, status };
}

module.exports = {
  DEFAULT_X_POST_DAILY_LIMIT,
  DEFAULT_X_POST_MONTHLY_LIMIT,
  DEFAULT_X_CURATED_DAILY_COVERAGE_POSTS,
  DEFAULT_X_DAILY_COVERAGE_POSTS,
  JAPAN_MOD_X_SLOT_POSTS,
  X_SHARED_COVERAGE_MODEL,
  X_POST_COST_USD_MICROS,
  DEFAULT_RESERVATION_TTL_SECONDS,
  MAX_RECEIPT_BYTES,
  xPostBudgetServiceStatus,
  isXPostReturningUrl,
  assertXPostBudgetAdmission,
  RESERVE_LUA,
  SETTLE_LUA,
  ACK_RECEIPTS_LUA,
  STATUS_LUA,
  createXPostBudget,
};
