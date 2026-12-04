'use strict';

/**
 * Shared webhook daily delivery quota helpers for Railway workers
 * (`scripts/shipping-webhook-worker.mjs` and `scripts/notification-relay.cjs`).
 *
 * Lives under `scripts/lib/` because Railway deploys workers with
 * `rootDirectory: scripts`. Values are pinned to `shared/webhook-limits.ts`
 * and `convex/config/productCatalog.ts` by `tests/webhook-plan-limits.test.mts`.
 */

const { createHash } = require('node:crypto');

const WEBHOOK_PLAN_DAILY_CAPS = Object.freeze({
  free: 0,
  pro_monthly: 25,
  pro_annual: 25,
  pro_monthly_mcp: 25,
  pro_business_monthly: 50,
  pro_business_annual: 50,
  api_starter: 500,
  api_starter_annual: 500,
  api_business: 5_000,
  api_business_annual: 5_000,
  enterprise: 5_000,
});

const DEFAULT_OPERATOR_DAILY_CAP = 5_000;
// Pre-PR legacy records (missing ownerUserId/planKey/dailyDeliveryLimit; max
// 30-day TTL) cannot distinguish API Starter from API Business without a live
// userId lookup. Using 5,000 prevents shrinking existing API Business accounts
// during the 30-day rollout window; every new, rotated, or reactivated record
// carries ownerUserId + exact dailyDeliveryLimit.
const DEFAULT_LEGACY_UNSTAMPED_DAILY_CAP = 5_000;
const SHARED_WEBHOOK_DAILY_COUNTER_PREFIX = 'webhook:daily';
const DAILY_COUNTER_TTL_SECONDS = 172_800; // 48 hours

/**
 * Atomic per-UTC-day slot reservation.
 *
 * KEYS[1]: daily counter key
 * ARGV[1]: positive integer daily limit
 * ARGV[2]: TTL seconds (applied on first increment or if key lacks TTL)
 *
 * Returns new count (1..limit) when admitted, or 0 when the daily cap is
 * already reached (without incrementing past the cap).
 */
const RESERVE_WEBHOOK_DAILY_SLOT_SCRIPT = [
  "local limit = tonumber(ARGV[1])",
  "if not limit or limit <= 0 then return 0 end",
  "local current = tonumber(redis.call('GET', KEYS[1]) or '0')",
  "if current >= limit then return 0 end",
  "local nextVal = redis.call('INCR', KEYS[1])",
  "if nextVal == 1 or redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], tonumber(ARGV[2])) end",
  "return nextVal",
].join(' ');

function utcDayKey(nowMs = Date.now()) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function webhookDailyCounterKey(prefix, ownerId, utcDay) {
  return `${prefix}:${ownerId}:${utcDay}`;
}

/**
 * Computes the same per-account quota tag that `registerWebhook` stores in
 * `record.quotaTag` (`sha256("webhook-user:" + userId)`), so both
 * `shipping-webhook-worker.mjs` and `notification-relay.cjs` share one Redis
 * daily counter per user account.
 */
function userWebhookQuotaTag(userId) {
  return createHash('sha256').update(`webhook-user:${userId}`).digest('hex');
}

function isValidDailyCap(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/**
 * Tier fallback used only when a pre-deploy Convex `/relay/entitlement`
 * response does not yet carry `webhookDeliveriesPerDay`.
 */
function resolveDailyDeliveryLimitByTier(tier) {
  const numericTier = Number(tier);
  if (!Number.isFinite(numericTier) || numericTier < 1) return 0;
  if (numericTier >= 3) return WEBHOOK_PLAN_DAILY_CAPS.enterprise;
  if (numericTier >= 2) return WEBHOOK_PLAN_DAILY_CAPS.api_starter;
  return WEBHOOK_PLAN_DAILY_CAPS.pro_monthly;
}

/**
 * Resolves the fallback daily limit from a stored v2 `WebhookRecord` when live
 * Convex entitlement lookup is unavailable or not applicable (operator keys).
 */
function resolveOwnerDailyLimitFromRecord(record) {
  if (!record || typeof record !== 'object') return DEFAULT_LEGACY_UNSTAMPED_DAILY_CAP;
  if (record.dailyDeliveryLimit === null) return null;
  if (isValidDailyCap(record.dailyDeliveryLimit)) return record.dailyDeliveryLimit;
  if (typeof record.planKey === 'string' && Object.prototype.hasOwnProperty.call(WEBHOOK_PLAN_DAILY_CAPS, record.planKey)) {
    return WEBHOOK_PLAN_DAILY_CAPS[record.planKey];
  }
  return DEFAULT_LEGACY_UNSTAMPED_DAILY_CAP;
}

module.exports = {
  WEBHOOK_PLAN_DAILY_CAPS,
  DEFAULT_OPERATOR_DAILY_CAP,
  DEFAULT_LEGACY_UNSTAMPED_DAILY_CAP,
  SHARED_WEBHOOK_DAILY_COUNTER_PREFIX,
  DAILY_COUNTER_TTL_SECONDS,
  RESERVE_WEBHOOK_DAILY_SLOT_SCRIPT,
  utcDayKey,
  webhookDailyCounterKey,
  userWebhookQuotaTag,
  isValidDailyCap,
  resolveDailyDeliveryLimitByTier,
  resolveOwnerDailyLimitFromRecord,
};
