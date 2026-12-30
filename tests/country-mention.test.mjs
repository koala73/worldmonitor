import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  CODE_TOKEN_ALLOWLIST,
  countryDisplayName,
  countryMentionTerms,
  localizedCountryNames,
  mentionsCountry,
  mentionsLocalizedCountry,
  normalizeMentionText,
} from '../shared/country-mention.js';

const mentions = (code, text) => mentionsCountry(text, countryMentionTerms(code));

// The one matcher behind the server's shared brief grounding, the MCP
// get_country_brief tool and the crawlable-corpus freeze (#7748). Every case
// below is a shape seen in a real digest or a real frozen brief.
describe('country mention matcher', () => {
  it('matches display names on word boundaries, case-insensitively', () => {
    assert.equal(mentions('NO', 'Norway boosts energy exports'), true);
    assert.equal(mentions('NO', 'norway boosts energy exports'), true);
    assert.equal(mentions('IN', 'shipment from Indiana port'), false, '"india" inside "Indiana" is not India');
    assert.equal(mentions('OM', 'Roman ruins reopen'), false, '"oman" inside "Roman" is not Oman');
    assert.equal(mentions('ML', 'Somalia drought worsens'), false, '"mali" inside "Somalia" is not Mali');
  });

  it('never treats a bare ISO code as a country unless it is on the allowlist', () => {
    assert.deepEqual([...CODE_TOKEN_ALLOWLIST], ['US']);
    assert.equal(mentions('US', 'US announces sanctions package'), true);
    assert.equal(mentions('US', 'tell us more about the plan'), false);
    // Contaminations the code-token matcher published on live country pages.
    assert.equal(mentions('AU', 'Sudanese anti-war forces reject AU backing for El Burhan dialogue'), false);
    assert.equal(mentions('ET', 'ChatGPT, Grok and Claude all went down at 2pm ET'), false);
    assert.equal(mentions('CM', "Punjab faces greater threat from other provinces: CM Maryam"), false);
    assert.equal(mentions('GM', 'GM vs. Ford: a century-old rivalry'), false);
    assert.equal(mentions('TV', 'TV ratings slump'), false);
    assert.equal(mentions('IN', 'Rally IN Europe ends'), false);
    assert.equal(mentions('NO', 'NO deal reached in talks'), false);
    assert.equal(mentions('AT', 'Explosion AT refinery injures three'), false);
  });

  it('reaches countries through aliases the display name misses', () => {
    assert.equal(mentions('GB', 'UK inflation cools'), true);
    assert.equal(mentions('GB', 'Britain and the EU reset ties'), true);
    assert.equal(mentions('AE', 'UAE hosts climate summit'), true);
    assert.equal(mentions('TR', 'Türkiye raises rates'), true);
    assert.equal(mentions('TR', 'Turkey raises rates'), true);
    assert.equal(mentions('CI', 'Côte d’Ivoire cocoa exports rise'), true);
    assert.equal(mentions('CI', "Cote d'Ivoire cocoa exports rise"), true);
    assert.equal(mentions('CI', 'Ivory Coast cocoa exports rise'), true);
    assert.equal(mentions('MM', 'Myanmar junta extends emergency'), true, 'ICU says "Myanmar (Burma)"');
    assert.equal(mentions('MM', 'Burma sanctions renewed'), true);
    assert.equal(mentions('CD', 'DR Congo fighting displaces thousands'), true, 'ICU says "Congo - Kinshasa"');
    assert.equal(mentions('CD', 'DRC signs minerals deal'), true);
    assert.equal(mentions('PS', 'Gaza ceasefire talks resume'), true);
    assert.equal(mentions('BA', 'Bosnia election dispute'), true, 'ICU says "Bosnia & Herzegovina"');
    assert.equal(mentions('TT', 'Trinidad gas deal signed'), true);
    assert.equal(mentions('US', 'U.S. Treasury yields climb'), true);
  });

  it('matches demonyms case-sensitively', () => {
    assert.equal(mentions('KZ', 'Kazakh elections: another stage of modernization'), true);
    assert.equal(mentions('LT', 'Lithuanian parliament speaker urges contacts'), true);
    assert.equal(mentions('SD', 'Sudanese anti-war forces reject dialogue'), true);
    assert.equal(mentions('ET', 'Ethiopian Airlines adds routes'), true);
    assert.equal(mentions('PL', 'Polish parliament votes on budget'), true);
    assert.equal(mentions('PL', 'How to polish the silverware'), false, 'lowercase "polish" is a verb');
    assert.equal(mentions('TH', 'Thai baht steadies'), true);
    assert.equal(mentions('TH', 'best thai restaurants'), false, 'lowercase "thai" is a cuisine');
  });

  it('removes exclusion phrases before the name match', () => {
    assert.equal(mentions('SD', 'South Sudan peace talks resume'), false);
    assert.equal(mentions('SS', 'South Sudan peace talks resume'), true);
    assert.equal(mentions('SD', 'Sudan and South Sudan reopen border'), true, 'a genuine Sudan mention survives the exclusion');
    assert.equal(mentions('GN', 'Papua New Guinea quake kills dozens'), false);
    assert.equal(mentions('GN', 'Equatorial Guinea oil output falls'), false);
    assert.equal(mentions('GN', 'Guinea-Bissau coup attempt foiled'), false, 'the hyphenated spelling is scrubbed too');
    assert.equal(mentions('GW', 'Guinea-Bissau coup attempt foiled'), true);
    assert.equal(mentions('GN', 'Guinea junta sets election date'), true);
    assert.equal(mentions('KR', "Democratic People's Republic of Korea tests missile"), false, '"republic of korea" sits inside the DPRK name');
    assert.equal(mentions('KP', "Democratic People's Republic of Korea tests missile"), true);
    assert.equal(mentions('KR', 'Republic of Korea hosts summit'), true);
    assert.equal(mentions('PG', 'Papua New Guinea quake kills dozens'), true);
    assert.equal(mentions('IE', 'Northern Ireland assembly returns'), false);
    assert.equal(mentions('IE', 'Northern Irish parties resume talks'), false, 'the exclusion covers the demonym path too');
    assert.equal(mentions('IE', 'Ireland budget surplus grows'), true);
    assert.equal(mentions('SD', 'South Sudanese forces regroup near Juba'), false, '"South Sudanese" must not reach "Sudanese"');
    assert.equal(mentions('SS', 'South Sudanese forces regroup near Juba'), true);
    assert.equal(mentions('MX', 'New Mexico wildfire spreads'), false);
    assert.equal(mentions('NE', 'Niger State killings: 35 dead in reprisals'), false, 'Niger State is in Nigeria');
    assert.equal(mentions('NE', 'Niger Delta oil spill spreads'), false, 'the Niger Delta is in Nigeria');
    assert.equal(mentions('NE', 'Niger junta extends transition'), true);
    assert.equal(mentions('NE', 'Niger states it will reopen the border'), true, 'an exclusion must not swallow a longer word');
    assert.equal(mentions('NE', 'Niger deltas of opinion widen'), true);
    assert.equal(mentions('GN', 'Guinea-Bissauan president wins election'), false, 'prefix exclusions still cover a longer word');
    assert.equal(mentions('WS', 'American Samoa storm damage'), false);
    assert.equal(mentions('IN', 'Indian Ocean tsunami warning lifted'), false);
    assert.equal(mentions('FR', 'French Open final draws record crowd'), false);
    assert.equal(mentions('GB', 'British Columbia wildfires spread'), false);
    assert.equal(mentions('NL', 'Holland America cruise rerouted'), false);
    assert.equal(mentions('FR', 'French regulator opens inquiry'), true);
    assert.equal(mentions('CG', 'Democratic Republic of the Congo election delayed'), false, '"republic of the congo" sits inside the DRC name');
    assert.equal(mentions('CD', 'Democratic Republic of the Congo election delayed'), true);
    assert.equal(mentions('CG', 'Republic of the Congo election delayed'), true);
    assert.equal(mentions('CG', 'Brazzaville and Kinshasa: the two Congos'), false, 'bare "Congo" belongs to neither');
  });

  it('keeps Turks and Caicos reporting out of Turkey grounding', () => {
    const title = 'Turks and Caicos announces budget';
    assert.equal(mentions('TR', title), false);
    assert.equal(mentions('TC', title), true);
    assert.equal(mentions('TR', 'Turks and Caicos signs agreement with Turkey'), true);
    assert.equal(mentions('TR', 'Turks vote in national election'), true);
  });

  it('keeps Niger and Nigeria apart', () => {
    assert.equal(mentions('NE', 'Nigeria swears in new president'), false);
    assert.equal(mentions('NG', 'Niger coup leaders meet ECOWAS'), false);
    assert.equal(mentions('NE', 'Nigerien junta expels envoy'), true);
    assert.equal(mentions('NG', 'Nigerian naira slides'), true);
  });

  // Titles from the crawlable pulse snapshots (#11189).
  it('drops people, food and places that share a weak country name', () => {
    assert.equal(mentions('TR', 'Poland reports bird flu outbreak on turkey farm - Reuters'), false);
    assert.equal(mentions('JO', 'Bulls beat Cavaliers 122-108 behind Jordan Hawkins’ 19 points and 63 off the bench'), false);
    assert.equal(mentions('JO', 'Jordan Bardella affirme qu\'"à sa connaissance" personne au RN n\'a bénéficié de fuites'), false);
    assert.equal(mentions('JO', '«Il est là pour mettre les macronistes dans des valises» : Jordan Bardella dépeint David Lisnard'), false);
    assert.equal(mentions('JO', 'Exclusive: Rep. Jim Jordan Lays Out How Republicans Can Win the Midterms'), false);
    assert.equal(mentions('TD', "Gulfport Fire Department announces Chad Asher's promotion to battalion chief"), false);
    assert.equal(mentions('TD', "Chad Bianco's security detail cost taxpayers millions — Ritz-Carlton rooms and a $665 steak dinner"), false);
    assert.equal(mentions('TD', "Triple H 'addressed the Shorty G thing' before Chad Gable re-signed with WWE"), false);
    assert.equal(mentions('TD', 'DeFi Development closes Strategy-style $11 million CHAD offering to grow Solana treasury'), false);
    assert.equal(mentions('NE', 'Obi Meets Niger State Residents, Urges Nigerians To Turn Out For 2027 Elections'), false);
    assert.equal(mentions('JO', 'Jim  Jordan speaks'), false, 'a double space still joins a two-word name');
    assert.equal(mentions('JO', 'Jordan\tHawkins scores'), false, 'a tab still joins a two-word name');
    assert.equal(mentions('JO', "'Michael Jordan of Mathematics' Terence Tao handicaps end of civilization on 'The Daily Show'"), false, 'a leading quote does not break a two-word person name');
    assert.equal(mentions('JO', 'Austin Butler and Michael B. Jordan Are Already Our 2028 Crushes'), false, 'a middle initial before the surname still marks a person');
    assert.equal(mentions('TD', "Karen Hunter and Chad O. Jackson Interview: An Example of Black Gatekeeping and What's Wrong With Modern Black Journalism"), false, 'a middle initial after the first name still marks a person');
    assert.equal(mentions('TD', "CONGRATS! Chad Banks named KY3's first Teacher of the Year"), false, 'sentence-case surname must not pass as a title-case country noun');
  });

  it('keeps title-case country headlines for first-name countries without admitting people or products', () => {
    assert.equal(mentions('JO', 'Jordan Executes Three Men Over Church Attack'), true);
    assert.equal(mentions('JO', 'Jordan Calls for U.N. Vote on Refugee Funding'), true, 'abbreviations like U.N. must not split the title-case window');
    assert.equal(mentions('JO', 'New Travel Advisory Issued For Jordan'), true, 'title-case "For Jordan" at clause end is the country');
    assert.equal(mentions('JO', 'Jordan Water Project Points to a Different Model of Foreign Assistance'), true);
    assert.equal(
      mentions('JO', 'Jordan Water Project Points to a Different Model of Foreign Assistance The project will provide clean water to millions of people.'),
      true,
      'a sentence-case snippet after a title-case headline must not hide the country mention',
    );
    assert.equal(
      mentions('JO', 'Jordan Water Project Points to a Different Model of Foreign Assistance\nThe project will provide clean water to millions of people.'),
      true,
    );
    assert.equal(mentions('JO', 'Death Toll Rises After Attack In Jordan'), true);
    assert.equal(mentions('TD', '50 French Troops Arrive In Chad'), true);
    assert.equal(mentions('TD', 'Chad Army Accused Of Torture In Gold-Rich Area'), true);
    assert.equal(mentions('TD', 'Situation report on the crisis in Chad (May 2026)'), true, 'a parenthetical date after the country is not a surname');
    assert.equal(mentions('JO', 'Michael Jordan Started a TV Arms Race. The Stockpiles Are Shrinking.'), false);
    assert.equal(mentions('JO', "Jordan Brand's Phoenix All-Star 2027 Collection Remembers '95 Jerseys"), false);
    assert.equal(mentions('JO', 'General Hospital Spoilers: Curtis Relies On Jordan To Save Portia'), false, 'a person between two title-case prepositions is not the country');
    assert.equal(mentions('TD', "'Chad Powers' Renewed for Third and Final Season at Hulu"), false);
    assert.equal(mentions('TD', 'Chad Patrick Has Something to Prove'), false);
  });

  it('reads a first-name country after a place preposition, in any headline case', () => {
    assert.equal(mentions('JO', 'In Jordan, floods force evacuations'), true);
    assert.equal(mentions('JO', '"In Jordan, floods force evacuations"'), true, 'a leading quote does not hide the preposition');
    assert.equal(mentions('JO', 'Lions, Tigers And Other Wild Animals Rescued In Jordan Following Crackdown On Unlicensed Zoos'), true);
    assert.equal(mentions('TD', 'Hundreds Flee Fighting In Chad After Rebel Attack'), true);
    assert.equal(mentions('JO', 'In Jordan Love, Packers see a leader'), false, 'a surname after the name is still a person');
    assert.equal(mentions('JO', 'General Hospital Spoilers: Curtis Turns To Jordan To Save Portia'), false, 'people follow "To" as often as places do');
    assert.equal(mentions('JO', 'For Jordan Roth, beauty is a radical act'), false);
    assert.equal(mentions('JO', 'Trip To Jordan Valley'), false);
  });

  it('needs a country signal for a verb that follows a person just as well', () => {
    const people = {
      JO: [
        'Jordan Says Biden Officials Pressured Facebook on Censorship',
        'Jordan Slams FBI Over Whistleblower Retaliation Claims',
        'Jordan Presses DOJ on Special Counsel Budget',
        'Jordan Calls for Investigation Into Jack Smith',
        'Jordan Votes Against Continuing Resolution as House Republicans Split',
        'Jordan Faces Primary Challenge in Ohio',
        'Jordan Signs Extension With Packers',
        'Jordan Signs Banfill and Scanlan to 2027 Roster',
        'Jordan Holds Auction of Game-Worn Sneakers',
        'Jordan Signs Jersey for Young Fan',
        'Jordan Intercepts Pass To Seal Victory',
        "Josh Allen Compared to Jordan After Critics 'Poke the Bear'",
      ],
      TD: ['Chad Signs Deal With Netflix for Second Season'],
    };
    const states = {
      JO: [
        'Jordan Signs Aviation Partnership to Improve Services, Efficiency',
        "Jordan Welcomes Uzbekistan's President for Key Diplomatic Visit",
        'Jordan Fears Resurgence of ISIS and Growing Influence of Muslim Brotherhood',
        'Jordan Intercepts Drones Over Northern Airspace',
        'Jordan Intercepts Two Drones Near Northern City',
        'Jordan Intercepts Missiles Overnight',
        'Jordan Intercepts 2 Drones Near Northern City',
        'Jordan Intercepts Two Ballistic Missiles Overnight',
        'Jordan Signs Deal With US',
        'Jordan Signs Deal With U.S.',
        'Jordan Signs Deal With UK',
        'Jordan Signs Deal With UAE',
        'Jordan Signs Deal With EU',
        'Jordan Signs Deal With United States',
        'Jordan Signs Deal With USA',
        'Jordan Signs Deal With Hong Kong',
        'Jordan Signs Accord With Vatican',
      ],
      TD: ['Chad Says No Automatic Entry for Mahamid Arabs Ordered Out of Niger'],
    };
    for (const [code, titles] of Object.entries(people)) for (const title of titles) assert.equal(mentions(code, title), false, title);
    for (const [code, titles] of Object.entries(states)) for (const title of titles) assert.equal(mentions(code, title), true, title);
  });

  it('keeps a title-case story that names the country mid-headline', () => {
    assert.equal(mentions('JO', 'Drone Attack in Jordan Kills Three US Troops'), true);
    assert.equal(mentions('JO', 'Flash Floods in Jordan Leave Dozens Stranded Near Petra'), true);
    assert.equal(mentions('TD', 'Boko Haram Raid in Chad Kills Dozens of Soldiers'), true);
    assert.equal(mentions('TD', 'Protests in Chad Turn Deadly After Opposition Leader Detained'), true);
    assert.equal(mentions('TD', 'French Troops Return to Chad Two Years After Military Split: Report'), true);
    assert.equal(mentions('TD', 'French Troops Return To Chad Two Years After Military Split'), true);
    assert.equal(mentions('JO', 'Saudi Arabia Sends Aid To Jordan Refugees'), true);
    assert.equal(mentions('JO', 'Josh Allen Compared To Jordan After Critics Speak'), false);
    assert.equal(mentions('JO', 'Jury Reads Verdict in Jordan Porter Trial'), false);
    assert.equal(mentions('JO', 'Envoys Return To Jordan After Talks With Turkey'), true);
    assert.equal(mentions('JO', 'Jordan Signs Water Deal With Türkiye'), true);
    assert.equal(mentions('JO', 'Jordan Cuts Turkey for Thanksgiving Dinner Guests'), false);
  });

  it('takes the country signal from the headline, not from the snippet after it', () => {
    assert.equal(mentions('JO', 'Officials Turn To Jordan After Hearing. US lawmakers discuss a bill.'), false);
    assert.equal(mentions('JO', 'Jordan Signs Extension With Packers\nThe UN met on Friday.'), false);
    assert.equal(mentions('JO', 'Jordan Signs Deal With US. Officials met on Friday.'), true);
    assert.equal(mentions('JO', 'Warriors Inch Closer To Jordan Poole Reunion After New Trade Rumors'), false);
  });

  it('keeps headline and snippet apart at a blank line', () => {
    assert.equal(mentions('JO', 'Flooding in Jordan\n\nWater Levels Remain High'), true, 'the snippet does not veto the headline');
    assert.equal(mentions('JO', 'Flooding in Jordan\n\nRoads Remain Closed'), true);
    assert.equal(mentions('JO', 'Michael\n\nJordan says the border will reopen'), true, 'the snippet does not continue a name');
    assert.equal(mentions('JO', 'Jordan Signs Book Deal With Major Publisher\n\nIsrael officials met on Friday.'), false);
    assert.equal(mentions('JO', 'Jordan Signs Book Deal With Israel Publisher\n\nOfficials met on Friday.'), true);
    assert.equal(mentions('JO', 'Jordan Signs Major Power Deal\n\nAMMAN - Officials met on Friday.'), true, 'a dateline in the capital names the country');
    assert.equal(mentions('TD', 'Chad Signs Deal With Netflix for Second Season\n\nThe show was filmed in Nigeria.'), false);
  });

  it('does not end a headline at an abbreviated title', () => {
    assert.equal(mentions('JO', 'UN Envoy Joins Gen. Smith, Jordan Signs Deal'), true);
    assert.equal(mentions('JO', 'Jordan Signs Deal With Gen. Smith Over Refugees'), true);
    assert.equal(mentions('JO', 'Jordan Signs Major Publishing Deal With Former Gen.\nUS officials met on Friday.'), false, 'a line break always ends it');
    assert.equal(mentions('JO', 'Jordan Signs Deal With Packers vs. Bears Ahead. US officials met on Friday.'), false);
  });

  it('reads a first name after an abbreviated title as a person', () => {
    assert.equal(mentions('JO', 'Ceasefire Talks Stall, Sec. Jordan Signs Deal With Packers'), false);
    assert.equal(mentions('JO', 'Rep. Jordan Signs Letter on UN Funding'), false);
    assert.equal(mentions('JO', 'Rep. Jordan presses Garland on border policy'), false);
    assert.equal(mentions('JO', 'Iraq vs. Jordan: border trade compared'), true);
  });

  it('reads a line break between two names as a space', () => {
    assert.equal(mentions('TD', 'Chad\nPowers Renewed for Another Season'), false);
    assert.equal(mentions('JO', 'Michael\nJordan scores again'), false);
    assert.equal(mentions('JO', 'Michael \r\n Jordan scores again'), false);
  });

  it('reads an all-caps weak name as the country unless it is also a first name', () => {
    assert.equal(mentions('TR', 'TURKEY raises interest rates'), true);
    assert.equal(mentions('NE', 'NIGER junta extends transition'), true);
    assert.equal(mentions('JO', 'JORDAN scores 40 in season opener'), false);
  });

  it('keeps country stories that name a weak country with no co-term', () => {
    assert.equal(mentions('TR', 'Turkey Arrests Fund Managers Over Stock Market Manipulation Scandal'), true);
    assert.equal(mentions('TR', 'Uganda suspends military ties with Turkey over extradition of Museveni critic'), true);
    assert.equal(mentions('TR', 'Greece x Turkey military engagement by December 31?'), true, 'a Polymarket title in a Turkey brief');
    assert.equal(mentions('TR', '24 km SE of Sindirgi, Turkey'), true, 'a quake place label');
    assert.equal(mentions('JO', 'Iran attacks US base in Jordan, ships near Hormuz after tankers sunk - Reuters'), true);
    assert.equal(mentions('JO', "Jordan banks won't raise interest rates on existing individual loans — ABJ"), true);
    assert.equal(mentions('JO', "Unknown gunmen opened fire inside a church in Jordan's Karak - The National"), true);
    assert.equal(mentions('JO', 'Saudi Arabia, Qatar, Jordan, Egypt condemn Iranian attack on Bahrain'), true);
    assert.equal(mentions('NE', 'Pénurie de carburant au Niger : Agadez conditionne et plafonne les services à la pompe'), true);
    assert.equal(mentions('NE', 'Niger Accuses France Of Inciting Attack On Key Military Airbase'), true);
    assert.equal(mentions('TD', "Chad's Exports to China Jump Almost Fivefold"), true);
    assert.equal(mentions('TD', 'In southern Chad, a preventable tragedy helps galvanise a community'), true);
    assert.equal(mentions('GE', 'Citing Trafficking Risks, Georgia Plans Total Ban on Surrogacy'), true);
  });

  it('checks a weak name in linear time on long text with no spaces', () => {
    const text = `${'x'.repeat(100_000)},Jordan`;
    const started = performance.now();
    assert.equal(mentions('JO', text), true);
    assert.ok(performance.now() - started < 500, 'the neighbouring-word check must not backtrack over the whole prefix');
  });

  it('accepts a name-shaped weak name beside a co-term', () => {
    assert.equal(mentions('JO', 'Israeli forces prevent 104 teachers from reaching schools in northern Jordan Valley - WAFA Agency'), true);
    assert.equal(mentions('TR', 'turkey prices climb in Istanbul markets'), true);
    assert.equal(mentions('TD', 'Chad Basin refugees flee Sudanese fighting'), true);
  });

  it('normalizes text the way names are stored', () => {
    assert.equal(normalizeMentionText("Côte d'Ivoire & São Tomé"), 'cote d ivoire and sao tome');
    assert.equal(normalizeMentionText('  Timor-Leste  (Dili) '), 'timor leste dili');
  });

  it('resolves display names and rejects unknown codes', () => {
    assert.equal(countryDisplayName('NO'), 'Norway');
    assert.equal(countryDisplayName('no'), 'Norway');
    assert.equal(countryDisplayName('XX'), '');
    assert.equal(countryDisplayName(''), '');
    assert.deepEqual(countryMentionTerms('XX').names, [], 'an echoed code must not become a word-match term');
  });

  it('yields at least one name for every country the corpus indexes', () => {
    const snapshot = JSON.parse(readFileSync(join(process.cwd(), 'tests/fixtures/crawlable-live-pulse-fixture.json'), 'utf8'));
    const missing = Object.keys(snapshot.countries).filter((code) => countryMentionTerms(code).names.length === 0);
    assert.deepEqual(missing, []);
  });

  it('never carries a bare two-letter code or the ICU echo as a name', () => {
    const snapshot = JSON.parse(readFileSync(join(process.cwd(), 'tests/fixtures/crawlable-live-pulse-fixture.json'), 'utf8'));
    for (const code of Object.keys(snapshot.countries)) {
      for (const name of countryMentionTerms(code).names) {
        assert.ok(name.length >= 2 && name !== code.toLowerCase(), `${code} carries an unsafe name term "${name}"`);
        assert.ok(!/[()&-]/.test(name), `${code} carries an un-normalized name term "${name}"`);
      }
    }
  });
});

describe('localized country mentions', () => {
  const mentions = (text, code, lang) => mentionsLocalizedCountry(text, localizedCountryNames(code, lang), lang);

  it('matches the country named in the headline language', () => {
    assert.ok(mentions('حمله موشکی به عربستان سعودی', 'SA', 'fa'));
    assert.ok(mentions("Suudi Arabistan'ın kararı", 'SA', 'tr'));
    assert.ok(mentions('Reino Unido y Francia firman', 'GB', 'es'));
    assert.ok(mentions('Irã lança mísseis', 'IR', 'pt'));
    assert.ok(mentions('芬兰总统访问北京', 'FI', 'zh'));
  });

  it('never credits a longer word or an ICU abbreviation to the country', () => {
    assert.ok(!mentions('Ataque no Iraque deixa mortos', 'IR', 'pt'), 'Iraque is Iraq, not Irã');
    assert.ok(!mentions('Rusia amenaza a Europa', 'GB', 'es'), 'the short form RU is not a name');
    assert.deepEqual(localizedCountryNames('GB', 'es'), ['reino unido']);
    assert.deepEqual(localizedCountryNames('SA', 'en'), [], 'English goes through countryMentionTerms');
  });

  it('keeps Japanese marks and never credits a name inside a longer word or region', () => {
    assert.ok(mentions('スーダンで停戦合意', 'SD', 'ja'));
    assert.ok(!mentions('パキスタンで選挙', 'SD', 'ja'), 'スーダン must not collapse to スタン');
    assert.ok(!mentions('南スーダンで衝突', 'SD', 'ja'), 'South Sudan is not Sudan');
    assert.ok(!mentions('新しいスタイルのタイトル', 'TH', 'ja'), 'タイ inside a katakana word');
    assert.ok(mentions('タイ政府が発表', 'TH', 'ja'));
    assert.ok(!mentions('印度尼西亚总统访问北京', 'IN', 'zh'), 'Indonesia is not India');
    assert.ok(mentions('印度总理访问北京', 'IN', 'zh'));
    assert.ok(!mentions('Южный Судан объявил', 'SD', 'ru'), 'South Sudan is not Sudan');
    assert.ok(mentions('Судан объявил перемирие', 'SD', 'ru'));
  });
});

// Callers run every headline past every country, so a headline that cannot
// match must cost a substring test, not a compiled pattern.
describe('country mention matcher cost', () => {
  it('builds no pattern for a term the headline does not contain', () => {
    const terms = ['FI', 'JO', 'TD', 'US'].map(countryMentionTerms);
    const RealRegExp = globalThis.RegExp;
    let built = 0;
    globalThis.RegExp = class extends RealRegExp {
      constructor(...args) { super(...args); built++; }
    };
    try {
      for (const term of terms) assert.equal(mentionsCountry('Markets slide as rates rise', term), false);
    } finally {
      globalThis.RegExp = RealRegExp;
    }
    assert.equal(built, 0);
  });

  it('scans no other region name when the headline lacks the localized name', () => {
    const names = localizedCountryNames('SD', 'ru');
    mentionsLocalizedCountry('Судан', names, 'ru'); // fills the per-language region cache
    const realIncludes = Array.prototype.includes;
    let calls = 0;
    Array.prototype.includes = function includes(...args) { calls++; return realIncludes.apply(this, args); };
    try {
      assert.equal(mentionsLocalizedCountry('Рынки падают', names, 'ru'), false);
    } finally {
      Array.prototype.includes = realIncludes;
    }
    assert.ok(calls < 10, `${calls} array scans`);
  });

  it('answers for the text it is given when headlines alternate', () => {
    const terms = countryMentionTerms('CI');
    for (const [text, expected] of [["Côte d'Ivoire votes", true], ['Ghana votes', false], ["Côte d'Ivoire votes", true]]) {
      assert.equal(mentionsCountry(text, terms), expected, text);
      assert.equal(mentionsLocalizedCountry(text, ['cote d ivoire'], 'fr'), expected, text);
    }
  });
});
