/**
 * Cloudflare Radar vs IODA, per country.
 *
 * The two sources answer different questions. Radar outages are curated
 * events, often regional or scoped to one network. IODA here is the whole
 * country's reachability right now. So a regional Radar outage beside a normal
 * IODA reading is not a contradiction, and only a live NATIONWIDE Radar outage
 * that IODA reads as normal counts as the sources disagreeing.
 */

import type { CountryConnectivity } from '@/generated/client/worldmonitor/infrastructure/v1/service_client';
import type { InternetOutage } from '@/types';

export type IodaBand = 'normal' | 'degraded' | 'outage' | 'blackout';
/** `unmeasured`: off the IODA watchlist, IODA could not read it, or the reading has expired. */
export type IodaReading = IodaBand | 'unmeasured';
/** The strongest live Radar outage in the country. */
export type RadarReading = 'nationwide' | 'regional' | 'none';

export type SourceVerdict =
  /** Both sources see a disruption. */
  | 'agree'
  /** Radar reports a live nationwide outage; IODA reads the country as normal. */
  | 'disagree'
  /** Radar reports a nationwide outage; IODA sees only a small dip. */
  | 'partial'
  /** Radar reports a regional outage; IODA reads the country as normal, as expected for a local event. */
  | 'regional'
  /** IODA sees a disruption that Radar does not report. */
  | 'ioda-only'
  /** Radar reports an outage in a country IODA did not measure. */
  | 'unmeasured';

export interface SourceComparisonRow {
  countryCode: string;
  countryName: string;
  radar: RadarReading;
  ioda: IodaReading;
  /** IODA's worse datasource ratio (0-1), or null when unmeasured. */
  iodaRatio: number | null;
  verdict: SourceVerdict;
}

// Unmeasured sorts below normal; a positive rank means IODA sees a disruption.
const IODA_RANK: Record<IodaReading, number> = { unmeasured: -1, normal: 0, degraded: 1, outage: 2, blackout: 3 };
const isDisrupted = (reading: IodaReading): boolean => IODA_RANK[reading] > 0;
/**
 * The scorer's own staleness limit (scripts/lib/ioda-connectivity.mjs
 * MAX_READING_AGE_MS). A reading older than this, kept by the cache while
 * refreshes fail, describes the past and must not contradict a live outage.
 */
export const IODA_MAX_READING_AGE_MS = 6 * 60 * 60 * 1000;
const VERDICT_ORDER: Record<SourceVerdict, number> = {
  disagree: 0, agree: 1, partial: 2, 'ioda-only': 3, unmeasured: 4, regional: 5,
};

const SIGNAL_BANDS = new Set<string>(['normal', 'degraded', 'outage', 'blackout']);

/**
 * The country's IODA reading at `nowMs`. A country the seeder could not read
 * stays unmeasured. Each datasource expires on its own,
 * so an expired signal cannot keep voting beside a fresh one. When every
 * measured signal is current the published country band stands; otherwise
 * the band is the worse of the current signals. The ratio is the lower of the
 * current signals' ratios, or null when nothing is current.
 */
export function currentIodaReading(
  country: CountryConnectivity | undefined,
  nowMs: number,
): { reading: IodaReading; ratio: number | null } {
  const band = country?.band;
  if (!band || !SIGNAL_BANDS.has(band)) return { reading: 'unmeasured', ratio: null };
  const measured = [country?.activeProbing, country?.bgp]
    .filter((s): s is NonNullable<typeof s> => !!s && SIGNAL_BANDS.has(s.band) && Number.isFinite(s.ratio));
  const current = measured.filter((s) => Number.isFinite(s.latestAt) && nowMs - s.latestAt <= IODA_MAX_READING_AGE_MS);
  if (!current.length) return { reading: 'unmeasured', ratio: null };
  const ratio = Math.min(...current.map((s) => s.ratio));
  if (current.length === measured.length) {
    return { reading: band as IodaBand, ratio };
  }
  const worst = current.reduce((a, b) => (IODA_RANK[b.band as IodaBand] > IODA_RANK[a.band as IodaBand] ? b : a));
  return { reading: worst.band as IodaBand, ratio };
}

function verdictFor(radar: RadarReading, ioda: IodaReading): SourceVerdict | null {
  if (radar === 'none') {
    return isDisrupted(ioda) ? 'ioda-only' : null;
  }
  if (ioda === 'unmeasured') return 'unmeasured';
  if (radar === 'nationwide') {
    if (ioda === 'normal') return 'disagree';
    return ioda === 'degraded' ? 'partial' : 'agree';
  }
  return ioda === 'normal' ? 'regional' : 'agree';
}

/**
 * One row per country that either source flags. Radar contributes only live
 * outages (no end date); IODA contributes degraded, outage and blackout.
 * `codeForName` resolves Radar's country names to ISO codes; IODA readings
 * are judged against `nowMs`.
 */
export function compareOutageSources(
  outages: InternetOutage[],
  connectivity: CountryConnectivity[],
  codeForName: (name: string) => string | null,
  nowMs: number,
): SourceComparisonRow[] {
  const radarByCode = new Map<string, { name: string; reading: RadarReading }>();
  for (const outage of outages) {
    if (outage.endDate) continue;
    const code = codeForName(outage.country);
    if (!code) continue;
    const reading: RadarReading = outage.severity === 'total' ? 'nationwide' : 'regional';
    const prior = radarByCode.get(code);
    if (!prior || (reading === 'nationwide' && prior.reading !== 'nationwide')) {
      radarByCode.set(code, { name: outage.country, reading });
    }
  }
  const iodaByCode = new Map(connectivity.map((c) => [c.countryCode, c]));

  const codes = new Set<string>([...radarByCode.keys()]);
  for (const c of connectivity) {
    const { reading } = currentIodaReading(c, nowMs);
    if (isDisrupted(reading)) codes.add(c.countryCode);
  }

  const rows: SourceComparisonRow[] = [];
  for (const code of codes) {
    const radar = radarByCode.get(code)?.reading ?? 'none';
    const country = iodaByCode.get(code);
    const { reading: ioda, ratio } = currentIodaReading(country, nowMs);
    const verdict = verdictFor(radar, ioda);
    if (!verdict) continue;
    rows.push({
      countryCode: code,
      countryName: country?.countryName || radarByCode.get(code)?.name || code,
      radar,
      ioda,
      iodaRatio: ratio,
      verdict,
    });
  }
  return rows.sort((a, b) =>
    VERDICT_ORDER[a.verdict] - VERDICT_ORDER[b.verdict]
    || IODA_RANK[b.ioda] - IODA_RANK[a.ioda]
    || a.countryName.localeCompare(b.countryName, 'en-US'));
}
