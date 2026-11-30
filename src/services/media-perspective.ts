import { NewsServiceClient } from '@/services/generated-rpc-clients';
import { getRpcBaseUrl } from '@/services/rpc-client';
import { premiumFetch } from '@/services/premium-fetch';
import type {
  ListMediaPerspectiveResponse,
  MediaPerspectiveGroup,
} from '@/generated/client/worldmonitor/news/v1/service_client';

export type CountryPerspective = ListMediaPerspectiveResponse;

export type CountryPerspectiveResult =
  | { kind: 'ok'; perspective: CountryPerspective }
  | { kind: 'locked' }
  | { kind: 'unavailable' };

const COUNTRY_PERSPECTIVE_TIMEOUT_MS = 10_000;

let client: InstanceType<typeof NewsServiceClient> | null = null;

/**
 * How outlets in each home country and audience covered one subject country
 * (ListMediaPerspective, a Pro route). `locked` means the account is not
 * entitled; `unavailable` means the read failed or the server had no data.
 */
export async function fetchCountryPerspective(
  subjectCountry: string,
  outletRegion: string,
  signal?: AbortSignal,
): Promise<CountryPerspectiveResult> {
  client ??= new NewsServiceClient(getRpcBaseUrl(), { fetch: premiumFetch });
  const timeout = AbortSignal.timeout(COUNTRY_PERSPECTIVE_TIMEOUT_MS);
  try {
    const perspective = await client.listMediaPerspective(
      { subjectCountry, outletCountries: [], audience: '', windowHours: 0, outletRegions: outletRegion ? [outletRegion] : [] },
      { signal: signal ? AbortSignal.any([signal, timeout]) : timeout },
    );
    return perspective.state === 'unavailable' ? { kind: 'unavailable' } : { kind: 'ok', perspective };
  } catch (error) {
    // Read the status off the error: importing the generated ApiError class
    // would pull the lazily loaded RPC client into this chunk.
    const status = (error as { statusCode?: unknown } | null)?.statusCode;
    if (status === 401 || status === 403) return { kind: 'locked' };
    if (signal?.aborted) throw error;
    return { kind: 'unavailable' };
  }
}

export const FRAMING_LABELS = [
  { key: 'favorable', label: 'favourable' },
  { key: 'neutral', label: 'neutral' },
  { key: 'critical', label: 'critical' },
  { key: 'hostile', label: 'hostile' },
] as const;

/** True when no headline in any group carries a framing label yet. */
export function isFramingUnlabelled(groups: readonly MediaPerspectiveGroup[]): boolean {
  return groups.every((group) => FRAMING_LABELS.every(({ key }) => !(group.framing?.[key] ?? 0)));
}

/** Plain-word framing counts for one group, e.g. "2 favourable, 1 critical, 3 not labelled". */
export function describeFraming(group: MediaPerspectiveGroup): string {
  const framing = group.framing;
  if (!framing) return '';
  const parts = FRAMING_LABELS.flatMap(({ key, label }) => (framing[key] > 0 ? [`${framing[key]} ${label}`] : []));
  if (framing.unlabeled > 0) parts.push(`${framing.unlabeled} not labelled`);
  return parts.join(', ');
}
