export const CYBER_INCIDENT_KINDS = ['breach', 'ransomware', 'ddos', 'intrusion', 'other'] as const;
export type CyberIncidentKind = (typeof CYBER_INCIDENT_KINDS)[number];

export const CYBER_INCIDENTS_WINDOW_DAYS = 7;
export const CYBER_INCIDENT_MAX_SOURCES = 5;
export const CYBER_INCIDENTS_MAX_INCIDENTS = 2000;

export interface CyberIncidentSource {
  title: string;
  link: string;
  publisher: string;
  publishedAt: number;
  /** The attack type this report gave; lets a revoked report's type be dropped. */
  kind?: CyberIncidentKind;
  /** The victim this report named; lets a revocation rebuild the marker's identity. */
  victim?: string;
}

export interface CyberIncident {
  /** `${country}:${victimSlug}`; a country-level report uses `${country}:_country`. */
  id: string;
  /** null marks a report of attacks on a country that names no single organisation. */
  victim: string | null;
  /** Other spellings already merged into this incident, kept so the next run joins them again. */
  aliases?: string[];
  /** ISO 3166-1 alpha-2 code of the victim, never of the attacker. */
  country: string;
  kind: CyberIncidentKind;
  lat: number;
  lon: number;
  firstReportedAt: number;
  lastReportedAt: number;
  /** Newest first, deduplicated by link. */
  sources: CyberIncidentSource[];
}

export interface CyberIncidentsSnapshot {
  incidents: CyberIncident[];
  windowDays: typeof CYBER_INCIDENTS_WINDOW_DAYS;
  generatedAt: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 8.64e15;
}

function isHttpUrl(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  try {
    const { protocol } = new URL(value);
    return protocol === 'https:' || protocol === 'http:';
  } catch {
    return false;
  }
}

function isSource(value: unknown): value is CyberIncidentSource {
  return isRecord(value)
    && typeof value.title === 'string' && value.title.length > 0
    && isHttpUrl(value.link)
    && typeof value.publisher === 'string'
    && isTimestamp(value.publishedAt);
}

function isIncident(value: unknown): value is CyberIncident {
  if (!isRecord(value)) return false;
  const { id, victim, country, kind, lat, lon, firstReportedAt, lastReportedAt, sources } = value;
  return typeof country === 'string' && /^[A-Z]{2}$/.test(country)
    && typeof id === 'string' && id.startsWith(`${country}:`) && id.length > country.length + 1
    && (victim === null ? id === `${country}:_country` : typeof victim === 'string' && victim.length > 0)
    && (CYBER_INCIDENT_KINDS as readonly unknown[]).includes(kind)
    && typeof lat === 'number' && Number.isFinite(lat) && Math.abs(lat) <= 90
    && typeof lon === 'number' && Number.isFinite(lon) && Math.abs(lon) <= 180
    && isTimestamp(firstReportedAt) && isTimestamp(lastReportedAt) && firstReportedAt <= lastReportedAt
    && Array.isArray(sources) && sources.length >= 1 && sources.length <= CYBER_INCIDENT_MAX_SOURCES
    && sources.every(isSource);
}

/** Accepts an empty snapshot. Rejects any entry the map and its popup links cannot render safely. */
export function isCyberIncidentsSnapshot(value: unknown): value is CyberIncidentsSnapshot {
  return isRecord(value)
    && value.windowDays === CYBER_INCIDENTS_WINDOW_DAYS
    && isTimestamp(value.generatedAt)
    && Array.isArray(value.incidents) && value.incidents.length <= CYBER_INCIDENTS_MAX_INCIDENTS
    && value.incidents.every(isIncident);
}
