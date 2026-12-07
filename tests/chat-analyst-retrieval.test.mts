// Retrieval behind WM Analyst's "Matched News Articles" block (#12012).
//
// Each fixture headline is one the production digest carried on 2026-12-06,
// when the dogfood run recorded the failures these tests pin.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  resolveQuestionScope,
  selectRelevantArticles,
} from '../server/worldmonitor/intelligence/v1/chat-analyst-context.ts';
import { matchPlaces, resolveGeoScope } from '../server/worldmonitor/intelligence/v1/chat-analyst-geo-scope.ts';
import { sameStory } from '../server/worldmonitor/intelligence/v1/chat-analyst-retrieval.ts';

const NOW_MS = Date.UTC(2026, 11, 6, 16, 30);

function item(title: string, importanceScore = 60, category?: string) {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 60);
  return { title, source: 'Fixture', link: `https://news.example/${slug}`, publishedAt: NOW_MS, importanceScore, ...(category ? { category } : {}) };
}

const titlesOf = (result: { citations: { title: string }[] }) => result.citations.map((c) => c.title);
const codesOf = (query: string) => resolveGeoScope(query).countries.map((c) => c.code);

const BEIRUT = 'Hezbollah leader vows more protests after Beirut clashes erupt over group’s arms';
const GENERIC_JUNK = [
  item('Update 378 – IAEA Director General Statement on Situation in Ukraine', 70),
  item('Latest News, Breaking News Today - Entertainment, Cricket, Business, Politics - India Today', 55),
  item('Gold Rate Today in Bokaro, 06 Dec 2026 - Live 18K, 22K & 24K Gold Prices - Kotak Neo', 50),
  item('Today\'s agricultural product prices (December 6): Gia Lai coffee prices fall for the second consecutive session', 50),
  item('How the Iran War Is Permanently Reshaping Global Energy Markets - Crude Oil Prices Today | OilPrice.com', 65),
];

describe('#12012 — a generic question word never qualifies an article', () => {
  it('keeps the topic words of a question and drops the words that only frame it', () => {
    assert.deepEqual(resolveQuestionScope('What is the situation in Lebanon today?').keywords, []);
    assert.deepEqual(
      resolveQuestionScope('Were there any significant earthquakes in the last 24 hours?').keywords,
      ['earthquakes'],
    );
    assert.deepEqual(
      resolveQuestionScope('Top active conflicts and military developments').keywords,
      ['active', 'conflicts', 'military'],
    );
    assert.deepEqual(resolveQuestionScope('What is Brent trading at and why did it move today?').keywords, ['brent', 'trading', 'move']);
  });

  it('drops the framing words before it caps the list, so a long question keeps its topic', () => {
    const question = 'Summarize the significant situation today, with overview, timeline, briefing, key developments, main events, and earthquakes';
    assert.deepEqual(resolveQuestionScope(question).keywords, ['earthquakes']);
    const quake = 'Earthquake of 3.8 on Richter scale shakes Bulgaria’s Smolyan';
    assert.deepEqual(titlesOf(selectRelevantArticles([...GENERIC_JUNK, item(quake, 54)], question)), [quake]);
    // The cap still holds for a question with many topic words.
    assert.equal(resolveQuestionScope('chips tariffs sanctions exports shipping drones missiles tankers pipelines refineries').keywords.length, 8);
  });

  it('"What is the situation in Lebanon today?" cites the Beirut story, not "today" and "situation" headlines', () => {
    const result = selectRelevantArticles([...GENERIC_JUNK, item(BEIRUT, 48, 'middleeast')], 'What is the situation in Lebanon today?');
    assert.deepEqual(titlesOf(result), [BEIRUT]);
    assert.doesNotMatch(result.text, /Coverage gap/);
  });

  it('a question made only of generic words matches nothing', () => {
    assert.deepEqual(
      selectRelevantArticles(GENERIC_JUNK, "Summarize today's geopolitical situation"),
      { text: '', citations: [] },
    );
  });

  it('"any significant earthquakes in the last 24 hours" finds the earthquake and nothing matched on filler', () => {
    const quake = 'Earthquake of 3.8 on Richter scale shakes Bulgaria’s Smolyan';
    const result = selectRelevantArticles([
      item('India\'s SpiceJet auditors flag \'significant doubt\' over airline\'s survival - Reuters', 70),
      item('I ordered ham sandwiches at Jersey Mike\'s, Subway, and Jimmy John\'s. There was one clear winner.', 60),
      item('There are too many yearly app recaps', 60),
      item(quake, 54),
    ], 'Were there any significant earthquakes in the last 24 hours?');
    assert.deepEqual(titlesOf(result), [quake]);
  });
});

const HAMAS_COPIES = [
  item('Israeli military kills chief of Hamas\' armed wing in Gaza strike - Reuters', 72),
  item('Israeli military kills chief of Hamas\'s armed wing in Gaza strike', 71),
  item('Israeli strike kills Hamas military chief in Gaza', 67),
  item('Israeli military kills chief of Hamas\' armed wing in Gaza strike', 66),
  item('Hamas military chief killed in overnight Gaza strike', 66),
  item('Israel kills Hamas military chief in Gaza', 66),
];

describe('#12012 — wire copies of one story take one slot', () => {
  it('recognises reworded copies as the same story and keeps different stories apart', () => {
    for (const copy of HAMAS_COPIES.slice(1)) {
      assert.equal(sameStory(HAMAS_COPIES[0]!.title, copy.title), true, copy.title);
    }
    assert.equal(sameStory('China Fires Water Cannon At Philippine Vessel In South China Sea', 'China fires water cannon at Philippine vessel in South China Sea - Reuters'), true);
    // Same actors, different event.
    assert.equal(sameStory(HAMAS_COPIES[0]!.title, 'Israeli military strikes Hezbollah arms depot in southern Lebanon'), false);
    assert.equal(sameStory(HAMAS_COPIES[2]!.title, 'Israeli strike kills five aid workers in Gaza City'), false);
    assert.equal(sameStory('Oil prices rise on Hormuz fears', 'Oil prices fall as OPEC+ lifts output'), false);
  });

  it('"Top active conflicts and military developments" cites the Hamas story once and fills the rest with other stories', () => {
    const others = [
      item('RSF advance on Damazin prompts military troop surge', 58),
      item('Israeli military strikes Hezbollah arms depot in southern Lebanon', 57),
      item('U.S. military probes whether friendly fire brought down F-16 near Iran', 53),
    ];
    const titles = titlesOf(selectRelevantArticles([...HAMAS_COPIES, ...others], 'Top active conflicts and military developments'));
    assert.deepEqual(titles, [HAMAS_COPIES[0]!.title, ...others.map((o) => o.title)]);
  });

  // Review of #12041: a headline template shared by two events ("Strong
  // earthquake strikes X") scored as one story, and the second country lost
  // its only article with no coverage line to say so.
  it('keeps two events apart when their headlines name different places', () => {
    const japan = 'Strong earthquake strikes Japan';
    const taiwan = 'Strong earthquake strikes Taiwan';
    assert.equal(sameStory(japan, taiwan), false);
    assert.equal(sameStory('Russian missile strike kills five in Kharkiv', 'Russian missile strike kills five in Odesa'), false);
    assert.equal(sameStory('Coup attempt reported in Niger capital', 'Coup attempt reported in Nigeria capital'), false);

    const result = selectRelevantArticles([item(japan, 60), item(taiwan, 58)], 'Were there strong earthquakes in Japan and Taiwan?');
    assert.deepEqual(titlesOf(result), [japan, taiwan]);
    assert.doesNotMatch(result.text, /Coverage gap/);
    // With no place in the question either.
    assert.deepEqual(titlesOf(selectRelevantArticles([item(japan, 60), item(taiwan, 58)], 'Any strong earthquakes?')), [japan, taiwan]);
  });

  it('still reads one place written two ways as one story', () => {
    // A city and its own country.
    assert.equal(sameStory('Strong earthquake strikes northern Japan, tsunami warning issued', 'Strong earthquake strikes Hokkaido, tsunami warning issued'), true);
    // A country's name and its demonym, swapped between the two outlets.
    assert.equal(sameStory('Russia missile strike hits Ukrainian power grid overnight', 'Russian missile strike hits Ukraine power grid overnight'), true);
    // One copy names a place the other leaves out.
    assert.equal(sameStory('Israeli strike kills Hamas military chief in Gaza', 'Israel strike kills Hamas military chief'), true);
    // Two outlets attribute one attack differently (2026-12-06 digest): the
    // place is not the only word that differs.
    assert.equal(sameStory(
      'A skyscraper in Saudi Arabia’s capital hit by Yemen’s Houthi rebels',
      "A skyscraper in Saudi Arabia's capital is hit in attack claimed by Iran-backed Houthis",
    ), true);
  });

  it('reads two spellings of one city, and a city beside an extra place, as one story', () => {
    assert.equal(sameStory('Russian missile strike hits Zaporizhzhia', 'Russian missile strike hits Zaporizhzhya'), true);
    // Hokkaido is the northern Japan of the other copy; Taiwan is only an extra.
    assert.equal(sameStory(
      'Strong earthquake strikes northern Japan, tsunami warning issued for Taiwan',
      'Strong earthquake strikes Hokkaido, tsunami warning issued',
    ), true);
    // One vowel apart is not one place: Hebei and Hubei are two provinces.
    assert.equal(sameStory('Heavy flooding forces evacuations in Hebei', 'Heavy flooding forces evacuations in Hubei'), false);
    assert.equal(sameStory('Heavy flooding forces evacuations in Henan', 'Heavy flooding forces evacuations in Hunan'), false);
    assert.equal(sameStory('Russian drones hit Mykolaiv port overnight', 'Russian drones hit Mykolayiv port overnight'), true);
    // A letter with no accent to strip: the Turkish dotless i.
    assert.equal(sameStory('Strong earthquake rattles Balıkesir overnight', 'Strong earthquake rattles Balikesir overnight'), true);
    // A country does not stand for another city when its headline names its own.
    assert.equal(sameStory('Russian missile strike kills five in Kharkiv', "Russian missile strike kills five in Ukraine's Odesa"), false);
    assert.equal(sameStory('Russian missile strike kills five in Kharkiv', 'Russian missile strike kills five in Ukraine'), true);
  });

  it('drops both place-specific copies when a copy that names both places takes the slot', () => {
    const japan = 'Strong earthquake strikes Japan';
    const taiwan = 'Strong earthquake strikes Taiwan';
    const both = 'Strong earthquake strikes Japan and Taiwan';
    const question = 'Were there strong earthquakes in Japan and Taiwan?';
    assert.deepEqual(titlesOf(selectRelevantArticles([item(japan, 95), item(taiwan, 90), item(both, 1)], question)), [both]);
    assert.deepEqual(titlesOf(selectRelevantArticles([item(japan, 95), item(taiwan, 90)], question)), [japan, taiwan]);
  });

  it('keeps two reports apart when one says up and the other says down', () => {
    assert.equal(sameStory('Oil prices rise after OPEC meeting', 'Oil prices fall after OPEC meeting'), false);
    assert.equal(sameStory('Wall Street stocks surge as Treasury yields ease', 'Wall Street stocks tumble as Treasury yields ease'), false);
    // Two words for the same direction are one report.
    assert.equal(sameStory('Oil prices fall after OPEC meeting', 'Oil prices drop after OPEC meeting'), true);
    assert.equal(sameStory('Oil prices rise sharply after OPEC meeting', 'Oil prices jump sharply after OPEC meeting'), true);
    // Both copies say oil is down and the dollar up, each in its own words.
    assert.equal(sameStory('Oil prices fall as dollar gains after Fed rate decision', 'Oil prices drop as dollar rises after Fed rate decision'), true);
    const titles = titlesOf(selectRelevantArticles(
      [item('Oil prices rise after OPEC meeting', 60), item('Oil prices fall after OPEC meeting', 58)],
      'What did oil prices do after the OPEC meeting?',
    ));
    assert.deepEqual(titles, ['Oil prices rise after OPEC meeting', 'Oil prices fall after OPEC meeting']);
  });

  it('keeps the copy that names the asked country when an unplaced copy ranks first', () => {
    const unplaced = 'Strong offshore earthquake triggers tsunami warning, thousands evacuated';
    const placed = 'Strong offshore earthquake triggers tsunami warning in Taiwan, thousands evacuated';
    const result = selectRelevantArticles(
      [item(unplaced, 95), item(placed, 4)],
      'Strong offshore earthquake tsunami warning evacuated in Taiwan?',
    );
    assert.deepEqual(titlesOf(result), [placed]);
    assert.doesNotMatch(result.text, /Coverage gap/);
  });
});

describe('#12012 — a headline that names a city covers its country', () => {
  it('matches Lebanon through Beirut, and a region through a member\'s city', () => {
    const lebanon = resolveGeoScope('What is the situation in Lebanon?');
    assert.deepEqual([...matchPlaces(lebanon, BEIRUT, undefined).countries], ['LB']);
    const middleEast = resolveGeoScope('Middle East risk this week');
    assert.equal(matchPlaces(middleEast, 'Drone strikes Riyadh’s landmark Faisaliah tower', undefined).score, 1);
    assert.equal(matchPlaces(lebanon, 'Drone strikes Riyadh’s landmark Faisaliah tower', undefined).score, 0);
  });

  it('does not read a place out of the outlet name a feed appended', () => {
    const beirut = 'Beirut clashes intensify - The New York Times';
    const result = selectRelevantArticles(
      [item(beirut, 70), item('Storm shuts Chicago airports overnight', 50)],
      'What is happening in the United States?',
    );
    assert.deepEqual(titlesOf(result), ['Storm shuts Chicago airports overnight']);
    assert.deepEqual(titlesOf(selectRelevantArticles([item('Gold slips as dollar firms - The Japan Times', 60)], 'What is happening in Japan?')), []);
    // The story's own place still counts when the outlet is named after one.
    assert.deepEqual(titlesOf(selectRelevantArticles([item('Quake rattles Osaka - The Japan Times', 60)], 'What is happening in Japan?')), ['Quake rattles Osaka - The Japan Times']);
  });

  it('needs the place written as a name: "tours" in a sentence is not Tours, France', () => {
    const france = resolveGeoScope('What is happening in France?');
    assert.equal(matchPlaces(france, 'Minister tours flood-hit factories as rivers recede', undefined).score, 0);
    assert.equal(matchPlaces(france, 'Rail strike strands commuters in Marseille', undefined).score, 1);
  });
});

describe('#12012 — a question that is not in English still names its country', () => {
  const LEBANON_QUESTIONS = [
    "Quelle est la situation au Liban aujourd'hui ?",
    '¿Cuál es la situación en el Líbano hoy?',
    'Wie ist die Lage im Libanon?',
    'ما هو الوضع في لبنان اليوم؟',
    'ماذا يحدث بلبنان؟',
    '黎巴嫩局势如何？',
    'レバノンの状況は？',
    '레바논의 상황은 어떻습니까?',
    'लेबनान में क्या स्थिति है?',
  ];

  it('resolves the localized country name in each language the dashboard ships', () => {
    for (const question of LEBANON_QUESTIONS) assert.deepEqual(codesOf(question), ['LB'], question);
    assert.deepEqual(codesOf('ما هو الوضع في سوريا اليوم؟'), ['SY']);
    assert.deepEqual(codesOf('Tình hình ở Mỹ thế nào?'), ['US']);
    assert.deepEqual(codesOf('¿Qué pasa entre Estados Unidos y Corea del Norte?'), ['US', 'KP']);
  });

  it('reads a Korean particle after a country name, and not the name of a language', () => {
    assert.deepEqual(codesOf('프랑스의 상황은 어떻습니까?'), ['FR']);
    assert.deepEqual(codesOf('프랑스에서 무슨 일이 일어나고 있나요?'), ['FR']);
    assert.deepEqual(codesOf('한국과 일본의 관계'), ['KR', 'JP']);
    // "in French" names a language: the question is about Lebanon only.
    assert.deepEqual(codesOf('레바논 상황을 프랑스어로 요약해줘'), ['LB']);
    assert.deepEqual(codesOf('프랑스어 뉴스'), []);
    // "Israeli forces'" and "Russian forces" still name the country.
    assert.deepEqual(codesOf('이스라엘군의 공습'), ['IL']);
    assert.deepEqual(codesOf('러시아군 동향'), ['RU']);
  });

  it('keeps a localized name past the country cap as a topic word', () => {
    const scope = resolveQuestionScope('Iran Iraq Syria Jordan Türkiye export restrictions');
    assert.deepEqual(scope.scope.countries.map((c) => c.code), ['IR', 'IQ', 'SY', 'JO']);
    assert.ok(scope.keywords.includes('turkiye'), scope.keywords.join(','));
    const titles = titlesOf(selectRelevantArticles(
      [item('Turkiye announces export restrictions on scrap metal', 60)],
      'Iran Iraq Syria Jordan Türkiye export restrictions',
    ));
    assert.deepEqual(titles, ['Turkiye announces export restrictions on scrap metal']);
    // The keyword is the name a headline uses, whatever language the question wrote it in.
    for (const name of ['Liban', 'لبنان']) {
      const overCap = resolveQuestionScope(`France Germany Italy Spain ${name} export restrictions`);
      assert.deepEqual(overCap.scope.countries.map((c) => c.code), ['FR', 'DE', 'IT', 'ES'], name);
      assert.ok(overCap.keywords.includes('lebanon'), `${name}: ${overCap.keywords.join(',')}`);
    }
  });

  it('cites the country\'s headlines for the French, Arabic and Spanish questions that returned none', () => {
    const items = [...GENERIC_JUNK, item(BEIRUT, 48, 'middleeast'), item('Lebanese army deploys in the south after ceasefire', 50)];
    for (const question of [LEBANON_QUESTIONS[0]!, LEBANON_QUESTIONS[1]!, LEBANON_QUESTIONS[3]!]) {
      const titles = titlesOf(selectRelevantArticles(items, question, question));
      assert.deepEqual([...titles].sort(), [BEIRUT, 'Lebanese army deploys in the south after ceasefire'].sort(), question);
    }
  });

  it('leaves English words that are a country\'s name in another language alone', () => {
    for (const question of [
      'Was there a grenade attack on the island?',
      'Are indie game studios cutting jobs?',
      'What is my risk exposure?',
      'Did the Norfolk naval base report a reunion?',
      'Is Columbia University affected?',
      'How is the chili harvest?',
      'Who is Maurice Obstfeld?',
      'What did Dominique say about Salvador Dali in Granada?',
    ]) {
      assert.deepEqual(codesOf(question), [], question);
    }
  });

  it('keeps the remaining words of the question as its topic words', () => {
    assert.deepEqual(resolveQuestionScope('Sanctions contre le Liban').keywords, ['sanctions', 'contre']);
  });
});

describe('#12041 review — a country name inside a longer word is not the country', () => {
  it('reads the country only where the name stands as a word', () => {
    // タイ (Thailand) inside タイムライン ("timeline") and タイミング ("timing").
    assert.deepEqual(codesOf('南シナ海のタイムライン'), []);
    assert.deepEqual(codesOf('中東情勢のタイミング'), []);
    // マリ / 马里 (Mali) inside Mariupol, which is in Ukraine.
    assert.deepEqual(codesOf('マリウポリの状況は？'), ['UA']);
    assert.deepEqual(codesOf('马里乌波尔的局势如何？'), ['UA']);
    // インド (India) inside "Indo-Pacific"; 约旦 / ヨルダン (Jordan) inside "West Bank".
    assert.deepEqual(codesOf('インド太平洋の安全保障'), []);
    assert.deepEqual(codesOf('印度太平洋战略'), []);
    assert.deepEqual(codesOf('约旦河西岸局势'), ['PS']);
    assert.deepEqual(codesOf('ヨルダン川西岸の状況'), ['PS']);
    // المالي is "financial", not Mali.
    assert.deepEqual(codesOf('ما هو الوضع المالي في لبنان؟'), ['LB']);
    assert.deepEqual(codesOf('الأزمة المالية في مصر'), ['EG']);
  });

  it('still reads names that a particle, a separator or another name follows', () => {
    assert.deepEqual(codesOf('タイの政治情勢'), ['TH']);
    assert.deepEqual(codesOf('タイ・ミャンマー国境'), ['TH', 'MM']);
    // A CLDR qualifier the question leaves out: "ミャンマー (ビルマ)", "Myanmar (Birmanie)".
    assert.deepEqual(codesOf('Quelle est la situation au Myanmar ?'), ['MM']);
    // A name two countries share once the qualifier goes resolves to neither.
    assert.deepEqual(codesOf('Ситуация в Конго'), []);
    assert.deepEqual(codesOf('ロシアウクライナ戦争'), ['RU', 'UA']);
    assert.deepEqual(codesOf('伊朗局势如何？'), ['IR']);
    assert.deepEqual(codesOf('ما هو الوضع في مالي؟'), ['ML']);
  });
});

describe('#12041 review — headlines that report opposite outcomes are two stories', () => {
  it('keeps accept/reject, confirm/deny, raise/cut, pass/block and win/lose apart', () => {
    for (const [a, b] of [
      ['Hamas accepts ceasefire proposal', 'Hamas rejects ceasefire proposal'],
      ['Iran confirms strike on air base', 'Iran denies strike on air base'],
      ['Fed raises rates by quarter point', 'Fed cuts rates by quarter point'],
      ['Senate passes Ukraine aid bill', 'Senate blocks Ukraine aid bill'],
      ['Russia wins vote at UN Security Council', 'Russia loses vote at UN Security Council'],
    ]) {
      assert.equal(sameStory(a!, b!), false, `${a} / ${b}`);
    }
    // Two words for one outcome are still one story.
    assert.equal(sameStory('Hamas rejects ceasefire proposal', 'Hamas refuses ceasefire proposal'), true);
  });

  it('cites both reports when a question matches both', () => {
    const titles = titlesOf(selectRelevantArticles(
      [item('Hamas rejects ceasefire proposal', 62), item('Hamas accepts ceasefire proposal', 58)],
      'What is Hamas saying about the ceasefire?',
    ));
    assert.deepEqual(titles, ['Hamas rejects ceasefire proposal', 'Hamas accepts ceasefire proposal']);
  });
});

describe('#12041 review — a name is not read as a plural', () => {
  it('does not match "Hamas" to the Syrian city of Hama', () => {
    const titles = titlesOf(selectRelevantArticles(
      [item('Hamas rejects ceasefire proposal', 60), item('Syrian government forces shell Hama countryside', 60)],
      'What is Hamas saying about the ceasefire?',
    ));
    assert.deepEqual(titles, ['Hamas rejects ceasefire proposal']);
  });

  it('still matches a plural topic word to its singular, capitalized or not at the start', () => {
    for (const question of ['Earthquakes near Bulgaria today?', 'any earthquakes today?']) {
      const titles = titlesOf(selectRelevantArticles([item('Earthquake of magnitude 5.1 shakes Bulgaria', 60)], question));
      assert.deepEqual(titles, ['Earthquake of magnitude 5.1 shakes Bulgaria'], question);
    }
  });
});
