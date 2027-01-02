/**
 * Deep-link builders for:
 *  1) Live WorldMonitor product surfaces (https://www.worldmonitor.app/dashboard & /verify)
 *  2) Analytical 2026 Explorer (#tab=... hash contract)
 *
 * Explorer links are controlled by one central config point so deployment/review
 * can point them to a hosted Explorer URL or toggle them off without touching beats.
 */

export const WM_BASE_URL = 'https://www.worldmonitor.app';

/**
 * Resolves the analytical Explorer base URL.
 * Priority:
 *  1. `VITE_RECAP_EXPLORER_ENABLED=false` disables Explorer links completely
 *  2. `?explorer=<same-origin-relative-path>` query param (strict relative `/...` only; rejects `//` and external origins)
 *  3. `VITE_RECAP_EXPLORER_URL` build env var (opt-in: disabled by default when unset so unhosted paths never 404)
 */
export function getExplorerConfig(search = typeof window !== 'undefined' ? window.location.search : ''): {
  enabled: boolean;
  baseUrl: string;
} {
  const envEnabled = import.meta.env
    ? (import.meta.env.VITE_RECAP_EXPLORER_ENABLED as string | undefined)
    : undefined;
  if (envEnabled === 'false') {
    return { enabled: false, baseUrl: '' };
  }

  if (search) {
    const raw = new URLSearchParams(search).get('explorer')?.trim();
    if (raw === 'off' || raw === '0') {
      return { enabled: false, baseUrl: '' };
    }
    if (raw) {
      try {
        const origin = typeof window !== 'undefined' && window.location.origin && window.location.origin !== 'null'
          ? window.location.origin
          : WM_BASE_URL;
        const resolved = new URL(raw, origin);
        const normalized = `${resolved.pathname}${resolved.search}`;
        if (
          resolved.origin === origin
          && !resolved.username
          && !resolved.password
          && resolved.pathname.startsWith('/')
          && !resolved.pathname.startsWith('//')
          && new URL(normalized, origin).origin === origin
        ) {
          return { enabled: true, baseUrl: normalized };
        }
      } catch {
        // Ignore malformed overrides and fall through to env configuration
      }
    }
  }

  const envUrl = import.meta.env
    ? (import.meta.env.VITE_RECAP_EXPLORER_URL as string | undefined)?.trim()
    : undefined;
  if (!envUrl) {
    return { enabled: false, baseUrl: '' };
  }
  return {
    enabled: true,
    baseUrl: envUrl,
  };
}

export type ExplorerTab = 'Overview' | 'Timeline' | 'Map' | 'Signals' | 'Records' | 'Headlines';
export type ExplorerRegion =
  | 'Global'
  | 'Middle East & Gulf'
  | 'Europe & Black Sea'
  | 'East & South Asia'
  | 'Africa'
  | 'Americas';
export type ExplorerLayer = 'PortWatch' | 'UCDP' | 'USGS' | 'GDACS' | 'EONET';

export interface ExplorerHashOptions {
  tab: ExplorerTab;
  month?: number; // 0..12
  storyline?: string;
  event?: string;
  series?: string;
  day?: string;
  region?: ExplorerRegion;
  layers?: ExplorerLayer[];
  topic?: string;
  secondary?: boolean;
  country?: string;
  wide?: boolean;
}

/**
 * Builds an exact Explorer hash string.
 * Matches view.html:960-1031 `URLSearchParams(location.hash.slice(1))`.
 */
export function buildExplorerHash(opts: ExplorerHashOptions): string {
  const params = new URLSearchParams();
  params.set('tab', opts.tab);
  params.set('month', String(opts.month ?? 0));
  if (opts.storyline) params.set('storyline', opts.storyline);
  if (opts.event) params.set('event', opts.event);
  if (opts.series) params.set('series', opts.series);
  if (opts.day) params.set('day', opts.day);
  if (opts.region) params.set('region', opts.region);
  if (opts.layers && opts.layers.length > 0) params.set('layers', opts.layers.join('|'));
  if (opts.topic) params.set('topic', opts.topic);
  if (opts.secondary) params.set('secondary', '1');
  if (opts.country) params.set('country', opts.country);
  if (opts.wide) params.set('wide', '1');
  return `#${params.toString()}`;
}

export function joinExplorerBaseAndHash(baseUrl: string, hash: string): string {
  const cleanHash = hash.startsWith('#') ? hash : `#${hash}`;
  const baseNoHash = baseUrl.split('#')[0] ?? baseUrl;
  return `${baseNoHash}${cleanHash}`;
}

export function buildExplorerUrl(hash: string, search?: string): string | null {
  const cfg = getExplorerConfig(search);
  if (!cfg.enabled || !cfg.baseUrl) return null;
  return joinExplorerBaseAndHash(cfg.baseUrl, hash);
}

export function buildWorldMonitorLiveUrl(
  pathOrHost: string,
  params: Record<string, string>,
  beatCode: string,
): string {
  const base = pathOrHost.startsWith('http') ? pathOrHost : `${WM_BASE_URL}${pathOrHost}`;
  const url = new URL(base);
  for (const [k, v] of Object.entries(params)) {
    if (v) url.searchParams.set(k, v);
  }
  url.searchParams.set('utm_source', 'worldmonitor_recap_2026');
  url.searchParams.set('utm_medium', `beat_${beatCode}`);
  return url.toString();
}
