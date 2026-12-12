/**
 * GET /api/notion/oauth/callback
 *
 * Unauthenticated — browser popup arrives here after Notion redirects.
 * Validates state → exchanges code → auto-detects target if unambiguous →
 * encrypts tokens → stores in Convex.
 *
 * Returns a minimal HTML page that posts a message to the opener and
 * closes itself. Falls back to a plain text success/error page if the
 * opener is unavailable.
 */

export const config = { runtime: 'edge' };

// @ts-expect-error — JS module, no declaration file
import { captureSilentError } from '../../_sentry-edge.js';
import { callbackMatchesBrowser, parseChannelOAuthState } from '../../../server/_shared/channel-oauth-state';
import { timingSafeEqual } from '../../../server/_shared/internal-auth';
import { checkFailClosedScopedIpRateLimit } from '../../../server/_shared/rate-limit';
import {
  NOTION_API_BASE,
  NOTION_API_VERSION,
  encodeBasicAuth,
  encryptNotificationSecret,
  hasNotificationEncryptionKey,
  isValidNotionId,
  resolveNotionTargetById,
  type NotionTarget,
} from '../../../server/_shared/notion-oauth';

const ANY_OPENER = '*';

async function upstashGetDel(upstashUrl: string, upstashToken: string, key: string): Promise<string | null> {
  if (!upstashUrl || !upstashToken) throw new Error('Redis not configured');
  const res = await fetch(`${upstashUrl}/getdel/${encodeURIComponent(key)}`, {
    headers: { Authorization: `Bearer ${upstashToken}`, 'User-Agent': 'worldmonitor-edge/1.0' },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`Redis HTTP ${res.status}`);
  const json = await res.json() as { result?: string | null };
  if (!json || !Object.prototype.hasOwnProperty.call(json, 'result')) {
    throw new Error('Redis returned a malformed GETDEL response');
  }
  return json.result ?? null;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

async function publishWelcome(upstashUrl: string, upstashToken: string, userId: string, channelType: string): Promise<void> {
  if (!upstashUrl || !upstashToken) {
    console.error('[notion-oauth] publishWelcome: UPSTASH env vars missing — welcome not queued');
    return;
  }
  const msg = JSON.stringify({ eventType: 'channel_welcome', userId, channelType });
  try {
    const res = await fetch(`${upstashUrl}/lpush/wm:events:queue/${encodeURIComponent(msg)}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${upstashToken}`, 'User-Agent': 'worldmonitor-edge/1.0' },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      throw new Error(`Upstash LPUSH HTTP ${res.status}`);
    }
  } catch (err) {
    console.error('[notion-oauth] publishWelcome LPUSH failed:', (err as Error).message);
    await captureSilentError(err, {
      tags: { route: 'api/notion/oauth/callback', step: 'publish-welcome' },
      fingerprint: ['api/notion/oauth/callback', 'publish-welcome', err instanceof Error ? err.name : 'Error'],
    });
  }
}

function htmlResponse(script: string, body: string, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(
    `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Notion OAuth</title></head><body>
<p style="font-family:system-ui;padding:20px">${body}</p>
<script>
(function(){try{${script}}catch(e){}})();
</script>
</body></html>`,
    { status, headers: { 'Content-Type': 'text/html; charset=utf-8', ...extraHeaders } },
  );
}

function safeJsonInScript(data: unknown): string {
  return JSON.stringify(data).replace(/<\//g, '<\\/');
}

function postAndClose(data: Record<string, unknown>, openerOrigin: string): Response {
  const msg = safeJsonInScript(data);
  return htmlResponse(
    `window.opener&&window.opener.postMessage(${msg},${safeJsonInScript(openerOrigin)});window.close();`,
    'Connected to Notion. You can close this window.',
  );
}

function errorAndClose(error: string, status = 200, extraHeaders: Record<string, string> = {}): Response {
  const msg = safeJsonInScript({ type: 'wm:notion_error', error });
  return htmlResponse(
    `window.opener&&window.opener.postMessage(${msg},'${ANY_OPENER}');window.close();`,
    `Notion connection failed: ${escapeHtml(error)}. You can close this window.`,
    status,
    extraHeaders,
  );
}

export default async function handler(req: Request, ctx: { waitUntil: (p: Promise<unknown>) => void }): Promise<Response> {
  const NOTION_CLIENT_ID = process.env.NOTION_CLIENT_ID ?? '';
  const NOTION_CLIENT_SECRET = process.env.NOTION_CLIENT_SECRET ?? '';
  const NOTION_REDIRECT_URI = process.env.NOTION_REDIRECT_URI ?? '';
  const UPSTASH_URL = process.env.UPSTASH_REDIS_REST_URL ?? '';
  const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN ?? '';
  const CONVEX_SITE_URL = process.env.CONVEX_SITE_URL ?? (process.env.CONVEX_URL ?? '').replace('.convex.cloud', '.convex.site');
  const CONVEX_TENANT_RELAY_SECRET = process.env.CONVEX_TENANT_RELAY_SECRET ?? '';

  const url = new URL(req.url);
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const errorParam = url.searchParams.get('error');

  if (errorParam) return errorAndClose(errorParam);
  if (!code || !state) return errorAndClose('missing_params');

  if (!UPSTASH_URL || !NOTION_CLIENT_ID || !NOTION_CLIENT_SECRET || !NOTION_REDIRECT_URI
    || !CONVEX_SITE_URL || !CONVEX_TENANT_RELAY_SECRET || !hasNotificationEncryptionKey()) {
    return errorAndClose('misconfigured');
  }

  const admission = await checkFailClosedScopedIpRateLimit(req, 'notion-oauth-callback', 30, '60 s', {});
  if (admission) {
    const forwarded: Record<string, string> = { 'Cache-Control': 'no-store' };
    for (const name of ['Retry-After', 'X-RateLimit-Mode']) {
      const value = admission.headers.get(name);
      if (value) forwarded[name] = value;
    }
    return errorAndClose(admission.status === 429 ? 'rate_limited' : 'service_unavailable', admission.status, forwarded);
  }

  const stateKey = `wm:notion:oauth:${state}`;
  let rawState: string | null;
  try {
    rawState = await upstashGetDel(UPSTASH_URL, UPSTASH_TOKEN, stateKey);
  } catch (error) {
    console.error('[notion-oauth] state store unavailable:', error instanceof Error ? error.message : error);
    await captureSilentError(error, {
      tags: { route: 'api/notion/oauth/callback', step: 'state-consume' },
      fingerprint: ['api/notion/oauth/callback', 'state-consume', error instanceof Error ? error.name : 'Error'],
      ctx,
    });
    return errorAndClose('service_unavailable', 503);
  }

  const oauthState = parseChannelOAuthState(rawState);
  if (!oauthState) return errorAndClose('invalid_state');
  if (!(await callbackMatchesBrowser('notion', req, oauthState))) return errorAndClose('browser_mismatch');
  const { userId, openerOrigin } = oauthState;

  // Exchange authorization code via Notion's Basic-authenticated JSON endpoint.
  const tokenRes = await fetch(`${NOTION_API_BASE}/oauth/token`, {
    method: 'POST',
    headers: {
      Authorization: encodeBasicAuth(NOTION_CLIENT_ID, NOTION_CLIENT_SECRET),
      'Content-Type': 'application/json',
      'Notion-Version': NOTION_API_VERSION,
      'User-Agent': 'worldmonitor-edge/1.0',
    },
    body: JSON.stringify({
      grant_type: 'authorization_code',
      code,
      redirect_uri: NOTION_REDIRECT_URI,
    }),
    signal: AbortSignal.timeout(8000),
  }).catch(() => null);

  if (!tokenRes?.ok) return errorAndClose('token_exchange_failed');

  const tokenData = await tokenRes.json().catch(() => null) as {
    access_token?: unknown;
    refresh_token?: unknown;
    expires_in?: unknown;
    workspace_name?: unknown;
    workspace_id?: unknown;
    bot_id?: unknown;
    duplicated_template_id?: unknown;
    error?: unknown;
  } | null;

  if (!tokenData || typeof tokenData.access_token !== 'string' || !tokenData.access_token) {
    return errorAndClose(typeof tokenData?.error === 'string' ? tokenData.error : 'no_access_token');
  }

  const accessToken = tokenData.access_token;
  const refreshToken = typeof tokenData.refresh_token === 'string' && tokenData.refresh_token
    ? tokenData.refresh_token : undefined;
  const tokenExpiresAt = typeof tokenData.expires_in === 'number' && Number.isFinite(tokenData.expires_in) && tokenData.expires_in > 0
    ? Date.now() + tokenData.expires_in * 1000
    : undefined;
  const workspaceName = typeof tokenData.workspace_name === 'string' ? tokenData.workspace_name.slice(0, 200) : undefined;
  const workspaceId = typeof tokenData.workspace_id === 'string' ? tokenData.workspace_id.slice(0, 100) : undefined;
  const botId = typeof tokenData.bot_id === 'string' ? tokenData.bot_id.slice(0, 100) : undefined;

  // Auto-select ONLY when the user duplicated our template during OAuth and it
  // resolves as active. Normal connections always open the first-connect picker
  // so newly authorized pages (which Notion /search can index with a lag) are
  // chosen explicitly by the user rather than guessed from a partial index.
  let autoTarget: NotionTarget | null = null;
  if (isValidNotionId(tokenData.duplicated_template_id)) {
    const templateId = tokenData.duplicated_template_id.trim();
    autoTarget = await resolveNotionTargetById(accessToken, templateId, undefined, undefined, 4000);
  }

  let tokenEnvelope: string;
  let refreshTokenEnvelope: string | undefined;
  try {
    tokenEnvelope = await encryptNotificationSecret(accessToken);
    if (refreshToken) {
      refreshTokenEnvelope = await encryptNotificationSecret(refreshToken);
    }
  } catch {
    return errorAndClose('encryption_failed');
  }

  const convexRes = await fetch(`${CONVEX_SITE_URL}/relay/notification-channels`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${CONVEX_TENANT_RELAY_SECRET}`,
      'User-Agent': 'worldmonitor-edge/1.0',
    },
    body: JSON.stringify({
      action: 'set-notion-oauth',
      userId,
      tokenEnvelope,
      ...(refreshTokenEnvelope ? { refreshTokenEnvelope } : {}),
      ...(tokenExpiresAt !== undefined ? { tokenExpiresAt } : {}),
      ...(workspaceName ? { notionWorkspaceName: workspaceName } : {}),
      ...(workspaceId ? { notionWorkspaceId: workspaceId } : {}),
      ...(botId ? { notionBotId: botId } : {}),
      ...(autoTarget ? {
        notionTargetId: autoTarget.id,
        notionTargetType: autoTarget.type,
        notionTargetTitle: autoTarget.title,
        ...(autoTarget.titleProperty ? { notionTitleProperty: autoTarget.titleProperty } : {}),
      } : {}),
      scheduleWelcome: true,
    }),
    signal: AbortSignal.timeout(8000),
  }).catch(() => null);

  if (!convexRes?.ok) return errorAndClose('storage_failed');

  const stored = await convexRes.json().catch(() => null) as {
    ok?: unknown;
    isNew?: unknown;
    hasTarget?: unknown;
    durableWelcomeScheduling?: unknown;
  } | null;
  let isNew = false;
  let hasTarget = Boolean(autoTarget);
  let durableWelcomeScheduled = false;
  if (stored && stored.ok === true) {
    isNew = stored.isNew === true;
    hasTarget = typeof stored.hasTarget === 'boolean' ? stored.hasTarget : Boolean(autoTarget);
    durableWelcomeScheduled = stored.durableWelcomeScheduling === true;
  } else {
    // Response body was truncated after HTTP 200; confirm the new token envelope
    // was actually stored before reporting success or deriving needsTarget.
    // Because scheduleWelcome: true was sent, Convex already scheduled the durable
    // first-connect welcome atomically with the channel write when isNew && hasTarget.
    const checkRes = await fetch(`${CONVEX_SITE_URL}/relay/notification-channels`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${CONVEX_TENANT_RELAY_SECRET}`,
        'User-Agent': 'worldmonitor-edge/1.0',
      },
      body: JSON.stringify({ action: 'get-notion-raw', userId }),
      signal: AbortSignal.timeout(3000),
    }).catch(() => null);
    const checkData = checkRes?.ok ? await checkRes.json().catch(() => null) as {
      channel?: { tokenEnvelope?: unknown; notionTargetId?: unknown } | null;
    } | null : null;
    const confirmedEnvelope = typeof checkData?.channel?.tokenEnvelope === 'string'
      ? checkData.channel.tokenEnvelope
      : '';
    if (!confirmedEnvelope || !(await timingSafeEqual(confirmedEnvelope, tokenEnvelope))) {
      return errorAndClose('storage_failed');
    }
    hasTarget = typeof checkData?.channel?.notionTargetId === 'string' && checkData.channel.notionTargetId.length > 0;
    durableWelcomeScheduled = true;
  }
  if (!durableWelcomeScheduled && isNew && hasTarget) {
    ctx.waitUntil(publishWelcome(UPSTASH_URL, UPSTASH_TOKEN, userId, 'notion'));
  }

  return postAndClose({
    type: 'wm:notion_connected',
    workspaceName: workspaceName ?? '',
    targetTitle: autoTarget?.title ?? '',
    needsTarget: !hasTarget,
  }, openerOrigin);
}
