import { createCircuitBreaker, getCSSColor } from '@/utils';
import { getHydratedData } from '@/services/bootstrap';
import { toApiUrl } from '@/services/runtime';

export interface WeatherAlert {
  id: string;
  event: string;
  severity: 'Extreme' | 'Severe' | 'Moderate' | 'Minor' | 'Unknown';
  headline: string;
  description: string;
  areaDesc: string;
  onset: Date;
  expires: Date;
  coordinates: [number, number][];
  centroid?: [number, number];
  countryCode?: string;
  source?: string;
  geometryPrecision?: 'polygon' | 'point' | 'country';
  productKind?: string;
  issuedBy?: string;
  wind?: string;
  visibility?: string;
  seaState?: string;
  sourceUrl?: string;
}

interface BootstrapAlert {
  id: string;
  event: string;
  severity: string;
  headline: string;
  description: string;
  areaDesc: string;
  onset: string;
  expires: string;
  coordinates: [number, number][];
  centroid?: [number, number];
  countryCode?: string;
  source?: string;
  geometryPrecision?: 'polygon' | 'point' | 'country';
  issuedBy?: string;
  /** WMO SWIC member authority (seeded as `authority`). */
  authority?: string;
  sourceUrl?: string;
}

const breaker = createCircuitBreaker<WeatherAlert[]>({ name: 'NWS + ECCC + WMO SWIC Weather', cacheTtlMs: 30 * 60 * 1000, persistCache: true });

/** Exported for the embed loader, which receives this wire shape from the
 *  composed map-frame endpoint rather than from this module's own fetch. */
export function mapAlert(a: BootstrapAlert): WeatherAlert {
  return {
    id: a.id,
    event: a.event,
    severity: a.severity as WeatherAlert['severity'],
    headline: a.headline,
    description: a.description,
    areaDesc: a.areaDesc,
    onset: new Date(a.onset),
    expires: new Date(a.expires),
    coordinates: a.coordinates,
    centroid: a.centroid,
    countryCode: a.countryCode,
    source: a.source,
    geometryPrecision: a.geometryPrecision,
    issuedBy: a.issuedBy || a.authority || undefined,
    sourceUrl: a.sourceUrl || undefined,
  };
}

export async function fetchWeatherAlerts(): Promise<WeatherAlert[]> {
  return breaker.execute(async () => {
    const hydrated = getHydratedData('weatherAlerts') as { alerts?: BootstrapAlert[] } | undefined;
    if (hydrated?.alerts?.length) {
      return hydrated.alerts.map(mapAlert);
    }

    // `&public=1` + credentials:'omit' is the CDN-shielded read (#5386). The
    // bare `?keys=weatherAlerts` URL still answers anonymously but is no-store,
    // because it is also the URL credentialed callers use and a cached entry
    // there would answer an invalid key with this anonymous 200. The map embed
    // has no tier hydration, so this fetch — not getHydratedData — is its
    // primary path and the one that needs the cache entry.
    // The literal matches getHydratedData('weatherAlerts') above and is pinned by
    // tests/weather-public-bootstrap-url.test.mts. Deliberately NOT imported from
    // shared/bootstrap-tier-keys.js: this module is in the embed bundle, and that
    // import would pull the whole 127-entry registry in for one 13-char string.
    const resp = await fetch(
      toApiUrl('/api/bootstrap?keys=weatherAlerts&public=1'),
      { credentials: 'omit', signal: AbortSignal.timeout(8000) },
    );
    if (!resp.ok) throw new Error(`Bootstrap fetch failed: ${resp.status}`);
    const json = await resp.json() as { data?: { weatherAlerts?: { alerts?: BootstrapAlert[] } } };
    const alerts = json.data?.weatherAlerts?.alerts;
    if (alerts?.length) return alerts.map(mapAlert);

    throw new Error('No weather data in bootstrap');
  }, []);
}

export function getSeverityColor(severity: WeatherAlert['severity']): string {
  switch (severity) {
    case 'Extreme': return getCSSColor('--semantic-critical');
    case 'Severe': return getCSSColor('--semantic-high');
    case 'Moderate': return getCSSColor('--semantic-elevated');
    case 'Minor': return getCSSColor('--semantic-elevated');
    default: return getCSSColor('--text-dim');
  }
}

const SEVERITY_RANK: Record<string, number> = { Extreme: 4, Severe: 3, Moderate: 2, Minor: 1 };

/**
 * Alerts grouped by the map point they are drawn at (#11863). Feeds such as
 * WMO SWIC place every regional warning of a country on one centroid, so the
 * map draws one marker per group and the popup lists the whole group. Each
 * group leads with its most severe alert (ties keep input order), which is
 * the alert the marker shows. Alerts without a centroid are left out.
 */
export function groupWeatherAlertsByPoint(alerts: readonly WeatherAlert[]): WeatherAlert[][] {
  const groups = new Map<string, WeatherAlert[]>();
  for (const alert of alerts) {
    if (!alert.centroid || alert.centroid.length !== 2) continue;
    const key = `${alert.centroid[0].toFixed(4)},${alert.centroid[1].toFixed(4)}`;
    const group = groups.get(key);
    if (group) group.push(alert);
    else groups.set(key, [alert]);
  }
  return [...groups.values()].map((group) =>
    group.length > 1
      ? [...group].sort((a, b) => (SEVERITY_RANK[b.severity] ?? 0) - (SEVERITY_RANK[a.severity] ?? 0))
      : group,
  );
}
