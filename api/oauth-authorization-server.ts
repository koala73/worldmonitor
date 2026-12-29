/**
 * GET /.well-known/oauth-authorization-server (rewritten to /api/oauth-authorization-server)
 *
 * RFC 8414 OAuth Authorization Server Metadata, served dynamically so every
 * host that terminates the request (apex worldmonitor.app, www, or
 * api.worldmonitor.app) returns self-consistent metadata whose `issuer` and
 * endpoints point back at the request origin.
 *
 * Why dynamic (was a static file at public/.well-known/oauth-authorization-server):
 * the RFC 9728 protected-resource metadata (api/oauth-protected-resource.ts) is
 * already host-derived, so its `authorization_servers[*]` equals the request
 * origin. RFC 8414 requires `issuer` to equal the origin the document is served
 * from, and agent-readiness scanners (ora.ai/orank) cross-check that the PRM
 * `authorization_servers` entry resolves to an AS document whose `issuer`
 * matches. A single static file with a hardcoded `issuer` can only satisfy one
 * origin; deriving `issuer` + every endpoint from the Host header keeps PRM and
 * AS metadata aligned on whichever host is scanned, while the same-origin
 * construction also satisfies isitagentready.com / mcp.cloudflare.com.
 *
 * The `agent_auth` block follows the WorkOS auth.md spec
 * (https://workos.com/auth-md). WorldMonitor supports anonymous agent
 * registration: an agent registers a public client via RFC 7591 Dynamic Client
 * Registration (`register_uri`) and completes an OAuth 2.1 authorization_code +
 * PKCE (S256) flow to obtain a bearer access token — no pre-asserted user
 * identity (identity is established interactively during authorization). The
 * auth.md identity methods stay `anonymous` only: WM's identity assertion
 * support is the RFC 7523 jwt-bearer grant for Claude Enterprise Managed Auth
 * (below), not an auth.md identity endpoint. The `skill` field points at the
 * canonical apex /auth.md on every host (see `AUTH_SKILL_URL`).
 *
 * Enterprise Managed Auth (https://claude.com/docs/connectors/building/enterprise-managed-auth):
 * `urn:ietf:params:oauth:grant-type:jwt-bearer` exchanges a Claude-issued
 * identity assertion for an access token (api/oauth/token.ts), and the
 * `ema_issuer:manage` scope drives Claude's express admin setup
 * (api/oauth/ema-trusted-issuer.ts). `issuer` must never change, even by a
 * trailing slash: assertions name it as their `aud`.
 *
 * `claim_uri` completes the anonymous method: an anonymously-registered agent's
 * credential is *claimed* (bound to a human owner) at authorization time — the
 * interactive `/oauth/authorize` consent ties the issued token to whoever signs
 * in. WM has no standalone claim endpoint, so the claim URI is the authorization
 * endpoint (the actual claim ceremony). Agent-readiness scanners (isitagentready
 * / ora.ai) require a `claim_uri` for the anonymous registration method; we
 * advertise it both at the `agent_auth` top level (parallel to `register_uri`)
 * and inside the `anonymous` method object so a validator that looks in either
 * location resolves it. See public/auth.md "## Claim".
 *
 * The Host is client-controlled, so the origin is derived through
 * `resolveMetadataOrigin` (apex + subdomain allowlist, apex fallback) so a
 * spoofed Host cannot be reflected into `issuer`/`token_endpoint`.
 */

import { AUTH_SKILL_URL, guardMetadataMethod, resolveMetadataOrigin } from './_agent-metadata';

export const config = { runtime: 'edge' };

export default function handler(req: Request): Response {
  const guarded = guardMetadataMethod(req);
  if (guarded) return guarded;

  const origin = resolveMetadataOrigin(req);

  const body = JSON.stringify({
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    revocation_endpoint: `${origin}/oauth/revoke`,
    revocation_endpoint_auth_methods_supported: ['none'],
    registration_endpoint: `${origin}/oauth/register`,
    grant_types_supported: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:jwt-bearer'],
    response_types_supported: ['code'],
    code_challenge_methods_supported: ['S256'],
    // Public clients only. Adding private_key_jwt would move ChatGPT, which
    // prefers it, onto signed client assertions this server does not verify.
    token_endpoint_auth_methods_supported: ['none'],
    // A URL client_id is resolved from its Client ID Metadata Document, for
    // the trusted vendor documents in api/oauth/_client-metadata.js (#9244).
    // DCR stays available; clients choose one at discovery and do not fall
    // back, so this flag must stay true only while that flow works end to end.
    client_id_metadata_document_supported: true,
    // `ema_issuer:manage` makes Claude show its express setup Connect button.
    // /oauth/authorize honours it only when it is the sole scope requested,
    // by Claude's client, with Claude's exact redirect URI.
    scopes_supported: ['mcp', 'mcp:write', 'ema_issuer:manage'],
    // RFC 9207: /oauth/authorize and /oauth/authorize-pro append `iss` to the
    // authorization response. ChatGPT registers its stable redirect URI only
    // with authorization servers that advertise this.
    authorization_response_iss_parameter_supported: true,
    // OpenID Connect prompt=create: /oauth/authorize sends a signed-out
    // visitor to sign-up instead of sign-in. The consent screen is always
    // shown. none and login are left out because they cannot be honoured: the
    // Clerk session lives only in the browser, so the server cannot answer
    // login_required or force a fresh sign-in.
    prompt_values_supported: ['consent', 'create'],
    agent_auth: {
      skill: AUTH_SKILL_URL,
      // Not identity_endpoint: auth.md v0.2 defines that as a POST taking
      // {"type":"anonymous"} and returning an identity_assertion. This is
      // RFC 7591 client registration, which the pre-v0.2 key describes.
      register_uri: `${origin}/oauth/register`,
      claim_uri: `${origin}/oauth/authorize`,
      identity_types_supported: ['anonymous'],
      anonymous: {
        credential_types_supported: ['access_token'],
        claim_uri: `${origin}/oauth/authorize`,
      },
    },
  });

  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'public, max-age=3600',
      'Access-Control-Allow-Origin': '*',
      // Response body varies by Host (issuer/endpoints derived from it). Any
      // intermediate cache keying on path alone could serve wrong-origin
      // metadata across hosts. Belt-and-braces against downstream caches;
      // Vercel's own router is already per-host.
      'Vary': 'Host',
    },
  });
}
