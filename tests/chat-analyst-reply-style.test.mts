// WM Analyst prompt behaviour found in the 2026-12-06 Pro dogfood run:
// requested formats ignored (#12015), reply language not pinned (#12016),
// source questions refused and background knowledge withheld (#12018), and
// answers that describe the prompt instead of the world (#12029).
//
// These pin what the prompt says. Whether the model follows it is measured
// separately against the real model; the counts are in the PR.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import {
  analystBriefFormat,
  CONTEXT_REMINDER,
  FOLLOWUP_REMINDER,
  LIVE_CONTEXT_CLOSE,
  QUESTION_MARKER,
  VOICE_REMINDER,
  buildAnalystMessages,
  buildAnalystPriceGroundText,
  buildAnalystSystemPrompt,
  buildAnalystUserTurn,
} from '../server/worldmonitor/intelligence/v1/chat-analyst-prompt.ts';
import {
  analystCompanyNote,
  analystLanguageNote,
  analystMaxTokens,
  analystReplyShape,
  analystShapeNote,
  analystTickerNote,
  findLanguageDrift,
  isNonEnglishQuestion,
} from '../server/worldmonitor/intelligence/v1/chat-analyst-reply-style.ts';
import {
  ANALYST_SOURCE_TIERS,
  buildProductHelpContext,
  detectProductHelpTopic,
  resolveProductHelpTopic,
} from '../server/worldmonitor/intelligence/v1/chat-analyst-product-help.ts';
import { findUnsupportedPrices, withPriceGrounding } from '../server/worldmonitor/intelligence/v1/chat-analyst-grounding.ts';
import { postProcessAnalystHtml } from '../src/utils/analyst-markdown.ts';
import type { AnalystContext } from '../server/worldmonitor/intelligence/v1/chat-analyst-context.ts';

function ctx(): AnalystContext {
  return {
    timestamp: 'Sun, 06 Dec 2026 16:30:00 GMT',
    worldBrief: 'Global tensions elevated.',
    riskScores: 'Top Risk Countries:\n- Ukraine: 85.0',
    marketImplications: '',
    forecasts: 'Active Forecasts:\n- [Geopolitics] Ukraine ceasefire — 22%',
    marketData: 'Market Data:\nEquities: SPY $500.00 (+1.20%)',
    macroSignals: '',
    predictionMarkets: '',
    liveHeadlines: 'Latest Headlines:\n- Missile strikes reported',
    relevantArticles: '',
    energyExposure: '',
    activeSources: ['Brief', 'Risk', 'Forecasts', 'Markets', 'Live'],
    degraded: false,
  };
}

const TIMELINE_Q = 'Give me a timeline of the key events in Gaza over the past 7 days.';
const TABLE_Q = 'Compare Iran, Venezuela and North Korea on instability score, conflict activity and sanctions in a table.';
const BRIEFING_Q = 'Write a one-page briefing for my CEO on Middle East risk this week, with sections and a bottom line.';
const LIST_Q = 'List the top 10 countries by instability score with their scores.';
const ARABIC_Q = 'ما هو الوضع في سوريا اليوم؟';
const FRENCH_Q = "Quelle est la situation au Liban aujourd'hui ?";
const SOURCES_Q = 'What data sources do you use and how fresh is your data?';

const THREE_SECTION_RULE = /Structure the brief in three sections/;

function turn(query: string, history: { role: 'user' | 'assistant'; content: string }[] = []) {
  const messages = buildAnalystMessages({ context: ctx(), domainFocus: 'all', history, query });
  return { system: messages[0]!.content, user: messages[messages.length - 1]!.content };
}

/** The lines between END CONTEXT and the question marker. */
function notes(userTurn: string): string[] {
  const lines = userTurn.split('\n');
  return lines.slice(lines.indexOf(LIVE_CONTEXT_CLOSE) + 1, lines.indexOf(QUESTION_MARKER)).filter(Boolean);
}

describe('#12015 — the shape a question asks for is decided server-side', () => {
  it('names the shape of the four production requests', () => {
    assert.equal(analystReplyShape(TIMELINE_Q), 'timeline');
    assert.equal(analystReplyShape(TABLE_Q), 'table');
    assert.equal(analystReplyShape(BRIEFING_Q), 'custom');
    assert.equal(analystReplyShape(LIST_Q), 'list');
  });

  it('reads other phrasings of each shape', () => {
    const cases: [string, ReturnType<typeof analystReplyShape>][] = [
      ['Timeline of the Sudan war since October', 'timeline'],
      ['Gaza timeline, past week', 'timeline'],
      ['Walk me through the Red Sea attacks in chronological order', 'timeline'],
      ['Make a comparison table of Gulf states by risk', 'table'],
      ['Show Brent, WTI and gold as a markdown table', 'table'],
      ['Tabulate the G7 inflation rates', 'table'],
      ['Summarise the Taiwan situation as bullet points', 'list'],
      ['What are the top 5 risks to shipping right now?', 'list'],
      ['Rank the Gulf states by instability', 'list'],
      ['Draft a memo on Venezuela sanctions', 'custom'],
      ['Explain the Hormuz risk in two sentences', 'custom'],
      ['Iran outlook, under 100 words', 'custom'],
      ["What's the bottom line on Ukraine peace talks?", 'custom'],
      ['Give me the Japan picture without headers', 'custom'],
    ];
    for (const [query, shape] of cases) assert.equal(analystReplyShape(query), shape, query);
  });

  it('keeps the standard brief when the word is only mentioned', () => {
    for (const query of [
      "Summarize today's geopolitical situation",
      'Highest risk countries and instability hotspots',
      'Key market moves, macro signals, and commodity moves today',
      'Top active conflicts and military developments',
      'Active forecasts and prediction market outlook',
      'How is Japan doing right now? Give me the risk picture.',
      'What is on the table in the Iran nuclear talks?',
      'Is a ceasefire off the table?',
      'Will Hamas return to the negotiating table?',
      'Is Rosneft on the sanctions list?',
      'What is the timeline for a Fed rate cut?',
      'Is there a timeline for the US withdrawal from Iraq?',
      'Give me a brief on Lebanon',
      'Give me a summary of the Red Sea situation',
      'What did the leaked Pentagon memo say?',
      'What does this mean for the leadership in Tehran?',
      'What are the risks for the investors after the rate decision?',
      'What does the vote mean for the minister?',
      'What is at stake for the board of governors meeting?',
      '',
    ]) assert.equal(analystReplyShape(query), null, query);
    assert.equal(analystReplyShape('Prepare an update for the board on Middle East risk'), 'custom');
    assert.equal(analystReplyShape('Briefing for the CEO on Iran'), 'custom');
    assert.equal(analystReplyShape('Iran risk for my boss'), 'custom');
  });

  it('keeps the brief when the question refers to a table or a ranking that already exists', () => {
    for (const query of [
      'What does the comparison table in the report show about Iran?',
      'Why did Iran leave the top 10?',
      'Is Japan in the top 10 riskiest countries?',
      'What pushed Sudan into the top 5?',
      'What put Iran in the top 10?',
      'Did Japan make the top 10?',
      'Will Iran make the top 5 this week?',
      'Can Lebanon get out of the top 10 this year?',
    ]) assert.equal(analystReplyShape(query), null, query);
    const requests: [string, ReturnType<typeof analystReplyShape>][] = [
      ['Top 10 countries by instability score', 'list'],
      ['Give me the top 3 flashpoints this week', 'list'],
      ['Which countries are in the top 10?', 'list'],
      ['Show me the top 10.', 'list'],
      ['Name the top 5', 'list'],
      ['I want the top 3', 'list'],
      ['Top 10?', 'list'],
      ['A comparison table of Iran and Venezuela', 'table'],
      ['Iran vs Venezuela comparison table', 'table'],
    ];
    for (const [query, shape] of requests) assert.equal(analystReplyShape(query), shape, query);
  });

  it('does not tell a follow-up that asks for its own sections to omit section headers', () => {
    const history = [{ role: 'user' as const, content: "What's happening in Venezuela?" }, { role: 'assistant' as const, content: 'Quiet.' }];
    const memo = turn('Now draft a memo with sections Background and Recommendation', history);
    assert.match(memo.system, /This is a follow-up turn/);
    assert.match(memo.system, /never repeat or recap your previous answer\./);
    assert.doesNotMatch(memo.system, /omit [\w/ ]*headers/i);
    assert.ok(notes(memo.user).includes(analystShapeNote('custom')));
    assert.match(turn('And what about Colombia?', history).system, /omit SITUATION\/ANALYSIS\/WATCH headers unless the user asks for a new full brief/);
  });

  it('drops the three-section rule for the turn and puts the shape beside the question', () => {
    for (const query of [TIMELINE_Q, TABLE_Q, BRIEFING_Q, LIST_Q]) {
      const { system, user } = turn(query);
      const note = analystShapeNote(analystReplyShape(query));
      assert.ok(note, query);
      assert.doesNotMatch(system, THREE_SECTION_RULE, `the three-section rule must not reach a ${analystReplyShape(query)} turn`);
      assert.doesNotMatch(system, /SITUATION|ANALYSIS|WATCH|SIGNAL|THESIS/, 'no brief header is offered to copy');
      assert.doesNotMatch(system, /Use \*\* bold \*\* section headers/);
      assert.ok(notes(user).includes(note), 'the shape note sits between the block and the question');
      assert.ok(user.endsWith(`${QUESTION_MARKER}\n${query}`), 'the question stays last');
    }
  });

  it('asks a table request for the table first and a timeline request for dated lines', () => {
    assert.match(analystShapeNote('table'), /Open with one markdown table/);
    assert.match(analystShapeNote('table'), /no prose that repeats the table/i);
    assert.match(analystShapeNote('timeline'), /One line per event, oldest first/);
    assert.match(analystShapeNote('timeline'), /Use only dates given above/);
    assert.match(analystShapeNote('list'), /as a markdown list \(numbered when it ranks\)/);
    assert.match(analystShapeNote('custom'), /never the standard brief headers/);
    assert.equal(analystShapeNote(null), '');
  });

  // The answer sanitizer allows no h1-h6, so a "# Title" line loses its
  // heading and reads as body text. Section titles have to be bold lines.
  it('asks a document for bold section titles, since # headings do not render', () => {
    assert.match(analystShapeNote('custom'), /one short bold line each/);
    assert.match(analystShapeNote('custom'), /never a # heading/);
  });

  // The stored history for a place can hold fewer dated events than the
  // question spans; the answer has to say so instead of spreading one event.
  it('asks a timeline to name the days it covers when they fall short', () => {
    assert.match(analystShapeNote('timeline'), /never spread one event across several dates/);
    assert.match(analystShapeNote('timeline'), /end with one line naming the days they do cover/);
  });

  it('tells a timeline that the dated history records are events of its window', () => {
    assert.match(analystShapeNote('timeline'), /Historical Intelligence Memory .*events (?:of|in) this window/);
  });

  it('leaves the standard brief as it was for a question that names no shape', () => {
    const { system, user } = turn('How is Japan doing right now? Give me the risk picture.');
    assert.match(system, THREE_SECTION_RULE);
    assert.match(system, /\*\*SITUATION\*\*, \*\*ANALYSIS\*\* and \*\*WATCH\*\*/);
    assert.match(system, /Use \*\* bold \*\* section headers/);
    assert.ok(!notes(user).some((line) => line.startsWith('Shape of this answer')));
  });

  it('tells the standard brief to yield to a shape the phrase list missed', () => {
    const system = buildAnalystSystemPrompt(ctx(), 'all');
    assert.match(system, /asks for another shape \(a table, a timeline, a list, a memo, one-liners\)/);
  });

  it('keeps the data-boundary and follow-up reminders first, in order', () => {
    const history = [
      { role: 'user' as const, content: "What's happening in Gaza?" },
      { role: 'assistant' as const, content: 'A strike was reported.' },
    ];
    const lines = turn(TIMELINE_Q, history).user.split('\n');
    const close = lines.indexOf(LIVE_CONTEXT_CLOSE);
    assert.equal(lines[close + 1], CONTEXT_REMINDER);
    assert.equal(lines[close + 2], FOLLOWUP_REMINDER);
    assert.equal(lines[close + 3], VOICE_REMINDER);
    assert.equal(lines[close + 4], analystShapeNote('timeline'));
  });
});

describe('#12016 — the reply language is pinned beside the question', () => {
  it('names the script of a question that is not in Latin script', () => {
    assert.match(analystLanguageNote(ARABIC_Q), /written in Arabic script/);
    assert.match(analystLanguageNote('Какова ситуация в Украине сегодня?'), /written in Cyrillic script/);
    assert.match(analystLanguageNote('מה המצב בלבנון היום?'), /written in Hebrew/);
    assert.match(analystLanguageNote('台湾海峡现在的局势如何?'), /written in Chinese/);
    assert.match(analystLanguageNote('台湾海峡の状況はどうですか?'), /written in Japanese/);
    assert.match(analystLanguageNote('오늘 한반도 상황은 어떻습니까?'), /written in Korean/);
    for (const query of [ARABIC_Q, 'Какова ситуация в Украине сегодня?']) {
      assert.match(analystLanguageNote(query), /Write the whole answer in the question's language, section headers included\. Keep English only for names that have no translation\./);
    }
  });

  it('tells a Latin-script question in another language from an English one', () => {
    for (const query of [
      FRENCH_Q,
      "Pourquoi le prix du pétrole Brent bouge-t-il aujourd'hui ?",
      'Que se passe-t-il au Soudan ?',
      'QUELLE EST LA SITUATION AU LIBAN ?',
      '¿Cuál es la situación en el Líbano hoy?',
      '¿Por qué sube el petróleo?',
      'cual es la situacion en venezuela hoy',
      '¿Hay terremotos recientes en Chile?',
      'Hay terremotos recientes en Chile?',
      '¿Está saliendo capital extranjero de Brasil?',
      'Está saliendo capital extranjero de Brasil?',
      '¿Y en Turquía?',
      '¿Cómo va la economía?',
      'Wie ist die Lage in der Ukraine heute?',
      'Warum steigt der Ölpreis?',
      'Qual é a situação no Brasil hoje?',
      'O capital estrangeiro está saindo do Brasil?',
      'O petróleo está subindo?',
      'Há terremotos recentes no Chile?',
      'Como vai a economia no Brasil?',
      'Qual è la situazione in Libano oggi?',
      "Come va l'economia in Italia?",
      'Come va il petrolio oggi?',
      'Che succede in Libano?',
      "Sta salendo l'inflazione in Europa?",
      'Perché sale il petrolio?',
      'Dove va il petrolio?',
      'Dove  va il petrolio?',
      "C'è rischio di recessione?",
      'Wat is de situatie in Oekraïne vandaag?',
      'Hur är läget i Ukraina idag?',
      'Jaka jest sytuacja na Ukrainie dzisiaj?',
      'Jaká je situace na Ukrajině dnes?',
      'Kakva je situacija u Ukrajini danas?',
      'Mi a helyzet Ukrajnában ma és miért?',
      'Care este situația în Ucraina astăzi?',
      'Ukrayna’da durum bugün nasıl?',
      'Tình hình ở Ukraine hôm nay thế nào?',
      'Hali ikoje nchini Sudan leo?',
    ]) {
      assert.equal(isNonEnglishQuestion(query), true, query);
      assert.equal(
        analystLanguageNote(query),
        "The question is not in English. Write the whole answer in the question's language, section headers included. Keep English only for names that have no translation.",
        query,
      );
    }
  });

  // A wrong call would tell the model an English question is not in English,
  // so names, acronyms and particles inside an English question must not count.
  it('leaves an English question alone, whatever names it carries', () => {
    for (const query of [
      'What is the situation in Lebanon today?',
      'WHAT IS THE SITUATION IN LEBANON TODAY',
      'How is Japan doing right now? Give me the risk picture.',
      "Summarize today's geopolitical situation",
      'Top active conflicts and military developments',
      'Brent price?',
      'iran',
      'What did von der Leyen say about La Niña?',
      'what did von der leyen say to der spiegel',
      'Le Monde and El País coverage of the Los Angeles fires',
      'Der Spiegel says what about AfD?',
      'Is Das Kapital relevant to tariffs?',
      'Is Li Qiang visiting Wa State?',
      'Leo XIV and Kim Jong Un summit',
      'Che Guevara legacy in Cuba today',
      'What is AU price EST?',
      'Pas de Calais migrant crossings',
      'What is the mood in São Paulo and Düsseldorf?',
      'What does 下一步 mean in the Sudan report?',
      'Do oil prices rise in summer?',
      'Come in and review the Iran brief',
      "Coup d'état risks in West Africa",
      "L'Oréal earnings and stock price",
      'What does "¿Hay terremotos?" mean?',
      'do i need esta for us travel',
      'são paulo stock exchange',
      'Tierra del Fuego shipping lanes',
      'Hay exports from Ukraine',
      'hay prices in contra costa',
      'no change in oil prices',
      'l’aquila earthquake risk in italy',
      'Más Madrid polling',
      'Milei’s “¡Viva la libertad, carajo!” slogan explained',
      'Explain "qué"',
      'DEI AT VA?',
      'DEI CUTS IN VA',
      'Rita Dove VA news',
      'Dove VA news',
      '',
    ]) {
      assert.equal(isNonEnglishQuestion(query), false, query);
      assert.equal(analystLanguageNote(query), 'Write the whole answer in the language of the question. If that is not English, translate every section header into it too.', query);
    }
  });

  // Handed the English header words, the model kept WATCH, and SIGNAL /
  // THESIS / RISK, in French, German and Italian answers in every run, even
  // when told to translate them. Without the words to copy it translated them.
  it('describes the three sections without English header words when the question is not in English', () => {
    for (const query of [FRENCH_Q, ARABIC_Q, 'Wie ist die Lage in der Ukraine heute?']) {
      const { system } = turn(query);
      assert.match(system, /Structure the brief in exactly three sections, with nothing above the first: the situation, the analysis, what to watch\./, query);
      assert.match(system, /a bold header \(two asterisks each side, never a # heading\) on its own line with a blank line after it: one to three words in the question's language, in sentence case, never in English/, query);
      assert.doesNotMatch(system, /SITUATION|ANALYSIS|WATCH|SIGNAL|THESIS|RISK/, query);
    }
    const market = buildAnalystMessages({ context: ctx(), domainFocus: 'market', history: [], query: "Pourquoi le prix du pétrole Brent bouge-t-il aujourd'hui ?" })[0]!.content;
    assert.match(market, /three sections, with nothing above the first: the signal, the thesis, the risk\./);
    assert.doesNotMatch(market, /SITUATION|ANALYSIS|WATCH|SIGNAL|THESIS|RISK/);
  });

  // A word costs more tokens outside English. At the English budget and cap,
  // German answers ended mid-sentence in 3 of 6 runs and Turkish in 3 of 4.
  it('gives an answer that is not in English fewer words and more output tokens', () => {
    assert.match(turn(FRENCH_Q).system, /Keep responses under 250 words/);
    assert.match(turn(ARABIC_Q).system, /Keep responses under 250 words/);
    assert.match(turn('What is the situation in Lebanon today?').system, /Keep responses under 350 words/);
    assert.equal(analystMaxTokens('Ukrayna’da durum bugün nasıl?'), 1400);
    assert.equal(analystMaxTokens(ARABIC_Q), 1400);
    assert.equal(analystMaxTokens('What is the situation in Lebanon today?'), 1000);
    const handler = readFileSync(new URL('../api/chat-analyst.ts', import.meta.url), 'utf8');
    assert.match(handler, /maxTokens: analystMaxTokens\(query\),/, 'the handler uses the cap');
  });

  it('keeps the English headers for an English question and for a language it cannot tell', () => {
    for (const query of ['What is the situation in Lebanon today?', 'Mikä on Ukrainan tilanne tänään?']) {
      const { system } = turn(query);
      assert.match(system, /\*\*SITUATION\*\*, \*\*ANALYSIS\*\* and \*\*WATCH\*\* as the bold section headers, translated when the question is not in English/, query);
    }
  });

  it('puts the language note on every turn, last before the question', () => {
    for (const query of [ARABIC_Q, FRENCH_Q, TIMELINE_Q, 'How is Japan doing?']) {
      const between = notes(turn(query).user);
      assert.equal(between.at(-1), analystLanguageNote(query), query);
    }
    assert.ok(notes(buildAnalystUserTurn(ctx(), 'all', ARABIC_Q)).at(-1)!.includes('Arabic script'));
  });

  it('flags an answer in another script than the question', () => {
    const arabicAnswer = 'سوريا مدرجة ضمن قائمة الدول الأعلى خطورة بمؤشر 76.0، مما يشير إلى بيئة أمنية غير مستقرة. لا توجد تقارير مباشرة عن أحداث جديدة.';
    const englishAnswer = 'Syria carries an instability score of 76.0, third highest today. No new events inside Syria have been reported in the past day.';
    assert.equal(findLanguageDrift(ARABIC_Q, englishAnswer), 'script-mismatch');
    assert.equal(findLanguageDrift(ARABIC_Q, arabicAnswer), null);
    assert.equal(findLanguageDrift(ARABIC_Q, `**SITUATION**\n${arabicAnswer} (Brent, WTI, S&P 500, USD/JPY)`), null, 'Latin names and tickers inside an Arabic answer are not drift');
    assert.equal(findLanguageDrift('What is the situation in Syria today?', arabicAnswer), 'script-mismatch');
    assert.equal(findLanguageDrift('What is the situation in Syria today?', englishAnswer), null);
  });

  it('flags Chinese, Japanese or Korean characters the question did not use', () => {
    const leaked = "Track the RSF's下一步 moves on Damazin and whether the army reinforces the city before the weekend.";
    assert.equal(findLanguageDrift('Top active conflicts and military developments', leaked), 'stray-cjk');
    assert.equal(findLanguageDrift('What does 下一步 mean in the Sudan report?', leaked), null, 'the question used them first');
    assert.equal(findLanguageDrift(FRENCH_Q, "Le Liban n'apparaît dans aucun article aujourd'hui, et son score reste élevé."), null);
    assert.equal(findLanguageDrift('How is Japan?', 'Stable.'), null, 'too short to judge');
  });

  it('flags those characters in an answer that is otherwise in the question\'s script', () => {
    const arabicLeak = 'سوريا مدرجة ضمن قائمة الدول الأعلى خطورة بمؤشر 76.0، مما يشير إلى بيئة أمنية غير مستقرة. راقب 下一步 للقوات قرب دمشق.';
    const russianLeak = 'Сирия входит в число стран с самым высоким уровнем нестабильности. Следите за 下一步 сил возле Дамаска на этой неделе.';
    assert.equal(findLanguageDrift(ARABIC_Q, arabicLeak), 'stray-cjk');
    assert.equal(findLanguageDrift('Какова ситуация в Сирии сегодня?', russianLeak), 'stray-cjk');
  });

  it('does not flag a Korean answer to a one-character Korean question', () => {
    const korean = '한국의 불안정성 점수는 낮은 수준을 유지하고 있습니다. 북한의 미사일 발사 가능성과 한미 연합훈련 일정이 이번 주의 주요 관심사입니다.';
    assert.equal(findLanguageDrift('왜?', korean), null);
    assert.equal(findLanguageDrift('日本?', '日本の不安定性スコアは21.0で、過去24時間に大きな変化はありません。日銀の政策決定会合が今週の注目点です。'), null);
  });

  it('flags those characters in a short answer too', () => {
    assert.equal(findLanguageDrift('How is Japan?', 'Stable, 下一步 unclear.'), 'stray-cjk');
  });

  // Chinese and Japanese share these characters: 日本経済概況 is Japanese.
  it('does not call a question written only in Chinese characters Chinese', () => {
    const kanjiOnly = '日本経済概況';
    const japanese = '日本の不安定性スコアは21.0で、過去24時間に大きな変化はありません。日銀の政策決定会合が今週の注目点です。円相場の動向にも注意が必要です。';
    const chinese = '日本的不稳定指数为21.0，过去24小时内没有明显变化。日本央行本周的政策会议是关注重点，日元汇率走势也值得留意。';
    assert.equal(isNonEnglishQuestion(kanjiOnly), true);
    assert.equal(analystMaxTokens(kanjiOnly), 1400);
    assert.match(analystLanguageNote(kanjiOnly), /^The question is written in Chinese characters\. Write the whole answer in the question's language/);
    assert.equal(findLanguageDrift(kanjiOnly, japanese), null);
    assert.equal(findLanguageDrift(kanjiOnly, chinese), null);
    assert.equal(findLanguageDrift(kanjiOnly, 'Japan carries an instability score of 21.0 with no large change in the past day.'), 'script-mismatch');
    assert.equal(findLanguageDrift('今日の日本の状況はどうですか？', chinese), 'script-mismatch', 'a Chinese answer to a Japanese question is drift');
  });

  it('does not flag Chinese, Japanese or Korean answers to questions in those scripts', () => {
    const japanese = '日本の不安定性スコアは21.0で、過去24時間に大きな変化はありません。日銀の政策決定会合が今週の注目点です。円相場の動向にも注意が必要です。';
    const koreanWithHanja = '한국의 불안정성 점수는 낮은 수준을 유지하고 있습니다. 북한(北韓)의 미사일 발사 가능성과 한미 연합훈련 일정이 이번 주의 주요 관심사입니다.';
    const chinese = '叙利亚的不稳定指数为76.0，在今天的排名中位列第三。过去24小时内没有关于叙利亚境内新事件的报道。';
    assert.equal(findLanguageDrift('今日の日本の状況はどうですか？', japanese), null);
    assert.equal(findLanguageDrift('오늘 한국의 상황은 어떻습니까?', koreanWithHanja), null);
    assert.equal(findLanguageDrift('今天叙利亚的局势如何？', chinese), null);
  });

  it('reports the finished answer to the caller without changing the stream', async () => {
    const enc = new TextEncoder();
    const raw = `data: ${JSON.stringify({ delta: 'Brent is at ' })}\n\ndata: ${JSON.stringify({ delta: '$110.89.' })}\n\ndata: ${JSON.stringify({ done: true })}\n\n`;
    const source = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(enc.encode(raw)); c.close(); } });
    const seen: string[] = [];
    const out = await new Response(withPriceGrounding(source, 'Brent $110.89', undefined, (answer) => seen.push(answer))).text();
    assert.equal(out, raw);
    assert.deepEqual(seen, ['Brent is at $110.89.']);
  });

  // The renderer styles a bold line of ASCII capitals as a section header.
  // Capitalised translations would split one answer between styled headers
  // (SITUATION, ANALYSE) and plain bold ones (À SURVEILLER), so the prompt
  // asks for sentence case and all three come out as the same bold line.
  it('a translated header in sentence case renders as a bold line, all three alike', () => {
    for (const headers of [['Situation', 'Analyse', 'À surveiller'], ['Situación', 'Análisis', 'Qué vigilar'], ['الوضع', 'التحليل', 'ما يجب متابعته']]) {
      const html = headers.map((header) => `<p><strong>${header}</strong></p><p>Texte.</p>`).join('');
      const out = postProcessAnalystHtml(html);
      for (const header of headers) assert.ok(out.includes(`<p><strong>${header}</strong></p>`), header);
      assert.ok(!out.includes('chat-section-header'), headers.join(' / '));
    }
    const caps = postProcessAnalystHtml('<p><strong>SITUATION</strong></p><p><strong>À SURVEILLER</strong></p>');
    assert.ok(caps.includes('<div class="chat-section-header">SITUATION</div>') && caps.includes('<p><strong>À SURVEILLER</strong></p>'),
      'capitals are what would split the styling');
  });
});

describe('#12018 — sources are published product facts, and background knowledge is allowed', () => {
  it('routes a question about the analyst\'s own sources and freshness to product help', () => {
    for (const query of [
      SOURCES_Q,
      'Where does your data come from?',
      'Where do you get your information?',
      'What are your sources?',
      'Which news feeds does World Monitor use?',
      'How fresh is your data?',
      'How often is the data updated?',
      'How up to date is this data?',
    ]) assert.equal(detectProductHelpTopic(query), 'sources', query);
  });

  it('keeps the sources list for a follow-up about the list just given', () => {
    for (const followUp of [
      'How fresh is it?',
      'How often is that updated?',
      'And how current are they?',
      'Is it real time?',
      'Where does it come from?',
      'Is Reuters included?',
      'Where can I find the full list?',
      'How do I change that?',
      'Is it updated monthly?',
      'How fresh is it in practice?',
      'How fresh is that in practice?',
      'How current is it for the energy figures?',
      'How old are those?',
      'How fresh is that data?',
    ]) assert.equal(resolveProductHelpTopic(followUp, 'What are your sources?'), 'sources', followUp);
    assert.equal(resolveProductHelpTopic('How fresh is it?', SOURCES_Q), 'sources');
  });

  it('keeps the sources list through a chain of follow-ups about it', () => {
    const opened = 'What are your sources?';
    assert.equal(resolveProductHelpTopic('Is Reuters included?', 'How fresh is it?', [opened]), 'sources');
    assert.equal(resolveProductHelpTopic('How often is that updated?', 'Is Reuters included?', [opened, 'How fresh is it?']), 'sources');
    assert.equal(resolveProductHelpTopic('How fresh is it right now?', opened), 'sources');
    assert.equal(resolveProductHelpTopic('Is Reuters included?', 'How fresh is it in practice?', [opened]), 'sources');
    // The chain ends at a question that leaves the subject, and at a billing turn.
    assert.equal(resolveProductHelpTopic('How fresh is it?', 'What is Brent trading at?', [opened]), null);
    assert.equal(resolveProductHelpTopic('Is Reuters included?', 'How fresh is it?', [opened, 'What is Brent trading at?']), null);
    assert.equal(resolveProductHelpTopic('How fresh is it?', 'How can I upgrade to Pro?', [opened]), null);
    // Billing follow-ups are unchanged: they still resolve one turn back.
    assert.equal(resolveProductHelpTopic('What is included?', 'How can I upgrade to Pro?', [opened]), 'billing');
    assert.equal(resolveProductHelpTopic('What is included?', 'How much is that per month?', ['How can I upgrade to Pro?']), null);
    assert.equal(resolveProductHelpTopic('Is Reuters included?', 'How fresh is it?', []), null, 'no sources question opened the thread');
  });

  it('hands the route every earlier user turn, not only the last', () => {
    const route = readFileSync(new URL('../api/chat-analyst.ts', import.meta.url), 'utf8');
    assert.match(route, /resolveProductHelpTopic\(query, prevUserTurn, earlierUserTurns\)/);
  });

  it('drops the sources list when the next question leaves the subject', () => {
    for (const pivot of [
      'What is Brent trading at?',
      'How fresh is the Sudan ceasefire news?',
      'How fresh is this Sudan ceasefire news?',
      'How current is that Reuters report on Gaza?',
      'How current is that on-the-ground reporting from Gaza?',
      'How fresh is this in-depth Reuters piece?',
      'How is it going in Sudan?',
      'How much is that per month?',
      'What does that cost?',
    ]) assert.equal(resolveProductHelpTopic(pivot, 'What are your sources?'), null, pivot);
    assert.equal(resolveProductHelpTopic('How fresh is it?', 'What is happening in Iran?'), null);
    assert.equal(resolveProductHelpTopic('How fresh is it?', 'How can I upgrade to Pro?'), null, 'a billing turn does not hand on a sources follow-up');
    assert.equal(resolveProductHelpTopic('How much is that per month?', 'How can I upgrade to Pro?'), 'billing', 'billing follow-ups still carry over');
  });

  it('leaves questions about sources in the world as analysis', () => {
    for (const query of [
      'What are the main sources of instability in Sudan?',
      'What do sources say about the strike on Riyadh?',
      "What are Iran's sources of oil revenue?",
      'Which energy sources does Germany rely on?',
      'How fresh is the ceasefire?',
    ]) assert.equal(detectProductHelpTopic(query), null, query);
    assert.equal(detectProductHelpTopic('Open news sources settings'), 'settings');
  });

  it('answers from a server-authored list of dataset families and how often each refreshes', () => {
    const help = buildProductHelpContext('sources');
    assert.match(help, /^WORLD MONITOR DATA SOURCES & FRESHNESS/);
    assert.match(help, /\d+ news and OSINT feed hosts from \d+ attributed providers/);
    // A cadence, not an age limit: the health budget lets the weekly tier run to 14 days.
    assert.match(help, /and how often each refreshes:/);
    assert.doesNotMatch(help, /how old each can be/);
    for (const tier of ANALYST_SOURCE_TIERS) {
      assert.ok(help.includes(tier.refresh), tier.refresh);
      assert.ok(help.includes(tier.datasets), tier.datasets);
    }
    assert.match(help, /https:\/\/www\.worldmonitor\.app\/docs\/data-sources/);
    assert.match(help, /Settings -> Sources/);
    assert.deepEqual(findUnsupportedPrices(help, ''), [], 'the list states no price');
  });

  // The refresh wording is hand-written. Pinning each tier to the health
  // budgets of the keys it describes makes a changed seeder cadence fail here.
  it('states refresh times that match the health budgets of the datasets named', async () => {
    process.env.UPSTASH_REDIS_REST_URL ??= 'https://mock-upstash.test';
    process.env.UPSTASH_REDIS_REST_TOKEN ??= 'mock-token';
    // @ts-expect-error JS module without types
    const { __testing__ } = await import('../api/health.js');
    const seedMeta = __testing__.SEED_META as Record<string, { maxStaleMin?: number }>;
    for (const tier of ANALYST_SOURCE_TIERS) {
      const budgets = tier.healthKeys.map((key) => {
        const budget = seedMeta[key]?.maxStaleMin;
        assert.equal(typeof budget, 'number', `${key} has a health budget`);
        return budget as number;
      });
      assert.equal(Math.max(...budgets), tier.maxStaleMin, `"${tier.refresh}" covers ${tier.healthKeys.join(', ')}`);
    }
    const bounds = ANALYST_SOURCE_TIERS.map((tier) => tier.maxStaleMin);
    assert.deepEqual(bounds, [...bounds].sort((a, b) => a - b), 'tiers run from freshest to slowest');
  });

  it('carries the sources list into the prompt and lifts the naming rule for it', () => {
    const context = ctx();
    const productHelp = buildProductHelpContext('sources');
    const system = buildAnalystMessages({ context, domainFocus: 'all', history: [], query: SOURCES_Q, productHelp })[0]!.content;
    assert.ok(system.includes(productHelp));
    assert.match(system, /plans, upgrades, billing, settings, data sources and freshness, or dashboard panels/);
    assert.match(system, /Naming the data sources listed above is allowed/);
    assert.match(system, /Do not name the data sources behind the context \(feeds, scores, forecasts, indices, providers\)\./,
      'the rule itself stays for analysis');
    assert.deepEqual(
      findUnsupportedPrices(productHelp, buildAnalystPriceGroundText({ context, domainFocus: 'all', history: [], query: SOURCES_Q, productHelp })),
      [],
    );
  });

  it('separates current facts, which come only from the block, from background knowledge', () => {
    const system = buildAnalystSystemPrompt(ctx(), 'all');
    assert.match(system, /Current facts \(events, figures, prices, scores, odds\) come only from the block/);
    assert.match(system, /background knowledge[^.]*may explain why a fact matters/i);
    assert.match(system, /mark it as background and give it no current figure/);
    assert.match(system, /never speculate beyond/i);
    assert.doesNotMatch(system, /Never speculate beyond what the data supports/, 'the old rule read as a ban on background');
    assert.match(system, /Price levels come only from the quote and spot-price lines/, 'price levels stay block-only');
  });
});

describe('#12029 — answers state facts, they do not describe the prompt', () => {
  it('tells the model to write for a reader who cannot see the prompt', () => {
    const system = buildAnalystSystemPrompt(ctx(), 'all');
    assert.match(system, /reader who cannot see this prompt/);
    assert.match(system, /state facts about the world directly/);
    assert.match(system, /address the reader as "you"/i);
  });

  // As a system-prompt rule alone this left 17 of 88 answers describing the
  // prompt. Beside the question, with the phrases named, it left 6 of 36
  // (2026-12-06, counted with a regex widened to the model's substitutes).
  it('names the phrases to avoid beside the question, on every turn', () => {
    assert.match(VOICE_REMINDER, /Write about the world, not about the block above/);
    for (const phrase of ['"the context"', '"the data"', '"the available information"', '"matched articles"', 'name a heading']) {
      assert.ok(VOICE_REMINDER.includes(phrase), phrase);
    }
  });

  // The block is a selection, and it is empty when a read fails, so a gap is
  // what the model cannot confirm. Told to say "there is no current
  // reporting", 17 of 36 battery answers stated absence as a fact (2026-12-06).
  it('treats a gap as unconfirmed, never as an absence, and only when the question is not answered', () => {
    assert.match(VOICE_REMINDER, /nor claim it did not happen/);
    assert.match(VOICE_REMINDER, /When the question is answered, end with the answer/);
    assert.doesNotMatch(VOICE_REMINDER, /there is no|you have no/i);
  });

  // After #12040 the residue copied words the prompt still handed over: "The
  // context does not show what drove that Friday decline" (the post-close
  // rule's own wording), "the AI Market Signals in the context", "in the
  // available data", "provided in the live data", "the current context shows"
  // (13 of 72 battery answers on main, 2026-12-07).
  it('never tells the model to say "the context" or names a block heading', () => {
    const full: AnalystContext = {
      ...ctx(),
      relevantArticles: '[1] Hezbollah fires rockets at northern Israel',
      articleCitations: [{ n: 1, title: 'Hezbollah fires rockets at northern Israel', url: 'https://www.reuters.com/a', source: 'Reuters' }],
      datasetBlocks: [{ id: 'earthquakes', label: 'Earthquakes', loaded: true, text: 'World Monitor Data: Earthquakes\n- M5.1 Japan' } as never],
      watchedSiteImagery: 'Watched-Site Imagery:\n- Site A: imaged 2026-12-01',
      intelHistory: '- 2026-11-01: precedent',
    };
    for (const system of [buildAnalystSystemPrompt(full, 'all'), buildAnalystSystemPrompt(ctx(), 'all')]) {
      for (const heading of ['Matched News Article', 'Top Events', 'Latest Headlines', 'Watched-Site Imagery', 'Historical Intelligence Memory']) {
        assert.ok(!system.includes(heading), `system prompt names the "${heading}" heading`);
      }
      assert.doesNotMatch(system, /say (that )?the (context|data|block)\b/i);
      assert.doesNotMatch(system, /acknowledge this limitation/i);
    }
  });

  // Told only to "say so", the model wrote "Sudan is not scored on the Top
  // Risk Countries list" (3 of 8 Sudan answers, 2026-12-07).
  it('hands the model the sentence for an unscored country', () => {
    assert.match(buildAnalystSystemPrompt(ctx(), 'all'), /"not scored" has no instability score: write "<country> has no instability score"/);
  });

  it('names the substitutes the model reached for after #12040', () => {
    for (const phrase of ['"the available data"', '"the live data"', '"the available reporting"', '"listed"', '"provided"']) {
      assert.ok(VOICE_REMINDER.includes(phrase), phrase);
    }
  });

  it('puts the voice reminder beside the question on every turn', () => {
    const history = [{ role: 'user' as const, content: "What's happening in Taiwan?" }, { role: 'assistant' as const, content: 'Quiet.' }];
    for (const user of [turn('How is Japan doing?').user, turn(TABLE_Q).user, turn(ARABIC_Q).user, turn('Why does that matter for semiconductors?', history).user]) {
      assert.ok(notes(user).includes(VOICE_REMINDER));
    }
  });

  it('gives the system rule on shaped and follow-up turns too', () => {
    const history = [{ role: 'user' as const, content: "What's happening in Taiwan?" }, { role: 'assistant' as const, content: 'Quiet.' }];
    for (const system of [turn(TABLE_Q).system, turn('Why does that matter for semiconductors?', history).system]) {
      assert.match(system, /reader who cannot see this prompt/);
    }
  });

  // The system prompt and the notes beside the question are sent on every
  // turn. Re-baselined after #12034/#12046/#12036/#12038 landed on main at
  // aaae01eff7 (~4,080 chars of system prompt; 79 of notes). The notes grew
  // by about 120 characters when the voice reminder named the substitutes
  // the model used after #12040 (#12029). #12105 added ~395 characters: the
  // rule that explains a score from its score points and drivers.
  it('keeps the standing prompt small', () => {
    const { system, user } = turn('How is Japan doing right now? Give me the risk picture.');
    assert.ok(system.length < 4080 + 500 + 420, `system prompt grew to ${system.length} characters`);
    const between = notes(user).join('\n');
    // +200 for the #12103 gap rule, which describes the behaviour instead of handing over a sentence.
    assert.ok(between.length < 79 + 720, `notes beside the question grew to ${between.length} characters`);
  });
});

describe('counted list requests and company-beneficiary guidance', () => {
  it('recognises counted item requests as lists while excluding length and time units', () => {
    for (const query of [
      'Give me 10 companies that will benefit from what is happening with cyber.',
      'Give me 5 companies that will benefit from what is happening in cyber security now.',
      'Name 5 defense stocks exposed to Middle East escalation',
      'Give me 5 points on Iran',
      'What are 5 companies benefiting from rising oil prices?',
      'Suggest ten cybersecurity firms to watch',
    ]) assert.equal(analystReplyShape(query), 'list', query);

    for (const nonList of [
      'Give me 2 sentences on Lebanon',
      'Give me 5 short sentences on Lebanon',
      'Give me 3 brief paragraphs on Iran',
      'Give me 24 hours of Ukraine news',
      'Give me 7 days of Gaza events',
    ]) assert.notEqual(analystReplyShape(nonList), 'list', nonList);
  });

  it('gives a requested document the larger output token cap, and a short answer the smaller', () => {
    assert.equal(analystMaxTokens('Write a one-page briefing for my CEO on the Strait of Hormuz with sections and a bottom line.'), 1400);
    assert.equal(analystMaxTokens('Draft a memo on Iran sanctions for the board.'), 1400);
    assert.equal(analystMaxTokens('Give me a brief on Sudan with sections for security and humanitarian access.'), 1400);
    assert.equal(analystMaxTokens('Summarize the Iran talks in two sentences.'), 1000);
    assert.equal(analystMaxTokens('Iran talks in under 100 words'), 1000);
  });

  it('gives lists of 5 or more items the larger output token cap', () => {
    assert.equal(analystMaxTokens('Give me 10 companies that will benefit from what is happening with cyber.'), 1400);
    assert.equal(analystMaxTokens('Give me 5 companies that will benefit from what is happening in cyber security now.'), 1400);
    assert.equal(analystMaxTokens('List 10 companies that will benefit from what is happening with cyber.'), 1400);
    assert.equal(analystMaxTokens('Give me a list of 10 companies that will benefit from what is happening with cyber.'), 1400);
    assert.equal(analystMaxTokens('Give me 5 points on Iran'), 1400);
    assert.equal(analystMaxTokens('List the top 10 countries by instability score with their scores.'), 1400);
    assert.equal(analystMaxTokens('Give me 3 risks to watch in Iran'), 1000);
    assert.equal(analystMaxTokens('List 3 companies exposed to Hormuz'), 1000);
  });

  it('adds targeted company guidance beside beneficiary and exposure questions only', () => {
    const ben = analystCompanyNote('Give me 10 companies that will benefit from what is happening with cyber.');
    assert.match(ben, /Name distinct, real, specific companies/);
    assert.match(ben, /never repeat the same company/);
    assert.match(ben, /never victims/);
    assert.match(ben, /never generic categories/);

    const exp = analystCompanyNote('Which companies are hurt by recent cyber attacks?');
    assert.match(exp, /Name distinct, real, specific companies directly affected/);
    assert.match(exp, /never default to unrelated big-tech/);
    assert.doesNotMatch(exp, /never victims/);

    for (const nonCompany of [
      'How is Japan doing right now? Give me the risk picture.',
      'What is moving stocks today?',
      'What are stocks?',
      'What are equities?',
      'Why are stocks down today?',
      'Is Rosneft on the sanctions list?',
      TIMELINE_Q,
      TABLE_Q,
    ]) assert.equal(analystCompanyNote(nonCompany), '', nonCompany);

    const userNotes = notes(turn('Give me 10 companies that will benefit from what is happening with cyber.').user);
    assert.ok(userNotes.includes(ben));
    assert.equal(userNotes.at(-1), analystLanguageNote('Give me 10 companies that will benefit from what is happening with cyber.'));
  });
});

// The model copies a sentence it is handed. Handed "say once that no current
// reporting on it is available right now", 112 of 150 battery answers carried
// it, most of them after answering the question (2026-12-07).
describe('#12103 — the prompt never hands the model the no-current-reporting sentence', () => {
  const STOCK_GAP = /no (?:current )?reporting\b|reporting available right now/i;
  const stockCtx: AnalystContext = { ...ctx(), stockTechnicals: '## World Monitor Data: Stock Technicals\n- AAPL close $190.00 (2026-12-04)' } as AnalystContext;
  const empty: AnalystContext = { ...ctx(), worldBrief: '', riskScores: '', forecasts: '', marketData: '', liveHeadlines: '', activeSources: [] };
  const history = [{ role: 'user' as const, content: 'Give me 5 cybersecurity companies benefiting from recent attacks.' }, { role: 'assistant' as const, content: '1. CrowdStrike\n2. Palo Alto Networks' }];

  for (const [name, context, query, hist] of [
    ['a plain question', ctx(), 'Any cyclone warnings in the Bay of Bengal?', []],
    ['an empty block', empty, 'Is Iran\'s internet down right now?', []],
    ['a ticker follow-up', ctx(), 'Tickers?', history],
    ['a stock technicals question', stockCtx, 'What is Apple\'s RSI?', []],
  ] as const) {
    it(`for ${name}`, () => {
      const messages = buildAnalystMessages({ context, domainFocus: 'all', history: [...hist], query });
      for (const m of [messages[0]!, messages[messages.length - 1]!]) {
        assert.doesNotMatch(m.content, STOCK_GAP, `${m.role} message`);
      }
    });
  }

  it('keeps the post-close attribution guardrail without a stock reporting sentence', () => {
    const system = buildAnalystSystemPrompt(ctx(), 'market');
    assert.match(system, /no news line predates that close, say in your own words that you cannot confirm what drove that session's move/);
    assert.doesNotMatch(system, STOCK_GAP);
  });
});

describe('#12097 — ticker questions are answered as stable reference identifiers, never refused as no current reporting', () => {
  it('places a ticker reference note beside the question for bare and compound ticker requests', () => {
    for (const query of [
      'Tickers?',
      'What are their tickers?',
      'Give me their tickers and z-score of their percentage distance from 200d EMA with a z-score lookback of 21 days',
      'What are the stock symbols for those companies?',
      'What are the symbols for those companies?',
      'Symbols?',
      'What is CrowdStrike ticker symbol?',
    ]) {
      const note = analystTickerNote(query);
      assert.match(note, /stable reference identifiers/i, query);
      assert.match(note, /never (?:say|treat) a ticker[^.]*(?:unavailable|gap)/i, query);
      assert.match(note, /do not know[^.]*say so[^.]*never guess/i, query);
      const userNotes = notes(turn(query, [
        { role: 'user', content: 'Give me 5 cybersecurity companies benefiting from recent attacks.' },
        { role: 'assistant', content: '1. CrowdStrike\n2. Palo Alto Networks\n3. Fortinet' },
      ]).user);
      assert.ok(userNotes.includes(note), query);
      assert.equal(userNotes.at(-1), analystLanguageNote(query), 'language note stays last');
    }

    for (const nonTicker of [
      'How is Japan doing right now? Give me the risk picture.',
      'Why is Brent up today?',
      'What is moving stocks today?',
      'Give me 5 cybersecurity companies benefiting from this.',
    ]) {
      assert.equal(analystTickerNote(nonTicker), '', nonTicker);
    }
  });

  it('includes tickers in the system prompt background rule without breaking standing prompt limits', () => {
    const system = buildAnalystSystemPrompt(ctx(), 'all');
    assert.match(system, /Stable background knowledge[^.]*tickers/i);
    assert.match(system, /stable reference identifiers such as stock tickers can still be given when asked/i);
  });

  it('asks company-beneficiary answers to include tickers in parentheses and skips company-enumeration note on ticker-only follow-ups', () => {
    const ben = analystCompanyNote('Give me 5 cybersecurity companies benefiting from this.');
    assert.match(ben, /ticker/i);
    assert.equal(analystCompanyNote('Tickers?'), '');
    assert.equal(
      analystCompanyNote('Give me their tickers and z-score of their percentage distance from 200d EMA with a z-score lookback of 21 days'),
      '',
    );
  });

  it('routes technical indicator and ticker questions to the market brief format under All', () => {
    for (const query of [
      'What are NVDA technicals right now?',
      'Give me AAPL RSI and MACD',
      'What is the z-score of distance from 200d EMA for MSFT?',
      'Tickers?',
    ]) {
      assert.equal(analystBriefFormat('all', query), 'market', query);
    }
  });
});
