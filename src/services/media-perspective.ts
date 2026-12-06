import { NewsServiceClient } from '@/services/generated-rpc-clients';
import { getRpcBaseUrl } from '@/services/rpc-client';
import { premiumFetch } from '@/services/premium-fetch';
import { getAuthState } from '@/services/auth-state';
import { t } from '@/services/i18n';
import { readClientEntitlementBelief } from '@/services/panel-gating';
import { classifyPremiumDenial } from '@/services/premium-denial';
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

function isPlanDenial(status: number, body: unknown): boolean {
  let errorCode: string | null = null;
  try {
    const parsed: unknown = typeof body === 'string' ? JSON.parse(body) : null;
    const code = (parsed as { error?: unknown } | null)?.error;
    if (typeof code === 'string') errorCode = code;
  } catch {
    errorCode = null;
  }
  const belief = readClientEntitlementBelief(getAuthState());
  return classifyPremiumDenial({ status, errorCode, belief }) === 'upgrade_required';
}

export function audienceLabel(audience: string): string {
  if (audience === 'domestic') return t('components.mediaPerspective.audienceDomestic');
  if (audience === 'international') return t('components.mediaPerspective.audienceInternational');
  if (audience === 'diaspora') return t('components.mediaPerspective.audienceDiaspora');
  return t('components.mediaPerspective.audienceUnknown');
}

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
    const { statusCode, body } = (error ?? {}) as { statusCode?: unknown; body?: unknown };
    if (typeof statusCode === 'number' && isPlanDenial(statusCode, body)) return { kind: 'locked' };
    if (signal?.aborted) throw error;
    return { kind: 'unavailable' };
  }
}

export const FRAMING_LABELS = [
  { key: 'favorable', label: 'framingFavorable' },
  { key: 'neutral', label: 'framingNeutral' },
  { key: 'critical', label: 'framingCritical' },
  { key: 'hostile', label: 'framingHostile' },
] as const;

/** True when no headline in any group carries a framing label yet. */
export function isFramingUnlabelled(groups: readonly MediaPerspectiveGroup[]): boolean {
  return groups.every((group) => FRAMING_LABELS.every(({ key }) => !(group.framing?.[key] ?? 0)));
}

/** Plain-word framing counts for one group, e.g. "Favourable: 2, Critical: 1, Not labelled: 3". */
export function describeFraming(group: MediaPerspectiveGroup): string {
  const framing = group.framing;
  if (!framing) return '';
  const parts = FRAMING_LABELS.flatMap(({ key, label }) => (framing[key] > 0 ? [t(`components.mediaPerspective.${label}`, { count: framing[key] })] : []));
  if (framing.unlabeled > 0) parts.push(t('components.mediaPerspective.framingUnlabeled', { count: framing.unlabeled }));
  return parts.join(', ');
}
