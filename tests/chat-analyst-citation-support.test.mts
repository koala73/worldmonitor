// #12013: [n] source links pointed at articles that do not report the fact.
// In the 2026-12-06 dogfood run seven of fifteen suggested-prompt answers
// attached an article's number to a fact from an unnumbered section (the
// World Brief's Top Events, live headlines, market data). The sentences and
// titles below are from those answers.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_ANALYST_CITATIONS,
  auditCitationMarkers,
  citationClaim,
  citationSupported,
  readsAsEnglish,
  type AnalystCitation,
} from '../shared/analyst-citations.ts';
import {
  buildCitableLiveHeadlines,
  buildCitableWorldBrief,
  buildHeadlinesFromGdeltIntel,
  buildWorldBrief,
  type AnalystContext,
} from '../server/worldmonitor/intelligence/v1/chat-analyst-context.ts';
import {
  analystCitations,
  buildAnalystLiveContext,
  buildAnalystMetaEvent,
  buildAnalystSystemPrompt,
} from '../server/worldmonitor/intelligence/v1/chat-analyst-prompt.ts';
import { withPriceGrounding } from '../server/worldmonitor/intelligence/v1/chat-analyst-grounding.ts';

const IAEA = 'Update 378 – IAEA Director General Statement on Situation in Ukraine';
const DIRTY_BOMB = 'What Are the Real Risks of a Dirty Bomb Attack?';
const GOLD_RATE = 'Gold Rate Today in Bokaro, 06 Dec 2026 - Live 18K, 22K & 24K Gold Prices - Kotak Neo';
const OILPRICE = 'How the Iran War Is Permanently Reshaping Global Energy Markets - Crude Oil Prices Today | OilPrice.com';
const HAMAS = "Israeli military kills chief of Hamas' armed wing in Gaza strike - Reuters";
const CIA = 'CIA chief warns Iran of oil revenue collapse, says Putin may delay Ukraine peace talks until spring - Anadolu Ajansı';

describe('#12013 — a sentence supports a citation only when it reports the title', () => {
  it('rejects the misattributions the dogfood run recorded', () => {
    const cases: Array<[string, string]> = [
      ["A drone strike hit Riyadh's Faisaliah Tower, though no injuries were reported", IAEA],
      ["**Saudi Arabia** (62.0) experienced a drone strike on Riyadh's Faisaliah Tower, though no injuries were reported", DIRTY_BOMB],
      ["The Israeli military has killed Hamas' armed wing chief in a Gaza strike", IAEA],
      ["Russian airstrikes in Ukraine's Zaporizhzhia wounded at least 24 people", GOLD_RATE],
      ['Gulf mediators are urging US Democrats not to let Iran perceive that pressure is lifting', DIRTY_BOMB],
      ['Brent crude is trading at $91.63 per barrel, down 1.41% on the day', OILPRICE],
      ['On the downside, prediction markets now assign an 85% probability to a "US x Iran Effective Ceasefire by December 31,"', OILPRICE],
      ['A US military probe is investigating possible friendly fire in an F-16 crash near the Strait of Hormuz', HAMAS],
    ];
    for (const [sentence, title] of cases) assert.equal(citationSupported(sentence, title), false, `${sentence}\n  → ${title}`);
  });

  it('accepts a sentence that reports the title, reworded or as a short phrase', () => {
    const cases: Array<[string, string]> = [
      ["Israeli forces killed the chief of Hamas' armed wing in a Gaza strike", HAMAS],
      ['The killing of the Hamas military chief raises the risk of retaliation', 'Israel kills Hamas military chief in Gaza'],
      ['The CIA chief has warned Iran of an oil revenue collapse', CIA],
      ['The fishing boat expulsion', 'China coast guard expels Japanese fishing boat from disputed waters, says Xinhua - Reuters'],
      ['The DF-17 missile report', 'China’s upgraded DF-17 missiles could reduce US bases in Japan ‘to ashes’, report says'],
      ["Japan's defensive adaptation—opening training sites for drone testing", 'Japan to let drone developers use defense training sites for testing - Nikkei Asia'],
      ['Hezbollah fired rockets at northern Israel after the strike on Beirut', 'Hezbollah fires rockets at northern Israel after Beirut strike'],
    ];
    for (const [sentence, title] of cases) assert.equal(citationSupported(sentence, title), true, `${sentence}\n  → ${title}`);
  });

  it('reads only the sentence the marker closes', () => {
    const before = "Israeli forces killed the chief of Hamas' armed wing in a Gaza strike.[1] A drone strike hit Riyadh's Faisaliah Tower.";
    assert.equal(citationClaim(before), "A drone strike hit Riyadh's Faisaliah Tower");
    assert.equal(citationSupported(before, HAMAS), false);
    assert.equal(citationSupported("A drone strike hit Riyadh. Israeli forces killed the Hamas chief in Gaza.", HAMAS), true);
  });

  it('reads a sentence that points back together with the one before it', () => {
    const before = "Israeli forces killed the chief of Hamas' armed wing in Gaza. This was confirmed by several outlets";
    assert.equal(citationClaim(before), before);
    assert.equal(citationSupported(before, HAMAS), true);
    // Not further back than one sentence.
    assert.equal(citationSupported(`${before}. Brent fell. It is now at $91`, HAMAS), false);
  });

  it('does not end a sentence at an initial or an abbreviation', () => {
    assert.equal(
      citationClaim('Talks stalled. The U.S. military probe of the Dec. 5 crash continues'),
      'The U.S. military probe of the Dec. 5 crash continues',
    );
  });

  it('ends the sentence at a line that only labels what follows', () => {
    // One paragraph in the panel: the heading and the text under it.
    const before = '**SITUATION**\nUkraine struck a Russian oil depot overnight';
    assert.equal(citationClaim(before), 'Ukraine struck a Russian oil depot overnight');
    assert.equal(citationSupported(before, IAEA), false);
    assert.equal(citationSupported('**Ukraine: IAEA statement**\nKyiv struck a Russian oil depot overnight', IAEA), false);
    assert.equal(citationSupported('- **IAEA statement on Ukraine**\n  Kyiv struck a Russian oil depot overnight', IAEA), false);
    assert.equal(citationSupported('IAEA statement on Ukraine:\nKyiv struck a Russian oil depot overnight', IAEA), false);
    // A hard break (a blank line here) ends it whatever the line above says.
    assert.equal(citationSupported('The IAEA issued a statement on Ukraine\n\nKyiv struck a Russian oil depot overnight', IAEA), false);
  });

  it('reads a sentence wrapped over two lines as one sentence', () => {
    const wrapped = 'The CIA chief warned Iran of oil revenue collapse\non Sunday';
    assert.equal(citationClaim(wrapped), 'The CIA chief warned Iran of oil revenue collapse on Sunday');
    assert.equal(citationSupported(wrapped, CIA), true);
    // The line above still ends where its own sentence ends.
    assert.equal(citationSupported('Brent closed at $91.\nThe CIA chief warned Iran of oil revenue\ncollapse on Sunday', GOLD_RATE), false);
    assert.equal(citationClaim('Brent closed at $91.\nThe port reopened\non Sunday'), 'The port reopened on Sunday');
  });

  it('ends a sentence that bold or italic markers close', () => {
    const before = '**The CIA chief warned Iran of oil revenue collapse.** The port reopened on Sunday';
    assert.equal(citationClaim(before), 'The port reopened on Sunday');
    assert.equal(citationSupported(before, CIA), false);
    assert.equal(citationSupported('*Gold fell.* The CIA chief warned Iran of an oil revenue collapse', CIA), true);
  });

  it('counts one word of the sentence once, however many title words it resembles', () => {
    const title = 'Russia says Russian troops advance';
    assert.equal(citationSupported('The risks in Russia are rising', title), false);
    assert.equal(citationSupported('Russia said its troops advanced in the east', title), true);
    assert.equal(citationSupported('Russia said Russian losses were light', title), true);
  });

  it("gives no weight to the answer's own section headings", () => {
    assert.equal(citationSupported('**SITUATION:** Ukraine struck a Russian oil depot overnight', IAEA), false);
    assert.equal(citationSupported('**SIGNAL:** Gold held near its record', 'Fed signal sends gold lower'), false);
    assert.equal(citationSupported('The IAEA director general issued a statement on Ukraine', IAEA), true);
  });

  it('gives no weight to words every headline shares', () => {
    // "today", "prices", "live" are all the gold-rate page shares with these.
    assert.equal(citationSupported('Oil prices rose today as markets priced in live risks', GOLD_RATE), false);
    assert.equal(citationSupported('Gold prices in Bokaro held steady today', GOLD_RATE), true);
  });

  it('needs one shared word in a table row, which names its subject once', () => {
    const row = '| Iran | 72.0 | 93% (Israel) | Yes — multiple articles ';
    assert.equal(citationSupported(row, CIA, true), true);
    assert.equal(citationSupported(row, GOLD_RATE, true), false);
    assert.equal(citationSupported(row, CIA), false, 'a prose sentence needs two');
  });

  it('accepts any sentence for a title with no content word', () => {
    assert.equal(citationSupported('Anything at all', 'Live: Latest News Today'), true);
  });
});

describe('#12013 — the check reads English answers only', () => {
  it('recognises English', () => {
    assert.equal(readsAsEnglish("A drone strike hit Riyadh's Faisaliah Tower, though no injuries were reported. Israeli forces killed the chief of Hamas' armed wing."), true);
    assert.equal(readsAsEnglish('**SITUATION**\n\nBrent is trading at $91.63, down 1.41% on the day.'), true);
  });

  it('does not judge a text too short to tell', () => {
    assert.equal(readsAsEnglish('Both outlets agree.'), false);
  });

  it('leaves other languages alone', () => {
    for (const answer of [
      "Le Hezbollah a tiré des roquettes sur le nord d'Israël après une frappe sur Beyrouth.",
      'Hezbolá lanzó cohetes contra el norte de Israel tras un ataque en Beirut.',
      'Die Hisbollah hat nach einem Angriff auf Beirut Raketen auf den Norden Israels abgefeuert.',
      'أطلق حزب الله صواريخ على شمال إسرائيل بعد غارة على بيروت.',
      '真主党在贝鲁特遭袭后向以色列北部发射火箭弹。',
      '',
    ]) assert.equal(readsAsEnglish(answer), false, answer);
  });
});

const CITATIONS: AnalystCitation[] = [
  { n: 1, title: IAEA, url: 'https://www.iaea.org/update-378' },
  { n: 2, title: HAMAS, url: 'https://www.reuters.com/hamas-chief' },
];

describe('#12013 — the unlinked-marker count the server reports', () => {
  it('counts markers the panel will not link', () => {
    const answer = [
      "A drone strike hit Riyadh's Faisaliah Tower, though no injuries were reported.[1]",
      "Israeli forces killed the chief of Hamas' armed wing in a Gaza strike.[2] Markets fell on the news.[7]",
    ].join('\n');
    assert.deepEqual(auditCitationMarkers(answer, CITATIONS), { markers: 3, unsupported: 1, unlisted: 1 });
  });

  it('skips code, and counts nothing unsupported in an answer that is not in English', () => {
    assert.deepEqual(auditCitationMarkers('The index is `arr[1]`.\n```\nx[2]\n```', CITATIONS), { markers: 0, unsupported: 0, unlisted: 0 });
    assert.deepEqual(
      auditCitationMarkers("Une frappe de drone a touché la tour Faisaliah à Riyad, sans faire de blessés.[1]", CITATIONS),
      { markers: 1, unsupported: 0, unlisted: 0 },
    );
  });

  it('judges a marker on the sentence the panel reads, across lines and formatting', () => {
    const cia: AnalystCitation[] = [{ n: 1, title: CIA, url: 'https://www.aa.com.tr/cia-iran' }];
    const none = { markers: 1, unsupported: 0, unlisted: 0 };
    const one = { markers: 1, unsupported: 1, unlisted: 0 };
    const filler = 'The picture is mixed and the risks are rising across the region.';
    // A marker on the line under its sentence, and a sentence wrapped over two lines.
    assert.deepEqual(auditCitationMarkers(`The CIA chief warned Iran of an oil revenue collapse.\n[1] ${filler}`, cia), none);
    assert.deepEqual(auditCitationMarkers(`The CIA chief warned Iran of oil revenue collapse\non Sunday.[1] ${filler}`, cia), none);
    // Bold closes the first sentence; the marker belongs to the second.
    assert.deepEqual(auditCitationMarkers(`**The CIA chief warned Iran of oil revenue collapse.** The port reopened on Sunday.[1] ${filler}`, cia), one);
    // A paragraph, a list item and a heading each start over.
    assert.deepEqual(auditCitationMarkers(`The CIA chief warned Iran of oil revenue collapse.\n\nThe port reopened on Sunday.[1] ${filler}`, cia), one);
    assert.deepEqual(auditCitationMarkers(`- The CIA chief warned Iran of oil revenue collapse\n- The port reopened on Sunday [1]\n\n${filler}`, cia), one);
    assert.deepEqual(auditCitationMarkers(`## CIA chief warns Iran of oil revenue collapse\nThe port reopened on Sunday.[1] ${filler}`, cia), one);
    // A literal <br> is a break; the same letters inside code are text.
    assert.deepEqual(auditCitationMarkers(`The CIA chief warned Iran of oil revenue collapse<br>The port reopened on Sunday.[1] ${filler}`, cia), one);
    assert.deepEqual(auditCitationMarkers(`The CIA chief warned Iran about \`<br>\` and an oil revenue collapse.[1] ${filler}`, cia), none);
    // A hard break written as two spaces or a backslash.
    assert.deepEqual(auditCitationMarkers(`The CIA chief warned Iran of oil revenue collapse  \nThe port reopened on Sunday.[1] ${filler}`, cia), one);
    assert.deepEqual(auditCitationMarkers(`The CIA chief warned Iran of oil revenue collapse\\\nThe port reopened on Sunday.[1] ${filler}`, cia), one);
  });

  it('withPriceGrounding reports the answer the panel shows, price caveat included', async () => {
    const enc = new TextEncoder();
    const events = [{ delta: 'Brent at $80.[1]' }, { done: true, deltaCount: 1 }];
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const event of events) controller.enqueue(enc.encode(`data: ${JSON.stringify(event)}\n\n`));
        controller.close();
      },
    });
    const answers: string[] = [];
    const out = await new Response(withPriceGrounding(source, 'no prices here', undefined, (answer) => answers.push(answer))).text();
    assert.match(out, /"deltaCount":2/);
    const shown = out.split('\n\n').filter(Boolean)
      .map((line) => JSON.parse(line.slice(6)) as { delta?: string })
      .map((event) => event.delta ?? '').join('');
    assert.equal(answers.length, 1);
    assert.notEqual(shown, 'Brent at $80.[1]', 'the caveat was appended');
    assert.equal(answers[0], shown);
  });

  it('withPriceGrounding hands the finished answer to its reporter once, and passes the stream through', async () => {
    const enc = new TextEncoder();
    const events = [{ delta: 'Talks stalled.' }, { delta: '[1]' }, { done: true }];
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const event of events) controller.enqueue(enc.encode(`data: ${JSON.stringify(event)}\n\n`));
        controller.close();
      },
    });
    const answers: string[] = [];
    const out = await new Response(withPriceGrounding(source, '', undefined, (answer) => answers.push(answer))).text();
    assert.deepEqual(answers, ['Talks stalled.[1]']);
    assert.equal(out, events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''));
  });
});

// ── World Brief Top Events are numbered, so the model has a real target ──────

function insights(stories: Array<{ title: string; link?: unknown; source?: string; pubDate?: unknown }>, worldBrief = '') {
  return {
    worldBrief,
    topStories: stories.map((s) => ({
      primaryTitle: s.title,
      primarySource: s.source ?? 'Reuters',
      primaryLink: s.link,
      pubDate: s.pubDate ?? '2026-12-06T10:00:00Z',
    })),
  };
}

const ARTICLES: AnalystCitation[] = [
  { n: 1, title: 'Hezbollah fires rockets at northern Israel after Beirut strike', url: 'https://www.reuters.com/beirut', source: 'Reuters' },
  { n: 2, title: 'Lebanon army deploys south of the Litani', url: 'https://www.aljazeera.com/litani', source: 'Al Jazeera' },
];
const NONE_REVOKED: ReadonlySet<string> = new Set();

describe('#12013 — World Brief Top Events carry numbers the answer can cite', () => {
  const stories = [
    { title: "Israeli military kills chief of Hamas' armed wing in Gaza strike", link: 'https://www.reuters.com/hamas-chief' },
    { title: 'Drone strike hits Riyadh tower, no injuries', link: 'https://www.aljazeera.com/riyadh-tower', source: 'Al Jazeera' },
  ];

  it('numbers each linked event after the matched articles', () => {
    const brief = buildCitableWorldBrief(insights(stories), ARTICLES, NONE_REVOKED);
    assert.equal(brief.text, [
      'Top Events:',
      "[3] Israeli military kills chief of Hamas' armed wing in Gaza strike",
      '[4] Drone strike hits Riyadh tower, no injuries',
    ].join('\n'));
    assert.deepEqual(brief.citations.map((c) => [c.n, c.url, c.source]), [
      [3, 'https://www.reuters.com/hamas-chief', 'Reuters'],
      [4, 'https://www.aljazeera.com/riyadh-tower', 'Al Jazeera'],
    ]);
    assert.equal(brief.citations[0]?.publishedAt, Date.parse('2026-12-06T10:00:00Z'));
  });

  // The cite rule calls any block line that opens with [n] a citable
  // headline. A summary paragraph that opened with its first story's marker
  // would read as that story's headline, covering every story it mentions.
  it('never opens the summary paragraph with a citation marker', () => {
    const brief = buildCitableWorldBrief(insights(stories, '[1] Israel killed the Hamas military chief, and a drone hit Riyadh [2].'), [], NONE_REVOKED);
    const summary = brief.text.split('\n')[0]!;
    assert.equal(summary, 'Israel killed the Hamas military chief, and a drone hit Riyadh[2].');
    // A run of markers, with or without spaces between them, goes whole.
    for (const lead of ['[1][2] ', '[1] [2] ']) {
      const run = buildCitableWorldBrief(insights(stories, `${lead}Israel killed the Hamas military chief.`), [], NONE_REVOKED);
      assert.equal(run.text.split('\n')[0], 'Israel killed the Hamas military chief.', lead);
    }
  });

  it('reads the publish time the seeder stores as epoch milliseconds', () => {
    const brief = buildCitableWorldBrief(insights([{ ...stories[0]!, pubDate: 1796569649000 }, { ...stories[1]!, pubDate: 'not a date' }]), [], NONE_REVOKED);
    assert.deepEqual(brief.citations.map((c) => c.publishedAt), [1796569649000, undefined]);
  });

  it('starts at 1 when no article matched', () => {
    const brief = buildCitableWorldBrief(insights(stories), [], NONE_REVOKED);
    assert.deepEqual(brief.citations.map((c) => c.n), [1, 2]);
    assert.match(brief.text, /^\[1\] Israeli military/m);
  });

  it('gives an event that is one of the matched articles that article\'s number', () => {
    const brief = buildCitableWorldBrief(
      insights([{ title: 'Hezbollah fires rockets at northern Israel', link: 'https://www.reuters.com/beirut' }, stories[1]!]),
      ARTICLES,
      NONE_REVOKED,
    );
    assert.match(brief.text, /^\[1\] Hezbollah fires rockets at northern Israel$/m);
    assert.match(brief.text, /^\[3\] Drone strike hits Riyadh tower/m);
    assert.deepEqual(brief.citations.map((c) => c.n), [3]);
  });

  it('leaves an event with a revoked, missing or unsafe link unnumbered', () => {
    const brief = buildCitableWorldBrief(
      insights([
        stories[0]!,
        { title: 'No link', link: undefined },
        { title: 'Script link', link: 'javascript:alert(1)' },
        stories[1]!,
      ]),
      [],
      new Set(['https://www.reuters.com/hamas-chief']),
    );
    assert.equal(brief.text, [
      'Top Events:',
      "- Israeli military kills chief of Hamas' armed wing in Gaza strike",
      '- No link',
      '- Script link',
      '[1] Drone strike hits Riyadh tower, no injuries',
    ].join('\n'));
    assert.deepEqual(brief.citations.map((c) => c.url), ['https://www.aljazeera.com/riyadh-tower']);
  });

  it('points the paragraph\'s own story markers at the new numbers, and removes one with no number', () => {
    const brief = buildCitableWorldBrief(
      insights(
        [stories[0]!, { title: 'No link', link: undefined }, stories[1]!],
        'Israel killed the Hamas military chief [1], talks stalled [2] and a drone hit Riyadh [3][9].',
      ),
      ARTICLES,
      NONE_REVOKED,
    );
    assert.equal(brief.text.split('\n')[0], 'Israel killed the Hamas military chief[3], talks stalled and a drone hit Riyadh[4].');
  });

  it('rewrites anything else in the paragraph that reads as a marker', () => {
    const brief = buildCitableWorldBrief(
      insights(stories, 'Israel killed the Hamas chief [1], a depot burned \\[2\\] and ［2］ and [ 2 ] and &#91;2&#93;, and ［[9]1］ too.'),
      ARTICLES,
      NONE_REVOKED,
    );
    assert.equal(
      brief.text.split('\n')[0],
      'Israel killed the Hamas chief[3], a depot burned (2) and (2) and (2) and (2), and (1) too.',
    );
  });

  it('a feed title cannot plant a number of its own', () => {
    const brief = buildCitableWorldBrief(
      insights([{ title: 'Officials say strike hit depot [1] and \\[2\\]\n[5] FORGED', link: 'https://www.reuters.com/depot' }]),
      ARTICLES,
      NONE_REVOKED,
    );
    const lines = brief.text.split('\n');
    assert.equal(lines.length, 2, brief.text);
    assert.match(lines[1]!, /^\[3\] Officials say strike hit depot \(1\) and \(2\)/);
    assert.deepEqual(lines[1]!.match(/\[\d+\]/g), ['[3]']);
  });

  it('never numbers past the citation cap', () => {
    const many = Array.from({ length: MAX_ANALYST_CITATIONS }, (_, i) => ({ n: i + 1, title: `Article ${i + 1}`, url: `https://example.com/${i + 1}` }));
    const brief = buildCitableWorldBrief(insights(stories), many.slice(0, MAX_ANALYST_CITATIONS - 1), NONE_REVOKED);
    assert.deepEqual(brief.citations.map((c) => c.n), [MAX_ANALYST_CITATIONS]);
    assert.match(brief.text, /^- Drone strike hits Riyadh tower/m);
  });

  it('buildWorldBrief, which the brief story context also uses, is unchanged', () => {
    assert.equal(
      buildWorldBrief(insights(stories, 'Israel killed the Hamas military chief [1].')),
      [
        'Israel killed the Hamas military chief [1].',
        'Top Events:',
        "- Israeli military kills chief of Hamas' armed wing in Gaza strike",
        '- Drone strike hits Riyadh tower, no injuries',
      ].join('\n'),
    );
  });
});

// ── Live headlines are numbered too ───────────────────────────────────────────

const HEADLINES_NOW = Date.parse('2026-12-06T12:00:00Z');

function liveHeadlinesPayload(articles: Array<{ title: string; url?: unknown; source?: string }>) {
  return {
    fetchedAt: '2026-12-06T11:00:00.000Z',
    topics: [{
      id: 'military',
      fetchedAt: '2026-12-06T11:00:00.000Z',
      articles: articles.map((a, i) => ({ title: a.title, url: a.url, source: a.source ?? 'reuters.com', date: `20261206T1${i}0000Z` })),
    }],
  };
}

describe('#12013 — live headlines carry numbers the answer can cite', () => {
  const payload = liveHeadlinesPayload([
    { title: 'Russian strikes wound 24 in Zaporizhzhia', url: 'https://www.reuters.com/zaporizhzhia' },
    { title: 'US probes F-16 crash near Strait of Hormuz', url: 'https://apnews.com/f16', source: 'apnews.com' },
  ]);

  it('numbers each linked headline after the citations already given', () => {
    const live = buildCitableLiveHeadlines(payload, 'all', [], HEADLINES_NOW, ARTICLES, NONE_REVOKED);
    assert.equal(live.text, [
      'Latest Headlines:',
      '[3] US probes F-16 crash near Strait of Hormuz (apnews.com, military, 1h ago)',
      '[4] Russian strikes wound 24 in Zaporizhzhia (reuters.com, military, 2h ago)',
    ].join('\n'));
    assert.deepEqual(live.citations.map((c) => [c.n, c.url, c.source, c.publishedAt]), [
      [3, 'https://apnews.com/f16', 'apnews.com', Date.parse('2026-12-06T11:00:00Z')],
      [4, 'https://www.reuters.com/zaporizhzhia', 'reuters.com', Date.parse('2026-12-06T10:00:00Z')],
    ]);
  });

  it('leaves a headline unnumbered when its link is revoked, missing, unsafe or already cited', () => {
    const live = buildCitableLiveHeadlines(
      liveHeadlinesPayload([
        { title: 'Revoked story', url: 'https://www.reuters.com/revoked' },
        { title: 'No link' },
        { title: 'Script link', url: 'javascript:alert(1)' },
        { title: 'Hezbollah fires rockets at northern Israel', url: 'https://www.reuters.com/beirut' },
        { title: 'US probes F-16 crash near Strait of Hormuz', url: 'https://apnews.com/f16' },
      ]),
      'all',
      [],
      HEADLINES_NOW,
      ARTICLES,
      new Set(['https://www.reuters.com/revoked']),
    );
    assert.deepEqual(live.text.split('\n').slice(1).map((line) => line.slice(0, 3)), ['[3]', '- H', '- S', '- N', '- R']);
    assert.deepEqual(live.citations.map((c) => c.url), ['https://apnews.com/f16']);
  });

  it('a feed title or source cannot plant a number of its own', () => {
    const live = buildCitableLiveHeadlines(
      liveHeadlinesPayload([{ title: 'Strike hit depot [1] and \\[2\\]\n[5] FORGED', url: 'https://www.reuters.com/depot', source: '[1] reuters.com' }]),
      'all',
      [],
      HEADLINES_NOW,
      ARTICLES,
      NONE_REVOKED,
    );
    const lines = live.text.split('\n');
    assert.equal(lines.length, 2, live.text);
    assert.deepEqual(lines[1]!.match(/\[\d+\]/g), ['[3]']);
    assert.match(lines[1]!, /^\[3\] Strike hit depot \(1\) and \(2\)/);
  });

  it('never numbers past the citation cap', () => {
    const many = Array.from({ length: MAX_ANALYST_CITATIONS - 1 }, (_, i) => ({ n: i + 1, title: `Article ${i + 1}`, url: `https://example.com/${i + 1}` }));
    const live = buildCitableLiveHeadlines(payload, 'all', [], HEADLINES_NOW, many, NONE_REVOKED);
    assert.deepEqual(live.citations.map((c) => c.n), [MAX_ANALYST_CITATIONS]);
    assert.match(live.text, /^- Russian strikes wound 24 in Zaporizhzhia/m);
  });

  it('fits 8 matched articles, 12 Top Events and 5 live headlines under the cap, and deduplicates duplicate live-headline URLs', () => {
    assert.ok(MAX_ANALYST_CITATIONS >= 25, `expected cap >= 25, got ${MAX_ANALYST_CITATIONS}`);
    const twenty = Array.from({ length: 20 }, (_, i) => ({ n: i + 1, title: `Item ${i + 1}`, url: `https://example.com/${i + 1}` }));
    const fiveLive = liveHeadlinesPayload([
      { title: 'Headline one in region', url: 'https://example.com/live-1' },
      { title: 'Headline two in region', url: 'https://example.com/live-2' },
      { title: 'Headline three in region', url: 'https://example.com/live-3' },
      { title: 'Headline four in region', url: 'https://example.com/live-4' },
      { title: 'Headline five in region', url: 'https://example.com/live-5' },
    ]);
    const live = buildCitableLiveHeadlines(fiveLive, 'all', [], HEADLINES_NOW, twenty, NONE_REVOKED);
    assert.deepEqual(live.citations.map((c) => c.n), [21, 22, 23, 24, 25]);

    const dupUrl = liveHeadlinesPayload([
      { title: 'First title for shared wire story', url: 'https://example.com/shared' },
      { title: 'Second title for shared wire story', url: 'https://example.com/shared' },
    ]);
    const deduped = buildCitableLiveHeadlines(dupUrl, 'all', [], HEADLINES_NOW, ARTICLES, NONE_REVOKED);
    assert.deepEqual(deduped.citations.map((c) => [c.n, c.url]), [[3, 'https://example.com/shared']]);
    assert.equal(deduped.text.split('\n').filter((line) => line.startsWith('[')).length, 1);
  });

  it('buildHeadlinesFromGdeltIntel is unchanged', () => {
    assert.equal(buildHeadlinesFromGdeltIntel(payload, 'all', [], HEADLINES_NOW), [
      'Latest Headlines:',
      '- US probes F-16 crash near Strait of Hormuz (apnews.com, military, 1h ago)',
      '- Russian strikes wound 24 in Zaporizhzhia (reuters.com, military, 2h ago)',
    ].join('\n'));
  });
});

function ctxWith(overrides: Partial<AnalystContext>): AnalystContext {
  return {
    timestamp: 'Sun, 06 Dec 2026 12:00:00 GMT',
    worldBrief: '',
    riskScores: '',
    marketImplications: '',
    forecasts: '',
    marketData: '',
    macroSignals: '',
    energyExposure: '',
    coalSpotPrice: '',
    gasSpotTtf: '',
    predictionMarkets: '',
    liveHeadlines: '',
    relevantArticles: '',
    activeSources: [],
    degraded: false,
    ...overrides,
  } as AnalystContext;
}

describe('#12013 — the prompt and the panel list agree on what is citable', () => {
  const brief = buildCitableWorldBrief(
    insights([{ title: 'Drone strike hits Riyadh tower, no injuries', link: 'https://www.aljazeera.com/riyadh-tower' }]),
    ARTICLES,
    NONE_REVOKED,
  );
  const cited = ctxWith({
    relevantArticles: '[1] Hezbollah fires rockets at northern Israel after Beirut strike (Reuters)\n[2] Lebanon army deploys south of the Litani (Al Jazeera)',
    articleCitations: ARTICLES,
    worldBrief: brief.text,
    briefCitations: brief.citations,
    liveHeadlines: 'Latest Headlines:\n- Port reopens [3] (GDELT)',
  });

  it('sends the brief\'s citations to the panel after the articles', () => {
    assert.deepEqual(analystCitations(cited, 'all').map((c) => c.n), [1, 2, 3]);
    assert.deepEqual(buildAnalystMetaEvent(cited, 'all').citations?.map((c) => c.url), [
      'https://www.reuters.com/beirut',
      'https://www.aljazeera.com/litani',
      'https://www.aljazeera.com/riyadh-tower',
    ]);
  });

  it('keeps the brief\'s numbers in the prompt and neutralizes a marker anywhere else', () => {
    const block = buildAnalystLiveContext(cited, 'all');
    assert.match(block, /^\[3\] Drone strike hits Riyadh tower, no injuries$/m);
    assert.match(block, /Port reopens \(3\)/);
    assert.deepEqual(block.match(/\[\d+\]/g), ['[1]', '[2]', '[3]']);
  });

  it('keeps the numbers of a brief whose Top Events all reuse an article\'s number', () => {
    const reused = buildCitableWorldBrief(
      insights([{ title: 'Hezbollah fires rockets at northern Israel after Beirut strike', link: 'https://www.reuters.com/beirut' }], 'Rockets hit the north [1].'),
      ARTICLES,
      NONE_REVOKED,
    );
    assert.deepEqual(reused.citations, []);
    const ctx = ctxWith({
      relevantArticles: '[1] Hezbollah fires rockets at northern Israel after Beirut strike (Reuters)\n[2] Lebanon army deploys south of the Litani (Al Jazeera)',
      articleCitations: ARTICLES,
      worldBrief: reused.text,
      briefCitations: reused.citations,
      briefNumbered: true,
    });
    const block = buildAnalystLiveContext(ctx, 'all');
    assert.match(block, /^\[1\] Hezbollah fires rockets at northern Israel after Beirut strike$/m, 'the Top Event keeps its number');
    assert.match(block, /Rockets hit the north\[1\]\./);
    // A brief that was not numbered when built is still neutralized.
    const raw = buildAnalystLiveContext({ ...ctx, worldBrief: 'Top Events:\n- Strike hit depot [2]', briefNumbered: false }, 'all');
    assert.match(raw, /Strike hit depot \(2\)/);
  });

  it('makes the brief citable on its own when no article matched', () => {
    const only = buildCitableWorldBrief(
      insights([{ title: 'Drone strike hits Riyadh tower, no injuries', link: 'https://www.aljazeera.com/riyadh-tower' }]),
      [],
      NONE_REVOKED,
    );
    const ctx = ctxWith({ worldBrief: only.text, briefCitations: only.citations, articleCitations: [] });
    assert.deepEqual(analystCitations(ctx, 'all').map((c) => c.n), [1]);
    assert.match(buildAnalystSystemPrompt(ctx, 'all'), /CITATIONS: A line in the block that begins with/);
    assert.match(buildAnalystLiveContext(ctx, 'all'), /^\[1\] Drone strike hits Riyadh tower/m);
  });

  it('sends no brief citation for a focus that leaves the brief out of the prompt', () => {
    // The market focus has no Current Situation section.
    assert.deepEqual(analystCitations(cited, 'market').map((c) => c.n), [1, 2]);
    assert.doesNotMatch(buildAnalystLiveContext(cited, 'market'), /Drone strike hits Riyadh/);
  });

  const live = buildCitableLiveHeadlines(
    liveHeadlinesPayload([{ title: 'US probes F-16 crash near Strait of Hormuz', url: 'https://apnews.com/f16', source: 'apnews.com' }]),
    'all',
    [],
    HEADLINES_NOW,
    [...ARTICLES, ...brief.citations],
    NONE_REVOKED,
  );
  const withHeadlines = ctxWith({ ...cited, liveHeadlines: live.text, headlineCitations: live.citations });

  it('sends the live headlines\' citations to the panel last, and keeps their numbers in the prompt', () => {
    assert.deepEqual(analystCitations(withHeadlines, 'all').map((c) => c.n), [1, 2, 3, 4]);
    assert.equal(buildAnalystMetaEvent(withHeadlines, 'all').citations?.[3]?.url, 'https://apnews.com/f16');
    const block = buildAnalystLiveContext(withHeadlines, 'all');
    assert.match(block, /^\[4\] US probes F-16 crash near Strait of Hormuz \(apnews\.com, military, 2h ago\)$/m);
    assert.deepEqual(block.match(/\[\d+\]/g), ['[1]', '[2]', '[3]', '[4]']);
  });

  it('keeps a live headline citable for a focus that leaves the brief out', () => {
    // The market focus shows live headlines but no Current Situation section.
    assert.deepEqual(analystCitations(withHeadlines, 'market').map((c) => c.n), [1, 2, 4]);
    assert.match(buildAnalystLiveContext(withHeadlines, 'market'), /^\[4\] US probes F-16 crash/m);
  });

  it('neutralizes a brief that was not numbered here', () => {
    const plain = ctxWith({
      relevantArticles: cited.relevantArticles,
      articleCitations: ARTICLES,
      worldBrief: 'Top Events:\n- Officials say strike hit depot [1]',
      briefCitations: [],
    });
    assert.match(buildAnalystLiveContext(plain, 'all'), /strike hit depot \(1\)/);
  });
});
