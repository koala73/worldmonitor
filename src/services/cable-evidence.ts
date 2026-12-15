import type { UnderseaCable } from '@/types';
import type { CountryConnectivity, InternetOutage } from '@/generated/client/worldmonitor/infrastructure/v1/service_client';
import { withTimeout } from '@/utils/with-timeout';
import { fetchInternetConnectivity, fetchOutageReports } from '@/services/infrastructure';

const AARNET = 'https://status.aarnet.edu.au';
const CURRENT_MS = 90 * 60_000;
const HISTORY_MS = 90 * 86_400_000;

export interface CableObservation {
  source: 'AARNet' | 'IODA' | 'Cloudflare Radar';
  summary: string;
  observedAt: number;
  expiresAt: number;
  historyUntil?: number;
  url?: string;
}

function routes(cable: UnderseaCable): string[] {
  const points = cable.landingPoints ?? [];
  if (!points.some(p => p.country === 'SG')) return [];
  const origins = [];
  if (points.some(p => p.country === 'AU' && p.city === 'Perth')) origins.push('Perth');
  if (points.some(p => p.country === 'GU')) origins.push('Guam');
  return origins;
}

function operatorNotices(cable: UnderseaCable, feed: unknown, now: number): CableObservation[] {
  const page = feed as { page?: { id?: string }; incidents?: unknown[] } | null;
  if (page?.page?.id !== 'br7szhlnwrsn' || !Array.isArray(page.incidents)) return [];
  const latest = new Map<string, CableObservation>();
  const origins = routes(cable);
  for (const incident of page.incidents) {
    const entry = incident as { id?: string; status?: string; resolved_at?: string; incident_updates?: unknown[] } | null;
    if (typeof entry?.id !== 'string' || !/^[a-z0-9]{12}$/.test(entry.id) || !Array.isArray(entry.incident_updates)) continue;
    const resolved = entry.status === 'resolved' ? Date.parse(entry.resolved_at ?? '') : Infinity;
    if (!['investigating', 'identified', 'monitoring', 'resolved'].includes(entry.status ?? '')) continue;
    if (entry.status === 'resolved' && !(resolved <= now)) continue;
    for (const update of entry.incident_updates) {
      const row = update as { body?: string; created_at?: string } | null;
      if (typeof row?.body !== 'string' || typeof row.created_at !== 'string' || !/(Z|[+-]\d\d:\d\d)$/.test(row.created_at)) continue;
      const observedAt = Date.parse(row.created_at);
      if (!Number.isFinite(observedAt) || observedAt > now || now - observedAt >= HISTORY_MS) continue;
      for (const line of row.body.split(/\r?\n/)) {
        const match = /^(Perth|Guam)\s*[-–—]\s*Singapore:\s*.+$/i.exec(line.trim());
        const origin = origins.find(name => name.toLowerCase() === match?.[1]?.toLowerCase());
        if (!origin || !/\b(repairs?|restored|restoration|subsea|cable|fault)\b/i.test(line)) continue;
        if ((latest.get(origin)?.observedAt ?? 0) >= observedAt) continue;
        latest.set(origin, {
          source: 'AARNet', summary: line.trim().slice(0, 240), observedAt,
          expiresAt: Math.min(observedAt + CURRENT_MS, resolved), historyUntil: observedAt + HISTORY_MS,
          url: `${AARNET}/incidents/${entry.id}`,
        });
      }
    }
  }
  return [...latest.values()];
}

function connectivityEvidence(
  cable: UnderseaCable, countries: CountryConnectivity[], outages: InternetOutage[], now: number,
): CableObservation[] {
  const points = cable.landingPoints ?? [];
  const result: CableObservation[] = [];
  for (const country of countries) {
    if (!points.some(p => p.country === country?.countryCode)) continue;
    for (const [name, signal] of [['Active probing', country.activeProbing], ['BGP', country.bgp]] as const) {
      if (!signal || !['degraded', 'outage', 'blackout'].includes(signal.band)) continue;
      result.push({ source: 'IODA', summary: `${country.countryCode} · ${name} · ${signal.band}`,
        observedAt: signal.latestAt, expiresAt: signal.latestAt + CURRENT_MS });
    }
  }
  for (const report of outages) {
    if (!Array.isArray(report?.categories) || !report.categories.includes('Cloudflare Radar') || report.endedAt !== 0) continue;
    if (!points.some(p => p.countryName === report.country || p.country === report.country)) continue;
    result.push({ source: 'Cloudflare Radar', summary: report.title, observedAt: report.detectedAt,
      expiresAt: report.detectedAt + CURRENT_MS });
  }
  return result.filter(e => Number.isFinite(e.observedAt) && e.observedAt > 0 && e.observedAt <= now && now < e.expiresAt);
}

export async function fetchCableEvidence(cable: UnderseaCable, show: (item: CableObservation) => void): Promise<void> {
  if (!cable.landingPoints?.length) return;
  await Promise.allSettled([
    routes(cable).length ? fetch(`${AARNET}/api/v2/incidents.json`, {
      credentials: 'omit', signal: AbortSignal.timeout(6000),
    }).then(r => r.ok ? r.json() : null)
      .then(feed => operatorNotices(cable, feed, Date.now()).forEach(show)) : null,
    fetchInternetConnectivity().then(data => connectivityEvidence(cable, data.countries, [], Date.now()).forEach(show)),
    // Limit the popup wait without cancelling the outage layer's shared request.
    withTimeout(fetchOutageReports(), 6000, 'cable-radar')
      .then(reports => connectivityEvidence(cable, [], reports, Date.now()).forEach(show)),
  ]);
}
