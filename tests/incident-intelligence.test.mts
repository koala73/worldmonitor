import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';

import {
  IncidentTracker,
  PRECISION_RENDER_POLICY,
  classifyReport,
  computeCorroboration,
  evaluateClassificationFixtures,
  evaluateGeolocationFixtures,
  evaluateTrackingFixtures,
  geolocateReport,
  isValidCoordinate,
  publicIncidentSourceUrl,
  redactPersonalAddress,
  type ClassificationFixture,
  type GeolocationFixture,
  type RawIncidentReport,
  type TrackingFixture,
} from '../server/worldmonitor/incidents/index.ts';

const BASE_TIME = Date.UTC(2026, 9, 14, 9, 0, 0);
const HOUR = 60 * 60 * 1000;

function makeReport(overrides: Partial<RawIncidentReport> & { reportId: string; title: string }): RawIncidentReport {
  return {
    source: 'Le Monde',
    language: 'fr',
    publishedAt: BASE_TIME,
    occurredAt: BASE_TIME - 15 * 60 * 1000,
    ingestedAt: BASE_TIME + 60 * 1000,
    ...overrides,
  };
}

describe('incident classification and corroboration (#12535)', () => {
  it('distinguishes current warnings and scheduled disruptions from background dates and exhibitions', () => {
    const check = (title: string) => classifyReport(makeReport({ reportId: 'date', title })).inclusion;
    assert.equal(check('Alerte inondation à Lyon ; le fleuve a aussi débordé il y a 2 mois').reportKind, 'current_incident');
    assert.equal(check('Il y a 2 mois, inondation à Lyon').included, false);
    assert.equal(check('Museum exhibition opens starting tomorrow in Lyon').included, false);
    assert.equal(check('Exposition prévue pour demain à Lyon').included, false);
    assert.equal(check('Scheduled strike in Lyon').reportKind, 'planned_action');
    const trains = classifyReport(makeReport({ reportId: 'trains', title: 'No trains in Lyon starting tomorrow' }));
    assert.equal(trains.inclusion.reportKind, 'planned_action');
    assert.equal(trains.incidentClass, 'transport_disruption');
    assert.deepEqual(trains.impact.disruptedServices, ['rail']);
    const summary = 'Retour sur la crue du 2 décembre 2003';
    const flood = (title: string) => classifyReport(makeReport({ reportId: 'flood', title, summary })).inclusion;
    assert.equal(flood('Inondation à Lyon').reportKind, 'historical_reference');
    assert.equal(flood('Alerte inondation à Lyon').reportKind, 'current_incident');
  });

  it('requires positive locality evidence and ignores invalid provider hints', () => {
    const locate = (title: string, opts: Partial<RawIncidentReport> = {}) =>
      geolocateReport(makeReport({ reportId: 'geo', language: 'en', title, ...opts }));
    assert.equal(locate('Gas leak forces evacuation; residents say the weather was nice').precision, 'unknown');
    assert.equal(locate('Evacuation in Nice').label, 'Nice');
    assert.equal(locate('Nice airport closed after gas leak').label, 'Nice');
    assert.equal(locate('Nice Côte d’Azur Airport closed').label, 'Nice');
    const providerGeometry = { latitude: 45.7641, longitude: 4.8358 };
    assert.equal(locate('Industrial fire in Lyon; crews arrive from Marseille', { providerGeometry }).precision, 'point');
    assert.equal(locate('Power outages hit Lyon and Marseille', { providerGeometry }).precision, 'multi_area');
    assert.equal(locate('Evacuation', { placeHints: ['Nice'] }).label, 'Nice');
    assert.equal(locate('Correction: the outage was not in Lyon or Marseille').precision, 'unknown');
    assert.equal(locate('Not in Lyon or Marseille but in Lille').label, 'Lille');
    const invalid = { latitude: 0, longitude: 0, countryCode: 'US' };
    const paris = locate('Power outage in Paris', { providerGeometry: invalid });
    assert.equal(paris.precision, 'locality');
    assert.equal(paris.countryCode, 'FR');
    const texas = locate('Power outage in Paris', { providerGeometry: invalid, countryHint: 'US' });
    assert.equal(texas.precision, 'locality');
    assert.equal(texas.countryCode, 'US');
    const center = { latitude: 46.227638, longitude: 2.213749, countryCode: 'FR', label: 'France' };
    assert.equal(locate('Power outage', { providerGeometry: center }).precision, 'unknown');
    assert.equal(locate('Power outage', { providerGeometry: { ...center, precision: 'point' } }).precision, 'unknown');
    const multi = locate('Power outages hit Lyon and Marseille', {
      providerGeometry: { latitude: 50.63, longitude: 3.06 },
    });
    assert.equal(multi.precision, 'multi_area');
    assert.match(multi.conflictNote!, /conflict/);
  });

  it('keeps directional addresses, sensitive links and exact regional coordinates off pins', () => {
    const tracker = new IncidentTracker();
    const providerGeometry = { latitude: 45.7641, longitude: 4.8358, label: '42 W. Oak St' };
    const url = 'https://news.example/42-W.-Oak-St?address=42';
    const report = makeReport({ reportId: 'address', title: 'Gas leak at 42 W. Oak St in Lyon', providerGeometry, url });
    const internal = tracker.ingestReport(report).incident!;
    assert.equal(internal.sources[0]!.originalUrl, url);
    const pin = tracker.getActiveMapPins()[0]!;
    assert.equal(pin.location.precision, 'locality');
    assert.doesNotMatch(JSON.stringify(pin), /Oak|45\.7641/);
    assert.equal(pin.sources[0]!.originalUrl, undefined);
    const region = geolocateReport({ ...report, providerGeometry: { ...providerGeometry, precision: 'region' } });
    assert.equal(region.precision, 'region');
    assert.equal(region.eligibleForPreciseMapQuery, false);
    assert.equal('coordinates' in region, false);
    assert.equal(publicIncidentSourceUrl('https://news.example/story?address=42#private'), 'https://news.example/story');
    assert.equal(publicIncidentSourceUrl('https://news.example/story?id=42'), 'https://news.example/story?id=42');
    for (const key of ['id', 'article_id']) {
      assert.equal(publicIncidentSourceUrl('https://news.example/story?' + key + '=42&utm_source=rss#private'),
        'https://news.example/story?' + key + '=42');
    }
    for (const query of ['id=42&id=43', 'id=42&article_id=43', 'id=private']) {
      assert.equal(publicIncidentSourceUrl('https://news.example/story?' + query), 'https://news.example/story');
    }
    assert.equal(publicIncidentSourceUrl('javascript:alert(1)'), undefined);
    assert.equal(publicIncidentSourceUrl('https://user:pass@news.example/'), undefined);
  });

  it('matches by publication despite late delivery and protects official impact', () => {
    const tracker = new IncidentTracker();
    const first = makeReport({ reportId: 'official', title: 'Power outage in Lyon', occurredAt: undefined,
      authority: 'official', ingestedAt: BASE_TIME + 24 * HOUR, fatalities: 0 });
    const original = tracker.ingestReport(first).incident!;
    assert.equal(original.timestamps.firstSeenAt, first.ingestedAt);
    const next = tracker.ingestReport({ ...first, reportId: 'local', authority: 'local_media',
      publishedAt: BASE_TIME + HOUR, fatalities: 500 }).incident!;
    assert.equal(next.id, original.id);
    assert.equal(next.impact.casualties.fatalities, 0);
    assert.equal(next.severity, original.severity);
    assert.equal(next.sources.length, 2);
  });

  it('links outages through supporting evidence without publishing lower-tier impact', () => {
    const tracker = new IncidentTracker();
    const first = tracker.ingestReport(makeReport({ reportId: 'grid', title: 'Power outage in Lyon', authority: 'official' })).incident!;
    tracker.ingestReport(makeReport({ reportId: 'both', title: 'Power outage in Lyon interrupts water supply' }));
    const last = tracker.ingestReport(makeReport({ reportId: 'water', title: 'Water outage in Lyon' })).incident!;
    assert.equal(last.id, first.id);
    assert.deepEqual(last.impact.disruptedServices, ['power']);
  });

  it('orders peer headlines and lineage by intake and protects the official event clock and place', () => {
    const tracker = new IncidentTracker();
    const first = makeReport({ reportId: 'first', title: 'Industrial fire in Lyon' });
    const original = tracker.ingestReport(first).incident!;
    const late = tracker.ingestReport({ ...first, reportId: 'backdated', title: 'Warehouse fire in Lyon',
      publishedAt: BASE_TIME - 36 * HOUR, ingestedAt: undefined }).incident!;
    assert.equal(late.title, first.title);
    assert.equal(late.sources[0]!.reportId, first.reportId);
    assert.equal(late.timestamps.firstSeenAt, first.ingestedAt);
    const notice = { ...first, reportId: 'notice', authority: 'official' as const, ingestedAt: BASE_TIME + HOUR };
    tracker.ingestReport(notice);
    const media = tracker.ingestReport({ ...first, reportId: 'media', occurredAt: BASE_TIME - 16 * HOUR,
      providerGeometry: { latitude: 45.7641, longitude: 4.8358 } }).incident!;
    assert.equal(media.location.precision, 'locality');
    assert.equal(media.timestamps.occurredAt, first.occurredAt);
    const next = tracker.ingestReport({ ...notice, reportId: 'next', occurredAt: BASE_TIME + 4 * HOUR }).incident!;
    assert.equal(next.id, original.id);
    assert.equal(next.sources.length, 5);
  });

  it('does not count a denial as support and reopens by key only with official evidence', () => {
    const tracker = new IncidentTracker();
    const local = makeReport({ reportId: 'local', title: 'Power outage in Lyon', externalEventKey: 'outage' });
    const id = tracker.ingestReport(local).incident!.id;
    const denial = { ...local, reportId: 'deny', source: 'Police', authority: 'official' as const, title: 'False alarm in Lyon' };
    const withdrawn = tracker.ingestReport(denial).incident!;
    assert.equal(withdrawn.lifecycle, 'withdrawn');
    assert.equal(withdrawn.corroboration.hasOfficialConfirmation, false);
    assert.equal(withdrawn.corroboration.independentFamilyCount, 1);
    assert.equal(withdrawn.sources.length, 2);
    const planned = tracker.ingestReport({ ...denial, reportId: 'planned', title: 'Scheduled closure in Lyon',
      publishedAt: BASE_TIME + 5000, ingestedAt: BASE_TIME + 5000 });
    assert.equal(planned.classified.inclusion.reportKind, 'planned_action');
    assert.equal(tracker.getIncident(id)?.lifecycle, 'withdrawn');
    const reopen = { ...local, reportId: 'open', lifecycleHint: 'reopened' as const,
      publishedAt: BASE_TIME + HOUR, ingestedAt: BASE_TIME + HOUR };
    assert.equal(tracker.ingestReport(reopen).status, 'excluded');
    const live = tracker.ingestReport({ ...reopen, reportId: 'official', authority: 'official' }).incident!;
    assert.equal(live.id, id);
    assert.equal(live.lifecycle, 'developing');
    assert.equal(live.confidence, 'confirmed');
  });

  it('retains deadlines published after a late reopening', () => {
    const tracker = new IncidentTracker();
    const report = makeReport({ reportId: 'start', authority: 'official', title: 'Power outage in Lyon' });
    const targetIncidentId = tracker.ingestReport({ ...report, expiresAt: BASE_TIME + 9 * HOUR }).incident!.id;
    tracker.ingestReport({ ...report, targetIncidentId, reportId: 'update', publishedAt: BASE_TIME + 3 * HOUR,
      ingestedAt: BASE_TIME + 3 * HOUR, expiresAt: BASE_TIME + 4 * HOUR });
    tracker.ingestReport({ ...report, targetIncidentId, reportId: 'reopen', lifecycleHint: 'reopened',
      publishedAt: BASE_TIME + 2 * HOUR, ingestedAt: BASE_TIME + 5 * HOUR });
    assert.equal(tracker.getIncident(targetIncidentId)?.timestamps.expiresAt, BASE_TIME + 4 * HOUR);
    assert.equal(tracker.applyExpiry(BASE_TIME + 6 * HOUR)[0]?.lifecycle, 'unknown');
  });

  it('preserves split decisions across restart, merge and updates through a superseded ID', () => {
    const tracker = new IncidentTracker();
    const report = makeReport({ reportId: 'one', title: 'Power outage in Lyon' });
    const id = tracker.ingestReport(report).incident!.id;
    tracker.ingestReport({ ...report, reportId: 'two', targetIncidentId: id });
    const locationOverride = geolocateReport({ ...report, title: 'Power outage in Lille' });
    const [child, duplicate] = tracker.splitIncident(id, [
      { reportIds: ['one'], titleOverride: 'Lille outage', locationOverride }, { reportIds: ['two'] },
    ], 'corrected', BASE_TIME).created;
    const restored = IncidentTracker.fromSnapshot(JSON.parse(JSON.stringify(tracker.serialize())));
    const merged = restored.mergeIncidents(child!.id, duplicate!.id, 'duplicate', BASE_TIME).primary;
    assert.equal(merged.title, 'Lille outage');
    assert.deepEqual(merged.location, locationOverride);
    restored.removeIncident(duplicate!.id, 'obsolete', BASE_TIME);
    const updated = restored.ingestReport({ ...report, reportId: 'three', authority: 'official', targetIncidentId: duplicate!.id }).incident!;
    assert.equal(updated.id, child!.id);
    assert.equal(updated.title, merged.title);
    assert.deepEqual(updated.location, locationOverride);
    const corrected = restored.ingestReport({ ...report, reportId: 'four', authority: 'official',
      title: 'Correction: Power outage in Lyon', targetIncidentId: updated.id }).incident!;
    assert.equal(corrected.location.label, 'Lyon');
    assert.equal(corrected.title, merged.title);
    assert.deepEqual(corrected.splitOverrides, { title: true, location: false });
  });

  it('does not grant wire identity or corroboration for self-reported credits', () => {
    const plain = makeReport({ reportId: 'plain', source: 'Local Gazette', title: 'Industrial fire in Paris' });
    const claimed = {
      ...plain, reportId: 'claimed', title: 'Evacuation after warehouse blaze (Reuters)',
      summary: 'selon AFP', translatedTitle: 'Fire reported by AP', translatedSummary: 'via Reuters',
    };
    const reports = [plain, claimed];
    const classified = reports.map((r) => classifyReport(r));
    assert.equal(classified[1]!.publisherFamily, classified[0]!.publisherFamily);
    assert.equal(classified[1]!.syndicatedFrom, undefined);
    assert.notEqual(classified[1]!.authority, 'wire');
    assert.equal(computeCorroboration(reports, classified).corroboration.independentFamilyCount, 1);
    assert.equal(classifyReport({ ...claimed, wireOrigin: 'Reuters' }).authority, 'wire');
    assert.equal(classifyReport({ ...claimed, wireOrigin: 'Le Monde' }).syndicatedFrom, undefined);
  });

  it('bounds address and security matching on padded or repetitive input', () => {
    const padding = ' '.repeat(50_000);
    assert.equal(redactPersonalAddress('12' + padding + 'people').redacted, false);
    assert.equal(redactPersonalAddress('12' + padding + 'bis, rue Victor Hugo').redacted, true);
    const repeated = makeReport({ reportId: 'long', title: 'evacuation '.repeat(20_000) });
    assert.notEqual(classifyReport(repeated).incidentClass, 'security_threat');
    assert.equal(classifyReport({ ...repeated, title: 'Evacuation for security reasons' }).incidentClass, 'security_threat');
  });

  it('ignores attendance figures when inferring impact', () => {
    const audience = classifyReport(makeReport({
      reportId: 'audience', title: 'Paris exhibition opens', summary: '2,000 people attended.',
    }));
    assert.equal(audience.impact.affectedPopulation, 'unknown');
    assert.equal(audience.inclusion.included, false);
  });

  it('classifies French and English reports, preserves original language text, and keeps unknown population explicit', () => {
    const frReport = makeReport({
      reportId: 'fr-1',
      source: 'Franceinfo',
      language: 'fr',
      title: 'Évacuation à la gare de Lyon à Paris après la découverte d’un colis suspect',
      summary: 'Le trafic ferroviaire est interrompu pour 2 heures suite à un colis suspect.',
      translatedTitle: 'Evacuation at Paris Gare de Lyon after suspicious package found',
      translatedSummary: 'Rail traffic suspended for 2 hours due to suspicious package.',
    });

    const classified = classifyReport(frReport, BASE_TIME);
    assert.equal(classified.inclusion.included, true);
    assert.equal(classified.inclusion.reportKind, 'current_incident');
    assert.equal(classified.incidentClass, 'security_threat');
    assert.equal(classified.severity, 'high');
    assert.equal(classified.impact.evacuation, 'ordered');
    assert.ok(classified.impact.disruptedServices.includes('rail'));
    assert.equal(classified.impact.durationMinutes, 120);
    assert.equal(classified.impact.affectedPopulation, 'unknown');
    assert.equal(classified.impact.casualties.fatalities, 'unknown');
    assert.equal(classified.localizedText.language, 'fr');
    assert.equal(classified.localizedText.originalTitle, frReport.title);
    assert.equal(classified.localizedText.translatedTitle, frReport.translatedTitle);

    const enReport = makeReport({
      reportId: 'en-1',
      source: 'BBC World',
      language: 'en',
      title: 'Power outage hits 12,000 homes in Marseille after substation fire',
      summary: 'Electricity grid failure affects municipal district.',
    });
    const enClassified = classifyReport(enReport, BASE_TIME);
    assert.equal(enClassified.inclusion.included, true);
    assert.equal(enClassified.incidentClass, 'infrastructure_outage');
    assert.equal(enClassified.severity, 'high');
    assert.equal(enClassified.impact.affectedPopulation, 12000);
    assert.ok(enClassified.impact.disruptedServices.includes('power'));
  });

  it('collapses translated wire copies and syndicated reprints into one source family', () => {
    const lead =
      'Emergency crews ordered an evacuation of the Lyon Part-Dieu station after a suspicious package halted regional trains for two hours across the rail corridor.';
    const wireOriginal = makeReport({
      reportId: 'wire-fr',
      source: 'AFP',
      language: 'fr',
      title: 'Lyon Part-Dieu évacuée après un colis suspect (AFP)',
      summary: 'Les secours ont ordonné une évacuation de la gare de Lyon Part-Dieu.',
      translatedTitle: 'Lyon Part-Dieu station evacuated after suspicious package',
      translatedSummary: lead,
    });
    const translatedCopy = makeReport({
      reportId: 'wire-en-reprint',
      source: 'France 24',
      wireOrigin: 'AFP',
      language: 'en',
      title: 'Lyon Part-Dieu station evacuated after suspicious package - AFP',
      summary: lead,
    });
    const localReprintA = makeReport({
      reportId: 'local-a',
      wireOrigin: 'AFP',
      source: 'Le Progres',
      syndicationKey: 'afp:lyon-part-dieu-20261014',
      language: 'fr',
      title: 'Lyon Part-Dieu évacuée après un colis suspect - avec AFP',
      summary: lead,
    });
    const localReprintB = makeReport({
      reportId: 'local-b',
      source: 'Ouest-France',
      syndicationKey: 'afp:lyon-part-dieu-20261014',
      language: 'fr',
      title: 'Gare de Lyon Part-Dieu évacuée selon l AFP',
      summary: lead,
    });

    const reports = [wireOriginal, translatedCopy, localReprintA, localReprintB];
    const classified = reports.map((r) => classifyReport(r, BASE_TIME));
    const { corroboration, confidence } = computeCorroboration(reports, classified);

    assert.equal(corroboration.totalReportCount, 4);
    assert.equal(corroboration.independentFamilyCount, 1);
    assert.deepEqual(corroboration.families, ['afp']);
    assert.equal(confidence, 'single_source');
  });

  it('recognizes official warnings, denials, planned actions, retrospectives, policy news, and unrelated location mentions', () => {
    const officialWarning = classifyReport(
      makeReport({
        reportId: 'off-1',
        source: 'Meteo-France',
        language: 'fr',
        title: 'Vigilance orange inondation en Occitanie',
        summary: 'Risque de crue et fermeture de routes.',
      }),
      BASE_TIME,
    );
    assert.equal(officialWarning.inclusion.included, true);
    assert.equal(officialWarning.authority, 'official');
    assert.equal(officialWarning.incidentClass, 'hazard_weather');
    assert.equal(officialWarning.severity, 'high');

    const { confidence: officialConf } = computeCorroboration(
      [
        makeReport({
          reportId: 'off-1',
          source: 'Meteo-France',
          language: 'fr',
          title: 'Vigilance orange inondation en Occitanie',
        }),
      ],
      [officialWarning],
    );
    assert.equal(officialConf, 'confirmed');

    const denial = classifyReport(
      makeReport({
        reportId: 'den-1',
        source: 'Prefecture de police',
        language: 'fr',
        title: 'Démenti : fausse alerte à la bombe à la gare du Nord, aucune menace',
      }),
      BASE_TIME,
    );
    assert.equal(denial.inclusion.included, true);
    assert.equal(denial.inclusion.reportKind, 'denial');
    assert.equal(denial.lifecycleSignal, 'withdrawn');

    const planned = classifyReport(
      makeReport({
        reportId: 'plan-1',
        source: 'Le Figaro',
        language: 'fr',
        title: 'Préavis de grève SNCF prévu pour demain en Ile-de-France',
      }),
      BASE_TIME,
    );
    assert.equal(planned.inclusion.included, true);
    assert.equal(planned.inclusion.reportKind, 'planned_action');

    const retroEn = classifyReport(
      makeReport({
        reportId: 'retro-en',
        source: 'BBC World',
        language: 'en',
        title: 'On this day in 1986: Chernobyl nuclear meltdown evacuation order',
      }),
      BASE_TIME,
    );
    assert.equal(retroEn.inclusion.included, false);
    assert.equal(retroEn.inclusion.reportKind, 'historical_reference');

    const retroFr = classifyReport(
      makeReport({
        reportId: 'retro-fr',
        source: 'Le Monde',
        language: 'fr',
        title: 'Il y a 10 ans, l’incendie industriel de Rouen : commémoration',
      }),
      BASE_TIME,
    );
    assert.equal(retroFr.inclusion.included, false);
    assert.equal(retroFr.inclusion.reportKind, 'historical_reference');

    const policy = classifyReport(
      makeReport({
        reportId: 'pol-1',
        source: 'Le Monde',
        language: 'fr',
        title: 'Assemblée nationale : projet de loi sur le budget des transports à Paris',
      }),
      BASE_TIME,
    );
    assert.equal(policy.inclusion.included, false);
    assert.equal(policy.inclusion.reportKind, 'general_policy');

    const unrelatedMention = classifyReport(
      makeReport({
        reportId: 'unrel-1',
        source: 'France 24',
        language: 'en',
        title: 'Paris hosts annual contemporary art exhibition along the Seine',
      }),
      BASE_TIME,
    );
    assert.equal(unrelatedMention.inclusion.included, false);
    assert.equal(unrelatedMention.inclusion.reportKind, 'unrelated');
  });

  it('preserves low-confidence GDELT treatment matching list-unrest-events', () => {
    const gdeltReport = makeReport({
      reportId: 'gdelt-1',
      source: 'GDELT',
      sourceType: 'UNREST_SOURCE_TYPE_GDELT',
      language: 'en',
      title: 'Bombing and riots reported in Paris',
    });
    const classified = classifyReport(gdeltReport, BASE_TIME);
    assert.equal(classified.isLowConfidenceSignal, true);
    assert.equal(classified.authority, 'aggregator_signal');
    assert.equal(classified.severity, 'unknown');
    assert.equal(classified.incidentClass, 'unknown');

    const { corroboration, confidence } = computeCorroboration([gdeltReport], [classified]);
    assert.equal(corroboration.hasLowConfidenceOnly, true);
    assert.equal(corroboration.independentFamilyCount, 0);
    assert.equal(confidence, 'low_unverified');
  });

  it('reports category precision and recall with zero high-impact misses', () => {
    const fixtures: ClassificationFixture[] = [
      {
        report: makeReport({
          reportId: 'eval-1',
          title: 'Évacuation de la gare de Lyon à Paris suite à un colis suspect',
        }),
        expectedIncluded: true,
        expectedClass: 'security_threat',
        highImpact: true,
      },
      {
        report: makeReport({
          reportId: 'eval-2',
          title: 'Vigilance rouge inondation en Occitanie',
          source: 'Meteo-France',
        }),
        expectedIncluded: true,
        expectedClass: 'hazard_weather',
        highImpact: true,
      },
      {
        report: makeReport({
          reportId: 'eval-3',
          title: 'Power outage disrupts 5,000 homes in Lille',
          language: 'en',
        }),
        expectedIncluded: true,
        expectedClass: 'infrastructure_outage',
        highImpact: true,
      },
      {
        report: makeReport({
          reportId: 'eval-4',
          title: 'Train traffic suspended between Calais and Dover',
          language: 'en',
        }),
        expectedIncluded: true,
        expectedClass: 'transport_disruption',
        highImpact: true,
      },
      {
        report: makeReport({
          reportId: 'eval-5',
          title: 'Il y a 20 ans, les émeutes en France : anniversaire',
        }),
        expectedIncluded: false,
        expectedClass: 'unknown',
      },
      {
        report: makeReport({
          reportId: 'eval-6',
          title: 'Paris museum opens new summer sculpture exhibit',
          language: 'en',
        }),
        expectedIncluded: false,
        expectedClass: 'unknown',
      },
    ];

    const evalResult = evaluateClassificationFixtures(fixtures, BASE_TIME);
    assert.equal(evalResult.inclusionAccuracy, 1);
    assert.deepEqual(evalResult.highImpactMisses, []);
    assert.equal(evalResult.byCategory['security_threat']?.precision, 1);
    assert.equal(evalResult.byCategory['security_threat']?.recall, 1);
    assert.equal(evalResult.byCategory['hazard_weather']?.precision, 1);
  });
});

describe('incident geolocation with explicit precision and uncertainty (#12535)', () => {
  it('rejects unlabeled country centroid points without locality evidence', () => {
    for (const [latitude, longitude] of [[46.227638, 2.213749], [46.61, 2.49]] as const) {
      const location = geolocateReport(makeReport({
        reportId: 'national', title: 'National power outage',
        providerGeometry: { latitude, longitude, countryCode: 'FR' },
      }));
      assert.equal(location.eligibleForPreciseMapQuery, false);
    }
  });

  it('disambiguates Paris France versus Paris Texas and preserves admin codes', () => {
    const parisFr = geolocateReport(
      makeReport({
        reportId: 'geo-fr',
        language: 'fr',
        title: 'Coupure d’électricité dans un quartier de Paris',
        countryHint: 'France',
      }),
    );
    assert.equal(parisFr.precision, 'locality');
    assert.equal(parisFr.countryCode, 'FR');
    assert.equal(parisFr.adminCodes.inseeCode, '75056');
    assert.equal(parisFr.adminCodes.nuts3, 'FR101');
    assert.equal(parisFr.eligibleForPreciseMapQuery, true);

    const parisTx = geolocateReport(
      makeReport({
        reportId: 'geo-tx',
        language: 'en',
        title: 'Chemical leak forces evacuation in Paris, Texas near Lamar County highway',
      }),
    );
    assert.equal(parisTx.precision, 'locality');
    assert.equal(parisTx.countryCode, 'US');
    assert.equal(parisTx.adminCodes.admin1, 'Texas');
    assert.equal(parisTx.eligibleForPreciseMapQuery, true);
  });

  it('ignores Brussels wire dateline when the event is in France', () => {
    const loc = geolocateReport(
      makeReport({
        reportId: 'geo-dateline',
        source: 'Reuters World',
        language: 'en',
        title: 'BRUSSELS (Reuters) — Rail traffic suspended in Lyon after power outage',
        summary: 'SNCF halted trains in Lyon following overhead line damage.',
      }),
    );
    assert.equal(loc.precision, 'locality');
    assert.equal(loc.countryCode, 'FR');
    assert.equal(loc.label, 'Lyon');
    assert.equal(loc.adminCodes.inseeCode, '69123');
  });

  it('represents cross-border disruptions, multiple towns, regions, and unknown locations without false pins', () => {
    const crossBorder = geolocateReport(
      makeReport({
        reportId: 'geo-cross',
        language: 'en',
        title: 'Cross-border rail disruption halts trains between Strasbourg and Kehl',
      }),
    );
    assert.equal(crossBorder.precision, 'multi_area');
    assert.deepEqual(crossBorder.countryCodes, ['DE', 'FR']);
    assert.equal(crossBorder.eligibleForPreciseMapQuery, false);

    const multiTown = geolocateReport(
      makeReport({
        reportId: 'geo-multi',
        language: 'fr',
        title: 'Violents orages et coupures de courant à Lyon et Marseille',
      }),
    );
    assert.equal(multiTown.precision, 'multi_area');
    assert.equal(multiTown.areas.length, 2);
    assert.equal(multiTown.eligibleForPreciseMapQuery, false);

    const regionOnly = geolocateReport(
      makeReport({
        reportId: 'geo-region',
        language: 'fr',
        title: 'Vigilance orange inondation en Hauts-de-France',
      }),
    );
    assert.equal(regionOnly.precision, 'region');
    assert.equal(regionOnly.countryCode, 'FR');
    assert.equal(regionOnly.adminCodes.nuts2, 'FRE1');
    assert.equal(regionOnly.eligibleForPreciseMapQuery, false);

    const noLocation = geolocateReport(
      makeReport({
        reportId: 'geo-none',
        language: 'fr',
        title: 'Alerte nationale sur une panne informatique',
        countryHint: 'FR',
      }),
    );
    assert.equal(noLocation.precision, 'unknown');
    assert.equal(noLocation.provenance, 'missing');
    assert.equal(noLocation.eligibleForPreciseMapQuery, false);
    assert.equal('coordinates' in noLocation, false);

    const timezoneOnly = geolocateReport(
      makeReport({
        reportId: 'geo-timezone',
        language: 'fr',
        title: 'Réunion d’urgence à l’ONU sur Cuba',
        summary: 'La séance débute à 16 heures, heure de Paris.',
      }),
    );
    assert.equal(timezoneOnly.precision, 'unknown');
  });

  it('removes street-first addresses from text and suppresses numbered provider pins', () => {
    const point = { latitude: 48.8698, longitude: 2.3319 };
    for (const address of ['Hauptstraße 12', 'Bahnhofstrasse 8', 'Calle Mayor 5', 'Dorpsstraat 12',
      'Rue de la Paix 14', 'au 12 de la rue Victor Hugo', '12 Downing Street']) {
      const report = makeReport({ reportId: address, title: 'Industrial fire at ' + address, providerGeometry: point });
      const location = geolocateReport(report);
      assert.equal(location.precision, 'locality', address);
      assert.notDeepEqual(location.coordinates, point);
      assert.equal(redactPersonalAddress(report.title).sanitized.includes(address), false);
    }
    const remote = geolocateReport(makeReport({
      reportId: 'remote', title: 'Industrial fire',
      providerGeometry: { latitude: -30, longitude: -120, label: 'Orchard House 7B' },
    }));
    assert.equal(remote.precision, 'unknown');
    assert.equal('coordinates' in remote, false);
    const multi = geolocateReport(makeReport({
      reportId: 'multi-private', title: 'Industrial fire', providerGeometry: point,
      secondaryGeometries: [{ latitude: 45.75, longitude: 4.85, label: 'Orchard House 7B' }],
    }));
    assert.equal(multi.precision, 'multi_area');
    assert.doesNotMatch(JSON.stringify(multi), /Orchard House|48\.8698/);
  });

  it('rejects invalid coordinates, zero coordinates, publisher HQ fallbacks, and redacts personal addresses', () => {
    assert.equal(isValidCoordinate({ latitude: 0, longitude: 0 }), false);
    assert.equal(isValidCoordinate({ latitude: 95, longitude: 2.3 }), false);
    assert.equal(isValidCoordinate({ latitude: Number.NaN, longitude: 2.3 }), false);

    const zeroCoord = geolocateReport(
      makeReport({
        reportId: 'geo-zero',
        language: 'en',
        title: 'Major outage reported',
        providerGeometry: { latitude: 0, longitude: 0 },
      }),
    );
    assert.equal(zeroCoord.precision, 'unknown');
    assert.equal(zeroCoord.eligibleForPreciseMapQuery, false);

    const hqFallback = geolocateReport(
      makeReport({
        reportId: 'geo-hq',
        source: 'Reuters World',
        language: 'en',
        title: 'Emergency road closure reported after bridge damage',
        providerGeometry: { latitude: 51.5145, longitude: -0.1045, countryCode: 'GB' },
        publisherHqCoordinates: { latitude: 51.5145, longitude: -0.1045 },
      }),
    );
    assert.equal(hqFallback.precision, 'unknown');
    assert.equal(hqFallback.eligibleForPreciseMapQuery, false);

    const conflicting = geolocateReport(
      makeReport({
        reportId: 'geo-conflict',
        language: 'fr',
        title: 'Incendie d’entrepôt à Marseille',
        providerGeometry: { latitude: 50.6292, longitude: 3.0573, countryCode: 'FR', label: 'Lille' },
      }),
    );
    assert.equal(conflicting.precision, 'unknown');
    assert.equal(conflicting.provenance, 'conflicting_evidence');
    assert.equal(conflicting.eligibleForPreciseMapQuery, false);

    const personalAddress = geolocateReport(
      makeReport({
        reportId: 'geo-addr',
        language: 'fr',
        title: 'Fuite de gaz au 14 rue de la Paix, Paris, évacuation en cours',
        providerGeometry: {
          latitude: 48.8698,
          longitude: 2.3319,
          precision: 'point',
          label: '14 rue de la Paix, Paris',
          countryCode: 'FR',
        },
      }),
    );
    assert.equal(personalAddress.redactedPersonalAddress, true);
    assert.equal(personalAddress.precision, 'locality');
    assert.ok(!personalAddress.label.includes('14 rue de la Paix'));
  });

  it('documents client rendering policy for every precision level and scores geolocation fixtures', () => {
    for (const precision of ['point', 'locality', 'region', 'multi_area', 'unknown'] as const) {
      assert.ok(PRECISION_RENDER_POLICY[precision].clientGuidance.length > 0);
    }
    assert.equal(PRECISION_RENDER_POLICY.point.includeInPreciseMapQuery, true);
    assert.equal(PRECISION_RENDER_POLICY.locality.includeInPreciseMapQuery, true);
    assert.equal(PRECISION_RENDER_POLICY.region.includeInPreciseMapQuery, false);
    assert.equal(PRECISION_RENDER_POLICY.multi_area.includeInPreciseMapQuery, false);
    assert.equal(PRECISION_RENDER_POLICY.unknown.includeInPreciseMapQuery, false);

    const geoFixtures: GeolocationFixture[] = [
      {
        report: makeReport({ reportId: 'gf-1', title: 'Coupure d’électricité à Paris', countryHint: 'FR' }),
        expectedPrecision: 'locality',
        expectedCountryCode: 'FR',
        expectedLabelContains: 'Paris',
      },
      {
        report: makeReport({
          reportId: 'gf-2',
          language: 'en',
          title: 'BRUSSELS (Reuters) — Flood warning in Toulouse',
        }),
        expectedPrecision: 'locality',
        expectedCountryCode: 'FR',
        expectedLabelContains: 'Toulouse',
      },
      {
        report: makeReport({
          reportId: 'gf-3',
          language: 'en',
          title: 'Cross-border rail strike between Calais and Dover',
        }),
        expectedPrecision: 'multi_area',
      },
      {
        report: makeReport({ reportId: 'gf-4', title: 'Panne nationale sans lieu précisé' }),
        expectedPrecision: 'unknown',
      },
    ];
    const score = evaluateGeolocationFixtures(geoFixtures);
    assert.equal(score.localityAccuracy, 1);
    assert.equal(score.missingLocationCount, 1);
    assert.equal(score.falsePrecisePinCount, 0);
  });
});

describe('incident identity, deduplication, lifecycle, merge/split, and persistence (#12535)', () => {
  for (const title of [
    'Fermeture du site : 90 emplois seront supprimés',
    'Fermeture du site : 90 emplois seront supprimés, le responsable sera jugé en janvier',
  ]) it('applies an official resolution despite the headline ' + title, () => {
    const tracker = new IncidentTracker();
    const fire = tracker.ingestReport(makeReport({
      reportId: 'fire', source: 'Prefecture', title: 'Industrial fire in Paris',
    })).incident!;
    const update = makeReport({
      reportId: 'resolved', source: 'Prefecture', language: 'fr', targetIncidentId: fire.id,
      title, lifecycleHint: 'resolved',
      publishedAt: BASE_TIME + HOUR, ingestedAt: BASE_TIME + HOUR,
    });
    tracker.ingestReport(update);
    assert.equal(tracker.getIncident(fire.id)?.lifecycle, 'resolved');
    assert.equal(tracker.ingestReport(update).status, 'duplicate');
  });

  it('lets only an official denial withdraw a targeted alert despite a trial month', () => {
    const tracker = new IncidentTracker();
    const fire = tracker.ingestReport(makeReport({
      reportId: 'fire', source: 'Prefecture', title: 'Industrial fire in Paris',
    })).incident!;
    const denial = makeReport({
      reportId: 'denial', source: 'Prefecture', targetIncidentId: fire.id,
      title: 'Fausse alerte à Paris : le suspect sera jugé en janvier',
      publishedAt: BASE_TIME + HOUR, ingestedAt: BASE_TIME + HOUR,
    });
    assert.equal(tracker.ingestReport({ ...denial, source: 'Le Monde', reportId: 'claim' }).status, 'excluded');
    assert.equal(tracker.getIncident(fire.id)?.lifecycle, 'new');
    tracker.ingestReport(denial);
    assert.equal(tracker.getIncident(fire.id)?.lifecycle, 'withdrawn');
    assert.equal(tracker.getActiveMapPins().length, 0);
    assert.equal(tracker.ingestReport(denial).status, 'duplicate');
  });

  it('protects an official pin and lets a newer official update reverse a future-dated withdrawal', () => {
    const tracker = new IncidentTracker();
    const fire = tracker.ingestReport(makeReport({
      reportId: 'initial', source: 'Prefecture', title: 'Industrial fire in Paris', externalEventKey: 'paris-fire',
      providerGeometry: { latitude: 48.86, longitude: 2.35 },
    })).incident!;
    const targetIncidentId = fire.id;
    for (const [index, claim] of ([
      { title: 'Correction: Industrial fire in Lyon', providerGeometry: { latitude: 45.75, longitude: 4.85 } },
      { title: 'Power outage in Berlin', providerGeometry: { latitude: 52.52, longitude: 13.405 } },
      { title: 'False alarm in Paris (Reuters)' },
      { title: 'Industrial fire in Paris', lifecycleHint: 'resolved' },
      { title: 'Industrial fire in Paris', lifecycleHint: 'withdrawn' },
    ] as const).entries()) {
      const result = tracker.ingestReport(makeReport({
        reportId: 'claim-' + index, targetIncidentId, publishedAt: BASE_TIME + 999 * HOUR, ...claim,
      }));
      assert.equal(result.status, 'excluded');
    }
    assert.deepEqual(tracker.getIncident(fire.id), fire);
    const official = { targetIncidentId, source: 'Prefecture' };
    const coarse = tracker.ingestReport(makeReport({
      ...official, reportId: 'coarse', title: 'Correction: Industrial fire in Lyon',
    })).incident!;
    assert.deepEqual(coarse.location, fire.location);
    assert.equal(coarse.history.at(-1)?.changeKind, 'updated');
    tracker.ingestReport(makeReport({
      ...official, reportId: 'withdraw', title: 'False alarm in Paris',
      publishedAt: BASE_TIME + 999 * HOUR, ingestedAt: BASE_TIME + HOUR,
    }));
    assert.equal(tracker.getActiveMapPins().length, 0);
    const restored = tracker.ingestReport(makeReport({
      source: 'Prefecture', externalEventKey: 'paris-fire', reportId: 'restore', title: 'Industrial fire in Paris',
      publishedAt: BASE_TIME + 2 * HOUR, ingestedAt: BASE_TIME + 2 * HOUR,
    })).incident!;
    assert.equal(restored.lifecycle, 'developing');
    assert.equal(restored.timestamps.withdrawnAt, null);
    assert.equal(tracker.getActiveMapPins()[0]?.id, fire.id);
  });

  it('keeps conflicting denials separate and drops negated correction locations', () => {
    const tracker = new IncidentTracker();
    const fire = tracker.ingestReport(makeReport({ reportId: 'fire', title: 'Industrial fire in Paris' })).incident!;
    const denial = tracker.ingestReport(makeReport({ reportId: 'deny', title: 'Police deny bomb threat in Paris' }));
    assert.equal(denial.classified.lifecycleSignal, 'withdrawn');
    assert.equal(tracker.getIncident(fire.id)?.lifecycle, 'new');
    tracker.ingestReport(makeReport({
      reportId: 'corrected', source: 'Prefecture', targetIncidentId: fire.id, title: 'Correction: Warehouse fire in Lyon, not Marseille',
    }));
    const pin = tracker.getActiveMapPins().find((p) => p.id === fire.id)!;
    assert.equal(pin.location.precision, 'locality');
    assert.match(pin.location.label, /Lyon/);
  });

  it('selects official locality over a signal point in either order', () => {
    const signal = makeReport({
      reportId: 'signal', source: 'GDELT', title: 'Industrial fire in Paris',
      providerGeometry: { latitude: 48.86, longitude: 2.35, countryCode: 'FR' },
    });
    const notice = makeReport({ reportId: 'notice', source: 'Prefecture de police', title: 'Industrial fire in Paris' });
    for (const reports of [[signal, notice], [notice, signal]]) {
      const tracker = new IncidentTracker();
      for (const report of reports) tracker.ingestReport(report);
      assert.equal(tracker.listAllIncidents().length, 1);
      assert.equal(tracker.getActiveMapPins()[0]?.location.precision, 'locality');
    }
  });

  it('produces stable IDs and idempotent revisions across shuffled and duplicate replays', () => {
    const r1 = makeReport({
      reportId: 'rep-1',
      source: 'Le Monde',
      language: 'fr',
      title: 'Évacuation à la gare de Lyon à Paris après un colis suspect',
      summary: 'Le trafic ferroviaire est interrompu.',
      publishedAt: BASE_TIME,
      occurredAt: BASE_TIME - 10 * 60 * 1000,
      ingestedAt: BASE_TIME + 1000,
    });
    const r2 = makeReport({
      reportId: 'rep-2',
      source: 'BBC World',
      language: 'en',
      title: 'Security alert halts trains at Paris rail hub',
      summary: 'Passengers evacuated after suspicious package found in Paris.',
      publishedAt: BASE_TIME + 5 * 60 * 1000,
      occurredAt: BASE_TIME - 10 * 60 * 1000,
      ingestedAt: BASE_TIME + 5 * 60 * 1000,
    });
    const r3 = makeReport({
      reportId: 'rep-3',
      source: 'Prefecture de police',
      language: 'fr',
      title: 'Périmètre de sécurité confirmé à Paris, trafic ferroviaire suspendu',
      publishedAt: BASE_TIME + 10 * 60 * 1000,
      occurredAt: BASE_TIME - 10 * 60 * 1000,
      ingestedAt: BASE_TIME + 10 * 60 * 1000,
    });

    const trackerA = new IncidentTracker();
    trackerA.ingestBatch([r1, r2, r3]);
    const incA = trackerA.listAllIncidents()[0]!;
    const revBeforeDup = incA.revision;

    // Duplicate replay must be strictly idempotent.
    const dupRes = trackerA.ingestReport(r2);
    assert.equal(dupRes.status, 'duplicate');
    assert.equal(trackerA.getIncident(incA.id)?.revision, revBeforeDup);

    // Shuffled replay must produce the exact same stable IncidentId and corroborated state.
    const trackerB = new IncidentTracker();
    trackerB.ingestBatch([r3, r1, r2]);
    const incB = trackerB.listAllIncidents()[0]!;

    assert.equal(trackerA.listAllIncidents().length, 1);
    assert.equal(trackerB.listAllIncidents().length, 1);
    assert.equal(incB.id, incA.id);
    assert.equal(incB.corroboration.independentFamilyCount, 3);
    assert.equal(incB.confidence, 'confirmed');
    assert.equal(incB.lifecycle, 'developing');
    assert.equal(incB.translations.length, 3);
  });

  it('keeps two distinct same-city events separate', () => {
    const tracker = new IncidentTracker();
    const northRail = tracker.ingestReport(
      makeReport({
        reportId: 'paris-1',
        source: 'Le Monde',
        language: 'fr',
        title: 'Trafic ferroviaire interrompu à Gare du Nord, Paris',
        providerGeometry: {
          latitude: 48.8809,
          longitude: 2.3553,
          precision: 'point',
          label: 'Gare du Nord, Paris',
          countryCode: 'FR',
        },
      }),
    );
    const southFire = tracker.ingestReport(
      makeReport({
        reportId: 'paris-2',
        source: 'Le Parisien',
        language: 'fr',
        title: 'Incendie d’entrepôt près de Porte d’Orléans, Paris',
        providerGeometry: {
          latitude: 48.823,
          longitude: 2.3257,
          precision: 'point',
          label: 'Porte d Orleans, Paris',
          countryCode: 'FR',
        },
      }),
    );
    const sameClassFarPoint = tracker.ingestReport(
      makeReport({
        reportId: 'paris-3',
        source: 'BFMTV',
        language: 'fr',
        title: 'Trafic ferroviaire interrompu près de Porte d’Orléans, Paris',
        providerGeometry: {
          latitude: 48.823,
          longitude: 2.3257,
          precision: 'point',
          label: 'Porte d Orleans Station, Paris',
          countryCode: 'FR',
        },
      }),
    );

    assert.equal(tracker.listAllIncidents().length, 3);
    assert.notEqual(northRail.incident!.id, southFire.incident!.id);
    assert.notEqual(northRail.incident!.id, sameClassFarPoint.incident!.id);
  });

  it('handles coordinate corrections, expiry != resolution, reopening, withdrawal, late delivery, merge, split, and worker restart persistence', () => {
    const tracker = new IncidentTracker();
    const created = tracker.ingestReport(
      makeReport({
        reportId: 'life-1',
        source: 'Franceinfo',
        language: 'fr',
        title: 'Incendie industriel à Lyon, évacuation en cours',
        occurredAt: BASE_TIME,
        publishedAt: BASE_TIME + 5 * 60 * 1000,
        ingestedAt: BASE_TIME + 6 * 60 * 1000,
        expiresAt: BASE_TIME + 2 * HOUR,
      }),
    );
    const id = created.incident!.id;
    assert.equal(created.incident!.lifecycle, 'new');

    // Late delivery of earlier occurrence updates occurredAt without changing ID.
    const late = tracker.ingestReport(
      makeReport({
        reportId: 'life-late',
        source: 'Le Progres',
        language: 'fr',
        title: 'Première fumée signalée lors de l’incendie industriel à Lyon',
        occurredAt: BASE_TIME - 30 * 60 * 1000,
        publishedAt: BASE_TIME + 10 * 60 * 1000,
        ingestedAt: BASE_TIME + 12 * 60 * 1000,
        targetIncidentId: id,
      }),
    );
    assert.equal(late.incident!.id, id);
    assert.equal(late.incident!.timestamps.occurredAt, BASE_TIME - 30 * 60 * 1000);

    // Coordinate correction keeps the same incident ID and updates pin.
    const corr = tracker.ingestReport(
      makeReport({
        reportId: 'life-corr',
        source: 'Prefecture du Rhone',
        language: 'fr',
        title: 'Rectificatif : localisation corrigée de l’incendie industriel à Lyon',
        targetIncidentId: id,
        ingestedAt: BASE_TIME + 20 * 60 * 1000,
        providerGeometry: {
          latitude: 45.712,
          longitude: 4.861,
          precision: 'point',
          label: 'Zone industrielle Feyzin, Lyon',
          countryCode: 'FR',
          provenance: 'official_notice',
        },
      }),
    );
    assert.equal(corr.incident!.id, id);
    assert.equal(corr.incident!.location.precision, 'point');
    assert.equal(corr.incident!.history.at(-1)?.changeKind, 'location_corrected');

    // Expiry alone transitions to unknown, never resolved.
    const expired = tracker.applyExpiry(BASE_TIME + 3 * HOUR);
    assert.equal(expired.length, 1);
    assert.equal(tracker.getIncident(id)?.lifecycle, 'unknown');
    assert.equal(tracker.getIncident(id)?.timestamps.resolvedAt, null);
    assert.equal(tracker.applyExpiry(BASE_TIME + 4 * HOUR).length, 0);

    // Explicit resolution, then reopening.
    tracker.ingestReport(
      makeReport({
        reportId: 'life-res',
        publishedAt: BASE_TIME + 5 * HOUR,
        source: 'Prefecture du Rhone',
        language: 'fr',
        title: 'Fin d’alerte : incendie industriel maîtrisé à Lyon, évacuation levée',
        targetIncidentId: id,
        ingestedAt: BASE_TIME + 5 * HOUR,
      }),
    );
    assert.equal(tracker.getIncident(id)?.lifecycle, 'resolved');
    assert.equal(tracker.getIncident(id)?.timestamps.resolvedAt, BASE_TIME + 5 * HOUR);

    tracker.ingestReport(
      makeReport({
        reportId: 'life-reopen',
        publishedAt: BASE_TIME + 6 * HOUR,
        source: 'Prefecture du Rhone',
        language: 'fr',
        title: 'Alerte réactivée : nouvelle évacuation sur le site industriel de Lyon',
        targetIncidentId: id,
        ingestedAt: BASE_TIME + 6 * HOUR,
      }),
    );
    assert.equal(tracker.getIncident(id)?.lifecycle, 'developing');
    assert.equal(tracker.getIncident(id)?.timestamps.resolvedAt, null);
    assert.equal(tracker.getIncident(id)?.history.at(-1)?.changeKind, 'reopened');

    assert.deepEqual(tracker.applyExpiry(BASE_TIME + 6.25 * HOUR), []);
    assert.equal(tracker.getIncident(id)?.timestamps.expiresAt, null);

    // Worker restart persistence via JSON snapshot round-trip.
    const serialized = JSON.parse(JSON.stringify(tracker.serialize()));
    const restored = IncidentTracker.fromSnapshot(serialized);
    assert.equal(restored.getIncident(id)?.revision, tracker.getIncident(id)?.revision);
    assert.equal(restored.ingestReport(makeReport({ reportId: 'life-reopen', title: 'dup' })).status, 'duplicate');

    // Merge two incidents without leaving obsolete map pin.
    const dupInc = restored.ingestReport(
      makeReport({
        reportId: 'merge-src',
        source: 'Reuters World',
        language: 'en',
        title: 'Warehouse fire near Lyon chemical corridor',
        externalEventKey: 'temp-separate',
        ingestedAt: BASE_TIME + 6.5 * HOUR,
        providerGeometry: {
          latitude: 45.713,
          longitude: 4.862,
          precision: 'point',
          label: 'Feyzin, Lyon',
          countryCode: 'FR',
        },
      }),
    ).incident!;

    const { primary, tombstoned } = restored.mergeIncidents(id, dupInc.id, 'Confirmed same Feyzin fire', BASE_TIME + 7 * HOUR);
    assert.equal(primary.id, id);
    assert.equal(tombstoned.tombstone?.reason, 'merged');
    assert.deepEqual(tombstoned.tombstone?.replacementIds, [id]);
    assert.equal(restored.getActiveMapPins().some((p) => p.id === dupInc.id), false);

    // Split into two distinct incidents without leaving obsolete source pin.
    const beforeSplit = restored.serialize();
    assert.throws(() => restored.splitIncident(id, [
      { reportIds: ['life-1', 'life-late', 'life-corr'] },
      { reportIds: ['merge-src'] },
    ], 'Incomplete split', BASE_TIME + 8 * HOUR), /cover/);
    assert.deepEqual(restored.serialize(), beforeSplit);
    const splitRes = restored.splitIncident(
      id,
      [
        { reportIds: ['life-1', 'life-late', 'life-corr', 'life-res', 'life-reopen'] },
        { reportIds: ['merge-src'] },
      ],
      'Secondary warehouse fire confirmed separate',
      BASE_TIME + 8 * HOUR,
    );
    assert.equal(splitRes.tombstoned.tombstone?.reason, 'split');
    assert.equal(splitRes.created.length, 2);
    for (const reportId of ['life-res', 'life-reopen']) {
      assert.equal(restored.ingestReport(makeReport({ reportId, title: 'dup' })).incident?.id, splitRes.created[0]!.id);
    }
    assert.deepEqual(
      splitRes.tombstoned.tombstone?.replacementIds,
      splitRes.created.map((c) => c.id),
    );
    const activePinIds = restored.getActiveMapPins().map((p) => p.id);
    assert.equal(activePinIds.includes(id), false);
    assert.ok(activePinIds.includes(splitRes.created[0]!.id));
    assert.ok(activePinIds.includes(splitRes.created[1]!.id));

    // Withdrawal via denial removes active pin.
    const withdrawnTarget = splitRes.created[1]!.id;
    restored.ingestReport(
      makeReport({
        reportId: 'withdraw-1',
        source: 'Prefecture du Rhone',
        language: 'fr',
        title: 'Démenti : fausse alerte pour le second site de Lyon',
        targetIncidentId: withdrawnTarget,
        ingestedAt: BASE_TIME + 9 * HOUR,
      }),
    );
    assert.equal(restored.getIncident(withdrawnTarget)?.lifecycle, 'withdrawn');
    assert.equal(restored.getActiveMapPins().some((p) => p.id === withdrawnTarget), false);
  });

  it('measures zero duplicates and zero false merges on tracking fixtures', () => {
    const trackingFixtures: TrackingFixture[] = [
      {
        expectedClusterKey: 'paris-rail',
        report: makeReport({
          reportId: 'tf-1',
          source: 'Le Monde',
          language: 'fr',
          title: 'Trafic ferroviaire interrompu à Paris suite à une panne',
        }),
      },
      {
        expectedClusterKey: 'paris-rail',
        report: makeReport({
          reportId: 'tf-2',
          source: 'BBC World',
          language: 'en',
          title: 'Train traffic suspended in Paris after rail fault',
        }),
      },
      {
        expectedClusterKey: 'marseille-power',
        report: makeReport({
          reportId: 'tf-3',
          source: 'Franceinfo',
          language: 'fr',
          title: 'Coupure d’électricité à Marseille affectant 3 000 foyers',
        }),
      },
    ];

    const metrics = evaluateTrackingFixtures(trackingFixtures);
    assert.equal(metrics.duplicateRate, 0);
    assert.equal(metrics.falseMergeRate, 0);
  });

  it('guards against ambiguous denials, tombstone resurrection, partial splits, seed collisions, stale denials, disjoint same-city outages, GDELT pins, and service-subset replay drift', () => {
    // 1. Ambiguous untargeted denial with unknown location must not withdraw unrelated incidents.
    const tDenial = new IncidentTracker();
    const parisInc = tDenial.ingestReport(
      makeReport({
        reportId: 'amb-1',
        source: 'Le Monde',
        language: 'fr',
        title: 'Coupure d’électricité à Paris affectant 2 000 foyers',
      }),
    ).incident!;
    tDenial.ingestReport(
      makeReport({
        reportId: 'amb-2',
        source: 'Prefecture',
        language: 'fr',
        title: 'Démenti : fausse alerte sans lieu précisé',
      }),
    );
    assert.equal(tDenial.getIncident(parisInc.id)?.lifecycle, 'new');
    assert.equal(tDenial.getActiveMapPins().some((p) => p.id === parisInc.id), true);

    // 2. Targeted update against a split or removed tombstone must not resurrect the obsolete pin.
    const tTomb = new IncidentTracker();
    const removed = tTomb.ingestReport(
      makeReport({
        reportId: 'tomb-1',
        source: 'Franceinfo',
        language: 'fr',
        title: 'Incendie industriel à Lyon',
      }),
    ).incident!;
    tTomb.removeIncident(removed.id, 'Retracted by operator', BASE_TIME + HOUR);
    const resurrect = tTomb.ingestReport(
      makeReport({
        reportId: 'tomb-2',
        source: 'Le Progres',
        language: 'fr',
        title: 'Mise à jour de l’incendie industriel à Lyon',
        targetIncidentId: removed.id,
        publishedAt: BASE_TIME + 2 * HOUR,
      }),
    );
    assert.equal(resurrect.status, 'excluded');
    assert.equal(tTomb.getIncident(removed.id)?.tombstone?.reason, 'removed');
    assert.equal(tTomb.getActiveMapPins().length, 0);

    // 3. Rejected split leaves no partial child incidents behind.
    const tSplit = new IncidentTracker();
    const splitSrc = tSplit.ingestReport(
      makeReport({
        reportId: 'sp-1',
        source: 'Franceinfo',
        language: 'fr',
        title: 'Incendie industriel à Marseille',
      }),
    ).incident!;
    assert.throws(() =>
      tSplit.splitIncident(
        splitSrc.id,
        [{ reportIds: ['sp-1'] }, { reportIds: ['missing-report-id'] }],
        'Invalid second partition',
        BASE_TIME + HOUR,
      ),
    );
    assert.equal(tSplit.listAllIncidents().length, 1);
    assert.equal(tSplit.getIncident(splitSrc.id)?.tombstone, undefined);

    // 4. Repeated same-day point incidents sharing seed and rounded coordinates never overwrite earlier records.
    const tColl = new IncidentTracker();
    const dayStart = Date.UTC(2026, 4, 15, 1, 0, 0);
    const c1 = tColl.ingestReport(
      makeReport({
        reportId: 'coll-1',
        source: 'Le Monde',
        language: 'fr',
        title: 'Trafic ferroviaire interrompu à Gare du Nord, Paris',
        occurredAt: dayStart,
        publishedAt: dayStart,
        ingestedAt: dayStart,
        providerGeometry: { latitude: 48.8809, longitude: 2.3553, precision: 'point', label: 'Paris', countryCode: 'FR' },
      }),
    ).incident!;
    const c2 = tColl.ingestReport(
      makeReport({
        reportId: 'coll-2',
        source: 'Le Parisien',
        language: 'fr',
        title: 'Trafic ferroviaire interrompu à Porte d’Orléans, Paris',
        occurredAt: dayStart,
        publishedAt: dayStart,
        ingestedAt: dayStart,
        providerGeometry: { latitude: 48.8101, longitude: 2.3554, precision: 'point', label: 'Paris', countryCode: 'FR' },
      }),
    ).incident!;
    const c3 = tColl.ingestReport(
      makeReport({
        reportId: 'coll-3',
        source: 'BFMTV',
        language: 'fr',
        title: 'Trafic ferroviaire interrompu à Porte d’Orléans, Paris',
        occurredAt: dayStart + 20 * HOUR,
        publishedAt: dayStart + 20 * HOUR,
        ingestedAt: dayStart + 20 * HOUR,
        providerGeometry: { latitude: 48.8101, longitude: 2.3554, precision: 'point', label: 'Paris', countryCode: 'FR' },
      }),
    ).incident!;
    assert.equal(new Set([c1.id, c2.id, c3.id]).size, 3);
    assert.equal(tColl.listAllIncidents().length, 3);

    // 5. Stale denial replayed after a newer reopening must not undo the reopening.
    const tStale = new IncidentTracker();
    const staleInc = tStale.ingestReport(
      makeReport({
        reportId: 'stale-1',
        source: 'Prefecture',
        language: 'fr',
        title: 'Incendie industriel à Toulouse, évacuation en cours',
        publishedAt: BASE_TIME,
        ingestedAt: BASE_TIME,
      }),
    ).incident!;
    tStale.ingestReport(
      makeReport({
        reportId: 'stale-reopen',
        source: 'Prefecture',
        language: 'fr',
        title: 'Alerte réactivée : nouvelle évacuation à Toulouse',
        targetIncidentId: staleInc.id,
        publishedAt: BASE_TIME + 3 * HOUR,
        ingestedAt: BASE_TIME + 3 * HOUR,
      }),
    );
    tStale.ingestReport(
      makeReport({
        reportId: 'stale-old-denial',
        source: 'Prefecture',
        language: 'fr',
        title: 'Démenti : fausse alerte à Toulouse',
        targetIncidentId: staleInc.id,
        publishedAt: BASE_TIME + HOUR,
        ingestedAt: BASE_TIME + 4 * HOUR,
      }),
    );
    assert.equal(tStale.getIncident(staleInc.id)?.lifecycle, 'developing');

    // 6. Disjoint same-city locality outages (power vs water) stay separate without event keys.
    const tCity = new IncidentTracker();
    const powerOutage = tCity.ingestReport(
      makeReport({
        reportId: 'city-power',
        source: 'Le Monde',
        language: 'fr',
        title: 'Coupure d’électricité à Lyon affectant 1 500 foyers',
      }),
    ).incident!;
    const waterOutage = tCity.ingestReport(
      makeReport({
        reportId: 'city-water',
        source: 'Le Progres',
        language: 'fr',
        title: 'Coupure d’eau potable à Lyon après rupture de canalisation',
      }),
    ).incident!;
    assert.notEqual(powerOutage.id, waterOutage.id);
    assert.equal(tCity.listAllIncidents().length, 2);

    const cityReports = Object.values(tCity.serialize().reportSnapshots);
    const reversed = new IncidentTracker();
    for (const report of cityReports.reverse()) reversed.ingestReport(report);
    assert.deepEqual(reversed.serialize().reportToIncident, tCity.serialize().reportToIncident);

    // A follow-up can name a second service without changing the replay identity.
    const followUp = makeReport({
      reportId: 'city-update', title: 'Power outage in Lyon interrupts water supply', publishedAt: BASE_TIME + HOUR,
    });
    const forwardBatch = new IncidentTracker();
    const reverseBatch = new IncidentTracker();
    const power = tCity.serialize().reportSnapshots['city-power']!;
    forwardBatch.ingestBatch([power, followUp]);
    const results = reverseBatch.ingestBatch([followUp, power]);
    assert.equal(results[0]?.classified.reportId, followUp.reportId);
    assert.equal(forwardBatch.listAllIncidents().length, 1);
    assert.deepEqual(reverseBatch.serialize().reportToIncident, forwardBatch.serialize().reportToIncident);

    // 7. GDELT-only low-confidence signals are excluded from confirmed active map pins.
    const tGdelt = new IncidentTracker();
    const gdeltInc = tGdelt.ingestReport(
      makeReport({
        reportId: 'gdelt-pin-1',
        source: 'GDELT',
        sourceType: 'UNREST_SOURCE_TYPE_GDELT',
        language: 'en',
        title: 'Unrest reported in Paris',
      }),
    ).incident!;
    assert.equal(gdeltInc.corroboration.hasLowConfidenceOnly, true);
    assert.equal(tGdelt.getActiveMapPins().some((p) => p.id === gdeltInc.id), false);

    // 8. Shuffled replay of matching reports naming different service subsets keeps the same IncidentId.
    const s1 = makeReport({
      reportId: 'sub-1',
      source: 'Le Monde',
      language: 'fr',
      title: 'Trafic ferroviaire interrompu à Bordeaux après une panne',
      publishedAt: BASE_TIME,
    });
    const s2 = makeReport({
      reportId: 'sub-2',
      source: 'Franceinfo',
      language: 'fr',
      title: 'Coupure d’électricité et trafic ferroviaire interrompu à Bordeaux',
      publishedAt: BASE_TIME + 5 * 60 * 1000,
    });
    const tOrderA = new IncidentTracker();
    tOrderA.ingestBatch([s1, s2]);
    const tOrderB = new IncidentTracker();
    tOrderB.ingestBatch([s2, s1]);
    assert.equal(tOrderA.listAllIncidents().length, 1);
    assert.equal(tOrderB.listAllIncidents().length, 1);
    assert.equal(tOrderA.listAllIncidents()[0]!.id, tOrderB.listAllIncidents()[0]!.id);
  });

  it('replaces redacted personal-address coordinates, preserves city headings/regional alerts/multi-area/secondary geometries, matches colon corrections and all-clear updates, and collapses transitive syndication', () => {
    // Redacted personal address must never publish the exact home coordinate.
    const privateReport = makeReport({
      reportId: 'priv-1',
      language: 'fr',
      title: 'Fuite de gaz au 14 rue de la Paix, Paris',
      providerGeometry: {
        latitude: 48.8698,
        longitude: 2.3319,
        precision: 'point',
        label: '14 rue de la Paix, Paris',
        countryCode: 'FR',
      },
    });
    const redactedWithLocality = geolocateReport(privateReport);
    const tracker = new IncidentTracker();
    tracker.ingestReport(privateReport);
    assert.equal(tracker.getActiveMapPins().length, 1);
    assert.doesNotMatch(JSON.stringify(tracker.getActiveMapPins()), /14 rue de la Paix/i);
    assert.equal(tracker.serialize().reportSnapshots['priv-1']?.title, privateReport.title);
    assert.equal(redactedWithLocality.redactedPersonalAddress, true);
    assert.equal(redactedWithLocality.precision, 'locality');
    assert.notEqual(redactedWithLocality.coordinates.latitude, 48.8698);
    assert.notEqual(redactedWithLocality.coordinates.longitude, 2.3319);

    // Redacted personal address with no nearby gazetteer locality must omit coordinates completely.
    const redactedNoLocality = geolocateReport(
      makeReport({
        reportId: 'priv-2',
        language: 'en',
        title: 'Gas leak at 742 Evergreen Street',
        providerGeometry: {
          latitude: 40.1234,
          longitude: -105.5678,
          precision: 'point',
          label: '742 Evergreen Street',
          countryCode: 'US',
        },
      }),
    );
    assert.equal(redactedNoLocality.redactedPersonalAddress, true);
    assert.equal(redactedNoLocality.precision, 'unknown');
    assert.equal('coordinates' in redactedNoLocality, false);
    assert.equal(redactedNoLocality.eligibleForPreciseMapQuery, false);

    // City heading without a wire credit must keep the city name.
    const cityHeading = geolocateReport(
      makeReport({
        reportId: 'head-1',
        language: 'fr',
        title: 'PARIS : Coupure de courant dans plusieurs quartiers',
        countryHint: 'FR',
      }),
    );
    assert.equal(cityHeading.precision, 'locality');
    assert.equal(cityHeading.label, 'Paris');

    // Regional warning mentioning a city inside the region stays region-scoped.
    const regionalWithCity = geolocateReport(
      makeReport({
        reportId: 'reg-1',
        language: 'fr',
        title: 'Vigilance orange orages en Île-de-France, notamment à Paris',
      }),
    );
    assert.equal(regionalWithCity.precision, 'region');
    assert.equal(regionalWithCity.eligibleForPreciseMapQuery, false);

    // Multi-area text with a single primary geometry preserves multi_area instead of collapsing to one pin.
    const multiWithPrimary = geolocateReport(
      makeReport({
        reportId: 'multi-1',
        language: 'en',
        title: 'Cross-border rail disruption halts trains between Strasbourg and Kehl',
        providerGeometry: {
          latitude: 48.5734,
          longitude: 7.7521,
          precision: 'point',
          label: 'Strasbourg',
          countryCode: 'FR',
        },
      }),
    );
    assert.equal(multiWithPrimary.precision, 'multi_area');
    assert.equal(multiWithPrimary.eligibleForPreciseMapQuery, false);

    // Valid secondary geometry is used when primary geometry is invalid.
    const secondaryFallback = geolocateReport(
      makeReport({
        reportId: 'sec-1',
        language: 'en',
        title: 'Emergency road closure reported',
        providerGeometry: { latitude: 0, longitude: 0 },
        secondaryGeometries: [
          { latitude: 45.764, longitude: 4.8357, precision: 'locality', label: 'Lyon', countryCode: 'FR' },
        ],
      }),
    );
    assert.equal(secondaryFallback.precision, 'locality');
    assert.equal(secondaryFallback.label, 'Lyon');

    // "Correction: ..." with a colon matches as a correction report.
    const colonCorrection = classifyReport(
      makeReport({
        reportId: 'corr-colon',
        language: 'en',
        title: 'Correction: Warehouse fire in Lyon, not Marseille',
      }),
    );
    assert.equal(colonCorrection.inclusion.included, true);
    assert.equal(colonCorrection.inclusion.reportKind, 'correction');

    // Standalone all-clear resolution update is included rather than excluded as unrelated.
    const allClear = classifyReport(
      makeReport({
        reportId: 'clear-1',
        language: 'en',
        title: 'Normal service resumed in Paris',
      }),
    );
    assert.equal(allClear.inclusion.included, true);
    assert.equal(allClear.lifecycleSignal, 'resolved');

    // Transitive syndication merges family B into family A even when a second report from B omits syndicationKey.
    const synReports: RawIncidentReport[] = [
      makeReport({
        reportId: 'syn-a',
        source: 'Outlet Alpha',
        language: 'en',
        title: 'Power outage hits Lyon suburbs',
        syndicationKey: 'wire-99',
      }),
      makeReport({
        reportId: 'syn-b1',
        source: 'Outlet Beta',
        language: 'en',
        title: 'Power outage hits Lyon suburbs',
        syndicationKey: 'wire-99',
      }),
      makeReport({
        reportId: 'syn-b2',
        source: 'Outlet Beta',
        language: 'en',
        title: 'Electricity failure affects southern Lyon districts',
      }),
    ];
    const synClassified = synReports.map((r) => classifyReport(r));
    const synRes = computeCorroboration(synReports, synClassified);
    assert.equal(synRes.corroboration.independentFamilyCount, 1);
    assert.equal(synRes.confidence, 'single_source');
  });
});

it('prefers an official corrected locality to a contradictory media point', () => {
  const tracker = new IncidentTracker();
  const fire = tracker.ingestReport(makeReport({ reportId: 'wrong', title: 'Industrial fire in Paris',
    providerGeometry: { latitude: 48.86, longitude: 2.35 } })).incident!;
  const corrected = tracker.ingestReport(makeReport({ reportId: 'right', title: 'Correction: Industrial fire in Lyon',
    authority: 'official', targetIncidentId: fire.id, publishedAt: BASE_TIME + HOUR, ingestedAt: BASE_TIME + HOUR })).incident!;
  assert.match(corrected.location.label, /Lyon/);
  assert.equal(corrected.history.at(-1)?.changeKind, 'location_corrected');
  const metadata = tracker.ingestReport(makeReport({ reportId: 'count', title: 'Correction: two injuries',
    authority: 'official', targetIncidentId: fire.id, publishedAt: BASE_TIME + 2 * HOUR, ingestedAt: BASE_TIME + 2 * HOUR })).incident!;
  assert.deepEqual(metadata.location, corrected.location);
});

it('keeps the location of numbered terminals and road closure durations', () => {
  assert.equal(redactPersonalAddress('Road closed for 12 hours').redacted, false);
  const location = geolocateReport(makeReport({ reportId: 'terminal', title: 'Road closed for 12 hours',
    providerGeometry: { latitude: 49.01, longitude: 2.55, label: 'Terminal 2' } }));
  assert.equal(location.precision, 'point');
});

it('retains road closure impact counts without exposing street-first addresses', () => {
  const title = 'Road closure in Lyon affects 5000 residents';
  assert.equal(redactPersonalAddress(title).sanitized, title);
  assert.equal(geolocateReport(makeReport({ reportId: 'road', title })).label, 'Lyon');
  assert.equal(redactPersonalAddress('Road Victor Hugo 42 affects 5000 residents').redacted, true);
});

it('bounds future publication times on either side of outage matching', () => {
  for (const firstFuture of [true, false]) {
    const tracker = new IncidentTracker();
    const first = makeReport({ reportId: 'one', title: 'Power outage in Lyon', occurredAt: undefined,
      publishedAt: BASE_TIME + (firstFuture ? 48 : 0) * HOUR, ingestedAt: BASE_TIME });
    const id = tracker.ingestReport(first).incident!.id;
    const follow = tracker.ingestReport({ ...first, reportId: 'two', publishedAt: BASE_TIME + (firstFuture ? 1 : 48) * HOUR,
      ingestedAt: BASE_TIME + HOUR });
    assert.equal(follow.incident!.id, id);
  }
});

it('accepts only newer official corrections explicitly rejecting the prior official point', () => {
  for (const offset of [-1, 1]) {
    const tracker = new IncidentTracker();
    const first = tracker.ingestReport(makeReport({ reportId: 'paris', title: 'Industrial fire in Paris',
      authority: 'official', providerGeometry: { latitude: 48.86, longitude: 2.35, label: 'Depot' } })).incident!;
    const update = tracker.ingestReport(makeReport({ reportId: 'lyon', title: 'Correction: Industrial fire in Lyon, not Paris',
      authority: 'official', targetIncidentId: first.id, publishedAt: BASE_TIME + offset * HOUR, ingestedAt: BASE_TIME + HOUR })).incident!;
    assert.equal(update.location.label, offset > 0 ? 'Lyon' : first.location.label);
    assert.equal(update.history.at(-1)?.changeKind, offset > 0 ? 'location_corrected' : 'updated');
  }
});

it('uses coordinate-derived codes and rejects distant points sharing a publisher-supplied city key', () => {
  const tracker = new IncidentTracker();
  const first = tracker.ingestReport(makeReport({ reportId: 'paris', title: 'Power outage in Paris' })).incident!;
  for (const [id, latitude, longitude] of [['lyon', 45.764, 4.8357], ['remote', 46.5, 3.1]] as const) {
    const report = makeReport({ reportId: id, title: 'Power outage', providerGeometry: { latitude, longitude,
      countryCode: 'FR', adminCodes: { inseeCode: '75056' } } });
    const loc = geolocateReport(report);
    assert.equal(loc.precision, 'point');
    if (id === 'lyon') assert.equal(loc.adminCodes.inseeCode, '69123');
    assert.notEqual(tracker.ingestReport(report).incident!.id, first.id);
  }
  assert.equal(tracker.getIncident(first.id)?.sources.length, 1);
});

it('requires the article domain to confirm an aggregator publisher claim', () => {
  const report = makeReport({ reportId: 'one', source: 'Regional feed', title: 'Power outage in Lyon',
    originPublisherTrusted: true, url: 'https://local.example/article', originPublisher: 'Local Daily' });
  const feedFamily = classifyReport({ ...report, originPublisher: undefined }).publisherFamily;
  const pair = [report, { ...report, reportId: 'two', originPublisher: 'Reuters' }];
  const classified = pair.map(r => classifyReport(r));
  assert.deepEqual(classified.map(c => c.publisherFamily), [feedFamily, feedFamily]);
  assert.equal(computeCorroboration(pair, classified).corroboration.independentFamilyCount, 1);
  assert.equal(computeCorroboration(pair, []).corroboration.independentFamilyCount, 1);
  const verified = { ...pair[1]!, url: 'https://www.reuters.com/world/story' };
  assert.equal(classifyReport(verified).authority, 'wire');
  for (const url of [undefined, 'invalid', 'https://reuters.com.example.org', 'file://reuters.com/a']) {
    assert.equal(classifyReport({ ...verified, url }).publisherFamily, feedFamily);
  }
  assert.equal(classifyReport({ ...verified, originPublisherTrusted: false }).publisherFamily, feedFamily);
  const mixed = [verified, { ...report, url: verified.url, title: 'Lyon residents report loss of power' }];
  assert.equal(computeCorroboration(mixed, mixed.map(r => classifyReport(r))).corroboration.independentFamilyCount, 1);
});

it('keeps Belgian coordinates near Lille in Belgium for single and multiple areas', () => {
  const providerGeometry = { latitude: 50.7364, longitude: 3.2511, countryCode: 'BE', label: 'Mouscron' };
  const report = makeReport({ reportId: 'border', title: 'Power outage', providerGeometry });
  const single = geolocateReport(report);
  assert.equal(single.precision, 'point');
  assert.equal(single.countryCode, 'BE');
  assert.equal(single.adminCodes.inseeCode, undefined);
  const multi = geolocateReport({ ...report, secondaryGeometries: [{ latitude: 48.86, longitude: 2.35, countryCode: 'FR' }] });
  assert.equal(multi.precision, 'multi_area');
  assert.deepEqual(multi.areas.map(a => a.countryCode), ['BE', 'FR']);
  assert.equal(multi.areas[0]?.adminCodes?.inseeCode, undefined);
});

it('matches an official locality denial at the edge of the gazetteer radius', () => {
  const tracker = new IncidentTracker();
  const fire = tracker.ingestReport(makeReport({ reportId: 'outer', title: 'Industrial fire in Lyon',
    providerGeometry: { latitude: 46.01, longitude: 4.8357 } })).incident!;
  const denial = tracker.ingestReport(makeReport({ reportId: 'deny', title: 'False alarm in Lyon',
    authority: 'official', publishedAt: BASE_TIME + HOUR, ingestedAt: BASE_TIME + HOUR })).incident!;
  assert.equal(denial.id, fire.id);
  assert.equal(denial.lifecycle, 'withdrawn');
});

it('distinguishes rejected namesakes and recognizes coordinated location corrections', () => {
  const tracker = new IncidentTracker();
  const fire = tracker.ingestReport(makeReport({ reportId: 'depot', title: 'Power outage in Paris',
    authority: 'official', providerGeometry: { latitude: 48.86, longitude: 2.35, label: 'Depot' } })).incident!;
  const correct = (title: string, hour: number) => tracker.ingestReport(makeReport({ reportId: 'notice' + hour,
    targetIncidentId: fire.id, title, authority: 'official', ingestedAt: BASE_TIME + hour * HOUR,
    publishedAt: BASE_TIME + hour * HOUR })).incident!;
  assert.deepEqual(correct('Correction: French power outage in Paris, France, not Paris, Texas', 1).location, fire.location);
  const moved = correct('Correction: Power outage in Marseille, not Lyon or Paris', 2);
  assert.equal(moved.location.label, 'Marseille');
  assert.equal(moved.history.at(-1)?.changeKind, 'location_corrected');
});

it('retains a split override until a current correction wins location selection', () => {
  const tracker = new IncidentTracker();
  const report = makeReport({ reportId: 'fire1', title: 'Industrial fire in Lyon', authority: 'official',
    providerGeometry: { latitude: 45.764, longitude: 4.8357 } });
  const id = tracker.ingestReport(report).incident!.id;
  tracker.ingestReport({ ...report, reportId: 'fire2', targetIncidentId: id });
  const locationOverride = geolocateReport({ ...report, title: 'Industrial fire in Paris',
    providerGeometry: { latitude: 48.86, longitude: 2.35 } });
  const [child] = tracker.splitIncident(id, [{ reportIds: ['fire1'], locationOverride }, { reportIds: ['fire2'] }], 'split', BASE_TIME).created;
  for (const offset of [-1, 1, 2]) {
    const updated = tracker.ingestReport({ ...report, reportId: 'update' + offset, targetIncidentId: child!.id,
      title: 'Correction: Industrial fire in Marseille, not Paris', publishedAt: BASE_TIME + offset * HOUR,
      ingestedAt: BASE_TIME + 3 * HOUR, providerGeometry: offset === 2 ? { latitude: 43.2965, longitude: 5.3698 } : undefined }).incident!;
    if (offset < 2) {
      assert.deepEqual(updated.location, locationOverride);
      assert.equal(updated.splitOverrides?.location, true);
      assert.equal(updated.history.at(-1)?.changeKind, 'updated');
    } else {
      assert.equal(updated.location.label, 'Marseille');
      assert.ok(!updated.splitOverrides?.location);
      assert.equal(updated.history.at(-1)?.changeKind, 'location_corrected');
    }
  }
});

it('preserves routine street/place headlines with dates, times, and durations while redacting personal addresses', () => {
  const safeHeadlines: Array<{ title: string; summary?: string; language: string }> = [
    { title: 'Street protests in Paris on 14 July', language: 'en' },
    { title: 'Évacuation place de la République à 14h', summary: 'Périmètre de sécurité à Paris.', language: 'fr' },
    { title: 'Traffic halted on ring road in Paris for 3 hours', language: 'en' },
    { title: 'Évacuation place de la République à Paris à 14:30', language: 'fr' },
    { title: 'Manifestation place de la République le 14 juillet à Paris', language: 'fr' },
  ];
  for (const [idx, item] of safeHeadlines.entries()) {
    const redacted = redactPersonalAddress(item.title);
    assert.equal(redacted.redacted, false, item.title);
    assert.equal(redacted.sanitized, item.title, item.title);

    const loc = geolocateReport(makeReport({
      reportId: `safe-headline-${idx}`,
      language: item.language,
      title: item.title,
      ...(item.summary ? { summary: item.summary } : {}),
    }));
    assert.equal(loc.redactedPersonalAddress, false, item.title);
    assert.equal(loc.precision, 'locality', item.title);
    assert.equal(loc.countryCode, 'FR', item.title);
    assert.equal(loc.label, 'Paris', item.title);
  }

  // Positive personal-address cases must still be redacted.
  for (const [address, expectedRemaining] of [
    ['12 rue de la Paix, Paris', 'Paris'],
    ['Friedrichstraße 42, Berlin', 'Berlin'],
    ['place de la République 14, Paris', 'Paris'],
    ['Evacuation on street near rue de la Paix 12, Paris', 'Paris'],
  ] as const) {
    const res = redactPersonalAddress(address);
    assert.equal(res.redacted, true, address);
    assert.ok(!/\b(?:12|42|14)\b/.test(res.sanitized), address);
    assert.ok(res.sanitized.includes(expectedRemaining), address);
  }

  for (const title of [
    'Fuite de gaz au 12 rue de la Paix, Paris',
    'Évacuation place de la République 14, Paris',
  ]) {
    const loc = geolocateReport(makeReport({ reportId: title, language: 'fr', title }));
    assert.equal(loc.redactedPersonalAddress, true, title);
    assert.equal(loc.precision, 'locality', title);
    assert.equal(loc.label, 'Paris', title);
  }
});

it('returns zero instead of one for empty-denominator classification and geolocation metrics', () => {
  const emptyClass = evaluateClassificationFixtures([]);
  assert.equal(emptyClass.total, 0);
  assert.equal(emptyClass.inclusionAccuracy, 0);
  assert.deepEqual(emptyClass.byCategory, {});
  assert.deepEqual(emptyClass.highImpactMisses, []);

  // Category with zero predicted positives (tp + fp === 0) reports 0 precision and 0 recall.
  const missedClass = evaluateClassificationFixtures([
    {
      report: makeReport({ reportId: 'miss-1', language: 'en', title: 'Paris museum opens sculpture exhibit' }),
      expectedIncluded: true,
      expectedClass: 'security_threat',
    },
  ], BASE_TIME);
  assert.equal(missedClass.byCategory['security_threat']?.precision, 0);
  assert.equal(missedClass.byCategory['security_threat']?.recall, 0);

  // Category with zero expected positives (tp + fn === 0) reports 0 precision and 0 recall.
  const fpClass = evaluateClassificationFixtures([
    {
      report: makeReport({ reportId: 'fp-1', language: 'en', title: 'Power outage disrupts 5,000 homes in Lille' }),
      expectedIncluded: false,
      expectedClass: 'unknown',
    },
  ], BASE_TIME);
  assert.equal(fpClass.byCategory['infrastructure_outage']?.precision, 0);
  assert.equal(fpClass.byCategory['infrastructure_outage']?.recall, 0);

  const emptyGeo = evaluateGeolocationFixtures([]);
  assert.equal(emptyGeo.total, 0);
  assert.equal(emptyGeo.localityAccuracy, 0);
  assert.equal(emptyGeo.missingLocationCount, 0);
  assert.equal(emptyGeo.falsePrecisePinCount, 0);

  const nonLocalityGeo = evaluateGeolocationFixtures([
    {
      report: makeReport({ reportId: 'non-loc-1', language: 'fr', title: 'Vigilance orange inondation en Hauts-de-France' }),
      expectedPrecision: 'region',
    },
  ]);
  assert.equal(nonLocalityGeo.localityAccuracy, 0);
  assert.equal(nonLocalityGeo.falsePrecisePinCount, 0);
});

it('ingests multi-report clusters and hundreds of distinct incidents quickly and deterministically', () => {
  const reports: RawIncidentReport[] = [];

  // 40 reports converging into one Paris rail-disruption cluster.
  for (let i = 0; i < 40; i++) {
    reports.push(
      makeReport({
        reportId: `cluster-${String(i).padStart(2, '0')}`,
        source: `Outlet ${i % 10}`,
        language: i % 2 === 0 ? 'fr' : 'en',
        title: i % 2 === 0
          ? `Trafic ferroviaire interrompu à Paris après incident signalé #${i}`
          : `Train traffic suspended in Paris after rail fault update #${i}`,
        publishedAt: BASE_TIME + i * 60 * 1000,
        occurredAt: BASE_TIME - 10 * 60 * 1000,
        ingestedAt: BASE_TIME + i * 60 * 1000 + 500,
      }),
    );
  }

  // 200 distinct incidents across classes, keys, and days.
  const templates = [
    (n: number) => `Power outage disrupts ${1000 + n} homes in Lyon`,
    (n: number) => `Industrial fire reported at warehouse in Marseille (${n})`,
    (n: number) => `Security alert forces evacuation in Toulouse (${n})`,
    (n: number) => `Flood warning issued in Bordeaux (${n})`,
  ];
  for (let i = 0; i < 200; i++) {
    const dayOffset = Math.floor(i / 4) * 24 * HOUR;
    reports.push(
      makeReport({
        reportId: `distinct-${String(i).padStart(3, '0')}`,
        source: `Regional Desk ${i % 8}`,
        language: 'en',
        title: templates[i % templates.length]!(i),
        externalEventKey: `evt-distinct-${i}`,
        publishedAt: BASE_TIME + dayOffset + (i % 4) * 1000,
        occurredAt: BASE_TIME + dayOffset,
        ingestedAt: BASE_TIME + dayOffset + (i % 4) * 1000 + 500,
      }),
    );
  }

  const startedAt = performance.now();
  const forward = new IncidentTracker();
  forward.ingestBatch(reports);
  const elapsedMs = performance.now() - startedAt;

  assert.equal(forward.listAllIncidents().length, 201);
  assert.ok(elapsedMs < 2000, `Expected fast batch ingestion for 240 reports, got ${elapsedMs.toFixed(1)}ms`);

  // Shuffled/reversed replay must yield identical incident IDs and report-to-incident mapping.
  const reversed = new IncidentTracker();
  reversed.ingestBatch([...reports].reverse());
  assert.equal(reversed.listAllIncidents().length, 201);
  assert.deepEqual(reversed.serialize().reportToIncident, forward.serialize().reportToIncident);

  // Restoring from snapshot must preserve externalEventKey index lookup.
  const restored = IncidentTracker.fromSnapshot(JSON.parse(JSON.stringify(forward.serialize())));
  const targetId = forward.serialize().reportToIncident['distinct-042'];
  const followUp = restored.ingestReport(
    makeReport({
      reportId: 'distinct-042-followup',
      source: 'Prefecture',
      language: 'en',
      title: 'Update on security alert in Toulouse',
      externalEventKey: 'evt-distinct-42',
      publishedAt: BASE_TIME + 10 * 24 * HOUR + HOUR,
      ingestedAt: BASE_TIME + 10 * 24 * HOUR + HOUR,
    }),
  );
  assert.equal(followUp.status, 'updated');
  assert.equal(followUp.incident?.id, targetId);
});

it('keeps curated publishers and outlets linked only by a French reprint hub independent', () => {
  const first = 'Des coups de feu à Paris';
  const second = 'Fusillade à Paris, deux blessés';
  const families = (items: string[][]) => {
    const reports = items.map(([source, title], i) => makeReport({ source, title: title!, reportId: String(i) }));
    return computeCorroboration(reports, reports.map(r => classifyReport(r))).corroboration.families;
  };
  assert.deepEqual(families([['Le Monde', first], ['Le Figaro', first]]), ['groupe-le-monde', 'le-figaro']);
  const copies = [['Ouest-France', first], ['Le Progrès', first], ['Le Progrès', second], ['Sud Ouest', second]];
  const expected = ['label:le progrès', 'label:ouest-france', 'label:sud ouest'];
  assert.deepEqual(families(copies), expected);
  assert.deepEqual(families(copies.toReversed()), expected);
});

it('counts the same publishers sharing a French article and brief as one independent source', () => {
  const summary = 'Les secours sont intervenus ce matin dans le quartier et les habitants ont pu rentrer chez eux en fin de journée.';
  const pair = ['Ouest-France', 'Le Progrès'];
  const article = pair.map((source, i) => makeReport({ source, reportId: 'long-' + i, title: 'Incendie à Paris', summary }));
  const brief = pair.toReversed().map((source, i) => makeReport({ source, reportId: 'brief-' + i, title: 'Feu à Paris' }));
  for (const rows of [article, brief, [...article, ...brief], [...brief, ...article]]) {
    const result = computeCorroboration(rows, rows.map(r => classifyReport(r)));
    assert.equal(result.corroboration.totalReportCount, rows.length);
    assert.equal(result.corroboration.independentFamilyCount, 1);
    assert.equal(result.confidence, 'single_source');
  }
});

it('clusters French same-event unknown, non-weapon security_threat, and cross-class reports without false merges', () => {
  const mkFrLoc = (label: string, inseeCode: string, latitude: number, longitude: number, admin1 = '', admin2 = '') => ({
    precision: 'locality' as const,
    label,
    countryCode: 'FR',
    coordinates: { latitude, longitude },
    adminCodes: { inseeCode, admin1, admin2 },
    provenance: 'text_gazetteer' as const,
    approximate: true,
    eligibleForPreciseMapQuery: false,
    redactedPersonalAddress: false,
  });

  const runCluster = (
    loc: ReturnType<typeof mkFrLoc>,
    items: ReadonlyArray<{ source: string; title: string; summary?: string; mins?: number; consensus?: 'unknown' | 'security_threat' | 'industrial_accident' | 'civil_unrest' | 'hazard_weather' | 'transport_disruption' }>,
  ) => {
    const reports = items.map((item, i) => makeReport({
      reportId: `fr-cluster-${loc.adminCodes.inseeCode}-${i}`,
      source: item.source,
      authority: 'local_media',
      language: 'fr',
      title: item.title,
      summary: item.summary ?? '',
      publishedAt: BASE_TIME + (item.mins ?? i * 15) * 60_000,
      ingestedAt: BASE_TIME + (item.mins ?? i * 15) * 60_000,
    }));
    const consensus = new Map(
      items.flatMap((item, i) => (item.consensus ? [[reports[i]!.reportId, item.consensus] as const] : [])),
    );
    const tracker = new IncidentTracker(() => loc, consensus);
    tracker.ingestBatch(reports);
    return tracker.listAllIncidents().filter(inc => !inc.tombstone);
  };

  // Same-outlet BFMTV follow-ups on an unknown-class fatal accident collapse to 1 single_source incident.
  const manege = runCluster(mkFrLoc('La Grande-Motte', '34344', 43.56, 4.085, 'Occitanie', 'Hérault'), [
    { source: 'BFMTV Police-Justice', title: 'Hérault : une fillette tuée dans un accident de manège', consensus: 'unknown' },
    { source: 'BFMTV Police-Justice', title: "Fillette tuée sur un manège à La Grande-Motte: ce que l'on sait", consensus: 'unknown' },
    { source: 'BFMTV Police-Justice', title: 'Enfant décédé dans un manège à La Grande-Motte: le propriétaire du manège a été placé en garde à vue', consensus: 'unknown' },
  ]);
  assert.equal(manege.length, 1);
  assert.equal(manege[0]!.sources.length, 3);
  assert.equal(manege[0]!.confidence, 'single_source');

  // Multi-outlet TGV breakdown merges unknown + transport_disruption reports into 1 corroborated incident.
  const tgv = runCluster(mkFrLoc('Paris', '75056', 48.8566, 2.3522, 'Île-de-France', 'Paris'), [
    { source: 'Nice-Matin', title: 'Les passagers d’un TGV Paris - Toulon bloqués toute la nuit dans le train, le trafic perturbé toute la journée' },
    { source: 'La Dépêche du Midi', title: 'Le TGV part à 18 h de Paris, ses passagers arrivent à 6 h le lendemain à Toulon', consensus: 'unknown' },
    { source: 'ICI (France Bleu)', title: 'Une galère interminable : des voyageurs bloqués toute la nuit dans un TGV Paris-Toulon', consensus: 'unknown' },
  ]);
  assert.equal(tgv.length, 1);
  assert.equal(tgv[0]!.sources.length, 3);
  assert.equal(tgv[0]!.confidence, 'corroborated');

  // Non-weapon security_threat evacuation merges with a report mentioning a bomb alert at the same cathedral.
  const strasbourg = runCluster(mkFrLoc('Strasbourg', '67482', 48.5734, 7.7521, 'Grand Est', 'Bas-Rhin'), [
    { source: "Dernières Nouvelles d'Alsace", title: 'Strasbourg. Mouvement de foule autour de la cathédrale : un individu ayant crié « Allah akbar » interpellé, le périmètre évacué' },
    { source: 'Le Progrès', title: 'Bas-Rhin. Une alerte à la bombe autour de la cathédrale de Strasbourg, un homme interpellé après avoir crié « Allah akbar »' },
    { source: 'BFMTV Police-Justice', title: 'Strasbourg: un homme non-armé interpellé après avoir crié "Allah Akbar" dans la cathédrale, l’édifice évacué' },
  ]);
  assert.equal(strasbourg.length, 1);
  assert.equal(strasbourg[0]!.sources.length, 3);
  assert.equal(strasbourg[0]!.confidence, 'corroborated');

  // Bonfire explosion + fire reports merge across unknown and industrial_accident.
  const montataire = runCluster(mkFrLoc('Montataire', '60414', 49.255, 2.438, 'Hauts-de-France', 'Oise'), [
    { source: 'Ouest-France', title: "L'explosion d'un feu de joie du Nouvel An fait 23 blessés dans l'Oise, une enquête ouverte" },
    { source: 'BFMTV Police-Justice', title: 'Oise : un feu de joie du Nouvel An fait 23 blessés à Montataire', consensus: 'industrial_accident' },
    { source: 'ICI (France Bleu)', title: 'Feu de joie du Nouvel An à Montataire : plusieurs personnes brûlées', consensus: 'industrial_accident' },
  ]);
  assert.equal(montataire.length, 1);
  assert.equal(montataire[0]!.sources.length, 3);

  // Cross-class FR pairs merge when reporting the same specific event:
  // civil_unrest <-> industrial_accident (named school arson) and hazard_weather <-> transport_disruption (fallen tree).
  const wittenheim = runCluster(mkFrLoc('Wittenheim', '68376', 47.808, 7.337, 'Grand Est', 'Haut-Rhin'), [
    { source: "Dernières Nouvelles d'Alsace", title: 'Wittenheim. L’école Louis-Pasteur partiellement incendiée et des affrontements avec les forces de l’ordre pendant la nuit du Nouvel An' },
    { source: 'ICI (France Bleu)', title: 'Une école maternelle visée par une intrusion et un incendie en Alsace pendant la nuit du Nouvel An', summary: 'Le sinistre a touché le groupe scolaire Louis-Pasteur à Wittenheim.', consensus: 'industrial_accident' },
  ]);
  assert.equal(wittenheim.length, 1);
  assert.equal(wittenheim[0]!.sources.length, 2);

  const toulouseTree = runCluster(mkFrLoc('Toulouse', '31555', 43.6047, 1.4442, 'Occitanie', 'Haute-Garonne'), [
    { source: 'La Dépêche du Midi', title: 'Tempête Eric : petit miracle à Toulouse après la chute d’un arbre sur deux voitures, j’ai failli me faire écraser', consensus: 'hazard_weather' },
    { source: 'ICI (France Bleu)', title: 'Tempête Eric : un arbre chute sur une avenue de Toulouse et écrase deux voitures, par miracle aucun blessé', consensus: 'transport_disruption' },
  ]);
  assert.equal(toulouseTree.length, 1);
  assert.equal(toulouseTree[0]!.sources.length, 2);

  // French multi_area cross-class pair merges on shared distinctive route details and stays separate otherwise.
  const multiAreaFr = {
    precision: 'multi_area' as const,
    label: 'Normandie et Bretagne',
    countryCodes: ['FR'],
    areas: [
      { name: 'Normandie', countryCode: 'FR' },
      { name: 'Bretagne', countryCode: 'FR' },
    ],
    provenance: 'text_gazetteer' as const,
    approximate: true,
    eligibleForPreciseMapQuery: false,
    redactedPersonalAddress: false,
  };
  const multiAreaTracker = new IncidentTracker(
    () => multiAreaFr,
    new Map([
      ['ma-1', 'hazard_weather' as const],
      ['ma-2', 'transport_disruption' as const],
      ['ma-3', 'transport_disruption' as const],
    ]),
  );
  multiAreaTracker.ingestBatch([
    makeReport({
      reportId: 'ma-1',
      source: 'Ouest-France',
      authority: 'local_media',
      language: 'fr',
      title: 'Tempête Éric : un caténaire arraché paralyse la liaison TGV Cherbourg-Caen',
      publishedAt: BASE_TIME,
      ingestedAt: BASE_TIME,
    }),
    makeReport({
      reportId: 'ma-2',
      source: 'ICI (France Bleu)',
      authority: 'local_media',
      language: 'fr',
      title: 'Trafic ferroviaire coupé sur la ligne TGV Cherbourg-Caen après un caténaire arraché',
      publishedAt: BASE_TIME + 15 * 60_000,
      ingestedAt: BASE_TIME + 15 * 60_000,
    }),
    makeReport({
      reportId: 'ma-3',
      source: 'Le Progrès',
      authority: 'local_media',
      language: 'fr',
      title: 'Perturbations sur le réseau de bus à Rennes et Rouen',
      publishedAt: BASE_TIME + 20 * 60_000,
      ingestedAt: BASE_TIME + 20 * 60_000,
    }),
  ]);
  const multiAreaIncidents = multiAreaTracker.listAllIncidents().filter(inc => !inc.tombstone);
  assert.equal(multiAreaIncidents.length, 2);
  assert.equal(multiAreaIncidents.find(inc => inc.sources.some(s => s.reportId === 'ma-1'))?.sources.length, 2);

  // Conflicting arrondissements stay separate for both shootings and fires.
  const parisLoc = mkFrLoc('Paris', '75056', 48.8566, 2.3522, 'Île-de-France', 'Paris');
  assert.equal(runCluster(parisLoc, [
    { source: 'BFMTV Police-Justice', title: 'Un homme tué par balles dans le 10e arrondissement de Paris' },
    { source: 'Ouest-France', title: 'Un homme tué par balles dans le 18e arrondissement de Paris' },
  ]).length, 2);
  assert.equal(runCluster(parisLoc, [
    { source: 'BFMTV Police-Justice', title: 'Incendie dans un immeuble du 10e arrondissement de Paris : cinq habitants évacués' },
    { source: 'Ouest-France', title: 'Incendie dans un immeuble du XVIIIe arrondissement de Paris : cinq habitants évacués' },
  ]).length, 2);

  // Ordinal separate-event markers compare normalized ordinal values: 1st vs 2nd and 2nd vs 3rd stay separate,
  // while equivalent 2nd-event wordings ("deuxième" / "second") merge.
  assert.equal(runCluster(parisLoc, [
    { source: 'BFMTV Police-Justice', title: 'Fusillade à Paris : un homme gravement blessé' },
    { source: 'Ouest-France', title: 'Deuxième fusillade à Paris : un homme blessé par balles' },
  ]).length, 2);
  assert.equal(runCluster(parisLoc, [
    { source: 'BFMTV Police-Justice', title: 'Deuxième accident de manège à Paris : une fillette blessée', consensus: 'unknown' },
    { source: 'Ouest-France', title: 'Troisième accident de manège à Paris : un enfant blessé', consensus: 'unknown' },
  ]).length, 2);
  assert.equal(runCluster(parisLoc, [
    { source: 'BFMTV Police-Justice', title: 'Deuxième accident de manège à Paris : une fillette blessée', consensus: 'unknown' },
    { source: 'Ouest-France', title: 'Second accident de manège à Paris : un enfant blessé', consensus: 'unknown' },
  ]).length, 1);

  // Event-type words, transport modes, generic venue/school descriptors, and conflicting
  // complete venue names cannot merge separate sites, while matching complete venue names merge.
  assert.equal(runCluster(parisLoc, [
    { source: 'BFMTV Police-Justice', title: 'Un TGV en panne à Paris : les voyageurs bloqués', consensus: 'unknown' },
    { source: 'Ouest-France', title: 'Collision entre un TGV et une voiture à Paris : plusieurs blessés', consensus: 'unknown' },
  ]).length, 2);
  assert.equal(runCluster(parisLoc, [
    { source: 'BFMTV Police-Justice', title: 'Évacuation d’une école à Paris', consensus: 'unknown' },
    { source: 'Ouest-France', title: 'Évacuation d’un centre commercial à Paris', consensus: 'unknown' },
  ]).length, 2);
  assert.equal(runCluster(parisLoc, [
    { source: 'BFMTV Police-Justice', title: 'Évacuation de l’école maternelle Victor-Hugo à Paris : les enfants mis à l’abri', consensus: 'unknown' },
    { source: 'Ouest-France', title: 'Fuite de gaz dans l’école maternelle Jean-Jaurès à Paris : plusieurs enfants évacués', consensus: 'unknown' },
  ]).length, 2);
  assert.equal(runCluster(parisLoc, [
    { source: 'BFMTV Police-Justice', title: 'Évacuation de l’école Victor-Hugo à Paris', consensus: 'unknown' },
    { source: 'Ouest-France', title: 'Fuite de gaz dans l’école Victor-Schoelcher à Paris : plusieurs enfants évacués', consensus: 'unknown' },
  ]).length, 2);
  assert.equal(runCluster(parisLoc, [
    { source: 'BFMTV Police-Justice', title: 'Évacuation de l’école Victor-Hugo de Paris : les enfants mis à l’abri', consensus: 'unknown' },
    { source: 'Ouest-France', title: 'Fuite de gaz dans l’école maternelle Victor-Hugo à Paris : plusieurs enfants évacués', consensus: 'unknown' },
  ]).length, 1);
  assert.equal(runCluster(parisLoc, [
    { source: 'BFMTV Police-Justice', title: 'Évacuation de la gare Montparnasse à Paris', consensus: 'unknown' },
    { source: 'Ouest-France', title: 'Évacuation de la gare SNCF Montparnasse à Paris', consensus: 'unknown' },
  ]).length, 1);
  assert.equal(runCluster(parisLoc, [
    { source: 'BFMTV Police-Justice', title: 'Intoxication à l’école Victor-Hugo à Paris : les élèves évacués', consensus: 'unknown' },
    { source: 'Ouest-France', title: 'Intoxication à Paris : les élèves évacués vers l’hôpital Necker', summary: 'Les élèves de l’école Victor-Hugo ont été pris en charge.', consensus: 'unknown' },
  ]).length, 1);
  assert.equal(runCluster(parisLoc, [
    { source: 'BFMTV Police-Justice', title: 'Évacuation de l’école Victor-Hugo à Paris', consensus: 'unknown' },
    { source: 'Ouest-France', title: 'Évacuation du centre commercial Victor-Hugo à Paris', consensus: 'unknown' },
  ]).length, 2);
  assert.equal(runCluster(parisLoc, [
    { source: 'BFMTV Police-Justice', title: 'Évacuation de l’école Victor-Hugo à Paris', consensus: 'unknown' },
    { source: 'Ouest-France', title: 'Évacuation du centre commercial Victor-Schoelcher à Paris', consensus: 'unknown' },
  ]).length, 2);
  assert.equal(runCluster(parisLoc, [
    { source: 'BFMTV Police-Justice', title: 'Évacuation de l’école Victor-Hugo près de la gare Montparnasse à Paris', consensus: 'unknown' },
    { source: 'Ouest-France', title: 'Évacuation de l’école Victor-Schoelcher près de la gare Montparnasse à Paris', consensus: 'unknown' },
  ]).length, 2);
  assert.equal(runCluster(parisLoc, [
    { source: 'BFMTV Police-Justice', title: 'Fuite de gaz à l’école Victor-Hugo à Paris : les élèves évacués', consensus: 'unknown' },
    { source: 'Ouest-France', title: 'Explosion à l’école Victor-Hugo à Paris : les élèves évacués', consensus: 'unknown' },
  ]).length, 1);

  // Point-located official incident cannot be merged cross-class by a locality-level report without event checks.
  const pointTracker = new IncidentTracker(r => r.reportId === 'pt-1'
    ? {
        precision: 'point' as const,
        label: 'École Victor-Hugo, Paris',
        countryCode: 'FR',
        coordinates: { latitude: 48.8566, longitude: 2.3522 },
        adminCodes: { inseeCode: '75056', admin1: 'Île-de-France', admin2: 'Paris' },
        provenance: 'structured_feed' as const,
        approximate: false,
        eligibleForPreciseMapQuery: true,
        redactedPersonalAddress: false,
      }
    : parisLoc);
  pointTracker.ingestBatch([
    makeReport({
      reportId: 'pt-1',
      source: 'Préfecture de Police',
      authority: 'official',
      language: 'fr',
      title: 'Incendie à l’école Victor-Hugo à Paris',
      publishedAt: BASE_TIME,
      ingestedAt: BASE_TIME,
    }),
    makeReport({
      reportId: 'pt-2',
      source: 'Ouest-France',
      authority: 'local_media',
      language: 'fr',
      title: 'Affrontements à l’école Victor-Schoelcher à Paris',
      publishedAt: BASE_TIME + 60_000,
      ingestedAt: BASE_TIME + 60_000,
    }),
  ]);
  assert.equal(pointTracker.listAllIncidents().filter(inc => !inc.tombstone).length, 2);

  // Incompatible primary causes (fire vs storm, road strike vs fire) never merge even when sharing ordinary words or fatality.
  const lyonLoc = mkFrLoc('Lyon', '69123', 45.764, 4.8357, 'Auvergne-Rhône-Alpes', 'Rhône');
  assert.equal(runCluster(lyonLoc, [
    { source: 'Le Progrès', title: 'Lyon : un important incendie mobilise les pompiers dans un entrepôt', consensus: 'unknown' },
    { source: 'Ouest-France', title: 'Lyon : un important orage mobilise les secours, des caves sous les eaux', consensus: 'unknown' },
  ]).length, 2);
  assert.equal(runCluster(lyonLoc, [
    { source: 'Le Progrès', title: 'Lyon : il meurt après avoir été percuté devant son domicile', consensus: 'unknown' },
    { source: 'Ouest-France', title: 'Lyon : un incendie devant son domicile, une femme meurt', consensus: 'unknown' },
  ]).length, 2);

  // Distinct causes (crash vs shooting, gas leak vs bomb alert even at the same named school via a neutral bridge) never merge.
  const marseilleLoc = mkFrLoc('Marseille', '13055', 43.2965, 5.3698, "Provence-Alpes-Côte d'Azur", 'Bouches-du-Rhône');
  assert.equal(runCluster(marseilleLoc, [
    { source: 'BFMTV Police-Justice', title: 'Marseille : un adolescent de 15 ans tué par balles' },
    { source: 'Ouest-France', title: 'Marseille : un adolescent de 15 ans meurt dans un accident de scooter', consensus: 'unknown' },
  ]).length, 2);
  assert.equal(runCluster(parisLoc, [
    { source: 'Le Parisien', title: 'Évacuation de l’école Victor-Hugo à Paris : les élèves mis à l’abri', consensus: 'unknown' },
    { source: 'Ouest-France', title: 'Évacuation de l’école Victor-Hugo à Paris suite à une alerte à la bombe' },
    { source: 'BFMTV Police-Justice', title: 'Évacuation de l’école Victor-Hugo à Paris après une fuite de gaz', consensus: 'unknown' },
  ]).length, 2);

  // Unrelated cross-class storm impacts (closed parks vs cancelled trains) stay separate.
  const leMansLoc = mkFrLoc('Le Mans', '72181', 48.0061, 0.1996, 'Pays de la Loire', 'Sarthe');
  assert.equal(runCluster(leMansLoc, [
    { source: 'Ouest-France', title: 'Tempête Éric : la Sarthe en vigilance orange vent, tous les parcs et jardins fermés au Mans', consensus: 'hazard_weather' },
    { source: 'ICI (France Bleu)', title: 'Tempête Éric : plus aucun train ne circule au Mans ce vendredi, tous les TER et TGV supprimés', consensus: 'transport_disruption' },
  ]).length, 2);

  // Unrelated same-city traffic_accident or fire reports stay separate; shared event details merge across compatible classes.
  assert.equal(runCluster(parisLoc, [
    { source: 'Ouest-France', title: 'Accident de la route à Paris : un piéton renversé par un camion avenue Gambetta' },
    { source: 'BFMTV Police-Justice', title: 'Accident de la circulation à Paris : deux voitures entrent en collision porte Maillot' },
  ]).length, 2);
  assert.equal(runCluster(lyonLoc, [
    { source: 'Le Progrès', title: 'Lyon : un incendie ravage un appartement rue Garibaldi' },
    { source: 'ICI (France Bleu)', title: 'Lyon : une voiture dévorée par les flammes place Bellecour' },
  ]).length, 2);
  const rd83Crash = runCluster(mkFrLoc('Ostheim', '68252', 48.159, 7.372, 'Grand Est', 'Haut-Rhin'), [
    { source: "Dernières Nouvelles d'Alsace", title: 'Ostheim. Accident sur la RD83 entre Strasbourg et Colmar, des perturbations sur la route' },
    { source: 'ICI (France Bleu)', title: 'Ostheim : jusqu’à 10 km de bouchons sur la RD83 après un accident impliquant quatre véhicules' },
  ]);
  assert.equal(rd83Crash.length, 1);
  assert.equal(rd83Crash[0]!.sources.length, 2);
  assert.equal(rd83Crash[0]!.confidence, 'corroborated');

  const schoolFire = runCluster(mkFrLoc('Wittenheim', '68376', 47.808, 7.337, 'Grand Est', 'Haut-Rhin'), [
    { source: "Dernières Nouvelles d'Alsace", title: 'Wittenheim. L’école Louis-Pasteur partiellement incendiée et des affrontements avec les forces de l’ordre pendant la nuit du Nouvel An' },
    { source: 'Nice-Matin', title: 'Une école maternelle visée par une intrusion et un incendie à Wittenheim', summary: 'Le sinistre a touché le groupe scolaire Louis-Pasteur.' },
  ]);
  assert.equal(schoolFire.length, 1);
  assert.equal(schoolFire[0]!.sources.length, 2);

  // Conflicting street/square locations never merge across fire/security_threat even with shared descriptors,
  // while reports naming the same street/address (including generic-word streets like "rue de la Gare") still merge.
  assert.equal(runCluster(lyonLoc, [
    { source: 'Le Progrès', title: 'Lyon : une voiture électrique prend feu rue Garibaldi' },
    { source: 'ICI (France Bleu)', title: 'Lyon : périmètre de sécurité après une voiture électrique en flammes place Bellecour' },
  ]).length, 2);
  const sameSquare = runCluster(lyonLoc, [
    { source: 'Le Progrès', title: 'Lyon : une voiture électrique prend feu place Bellecour' },
    { source: 'ICI (France Bleu)', title: 'Lyon : périmètre de sécurité après une voiture électrique en flammes place Bellecour' },
  ]);
  assert.equal(sameSquare.length, 1);
  assert.equal(sameSquare[0]!.sources.length, 2);
  const sameGenericStreet = runCluster(lyonLoc, [
    { source: 'Le Progrès', title: 'Lyon : un incendie ravage une maison au 12 rue de la Gare' },
    { source: 'ICI (France Bleu)', title: 'Lyon : une maison au 12 rue de la Gare ravagée par les flammes' },
  ]);
  assert.equal(sameGenericStreet.length, 1);
  assert.equal(sameGenericStreet[0]!.sources.length, 2);

  // Canonical class change (fire -> industrial_accident) still keeps the incident reachable for later compatible traffic_accident reports.
  const shiftedCanonical = runCluster(lyonLoc, [
    { source: 'Le Progrès', title: 'Lyon : un poids lourd prend feu sur l’A7' },
    { source: 'ICI (France Bleu)', title: 'Lyon : incendie et fuite chimique sur un poids lourd sur l’A7', consensus: 'industrial_accident' },
    { source: 'Ouest-France', title: 'Lyon : intervention hazmat après le feu de poids lourd sur l’A7', consensus: 'industrial_accident' },
    { source: 'BFMTV Police-Justice', title: 'Lyon : accident d’un poids lourd sur l’A7, le véhicule prend feu' },
  ]);
  assert.equal(shiftedCanonical.length, 1);
  assert.equal(shiftedCanonical[0]!.incidentClass, 'industrial_accident');
  assert.equal(shiftedCanonical[0]!.sources.length, 4);
});
