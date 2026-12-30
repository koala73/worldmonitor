import { describe, expect, it, vi } from 'vitest';
// boundary-ignore: AppContext is an aggregate type that lives in app/ by design
import type { AppContext } from '@/app/app-context';
import type { SocialUnrestEvent } from '@/types';
import type { SignalEvidence } from '../types';

vi.mock('@/services/country-geometry', () => ({
  matchCountryNamesInText: (text: string) => {
    const out: string[] = [];
    if (text.includes('France')) out.push('France');
    if (text.includes('Nigeria')) out.push('Nigeria');
    if (text.includes('Atlantis')) out.push('Atlantis');
    return out;
  },
  getCountryNameByCode: (code: string) => ({ FR: 'France', NG: 'Nigeria' })[code] ?? null,
}));
vi.mock('../country-normalization', () => ({
  normalizeToCountryCode: (country?: string, lat?: number, lon?: number) => {
    if (country) return ({ France: 'FR', Nigeria: 'NG' })[country] ?? null;
    if (lat != null && lon != null && lat > 45 && lat < 50) return 'FR';
    return null;
  },
}));

const { disasterAdapter } = await import('./disaster');
const { economicAdapter, matchEconomicEntity } = await import('./economic');
const { escalationAdapter } = await import('./escalation');
const { militaryAdapter } = await import('./military');
const { CorrelationEngine } = await import('../engine');

const NOW = Date.now();

function quake(magnitude: number, place: string): SignalEvidence {
  return {
    type: 'earthquake', source: 'usgs', severity: 50, lat: 35, lon: 139, timestamp: NOW,
    label: `M${magnitude.toFixed(1)} \u2014 ${place}`, rawData: { magnitude },
  };
}

function unrest(overrides: Partial<SocialUnrestEvent>): SocialUnrestEvent {
  return {
    id: 'fixture', title: 'Dockworkers march on parliament', eventType: 'protest', country: 'France',
    lat: 48.86, lon: 2.35, time: new Date(NOW - 60_000), severity: 'medium', sources: [], sourceType: 'acled',
    confidence: 'high', validated: true, ...overrides,
  } as SocialUnrestEvent;
}

function escalationContext(events: SocialUnrestEvent[]): AppContext {
  return { intelligenceCache: { protests: { events } } } as unknown as AppContext;
}

describe('local correlation card text', () => {
  it('pairs the strongest earthquake magnitude with its own place', () => {
    expect(disasterAdapter.generateTitle([quake(4.6, 'Honshu, Japan'), quake(6.8, 'Hokkaido, Japan')]))
      .toBe('Disaster cascade: M6.8 seismic \u2014 Hokkaido, Japan');
  });

  it('includes GDELT unrest signals at low individual severity with readable labels', () => {
    const signals = escalationAdapter.collectSignals(escalationContext([
      unrest({}),
      unrest({ id: 'gdelt', title: 'Lagos (12 reports)', country: 'Nigeria', sourceType: 'gdelt', eventType: 'civil_unrest', severity: 'low', confidence: 'low', validated: false }),
    ]));
    expect(signals.filter(s => s.type === 'conflict_event').map(s => s.country)).toEqual(['FR', 'NG']);
    const gdeltSignal = signals.find(s => s.country === 'NG');
    expect(gdeltSignal?.severity).toBe(30);
    expect(gdeltSignal?.label).toBe('Unrest signal: Lagos (12 reports)');
  });

  it('clusters commodity, crypto, and sanctions news in Economic Warfare', async () => {
    Object.defineProperty(globalThis, 'document', {
      value: { dispatchEvent() {} },
      configurable: true,
    });
    const engine = new CorrelationEngine();
    engine.registerAdapter(economicAdapter);
    await engine.run({
      latestMarkets: [
        { symbol: 'NVDA', name: 'NVIDIA', display: 'NVDA', price: 139, change: -7.5 },
      ],
      latestCommodities: [
        { symbol: 'HO=F', name: 'HO=F', display: 'HO=F', price: 3.4, change: -3.2 },
        { symbol: 'RB=F', name: 'RB=F', display: 'RB=F', price: 2.4, change: -1.8 },
        { symbol: 'GC=F', name: 'GC=F', display: 'GC=F', price: 3784, change: 2.6 },
      ],
      latestCommoditiesUpdatedAt: NOW - 60_000,
      latestCrypto: [
        { symbol: 'BTC', name: 'Bitcoin', display: 'Bitcoin', price: 49500, change: -4.5 },
        { symbol: 'SOL', name: 'Solana', display: 'Solana', price: 63, change: -6.1 },
      ],
      latestCryptoUpdatedAt: NOW - 60_000,
      latestClusters: [
        { primaryTitle: 'New oil sanctions target crude exports', threat: { level: 'high' }, lastUpdated: new Date(NOW - 60_000) },
        { primaryTitle: 'Gold hit by sanctions on bullion exports', threat: { level: 'high' }, lastUpdated: new Date(NOW - 60_000) },
        { primaryTitle: 'Export controls hit advanced semiconductors', threat: { level: 'high' }, lastUpdated: new Date(NOW - 60_000) },
      ],
    } as unknown as AppContext);

    const cards = engine.getCards('economic');
    const ids = cards.map(c => c.id);
    expect(ids).toContain('economic:oil');
    expect(ids).toContain('economic:gold');
    expect(ids).toContain('economic:semiconductor');
    expect(ids).toContain('economic:crypto');
    const oilCard = cards.find(c => c.id === 'economic:oil');
    expect(oilCard?.title).toBe('Heating Oil/Gasoline spike (-3.2%) + sanctions');
  });

  it('drops stale commodity and crypto snapshots older than 24h in Economic Warfare', () => {
    const staleAt = NOW - 25 * 60 * 60 * 1000;
    const signals = economicAdapter.collectSignals({
      latestCommodities: [
        { symbol: 'HO=F', name: 'Heating Oil', display: 'Heating Oil', price: 3.4, change: -4.0 },
      ],
      latestCommoditiesUpdatedAt: staleAt,
      latestCrypto: [
        { symbol: 'BTC', name: 'Bitcoin', display: 'Bitcoin', price: 49500, change: -5.0 },
      ],
      latestCryptoUpdatedAt: staleAt,
    } as unknown as AppContext);
    expect(signals).toEqual([]);
  });

  it('does not let a null-price stock row hide a valid commodity quote, and respects per-quote priceAt', () => {
    const staleAt = NOW - 25 * 60 * 60 * 1000;
    const signals = economicAdapter.collectSignals({
      latestMarkets: [
        { symbol: 'CL=F', name: 'WTI Crude', display: 'CL=F', price: null, change: null },
      ],
      latestMarketsUpdatedAt: NOW - 60_000,
      latestCommodities: [
        { symbol: 'CL=F', name: 'WTI Crude', display: 'OIL', price: 78.5, change: 3.4, priceAt: NOW - 60_000 },
        { symbol: 'BZ=F', name: 'Brent Crude', display: 'BRENT', price: 82.0, change: 4.0, priceAt: staleAt },
      ],
      latestCommoditiesUpdatedAt: NOW - 60_000,
    } as unknown as AppContext);
    expect(signals.map(s => s.label)).toEqual(['OIL +3.4%']);
  });

  it('honors spot oil observation windows on priceAt so 2-day EIA daily spot quotes are not dropped', () => {
    const twoDaysAgo = NOW - 48 * 60 * 60 * 1000;
    const fiveDaysAgo = NOW - 5 * 24 * 60 * 60 * 1000;
    const signals = economicAdapter.collectSignals({
      latestCommodities: [
        { symbol: 'CL=F', name: 'WTI Crude', display: 'OIL', price: 78.5, change: 3.4, priceBasis: 'spot', priceAt: twoDaysAgo },
        { symbol: 'BZ=F', name: 'Brent Crude', display: 'BRENT', price: 82.0, change: 4.0, priceBasis: 'spot', priceAt: fiveDaysAgo },
      ],
      latestCommoditiesUpdatedAt: NOW - 60_000,
    } as unknown as AppContext);
    expect(signals.map(s => s.label)).toEqual(['OIL +3.4%']);
  });

  it('does not misclassify dollar-denominated sanctions or idioms as currency or semiconductor', () => {
    expect(matchEconomicEntity('US imposes multi-billion dollar sanctions on shipping')).toBe('sanctions');
    expect(matchEconomicEntity('EU approves 50-million euro tariff retaliation')).toBe('trade');
    expect(matchEconomicEntity('Bargaining chips in tariff talks')).toBe('trade');
    expect(matchEconomicEntity('Yuan weakens on tariff threat')).toBe('currency');
    expect(matchEconomicEntity('US tightens AI chip export curbs')).toBe('semiconductor');
  });

  it('keeps disaster infra outages when only a GDELT unrest mention exists in that country', () => {
    const signals = disasterAdapter.collectSignals({
      intelligenceCache: {
        earthquakes: [],
        protests: {
          events: [
            unrest({ id: 'gdelt-ng', country: 'Nigeria', sourceType: 'gdelt', lat: 6.52, lon: 3.38 }),
            unrest({ id: 'old-verified-fr', country: 'France', sourceType: 'acled', time: new Date(NOW - 60 * 60 * 60 * 1000) }),
          ],
        },
        outages: [
          { country: 'Nigeria', lat: 6.52, lon: 3.38, pubDate: new Date(NOW - 60_000), severity: 'major', title: 'Lagos backbone outage' },
          { country: 'France', lat: 48.86, lon: 2.35, pubDate: new Date(NOW - 60_000), severity: 'major', title: 'Paris backbone outage' },
        ],
      },
    } as unknown as AppContext);
    expect(signals.filter(s => s.type === 'infra_outage').map(s => s.country)).toEqual(['NG', 'FR']);
  });

  it('ignores non-violent political clash headlines, scopes coordinates to matching countries, and falls back to coordinates when matched country text fails normalization', () => {
    const signals = escalationAdapter.collectSignals({
      intelligenceCache: { protests: { events: [] }, outages: [] },
      latestClusters: [
        { primaryTitle: 'Lawmakers clash over border bill in France', threat: { level: 'high' }, lastUpdated: new Date(NOW - 60_000) },
        { primaryTitle: 'Armed clashes erupt in France', threat: { level: 'high' }, lastUpdated: new Date(NOW - 60_000) },
        { primaryTitle: 'Missile strike reported near Atlantis', threat: { level: 'high' }, lastUpdated: new Date(NOW - 60_000), lat: 48.86, lon: 2.35 },
        { primaryTitle: 'Nigeria and France deploy troops', threat: { level: 'high' }, lastUpdated: new Date(NOW - 60_000), lat: 48.86, lon: 2.35 },
      ],
    } as unknown as AppContext);
    expect(signals.map(s => ({ label: s.label, country: s.country, lat: s.lat, lon: s.lon }))).toEqual([
      { label: 'Armed clashes erupt in France', country: 'FR', lat: undefined, lon: undefined },
      { label: 'Missile strike reported near Atlantis', country: 'FR', lat: 48.86, lon: 2.35 },
      { label: 'Nigeria and France deploy troops', country: 'FR', lat: 48.86, lon: 2.35 },
      { label: 'Nigeria and France deploy troops', country: 'NG', lat: undefined, lon: undefined },
    ]);
  });

  it('labels unrest events with readable event types', () => {
    const [signal] = escalationAdapter.collectSignals(escalationContext([unrest({})]));
    expect(signal?.label).toBe('Protest: Dockworkers march on parliament');
  });

  it('places military flight clusters at their centroid', () => {
    const flight: SignalEvidence = { type: 'military_flight', source: 'opensky', severity: 40, country: 'USA', timestamp: NOW, label: 'RCH123', rawData: {} };
    expect(militaryAdapter.generateTitle([flight, flight], { location: { lat: 26.71, lon: -80.11 } }))
      .toBe('Military flight cluster \u2014 USA near 26.7\u00b0N, 80.1\u00b0W');
  });

  it('treats reconnaissance aircraft as strike-package support', () => {
    const flight = (aircraftType: string): SignalEvidence => ({
      type: 'military_flight', source: 'signal-aggregator', severity: 55, country: 'USA', timestamp: NOW, label: aircraftType, rawData: { aircraftType },
    });
    expect(militaryAdapter.generateTitle([flight('fighter'), flight('reconnaissance')])).toBe('Strike packaging detected \u2014 USA');
    expect(militaryAdapter.generateTitle([flight('fighter'), flight('tanker')])).toBe('Strike packaging detected \u2014 USA');
    expect(militaryAdapter.generateTitle([flight('fighter'), flight('transport')])).toBe('Military flight cluster \u2014 USA');

    const signals = militaryAdapter.collectSignals({
      intelligenceCache: {
        military: {
          flights: ['fighter', 'reconnaissance', 'tanker', 'transport'].map(aircraftType => ({
            aircraftType, lat: 35, lon: 33, operator: 'usaf', operatorCountry: 'USA', callsign: 'TEST01', lastSeen: new Date(NOW - 60_000),
          })),
        },
      },
    } as unknown as AppContext);
    expect(signals.map(s => s.severity)).toEqual([80, 60, 60, 55]);
  });

  it('does not read the pronoun "us" as the United States in a sanctions title', () => {
    const sanctionsTitle = (label: string) => economicAdapter.generateTitle([
      { type: 'sanctions_news', source: 'analysis-core', severity: 70, timestamp: NOW, label, rawData: {} },
    ]);
    expect(sanctionsTitle('Help us end the sanctions, Iran opposition urges')).toBe('Iran sanctions activity');
    expect(sanctionsTitle('Help Us End the Sanctions, Iran Opposition Urges')).toBe('Iran sanctions activity');
    expect(sanctionsTitle('Sanctions hurt us all, traders say')).toBe('Sanctions activity');
    expect(sanctionsTitle('US and EU weigh new sanctions on Iran')).toBe('US sanctions activity');
    expect(sanctionsTitle('EU sanctions package targets russia')).toBe('EU sanctions activity');
    expect(sanctionsTitle('Opec ministers discuss sanctions relief')).toBe('Opec sanctions activity');
    expect(sanctionsTitle('iran sanctions waiver lapses')).toBe('iran sanctions activity');
  });
});
