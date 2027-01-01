import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { tokenizeForMatch, matchKeyword, matchesAnyKeyword, findMatchingKeywords } from '../src/utils/keyword-match.ts';
import { getGeoHubById, inferGeoHubsFromTitle } from '../src/services/geo-hub-index.ts';

// --- Tokenizer tests ---

describe('tokenizeForMatch', () => {
  it('splits on whitespace and lowercases', () => {
    const t = tokenizeForMatch('Assad Forces Advance');
    assert.ok(t.words.has('assad'));
    assert.ok(t.words.has('forces'));
    assert.ok(t.words.has('advance'));
    assert.deepStrictEqual(t.ordered, ['assad', 'forces', 'advance']);
  });

  it('stays fast on a long run of punctuation inside a word', () => {
    const start = performance.now();
    const t = tokenizeForMatch(`a${'!'.repeat(100_000)}b`);
    assert.deepStrictEqual(t.ordered, ['a', 'b']);
    assert.ok(performance.now() - start < 1_000); // about 5 s when trimming was quadratic
  });

  it('strips leading/trailing punctuation', () => {
    const t = tokenizeForMatch('"Syria!" (conflict)');
    assert.ok(t.words.has('syria'));
    assert.ok(t.words.has('conflict'));
    assert.ok(!t.words.has('"syria!"'));
  });

  it('decomposes possessives', () => {
    const t = tokenizeForMatch("Assad's forces");
    assert.ok(t.words.has("assad's"));
    assert.ok(t.words.has('assad'));
    assert.ok(t.words.has('s'));
    assert.ok(t.words.has('forces'));
  });

  it('decomposes hyphenated words', () => {
    const t = tokenizeForMatch('al-Sham fighters');
    assert.ok(t.words.has('al-sham'));
    assert.ok(t.words.has('al'));
    assert.ok(t.words.has('sham'));
  });

  it('handles empty input', () => {
    const t = tokenizeForMatch('');
    assert.strictEqual(t.words.size, 0);
    assert.strictEqual(t.ordered.length, 0);
  });

  it('handles punctuation-only tokens', () => {
    const t = tokenizeForMatch('--- *** !!!');
    assert.strictEqual(t.words.size, 0);
    assert.strictEqual(t.ordered.length, 0);
  });

  it('collapses dotted initialisms without altering single initials or hostnames', () => {
    assert.ok(matchKeyword(tokenizeForMatch('Drones spotted over U.K. airbase'), 'uk'));
    assert.ok(matchKeyword(tokenizeForMatch("U.K.'s airbase stays on alert"), 'uk'));
    assert.ok(matchKeyword(tokenizeForMatch('U.A.E. and E.U. sign U.S.A. deal'), 'uae'));
    assert.ok(matchKeyword(tokenizeForMatch('U.A.E. and E.U. sign U.S.A. deal'), 'eu'));
    assert.ok(matchKeyword(tokenizeForMatch('U.A.E. and E.U. sign U.S.A. deal'), 'usa'));
    assert.ok(matchKeyword(tokenizeForMatch('U.S./U.K. joint patrol'), 'us'));
    assert.ok(matchKeyword(tokenizeForMatch('U.S./U.K. joint patrol'), 'uk'));

    const usSudan = tokenizeForMatch('U.S. Sudan sanctions target military leaders');
    assert.deepStrictEqual(usSudan.ordered.slice(0, 2), ['us', 'sudan']);
    assert.ok(matchKeyword(usSudan, 'us'));

    const sSudan = tokenizeForMatch('S. Sudan rebels attack Juba');
    assert.deepStrictEqual(sSudan.ordered.slice(0, 2), ['s', 'sudan']);

    const nonInitials = tokenizeForMatch('Check example.org and a.b.c and foo.u.s.');
    assert.ok(!matchKeyword(nonInitials, 'us'));
    assert.ok(!matchKeyword(nonInitials, 'ab'));

    const start = performance.now();
    tokenizeForMatch('a.'.repeat(50_000));
    assert.ok(performance.now() - start < 1_000);
  });
});

// --- False positive prevention ---

describe('false positive prevention', () => {
  it('"ambassador" does NOT match "assad"', () => {
    const t = tokenizeForMatch('French Ambassador outlines new strategy');
    assert.ok(!matchKeyword(t, 'assad'));
  });

  it('"rights" does NOT match "hts"', () => {
    const t = tokenizeForMatch('Human rights groups condemn violence');
    assert.ok(!matchKeyword(t, 'hts'));
  });

  it('"Ukrainian" does NOT match "iran"', () => {
    const t = tokenizeForMatch('Ukrainian forces push forward');
    assert.ok(!matchKeyword(t, 'iran'));
  });

  it('"focus" does NOT match "us"', () => {
    const t = tokenizeForMatch('Leaders focus on economy');
    assert.ok(!matchKeyword(t, 'us'));
  });

  it('"housing" does NOT match "house"', () => {
    const t = tokenizeForMatch('Housing prices rise sharply');
    assert.ok(!matchKeyword(t, 'house'));
  });

  it('"warehouse" does NOT match "house"', () => {
    const t = tokenizeForMatch('Amazon warehouse workers strike');
    assert.ok(!matchKeyword(t, 'house'));
  });

  it('"discuss" does NOT match "us"', () => {
    const t = tokenizeForMatch('Leaders discuss trade policy');
    assert.ok(!matchKeyword(t, 'us'));
  });

  it('"bushfire" does NOT match "us"', () => {
    const t = tokenizeForMatch('Bushfire threatens suburbs');
    assert.ok(!matchKeyword(t, 'us'));
  });

  it('"Thailand" does NOT match "ai"', () => {
    const t = tokenizeForMatch('Thailand exports surge');
    assert.ok(!matchKeyword(t, 'ai'));
  });
});

// --- True positive preservation ---

describe('true positive preservation', () => {
  it('"Assad regime forces" matches "assad"', () => {
    const t = tokenizeForMatch('Assad regime forces advance in Idlib');
    assert.ok(matchKeyword(t, 'assad'));
  });

  it('"HTS forces advance" matches "hts"', () => {
    const t = tokenizeForMatch('HTS forces advance in northern Syria');
    assert.ok(matchKeyword(t, 'hts'));
  });

  it('"Iran sanctions" matches "iran"', () => {
    const t = tokenizeForMatch('Iran sanctions lifted after talks');
    assert.ok(matchKeyword(t, 'iran'));
  });

  it('"US announces" matches "us"', () => {
    const t = tokenizeForMatch('US announces new trade deal');
    assert.ok(matchKeyword(t, 'us'));
  });

  it('"The House voted" matches "house"', () => {
    const t = tokenizeForMatch('The House voted on the bill');
    assert.ok(matchKeyword(t, 'house'));
  });
});

// --- Possessives ---

describe('possessive matching', () => {
  it('"Assad\'s forces" matches "assad"', () => {
    const t = tokenizeForMatch("Assad's forces advance");
    assert.ok(matchKeyword(t, 'assad'));
  });

  it('"Iran\'s nuclear program" matches "iran"', () => {
    const t = tokenizeForMatch("Iran's nuclear program concerns grow");
    assert.ok(matchKeyword(t, 'iran'));
  });

  it('"Putin\'s war" matches "putin"', () => {
    const t = tokenizeForMatch("Putin's war strategy shifts");
    assert.ok(matchKeyword(t, 'putin'));
  });

  it('"China\'s economy" matches "china"', () => {
    const t = tokenizeForMatch("China's economy slows further");
    assert.ok(matchKeyword(t, 'china'));
  });
});

// --- Inflection / suffix matching (plurals, demonyms) ---

describe('inflection suffix matching', () => {
  it('"houthis" matches keyword "houthi" (plural -s)', () => {
    const t = tokenizeForMatch('Houthis attack Red Sea shipping');
    assert.ok(matchKeyword(t, 'houthi'));
  });

  it('"missiles" matches keyword "missile" (plural -s)', () => {
    const t = tokenizeForMatch('Missiles launched from Yemen');
    assert.ok(matchKeyword(t, 'missile'));
  });

  it('"drones" matches keyword "drone" (plural -s)', () => {
    const t = tokenizeForMatch('Drones spotted over base');
    assert.ok(matchKeyword(t, 'drone'));
  });

  it('"Ukrainian" matches keyword "ukraine" (demonym -ian)', () => {
    const t = tokenizeForMatch('Ukrainian forces push forward');
    assert.ok(matchKeyword(t, 'ukraine'));
  });

  it('"Iranian" matches keyword "iran" (demonym -ian)', () => {
    const t = tokenizeForMatch('Iranian senate debates sanctions');
    assert.ok(matchKeyword(t, 'iran'));
  });

  it('"Israeli" matches keyword "israel" (demonym -i)', () => {
    const t = tokenizeForMatch('Israeli military conducts operation');
    assert.ok(matchKeyword(t, 'israel'));
  });

  it('"Russian" matches keyword "russia" (demonym -n)', () => {
    const t = tokenizeForMatch('Russian forces advance');
    assert.ok(matchKeyword(t, 'russia'));
  });

  it('"Taiwanese" matches keyword "taiwan" (demonym -ese)', () => {
    const t = tokenizeForMatch('Taiwanese military drills begin');
    assert.ok(matchKeyword(t, 'taiwan'));
  });

  it('suffix matching does NOT cause false positives for unrelated words', () => {
    const t = tokenizeForMatch('The situation worsens dramatically');
    assert.ok(!matchKeyword(t, 'situ'));
    assert.ok(!matchKeyword(t, 'drama'));
  });

  it('"Iranians" matches keyword "iran" (plural demonym -ians)', () => {
    assert.ok(matchKeyword(tokenizeForMatch('Iranians protest in Tehran'), 'iran'));
  });

  it('"Ukrainians" matches keyword "ukraine" (plural demonym -ians with e-drop)', () => {
    assert.ok(matchKeyword(tokenizeForMatch('Ukrainians seek aid'), 'ukraine'));
  });

  it('"Russians" matches keyword "russia" (plural demonym -ns)', () => {
    assert.ok(matchKeyword(tokenizeForMatch('Russians advance on front'), 'russia'));
  });

  it('"Israelis" matches keyword "israel" (plural demonym -is)', () => {
    assert.ok(matchKeyword(tokenizeForMatch('Israelis evacuate border towns'), 'israel'));
  });

  it('short keywords (<4 chars) do NOT suffix-match', () => {
    assert.ok(!matchKeyword(tokenizeForMatch('AIS signals disrupted'), 'ai'));
    assert.ok(!matchKeyword(tokenizeForMatch('Russia uses drones'), 'us'));
    assert.ok(!matchKeyword(tokenizeForMatch('The bus arrived'), 'bu'));
  });

  it('short keywords still exact-match', () => {
    assert.ok(matchKeyword(tokenizeForMatch('AI revolution continues'), 'ai'));
    assert.ok(matchKeyword(tokenizeForMatch('US announces deal'), 'us'));
    assert.ok(matchKeyword(tokenizeForMatch('HTS forces advance'), 'hts'));
  });
});

// --- Multi-word phrases ---

describe('multi-word phrase matching', () => {
  it('"White House announces" matches "white house"', () => {
    const t = tokenizeForMatch('White House announces new policy');
    assert.ok(matchKeyword(t, 'white house'));
  });

  it('"The house is painted white" does NOT match "white house"', () => {
    const t = tokenizeForMatch('The house is painted white');
    assert.ok(!matchKeyword(t, 'white house'));
  });

  it('"supreme court" matches multi-word', () => {
    const t = tokenizeForMatch('Supreme Court rules on case');
    assert.ok(matchKeyword(t, 'supreme court'));
  });

  it('"silicon valley" matches multi-word', () => {
    const t = tokenizeForMatch('Silicon Valley startups surge');
    assert.ok(matchKeyword(t, 'silicon valley'));
  });

  it('"South Korean" matches "south korea" (multi-word demonym)', () => {
    const t = tokenizeForMatch('South Korean military drills continue');
    assert.ok(matchKeyword(t, 'south korea'));
  });

  it('"North Korean" matches "north korea" (multi-word demonym)', () => {
    const t = tokenizeForMatch('North Korean missile launch detected');
    assert.ok(matchKeyword(t, 'north korea'));
  });

  it('"South Koreans" matches "south korea" (multi-word plural demonym)', () => {
    const t = tokenizeForMatch('South Koreans vote in election');
    assert.ok(matchKeyword(t, 'south korea'));
  });

  it('"tech layoffs" matches multi-word', () => {
    const t = tokenizeForMatch('Tech layoffs hit record numbers');
    assert.ok(matchKeyword(t, 'tech layoffs'));
  });
});

// --- DC keywords cleanup ---

describe('DC keywords (cleaned)', () => {
  const dcKeywords = getGeoHubById('washington')?.keywords;

  it('"Housing market crashes" does NOT match any DC keyword', () => {
    assert.ok(dcKeywords);
    const t = tokenizeForMatch('Housing market crashes nationwide');
    assert.ok(!matchesAnyKeyword(t, dcKeywords));
  });

  it('"White House announces budget" DOES match DC', () => {
    assert.ok(dcKeywords);
    const t = tokenizeForMatch('White House announces budget cuts');
    assert.ok(matchesAnyKeyword(t, dcKeywords));
  });

  it('"Congress passes bill" DOES match DC', () => {
    assert.ok(dcKeywords);
    const t = tokenizeForMatch('Congress passes new spending bill');
    assert.ok(matchesAnyKeyword(t, dcKeywords));
  });
});

// --- Integration: hub matching end-to-end ---

describe('integration: hub keyword matching', () => {
  const damascusKeywords = ['syria', 'damascus', 'assad', 'syrian', 'hts'];

  it('matches Damascus for Syrian conflict news', () => {
    const t = tokenizeForMatch("Assad's forces clash with HTS near Damascus");
    const matched = findMatchingKeywords(t, damascusKeywords);
    assert.ok(matched.length >= 2);
    assert.ok(matched.includes('assad'));
    assert.ok(matched.includes('hts'));
    assert.ok(matched.includes('damascus'));
  });

  it('does NOT match Damascus for "ambassador rights" headline', () => {
    const t = tokenizeForMatch('French Ambassador discusses human rights in Geneva');
    const matched = findMatchingKeywords(t, damascusKeywords);
    assert.strictEqual(matched.length, 0);
  });

  it('matches Damascus for "Syrian" as standalone word', () => {
    const t = tokenizeForMatch('Syrian refugees seek asylum');
    const matched = findMatchingKeywords(t, damascusKeywords);
    assert.ok(matched.includes('syrian'));
  });

  it('matches conflict zone keywords with plural forms', () => {
    const redSeaKeywords = ['houthi', 'red sea', 'yemen', 'missile', 'drone', 'ship'];
    const t = tokenizeForMatch('Houthis launch missiles at ships in Red Sea');
    const matched = findMatchingKeywords(t, redSeaKeywords);
    assert.ok(matched.includes('houthi'));
    assert.ok(matched.includes('missile'));
    assert.ok(matched.includes('ship'));
    assert.ok(matched.includes('red sea'));
  });
});

// --- matchesAnyKeyword ---

describe('matchesAnyKeyword', () => {
  it('returns true when any keyword matches', () => {
    const t = tokenizeForMatch('Pentagon releases new report');
    assert.ok(matchesAnyKeyword(t, ['pentagon', 'white house']));
  });

  it('returns false when no keyword matches', () => {
    const t = tokenizeForMatch('Local farmer wins award');
    assert.ok(!matchesAnyKeyword(t, ['pentagon', 'white house']));
  });
});

// --- findMatchingKeywords ---

describe('findMatchingKeywords', () => {
  it('returns all matching keywords', () => {
    const t = tokenizeForMatch('Trump meets with CIA director at Pentagon');
    const matched = findMatchingKeywords(t, ['trump', 'cia', 'pentagon', 'nsa']);
    assert.deepStrictEqual(matched.sort(), ['cia', 'pentagon', 'trump']);
  });

  it('returns empty array when nothing matches', () => {
    const t = tokenizeForMatch('Weather forecast looks sunny');
    const matched = findMatchingKeywords(t, ['trump', 'cia', 'pentagon']);
    assert.strictEqual(matched.length, 0);
  });
});

// --- Edge cases ---

describe('edge cases', () => {
  it('empty keyword returns false', () => {
    const t = tokenizeForMatch('Some title');
    assert.ok(!matchKeyword(t, ''));
    assert.ok(!matchKeyword(t, '   '));
  });

  it('numbers in tokens work', () => {
    const t = tokenizeForMatch('F-35 crashes in test flight');
    assert.ok(t.words.has('f-35'));
    assert.ok(t.words.has('35'));
    assert.ok(t.words.has('f'));
  });

  it('case insensitive matching', () => {
    const t = tokenizeForMatch('IRAN LAUNCHES MISSILE');
    assert.ok(matchKeyword(t, 'iran'));
    assert.ok(matchKeyword(t, 'IRAN'));
    assert.ok(matchKeyword(t, 'Iran'));
  });
});

// --- Issue #9706: hyphens, diacritics, non-Latin scripts ---

describe('unicode and compound tokens (#9706)', () => {
  const m = (title: string, kw: string) => matchKeyword(tokenizeForMatch(title), kw);

  it('hyphenated headline matches phrase keyword', () => {
    assert.ok(m('North-Korea launches missile', 'north korea'));
    assert.ok(m('North Korea launches missile', 'north-korea'));
    assert.ok(m('Al-Shabaab attack in Mogadishu', 'al-shabaab'));
  });

  it('diacritics fold in both directions', () => {
    assert.ok(m('Café bombing', 'cafe'));
    assert.ok(m('Turkiye responds', 'türkiye'));
    assert.ok(m('Türkiye responds', 'turkiye'));
    assert.ok(m('Türkiye responds', 'türkiye'));
    assert.ok(m('Protests in São Tomé', 'sao tome'));
    assert.ok(m('Protests in Sao Tome', 'são tomé'));
    assert.ok(m('Curaçao refinery fire', 'curacao'));
    assert.ok(m('Storm hits Réunion', 'reunion'));
  });

  it('non-Latin scripts tokenize and match', () => {
    const t = tokenizeForMatch('إيران تطلق صاروخا');
    assert.ok(t.ordered.length === 3);
    assert.ok(m('إيران تطلق صاروخا', 'إيران'));
    assert.ok(m('Москва заявила о ракетах', 'москва'));
    assert.ok(m('МОСКВА заявила', 'Москва'));
  });

  it('curly apostrophe possessive', () => {
    assert.ok(m('Assad\u2019s forces advance', 'assad'));
    assert.ok(m("Assad's forces advance", 'assad forces'));
  });

  it('matches identical phrase keywords with apostrophes and possessives', () => {
    assert.ok(m("Assad's forces advance", "assad's forces"));
    assert.ok(m('Assad\u2019s forces advance', "assad's forces"));
    assert.ok(m("Cote d'Ivoire holds elections", "cote d'ivoire"));
    assert.ok(m('Côte d’Ivoire holds elections', "cote d'ivoire"));
    assert.ok(m("Assad's forces advance", "assad's"));
    assert.ok(m("Cote d'Ivoire holds elections", "d'ivoire"));
  });

  it('preserves meaningful marks in non-Latin words', () => {
    assert.ok(m('काला', 'काला'));
    assert.ok(!m('काला', 'कल'));
    assert.ok(!m('कल', 'काला'));
    assert.ok(m('काला सागर', 'काला सागर'));
    assert.ok(m('কি', 'কি'));
    assert.ok(!m('কি', 'ক'));
    assert.ok(m('й', 'и\u0306'));
    assert.ok(!m('й', 'и'));
  });

  it('matches curated geo hubs through the title inference path', () => {
    const fixtures = [
      { title: 'North-Korea launches missile', hubId: 'pyongyang' },
      { title: 'Élysée announces new talks', hubId: 'paris' },
    ];
    for (const { title, hubId } of fixtures) {
      assert.ok(inferGeoHubsFromTitle(title).some(match => match.hubId === hubId), title);
    }
    assert.ok(!inferGeoHubsFromTitle('Ambassador discusses warehouse rights').some(match => match.hubId === 'damascus'));
  });

  it('keeps North Korean headlines off the Seoul hub', () => {
    const hubIds = (title: string) => inferGeoHubsFromTitle(title).map(match => match.hubId);
    const northKorean = hubIds('North Korean missile lands in sea');
    assert.ok(northKorean.includes('pyongyang'));
    assert.ok(!northKorean.includes('seoul'));
    assert.ok(hubIds('South Korean president visits Washington').includes('seoul'));
    assert.ok(hubIds('South Koreans vote in snap election').includes('seoul'));
    assert.ok(hubIds('Seoul stocks fall').includes('seoul'));
  });

  it('false-positive guards hold', () => {
    assert.ok(!m('Ambassador meets officials', 'assad'));
    assert.ok(!m('Warehouse fire downtown', 'house'));
    assert.ok(!m('Ambassadors meet', 'assad'));
  });
});
