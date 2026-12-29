/**
 * Enterprise Managed Auth (EMA) issuer rules shared by the edge token
 * endpoint and the Convex settings mutations.
 *
 * World Monitor accepts only Claude-issued identity assertions. Their issuer is
 * `https://identity.anthropic.com/issuers/<issuer-id>`, one per Claude
 * organization. Every Claude issuer shares the host, so issuers are compared as
 * whole strings, never by host or prefix.
 */

export const CLAUDE_ISSUER_HOST = 'identity.anthropic.com';

/**
 * The client Claude signs in with: its public Client ID Metadata Document.
 * World Monitor publishes `token_endpoint_auth_methods_supported: ["none"]`, so
 * Claude never switches to its `/confidential_client` form here.
 */
export const CLAUDE_MCP_CLIENT_ID = 'https://claude.ai/oauth/mcp-oauth-client-metadata';

/** The only redirect URI Claude's metadata document registers. */
export const CLAUDE_MCP_REDIRECT_URI = 'https://claude.ai/api/mcp/auth_callback';

/** The scope that lets Claude's admin setup set a workspace's trusted issuer. */
export const EMA_SETUP_SCOPE = 'ema_issuer:manage';

/** Redis prefix of single-use express setup tokens (never `oauth:token:*`). */
export const EMA_SETUP_TOKEN_PREFIX = 'oauth:ema-setup:';

const CLAUDE_ISSUER_PATTERN = /^https:\/\/identity\.anthropic\.com\/issuers\/[A-Za-z0-9_-]{1,128}$/;

/**
 * True only for the exact canonical form of a Claude issuer URL: https, host
 * `identity.anthropic.com`, no port, credentials, query, fragment, extra path
 * segment or trailing slash.
 */
export function isClaudeIssuerUrl(value) {
  return typeof value === 'string' && CLAUDE_ISSUER_PATTERN.test(value);
}
