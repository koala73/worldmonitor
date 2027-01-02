// A headline about an attack on Saudi Arabia must count toward Saudi Arabia even
// when it names the attacker first. Both extractors used to attribute exactly one
// country: seed-insights took the first country named ("Iran-backed Houthis ... after
// Riyadh airport attack" → IR only), and the relay threat summary took the country
// after an attack verb, by full name only, so "attacks on Saudi infrastructure" and
// "Saudi Arabia intercepts missile" were attributed to nobody. In October 2026 that
// left Saudi Arabia's CII information score at 0 during the Houthi airport strikes.

import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';

import { extractCountryCode, extractCountryCodes, extractStoryCountries } from '../scripts/shared/geo-extract.mjs';

const RELAY_SOURCE = readFileSync(new URL('../scripts/ais-relay.cjs', import.meta.url), 'utf8');

function relaySlice(fromMarker, toFunction) {
  const start = RELAY_SOURCE.indexOf(fromMarker);
  assert.notEqual(start, -1, `could not find ${fromMarker} in ais-relay.cjs`);
  const fnStart = RELAY_SOURCE.indexOf(`function ${toFunction}(`, start);
  assert.notEqual(fnStart, -1, `could not find ${toFunction} in ais-relay.cjs`);
  const bodyStart = RELAY_SOURCE.indexOf('{', fnStart);
  let depth = 0;
  for (let i = bodyStart; i < RELAY_SOURCE.length; i += 1) {
    if (RELAY_SOURCE[i] === '{') depth += 1;
    if (RELAY_SOURCE[i] === '}') depth -= 1;
    if (depth === 0) return RELAY_SOURCE.slice(start, i + 1);
  }
  throw new Error(`unterminated ${toFunction} in ais-relay.cjs`);
}

const relay = Function(
  'require',
  `${relaySlice('const THREAT_COUNTRY_NAME_TO_ISO2 = {', 'countriesNamedInHeadline')}
  return { matchCountryNamesInText, threatSummaryCountries, countriesNamedInHeadline };`,
)(createRequire(new URL('../scripts/ais-relay.cjs', import.meta.url)));

const SAUDI_HEADLINES = [
  ['Iran-backed Houthis warn of long conflict after Riyadh airport attack', ['IR', 'YE', 'SA']],
  ["Yemen's Houthis hit palace in Aden, coalition details attacks on Saudi infrastructure", ['YE', 'SA']],
  ['Saudi Arabia intercepts missile near Red Sea oil hub', ['SA']],
  ['Houthis strike Saudi Arabia airport in Dammam', ['YE', 'SA']],
  ['Missile debris falls near Jeddah as Saudi air defences engage', ['SA']],
];

describe('extractCountryCodes (seed-insights top stories)', () => {
  for (const [title, expected] of SAUDI_HEADLINES) {
    it(`attributes every country named: ${title}`, () => {
      const codes = extractCountryCodes(title);
      for (const code of expected) assert.ok(codes.includes(code), `${code} missing from ${JSON.stringify(codes)}`);
    });
  }

  it('always includes the primary countryCode', () => {
    for (const [title] of SAUDI_HEADLINES) {
      assert.ok(extractCountryCodes(title).includes(extractCountryCode(title)), title);
    }
  });

  it('attributes city and region names worldwide', () => {
    assert.deepEqual(extractCountryCodes('Drone strike hits Kharkiv power plant overnight'), ['UA']);
    assert.deepEqual(extractCountryCodes('Shelling reported in Aleppo countryside'), ['SY']);
    assert.deepEqual(extractCountryCodes('RSF fighters enter El Fasher as civilians flee'), ['SD']);
    assert.deepEqual(extractCountryCodes('Car bomb in Mosul kills five'), ['IQ']);
  });

  it('does not read ordinary words, people or brands as places', () => {
    assert.deepEqual(extractCountryCodes('Brent crude climbs as Meta shares slide'), []);
    assert.deepEqual(extractCountryCodes('Bolton says Austin should resign'), []);
    assert.deepEqual(extractCountryCodes('Lira hits record low after rate decision'), []);
  });

  it('ignores a trailing publisher credit', () => {
    assert.deepEqual(extractCountryCodes('Under siege, Ukraine uses F-16s to shoot down drones - The New York Times'), ['UA']);
    assert.deepEqual(extractCountryCodes('Iran urges talks to reopen Strait of Hormuz | Arab News'), ['IR']);
    assert.deepEqual(
      extractCountryCodes('Manipur violence - protesters place bodies outside the chief minister bungalow after militant attack'),
      ['IN'],
    );
  });

  it('keeps a dash-separated ending that is headline content, not a publisher credit', () => {
    assert.deepEqual(extractCountryCodes('India – Pakistan tensions rise after border clash'), ['IN', 'PK']);
    assert.deepEqual(extractCountryCodes('Peace talks resume — Ukraine and Russia'), ['UA', 'RU']);
    assert.deepEqual(extractCountryCodes('Live updates – Israel strikes Gaza'), ['IL', 'PS']);
    assert.deepEqual(extractCountryCodes('Drone strike hits Kharkiv power plant - The Washington Post'), ['UA']);
    assert.deepEqual(extractCountryCodes('Ceasefire holds in Gaza - Al Jazeera'), ['PS']);
    assert.deepEqual(extractCountryCodes('Floods hit Lahore - Times of India'), ['PK']);
    assert.deepEqual(extractCountryCodes('Public Schedule – October 19, 2026 - U.S. Department of State (.gov)'), []);
  });

  it('strips a credit from a very long title in linear time', () => {
    const title = `x${' '.repeat(60_000)}y`;
    const started = performance.now();
    extractCountryCodes(title);
    relay.threatSummaryCountries(title);
    assert.ok(performance.now() - started < 1000, 'publisher-credit match must not backtrack quadratically');
  });

  it('reads U.S. and splits places joined by dashes, ampersands or curly apostrophes', () => {
    assert.deepEqual(extractCountryCodes('U.S. sanctions target Caracas officials'), ['US', 'VE']);
    assert.deepEqual(extractCountryCodes('Kharkiv\u2019s power grid hit again'), ['UA']);
    assert.deepEqual(extractCountryCodes('Mosul–Aleppo road reopens'), ['IQ', 'SY']);
  });

  it('leaves extractCountryCode on country and alias names only', () => {
    assert.equal(extractCountryCode('Drone strike hits Kharkiv power plant overnight'), null);
  });

  it('does not double-count a country named twice or credit the shorter name inside a longer one', () => {
    assert.deepEqual(extractCountryCodes('South Sudan and Sudan sign deal; South Sudan army withdraws'), ['SS', 'SD']);
    assert.deepEqual(extractCountryCodes('Saudi Arabia: Saudi officials confirm Riyadh closure'), ['SA']);
  });

  it('returns an empty list for supranational-only or country-less titles', () => {
    assert.deepEqual(extractCountryCodes('NATO ministers meet as the EU responds'), []);
    assert.deepEqual(extractCountryCodes('Markets rally as inflation cools'), []);
    assert.deepEqual(extractCountryCodes(''), []);
  });
});

describe('extractStoryCountries (top-story countryCode + countryCodes)', () => {
  it('puts the primary country first in countryCodes', () => {
    assert.deepEqual(extractStoryCountries('Missile hits Dammam airport after Houthi attack'), {
      countryCode: 'YE',
      countryCodes: ['YE', 'SA'],
    });
  });

  it('never takes the primary country from a publisher credit', () => {
    assert.deepEqual(extractStoryCountries('Drone strike hits Kharkiv power plant - The Washington Post'), {
      countryCode: 'UA',
      countryCodes: ['UA'],
    });
  });

  it('does not take the primary country from a word inside a place name', () => {
    assert.deepEqual(extractStoryCountries('New Mexico wildfire spreads'), { countryCode: 'US', countryCodes: ['US'] });
  });

  it('returns null and an empty list for a title naming no country', () => {
    assert.deepEqual(extractStoryCountries('Markets rally as inflation cools'), { countryCode: null, countryCodes: [] });
  });
});

describe('relay threat summary attribution', () => {
  it('keeps the affected-country rule when it fires', () => {
    assert.deepEqual(relay.threatSummaryCountries('US strikes on Yemen condemned by Iran'), ['YE']);
    assert.deepEqual(relay.threatSummaryCountries('Houthi attack on Riyadh airport kills 12'), ['SA']);
  });

  it('recognises Saudi and Houthis after an attack verb', () => {
    assert.deepEqual(relay.matchCountryNamesInText('Coalition details attacks on Saudi infrastructure'), ['SA']);
    assert.deepEqual(relay.matchCountryNamesInText('US strikes on Houthis in Hodeidah'), ['YE']);
  });

  it('handles cardinal modifiers, skips attacker demonyms after "in", and collects multiple targets', () => {
    assert.deepEqual(
      relay.matchCountryNamesInText('US-Israeli strikes kill 13, injure 20 in southern Iran, state media reports'),
      ['IR'],
    );
    assert.deepEqual(
      relay.matchCountryNamesInText('Urgent: 10 killed in Saudi airstrike on cement factory in northern Yemen: Houthi media'),
      ['YE'],
    );
    assert.deepEqual(
      relay.matchCountryNamesInText('Houthis report 11 fatalities in Saudi airstrike on Yemen - TASS'),
      ['YE'],
    );
    assert.deepEqual(
      relay.matchCountryNamesInText('Blasts Reported In Tehran, Air Raid Sirens Blare In Tel Aviv'),
      ['IR', 'IL'],
    );
    assert.deepEqual(
      relay.matchCountryNamesInText('US launches strikes on Iran and Iraq'),
      ['IR', 'IQ'],
    );
    assert.deepEqual(
      relay.matchCountryNamesInText('Strikes hit Tehran and Tel Aviv'),
      ['IR', 'IL'],
    );
    assert.deepEqual(
      relay.matchCountryNamesInText('US strikes on Iran, Syria and southern Lebanon'),
      ['IR', 'SY', 'LB'],
    );
    assert.deepEqual(
      relay.matchCountryNamesInText('Iran launches strikes on Israel and the UK'),
      ['IL', 'GB'],
    );
    assert.deepEqual(
      relay.matchCountryNamesInText('US launches strikes on Iran and Beirut'),
      ['IR', 'LB'],
    );
    assert.deepEqual(
      relay.matchCountryNamesInText('Israel says 13 killed in Iran-backed missile attack'),
      [],
    );
    assert.deepEqual(
      relay.matchCountryNamesInText('US strikes on Yemen, Iran says'),
      ['YE'],
    );
    assert.deepEqual(
      relay.matchCountryNamesInText('Russian missiles strike Ukraine, Poland scrambles jets'),
      ['UA'],
    );
    assert.deepEqual(
      relay.matchCountryNamesInText('Israel strikes targets in Syria, Turkey condemns'),
      ['SY'],
    );
    assert.deepEqual(
      relay.matchCountryNamesInText('Israel launches strikes on Lebanon and Iran vows revenge'),
      ['LB'],
    );
    assert.deepEqual(
      relay.matchCountryNamesInText('US strikes on Yemen, Iran and Iraq condemn'),
      ['YE'],
    );
    assert.deepEqual(
      relay.matchCountryNamesInText('US strikes on Iran and Iraq, Turkey condemns'),
      ['IR', 'IQ'],
    );
    assert.deepEqual(
      relay.matchCountryNamesInText("US strikes on Yemen, Iran's military says"),
      ['YE'],
    );
    assert.deepEqual(
      relay.matchCountryNamesInText('Israel strikes targets in Syria, Iran-backed militia says'),
      ['SY'],
    );
    assert.deepEqual(
      relay.matchCountryNamesInText("US strikes on Iran and Yemen's Houthis overnight"),
      ['IR', 'YE'],
    );
    assert.deepEqual(
      relay.matchCountryNamesInText('US strikes on Iran and Iraq simultaneously'),
      ['IR', 'IQ'],
    );
    assert.deepEqual(
      relay.matchCountryNamesInText('US strikes on Yemen, Iran strongly condemns'),
      ['YE'],
    );
    assert.deepEqual(
      relay.matchCountryNamesInText('Israel confirms Iran strike in New York Times report'),
      [],
    );
    assert.deepEqual(
      relay.matchCountryNamesInText('Explosion in New York kills 5'),
      ['US'],
    );
    assert.deepEqual(
      relay.matchCountryNamesInText('US launches strikes on Iran-backed militias'),
      [],
    );
    assert.deepEqual(
      relay.matchCountryNamesInText('Israel strikes Iran-backed Hezbollah, US says'),
      ['LB'],
    );
    assert.deepEqual(
      relay.matchCountryNamesInText('US launches strikes on Iran missile sites'),
      ['IR'],
    );
    assert.deepEqual(
      relay.matchCountryNamesInText('US strikes on Iran news agency headquarters'),
      ['IR'],
    );
    assert.deepEqual(
      relay.matchCountryNamesInText('Russian strike on Ukraine post office'),
      ['UA'],
    );
    assert.deepEqual(
      relay.matchCountryNamesInText('Blast in Ukraine post office kills 2'),
      ['UA'],
    );
    assert.deepEqual(
      relay.matchCountryNamesInText('Fire in Iran news agency headquarters'),
      ['IR'],
    );
    assert.deepEqual(
      relay.matchCountryNamesInText('Bombing in Northern Ireland kills 2'),
      ['GB'],
    );
    assert.deepEqual(
      relay.matchCountryNamesInText('US warns after bombing in Northern Ireland'),
      ['GB'],
    );
    assert.deepEqual(
      relay.matchCountryNamesInText('Attacks reported in Dublin and Northern Ireland'),
      ['IE', 'GB'],
    );
    assert.deepEqual(
      relay.matchCountryNamesInText('Russian missiles hit northern district of Kyiv'),
      ['UA'],
    );
    assert.deepEqual(
      relay.matchCountryNamesInText('Russia launches strikes on southern region of Ukraine'),
      ['UA'],
    );
    assert.deepEqual(
      relay.matchCountryNamesInText('Explosion hits southern region overnight'),
      [],
    );
  });

  it('credits cities and regions worldwide when no attack verb names a country', () => {
    assert.deepEqual(relay.threatSummaryCountries('Drone strike on Dammam airport'), ['SA']);
    assert.deepEqual(relay.threatSummaryCountries('Overnight attack on Kharkiv leaves city without power'), ['UA']);
    assert.deepEqual(relay.threatSummaryCountries('Brent crude climbs as Meta shares slide'), []);
    assert.deepEqual(relay.threatSummaryCountries('Tehran seeks to punish Trump with oil price pain - The Washington Post'), ['IR']);
  });

  it('keeps headline endings that name a country', () => {
    assert.deepEqual(
      [...relay.threatSummaryCountries('Iran warns Israel — Saudi Arabia calls for restraint')].sort(),
      ['IL', 'IR', 'SA'],
    );
    assert.deepEqual([...relay.threatSummaryCountries('Peace talks resume — Ukraine and Russia')].sort(), ['RU', 'UA']);
  });

  it('reads the US and UK abbreviations but not the pronoun', () => {
    assert.deepEqual([...relay.threatSummaryCountries('US and UK agree to expand sanctions')].sort(), ['GB', 'US']);
    assert.deepEqual(relay.threatSummaryCountries('U.S. envoy lands for talks'), ['US']);
    assert.deepEqual(relay.threatSummaryCountries('Tell us what you think about the budget'), []);
    assert.deepEqual(relay.threatSummaryCountries('Public Schedule – October 19, 2026 - U.S. Department of State (.gov)'), []);
  });

  it('resolves a place phrase before a country name inside it', () => {
    assert.deepEqual(relay.threatSummaryCountries('New Mexico wildfire spreads'), ['US']);
    assert.deepEqual(extractCountryCodes('New Mexico wildfire spreads'), ['US']);
  });

  it('splits places joined by dashes or ampersands', () => {
    assert.deepEqual([...relay.threatSummaryCountries('Mosul–Aleppo road reopens')].sort(), ['IQ', 'SY']);
    assert.deepEqual([...relay.threatSummaryCountries('Kharkiv & Odesa lose power')], ['UA']);
  });

  it('falls back to every country named when no attack verb points at one', () => {
    assert.deepEqual(relay.threatSummaryCountries('Saudi Arabia intercepts missile near Red Sea oil hub'), ['SA']);
    assert.deepEqual(
      [...relay.threatSummaryCountries('Iran-backed Houthis warn of long conflict after Riyadh airport attack')].sort(),
      ['IR', 'SA', 'YE'],
    );
    assert.deepEqual(relay.threatSummaryCountries('South Sudan peace talks resume'), ['SS']);
    assert.deepEqual(relay.threatSummaryCountries('Markets rally as inflation cools'), []);
  });

  it('feeds both classify loops through the summary attribution, not the alert-routing one', () => {
    const accumulations = [...RELAY_SOURCE.matchAll(/for \(const code of (\w+)\(([^)]*)\)\) \{\s*if \(!byCountry\[code\]\)/g)];
    assert.equal(accumulations.length, 2, 'cached-hit and fresh-classification loops');
    for (const [, fn] of accumulations) assert.equal(fn, 'threatSummaryCountries');
  });
});

describe('primary news country for alert tiers (#10873)', () => {
  const policy = createRequire(import.meta.url)('../scripts/lib/notification-publish-policy.cjs');
  const primary = (title) => policy.resolvePrimaryNewsCountryCode(
    title,
    relay.countriesNamedInHeadline(title),
    relay.matchCountryNamesInText(title),
  );

  it('keeps single-country headlines attributed to that country', () => {
    assert.equal(primary('Ukraine declares an emergency'), 'UA');
    assert.equal(primary('Under siege, Ukraine uses F-16s to shoot down drones - The New York Times'), 'UA');
  });

  it('falls back to the single affected target country on cross-border strike headlines', () => {
    assert.equal(primary('Russia attacks Ukraine'), 'UA');
    assert.equal(primary('Israel and US reportedly conducting joint strikes against multiple targets in Iran'), 'IR');
    assert.equal(primary('US-Israeli strikes kill 13, injure 20 in southern Iran, state media reports'), 'IR');
    assert.equal(primary('Urgent: 10 killed in Saudi airstrike on cement factory in northern Yemen: Houthi media'), 'YE');
    assert.equal(primary('Iranian state media reports explosions in Tehran and Mashhad as US-Iran tensions ratchet up'), 'IR');
    assert.equal(primary('US strikes on Yemen, Iran says'), 'YE');
    assert.equal(primary('Russian missiles strike Ukraine, Poland scrambles jets'), 'UA');
    assert.equal(primary('Israel strikes targets in Syria, Turkey condemns'), 'SY');
    assert.equal(primary('Israel launches strikes on Lebanon and Iran vows revenge'), 'LB');
    assert.equal(primary('Israel strikes Iran-backed Hezbollah, US says'), 'LB');
    assert.equal(primary('US launches strikes on Iran missile sites'), 'IR');
    assert.equal(primary('US strikes on Iran news agency headquarters'), 'IR');
    assert.equal(primary('Russian strike on Ukraine post office'), 'UA');
    assert.equal(primary('Bombing in Northern Ireland kills 2'), 'GB');
    assert.equal(primary('US warns after bombing in Northern Ireland'), 'GB');
    assert.equal(primary('Russian missiles hit northern district of Kyiv'), 'UA');
    assert.equal(primary('Russia launches strikes on southern region of Ukraine'), 'UA');
  });

  it('keeps multi-country non-targeted, dual-target, and roundup headlines unattributed (global bar)', () => {
    assert.equal(primary('Iran warns Israel — Saudi Arabia calls for restraint'), undefined);
    assert.equal(primary('US and UK agree to expand sanctions'), undefined);
    assert.equal(primary('Israel says 13 killed in Iran-backed missile attack'), undefined);
    assert.equal(primary('US launches strikes on Iran-backed militias'), undefined);
    assert.equal(primary('Israel confirms Iran strike in New York Times report'), undefined);
    assert.equal(primary('US strikes on Iran and Iraq simultaneously'), undefined);
    assert.equal(primary('Blasts Reported In Tehran, Air Raid Sirens Blare In Tel Aviv'), undefined);
    assert.equal(primary('US launches strikes on Iran and Iraq'), undefined);
    assert.equal(primary('Iran launches strikes on Israel and the UK'), undefined);
    assert.equal(primary('US launches strikes on Iran and Beirut'), undefined);
    assert.equal(primary('Strikes hit Tehran and Tel Aviv'), undefined);
    assert.equal(primary('US strikes on Iran, Syria and southern Lebanon'), undefined);
    assert.equal(primary('US strikes on Iran and Iraq, Turkey condemns'), undefined);
    assert.equal(primary('US strikes Iran; air raid sirens in Tel Aviv'), undefined);
    assert.equal(primary('Israeli strikes kill 14 Palestinians, and other Mideast news'), undefined);
    assert.equal(primary('Middle East crisis live: Trump says US conducted major strikes on Iran'), undefined);
  });

  it('routes primaryCountryCode through resolvePrimaryNewsCountryCode in the rss publisher', () => {
    assert.match(RELAY_SOURCE, /resolvePrimaryNewsCountryCode\(title, countriesNamedInHeadline\(title\), titleCountryCodes\)/);
  });
});
