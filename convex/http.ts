import { anyApi, httpRouter } from "convex/server";
import type { Infer } from "convex/values";
import { httpAction, type ActionCtx } from "./_generated/server";
import { api, internal } from "./_generated/api";
import { lookupVerifiedAccountEmail, requireVerifiedAccountEmail } from "./lib/notificationEmail";
import { isDeliveryError } from "./lib/notificationDelivery";
import { redactChannelForSettings } from "./notificationChannels";
import { timingSafeEqualStrings } from "./lib/svixVerify";
import { TOUCH_DEBOUNCE_MS } from "./apiKeys";
import { briefOnlyUserIds, type BriefRuleFlags } from "./alertRules";
import {
  CHECKOUT_RATE_LIMITED,
  isCheckoutTimedOutOutcome,
  isCheckoutRateLimitedOutcome,
} from "./payments/checkoutRateLimit";
import { webhookHandler } from "./payments/webhookHandlers";
import { resendWebhookHandler } from "./resendWebhookHandler";
import { clerkWebhookHandler } from "./accountDeletion/clerkWebhook";
import { channelTypeValidator, USER_PREFS_WRITE_RATE_LIMIT } from "./constants";
import { ALERT_CAPABILITY_VIOLATION_CODES, ALERT_UPGRADE_URL } from "../shared/alert-capabilities";
import { isRuleEnabledIntent, type RuleSaveResult } from "../shared/alert-rule-shape";
import { isPreferenceVariant } from "../shared/cloud-preferences-contract";
import { normalizeAgentClientSource } from "../shared/agent-client-source";
import { parseWelcomeExperiment } from "../shared/welcome-experiment-contract";
import { parseCheckoutAuthExperiment } from "../shared/checkout-auth-experiment";
import { normalizeAcquisitionSource } from "../shared/acquisition-source";
import { briefL10nDeliverableLanguages } from "../shared/ui-languages";
import { PLAN_CHANGE_REFUSAL_KINDS } from "../shared/plan-change-refusals";
import { verifyDunningPortalToken } from "./lib/identitySigning";
import { buildUnsubscribeUrl, EMAIL_UNSUBSCRIBE_PATH, verifyUnsubscribeToken } from "./lib/emailUnsubscribe";
import {
  INTEL_HISTORY_EMBED_DIMS,
  INTEL_HISTORY_MAX_APPEND_RECORDS,
  INTEL_HISTORY_MAX_RETRACT_IDENTIFIERS,
} from "./intelHistory";
import {
  isInvestigationStatus,
  isPublicInvestigationStatus,
  isSensorStatus,
} from "../shared/investigation-domain";
import {
  isInvalidCursorPage,
  isInvalidPaginationCursorError,
} from "./paginationCursor";
import { extractConvexErrorCode, parseConvexErrorData } from "./lib/convexErrorData";

// App-serving hosts only, aligned with api/_cors.js and server/cors.ts.
const APP_ORIGIN = /^https:\/\/(?:(?:www|app|api|tech|finance|commodity|happy|energy)\.)?worldmonitor\.app$/;
const TRUSTED_ORIGINS = [
  APP_ORIGIN,
  /^https:\/\/worldmonitor-[a-z0-9-]+-eliewm\.vercel\.app$/,
  /^https?:\/\/(?:[a-z0-9-]+\.)?tauri\.localhost(?::\d+)?$/,
  /^(?:tauri|asset):\/\/localhost$/,
];

const EXPOSED_HEADERS = [
  "Retry-After",
  "X-RateLimit-Limit",
  "X-RateLimit-Remaining",
  "X-RateLimit-Reset",
].join(", ");

function allowedOrigin(origin: string | null): string | null {
  if (!origin) return null;
  try {
    const url = new URL(origin);
    // An Origin is a scheme/host/port, never a URL with credentials or a path.
    if (url.username || url.password || `${url.protocol}//${url.host}` !== origin) return null;
    url.hostname = url.hostname.replace(/\.+$/, "");
    const candidate = `${url.protocol}//${url.host}`;
    if (TRUSTED_ORIGINS.some(pattern => pattern.test(candidate))) return origin;
    if (process.env.CONVEX_IS_DEV === "true" && /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(candidate)) return origin;
    if (url.protocol === "https:" && !url.port && url.hostname.endsWith(".translate.goog")) {
      const encoded = url.hostname.slice(0, -".translate.goog".length);
      const decoded = encoded.replace(/--/g, "\0").replace(/-/g, ".").replace(/\0/g, "-");
      if (!encoded.includes(".") && APP_ORIGIN.test(`https://${decoded}`)) return origin;
    }
  } catch {
    // Malformed origins receive no CORS grant.
  }
  return null;
}

function corsHeaders(origin: string | null): Headers {
  const headers = new Headers({ Vary: "Origin" });
  const allowed = allowedOrigin(origin);
  if (allowed) {
    headers.set("Access-Control-Allow-Origin", allowed);
    headers.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    headers.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
    headers.set("Access-Control-Expose-Headers", EXPOSED_HEADERS);
    headers.set("Access-Control-Max-Age", "86400");
  }
  return headers;
}

export async function userPrefsOptionsHttpHandler(
  _ctx: ActionCtx,
  request: Request,
): Promise<Response> {
  const headers = corsHeaders(request.headers.get("Origin"));
  return new Response(null, { status: 204, headers });
}


const tenantRelaySecrets = {
  gateway: "CONVEX_TENANT_RELAY_SECRET",
  delivery: "CONVEX_NOTIFICATION_RELAY_SECRET",
  suppression: "CONVEX_EMAIL_SUPPRESSION_SECRET",
} as const;

async function authorizeTenantRelay(
  request: Request,
  roles: readonly (keyof typeof tenantRelaySecrets)[],
): Promise<Response | null> {
  const provided = /^Bearer\s+(\S+)$/.exec(request.headers.get("Authorization") ?? "")?.[1];
  const deny = () => Response.json({ error: "UNAUTHORIZED" }, { status: 401 });
  if (!provided) return deny();
  // A copied ingestion key must never acquire tenant authority under a new name.
  const ingestion = process.env.RELAY_SHARED_SECRET;
  if (ingestion && await timingSafeEqualStrings(provided, ingestion)) return deny();
  for (const role of roles) {
    const secret = process.env[tenantRelaySecrets[role]];
    if (!secret || !(await timingSafeEqualStrings(provided, secret))) continue;
    for (const other of Object.keys(tenantRelaySecrets) as (keyof typeof tenantRelaySecrets)[]) {
      const otherSecret = process.env[tenantRelaySecrets[other]];
      if (other !== role && otherSecret && await timingSafeEqualStrings(secret, otherSecret)) return deny();
    }
    return null;
  }
  return deny();
}

/** Parse a request body only when JSON produced an object (never null or an array). */
async function parseJsonObjectBody<T extends object>(request: Request): Promise<T | null> {
  try {
    const body: unknown = await request.json();
    return body !== null && typeof body === "object" && !Array.isArray(body)
      ? body as T
      : null;
  } catch {
    return null;
  }
}

/**
 * Alert-ladder capability denial (#4273) → 402 with the structured upsell
 * payload (`error` code, message, upgradeUrl, and the limit or value that
 * tripped). The error is the marketing surface: the client and agents route
 * on the code and render the named rung.
 */
const ALERT_CAPABILITY_CODES = new Set<string>(ALERT_CAPABILITY_VIOLATION_CODES);

function alertCapabilityDenialResponse(err: unknown): Response | null {
  const code = extractConvexErrorCode(err);
  if (!code || !ALERT_CAPABILITY_CODES.has(code)) return null;
  const parsed = parseConvexErrorData(err);
  const data = (parsed && typeof parsed === "object") ? parsed as Record<string, unknown> : {};
  // COUNTRY_SCOPE is a 400, not a 402: a free caller fixes it by choosing
  // countries, no payment required (upgradeUrl rides along as the alternative).
  const status = code === "ALERT_COUNTRY_SCOPE_REQUIRED" ? 400 : 402;
  return new Response(JSON.stringify({
    error: code,
    message: typeof data.message === "string" ? data.message : "",
    upgradeUrl: typeof data.upgradeUrl === "string" ? data.upgradeUrl : ALERT_UPGRADE_URL,
    ...(typeof data.limit === "number" ? { limit: data.limit } : {}),
    ...(typeof data.value === "string" ? { value: data.value } : {}),
  }), { status, headers: { "Content-Type": "application/json" } });
}

// Row-shape bounds every alertRules writer enforces (convex/alertRules.ts
// assertRuleShape / assertRuleSlotAvailable). Surfaced as a 400 with the
// machine-readable code so the edge handler and the client can route on it.
const ALERT_RULE_SHAPE_CODES = new Set([
  "VARIANT_INVALID",
  "EVENT_TYPES_INVALID",
  "CHANNELS_INVALID",
  "ORBITAL_SITES_INVALID",
  "RESERVOIR_ALERT_INVALID",
  "RULE_LIMIT_EXCEEDED",
]);

type ReservoirAlertBody = { reservoirs: string[]; belowPercent?: number; seasonalDrop?: boolean };

/**
 * The reservoir alert as the Convex validator needs it: an object holding only the three known
 * keys, with the right types. Anything finer (id format, bounds) is the mutation's shape check, which answers 400.
 */
function isReservoirAlertBody(value: unknown): value is ReservoirAlertBody {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { reservoirs, belowPercent, seasonalDrop, ...extra } = value as Record<string, unknown>;
  return Object.keys(extra).length === 0
    && Array.isArray(reservoirs) && reservoirs.every((id) => typeof id === "string")
    && (belowPercent === undefined || typeof belowPercent === "number")
    && (seasonalDrop === undefined || typeof seasonalDrop === "boolean");
}

function alertRuleValidationResponse(err: unknown, passthroughCodes: readonly string[] = []): Response | null {
  const code = extractConvexErrorCode(err);
  if (!code || (!ALERT_RULE_SHAPE_CODES.has(code) && !passthroughCodes.includes(code))) return null;
  const parsed = parseConvexErrorData(err);
  const message = (parsed && typeof parsed === "object")
    ? (parsed as { message?: string }).message ?? ""
    : "";
  return new Response(JSON.stringify({ error: code, message }), { status: 400, headers: { "Content-Type": "application/json" } });
}

// Walks every page of a paginated internal query. The cross-tenant alertRules
// reads are byte-bounded per page so one oversized row cannot push a single
// transaction past the Convex read limit; the HTTP action stitches the pages.
async function collectPages<T>(
  fetchPage: (cursor: string | null) => Promise<{ page: T[]; continueCursor: string; isDone: boolean }>,
): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | null = null;
  // 10,000 pages × 256 rows is far beyond any plausible table size; the guard
  // only turns a cursor bug into an error instead of an unbounded loop.
  for (let guard = 0; guard < 10_000; guard++) {
    const result = await fetchPage(cursor);
    out.push(...result.page);
    if (result.isDone) return out;
    cursor = result.continueCursor;
  }
  throw new Error("paginated read did not terminate");
}

function readConvexErrorNumber(err: unknown, field: string): number | null {
  const parsed = parseConvexErrorData(err);
  if (!parsed || typeof parsed !== "object") return null;
  const value = (parsed as Record<string, unknown>)[field];
  return typeof value === "number" ? value : null;
}

type SetPreferencesResult =
  | { ok: true; syncVersion: number }
  | { ok: false; reason: "CONFLICT"; actualSyncVersion: number }
  | { ok: false; reason: "BLOB_TOO_LARGE"; size: number; max: number }
  | { ok: false; reason: "RATE_LIMITED"; limit: number; reset: number };

function setRateLimitResponseHeaders(headers: Headers, limit: number, reset: number): void {
  const retryAfter = Math.max(1, Math.ceil((reset - Date.now()) / 1000));
  headers.set("X-RateLimit-Limit", String(limit));
  headers.set("X-RateLimit-Remaining", "0");
  headers.set("X-RateLimit-Reset", String(reset));
  headers.set("Retry-After", String(retryAfter));
}

const REGISTER_INTEREST_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const REGISTER_INTEREST_MAX_EMAIL_LENGTH = 320;
const REGISTER_INTEREST_MAX_META_LENGTH = 100;

/**
 * Server-to-server bridge for the anonymous waitlist flow. The public
 * registerInterest mutation is internal so a Convex client cannot bypass the
 * edge handler's Turnstile/desktop proof, email validation, and rate limits.
 */
export async function registerInterestHttpHandler(
  ctx: ActionCtx,
  request: Request,
): Promise<Response> {
  const providedSecret = request.headers.get("x-convex-shared-secret") ?? "";
  const expectedSecret = process.env.CONVEX_SERVER_SHARED_SECRET ?? "";
  if (!expectedSecret || !(await timingSafeEqualStrings(providedSecret, expectedSecret))) {
    return new Response(JSON.stringify({ error: "UNAUTHORIZED" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  const body = await parseJsonObjectBody<{
    email?: unknown;
    source?: unknown;
    appVersion?: unknown;
    referredBy?: unknown;
  }>(request);
  if (!body) {
    return new Response(JSON.stringify({ error: "INVALID_JSON" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const email = typeof body.email === "string" ? body.email : "";
  if (
    email.length === 0 ||
    email.length > REGISTER_INTEREST_MAX_EMAIL_LENGTH ||
    !REGISTER_INTEREST_EMAIL_RE.test(email)
  ) {
    return new Response(JSON.stringify({ error: "INVALID_EMAIL" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const metadata = [
    ["source", body.source],
    ["appVersion", body.appVersion],
    ["referredBy", body.referredBy],
  ] as const;
  for (const [field, value] of metadata) {
    if (
      value !== undefined &&
      (typeof value !== "string" || value.length > REGISTER_INTEREST_MAX_META_LENGTH)
    ) {
      return new Response(JSON.stringify({ error: `INVALID_${field.toUpperCase()}` }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
  }
  if (typeof body.referredBy === "string" && body.referredBy.length > 20) {
    return new Response(JSON.stringify({ error: "INVALID_REFERRED_BY" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  try {
    const result = await ctx.runMutation(internal.registerInterest.register, {
      email,
      source: body.source as string | undefined,
      appVersion: body.appVersion as string | undefined,
      referredBy: body.referredBy as string | undefined,
    });
    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    console.error("[register-interest] internal mutation failed:", err);
    return new Response(JSON.stringify({ error: "REGISTRATION_UNAVAILABLE" }), {
      status: 503,
      headers: { "Content-Type": "application/json" },
    });
  }
}

export async function internalEntitlementsHttpHandler(
  ctx: ActionCtx,
  request: Request,
): Promise<Response> {
    const providedSecret = request.headers.get("x-convex-shared-secret") ?? "";
    const expectedSecret = process.env.CONVEX_SERVER_SHARED_SECRET ?? "";
    if (!expectedSecret || !(await timingSafeEqualStrings(providedSecret, expectedSecret))) {
      return new Response(JSON.stringify({ error: "UNAUTHORIZED" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }

    const body = await parseJsonObjectBody<{ userId?: unknown }>(request);
    if (!body) {
      return new Response(JSON.stringify({ error: "INVALID_JSON" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (
      typeof body.userId !== "string" ||
      body.userId.length === 0 ||
      body.userId.length > 256
    ) {
      return new Response(JSON.stringify({ error: "MISSING_USER_ID" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    let result = await ctx.runQuery(
      internal.entitlements.getEntitlementsByUserId,
      { userId: body.userId },
    );
    let billingStatus:
      | "subscription_lapsed"
      | "payment_failed"
      | "renewal_verification_pending"
      | "renewal_verification_failed"
      | undefined;
    let retryAfterSeconds: number | undefined;
    let renewalVerificationFreshness:
      | { status: "not_applicable"; checkedAt: number }
      | undefined;

    // Expired stored entitlements are deliberately returned as free-tier
    // defaults by the query. Before the gateway turns that into a hard denial,
    // give a recently-stale active subscription one bounded provider re-check.
    if (result.features.tier === 0) {
      const verification = await ctx.runAction(
        internal.payments.billing.verifyRecentlyStaleSubscriptionOnDemand,
        { userId: body.userId },
      );
      if (verification.status === "not_applicable") {
        // Reached only when the user has NO subscription row at all
        // (claimRecentlyStaleSubscriptionForVerification: any billing history
        // yields `lapsed` instead). That cohort includes a buyer whose Dodo
        // webhook has not landed yet, so the edge deliberately serves this
        // marker for a short window only — see
        // NOT_APPLICABLE_VERIFICATION_TTL_SECONDS in
        // server/_shared/entitlement-check.ts (#5600). Widening the cases that
        // produce this marker means revisiting that TTL.
        renewalVerificationFreshness = {
          status: "not_applicable",
          checkedAt: Date.now(),
        };
      } else {
        // The provider action and a webhook can interleave. Always re-read the
        // source of truth before attaching a denial marker so a concurrent
        // renewal wins over a stale action result.
        result = await ctx.runQuery(
          internal.entitlements.getEntitlementsByUserId,
          { userId: body.userId },
        );
        // A stale materialized entitlement can point at the stronger row under
        // verification even while another lower-plan subscription is still
        // current. Preserve that known-good coverage in this response; the
        // billing marker remains attached so callers deny only capabilities
        // the fallback plan does not authorize.
        const fallbackState = await ctx.runQuery(
          internal.payments.billing.getOnDemandRenewalFallbackState,
          { userId: body.userId, now: Date.now() },
        );
        if (
          result.features.tier === 0 &&
          fallbackState?.currentEntitlement
        ) {
          // The Enterprise account block follows membership, not the winning
          // plan, so it survives the fallback swap.
          result = "account" in result && result.account
            ? { ...fallbackState.currentEntitlement, account: result.account }
            : fallbackState.currentEntitlement;
        }
        const staleFeatures = fallbackState?.strongestRecentlyStaleFeatures;
        const verificationCouldExpandCoverage = !!staleFeatures && (
          staleFeatures.tier > result.features.tier ||
          (staleFeatures.apiAccess && !result.features.apiAccess) ||
          (staleFeatures.mcpAccess && !result.features.mcpAccess)
        );
        if (
          verification.status !== "active" &&
          (
            result.features.tier === 0 ||
            verificationCouldExpandCoverage
          )
        ) {
          billingStatus =
            verification.status === "subscription_lapsed" &&
            fallbackState?.paymentFailedHold
              ? "payment_failed"
              : verification.status;
          if ("retryAfterSeconds" in verification) {
            retryAfterSeconds = verification.retryAfterSeconds;
          }
        }
      }
    }

    return new Response(JSON.stringify({
      ...result,
      ...(billingStatus ? { billingStatus } : {}),
      ...(retryAfterSeconds != null ? { retryAfterSeconds } : {}),
      ...(renewalVerificationFreshness ? { renewalVerificationFreshness } : {}),
    }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
}

export async function internalDigestTrialHttpHandler(
  ctx: ActionCtx,
  request: Request,
): Promise<Response> {
  const providedSecret = request.headers.get("x-convex-shared-secret") ?? "";
  const expectedSecret = process.env.CONVEX_SERVER_SHARED_SECRET ?? "";
  if (!expectedSecret || !(await timingSafeEqualStrings(providedSecret, expectedSecret))) {
    return new Response(JSON.stringify({ error: "UNAUTHORIZED" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  const body = await parseJsonObjectBody<{ userId?: unknown }>(request);
  if (!body) {
    return new Response(JSON.stringify({ error: "INVALID_JSON" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (
    typeof body.userId !== "string" ||
    body.userId.length === 0 ||
    body.userId.length > 256
  ) {
    return new Response(JSON.stringify({ error: "MISSING_USER_ID" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const trial = await ctx.runQuery(
    internal.digestTrials.getDigestTrialByUserId,
    { userId: body.userId },
  );
  const endsAt = trial?.endsAt ?? null;
  const active = endsAt !== null && endsAt > Date.now();
  return new Response(JSON.stringify({ active, endsAt }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

export async function internalAiRoutingPolicyHttpHandler(
  ctx: ActionCtx,
  request: Request,
): Promise<Response> {
  const providedSecret = request.headers.get("x-convex-shared-secret") ?? "";
  const expectedSecret = process.env.CONVEX_SERVER_SHARED_SECRET ?? "";
  if (!expectedSecret || !(await timingSafeEqualStrings(providedSecret, expectedSecret))) {
    return Response.json({ error: "UNAUTHORIZED" }, { status: 401 });
  }
  const body = await parseJsonObjectBody<{ userId?: unknown }>(request);
  if (!body) return Response.json({ error: "INVALID_JSON" }, { status: 400 });
  if (typeof body.userId !== "string" || body.userId.length === 0 || body.userId.length > 256) {
    return Response.json({ error: "MISSING_USER_ID" }, { status: 400 });
  }
  const policy = await ctx.runQuery(internal.entitlements.getAiRoutingPolicyByUserId, { userId: body.userId });
  return Response.json({ policy }, { status: 200 });
}

/**
 * Railway delivery jobs (notification relay, digest seeder) read a user's AI
 * routing policy before an LLM call that carries that user's data
 * (scripts/lib/ai-routing-policy.cjs). Delivery-scoped relay secret only.
 */
export async function relayAiRoutingPolicyHttpHandler(
  ctx: ActionCtx,
  request: Request,
): Promise<Response> {
  const unauthorized = await authorizeTenantRelay(request, ["delivery"]);
  if (unauthorized) return unauthorized;
  const body = await parseJsonObjectBody<{ userId?: unknown }>(request);
  if (!body) return Response.json({ error: "INVALID_JSON" }, { status: 400 });
  if (typeof body.userId !== "string" || body.userId.length === 0 || body.userId.length > 256) {
    return Response.json({ error: "MISSING_USER_ID" }, { status: 400 });
  }
  const policy = await ctx.runQuery(internal.entitlements.getAiRoutingPolicyByUserId, { userId: body.userId });
  return Response.json({ policy }, { status: 200 });
}

const http = httpRouter();

// The gateway has verified both the JWT and the live Clerk session.
http.route({
  path: "/relay/api-keys/create",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const unauthorized = await authorizeTenantRelay(request, ["gateway"]);
    if (unauthorized) return unauthorized;
    const body = await parseJsonObjectBody<Record<string, unknown>>(request);
    if (!body || typeof body.userId !== "string" || !body.userId
      || typeof body.name !== "string" || typeof body.keyPrefix !== "string" || typeof body.keyHash !== "string"
      || (body.scopes !== undefined && (!Array.isArray(body.scopes) || !body.scopes.every(s => typeof s === "string")))
      || (body.keyKind !== undefined && body.keyKind !== "api" && body.keyKind !== "desktop")) {
      return Response.json({ error: "INVALID_REQUEST" }, { status: 400 });
    }
    try {
      const result = await ctx.runMutation(internal.apiKeys.createApiKeyForUser, {
        userId: body.userId, name: body.name, keyPrefix: body.keyPrefix, keyHash: body.keyHash,
        scopes: body.scopes as string[] | undefined,
        keyKind: body.keyKind as "api" | "desktop" | undefined,
      });
      return Response.json(result);
    } catch (error) {
      const code = extractConvexErrorCode(error);
      if (code) {
        const status = code.endsWith("LIMIT_REACHED") ? 409
          : code.startsWith("INVALID_") || code === "DUPLICATE_KEY" ? 400 : 403;
        return Response.json({ error: code }, { status });
      }
      return Response.json({ error: "INTERNAL_ERROR" }, { status: 500 });
    }
  }),
});

// The gateway has verified both the JWT and the live Clerk session.
http.route({
  path: "/relay/embed-keys/create",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const unauthorized = await authorizeTenantRelay(request, ["gateway"]);
    if (unauthorized) return unauthorized;
    const body = await parseJsonObjectBody<Record<string, unknown>>(request);
    if (!body || typeof body.userId !== "string" || !body.userId
      || typeof body.name !== "string" || typeof body.keyPrefix !== "string" || typeof body.keyHash !== "string"
      || (body.clerkPlan !== undefined && body.clerkPlan !== "free" && body.clerkPlan !== "pro")
      || (body.allowedOrigins !== undefined && (!Array.isArray(body.allowedOrigins) || !body.allowedOrigins.every(s => typeof s === "string")))) {
      return Response.json({ error: "INVALID_REQUEST" }, { status: 400 });
    }
    try {
      const result = await ctx.runMutation(internal.embedKeys.createEmbedKeyForUser, {
        userId: body.userId, name: body.name, keyPrefix: body.keyPrefix, keyHash: body.keyHash,
        clerkPlan: body.clerkPlan as "free" | "pro" | undefined,
        allowedOrigins: body.allowedOrigins as string[] | undefined,
      });
      return Response.json(result);
    } catch (error) {
      const code = extractConvexErrorCode(error);
      if (code) {
        const status = code === "KEY_LIMIT_REACHED" ? 409
          : code.startsWith("INVALID_") || code === "DUPLICATE_KEY" || code === "TOO_MANY_ORIGINS" ? 400 : 403;
        return Response.json({ error: code }, { status });
      }
      return Response.json({ error: "INTERNAL_ERROR" }, { status: 500 });
    }
  }),
});

// Only the edge contact handler may write leads after its public abuse checks.
http.route({
  path: "/leads/submit-contact",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const expected = process.env.CONVEX_SERVER_SHARED_SECRET ?? "";
    const provided = request.headers.get("x-convex-shared-secret") ?? "";
    if (!expected || !(await timingSafeEqualStrings(provided, expected))) {
      return Response.json({ error: "UNAUTHORIZED" }, { status: 401 });
    }
    const body = await parseJsonObjectBody<Record<string, unknown>>(request);
    if (!body || typeof body.name !== "string" || typeof body.email !== "string"
      || typeof body.source !== "string"
      || [body.organization, body.phone, body.message].some(
        (value) => value !== undefined && typeof value !== "string",
      )) {
      return Response.json({ error: "INVALID_CONTACT" }, { status: 400 });
    }
    try {
      const result = await ctx.runMutation(internal.contactMessages.submit, {
        name: body.name,
        email: body.email,
        source: body.source,
        organization: body.organization as string | undefined,
        phone: body.phone as string | undefined,
        message: body.message as string | undefined,
      });
      return Response.json(result);
    } catch (error) {
      const code = extractConvexErrorCode(error);
      if (code === "rate_limited") {
        return Response.json({ error: code }, { status: 429 });
      }
      if (code === "FREE_EMAIL_NOT_ALLOWED") {
        return Response.json({ error: code }, { status: 422 });
      }
      return Response.json({ error: "CONTACT_STORAGE_FAILED" }, { status: 503 });
    }
  }),
});

// Agent feedback channel (#8721). Only the edge may write, after
// admitFeedbackReport has charged the caller's buckets. The body is already
// validated, sanitized, redacted, and hashed there; this checks shape only and
// never echoes field content (threat model, Decision 7).
const FEEDBACK_STRING_FIELDS = ["kind", "surfaceType", "surfaceName", "summary", "fingerprint", "retryKey", "reporterKey", "authKind"] as const;
const FEEDBACK_OPTIONAL_STRING_FIELDS = ["expected", "actual", "requestId", "clientName", "principalId", "ipHash", "uaHash"] as const;
const FEEDBACK_KINDS = new Set(["bug", "missing_capability", "data_quality", "security"]);
const FEEDBACK_SURFACE_TYPES = new Set(["mcp_tool", "rpc", "other"]);
const FEEDBACK_AUTH_KINDS = new Set(["anonymous", "keyed"]);

async function requireConvexSharedSecret(request: Request): Promise<boolean> {
  const expected = process.env.CONVEX_SERVER_SHARED_SECRET ?? "";
  const provided = request.headers.get("x-convex-shared-secret") ?? "";
  return Boolean(expected) && await timingSafeEqualStrings(provided, expected);
}

http.route({
  path: "/api/internal-submit-feedback",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (!(await requireConvexSharedSecret(request))) {
      return Response.json({ error: "UNAUTHORIZED" }, { status: 401 });
    }
    const body = await parseJsonObjectBody<Record<string, unknown>>(request);
    if (!body
      || FEEDBACK_STRING_FIELDS.some((f) => typeof body[f] !== "string")
      || FEEDBACK_OPTIONAL_STRING_FIELDS.some((f) => body[f] !== undefined && typeof body[f] !== "string")
      || typeof body.redacted !== "boolean"
      || !FEEDBACK_KINDS.has(body.kind as string)
      || !FEEDBACK_SURFACE_TYPES.has(body.surfaceType as string)
      || !FEEDBACK_AUTH_KINDS.has(body.authKind as string)) {
      return Response.json({ error: "INVALID_FEEDBACK" }, { status: 400 });
    }
    const pick = (f: string) => body[f] as string | undefined;
    try {
      const result = await ctx.runMutation(internal.agentFeedback.submit, {
        kind: body.kind as "bug" | "missing_capability" | "data_quality" | "security",
        surfaceType: body.surfaceType as "mcp_tool" | "rpc" | "other",
        surfaceName: body.surfaceName as string,
        summary: body.summary as string,
        expected: pick("expected"),
        actual: pick("actual"),
        requestId: pick("requestId"),
        clientName: pick("clientName"),
        redacted: body.redacted as boolean,
        fingerprint: body.fingerprint as string,
        retryKey: body.retryKey as string,
        reporterKey: body.reporterKey as string,
        authKind: body.authKind as "anonymous" | "keyed",
        principalId: pick("principalId"),
        ipHash: pick("ipHash"),
        uaHash: pick("uaHash"),
      });
      return Response.json({ reportId: result.reportId, status: result.status, retried: result.retried });
    } catch (error) {
      const code = extractConvexErrorCode(error);
      if (code === "rate_limited") return Response.json({ error: code }, { status: 429 });
      // A deleted or deleting account is final, so the edge must not retry it.
      if (code === "ACCOUNT_DELETION_IN_PROGRESS") return Response.json({ error: code }, { status: 403 });
      if (code === "INVALID_FEEDBACK") {
        const parsed = parseConvexErrorData(error) as { field?: unknown } | null;
        const field = typeof parsed?.field === "string" ? parsed.field : undefined;
        return Response.json({ error: code, field }, { status: 400 });
      }
      return Response.json({ error: "FEEDBACK_STORAGE_FAILED" }, { status: 503 });
    }
  }),
});

// Lets the edge return an earlier report for a retry before charging any
// admission bucket (Decision 3).
http.route({
  path: "/api/internal-find-feedback-retry",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (!(await requireConvexSharedSecret(request))) {
      return Response.json({ error: "UNAUTHORIZED" }, { status: 401 });
    }
    const body = await parseJsonObjectBody<{ retryKey?: unknown }>(request);
    if (!body || typeof body.retryKey !== "string" || !/^[0-9a-f]{64}$/.test(body.retryKey)) {
      return Response.json({ error: "INVALID_FEEDBACK", field: "retryKey" }, { status: 400 });
    }
    try {
      const found = await ctx.runQuery(internal.agentFeedback.findRetry, { retryKey: body.retryKey });
      return Response.json({ found });
    } catch {
      return Response.json({ error: "FEEDBACK_STORAGE_FAILED" }, { status: 503 });
    }
  }),
});

http.route({
  path: "/api/internal-register-interest",
  method: "POST",
  handler: httpAction(registerInterestHttpHandler),
});

http.route({
  path: "/api/internal-entitlements",
  method: "POST",
  handler: httpAction(internalEntitlementsHttpHandler),
});

http.route({
  path: "/api/internal-digest-trial",
  method: "POST",
  handler: httpAction(internalDigestTrialHttpHandler),
});

http.route({
  path: "/api/internal-ai-routing-policy",
  method: "POST",
  handler: httpAction(internalAiRoutingPolicyHttpHandler),
});

http.route({
  path: "/api/user-prefs",
  method: "OPTIONS",
  handler: httpAction(userPrefsOptionsHttpHandler),
});

http.route({
  path: "/api/user-prefs",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const headers = corsHeaders(request.headers.get("Origin"));
    headers.set("Content-Type", "application/json");

    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      return new Response(JSON.stringify({ error: "UNAUTHENTICATED" }), {
        status: 401,
        headers,
      });
    }

    const body = await parseJsonObjectBody<{
      variant?: string;
      data?: unknown;
      expectedSyncVersion?: number;
      schemaVersion?: number;
    }>(request);
    if (!body) {
      return new Response(JSON.stringify({ error: "INVALID_JSON" }), {
        status: 400,
        headers,
      });
    }

    if (
      typeof body.variant !== "string" ||
      body.data === undefined ||
      typeof body.expectedSyncVersion !== "number"
    ) {
      return new Response(JSON.stringify({ error: "MISSING_FIELDS" }), {
        status: 400,
        headers,
      });
    }

    if (!isPreferenceVariant(body.variant)) {
      return new Response(JSON.stringify({ error: "INVALID_VARIANT" }), {
        status: 400,
        headers,
      });
    }

    try {
      const result = (await ctx.runMutation(
        anyApi.userPreferences!.setPreferences as any,
        {
          variant: body.variant,
          data: body.data,
          expectedSyncVersion: body.expectedSyncVersion,
          schemaVersion: body.schemaVersion,
        },
      )) as SetPreferencesResult;
      // Expected write denials return as a discriminated result so Convex can
      // commit limiter bookkeeping and duplicate-counter cleanup. Mirror the
      // wire shape from api/user-prefs.ts (Vercel) regardless of host.
      if (result.ok === false) {
        if (result.reason === "BLOB_TOO_LARGE") {
          return new Response(JSON.stringify({ error: "BLOB_TOO_LARGE" }), {
            status: 400,
            headers,
          });
        }
        if (result.reason === "RATE_LIMITED") {
          setRateLimitResponseHeaders(headers, result.limit, result.reset);
          return new Response(JSON.stringify({ error: "RATE_LIMITED" }), {
            status: 429,
            headers,
          });
        }
        return new Response(
          JSON.stringify({
            error: "CONFLICT",
            actualSyncVersion: result.actualSyncVersion,
          }),
          { status: 409, headers },
        );
      }
      return new Response(
        JSON.stringify({ syncVersion: result.syncVersion }),
        { status: 200, headers },
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const code = extractConvexErrorCode(err);
      // Defensive: keep CONFLICT-throw fallback for the deploy-ordering
      // window where this http action may run against an older Convex
      // deployment that still throws. Once both layers have soaked, this
      // branch is unreachable and can be removed.
      if (code === "CONFLICT" || msg.includes("CONFLICT")) {
        return new Response(JSON.stringify({ error: "CONFLICT" }), {
          status: 409,
          headers,
        });
      }
      if (code === "BLOB_TOO_LARGE" || msg.includes("BLOB_TOO_LARGE")) {
        return new Response(JSON.stringify({ error: "BLOB_TOO_LARGE" }), {
          status: 400,
          headers,
        });
      }
      if (code === "RATE_LIMITED" || msg.includes("RATE_LIMITED")) {
        const limit = readConvexErrorNumber(err, "limit") ?? USER_PREFS_WRITE_RATE_LIMIT;
        const reset = readConvexErrorNumber(err, "reset") ?? Date.now() + 60_000;
        setRateLimitResponseHeaders(headers, limit, reset);
        return new Response(JSON.stringify({ error: "RATE_LIMITED" }), {
          status: 429,
          headers,
        });
      }
      throw err;
    }
  }),
});

http.route({
  path: "/api/users/ensure-record",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const headers = corsHeaders(request.headers.get("Origin"));
    headers.set("Content-Type", "application/json");
    headers.set("Cache-Control", "private, no-store");

    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      return new Response(JSON.stringify({ error: "UNAUTHENTICATED" }), {
        status: 401,
        headers,
      });
    }

    const body = await parseJsonObjectBody<{
      localeTag?: unknown;
      localePrimary?: unknown;
      timezone?: unknown;
      signupRef?: unknown;
    }>(request);
    if (!body) {
      return new Response(JSON.stringify({ error: "INVALID_JSON" }), {
        status: 400,
        headers,
      });
    }

    if (typeof body.localeTag !== "string" || typeof body.localePrimary !== "string") {
      return new Response(JSON.stringify({ error: "MISSING_FIELDS" }), {
        status: 400,
        headers,
      });
    }

    const result = await ctx.runMutation(api.users.ensureRecord, {
      localeTag: body.localeTag,
      localePrimary: body.localePrimary,
      ...(typeof body.timezone === "string" ? { timezone: body.timezone } : {}),
      ...(typeof body.signupRef === "string" ? { signupRef: body.signupRef } : {}),
    });

    const status = result.ok
      ? 200
      : result.reason === "unauthenticated"
        ? 401
        : result.reason === "invalid-input"
          ? 400
          : 200;
    return new Response(JSON.stringify(result), { status, headers });
  }),
});

// Shows enough of the account email for its owner to recognise it, without
// handing a stranger who opens a forwarded link the full address.
function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at <= 0) return "(hidden)";
  const local = email.slice(0, at);
  return `${local.slice(0, Math.min(2, local.length))}***${email.slice(at)}`;
}

async function telegramBotCall(botToken: string, method: string, body: Record<string, unknown>): Promise<boolean> {
  // Awaited because HTTP actions end when the handler returns.
  try {
    const res = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": "worldmonitor-convex/1.0" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      console.error(`[telegram-webhook] ${method} returned HTTP ${res.status}`);
      return false;
    }
    return true;
  } catch (err: unknown) {
    console.error(`[telegram-webhook] ${method} failed:`, err);
    return false;
  }
}

http.route({
  path: "/api/telegram-pair-callback",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    // Always return 200 — non-200 triggers Telegram retry storm.
    // Fail closed: drop the update unless the request carries the secret
    // header set when we registered the webhook. Returning 200 without
    // processing keeps Telegram from retrying spoofed requests while still
    // refusing to run the pairing-token claim path on unauthenticated input.
    const secret = process.env.TELEGRAM_WEBHOOK_SECRET ?? "";
    if (!secret) {
      console.error(
        "[telegram-webhook] TELEGRAM_WEBHOOK_SECRET not configured — rejecting all requests",
      );
      return new Response("OK", { status: 200 });
    }
    const provided =
      request.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "";
    if (!provided) {
      // Helps ops spot webhook re-registration drift (Telegram dropped the
      // header) without re-enabling the bypass.
      console.warn(
        "[telegram-webhook] secret header absent — rejecting request",
      );
      return new Response("OK", { status: 200 });
    }
    if (!(await timingSafeEqualStrings(provided, secret))) {
      return new Response("OK", { status: 200 });
    }

    const update = await parseJsonObjectBody<{
      message?: {
        chat?: { type?: string; id?: number };
        text?: string;
        date?: number;
      };
      callback_query?: {
        id?: string;
        from?: { id?: number };
        data?: string;
        message?: { chat?: { type?: string; id?: number }; message_id?: number };
      };
    }>(request);
    if (!update) {
      return new Response("OK", { status: 200 });
    }

    const botToken = process.env.TELEGRAM_BOT_TOKEN ?? "";
    const isPrivateChatId = (id: unknown): id is number =>
      typeof id === "number" && Number.isSafeInteger(id) && id > 0;

    // Step 2: the Confirm button pressed in the chat that sent /start.
    const callback = update.callback_query;
    if (callback) {
      const chat = callback.message?.chat;
      const confirm = typeof callback.data === "string"
        ? callback.data.match(/^wmpair:([A-Za-z0-9_-]{40,50})$/)
        : null;
      // In a private chat the chat id is the user id, so requiring both to
      // match means only the person in that chat can confirm it.
      if (!confirm?.[1] || chat?.type !== "private" || !isPrivateChatId(chat.id) || callback.from?.id !== chat.id) {
        return new Response("OK", { status: 200 });
      }
      const chatId = String(chat.id);
      const claimed = await ctx.runMutation(internal.notificationChannels.claimPairingToken, {
        token: confirm[1],
        chatId,
      });
      if (botToken) {
        await telegramBotCall(botToken, "answerCallbackQuery", {
          callback_query_id: callback.id,
          text: claimed.ok ? "Connected" : "This link has expired. Start again from WorldMonitor settings.",
        });
        if (claimed.ok) {
          await telegramBotCall(botToken, "sendMessage", {
            chat_id: chatId,
            text: "✅ WorldMonitor connected! You'll receive breaking news alerts here.",
          });
        }
      }
      return new Response("OK", { status: 200 });
    }

    const msg = update.message;
    if (!msg) return new Response("OK", { status: 200 });

    if (msg.chat?.type !== "private") return new Response("OK", { status: 200 });
    if (!isPrivateChatId(msg.chat.id)) {
      return new Response("OK", { status: 200 });
    }

    if (typeof msg.date !== "number" || !Number.isSafeInteger(msg.date) || Math.abs(Date.now() / 1000 - msg.date) > 900) {
      return new Response("OK", { status: 200 });
    }

    if (typeof msg.text !== "string") return new Response("OK", { status: 200 });
    const text = msg.text.trim();
    const chatId = String(msg.chat.id);

    const match = text.match(/^\/start\s+([A-Za-z0-9_-]{40,50})$/);
    if (!match?.[1]) return new Response("OK", { status: 200 });

    // Step 1: record the chat and ask it to confirm. Nothing is bound yet.
    const staged = await ctx.runMutation(internal.notificationChannels.stagePairingToken, {
      token: match[1],
      chatId,
    });

    if (staged.ok && staged.userId && !staged.alreadyPrompted && botToken) {
      let accountEmail: string | undefined;
      try {
        accountEmail = await lookupVerifiedAccountEmail(staged.userId, { allowMissingUser: true });
      } catch {
        accountEmail = undefined;
      }
      const account = accountEmail ? `the WorldMonitor account ${maskEmail(accountEmail)}` : "a WorldMonitor account";
      const sent = await telegramBotCall(botToken, "sendMessage", {
        chat_id: chatId,
        text:
          `Connect this chat to ${account}?\n\n` +
          "Only confirm if you started this from your own WorldMonitor settings. " +
          "If someone sent you this link, ignore this message.",
        reply_markup: {
          inline_keyboard: [[{ text: "Confirm", callback_data: `wmpair:${match[1]}` }]],
        },
      });
      if (sent) {
        await ctx.runMutation(internal.notificationChannels.markPairingPromptSent, {
          token: match[1],
          chatId,
        });
      } else if (staged.claimedAt != null) {
        await ctx.runMutation(internal.notificationChannels.releasePairingPromptClaim, {
          token: match[1],
          chatId,
          claimedAt: staged.claimedAt,
        });
      }
    }

    return new Response("OK", { status: 200 });
  }),
});

// Every type the schema stores, read from the validator so a new channel
// type cannot be left out of the deactivate route (#9264).
const CHANNEL_TYPES: ReadonlySet<string> = new Set(channelTypeValidator.members.map((member) => member.value));
function isChannelType(value: unknown): value is Infer<typeof channelTypeValidator> {
  return typeof value === "string" && CHANNEL_TYPES.has(value);
}

http.route({
  path: "/relay/delivery-result",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const unauthorized = await authorizeTenantRelay(request, ["delivery"]);
    if (unauthorized) return unauthorized;
    const body = await parseJsonObjectBody<Record<string, unknown>>(request);
    const inputs = body && Array.isArray(body.results) ? body.results : [body];
    if (inputs.length === 0 || inputs.length > 100) {
      return Response.json({ error: "INVALID_DELIVERY_RESULT" }, { status: 400 });
    }
    const results = [];
    for (const input of inputs) {
      const delivery = input?.delivery;
      if (!input || typeof input.userId !== "string" || !input.userId || !isChannelType(input.channelType)
        || !delivery || typeof delivery.channelId !== "string" || !delivery.channelId
        || typeof delivery.linkedAt !== "number" || !Number.isFinite(delivery.linkedAt)
        || (delivery.sequence !== undefined && (!Number.isSafeInteger(delivery.sequence) || delivery.sequence < 1))
        || (delivery.error !== null && !isDeliveryError(delivery.error))) {
        return Response.json({ error: "INVALID_DELIVERY_RESULT" }, { status: 400 });
      }
      results.push({ userId: input.userId, channelType: input.channelType,
        delivery: { channelId: delivery.channelId, linkedAt: delivery.linkedAt, sequence: delivery.sequence, error: delivery.error } });
    }
    await ctx.runMutation(internal.notificationChannels.recordDeliveryResult, { results });
    return Response.json({ ok: true });
  }),
});

http.route({
  path: "/relay/notion-state",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const unauthorized = await authorizeTenantRelay(request, ["delivery"]);
    if (unauthorized) return unauthorized;
    const body = await parseJsonObjectBody<{
      userId?: string;
      expectedLinkedAt?: number;
      expectedTargetId?: string;
      expectedTargetGeneration?: number;
      expectedTokenEnvelope?: string;
      tokenEnvelope?: string;
      refreshTokenEnvelope?: string;
      tokenExpiresAt?: number;
      notionLatestBriefPageId?: string;
    }>(request);
    if (!body || typeof body.userId !== "string" || !body.userId
      || typeof body.expectedLinkedAt !== "number" || !Number.isFinite(body.expectedLinkedAt)) {
      return Response.json({ error: "INVALID_NOTION_STATE" }, { status: 400 });
    }
    const result = await ctx.runMutation(internal.notificationChannels.updateNotionDeliveryStateForUser, {
      userId: body.userId,
      expectedLinkedAt: body.expectedLinkedAt,
      ...(typeof body.expectedTargetId === "string" && body.expectedTargetId ? { expectedTargetId: body.expectedTargetId } : {}),
      ...(typeof body.expectedTargetGeneration === "number" && Number.isFinite(body.expectedTargetGeneration) ? { expectedTargetGeneration: body.expectedTargetGeneration } : {}),
      ...(typeof body.expectedTokenEnvelope === "string" && body.expectedTokenEnvelope ? { expectedTokenEnvelope: body.expectedTokenEnvelope } : {}),
      ...(typeof body.tokenEnvelope === "string" && body.tokenEnvelope ? { tokenEnvelope: body.tokenEnvelope } : {}),
      ...(typeof body.refreshTokenEnvelope === "string" && body.refreshTokenEnvelope ? { refreshTokenEnvelope: body.refreshTokenEnvelope } : {}),
      ...(typeof body.tokenExpiresAt === "number" && Number.isFinite(body.tokenExpiresAt) ? { tokenExpiresAt: body.tokenExpiresAt } : {}),
      ...(typeof body.notionLatestBriefPageId === "string" && body.notionLatestBriefPageId ? { notionLatestBriefPageId: body.notionLatestBriefPageId } : {}),
    });
    return Response.json({ ok: true, updated: Boolean(result?.updated) });
  }),
});

http.route({
  path: "/relay/deactivate",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const unauthorized = await authorizeTenantRelay(request, ["delivery"]);
    if (unauthorized) return unauthorized;

    const body = await parseJsonObjectBody<{ userId?: string; channelType?: string }>(request);
    if (!body) {
      return new Response(JSON.stringify({ error: "INVALID_JSON" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (
      typeof body.userId !== "string" || !body.userId ||
      !isChannelType(body.channelType)
    ) {
      return new Response(JSON.stringify({ error: "MISSING_FIELDS" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    await ctx.runMutation((internal as any).notificationChannels.deactivateChannelForUser, {
      userId: body.userId,
      channelType: body.channelType,
    });

    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }),
});

// ---------------------------------------------------------------------------
// One-click email unsubscribe (RFC 8058) for the daily brief, alert emails and
// winback. GET renders a confirm page and never changes state, because link
// scanners and mail-security proxies prefetch GETs. POST unsubscribes without
// a login: mail clients send `List-Unsubscribe=One-Click` to the header URL,
// and the confirm page's form posts to the same URL. Token format and signing
// live in lib/emailUnsubscribe.ts; the state change in emailUnsubscribe.ts.
// ---------------------------------------------------------------------------

const UNSUBSCRIBE_LIST_COPY = {
  country_updates: { ask: "Unsubscribe from weekly country updates?", button: "Unsubscribe", doneTitle: "You are unsubscribed", done: "You will no longer get weekly country updates by email." },
  brief: { ask: "Unsubscribe from the World Monitor daily brief?", button: "Unsubscribe", doneTitle: "You are unsubscribed", done: "You will no longer get the daily brief by email." },
  alerts: { ask: "Unsubscribe from World Monitor alert emails?", button: "Unsubscribe", doneTitle: "You are unsubscribed", done: "You will no longer get real-time alerts by email." },
  marketing: { ask: "Unsubscribe from World Monitor product emails?", button: "Unsubscribe", doneTitle: "You are unsubscribed", done: "You will no longer get product and win-back emails. Account and billing notices still arrive." },
  discovery_drop: { ask: "Unsubscribe from World Monitor Discovery Drops?", button: "Unsubscribe", doneTitle: "You are unsubscribed", done: "You will no longer get Discovery Drop emails. Critical alerts and account notices still arrive." },
} as const;

function unsubscribePage(status: number, title: string, bodyHtml: string): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title></head>
<body style="margin:0;background:#0a0a0a;color:#e0e0e0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
<div style="max-width:520px;margin:64px auto;padding:32px;background:#111;border:1px solid #1f1f1f;">
<p style="font-size:13px;font-weight:800;letter-spacing:1px;color:#4ade80;margin:0 0 16px;">WORLD MONITOR</p>
<h1 style="font-size:20px;color:#fff;margin:0 0 12px;">${title}</h1>
${bodyHtml}
<p style="font-size:12px;color:#777;line-height:1.5;margin:24px 0 0;">Manage daily brief and alert emails in <a href="https://www.worldmonitor.app/dashboard?settings=notifications" style="color:#4ade80;">Notification settings</a>. For product emails, <a href="mailto:support@worldmonitor.app?subject=Unsubscribe%20from%20product%20emails" style="color:#4ade80;">email support to unsubscribe</a>.</p>
</div></body></html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      // The URL carries the signed token.
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    },
  });
}

function invalidUnsubscribeLink(): Response {
  return unsubscribePage(
    400,
    "This unsubscribe link is not valid",
    `<p style="font-size:14px;color:#aaa;line-height:1.5;margin:0;">The link may be incomplete. Open the latest email again, or use the options below.</p>`,
  );
}

async function readUnsubscribeToken(request: Request): Promise<string | null> {
  const params = new URL(request.url).searchParams;
  const fromQuery = params.get("t") ?? params.get("token");
  if (fromQuery) return fromQuery;
  // The confirm form posts the token as a field as well as in the URL.
  const contentType = request.headers.get("Content-Type") ?? "";
  if (contentType.includes("application/x-www-form-urlencoded")) {
    const text = await request.text().catch(() => "");
    const formParams = new URLSearchParams(text.slice(0, 4096));
    return formParams.get("t") ?? formParams.get("token");
  }
  return null;
}

http.route({
  path: EMAIL_UNSUBSCRIBE_PATH,
  method: "GET",
  handler: httpAction(async (_ctx, request) => {
    const params = new URL(request.url).searchParams;
    const token = params.get("t") ?? params.get("token");
    const verified = await verifyUnsubscribeToken(token);
    if (!verified || !token) return invalidUnsubscribeLink();
    const copy = UNSUBSCRIBE_LIST_COPY[verified.list];
    const action = `${EMAIL_UNSUBSCRIBE_PATH}?t=${encodeURIComponent(token)}`;
    return unsubscribePage(
      200,
      copy.ask,
      `<form method="post" action="${action}" style="margin:0;">
<input type="hidden" name="t" value="${token.replace(/[^A-Za-z0-9._-]/g, "")}">
<button type="submit" style="background:#4ade80;color:#0a0a0a;border:0;padding:12px 28px;font-weight:800;font-size:13px;letter-spacing:1px;text-transform:uppercase;cursor:pointer;">${copy.button}</button>
</form>`,
    );
  }),
});

http.route({
  path: EMAIL_UNSUBSCRIBE_PATH,
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const verified = await verifyUnsubscribeToken(await readUnsubscribeToken(request));
    if (!verified) return invalidUnsubscribeLink();
    if ("userId" in verified) {
      await ctx.runMutation(internal.emailUnsubscribe.applyUnsubscribe, verified);
    } else {
      await ctx.runMutation(internal.emailUnsubscribe.applyContactUnsubscribe, verified);
    }
    const copy = UNSUBSCRIBE_LIST_COPY[verified.list];
    console.log(`[email-unsubscribe] one-click unsubscribe applied (list=${verified.list})`);
    return unsubscribePage(
      200,
      copy.doneTitle,
      `<p style="font-size:14px;color:#aaa;line-height:1.5;margin:0;">${copy.done}</p>`,
    );
  }),
});

async function resolveDeliverableChannelsForUser(
  ctx: ActionCtx,
  userId: string,
  deliveryChannels?: Infer<typeof channelTypeValidator>[],
) {
  const channels = deliveryChannels === undefined
    ? await ctx.runQuery(internal.notificationChannels.getChannelsByUserId, { userId })
    : await ctx.runMutation(internal.notificationChannels.beginChannelDeliveries, {
      userId,
      channelTypes: deliveryChannels,
    });

  // Delivery workers send alert and digest mail to whatever this returns.
  // Drop email channels whose address bounced, complained or was suppressed
  // by an operator, so those sends stop like every other Resend sender.
  // Email channels also carry pre-signed one-click unsubscribe URLs
  // (RFC 8058) so the workers never need the signing secret; all are null
  // when EMAIL_UNSUBSCRIBE_SECRET is unset.
  const deliverable = [];
  let unsubscribeUrls: { brief: string | null; alerts: string | null; discovery_drop: string | null } | null = null;
  for (const channel of channels) {
    if (channel.channelType === "email" && typeof channel.email === "string" && channel.email
      && await ctx.runQuery(internal.emailSuppressions.isEmailSuppressed, {
        email: channel.email,
        purpose: "transactional",
      })) {
      continue;
    }
    if (channel.channelType === "email") {
      unsubscribeUrls ??= {
        brief: await buildUnsubscribeUrl(userId, "brief"),
        alerts: await buildUnsubscribeUrl(userId, "alerts"),
        discovery_drop: await buildUnsubscribeUrl(userId, "discovery_drop"),
      };
      deliverable.push({ ...channel, unsubscribeUrls });
      continue;
    }
    deliverable.push(channel);
  }
  return deliverable;
}

http.route({
  path: "/relay/channels",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const unauthorized = await authorizeTenantRelay(request, ["delivery"]);
    if (unauthorized) return unauthorized;

    const body = await parseJsonObjectBody<{ userId?: string; deliveryChannels?: unknown; forAlerts?: unknown }>(request);
    if (!body) {
      return new Response(JSON.stringify({ error: "INVALID_JSON" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (typeof body.userId !== "string" || !body.userId) {
      return new Response(JSON.stringify({ error: "MISSING_USER_ID" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    const deliveryChannels = body.deliveryChannels;
    if (deliveryChannels !== undefined && (!Array.isArray(deliveryChannels)
      || deliveryChannels.length > CHANNEL_TYPES.size || !deliveryChannels.every(isChannelType))) {
      return Response.json({ error: "INVALID_DELIVERY_CHANNELS" }, { status: 400 });
    }
    const alertsEmailOptedOut = body.forAlerts === true
      ? await ctx.runQuery(internal.investigations.isAlertsEmailOptedOut, { userId: body.userId })
      : false;
    const effectiveChannels = alertsEmailOptedOut && deliveryChannels !== undefined
      ? deliveryChannels.filter((c) => c !== "email")
      : deliveryChannels;
    const deliverable = await resolveDeliverableChannelsForUser(
      ctx,
      body.userId,
      effectiveChannels,
    );
    const filtered = alertsEmailOptedOut
      ? deliverable.filter((c) => c.channelType !== "email")
      : deliverable;

    return new Response(JSON.stringify(filtered), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }),
});

// Service-to-service notification channel management (no user JWT required).
// Authenticated via CONVEX_TENANT_RELAY_SECRET; caller supplies the validated userId.
http.route({
  path: "/relay/notification-channels",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const unauthorized = await authorizeTenantRelay(request, ["gateway"]);
    if (unauthorized) return unauthorized;

    const body = await parseJsonObjectBody<{
      action?: string;
      userId?: string;
      channelType?: string;
      chatId?: string;
      webhookEnvelope?: string;
      webhookLabel?: string;
      webhookSecret?: string;
      email?: string;
      variant?: string;
      enabled?: boolean;
      enabledIntent?: unknown;
      eventTypes?: string[];
      sensitivity?: string;
      channels?: string[];
      slackChannelName?: string;
      slackTeamName?: string;
      slackConfigurationUrl?: string;
      discordGuildId?: string;
      discordChannelId?: string;
      tokenEnvelope?: string;
      refreshTokenEnvelope?: string;
      tokenExpiresAt?: number;
      expectedLinkedAt?: number;
      notionWorkspaceName?: string;
      notionWorkspaceId?: string;
      notionBotId?: string;
      notionTargetId?: string;
      notionTargetType?: "page" | "data_source";
      notionTargetTitle?: string;
      notionTitleProperty?: string;
      notionWriteMode?: "create_page" | "update_latest_brief";
      expectedTokenEnvelope?: string;
      endpoint?: string;
      p256dh?: string;
      auth?: string;
      userAgent?: string;
      quietHoursEnabled?: boolean;
      quietHoursStart?: number;
      quietHoursEnd?: number;
      quietHoursTimezone?: string;
      quietHoursOverride?: string;
      digestMode?: string;
      digestHour?: number;
      digestTimezone?: string;
      aiDigestEnabled?: boolean;
      countries?: string[];
      tickers?: string[];
      expectedWatchlistTickers?: string[];
      chokepoints?: string[];
      orbitalSites?: string[];
      reservoirAlert?: unknown;
      scheduleWelcome?: boolean;
      seedCountriesFromFollowed?: boolean;
    }>(request);
    if (!body) {
      return new Response(JSON.stringify({ error: "INVALID_JSON" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    const { action = "get", userId } = body;
    if (typeof userId !== "string" || !userId) {
      return new Response(JSON.stringify({ error: "MISSING_USER_ID" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    try {
      if (action === "get") {
        const [channels, alertRules] = await Promise.all([
          ctx.runQuery(internal.notificationChannels.getChannelsByUserId, { userId }),
          ctx.runQuery((internal as any).alertRules.getAlertRulesByUserId, { userId }),
        ]);
        const visibleChannels = channels.map(redactChannelForSettings);
        return new Response(JSON.stringify({ channels: visibleChannels, alertRules: alertRules ?? [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (action === "welcome-scheduling-capability") {
        return new Response(
          JSON.stringify({ durableWelcomeScheduling: true }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (action === "create-pairing-token") {
        const result = await ctx.runMutation((internal as any).notificationChannels.createPairingTokenForUser, {
          userId,
          variant: body.variant,
        });
        return new Response(JSON.stringify(result), { status: 200, headers: { "Content-Type": "application/json" } });
      }

      if (action === "set-channel") {
        if (!body.channelType) {
          return new Response(JSON.stringify({ error: "channelType required" }), { status: 400, headers: { "Content-Type": "application/json" } });
        }
        const verifiedAccountEmail = body.channelType === "email"
          ? requireVerifiedAccountEmail(body.email, await lookupVerifiedAccountEmail(userId))
          : undefined;
        const setResult = await ctx.runMutation((internal as any).notificationChannels.setChannelForUser, {
          userId,
          channelType: body.channelType as "telegram" | "slack" | "email" | "teams" | "webhook",
          chatId: body.chatId,
          webhookEnvelope: body.webhookEnvelope,
          email: body.email,
          verifiedAccountEmail,
          webhookLabel: body.webhookLabel,
          webhookSecret: body.channelType === "webhook" ? body.webhookSecret : undefined,
          scheduleWelcome: body.scheduleWelcome === true,
        });
        return new Response(JSON.stringify({
          ok: true,
          isNew: setResult.isNew,
          durableWelcomeScheduling: body.scheduleWelcome === true,
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }

      if (action === "set-slack-oauth") {
        if (!body.webhookEnvelope) {
          return new Response(JSON.stringify({ error: "webhookEnvelope required" }), { status: 400, headers: { "Content-Type": "application/json" } });
        }
        const oauthResult = await ctx.runMutation((internal as any).notificationChannels.setSlackOAuthChannelForUser, {
          userId,
          webhookEnvelope: body.webhookEnvelope,
          slackChannelName: body.slackChannelName,
          slackTeamName: body.slackTeamName,
          slackConfigurationUrl: body.slackConfigurationUrl,
        });
        return new Response(JSON.stringify({ ok: true, isNew: oauthResult.isNew }), { status: 200, headers: { "Content-Type": "application/json" } });
      }

      if (action === "set-discord-oauth") {
        if (!body.webhookEnvelope) {
          return new Response(JSON.stringify({ error: "webhookEnvelope required" }), { status: 400, headers: { "Content-Type": "application/json" } });
        }
        const discordResult = await ctx.runMutation((internal as any).notificationChannels.setDiscordOAuthChannelForUser, {
          userId,
          webhookEnvelope: body.webhookEnvelope,
          discordGuildId: body.discordGuildId,
          discordChannelId: body.discordChannelId,
        });
        return new Response(JSON.stringify({ ok: true, isNew: discordResult.isNew }), { status: 200, headers: { "Content-Type": "application/json" } });
      }

      if (action === "set-notion-oauth") {
        if (!body.tokenEnvelope) {
          return new Response(JSON.stringify({ error: "tokenEnvelope required" }), { status: 400, headers: { "Content-Type": "application/json" } });
        }
        const notionResult = await ctx.runMutation(internal.notificationChannels.setNotionOAuthChannelForUser, {
          userId,
          tokenEnvelope: body.tokenEnvelope,
          refreshTokenEnvelope: body.refreshTokenEnvelope,
          tokenExpiresAt: typeof body.tokenExpiresAt === "number" && Number.isFinite(body.tokenExpiresAt) ? body.tokenExpiresAt : undefined,
          notionWorkspaceName: body.notionWorkspaceName,
          notionWorkspaceId: body.notionWorkspaceId,
          notionBotId: body.notionBotId,
          notionTargetId: body.notionTargetId,
          notionTargetType: body.notionTargetType,
          notionTargetTitle: body.notionTargetTitle,
          notionTitleProperty: body.notionTitleProperty,
          scheduleWelcome: body.scheduleWelcome === true,
        });
        return new Response(JSON.stringify({
          ok: true,
          isNew: notionResult.isNew,
          hasTarget: notionResult.hasTarget,
          durableWelcomeScheduling: body.scheduleWelcome === true,
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }

      if (action === "set-notion-config") {
        if (!body.notionTargetId || (body.notionTargetType !== "page" && body.notionTargetType !== "data_source")
          || (body.notionWriteMode !== "create_page" && body.notionWriteMode !== "update_latest_brief")) {
          return new Response(JSON.stringify({ error: "INVALID_NOTION_CONFIG" }), { status: 400, headers: { "Content-Type": "application/json" } });
        }
        const configResult = await ctx.runMutation(internal.notificationChannels.updateNotionConfigForUser, {
          userId,
          ...(typeof body.expectedLinkedAt === "number" && Number.isFinite(body.expectedLinkedAt) ? { expectedLinkedAt: body.expectedLinkedAt } : {}),
          notionTargetId: body.notionTargetId,
          notionTargetType: body.notionTargetType,
          notionTargetTitle: body.notionTargetTitle,
          notionTitleProperty: body.notionTitleProperty,
          notionWriteMode: body.notionWriteMode,
        });
        return new Response(JSON.stringify(configResult), { status: 200, headers: { "Content-Type": "application/json" } });
      }

      if (action === "get-notion-raw") {
        const channels = await ctx.runQuery(internal.notificationChannels.getChannelsByUserId, { userId });
        const notionChannel = channels.find((c) => c.channelType === "notion") ?? null;
        return new Response(JSON.stringify({ channel: notionChannel }), { status: 200, headers: { "Content-Type": "application/json" } });
      }

      if (action === "update-notion-tokens") {
        if (typeof body.expectedLinkedAt !== "number" || !Number.isFinite(body.expectedLinkedAt) || !body.tokenEnvelope) {
          return new Response(JSON.stringify({ error: "INVALID_NOTION_TOKENS" }), { status: 400, headers: { "Content-Type": "application/json" } });
        }
        const tokenUpdate = await ctx.runMutation(internal.notificationChannels.updateNotionDeliveryStateForUser, {
          userId,
          expectedLinkedAt: body.expectedLinkedAt,
          ...(typeof body.expectedTokenEnvelope === "string" && body.expectedTokenEnvelope ? { expectedTokenEnvelope: body.expectedTokenEnvelope } : {}),
          tokenEnvelope: body.tokenEnvelope,
          refreshTokenEnvelope: body.refreshTokenEnvelope,
          tokenExpiresAt: typeof body.tokenExpiresAt === "number" && Number.isFinite(body.tokenExpiresAt) ? body.tokenExpiresAt : undefined,
        });
        return new Response(JSON.stringify({ ok: true, updated: Boolean(tokenUpdate?.updated) }), { status: 200, headers: { "Content-Type": "application/json" } });
      }

      if (action === "set-web-push") {
        if (!body.endpoint || !body.p256dh || !body.auth) {
          return new Response(JSON.stringify({ error: "endpoint, p256dh, auth required" }), { status: 400, headers: { "Content-Type": "application/json" } });
        }
        const webPushResult = await ctx.runMutation((internal as any).notificationChannels.setWebPushChannelForUser, {
          userId,
          endpoint: body.endpoint,
          p256dh: body.p256dh,
          auth: body.auth,
          userAgent: body.userAgent,
          scheduleWelcome: body.scheduleWelcome === true,
        });
        return new Response(JSON.stringify({
          ok: true,
          isNew: webPushResult.isNew,
          durableWelcomeScheduling: body.scheduleWelcome === true,
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }

      if (action === "delete-channel") {
        if (!body.channelType) {
          return new Response(JSON.stringify({ error: "channelType required" }), { status: 400, headers: { "Content-Type": "application/json" } });
        }
        await ctx.runMutation((internal as any).notificationChannels.deleteChannelForUser, {
          userId,
          channelType: body.channelType as "telegram" | "slack" | "email" | "discord" | "teams" | "notion" | "webhook" | "web_push",
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
      }

      if (action === "set-alert-rules") {
        const VALID_SENSITIVITY = new Set(["all", "high", "critical"]);
        if (
          typeof body.variant !== "string" || !body.variant ||
          typeof body.enabled !== "boolean" ||
          (body.enabledIntent !== undefined && !isRuleEnabledIntent(body.enabledIntent)) ||
          !Array.isArray(body.eventTypes) ||
          !Array.isArray(body.channels) ||
          (body.sensitivity !== undefined && !VALID_SENSITIVITY.has(body.sensitivity as string)) ||
          (body.countries !== undefined && !Array.isArray(body.countries)) ||
          (body.tickers !== undefined && !Array.isArray(body.tickers)) ||
          (body.chokepoints !== undefined && !Array.isArray(body.chokepoints)) ||
          (body.orbitalSites !== undefined && !Array.isArray(body.orbitalSites)) ||
          (body.reservoirAlert !== undefined && !isReservoirAlertBody(body.reservoirAlert))
        ) {
          return new Response(JSON.stringify({ error: "MISSING_REQUIRED_FIELDS" }), { status: 400, headers: { "Content-Type": "application/json" } });
        }
        let saved: RuleSaveResult;
        try {
          saved = await ctx.runMutation((internal as any).alertRules.setAlertRulesForUser, {
            userId,
            enforceEntitlement: true,
            variant: body.variant,
            enabled: body.enabled,
            enabledIntent: body.enabledIntent,
            eventTypes: body.eventTypes as string[],
            // Pass body.sensitivity through unchanged (may be undefined).
            // setAlertRulesForUser now accepts optional sensitivity and uses
            // resolveEffectivePair to preserve existing.sensitivity on patch and
            // default to 'high' only on fresh insert. A blind '?? "all"' fallback
            // here would silently narrow existing daily+all digest users to
            // daily+high whenever a caller omits the field.
            // See docs/archive/plans/forbid-realtime-all-events.md §1c.
            sensitivity: body.sensitivity as "all" | "high" | "critical" | undefined,
            channels: body.channels as Array<"telegram" | "slack" | "email">,
            aiDigestEnabled: typeof body.aiDigestEnabled === "boolean" ? body.aiDigestEnabled : undefined,
            // ISO-3166 alpha-2 country-scope; mutation re-validates + normalizes.
            countries: Array.isArray(body.countries) ? (body.countries as string[]) : undefined,
            // Watchlist ticker-scope (#4922 U3); mutation re-validates + normalizes.
            tickers: Array.isArray(body.tickers) ? (body.tickers as string[]) : undefined,
            // Chokepoint-scope (#9217); mutation re-validates + normalizes.
            chokepoints: Array.isArray(body.chokepoints) ? (body.chokepoints as string[]) : undefined,
            // Watched-site scope; the mutation validates the shape and gates it to Pro.
            orbitalSites: Array.isArray(body.orbitalSites) ? (body.orbitalSites as string[]) : undefined,
            // Reservoir level alert; the mutation validates the shape and gates it to Pro.
            reservoirAlert: body.reservoirAlert as ReservoirAlertBody | undefined,
          });
        } catch (err: unknown) {
          // normalizeTickers/normalizeCountries throw ConvexError with a
          // structured code (TICKERS_LIMIT_EXCEEDED / COUNTRIES_LIMIT_EXCEEDED)
          // when a caller exceeds the 50-entry cap. assertCompatibleDeliveryMode
          // throws INCOMPATIBLE_DELIVERY when the legacy set-alert-rules path
          // tries to keep (realtime, high|all). Surface those as a 400 with
          // the machine-readable code — matching the set-notification-config
          // path below — instead of letting them fall to the outer catch as a
          // generic 500, which the client can't route on.
          // See Sentry WORLDMONITOR-143 (prod setAlertRulesForUser via this action).
          const code = extractConvexErrorCode(err);
          if (code === "TICKERS_LIMIT_EXCEEDED" || code === "COUNTRIES_LIMIT_EXCEEDED" || code === "CHOKEPOINTS_INVALID") {
            return new Response(JSON.stringify({ error: code }), { status: 400, headers: { "Content-Type": "application/json" } });
          }
          const capability = alertCapabilityDenialResponse(err);
          if (capability) return capability;
          const validation = alertRuleValidationResponse(err, ["INCOMPATIBLE_DELIVERY"]);
          if (validation) return validation;
          if (code === "PRO_REQUIRED") {
            return new Response(JSON.stringify({ error: code }), { status: 402, headers: { "Content-Type": "application/json" } });
          }
          throw err;
        }
        return new Response(JSON.stringify({ ok: true, ...saved }), { status: 200, headers: { "Content-Type": "application/json" } });
      }

      if (action === "set-quiet-hours") {
        const VALID_OVERRIDE = new Set(["critical_only", "silence_all", "batch_on_wake"]);
        if (typeof body.variant !== "string" || !body.variant || typeof body.quietHoursEnabled !== "boolean") {
          return new Response(JSON.stringify({ error: "variant and quietHoursEnabled required" }), { status: 400, headers: { "Content-Type": "application/json" } });
        }
        if (body.quietHoursOverride !== undefined && !VALID_OVERRIDE.has(body.quietHoursOverride)) {
          return new Response(JSON.stringify({ error: "invalid quietHoursOverride" }), { status: 400, headers: { "Content-Type": "application/json" } });
        }
        // Refused here, before the mutation: Convex reports a mutation's
        // throw to Sentry even when this action maps it to a 400. The
        // mutation still checks a window completed from the stored row.
        if (body.quietHoursEnabled && body.quietHoursStart !== undefined && body.quietHoursStart === body.quietHoursEnd) {
          return new Response(JSON.stringify({ error: "QUIET_HOURS_SAME_HOUR", message: "Quiet hours need different start and end hours." }), { status: 400, headers: { "Content-Type": "application/json" } });
        }
        try {
          await ctx.runMutation((internal as any).alertRules.setQuietHoursForUser, {
            userId,
            enforceEntitlement: true,
            variant: body.variant,
            quietHoursEnabled: body.quietHoursEnabled,
            quietHoursStart: body.quietHoursStart,
            quietHoursEnd: body.quietHoursEnd,
            quietHoursTimezone: body.quietHoursTimezone,
            quietHoursOverride: body.quietHoursOverride as "critical_only" | "silence_all" | "batch_on_wake" | undefined,
            countries: Array.isArray(body.countries) ? (body.countries as string[]) : undefined,
          });
        } catch (err: unknown) {
          const capability = alertCapabilityDenialResponse(err);
          if (capability) return capability;
          const validation = alertRuleValidationResponse(err, ["COUNTRIES_LIMIT_EXCEEDED", "QUIET_HOURS_SAME_HOUR"]);
          if (validation) return validation;
          throw err;
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
      }

      if (action === "set-digest-settings") {
        const VALID_DIGEST_MODE = new Set(["realtime", "daily", "twice_daily", "weekly"]);
        if (
          typeof body.variant !== "string" || !body.variant ||
          !VALID_DIGEST_MODE.has(body.digestMode as string)
        ) {
          return new Response(JSON.stringify({ error: "MISSING_REQUIRED_FIELDS" }), { status: 400, headers: { "Content-Type": "application/json" } });
        }
        try {
          await ctx.runMutation((internal as any).alertRules.setDigestSettingsForUser, {
            userId,
            enforceEntitlement: true,
            variant: body.variant,
            digestMode: body.digestMode as "realtime" | "daily" | "twice_daily" | "weekly",
            digestHour: typeof body.digestHour === "number" ? body.digestHour : undefined,
            digestTimezone: typeof body.digestTimezone === "string" ? body.digestTimezone : undefined,
            countries: Array.isArray(body.countries) ? (body.countries as string[]) : undefined,
          });
        } catch (err: unknown) {
          const capability = alertCapabilityDenialResponse(err);
          if (capability) return capability;
          const validation = alertRuleValidationResponse(err, ["COUNTRIES_LIMIT_EXCEEDED", "INCOMPATIBLE_DELIVERY"]);
          if (validation) return validation;
          throw err;
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
      }

      if (action === "sync-watchlist-tickers") {
        const { variant, tickers, expectedWatchlistTickers } = body;
        if (typeof variant !== "string" || !Array.isArray(tickers) || tickers.some((ticker) => typeof ticker !== "string")
          || (expectedWatchlistTickers !== undefined && (!Array.isArray(expectedWatchlistTickers)
            || expectedWatchlistTickers.some((ticker) => typeof ticker !== "string")))) {
          return Response.json({ error: "WATCHLIST_TICKER_SYNC_INVALID" }, { status: 400 });
        }
        let result: { tickers: string[] } | null;
        try {
          result = await ctx.runMutation(internal.alertRules.syncWatchlistTickersForUser, { userId, variant, tickers, expectedWatchlistTickers });
        } catch (err: unknown) {
          const validation = alertRuleValidationResponse(err, ["TICKERS_LIMIT_EXCEEDED"]);
          if (validation) return validation;
          throw err;
        }
        return Response.json({ ok: true, tickers: result?.tickers ?? null });
      }

      // Atomic update of (digestMode, sensitivity) and any subset of the alert-rule /
      // digest-schedule fields. Used by the settings UI's delivery-mode change flow
      // to avoid the two-call race that the legacy set-alert-rules + set-digest-settings
      // pair has against the cross-field validator.
      // See docs/archive/plans/forbid-realtime-all-events.md §1d, §1f.
      if (action === "set-notification-config") {
        const VALID_SENSITIVITY = new Set(["all", "high", "critical"]);
        const VALID_DIGEST_MODE = new Set(["realtime", "daily", "twice_daily", "weekly"]);
        if (typeof body.variant !== "string" || !body.variant) {
          return new Response(JSON.stringify({ error: "MISSING_VARIANT" }), { status: 400, headers: { "Content-Type": "application/json" } });
        }
        if (body.sensitivity !== undefined && !VALID_SENSITIVITY.has(body.sensitivity as string)) {
          return new Response(JSON.stringify({ error: "INVALID_SENSITIVITY" }), { status: 400, headers: { "Content-Type": "application/json" } });
        }
        if (body.digestMode !== undefined && !VALID_DIGEST_MODE.has(body.digestMode as string)) {
          return new Response(JSON.stringify({ error: "INVALID_DIGEST_MODE" }), { status: 400, headers: { "Content-Type": "application/json" } });
        }
        if (body.countries !== undefined && !Array.isArray(body.countries)) {
          return new Response(JSON.stringify({ error: "COUNTRIES_MUST_BE_ARRAY" }), { status: 400, headers: { "Content-Type": "application/json" } });
        }
        if (body.tickers !== undefined && !Array.isArray(body.tickers)) {
          return new Response(JSON.stringify({ error: "TICKERS_MUST_BE_ARRAY" }), { status: 400, headers: { "Content-Type": "application/json" } });
        }
        if (body.chokepoints !== undefined && !Array.isArray(body.chokepoints)) {
          return new Response(JSON.stringify({ error: "CHOKEPOINTS_MUST_BE_ARRAY" }), { status: 400, headers: { "Content-Type": "application/json" } });
        }
        if (body.orbitalSites !== undefined && !Array.isArray(body.orbitalSites)) {
          return new Response(JSON.stringify({ error: "ORBITAL_SITES_MUST_BE_ARRAY" }), { status: 400, headers: { "Content-Type": "application/json" } });
        }
        if (body.reservoirAlert !== undefined && !isReservoirAlertBody(body.reservoirAlert)) {
          return new Response(JSON.stringify({ error: "RESERVOIR_ALERT_INVALID" }), { status: 400, headers: { "Content-Type": "application/json" } });
        }
        if (body.enabledIntent !== undefined && !isRuleEnabledIntent(body.enabledIntent)) {
          return new Response(JSON.stringify({ error: "ENABLED_INTENT_INVALID" }), { status: 400, headers: { "Content-Type": "application/json" } });
        }
        let saved: RuleSaveResult;
        try {
          saved = await ctx.runMutation((internal as any).alertRules.setNotificationConfigForUser, {
            userId,
            variant: body.variant,
            enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
            enabledIntent: body.enabledIntent,
            eventTypes: Array.isArray(body.eventTypes) ? (body.eventTypes as string[]) : undefined,
            sensitivity: body.sensitivity as "all" | "high" | "critical" | undefined,
            channels: Array.isArray(body.channels) ? (body.channels as Array<"telegram" | "slack" | "email" | "discord" | "teams" | "notion" | "webhook" | "web_push">) : undefined,
            aiDigestEnabled: typeof body.aiDigestEnabled === "boolean" ? body.aiDigestEnabled : undefined,
            digestMode: body.digestMode as "realtime" | "daily" | "twice_daily" | "weekly" | undefined,
            digestHour: typeof body.digestHour === "number" ? body.digestHour : undefined,
            digestTimezone: typeof body.digestTimezone === "string" ? body.digestTimezone : undefined,
            countries: Array.isArray(body.countries) ? (body.countries as string[]) : undefined,
            tickers: Array.isArray(body.tickers) ? (body.tickers as string[]) : undefined,
            chokepoints: Array.isArray(body.chokepoints) ? (body.chokepoints as string[]) : undefined,
            orbitalSites: Array.isArray(body.orbitalSites) ? (body.orbitalSites as string[]) : undefined,
            // Reservoir level alert; the mutation validates the shape and gates it to Pro.
            reservoirAlert: body.reservoirAlert as ReservoirAlertBody | undefined,
            seedCountriesFromFollowed: body.seedCountriesFromFollowed === true ? true : undefined,
          });
        } catch (err: unknown) {
          // Translate structured ConvexError codes into machine-readable HTTP
          // responses so the UI can route to inline helper text (400) or to
          // the upgrade flow (402). Do NOT swallow as a generic 500 — the
          // client needs the structured `error` field to render the right
          // surface. Use extractConvexErrorCode, which decodes the JSON-STRING
          // shape ctx.runMutation serializes err.data into across the function
          // boundary (see :67) — a manual `typeof data === "object"` check
          // misses every code on this path.
          const code = extractConvexErrorCode(err);
          // Preserve the ConvexError message where present — the client renders
          // it as inline helper text for INCOMPATIBLE_DELIVERY.
          const parsed = parseConvexErrorData(err);
          const message = (parsed && typeof parsed === "object")
            ? (parsed as { message?: string }).message ?? ""
            : "";
          const validation = alertRuleValidationResponse(err, [
            "INCOMPATIBLE_DELIVERY", "TICKERS_LIMIT_EXCEEDED", "COUNTRIES_LIMIT_EXCEEDED", "CHOKEPOINTS_INVALID",
          ]);
          if (validation) return validation;
          const capability = alertCapabilityDenialResponse(err);
          if (capability) return capability;
          if (code === "PRO_REQUIRED") {
            // 402 Payment Required — the canonical HTTP status for paywall-gated
            // content. Client reads `error: "PRO_REQUIRED"` to route to the
            // upgrade flow rather than show a generic failure toast.
            return new Response(JSON.stringify({ error: code, message }), { status: 402, headers: { "Content-Type": "application/json" } });
          }
          throw err;
        }
        return new Response(JSON.stringify({ ok: true, ...saved }), { status: 200, headers: { "Content-Type": "application/json" } });
      }

      return new Response(JSON.stringify({ error: "Unknown action" }), { status: 400, headers: { "Content-Type": "application/json" } });
    } catch (err: unknown) {
      const code = extractConvexErrorCode(err);
      if (code === "EMAIL_OWNERSHIP_REQUIRED" || code === "PRO_REQUIRED" || code === "NOTION_NOT_CONNECTED" || code === "NOTION_CONNECTION_CHANGED") {
        const status = code === "PRO_REQUIRED" ? 402
          : code === "NOTION_NOT_CONNECTED" ? 404
            : code === "NOTION_CONNECTION_CHANGED" ? 409
              : 400;
        return new Response(JSON.stringify({ error: code }), { status, headers: { "Content-Type": "application/json" } });
      }
      const capability = alertCapabilityDenialResponse(err);
      if (capability) return capability;
      console.error('[notification-channels] Operation failed', err);
      return new Response(JSON.stringify({ error: 'Operation failed' }), { status: 500, headers: { "Content-Type": "application/json" } });
    }
  }),
});

// Service-to-service: Railway digest cron fetches due rules (no user JWT required).
http.route({
  path: "/relay/digest-rules",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const unauthorized = await authorizeTenantRelay(request, ["delivery"]);
    if (unauthorized) return unauthorized;
    const rules = await collectPages((cursor) =>
      ctx.runQuery((internal as any).alertRules.getDigestRules, { cursor }));
    return new Response(JSON.stringify(rules), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }),
});

// Service-to-service: the digest cron reads the brief localization switch once
// per run. BRIEF_L10N_ENABLED / BRIEF_L10N_LANGS on this deployment are the only
// switch; users.getBriefLanguage serves the same list to the Settings page.
http.route({
  path: "/relay/brief-l10n-config",
  method: "GET",
  handler: httpAction(async (_ctx, request) => {
    const unauthorized = await authorizeTenantRelay(request, ["delivery"]);
    if (unauthorized) return unauthorized;
    const langs = briefL10nDeliverableLanguages(process.env);
    return new Response(JSON.stringify({ enabled: langs.length > 0, langs }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }),
});

// Service-to-service: the digest cron fetches paid users who need a default
// in-app brief (no digest rule of their own). Returns user ids only.
http.route({
  path: "/relay/brief-only-users",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const unauthorized = await authorizeTenantRelay(request, ["delivery"]);
    if (unauthorized) return unauthorized;
    // One clock read for the whole scan: every page must run the same query.
    const now = Date.now();
    const [paidUserIds, flags] = await Promise.all([
      collectPages<string>((cursor) => ctx.runQuery((internal as any).alertRules.listPaidUserIds, { cursor, now })),
      collectPages<BriefRuleFlags>((cursor) => ctx.runQuery((internal as any).alertRules.listBriefRuleFlags, { cursor })),
    ]);
    const userIds = briefOnlyUserIds(paidUserIds, flags);
    return new Response(JSON.stringify(userIds), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }),
});

// Service-to-service: the notification relay fetches ALL enabled rules (it
// fans out alerts + drains quiet-hours batches). Wraps the INTERNAL
// `alertRules.getByEnabled` (GHSA-r649-4cqj-w93h) behind the shared secret so
// the cross-tenant scan is never reachable anonymously. `?enabled=false`
// selects the disabled set; defaults to enabled=true (all the relay ever asks).
http.route({
  path: "/relay/ai-routing-policy",
  method: "POST",
  handler: httpAction(relayAiRoutingPolicyHttpHandler),
});

http.route({
  path: "/relay/enabled-rules",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const unauthorized = await authorizeTenantRelay(request, ["delivery"]);
    if (unauthorized) return unauthorized;
    const enabled = new URL(request.url).searchParams.get("enabled") !== "false";
    const [rules, beatRows] = await Promise.all([
      collectPages((cursor) =>
        ctx.runQuery((internal as any).alertRules.getByEnabled, { enabled, cursor })),
      collectPages((cursor) =>
        ctx.runQuery((internal as any).followedBeats.listAllFollowedBeats, { cursor })),
    ]);
    const beatsByUser = new Map<string, string[]>();
    for (const row of beatRows as Array<{ userId: string; beats: string[] }>) {
      if (!row.userId || !Array.isArray(row.beats) || row.beats.length === 0) continue;
      const existing = beatsByUser.get(row.userId);
      if (existing) {
        for (const b of row.beats) {
          if (!existing.includes(b)) existing.push(b);
        }
      } else {
        beatsByUser.set(row.userId, [...row.beats]);
      }
    }
    const enriched = (rules as Array<Record<string, unknown>>).map((rule) => {
      const uid = typeof rule.userId === "string" ? rule.userId : "";
      const userBeats = uid ? beatsByUser.get(uid) : undefined;
      return userBeats && userBeats.length > 0
        ? { ...rule, followedBeats: userBeats }
        : rule;
    });
    return new Response(JSON.stringify(enriched), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }),
});

http.route({
  path: "/relay/user-preferences",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const unauthorized = await authorizeTenantRelay(request, ["delivery"]);
    if (unauthorized) return unauthorized;
    const body = await parseJsonObjectBody<{ userId?: string; variant?: string; includeBriefLanguage?: boolean }>(request);
    if (!body) {
      return new Response(JSON.stringify({ error: "INVALID_JSON" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (!body.userId || typeof body.variant !== "string") {
      return new Response(JSON.stringify({ error: "userId and variant required" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (!isPreferenceVariant(body.variant)) {
      return new Response(JSON.stringify({ error: "INVALID_VARIANT" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    const prefs = await ctx.runQuery(
      (internal as any).userPreferences.getPreferencesByUserId,
      { userId: body.userId, variant: body.variant },
    );
    // Opt-in wrapped shape for the digest cron (brief l10n #10877). Without
    // the flag the response stays the raw prefs blob older callers expect.
    const payload = body.includeBriefLanguage === true
      ? {
        data: prefs?.data ?? null,
        briefLanguage: await ctx.runQuery(
          (internal as any).users.getBriefLanguageForUser,
          { userId: body.userId },
        ),
      }
      : prefs?.data ?? null;
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }),
});

// Followed-countries relay (plan U14). Mirrors `/relay/user-preferences`:
// shared-secret auth in the Authorization header, POST {userId} body, returns
// `{ countries: string[] }`. Used by server-side cron consumers (PR C brief
// composer) that need a typed `string[]` watchlist for a given user without
// going through the Clerk-authenticated `listFollowed` query.
http.route({
  path: "/relay/followed-countries",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const unauthorized = await authorizeTenantRelay(request, ["gateway", "delivery"]);
    if (unauthorized) return unauthorized;
    const body = await parseJsonObjectBody<{ userId?: unknown }>(request);
    if (!body) {
      return new Response(JSON.stringify({ error: "INVALID_JSON" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    // P2 #19 — Mirror /relay/user-preferences validation rigor: userId
    // must be a non-empty string with bounded length (Clerk subjects are
    // short, ~30 chars; cap at 256 defensively).
    if (
      typeof body.userId !== "string" ||
      body.userId.length === 0 ||
      body.userId.length > 256
    ) {
      return new Response(JSON.stringify({ error: "userId required" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    const countries = await ctx.runQuery(
      internal.followedCountries.internalListFollowedForUser,
      { userId: body.userId },
    );
    return new Response(JSON.stringify({ countries }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }),
});

http.route({
  path: "/relay/followed-beats",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const unauthorized = await authorizeTenantRelay(request, ["gateway", "delivery"]);
    if (unauthorized) return unauthorized;
    const body = await parseJsonObjectBody<{ userId?: unknown }>(request);
    if (!body) {
      return new Response(JSON.stringify({ error: "INVALID_JSON" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (
      typeof body.userId !== "string" ||
      body.userId.length === 0 ||
      body.userId.length > 256
    ) {
      return new Response(JSON.stringify({ error: "userId required" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    const beats = await ctx.runQuery(
      internal.followedBeats.getFollowedBeatsForUser,
      { userId: body.userId },
    );
    return new Response(JSON.stringify({ beats }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }),
});

http.route({
  path: "/relay/entitlement",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const unauthorized = await authorizeTenantRelay(request, ["delivery"]);
    if (unauthorized) return unauthorized;
    const body = await parseJsonObjectBody<{ userId?: string }>(request);
    if (!body) {
      return new Response(JSON.stringify({ error: "INVALID_JSON" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (!body.userId) {
      return new Response(JSON.stringify({ error: "userId required" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    const [ent, trial] = await Promise.all([
      ctx.runQuery(
        internal.entitlements.getEntitlementsByUserId,
        { userId: body.userId },
      ),
      ctx.runQuery(
        internal.digestTrials.getDigestTrialByUserId,
        { userId: body.userId },
      ),
    ]);
    const tier = ent?.features?.tier ?? 0;
    const webhookSubscriptionsMax =
      ent?.features?.planLimits?.webhookSubscriptionsMax ?? 0;
    const webhookDeliveriesPerDay =
      ent?.features?.planLimits?.webhookDeliveriesPerDay !== undefined
        ? ent.features.planLimits.webhookDeliveriesPerDay
        : 0;
    return new Response(
      JSON.stringify({
        tier,
        planKey: ent?.planKey ?? "free",
        webhookSubscriptionsMax,
        webhookDeliveriesPerDay,
        digestTrialStartedAt: trial?.startedAt ?? null,
        digestTrialEndsAt: trial?.endsAt ?? null,
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  }),
});

// ---------------------------------------------------------------------------
// Referral code registration (Phase 9 / Todo #223)
// ---------------------------------------------------------------------------

// Edge-route companion for /api/referral/me. Binds a Clerk-derived
// 8-char share code to the signed-in user's Clerk userId so future
// /pro?ref=<code> signups can credit the sharer via the
// userReferralCredits path in registerInterest:register. Auth is
// server-to-server via CONVEX_TENANT_RELAY_SECRET — the edge route already
// validated the caller's Clerk bearer before hitting this.
http.route({
  path: "/relay/register-referral-code",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const unauthorized = await authorizeTenantRelay(request, ["gateway"]);
    if (unauthorized) return unauthorized;
    const body = await parseJsonObjectBody<{ userId?: string; code?: string }>(request);
    if (!body) {
      return new Response(JSON.stringify({ error: "INVALID_JSON" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    const userId = typeof body.userId === "string" ? body.userId.trim() : "";
    const code = typeof body.code === "string" ? body.code.trim() : "";
    if (!userId || !code || code.length < 4 || code.length > 32) {
      return new Response(JSON.stringify({ error: "userId + code required" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    const result = await ctx.runMutation(
      (internal as any).registerInterest.registerUserReferralCode,
      { userId, code },
    );
    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }),
});

// ---------------------------------------------------------------------------
// User API key validation (service-to-service only)
// ---------------------------------------------------------------------------

// Schedule-site half of the lastUsedAt debounce (the mutation-side half lives
// in touchKeyLastUsed / touchProMcpTokenLastUsed). Scheduling a touch on
// EVERY validation meant that at each debounce boundary all concurrently
// scheduled touches read the same stale lastUsedAt and patched the same hot
// document — 1,036 OCC write conflicts on userApiKeys in 14 days at up to
// retry depth 3 (Convex Insights, 2026-08). A fresh lastUsedAt makes the
// touch a guaranteed no-op, so don't enqueue it at all; only genuinely stale
// (or never-touched) rows schedule, which also drops one scheduled job per
// validation off the scheduler.
function touchIsDue(lastUsedAt: unknown): boolean {
  return typeof lastUsedAt !== "number" || lastUsedAt <= Date.now() - TOUCH_DEBOUNCE_MS;
}

// The gate cannot stop a burst: every parallel validation that lands before
// the first touch commits still sees a stale lastUsedAt, and touches scheduled
// for the same instant conflict N-1 times (560 OCC conflicts in 72h across
// userApiKeys + mcpProTokens, Convex Insights 2026-10). A random delay makes
// the rest start after the first commits, read it, and no-op, except a touch
// that lands within its ~20ms run: about (N-1) x 20ms / 30s per burst. On a
// local backend, herds of 5 went from 4 conflicts each to 0.
const TOUCH_SPREAD_MS = 30_000;

function touchDelayMs(): number {
  return Math.floor(Math.random() * TOUCH_SPREAD_MS);
}

// Service-to-service: validate a user API key by its SHA-256 hash.
// Called by the Vercel edge gateway to look up user-owned keys.
http.route({
  path: "/api/internal-validate-api-key",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const providedSecret = request.headers.get("x-convex-shared-secret") ?? "";
    const expectedSecret = process.env.CONVEX_SERVER_SHARED_SECRET ?? "";
    if (!expectedSecret || !(await timingSafeEqualStrings(providedSecret, expectedSecret))) {
      return new Response(JSON.stringify({ error: "UNAUTHORIZED" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }

    const body = await parseJsonObjectBody<{ keyHash?: unknown }>(request);
    if (!body) {
      return new Response(JSON.stringify({ error: "INVALID_JSON" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (typeof body.keyHash !== "string" || body.keyHash.length === 0) {
      return new Response(JSON.stringify({ error: "MISSING_KEY_HASH" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    const result = await ctx.runQuery(
      (internal as any).apiKeys.validateKeyByHash,
      { keyHash: body.keyHash },
    );

    if (result && touchIsDue(result.lastUsedAt)) {
      try {
        await ctx.scheduler.runAfter(touchDelayMs(), (internal as any).apiKeys.touchKeyLastUsed, { keyId: result.id });
      } catch (err) {
        // sentry-coverage-ok: re-throwing here would 500 the gateway, which coerces to null
        // and stamps a 60s negative-cache sentinel for a valid key. lastUsedAt is best-effort telemetry.
        console.warn("[validate-api-key] touchKeyLastUsed schedule failed:", err instanceof Error ? err.message : String(err));
      }
    }

    // Strip the gate's input from the response: the gateway caches this blob
    // in Redis for 60s and its shape is load-bearing (isUserKeyResult in
    // api/_user-api-key.js) — lastUsedAt exists for the gate above only.
    const publicResult = result
      ? (({ lastUsedAt: _lastUsedAt, ...rest }) => rest)(result)
      : null;

    return new Response(JSON.stringify(publicResult), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }),
});

// Service-to-service: look up the owner of a key by hash (regardless of revoked status).
// Used by the cache-invalidation endpoint to verify tenancy boundaries.
http.route({
  path: "/api/internal-get-key-owner",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const providedSecret = request.headers.get("x-convex-shared-secret") ?? "";
    const expectedSecret = process.env.CONVEX_SERVER_SHARED_SECRET ?? "";
    if (!expectedSecret || !(await timingSafeEqualStrings(providedSecret, expectedSecret))) {
      return new Response(JSON.stringify({ error: "UNAUTHORIZED" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }

    const body = await parseJsonObjectBody<{ keyHash?: unknown }>(request);
    if (!body) {
      return new Response(JSON.stringify({ error: "INVALID_JSON" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (typeof body.keyHash !== "string" || !/^[a-f0-9]{64}$/.test(body.keyHash)) {
      return new Response(JSON.stringify({ error: "INVALID_KEY_HASH" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    const result = await ctx.runQuery(
      (internal as any).apiKeys.getKeyOwner,
      { keyHash: body.keyHash },
    );

    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }),
});

// Service-to-service: validate a partner-embed key by its SHA-256 hash.
// Separate from /api/internal-validate-api-key on purpose — the two credential
// surfaces must never resolve through one another's table.
http.route({
  path: "/api/internal-validate-embed-key",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const providedSecret = request.headers.get("x-convex-shared-secret") ?? "";
    const expectedSecret = process.env.CONVEX_SERVER_SHARED_SECRET ?? "";
    if (!expectedSecret || !(await timingSafeEqualStrings(providedSecret, expectedSecret))) {
      return new Response(JSON.stringify({ error: "UNAUTHORIZED" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }

    const body = await parseJsonObjectBody<{ keyHash?: unknown }>(request);
    if (!body) {
      return new Response(JSON.stringify({ error: "INVALID_JSON" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (typeof body.keyHash !== "string" || !/^[a-f0-9]{64}$/.test(body.keyHash)) {
      return new Response(JSON.stringify({ error: "INVALID_KEY_HASH" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    const result = await ctx.runQuery(
      (internal as any).embedKeys.validateKeyByHash,
      { keyHash: body.keyHash },
    );

    if (result && touchIsDue(result.lastUsedAt)) {
      try {
        await ctx.scheduler.runAfter(touchDelayMs(), (internal as any).embedKeys.touchKeyLastUsed, { keyId: result.id });
      } catch (err) {
        // sentry-coverage-ok: re-throwing here would 500 the edge validator, which
        // coerces to null and stamps a negative-cache sentinel for a valid key.
        // lastUsedAt is best-effort telemetry.
        console.warn("[validate-embed-key] touchKeyLastUsed schedule failed:", err instanceof Error ? err.message : String(err));
      }
    }

    // Strip the gate's input from the response for the same reason the API-key
    // route does: the edge caches this blob and its shape is load-bearing.
    const publicResult = result
      ? (({ lastUsedAt: _lastUsedAt, ...rest }) => rest)(result)
      : null;

    return new Response(JSON.stringify(publicResult), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }),
});

// ---------------------------------------------------------------------------
// Pro MCP token routes (service-to-service, x-convex-shared-secret auth).
// Called by the Vercel edge (api/oauth/authorize-pro, api/mcp.ts, settings).
// See plan U1 / docs/plans/2026-05-10-001-feat-pro-mcp-clerk-auth-quota-plan.md
// ---------------------------------------------------------------------------

http.route({
  path: "/api/internal-issue-pro-mcp-token",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const providedSecret = request.headers.get("x-convex-shared-secret") ?? "";
    const expectedSecret = process.env.CONVEX_SERVER_SHARED_SECRET ?? "";
    if (!expectedSecret || !(await timingSafeEqualStrings(providedSecret, expectedSecret))) {
      return new Response(JSON.stringify({ error: "UNAUTHORIZED" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }

    const body = await parseJsonObjectBody<{
      userId?: unknown;
      clientId?: unknown;
      name?: unknown;
      redirectHost?: unknown;
      isChatGpt?: unknown;
    }>(request);
    if (!body) {
      return new Response(JSON.stringify({ error: "INVALID_JSON" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (typeof body.userId !== "string" || body.userId.length === 0) {
      return new Response(JSON.stringify({ error: "MISSING_USER_ID" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    try {
      const result = await ctx.runMutation(
        (internal as any).mcpProTokens.issueProMcpToken,
        {
          userId: body.userId,
          clientId: typeof body.clientId === "string" ? body.clientId : undefined,
          name: typeof body.name === "string" ? body.name : undefined,
          redirectHost: typeof body.redirectHost === "string" ? body.redirectHost : undefined,
          isChatGpt: typeof body.isChatGpt === "boolean" ? body.isChatGpt : undefined,
        },
      );
      return new Response(JSON.stringify(result), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    } catch (err: unknown) {
      const code = extractConvexErrorCode(err);
      if (code === "PRO_REQUIRED") {
        return new Response(JSON.stringify({ error: "PRO_REQUIRED" }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (code === "INVALID_USER_ID") {
        return new Response(JSON.stringify({ error: "INVALID_USER_ID" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw err;
    }
  }),
});

http.route({
  path: "/api/internal-validate-pro-mcp-token",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const providedSecret = request.headers.get("x-convex-shared-secret") ?? "";
    const expectedSecret = process.env.CONVEX_SERVER_SHARED_SECRET ?? "";
    if (!expectedSecret || !(await timingSafeEqualStrings(providedSecret, expectedSecret))) {
      return new Response(JSON.stringify({ error: "UNAUTHORIZED" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }

    const body = await parseJsonObjectBody<{ tokenId?: unknown; recordUsage?: unknown; includeHostPolicy?: unknown }>(request);
    if (!body) {
      return new Response(JSON.stringify({ error: "INVALID_JSON" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (typeof body.tokenId !== "string" || body.tokenId.length === 0) {
      return new Response(JSON.stringify({ error: "MISSING_TOKEN_ID" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    try {
      const result = await ctx.runQuery(
        (internal as any).mcpProTokens.validateProMcpToken,
        { tokenId: body.tokenId },
      );

      if (result && body.recordUsage !== false && touchIsDue(result.lastUsedAt)) {
        try {
          await ctx.scheduler.runAfter(
            touchDelayMs(),
            (internal as any).mcpProTokens.touchProMcpTokenLastUsed,
            { tokenId: body.tokenId },
          );
        } catch (err) {
          // sentry-coverage-ok: best-effort lastUsedAt bump; mirrors the
          // touchKeyLastUsed pattern in /api/internal-validate-api-key.
          console.warn(
            "[validate-pro-mcp-token] touch schedule failed:",
            err instanceof Error ? err.message : String(err),
          );
        }
      }

      // lastUsedAt stays local to the touch gate. Only MCP needs the host restriction.
      const publicResult = result ? {
        userId: result.userId,
        ...(body.includeHostPolicy === true ? { claude: result.claude } : {}),
      } : null;

      return new Response(JSON.stringify(publicResult), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    } catch (err: unknown) {
      // Convex `v.id("mcpProTokens")` validator rejects malformed ids with
      // a runtime error — surface as null (caller treats as "no such token")
      // instead of 500-ing the gateway.
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("ArgumentValidationError") || msg.includes("not a valid id")) {
        return new Response(JSON.stringify(null), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw err;
    }
  }),
});

http.route({
  path: "/api/internal-revoke-pro-mcp-token",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const providedSecret = request.headers.get("x-convex-shared-secret") ?? "";
    const expectedSecret = process.env.CONVEX_SERVER_SHARED_SECRET ?? "";
    if (!expectedSecret || !(await timingSafeEqualStrings(providedSecret, expectedSecret))) {
      return new Response(JSON.stringify({ error: "UNAUTHORIZED" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }

    const body = await parseJsonObjectBody<{ userId?: unknown; tokenId?: unknown }>(request);
    if (!body) {
      return new Response(JSON.stringify({ error: "INVALID_JSON" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (typeof body.userId !== "string" || body.userId.length === 0) {
      return new Response(JSON.stringify({ error: "MISSING_USER_ID" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (typeof body.tokenId !== "string" || body.tokenId.length === 0) {
      return new Response(JSON.stringify({ error: "MISSING_TOKEN_ID" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    // Service-to-service revoke. The shared secret + supplied userId is the
    // tenancy gate (the user-facing /api/v1/mcp-pro-tokens revoke endpoint
    // re-validates ownership through requireUserId in the public mutation).
    // This route bypasses requireUserId because the edge caller is trusted
    // (e.g. authorize-pro rolling back an aborted issue).
    try {
      const result = await ctx.runMutation(
        (internal as any).mcpProTokens.internalRevokeProMcpToken,
        { userId: body.userId, tokenId: body.tokenId },
      );
      return new Response(JSON.stringify(result), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    } catch (err: unknown) {
      const code = extractConvexErrorCode(err);
      if (code === "NOT_FOUND") {
        return new Response(JSON.stringify({ error: "NOT_FOUND" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (code === "ALREADY_REVOKED") {
        return new Response(JSON.stringify({ error: "ALREADY_REVOKED" }), {
          status: 409,
          headers: { "Content-Type": "application/json" },
        });
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("ArgumentValidationError") || msg.includes("not a valid id")) {
        return new Response(JSON.stringify({ error: "NOT_FOUND" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw err;
    }
  }),
});

http.route({
  path: "/dodopayments-webhook",
  method: "POST",
  handler: webhookHandler,
});

// Service-to-service: Vercel edge gateway creates Dodo checkout sessions.
// Authenticated via CONVEX_TENANT_RELAY_SECRET; edge endpoint validates Clerk JWT
// and forwards the verified userId.
http.route({
  path: "/relay/create-checkout",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const unauthorized = await authorizeTenantRelay(request, ["gateway"]);
    if (unauthorized) return unauthorized;

    const body = await parseJsonObjectBody<{
      userId?: string;
      email?: string;
      name?: string;
      productId?: string;
      returnUrl?: string;
      discountCode?: string;
      referralCode?: string;
      attributionSource?: string;
      checkoutChannel?: unknown;
      mcpClientSource?: unknown;
      acquisition?: unknown;
      welcomeExperiment?: unknown;
      authExperiment?: unknown;
      bypassPendingGuard?: boolean;
    }>(request);
    if (!body) {
      return new Response(JSON.stringify({ error: "INVALID_JSON" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (!body.userId || !body.productId) {
      return new Response(
        JSON.stringify({ error: "MISSING_FIELDS", required: ["userId", "productId"] }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }

    try {
      const result = await ctx.runAction(
        internal.payments.checkout.internalCreateCheckout,
        {
          userId: body.userId,
          email: body.email,
          name: body.name,
          productId: body.productId,
          returnUrl: body.returnUrl,
          discountCode: body.discountCode,
          referralCode: body.referralCode,
          attributionSource: body.attributionSource,
          ...(body.checkoutChannel === "mcp" ? { checkoutChannel: "mcp" as const } : {}),
          mcpClientSource: normalizeAgentClientSource(body.mcpClientSource),
          acquisition: normalizeAcquisitionSource(body.acquisition) ?? undefined,
          welcomeExperiment: parseWelcomeExperiment(body.welcomeExperiment),
          authExperiment: parseCheckoutAuthExperiment(body.authExperiment),
          bypassPendingGuard: body.bypassPendingGuard,
        },
      );
      if (isCheckoutTimedOutOutcome(result)) {
        // Keep provider failures at 500; 502 triggers another browser retry.
        return Response.json({ error: result.code }, { status: 500 });
      }
      if (isCheckoutRateLimitedOutcome(result)) {
        return new Response(
          JSON.stringify({
            error: CHECKOUT_RATE_LIMITED,
            message: "Checkout is temporarily rate limited. Retry shortly.",
          }),
          {
            status: 429,
            headers: {
              "Content-Type": "application/json",
              "Retry-After": String(result.retryAfterSeconds),
            },
          },
        );
      }
      if (
        result &&
        typeof result === "object" &&
        "blocked" in result &&
        result.blocked === true
      ) {
        // Blocked responses share { code, message } and return HTTP 409; callers
        // discriminate on `error` (code) and forward whichever context fields
        // (`subscription`, `entitlementPlanKey`, `hasBillingPortal`, `pendingPayment`)
        // are present.
        const blockedBody: Record<string, unknown> = {
          error: result.code,
          message: result.message,
        };
        if ("subscription" in result) blockedBody.subscription = result.subscription;
        if ("entitlementPlanKey" in result) blockedBody.entitlementPlanKey = result.entitlementPlanKey;
        if ("hasBillingPortal" in result) blockedBody.hasBillingPortal = result.hasBillingPortal;
        if ("pendingPayment" in result) blockedBody.pendingPayment = result.pendingPayment;
        return new Response(JSON.stringify(blockedBody), {
          status: 409,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify(result), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    } catch (err) {
      const errorCode = extractConvexErrorCode(err);
      if (errorCode === "INVALID_CHECKOUT_PRODUCT") {
        return Response.json({ error: "INVALID_CHECKOUT_PRODUCT" }, { status: 400 });
      }
      if (errorCode === "ACCOUNT_DELETION_IN_PROGRESS") {
        return Response.json(
          {
            error: "ACCOUNT_DELETION_IN_PROGRESS",
            message: "This account is scheduled for deletion and cannot start a new checkout.",
          },
          { status: 409 },
        );
      }
      console.error("[create-checkout] Operation failed", err);
      return new Response(JSON.stringify({ error: "Operation failed" }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }
  }),
});

http.route({
  path: "/relay/mcp-grant-status",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const unauthorized = await authorizeTenantRelay(request, ["gateway"]);
    if (unauthorized) return unauthorized;

    const body = await parseJsonObjectBody<{ userId?: unknown }>(request);
    if (!body) {
      return Response.json({ error: "INVALID_JSON" }, { status: 400 });
    }

    if (typeof body.userId !== "string" || body.userId.length === 0) {
      return Response.json(
        { error: "MISSING_FIELDS", required: ["userId"] },
        { status: 400 },
      );
    }

    const result = await ctx.runQuery(
      internal.mcpProTokens.hasNonChatGptMcpGrant,
      { userId: body.userId },
    );
    return Response.json(result, { status: 200 });
  }),
});

http.route({
  path: "/relay/customer-portal",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const unauthorized = await authorizeTenantRelay(request, ["gateway"]);
    if (unauthorized) return unauthorized;

    const body = await parseJsonObjectBody<{ userId?: string; portalToken?: string }>(request);
    if (!body) {
      return new Response(JSON.stringify({ error: "INVALID_JSON" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    let userId = typeof body.userId === "string" ? body.userId : "";
    if (typeof body.portalToken === "string" && body.portalToken.length > 0) {
      // A token never falls back to body.userId. It mints only while the
      // signed user still has an open hold, so recovery or cancellation
      // revokes every outstanding email link.
      const rejectToken = (reason: "invalid_or_expired" | "no_open_hold") => {
        console.log(JSON.stringify({ event: "dunning_portal_token_rejected", reason }));
        return new Response(JSON.stringify({ error: "INVALID_PORTAL_TOKEN" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        });
      };
      const tokenUserId = await verifyDunningPortalToken(body.portalToken, Date.now());
      if (!tokenUserId) return rejectToken("invalid_or_expired");
      const hasOpenHold = await ctx.runQuery(
        internal.payments.subscriptionEmails.hasOpenDunningHold,
        { userId: tokenUserId },
      );
      if (!hasOpenHold) return rejectToken("no_open_hold");
      userId = tokenUserId;
    }

    if (!userId) {
      return new Response(
        JSON.stringify({ error: "MISSING_FIELDS", required: ["userId"] }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }

    try {
      const result = await ctx.runAction(
        internal.payments.billing.internalGetCustomerPortalUrl,
        { userId },
      );
      return new Response(JSON.stringify(result), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    } catch (err) {
      if (extractConvexErrorCode(err) === "NO_CUSTOMER") {
        return Response.json({ error: "NO_CUSTOMER" }, { status: 404 });
      }
      console.error("[customer-portal] Operation failed", err);
      return new Response(JSON.stringify({ error: "Operation failed" }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }
  }),
});

// In-place plan changes for /pro (the dashboard calls the public actions
// directly). The edge handlers have already verified the Clerk JWT. Each plan
// change has its own route, so an edge deployment never reaches a Convex
// deployment that predates the change it relays: that route answers 404.
// The refusals the user can act on answer 409; the list lives in shared/ so
// the Sentry inbound filters drop exactly these kinds.
const PRO_BUSINESS_UPGRADE_REFUSALS: ReadonlySet<string> = new Set(PLAN_CHANGE_REFUSAL_KINDS);

/** Runs one plan change and maps its typed refusals for the edge route. */
function isNotSwitchableResult(result: unknown): result is { kind: "not_switchable"; reason: string } {
  return typeof result === "object" && result !== null
    && (result as { kind?: unknown }).kind === "not_switchable"
    && typeof (result as { reason?: unknown }).reason === "string";
}

function isInProgressResult(result: unknown): result is { kind: "in_progress" } {
  return typeof result === "object" && result !== null
    && (result as { kind?: unknown }).kind === "in_progress";
}

async function planChangeRelayResponse(label: string, run: () => Promise<unknown>): Promise<Response> {
  try {
    const result = await run();
    // /pro and MCP read "no Pro to switch" as the 409 refusal it was before
    // the action returned it as a value.
    if (isNotSwitchableResult(result)) {
      return Response.json({ error: result.reason }, { status: 409 });
    }
    if (isInProgressResult(result)) {
      return Response.json({ error: "UPGRADE_IN_PROGRESS" }, { status: 409 });
    }
    return Response.json(result, { status: 200 });
  } catch (err) {
    const code = extractConvexErrorCode(err);
    if (code && PRO_BUSINESS_UPGRADE_REFUSALS.has(code)) {
      return Response.json({ error: code }, { status: 409 });
    }
    if (code === "DODO_PLAN_CHANGE_ERROR") {
      return Response.json({ error: code }, { status: 502 });
    }
    console.error(`[${label}] Operation failed`, err);
    return Response.json({ error: "Operation failed" }, { status: 500 });
  }
}

http.route({
  path: "/relay/pro-business-upgrade",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const unauthorized = await authorizeTenantRelay(request, ["gateway"]);
    if (unauthorized) return unauthorized;

    const body = await parseJsonObjectBody<{ userId?: unknown; confirm?: unknown; kind?: unknown }>(request);
    if (!body) {
      return Response.json({ error: "INVALID_JSON" }, { status: 400 });
    }
    if (typeof body.userId !== "string" || body.userId.length === 0 || typeof body.confirm !== "boolean") {
      return Response.json({ error: "MISSING_FIELDS", required: ["userId", "confirm"] }, { status: 400 });
    }
    // Pro → Pro Business only. A Pro Yearly request belongs on
    // /relay/pro-annual-switch; it is refused here, never run as this upgrade.
    if (body.kind !== undefined && body.kind !== "pro_business") {
      return Response.json({ error: "INVALID_KIND" }, { status: 400 });
    }
    const userId = body.userId;
    const confirm = body.confirm;
    return planChangeRelayResponse("pro-business-upgrade", () => ctx.runAction(
      internal.payments.billing.internalUpgradeToProBusiness,
      { userId, confirm },
    ));
  }),
});

http.route({
  path: "/relay/pro-annual-switch",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const unauthorized = await authorizeTenantRelay(request, ["gateway"]);
    if (unauthorized) return unauthorized;

    const body = await parseJsonObjectBody<{
      userId?: unknown;
      confirm?: unknown;
      discounted?: unknown;
      acceptedChargeAmount?: unknown;
      acceptedChargeCurrency?: unknown;
      listPrice?: unknown;
      kind?: unknown;
    }>(request);
    if (!body) {
      return Response.json({ error: "INVALID_JSON" }, { status: 400 });
    }
    if (typeof body.userId !== "string" || body.userId.length === 0 || typeof body.confirm !== "boolean") {
      return Response.json({ error: "MISSING_FIELDS", required: ["userId", "confirm"] }, { status: 400 });
    }
    // Pro Monthly → Pro Yearly only. Another plan change has its own route; a
    // request naming one is refused here, never run as this switch.
    if (body.kind !== undefined && body.kind !== "pro_annual") {
      return Response.json({ error: "INVALID_KIND" }, { status: 400 });
    }
    if (body.discounted !== undefined && typeof body.discounted !== "boolean") {
      return Response.json({ error: "INVALID_DISCOUNTED" }, { status: 400 });
    }
    // A confirm names the quote it accepts (see runPlanChange).
    if (body.confirm && body.discounted === undefined) {
      return Response.json({ error: "MISSING_FIELDS", required: ["discounted"] }, { status: 400 });
    }
    // Optional pair: the quote's immediate charge the user accepted, in minor units.
    const namesCharge = body.acceptedChargeAmount !== undefined || body.acceptedChargeCurrency !== undefined;
    if (
      namesCharge &&
      (typeof body.acceptedChargeAmount !== "number" ||
        !Number.isSafeInteger(body.acceptedChargeAmount) ||
        body.acceptedChargeAmount < 0 ||
        typeof body.acceptedChargeCurrency !== "string" ||
        !/^[A-Z]{3}$/.test(body.acceptedChargeCurrency))
    ) {
      return Response.json({ error: "INVALID_ACCEPTED_CHARGE" }, { status: 400 });
    }
    if (body.listPrice !== undefined && typeof body.listPrice !== "boolean") {
      return Response.json({ error: "INVALID_LIST_PRICE" }, { status: 400 });
    }

    const args = {
      userId: body.userId,
      confirm: body.confirm,
      ...(typeof body.discounted === "boolean" ? { discounted: body.discounted } : {}),
      ...(namesCharge
        ? {
          acceptedChargeAmount: body.acceptedChargeAmount as number,
          acceptedChargeCurrency: body.acceptedChargeCurrency as string,
        }
        : {}),
      ...(typeof body.listPrice === "boolean" ? { listPrice: body.listPrice } : {}),
    };
    return planChangeRelayResponse("pro-annual-switch", () => ctx.runAction(
      internal.payments.billing.internalSwitchToProAnnual,
      args,
    ));
  }),
});

http.route({
  path: "/relay/api-starter-switch",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const unauthorized = await authorizeTenantRelay(request, ["gateway"]);
    if (unauthorized) return unauthorized;

    const body = await parseJsonObjectBody<{
      userId?: unknown;
      confirm?: unknown;
      acceptedChargeAmount?: unknown;
      acceptedChargeCurrency?: unknown;
      kind?: unknown;
    }>(request);
    if (!body) {
      return Response.json({ error: "INVALID_JSON" }, { status: 400 });
    }
    if (typeof body.userId !== "string" || body.userId.length === 0 || typeof body.confirm !== "boolean") {
      return Response.json({ error: "MISSING_FIELDS", required: ["userId", "confirm"] }, { status: 400 });
    }
    if (body.kind !== undefined && body.kind !== "api_starter") {
      return Response.json({ error: "INVALID_KIND" }, { status: 400 });
    }
    // A confirm names the charge it accepted, in minor units (see runPlanChange).
    const namesCharge = body.acceptedChargeAmount !== undefined || body.acceptedChargeCurrency !== undefined;
    if (body.confirm && !namesCharge) {
      return Response.json({ error: "MISSING_FIELDS", required: ["acceptedChargeAmount", "acceptedChargeCurrency"] }, { status: 400 });
    }
    if (
      namesCharge &&
      (typeof body.acceptedChargeAmount !== "number" ||
        !Number.isSafeInteger(body.acceptedChargeAmount) ||
        body.acceptedChargeAmount < 0 ||
        typeof body.acceptedChargeCurrency !== "string" ||
        !/^[A-Z]{3}$/.test(body.acceptedChargeCurrency))
    ) {
      return Response.json({ error: "INVALID_ACCEPTED_CHARGE" }, { status: 400 });
    }

    const args = {
      userId: body.userId,
      confirm: body.confirm,
      ...(namesCharge
        ? {
          acceptedChargeAmount: body.acceptedChargeAmount as number,
          acceptedChargeCurrency: body.acceptedChargeCurrency as string,
        }
        : {}),
    };
    return planChangeRelayResponse("api-starter-switch", () => ctx.runAction(
      internal.payments.billing.internalSwitchToApiStarter,
      args,
    ));
  }),
});

// Resend webhook: captures bounce/complaint events and suppresses emails.
// Signature verification + internal mutation, same pattern as Dodo webhook.
http.route({
  path: "/resend-webhook",
  method: "POST",
  handler: resendWebhookHandler,
});

http.route({
  path: "/clerk-webhook",
  method: "POST",
  handler: clerkWebhookHandler,
});

// Bulk email suppression: service-to-service, authenticated via CONVEX_EMAIL_SUPPRESSION_SECRET.
// Used by the one-time import script (scripts/import-bounced-emails.mjs).
http.route({
  path: "/relay/bulk-suppress-emails",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const unauthorized = await authorizeTenantRelay(request, ["suppression"]);
    if (unauthorized) return unauthorized;

    const body = await parseJsonObjectBody<{
      emails: Array<{
        email: string;
        reason: "bounce" | "complaint" | "manual";
        source?: string;
      }>;
    }>(request);
    if (!body) {
      return new Response(JSON.stringify({ error: "INVALID_JSON" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (!Array.isArray(body.emails) || body.emails.length === 0) {
      return new Response(
        JSON.stringify({ error: "MISSING_FIELDS", required: ["emails"] }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }

    try {
      const result = await ctx.runMutation(
        internal.emailSuppressions.bulkSuppress,
        { emails: body.emails },
      );
      return new Response(JSON.stringify(result), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Bulk suppress failed";
      return new Response(JSON.stringify({ error: msg }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }
  }),
});

// ---------------------------------------------------------------------------
// Historical intelligence memory (#5694).
//
// Ingest is server-to-server from the Railway seeders (RELAY_SHARED_SECRET,
// separate from tenant relay credentials); the two read routes
// are called by the Vercel edge (CONVEX_SERVER_SHARED_SECRET, same header
// convention as the other /api/internal-* routes). Nothing here is reachable
// by a browser: the underlying Convex functions are all `internal*`.
//
// The validation below is the real trust boundary. `append` re-checks the
// batch size and vector shape, but a seeder should get a 400 naming the bad
// record, not an opaque mutation throw — and the length caps stop a runaway
// scraper from writing multi-megabyte titles into a table with no natural
// ceiling.
// ---------------------------------------------------------------------------

const INTEL_HISTORY_MAX_TITLE_LEN = 500;
const INTEL_HISTORY_MAX_SUMMARY_LEN = 2000;
const INTEL_HISTORY_MAX_SOURCE_URL_LEN = 2048;
const INTEL_HISTORY_MAX_DEDUPE_KEY_LEN = 256;
const INTEL_HISTORY_MAX_COUNTRY_LEN = 8;
const INTEL_HISTORY_MAX_CATEGORY_LEN = 64;
const INTEL_HISTORY_MAX_IDENTIFIER_LEN = 128;

/** JSON response helper for the intel-history routes below. */
function intelJson(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * Bearer check shared by every `/relay/intel-history*` route. A missing
 * configured secret is a rejection, not an open door — an unconfigured
 * deployment must not accept writes from anyone who guesses the path.
 *
 * DEDICATED RETRACTION CREDENTIAL (#5743). `RELAY_SHARED_SECRET` is held by
 * every Railway seeder that appends history — a wide distribution that was
 * fine when the worst a leak could do was write false intelligence, since the
 * real rows survived alongside it. The retraction routes delete rows and
 * permanently suppress their identities, and that direction does not undo:
 * `restore` cannot resurrect a row whose embedding is gone. Setting
 * `RELAY_RETRACT_SECRET` keeps those three routes on their own credential
 * that the seeder fleet does not carry. There is deliberately no shared-secret
 * fallback: an unconfigured deployment fails closed instead of granting every
 * seeder archive-deletion authority.
 */
async function intelRelayUnauthorized(
  request: Request,
  { retraction = false }: { retraction?: boolean } = {},
): Promise<boolean> {
  const secret = retraction
    ? (process.env.RELAY_RETRACT_SECRET ?? "")
    : (process.env.RELAY_SHARED_SECRET ?? "");
  const provided = (request.headers.get("Authorization") ?? "").replace(/^Bearer\s+/, "");
  if (!secret) return true;
  if (retraction) {
    const sharedSecret = process.env.RELAY_SHARED_SECRET ?? "";
    if (sharedSecret && (await timingSafeEqualStrings(secret, sharedSecret))) {
      return true;
    }
  }
  return !(await timingSafeEqualStrings(provided, secret));
}

type IntelHistoryIngestRecord = {
  dedupeKey: string;
  country?: string;
  category?: string;
  title: string;
  summary?: string;
  sourceUrl?: string;
  occurredAt: number;
  embedding: number[];
};

type FieldResult<T> = { ok: true; value: T } | { ok: false };

/** Absent/null → undefined; present → a non-empty string within `max`. */
function readOptionalString(value: unknown, max: number): FieldResult<string | undefined> {
  if (value === undefined || value === null) return { ok: true, value: undefined };
  if (typeof value !== "string" || value.length === 0 || value.length > max) {
    return { ok: false };
  }
  return { ok: true, value };
}

/** Absent/null → undefined; present → a finite number. */
function readOptionalNumber(value: unknown): FieldResult<number | undefined> {
  if (value === undefined || value === null) return { ok: true, value: undefined };
  if (typeof value !== "number" || !Number.isFinite(value)) return { ok: false };
  return { ok: true, value };
}

/** A query vector is only usable at exactly the index's dimension, all finite. */
function isValidEmbedding(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.length === INTEL_HISTORY_EMBED_DIMS &&
    value.every((n) => typeof n === "number" && Number.isFinite(n))
  );
}

/** Only http(s) links may be stored; see the seeder-side twin in scripts/_seed-history.mjs. */
function isHttpUrl(value: string): boolean {
  try {
    const scheme = new URL(value).protocol;
    return scheme === "https:" || scheme === "http:";
  } catch {
    return false;
  }
}

function validateIntelHistoryRecord(
  raw: unknown,
): { ok: true; record: IntelHistoryIngestRecord } | { ok: false; reason: string } {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "record must be a JSON object" };
  }
  const rec = raw as Record<string, unknown>;

  if (
    typeof rec.dedupeKey !== "string" ||
    rec.dedupeKey.length === 0 ||
    rec.dedupeKey.length > INTEL_HISTORY_MAX_DEDUPE_KEY_LEN
  ) {
    return {
      ok: false,
      reason: `dedupeKey must be a non-empty string of at most ${INTEL_HISTORY_MAX_DEDUPE_KEY_LEN} chars`,
    };
  }
  if (
    typeof rec.title !== "string" ||
    rec.title.length === 0 ||
    rec.title.length > INTEL_HISTORY_MAX_TITLE_LEN
  ) {
    return {
      ok: false,
      reason: `title must be a non-empty string of at most ${INTEL_HISTORY_MAX_TITLE_LEN} chars`,
    };
  }
  if (typeof rec.occurredAt !== "number" || !Number.isFinite(rec.occurredAt)) {
    return { ok: false, reason: "occurredAt must be a finite epoch-ms number" };
  }
  if (!isValidEmbedding(rec.embedding)) {
    return {
      ok: false,
      reason: `embedding must be an array of ${INTEL_HISTORY_EMBED_DIMS} finite numbers`,
    };
  }

  const country = readOptionalString(rec.country, INTEL_HISTORY_MAX_COUNTRY_LEN);
  if (!country.ok) return { ok: false, reason: "country must be a short ISO2-ish string" };
  const category = readOptionalString(rec.category, INTEL_HISTORY_MAX_CATEGORY_LEN);
  if (!category.ok) {
    return {
      ok: false,
      reason: `category must be a string of at most ${INTEL_HISTORY_MAX_CATEGORY_LEN} chars`,
    };
  }
  const summary = readOptionalString(rec.summary, INTEL_HISTORY_MAX_SUMMARY_LEN);
  if (!summary.ok) {
    return {
      ok: false,
      reason: `summary must be a string of at most ${INTEL_HISTORY_MAX_SUMMARY_LEN} chars`,
    };
  }
  const sourceUrl = readOptionalString(rec.sourceUrl, INTEL_HISTORY_MAX_SOURCE_URL_LEN);
  if (!sourceUrl.ok) {
    return {
      ok: false,
      reason: `sourceUrl must be a string of at most ${INTEL_HISTORY_MAX_SOURCE_URL_LEN} chars`,
    };
  }
  // Re-checked here even though the seeder sanitizes: this is the trust
  // boundary, and a compromised relay credential must not be able to store a
  // `javascript:`/`data:` value in a field the MCP tools publish to agents as
  // a canonical link. Rejected rather than silently dropped — unlike the
  // seeder, which is projecting a whole run and should keep the row, a caller
  // POSTing here has sent an explicitly bad field and should be told.
  if (sourceUrl.value !== undefined && !isHttpUrl(sourceUrl.value)) {
    return { ok: false, reason: "sourceUrl must be an http(s) URL" };
  }

  return {
    ok: true,
    record: {
      dedupeKey: rec.dedupeKey,
      title: rec.title,
      occurredAt: rec.occurredAt,
      embedding: rec.embedding,
      country: country.value,
      category: category.value,
      summary: summary.value,
      sourceUrl: sourceUrl.value,
    },
  };
}

/** Shared scope/window parsing for the two read routes. */
function readIntelQueryScope(body: Record<string, unknown>):
  | {
      ok: true;
      scope: {
        domain?: string;
        country?: string;
        from?: number;
        to?: number;
        limit?: number;
      };
    }
  | { ok: false; error: string } {
  const domain = readOptionalString(body.domain, INTEL_HISTORY_MAX_IDENTIFIER_LEN);
  if (!domain.ok) return { ok: false, error: "INVALID_DOMAIN" };
  const country = readOptionalString(body.country, INTEL_HISTORY_MAX_COUNTRY_LEN);
  if (!country.ok) return { ok: false, error: "INVALID_COUNTRY" };
  const from = readOptionalNumber(body.from);
  if (!from.ok) return { ok: false, error: "INVALID_FROM" };
  const to = readOptionalNumber(body.to);
  if (!to.ok) return { ok: false, error: "INVALID_TO" };
  const limit = readOptionalNumber(body.limit);
  if (!limit.ok) return { ok: false, error: "INVALID_LIMIT" };

  return {
    ok: true,
    scope: {
      domain: domain.value,
      country: country.value,
      from: from.value,
      to: to.value,
      limit: limit.value,
    },
  };
}

http.route({
  path: "/relay/intel-history",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const startedAt = Date.now();
    const phase = (name: string, status?: number) => {
      console.info(JSON.stringify({
        event: "intel_history_phase",
        phase: name,
        elapsedMs: Math.max(0, Date.now() - startedAt),
        ...(status === undefined ? {} : { status }),
      }));
    };
    const respond = (body: unknown, status: number) => {
      const response = intelJson(body, status);
      phase("response_ready", status);
      return response;
    };
    phase("handler_enter");
    const unauthorized = await intelRelayUnauthorized(request);
    phase("auth_complete");
    if (unauthorized) {
      return respond({ error: "UNAUTHORIZED" }, 401);
    }

    const body = await parseJsonObjectBody<{
      domain?: unknown;
      resource?: unknown;
      runId?: unknown;
      records?: unknown;
    }>(request);
    phase("body_complete");
    if (!body) {
      return respond({ error: "INVALID_JSON" }, 400);
    }

    const missing: string[] = [];
    for (const field of ["domain", "resource", "runId"] as const) {
      const value = body[field];
      if (
        typeof value !== "string" ||
        value.length === 0 ||
        value.length > INTEL_HISTORY_MAX_IDENTIFIER_LEN
      ) {
        missing.push(field);
      }
    }
    if (missing.length > 0) {
      return respond({ error: "MISSING_FIELDS", required: missing }, 400);
    }
    if (!Array.isArray(body.records) || body.records.length === 0) {
      return respond({ error: "MISSING_FIELDS", required: ["records"] }, 400);
    }
    if (body.records.length > INTEL_HISTORY_MAX_APPEND_RECORDS) {
      return respond(
        {
          error: "TOO_MANY_RECORDS",
          max: INTEL_HISTORY_MAX_APPEND_RECORDS,
          got: body.records.length,
        },
        400,
      );
    }

    // Validate the whole batch before writing any of it, so a seeder never
    // sees a partial ingest reported as a failure.
    const records: IntelHistoryIngestRecord[] = [];
    for (let i = 0; i < body.records.length; i++) {
      const validated = validateIntelHistoryRecord(body.records[i]);
      if (!validated.ok) {
        return respond(
          { error: "INVALID_RECORD", index: i, reason: validated.reason },
          400,
        );
      }
      records.push(validated.record);
    }

    phase("validation_complete");
    try {
      phase("mutation_started");
      const result = await ctx.runMutation(internal.intelHistory.append, {
        domain: body.domain as string,
        resource: body.resource as string,
        runId: body.runId as string,
        records,
      });
      phase("mutation_complete");
      return respond(result, 200);
    } catch (err) {
      phase("mutation_failed");
      const msg = err instanceof Error ? err.message : "intel history append failed";
      return respond({ error: msg }, 500);
    }
  }),
});

// ---------------------------------------------------------------------------
// Retraction (#5743)
//
// The history store is agent-facing and durable for 180 days, so a poisoned or
// factually wrong feed item is retrievable long after the live snapshot that
// produced it has rolled over. These two routes are the supported way to take
// one back and to undo that — the alternative was a hand-run Convex console
// operation, which is not a path anyone should be following during an
// incident.
//
// Same shared secret as ingest, deliberately: it is the credential the
// operator tooling already holds, and both directions of this pair only ever
// affect rows that credential's own seeders wrote. What keeps its blast radius
// small is the SHAPE of the arguments — explicit ids and dedupe keys, capped
// per call, with nothing pattern- or scope-shaped that could sweep the table.
// ---------------------------------------------------------------------------

const INTEL_HISTORY_MAX_REASON_LEN = 500;
const INTEL_HISTORY_MAX_ID_LEN = 128;

/**
 * Read an optional array of non-empty identifier strings. Absent → []. Any
 * malformed member fails the whole request: a retraction that silently drops
 * one of the identifiers an operator listed would report success while leaving
 * the record it was called about live.
 */
function readIdentifierList(
  value: unknown,
  max: number,
): FieldResult<string[]> {
  if (value === undefined || value === null) return { ok: true, value: [] };
  if (!Array.isArray(value)) return { ok: false };
  for (const entry of value) {
    if (typeof entry !== "string" || entry.length === 0 || entry.length > max) {
      return { ok: false };
    }
    // Reject anything that is not already trimmed, rather than trimming it
    // here. A stray space from a copy-paste makes the retraction look up an
    // identity that does not exist, so it deletes nothing, writes a tombstone
    // for the typo, and returns 200 — the operator reads "tombstoned: 1" while
    // the poisoned record stays live and retrievable. Silently trimming would
    // fix that one case and hide the class; rejecting makes the typo visible.
    if (entry !== entry.trim()) return { ok: false };
  }
  return { ok: true, value: value as string[] };
}

http.route({
  path: "/relay/intel-history/retract",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (await intelRelayUnauthorized(request, { retraction: true })) {
      return intelJson({ error: "UNAUTHORIZED" }, 401);
    }

    const body = await parseJsonObjectBody<Record<string, unknown>>(request);
    if (!body) return intelJson({ error: "INVALID_JSON" }, 400);

    const ids = readIdentifierList(body.ids, INTEL_HISTORY_MAX_ID_LEN);
    if (!ids.ok) return intelJson({ error: "INVALID_IDS" }, 400);
    const dedupeKeys = readIdentifierList(
      body.dedupeKeys,
      INTEL_HISTORY_MAX_DEDUPE_KEY_LEN,
    );
    if (!dedupeKeys.ok) return intelJson({ error: "INVALID_DEDUPE_KEYS" }, 400);

    if (ids.value.length + dedupeKeys.value.length === 0) {
      return intelJson(
        { error: "MISSING_IDENTIFIERS", required: ["ids", "dedupeKeys"], mode: "any_of" },
        400,
      );
    }
    if (
      ids.value.length + dedupeKeys.value.length >
      INTEL_HISTORY_MAX_RETRACT_IDENTIFIERS
    ) {
      return intelJson(
        {
          error: "TOO_MANY_IDENTIFIERS",
          max: INTEL_HISTORY_MAX_RETRACT_IDENTIFIERS,
          got: ids.value.length + dedupeKeys.value.length,
        },
        400,
      );
    }

    // Required, not defaulted. A tombstone outlives the incident that produced
    // it by up to 180 days, and "why is this key suppressed?" is unanswerable
    // from the row alone unless the caller was made to say so here.
    const reason =
      typeof body.reason === "string" ? body.reason.trim() : "";
    if (!reason || reason.length > INTEL_HISTORY_MAX_REASON_LEN) {
      return intelJson(
        {
          error: "MISSING_REASON",
          reason: `reason must be a non-empty string of at most ${INTEL_HISTORY_MAX_REASON_LEN} chars`,
        },
        400,
      );
    }

    try {
      const result = await ctx.runMutation(internal.intelHistory.retract, {
        ids: ids.value,
        dedupeKeys: dedupeKeys.value,
        reason,
      });
      return intelJson(result, 200);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "intel history retract failed";
      return intelJson({ error: msg }, 500);
    }
  }),
});

http.route({
  path: "/relay/intel-history/restore",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (await intelRelayUnauthorized(request, { retraction: true })) {
      return intelJson({ error: "UNAUTHORIZED" }, 401);
    }

    const body = await parseJsonObjectBody<Record<string, unknown>>(request);
    if (!body) return intelJson({ error: "INVALID_JSON" }, 400);

    // Only dedupe keys: the document ids are gone with the rows they named, so
    // accepting one here would be an argument that can never resolve.
    const dedupeKeys = readIdentifierList(
      body.dedupeKeys,
      INTEL_HISTORY_MAX_DEDUPE_KEY_LEN,
    );
    if (!dedupeKeys.ok) return intelJson({ error: "INVALID_DEDUPE_KEYS" }, 400);
    if (dedupeKeys.value.length === 0) {
      return intelJson({ error: "MISSING_IDENTIFIERS", required: ["dedupeKeys"] }, 400);
    }
    if (dedupeKeys.value.length > INTEL_HISTORY_MAX_RETRACT_IDENTIFIERS) {
      return intelJson(
        {
          error: "TOO_MANY_IDENTIFIERS",
          max: INTEL_HISTORY_MAX_RETRACT_IDENTIFIERS,
          got: dedupeKeys.value.length,
        },
        400,
      );
    }

    try {
      const result = await ctx.runMutation(internal.intelHistory.restore, {
        dedupeKeys: dedupeKeys.value,
      });
      return intelJson(result, 200);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "intel history restore failed";
      return intelJson({ error: msg }, 500);
    }
  }),
});

http.route({
  path: "/relay/intel-history/retractions",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (await intelRelayUnauthorized(request, { retraction: true })) {
      return intelJson({ error: "UNAUTHORIZED" }, 401);
    }

    const body = await parseJsonObjectBody<Record<string, unknown>>(request);
    if (!body) return intelJson({ error: "INVALID_JSON" }, 400);

    const limit = readOptionalNumber(body.limit);
    if (!limit.ok) return intelJson({ error: "INVALID_LIMIT" }, 400);

    try {
      const result = await ctx.runQuery(internal.intelHistory.listRetractions, {
        limit: limit.value,
      });
      return intelJson(result, 200);
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : "intel history retractions read failed";
      return intelJson({ error: msg }, 500);
    }
  }),
});

http.route({
  path: "/api/internal-intel-timeline",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const providedSecret = request.headers.get("x-convex-shared-secret") ?? "";
    const expectedSecret = process.env.CONVEX_SERVER_SHARED_SECRET ?? "";
    if (!expectedSecret || !(await timingSafeEqualStrings(providedSecret, expectedSecret))) {
      return intelJson({ error: "UNAUTHORIZED" }, 401);
    }

    const body = await parseJsonObjectBody<Record<string, unknown>>(request);
    if (!body) {
      return intelJson({ error: "INVALID_JSON" }, 400);
    }

    const parsed = readIntelQueryScope(body);
    if (!parsed.ok) {
      return intelJson({ error: parsed.error }, 400);
    }
    // An unscoped read has no index to serve it; the query throws on this too.
    if (parsed.scope.domain === undefined && parsed.scope.country === undefined) {
      return intelJson(
        { error: "MISSING_SCOPE", required: ["domain", "country"], mode: "any_of" },
        400,
      );
    }
    const cursor = body.cursor;
    if (cursor !== undefined && (typeof cursor !== "string" || cursor.length > 4096)) {
      return intelJson({ error: "INVALID_CURSOR" }, 400);
    }

    try {
      const result = await ctx.runQuery(internal.intelHistory.timeline, {
        ...parsed.scope, ...(typeof cursor === "string" && cursor ? { cursor } : {}),
      });
      if (isInvalidCursorPage(result)) {
        return intelJson({ error: "INVALID_CURSOR" }, 400);
      }
      return intelJson(result, 200);
    } catch (err) {
      if (isInvalidPaginationCursorError(err)) {
        return intelJson({ error: "INVALID_CURSOR" }, 400);
      }
      const msg = err instanceof Error ? err.message : "intel history timeline failed";
      return intelJson({ error: msg }, 500);
    }
  }),
});

http.route({
  path: "/api/internal-intel-search",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const providedSecret = request.headers.get("x-convex-shared-secret") ?? "";
    const expectedSecret = process.env.CONVEX_SERVER_SHARED_SECRET ?? "";
    if (!expectedSecret || !(await timingSafeEqualStrings(providedSecret, expectedSecret))) {
      return intelJson({ error: "UNAUTHORIZED" }, 401);
    }

    const body = await parseJsonObjectBody<Record<string, unknown>>(request);
    if (!body) {
      return intelJson({ error: "INVALID_JSON" }, 400);
    }
    if (!isValidEmbedding(body.embedding)) {
      return intelJson(
        { error: "INVALID_EMBEDDING", expectedDimensions: INTEL_HISTORY_EMBED_DIMS },
        400,
      );
    }

    const parsed = readIntelQueryScope(body);
    if (!parsed.ok) {
      return intelJson({ error: parsed.error }, 400);
    }
    const minScore = body.minScore;
    if (
      minScore !== undefined &&
      (typeof minScore !== "number" ||
        !Number.isFinite(minScore) ||
        minScore < -1 ||
        minScore > 1)
    ) {
      return intelJson({ error: "INVALID_MIN_SCORE" }, 400);
    }

    try {
      const result = await ctx.runAction(internal.intelHistory.search, {
        embedding: body.embedding,
        ...parsed.scope,
        ...(typeof minScore === "number" ? { minScore } : {}),
      });
      return intelJson(result, 200);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "intel history search failed";
      return intelJson({ error: msg }, 500);
    }
  }),
});

async function internalSharedSecretUnauthorized(request: Request): Promise<boolean> {
  const providedSecret = request.headers.get("x-convex-shared-secret") ?? "";
  const expectedSecret = process.env.CONVEX_SERVER_SHARED_SECRET ?? "";
  return !expectedSecret || !(await timingSafeEqualStrings(providedSecret, expectedSecret));
}

function investigationErrorResponse(err: unknown): Response {
  const parsed = parseConvexErrorData(err);
  const parsedObj = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  const code = extractConvexErrorCode(err) ?? (typeof parsedObj?.kind === "string" ? parsedObj.kind : null);
  const message = typeof parsedObj?.message === "string" ? parsedObj.message : undefined;
  if (
    code === "FORBIDDEN_RETRACTION" ||
    code === "ENTITLEMENT_REQUIRED" ||
    code === "ACCOUNT_DELETION_IN_PROGRESS"
  ) {
    return intelJson({ error: code, ...(message ? { message } : {}) }, 403);
  }
  if (
    code === "INVALID_INVESTIGATION_TRANSITION" ||
    code === "INVALID_SENSOR_SPEC" ||
    code === "INVALID_SENSOR_STATUS" ||
    code === "INVALID_INVESTIGATION_ID" ||
    code === "INVALID_CLIENT_REQUEST_ID" ||
    code === "INVALID_REASON_CODE" ||
    code === "INVESTIGATION_NOT_SUBSCRIBABLE" ||
    code === "INVESTIGATION_NOT_VOTABLE" ||
    code === "INVESTIGATION_NOT_PINNABLE" ||
    (err instanceof Error && err.message.includes("ArgumentValidationError"))
  ) {
    return intelJson({ error: code ?? "INVALID_BODY", ...(message ? { message } : {}) }, 400);
  }
  if (code === "INVESTIGATION_NOT_FOUND") {
    return intelJson({ error: code, ...(message ? { message } : {}) }, 404);
  }
  if (
    code === "SENSOR_SOURCE_CONFLICT" ||
    code === "STALE_CONDITION_REVISION" ||
    code === "SUBSCRIPTION_LIMIT_REACHED"
  ) {
    return intelJson({ error: code, ...(message ? { message } : {}) }, 409);
  }
  const msg = err instanceof Error ? err.message : "investigation relay failed";
  return intelJson({ error: msg }, 500);
}

http.route({
  path: "/relay/investigations/upsert",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (await intelRelayUnauthorized(request, { retraction: false })) {
      return intelJson({ error: "UNAUTHORIZED" }, 401);
    }
    const body = await parseJsonObjectBody<Record<string, unknown>>(request);
    if (!body) return intelJson({ error: "INVALID_JSON" }, 400);
    if (!isInvestigationStatus(body.status)) {
      return intelJson({ error: "INVALID_STATUS" }, 400);
    }
    if (body.status === "retracted") {
      return intelJson({ error: "FORBIDDEN_RETRACTION" }, 403);
    }
    try {
      const result = await ctx.runMutation(internal.investigations.upsertCandidate, body as never);
      return intelJson(result, 200);
    } catch (err) {
      return investigationErrorResponse(err);
    }
  }),
});

http.route({
  path: "/relay/investigations/transition",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (await intelRelayUnauthorized(request, { retraction: false })) {
      return intelJson({ error: "UNAUTHORIZED" }, 401);
    }
    const body = await parseJsonObjectBody<Record<string, unknown>>(request);
    if (!body || typeof body.investigationId !== "string" || !isInvestigationStatus(body.nextStatus)) {
      return intelJson({ error: "INVALID_BODY" }, 400);
    }
    if (body.nextStatus === "retracted") {
      return intelJson({ error: "FORBIDDEN_RETRACTION" }, 403);
    }
    try {
      const result = await ctx.runMutation(internal.investigations.transitionInvestigationStatus, {
        investigationId: body.investigationId,
        nextStatus: body.nextStatus as never,
        updatedAt: typeof body.updatedAt === "number" ? body.updatedAt : Date.now(),
        ...(body.recordBrier === true ? { recordBrier: true } : {}),
        ...(typeof body.expectedConditionRevision === "number"
          ? { expectedConditionRevision: body.expectedConditionRevision }
          : {}),
      });
      return intelJson(result, 200);
    } catch (err) {
      return investigationErrorResponse(err);
    }
  }),
});

http.route({
  path: "/relay/investigations/tripwire-observation",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (await intelRelayUnauthorized(request, { retraction: false })) {
      return intelJson({ error: "UNAUTHORIZED" }, 401);
    }
    const body = await parseJsonObjectBody<Record<string, unknown>>(request);
    if (!body || typeof body.investigationId !== "string" || typeof body.triggered !== "boolean") {
      return intelJson({ error: "INVALID_BODY" }, 400);
    }
    try {
      const result = await ctx.runMutation(internal.investigations.recordTripwireObservation, {
        investigationId: body.investigationId,
        triggered: body.triggered,
        checkedAt: typeof body.checkedAt === "number" ? body.checkedAt : Date.now(),
        ...(typeof body.conditionRevision === "number" ? { conditionRevision: body.conditionRevision } : {}),
      });
      return intelJson(result, 200);
    } catch (err) {
      return investigationErrorResponse(err);
    }
  }),
});

http.route({
  path: "/relay/investigations/sensor",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (await intelRelayUnauthorized(request, { retraction: false })) {
      return intelJson({ error: "UNAUTHORIZED" }, 401);
    }
    const body = await parseJsonObjectBody<Record<string, unknown>>(request);
    if (!body || !isSensorStatus(body.status)) {
      return intelJson({ error: "INVALID_BODY" }, 400);
    }
    try {
      const result = await ctx.runMutation(internal.investigations.upsertSensor, body as never);
      return intelJson(result, 200);
    } catch (err) {
      return investigationErrorResponse(err);
    }
  }),
});

http.route({
  path: "/relay/investigations/brier",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (await intelRelayUnauthorized(request, { retraction: false })) {
      return intelJson({ error: "UNAUTHORIZED" }, 401);
    }
    const body = await parseJsonObjectBody<Record<string, unknown>>(request);
    if (!body) return intelJson({ error: "INVALID_JSON" }, 400);
    try {
      const result = await ctx.runMutation(internal.investigations.recordBrierCalibration, body as never);
      return intelJson(result, 200);
    } catch (err) {
      return investigationErrorResponse(err);
    }
  }),
});

http.route({
  path: "/relay/investigations/retract",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (await intelRelayUnauthorized(request, { retraction: true })) {
      return intelJson({ error: "UNAUTHORIZED" }, 401);
    }
    const body = await parseJsonObjectBody<Record<string, unknown>>(request);
    if (!body || typeof body.investigationId !== "string" || typeof body.reason !== "string") {
      return intelJson({ error: "INVALID_BODY" }, 400);
    }
    try {
      const result = await ctx.runMutation(internal.investigations.retractInvestigation, {
        investigationId: body.investigationId,
        reason: body.reason,
        updatedAt: Date.now(),
      });
      return intelJson(result, 200);
    } catch (err) {
      return investigationErrorResponse(err);
    }
  }),
});

const WORKER_OPEN_STATUSES = [
  "shadow_only",
  "active",
  "tripwire_triggered",
  "tripwire_expired",
  "resolution_deferred",
] as const;

http.route({
  path: "/relay/investigations/worker-state",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (await intelRelayUnauthorized(request, { retraction: false })) {
      return intelJson({ error: "UNAUTHORIZED" }, 401);
    }
    const body = await parseJsonObjectBody<Record<string, unknown>>(request);
    const limit = typeof body?.limit === "number" ? body.limit : 100;
    const brierSinceMs = typeof body?.brierSinceMs === "number"
      ? body.brierSinceMs
      : Date.now() - 180 * 86_400_000;
    try {
      const byInvestigationId = new Map<string, any>();
      for (const status of WORKER_OPEN_STATUSES) {
        let cursor: string | undefined;
        let isDone = false;
        while (!isDone) {
          const page = await ctx.runQuery(internal.investigations.listOpenStatusPage, {
            status,
            cursor,
            numItems: 100,
          });
          for (const row of page.page) {
            byInvestigationId.set(row.investigationId, row);
          }
          isDone = page.isDone;
          cursor = page.continueCursor;
        }
      }

      const sensors: any[] = [];
      let sensorCursor: string | undefined;
      let sensorsDone = false;
      while (!sensorsDone) {
        const page = await ctx.runQuery(internal.investigations.listSensorsPage, {
          cursor: sensorCursor,
          numItems: 100,
        });
        sensors.push(...page.page);
        sensorsDone = page.isDone;
        sensorCursor = page.continueCursor;
      }

      const recentSnapshot = await ctx.runQuery(internal.investigations.getTripwiresForInvestigations, {
        investigationIds: [],
        brierSinceMs,
        recentLimit: limit,
        includeRecent: true,
      });
      for (const row of recentSnapshot.recentInvestigations) {
        byInvestigationId.set(row.investigationId, row);
      }

      const allIds = Array.from(byInvestigationId.keys());
      const tripwires: any[] = [];
      const HYDRATE_BATCH_SIZE = 500;
      for (let offset = 0; offset < allIds.length; offset += HYDRATE_BATCH_SIZE) {
        const chunk = allIds.slice(offset, offset + HYDRATE_BATCH_SIZE);
        const hydrated = await ctx.runQuery(internal.investigations.getTripwiresForInvestigations, {
          investigationIds: chunk,
          brierSinceMs,
          recentLimit: limit,
          includeRecent: false,
        });
        tripwires.push(...hydrated.tripwires);
      }

      const brierOnlyIds = Array.from(new Set(
        recentSnapshot.recentBrierRecords
          .map((record: { investigationId: string }) => record.investigationId)
          .filter((investigationId: string) => !byInvestigationId.has(investigationId)),
      ));
      const brierInvestigations: any[] = [];
      for (let offset = 0; offset < brierOnlyIds.length; offset += HYDRATE_BATCH_SIZE) {
        const anchors = await ctx.runQuery(internal.investigations.getInvestigationCohortAnchors, {
          investigationIds: brierOnlyIds.slice(offset, offset + HYDRATE_BATCH_SIZE),
        });
        brierInvestigations.push(...anchors);
      }

      return intelJson(
        {
          investigations: Array.from(byInvestigationId.values()),
          brierInvestigations,
          sensors,
          tripwires,
          recentBrierRecords: recentSnapshot.recentBrierRecords,
        },
        200,
      );
    } catch (err) {
      return investigationErrorResponse(err);
    }
  }),
});

http.route({
  path: "/relay/investigations/delivery-list",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authErr = await authorizeTenantRelay(request, ["delivery"]);
    if (authErr) return authErr;
    const body = await parseJsonObjectBody<Record<string, unknown>>(request);
    const status = typeof body?.status === "string" ? body.status : "active";
    if (!isPublicInvestigationStatus(status)) {
      return intelJson({ error: "INVALID_STATUS" }, 400);
    }
    try {
      const items = await ctx.runQuery(internal.investigations.listByStatus, {
        status: status as never,
        publicOnly: true,
        limit: typeof body?.limit === "number" ? body.limit : 50,
      });
      const publicItems = items
        .filter((row) => isPublicInvestigationStatus(row.status) && row.shadowOnly !== true)
        .map(({ _id, _creationTime, isPublic, ...publicFields }) => publicFields);
      return intelJson({ investigations: publicItems }, 200);
    } catch (err) {
      return investigationErrorResponse(err);
    }
  }),
});

http.route({
  path: "/relay/investigations/drop-targets",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authErr = await authorizeTenantRelay(request, ["delivery"]);
    if (authErr) return authErr;
    const body = await parseJsonObjectBody<{ userIds?: unknown; userId?: unknown }>(request);
    if (!body) {
      return intelJson({ error: "INVALID_JSON" }, 400);
    }
    const now = Date.now();
    let candidateUserIds: string[];
    if (body.userId !== undefined) {
      if (typeof body.userId !== "string" || !body.userId.trim()) {
        return intelJson({ error: "INVALID_USER_ID" }, 400);
      }
      candidateUserIds = [body.userId.trim()];
    } else if (Array.isArray(body.userIds)) {
      candidateUserIds = body.userIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0);
    } else if (body.userIds !== undefined) {
      return intelJson({ error: "INVALID_USER_IDS" }, 400);
    } else {
      candidateUserIds = await collectPages<string>((cursor) =>
        ctx.runQuery((internal as any).alertRules.listPaidUserIds, { cursor, now }),
      );
    }

    const recipients: Array<{
      userId: string;
      email: string;
      countries: string[];
      variant: string;
      unsubscribeUrl: string | null;
    }> = [];
    for (let i = 0; i < candidateUserIds.length; i += 50) {
      const batch = await ctx.runQuery(internal.investigations.resolveDiscoveryDropTargetsBatch, {
        userIds: candidateUserIds.slice(i, i + 50),
        now,
      });
      for (const target of batch) {
        recipients.push({
          ...target,
          unsubscribeUrl: await buildUnsubscribeUrl(target.userId, "discovery_drop"),
        });
      }
    }
    return intelJson({ recipients }, 200);
  }),
});

http.route({
  path: "/relay/investigations/tripwire-subscribers",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authErr = await authorizeTenantRelay(request, ["delivery"]);
    if (authErr) return authErr;
    const body = await parseJsonObjectBody<{ investigationId?: unknown }>(request);
    if (!body) {
      return intelJson({ error: "INVALID_JSON" }, 400);
    }
    if (typeof body.investigationId !== "string" || !body.investigationId.trim()) {
      return intelJson({ error: "INVALID_INVESTIGATION_ID" }, 400);
    }
    const now = Date.now();
    const investigationId = body.investigationId.trim();
    const policies = await collectPages<{
      userId: string;
      emailOptedOut: boolean;
      quietPolicy: {
        quietHoursEnabled: boolean;
        quietHoursStart?: number;
        quietHoursEnd?: number;
        quietHoursTimezone?: string;
        quietHoursOverride?: string;
        variant?: string;
      } | null;
    }>((cursor) =>
      ctx.runQuery(internal.investigations.listTripwireSubscribers, {
        investigationId,
        now,
        cursor,
      }),
    );
    const allChannelTypes = channelTypeValidator.members.map((m) => m.value);
    const nonEmailChannelTypes = allChannelTypes.filter((ch) => ch !== "email");
    const seenUsers = new Set<string>();
    const subscribers = [];
    for (const sub of policies) {
      if (seenUsers.has(sub.userId)) continue;
      seenUsers.add(sub.userId);
      const deliveryChannelTypes = sub.emailOptedOut ? nonEmailChannelTypes : allChannelTypes;
      const deliverable = await resolveDeliverableChannelsForUser(ctx, sub.userId, deliveryChannelTypes);
      const channels = sub.emailOptedOut
        ? deliverable.filter((ch) => ch.channelType !== "email")
        : deliverable;
      if (channels.length > 0) {
        subscribers.push({
          userId: sub.userId,
          emailOptedOut: sub.emailOptedOut,
          quietPolicy: sub.quietPolicy,
          channels,
        });
      }
    }
    return intelJson({ subscribers }, 200);
  }),
});

http.route({
  path: "/api/internal-investigations-query",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (await internalSharedSecretUnauthorized(request)) {
      return intelJson({ error: "UNAUTHORIZED" }, 401);
    }
    const body = await parseJsonObjectBody<Record<string, unknown>>(request);
    if (!body) return intelJson({ error: "INVALID_JSON" }, 400);
    try {
      if (typeof body.investigationId === "string") {
        const detail = await ctx.runQuery(internal.investigations.getByInvestigationId, {
          investigationId: body.investigationId,
        });
        return intelJson({ detail }, 200);
      }
      if (typeof body.sensorId === "string") {
        const sensor = await ctx.runQuery(internal.investigations.getSensorById, {
          sensorId: body.sensorId,
        });
        return intelJson({ sensor }, 200);
      }
      if (body.kind === "sensors") {
        if (body.status !== undefined && !isSensorStatus(body.status)) {
          return intelJson({ error: "INVALID_STATUS" }, 400);
        }
        const sensors = await ctx.runQuery(internal.investigations.listSensorsByStatus, {
          ...(typeof body.status === "string" ? { status: body.status as never } : {}),
          ...(typeof body.limit === "number" ? { limit: body.limit } : {}),
        });
        return intelJson({ sensors }, 200);
      }
      if (body.status !== undefined && !isInvestigationStatus(body.status)) {
        return intelJson({ error: "INVALID_STATUS" }, 400);
      }
      const items = await ctx.runQuery(internal.investigations.listByStatus, {
        ...(typeof body.status === "string" ? { status: body.status as never } : {}),
        ...(typeof body.countryIso2 === "string" ? { countryIso2: body.countryIso2 } : {}),
        ...(body.publicOnly === true ? { publicOnly: true } : {}),
        ...(typeof body.limit === "number" ? { limit: body.limit } : {}),
      });
      return intelJson({ investigations: items }, 200);
    } catch (err) {
      return investigationErrorResponse(err);
    }
  }),
});

http.route({
  path: "/relay/investigations/action",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authErr = await authorizeTenantRelay(request, ["gateway"]);
    if (authErr) return authErr;
    const body = await parseJsonObjectBody<Record<string, unknown>>(request);
    if (!body) return intelJson({ error: "INVALID_JSON" }, 400);

    const action = typeof body.action === "string" ? body.action : "";
    const userId = typeof body.userId === "string" ? body.userId.trim() : "";
    if (!userId) return intelJson({ error: "MISSING_USER_ID" }, 400);

    try {
      if (action === "subscribe_tripwire") {
        if (typeof body.investigationId !== "string") {
          return intelJson({ error: "INVALID_INVESTIGATION_ID" }, 400);
        }
        const result = await ctx.runMutation(internal.investigations.subscribeTripwire, {
          userId,
          investigationId: body.investigationId,
          ...(typeof body.clientRequestId === "string" ? { clientRequestId: body.clientRequestId } : {}),
        });
        return intelJson(result, 200);
      }

      if (action === "unsubscribe_tripwire") {
        if (typeof body.investigationId !== "string") {
          return intelJson({ error: "INVALID_INVESTIGATION_ID" }, 400);
        }
        const result = await ctx.runMutation(internal.investigations.unsubscribeTripwire, {
          userId,
          investigationId: body.investigationId,
          ...(typeof body.clientRequestId === "string" ? { clientRequestId: body.clientRequestId } : {}),
        });
        return intelJson(result, 200);
      }

      if (action === "vote") {
        if (typeof body.investigationId !== "string") {
          return intelJson({ error: "INVALID_INVESTIGATION_ID" }, 400);
        }
        if (body.verdict !== "signal" && body.verdict !== "slop") {
          return intelJson({ error: "INVALID_VERDICT" }, 400);
        }
        if (body.voterKind !== "human" && body.voterKind !== "agent") {
          return intelJson({ error: "INVALID_VOTER_KIND" }, 400);
        }
        const clientRequestId = typeof body.clientRequestId === "string" && body.clientRequestId.trim()
          ? body.clientRequestId.trim()
          : `vote-${Date.now()}`;
        const result = await ctx.runMutation(internal.investigations.voteInvestigation, {
          userId,
          investigationId: body.investigationId,
          voterKind: body.voterKind,
          verdict: body.verdict,
          ...(typeof body.reasonCode === "string" ? { reasonCode: body.reasonCode } : {}),
          clientRequestId,
        });
        return intelJson(result, 200);
      }

      if (action === "pin") {
        if (typeof body.investigationId !== "string") {
          return intelJson({ error: "INVALID_INVESTIGATION_ID" }, 400);
        }
        if (typeof body.pinned !== "boolean") {
          return intelJson({ error: "INVALID_PINNED" }, 400);
        }
        const variant = typeof body.variant === "string" && body.variant.trim() ? body.variant.trim() : "full";
        if (!isPreferenceVariant(variant)) {
          return intelJson({ error: "INVALID_VARIANT" }, 400);
        }
        const result = await ctx.runMutation(internal.userPreferences.setPinnedInvestigation, {
          userId,
          variant,
          investigationId: body.investigationId,
          pinned: body.pinned,
          ...(typeof body.clientRequestId === "string" ? { clientRequestId: body.clientRequestId } : {}),
        });
        return intelJson(result, 200);
      }

      if (action === "user_state") {
        const variant = typeof body.variant === "string" && body.variant.trim() ? body.variant.trim() : "full";
        if (!isPreferenceVariant(variant)) {
          return intelJson({ error: "INVALID_VARIANT" }, 400);
        }
        const result = await ctx.runQuery(internal.investigations.getUserInvestigationState, {
          userId,
          variant,
        });
        return intelJson(result, 200);
      }

      return intelJson({ error: "INVALID_ACTION" }, 400);
    } catch (err) {
      return investigationErrorResponse(err);
    }
  }),
});

/**
 * Authorizes calls to the owner-only internal MCP bridge routes using
 * dedicated `CONVEX_INTERNAL_MCP_SECRET`, explicitly rejecting equality with
 * `CONVEX_SERVER_SHARED_SECRET` or `RELAY_SHARED_SECRET` so a leaked general
 * server secret can never reach admin/readout MCP routes.
 */
async function authorizeInternalMcp(request: Request): Promise<Response | null> {
  const provided = /^Bearer\s+(\S+)$/.exec(request.headers.get("Authorization") ?? "")?.[1];
  const deny = () =>
    Response.json(
      { error: "UNAUTHORIZED" },
      { status: 401, headers: { "Cache-Control": "no-store, no-transform" } },
    );
  const secret = process.env.CONVEX_INTERNAL_MCP_SECRET;
  if (!provided || !secret) return deny();
  const serverSecret = process.env.CONVEX_SERVER_SHARED_SECRET;
  if (serverSecret && (await timingSafeEqualStrings(secret, serverSecret))) return deny();
  const relaySecret = process.env.RELAY_SHARED_SECRET;
  if (relaySecret && (await timingSafeEqualStrings(secret, relaySecret))) return deny();
  if (!(await timingSafeEqualStrings(provided, secret))) return deny();
  return null;
}

function internalMcpJson(payload: unknown, status = 200): Response {
  return Response.json(payload, {
    status,
    headers: { "Cache-Control": "no-store, no-transform" },
  });
}

http.route({
  path: "/api/internal-mcp-readouts",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const denied = await authorizeInternalMcp(request);
    if (denied) return denied;
    const body = await parseJsonObjectBody<{
      action?: string;
      status?: "active" | "final" | "all";
      cadence?: "daily" | "weekly" | "all";
      experimentId?: string;
      period?: string;
      date?: string;
      includeHtml?: boolean;
    }>(request);
    if (!body) return internalMcpJson({ error: "INVALID_BODY" }, 400);

    if (body.action === "list_experiments") {
      const items = await ctx.runQuery(internal.readouts.mcpQueries.listExperimentsWithLatest, {
        ...(body.status ? { status: body.status } : {}),
        ...(body.cadence ? { cadence: body.cadence } : {}),
      });
      return internalMcpJson({ ok: true, experiments: items }, 200);
    }

    if (body.action === "get_readout") {
      if (typeof body.experimentId !== "string" || !body.experimentId) {
        return internalMcpJson({ error: "INVALID_EXPERIMENT_ID" }, 400);
      }
      const res = await ctx.runQuery(internal.readouts.mcpQueries.getReadoutByPeriod, {
        experimentId: body.experimentId,
        ...(typeof body.period === "string" ? { period: body.period } : {}),
      });
      if (!res.ok) return internalMcpJson({ error: res.error }, 400);
      return internalMcpJson(res, 200);
    }

    if (body.action === "get_digest") {
      const res = await ctx.runQuery(internal.readouts.mcpQueries.getDigestForMcp, {
        ...(typeof body.date === "string" ? { date: body.date } : {}),
        ...(typeof body.includeHtml === "boolean" ? { includeHtml: body.includeHtml } : {}),
      });
      if (!res.ok) return internalMcpJson({ error: res.error }, 400);
      return internalMcpJson(res, 200);
    }

    return internalMcpJson({ error: "INVALID_ACTION" }, 400);
  }),
});

http.route({
  path: "/api/internal-mcp-metric",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const denied = await authorizeInternalMcp(request);
    if (denied) return denied;
    const body = await parseJsonObjectBody<{
      metric?: string;
      startDate?: string;
      endDate?: string;
      snapshotDate?: string;
    }>(request);
    if (!body || typeof body.metric !== "string") {
      return internalMcpJson({ error: "INVALID_BODY" }, 400);
    }
    const res = await ctx.runAction(internal.readouts.mcpQueries.runClosedMetricQuery, {
      metric: body.metric,
      ...(typeof body.startDate === "string" ? { startDate: body.startDate } : {}),
      ...(typeof body.endDate === "string" ? { endDate: body.endDate } : {}),
      ...(typeof body.snapshotDate === "string" ? { snapshotDate: body.snapshotDate } : {}),
    });
    if (!res.ok) {
      if (res.kind === "adapter_error") {
        return internalMcpJson(res, 502);
      }
      return internalMcpJson({ error: res.error }, 400);
    }
    return internalMcpJson(res, 200);
  }),
});

http.route({
  path: "/api/internal-admin-entitlements",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const denied = await authorizeInternalMcp(request);
    if (denied) return denied;
    const body = await parseJsonObjectBody<{ userId?: string; email?: string }>(request);
    if (!body) return internalMcpJson({ error: "INVALID_BODY" }, 400);
    const res = await ctx.runQuery(internal.admin.mcpReads.getAdminEntitlementsSummary, {
      ...(typeof body.userId === "string" ? { userId: body.userId } : {}),
      ...(typeof body.email === "string" ? { email: body.email } : {}),
    });
    if (!res.ok) return internalMcpJson({ error: res.error }, 400);
    return internalMcpJson(res, 200);
  }),
});

http.route({
  path: "/api/internal-mcp-audit",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const denied = await authorizeInternalMcp(request);
    if (denied) return denied;
    const body = await parseJsonObjectBody<{
      calledAt?: number;
      tool?: string;
      outcome?: "ok" | "invalid_args" | "error" | "rate_limited";
      durationMs?: number;
      requestId?: string;
      safeArgs?: Record<string, string>;
      errorCode?: string;
    }>(request);
    if (
      !body ||
      typeof body.calledAt !== "number" ||
      typeof body.tool !== "string" ||
      typeof body.requestId !== "string" ||
      typeof body.durationMs !== "number" ||
      (body.outcome !== "ok" &&
        body.outcome !== "invalid_args" &&
        body.outcome !== "error" &&
        body.outcome !== "rate_limited")
    ) {
      return internalMcpJson({ error: "INVALID_BODY" }, 400);
    }
    const id = await ctx.runMutation(internal.admin.mcpReads.appendMcpAuditLog, {
      calledAt: body.calledAt,
      tool: body.tool,
      outcome: body.outcome,
      durationMs: body.durationMs,
      requestId: body.requestId,
      ...(body.safeArgs && typeof body.safeArgs === "object" ? { safeArgs: body.safeArgs } : {}),
      ...(typeof body.errorCode === "string" ? { errorCode: body.errorCode } : {}),
    });
    return internalMcpJson({ ok: true, id: String(id) }, 200);
  }),
});

// Enterprise Managed Auth (convex/enterpriseSeats.ts). Edge-only, shared
// secret. Bodies are bounded strings; every refusal is a 200 with a reason so
// the edge alone maps it to an OAuth error, and only a thrown failure is a 5xx.
function emaString(value: unknown, max = 2048): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined;
}

http.route({
  path: "/api/internal-ema-resolve",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (!(await requireConvexSharedSecret(request))) {
      return Response.json({ error: "UNAUTHORIZED" }, { status: 401 });
    }
    const body = await parseJsonObjectBody<Record<string, unknown>>(request);
    const issuer = emaString(body?.issuer);
    if (!body || !issuer || (body.audTenant !== undefined && !emaString(body.audTenant, 256))) {
      return Response.json({ error: "INVALID_REQUEST" }, { status: 400 });
    }
    const result = await ctx.runQuery(internal.enterpriseSeats.resolveEmaWorkspace, {
      issuer,
      audTenant: emaString(body.audTenant, 256),
    });
    return Response.json(result ?? { accountId: null });
  }),
});

http.route({
  path: "/api/internal-ema-exchange",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (!(await requireConvexSharedSecret(request))) {
      return Response.json({ error: "UNAUTHORIZED" }, { status: 401 });
    }
    const body = await parseJsonObjectBody<Record<string, unknown>>(request);
    const issuer = emaString(body?.issuer);
    const email = emaString(body?.email, 320);
    const clientId = emaString(body?.clientId);
    if (!body || !issuer || !email || !clientId
      || (body.audTenant !== undefined && !emaString(body.audTenant, 256))
      || (body.name !== undefined && !emaString(body.name, 200))) {
      return Response.json({ error: "INVALID_REQUEST" }, { status: 400 });
    }
    const result = await ctx.runAction(internal.enterpriseSeats.exchangeEmaAssertion, {
      issuer,
      audTenant: emaString(body.audTenant, 256),
      email,
      clientId,
      name: emaString(body.name, 200),
    });
    return Response.json(result);
  }),
});

http.route({
  path: "/api/internal-ema-setup-context",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (!(await requireConvexSharedSecret(request))) {
      return Response.json({ error: "UNAUTHORIZED" }, { status: 401 });
    }
    const body = await parseJsonObjectBody<Record<string, unknown>>(request);
    const userId = emaString(body?.userId, 256);
    if (!userId) return Response.json({ error: "MISSING_USER_ID" }, { status: 400 });
    const context = await ctx.runQuery(internal.enterpriseSeats.emaSetupContext, { userId });
    return Response.json({ context });
  }),
});

http.route({
  path: "/api/internal-ema-apply-setup",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (!(await requireConvexSharedSecret(request))) {
      return Response.json({ error: "UNAUTHORIZED" }, { status: 401 });
    }
    const body = await parseJsonObjectBody<Record<string, unknown>>(request);
    const userId = emaString(body?.userId, 256);
    const accountIdRaw = emaString(body?.accountId, 256);
    const issuer = emaString(body?.issuer);
    if (!userId || !accountIdRaw || !issuer) {
      return Response.json({ error: "INVALID_REQUEST" }, { status: 400 });
    }
    const accountId = await ctx.runQuery(internal.enterpriseSeats.normalizeEmaAccountId, { accountId: accountIdRaw });
    if (!accountId) return Response.json({ ok: false, error: "access_denied" });
    const result = await ctx.runMutation(internal.enterpriseSeats.applyEmaSetup, { userId, accountId, issuer });
    return Response.json(result);
  }),
});

export default http;
