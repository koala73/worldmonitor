import { RAW_SIGNAL_PATH } from '../../shared/country-raw-signals-model';
import { COUNTRY_SIGNAL_PATH, COUNTRY_SIGNAL_BYTES, COUNTRY_SIGNAL_WIRE_FAMILIES, type CountrySignalFamily } from '../../shared/country-signal-contract';
import { combineAbortSignals } from './timeout-signal';
import { CountrySectionError } from './country-brief-error';
import { IS_EMBEDDED_PREVIEW } from '@/utils/embedded-preview';
import type { createHostCountryFetch } from './country-brief-host-transport';
import { ClimateServiceClient, IntelligenceServiceClient, MarketServiceClient, MilitaryServiceClient, MaritimeServiceClient, EconomicServiceClient, TradeServiceClient, SupplyChainServiceClient, ResilienceServiceClient, ScorecardServiceClient, PredictionServiceClient } from '@/services/generated-rpc-clients';
import { getRpcBaseUrl } from '@/services/rpc-client';
import { premiumFetch } from '@/services/premium-fetch';
import { hasPremiumAccess } from '@/services/panel-gating';
import { HS2_SHORT_LABELS, SEEDED_HS2_CODES } from '../../shared/hs2-sectors';

function createCountryBriefSource(fetcher: typeof fetch & { clear?: () => void; settleMandatoryReads?: (signal?: AbortSignal) => Promise<void>; selectAdmission?: (token: string) => void }, mode: 'website' | 'host') {
  const base = mode === 'host' ? 'https://www.worldmonitor.app' : getRpcBaseUrl();
  const options = { fetch: fetcher };
  const intelligence = new IntelligenceServiceClient(base, mode === 'website' ? { fetch: fetchWebsiteCountrySignals } : options);
  const supply = new SupplyChainServiceClient(base, options);
  const resilience = new ResilienceServiceClient(base, options);
  const scorecard = new ScorecardServiceClient(base, options);
  return {
    mode,
    canRequestPremium: () => mode === 'host' || (!IS_EMBEDDED_PREVIEW && hasPremiumAccess()),
    fetch: fetcher,
    settleMandatoryReads: fetcher.settleMandatoryReads ?? (async () => {}),
    countrySignals: async (code: string, family: CountrySignalFamily, signal: AbortSignal) => {
      signal.throwIfAborted();
      const wire = COUNTRY_SIGNAL_WIRE_FAMILIES.find(value => value === `COUNTRY_SIGNAL_FAMILY_${family.toUpperCase()}`)!;
      // The schema chunk is only needed to parse the reply, so it loads while
      // the request is in flight instead of in front of it.
      const [{ countrySignalOutcomeSchema }, result] = await Promise.all([
        import('../../shared/country-signal-observations'),
        intelligence.getCountrySignalObservations({ countryCode: code, family: wire, windowIndex: 0, cursor: '' }, { signal }),
      ]);
      signal.throwIfAborted();
      if (result.countryCode !== code || result.family !== wire) throw new Error('Country source identity mismatch');
      const outcome = countrySignalOutcomeSchema.parse(JSON.parse(result.outcomeJson));
      if (outcome.countryCode !== code || outcome.family !== family) throw new Error('Country outcome identity mismatch');
      return outcome;
    },
    countryFlightPage: async (code: string, windowIndex: number, cursor: string, signal: AbortSignal) => {
      const result = await intelligence.getCountrySignalObservations({ countryCode: code, family: 'COUNTRY_SIGNAL_FAMILY_FLIGHT_PAGE', windowIndex, cursor }, { signal });
      signal.throwIfAborted();
      if (result.countryCode !== code || result.family !== 'COUNTRY_SIGNAL_FAMILY_FLIGHT_PAGE' || result.windowIndex !== windowIndex || !result.flightPage) throw new Error('Country flight identity mismatch');
      return result.flightPage;
    },
    signalsRaw: async (code: string, signal: AbortSignal) => {
      if (mode !== 'host') throw new Error('Raw Signals reader requires a country host connection.');
      const requestSignal = combineAbortSignals([signal, AbortSignal.timeout(30_000)]);
      requestSignal.throwIfAborted();
      const [{ rawSignalsValueSchema }, response] = await Promise.all([
        import('../../shared/country-raw-signals'),
        fetcher(`${base}${RAW_SIGNAL_PATH}?country_code=${code}`, { signal: requestSignal }),
      ]);
      requestSignal.throwIfAborted();
      const value = rawSignalsValueSchema.parse(await response.json());
      requestSignal.throwIfAborted();
      if (value.countryCode !== code) throw new Error('Signals country identity mismatch');
      return value;
    },
    clearLoadedData: () => { fetcher.clear?.(); },
    selectAdmission: (token: string) => { fetcher.selectAdmission?.(token); },
    intelligence,
    market: new MarketServiceClient(base, options),
    economic: new EconomicServiceClient(base, options),
    trade: new TradeServiceClient(base, options),
    military: new MilitaryServiceClient(base, options),
    vessels: new MaritimeServiceClient(base, options),
    prediction: new PredictionServiceClient(base, options),
    supply,
    atlas: (code: string, signal: AbortSignal) => {
      const detailClient = new SupplyChainServiceClient(base, { fetch: (input, init) => {
        if (mode === 'website') return fetcher(input, { ...init, signal });
        const url = new URL(input instanceof Request ? input.url : String(input), base);
        url.searchParams.set('country_code', code);
        return fetcher(url, { ...init, signal });
      } });
      return {
        getPipelineDetail: (args: Parameters<typeof supply.getPipelineDetail>[0]) => detailClient.getPipelineDetail(args, { signal }),
        getStorageFacilityDetail: (args: Parameters<typeof supply.getStorageFacilityDetail>[0]) => detailClient.getStorageFacilityDetail(args, { signal }),
        getFuelShortageDetail: (args: Parameters<typeof supply.getFuelShortageDetail>[0]) => detailClient.getFuelShortageDetail(args, { signal }),
        listEnergyDisruptions: async (args: Parameters<typeof supply.listEnergyDisruptions>[0]) => {
          const result = await supply.listEnergyDisruptions({ assetId: '', assetType: '', ongoingOnly: false }, { signal });
          if (result.upstreamUnavailable) throw new Error('Disruption timeline is unavailable.');
          return { ...result, events: result.events.filter(event => event.assetId === args.assetId && event.assetType === args.assetType && event.countries.includes(code)) };
        },
      };
    },
    // Hosted reads go through the country-scoped reservoirs reader, which needs the country.
    reservoirLevels: (code: string, signal: AbortSignal) => new ClimateServiceClient(base, { fetch: (input, init) => {
      if (mode === 'website') return fetcher(input, { ...init, signal });
      const url = new URL(input instanceof Request ? input.url : String(input), base);
      url.searchParams.set('country_code', code);
      return fetcher(url, { ...init, signal });
    } }).listReservoirLevels({}, { signal }),
    food: async (code: string, signal: AbortSignal) => mode === 'website' ? (await import('@/services/resilience')).getFoodStocks({ countryCode: code, signal }) : resilience.getFoodStocks({ countryCode: code, commodity: '' }, { signal }),
    demographics: async (code: string, signal: AbortSignal) => mode === 'website' ? (await import('@/services/resilience')).getDemographicsCapability({ countryCode: code, signal }) : resilience.getDemographicsCapability({ countryCode: code }, { signal }),
    factors: async (code: string, signal: AbortSignal) => mode === 'website' ? (await import('@/services/scorecard')).getFiveFactorScorecard(code, signal) : scorecard.getFiveFactorScorecard({ countryCode: code }, { signal }),
    resilience: async (code: string, signal: AbortSignal) => mode === 'website' ? (await import('@/services/resilience')).getResilienceScore(code) : resilience.getResilienceScore({ countryCode: code }, { signal }),
    cost: async (code: string, chokepoint: string, days: number, signal: AbortSignal) => mode === 'website' ? (await import('@/services/supply-chain')).fetchMultiSectorCostShock(code, chokepoint, days, { signal }) : supply.getMultiSectorCostShock({ iso2: code, chokepointId: chokepoint, closureDays: days }, { signal }),
    bypass: async (chokepointId: string, signal: AbortSignal) => mode === 'website' ? (await import('@/services/supply-chain')).fetchBypassOptions(chokepointId, 'container', 100) : supply.getBypassOptions({ chokepointId, cargoType: 'container', closurePct: 100 }, { signal }),
    chokepoints: async (signal: AbortSignal) => mode === 'website' ? (await import('@/services/supply-chain')).fetchChokepointStatus() : supply.getChokepointStatus({}, { signal }),
    exposure: async (code: string, signal: AbortSignal) => {
      if (mode === 'website') return (await import('@/services/supply-chain')).fetchMultiSectorExposure(code);
      const results = await Promise.all(SEEDED_HS2_CODES.map(async hs2 => {
        const exposure = await supply.getCountryChokepointIndex({ iso2: code, hs2 }, { signal });
        if (!exposure.exposures.length) return null;
        const dep = await supply.getSectorDependency({ iso2: code, hs2 }, { signal });
        return { hs2, label: HS2_SHORT_LABELS[hs2] ?? hs2, primaryChokepointId: exposure.primaryChokepointId, primaryChokepointName: exposure.exposures[0]?.chokepointName ?? exposure.primaryChokepointId, exposureScore: exposure.exposures[0]?.exposureScore ?? 0, vulnerabilityIndex: exposure.vulnerabilityIndex, dependencyFlag: dep.flags[0] ?? '', primaryExporterIso2: dep.primaryExporterIso2, primaryExporterShare: dep.primaryExporterShare, fetchedAt: exposure.fetchedAt };
      }));
      return results.filter(result => result !== null).sort((a, b) => b.vulnerabilityIndex - a.vulnerabilityIndex);
    },
  };
}
export type CountryBriefSource = ReturnType<typeof createCountryBriefSource>;
export const createWebsiteCountryBriefSource = () => createCountryBriefSource(premiumFetch, 'website');
async function fetchWebsiteCountrySignals(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input), window.location.origin);
  if (url.pathname !== COUNTRY_SIGNAL_PATH) return premiumFetch(input, init);
  const signal = combineAbortSignals([init?.signal ?? (input instanceof Request ? input.signal : new AbortController().signal), AbortSignal.timeout(15_000)]);
  const withinDeadline = <T>(work: Promise<T>) => new Promise<T>((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
  const pending = premiumFetch(input, { ...init, signal });
  void pending.then(response => { if (signal.aborted) void response.body?.cancel().catch(() => {}); }, () => {});
  const response = await withinDeadline(pending);
  if (response.status === 401 || response.status === 403) {
    void response.body?.cancel().catch(() => {});
    const billing = response.headers.get('X-Billing-Verification');
    throw new CountrySectionError('locked', billing ? `Country Signals authorization denied (${billing}).` : 'This connection is not authorized for Country Signals.');
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Country signal body unavailable');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await withinDeadline(reader.read());
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > COUNTRY_SIGNAL_BYTES) throw new Error('Country Signals exceeds byte limit');
      chunks.push(chunk.value);
    }
    signal.throwIfAborted();
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (response.ok) {
      const { countrySignalResponseSchema } = await withinDeadline(import('../../shared/country-signal-observations'));
      signal.throwIfAborted();
      countrySignalResponseSchema.parse(JSON.parse(text));
    }
    return new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers });
  } finally { void reader.cancel().catch(() => {}); }
}

export async function createHostCountryBriefSource(call: Parameters<typeof createHostCountryFetch>[0]) {
  const { createHostCountryFetch } = await import('./country-brief-host-transport');
  return createCountryBriefSource(createHostCountryFetch(call), 'host');
}
