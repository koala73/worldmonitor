/**
 * GET /api/slack/oauth/callback
 *
 * Unauthenticated — browser popup arrives here after Slack redirects.
 * Validates state → exchanges code → encrypts webhook → stores in Convex.
 *
 * Returns a minimal HTML page that posts a message to the opener and
 * closes itself. Falls back to a plain text success/error page if the
 * opener is unavailable.
 */

export const config = { runtime: 'edge' };

// @ts-expect-error — JS module, no declaration file
import { captureSilentError } from '../../_sentry-edge.js';
import { callbackMatchesBrowser, parseChannelOAuthState } from '../../../server/_shared/channel-oauth-state';
import { checkFailClosedScopedIpRateLimit } from '../../../server/_shared/rate-limit';

const SLACK_CLIENT_ID = process.env.SLACK_CLIENT_ID ?? '';
const SLACK_CLIENT_SECRET = process.env.SLACK_CLIENT_SECRET ?? '';
const SLACK_REDIRECT_URI = process.env.SLACK_REDIRECT_URI ?? '';
const UPSTASH_URL = process.env.UPSTASH_REDIS_REST_URL ?? '';
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN ?? '';
const CONVEX_SITE_URL = process.env.CONVEX_SITE_URL ?? (process.env.CONVEX_URL ?? '').replace('.convex.cloud', '.convex.site');
const CONVEX_TENANT_RELAY_SECRET = process.env.CONVEX_TENANT_RELAY_SECRET ?? '';
const NOTIFICATION_ENCRYPTION_KEY = process.env.NOTIFICATION_ENCRYPTION_KEY ?? '';
// Errors carry only an error code and can be sent before the state (and so
// the opener's origin) is known, so they go to any opener. A success carries
// the channel and workspace names and goes only to the app origin that
// started the flow (server/_shared/channel-oauth-state.ts).
const ANY_OPENER = '*';

// AES-256-GCM: matches crypto.cjs decrypt format
// v1:<base64(iv[12] | tag[16] | ciphertext)>
async function encryptWebhook(url: string): Promise<string> {
  const keyBytes = Uint8Array.from(atob(NOTIFICATION_ENCRYPTION_KEY), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(url);
  const result = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, tagLength: 128 }, key, encoded));
  const ciphertext = result.slice(0, -16);
  const tag = result.slice(-16);
  const payload = new Uint8Array(12 + 16 + ciphertext.length);
  payload.set(iv, 0); payload.set(tag, 12); payload.set(ciphertext, 28);
  const binary = Array.from(payload, (b) => String.fromCharCode(b)).join('');
  return `v1:${btoa(binary)}`;
}

async function upstashGetDel(key: string): Promise<string | null> {
  if (!UPSTASH_URL || !UPSTASH_TOKEN) throw new Error('Redis not configured');
  const res = await fetch(`${UPSTASH_URL}/getdel/${encodeURIComponent(key)}`, {
    headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, 'User-Agent': 'worldmonitor-edge/1.0' },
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

async function publishWelcome(userId: string, channelType: string): Promise<void> {
  if (!UPSTASH_URL || !UPSTASH_TOKEN) {
    console.error('[slack-oauth] publishWelcome: UPSTASH env vars missing — welcome not queued');
    return;
  }
  console.log(`[slack-oauth] publishWelcome: queuing ${channelType} for ${userId}`);
  const msg = JSON.stringify({ eventType: 'channel_welcome', userId, channelType });
  try {
    const res = await fetch(`${UPSTASH_URL}/lpush/wm:events:queue/${encodeURIComponent(msg)}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, 'User-Agent': 'worldmonitor-edge/1.0' },
      signal: AbortSignal.timeout(5000),
    });
    const data = await res.json().catch(() => null) as { result?: unknown } | null;
    console.log(`[slack-oauth] publishWelcome LPUSH: status=${res.status} result=${JSON.stringify(data?.result)}`);
  } catch (err) {
    console.error('[slack-oauth] publishWelcome LPUSH failed:', (err as Error).message);
    // publishWelcome runs inside the handler's ctx.waitUntil chain; await
    // keeps that chain pending until Sentry delivery completes.
    await captureSilentError(err, {
      tags: { route: 'api/slack/oauth/callback', step: 'publish-welcome' },
      fingerprint: ['api/slack/oauth/callback', 'publish-welcome', err instanceof Error ? err.name : 'Error'],
    });
  }
}

function htmlResponse(script: string, body: string, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(
    `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Slack OAuth</title></head><body>
<p style="font-family:system-ui;padding:20px">${body}</p>
<script>
(function(){try{${script}}catch(e){}})();
</script>
</body></html>`,
    { status, headers: { 'Content-Type': 'text/html; charset=utf-8', ...extraHeaders } },
  );
}

function safeJsonInScript(data: unknown): string {
  // Escape </ to prevent </script> from closing the enclosing script tag prematurely.
  // \/ is a valid JSON escape for forward slash and is semantically identical.
  return JSON.stringify(data).replace(/<\//g, '<\\/');
}

function postAndClose(data: Record<string, unknown>, openerOrigin: string): Response {
  const msg = safeJsonInScript(data);
  return htmlResponse(
    `window.opener&&window.opener.postMessage(${msg},${safeJsonInScript(openerOrigin)});window.close();`,
    'Connected to Slack. You can close this window.',
  );
}

function errorAndClose(error: string, status = 200, extraHeaders: Record<string, string> = {}): Response {
  const msg = safeJsonInScript({ type: 'wm:slack_error', error });
  return htmlResponse(
    `window.opener&&window.opener.postMessage(${msg},'${ANY_OPENER}');window.close();`,
    `Slack connection failed: ${escapeHtml(error)}. You can close this window.`,
    status,
    extraHeaders,
  );
}

export default async function handler(req: Request, ctx: { waitUntil: (p: Promise<unknown>) => void }): Promise<Response> {
  const url = new URL(req.url);
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const errorParam = url.searchParams.get('error');

  if (errorParam) return errorAndClose(errorParam);
  if (!code || !state) return errorAndClose('missing_params');

  if (!UPSTASH_URL || !SLACK_CLIENT_ID || !SLACK_CLIENT_SECRET || !CONVEX_SITE_URL || !CONVEX_TENANT_RELAY_SECRET || !NOTIFICATION_ENCRYPTION_KEY) {
    return errorAndClose('misconfigured');
  }

  // Anyone can call this with a made-up state, so bound the GETDELs a stranger
  // can trigger per IP, like api/channel-oauth-bind.ts earlier in this flow.
  // Fail closed for the same reason it does.
  const admission = await checkFailClosedScopedIpRateLimit(req, 'slack-oauth-callback', 30, '60 s', {});
  if (admission) {
    const forwarded: Record<string, string> = { 'Cache-Control': 'no-store' };
    for (const name of ['Retry-After', 'X-RateLimit-Mode']) {
      const value = admission.headers.get(name);
      if (value) forwarded[name] = value;
    }
    return errorAndClose(admission.status === 429 ? 'rate_limited' : 'service_unavailable', admission.status, forwarded);
  }

  // Validate and consume state
  const stateKey = `wm:slack:oauth:${state}`;
  let rawState: string | null;
  try {
    rawState = await upstashGetDel(stateKey);
  } catch (error) {
    console.error('[slack-oauth] state store unavailable:', error instanceof Error ? error.message : error);
    await captureSilentError(error, { tags: { route: 'api/slack/oauth/callback', step: 'state-consume' }, fingerprint: ['api/slack/oauth/callback', 'state-consume', error instanceof Error ? error.name : 'Error'], ctx });
    return errorAndClose('service_unavailable', 503);
  }
  const oauthState = parseChannelOAuthState(rawState);
  if (!oauthState) return errorAndClose('invalid_state');
  // The state is single-use and already consumed: a link forwarded to another
  // browser cannot attach that browser's channel to the starter's account.
  if (!(await callbackMatchesBrowser('slack', req, oauthState))) return errorAndClose('browser_mismatch');
  const { userId, openerOrigin } = oauthState;

  // Exchange code for token
  const tokenRes = await fetch('https://slack.com/api/oauth.v2.access', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'worldmonitor-edge/1.0' },
    body: new URLSearchParams({
      client_id: SLACK_CLIENT_ID,
      client_secret: SLACK_CLIENT_SECRET,
      code,
      redirect_uri: SLACK_REDIRECT_URI,
    }),
    signal: AbortSignal.timeout(10000),
  }).catch(() => null);

  if (!tokenRes?.ok) return errorAndClose('token_exchange_failed');

  const tokenData = await tokenRes.json().catch(() => null) as {
    ok?: boolean;
    error?: string;
    incoming_webhook?: {
      url: string;
      channel: string;
      channel_id: string;
      configuration_url: string;
    };
    team?: { id: string; name: string };
  } | null;

  if (!tokenData) return errorAndClose('token_exchange_failed');
  if (!tokenData.ok) return errorAndClose(tokenData.error ?? 'slack_error');
  if (!tokenData.incoming_webhook?.url) return errorAndClose('no_webhook');

  // Encrypt webhook URL
  let webhookEnvelope: string;
  try {
    webhookEnvelope = await encryptWebhook(tokenData.incoming_webhook.url);
  } catch {
    return errorAndClose('encryption_failed');
  }

  // Store via Convex relay
  const convexRes = await fetch(`${CONVEX_SITE_URL}/relay/notification-channels`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CONVEX_TENANT_RELAY_SECRET}`, 'User-Agent': 'worldmonitor-edge/1.0' },
    body: JSON.stringify({
      action: 'set-slack-oauth',
      userId,
      webhookEnvelope,
      slackChannelName: tokenData.incoming_webhook.channel,
      slackTeamName: tokenData.team?.name,
      slackConfigurationUrl: tokenData.incoming_webhook.configuration_url,
    }),
    signal: AbortSignal.timeout(10000),
  }).catch(() => null);

  if (!convexRes?.ok) return errorAndClose('storage_failed');

  const stored = await convexRes.json().catch(() => null) as { ok?: boolean; isNew?: boolean } | null;
  console.log(`[slack-oauth] Convex set-slack-oauth: isNew=${stored?.isNew}`);
  if (stored?.isNew) ctx.waitUntil(publishWelcome(userId, 'slack'));

  return postAndClose({
    type: 'wm:slack_connected',
    channelName: tokenData.incoming_webhook.channel,
    teamName: tokenData.team?.name ?? '',
  }, openerOrigin);
}
