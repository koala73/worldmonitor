import { v } from "convex/values";
import { internalAction, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import {
  PRODUCT_CATALOG,
  getPlanLimit,
  hasSharedApiBudget,
  type PlanLimitDimension,
} from "./config/productCatalog";
import {
  classifyUsageThreshold,
  getUsageRatio,
  shouldRecoverNotice,
  type ApiPlanLimitCtaKind,
  type ApiPlanLimitNoticeState,
} from "./apiPlanLimitNotices";
import { liveEnterpriseMemberUserIds } from "./lib/enterpriseAccounts";

type ActiveEntitlement = {
  userId: string;
  planKey: string;
  tier: number;
  apiAccess: boolean;
  mcpAccess: boolean;
  /**
   * Active member of a live Enterprise contract account. Contract customers
   * get no self-serve plan-limit notices, emails, or upgrade prompts: the scan
   * skips them before any usage read or notice.
   */
  enterpriseMember?: true;
};

type ScannerUsageRow = {
  userId: string;
  planKey?: string;
  dimension: PlanLimitDimension;
  usage: number;
  minuteBuckets?: number[];
  minuteStart?: number;
  source: string;
  sourceFreshAt?: number;
};

type NoticeInput = {
  state: ApiPlanLimitNoticeState;
  upgradeTargetPlanKey?: string;
  ctaKind: ApiPlanLimitCtaKind;
  blockedReason?: string;
};

type ScannerSummary = {
  dryRun: boolean;
  evaluated: number;
  wouldNotify: number;
  notified: number;
  recovered: number;
  skipped: Array<{ userId?: string; dimension?: string; reason: string }>;
  blocked: Array<{ userId?: string; dimension?: string; reason: string }>;
};

const DAY_MS = 24 * 60 * 60 * 1000;
const AXIOM_QUERY_URL = "https://us-east-1.aws.edge.axiom.co/v1/query/_apl?format=legacy";

const dimensionValidator = v.union(
  v.literal("api_daily_requests"),
  v.literal("api_minute_burst"),
  v.literal("mcp_daily_calls"),
  v.literal("mcp_minute_burst"),
);

const scannerUsageRowValidator = v.object({
  userId: v.string(),
  planKey: v.optional(v.string()),
  dimension: dimensionValidator,
  usage: v.number(),
  minuteBuckets: v.optional(v.array(v.number())),
  source: v.string(),
  sourceFreshAt: v.optional(v.number()),
});

function utcDayKey(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

function utcMinuteKey(now: number): string {
  return new Date(now).toISOString().slice(0, 16);
}

function windowForDimension(dimension: PlanLimitDimension, now: number) {
  if (dimension === "api_minute_burst" || dimension === "mcp_minute_burst") {
    const end = Math.floor(now / 60_000) * 60_000;
    return {
      // Rollup window keeps minute granularity for audit.
      windowKey: utcMinuteKey(end),
      windowStart: end - (5 * 60_000),
      windowEnd: end,
      // Notice identity is COARSE (UTC day) so a burst that continues across the
      // hourly scan boundary dedupes to one notice instead of minting a fresh
      // pending row every scan (which would bypass the 6h email cadence and drop
      // dismiss / attempt state). A sustained_burst is an ongoing condition, not
      // a single minute — a per-day notice identity matches the daily dims.
      noticeWindowKey: utcDayKey(now),
    };
  }
  const day = new Date(utcDayKey(now));
  const start = day.getTime();
  return {
    windowKey: utcDayKey(now),
    windowStart: start,
    windowEnd: start + DAY_MS,
    noticeWindowKey: utcDayKey(now),
  };
}

function dodoUpgradeNotice(planKey: string, dimension: PlanLimitDimension): Omit<NoticeInput, "state"> {
  // Pro AND Pro Business both top out below API Starter's request allowance,
  // and both are self-serve checkout products — so a capped caller on either
  // gets the same "buy API Starter" CTA. Without the pro_business arm the
  // notice falls through to `{ctaKind: 'none'}`: the customer is told they hit
  // the cap with no way out of it.
  //
  // Derived from the catalog rather than a plan list so a new dedicated-counter
  // plan routes correctly on the day it ships — but bounded to a PAID plan on a
  // FINITE counter of its own. `free` also has a dedicated counter (0/day) and
  // Enterprise's is unlimited (`null`), and neither belongs in a self-serve API
  // Starter checkout. Today that resolves to exactly pro_monthly, pro_annual
  // and the two pro_business variants.
  const features = PRODUCT_CATALOG[planKey]?.features;
  if (features && features.tier > 0 && typeof features.planLimits?.mcpCallsPerDay === "number") {
    return { upgradeTargetPlanKey: "api_starter", ctaKind: "checkout" };
  }
  if (planKey === "api_starter" || planKey === "api_starter_annual") {
    const business = PRODUCT_CATALOG.api_business;
    // Gate billing_portal on a real self-serve plan-CHANGE surface, not on
    // currentForCheckout ("purchasable at all"). The Dodo customer portal
    // surfaces the prorated Starter→Business change only for MONTHLY api_starter:
    // it shares a product collection with "Allow Subscription Updates" enabled
    // (#4634). api_starter_annual DOES carry planLimits (API_STARTER_FEATURES),
    // so it IS scanner-reachable — but its membership in that upgradeable
    // collection is unverified, so routing it to the portal risks a dead-end
    // (open portal, no upgrade path). Send annual to contact_support until that
    // is confirmed. This also keeps parity with the Settings "Upgrade to
    // Business" button, which renders only for exact 'api_starter'.
    if (planKey === "api_starter" && business?.canChangePlanSelfServe) {
      return { upgradeTargetPlanKey: "api_business", ctaKind: "billing_portal" };
    }
    return {
      upgradeTargetPlanKey: "api_business",
      ctaKind: "contact_support",
      blockedReason: "api_business_not_self_serve",
    };
  }
  if (dimension === "api_daily_requests" || dimension === "api_minute_burst") {
    return { ctaKind: "contact_support", blockedReason: "no_self_serve_higher_api_plan" };
  }
  return { ctaKind: "none" };
}

function noticeForRow(
  row: ScannerUsageRow,
  planKey: string,
  limit: number | null,
): NoticeInput | null {
  const state = classifyUsageThreshold({
    dimension: row.dimension,
    usage: row.usage,
    limit,
    minuteBuckets: row.minuteBuckets,
  });
  if (!state) return null;
  return { state, ...dodoUpgradeNotice(planKey, row.dimension) };
}

// Axiom may omit row arrays for a complete zero-match result. Accept that
// form only when its metadata confirms a complete query against our dataset.
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isAxiomDateTime(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const parts = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!parts || !Number.isFinite(Date.parse(value))) return false;
  const year = Number(parts[1]);
  const month = Number(parts[2]);
  const day = Number(parts[3]);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return daysInMonth !== undefined && day >= 1 && day <= daysInMonth;
}

type AxiomRowSet = { entries: unknown[]; fromMatches: boolean };

type AxiomAggregateRow = { customer_id: string; minute?: string; usage: number };

function parseAxiomCount(value: unknown): number | null {
  if ((typeof value !== "number" && typeof value !== "string") ||
    (typeof value === "string" && value.trim().length === 0)) return null;
  const count = Number(value);
  return isNonnegativeInteger(count) ? count : null;
}

function parseAxiomAggregateGroup(entry: unknown): AxiomAggregateRow | null {
  if (!isRecord(entry) || !isRecord(entry.group) ||
    !Array.isArray(entry.aggregations) || entry.aggregations.length !== 1) return null;
  const aggregation = entry.aggregations[0];
  const userId = entry.group.customer_id;
  const minute = entry.group.minute;
  if (!isRecord(aggregation) || (aggregation.op !== "count" && aggregation.op !== "usage") ||
    typeof userId !== "string" || userId.trim().length === 0 ||
    (minute !== undefined && !isAxiomDateTime(minute))) return null;
  const usage = parseAxiomCount(aggregation.value);
  if (usage === null) return null;
  return { customer_id: userId, minute, usage };
}

function isAxiomZeroMatchPlaceholder(entry: unknown): boolean {
  if (!isRecord(entry) || !isRecord(entry.group) ||
    Object.keys(entry.group).length !== 0 ||
    !Array.isArray(entry.aggregations) || entry.aggregations.length !== 1) return false;
  const aggregation = entry.aggregations[0];
  return isRecord(aggregation) &&
    (aggregation.op === "count" || aggregation.op === "usage") &&
    parseAxiomCount(aggregation.value) === 0;
}

function extractAxiomAggregateRows(
  buckets: Record<string, unknown>,
  allowZeroPlaceholder: boolean,
): unknown[] | null {
  if ((buckets.series === undefined && buckets.totals === undefined) ||
    (buckets.series !== undefined && !Array.isArray(buckets.series)) ||
    (buckets.totals !== undefined && !Array.isArray(buckets.totals))) return null;
  const totals: AxiomAggregateRow[] = [];
  for (const entry of buckets.totals ?? []) {
    if (allowZeroPlaceholder && isAxiomZeroMatchPlaceholder(entry)) continue;
    const row = parseAxiomAggregateGroup(entry);
    if (row === null) return null;
    totals.push(row);
  }
  const rows: AxiomAggregateRow[] = [];
  if (Array.isArray(buckets.series) && buckets.series.length > 0) {
    for (const interval of buckets.series) {
      if (!isRecord(interval) || !isAxiomDateTime(interval.startTime) ||
        !isAxiomDateTime(interval.endTime) ||
        Date.parse(interval.endTime) <= Date.parse(interval.startTime) ||
        // Axiom's legacy format serializes empty minute intervals as `groups: null`.
        (interval.groups !== undefined && interval.groups !== null && !Array.isArray(interval.groups))) return null;
      for (const entry of interval.groups ?? []) {
        if (allowZeroPlaceholder && isAxiomZeroMatchPlaceholder(entry)) continue;
        const row = parseAxiomAggregateGroup(entry);
        if (row === null) return null;
        const minute = row.minute ?? (Date.parse(interval.endTime) - Date.parse(interval.startTime) === 60_000
          ? interval.startTime : undefined);
        if (minute === undefined) return null;
        rows.push({ ...row, minute });
      }
    }
    // Totals and series describe the same events. Check both, then emit only
    // series so inconsistent/truncated data cannot clear a customer's notice.
    if (buckets.totals !== undefined) {
      const compareMinutes = totals.every((row) => row.minute !== undefined);
      const keyFor = (row: AxiomAggregateRow) => JSON.stringify([
        row.customer_id, compareMinutes && row.minute !== undefined ? Date.parse(row.minute) : null,
      ]);
      const counts = new Map<string, number>();
      for (const row of rows) {
        const key = keyFor(row);
        counts.set(key, (counts.get(key) ?? 0) + row.usage);
      }
      const seenTotals = new Set<string>();
      for (const row of totals) {
        const key = keyFor(row);
        if (seenTotals.has(key) || counts.get(key) !== row.usage) return null;
        seenTotals.add(key);
      }
      if (counts.size !== seenTotals.size) return null;
    }
    return rows;
  }
  return totals.every((row) => row.minute !== undefined) ? totals : null;
}

function extractAxiomRowSets(data: unknown): AxiomRowSet[] | null {
  if (!isRecord(data) || (data.status !== undefined && !isRecord(data.status))) return null;
  const status = isRecord(data.status) ? data.status : null;
  if (
    data.error !== undefined ||
    data.code !== undefined ||
    data.message !== undefined ||
    (status !== null && (status.isPartial !== false ||
      (status.isEstimate !== undefined && status.isEstimate !== false) ||
      (Array.isArray(status.messages) && status.messages.some((message) =>
        isRecord(message) && (message.priority === "error" || message.priority === "fatal")))))
  ) return null;
  // Another result layout must not hide a malformed row container.
  if ((data.matches !== undefined && !Array.isArray(data.matches)) ||
    (data.rows !== undefined && !Array.isArray(data.rows)) ||
    (data.tables !== undefined && (!Array.isArray(data.tables) ||
      data.tables.some((table) => !isRecord(table) || !Array.isArray(table.rows))))) return null;
  const rowSets: AxiomRowSet[] = [];
  if (Array.isArray(data.matches)) rowSets.push({ entries: data.matches, fromMatches: true });
  if (Array.isArray(data.tables)) {
    rowSets.push(...data.tables.map((table) => ({ entries: table.rows, fromMatches: false })));
  }
  if (Array.isArray(data.rows)) rowSets.push({ entries: data.rows, fromMatches: false });
  if (data.buckets !== undefined) {
    if (!isRecord(data.buckets)) return null;
    // Omitted aggregates need the complete zero-row metadata check below.
    if (data.buckets.series !== undefined || data.buckets.totals !== undefined) {
      if (status === null || !isNonnegativeInteger(status.rowsMatched) ||
        !isNonnegativeInteger(status.numGroups)) return null;
      const allowZeroPlaceholder = status.rowsMatched === 0 && status.numGroups === 0;
      const entries = extractAxiomAggregateRows(data.buckets, allowZeroPlaceholder);
      if (entries === null) return null;
      rowSets.push({ entries, fromMatches: false });
    }
  }
  if (rowSets.length > 0) {
    // An empty array cannot prove zero usage if the query reports groups.
    if (rowSets.every((result) => result.entries.length === 0) && status !== null &&
      ((status.numGroups !== undefined && status.numGroups !== 0) ||
        (status.rowsMatched !== undefined && status.rowsMatched !== 0))) return null;
    return rowSets;
  }

  if (
    data.format === "legacy" &&
    Array.isArray(data.datasetNames) &&
    data.datasetNames.length === 1 && data.datasetNames[0] === "wm_api_usage" &&
    status !== null && status.rowsMatched === 0 && status.numGroups === 0 &&
    [status.blocksExamined, status.elapsedTime, status.rowsExamined].every(isNonnegativeInteger) &&
    isNonnegativeInteger(status.cacheStatus) && status.cacheStatus <= 255 &&
    isAxiomDateTime(status.maxBlockTime) && isAxiomDateTime(status.minBlockTime)
  ) return [{ entries: [], fromMatches: false }];
  return null;
}

function normalizeAxiomRows(result: AxiomRowSet, dimension: PlanLimitDimension): ScannerUsageRow[] | null {
  const rows: ScannerUsageRow[] = [];
  const seen = new Set<string>();
  for (const entry of result.entries) {
    const row = result.fromMatches && isRecord(entry) && entry.data !== undefined
      ? entry.data
      : entry;
    if (!isRecord(row)) return null;
    const userId = row.customer_id ?? row.customerId ?? row.user_id ?? row.userId;
    const usage = parseAxiomCount(row.usage ?? row.requests ?? row.count);
    if (typeof userId !== "string" || userId.trim().length === 0 || usage === null ||
      !isAxiomDateTime(row.minute)) return null;
    const minuteStart = Date.parse(row.minute);
    if (minuteStart % 60_000 !== 0) return null;
    const key = JSON.stringify([userId, minuteStart]);
    if (seen.has(key)) return null;
    seen.add(key);
    const minuteBuckets = Array.isArray(row.minuteBuckets)
      ? row.minuteBuckets.map(Number).filter(Number.isFinite)
      : undefined;
    rows.push({
      userId,
      planKey: typeof row.planKey === "string" ? row.planKey : undefined,
      dimension,
      usage,
      minuteBuckets,
      minuteStart,
      source: "axiom:wm_api_usage",
      sourceFreshAt: Date.now(),
    });
  }
  return rows;
}

async function queryAxiom(apl: string, dimension: PlanLimitDimension): Promise<{
  rows: ScannerUsageRow[];
  blockedReason?: string;
}> {
  const token = process.env.AXIOM_QUERY_TOKEN ?? process.env.AXIOM_API_TOKEN;
  if (!token) return { rows: [], blockedReason: "missing_axiom_query_token" };

  // A timeout (AbortSignal), DNS/network failure, or malformed JSON REJECTS the
  // fetch/json promise -- which the `!resp.ok` branch below does NOT cover. An
  // uncaught rejection here propagates through buildProductionRows and aborts
  // the ENTIRE hourly scan for every user/dimension, so catch it and degrade to
  // a blocked source (which the recovery sweep already refuses to false-clear).
  try {
    const resp = await fetch(process.env.AXIOM_QUERY_URL ?? AXIOM_QUERY_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "User-Agent": "worldmonitor-convex-plan-limit-scanner/1.0",
      },
      body: JSON.stringify({ apl }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!resp.ok) {
      return { rows: [], blockedReason: `axiom_query_http_${resp.status}` };
    }
    const json = await resp.json();
    const rowSets = extractAxiomRowSets(json);
    if (rowSets === null) {
      // An unknown HTTP-200 body cannot prove zero usage. Keep live notices
      // until a recognized result arrives.
      return { rows: [], blockedReason: "axiom_unexpected_body" };
    }
    let rows: ScannerUsageRow[] = [];
    for (const result of rowSets) {
      const normalized = normalizeAxiomRows(result, dimension);
      if (normalized === null) return { rows: [], blockedReason: "axiom_unexpected_body" };
      // Empty arrays may be placeholders; populated representations must agree.
      if (rows.length > 0 && normalized.length > 0) {
        const keyFor = (row: ScannerUsageRow) => JSON.stringify([row.userId, row.minuteStart, row.usage]);
        const keys = new Set(rows.map(keyFor));
        if (normalized.length !== rows.length || normalized.some((row) => !keys.has(keyFor(row)))) {
          return { rows: [], blockedReason: "axiom_unexpected_body" };
        }
      }
      if (normalized.length > 0) rows = normalized;
    }
    // This count() query partitions all matching events by customer/minute.
    // Missing groups must not look like zero usage for the omitted customers.
    const matched = isRecord(json) && isRecord(json.status) ? json.status.rowsMatched : undefined;
    const counted = rows.reduce((sum, row) => sum + row.usage, 0);
    if (!isNonnegativeInteger(counted) || (matched !== undefined &&
      (!isNonnegativeInteger(matched) || matched !== counted))) {
      return { rows: [], blockedReason: "axiom_unexpected_body" };
    }
    return { rows };
  } catch {
    return { rows: [], blockedReason: "axiom_query_error" };
  }
}

function dailyCounterKey(userId: string, date: Date): string {
  const yyyy = date.getUTCFullYear();
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(date.getUTCDate()).padStart(2, "0");
  return `mcp:pro-usage:${userId}:${yyyy}-${mm}-${dd}`;
}

// The SAME per-account daily meter #3199 enforcement authoritatively increments
// (server/_shared/api-key-rate-limit.ts `apiKeyDailyKey`) so a warning matches
// what is (or will be) enforced, instead of a lossy Axiom count() on a different
// identity. Keyed by the Clerk userId (== the gateway's `sessionUserId` identity
// for user API keys == entitlements.userId), which also removes the Axiom
// customer_id join for the daily axis. Un-prefixed: `getKeyPrefix()` is empty in
// production (VERCEL_ENV), matching the existing un-prefixed mcp pro-daily read.
function apiDailyMeterKey(userId: string, date: Date): string {
  const yyyy = date.getUTCFullYear();
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(date.getUTCDate()).padStart(2, "0");
  return `rl:apikey:day:${userId}:${yyyy}-${mm}-${dd}`;
}

async function readRedisInteger(key: string): Promise<number | null> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  // Same rejection risk as queryAxiom: a timeout/network error on the fetch must
  // not escape and abort the scan. `null` signals a blocked read to the caller.
  try {
    const resp = await fetch(`${url}/get/${encodeURIComponent(key)}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5_000),
    });
    if (!resp.ok) return null;
    // Let a JSON-parse failure propagate to the outer catch -> null (BLOCKED),
    // not a silent 0. A false 0 here reads as "genuinely zero usage" and would
    // false-clear a live over_limit notice on a corrupt Upstash body.
    const data = await resp.json() as { result?: unknown } | null;
    const raw = data?.result;
    // Upstash returns result:null for a missing key -> genuinely 0 usage today.
    if (raw == null) return 0;
    const n = Number(raw);
    // A present-but-non-numeric value is corruption, not zero -> block it.
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

export const listActivePaidEntitlements = internalQuery({
  args: { now: v.number() },
  handler: async (ctx, args): Promise<ActiveEntitlement[]> => {
    const rows = await ctx.db
      .query("entitlements")
      .withIndex("by_validUntil", (q) => q.gte("validUntil", args.now))
      .collect();
    const enterpriseMembers = await liveEnterpriseMemberUserIds(ctx, args.now);
    return rows
      .filter((row) => row.features.tier > 0)
      .map((row) => ({
        userId: row.userId,
        planKey: row.planKey,
        tier: row.features.tier,
        apiAccess: row.features.apiAccess,
        mcpAccess: row.features.mcpAccess === true,
        ...(enterpriseMembers.has(row.userId) ? { enterpriseMember: true as const } : {}),
      }));
  },
});

// Bounded-concurrency map: runs `fn` over `items` in fixed-size batches so a
// large active-customer set doesn't serialize hundreds of Upstash round trips
// (nor fire them all at once). Order-independent -- callers key results by row.
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += limit) {
    const chunk = items.slice(i, i + limit);
    results.push(...(await Promise.all(chunk.map(fn))));
  }
  return results;
}

const REDIS_READ_CONCURRENCY = 10;

async function buildProductionRows(
  active: ActiveEntitlement[],
  now: number,
): Promise<{ rows: ScannerUsageRow[]; blocked: ScannerSummary["blocked"] }> {
  const blocked: ScannerSummary["blocked"] = [];
  const rows: ScannerUsageRow[] = [];

  // api_daily_requests is now sourced from the enforcement Redis meter, keyed by
  // userId, in the Upstash-gated block below (not an Axiom count() by customer_id).
  // The per-minute burst axis stays Axiom-derived: the rl:apikey:min meter is a
  // single counter with no 5-bucket history to express sustained_burst.
  //
  // Count real API traffic: successful requests AND per-minute rate-limit
  // rejections. In shadow mode (API_RATE_LIMIT_ENFORCE off) an over-limit request
  // is served 200 with reason rl_min_shadow, so `status < 400` alone catches it —
  // but once enforcement flips on, over-limit requests become 429 (rl_min_429) and
  // a bare `status < 400` would DROP exactly the excess traffic that defines a
  // sustained burst, capping the per-minute count at the limit so the notice
  // silently dies at enforcement. Include the rl_min_* reasons so burst detection
  // survives the shadow→enforce transition. Genuine errors (auth 401/403,
  // malformed) stay excluded — they are not usage.
  const burstApl = `['wm_api_usage']
| where event_type == "request" and _time > ago(10m)
| where auth_kind in ("user_api_key", "enterprise_api_key") and (status < 400 or reason in ("rl_min_429", "rl_min_shadow"))
| where isnotnull(customer_id) and customer_id != ""
| summarize usage = count() by customer_id, minute = bin(_time, 1m)`;
  const burst = await queryAxiom(burstApl, "api_minute_burst");
  if (burst.blockedReason) {
    blocked.push({ dimension: "api_minute_burst", reason: burst.blockedReason });
  } else {
    const window = windowForDimension("api_minute_burst", now);
    const byUser = new Map<string, number[]>();
    for (const row of burst.rows) {
      if (row.minuteStart === undefined || row.minuteStart < window.windowStart || row.minuteStart >= window.windowEnd) continue;
      const buckets = byUser.get(row.userId) ?? [0, 0, 0, 0, 0];
      buckets[(row.minuteStart - window.windowStart) / 60_000] = row.usage;
      byUser.set(row.userId, buckets);
    }
    for (const [userId, minuteBuckets] of byUser) {
      rows.push({
        userId,
        dimension: "api_minute_burst",
        usage: Math.max(...minuteBuckets, 0),
        minuteBuckets,
        source: "axiom:wm_api_usage",
        sourceFreshAt: now,
      });
    }
  }

  // mcp_daily_calls is metered entirely in Redis. The Axiom fallback that used
  // to cover API-tier plans queried `where tag == "mcp.toolcall" ... by user_id`
  // against `wm_api_usage`, which has neither column — the query returned
  // HTTP 400 on every scan, so the dimension was recorded as blocked rather
  // than evaluated, and no API-tier customer could ever receive a cap warning.
  // Nothing repaired it because the comment claimed those plans "have no Redis
  // counter"; they always did. The Redis reads below are the single source for
  // every plan.

  // mcp_minute_burst has NO readable source, and is recorded as blocked rather
  // than queried. The APL that stood here — `['wm_api_usage'] | where tag ==
  // "mcp.rate_limit_hit" ... by user_id` — repeated, immediately below it, the
  // very defect the paragraph above describes, and could not return a row for
  // three independent reasons: `wm_api_usage`'s RequestEvent carries
  // `customer_id` and no `tag` / `user_id` / `dimension` / `limit` column at all
  // (server/_shared/usage.ts); MCP limiter telemetry never reaches Axiom in the
  // first place, because `emitTelemetry` is a bare console.log to the Vercel log
  // drain (api/mcp/telemetry.ts); and `emitMcpRateLimitHit` sets `user_id` only
  // for the `pro` auth context, so wm_-key callers would be invisible even if
  // the other two were repaired. A query that can only ever return zero rows
  // reads as a passing check while measuring nothing. Blocking says plainly that
  // the dimension is unmonitored, and keeps the recovery sweep from clearing a
  // burst notice on evidence it never had. Reviving the axis needs an Axiom sink
  // for MCP limiter hits, not another query.
  blocked.push({ dimension: "mcp_minute_burst", reason: "mcp_burst_telemetry_never_reaches_axiom" });

  if (!process.env.UPSTASH_REDIS_REST_URL || !process.env.UPSTASH_REDIS_REST_TOKEN) {
    blocked.push({ dimension: "api_daily_requests", reason: "missing_upstash_credentials_for_daily_meter" });
    blocked.push({ dimension: "mcp_daily_calls", reason: "missing_upstash_credentials_for_mcp_daily_meter" });
    return { rows, blocked };
  }

  const meterDate = new Date(now);
  type DailyRead = {
    userId: string;
    planKey: string;
    dimension: PlanLimitDimension;
    source: string;
    /** Whether this plan's MCP calls and REST requests share one sold budget. */
    sharedBudget?: boolean;
  };
  const reads: DailyRead[] = [];
  for (const ent of active) {
    if (ent.enterpriseMember) continue;
    // An entitlement can outlive its catalog entry: `planKey` is a bare
    // v.string() in the schema, so a plan renamed or retired leaves live rows
    // pointing at a key `getEntitlementFeatures` throws on by design. Nothing
    // catches above here — the cron invokes the action directly — so one stale
    // row would abort the hourly scan for every other customer. Skip it, and
    // record it blocked so the recovery sweep cannot read "produced no usage
    // row" as "fell back under the cap".
    if (!PRODUCT_CATALOG[ent.planKey]) {
      blocked.push({ userId: ent.userId, dimension: "api_daily_requests", reason: "unknown_plan_key" });
      blocked.push({ userId: ent.userId, dimension: "mcp_daily_calls", reason: "unknown_plan_key" });
      continue;
    }
    // api_daily_requests: read the SAME per-account daily meter #3199 enforces
    // on, keyed by userId. Skip unlimited plans (null limit == enterprise; the
    // gateway never meters them, so the key is absent anyway).
    if (ent.apiAccess && getPlanLimit(ent.planKey, "api_daily_requests") != null) {
      reads.push({ userId: ent.userId, planKey: ent.planKey, dimension: "api_daily_requests", source: "redis:apikey_day" });
    }
    // mcp_daily_calls comes off the dedicated `mcp:pro-usage` counter for EVERY
    // MCP plan, shared-budget ones included. While API_RATE_LIMIT_ENFORCE is off
    // that counter is precisely where an API tier's MCP calls are charged, at
    // the sold allowance (`budgetCounterKey` with counter: 'mcp' — api/mcp/
    // quota.ts). Skipping those plans here is what left an API Starter customer
    // with no warning at all before their first 429, which is the defect this
    // scan exists to prevent. Convex cannot read the edge's flag and does not
    // need to: the read below degrades on its own once the flag flips.
    if (ent.mcpAccess && getPlanLimit(ent.planKey, "mcp_daily_calls") != null) {
      reads.push({
        userId: ent.userId,
        planKey: ent.planKey,
        dimension: "mcp_daily_calls",
        source: "redis:mcp_pro_daily",
        sharedBudget: hasSharedApiBudget(ent.planKey),
      });
    }
  }

  // Read the per-user daily counters in bounded-concurrency batches instead of
  // one sequential round trip per user, so the hourly scan's wall-clock doesn't
  // grow linearly with the paid-customer count.
  const readResults = await mapWithConcurrency(reads, REDIS_READ_CONCURRENCY, async (read) => {
    const key = read.dimension === "api_daily_requests"
      ? apiDailyMeterKey(read.userId, meterDate)
      : dailyCounterKey(read.userId, meterDate);
    return { read, usage: await readRedisInteger(key) };
  });

  for (const { read, usage } of readResults) {
    if (usage == null) {
      blocked.push({ userId: read.userId, dimension: read.dimension, reason: "redis_read_failed" });
      continue;
    }
    // Once REST enforcement is on, a shared-budget plan's MCP calls move to the
    // REST key `api_daily_requests` already read, and this counter stops being
    // written. An ABSENT Upstash key reads as 0, not as a failure (see
    // readRedisInteger), so without this the scan would publish a permanent
    // "0 of 1,000 MCP calls" rollup alongside the api_daily_requests row that
    // holds the real figure for that same sold budget — the one budget reported
    // twice, once falsely. Zero on a shared budget carries no information in
    // either state, and dropping the row leaves the stale-notice sweep to clear
    // anything open, which it does on exactly the same evidence.
    if (read.sharedBudget && usage === 0) continue;
    rows.push({
      userId: read.userId,
      planKey: read.planKey,
      dimension: read.dimension,
      usage,
      source: read.source,
      sourceFreshAt: now,
    });
  }

  return { rows, blocked };
}

async function scanHandler(ctx: any, args: {
  dryRun?: boolean;
  now?: number;
  rows?: ScannerUsageRow[];
}): Promise<ScannerSummary> {
  const now = args.now ?? Date.now();
  const dryRun = args.dryRun === true;
  const active = await ctx.runQuery(
    (internal as any).apiPlanLimitUsage.listActivePaidEntitlements,
    { now },
  ) as ActiveEntitlement[];
  const byUser = new Map(active.map((ent) => [ent.userId, ent]));
  const summary: ScannerSummary = {
    dryRun,
    evaluated: 0,
    wouldNotify: 0,
    notified: 0,
    recovered: 0,
    skipped: [],
    blocked: [],
  };

  const source = args.rows
    ? { rows: args.rows, blocked: [] as ScannerSummary["blocked"] }
    : await buildProductionRows(active, now);
  summary.blocked.push(...source.blocked);

  // (user::dimension) pairs the loop actually EVALUATED this scan. The recovery
  // sweep below keys off this set — NOT all source.rows — so a row that was gated
  // out (no_api_access) or couldn't be joined to an entitlement stays sweep-
  // eligible. Otherwise its (user, dimension) would count as "handled" and a
  // stale api_* notice on a now-non-apiAccess account (downgrade, or a legacy
  // notice minted before this gate) would never clear.
  const evaluated = new Set<string>();

  // (user::dimension) pairs this scan could not JUDGE at all, because the row's
  // planKey has left the catalog and there is no limit to compare against. The
  // sweep must treat these like a blocked source rather than a recovery:
  // clearing the notice would tell a customer they are back under a cap that
  // nothing measured this scan.
  const unjudged = new Set<string>();

  for (const row of source.rows) {
    const ent = byUser.get(row.userId);
    if (!ent) {
      summary.skipped.push({ userId: row.userId, dimension: row.dimension, reason: "unknown_or_inactive_entitlement" });
      continue;
    }
    // Contract accounts are billed on their contract, never upsold. Left out of
    // `evaluated`, so the sweep below clears any notice minted before joining.
    if (ent.enterpriseMember) {
      summary.skipped.push({ userId: row.userId, dimension: row.dimension, reason: "enterprise_account_member" });
      continue;
    }
    // An api_* dimension only applies to accounts that actually hold API access.
    // Pro (and free) entitlements have apiAccess:false but a 0 planLimit for the
    // api dims, and their ordinary Clerk-session dashboard traffic still lands in
    // wm_api_usage with a customer_id — so without this gate the Axiom burst read
    // would attribute those requests to the Pro user and mint a false
    // "over API plan limit" notice + upsell email. Mirrors the daily read, which
    // only pushes api_daily_requests rows for apiAccess entitlements.
    const isApiDimension = row.dimension === "api_daily_requests" || row.dimension === "api_minute_burst";
    if (isApiDimension && !ent.apiAccess) {
      summary.skipped.push({ userId: row.userId, dimension: row.dimension, reason: "no_api_access" });
      continue;
    }
    const planKey = row.planKey ?? ent.planKey;
    // Same catalog-outlives-entitlement guard as buildProductionRows, repeated
    // because a burst row carries a userId from Axiom and reaches here without
    // passing through that loop. `getPlanLimit` throws on an unknown key and
    // this loop body sits OUTSIDE the per-row try below, so one stale planKey
    // would abort the scan for every user after it.
    if (!PRODUCT_CATALOG[planKey]) {
      summary.skipped.push({ userId: row.userId, dimension: row.dimension, reason: "unknown_plan_key" });
      unjudged.add(`${row.userId}::${row.dimension}`);
      continue;
    }
    const limit = getPlanLimit(planKey, row.dimension);
    const window = windowForDimension(row.dimension, now);
    summary.evaluated += 1;
    evaluated.add(`${row.userId}::${row.dimension}`);

    const notice = noticeForRow(row, planKey, limit);
    if (notice?.blockedReason) {
      summary.blocked.push({ userId: row.userId, dimension: row.dimension, reason: notice.blockedReason });
    }
    if (notice) summary.wouldNotify += 1;

    if (dryRun) continue;

    // Contain a per-row mutation failure: one row hitting a Convex write/read
    // limit (or any transient error) must not abort the whole hourly scan and
    // starve every other user of notices/recovery this cycle.
    try {
      await ctx.runMutation(
        (internal as any).apiPlanLimitNotices.recordUsageEvaluation,
        {
          rollup: {
            userId: row.userId,
            planKey,
            dimension: row.dimension,
            windowKey: window.windowKey,
            noticeWindowKey: window.noticeWindowKey,
            windowStart: window.windowStart,
            windowEnd: window.windowEnd,
            limit,
            usage: row.usage,
            source: row.source,
            sourceFreshAt: row.sourceFreshAt ?? now,
            computedAt: now,
          },
          notice: notice ?? undefined,
        },
      );

      if (notice) {
        summary.notified += 1;
        continue;
      }

      if (shouldRecoverNotice({
        dimension: row.dimension,
        usage: row.usage,
        limit,
        usageRatio: getUsageRatio(row.usage, limit),
      })) {
        const result = await ctx.runMutation(
          (internal as any).apiPlanLimitNotices.clearRecoveredCurrentNotices,
          { userId: row.userId, dimension: row.dimension, recoveredAt: now },
        ) as { cleared: number };
        summary.recovered += result.cleared;
      }
    } catch {
      summary.blocked.push({ userId: row.userId, dimension: row.dimension, reason: "record_usage_failed" });
      continue;
    }
  }

  // Stale-notice recovery sweep. The per-row loop above only recovers notices
  // for users who appear in THIS scan's usage rows. Burst notices — and any
  // notice belonging to a user who has since gone idle — never reappear in a
  // later scan, so without this sweep they stay `current: true` forever. For
  // every open notice whose (user, dimension) produced no row this scan AND
  // whose data source is healthy, clear it: no usage row from a healthy source
  // means the user has fallen back under the threshold.
  if (!dryRun) {
    // Source-level outages (missing token, HTTP error, absent Upstash creds)
    // land in `source.blocked` WITHOUT a userId. Never treat a blocked source
    // as "recovered" — a transient Axiom/Redis failure must not silently clear
    // every open notice for that dimension.
    const blockedDimensions = new Set(
      source.blocked.filter((b) => !b.userId && b.dimension).map((b) => b.dimension),
    );
    const blockedUserDimensions = new Set(
      source.blocked
        .filter((b) => b.userId && b.dimension)
        .map((b) => `${b.userId}::${b.dimension}`),
    );
    const openKeys = await ctx.runQuery(
      (internal as any).apiPlanLimitNotices.listCurrentNoticeKeys,
      {},
    ) as Array<{ userId: string; dimension: PlanLimitDimension }>;
    for (const key of openKeys) {
      const pair = `${key.userId}::${key.dimension}`;
      if (evaluated.has(pair)) continue; // evaluated this scan — handled by the loop above
      if (unjudged.has(pair)) continue; // row seen, but its plan has no catalog limit
      if (blockedDimensions.has(key.dimension)) continue;
      if (blockedUserDimensions.has(pair)) continue;
      const result = await ctx.runMutation(
        (internal as any).apiPlanLimitNotices.clearRecoveredCurrentNotices,
        { userId: key.userId, dimension: key.dimension, recoveredAt: now },
      ) as { cleared: number };
      summary.recovered += result.cleared;
    }
  }

  const blockedCounts = new Map<string, number>();
  for (const b of summary.blocked) {
    const key = `${b.dimension ?? "unknown"}:${b.reason}`;
    blockedCounts.set(key, (blockedCounts.get(key) ?? 0) + 1);
  }
  const blockedSummary = blockedCounts.size === 0
    ? "none"
    : [...blockedCounts.entries()].map(([key, count]) => `${key}(${count})`).join(",");
  console.log(
    `[apiPlanLimitUsage] scan complete dryRun=${summary.dryRun} evaluated=${summary.evaluated} wouldNotify=${summary.wouldNotify} notified=${summary.notified} recovered=${summary.recovered} skipped=${summary.skipped.length} blocked=${blockedSummary}`,
  );

  return summary;
}

export const scanApiPlanLimitUsageInternal = internalAction({
  args: {
    dryRun: v.optional(v.boolean()),
    now: v.optional(v.number()),
    rows: v.optional(v.array(scannerUsageRowValidator)),
  },
  handler: scanHandler,
});
