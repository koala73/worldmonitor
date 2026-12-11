export const SANCTIONS_AUTHORITIES = ['US', 'EU', 'UK', 'UN', 'CA'] as const;
export type SanctionsAuthority = typeof SANCTIONS_AUTHORITIES[number];

export function sourceListToAuthority(source: string): SanctionsAuthority | null {
  const value = String(source || '').trim();
  if (!value) return null;
  const lower = value.toLowerCase();
  if (lower === 'eu-fsf' || lower === 'eu') return 'EU';
  if (lower === 'uk-fcdo' || lower === 'uk') return 'UK';
  if (lower === 'un-sc' || lower === 'un') return 'UN';
  if (lower === 'sema-ca' || lower === 'sema' || lower === 'ca') return 'CA';
  if (
    value === 'SDN'
    || value === 'CONSOLIDATED'
    || value.startsWith('CSL-')
    || value.startsWith('US-')
    || lower === 'us'
    || lower === 'ofac'
  ) return 'US';
  return null;
}

export function authoritiesForSourceLists(sourceLists?: readonly string[]): SanctionsAuthority[] {
  const found = new Set<SanctionsAuthority>();
  for (const source of sourceLists ?? []) {
    const authority = sourceListToAuthority(source);
    if (authority) found.add(authority);
  }
  return SANCTIONS_AUTHORITIES.filter((authority) => found.has(authority));
}

export function normalizeSanctionsAuthority(raw: string | undefined | null): SanctionsAuthority | null {
  const upper = String(raw ?? '').trim().toUpperCase();
  return (SANCTIONS_AUTHORITIES as readonly string[]).includes(upper)
    ? (upper as SanctionsAuthority)
    : null;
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
