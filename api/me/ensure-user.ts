/**
 * POST /api/me/ensure-user
 *
 * Thin edge relay so the /pro marketing bundle (pro-test/, which intentionally
 * carries no Convex client) can ensure the signed-in Clerk user's canonical
 * Convex `users` row on sign-up/sign-in without waiting for a /dashboard visit.
 *
 * Authentication is end-to-end: the caller's Clerk JWT (`convex` template) is
 * validated locally here before rate limiting, then forwarded verbatim to
 * Convex HTTP `/api/users/ensure-record`, where `ctx.auth.getUserIdentity()`
 * derives `userId`, `email`, and `emailVerified` server-side and runs the
 * canonical `api.users.ensureRecord` mutation.
 */

export const config = { runtime: 'edge' };

// @ts-expect-error — JS module, no declaration file
import { getCorsHeaders, isDisallowedOrigin } from '../_cors.js';
// @ts-expect-error — JS module, no declaration file
import { checkRateLimit } from '../_rate-limit.js';
import { validateBearerToken } from '../../server/auth-session';

const MAX_BODY_BYTES = 2048;
const CONVEX_TIMEOUT_MS = 5000;

function resolveConvexSiteUrl(): string {
  const explicit = (process.env.CONVEX_SITE_URL ?? '').trim().replace(/\/+$/, '');
  if (explicit) return explicit;
  const cloud = (process.env.CONVEX_URL ?? '').trim().replace(/\/+$/, '');
  return cloud ? cloud.replace('.convex.cloud', '.convex.site') : '';
}

export default async function handler(req: Request): Promise<Response> {
  const cors = getCorsHeaders(req, 'POST, OPTIONS') as Record<string, string>;
  const commonJsonHeaders = {
    ...cors,
    'Content-Type': 'application/json',
    'Cache-Control': 'private, no-store',
  };

  if (isDisallowedOrigin(req)) {
    return new Response(JSON.stringify({ error: 'origin_not_allowed' }), {
      status: 403,
      headers: commonJsonHeaders,
    });
  }

  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: cors });
  }
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'method_not_allowed' }), {
      status: 405,
      headers: { ...commonJsonHeaders, Allow: 'POST, OPTIONS' },
    });
  }

  const authHeader = req.headers.get('Authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    return new Response(JSON.stringify({ error: 'unauthenticated' }), {
      status: 401,
      headers: commonJsonHeaders,
    });
  }
  const jwt = authHeader.slice(7).trim();
  if (!jwt) {
    return new Response(JSON.stringify({ error: 'unauthenticated' }), {
      status: 401,
      headers: commonJsonHeaders,
    });
  }

  const session = await validateBearerToken(jwt, { resolvePlan: false });
  if (!session.valid || !session.userId) {
    return new Response(JSON.stringify({ error: 'unauthenticated' }), {
      status: 401,
      headers: commonJsonHeaders,
    });
  }

  const limited = await checkRateLimit(req, commonJsonHeaders, {
    scope: 'me-ensure-user',
    identifier: `user:${session.userId}`,
    limit: 20,
    window: '60 s',
  });
  if (limited) return limited;

  let rawBody: string;
  try {
    rawBody = await req.text();
  } catch {
    return new Response(JSON.stringify({ error: 'invalid_json' }), {
      status: 400,
      headers: commonJsonHeaders,
    });
  }
  if (rawBody.length > MAX_BODY_BYTES) {
    return new Response(JSON.stringify({ error: 'payload_too_large' }), {
      status: 413,
      headers: commonJsonHeaders,
    });
  }

  let parsed: unknown;
  try {
    parsed = rawBody ? JSON.parse(rawBody) : {};
  } catch {
    return new Response(JSON.stringify({ error: 'invalid_json' }), {
      status: 400,
      headers: commonJsonHeaders,
    });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return new Response(JSON.stringify({ error: 'invalid_json' }), {
      status: 400,
      headers: commonJsonHeaders,
    });
  }

  const body = parsed as Record<string, unknown>;
  if (typeof body.localeTag !== 'string' || typeof body.localePrimary !== 'string') {
    return new Response(JSON.stringify({ error: 'missing_fields' }), {
      status: 400,
      headers: commonJsonHeaders,
    });
  }

  const convexSite = resolveConvexSiteUrl();
  if (!convexSite) {
    return new Response(JSON.stringify({ error: 'service_unavailable' }), {
      status: 503,
      headers: commonJsonHeaders,
    });
  }

  const payload: Record<string, string> = {
    localeTag: body.localeTag,
    localePrimary: body.localePrimary,
  };
  if (typeof body.timezone === 'string') payload.timezone = body.timezone;
  if (typeof body.signupRef === 'string') payload.signupRef = body.signupRef;

  let upstream: Response;
  try {
    upstream = await fetch(`${convexSite}/api/users/ensure-record`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${jwt}`,
        'User-Agent': 'worldmonitor-edge/1.0',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(CONVEX_TIMEOUT_MS),
    });
  } catch {
    return new Response(JSON.stringify({ error: 'upstream_unavailable' }), {
      status: 503,
      headers: commonJsonHeaders,
    });
  }

  const upstreamText = await upstream.text().catch(() => '');
  if (!upstream.ok) {
    const status = upstream.status === 400 || upstream.status === 401 ? upstream.status : 502;
    return new Response(upstreamText || JSON.stringify({ error: 'upstream_error' }), {
      status,
      headers: commonJsonHeaders,
    });
  }

  return new Response(upstreamText || JSON.stringify({ ok: true }), {
    status: 200,
    headers: commonJsonHeaders,
  });
}
