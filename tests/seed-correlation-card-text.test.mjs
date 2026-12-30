import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  clusterByEntity,
  collectDisasterSignals,
  collectEconomicSignals,
  collectEscalationSignals,
  collectMilitarySignals,
  generateDisasterTitle,
  generateEconomicTitle,
  generateEscalationTitle,
  generateMilitaryTitle,
  matchEconomicEntity,
} from '../scripts/seed-correlation.mjs';

const now = Date.now();

const quake = (magnitude, place) => ({
  type: 'earthquake', source: 'usgs', severity: 50, lat: 35, lon: 139, timestamp: now,
  label: `M${magnitude.toFixed(1)} \u2014 ${place}`, magnitude,
});

const verifiedProtest = {
  title: 'Dockworkers march on parliament', country: 'France', eventType: 'UNREST_EVENT_TYPE_PROTEST',
  severity: 'SEVERITY_LEVEL_MEDIUM', sourceType: 'UNREST_SOURCE_TYPE_ACLED', confidence: 'CONFIDENCE_LEVEL_HIGH',
  occurredAt: now - 60_000, location: { latitude: 48.86, longitude: 2.35 },
};

const gdeltMention = {
  title: 'Lagos (14 reports)', country: 'Nigeria', eventType: 'UNREST_EVENT_TYPE_UNSPECIFIED',
  severity: 'SEVERITY_LEVEL_UNSPECIFIED', sourceType: 'UNREST_SOURCE_TYPE_GDELT', confidence: 'CONFIDENCE_LEVEL_LOW',
  summary: 'Unverified media signal. This location is mentioned in unrest-related articles; a local event is not verified.',
  occurredAt: now - 60_000, location: { latitude: 6.52, longitude: 3.38 },
};

describe('seeded correlation card text', () => {
  it('pairs the strongest earthquake magnitude with its own place', () => {
    const title = generateDisasterTitle([quake(4.6, 'Honshu, Japan'), quake(6.8, 'Hokkaido, Japan')]);
    assert.equal(title, 'Disaster cascade: M6.8 seismic \u2014 Hokkaido, Japan');
  });

  it('includes GDELT unrest signals at low individual severity with readable labels', () => {
    const signals = collectEscalationSignals([verifiedProtest, gdeltMention], [], []);
    assert.deepEqual(signals.map(s => s.country), ['FR', 'NG']);
    const gdeltSignal = signals.find(s => s.country === 'NG');
    assert.equal(gdeltSignal.severity, 30);
    assert.equal(gdeltSignal.source, 'gdelt');
    assert.equal(gdeltSignal.label, 'Unrest signal: Lagos (14 reports)');
  });

  it('labels unrest events with readable event types', () => {
    const [signal] = collectEscalationSignals([verifiedProtest], [], []);
    assert.equal(signal.label, 'Protest: Dockworkers march on parliament');
  });

  it('matches escalation plurals/variants and credits multi-country headlines', () => {
    const signals = collectEscalationSignals([], [], [
      {
        primaryTitle: 'Russia Helping Iran Build Missiles That Could Reach Europe',
        threat: { level: 'high' },
        lastUpdated: now - 60_000,
        countryCodes: ['RU', 'IR'],
        lat: 35.69,
        lon: 51.39,
      },
      {
        primaryTitle: 'Protests, clashes in Lebanon as Hezbollah calls day of rage',
        threat: { level: 'high' },
        lastUpdated: now - 60_000,
      },
      {
        primaryTitle: 'Armed clashes erupt in France',
        threat: { level: 'high' },
        lastUpdated: now - 60_000,
        countryCodes: ['FR'],
        lat: 48.86,
        lon: 2.35,
      },
      {
        primaryTitle: 'IAEA Mission says Italy is Committed to Nuclear Safety',
        threat: { level: 'medium' },
        lastUpdated: now - 60_000,
      },
      {
        primaryTitle: 'Lawmakers clash over budget bill in France',
        threat: { level: 'high' },
        lastUpdated: now - 60_000,
        countryCodes: ['FR'],
      },
    ]);
    assert.deepEqual(signals.map(s => s.country), ['RU', 'IR', 'LB', 'FR']);
    const ruSignal = signals.find(s => s.country === 'RU');
    const irSignal = signals.find(s => s.country === 'IR');
    const frSignal = signals.find(s => s.country === 'FR');
    assert.equal(ruSignal.lat, undefined);
    assert.equal(irSignal.lat, undefined);
    assert.equal(frSignal.lat, 48.86);
    assert.equal(frSignal.lon, 2.35);
  });

  it('labels an earthquake signal with the agency that reported it', () => {
    const quake = { magnitude: 5, place: 'Southern Greece', occurredAt: now - 60_000, location: { latitude: 36, longitude: 23 } };
    const signals = collectDisasterSignals([quake, { ...quake, source: 'emsc' }], [], []);
    assert.deepEqual(signals.map(s => s.source), ['usgs', 'emsc']);
  });

  it('keeps disaster infra outages when only a GDELT unrest mention exists, while excluding recent verified conflict', () => {
    const signals = collectDisasterSignals(
      [],
      [
        { country: 'Nigeria', detectedAt: now - 60_000, severity: 'OUTAGE_SEVERITY_MAJOR', title: 'Lagos fiber cut', location: { latitude: 6.52, longitude: 3.38 } },
        { country: 'France', detectedAt: now - 60_000, severity: 'OUTAGE_SEVERITY_MAJOR', title: 'Paris outage', location: { latitude: 48.86, longitude: 2.35 } },
      ],
      [gdeltMention, verifiedProtest],
    );
    assert.deepEqual(signals.filter(s => s.type === 'infra_outage').map(s => s.country), ['NG']);
  });

  it('does not misclassify dollar-denominated sanctions or idioms as currency or semiconductor', () => {
    assert.equal(matchEconomicEntity('US imposes multi-billion dollar sanctions on shipping'), 'sanctions');
    assert.equal(matchEconomicEntity('EU approves 50-million euro tariff retaliation'), 'trade');
    assert.equal(matchEconomicEntity('Bargaining chips in tariff talks'), 'trade');
    assert.equal(matchEconomicEntity('Yuan weakens on tariff threat'), 'currency');
    assert.equal(matchEconomicEntity('US tightens AI chip export curbs'), 'semiconductor');
  });

  it('clusters ticker-only commodity quotes with plural sanctions/oil headlines', () => {
    const signals = collectEconomicSignals(
      [
        { symbol: 'HO=F', display: 'HO=F', name: 'HO=F', price: 3.48, change: -3.2 },
        { symbol: 'RB=F', display: 'RB=F', name: 'RB=F', price: 2.46, change: -1.9 },
        { symbol: 'GC=F', display: 'GC=F', name: 'GC=F', price: 3784, change: 2.8 },
        { symbol: 'NVDA', display: 'NVDA', name: 'NVIDIA', price: 139.2, change: -7.5 },
        { symbol: 'BTC', name: 'Bitcoin', price: 49587, change: -4.5 },
        { symbol: 'SOL', name: 'Solana', price: 63, change: -6.1 },
      ],
      [
        {
          primaryTitle: 'US imposes new oil sanctions and tariffs on crude tankers',
          threat: { level: 'high' },
          lastUpdated: now - 60_000,
          countryCodes: ['IR'],
        },
        {
          primaryTitle: 'Gold hit by sanctions on Russian bullion exports',
          threat: { level: 'high' },
          lastUpdated: now - 60_000,
          countryCodes: ['RU'],
        },
        {
          primaryTitle: 'New export controls target advanced semiconductors',
          threat: { level: 'high' },
          lastUpdated: now - 60_000,
          countryCodes: ['CN'],
        },
      ],
    );
    const clusters = clusterByEntity(signals);
    const byKey = new Map(clusters.map(c => [c.entityKey, c]));
    assert.ok(byKey.has('oil'), 'HO=F + RB=F + oil sanctions headline should cluster under oil');
    assert.ok(byKey.has('gold'), 'GC=F + "Gold hit by sanctions" should cluster under gold, not sanctions');
    assert.ok(byKey.has('semiconductor'), 'NVDA + semiconductors headline should cluster under semiconductor');
    assert.ok(byKey.has('crypto'), 'BTC + SOL should cluster under crypto');
    assert.equal(
      generateEconomicTitle(byKey.get('oil').signals, 'oil'),
      'Heating Oil/Gasoline spike (-3.2%) + sanctions',
    );
  });

  it('names the escalation country instead of its ISO code', () => {
    const title = generateEscalationTitle([{ type: 'conflict_event', country: 'FR' }]);
    assert.equal(title, 'conflict \u2014 France');
  });

  it('places military flight clusters at their centroid', () => {
    const flights = [
      { type: 'military_flight', country: 'USA', aircraftType: 'transport' },
      { type: 'military_flight', country: 'USA', aircraftType: 'transport' },
    ];
    assert.equal(
      generateMilitaryTitle(flights, undefined, { lat: 26.71, lon: -80.11 }),
      'Military flight cluster \u2014 USA near 26.7\u00b0N, 80.1\u00b0W',
    );
  });

  it('treats reconnaissance aircraft as strike-package support', () => {
    const flight = (aircraftType) => ({ type: 'military_flight', country: 'USA', aircraftType });
    assert.equal(generateMilitaryTitle([flight('fighter'), flight('reconnaissance')]), 'Strike packaging detected \u2014 USA');
    assert.equal(generateMilitaryTitle([flight('fighter'), flight('tanker')]), 'Strike packaging detected \u2014 USA');
    assert.equal(generateMilitaryTitle([flight('fighter'), flight('transport')]), 'Military flight cluster \u2014 USA');
    const signals = collectMilitarySignals(
      ['fighter', 'reconnaissance', 'tanker', 'transport'].map(aircraftType => ({ aircraftType, lat: 35, lon: 33, operatorCountry: 'USA' })),
    );
    assert.deepEqual(signals.map(s => s.severity), [80, 60, 60, 55]);
  });

  it('does not read the pronoun "us" as the United States in a sanctions title', () => {
    const sanctionsTitle = label => generateEconomicTitle([{ type: 'sanctions_news', label }], 'sanctions');
    assert.equal(sanctionsTitle('Help us end the sanctions, Iran opposition urges'), 'Iran sanctions activity');
    assert.equal(sanctionsTitle('Help Us End the Sanctions, Iran Opposition Urges'), 'Iran sanctions activity');
    assert.equal(sanctionsTitle('Sanctions hurt us all, traders say'), 'Sanctions activity');
    assert.equal(sanctionsTitle('US and EU weigh new sanctions on Iran'), 'US sanctions activity');
    assert.equal(sanctionsTitle('EU sanctions package targets russia'), 'EU sanctions activity');
    assert.equal(sanctionsTitle('Opec ministers discuss sanctions relief'), 'Opec sanctions activity');
    assert.equal(sanctionsTitle('iran sanctions waiver lapses'), 'iran sanctions activity');
  });
});
