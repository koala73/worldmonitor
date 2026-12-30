import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  CYBER_INCIDENTS_ACTIVATION_KEY,
  CYBER_INCIDENTS_KEY,
  CYBER_INCIDENTS_MAX_INCIDENTS,
  CYBER_INCIDENTS_TTL_SECONDS,
  CYBER_INCIDENT_KINDS,
  CYBER_INCIDENT_MAX_SOURCES,
  CYBER_INCIDENTS_WINDOW_DAYS,
  DIGEST_KEYS,
  EXTRACT_CACHE_PREFIX,
  EXTRACTION_MODELS,
  EXTRACTION_PROVIDERS,
  ITEMS_PER_CALL,
  REVOKED_URLS_KEY,
  buildCyberIncidentsFetch,
  buildCyberIncidentsSeedOptions,
  groundMentions,
  isVictimGrounded,
  mergeIncidents,
  parseExtractionReply,
  placeIncident,
  prepareCyberIncidents,
  resolveExtractions,
  selectCandidates,
  victimSlug,
} from '../scripts/seed-cyber-incidents.mjs';
import { countryCentroid } from '../scripts/lib/country-centroid.mjs';
import { inPolygon, mainPolygonFor } from '../scripts/build-country-centroids.mjs';
import * as shared from '../shared/cyber-incidents.ts';
import { cyberIncidentsFixture as fixture, fakeRedis, recordedCyberIncidentsSnapshot, recordedLlm } from './helpers/cyber-incidents-fixture.mjs';

const DAY = 24 * 60 * 60_000;
const NOW = Date.parse('2026-12-11T07:36:00Z');

function digestOf(items) {
  return { categories: { security: { items } } };
}

let serial = 0;
function item(title, overrides = {}) {
  serial++;
  return {
    source: 'Example Wire',
    title,
    link: `https://news.example.org/${serial}`,
    publishedAt: NOW - serial * 60_000,
    snippet: '',
    threat: { category: 'cyber' },
    ...overrides,
  };
}

function mention(country, victim, kind, at, link = `https://news.example.org/m/${++serial}`) {
  return { country, victim, slug: victim ? victimSlug(victim) : null, kind, source: { title: `Report ${link}`, link, publisher: 'Example Wire', publishedAt: at } };
}

const byId = (incidents, id) => incidents.find(incident => incident.id === id);

describe('shared cyber incidents contract', () => {
  const source = { title: 'Headline', link: 'https://news.example.org/a', publisher: 'Example Wire', publishedAt: NOW };
  const incident = { id: 'AU:woolworths', victim: 'Woolworths', country: 'AU', kind: 'breach', lat: -25, lon: 134, firstReportedAt: NOW, lastReportedAt: NOW, sources: [source] };
  const snapshot = incidents => ({ incidents, windowDays: 7, generatedAt: NOW });

  it('lists the same kinds and limits as the seeder', () => {
    assert.deepEqual([...shared.CYBER_INCIDENT_KINDS], CYBER_INCIDENT_KINDS);
    assert.equal(shared.CYBER_INCIDENTS_WINDOW_DAYS, CYBER_INCIDENTS_WINDOW_DAYS);
    assert.equal(shared.CYBER_INCIDENT_MAX_SOURCES, CYBER_INCIDENT_MAX_SOURCES);
    assert.equal(shared.CYBER_INCIDENTS_MAX_INCIDENTS, CYBER_INCIDENTS_MAX_INCIDENTS);
  });

  it('accepts an empty week and a well-formed incident', () => {
    assert.equal(shared.isCyberIncidentsSnapshot(snapshot([])), true);
    assert.equal(shared.isCyberIncidentsSnapshot(snapshot([incident])), true);
    assert.equal(shared.isCyberIncidentsSnapshot(snapshot([{ ...incident, id: 'AU:_country', victim: null }])), true);
  });

  it('rejects entries the popup cannot render safely', () => {
    const bad = [
      { ...incident, sources: [{ ...source, link: 'javascript:alert(1)' }] },
      { ...incident, sources: [] },
      { ...incident, sources: Array.from({ length: 6 }, () => source) },
      { ...incident, kind: 'espionage' },
      { ...incident, country: 'Australia' },
      { ...incident, id: 'US:woolworths' },
      { ...incident, victim: null },
      { ...incident, victim: '' },
      { ...incident, lat: 91 },
      { ...incident, lon: Number.NaN },
      { ...incident, firstReportedAt: NOW + 1 },
    ];
    for (const entry of bad) assert.equal(shared.isCyberIncidentsSnapshot(snapshot([entry])), false, JSON.stringify(entry));
    assert.equal(shared.isCyberIncidentsSnapshot({ ...snapshot([]), windowDays: 30 }), false);
    assert.equal(shared.isCyberIncidentsSnapshot(null), false);
  });
});

describe('selectCandidates', () => {
  it('keeps cyber items inside the window, one per link and per headline', () => {
    const kept = item('Hospital hit by ransomware');
    const digests = [
      digestOf([
        kept,
        item('Election result', { threat: { category: 'political' } }),
        item('Old breach', { publishedAt: NOW - 8 * DAY }),
        { ...kept, source: 'Second Feed' },
        item('HOSPITAL HIT BY RANSOMWARE'),
        item('No link', { link: 'not a url' }),
        item('Script link', { link: 'javascript:alert(1)' }),
        item('No date', { publishedAt: 'soon' }),
      ]),
      { categories: { broken: { items: 'nope' }, empty: null } },
    ];
    const candidates = selectCandidates(digests, NOW);
    assert.deepEqual(candidates.map(candidate => candidate.title), ['Hospital hit by ransomware']);
  });

  it('prefers the named publisher over the feed and never dates an item in the future', () => {
    const [candidate] = selectCandidates([digestOf([
      item('Bank breach - Latin Times', { source: 'AWS Status', publisherName: 'Latin Times', publishedAt: NOW + 3 * DAY }),
    ])], NOW);
    assert.equal(candidate.publisher, 'Latin Times');
    assert.equal(candidate.publishedAt, NOW);
  });

  it('hashes the text the model reads, so an edited snippet is asked again', () => {
    const base = item('Retailer confirms attack', { snippet: 'First version.' });
    const [a] = selectCandidates([digestOf([base])], NOW);
    const [b] = selectCandidates([digestOf([{ ...base, snippet: 'Second version names a victim.' }])], NOW);
    assert.notEqual(a.hash, b.hash);
  });
});

describe('parseExtractionReply', () => {
  it('reads one verdict per item and tolerates text around the JSON', () => {
    const verdicts = parseExtractionReply('Here: {"results":[{"i":0,"incidents":[{"victim":"Acme","country":"US","kind":"breach"}]},{"i":1,"incidents":[]}]}', 2);
    assert.deepEqual(verdicts.get(0), [{ victim: 'Acme', country: 'US', kind: 'breach' }]);
    assert.deepEqual(verdicts.get(1), []);
  });

  it('gives no verdict for an item it cannot trust, so the item is asked again', () => {
    const verdicts = parseExtractionReply(JSON.stringify({ results: [
      { i: 5, incidents: [] },
      { i: -1, incidents: [] },
      { i: 0, incidents: [] },
      { i: 0, incidents: [{ victim: 'Acme', country: 'US', kind: 'breach' }] },
      { i: 1 },
      { i: 2, incidents: 'none' },
    ] }), 3);
    assert.equal(verdicts.size, 0);
    assert.equal(parseExtractionReply('not json', 3).size, 0);
    assert.equal(parseExtractionReply(null, 3).size, 0);
  });

  it('gives no verdict for a list with no readable incident, but keeps an explicit empty list', () => {
    const verdicts = parseExtractionReply(JSON.stringify({ results: [
      { i: 0, incidents: [null] },
      { i: 1, incidents: [{ victim: 'Acme' }] },
      { i: 2, incidents: [] },
    ] }), 3);
    assert.deepEqual([...verdicts.keys()], [2]);
    assert.deepEqual(verdicts.get(2), []);
  });
});

describe('groundMentions', () => {
  const candidate = (title, snippet = '') => ({ title, snippet, link: 'https://news.example.org/x', publisher: 'Example Wire', publishedAt: NOW });

  it('drops a country that is not an ISO2 code with a centroid', () => {
    const mentions = groundMentions(candidate('Acme breached'), [
      { victim: 'Acme', country: 'USA', kind: 'breach' },
      { victim: 'Acme', country: 'ZZ', kind: 'breach' },
      { victim: 'Acme', country: '', kind: 'breach' },
      { victim: 'Acme', country: null, kind: 'breach' },
    ]);
    assert.deepEqual(mentions, []);
  });

  it('turns a kind outside the list into other', () => {
    const [mentionOut] = groundMentions(candidate('Acme breached'), [{ victim: 'Acme', country: 'us', kind: 'Espionage' }]);
    assert.equal(mentionOut.kind, 'other');
    assert.equal(mentionOut.country, 'US');
  });

  it('keeps a victim the text names and demotes one it does not', () => {
    const mentions = groundMentions(candidate('Australian retailer Woolworths: cyber-attack was far greater than reported'), [
      { victim: 'Woolworths', country: 'AU', kind: 'breach' },
      { victim: 'Coles', country: 'AU', kind: 'ransomware' },
    ]);
    assert.deepEqual(mentions.map(entry => [entry.victim, entry.slug, entry.kind]), [
      ['Woolworths', 'woolworths', 'breach'],
      [null, null, 'ransomware'],
    ]);
  });

  it('keeps a country-level report only when its own item names that country', () => {
    const mentions = groundMentions(candidate('Hospital systems down after cyber-attack', 'Officials in France said patient records were not affected.'), [
      { victim: null, country: 'FR', kind: 'intrusion' },
      { victim: null, country: 'DE', kind: 'ransomware' },
      { victim: 'Coles', country: 'AU', kind: 'breach' },
    ]);
    assert.deepEqual(mentions.map(entry => [entry.country, entry.victim, entry.kind]), [['FR', null, 'intrusion']]);
    const demonym = groundMentions(candidate('Australian firms hit by wave of cyber-attacks'), [{ victim: null, country: 'AU', kind: 'other' }]);
    assert.deepEqual(demonym.map(entry => entry.country), ['AU']);
  });

  it('carries the headline, link and publisher, never model text', () => {
    const [mentionOut] = groundMentions(candidate('Acme breached'), [{ victim: 'Acme', country: 'US', kind: 'breach', summary: 'model prose' }]);
    assert.deepEqual(mentionOut.source, { title: 'Acme breached', link: 'https://news.example.org/x', publisher: 'Example Wire', publishedAt: NOW });
    assert.equal(JSON.stringify(mentionOut).includes('model prose'), false);
  });
});

describe('victimSlug', () => {
  it('keeps non-Latin names distinct', () => {
    assert.equal(victimSlug('トヨタ'), 'トヨタ');
    assert.notEqual(victimSlug('ダイハツ'), victimSlug('タイハツ'));
    assert.equal(victimSlug('Ørsted'), 'ørsted');
  });
});

describe('isVictimGrounded', () => {
  const cases = [
    ['FBI', 'At Least 100,000 Were Compromised in Recent Hack of F.B.I., Lawmaker Says', true],
    ['F.B.I.', 'ShinyHunters FBI breach exposed sensitive data', true],
    ['Federal Bureau of Investigation', 'ShinyHunters FBI breach exposed sensitive data', true],
    ['FBI', 'Hackers breached the Federal Bureau of Investigation last week', true],
    ['Attorney-General\'s Department', 'Australian attorney general’s department hit by cyber-attack', true],
    ['Changi Airport Group', 'Changi Airport hack exposes passport data', true],
    ['Nestle', 'Nestlé confirms data breach', true],
    ['Coles', 'Woolworths cyber-attack was far greater than reported', false],
    ['FBI', 'Federal banks investigated after hack', false],
    ['CAP', 'Consumer apps pwned in hack', false],
    ['NAB', 'Not another bank is down after hack', false],
    ['トヨタ', 'トヨタ confirms ransomware attack on suppliers', true],
    ['ダイハツ', 'ダイハツ systems down after cyber-attack', true],
    ['रिलायंस', 'रिलायंस reports data breach', true],
    ['トヨタ', 'ダイハツ systems down after cyber-attack', false],
    ['HAM', 'Hackers hit a major bank last week and customers lost access', false],
    ['National Australia Bank', 'Woolworths remains offline', false],
    ['Commonwealth Bank', 'Bank regulators warn the Commonwealth after a retailer was hacked', false],
    ['Acme Health', 'Health records stolen in hack; Acme denies any link', false],
    ['Acme Health', 'Acme denies Health breach', false],
    ['Acme Health', 'Acme Inc Health confirms breach', true],
    ['Bank of Queensland', 'Bank of Queensland confirms customer data breach', true],
    ['Medibank Private', 'Medibank Private hit by ransomware', true],
    ['The', 'The attack on the bank', false],
    ['', 'anything', false],
  ];
  for (const [victim, text, expected] of cases) {
    it(`${JSON.stringify(victim)} in ${JSON.stringify(text.slice(0, 40))} -> ${expected}`, () => {
      assert.equal(isVictimGrounded(victim, text), expected);
    });
  }
});

describe('mergeIncidents', () => {
  it('lets an expired incident go before a fresh report on the same victim', () => {
    const [expired] = mergeIncidents([], [mention('US', 'Acme', 'ransomware', NOW - 8 * DAY)], NOW - 2 * DAY);
    assert.equal(expired.kind, 'ransomware');
    const incidents = mergeIncidents([expired], [mention('US', 'Acme', 'intrusion', NOW - 1_000, 'https://news.example.org/acme-fresh')], NOW);
    assert.deepEqual(incidents.map(incident => [incident.kind, incident.firstReportedAt, incident.sources.map(source => source.link)]), [
      ['intrusion', NOW - 1_000, ['https://news.example.org/acme-fresh']],
    ]);
  });

  it('rebuilds the victim from the reports left when a revocation removes the ones that named it', () => {
    const [merged] = mergeIncidents([], [
      mention('US', 'Federal Bureau of Investigation', 'breach', NOW - 3_000, 'https://news.example.org/fbi-long'),
      mention('US', 'FBI', 'breach', NOW - 2_000, 'https://news.example.org/fbi-short'),
      mention('US', 'Foo Bar Institute', 'intrusion', NOW - 1_000, 'https://news.example.org/foo-bar'),
    ], NOW);
    assert.equal(merged.victim, 'Federal Bureau of Investigation');
    assert.deepEqual(merged.sources.map(source => source.victim).sort(), ['FBI', 'Federal Bureau of Investigation', 'Foo Bar Institute']);
    const revoked = new Set(['https://news.example.org/fbi-long', 'https://news.example.org/fbi-short']);
    const incidents = mergeIncidents([merged], [], NOW, revoked);
    assert.deepEqual(incidents.map(incident => [incident.id, incident.victim, incident.kind, incident.aliases ?? []]), [
      ['US:foo-bar-institute', 'Foo Bar Institute', 'intrusion', []],
    ]);
    const unchanged = mergeIncidents([merged], [], NOW, new Set(['https://news.example.org/foo-bar']));
    assert.deepEqual(unchanged.map(incident => [incident.id, incident.victim]), [['US:federal-bureau-investigation', 'Federal Bureau of Investigation']]);
  });

  it('drops a named incident when a revocation leaves a report that names no victim', () => {
    const [merged] = mergeIncidents([], [mention('US', 'Acme', 'breach', NOW - 2_000, 'https://news.example.org/acme-a')], NOW);
    const legacy = { ...merged, sources: [...merged.sources, { title: 'Old report', link: 'https://news.example.org/acme-b', publisher: 'Example Wire', publishedAt: NOW - 1_000 }] };
    assert.deepEqual(mergeIncidents([legacy], [], NOW, new Set(['https://news.example.org/acme-a'])), []);
  });

  it('folds spellings and the acronym of one victim into one incident', () => {
    const incidents = mergeIncidents([], [
      mention('US', 'Federal Bureau of Investigation', 'intrusion', NOW - 3_000),
      mention('US', 'F.B.I.', 'breach', NOW - 2_000),
      mention('US', 'FBI', 'other', NOW - 1_000),
    ], NOW);
    assert.equal(incidents.length, 1);
    assert.equal(incidents[0].id, 'US:federal-bureau-investigation');
    assert.equal(incidents[0].victim, 'Federal Bureau of Investigation');
    assert.equal(incidents[0].kind, 'breach');
    assert.equal(incidents[0].sources.length, 3);
  });

  it('keeps an incident\'s id and marker when a later report uses the acronym', () => {
    const day1 = mergeIncidents([], [mention('US', 'Federal Bureau of Investigation', 'breach', NOW - DAY)], NOW - DAY);
    const day2 = mergeIncidents(day1, [mention('US', 'FBI', 'breach', NOW)], NOW);
    assert.equal(day2.length, 1);
    assert.equal(day2[0].id, day1[0].id);
    assert.deepEqual([day2[0].lat, day2[0].lon], [day1[0].lat, day1[0].lon]);
    assert.equal(day2[0].sources.length, 2);
  });

  it('never publishes more incidents than a reader accepts, keeping the most recent', () => {
    const mentions = Array.from({ length: CYBER_INCIDENTS_MAX_INCIDENTS + 1 }, (_, index) => mention('US', `Victim ${index}`, 'breach', NOW - index * 1_000));
    const incidents = mergeIncidents([], mentions, NOW);
    assert.equal(incidents.length, CYBER_INCIDENTS_MAX_INCIDENTS);
    assert.equal(byId(incidents, `US:victim-${CYBER_INCIDENTS_MAX_INCIDENTS}`), undefined);
    assert.equal(shared.isCyberIncidentsSnapshot({ incidents, windowDays: 7, generatedAt: NOW }), true);
  });

  it('remembers an acronym across runs, so a later spelling still joins the incident', () => {
    const first = mergeIncidents([], [
      mention('US', 'Federal Bureau of Investigation', 'breach', NOW - 2 * DAY),
      mention('US', 'FBI', 'breach', NOW - DAY),
    ], NOW - DAY);
    assert.equal(first.length, 1);
    const later = mergeIncidents(first, [mention('US', 'Federal Bureau of Investigations', 'breach', NOW)], NOW);
    assert.equal(later.length, 1);
    assert.equal(later[0].id, first[0].id);
    assert.equal(later[0].sources.length, 3);
  });

  it('keeps the same acronym in two countries apart', () => {
    const incidents = mergeIncidents([], [
      mention('US', 'FBI', 'breach', NOW),
      mention('AU', 'Federal Bureau of Investigation', 'breach', NOW),
    ], NOW);
    assert.deepEqual(incidents.map(incident => incident.id).sort(), ['AU:federal-bureau-investigation', 'US:fbi']);
  });

  it('gives the same result whatever the order and however the runs are split', () => {
    const mentions = [
      mention('US', 'Federal Bureau of Investigation', 'intrusion', NOW - 5_000),
      mention('AU', 'Woolworths', 'other', NOW - 4_000),
      mention('AU', null, 'other', NOW - 3_500),
      mention('US', 'FBI', 'breach', NOW - 3_000),
      mention('AU', 'Woolworths Group', 'breach', NOW - 2_000),
      mention('AU', null, 'ddos', NOW - 1_000),
    ];
    const once = mergeIncidents([], mentions, NOW);
    assert.deepEqual(mergeIncidents([], [...mentions].reverse(), NOW), once);
    for (let split = 1; split < mentions.length; split++) {
      const first = mergeIncidents([], mentions.slice(0, split), NOW);
      assert.deepEqual(mergeIncidents(first, mentions.slice(split), NOW), once, `split at ${split}`);
      const late = mergeIncidents([], mentions.slice(split), NOW);
      assert.deepEqual(mergeIncidents(late, mentions.slice(0, split), NOW), once, `reversed split at ${split}`);
    }
    assert.deepEqual(mergeIncidents(once, mentions, NOW), once, 'a rerun on the same digest changes nothing');
    assert.equal(byId(once, 'AU:woolworths').victim, 'Woolworths');
    assert.equal(byId(once, 'AU:woolworths').kind, 'breach');
    assert.equal(byId(once, 'AU:_country').kind, 'ddos');
  });

  it('unions sources by link, newest first, and keeps the first report time past the cap', () => {
    const mentions = Array.from({ length: 8 }, (_, index) => mention('AU', 'Woolworths', 'breach', NOW - index * 60_000, `https://news.example.org/w/${index}`));
    const first = mergeIncidents([], mentions, NOW);
    const [incident] = mergeIncidents(first, [mentions[0], mentions[7]], NOW);
    assert.equal(incident.sources.length, CYBER_INCIDENT_MAX_SOURCES);
    assert.deepEqual(incident.sources.map(source => source.link), [0, 1, 2, 3, 4].map(index => `https://news.example.org/w/${index}`));
    assert.equal(incident.firstReportedAt, NOW - 7 * 60_000);
    assert.equal(incident.lastReportedAt, NOW);
  });

  it('drops an incident last reported more than seven days ago and keeps the rest', () => {
    const previous = mergeIncidents([], [
      mention('AU', 'Woolworths', 'breach', NOW - 2 * DAY),
      mention('SG', 'Changi Airport', 'breach', NOW - 6 * DAY),
    ], NOW);
    const later = mergeIncidents(previous, [], NOW + 2 * DAY);
    assert.deepEqual(later.map(incident => incident.id), ['AU:woolworths']);
    assert.deepEqual(mergeIncidents(previous, [], NOW + 30 * DAY), []);
  });

  it('ignores stored incidents it cannot trust', () => {
    const good = mergeIncidents([], [mention('AU', 'Woolworths', 'breach', NOW)], NOW)[0];
    const merged = mergeIncidents([
      good,
      { ...good, country: 'ZZ' },
      { ...good, sources: [{ ...good.sources[0], link: 'javascript:alert(1)' }] },
      { ...good, lastReportedAt: 'yesterday' },
      null,
      'incident',
    ], [], NOW);
    assert.deepEqual(merged, [good]);
    assert.deepEqual(mergeIncidents('not a list', [], NOW), []);
  });
});

describe('placeIncident', () => {
  it('puts a country-level incident on the centroid', () => {
    const centroid = countryCentroid('AU');
    assert.deepEqual(placeIncident('AU:_country', 'AU', false), { lat: centroid.lat, lon: centroid.lng });
  });

  it('gives each named victim its own fixed spot near the centroid', () => {
    const centroid = countryCentroid('AU');
    const woolworths = placeIncident('AU:woolworths', 'AU', true);
    const post = placeIncident('AU:australia-post', 'AU', true);
    assert.deepEqual(placeIncident('AU:woolworths', 'AU', true), woolworths);
    assert.notDeepEqual(woolworths, post);
    for (const point of [woolworths, post]) {
      const distance = Math.hypot(point.lat - centroid.lat, point.lon - centroid.lng);
      assert.ok(distance > 2 && distance <= 4, `offset ${distance}`);
    }
  });

  it('keeps a named marker inside the victim country, not across a border', async () => {
    const point = placeIncident('ID:wayne-payments', 'ID', true);
    assert.ok(inPolygon([point.lon, point.lat], await mainPolygonFor('ID')), JSON.stringify(point));
  });

  it('keeps every named marker of every country inside that country', async () => {
    const centroids = JSON.parse(readFileSync(new URL('../scripts/data/country-centroids.json', import.meta.url), 'utf8'));
    const outside = [];
    for (const code of Object.keys(centroids)) {
      const polygon = await mainPolygonFor(code);
      if (!polygon) continue;
      for (let index = 0; index < 40; index++) {
        const point = placeIncident(`${code}:victim-${index}`, code, true);
        if (!inPolygon([point.lon, point.lat], polygon)) outside.push(`${code}:victim-${index}`);
      }
    }
    assert.deepEqual(outside, []);
  });

  it('separates named victims in every country, however small', () => {
    const centroids = JSON.parse(readFileSync(new URL('../scripts/data/country-centroids.json', import.meta.url), 'utf8'));
    const stacked = [];
    for (const code of Object.keys(centroids)) {
      const a = placeIncident(`${code}:first-victim`, code, true);
      const b = placeIncident(`${code}:second-victim`, code, true);
      if (a.lat === b.lat && a.lon === b.lon) stacked.push(code);
    }
    assert.deepEqual(stacked, []);
  });

  it('stays on a small state and returns nothing for an unknown country', () => {
    const centroid = countryCentroid('SG');
    const point = placeIncident('SG:changi-airport', 'SG', true);
    assert.ok(Math.hypot(point.lat - centroid.lat, point.lon - centroid.lng) <= 0.03);
    assert.equal(placeIncident('ZZ:acme', 'ZZ', true), null);
  });
});

describe('prepareCyberIncidents on the 2026-12-11 live capture', () => {
  it('places Woolworths, the Attorney-General\'s Department and the reported wave on Australia', async () => {
    const digest = fixture('digest-2026-12-11');
    const redis = fakeRedis(digest.digests);
    const { llm, calls, assertAllMatched } = recordedLlm('llm-replies-2026-12-11');
    const { snapshot, stats } = await prepareCyberIncidents({ url: 'u', token: 't', command: redis.command, llm, now: Date.parse(digest.capturedAt) });
    assertAllMatched();

    assert.equal(shared.isCyberIncidentsSnapshot(snapshot), true);
    const australia = snapshot.incidents.filter(incident => incident.country === 'AU');
    assert.deepEqual(australia.map(incident => incident.id).sort(), ['AU:_country', 'AU:attorney-general-department', 'AU:woolworths']);
    assert.equal(byId(australia, 'AU:woolworths').kind, 'breach');
    assert.equal(byId(australia, 'AU:woolworths').victim, 'Woolworths');
    assert.match(byId(australia, 'AU:_country').sources.map(source => source.title).join('\n'), /Australia Hit By Cyberattack Tsunami/);
    assert.match(byId(australia, 'AU:woolworths').sources[0].link, /^https:\/\/www\.theguardian\.com\//);

    const victims = snapshot.incidents.map(incident => incident.victim);
    assert.ok(!victims.includes('GitHub'), 'an update on a May incident is aftermath, not a new incident');
    assert.ok(stats.candidates > snapshot.incidents.length, 'most cyber items are advisories or policy, not incidents');
    for (const opts of calls) {
      assert.equal(opts.temperature, 0);
      assert.equal(opts.stage, 'cyber-incidents');
      assert.deepEqual(opts.allowedProviders, EXTRACTION_PROVIDERS);
      assert.deepEqual(opts.modelOverrides, EXTRACTION_MODELS);
    }
  });

  it('caches every verdict, incident or not, and asks nothing on the next run', async () => {
    const digest = fixture('digest-2026-12-11');
    const redis = fakeRedis(digest.digests);
    const now = Date.parse(digest.capturedAt);
    const replies = recordedLlm('llm-replies-2026-12-11');
    const first = await prepareCyberIncidents({ url: 'u', token: 't', command: redis.command, llm: replies.llm, now });
    replies.assertAllMatched();
    const cacheWrites = redis.writes();
    assert.equal(cacheWrites.length, first.stats.candidates);
    assert.ok(cacheWrites.every(cmd => cmd[1].startsWith(EXTRACT_CACHE_PREFIX) && cmd[3] === 'EX' && Number(cmd[4]) >= 14 * 86_400));

    redis.store.set(CYBER_INCIDENTS_KEY, JSON.stringify({ _seed: { fetchedAt: now, recordCount: first.snapshot.incidents.length }, data: first.snapshot }));
    const second = await prepareCyberIncidents({
      url: 'u', token: 't', command: redis.command, now,
      llm: async () => assert.fail('every item has a cached verdict'),
    });
    assert.equal(second.stats.calls, 0);
    assert.deepEqual(second.snapshot, first.snapshot);
  });

  it('groups the FBI reports and leaves out the settlement, on the victim-side feeds', async () => {
    const feeds = fixture('victim-feeds-2026-12-11');
    const redis = fakeRedis(feeds.digests);
    const replies = recordedLlm('llm-replies-victim-feeds-2026-12-11');
    const { snapshot } = await prepareCyberIncidents({
      url: 'u', token: 't', command: redis.command, llm: replies.llm, now: Date.parse(feeds.capturedAt),
    });
    replies.assertAllMatched();
    assert.equal(shared.isCyberIncidentsSnapshot(snapshot), true);
    const fbi = snapshot.incidents.filter(incident => /fbi|federal-bureau/.test(incident.id));
    assert.equal(fbi.length, 1);
    assert.equal(fbi[0].id, 'US:fbi');
    assert.ok(fbi[0].sources.length >= 2);
    const victims = snapshot.incidents.map(incident => incident.victim);
    assert.ok(!victims.includes('Baker University'), 'a lawsuit settlement is aftermath');
    assert.ok(!victims.includes('OpenAI'), 'an outage with no attack reported is not an incident');
    assert.ok(byId(snapshot.incidents, 'AU:_country'), 'an unnamed Australian grocery chain is a country-level report');
  });

  it('merges both captures into one snapshot the browser accepts at any later clock', async () => {
    const later = NOW + 400 * DAY;
    const snapshot = await recordedCyberIncidentsSnapshot(later);
    assert.equal(shared.isCyberIncidentsSnapshot(snapshot), true);
    assert.equal(snapshot.generatedAt, later);
    assert.ok(snapshot.incidents.every(incident => later - incident.lastReportedAt < CYBER_INCIDENTS_WINDOW_DAYS * DAY));
    const ids = snapshot.incidents.map(incident => incident.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const id of ['AU:_country', 'AU:woolworths', 'AU:attorney-general-department', 'US:fbi']) assert.ok(ids.includes(id), id);
    assert.ok(byId(snapshot.incidents, 'AU:_country').sources.length >= 2, 'both captures report attacks on Australia');
  });
});

describe('prepareCyberIncidents failure handling', () => {
  const digests = items => ({ [DIGEST_KEYS[0]]: digestOf(items) });
  const previousSnapshot = () => ({
    incidents: mergeIncidents([], [mention('AU', 'Woolworths', 'breach', NOW - DAY, 'https://news.example.org/prev')], NOW),
    windowDays: 7,
    generatedAt: NOW - 30 * 60_000,
  });
  const reply = entries => JSON.stringify({ results: entries.map((incidents, i) => ({ i, incidents })) });

  it('refuses to publish when every extraction call fails, and does not retry', async () => {
    const redis = fakeRedis({ ...digests([item('Bank hit by ransomware')]), [CYBER_INCIDENTS_KEY]: previousSnapshot() });
    await assert.rejects(
      prepareCyberIncidents({ url: 'u', token: 't', command: redis.command, llm: async () => null, now: NOW }),
      error => error.nonRetryable === true && /previous incidents kept/.test(error.message),
    );
    assert.deepEqual(redis.writes(), []);
  });

  it('publishes what it has when only some calls fail, and caches only answered items', async () => {
    const items = Array.from({ length: ITEMS_PER_CALL + 1 }, (_, index) => item(`Acme ${index} breached`));
    const redis = fakeRedis({ ...digests(items), [CYBER_INCIDENTS_KEY]: previousSnapshot() });
    let call = 0;
    const llm = async () => (call++ === 0 ? reply(Array.from({ length: ITEMS_PER_CALL }, () => [])) : null);
    const { snapshot, stats } = await prepareCyberIncidents({ url: 'u', token: 't', command: redis.command, llm, now: NOW });
    assert.deepEqual([stats.calls, stats.failedCalls, stats.pending], [2, 1, 1]);
    assert.equal(redis.writes().length, ITEMS_PER_CALL);
    assert.deepEqual(snapshot.incidents.map(incident => incident.id), ['AU:woolworths']);
  });

  it('keeps previous incidents on a quiet run and makes no call', async () => {
    const redis = fakeRedis({ ...digests([item('Election result', { threat: { category: 'political' } })]), [CYBER_INCIDENTS_KEY]: previousSnapshot() });
    const { snapshot, stats } = await prepareCyberIncidents({
      url: 'u', token: 't', command: redis.command, now: NOW, llm: async () => assert.fail('no candidate'),
    });
    assert.equal(stats.calls, 0);
    assert.deepEqual(snapshot.incidents, previousSnapshot().incidents);
    assert.equal(snapshot.generatedAt, NOW);
  });

  it('publishes a valid empty snapshot in a week with no incident', async () => {
    const redis = fakeRedis(digests([item('Patch Tuesday fixes 90 flaws')]));
    const { snapshot } = await prepareCyberIncidents({ url: 'u', token: 't', command: redis.command, llm: async () => reply([[]]), now: NOW });
    assert.deepEqual(snapshot, { incidents: [], windowDays: 7, generatedAt: NOW });
    assert.equal(shared.isCyberIncidentsSnapshot(snapshot), true);
  });

  it('fails, retryably, when no digest is readable', async () => {
    const redis = fakeRedis({ [CYBER_INCIDENTS_KEY]: previousSnapshot(), [DIGEST_KEYS[0]]: { categories: {} } });
    await assert.rejects(
      prepareCyberIncidents({ url: 'u', token: 't', command: redis.command, llm: async () => assert.fail('no digest'), now: NOW }),
      error => error.nonRetryable !== true && /no readable news digest/.test(error.message),
    );
  });

  it('fails when the previous snapshot cannot be read, so history is never dropped', async () => {
    const redis = fakeRedis(digests([item('Bank hit by ransomware')]));
    const command = async (url, token, cmd) => {
      if (cmd[0] === 'GET' && cmd[1] === CYBER_INCIDENTS_KEY) throw new Error('Redis GET 503');
      return redis.command(url, token, cmd);
    };
    await assert.rejects(
      prepareCyberIncidents({ url: 'u', token: 't', command, llm: async () => reply([[]]), now: NOW }),
      /Redis GET 503/,
    );
  });

  it('never extracts a story an operator revoked', async () => {
    const revoked = item('Acme breached by hackers');
    const kept = item('Globex hit by ransomware');
    const redis = fakeRedis({ ...digests([revoked, kept]), [REVOKED_URLS_KEY]: [revoked.link] });
    const prompts = [];
    const llm = async (_system, user) => {
      prompts.push(user);
      return reply(user.split('\n\n').map(() => [{ victim: 'Globex', country: 'US', kind: 'ransomware' }]));
    };
    const { snapshot, stats } = await prepareCyberIncidents({ url: 'u', token: 't', command: redis.command, llm, now: NOW });
    assert.equal(stats.candidates, 1);
    assert.doesNotMatch(prompts.join('\n'), /Acme/);
    assert.deepEqual(snapshot.incidents.flatMap(incident => incident.sources.map(source => source.link)), [kept.link]);
  });

  it('removes a revoked source from kept incidents and drops an incident left with none', async () => {
    const previous = {
      incidents: mergeIncidents([], [
        mention('AU', 'Woolworths', 'breach', NOW - DAY, 'https://news.example.org/prev'),
        mention('US', 'Acme', 'breach', NOW - DAY, 'https://news.example.org/acme-1'),
        mention('US', 'Acme', 'breach', NOW - DAY, 'https://news.example.org/acme-2'),
      ], NOW),
      windowDays: 7,
      generatedAt: NOW - 30 * 60_000,
    };
    const redis = fakeRedis({
      ...digests([item('Election result', { threat: { category: 'political' } })]),
      [CYBER_INCIDENTS_KEY]: previous,
      [REVOKED_URLS_KEY]: ['https://news.example.org/prev', 'https://news.example.org/acme-2'],
    });
    const { snapshot } = await prepareCyberIncidents({ url: 'u', token: 't', command: redis.command, now: NOW, llm: async () => assert.fail('no candidate') });
    assert.deepEqual(snapshot.incidents.map(incident => [incident.id, incident.sources.map(source => source.link)]), [
      ['US:acme', ['https://news.example.org/acme-1']],
    ]);
  });

  it('forgets the attack type and report time of a revoked report', async () => {
    const previous = {
      incidents: mergeIncidents([], [
        mention('US', 'Acme', 'intrusion', NOW - 6 * DAY, 'https://news.example.org/acme-old'),
        mention('US', 'Acme', 'ransomware', NOW - DAY, 'https://news.example.org/acme-new'),
      ], NOW),
      windowDays: 7,
      generatedAt: NOW - 30 * 60_000,
    };
    assert.equal(previous.incidents[0].kind, 'ransomware');
    const redis = fakeRedis({
      ...digests([item('Election result', { threat: { category: 'political' } })]),
      [CYBER_INCIDENTS_KEY]: previous,
      [REVOKED_URLS_KEY]: ['https://news.example.org/acme-new'],
    });
    const { snapshot } = await prepareCyberIncidents({ url: 'u', token: 't', command: redis.command, now: NOW, llm: async () => assert.fail('no candidate') });
    assert.deepEqual(snapshot.incidents.map(incident => [incident.kind, incident.firstReportedAt, incident.lastReportedAt]), [
      ['intrusion', NOW - 6 * DAY, NOW - 6 * DAY],
    ]);
    const later = mergeIncidents(snapshot.incidents, [], NOW + 2 * DAY);
    assert.deepEqual(later, [], 'the revoked report no longer keeps the marker inside the window');
  });

  it('fails, rather than overwrite it, when the stored snapshot is unreadable', async () => {
    const redis = fakeRedis({ ...digests([item('Election result', { threat: { category: 'political' } })]), [CYBER_INCIDENTS_KEY]: '{not json' });
    await assert.rejects(
      prepareCyberIncidents({ url: 'u', token: 't', command: redis.command, now: NOW, llm: async () => assert.fail('no candidate') }),
      /previous cyber incidents snapshot unreadable/,
    );
  });

  it('fails, retryably, when the revocation set cannot be read', async () => {
    const redis = fakeRedis({ ...digests([item('Acme breached')]), [CYBER_INCIDENTS_KEY]: previousSnapshot() });
    const command = async (url, token, cmd) => {
      if (cmd[0] === 'SMEMBERS') throw new Error('Redis SMEMBERS 503');
      return redis.command(url, token, cmd);
    };
    await assert.rejects(
      prepareCyberIncidents({ url: 'u', token: 't', command, llm: async () => assert.fail('no call before revocations'), now: NOW }),
      /Redis SMEMBERS 503/,
    );
    assert.deepEqual(redis.writes(), []);
  });

  it('publishes without waiting for a cache write that outlasts the fetch deadline', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
    const redis = fakeRedis(digests([item('Acme breached')]));
    const timeouts = [];
    let writeStarted;
    const started = new Promise(resolve => { writeStarted = resolve; });
    const command = (url, token, cmd, options) => {
      if (cmd[0] !== 'SET') return redis.command(url, token, cmd);
      timeouts.push(options?.timeoutMs);
      writeStarted();
      return new Promise(() => {});
    };
    let settled = false;
    const prepared = prepareCyberIncidents({
      url: 'u', token: 't', command, now: NOW, deadlineAt: 1_000_200,
      llm: async () => reply([[{ victim: 'Acme', country: 'US', kind: 'breach' }]]),
    }).finally(() => { settled = true; });
    await started;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false, 'waits for the write until the deadline');
    assert.deepEqual(timeouts, [200], 'the write times out at the deadline');
    t.mock.timers.tick(200);
    const { snapshot } = await prepared;
    assert.deepEqual(snapshot.incidents.map(incident => incident.id), ['US:acme']);
  });

  it('starts no cache write once the fetch deadline has passed', async () => {
    const redis = fakeRedis(digests([item('Acme breached')]));
    const { snapshot } = await prepareCyberIncidents({
      url: 'u', token: 't', command: redis.command, now: NOW, deadlineAt: Date.now() - 1,
      llm: async () => reply([[{ victim: 'Acme', country: 'US', kind: 'breach' }]]),
    });
    assert.deepEqual(snapshot.incidents.map(incident => incident.id), ['US:acme']);
    assert.deepEqual(redis.writes(), []);
  });

  it('writes nothing in a dry run', async () => {
    const redis = fakeRedis(digests([item('Acme breached')]));
    await prepareCyberIncidents({ url: 'u', token: 't', command: redis.command, llm: async () => reply([[{ victim: 'Acme', country: 'US', kind: 'breach' }]]), now: NOW, writeCache: false });
    assert.deepEqual(redis.writes(), []);
  });

  it('stops asking at the per-run cap and reports the rest as pending', async () => {
    const candidates = selectCandidates([digestOf(Array.from({ length: ITEMS_PER_CALL * 2 + 3 }, (_, index) => item(`Acme ${index} breached`)))], NOW);
    const run = await resolveExtractions({
      candidates, cached: new Map(), maxCalls: 2,
      llm: async (_system, user) => reply(user.split('\n\n').map(() => [])),
    });
    assert.deepEqual([run.calls, run.failedCalls, run.pending], [2, 0, 3]);
  });
});

describe('buildCyberIncidentsSeedOptions', () => {
  it('accepts an empty snapshot and outlives three missed 30-minute runs', () => {
    const options = buildCyberIncidentsSeedOptions({ url: 'u', token: 't', command: fakeRedis().command });
    assert.equal(options.zeroIsValid, true);
    assert.equal(options.validateFn({ incidents: [] }), true);
    assert.equal(options.validateFn({}), false);
    assert.equal(options.declareRecords({ incidents: [{}, {}] }), 2);
    assert.ok(CYBER_INCIDENTS_TTL_SECONDS >= 3 * 30 * 60);
    assert.ok(CYBER_INCIDENTS_TTL_SECONDS >= options.maxStaleMin * 60);
  });

  it('is scheduled every 30 minutes under the key the seeder publishes', () => {
    const bundle = readFileSync(new URL('../scripts/seed-bundle-derived-signals.mjs', import.meta.url), 'utf8');
    const section = bundle.split('\n').find(line => line.includes("label: 'Cyber-Incidents'"));
    assert.ok(section, 'the derived-signals bundle must run the Cyber-Incidents section');
    assert.ok(section.includes("script: 'seed-cyber-incidents.mjs'"));
    assert.ok(section.includes(`canonicalKey: '${CYBER_INCIDENTS_KEY}'`));
    assert.ok(section.includes('intervalMs: 30 * MIN'));
    assert.ok(section.includes("requiredEnv: ['OPENROUTER_API_KEY']"));
    assert.ok(section.includes("completionMetaKey: 'seed-completion:cyber:incidents'"));
  });

  it('marks the seed activated only after its freshness metadata is written', async () => {
    const redis = fakeRedis();
    const options = buildCyberIncidentsSeedOptions({ url: 'u', token: 't', command: redis.command });
    assert.equal(options.afterPublish, undefined);
    await options.afterFreshness();
    assert.equal(redis.store.get(CYBER_INCIDENTS_ACTIVATION_KEY), '1');
  });

  it('fails the run when the activation marker cannot be written, so the bundle runs the section again', async () => {
    const options = buildCyberIncidentsSeedOptions({
      url: 'u', token: 't', command: async () => { throw new Error('redis down'); },
    });
    await assert.rejects(options.afterFreshness(), /redis down/);
  });

  it('ends extraction before the fetch deadline', async () => {
    const redis = fakeRedis({ [DIGEST_KEYS[0]]: digestOf([item('Acme breached')]) });
    let seenDeadline;
    const fetchFn = buildCyberIncidentsFetch({
      url: 'u', token: 't', command: redis.command, now: () => NOW,
      llm: async (_system, _user, opts) => {
        seenDeadline = opts.deadlineAt;
        return JSON.stringify({ results: [{ i: 0, incidents: [] }] });
      },
    });
    await fetchFn({ fetchDeadlineAtMs: NOW + 50_000 });
    assert.equal(seenDeadline, NOW + 40_000);
  });
});
