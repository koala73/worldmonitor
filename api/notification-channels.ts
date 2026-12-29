/**
 * Notification channel management edge function.
 *
 * GET  /api/notification-channels → { channels, alertRules }
 * POST /api/notification-channels → various actions (see below)
 *
 * Authenticates the caller via Clerk JWKS (bearer token), then forwards
 * to the Convex /relay/notification-channels HTTP action using the
 * CONVEX_TENANT_RELAY_SECRET — no Convex-specific JWT template required.
 */

export const config = { runtime: 'edge' };

// @ts-expect-error — JS module, no declaration file
import { getCorsHeaders } from './_cors.js';
// @ts-expect-error — JS module, no declaration file
import { captureSilentError } from './_sentry-edge.js';
import {
  beginStandaloneIdempotency,
  abandonStandaloneIdempotency,
  completeStandaloneIdempotency,
  getIdempotencyKey,
} from './_idempotency.js';
import { assertNotificationWebhookRegistrationUrlSafe, blockedTeamsWebhookUrlReason } from './_notification-webhook-ssrf';
import { validateBearerToken } from '../server/auth-session';
import { getBillingVerificationDenial, getEntitlements, isTerminalBillingStatus } from '../server/_shared/entitlement-check';
import { hasCurrentEntitlementCoverage } from '../server/_shared/entitlement-coverage';
import {
  RATE_LIMIT_DEGRADED_HEADERS,
  checkScopedRateLimit,
  scopedTooManyRequestsResponse,
} from '../server/_shared/rate-limit';
import { getAlertRuleShapeViolation, isRuleEnabledIntent } from '../shared/alert-rule-shape';
import { ALERT_UPGRADE_URL, FREE_ALERT_CHANNELS } from '../shared/alert-capabilities';
import {
  decryptNotificationSecret,
  encryptNotificationSecret,
  isValidNotionId,
  refreshNotionOAuthToken,
  searchNotionTargets,
} from '../server/_shared/notion-oauth';
import { compareAndDeleteRedisKey } from '../server/_shared/redis';
import { timingSafeEqual } from '../server/_shared/internal-auth';

// Prefer explicit CONVEX_SITE_URL; fall back to deriving from CONVEX_URL (same pattern as notification-relay.cjs).
const CONVEX_SITE_URL =
  process.env.CONVEX_SITE_URL ??
  (process.env.CONVEX_URL ?? '').replace('.convex.cloud', '.convex.site');
const CONVEX_TENANT_RELAY_SECRET = process.env.CONVEX_TENANT_RELAY_SECRET ?? '';
const UPSTASH_URL = process.env.UPSTASH_REDIS_REST_URL ?? '';
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN ?? '';

// Per-user write budget for the POST mutations. 30/min is far above any
// settings-UI cadence (one action per click) and well under what a scripted
// caller needs to turn the relay or the welcome mailer into a spend lever.
export const NOTIFICATION_CHANNELS_WRITE_RATE_LIMIT = 30;
export const NOTIFICATION_CHANNELS_WRITE_RATE_SCOPE = 'notification-channels-write';
export const NOTIFICATION_CHANNELS_WRITE_RATE_WINDOW = '60 s' as const;

type NotificationChannelsDeps = {
  validateBearerToken: typeof validateBearerToken;
  getEntitlements: typeof getEntitlements;
  checkScopedRateLimit: typeof checkScopedRateLimit;
  fetch: typeof fetch;
  // Injected so the billing-denial capture is observable in tests. It cannot be
  // asserted through the real transport: api/_sentry-common.js's parseDsn()
  // returns early when process.env.NODE_TEST_CONTEXT is set (which node:test
  // always sets), so captureSilentError is a no-op under the test runner and
  // the whole branch below could be deleted with every case still green.
  captureSilentError: typeof captureSilentError;
};

function createDefaultNotificationChannelsDeps(): NotificationChannelsDeps {
  return {
    validateBearerToken,
    getEntitlements,
    checkScopedRateLimit,
    fetch: (...args) => globalThis.fetch(...args),
    captureSilentError,
  };
}

// Per-code dedup window for the billing-denial capture. The capture sits
// downstream of the entitlement cache (server/_shared/entitlement-check.ts
// serves a billing marker straight from Redis), so without this a Convex
// brownout emits one Sentry event per denied POST per affected user rather than
// one per incident. Module-level state is per-isolate, so this degrades with
// edge fan-out instead of scaling with traffic.
const DENIAL_CAPTURE_DEDUP_WINDOW_MS = 60_000;
const lastDenialCaptureAtByCode = new Map<string, number>();

function shouldCaptureDenial(code: string | null, now: number): boolean {
  // A lapse or a payment-failed pause is a confirmed terminal answer already
  // visible in Convex — eventing it would turn ordinary churn into a permanent
  // Sentry stream and bury the anomaly.
  if (!code || isTerminalBillingStatus(code)) return false;
  const last = lastDenialCaptureAtByCode.get(code);
  if (last !== undefined && now - last < DENIAL_CAPTURE_DEDUP_WINDOW_MS) return false;
  lastDenialCaptureAtByCode.set(code, now);
  return true;
}

/** Test-only reset so dedup state cannot leak between cases. */
export function __resetDenialCaptureDedupForTests(): void {
  lastDenialCaptureAtByCode.clear();
}

let notificationChannelsDeps = createDefaultNotificationChannelsDeps();

export function __setNotificationChannelsDepsForTests(
  overrides: Partial<NotificationChannelsDeps> | null,
): void {
  notificationChannelsDeps = overrides
    ? { ...createDefaultNotificationChannelsDeps(), ...overrides }
    : createDefaultNotificationChannelsDeps();
}

// 32 random bytes, base64url, with a recognisable prefix so a leaked value is
// easy to identify in logs and secret scanners.
function generateWebhookSigningSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const b64 = btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(''));
  return `whsec_${b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}

// AES-256-GCM encryption using Web Crypto (matches Node crypto.cjs decrypt format).
// Format stored: v1:<base64(iv[12] || tag[16] || ciphertext)>
async function encryptSlackWebhook(webhookUrl: string): Promise<string> {
  const rawKey = process.env.NOTIFICATION_ENCRYPTION_KEY;
  if (!rawKey) throw new Error('NOTIFICATION_ENCRYPTION_KEY not set');
  const keyBytes = Uint8Array.from(atob(rawKey), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(webhookUrl);
  const result = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, tagLength: 128 }, key, encoded));
  const ciphertext = result.slice(0, -16);
  const tag = result.slice(-16);
  const payload = new Uint8Array(12 + 16 + ciphertext.length);
  payload.set(iv, 0);
  payload.set(tag, 12);
  payload.set(ciphertext, 28);
  const binary = Array.from(payload, (b) => String.fromCharCode(b)).join('');
  return `v1:${btoa(binary)}`;
}

/**
 * Allow-list of push-service hosts. A PushSubscription's endpoint is assigned
 * by the browser's push platform, so constraining it is safe, and without the
 * constraint the relay's sendWebPush() would POST to any URL a PRO user
 * submits. Fail-closed: a browser on an unlisted push service is rejected
 * until the list widens.
 *
 * Source of truth: pushpad/known-push-services (built from ~200M real
 * subscriptions). jmt17.google.com is what Chromium issues by default on
 * every non-STABLE channel; android.googleapis.com serves older Chrome
 * subscriptions. The default port only, so a listed host can't be aimed at
 * another service on the same machine.
 *
 * The relay's web-push sends with legacy url.parse(), which disagrees with
 * WHATWG on `localhost%2epush.apple.com` and on hosts holding `{`, `'` or `;`.
 * Only a canonical endpoint with a letters-digits-hyphens host and no
 * userinfo parses the same in both. Browsers always emit those.
 */
const PUSH_SERVICE_HOSTS = new Set([
  'fcm.googleapis.com',
  'android.googleapis.com',
  'jmt17.google.com',
  'updates.push.services.mozilla.com',
]);
const PUSH_SERVICE_DOMAIN_SUFFIXES = ['.push.apple.com', '.notify.windows.com'];
const LDH_HOSTNAME = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;

function isAllowedPushEndpoint(endpoint: string, u: URL): boolean {
  if (u.href !== endpoint || u.port !== '' || u.username !== '' || u.password !== '') return false;
  if (!LDH_HOSTNAME.test(u.hostname)) return false;
  return PUSH_SERVICE_HOSTS.has(u.hostname)
    || PUSH_SERVICE_DOMAIN_SUFFIXES.some((suffix) => u.hostname.endsWith(suffix));
}

// Resolves true when the welcome event was queued. Failures are logged and
// captured, never thrown; send-test reads the result to report them.
async function publishWelcome(userId: string, channelType: string): Promise<boolean> {
  if (!UPSTASH_URL || !UPSTASH_TOKEN) {
    console.error('[notification-channels] publishWelcome: UPSTASH env vars missing — welcome not queued');
    return false;
  }
  const msg = JSON.stringify({ eventType: 'channel_welcome', userId, channelType });
  try {
    const res = await notificationChannelsDeps.fetch(
      `${UPSTASH_URL}/lpush/wm:events:queue/${encodeURIComponent(msg)}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${UPSTASH_TOKEN}`,
          'User-Agent': 'worldmonitor-edge/1.0',
        },
        signal: AbortSignal.timeout(5000),
      },
    );
    if (!res.ok) {
      throw new Error(`publishWelcome: Upstash LPUSH returned HTTP ${res.status}`);
    }
    return true;
  } catch (err) {
    console.error('[notification-channels] publishWelcome LPUSH failed:', (err as Error).message);
    await captureSilentError(err, {
      tags: { route: 'api/notification-channels', step: 'publish-welcome' },
      fingerprint: ['api/notification-channels', 'publish-welcome', err instanceof Error ? err.name : 'Error'],
    });
    return false;
  }
}

async function publishFlushHeld(userId: string, variant: string): Promise<void> {
  if (!UPSTASH_URL || !UPSTASH_TOKEN) return;
  const msg = JSON.stringify({ eventType: 'flush_quiet_held', userId, variant });
  try {
    await notificationChannelsDeps.fetch(`${UPSTASH_URL}/lpush/wm:events:queue/${encodeURIComponent(msg)}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, 'User-Agent': 'worldmonitor-edge/1.0' },
      signal: AbortSignal.timeout(5000),
    });
  } catch (err) {
    console.warn('[notification-channels] publishFlushHeld LPUSH failed:', (err as Error).message);
    // `level` (not the `severity` tag) is what buildEnvelope reads; without it
    // this warn-intent capture also shipped at error level.
    await captureSilentError(err, {
      level: 'warning',
      tags: { route: 'api/notification-channels', step: 'publish-flush-held', severity: 'warn' },
      fingerprint: ['api/notification-channels', 'publish-flush-held', err instanceof Error ? err.name : 'Error'],
    });
  }
}

/**
 * Same row-shape bounds Convex enforces in every alertRules writer
 * (shared/alert-rule-shape.ts), answered here as a 400 so an out-of-shape
 * rule never spends a relay round trip. The per-account row cap needs the
 * table, so Convex answers that one and its 400 passes through below.
 */
function alertRuleShapeError(
  body: { variant?: unknown; eventTypes?: unknown; channels?: unknown; orbitalSites?: unknown; reservoirAlert?: unknown },
  cors: Record<string, string>,
): Response | null {
  const violation = getAlertRuleShapeViolation({ variant: body.variant, eventTypes: body.eventTypes, channels: body.channels, orbitalSites: body.orbitalSites, reservoirAlert: body.reservoirAlert });
  return violation ? json({ error: violation.code, message: violation.message }, 400, cors) : null;
}

/** Relay 400/402 bodies carry a machine-readable code the client routes on; pass them through intact. */
async function relayValidationPassthrough(resp: Response, cors: Record<string, string>): Promise<Response | null> {
  if (resp.status !== 400 && resp.status !== 402) return null;
  const text = await resp.text().catch(() => '');
  let payload: unknown = { error: 'Validation failed' };
  if (text) {
    try { payload = JSON.parse(text); } catch { /* keep default */ }
  }
  return json(payload, resp.status, cors);
}

/**
 * A rule save's result from the relay (#10976): the stored `enabled`, and when
 * the save added the rule's first channel, whether alerts switched on or stayed
 * off and why. The settings panel renders the stored state from it.
 */
async function ruleSaveResult(resp: Response): Promise<Record<string, unknown>> {
  const body = await resp.json().catch(() => null) as { enabled?: unknown; firstChannel?: unknown; reason?: { code?: unknown; message?: unknown } } | null;
  if (typeof body?.enabled !== 'boolean') return {};
  const { code, message } = body.reason ?? {};
  return {
    enabled: body.enabled,
    ...(body.firstChannel === 'on' || body.firstChannel === 'held' ? { firstChannel: body.firstChannel } : {}),
    ...(typeof code === 'string' ? { reason: { code, message: typeof message === 'string' ? message : '' } } : {}),
  };
}

function json(body: unknown, status: number, cors: Record<string, string>, noCache = false): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...(noCache ? { 'Cache-Control': 'no-store' } : {}),
      ...cors,
    },
  });
}

const CONVEX_RELAY_TIMEOUT_MS = 15_000;

async function convexRelay(
  body: Record<string, unknown>,
  signal = AbortSignal.timeout(CONVEX_RELAY_TIMEOUT_MS),
): Promise<Response> {
  return notificationChannelsDeps.fetch(`${CONVEX_SITE_URL}/relay/notification-channels`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${CONVEX_TENANT_RELAY_SECRET}`,
      'User-Agent': 'worldmonitor-edge/1.0',
    },
    body: JSON.stringify(body),
    // Matches the 15s timeout api/customer-portal.ts and
    // api/create-checkout.ts already use for the same Convex host.
    // Without this, a hung relay call outlives the edge runtime's invocation
    // budget before the handler's own catch can run finish() to release the
    // idempotency lock this endpoint holds across the call — leaving retries
    // 409ing for its full 180s TTL (#5426).
    signal,
  });
}

type WelcomeRelayResult = {
  response: Response;
  durableWelcomeScheduling: boolean;
};

/**
 * Negotiate durable welcome scheduling before a first-connect mutation.
 *
 * Convex and Vercel deploy independently. New Convex only owns welcome
 * scheduling when the new edge explicitly opts in; old edge therefore keeps
 * its legacy publisher. New edge probes before opting in. An old Convex
 * deployment answers "Unknown action", so edge fails closed before sending a
 * mutation and releases the idempotency marker for retry. That short
 * availability tradeoff avoids both mixed-version duplicate welcomes and the
 * original timeout-after-commit ambiguity.
 */
async function convexRelayWithDurableWelcome(
  body: Record<string, unknown>,
): Promise<WelcomeRelayResult> {
  // One deadline covers both negotiation and mutation. Two independent 15s
  // waits can exceed the edge response-start budget before the handler reaches
  // finish() and releases its idempotency marker.
  const relaySignal = AbortSignal.timeout(CONVEX_RELAY_TIMEOUT_MS);
  const capability = await convexRelay({
    action: 'welcome-scheduling-capability',
    userId: body.userId,
  }, relaySignal);
  if (capability.ok) {
    const payload = await capability.json().catch(() => null) as {
      durableWelcomeScheduling?: boolean;
    } | null;
    if (payload?.durableWelcomeScheduling !== true) {
      throw new Error('Convex returned an invalid welcome scheduling capability response');
    }
    return {
      response: await convexRelay(
        { ...body, scheduleWelcome: true },
        relaySignal,
      ),
      durableWelcomeScheduling: true,
    };
  }

  const payload = await capability.clone().json().catch(() => null) as {
    error?: string;
  } | null;
  if (capability.status === 400 && payload?.error === 'Unknown action') {
    return {
      response: Response.json(
        { error: 'DURABLE_WELCOME_UNAVAILABLE' },
        { status: 503 },
      ),
      durableWelcomeScheduling: false,
    };
  }

  return { response: capability, durableWelcomeScheduling: false };
}

interface PostBody {
  action?: string;
  channelType?: string;
  email?: string;
  webhookEnvelope?: string;
  webhookLabel?: string;
  variant?: string;
  enabled?: boolean;
  enabledIntent?: unknown;
  eventTypes?: string[];
  sensitivity?: string;
  channels?: string[];
  // web_push subscription triple (Phase 6)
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
  // Optional ISO-3166 alpha-2 country-scope; relay re-validates + normalizes.
  countries?: string[];
  // Optional watchlist ticker-scope (#4922 U3); relay re-validates + normalizes.
  tickers?: string[];
  expectedWatchlistTickers?: string[];
  // Optional chokepoint-scope (#9217); Convex re-validates + normalizes.
  chokepoints?: string[];
  // Watched-site ids for the opt-in watched-site alerts; bounded by the shared rule shape.
  orbitalSites?: string[];
  // Reservoir level alert settings; bounded by the shared rule shape.
  reservoirAlert?: { reservoirs: string[]; belowPercent?: number; seasonalDrop?: boolean };
  seedCountriesFromFollowed?: boolean;
  // Notion destination & write mode configuration.
  notionTargetId?: string;
  notionTargetType?: string;
  notionTargetTitle?: string;
  notionTitleProperty?: string;
  notionWriteMode?: string;
  expectedLinkedAt?: number;
  cursor?: string;
  query?: string;
}

export default async function handler(req: Request, ctx: { waitUntil: (p: Promise<unknown>) => void }): Promise<Response> {
  const corsHeaders = getCorsHeaders(req) as Record<string, string>;

  if (req.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        ...corsHeaders,
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, Idempotency-Key',
      },
    });
  }

  const authHeader = req.headers.get('Authorization') ?? '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  if (!token) return json({ error: 'Unauthorized' }, 401, corsHeaders);

  const session = await notificationChannelsDeps.validateBearerToken(token);
  if (!session.valid || !session.userId) return json({ error: 'Unauthorized' }, 401, corsHeaders);

  const idempotencyRequest = req.method === 'POST' ? req.clone() : null;

  if (!CONVEX_SITE_URL || !CONVEX_TENANT_RELAY_SECRET) {
    return json({ error: 'Service unavailable' }, 503, corsHeaders);
  }

  if (req.method === 'GET') {
    try {
      const resp = await convexRelay({ action: 'get', userId: session.userId });
      if (!resp.ok) {
        const errText = await resp.text();
        console.error('[notification-channels] GET relay error:', resp.status, errText);
        return json({ error: 'Failed to fetch' }, 500, corsHeaders);
      }
      const data = await resp.json();
      return json(data, 200, corsHeaders, true);
    } catch (err) {
      // AbortSignal.timeout(CONVEX_RELAY_TIMEOUT_MS) on the Convex relay
      // surfaces as TimeoutError / AbortError when the host is slow. The
      // handler already returns 500; downgrade the Sentry capture to warning
      // so one-shot relay timeouts stay queryable without drowning real bugs
      // (auth wiring, JSON parse, non-timeout fetch failures). Same gate as
      // api/miit-news and api/_relay (Sentry WORLDMONITOR-17N).
      console.error('[notification-channels] GET error:', err);
      const errName = err instanceof Error ? err.name : '';
      const isTransientTimeout = errName === 'AbortError' || errName === 'TimeoutError';
      captureSilentError(err, {
        tags: { route: 'api/notification-channels', method: 'GET' },
        extra: { handler: 'notification-channels', method: 'GET' },
        fingerprint: ['api/notification-channels', 'GET', err instanceof Error ? err.name : 'Error'],
        ctx,
        ...(isTransientTimeout ? { level: 'warning' } : {}),
      });
      return json({ error: 'Failed to fetch' }, 500, corsHeaders);
    }
  }

  if (req.method === 'POST') {
    // Entitlement posture for notification writes (#4273 rewrote the #5622
    // blanket gate): a billed row is NO LONGER required to pass this point.
    // A confirmed free account proceeds as a free-ladder caller — the Convex
    // mutations enforce the per-plan capability ladder themselves
    // (assertAlertCapabilities / assertChannelCapability) and answer
    // over-ladder writes with the structured 400/402 denials this handler
    // passes through intact. What still stops a caller here:
    //   - an entitlement the backend could not VERIFY (Convex 5xx, renewal
    //     re-check in flight) → the shared retryable 503 contract below;
    //   - the free-ladder prechecks for actions whose denial would otherwise
    //     be a late relay error or never reach Convex at all
    //     (create-pairing-token, over-ladder set-channel, send-test) →
    //     a clean 403 pro_required with an upgradeUrl.
    // The Clerk `role === 'pro'` allowance is still not honored for writes
    // (#5650 drew that line: delivery obligations on PAID rungs need the
    // billed row); a role-only account simply gets the free ladder like any
    // other tier-0 caller, and renderNotificationsSettings keys its UI off
    // the Convex entitlement snapshot, not the role.
    const ent = await notificationChannelsDeps.getEntitlements(session.userId);
    if (!hasCurrentEntitlementCoverage(ent) || ent.features.tier < 1) {
      // #5600: an entitlement the backend could not VERIFY (Convex 5xx/timeout,
      // or a renewal re-check in flight) is not a confirmed free user. Answer
      // it with the shared retryable contract — 503 + Retry-After +
      // X-Billing-Verification — the same way the gateway, widget-agent, and
      // MCP surfaces do, so the client can retry instead of rendering a
      // terminal "upgrade to Pro".
      //
      // Scope note: this does NOT cover the day-0 poisoned-marker cohort. That
      // one arrives as a plain tier-0 answer (no billingStatus, no
      // verificationUnavailable), so the helper returns null and the buyer
      // proceeds as a free-ladder caller (#4273) — bounded to
      // NOT_APPLICABLE_VERIFICATION_TTL_SECONDS by the other half of that fix,
      // after which the refreshed entitlement restores their paid ladder.
      // Making that state 503 instead would hand every never-subscribed free
      // user a retryable error in place of a working free tier.
      // A confirmed `subscription_lapsed` or `payment_failed` is NOT denied
      // here: the provider says paid access ended, so the account is a free
      // account and gets the free ladder like any other tier-0 caller. The
      // old terminal 403 left a churned subscriber unable to disable or delete
      // anything while the relay (#4273) began delivering their leftover
      // scoped rule.
      const rawBillingDenial = getBillingVerificationDenial(ent, corsHeaders, 1);
      const billingDenial = isTerminalBillingStatus(rawBillingDenial?.headers.get('X-Billing-Verification'))
        ? null
        : rawBillingDenial;
      if (billingDenial) {
        const code = billingDenial.headers.get('X-Billing-Verification');
        console.warn('[notification-channels] billing-verification denial', JSON.stringify({
          status: billingDenial.status,
          code,
          userId: session.userId,
        }));
        // Match this file's own convention (publishWelcome / publishFlushHeld
        // above): a console.warn alone is a Sentry breadcrumb, not an event, so
        // it would be invisible in exactly the way #5600's activation failures
        // were. Tagged so these group with the wizard-side captures.
        //
        // Transient states only, and at most one event per code per
        // DENIAL_CAPTURE_DEDUP_WINDOW_MS — see shouldCaptureDenial.
        //
        // `level: 'warning'` is load-bearing, not decorative: buildEnvelope in
        // api/_sentry-common.js derives the Sentry level ONLY from ctx.level and
        // defaults to 'error'. A `severity` TAG does not set it, so without this
        // an expected transient denial pages on-call at error level — the exact
        // "drowns real bugs in dashboards/alerting" outcome that file warns about.
        //
        // NOT awaited: makeCaptureSilentError registers ctx.waitUntil(promise)
        // (api/_sentry-common.js), so the capture is guaranteed to run without
        // holding the denial response open for its 2s transport timeout.
        if (shouldCaptureDenial(code, Date.now())) {
          void notificationChannelsDeps.captureSilentError(
            new Error(`notification-channels billing-verification denial: ${code}`),
            {
              level: 'warning',
              tags: {
                route: 'api/notification-channels',
                step: 'billing-verification-denial',
                code: code as string,
                severity: 'warn',
              },
              fingerprint: ['api/notification-channels', 'billing-verification-denial', 'Error'],
              ctx,
            },
          );
        }
        return billingDenial;
      }
      // #4273: a CONFIRMED free account is no longer turned away here — the
      // free alert ladder (critical-only, 3 countries, web push + email) is
      // written through the same relay, and the Convex capability gates
      // (convex/lib/alertCapabilities.ts) answer anything past the ladder
      // with a structured 402. Two cases still deny early: unverifiable
      // billing states (the retryable 503s handled above) and the per-action
      // prechecks below. A lapsed subscriber is a free caller (see above).
    }
    const callerIsFree = !hasCurrentEntitlementCoverage(ent) || ent.features.tier < 1;

    // Every accepted POST writes through the Convex relay and the durable
    // welcome path can send mail, so a signed-in Pro user must not be able to
    // drive either without bound. Per-user, after the Pro gate so the limiter
    // is not spent on callers the upsell already turns away. A limiter outage
    // fails closed like api/notify.ts: a retryable 503, never an open door.
    const scoped = await notificationChannelsDeps.checkScopedRateLimit(
      NOTIFICATION_CHANNELS_WRITE_RATE_SCOPE,
      NOTIFICATION_CHANNELS_WRITE_RATE_LIMIT,
      NOTIFICATION_CHANNELS_WRITE_RATE_WINDOW,
      session.userId,
    );
    if (scoped.degraded) {
      return json(
        { error: 'Rate-limit service temporarily unavailable' },
        503,
        { ...corsHeaders, ...RATE_LIMIT_DEGRADED_HEADERS },
      );
    }
    if (!scoped.allowed) {
      const shared = scopedTooManyRequestsResponse(scoped, NOTIFICATION_CHANNELS_WRITE_RATE_WINDOW, corsHeaders);
      return new Response(JSON.stringify({ error: 'RATE_LIMITED' }), {
        status: shared.status,
        headers: shared.headers,
      });
    }

    let body: PostBody;
    try {
      body = (await req.json()) as PostBody;
    } catch {
      return json({ error: 'Invalid JSON body' }, 400, corsHeaders);
    }

    const idempotencyKey = getIdempotencyKey(req);
    const idempotency = idempotencyKey
      ? await beginStandaloneIdempotency({
        request: idempotencyRequest ?? req,
        pathname: '/api/notification-channels',
        scope: `user:${session.userId}`,
        idempotencyKey,
        corsHeaders,
      })
      : null;
    if (
      idempotency &&
      idempotency.kind !== 'proceed' &&
      idempotency.kind !== 'disabled'
    ) {
      return idempotency.response;
    }
    const finish = (response: Response): Promise<Response> =>
      completeStandaloneIdempotency(idempotency, response);

    const { action } = body;

    // #4273 free-ladder prechecks: the two actions whose denial would
    // otherwise surface as a late Convex 402 mid-flow get the clean early
    // 403 the old blanket gate used to give, now with the specific rung
    // named. Everything else flows through; the Convex capability gates
    // answer over-ladder writes with a structured 402 the client routes on.
    if (callerIsFree) {
      const freeChannels = new Set<string>(FREE_ALERT_CHANNELS);
      if (action === 'create-pairing-token') {
        return finish(json({
          error: 'pro_required',
          reason: 'channel_not_in_plan',
          channel: 'telegram',
          message: 'Telegram delivery is available on the Pro plan.',
          upgradeUrl: ALERT_UPGRADE_URL,
        }, 403, corsHeaders));
      }
      if (action === 'set-channel' && typeof (body as { channelType?: unknown }).channelType === 'string'
        && !freeChannels.has((body as { channelType: string }).channelType)) {
        const channel = (body as { channelType: string }).channelType;
        return finish(json({
          error: 'pro_required',
          reason: 'channel_not_in_plan',
          channel,
          message: `The ${channel} channel is available on the Pro plan.`,
          upgradeUrl: ALERT_UPGRADE_URL,
        }, 403, corsHeaders));
      }
      // `send-test` never reaches Convex — the edge queues the welcome event
      // itself and the action only accepts paid channels (teams, notion).
      if (action === 'send-test') {
        const requestedChannel = body.channelType === 'notion' ? 'notion' : 'teams';
        return finish(json({
          error: 'pro_required',
          reason: 'channel_not_in_plan',
          channel: requestedChannel,
          message: `The ${requestedChannel} channel is available on the Pro plan.`,
          upgradeUrl: ALERT_UPGRADE_URL,
        }, 403, corsHeaders));
      }
      if (action === 'list-notion-targets' || action === 'set-notion-config') {
        return finish(json({
          error: 'pro_required',
          reason: 'channel_not_in_plan',
          channel: 'notion',
          message: 'The notion channel is available on the Pro plan.',
          upgradeUrl: ALERT_UPGRADE_URL,
        }, 403, corsHeaders));
      }
    }

    // session.userId is narrowed to string by the auth guard above, but
    // property narrowing does not flow into closures — capture it once.
    const welcomeUserId = session.userId;
    // Shared tail for the two durable-welcome mutations (set-channel,
    // set-web-push): map relay failures (503 deploy-window fail-closed vs
    // generic 500), then publish the legacy welcome only when Convex did not
    // acknowledge scheduling ownership. Requiring the mutation response to
    // re-acknowledge protects the success path even if Convex rolls back
    // between the capability probe and the mutation.
    const finishDurableWelcomeRelay = async (
      relay: WelcomeRelayResult,
      relayAction: string,
      welcomeChannelType: string,
      extra: Record<string, unknown> = {},
    ): Promise<Response> => {
      const resp = relay.response;
      if (!resp.ok) {
        console.error(`[notification-channels] POST ${relayAction} relay error:`, resp.status);
        // Capability denials (#4273) and other machine-readable 400/402
        // bodies must reach the client intact — a stale-paid edge cache can
        // let a pro-channel save through to Convex's gate, and swallowing
        // its 402 as `500 Operation failed` loses the upgrade reason
        // (Greptile P2). EMAIL_OWNERSHIP_REQUIRED rides the same passthrough.
        const passthrough = await relayValidationPassthrough(resp, corsHeaders);
        if (passthrough) return finish(passthrough);
        if (welcomeChannelType === 'email' && resp.status === 400) {
          const failure = await resp.json().catch(() => null);
          if (failure?.error === 'EMAIL_OWNERSHIP_REQUIRED') {
            return finish(json({ error: 'EMAIL_OWNERSHIP_REQUIRED' }, 400, corsHeaders));
          }
        }
        if (resp.status === 503) {
          return finish(json({ error: 'Service unavailable' }, 503, corsHeaders));
        }
        return finish(json({ error: 'Operation failed' }, 500, corsHeaders));
      }
      const result = await resp.json() as {
        isNew?: boolean;
        durableWelcomeScheduling?: boolean;
      };
      if (
        result.isNew &&
        (!relay.durableWelcomeScheduling ||
          result.durableWelcomeScheduling !== true)
      ) {
        ctx.waitUntil(publishWelcome(welcomeUserId, welcomeChannelType));
      }
      const okResponse = json({ ok: true, ...extra }, 200, corsHeaders);
      // A response carrying a signing secret is never cached for idempotent
      // replay: the cache would hold the plaintext secret in Redis, and a
      // later save rotates it, so a replay would hand back a dead secret.
      if ('signingSecret' in extra) return abandonStandaloneIdempotency(idempotency, okResponse);
      return finish(okResponse);
    };

    try {
      if (action === 'create-pairing-token') {
        const relayBody: Record<string, unknown> = { action: 'create-pairing-token', userId: session.userId };
        if (body.variant) relayBody.variant = body.variant;
        const resp = await convexRelay(relayBody);
        if (!resp.ok) {
          console.error('[notification-channels] POST create-pairing-token relay error:', resp.status);
          return finish(json({ error: 'Operation failed' }, 500, corsHeaders));
        }
        return finish(json(await resp.json(), 200, corsHeaders));
      }

      if (action === 'set-channel') {
        const { channelType, email, webhookEnvelope, webhookLabel } = body;
        if (!channelType) return finish(json({ error: 'channelType required' }, 400, corsHeaders));

        // Same predicate as the persist guard below (#7207): these two
        // conditions guarded the same variable with different tests
        // (truthiness here, definedness below), so webhookEnvelope: ''
        // skipped validation entirely and was encrypted + stored as a junk
        // channel config. The validator rejects empty/blank itself, so the
        // gap value now 400s instead of persisting.
        // A Teams channel posts only to a Microsoft Workflows webhook
        // (#9215). Checked before the generic guard so a missing URL and a
        // non-Microsoft host both fail here, before any DNS lookup.
        if (channelType === 'teams') {
          const teamsError = blockedTeamsWebhookUrlReason(webhookEnvelope ?? '');
          if (teamsError) return finish(json({ error: teamsError }, 400, corsHeaders));
        }
        if (webhookEnvelope !== undefined) {
          try {
            await assertNotificationWebhookRegistrationUrlSafe(webhookEnvelope);
          } catch (error) {
            const message = error instanceof Error ? error.message : 'Webhook URL is not allowed';
            return finish(json({ error: message }, 400, corsHeaders));
          }
        }

        const relayBody: Record<string, unknown> = { action: 'set-channel', userId: session.userId, channelType };
        if (email !== undefined) relayBody.email = email;
        if (webhookLabel !== undefined) relayBody.webhookLabel = String(webhookLabel).slice(0, 100);
        if (webhookEnvelope !== undefined) {
          try {
            relayBody.webhookEnvelope = await encryptSlackWebhook(webhookEnvelope);
          } catch {
            return finish(json({ error: 'Encryption unavailable' }, 503, corsHeaders));
          }
        }
        // Every webhook registration gets a fresh signing secret, so saving
        // the URL again is also how a customer rotates it. Only the encrypted
        // envelope is stored; the plaintext is returned once, in this response.
        let signingSecret: string | undefined;
        if (channelType === 'webhook') {
          signingSecret = generateWebhookSigningSecret();
          try {
            relayBody.webhookSecret = await encryptSlackWebhook(signingSecret);
          } catch {
            return finish(json({ error: 'Encryption unavailable' }, 503, corsHeaders));
          }
        }
        const relay = await convexRelayWithDurableWelcome(relayBody);
        return finishDurableWelcomeRelay(relay, 'set-channel', channelType, signingSecret ? { signingSecret } : {});
      }

      if (action === 'set-web-push') {
        const { endpoint, p256dh, auth, userAgent } = body;
        if (!endpoint || !p256dh || !auth) {
          return finish(json({ error: 'endpoint, p256dh, auth required' }, 400, corsHeaders));
        }
        // SSRF defence. The relay later POSTs to whatever endpoint we
        // persist here, so an unvalidated user-submitted URL is a
        // server-side-request primitive bounded only by the relay's
        // network egress. Browsers always produce endpoints at one
        // of a small set of push-service hosts (FCM, Mozilla, Apple,
        // Windows Notification Service); anything else is either an
        // exotic browser (rare) or an attack. Allow-list the known
        // hosts and reject everything else.
        try {
          const u = new URL(endpoint);
          if (u.protocol !== 'https:') {
            return finish(json({ error: 'endpoint must be https' }, 400, corsHeaders));
          }
          if (!isAllowedPushEndpoint(endpoint, u)) {
            return finish(json(
              { error: 'endpoint host is not a recognised push service' },
              400,
              corsHeaders,
            ));
          }
        } catch {
          return finish(json({ error: 'invalid endpoint' }, 400, corsHeaders));
        }
        const relay = await convexRelayWithDurableWelcome({
          action: 'set-web-push',
          userId: session.userId,
          endpoint,
          p256dh,
          auth,
          // Trim user agent; it's cosmetic for the settings UI, not identity.
          userAgent: typeof userAgent === 'string' ? userAgent.slice(0, 200) : undefined,
        });
        return finishDurableWelcomeRelay(relay, 'set-web-push', 'web_push');
      }

      // Re-send the connect notice to a connected channel so the user can check
      // delivery after editing their configuration. Same queue and relay path as
      // the first-connect welcome; the per-user write limit above bounds it.
      if (action === 'send-test') {
        const { channelType } = body;
        if (channelType !== 'teams' && channelType !== 'notion') {
          return finish(json({ error: 'Test send is not available for this channel' }, 400, corsHeaders));
        }
        if (channelType === 'notion') {
          const rawResp = await convexRelay({ action: 'get-notion-raw', userId: session.userId });
          if (!rawResp.ok) {
            console.error('[notification-channels] POST send-test notion check relay error:', rawResp.status);
            return finish(json({ error: 'Could not verify Notion configuration.' }, 502, corsHeaders));
          }
          const rawPayload = await rawResp.json().catch(() => null) as {
            channel?: { verified?: boolean; notionTargetId?: string } | null;
          } | null;
          if (!rawPayload || !Object.prototype.hasOwnProperty.call(rawPayload, 'channel')) {
            return finish(json({ error: 'Could not verify Notion configuration.' }, 502, corsHeaders));
          }
          const notionCh = rawPayload.channel;
          if (!notionCh) {
            return finish(json({ error: 'Notion is not connected.' }, 404, corsHeaders));
          }
          if (!notionCh.verified || !notionCh.notionTargetId) {
            return finish(json({ error: 'Choose a Notion destination page or database before sending a test.' }, 400, corsHeaders));
          }
        }
        if (!(await publishWelcome(session.userId, channelType))) {
          return finish(json({ error: 'The test message could not be queued. Please try again.' }, 503, corsHeaders));
        }
        return finish(json({ ok: true }, 200, corsHeaders));
      }

      if (action === 'list-notion-targets') {
        // One shared Edge deadline (20s) across read, refresh, persistence, and search so
        // we always release any lock and respond before Vercel Edge's 25s limit.
        const edgeDeadline = Date.now() + 20_000;
        const stepTimeoutMs = (capMs: number, reserveMs = 2500): number =>
          Math.min(capMs, edgeDeadline - Date.now() - reserveMs);
        const startCursor = typeof body.cursor === 'string' && body.cursor.trim()
          ? body.cursor.trim().slice(0, 200)
          : undefined;
        const searchQuery = typeof body.query === 'string' && body.query.trim()
          ? body.query.trim().slice(0, 100)
          : undefined;

        const initialReadMs = stepTimeoutMs(8000, 4000);
        const rawResp = await convexRelay(
          { action: 'get-notion-raw', userId: session.userId },
          AbortSignal.timeout(Math.max(1000, initialReadMs)),
        );
        if (!rawResp.ok) {
          console.error('[notification-channels] POST list-notion-targets relay error:', rawResp.status);
          return finish(json({ error: 'Could not load Notion connection.' }, 502, corsHeaders));
        }
        const rawPayload = await rawResp.json().catch(() => null) as {
          channel?: {
            tokenEnvelope?: string;
            refreshTokenEnvelope?: string;
            tokenExpiresAt?: number;
            linkedAt?: number;
            verified?: boolean;
          } | null;
        } | null;
        if (!rawPayload || !Object.prototype.hasOwnProperty.call(rawPayload, 'channel')) {
          return finish(json({ error: 'Could not load Notion connection.' }, 502, corsHeaders));
        }
        const ch = rawPayload.channel;
        if (!ch?.tokenEnvelope) {
          return finish(json({ error: 'Notion is not connected.' }, 404, corsHeaders));
        }
        const initialTokenEnvelope = ch.tokenEnvelope;

        let accessToken: string;
        try {
          accessToken = await decryptNotificationSecret(ch.tokenEnvelope);
        } catch {
          return finish(json({ error: 'Could not decrypt Notion credentials.' }, 500, corsHeaders));
        }

        type RefreshOutcome =
          | { ok: true; token: string }
          | { ok: false; transient: boolean; disconnected?: boolean };

        let activeLinkedAt = ch.linkedAt;

        const reloadConfirmedToken = async (): Promise<RefreshOutcome> => {
          const ms = stepTimeoutMs(4000, 2000);
          if (ms < 500) return { ok: false, transient: true };
          const reloadResp = await convexRelay(
            { action: 'get-notion-raw', userId: session.userId },
            AbortSignal.timeout(ms),
          );
          if (!reloadResp.ok) return { ok: false, transient: true };
          const reloaded = await reloadResp.json().catch(() => null) as { channel?: typeof ch | null } | null;
          if (!reloaded || !Object.prototype.hasOwnProperty.call(reloaded, 'channel')) {
            return { ok: false, transient: true };
          }
          const reloadedChannel = reloaded.channel;
          if (!reloadedChannel?.tokenEnvelope) {
            return { ok: false, transient: false, disconnected: true };
          }
          activeLinkedAt = reloadedChannel.linkedAt;
          try {
            return { ok: true, token: await decryptNotificationSecret(reloadedChannel.tokenEnvelope) };
          } catch {
            return { ok: false, transient: true };
          }
        };

        const tryRefresh = async (): Promise<RefreshOutcome> => {
          const clientId = process.env.NOTION_CLIENT_ID ?? '';
          const clientSecret = process.env.NOTION_CLIENT_SECRET ?? '';
          if (!ch.refreshTokenEnvelope || !clientId || !clientSecret || typeof ch.linkedAt !== 'number') {
            return { ok: false, transient: false };
          }
          // Require enough remaining Edge budget to reload, rotate, persist, and release the lock.
          if (edgeDeadline - Date.now() < 6000) {
            return { ok: false, transient: true };
          }
          const lockKey = `wm:notion:refresh-lock:${session.userId}`;
          const lockVal = crypto.randomUUID();
          let acquired = false;
          if (UPSTASH_URL && UPSTASH_TOKEN) {
            const lockTimeout = stepTimeoutMs(2500, 4000);
            if (lockTimeout < 500) return { ok: false, transient: true };
            const lockRes = await notificationChannelsDeps.fetch(`${UPSTASH_URL}/pipeline`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${UPSTASH_TOKEN}`,
                'Content-Type': 'application/json',
                'User-Agent': 'worldmonitor-edge/1.0',
              },
              // 45s lease covers worst-case reload + Notion token refresh + Convex save with margin.
              body: JSON.stringify([['SET', lockKey, lockVal, 'NX', 'EX', '45']]),
              signal: AbortSignal.timeout(lockTimeout),
            }).catch(() => null);
            const lockBody = lockRes?.ok ? await lockRes.json().catch(() => null) : null;
            acquired = Array.isArray(lockBody) && lockBody[0]?.result === 'OK';
            if (!acquired) return { ok: false, transient: true };
          }
          try {
            // Re-read credentials after acquiring the lock so we reuse tokens
            // rotated by a concurrent worker instead of submitting a stale refresh_token.
            const reloadTimeout = stepTimeoutMs(4000, 3500);
            if (reloadTimeout < 500) return { ok: false, transient: true };
            const reloadResp = await convexRelay(
              { action: 'get-notion-raw', userId: session.userId },
              AbortSignal.timeout(reloadTimeout),
            );
            if (!reloadResp.ok) {
              return { ok: false, transient: true };
            }
            const reloaded = await reloadResp.json().catch(() => null) as { channel?: typeof ch | null } | null;
            if (!reloaded || !Object.prototype.hasOwnProperty.call(reloaded, 'channel')) {
              return { ok: false, transient: true };
            }
            const reloadedChannel = reloaded.channel;
            if (!reloadedChannel?.tokenEnvelope) {
              return { ok: false, transient: false, disconnected: true };
            }
            const latest = reloadedChannel;
            activeLinkedAt = latest.linkedAt;
            if (!(await timingSafeEqual(reloadedChannel.tokenEnvelope, initialTokenEnvelope))) {
              try {
                return { ok: true, token: await decryptNotificationSecret(reloadedChannel.tokenEnvelope) };
              } catch {
                return { ok: false, transient: true };
              }
            }
            if (!latest.refreshTokenEnvelope || typeof latest.linkedAt !== 'number') {
              return { ok: false, transient: false };
            }
            let refreshToken: string;
            try {
              refreshToken = await decryptNotificationSecret(latest.refreshTokenEnvelope);
            } catch {
              return { ok: false, transient: false };
            }
            const refreshTimeout = stepTimeoutMs(7000, 4500);
            if (refreshTimeout < 1000) return { ok: false, transient: true };
            const refreshed = await refreshNotionOAuthToken({
              refreshToken,
              clientId,
              clientSecret,
              fetchImpl: notificationChannelsDeps.fetch,
              timeoutMs: refreshTimeout,
            });
            if (!refreshed.ok || !refreshed.accessToken) {
              const permanent = refreshed.status === 401 || refreshed.status === 403
                || (refreshed.status === 400 && (refreshed.errorCode === 'invalid_grant' || refreshed.errorCode === 'unauthorized_client'));
              return { ok: false, transient: !permanent };
            }
            const nextTokenEnvelope = await encryptNotificationSecret(refreshed.accessToken);
            const nextRefreshEnvelope = refreshed.refreshToken
              ? await encryptNotificationSecret(refreshed.refreshToken)
              : undefined;
            const saveTimeout = Math.max(2000, stepTimeoutMs(4500, 1500));
            const saveResp = await convexRelay({
              action: 'update-notion-tokens',
              userId: session.userId,
              expectedLinkedAt: latest.linkedAt,
              expectedTokenEnvelope: latest.tokenEnvelope,
              tokenEnvelope: nextTokenEnvelope,
              ...(nextRefreshEnvelope ? { refreshTokenEnvelope: nextRefreshEnvelope } : {}),
              ...(refreshed.expiresAt !== undefined ? { tokenExpiresAt: refreshed.expiresAt } : {}),
            }, AbortSignal.timeout(saveTimeout));
            const saveBody = saveResp.ok
              ? await saveResp.json().catch(() => null) as { ok?: unknown; updated?: unknown } | null
              : null;
            if (!saveResp.ok || saveBody?.ok !== true) {
              console.error('[notification-channels] failed to persist refreshed Notion tokens:', saveResp.status);
              return { ok: false, transient: true };
            }
            if (saveBody.updated !== true) {
              // The user disconnected/reconnected Notion or another worker rotated tokens first.
              return reloadConfirmedToken();
            }
            return { ok: true, token: refreshed.accessToken };
          } finally {
            if (acquired) {
              await compareAndDeleteRedisKey(lockKey, lockVal, true).catch(() => {});
            }
          }
        };

        let refreshOutcome: RefreshOutcome | null = null;
        let usedRefreshedToken = false;
        if (typeof ch.tokenExpiresAt === 'number' && Date.now() >= ch.tokenExpiresAt - 60_000) {
          refreshOutcome = await tryRefresh();
          if (refreshOutcome.ok) {
            accessToken = refreshOutcome.token;
            usedRefreshedToken = true;
          } else if (refreshOutcome.disconnected) {
            return finish(json({ error: 'Notion is not connected.' }, 404, corsHeaders));
          }
        }

        const remainingBudget = (): number => Math.min(12_000, edgeDeadline - Date.now());
        if (remainingBudget() < 1000) {
          return finish(json({ error: 'Notion took too long to respond. Please try again.' }, 503, corsHeaders));
        }
        const searchOpts = () => ({
          ...(startCursor ? { startCursor } : {}),
          ...(searchQuery ? { query: searchQuery } : {}),
          totalBudgetMs: Math.max(1000, remainingBudget()),
        });
        let search = await searchNotionTargets(accessToken, notificationChannelsDeps.fetch, undefined, searchOpts());
        if (!search.ok && search.status === 401) {
          if (!refreshOutcome) {
            refreshOutcome = await tryRefresh();
          }
          if (refreshOutcome.ok && !usedRefreshedToken) {
            if (remainingBudget() < 1000) {
              return finish(json({ error: 'Notion authorization refreshed. Please try again.' }, 503, corsHeaders));
            }
            search = await searchNotionTargets(refreshOutcome.token, notificationChannelsDeps.fetch, undefined, searchOpts());
          } else if (!refreshOutcome.ok && refreshOutcome.disconnected) {
            return finish(json({ error: 'Notion is not connected.' }, 404, corsHeaders));
          } else if (!refreshOutcome.ok && refreshOutcome.transient) {
            return finish(json(
              { error: 'Notion authorization is refreshing. Please try again in a moment.' },
              503,
              corsHeaders,
            ));
          }
        }
        if (!search.ok) {
          const msg = search.status === 401 || search.status === 403
            ? 'Notion authorization expired or was revoked. Remove and reconnect Notion.'
            : 'Could not list pages from Notion. Please try again.';
          return finish(json({ error: msg }, search.status === 401 || search.status === 403 ? 401 : 502, corsHeaders));
        }
        return finish(json({
          targets: search.targets,
          hasMore: Boolean(search.hasMore),
          ...(search.nextCursor ? { nextCursor: search.nextCursor } : {}),
          ...(typeof activeLinkedAt === 'number' ? { linkedAt: activeLinkedAt } : {}),
        }, 200, corsHeaders));
      }

      if (action === 'set-notion-config') {
        const { notionTargetId, notionTargetType, notionTargetTitle, notionTitleProperty, notionWriteMode, expectedLinkedAt } = body;
        if (!isValidNotionId(notionTargetId)) {
          return finish(json({ error: 'Choose a valid Notion page or database.' }, 400, corsHeaders));
        }
        if (notionTargetType !== 'page' && notionTargetType !== 'data_source') {
          return finish(json({ error: 'Invalid Notion destination type.' }, 400, corsHeaders));
        }
        if (notionWriteMode !== 'create_page' && notionWriteMode !== 'update_latest_brief') {
          return finish(json({ error: 'Invalid Notion write mode.' }, 400, corsHeaders));
        }
        const safeTitle = typeof notionTargetTitle === 'string' && notionTargetTitle.trim()
          ? notionTargetTitle.trim().slice(0, 200)
          : undefined;
        const safeTitleProp = notionTargetType === 'data_source'
          && typeof notionTitleProperty === 'string' && notionTitleProperty.trim()
          ? notionTitleProperty.trim().slice(0, 100)
          : undefined;
        const safeExpectedLinkedAt = typeof expectedLinkedAt === 'number' && Number.isFinite(expectedLinkedAt)
          ? expectedLinkedAt
          : undefined;
        const resp = await convexRelay({
          action: 'set-notion-config',
          userId: session.userId,
          ...(safeExpectedLinkedAt !== undefined ? { expectedLinkedAt: safeExpectedLinkedAt } : {}),
          notionTargetId: notionTargetId.trim(),
          notionTargetType,
          ...(safeTitle ? { notionTargetTitle: safeTitle } : {}),
          ...(safeTitleProp ? { notionTitleProperty: safeTitleProp } : {}),
          notionWriteMode,
        });
        if (!resp.ok) {
          const passthrough = await relayValidationPassthrough(resp, corsHeaders);
          if (passthrough) return finish(passthrough);
          if (resp.status === 404) {
            return finish(json({ error: 'Notion is not connected.' }, 404, corsHeaders));
          }
          if (resp.status === 409) {
            return finish(json(
              { error: 'Notion connection changed. Reloading destinations.', code: 'NOTION_CONNECTION_CHANGED' },
              409,
              corsHeaders,
            ));
          }
          console.error('[notification-channels] POST set-notion-config relay error:', resp.status);
          return finish(json({ error: 'Could not save Notion settings.' }, 500, corsHeaders));
        }
        return finish(json({ ok: true }, 200, corsHeaders));
      }

      if (action === 'delete-channel') {
        const { channelType } = body;
        if (!channelType) return finish(json({ error: 'channelType required' }, 400, corsHeaders));
        const resp = await convexRelay({ action: 'delete-channel', userId: session.userId, channelType });
        if (!resp.ok) {
          console.error('[notification-channels] POST delete-channel relay error:', resp.status);
          return finish(json({ error: 'Operation failed' }, 500, corsHeaders));
        }
        return finish(json({ ok: true }, 200, corsHeaders));
      }

      if (action === 'set-alert-rules') {
        const { variant, enabled, enabledIntent, eventTypes, sensitivity, channels, aiDigestEnabled, countries, tickers, chokepoints, orbitalSites, reservoirAlert } = body;
        const shapeError = alertRuleShapeError({ variant, eventTypes, channels, orbitalSites, reservoirAlert }, corsHeaders);
        if (shapeError) return finish(shapeError);
        if (enabledIntent !== undefined && !isRuleEnabledIntent(enabledIntent)) {
          return finish(json({ error: 'ENABLED_INTENT_INVALID', message: 'enabledIntent must be "keep" or "connect"' }, 400, corsHeaders));
        }
        if (tickers !== undefined && !Array.isArray(tickers)) {
          return finish(json({ error: 'TICKERS_MUST_BE_ARRAY' }, 400, corsHeaders));
        }
        if (chokepoints !== undefined && !Array.isArray(chokepoints)) {
          return finish(json({ error: 'CHOKEPOINTS_MUST_BE_ARRAY' }, 400, corsHeaders));
        }
        const resp = await convexRelay({
          action: 'set-alert-rules',
          userId: session.userId,
          variant,
          enabled,
          enabledIntent,
          eventTypes,
          sensitivity,
          channels,
          aiDigestEnabled,
          countries,
          tickers,
          chokepoints,
          orbitalSites,
          reservoirAlert,
        });
        if (!resp.ok) {
          // A 400 carries a structured validation code (TICKERS_LIMIT_EXCEEDED /
          // COUNTRIES_LIMIT_EXCEEDED / RULE_LIMIT_EXCEEDED); 402 is the paywall
          // (PRO_REQUIRED). Pass both through with body intact so the client
          // renders the real reason instead of a generic toast — mirrors
          // set-notification-config below.
          const passthrough = await relayValidationPassthrough(resp, corsHeaders);
          if (passthrough) return finish(passthrough);
          console.error('[notification-channels] POST set-alert-rules relay error:', resp.status);
          return finish(json({ error: 'Operation failed' }, 500, corsHeaders));
        }
        return finish(json({ ok: true, ...(await ruleSaveResult(resp)) }, 200, corsHeaders));
      }

      if (action === 'set-quiet-hours') {
        const VALID_OVERRIDE = new Set(['critical_only', 'silence_all', 'batch_on_wake']);
        const { variant, quietHoursEnabled, quietHoursStart, quietHoursEnd, quietHoursTimezone, quietHoursOverride, countries } = body;
        if (!variant || quietHoursEnabled === undefined) {
          return finish(json({ error: 'variant and quietHoursEnabled required' }, 400, corsHeaders));
        }
        const shapeError = alertRuleShapeError({ variant }, corsHeaders);
        if (shapeError) return finish(shapeError);
        if (quietHoursOverride !== undefined && !VALID_OVERRIDE.has(quietHoursOverride)) {
          return finish(json({ error: 'invalid quietHoursOverride' }, 400, corsHeaders));
        }
        const resp = await convexRelay({
          action: 'set-quiet-hours',
          userId: session.userId,
          variant,
          quietHoursEnabled,
          quietHoursStart,
          quietHoursEnd,
          quietHoursTimezone,
          quietHoursOverride,
          countries,
        });
        if (!resp.ok) {
          const passthrough = await relayValidationPassthrough(resp, corsHeaders);
          if (passthrough) return finish(passthrough);
          console.error('[notification-channels] POST set-quiet-hours relay error:', resp.status);
          return finish(json({ error: 'Operation failed' }, 500, corsHeaders));
        }
        // If quiet hours were disabled or override changed away from batch_on_wake,
        // flush any held events so they're delivered rather than expiring silently.
        // An omitted override keeps the stored one, so it abandons nothing.
        const abandonsBatch = !quietHoursEnabled
          || (quietHoursOverride !== undefined && quietHoursOverride !== 'batch_on_wake');
        if (abandonsBatch) ctx.waitUntil(publishFlushHeld(session.userId, variant));
        return finish(json({ ok: true }, 200, corsHeaders));
      }

      if (action === 'set-digest-settings') {
        const VALID_DIGEST_MODE = new Set(['realtime', 'daily', 'twice_daily', 'weekly']);
        const { variant, digestMode, digestHour, digestTimezone, countries } = body;
        if (!variant || !digestMode || !VALID_DIGEST_MODE.has(digestMode)) {
          return finish(json({ error: 'variant and valid digestMode required' }, 400, corsHeaders));
        }
        const shapeError = alertRuleShapeError({ variant }, corsHeaders);
        if (shapeError) return finish(shapeError);
        const resp = await convexRelay({
          action: 'set-digest-settings',
          userId: session.userId,
          variant,
          digestMode,
          digestHour,
          digestTimezone,
          countries,
        });
        if (!resp.ok) {
          const passthrough = await relayValidationPassthrough(resp, corsHeaders);
          if (passthrough) return finish(passthrough);
          console.error('[notification-channels] POST set-digest-settings relay error:', resp.status);
          return finish(json({ error: 'Operation failed' }, 500, corsHeaders));
        }
        return finish(json({ ok: true }, 200, corsHeaders));
      }

      if (action === 'sync-watchlist-tickers') {
        const { variant, tickers, expectedWatchlistTickers } = body;
        if (!variant) return finish(json({ error: 'variant required' }, 400, corsHeaders));
        const shapeError = alertRuleShapeError({ variant }, corsHeaders);
        if (shapeError) return finish(shapeError);
        if (!Array.isArray(tickers) || tickers.some((ticker) => typeof ticker !== 'string')
          || (expectedWatchlistTickers !== undefined && (!Array.isArray(expectedWatchlistTickers)
            || expectedWatchlistTickers.some((ticker) => typeof ticker !== 'string')))) {
          return finish(json({ error: 'WATCHLIST_TICKER_SYNC_INVALID' }, 400, corsHeaders));
        }
        const resp = await convexRelay({ action, userId: session.userId, variant, tickers, expectedWatchlistTickers });
        if (!resp.ok) {
          return finish(await relayValidationPassthrough(resp, corsHeaders) ?? json({ error: 'Operation failed' }, 500, corsHeaders));
        }
        // The rule's stored scope after the call, or null without an opted-in rule.
        const relayed = await resp.json().catch(() => null) as { tickers?: unknown } | null;
        const stored = Array.isArray(relayed?.tickers) && relayed.tickers.every((ticker) => typeof ticker === 'string')
          ? relayed.tickers : null;
        return finish(json({ ok: true, tickers: stored }, 200, corsHeaders));
      }

      // Atomic update of (digestMode, sensitivity) and any subset of the alert-rule
      // fields. The UI's delivery-mode change flow uses this to avoid the two-call
      // race against the cross-field validator.
      // Critical: 400 responses from the relay must pass through with their body
      // intact so the client can render INCOMPATIBLE_DELIVERY helper text.
      // See docs/archive/plans/forbid-realtime-all-events.md §1f.
      if (action === 'set-notification-config') {
        const VALID_SENSITIVITY = new Set(['all', 'high', 'critical']);
        const VALID_DIGEST_MODE = new Set(['realtime', 'daily', 'twice_daily', 'weekly']);
        const { variant, enabled, enabledIntent, eventTypes, sensitivity, channels, aiDigestEnabled, digestMode, digestHour, digestTimezone, countries, tickers, chokepoints, orbitalSites, reservoirAlert, seedCountriesFromFollowed } = body;
        if (!variant) return finish(json({ error: 'variant required' }, 400, corsHeaders));
        const shapeError = alertRuleShapeError({ variant, eventTypes, channels, orbitalSites, reservoirAlert }, corsHeaders);
        if (shapeError) return finish(shapeError);
        if (enabledIntent !== undefined && !isRuleEnabledIntent(enabledIntent)) {
          return finish(json({ error: 'ENABLED_INTENT_INVALID', message: 'enabledIntent must be "keep" or "connect"' }, 400, corsHeaders));
        }
        if (sensitivity !== undefined && !VALID_SENSITIVITY.has(sensitivity)) {
          return finish(json({ error: 'invalid sensitivity' }, 400, corsHeaders));
        }
        if (digestMode !== undefined && !VALID_DIGEST_MODE.has(digestMode)) {
          return finish(json({ error: 'invalid digestMode' }, 400, corsHeaders));
        }
        if (countries !== undefined && !Array.isArray(countries)) {
          return finish(json({ error: 'COUNTRIES_MUST_BE_ARRAY' }, 400, corsHeaders));
        }
        if (tickers !== undefined && !Array.isArray(tickers)) {
          return finish(json({ error: 'TICKERS_MUST_BE_ARRAY' }, 400, corsHeaders));
        }
        if (chokepoints !== undefined && !Array.isArray(chokepoints)) {
          return finish(json({ error: 'CHOKEPOINTS_MUST_BE_ARRAY' }, 400, corsHeaders));
        }
        const resp = await convexRelay({
          action: 'set-notification-config',
          userId: session.userId,
          variant,
          enabled,
          enabledIntent,
          eventTypes,
          sensitivity,
          channels,
          aiDigestEnabled,
          digestMode,
          digestHour,
          digestTimezone,
          countries,
          tickers,
          chokepoints,
          orbitalSites,
          reservoirAlert,
          ...(seedCountriesFromFollowed === true ? { seedCountriesFromFollowed: true } : {}),
        });
        if (!resp.ok) {
          // 400 from convex/http means user-facing validation failure (e.g.
          // INCOMPATIBLE_DELIVERY). 402 means paywall (PRO_REQUIRED). Both
          // must pass through with body intact so the client renders the
          // real reason — inline helper text for 400, upgrade-flow modal
          // for 402 — instead of a generic toast.
          const passthrough = await relayValidationPassthrough(resp, corsHeaders);
          if (passthrough) return finish(passthrough);
          console.error('[notification-channels] POST set-notification-config relay error:', resp.status);
          return finish(json({ error: 'Operation failed' }, 500, corsHeaders));
        }
        return finish(json({ ok: true, ...(await ruleSaveResult(resp)) }, 200, corsHeaders));
      }

      return finish(json({ error: 'Unknown action' }, 400, corsHeaders));
    } catch (err) {
      // Same AbortSignal.timeout gate as GET — see comment there.
      console.error('[notification-channels] POST error:', err);
      const errName = err instanceof Error ? err.name : '';
      const isTransientTimeout = errName === 'AbortError' || errName === 'TimeoutError';
      captureSilentError(err, {
        tags: { route: 'api/notification-channels', method: 'POST' },
        extra: { handler: 'notification-channels', method: 'POST' },
        fingerprint: ['api/notification-channels', 'POST', err instanceof Error ? err.name : 'Error'],
        ctx,
        ...(isTransientTimeout ? { level: 'warning' } : {}),
      });
      return finish(json({ error: 'Operation failed' }, 500, corsHeaders));
    }
  }

  return json({ error: 'Method not allowed' }, 405, { ...corsHeaders, Allow: 'GET, POST, OPTIONS' });
}
