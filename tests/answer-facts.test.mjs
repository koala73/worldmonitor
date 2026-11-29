import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';

import {
  ANSWER_FACTS,
  ANSWER_PAGE_ROUTES,
  FREE_OSINT_TOOL_PATH,
  HOW_MANY_WARS_PATH,
  MILITARY_FLIGHTS_PATH,
  activeWarConflicts,
  answerFact,
  readAnswerFacts,
} from '../scripts/answer-facts.mjs';
import { CHOKEPOINT_REGISTRY } from '../src/config/chokepoint-registry.ts';

const war = (name, deaths, sideA, sideB, events = 10) => ({ name, code: null, deaths, events, sideA, sideB });

function activeWarsFixture(conflicts) {
  return {
    referenceMonth: '2026-10',
    monthLabel: 'October 2026',
    latestEventDate: '2026-10-31',
    threshold: 25,
    countryCount: conflicts.length,
    belowThresholdCount: 4,
    candidateVersion: '26.0.10',
    conflicts,
  };
}

const HORMUZ_PULSE = {
  disruptionScore: '85',
  status: 'Red',
  officialLatestDate: '2026-11-15',
  officialLatestTotal: 2,
  officialAvg7d: 2.3,
  baselineAvgDaily: 87.1,
  baselineFrom: '2024-11-24',
  baselineTo: '2025-11-23',
  asOf: '2026-11-24T04:45:09.700Z',
};

function chokepointsPulse(bands) {
  return Object.fromEntries(CHOKEPOINT_REGISTRY.map((chokepoint, index) => {
    const status = bands[index] ?? 'Green';
    const score = { Red: '70', Yellow: '30', Green: '5' }[status] ?? '5';
    return [chokepoint.id, { disruptionScore: score, status, asOf: '2026-11-24T04:45:09.700Z' }];
  }));
}

function ciiRanking(scores, updatedAt = '2026-11-24T05:00:00.000Z') {
  return {
    entries: scores.map(([name, score]) => ({ country: { name }, score })),
    methodologyVersion: 'v14',
    updatedAt,
  };
}

// A freeze that started at 04:41 UTC and read the air count two minutes later.
const PULSE_CAPTURED_AT_MS = Date.parse('2026-12-07T04:41:00.000Z');
const militaryAir = (overrides = {}) => ({
  attemptedAt: '2026-12-07T04:43:10.000Z',
  capturedAt: '2026-12-07T04:43:00.000Z',
  coverage: 'global',
  total: 52,
  byType: { transport: 20, unknown: 14, tanker: 8 },
  theaters: [{ id: 'baltic-theater', name: 'Baltic Theater', total: 14 }],
  failureCode: '',
  retained: false,
  ...overrides,
});

const inputs = (overrides = {}) => ({
  livePulse: { capturedAt: '2026-11-24', chokepoints: {} },
  activeWars: null,
  ciiRanking: null,
  crises: [],
  ...overrides,
});

afterEach(() => mock.restoreAll());

describe('activeWarConflicts', () => {
  it('counts a pair of sides once whichever country and order UCDP files it under', () => {
    const groups = activeWarConflicts(activeWarsFixture([
      war('Ukraine', 6194, 'Government of Russia', 'Government of Ukraine', 256),
      war('Yemen', 1563, 'Government of Yemen', 'PLC', 249),
      war('Russia', 42, 'Government of Ukraine', 'Government of Russia', 12),
      war('Saudi Arabia', 32, 'Government of Yemen', 'PLC', 11),
    ]));
    assert.equal(groups.length, 2);
    assert.deepEqual(groups[0].countries.map((row) => row.name), ['Ukraine', 'Russia']);
    assert.equal(groups[0].deaths, 6236);
    assert.equal(groups[0].events, 268);
    assert.deepEqual(groups[1].countries.map((row) => row.name), ['Yemen', 'Saudi Arabia']);
  });

  it('keeps each country whose pair UCDP has not identified as its own conflict', () => {
    const groups = activeWarConflicts(activeWarsFixture([
      war('Syria', 38, '', ''),
      war('Lebanon', 30, '', ''),
      war('Iraq', 27, 'Government of Iraq', ''),
    ]));
    assert.deepEqual(groups.map((group) => group.countries.map((row) => row.name)), [['Syria'], ['Lebanon'], ['Iraq']]);
  });

  it('orders conflicts by their combined deaths', () => {
    const groups = activeWarConflicts(activeWarsFixture([
      war('A', 100, 'Government of A', 'X'),
      war('B', 90, 'Government of B', 'Y'),
      war('C', 80, 'Government of B', 'Y'),
    ]));
    assert.deepEqual(groups.map((group) => group.deaths), [170, 100]);
  });
});

describe('answer facts', () => {
  it('reads no clock and no file', () => {
    mock.method(Date, 'now', () => { throw new Error('a fact read the clock'); });
    const all = readAnswerFacts(inputs({
      livePulse: {
        capturedAt: '2026-11-24',
        capturedAtMs: PULSE_CAPTURED_AT_MS,
        chokepoints: { ...chokepointsPulse(['Red']), hormuz_strait: HORMUZ_PULSE },
        militaryAir: militaryAir(),
      },
      activeWars: activeWarsFixture([war('Ukraine', 100, 'Government of Russia', 'Government of Ukraine')]),
      ciiRanking: ciiRanking([['Yemen', 88], ['Iran', 80], ['Syria', 80], ['Ukraine', 75], ['Israel', 70]]),
      crises: [{ slug: 'a' }, { slug: 'b' }],
    }));
    assert.deepEqual(all.map((fact) => fact.id), ANSWER_FACTS.map((spec) => spec.id), 'every fact reads, in registry order');
    for (const fact of all) {
      for (const field of ['id', 'path', 'question', 'label', 'value', 'sentence', 'asOf', 'source', 'definition']) {
        assert.equal(typeof fact[field], 'string', `${fact.id}.${field}`);
        assert.ok(fact[field].length > 0, `${fact.id}.${field}`);
      }
      assert.match(fact.asOf, /^\d{4}-\d{2}(-\d{2})?$/, fact.id);
      assert.doesNotMatch(`${fact.value} ${fact.sentence} ${fact.definition}`, /—/, `${fact.id} uses no em dash`);
    }
  });

  it('states nothing from empty inputs', () => {
    assert.deepEqual(readAnswerFacts(inputs()), []);
    assert.deepEqual(readAnswerFacts({}), []);
  });

  it('throws on an unknown fact id', () => {
    assert.throws(() => answerFact('no-such-fact', inputs()), /unknown answer fact/);
  });

  it('counts wars by pair of sides and states the threshold, month and definition', () => {
    const fact = answerFact('active-wars', inputs({
      activeWars: activeWarsFixture([
        war('Ukraine', 6194, 'Government of Russia', 'Government of Ukraine'),
        war('Sudan', 692, 'Government of Sudan', 'SFA'),
        war('Russia', 42, 'Government of Ukraine', 'Government of Russia'),
      ]),
    }));
    assert.equal(fact.path, HOW_MANY_WARS_PATH);
    assert.equal(fact.value, '2 armed conflicts in 3 countries');
    assert.match(fact.sentence, /^In October 2026, the latest month of UCDP conflict data, World Monitor counts 2 armed conflicts across 3 countries that each recorded at least 25 deaths/);
    assert.match(fact.definition, /pair of warring sides that caused the most deaths there \(a UCDP dyad\)/);
    assert.equal(fact.asOf, '2026-10');
    assert.equal(fact.source, 'UCDP GED, candidate release 26.0.10');
    assert.equal(
      answerFact('active-wars', inputs({ activeWars: activeWarsFixture([war('Mali', 62, 'Government of Mali', 'FLA')]) })).value,
      '1 armed conflict in 1 country',
    );
  });

  it('withholds the war count when the UCDP month is missing or empty', () => {
    assert.equal(answerFact('active-wars', inputs()), null);
    assert.equal(answerFact('active-wars', inputs({ activeWars: activeWarsFixture([]) })), null);
  });

  it('answers whether Hormuz is open with the traffic band, the share and the PortWatch day', () => {
    const fact = answerFact('hormuz-status', inputs({ livePulse: { chokepoints: { hormuz_strait: HORMUZ_PULSE } } }));
    assert.equal(fact.value, 'Severely restricted, ships at 3% of normal');
    assert.match(fact.sentence, /^Severely restricted: ships through the Strait of Hormuz averaged 3% of their year-earlier level in the seven days to Nov 15, 2026 \(IMF PortWatch\)\. World Monitor's disruption score is 85\/100 \(Red\)\.$/);
    assert.equal(fact.asOf, '2026-11-15');
    assert.match(fact.definition, /under 10% severely restricted, under 50% restricted, under 80% reduced, otherwise steady/);
    const share = (officialAvg7d) => answerFact('hormuz-status', inputs({
      livePulse: { chokepoints: { hormuz_strait: { ...HORMUZ_PULSE, officialAvg7d } } },
    })).value;
    assert.equal(share(43.6), 'Reduced, ships at 50% of normal');
    assert.equal(share(30), 'Restricted, ships at 34% of normal');
    assert.equal(share(87.1), 'Steady, ships at 100% of normal');
  });

  it('withholds the Hormuz answer without a year-earlier share or a score', () => {
    const read = (pulse) => answerFact('hormuz-status', inputs({ livePulse: { chokepoints: { hormuz_strait: pulse } } }));
    assert.equal(read(undefined), null);
    assert.equal(read({ ...HORMUZ_PULSE, baselineAvgDaily: null }), null);
    assert.equal(read({ ...HORMUZ_PULSE, officialLatestDate: null }), null);
    assert.equal(read({ ...HORMUZ_PULSE, disruptionScore: '' }), null);
    assert.equal(read({ ...HORMUZ_PULSE, status: 'Unknown' }), null);
    assert.equal(read({ ...HORMUZ_PULSE, disruptionScore: '140' }), null);
  });

  it('counts Red chokepoints and names them when there are three or fewer', () => {
    const read = (bands) => answerFact('chokepoints-disrupted', inputs({ livePulse: { chokepoints: chokepointsPulse(bands) } }));
    const two = read(['Red', 'Yellow', 'Red']);
    const names = CHOKEPOINT_REGISTRY.map((chokepoint) => chokepoint.displayName);
    assert.equal(two.value, `2 of ${CHOKEPOINT_REGISTRY.length} rated Red: ${names[0]} and ${names[2]}`);
    assert.equal(two.sentence, `Chokepoints rated Red: 2 of ${CHOKEPOINT_REGISTRY.length} (${names[0]} and ${names[2]}). 1 is Yellow and ${CHOKEPOINT_REGISTRY.length - 3} are Green.`);
    assert.equal(read(['Red', 'Red', 'Red', 'Red']).value, `4 of ${CHOKEPOINT_REGISTRY.length} rated Red`);
    assert.equal(read([]).value, `0 of ${CHOKEPOINT_REGISTRY.length} rated Red`);
    assert.equal(two.asOf, '2026-11-24');
  });

  it('counts only chokepoints with a stated score', () => {
    const pulse = chokepointsPulse(['Red']);
    pulse[CHOKEPOINT_REGISTRY[1].id] = { ...pulse[CHOKEPOINT_REGISTRY[1].id], disruptionScore: '' };
    const fact = answerFact('chokepoints-disrupted', inputs({ livePulse: { chokepoints: pulse } }));
    assert.match(fact.value, new RegExp(`^1 of ${CHOKEPOINT_REGISTRY.length - 1} rated Red`));
    assert.equal(answerFact('chokepoints-disrupted', inputs()), null);
  });

  it('lists the five highest CII scores and the countries tied with the fifth', () => {
    const read = (scores) => answerFact('cii-top-five', inputs({ ciiRanking: ciiRanking(scores) }));
    const top = [['Yemen', 88], ['Iran', 80], ['Syria', 80], ['Ukraine', 75], ['Israel', 70]];
    assert.equal(read([...top, ['Mexico', 65]]).value, 'Yemen 88, Iran 80, Syria 80, Ukraine 75 and Israel 70');
    const twoTied = read([...top, ['Mexico', 70], ['Pakistan', 70], ['Cuba', 60]]);
    assert.equal(twoTied.value, 'Yemen 88, Iran 80, Syria 80, Ukraine 75 and Israel 70; Mexico and Pakistan also 70');
    assert.equal(twoTied.compactValue, 'Yemen 88, Iran 80, Syria 80, Ukraine 75 and Israel 70; 2 more countries also 70');
    assert.equal(read([...top, ['Mexico', 70]]).compactValue, 'Yemen 88, Iran 80, Syria 80, Ukraine 75 and Israel 70; 1 more country also 70');
    const threeTied = read([...top, ['Mexico', 70], ['Pakistan', 70], ['Cuba', 70]]);
    assert.equal(threeTied.value, 'Yemen 88, Iran 80, Syria 80, Ukraine 75 and Israel 70; 3 more countries also 70');
    assert.equal(threeTied.compactValue, undefined, 'a value that names no tied country has nothing to compact');
    assert.equal(read(top).compactValue, undefined);
    assert.match(read([...top, ['Mexico', 70]]).sentence, /\. Mexico also scores 70\.$/);
    assert.equal(read(top).asOf, '2026-11-24');
    assert.equal(read(top).source, 'World Monitor CII v14');
  });

  it('withholds the CII figure with fewer than five scores or no update time', () => {
    assert.equal(answerFact('cii-top-five', inputs({ ciiRanking: ciiRanking([['Yemen', 88]]) })), null);
    assert.equal(answerFact('cii-top-five', inputs({
      ciiRanking: ciiRanking([['A', 5], ['B', 4], ['C', 3], ['D', 2], ['E', 1]], 'not a date'),
    })), null);
  });

  it('counts crisis trackers from the registry the hub counts, not from the pulse', () => {
    const fact = answerFact('crisis-trackers', inputs({
      livePulse: { capturedAt: '2026-11-24', crises: { a: {} } },
      crises: [{ slug: 'a' }, { slug: 'b' }, { slug: 'c' }],
    }));
    assert.equal(fact.value, '3 trackers, each a fixed set of countries');
    assert.doesNotMatch(`${fact.value} ${fact.sentence}`, /\b\d+ crisis trackers\b/, 'product facts own the one "N crisis trackers" phrase in llms.txt');
    assert.equal(answerFact('crisis-trackers', inputs({ crises: [] })), null);
  });

  it('states the military air count with its exact UTC time and the adsb.lol licence', () => {
    const fact = answerFact('military-air', inputs({ livePulse: { capturedAtMs: PULSE_CAPTURED_AT_MS, militaryAir: militaryAir() } }));
    assert.equal(fact.path, MILITARY_FLIGHTS_PATH);
    assert.equal(fact.question, 'Where can I see live military flights?');
    assert.equal(fact.label, 'Military aircraft tracked');
    assert.equal(fact.value, '52 worldwide at 04:43 UTC');
    assert.equal(fact.sentence, 'At 04:43 UTC on December 7, 2026, World Monitor tracked 52 military aircraft worldwide in adsb.lol and Wingbits flight-tracking data, leaving out any reported on the ground.');
    assert.equal(fact.asOf, '2026-12-07');
    assert.match(fact.source, /^adsb\.lol \(ODbL, https:\/\/adsb\.lol\/\) and Wingbits$/);
    assert.match(fact.definition, /transponders? (?:switched )?off/);
    assert.match(fact.definition, /one instant/);
    const one = answerFact('military-air', inputs({ livePulse: { capturedAtMs: PULSE_CAPTURED_AT_MS, militaryAir: militaryAir({ total: 1 }) } }));
    assert.match(one.sentence, / tracked 1 military aircraft worldwide /);
  });

  it('states a carried reading by its own time and drops one older than 14 days', () => {
    const read = (capturedAt, extra = {}) => answerFact('military-air', inputs({
      livePulse: { capturedAtMs: PULSE_CAPTURED_AT_MS, militaryAir: militaryAir({ capturedAt, retained: true, failureCode: 'not-global', ...extra }) },
    }));
    const fourteenDays = new Date(PULSE_CAPTURED_AT_MS - 14 * 86_400_000).toISOString();
    assert.equal(read(fourteenDays).asOf, '2026-11-23');
    assert.match(read(fourteenDays).sentence, /^At 04:41 UTC on November 23, 2026, /);
    assert.equal(read(new Date(PULSE_CAPTURED_AT_MS - 14 * 86_400_000 - 1).toISOString()), null);
    assert.notEqual(read('2026-12-07T05:21:00.000Z'), null, 'a reading taken after the freeze started is current');
  });

  it('withholds the military air count without a global reading', () => {
    const read = (reading, pulse = {}) => answerFact('military-air', inputs({
      livePulse: { capturedAtMs: PULSE_CAPTURED_AT_MS, militaryAir: reading, ...pulse },
    }));
    assert.equal(read(undefined), null);
    assert.equal(read(null), null);
    assert.equal(read(militaryAir({ coverage: 'regional', total: 24 })), null);
    assert.equal(read(militaryAir({ coverage: null, total: null, capturedAt: null, failureCode: 'no-service-key' })), null);
    assert.equal(read(militaryAir({ total: 0 })), null);
    assert.equal(read(militaryAir({ capturedAt: 'not a time' })), null);
    assert.equal(read(militaryAir(), { capturedAtMs: undefined }), null, 'no capture instant to age it against');
  });

  it('files the answer pages as answer routes', () => {
    assert.deepEqual(ANSWER_PAGE_ROUTES, [HOW_MANY_WARS_PATH, MILITARY_FLIGHTS_PATH, FREE_OSINT_TOOL_PATH]);
    assert.equal(MILITARY_FLIGHTS_PATH, '/tools/live-military-flights/');
    assert.equal(FREE_OSINT_TOOL_PATH, '/tools/free-osint-tool/');
  });
});
