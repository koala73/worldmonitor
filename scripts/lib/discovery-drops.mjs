import { createRequire } from 'node:module';
import { formatDiscoveryDropEmail } from './digest-email-html.mjs';

const require = createRequire(import.meta.url);
const {
  appendUnsubscribeText,
  engagementTagsFor,
  injectUnsubscribeFooterHtml,
  listUnsubscribeHeaders,
  unsubscribeUrlFor,
} = require('./email-unsubscribe.cjs');
const { sendResendEmail } = require('./resend-send.cjs');

export const DISCOVERY_DROPS_WEEKLY_CAP = 2;
export const DISCOVERY_DROPS_WEEKLY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const DISCOVERY_DROPS_OCCURRENCE_TTL_SECONDS = 90 * 24 * 60 * 60;
const ISO2_RE = /^[A-Z]{2}$/;
const INVESTIGATION_ID_RE = /^[a-z0-9][a-z0-9_-]{1,95}$/i;

export const VARIANT_HOST_ORIGINS = Object.freeze({
  full: 'https://www.worldmonitor.app',
  tech: 'https://tech.worldmonitor.app',
  finance: 'https://finance.worldmonitor.app',
  happy: 'https://happy.worldmonitor.app',
  commodity: 'https://commodity.worldmonitor.app',
});

export const ALLOWED_VARIANT_ORIGINS = new Set([
  ...Object.values(VARIANT_HOST_ORIGINS),
  'https://worldmonitor.app',
]);

export function isDiscoveryDropsEnabled(env = process.env) {
  const raw = String(env?.DISCOVERY_DROPS_ENABLED ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

export function variantOriginFor(variant = 'full') {
  const key = typeof variant === 'string' ? variant.trim().toLowerCase() : 'full';
  return VARIANT_HOST_ORIGINS[key] ?? VARIANT_HOST_ORIGINS.full;
}

/**
 * Validate a Discovery Drop War Room deep link so only origin-safe Variant-Host
 * `https://<host>/?investigation=<id>` URLs without `?ref=` or `userId` pass.
 */
export function validateVariantHostInvestigationUrl(rawUrl, expectedInvestigationId = null) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (!ALLOWED_VARIANT_ORIGINS.has(parsed.origin)) return null;
  if (parsed.pathname !== '/') return null;
  if (parsed.searchParams.has('ref') || parsed.searchParams.has('userId')) return null;

  const invParam = parsed.searchParams.get('investigation');
  if (!invParam || !INVESTIGATION_ID_RE.test(invParam)) return null;
  if (expectedInvestigationId !== null && invParam !== expectedInvestigationId) return null;

  for (const key of parsed.searchParams.keys()) {
    if (key !== 'investigation') return null;
  }
  return parsed.toString();
}

export function buildDiscoveryDropWarRoomUrl({ variant = 'full', investigationId }) {
  const id = typeof investigationId === 'string' ? investigationId.trim() : '';
  if (!INVESTIGATION_ID_RE.test(id)) return null;
  const origin = variantOriginFor(variant);
  const candidate = `${origin}/?investigation=${encodeURIComponent(id)}`;
  return validateVariantHostInvestigationUrl(candidate, id);
}

export function discoveryDropOccurrenceEventId(investigationId) {
  const id = typeof investigationId === 'string' ? investigationId.trim() : '';
  if (!INVESTIGATION_ID_RE.test(id)) return null;
  return `inv:${id}`;
}

function occurrenceRedisKey(userId, investigationId) {
  return `discovery-drop:occ:${userId}:inv:${investigationId}`;
}

function weeklyRedisKey(userId) {
  return `discovery-drop:weekly:${userId}`;
}

function parseWeeklyTimestamps(raw, cutoffMs) {
  if (raw === null || raw === undefined || raw === '') return [];
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return parsed.filter((ts) => typeof ts === 'number' && Number.isFinite(ts) && ts >= cutoffMs);
  } catch {
    return null;
  }
}

async function createUpstashRedisClient(upstashUrl, upstashToken, fetchImpl = fetch) {
  if (!upstashUrl || !upstashToken) return null;
  const runCmd = async (args) => {
    const res = await fetchImpl(`${upstashUrl}/${args.map((a) => encodeURIComponent(String(a))).join('/')}`, {
      headers: {
        Authorization: `Bearer ${upstashToken}`,
        'User-Agent': 'worldmonitor-digest/1.0',
      },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) throw new Error(`Upstash HTTP ${res.status}`);
    const body = await res.json();
    return body?.result ?? null;
  };
  return {
    get: (key) => runCmd(['GET', key]),
    set: (key, val, exSeconds) => runCmd(['SET', key, String(val), 'EX', String(exSeconds)]),
    setNx: async (key, val, exSeconds) => {
      const result = await runCmd(['SET', key, String(val), 'NX', 'EX', String(exSeconds)]);
      return result === 'OK' || result === 1 || result === true;
    },
    del: (key) => runCmd(['DEL', key]),
  };
}

export function evaluateDiscoveryDropEligibility({
  investigation,
  recipient,
  recentSendTimestamps = [],
  nowMs = Date.now(),
}) {
  if (!investigation || typeof investigation !== 'object') {
    return { eligible: false, reason: 'invalid_investigation' };
  }
  if (investigation.status !== 'active' || investigation.shadowOnly === true) {
    return { eligible: false, reason: 'investigation_not_active_public' };
  }
  const countryIso2 = typeof investigation.countryIso2 === 'string'
    ? investigation.countryIso2.trim().toUpperCase()
    : '';
  if (!ISO2_RE.test(countryIso2)) {
    return { eligible: false, reason: 'unattributed_investigation' };
  }
  if (!INVESTIGATION_ID_RE.test(String(investigation.investigationId ?? ''))) {
    return { eligible: false, reason: 'invalid_investigation_id' };
  }

  if (!recipient || typeof recipient !== 'object' || typeof recipient.userId !== 'string' || !recipient.userId) {
    return { eligible: false, reason: 'invalid_recipient' };
  }
  const isPro = recipient.isPro === true || (typeof recipient.tier === 'number' && Number.isFinite(recipient.tier) && recipient.tier >= 1);
  if (!isPro) {
    return { eligible: false, reason: 'not_pro' };
  }
  if (recipient.discoveryDropOptOut === true) {
    return { eligible: false, reason: 'discovery_drop_opt_out' };
  }
  if (recipient.marketingSuppressed === true || recipient.emailSuppressed === true) {
    return { eligible: false, reason: 'marketing_suppressed' };
  }
  if (typeof recipient.email !== 'string' || !recipient.email.includes('@')) {
    return { eligible: false, reason: 'no_verified_email' };
  }

  const normalizedCountries = Array.isArray(recipient.countries)
    ? recipient.countries
      .filter((c) => typeof c === 'string')
      .map((c) => c.trim().toUpperCase())
      .filter((c) => ISO2_RE.test(c))
    : [];
  if (normalizedCountries.length === 0) {
    return { eligible: false, reason: 'no_country_scope' };
  }
  if (!normalizedCountries.includes(countryIso2)) {
    return { eligible: false, reason: 'country_scope_mismatch' };
  }

  const cutoffMs = nowMs - DISCOVERY_DROPS_WEEKLY_WINDOW_MS;
  const recentCount = recentSendTimestamps.filter(
    (ts) => typeof ts === 'number' && Number.isFinite(ts) && ts >= cutoffMs,
  ).length;
  if (recentCount >= DISCOVERY_DROPS_WEEKLY_CAP) {
    return { eligible: false, reason: 'weekly_cap_reached' };
  }

  const warRoomUrl = buildDiscoveryDropWarRoomUrl({
    variant: recipient.variant ?? 'full',
    investigationId: investigation.investigationId,
  });
  if (!warRoomUrl) {
    return { eligible: false, reason: 'invalid_war_room_url' };
  }

  return {
    eligible: true,
    reason: 'ok',
    countryIso2,
    warRoomUrl,
    occurrenceEventId: discoveryDropOccurrenceEventId(investigation.investigationId),
  };
}

/**
 * Targeted Discovery Drop email pass executed by seed-digest-notifications.mjs
 * only when `DISCOVERY_DROPS_ENABLED` is explicitly enabled after PR1 shadow
 * validation clears SC1 & SC2.
 */
export async function runDiscoveryDropsPass(deps = {}) {
  const env = deps.env ?? process.env;
  if (!isDiscoveryDropsEnabled(env)) {
    return { enabled: false, sent: 0, failed: 0, skipped: { disabled: 1 } };
  }

  const clock = typeof deps.now === 'function'
    ? deps.now
    : (Number.isFinite(deps.nowMs) ? () => deps.nowMs : () => Date.now());
  const nowMs = clock();
  const fetchImpl = deps.fetchImpl ?? fetch;
  const convexSiteUrl = String(
    deps.convexSiteUrl ?? env.CONVEX_SITE_URL ?? (env.CONVEX_URL ?? '').replace('.convex.cloud', '.convex.site'),
  ).replace(/\/+$/, '');
  const relaySecret = String(deps.relaySecret ?? env.CONVEX_NOTIFICATION_RELAY_SECRET ?? '');
  const fromEmail = deps.from ?? env.RESEND_FROM_BRIEF ?? env.RESEND_FROM_EMAIL ?? 'WorldMonitor <brief@worldmonitor.app>';
  const onlyUserId = typeof deps.onlyUserId === 'string' && deps.onlyUserId.trim() ? deps.onlyUserId.trim() : null;

  const skipCounts = {};
  const bumpSkip = (reason) => {
    skipCounts[reason] = (skipCounts[reason] ?? 0) + 1;
  };

  let investigations = deps.investigations;
  if (!Array.isArray(investigations)) {
    if (!convexSiteUrl || !relaySecret) {
      return { enabled: true, sent: 0, failed: 0, skipped: { missing_relay_config: 1 } };
    }
    const res = await fetchImpl(`${convexSiteUrl}/relay/investigations/delivery-list`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${relaySecret}`,
        'User-Agent': 'worldmonitor-digest/1.0',
      },
      body: JSON.stringify({ status: 'active', limit: 25 }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      throw new Error(`delivery-list HTTP ${res.status}`);
    }
    const data = await res.json();
    investigations = Array.isArray(data?.investigations) ? data.investigations : [];
  }

  if (investigations.length === 0) {
    return { enabled: true, sent: 0, failed: 0, skipped: { no_active_investigations: 1 } };
  }

  let recipients = deps.recipients;
  if (!Array.isArray(recipients)) {
    if (!convexSiteUrl || !relaySecret) {
      return { enabled: true, sent: 0, failed: 0, skipped: { missing_relay_config: 1 } };
    }
    const res = await fetchImpl(`${convexSiteUrl}/relay/investigations/drop-targets`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${relaySecret}`,
        'User-Agent': 'worldmonitor-digest/1.0',
      },
      body: JSON.stringify(onlyUserId ? { userId: onlyUserId } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new Error(`drop-targets HTTP ${res.status}`);
    }
    const data = await res.json();
    recipients = Array.isArray(data?.recipients) ? data.recipients : [];
  }
  if (onlyUserId) {
    recipients = recipients.filter((r) => r?.userId === onlyUserId);
  }

  const redis = deps.redis !== undefined
    ? deps.redis
    : await createUpstashRedisClient(
      env.UPSTASH_REDIS_REST_URL ?? '',
      env.UPSTASH_REDIS_REST_TOKEN ?? '',
      fetchImpl,
    );
  if (!redis) {
    return { enabled: true, sent: 0, failed: 0, skipped: { missing_redis: 1 } };
  }

  const sendFn = deps.sendResendEmail ?? sendResendEmail;
  const resendClient = deps.resend ?? null;
  if (!deps.sendResendEmail && !resendClient) {
    return { enabled: true, sent: 0, failed: 0, skipped: { missing_resend: 1 } };
  }

  const cutoffMs = nowMs - DISCOVERY_DROPS_WEEKLY_WINDOW_MS;
  const weeklyCache = new Map();
  let sent = 0;
  let failed = 0;

  for (const recipient of recipients) {
    const uid = recipient?.userId;
    if (typeof uid !== 'string' || !uid) {
      bumpSkip('invalid_recipient');
      continue;
    }

    if (!weeklyCache.has(uid)) {
      try {
        const raw = await redis.get(weeklyRedisKey(uid));
        weeklyCache.set(uid, parseWeeklyTimestamps(raw, cutoffMs));
      } catch {
        weeklyCache.set(uid, null);
      }
    }

    for (const inv of investigations) {
      const currentTimestamps = weeklyCache.get(uid);
      if (!Array.isArray(currentTimestamps)) {
        bumpSkip('weekly_cap_unavailable');
        break;
      }
      const decision = evaluateDiscoveryDropEligibility({
        investigation: inv,
        recipient: {
          ...recipient,
          // Recipients returned by /relay/investigations/drop-targets already cleared Pro entitlement.
          isPro: recipient.isPro ?? (recipient.tier === undefined ? true : recipient.tier >= 1),
        },
        recentSendTimestamps: currentTimestamps,
        nowMs,
      });

      if (!decision.eligible) {
        bumpSkip(decision.reason);
        continue;
      }

      const occKey = occurrenceRedisKey(uid, inv.investigationId);
      let claimed = false;
      try {
        claimed = Boolean(await redis.setNx(occKey, '1', DISCOVERY_DROPS_OCCURRENCE_TTL_SECONDS));
      } catch {
        bumpSkip('occurrence_claim_unavailable');
        continue;
      }
      if (!claimed) {
        bumpSkip('already_delivered');
        continue;
      }

      const rendered = formatDiscoveryDropEmail({
        investigation: inv,
        warRoomUrl: decision.warRoomUrl,
        nowMs,
      });
      if (!rendered) {
        await redis.del(occKey).catch(() => {});
        bumpSkip('render_failed');
        continue;
      }

      const reservationMs = clock();
      const weeklyTtlSeconds = Math.ceil(DISCOVERY_DROPS_WEEKLY_WINDOW_MS / 1000) + 86_400;
      const updated = [...currentTimestamps, reservationMs];
      try {
        const stored = await redis.set(
          weeklyRedisKey(uid),
          JSON.stringify(updated),
          weeklyTtlSeconds,
        );
        if (stored === false || stored === null) {
          throw new Error('weekly cap write rejected');
        }
      } catch {
        await redis.del(occKey).catch(() => {});
        weeklyCache.set(uid, null);
        bumpSkip('weekly_cap_unavailable');
        break;
      }

      const channelShape = {
        userId: uid,
        email: recipient.email,
        unsubscribeUrls: {
          discovery_drop: typeof recipient.unsubscribeUrl === 'string' ? recipient.unsubscribeUrl : null,
        },
      };
      const unsubscribeUrl = unsubscribeUrlFor(channelShape, 'discovery_drop');
      const unsubLabel = 'Unsubscribe from Discovery Drops';
      const payload = {
        from: fromEmail,
        to: recipient.email,
        subject: rendered.subject,
        text: appendUnsubscribeText(rendered.text, unsubscribeUrl, unsubLabel),
        html: injectUnsubscribeFooterHtml(rendered.html, unsubscribeUrl, unsubLabel),
        headers: listUnsubscribeHeaders(unsubscribeUrl),
        tags: engagementTagsFor(channelShape, 'discovery_drop'),
      };

      const sendResult = await sendFn(resendClient, payload, {
        logPrefix: '[discovery-drop]',
        idempotencyKey: `discovery-drop-${uid}-${inv.investigationId}`,
      });

      if (sendResult?.ok) {
        weeklyCache.set(uid, updated);
        sent += 1;
      } else {
        failed += 1;
        await redis.del(occKey).catch(() => {});
        await redis.set(
          weeklyRedisKey(uid),
          JSON.stringify(currentTimestamps),
          weeklyTtlSeconds,
        ).then((restored) => {
          if (restored !== false && restored !== null) {
            weeklyCache.set(uid, currentTimestamps);
          } else {
            weeklyCache.set(uid, null);
          }
        }).catch(() => {
          weeklyCache.set(uid, null);
        });
      }
    }
  }

  return { enabled: true, sent, failed, skipped: skipCounts };
}
