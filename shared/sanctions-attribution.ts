export const SANCTIONS_AUTHORITIES = ['US', 'EU', 'UK', 'UN', 'CA'] as const;
export type SanctionsAuthority = typeof SANCTIONS_AUTHORITIES[number];

const SOURCE_AUTH: Record<string, SanctionsAuthority> = {
  'eu-fsf': 'EU', eu: 'EU', 'uk-fcdo': 'UK', uk: 'UK', 'un-sc': 'UN', un: 'UN',
  'sema-ca': 'CA', sema: 'CA', ca: 'CA', sdn: 'US', consolidated: 'US', us: 'US', ofac: 'US',
};

export function sourceListToAuthority(source: string): SanctionsAuthority | null {
  const s = String(source || '').trim();
  return SOURCE_AUTH[s.toLowerCase()] ?? (s.startsWith('CSL-') || s.startsWith('US-') ? 'US' : null);
}

export function authoritiesForSourceLists(sourceLists?: readonly string[]): SanctionsAuthority[] {
  const found = new Set<SanctionsAuthority>();
  for (const s of sourceLists ?? []) {
    const a = sourceListToAuthority(s);
    if (a) found.add(a);
  }
  return SANCTIONS_AUTHORITIES.filter((a) => found.has(a));
}

export function normalizeSanctionsAuthority(raw: string | undefined | null): SanctionsAuthority | null {
  const u = String(raw ?? '').trim().toUpperCase();
  return (SANCTIONS_AUTHORITIES as readonly string[]).includes(u) ? (u as SanctionsAuthority) : null;
}

interface FlagRegistryCounts {
  countryCode: string;
  countryName: string;
  vesselCount?: number;
  newVesselCount?: number;
  aircraftCount?: number;
  newAircraftCount?: number;
}

// Snapshots written before aircraft registries were counted carry no aircraft fields.
export function normalizeFlagRegistries(rows: FlagRegistryCounts[] | undefined) {
  return (rows ?? []).map(row => ({
    countryCode: row.countryCode,
    countryName: row.countryName,
    vesselCount: row.vesselCount ?? 0,
    newVesselCount: row.newVesselCount ?? 0,
    aircraftCount: row.aircraftCount ?? 0,
    newAircraftCount: row.newAircraftCount ?? 0,
  }));
}

interface AttributionCounts {
  entryCount: number;
  vesselCount: number;
  aircraftCount: number;
}

// Older seeds placed unattributed records in the truncated country ranking.
// If the row was omitted, its count cannot be recovered from that snapshot.
export function splitSanctionsAttribution<Country extends AttributionCounts & { countryCode: string }>(
  countries: Country[],
  unattributed?: AttributionCounts,
): { countries: Country[]; unattributed?: AttributionCounts } {
  const unknown = countries.find(row => row.countryCode === 'XX');
  if (!unknown) return { countries, ...(unattributed ? { unattributed } : {}) };

  const { entryCount, vesselCount, aircraftCount } = unknown;
  return {
    countries: countries.filter(row => row.countryCode !== 'XX'),
    unattributed: unattributed ?? { entryCount, vesselCount, aircraftCount },
  };
}
