// Retrieval behind WM Analyst's "Matched News Articles" block (#12012).
//
// Each fixture headline is one the production digest carried on 2026-12-06,
// when the dogfood run recorded the failures these tests pin.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  assembleAnalystContext,
  buildForecasts,
  buildHeadlinesFromGdeltIntel,
  resolveQuestionScope,
  selectRelevantArticles,
} from '../server/worldmonitor/intelligence/v1/chat-analyst-context.ts';
import type { AiRoutingDecision } from '../server/_shared/ai-routing-policy.ts';
import { DATA_ROUTE_SYSTEM_PROMPT } from '../server/worldmonitor/intelligence/v1/chat-analyst-data-router.ts';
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

// ── Non-English keyword retrieval via cached translation (#12012) ────────────

function withStubbedRetrievalEnv(
  digestItems: ReturnType<typeof item>[],
  translateResponse: (userMessage: string) => { status?: number; content?: string } | Error,
  extraKeys: Record<string, unknown> = {},
  /** The data router's reply to a routed question. It picks nothing by default. */
  routeResponse: (routedQuestion: string) => string = () => '{"tools":[]}',
  /** Hold the first read of the data router's cache until a routing call reaches the model. */
  holdFirstRouteCacheRead = false,
) {
  const originalFetch = globalThis.fetch;
  const originalEnv = {
    redisUrl: process.env.UPSTASH_REDIS_REST_URL,
    redisToken: process.env.UPSTASH_REDIS_REST_TOKEN,
    openrouterKey: process.env.OPENROUTER_API_KEY,
    groqKey: process.env.GROQ_API_KEY,
    ollamaUrl: process.env.OLLAMA_API_URL,
    vercelEnv: process.env.VERCEL_ENV,
  };
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'token';
  process.env.OPENROUTER_API_KEY = 'or-test-key';
  delete process.env.GROQ_API_KEY;
  delete process.env.OLLAMA_API_URL;
  delete process.env.VERCEL_ENV;

  const redisStore = new Map<string, string>();
  redisStore.set('news:digest:v1:full:en', JSON.stringify({
    categories: { world: { items: digestItems } },
  }));
  for (const [k, v] of Object.entries(extraKeys)) {
    redisStore.set(k, JSON.stringify(v));
  }

  const llmCalls: string[] = [];
  const routerCalls: string[] = [];
  const llmModels: string[] = [];
  const writtenKeys: string[] = [];
  let releaseRouteRead = () => {};
  let routeReadHeld: Promise<void> | null = holdFirstRouteCacheRead ? new Promise((resolve) => { releaseRouteRead = resolve; }) : null;
  const routeCacheRead = async (key: string) => {
    if (!routeReadHeld || !key.includes('chat-analyst:data-route:')) return;
    const held = routeReadHeld;
    routeReadHeld = null;
    await held;
  };

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);

    if (url.includes('openrouter.ai') && url.includes('/chat/completions')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string; messages?: Array<{ role: string; content: string }> };
      const userMsg = body.messages?.find((m) => m.role === 'user')?.content ?? '';
      // The data router (#12102) asks the same provider beside the translator. These
      // tests count translator calls, so its call is answered ("no data tool") and not counted.
      if (body.messages?.some((m) => m.role === 'system' && m.content === DATA_ROUTE_SYSTEM_PROMPT)) {
        routerCalls.push(userMsg);
        releaseRouteRead();
        return new Response(JSON.stringify({
          choices: [{ message: { content: routeResponse(userMsg) }, finish_reason: 'stop' }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      llmCalls.push(userMsg);
      if (typeof body.model === 'string') llmModels.push(body.model);
      const reply = translateResponse(userMsg);
      if (reply instanceof Error) throw reply;
      const status = reply.status ?? 200;
      if (status !== 200) return new Response('upstream error', { status });
      return new Response(JSON.stringify({
        choices: [{ message: { content: reply.content ?? '' }, finish_reason: 'stop' }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    if (url.includes('redis.test/pipeline')) {
      const cmds = JSON.parse(String(init?.body ?? '[]')) as unknown[][];
      for (const cmd of cmds) if (String(cmd[0] ?? '').toUpperCase() === 'GET') await routeCacheRead(String(cmd[1] ?? ''));
      const results = cmds.map((cmd) => {
        const op = String(cmd[0] ?? '').toUpperCase();
        if (op === 'SMEMBERS') return { result: [] };
        if (op === 'SET') {
          const key = String(cmd[1] ?? '');
          writtenKeys.push(key);
          redisStore.set(key, String(cmd[2] ?? ''));
          return { result: 'OK' };
        }
        if (op === 'GET') {
          const key = String(cmd[1] ?? '');
          return { result: redisStore.get(key) ?? null };
        }
        return { result: null };
      });
      return new Response(JSON.stringify(results), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    if (url === 'https://redis.test/' && init?.method === 'POST') {
      const cmd = JSON.parse(String(init?.body ?? '[]')) as unknown[];
      if (String(cmd[0] ?? '').toUpperCase() === 'SET') {
        const key = String(cmd[1] ?? '');
        writtenKeys.push(key);
        redisStore.set(key, String(cmd[2] ?? ''));
        return new Response(JSON.stringify({ result: 'OK' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
    }

    if (url.includes('redis.test/get/')) {
      const key = decodeURIComponent(url.split('/get/')[1] ?? '');
      await routeCacheRead(key);
      return new Response(JSON.stringify({ result: redisStore.get(key) ?? null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({ result: null }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;

  return {
    llmCalls,
    routerCalls,
    llmModels,
    writtenKeys,
    restore() {
      globalThis.fetch = originalFetch;
      const restoreVar = (name: string, val: string | undefined) => {
        if (val === undefined) delete process.env[name];
        else process.env[name] = val;
      };
      restoreVar('UPSTASH_REDIS_REST_URL', originalEnv.redisUrl);
      restoreVar('UPSTASH_REDIS_REST_TOKEN', originalEnv.redisToken);
      restoreVar('OPENROUTER_API_KEY', originalEnv.openrouterKey);
      restoreVar('GROQ_API_KEY', originalEnv.groqKey);
      restoreVar('OLLAMA_API_URL', originalEnv.ollamaUrl);
      restoreVar('VERCEL_ENV', originalEnv.vercelEnv);
    },
  };
}

const DEFAULT_ROUTING: Promise<AiRoutingDecision> = Promise.resolve({ kind: 'default' });
const UNAVAILABLE_ROUTING: Promise<AiRoutingDecision> = Promise.resolve({ kind: 'unavailable' });

describe('#12012 — non-English topic keywords retrieve English articles via cached translation', { concurrency: 1 }, () => {
  const QUAKE = 'Earthquake of 3.8 on Richter scale shakes Bulgaria’s Smolyan';
  const OIL = 'Crude oil prices surge after Red Sea tanker attack';
  const DIGEST = [
    ...GENERIC_JUNK,
    item(BEIRUT, 48, 'middleeast'),
    item(QUAKE, 54, 'world'),
    item(OIL, 56, 'energy'),
  ];

  it('matches topic-only French and Arabic questions after translation, and never calls the translator for English', async () => {
    const translations: Record<string, string> = {
      'Quelles sont les dernières nouvelles sur les tremblements de terre ?': 'What is the latest news on earthquakes?',
      'هل هناك أي زلازل قوية في الساعات الـ 24 الماضية؟': 'Are there any strong earthquakes in the last 24 hours?',
    };
    const env = withStubbedRetrievalEnv(DIGEST, (q) => ({ content: translations[q] ?? '' }));
    try {
      const fr = await assembleAnalystContext(
        undefined,
        'all',
        'Quelles sont les dernières nouvelles sur les tremblements de terre ?',
        'Quelles sont les dernières nouvelles sur les tremblements de terre ?',
        { routingDecisionPromise: DEFAULT_ROUTING },
      );
      assert.deepEqual(fr.articleCitations?.map((c) => c.title), [QUAKE]);

      const ar = await assembleAnalystContext(
        undefined,
        'all',
        'هل هناك أي زلازل قوية في الساعات الـ 24 الماضية؟',
        'هل هناك أي زلازل قوية في الساعات الـ 24 الماضية؟',
        { routingDecisionPromise: DEFAULT_ROUTING },
      );
      assert.deepEqual(ar.articleCitations?.map((c) => c.title), [QUAKE]);
      assert.equal(env.llmCalls.length, 2);

      // An English question makes zero translation calls.
      const en = await assembleAnalystContext(
        undefined,
        'all',
        'Any significant earthquakes in the last 24 hours?',
        'Any significant earthquakes in the last 24 hours?',
        { routingDecisionPromise: DEFAULT_ROUTING },
      );
      assert.deepEqual(en.articleCitations?.map((c) => c.title), [QUAKE]);
      assert.equal(env.llmCalls.length, 2);
    } finally {
      env.restore();
    }
  });

  it('resolves inflected non-English country names (Russian prepositional) and topic words together', async () => {
    const ruQuestion = 'Какая ситуация в Ливане и с ценами на нефть?';
    const env = withStubbedRetrievalEnv(DIGEST, () => ({
      content: 'What is the situation in Lebanon and with oil prices?',
    }));
    try {
      const ctx = await assembleAnalystContext(
        undefined,
        'all',
        ruQuestion,
        ruQuestion,
        { routingDecisionPromise: DEFAULT_ROUTING },
      );
      const titles = ctx.articleCitations?.map((c) => c.title) ?? [];
      assert.ok(titles.includes(BEIRUT), `expected Beirut story in ${JSON.stringify(titles)}`);
      assert.ok(titles.includes(OIL), `expected oil story in ${JSON.stringify(titles)}`);
    } finally {
      env.restore();
    }
  });

  it('caches translations under a hashed Redis key (never raw query text) and reuses cached prior turns', async () => {
    const turn1 = 'Quelle est la situation au Liban ?';
    const turn2 = 'Et les prix du pétrole ?';
    const translations: Record<string, string> = {
      [turn1]: 'What is the situation in Lebanon?',
      [turn2]: 'And oil prices?',
    };
    const env = withStubbedRetrievalEnv(DIGEST, (q) => ({ content: translations[q] ?? '' }));
    try {
      const first = await assembleAnalystContext(undefined, 'all', turn1, turn1, { routingDecisionPromise: DEFAULT_ROUTING });
      assert.deepEqual(first.articleCitations?.map((c) => c.title), [BEIRUT]);
      assert.equal(env.llmCalls.length, 1);

      // Every cache key is hashed; raw user text never appears in a key.
      const translateKeys = env.writtenKeys.filter((k) => k.startsWith('chat-analyst:translate-en:v1:'));
      assert.equal(translateKeys.length, 1);
      assert.match(translateKeys[0]!, /^chat-analyst:translate-en:v1:[0-9a-f]{64}$/);
      assert.ok(!translateKeys[0]!.includes('Liban'));

      // Follow-up turn translates only turn2; turn1 hits the Redis cache.
      const second = await assembleAnalystContext(
        undefined,
        'all',
        `${turn2} ${turn1}`,
        turn2,
        { routingDecisionPromise: DEFAULT_ROUTING, priorUserTurns: [turn1] },
      );
      const titles = second.articleCitations?.map((c) => c.title) ?? [];
      assert.ok(titles.includes(BEIRUT), `expected Beirut story from cached prior turn in ${JSON.stringify(titles)}`);
      assert.ok(titles.includes(OIL), `expected oil story from translated follow-up in ${JSON.stringify(titles)}`);
      assert.equal(env.llmCalls.length, 2);
    } finally {
      env.restore();
    }
  });

  it('fails soft to localized country names when routing is unavailable, translation errors, or output drops the country', async () => {
    const arLebanon = 'ما هو الوضع في لبنان اليوم؟';

    // 1. Unavailable routing policy: zero LLM calls, localized country still matches Beirut.
    const blockedEnv = withStubbedRetrievalEnv(DIGEST, () => ({ content: 'What is the situation in Lebanon today?' }));
    try {
      const ctx = await assembleAnalystContext(undefined, 'all', arLebanon, arLebanon, { routingDecisionPromise: UNAVAILABLE_ROUTING });
      assert.equal(blockedEnv.llmCalls.length, 0);
      assert.deepEqual(ctx.articleCitations?.map((c) => c.title), [BEIRUT]);
    } finally {
      blockedEnv.restore();
    }

    // 2. Upstream LLM error: fails soft without throwing, localized country still matches Beirut.
    const errEnv = withStubbedRetrievalEnv(DIGEST, () => new Error('upstream timeout'));
    try {
      const ctx = await assembleAnalystContext(undefined, 'all', arLebanon, arLebanon, { routingDecisionPromise: DEFAULT_ROUTING });
      assert.deepEqual(ctx.articleCitations?.map((c) => c.title), [BEIRUT]);
    } finally {
      errEnv.restore();
    }

    // 3. Flaky translation that drops the country name: localized Lebanon scope is preserved.
    const droppedCountryEnv = withStubbedRetrievalEnv(DIGEST, () => ({ content: 'What is the situation today?' }));
    try {
      const ctx = await assembleAnalystContext(undefined, 'all', arLebanon, arLebanon, { routingDecisionPromise: DEFAULT_ROUTING });
      assert.deepEqual(ctx.articleCitations?.map((c) => c.title), [BEIRUT]);
    } finally {
      droppedCountryEnv.restore();
    }
  });

  it('keeps live dataset blocks on place-only follow-ups, translates German "Was ist mit…" follow-ups, and isolates translation cache by routing policy', async () => {
    // 1. French earthquake question -> "Et au Japon ?" preserves the earthquakes dataset via translated priorUserTurns.
    const frQuake = 'Quels sont les derniers tremblements de terre ?';
    const frJapan = 'Et au Japon ?';
    const dsEnv = withStubbedRetrievalEnv(DIGEST, (q) => ({
      content: q === frQuake ? 'What are the latest earthquakes?' : q === frJapan ? 'And in Japan?' : '',
    }));
    try {
      const ctx = await assembleAnalystContext(
        undefined,
        'all',
        `${frJapan} ${frQuake}`,
        frJapan,
        { routingDecisionPromise: DEFAULT_ROUTING, priorUserTurns: [frQuake] },
      );
      assert.ok(
        ctx.datasetBlocks?.some((b) => b.id === 'earthquakes'),
        `expected earthquakes dataset block on place-only follow-up, got ${JSON.stringify(ctx.datasetBlocks?.map((b) => b.id))}`,
      );
    } finally {
      dsEnv.restore();
    }

    // 2. German follow-up "Was ist mit Erdbeben?" after a German turn is translated (not mistaken for English via "was").
    const deTurn1 = 'Wie ist die Lage heute im Libanon?';
    const deTurn2 = 'Was ist mit Erdbeben?';
    const deEnv = withStubbedRetrievalEnv(DIGEST, (q) => ({
      content: q === deTurn1 ? 'What is the situation in Lebanon today?' : q === deTurn2 ? 'What about earthquakes?' : '',
    }));
    try {
      const ctx = await assembleAnalystContext(
        undefined,
        'all',
        `${deTurn2} ${deTurn1}`,
        deTurn2,
        { routingDecisionPromise: DEFAULT_ROUTING, priorUserTurns: [deTurn1] },
      );
      const titles = ctx.articleCitations?.map((c) => c.title) ?? [];
      assert.ok(titles.includes(QUAKE), `expected earthquake headline for German follow-up, got ${JSON.stringify(titles)}`);
    } finally {
      deEnv.restore();
    }

    // 3. Restricted AI routing policy does not reuse a default-chain cached translation.
    const restrictedRouting: Promise<AiRoutingDecision> = Promise.resolve({
      kind: 'restricted',
      allowedProviders: ['openrouter'],
    });
    const policyEnv = withStubbedRetrievalEnv(DIGEST, () => ({ content: 'What are the latest earthquakes?' }));
    try {
      await assembleAnalystContext(undefined, 'all', frQuake, frQuake, { routingDecisionPromise: DEFAULT_ROUTING });
      assert.equal(policyEnv.llmCalls.length, 1);

      await assembleAnalystContext(undefined, 'all', frQuake, frQuake, { routingDecisionPromise: restrictedRouting });
      assert.equal(policyEnv.llmCalls.length, 2, 'restricted routing must not reuse default-policy cached translation');

      const keys = policyEnv.writtenKeys.filter((k) => k.startsWith('chat-analyst:translate-en:v1:'));
      assert.equal(keys.length, 2);
      assert.match(keys[0]!, /^chat-analyst:translate-en:v1:[0-9a-f]{64}$/);
      assert.match(keys[1]!, /^chat-analyst:translate-en:v1:[0-9a-f]{64}:ai=openrouter$/);
    } finally {
      policyEnv.restore();
    }
  });

  it('waits for translation on a non-English multi-turn follow-up so the router makes one call on the resolved subject (#12102)', async () => {
    const frReservoirs = 'Quel est le niveau des barrages en Espagne ?';
    const frJapan = 'Et au Japon ?';
    const reservoirPick = '{"tools":[{"name":"get_reservoir_levels","datasets":[]}]}';
    const env = withStubbedRetrievalEnv(
      DIGEST,
      (q) => ({ content: q === frReservoirs ? 'What is the reservoir level in Spain?' : q === frJapan ? 'And in Japan?' : '' }),
      {},
      (routed) => (/reservoir/i.test(routed) ? reservoirPick : '{"tools":[]}'),
    );
    try {
      const ctx = await assembleAnalystContext(
        undefined,
        'all',
        `${frJapan} ${frReservoirs}`,
        frJapan,
        { routingDecisionPromise: DEFAULT_ROUTING, priorUserTurns: [frReservoirs] },
      );
      assert.deepEqual(env.routerCalls, ['What is the reservoir level in Spain? And in Japan?']);
      assert.deepEqual(ctx.dataRoute?.picks.map((pick) => pick.tool), ['get_reservoir_levels']);
      assert.ok(ctx.datasetBlocks?.some((b) => b.id === 'reservoirLevels'), `got ${JSON.stringify(ctx.datasetBlocks?.map((b) => b.id))}`);
    } finally {
      env.restore();
    }

    // An English follow-up already carries its subject to the router: one routing call, not two.
    const enEnv = withStubbedRetrievalEnv(DIGEST, () => ({ content: '' }), {}, (routed) => (/reservoir/i.test(routed) ? reservoirPick : '{"tools":[]}'));
    try {
      const ctx = await assembleAnalystContext(
        undefined,
        'all',
        'And in Japan? What is the reservoir level in Spain?',
        'And in Japan?',
        { routingDecisionPromise: DEFAULT_ROUTING, priorUserTurns: ['What is the reservoir level in Spain?'] },
      );
      assert.deepEqual(enEnv.routerCalls, ['What is the reservoir level in Spain? And in Japan?']);
      assert.deepEqual(ctx.dataRoute?.picks.map((pick) => pick.tool), ['get_reservoir_levels']);
    } finally {
      enEnv.restore();
    }

    // A full question in another language with no prior turns is routed once in parallel, as typed.
    const fullEnv = withStubbedRetrievalEnv(DIGEST, () => ({ content: 'What is the reservoir level in Spain?' }));
    try {
      await assembleAnalystContext(undefined, 'all', frReservoirs, frReservoirs, { routingDecisionPromise: DEFAULT_ROUTING });
      assert.deepEqual(fullEnv.routerCalls, [frReservoirs]);
    } finally {
      fullEnv.restore();
    }
  });

  it('routes an English follow-up after non-English prior turns once on the translated subject (#12102)', async () => {
    const frReservoirs = 'Quel est le niveau des barrages en Espagne ?';
    const frJapan = 'Et au Japon ?';
    const enCanada = 'What about Canada?';
    const reservoirPick = '{"tools":[{"name":"get_reservoir_levels","datasets":[]}]}';
    const translate = (q: string) => ({ content: q === frReservoirs ? 'What is the reservoir level in Spain?' : q === frJapan ? 'And in Japan?' : '' });
    const route = (routed: string) => (/reservoir/i.test(routed) ? reservoirPick : '{"tools":[]}');

    // Prior turns include non-English turns, so routing waits for translation and makes one call with the resolved subject.
    const env = withStubbedRetrievalEnv(DIGEST, translate, {}, route);
    try {
      const ctx = await assembleAnalystContext(
        undefined,
        'all',
        `${enCanada} ${frJapan}`,
        enCanada,
        { routingDecisionPromise: DEFAULT_ROUTING, priorUserTurns: [frReservoirs, frJapan] },
      );
      assert.deepEqual(env.routerCalls, [`What is the reservoir level in Spain? ${enCanada}`]);
      assert.deepEqual(ctx.dataRoute?.picks.map((pick) => pick.tool), ['get_reservoir_levels']);
    } finally {
      env.restore();
    }

    // Single non-English prior turn also routes once on the translated subject.
    const sameEnv = withStubbedRetrievalEnv(DIGEST, translate, {}, route);
    try {
      const ctx = await assembleAnalystContext(
        undefined,
        'all',
        `${enCanada} ${frReservoirs}`,
        enCanada,
        { routingDecisionPromise: DEFAULT_ROUTING, priorUserTurns: [frReservoirs] },
      );
      assert.deepEqual(sameEnv.routerCalls, [`What is the reservoir level in Spain? ${enCanada}`]);
      assert.deepEqual(ctx.dataRoute?.picks.map((pick) => pick.tool), ['get_reservoir_levels']);
    } finally {
      sameEnv.restore();
    }
  });

  it('caps prior-turn translation fan-out to 3 recent turns and declines >500-char inputs instead of truncating', async () => {
    // 1. Forged 10-turn non-English history triggers at most 1 current + 3 prior = 4 LLM calls.
    const longHistory = Array.from({ length: 10 }, (_, i) => `Quelles sont les nouvelles sur le sujet numéro ${i + 1} aujourd'hui ?`);
    const current = 'Quels sont les derniers tremblements de terre ?';
    const fanoutEnv = withStubbedRetrievalEnv(DIGEST, (q) => ({
      content: q === current ? 'What are the latest earthquakes?' : 'What is the news on the topic today?',
    }));
    try {
      const ctx = await assembleAnalystContext(
        undefined,
        'all',
        `${current} ${longHistory[longHistory.length - 1]}`,
        current,
        { routingDecisionPromise: DEFAULT_ROUTING, priorUserTurns: longHistory },
      );
      assert.equal(fanoutEnv.llmCalls.length, 4);
      assert.ok(ctx.articleCitations?.some((c) => c.title === QUAKE));
    } finally {
      fanoutEnv.restore();
    }

    // 2. Prior turn > 500 chars with country past char 500 is not truncated: Lebanon stays intact.
    const longPrior = `${'Quelle est la situation politique et économique '.repeat(12)}au Liban ?`;
    assert.ok(longPrior.length > 500);
    const overLimitEnv = withStubbedRetrievalEnv(DIGEST, () => ({ content: 'And oil prices?' }));
    try {
      const ctx = await assembleAnalystContext(
        undefined,
        'all',
        `Et les prix du pétrole ? ${longPrior}`,
        'Et les prix du pétrole ?',
        { routingDecisionPromise: DEFAULT_ROUTING, priorUserTurns: [longPrior] },
      );
      const titles = ctx.articleCitations?.map((c) => c.title) ?? [];
      assert.ok(titles.includes(BEIRUT), `expected Beirut story from untruncated long prior turn, got ${JSON.stringify(titles)}`);
      assert.equal(overLimitEnv.llmCalls.length, 1, 'over-limit prior turn must not be sent to translation LLM');
    } finally {
      overLimitEnv.restore();
    }
  });

  it('excludes openrouter-free-backup, fires onProviderAccepted only on provider calls (not cache hits), and honors abort signal', async () => {
    const frQuake = 'Quels sont les derniers tremblements de terre ?';

    // 1. When paid and primary free OpenRouter fail, translation never falls back to openrouter-free-backup (NVIDIA).
    const backupEnv = withStubbedRetrievalEnv(DIGEST, () => ({ status: 503 }));
    try {
      await assembleAnalystContext(undefined, 'all', frQuake, frQuake, { routingDecisionPromise: DEFAULT_ROUTING });
      assert.equal(backupEnv.llmCalls.length, 2, 'should try openrouter and openrouter-free only, not openrouter-free-backup');
      assert.ok(
        backupEnv.llmModels.every((m) => !m.includes('nvidia')),
        `expected no NVIDIA free-backup model in ${JSON.stringify(backupEnv.llmModels)}`,
      );
    } finally {
      backupEnv.restore();
    }

    // 2. onProviderAccepted fires on a cache miss that reaches a provider, not on a subsequent cache hit.
    let accepted = 0;
    const quotaEnv = withStubbedRetrievalEnv(DIGEST, () => ({ content: 'What are the latest earthquakes?' }));
    try {
      await assembleAnalystContext(undefined, 'all', frQuake, frQuake, {
        routingDecisionPromise: DEFAULT_ROUTING,
        onProviderAccepted: () => { accepted += 1; },
      });
      // The translator and the data router (#12102) each reach a provider once.
      assert.equal(accepted, 2);

      await assembleAnalystContext(undefined, 'all', frQuake, frQuake, {
        routingDecisionPromise: DEFAULT_ROUTING,
        onProviderAccepted: () => { accepted += 1; },
      });
      assert.equal(accepted, 2, 'cache hit must not fire onProviderAccepted');
      assert.equal(quotaEnv.llmCalls.length, 1);
    } finally {
      quotaEnv.restore();
    }

    // 3. An aborted request signal prevents any translation provider call.
    const abortController = new AbortController();
    abortController.abort();
    const abortEnv = withStubbedRetrievalEnv(DIGEST, () => ({ content: 'What are the latest earthquakes?' }));
    try {
      await assembleAnalystContext(undefined, 'all', frQuake, frQuake, {
        routingDecisionPromise: DEFAULT_ROUTING,
        signal: abortController.signal,
      });
      assert.equal(abortEnv.llmCalls.length, 0);
    } finally {
      abortEnv.restore();
    }
  });

  it('translates short Spanish, Portuguese, and Italian questions and place-only follow-ups (#12119)', async () => {
    const esTurn1 = '¿Está saliendo capital extranjero de Brasil?';
    const esTurn2 = '¿Y en Turquía?';
    const esEnv = withStubbedRetrievalEnv(DIGEST, (q) => ({
      content: q === esTurn1 ? 'Is foreign capital leaving Brazil?' : q === esTurn2 ? 'What about Turkey?' : '',
    }));
    try {
      await assembleAnalystContext(
        undefined,
        'all',
        `${esTurn2} ${esTurn1}`,
        esTurn2,
        { routingDecisionPromise: DEFAULT_ROUTING, priorUserTurns: [esTurn1] },
      );
      assert.equal(esEnv.llmCalls.length, 2, 'both the short Spanish question and its place-only follow-up must translate');
    } finally {
      esEnv.restore();
    }

    const ptQuestion = 'O capital estrangeiro está saindo do Brasil?';
    const ptEnv = withStubbedRetrievalEnv(DIGEST, () => ({ content: 'Is foreign capital leaving Brazil?' }));
    try {
      await assembleAnalystContext(undefined, 'all', ptQuestion, ptQuestion, { routingDecisionPromise: DEFAULT_ROUTING });
      assert.equal(ptEnv.llmCalls.length, 1, 'short Portuguese question must translate');
    } finally {
      ptEnv.restore();
    }

    const itQuestion = "Come va l'economia in Italia?";
    const itEnv = withStubbedRetrievalEnv(DIGEST, () => ({ content: 'How is the economy doing in Italy?' }));
    try {
      await assembleAnalystContext(undefined, 'all', itQuestion, itQuestion, { routingDecisionPromise: DEFAULT_ROUTING });
      assert.equal(itEnv.llmCalls.length, 1, 'short Italian question must translate');
    } finally {
      itEnv.restore();
    }
  });
});

describe('cyber and company-beneficiary retrieval', () => {
  it('drops generic company/benefit framing words and folds spaced cyber compounds', () => {
    assert.deepEqual(
      resolveQuestionScope('Give me 10 companies that will benefit from what is happening with cyber.').keywords,
      ['cyber'],
    );
    assert.deepEqual(
      resolveQuestionScope('Give me 5 companies that will benefit from what is happening in cyber security now.').keywords,
      ['cybersecurity'],
    );
    assert.deepEqual(
      resolveQuestionScope('Which companies are affected by recent cyber attacks and cyber threats?').keywords,
      ['cyberattacks', 'cyberthreats'],
    );
    assert.deepEqual(
      resolveQuestionScope('Give me 5 companies that will be hurt by what is happening in the Middle East.').keywords,
      [],
    );
  });

  it('matches real cybersecurity/cyberattack articles and rejects unrelated "companies" and "security" noise', () => {
    const portCyber = "South Africa's ports face fresh disruption after cyber threat";
    const ipoCyber = "Japan's biggest IPO of 2026 suspended after cyberattack";
    const digestItems = [
      item('DHS, DOJ, and Homeland Security Task Force Partners Indict Florida Man for Providing Material Support to a Foreign Terrorist Organization', 90),
      item('Security expert: Poland should consider intercepting Russian missiles over Ukraine', 85),
      item('OIL PRICE HIKE! oil companies will implement a price hike on petroleum products', 80),
      item('Tesla, SpaceX end talks to combine companies over core disagreement', 75),
      item('Key member of sadistic online network sentenced for murder in cyber grooming case', 70),
      item(portCyber, 60),
      item(ipoCyber, 55),
    ];
    for (const q of [
      'Give me 10 companies that will benefit from what is happening with cyber.',
      'Give me 5 companies that will benefit from what is happening in cyber security now.',
    ]) {
      const titles = titlesOf(selectRelevantArticles(digestItems, q, q));
      assert.deepEqual(titles, [portCyber, ipoCyber], q);
    }
  });

  it('pulls GDELT cyber topic headlines into scope even under market focus and outranks unrelated topics', () => {
    const gdelt = {
      fetchedAt: '2026-12-07T12:30:00.000Z',
      topics: [
        {
          id: 'sanctions',
          fetchedAt: '2026-12-07T12:30:00.000Z',
          articles: [
            { title: 'Which Foreign Companies Doing Business in Cuba Face U.S. Sanctions?', source: 'cubaheadlines.com', date: '20261207T123000Z' },
          ],
        },
        {
          id: 'cyber',
          fetchedAt: '2026-12-07T12:30:00.000Z',
          articles: [
            { title: 'GITEX 2026: UAE Leads Quantum-Proof Cybersecurity Amid Rising AI Threats', source: 'gulfnews.com', date: '20261207T123000Z' },
            { title: "Japan's biggest IPO of 2026 suspended after cyberattack", source: 'aljazeera.com', date: '20261207T123000Z' },
            { title: "South Korea's LG battery plants hit by cyberattack", source: 'example.com', date: '20261207T123000Z' },
            { title: 'Key member of online network sentenced in cyber grooming case', source: 'cedarnews.net', date: '20261207T123000Z' },
            { title: 'Cyberattacks hamper Asia Inc, from factory floors to IPOs', source: 'asiaone.com', date: '20261207T123000Z' },
            { title: 'NATO Simulates Europe-Wide Cyberattack in Largest-Ever Digital Defense Drills', source: 'kyivpost.com', date: '20261207T123000Z' },
          ],
        },
      ],
    };
    const out = buildHeadlinesFromGdeltIntel(gdelt, 'market', ['cybersecurity'], Date.UTC(2026, 11, 7, 12, 40));
    assert.ok(out.includes('UAE Leads Quantum-Proof Cybersecurity'), out);
    assert.ok(out.includes("Japan's biggest IPO of 2026 suspended after cyberattack"), out);
    assert.ok(out.includes('NATO Simulates Europe-Wide Cyberattack'), out);
    assert.ok(!out.includes('Foreign Companies Doing Business in Cuba'), 'sanctions story must not outrank cyber topic');
    assert.ok(!out.includes('cyber grooming'), 'real cybersecurity/cyberattack headlines must outrank unrelated cyber grooming story');

    // Even with fewer than 5 matching cybersecurity headlines, the topic preference
    // must not qualify an unrelated "cyber grooming" crime story alongside them.
    const sparse = {
      fetchedAt: '2026-12-07T12:30:00.000Z',
      topics: [{
        id: 'cyber',
        fetchedAt: '2026-12-07T12:30:00.000Z',
        articles: [
          { title: 'GITEX 2026: UAE Leads Quantum-Proof Cybersecurity Amid Rising AI Threats', source: 'gulfnews.com', date: '20261207T123000Z' },
          { title: "Japan's biggest IPO of 2026 suspended after cyberattack", source: 'aljazeera.com', date: '20261207T123000Z' },
          { title: 'Key member of online network sentenced in cyber grooming case', source: 'cedarnews.net', date: '20261207T123000Z' },
        ],
      }],
    };
    const sparseOut = buildHeadlinesFromGdeltIntel(sparse, 'all', ['cybersecurity'], Date.UTC(2026, 11, 7, 12, 40));
    assert.ok(sparseOut.includes('UAE Leads Quantum-Proof Cybersecurity'), sparseOut);
    assert.ok(sparseOut.includes("Japan's biggest IPO of 2026 suspended after cyberattack"), sparseOut);
    assert.ok(!sparseOut.includes('cyber grooming'), 'topic preference must not pull unrelated cyber-grooming headline into a sparse keyword-matched result');
  });

  it('preserves protected names in live-headline scoring and keeps spaced cyber forecast matches working', () => {
    const gdelt = {
      fetchedAt: '2026-12-07T12:30:00.000Z',
      topics: [{
        id: 'military',
        fetchedAt: '2026-12-07T12:30:00.000Z',
        articles: [
          { title: 'Hamas rejects new ceasefire terms', source: 'reuters.com', date: '20261207T120000Z' },
          { title: 'Syrian troops deploy to Hama', source: 'apnews.com', date: '20261207T122000Z' },
        ],
      }],
    };
    const scope = resolveQuestionScope('What happened to Hamas?');
    const live = buildHeadlinesFromGdeltIntel(gdelt, 'all', scope.keywords, Date.UTC(2026, 11, 7, 12, 40), null, scope.names);
    assert.ok(live.includes('Hamas rejects new ceasefire terms'), live);
    assert.ok(!live.includes('Syrian troops deploy to Hama'), 'protected name Hamas must not expand to Hama in live headlines');

    const japanCyber = resolveQuestionScope('How could cyber attacks affect Japan?');
    const forecasts = buildForecasts({
      predictions: [
        { title: 'Cyber attack disrupts European payments', region: 'Europe', domain: 'Cyber', probability: 0.42 },
        { title: 'Oil transit halted in Hormuz', region: 'Middle East', domain: 'Energy', probability: 0.55 },
      ],
    }, japanCyber);
    assert.ok(forecasts.includes('Cyber attack disrupts European payments'), forecasts);
    assert.ok(!forecasts.includes('Oil transit halted in Hormuz'), forecasts);

    // A multi-word region ("Middle East") matched via GeoScope must not match an
    // unrelated headline that only carries the word "East" ("Copper Mountain East"),
    // and abbreviated country questions ("the UK") must still match UK/Britain aliases.
    const regionGdelt = {
      fetchedAt: '2026-12-07T12:30:00.000Z',
      topics: [{
        id: 'nuclear',
        fetchedAt: '2026-12-07T12:30:00.000Z',
        articles: [
          { title: 'Copper Mountain East, Wyoming uranium drill targets defined', source: 'nugget.ca', date: '20261207T120000Z' },
          { title: 'Middle East diplomatic talks stall over Gulf shipping', source: 'reuters.com', date: '20261207T115000Z' },
          { title: 'UK naval task force deploys near Hormuz as Britain weighs escorts', source: 'bbc.co.uk', date: '20261207T114000Z' },
        ],
      }],
    };
    const meScope = resolveQuestionScope('Give me 5 companies that will be hurt by what is happening in the Middle East.');
    const meLive = buildHeadlinesFromGdeltIntel(regionGdelt, 'all', meScope.keywords, Date.UTC(2026, 11, 7, 12, 40), null, meScope.names, meScope.scope);
    assert.ok(meLive.includes('Middle East diplomatic talks'), meLive);
    assert.ok(!meLive.includes('Copper Mountain East'), 'Middle East scope must not match standalone "East" in Wyoming');
  });

  it('matches abbreviated country names (UK/Britain) in assembleAnalystContext live headlines', async () => {
    const gdelt = {
      fetchedAt: '2026-12-07T12:30:00.000Z',
      topics: [{
        id: 'military',
        fetchedAt: '2026-12-07T12:30:00.000Z',
        articles: [
          { title: 'UK military barracks evacuated after suspicious package', source: 'bbc.co.uk', date: '20261207T110000Z' },
          { title: 'Britain expands North Sea naval patrols', source: 'reuters.com', date: '20261207T105000Z' },
          { title: 'Brazil announces Amazon border radar upgrade', source: 'example.com', date: '20261207T122500Z' },
        ],
      }],
    };
    const env = withStubbedRetrievalEnv([], () => ({ content: '' }), { 'intelligence:gdelt-intel:v1': gdelt });
    try {
      const ctx = await assembleAnalystContext(undefined, 'all', 'What is happening in the UK?', 'What is happening in the UK?');
      assert.ok(ctx.liveHeadlines.includes('UK military barracks evacuated'), ctx.liveHeadlines);
      assert.ok(ctx.liveHeadlines.includes('Britain expands North Sea naval patrols'), ctx.liveHeadlines);
      assert.ok(!ctx.liveHeadlines.includes('Brazil announces Amazon'), ctx.liveHeadlines);
    } finally {
      env.restore();
    }
  });
});
