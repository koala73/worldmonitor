/**
 * MCP paid-funnel attribution (#6716).
 *
 * Shared so the MCP denial upgrade URL, create-checkout allowlist, and the
 * /pro marketing page all agree on the campaign marker without drifting.
 */

export const MCP_UPGRADE_UTM_SOURCE = 'mcp';
export const MCP_UPGRADE_UTM_MEDIUM = 'agent';
export const MCP_UPGRADE_UTM_CAMPAIGN = 'mcp-paid-funnel';

export const MCP_ATTRIBUTION_SOURCE = MCP_UPGRADE_UTM_CAMPAIGN;
export const MCP_UPGRADE_WEB_ATTRIBUTION_SOURCE = 'mcp-upgrade-web';

export const MCP_UPGRADE_URL =
  `https://worldmonitor.app/pro`
  + `?utm_source=${MCP_UPGRADE_UTM_SOURCE}`
  + `&utm_medium=${MCP_UPGRADE_UTM_MEDIUM}`
  + `&utm_campaign=${MCP_UPGRADE_UTM_CAMPAIGN}`;

export const MCP_FREE_UPGRADE_BASE_URL = 'https://www.worldmonitor.app/mcp-upgrade';
export const MCP_FREE_UPGRADE_RETURN_URL = `${MCP_FREE_UPGRADE_BASE_URL}?checkout=success`;
export const MCP_ELIGIBLE_USER_TTL_SECONDS = 30 * 24 * 60 * 60;

export function mcpFreeUpgradeUrl(
  surface: string,
  opts?: { medium?: 'agent' | 'oauth'; nonce?: string },
): string {
  const params = new URLSearchParams();
  if (opts?.nonce) params.set('nonce', opts.nonce);
  params.set('utm_source', MCP_UPGRADE_UTM_SOURCE);
  params.set('utm_medium', opts?.medium ?? MCP_UPGRADE_UTM_MEDIUM);
  params.set('utm_campaign', MCP_UPGRADE_UTM_CAMPAIGN);
  params.set('utm_content', surface);
  return `${MCP_FREE_UPGRADE_BASE_URL}?${params.toString()}`;
}

/**
 * Unprefixed Redis key marking a non-ChatGPT user who was shown an MCP-only
 * upgrade offer or refused on a free MCP allowance. Must stay unprefixed so
 * Convex account erasure (`convex/accountDeletion/sideEffects.ts`) removes the
 * exact same key.
 */
export function mcpEligibleUserKey(userId: string): string {
  return `mcp:eligible-user:${userId}`;
}

export function isMcpAttributionSource(value: unknown): value is string {
  return value === MCP_ATTRIBUTION_SOURCE || value === MCP_UPGRADE_WEB_ATTRIBUTION_SOURCE;
}

export function normalizeCheckoutAttributionSource(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return isMcpAttributionSource(trimmed) ? trimmed : undefined;
}

/**
 * Read the MCP campaign from a URL search string (inbound /pro visit).
 *
 * `URLSearchParams` strips a leading `?` but NOT a leading `#`, so a hash string
 * has to have its marker removed explicitly — passing `#utm_campaign=x` through
 * untouched parses the first key as `"#utm_campaign"` and silently finds nothing.
 */
export function readMcpAttributionFromSearch(search: string): string | undefined {
  const normalized = search.startsWith('?') || search.startsWith('#')
    ? search.slice(1)
    : search;
  const campaign = new URLSearchParams(normalized).get('utm_campaign');
  return campaign === MCP_ATTRIBUTION_SOURCE ? campaign : undefined;
}
