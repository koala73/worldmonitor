import { getClerkToken, getCurrentClerkUser } from '@/services/clerk';
import {
  getWatchlistAlertScope,
  normalizeWatchlistAlertTickers,
  sameWatchlistAlertTickers,
  type MarketWatchlistPreferences,
} from '@/services/market-watchlist';
import {
  billingVerificationRetryDelayMs,
  readBillingVerificationCode,
} from '@/services/billing-retry';
import { SITE_VARIANT } from '@/config/variant';
import { SerializedAsyncQueue } from '@/utils/serialized-async-queue';
import type { ReservoirAlertSettings, RuleEnabledIntent, RuleSaveResult } from '../../shared/alert-rule-shape';

export type ChannelType = 'telegram' | 'slack' | 'email' | 'discord' | 'teams' | 'notion' | 'webhook' | 'web_push';
export type NotionWriteMode = 'create_page' | 'update_latest_brief';
export type Sensitivity = 'all' | 'high' | 'critical';
export type QuietHoursOverride = 'critical_only' | 'silence_all' | 'batch_on_wake';
export type DigestMode = 'realtime' | 'daily' | 'twice_daily' | 'weekly';

export interface NotionTargetOption {
  id: string;
  type: 'page' | 'data_source';
  title: string;
  titleProperty?: string;
  url?: string;
}

export interface NotionTargetListResult {
  targets: NotionTargetOption[];
  hasMore: boolean;
  nextCursor?: string;
  linkedAt?: number;
}

export class NotionConnectionChangedError extends Error {
  constructor(message = 'Notion connection changed. Reloading destinations.') {
    super(message);
    this.name = 'NotionConnectionChangedError';
  }
}

export interface NotificationChannel {
  channelType: ChannelType;
  verified: boolean;
  linkedAt: number;
  deliveryFailure?: { count: number; firstFailedAt: number; lastError: string; disabledAt?: number };
  chatId?: string;
  email?: string;
  slackChannelName?: string;
  slackTeamName?: string;
  slackConfigurationUrl?: string;
  notionWorkspaceName?: string;
  notionTargetId?: string;
  notionTargetType?: 'page' | 'data_source';
  notionTargetTitle?: string;
  notionTitleProperty?: string;
  notionWriteMode?: NotionWriteMode;
  webhookLabel?: string;
  /** True when deliveries carry an X-WM-Signature (channel has a signing secret). */
  webhookSigned?: boolean;
  // web_push identity fields
  endpoint?: string;
  p256dh?: string;
  auth?: string;
  userAgent?: string;
}

export interface AlertRule {
  variant: string;
  enabled: boolean;
  eventTypes: string[];
  sensitivity: Sensitivity;
  channels: ChannelType[];
  quietHoursEnabled?: boolean;
  quietHoursStart?: number;
  quietHoursEnd?: number;
  quietHoursTimezone?: string;
  quietHoursOverride?: QuietHoursOverride;
  digestMode?: DigestMode;
  digestHour?: number;
  digestTimezone?: string;
  aiDigestEnabled?: boolean;
  // Optional country-scope (ISO-3166 alpha-2). Empty/absent → all countries.
  countries?: string[];
  // Optional watchlist ticker-scope (#4922 U3). OPT-IN scoped, unlike
  // countries: empty/absent → NO watchlist_story_alert delivery.
  tickers?: string[];
  // Optional chokepoint-scope for the opt-in chokepoint_disruption event
  // (#9217). Empty/absent → every chokepoint.
  chokepoints?: string[];
  // Watched-site ids for the opt-in watched-site alerts. Empty/absent → none.
  orbitalSites?: string[];
  // Opt-in reservoir level alert: the reservoirs followed and the criteria. Empty/absent → none.
  reservoirAlert?: ReservoirAlertSettings;
}

export interface ChannelsData {
  channels: NotificationChannel[];
  alertRules: AlertRule[];
}

// ---------------------------------------------------------------------------
// Retryable billing-verification denials (#5622)
// ---------------------------------------------------------------------------
//
// The decision itself now lives in src/services/billing-retry.ts so the premium
// RPC surface shares it verbatim (#6483) — the gateway emits this same 503 on
// every tier-gated path, not just this endpoint. Re-exported because
// tests/notification-channels-billing-retry.test.mts pins the contract here.

export { billingVerificationRetryDelayMs } from '@/services/billing-retry';

function sleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort(): void {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('Aborted'));
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Seam for the retry tests. The real Clerk token fetch and `fetch` cannot be
 * driven from a unit test, and the retry decision is exactly the kind of wiring
 * that a source-level assertion can claim works while it does not.
 */
export interface NotificationChannelsClientDeps {
  getClerkToken: typeof getClerkToken;
  getCurrentClerkUser: typeof getCurrentClerkUser;
  fetch: typeof fetch;
  sleep: (ms: number, signal?: AbortSignal | null) => Promise<void>;
}

const defaultClientDeps = (): NotificationChannelsClientDeps => ({
  getClerkToken,
  getCurrentClerkUser,
  fetch: (...args) => globalThis.fetch(...args),
  sleep,
});

let clientDeps = defaultClientDeps();

export function __setNotificationChannelsClientDepsForTests(
  overrides: Partial<NotificationChannelsClientDeps> | null,
): void {
  clientDeps = overrides ? { ...defaultClientDeps(), ...overrides } : defaultClientDeps();
}

function assertExpectedAccount(expectedUserId?: string): void {
  if (expectedUserId && clientDeps.getCurrentClerkUser()?.id !== expectedUserId) {
    throw new Error('Authenticated account changed during notification setup');
  }
}

async function sendOnce(
  path: string,
  init?: RequestInit,
  expectedUserId?: string,
): Promise<Response> {
  assertExpectedAccount(expectedUserId);
  let token = await clientDeps.getClerkToken();
  if (!token) {
    console.warn('[authFetch] getClerkToken returned null, retrying in 2s...');
    await clientDeps.sleep(2000, init?.signal ?? null);
    token = await clientDeps.getClerkToken();
  }
  if (!token) throw new Error('Not authenticated (Clerk token null after retry)');
  // The token was resolved asynchronously. Re-check immediately before the
  // request so a modal opened by user A cannot write under user B's session.
  assertExpectedAccount(expectedUserId);
  return clientDeps.fetch(path, {
    ...init,
    headers: {
      ...(init?.headers ?? {}),
      Authorization: `Bearer ${token}`,
    },
  });
}

/**
 * Authenticated fetch with ONE bounded retry on a retryable
 * billing-verification 503 (#5622).
 *
 * Before this, every caller below threw `Error(\`... ${res.status}\`)` on any
 * non-2xx, so the 503 + Retry-After + X-Billing-Verification the server emits
 * for an unverifiable entitlement was inert on this surface — the day-0 Pro
 * activation wizard failed the step exactly as if the user had no subscription.
 * The retry is what makes the server-side contract observable behavior.
 *
 * Bounded on purpose: one extra attempt, only for the codes the server marks
 * retryable, only after waiting the delay it asked for. The retry re-derives the
 * Clerk token and re-asserts the expected account, so it cannot write under a
 * session that changed while we waited.
 *
 * Note this does NOT help the day-0 poisoned-marker cohort — that state is a
 * 403 by design (see api/notification-channels.ts), and no amount of retrying
 * should turn a clean upsell into a retry loop.
 *
 * `init.body` must be a re-sendable value (every caller here passes a string).
 * A stream body would be consumed by the first attempt.
 *
 * `waitSignal` cancels only the Retry-After WAIT, never a dispatched request.
 * That distinction is the whole point: a caller whose lifetime signal lands in
 * `init.signal` cancels the POST itself, and for the fire-and-forget setters
 * below that silently discards a write the user already made. Read paths pass
 * their signal in `init` (cancelling a stale read is desirable); write paths
 * pass it here instead, so closing the settings panel abandons the retry rather
 * than the mutation.
 */
async function authFetch(
  path: string,
  init?: RequestInit,
  expectedUserId?: string,
  waitSignal?: AbortSignal | null,
  perAttemptTimeoutMs?: number,
): Promise<Response> {
  // Pin the identity for the whole call, including the retry. `expectedUserId`
  // is opt-in and most callers in this file omit it (every setter reached from
  // src/services/notifications-settings.ts), which made assertExpectedAccount a
  // no-op for them. That was tolerable while a call was one round-trip; adding a
  // multi-second wait is not — an account switch during the wait would let the
  // retry write under the new session. Falling back to the session that was
  // current when the call started gives those callers the same protection the
  // activation wizard asks for explicitly.
  const pinnedUserId = expectedUserId ?? clientDeps.getCurrentClerkUser()?.id;
  const attemptInit = (): RequestInit | undefined => perAttemptTimeoutMs
    ? { ...init, signal: AbortSignal.timeout(perAttemptTimeoutMs) }
    : init;
  const first = await sendOnce(path, attemptInit(), pinnedUserId);
  if (first.status !== 503) return first;

  // No identity could be pinned — `getCurrentClerkUser()` is a synchronous
  // `clerkInstance?.user` read that never triggers a load, while
  // `getClerkToken()` above can itself initialise Clerk and succeed. So a call
  // landing in that window reaches here with `pinnedUserId === undefined`, and
  // `assertExpectedAccount(undefined)` is a no-op. Rather than retry with the
  // account check silently disabled — the exact protection the comment above
  // claims — decline the retry and let the caller surface the 503.
  if (pinnedUserId === undefined) return first;

  const delayMs = billingVerificationRetryDelayMs({
    status: first.status,
    code: await readBillingVerificationCode(first),
    retryAfterHeader: first.headers.get('Retry-After'),
  });
  if (delayMs === null) return first;

  await clientDeps.sleep(delayMs, waitSignal ?? init?.signal ?? null);
  return sendOnce(path, attemptInit(), pinnedUserId);
}

export async function getChannelsData(
  expectedUserId?: string,
  signal?: AbortSignal,
): Promise<ChannelsData> {
  const res = await authFetch(
    '/api/notification-channels',
    signal ? { signal } : undefined,
    expectedUserId,
  );
  if (!res.ok) throw new Error(`get channels: ${res.status}`);
  return res.json() as Promise<ChannelsData>;
}

export async function createPairingToken(
  signal?: AbortSignal,
): Promise<{ token: string; expiresAt: number }> {
  const res = await authFetch('/api/notification-channels', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'create-pairing-token', variant: SITE_VARIANT }),
    signal,
  });
  if (!res.ok) throw new Error(`create pairing token: ${res.status}`);
  return res.json();
}

/**
 * `signal` on the WRITE setters below (set-channel, delete-channel,
 * set-alert-rules, set-quiet-hours, set-digest-settings, set-notification-config)
 * abandons the Retry-After wait only — it never cancels a dispatched request.
 *
 * That is deliberately NOT what `signal` means on `getChannelsData` /
 * `createPairingToken`, where it aborts the fetch: cancelling a stale READ is
 * the point, while cancelling a write silently discards a setting the user
 * already changed. The settings panel passes its section-lifetime signal to
 * both, so the distinction has to live here rather than at the call site.
 *
 * `startSlackOAuth` / `startDiscordOAuth` keep the read semantics — they persist
 * nothing the user would miss, and abandoning a popup handoff on teardown is
 * correct.
 */
export async function setEmailChannel(
  email: string,
  expectedUserId?: string,
  signal?: AbortSignal,
): Promise<void> {
  const res = await authFetch('/api/notification-channels', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'set-channel', channelType: 'email', email }),
  }, expectedUserId, signal);
  if (!res.ok) {
    const failure = await res.json().catch(() => null);
    if (failure?.error === 'EMAIL_OWNERSHIP_REQUIRED') {
      throw new Error('Verify your account email, then try again.');
    }
    throw new Error('Could not connect email. Please try again.');
  }
}

export async function setWebhookChannel(
  webhookUrl: string,
  label?: string,
  signal?: AbortSignal,
): Promise<{ signingSecret: string | null }> {
  const res = await authFetch('/api/notification-channels', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'set-channel', channelType: 'webhook', webhookEnvelope: webhookUrl, webhookLabel: label }),
  }, undefined, signal);
  if (!res.ok) throw new Error(`set webhook channel: ${res.status}`);
  const data = await res.json().catch(() => null) as { signingSecret?: unknown } | null;
  return { signingSecret: typeof data?.signingSecret === 'string' ? data.signingSecret : null };
}

export interface ChannelOAuthLaunch {
  oauthUrl: string;
  browserBinding: { url: string; token: string };
}

export async function startSlackOAuth(signal?: AbortSignal): Promise<ChannelOAuthLaunch> {
  const res = await authFetch('/api/slack/oauth/start', { method: 'POST', signal });
  if (!res.ok) throw new Error(`slack oauth start: ${res.status}`);
  const data = await res.json() as ChannelOAuthLaunch;
  return data;
}

export async function startDiscordOAuth(signal?: AbortSignal): Promise<ChannelOAuthLaunch> {
  const res = await authFetch('/api/discord/oauth/start', { method: 'POST', signal });
  if (!res.ok) throw new Error(`discord oauth start: ${res.status}`);
  const data = await res.json() as ChannelOAuthLaunch;
  return data;
}

const notionConfigSaveQueue = new SerializedAsyncQueue();

export async function startNotionOAuth(signal?: AbortSignal): Promise<ChannelOAuthLaunch> {
  const res = await authFetch('/api/notion/oauth/start', { method: 'POST', signal });
  if (!res.ok) {
    throw new Error(await notionResponseErrorMessage(res, 'Could not start Notion connection. Please try again.'));
  }
  const data = await res.json() as ChannelOAuthLaunch;
  return data;
}

export async function listNotionTargets(
  signal?: AbortSignal,
  opts?: { cursor?: string; query?: string },
): Promise<NotionTargetListResult> {
  const res = await authFetch('/api/notification-channels', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'list-notion-targets',
      ...(opts?.cursor ? { cursor: opts.cursor } : {}),
      ...(opts?.query ? { query: opts.query } : {}),
    }),
    signal,
  });
  if (!res.ok) throw new Error(await notionResponseErrorMessage(res, 'Could not load Notion pages. Please try again.'));
  const data = await res.json().catch(() => null) as {
    targets?: unknown;
    hasMore?: unknown;
    nextCursor?: unknown;
    linkedAt?: unknown;
  } | null;
  return {
    targets: Array.isArray(data?.targets) ? (data.targets as NotionTargetOption[]) : [],
    hasMore: data?.hasMore === true,
    ...(typeof data?.nextCursor === 'string' && data.nextCursor ? { nextCursor: data.nextCursor } : {}),
    ...(typeof data?.linkedAt === 'number' && Number.isFinite(data.linkedAt) ? { linkedAt: data.linkedAt } : {}),
  };
}

export async function saveNotionConfig(
  config: {
    notionTargetId: string;
    notionTargetType: 'page' | 'data_source';
    notionTargetTitle?: string;
    notionTitleProperty?: string;
    notionWriteMode: NotionWriteMode;
    expectedLinkedAt?: number;
  },
  expectedUserIdOrSignal?: string | AbortSignal,
  maybeSignal?: AbortSignal,
): Promise<void> {
  const expectedUserId = typeof expectedUserIdOrSignal === 'string'
    ? expectedUserIdOrSignal
    : clientDeps.getCurrentClerkUser()?.id;
  const signal = expectedUserIdOrSignal instanceof AbortSignal ? expectedUserIdOrSignal : maybeSignal;
  await notionConfigSaveQueue.run(async () => {
    if (signal?.aborted) {
      throw signal.reason ?? new Error('Aborted');
    }
    const res = await authFetch('/api/notification-channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'set-notion-config', ...config }),
    }, expectedUserId, signal, 15_000);
    if (res.status === 409) {
      throw new NotionConnectionChangedError(
        await notionResponseErrorMessage(res, 'Notion connection changed. Reloading destinations.'),
      );
    }
    if (!res.ok) throw new Error(await notionResponseErrorMessage(res, 'Could not save Notion settings. Please try again.'));
  });
}

async function notionResponseErrorMessage(res: Response, fallback: string): Promise<string> {
  const failure = await res.json().catch(() => null) as { error?: unknown } | null;
  if ((res.status === 400 || res.status === 401 || res.status === 404 || res.status === 409 || res.status === 503)
    && typeof failure?.error === 'string' && failure.error) {
    return failure.error;
  }
  return fallback;
}

async function responseErrorMessage(res: Response, fallback: string): Promise<string> {
  const failure = await res.json().catch(() => null) as { error?: unknown } | null;
  return res.status === 400 && typeof failure?.error === 'string' && failure.error ? failure.error : fallback;
}

/** Microsoft Teams Workflows webhook (#9215). The gateway rejects non-Microsoft hosts with a 400 and a reason. */
export async function setTeamsChannel(
  webhookUrl: string,
  signal?: AbortSignal,
): Promise<void> {
  const res = await authFetch('/api/notification-channels', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'set-channel', channelType: 'teams', webhookEnvelope: webhookUrl }),
  }, undefined, signal);
  if (!res.ok) throw new Error(await responseErrorMessage(res, 'Could not connect Teams. Please try again.'));
}

/** Queue a test notification to a connected channel (Teams or Notion). */
export async function sendChannelTest(
  channelType: 'teams' | 'notion',
  signal?: AbortSignal,
): Promise<void> {
  const res = await authFetch('/api/notification-channels', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'send-test', channelType }),
  }, undefined, signal);
  if (!res.ok) throw new Error(await responseErrorMessage(res, 'Could not send a test message. Please try again.'));
}

export async function deleteChannel(
  channelType: ChannelType,
  signal?: AbortSignal,
): Promise<void> {
  const res = await authFetch('/api/notification-channels', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'delete-channel', channelType }),
  }, undefined, signal);
  if (!res.ok) throw new Error(`delete channel: ${res.status}`);
}

/** A rule save. With `enabledIntent` the server decides `enabled` (#10976). */
export type AlertRuleSave = AlertRule & { enabledIntent?: RuleEnabledIntent };

export async function saveAlertRules(
  rules: AlertRuleSave,
  signal?: AbortSignal,
): Promise<Partial<RuleSaveResult>> {
  const res = await authFetch('/api/notification-channels', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'set-alert-rules', ...rules }),
  }, undefined, signal);
  if (res.ok) return await res.json().catch(() => ({})) as Partial<RuleSaveResult>;
  // Mirror setNotificationConfig: the relay may return structured 400
  // INCOMPATIBLE_DELIVERY when legacy set-alert-rules hits the
  // (realtime, high|all) gate. Route that to IncompatibleDeliveryError so the
  // settings UI can show the helper text instead of a generic save failure.
  let body: { error?: string; message?: string } = {};
  try { body = await res.json(); } catch { /* keep default */ }
  if (res.status === 400 && body.error === 'INCOMPATIBLE_DELIVERY') {
    throw new IncompatibleDeliveryError(
      body.message ?? 'Real-time delivery requires Critical sensitivity.',
    );
  }
  throw new Error(`save alert rules: ${res.status}`);
}

export async function setQuietHours(settings: {
  variant: string;
  quietHoursEnabled: boolean;
  quietHoursStart?: number;
  quietHoursEnd?: number;
  quietHoursTimezone?: string;
  quietHoursOverride?: QuietHoursOverride;
  countries?: string[];
}, signal?: AbortSignal): Promise<void> {
  const res = await authFetch('/api/notification-channels', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'set-quiet-hours', ...settings }),
  }, undefined, signal);
  if (!res.ok) throw new Error(`set quiet hours: ${res.status}`);
}

export async function setDigestSettings(settings: {
  variant: string;
  digestMode: DigestMode;
  digestHour?: number;
  digestTimezone?: string;
  countries?: string[];
}, signal?: AbortSignal): Promise<void> {
  const res = await authFetch('/api/notification-channels', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'set-digest-settings', ...settings }),
  }, undefined, signal);
  if (!res.ok) throw new Error(`set digest settings: ${res.status}`);
}

const watchlistSyncQueue = new SerializedAsyncQueue();

export async function saveWatchlistAlertScope(
  scope: { variant: string; tickers: string[]; expectedWatchlistTickers?: string[] },
  expectedUserId: string,
  signal?: AbortSignal,
): Promise<string[] | null> {
  const res = await authFetch('/api/notification-channels', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'sync-watchlist-tickers', ...scope }),
  }, expectedUserId, signal);
  if (!res.ok) throw new Error(`sync watchlist tickers: ${res.status}`);
  // The rule's stored scope after the call, which a skipped compare-and-set
  // leaves unchanged; null when no enabled rule is opted in.
  const body = await res.json().catch(() => null) as { tickers?: unknown } | null;
  return Array.isArray(body?.tickers) ? normalizeWatchlistAlertTickers(body.tickers as string[]) : null;
}

/** Re-sync the ticker scope of an enabled watchlist story alert after a watchlist edit. */
export async function syncWatchlistTickersToAlertRule(
  preferences: MarketWatchlistPreferences,
  expectedUserId: string,
): Promise<void> {
  await watchlistSyncQueue.run(async () => {
    const { alertRules } = await getChannelsData(expectedUserId);
    const rule = alertRules.find((candidate) => candidate.variant === SITE_VARIANT);
    if (!rule?.enabled || !rule.eventTypes?.includes('watchlist_story_alert')) return;
    const { tickers } = getWatchlistAlertScope(preferences);
    if (sameWatchlistAlertTickers(tickers, normalizeWatchlistAlertTickers(rule.tickers))) return;
    await saveWatchlistAlertScope({ variant: rule.variant, tickers }, expectedUserId);
  });
}

/**
 * Thrown when the server rejects a (digestMode, sensitivity) pair as incompatible
 * — currently the (realtime, all) combination. UI catches this specifically to
 * render the helper text inline rather than surfacing a generic error.
 * See docs/archive/plans/forbid-realtime-all-events.md §1f.
 */
export class IncompatibleDeliveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IncompatibleDeliveryError';
  }
}

/**
 * Atomic save of (digestMode, sensitivity) and any subset of the alert-rule /
 * digest-schedule fields. Used by the settings UI's delivery-mode change flow
 * — replaces the legacy two-call sequence (saveAlertRules + setDigestSettings)
 * which races against the cross-field validator on `daily+all → realtime`.
 */
export async function setNotificationConfig(args: {
  variant: string;
  enabled?: boolean;
  enabledIntent?: RuleEnabledIntent;
  eventTypes?: string[];
  sensitivity?: Sensitivity;
  channels?: ChannelType[];
  aiDigestEnabled?: boolean;
  digestMode?: DigestMode;
  digestHour?: number;
  digestTimezone?: string;
  countries?: string[];
  tickers?: string[];
  chokepoints?: string[];
  orbitalSites?: string[];
  reservoirAlert?: ReservoirAlertSettings;
  /** Scope a rule with no stored countries to the followed countries, server-side (#10873). */
  seedCountriesFromFollowed?: boolean;
}, expectedUserId?: string, signal?: AbortSignal): Promise<Partial<RuleSaveResult>> {
  const res = await authFetch('/api/notification-channels', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'set-notification-config', ...args }),
  }, expectedUserId, signal);
  if (res.ok) return await res.json().catch(() => ({})) as Partial<RuleSaveResult>;
  let body: { error?: string; message?: string } = {};
  try { body = await res.json(); } catch { /* keep default */ }
  if (res.status === 400 && body.error === 'INCOMPATIBLE_DELIVERY') {
    throw new IncompatibleDeliveryError(
      body.message ?? 'Real-time delivery requires High or Critical sensitivity.',
    );
  }
  throw new Error(`set notification config: ${res.status}`);
}
