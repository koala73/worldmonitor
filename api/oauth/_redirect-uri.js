// OAuth redirect_uri policy shared by the registration, consent, and Pro grant
// routes. Route entries import this helper, never each other (AGENTS.md).

// DCR is not open to arbitrary redirect URIs: the registered callback receives
// the authorization code. Each entry is a vendor-owned MCP client callback,
// matched exactly as that client sends it. Google's Connected Apps callbacks
// are the one prefix rule (isGoogleConnectedAppsRedirect below). Sources are listed in
// docs/mcp-overview.mdx#redirect-uri-allowlist.
const ALLOWED_REDIRECT_URIS = new Set([
  // Claude
  'https://claude.ai/api/mcp/auth_callback',
  'https://claude.com/api/mcp/auth_callback',
  // Cursor Agents, Cursor Bot, and web; Grok Bot registers the Cursor entries.
  // https://cursor.com/oauth/mcp-client.json lists both https callbacks.
  'https://www.cursor.com/agents/mcp/oauth/callback',
  'https://www.cursor.com/bot/mcp/oauth/callback',
  'cursor://anysphere.cursor-mcp/oauth/callback',
  // ChatGPT: the stable callback requires RFC 9207 `iss` (api/oauth/authorize.js)
  'https://chatgpt.com/connector_platform_oauth_redirect',
  // Grok
  'https://grok.com/connectors-oauth-exchange-code/',
  'https://console.x.ai/connectors-oauth-exchange-code/',
  // VS Code for the Web (desktop VS Code uses loopback)
  'https://vscode.dev/redirect',
  'https://insiders.vscode.dev/redirect',
  // Perplexity (https://www.perplexity.ai/.well-known/mcp-client.json)
  'https://www.perplexity.ai/rest/connections/oauth_callback',
  'https://enterprise.perplexity.ai/rest/connections/oauth_callback',
  // Mistral Le Chat
  'https://callback.mistral.ai/v1/integrations_auth/oauth2_callback',
  // Devin (CIMD: https://api.devin.ai/mcp/oauth/client-metadata.json)
  'https://api.devin.ai/mcp/oauth/callback',
  // Google Antigravity (https://antigravity.google/oauth/client-metadata.json)
  'https://antigravity.google/oauth-callback',
  // Vercel Connect
  'https://connect.vercel.com/callback',
  // Make.com MCP Client (https://apps.make.com/mcp-client)
  'https://www.make.com/oauth/cb/mcp',
  // Glama connector test profiles and personal connections, then Glama MCP
  // Inspector (both routes are in Glama's shipped route manifest)
  'https://glama.ai/api/app/mcp/oauth/callback',
  'https://glama.ai/mcp/inspector/oauth/callback',
  // Microsoft 365 Copilot MCP plugins (MicrosoftDocs/m365copilot-docs build-mcp-plugins.md)
  'https://teams.microsoft.com/api/platform/v1.0/oAuthRedirect',
  // Meta Muse custom connectors (sent as agent.meta.ai, which 302s to the
  // Meta-owned muse.ai; issue #9527)
  'https://agent.meta.ai/api/hatch/oauth/callback',
  // The clients below publish CIMD documents (the cited URL) and prefer CIMD,
  // which api/oauth/_client-metadata.js accepts. These entries remain for
  // clients that still register through DCR.
  // Notion (https://www.notion.so/oauth/mcp-client-metadata.json,
  // https://app.notion.com/oauth/mcp-client-metadata.json)
  'https://www.notion.so/workflows/mcp/oauth/callback',
  'https://app.notion.com/workflows/mcp/oauth/callback',
  // Linear (https://linear.app/.well-known/oauth-client-metadata/mcp.json)
  'https://linear.app/connect/mcp/callback',
  // Lovable (https://api.lovable.dev/.well-known/oauth-client)
  'https://api.lovable.dev/workspaces/connectors/mcp/oauth/callback',
  // Factory production hosts (https://api.factory.ai/mcp/oauth-client)
  'https://app.factory.ai/mcp/oauth/callback',
  'https://app.eu.factory.ai/mcp/oauth/callback',
  // Conductor (https://api.conductor.build/oauth/client-metadata.json)
  'https://api.conductor.build/oauth/callback',
  // Skydive (https://www.skydive.com/api/v1/external-oauth/client-metadata)
  'https://www.skydive.com/api/v1/external-oauth/callback',
  // MCPJam production hosts (https://www.mcpjam.com/.well-known/oauth/client-metadata.json)
  'https://app.mcpjam.com/oauth/callback',
  'https://score.mcpjam.com/oauth/callback',
  // Manufact Cloud (https://manufact.com/oauth/client-metadata.json)
  'https://manufact.com/inspector/oauth/callback',
  // Replit (https://replit.com/oauth/client.json)
  'https://replit.com/connectors/oauth/callback',
  // Dust US and EU (https://dust.tt/.well-known/oauth-client.json,
  // https://eu.dust.tt/.well-known/oauth-client.json)
  'https://dust.tt/oauth/mcp/finalize',
  'https://eu.dust.tt/oauth/mcp/finalize',
  // Amp (https://ampcode.com/oauth/client-metadata.json)
  'https://ampcode.com/auth/mcp/callback',
  // Postman production callbacks (https://www.postman.com/.well-known/oauth/client-metadata.json)
  'https://oauth.pstmn.io/v1/callback',
  'https://oauth.pstmn.io/v1/browser-callback',
]);

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

// Gemini Connected Apps and Gemini custom apps. Google generates one callback
// path per app or per user, so these cannot be exact-matched. Google publishes
// the six prefixes to allowlist (`https://<host>/r/*` and `/a/*` on these hosts:
// developers.google.com/connected-apps/mcp/oauth). Only Google receives a code
// sent to these hosts, which is the same bar the exact entries meet.
const GOOGLE_CONNECTED_APPS_HOSTS = new Set([
  'oauth-redirect.googleusercontent.com',
  'oauth-redirect-sandbox.googleusercontent.com',
  'oauth-redirect-test.googleusercontent.com',
]);
// One or more unreserved-character segments after /r/ or /a/. No dot-only
// segments, percent-encoding, query or fragment.
const GOOGLE_CONNECTED_APPS_PATH = /^\/[ra](\/(?!\.{1,2}(?:\/|$))[A-Za-z0-9._~-]+)+$/;

function isGoogleConnectedAppsRedirect(uri) {
  // A bare `?` or `#` leaves search and hash empty, so test the raw string.
  if (typeof uri !== 'string' || /[?#]/.test(uri)) return false;
  let u;
  try { u = new URL(uri); } catch { return false; }
  // href === uri rejects anything WHATWG URL would rewrite (case, default
  // port, backslashes, empty query), so the checked form is the sent form.
  return u.href === uri
    && u.protocol === 'https:'
    && GOOGLE_CONNECTED_APPS_HOSTS.has(u.hostname)
    && u.port === ''
    && u.username === ''
    && u.password === ''
    && GOOGLE_CONNECTED_APPS_PATH.test(u.pathname);
}

// Enforced at registration (api/oauth/register.js) and re-checked for
// registered clients before any code is issued (api/oauth/authorize.js,
// api/oauth/authorize-pro.ts, api/internal/mcp-grant-mint.ts), so tightening
// the list also fails closed for clients registered under the old one.
export function isAllowedRedirectUri(uri) {
  if (ALLOWED_REDIRECT_URIS.has(uri)) return true;
  if (isGoogleConnectedAppsRedirect(uri)) return true;
  // localhost / 127.0.0.1 / [::1] any port (Claude Code, Cursor, VS Code, MCP
  // Inspector; goose registers [::1]). WHATWG URL keeps the IPv6 brackets.
  try {
    const u = new URL(uri);
    // RFC 6749 §3.1.2 forbids fragments. URL.hash is empty for a trailing '#'.
    if (u.href.includes('#') || u.username || u.password) return false;
    return LOOPBACK_HOSTS.has(u.hostname) && u.protocol === 'http:';
  } catch { return false; }
}

// Where the authorization code goes, as shown on the consent screens
// (api/oauth/authorize.js, api/internal/mcp-grant-context.ts). A custom-scheme
// callback keeps its scheme: `anysphere.cursor-mcp` alone reads like a web host.
export function redirectDisplayHost(uri) {
  const u = new URL(uri);
  return u.protocol === 'https:' || u.protocol === 'http:' ? u.hostname : `${u.protocol}//${u.hostname}`;
}

export function isChatGptRedirectHost(host) {
  if (typeof host !== 'string') return false;
  const normalized = host.trim().toLowerCase();
  return (
    normalized === 'chatgpt.com'
    || normalized.endsWith('.chatgpt.com')
    || normalized === 'chat.openai.com'
    || normalized.endsWith('.chat.openai.com')
  );
}
