/**
 * POST /api/notion/oauth/start
 *
 * Authenticated (Clerk JWT). Generates a one-time CSRF state token, stores
 * userId in Upstash keyed by state (TTL 10 min), and returns the Notion
 * public OAuth authorize URL.
 *
 * The frontend opens that URL in a popup via /api/channel-oauth-bind;
 * Notion redirects the popup to /api/notion/oauth/callback on approval.
 */

export const config = { runtime: 'edge' };

// @ts-expect-error — JS module, no declaration file
import { getCorsHeaders, getOriginDeniedCorsHeaders, isDisallowedOrigin } from '../../_cors.js';
// @ts-expect-error — JS module, no declaration file
import { checkRateLimit } from '../../_rate-limit.js';
import { validateBearerToken } from '../../../server/auth-session';
import { checkTierProEntitlement } from '../../../server/_shared/pro-entitlement';
import { createChannelOAuthState } from '../../../server/_shared/channel-oauth-state';

export default async function handler(req: Request, ctx?: { waitUntil: (p: Promise<unknown>) => void }): Promise<Response> {
  const NOTION_CLIENT_ID = process.env.NOTION_CLIENT_ID ?? '';
  const NOTION_REDIRECT_URI = process.env.NOTION_REDIRECT_URI ?? '';
  const UPSTASH_URL = process.env.UPSTASH_REDIS_REST_URL ?? '';
  const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN ?? '';

  const corsHeaders = getCorsHeaders(req) as Record<string, string>;

  if (isDisallowedOrigin(req)) {
    return new Response(JSON.stringify({ error: 'Origin not allowed' }), { status: 403, headers: { 'Content-Type': 'application/json', ...getOriginDeniedCorsHeaders(req, 'POST, OPTIONS') } });
  }

  if (req.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: { ...corsHeaders, 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization' },
    });
  }

  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method Not Allowed' }), { status: 405, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
  }

  if (!NOTION_CLIENT_ID || !NOTION_REDIRECT_URI || !UPSTASH_URL || !UPSTASH_TOKEN) {
    return new Response(JSON.stringify({ error: 'Notion OAuth not configured' }), { status: 503, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
  }

  const authHeader = req.headers.get('Authorization') ?? '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  if (!token) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: { 'Content-Type': 'application/json', ...corsHeaders } });

  const session = await validateBearerToken(token);
  if (!session.valid || !session.userId) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
  }

  const proAccess = await checkTierProEntitlement(session.userId, corsHeaders);
  if (!proAccess.allowed) {
    const { billingDenial } = proAccess;
    if (billingDenial) return billingDenial;
    return new Response(JSON.stringify({ error: 'pro_required', message: 'Notion notifications are available on the Pro plan.', upgradeUrl: 'https://worldmonitor.app/pro' }), { status: 403, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
  }

  const rateLimitResponse = await checkRateLimit(req, corsHeaders, {
    scope: 'notion-oauth-start', identifier: session.userId, limit: 5, window: '60 s', failClosed: true, ctx,
  });
  if (rateLimitResponse) return rateLimitResponse;

  // Generate one-time state token (20 random bytes → base64url, 27 chars)
  const stateBytes = crypto.getRandomValues(new Uint8Array(20));
  const state = btoa(String.fromCharCode(...stateBytes))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

  const oauthState = await createChannelOAuthState('notion', req, session.userId);

  const oauthUrl = new URL('https://api.notion.com/v1/oauth/authorize');
  oauthUrl.searchParams.set('client_id', NOTION_CLIENT_ID);
  oauthUrl.searchParams.set('response_type', 'code');
  oauthUrl.searchParams.set('owner', 'user');
  oauthUrl.searchParams.set('redirect_uri', NOTION_REDIRECT_URI);
  oauthUrl.searchParams.set('state', state);

  const pipelineRes = await fetch(`${UPSTASH_URL}/pipeline`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, 'Content-Type': 'application/json', 'User-Agent': 'worldmonitor-edge/1.0' },
    body: JSON.stringify([
      ['SET', `wm:notion:oauth:${state}`, oauthState.record, 'EX', '600'],
      ['SET', `wm:notion:oauth:launch:${state}`, JSON.stringify({ ...JSON.parse(oauthState.record), oauthUrl: oauthUrl.toString() }), 'EX', '600'],
    ]),
    signal: AbortSignal.timeout(5000),
  }).catch(() => null);

  const results = pipelineRes?.ok ? await pipelineRes.json().catch(() => null) : null;
  if (!Array.isArray(results) || results.length !== 2 || results.some((entry) => entry?.result !== 'OK')) {
    return new Response(JSON.stringify({ error: 'Failed to create OAuth state' }), { status: 503, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
  }

  return new Response(JSON.stringify({
    oauthUrl: oauthUrl.toString(),
    browserBinding: {
      url: new URL(`/api/channel-oauth-bind?provider=notion&state=${state}`, req.url).toString(),
      token: oauthState.bindValue,
    },
  }), {
    status: 200,
    headers: { 'Content-Type': 'application/json', 'Set-Cookie': oauthState.setCookie, 'Cache-Control': 'no-store', ...corsHeaders },
  });
}
