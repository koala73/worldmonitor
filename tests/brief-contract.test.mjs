// #4921: the brief contract — top-8 synthesis prompts/parser, mechanical
// citation verification, the grounding spine port, and wiring assertions.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  synthesisSystemPrompt,
  synthesisUserPrompt,
  parseBriefSynthesis,
} from '../scripts/_insights-brief.mjs';
import {
  verifyCitationIndexes,
  checkLeadGrounding,
  leadGroundsAgainstStory,
  extractAnchorTokens,
  validateNoHallucinatedFacts,
  validateNoHallucinatedProperNouns,
} from '../shared/brief-llm-core.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const readSrc = (rel) => readFileSync(resolve(root, rel), 'utf-8');

const STORIES = [
  { primaryTitle: 'Iran threatens to close Strait of Hormuz', primarySource: 'Reuters', sources: ['Reuters', 'BBC'] },
  { primaryTitle: 'Turkey hikes interest rates to 50%', primarySource: 'Bloomberg', sources: ['Bloomberg'] },
  { primaryTitle: 'Magnitude 6.8 earthquake strikes northern Chile', primarySource: 'AP', sources: ['AP', 'AFP', 'CNN'] },
];

describe('synthesis prompts (#4921)', () => {
  it('system prompt demands JSON, per-story lines, citations, and no invention', () => {
    const prompt = synthesisSystemPrompt('2026-07-06');
    assert.match(prompt, /JSON ONLY/);
    assert.match(prompt, /one entry per numbered story/);
    assert.match(prompt, /\[n\]|\[1\]/);
    assert.match(prompt, /Do not invent proper nouns/);
    assert.match(prompt, /ONLY facts present/);
  });

  it('user prompt numbers every story with source counts', () => {
    const prompt = synthesisUserPrompt(STORIES);
    assert.match(prompt, /1\. Iran threatens to close Strait of Hormuz \(Reuters, 2 sources\)/);
    assert.match(prompt, /2\. Turkey hikes interest rates to 50% \(Bloomberg, 1 source\)/);
    assert.match(prompt, /3\. Magnitude 6\.8 earthquake/);
  });

  // #6428: this count is fed to the LLM that writes the published brief, so it
  // is the most directly user-visible corroboration claim in the product. It
  // read story.sources.length — feed LABELS — so one newsroom's own editions
  // told the model a single-sourced story carried six.
  it('user prompt counts publishers, not feed labels', () => {
    const prompt = synthesisUserPrompt([
      {
        primaryTitle: 'Missile attack kills troops in border strike',
        primarySource: 'Reuters World',
        sources: ['Reuters World', 'Reuters US', 'Reuters Business', 'Reuters Asia'],
      },
      {
        primaryTitle: 'Talks resume in Geneva',
        primarySource: 'Reuters World',
        sources: ['Reuters World', 'BBC World', 'Al Jazeera'],
      },
    ]);
    assert.match(
      prompt,
      /1\. Missile attack kills troops in border strike \(Reuters World, 1 source\)/,
      'four Reuters feed labels are one publisher',
    );
    assert.match(
      prompt,
      /2\. Talks resume in Geneva \(Reuters World, 3 sources\)/,
      'three real publishers must still read as three',
    );
  });

  it('user prompt never falls back to the article count', () => {
    // sourceCount is articles. A story with no usable source list must claim
    // one source, not the number of headlines that clustered into it.
    const prompt = synthesisUserPrompt([
      { primaryTitle: 'Something happened', primarySource: 'Wire', sources: [], sourceCount: 9 },
    ]);
    assert.match(prompt, /1\. Something happened \(Wire, 1 source\)/);
  });
});

describe('parseBriefSynthesis (#4921)', () => {
  const VALID = JSON.stringify({
    lead: 'Iran escalates around Hormuz [1] while Turkey moves rates sharply higher [2] and Chile digs out from a major quake [3].',
    lines: [
      { n: 1, text: 'Iran threatens to close the Strait of Hormuz [1].' },
      { n: 2, text: 'Turkey raises interest rates to 50% [2].' },
      { n: 3, text: 'A 6.8-magnitude earthquake strikes northern Chile [3].' },
    ],
  });

  it('parses clean JSON', () => {
    const out = parseBriefSynthesis(VALID, 3);
    assert.ok(out);
    assert.equal(out.lines.length, 3);
    assert.match(out.lead, /Hormuz/);
  });

  it('strips markdown fences (models often wrap)', () => {
    const out = parseBriefSynthesis('```json\n' + VALID + '\n```', 3);
    assert.ok(out, 'fenced JSON must parse');
  });

  it('tolerates prose around the JSON object', () => {
    const out = parseBriefSynthesis('Here is the brief:\n' + VALID + '\nHope that helps!', 3);
    assert.ok(out);
  });

  it('rejects out-of-range and duplicate line indexes, keeps valid ones', () => {
    const messy = JSON.stringify({
      lead: 'Iran and Turkey dominate the day with Hormuz tension and a sharp rate move [1][2].',
      lines: [
        { n: 0, text: 'Out of range line that should be discarded entirely.' },
        { n: 1, text: 'Iran threatens to close the Strait of Hormuz [1].' },
        { n: 1, text: 'Duplicate index must not override the first entry.' },
        { n: 9, text: 'Also out of range for a 3-story brief input.' },
        { n: 2, text: 'Turkey raises interest rates to 50% [2].' },
      ],
    });
    const out = parseBriefSynthesis(messy, 3);
    assert.ok(out);
    assert.deepEqual(out.lines.map((l) => l.n), [1, 2]);
    assert.match(out.lines[0].text, /Hormuz/);
  });

  it('returns null when fewer than half the stories have usable lines', () => {
    const thin = JSON.stringify({
      lead: 'A lead that is long enough to pass the basic length validation gate here.',
      lines: [{ n: 1, text: 'Only one usable line for an eight-story brief input.' }],
    });
    assert.equal(parseBriefSynthesis(thin, 8), null);
  });

  it('returns null on garbage and on missing lead', () => {
    assert.equal(parseBriefSynthesis('not json at all', 3), null);
    assert.equal(parseBriefSynthesis(JSON.stringify({ lines: [] }), 3), null);
  });
});

describe('verifyCitationIndexes (#4921)', () => {
  it('keeps in-range citations, strips invented ones', () => {
    const { text, stripped } = verifyCitationIndexes('Tension rises [1] as markets react [7] to the move [2].', 3);
    assert.equal(stripped, 1);
    assert.match(text, /\[1\]/);
    assert.match(text, /\[2\]/);
    assert.doesNotMatch(text, /\[7\]/);
  });

  it('zero sources strips every citation', () => {
    const { text, stripped } = verifyCitationIndexes('Claim [1] and claim [2].', 0);
    assert.equal(stripped, 2);
    assert.doesNotMatch(text, /\[\d\]/);
  });

  it('non-string input degrades safely', () => {
    assert.deepEqual(verifyCitationIndexes(null, 3), { text: '', stripped: 0 });
  });
});

describe('grounding spine port (#4921)', () => {
  it('core exports work standalone with the cap parameter', () => {
    const stories = STORIES.map((s) => ({ headline: s.primaryTitle }));
    assert.equal(checkLeadGrounding({ lead: 'Iran moves on Hormuz as Turkey acts.' }, stories, 8), true);
    assert.equal(
      checkLeadGrounding({ lead: 'President Biden announced a crypto executive order today.' }, stories, 8),
      false,
      'fabricated lead must fail grounding',
    );
    assert.equal(leadGroundsAgainstStory('Iran escalates', 'Iran threatens to close Strait of Hormuz'), true);
    assert.ok(extractAnchorTokens('Iran threatens Hormuz closure').includes('iran'));
    assert.deepEqual(
      extractAnchorTokens('US\u2011Iran talks resume'),
      extractAnchorTokens('US-Iran talks resume'),
    );
    assert.deepEqual(
      extractAnchorTokens('Ukraine\u2010Russia war latest'),
      extractAnchorTokens('Ukraine-Russia war latest'),
    );
  });

  it('brief-llm.mjs re-exports the core implementation (no drift possible)', async () => {
    const lib = await import('../scripts/lib/brief-llm.mjs');
    const core = await import('../shared/brief-llm-core.js');
    assert.equal(lib.checkLeadGrounding, core.checkLeadGrounding, 'must be the SAME function object');
    assert.equal(lib.leadGroundsAgainstStory, core.leadGroundsAgainstStory);
  });
});

describe('citation-scoped numeric and date grounding (#6030)', () => {
  it('matches digit and word forms but rejects an uncited numeric fact', () => {
    assert.equal(
      validateNoHallucinatedFacts('Nine people were killed.', 'Nine killed in strikes on Kyiv.').ok,
      true,
    );
    assert.equal(
      validateNoHallucinatedFacts('9 people were killed.', 'Nine killed in strikes on Kyiv.').ok,
      true,
    );
    assert.equal(
      validateNoHallucinatedFacts('Nine people were killed.', 'Russia hit the Ukrainian capital.').ok,
      false,
      'a numeric fact from an uncited sibling must fail even when proper nouns do not expose it',
    );
  });

  it('accepts equivalent date formats but rejects a different date', () => {
    assert.equal(
      validateNoHallucinatedFacts('The event occurred on August 1, 2026.', 'The event occurred on Aug. 1, 2026.').ok,
      true,
    );
    assert.equal(
      validateNoHallucinatedFacts('The event occurred on August 2, 2026.', 'The event occurred on Aug. 1, 2026.').ok,
      false,
    );
  });

  it('does not treat citation markers as numeric facts', () => {
    assert.equal(validateNoHallucinatedFacts('A claim is supported here [3].', 'A claim is supported here.').ok, true);
  });
});

describe('brief-contract wiring (source-textual)', () => {
  it('seed-insights runs the synthesis path through the pure composer with enforce-by-default', () => {
    const seedSrc = readSrc('scripts/seed-insights.mjs');
    const diagnosticsSrc = readSrc('scripts/_insights-synthesis-diagnostics.mjs');
    assert.match(seedSrc, /synthesisSystemPrompt/);
    // #6001 moved the composer call behind composeFromText so the SAME gate
    // decides provider acceptance and the final result. Both links still have
    // to hold: the composer receives topStories, and the synthesis response is
    // what gets composed.
    assert.match(diagnosticsSrc, /composeSynthesizedBriefResult\(text, topStories, composerOptions\)/);
    // #5947 moved the compose+classify glue into the exported
    // resolveInsightsSynthesis so it is reachable behaviorally; the
    // enforce-by-default and gate-reason contracts are asserted for real in
    // tests/seed-insights-freshness.test.mjs rather than by matching this text.
    assert.match(seedSrc, /resolveInsightsSynthesis\(\{/);
    assert.match(seedSrc, /accept: composeFromText/, 'the acceptance gate must be the composer itself');
    assert.match(diagnosticsSrc, /opts\.validatorMode \?\? 'enforce'/);
    assert.match(seedSrc, /=== 'shadow' \? 'shadow' : 'enforce'/, 'enforce must be the default mode');
    assert.match(seedSrc, /sourceFromStory: briefSourceFromStory/, 'the seeder must inject its formatter');
    assert.match(seedSrc, /generateLegacySingleHeadlineBrief\(topStories[,)]/, 'L2 fallback must be wired');
    assert.match(seedSrc, /briefStoryLines/);
    assert.match(seedSrc, /sourceAgeRange/);
  });

  it('country-intel brief strips invented citations before shipping', () => {
    const src = readSrc('server/worldmonitor/intelligence/v1/get-country-intel-brief.ts');
    assert.match(src, /verifyCitationIndexes\(briefText, entrySources\.length\)/);
    assert.match(src, /brief: citationCheck\.text/);
  });

  it('country-intel brief interpolates gazetteer names, not ISO-code fallbacks (#7738)', () => {
    const src = readSrc('server/worldmonitor/intelligence/v1/get-country-intel-brief.ts');
    assert.match(src, /displayNameForIso2\(/);
    assert.match(src, /TIER1_COUNTRIES\[countryCode\]\s*\|\|\s*displayNameForIso2\(countryCode\)/);
  });

  it('panel keeps cited story lines behind a disclosure and renders the freshness footer', () => {
    const src = readSrc('src/components/InsightsPanel.ts');
    assert.match(src, /renderBriefExtras/);
    assert.match(src, /insights-brief-details/);
    assert.match(src, /insights-brief-lines/);
    assert.match(src, /formatIntelBrief\(brief, \{ sources \}\)/);
    assert.match(src, /components\.insights\.briefFreshness/);
  });

  it('shared/brief-llm-core.js delegates to the canonical scripts/shared/brief-llm-core.js', () => {
    assert.equal(readSrc('shared/brief-llm-core.js').trim(), "export * from '../scripts/shared/brief-llm-core.js';");
  });
});

// ── #4928 review-round additions ───────────────────────────────────────────

import { BRIEF_REJECTIONS, composeSynthesizedBrief } from '../scripts/_insights-brief.mjs';

describe('composeSynthesizedBrief (functional L1 coverage, #4928 review)', () => {
  const CORROBORATED = [
    { primaryTitle: 'Iran threatens to close Strait of Hormuz', primarySource: 'Reuters', primaryLink: 'https://r/1', pubDate: '2026-07-06T01:00:00Z', sources: ['Reuters', 'BBC'] },
    { primaryTitle: 'Turkey hikes interest rates to 50%', primarySource: 'Bloomberg', primaryLink: 'https://b/2', pubDate: '2026-07-06T02:00:00Z', sources: ['Bloomberg'] },
  ];
  const GOOD = JSON.stringify({
    lead: 'Iran raises the stakes around Hormuz [1] while Turkey delivers a dramatic rate hike [2].',
    lines: [
      { n: 1, text: 'Iran threatens to close the Strait of Hormuz [1].' },
      { n: 2, text: 'Turkey raises interest rates to 50% [2].' },
    ],
  });
  const passOpts = { validatorMode: 'enforce', sourceFromStory: (s) => ({ title: s.primaryTitle, source: s.primarySource, url: s.primaryLink }) };

  it('happy path: lead + locked lines + lockstep sources', () => {
    const out = composeSynthesizedBrief(GOOD, CORROBORATED, passOpts);
    assert.ok(out);
    assert.match(out.lead, /Hormuz \[1\]/);
    assert.equal(out.lines.length, 2);
    assert.equal(out.sources.length, 2);
    assert.equal(out.sources[1].url, 'https://b/2');
  });

  it('accepts precomputed eligibility and parser results without reparsing', () => {
    const parsed = parseBriefSynthesis(GOOD, CORROBORATED.length);
    const out = composeSynthesizedBrief('not parseable', CORROBORATED, {
      ...passOpts,
      briefCluster: CORROBORATED[0],
      parsedSynthesis: parsed,
    });
    assert.ok(out);
    assert.equal(out.lines.length, CORROBORATED.length);
  });

  it('REGRESSION: a story without a usable link gets a substitute source entry, never shifting [n] mapping', () => {
    const out = composeSynthesizedBrief(GOOD, CORROBORATED, {
      ...passOpts,
      sourceFromStory: (s) => (s.primarySource === 'Reuters' ? null : { title: s.primaryTitle, source: s.primarySource, url: s.primaryLink }),
    });
    assert.ok(out);
    assert.equal(out.sources.length, 2, 'sources must stay index-locked');
    assert.equal(out.sources[0].url, '', 'missing link → substitute entry, not filtered');
    assert.equal(out.sources[1].url, 'https://b/2', '[2] still points at story 2');
  });

  it('editorial gate: all-single-source days reject L1 (legacy corroboration bar preserved)', () => {
    const singles = CORROBORATED.map((s) => ({ ...s, sources: [s.primarySource] }));
    assert.equal(composeSynthesizedBrief(GOOD, singles, passOpts), null);
  });

  it('lead inventing a proper noun is rejected in enforce mode (falls back)', () => {
    const fabricated = JSON.stringify({
      lead: 'President Macron condemned the Hormuz escalation [1] as Turkey hiked rates [2].',
      lines: [
        { n: 1, text: 'Iran threatens to close the Strait of Hormuz [1].' },
        { n: 2, text: 'Turkey raises interest rates to 50% [2].' },
      ],
    });
    assert.equal(composeSynthesizedBrief(fabricated, CORROBORATED, passOpts), null);
  });

  it('a line inventing a proper noun degrades to its headline WITH its citation', () => {
    const badLine = JSON.stringify({
      lead: 'Iran raises the stakes around Hormuz [1] while Turkey delivers a dramatic rate hike [2].',
      lines: [
        { n: 1, text: 'Ayatollah Nasrallah vows to close the Strait of Hormuz [1].' },
        { n: 2, text: 'Turkey raises interest rates to 50% [2].' },
      ],
    });
    const out = composeSynthesizedBrief(badLine, CORROBORATED, passOpts);
    assert.ok(out);
    assert.equal(out.hallucinatedLines, 1);
    assert.equal(out.lines[0].text, 'Iran threatens to close Strait of Hormuz [1]', 'degraded line keeps [n]');
  });

  it('missing line fills from headline with its citation', () => {
    const partial = JSON.stringify({
      lead: 'Iran raises the stakes around Hormuz [1] while Turkey delivers a dramatic rate hike [2].',
      lines: [{ n: 1, text: 'Iran threatens to close the Strait of Hormuz [1].' }],
    });
    const out = composeSynthesizedBrief(partial, CORROBORATED, passOpts);
    assert.ok(out);
    assert.match(out.lines[1].text, /\[2\]$/);
  });
});

describe('boundary + contract pins (#4928 review)', () => {
  it('parser lead-length bounds are inclusive at 40 and 700', () => {
    const mk = (leadLen) => JSON.stringify({
      lead: 'L'.repeat(leadLen),
      lines: [{ n: 1, text: 'A perfectly reasonable line for story one [1].' }],
    });
    assert.ok(parseBriefSynthesis(mk(40), 1), '40-char lead must pass');
    assert.ok(parseBriefSynthesis(mk(700), 1), '700-char lead must pass');
    assert.equal(parseBriefSynthesis(mk(39), 1), null);
    assert.equal(parseBriefSynthesis(mk(701), 1), null);
  });

  it('system prompt pins the exact JSON keys the parser reads', () => {
    const prompt = synthesisSystemPrompt('2026-07-06');
    for (const key of ['"lead"', '"lines"', '"n"', '"text"']) {
      assert.ok(prompt.includes(key), `prompt must name ${key} — parser depends on it`);
    }
  });

  it('verifyCitationIndexes catches 3-digit invented markers, leaves 4-digit prose alone', () => {
    const { text, stripped } = verifyCitationIndexes('Claim [123] and year [2026] and real [1].', 2);
    assert.equal(stripped, 1, '[123] stripped');
    assert.match(text, /\[2026\]/, 'bracketed years are prose, not citations');
    assert.match(text, /\[1\]/);
  });
});

// ── #4928 external-review round ────────────────────────────────────────────

describe('citation-scoped composer gates (#4928 external review)', () => {
  const STORIES2 = [
    { primaryTitle: 'Iran threatens to close Strait of Hormuz', primarySource: 'Reuters', primaryLink: 'https://r/1', pubDate: '2026-07-06T01:00:00Z', sources: ['Reuters', 'BBC'] },
    { primaryTitle: 'Turkey hikes interest rates to 50%', primarySource: 'Bloomberg', primaryLink: 'https://b/2', pubDate: '2026-07-06T02:00:00Z', sources: ['Bloomberg'] },
  ];
  const passOpts = { validatorMode: 'enforce', sourceFromStory: (s) => ({ title: s.primaryTitle, source: s.primarySource, url: s.primaryLink }) };

  it('REGRESSION: a lead sentence attributing story-2 facts to [1] is dropped (misattribution)', () => {
    // Repair policy (2026-08-28): the misattributed sentence must never reach a
    // reader. The cited Iran sentence passed every gate, so it still publishes —
    // the #4928 property is "Turkey facts bound to [1] do not ship", not
    // "the whole brief is discarded".
    const misattributed = JSON.stringify({
      lead: 'Turkey hikes interest rates to 50% in a dramatic move [1]. Iran threatens the Strait of Hormuz [1].',
      lines: [
        { n: 1, text: 'Iran threatens to close the Strait of Hormuz [1].' },
        { n: 2, text: 'Turkey raises interest rates to 50% [2].' },
      ],
    });
    const out = composeSynthesizedBrief(misattributed, STORIES2, passOpts);
    assert.notEqual(out, null, 'the grounded Iran sentence still publishes');
    assert.ok(!out.lead.includes('Turkey'), 'Turkey facts cited to [1] never ship');
    assert.match(out.lead, /Iran threatens the Strait of Hormuz \[1\]/);
    assert.equal(out.droppedLeadSentences, 1);
    assert.equal(out.droppedLeadRejection, BRIEF_REJECTIONS.LEAD_PROPER_NOUN);
    assert.equal(out.droppedLeadDetail, 'turkey');
  });

  it('REGRESSION: an uncited lead sentence is dropped (every claim cited)', () => {
    const uncited = JSON.stringify({
      lead: 'Iran threatens the Strait of Hormuz [1]. Markets everywhere are nervous about what comes next.',
      lines: [
        { n: 1, text: 'Iran threatens to close the Strait of Hormuz [1].' },
        { n: 2, text: 'Turkey raises interest rates to 50% [2].' },
      ],
    });
    const out = composeSynthesizedBrief(uncited, STORIES2, passOpts);
    assert.notEqual(out, null, 'the cited sentence still publishes');
    assert.ok(!out.lead.includes('Markets everywhere'), 'the uncited sentence never publishes');
    assert.match(out.lead, /Iran threatens the Strait of Hormuz \[1\]/);
    assert.equal(out.droppedLeadSentences, 1);
    assert.equal(out.droppedLeadRejection, BRIEF_REJECTIONS.LEAD_UNCITED);
  });

  it('REGRESSION: a line carrying the WRONG in-range citation is rewritten to its own [n]', () => {
    const wrongCite = JSON.stringify({
      lead: 'Iran raises the stakes around Hormuz [1] while Turkey delivers a dramatic rate hike [2].',
      lines: [
        { n: 1, text: 'Iran threatens to close the Strait of Hormuz [1].' },
        { n: 2, text: 'Turkey raises interest rates to 50% [1].' },
      ],
    });
    const out = composeSynthesizedBrief(wrongCite, STORIES2, passOpts);
    assert.ok(out);
    assert.match(out.lines[1].text, /\[2\]$/, 'line 2 must end with [2], never [1]');
    assert.doesNotMatch(out.lines[1].text.replace(/\[2\]$/, ''), /\[\d+\]/, 'foreign citations stripped');
  });

  it('REGRESSION: a line with no surviving citation still ends with its own [n]', () => {
    const uncitedLine = JSON.stringify({
      lead: 'Iran raises the stakes around Hormuz [1] while Turkey delivers a dramatic rate hike [2].',
      lines: [
        { n: 1, text: 'Iran threatens to close the Strait of Hormuz [9].' },
        { n: 2, text: 'Turkey raises interest rates to 50% [2].' },
      ],
    });
    const out = composeSynthesizedBrief(uncitedLine, STORIES2, passOpts);
    assert.ok(out);
    assert.match(out.lines[0].text, /\[1\]$/);
  });
});

describe('balanced-brace extraction (#4928 external review P3)', () => {
  it('a stray closing brace in trailing prose no longer defeats the parse', () => {
    const withStray = JSON.stringify({
      lead: 'Iran escalates around Hormuz [1] and markets brace for the fallout of it all [1].',
      lines: [{ n: 1, text: 'Iran threatens to close the Strait of Hormuz [1].' }],
    }) + '\nHope that helps! (edge case: })';
    assert.ok(parseBriefSynthesis(withStray, 1), 'stray } after the object must not break extraction');
  });

  it('braces inside JSON strings do not confuse the scanner', () => {
    const withInnerBrace = JSON.stringify({
      lead: 'Iran { escalates } around Hormuz [1] and markets brace for the fallout today [1].',
      lines: [{ n: 1, text: 'Iran threatens to close the Strait of Hormuz [1].' }],
    });
    assert.ok(parseBriefSynthesis(withInnerBrace, 1));
  });
});

// ── #6001 ──────────────────────────────────────────────────────────────────
// seed-insights splits one real-world event across two top-story clusters.
// Measured on the production digest: sim(story3, story7) = 0.1231 against the
// 0.615 same-story threshold, and both clusters yield zero entity-corroboration
// keys — no existing signal can merge them without a threshold loose enough to
// merge unrelated news. The model correctly writes ONE merged claim but cites
// only one slot, so a proper noun living in the sibling cluster reads as
// invented and the brief is rejected.
//
// #6019 made the provider chain fall through to a model whose plainer leads do
// not trip the gate. These pin the layer underneath: the gate already unions
// ground text across EVERY cited story, so a correctly multi-cited merge is
// accepted on the FIRST provider — and widening the gate to corpus-wide
// grounding (the tempting fix) regresses #4928.

describe('fragmented-cluster leads (#6001)', () => {
  // The production digest news:digest:v1:full:en @ 2026-08-01T18:05:12.313Z.
  // Stories 3 and 7 are the same Kyiv strike; "Kyiv" appears only in 7.
  const TITLES = [
    'EU agrees new sanctions package targeting Russian shadow fleet',
    'Israel and Hamas resume indirect talks in Doha',
    'Russia hits Ukrainian capital with ballistic missiles and drones',
    'Magnitude 6.8 earthquake strikes northern Chile',
    'Sudan paramilitary shelling kills dozens in El Fasher',
    'Venezuela opposition leader detained ahead of vote',
    'Nine killed in strikes on Kyiv, as Ukraine sinks Russian convoy',
    'Typhoon forces mass evacuations across the Philippines',
  ];
  const SOURCES = ['Reuters', 'AP News', 'AP News', 'AP', 'AFP', 'BBC World', 'BBC World', 'CNN'];
  const STORIES6001 = TITLES.map((title, i) => ({
    primaryTitle: title,
    primarySource: SOURCES[i],
    primaryLink: `https://example.test/${i + 1}`,
    pubDate: '2026-08-01T17:00:00Z',
    sources: [SOURCES[i], 'Wire'],
    memberTitles: [title],
  }));

  const compose = (lead) => composeSynthesizedBrief(
    JSON.stringify({
      lead,
      lines: TITLES.map((t, i) => ({ n: i + 1, text: `${t} continues to develop [${i + 1}].` })),
    }),
    STORIES6001,
    { briefCluster: STORIES6001[2] },
  );

  const DOHA = 'Israel and Hamas resumed indirect talks in Doha [2].';

  it('drops the merged Kyiv claim when it cites only one of the two slots', () => {
    // The exact production drop: nouns ["kyiv"], cited [3]. "Kyiv" is
    // absent from story 3 ("Ukrainian capital") and present only in story 7.
    // The Doha sentence is independently grounded, so the brief survives.
    const out = compose(`Russia struck Kyiv with missiles and drones, killing at least 9 [3]. ${DOHA}`);
    assert.notEqual(out, null, 'the grounded Doha sentence still publishes');
    assert.ok(!out.lead.includes('Kyiv'), 'a fact drawn from an uncited sibling must not ship');
    assert.match(out.lead, /Doha \[2\]/);
    assert.equal(out.droppedLeadSentences, 1);
    assert.equal(out.droppedLeadRejection, BRIEF_REJECTIONS.LEAD_PROPER_NOUN);
    assert.equal(out.droppedLeadDetail, 'kyiv');
  });

  it('drops a sibling-only numeric fact when proper nouns are grounded', () => {
    const out = compose(`Russia struck the Ukrainian capital, killing nine [3]. ${DOHA}`);
    assert.notEqual(out, null, 'the grounded Doha sentence still publishes');
    assert.ok(!out.lead.includes('nine'), 'a casualty count drawn from an uncited sibling must not ship');
    assert.match(out.lead, /Doha \[2\]/);
    assert.equal(out.droppedLeadSentences, 1);
    assert.equal(out.droppedLeadRejection, BRIEF_REJECTIONS.LEAD_NUMERIC_FACT);
  });

  it('accepts a sibling numeric fact once both fragments are cited', () => {
    const out = compose(`Russia struck the Ukrainian capital, killing nine [3][7]. ${DOHA}`);
    assert.ok(out, 'citing the story that supplies the number must satisfy the fact gate');
  });

  it('accepts the SAME claim once it cites both fragments', () => {
    const out = compose(`Russia struck Kyiv with missiles and drones, killing at least 9 [3][7]. ${DOHA}`);
    assert.ok(out, 'citing every contributing story must satisfy the citation-scoped gate');
    assert.match(out.lead, /\[3\]\[7\]/, 'both citations survive verification');
  });

  it('still drops a claim whose facts come from an UNCITED story (#4928)', () => {
    // The misattribution #4928 exists to stop. Chile is genuinely IN the
    // corpus (story 4), so corpus-wide grounding would wave this through —
    // but the claim binds to [6] (Venezuela). Citation-scoped grounding is
    // the only thing that catches it, and #6001 must not relax it. The
    // property is that Chile never publishes, not that Doha is discarded too.
    const out = compose(`A magnitude 6.8 earthquake struck northern Chile [6]. ${DOHA}`);
    assert.notEqual(out, null, 'the grounded Doha sentence still publishes');
    assert.ok(!out.lead.includes('Chile'), '#4928 misattribution protection must survive #6001');
    assert.match(out.lead, /Doha \[2\]/);
    assert.equal(out.droppedLeadRejection, BRIEF_REJECTIONS.LEAD_PROPER_NOUN);
    assert.equal(out.droppedLeadDetail, 'chile');
  });

  it('drops an invented proper noun even when every slot is cited', () => {
    const allCited = STORIES6001.map((_, i) => `[${i + 1}]`).join('');
    const out = compose(`Belarus opened a second front against Latvia ${allCited}. ${DOHA}`);
    assert.notEqual(out, null, 'the grounded Doha sentence still publishes');
    assert.ok(!out.lead.includes('Belarus'), 'citing everything must not launder a hallucination');
    assert.ok(!out.lead.includes('Latvia'));
    assert.match(out.lead, /Doha \[2\]/);
    assert.equal(out.droppedLeadRejection, BRIEF_REJECTIONS.LEAD_PROPER_NOUN);
    assert.equal(out.droppedLeadDetail, 'belarus');
  });

  it('still rejects the whole brief when every lead sentence fails', () => {
    // Total-failure classification is unchanged: no survivors → null. The
    // single-sentence Macron hallucination above this suite also stays a
    // whole-brief reject — only a neighbour that passed every gate publishes.
    const out = compose('Belarus opened a second front against Latvia [1]. Markets may react next week.');
    assert.equal(out, null, 'no surviving sentence must still reject the synthesis');
  });

  it('system prompt tells the model to cite EVERY story a claim draws from', () => {
    const prompt = synthesisSystemPrompt('2026-08-02');
    assert.doesNotMatch(
      prompt,
      /Never merge facts from different stories/,
      'the blanket no-merge rule is what pushed the model into under-cited merges',
    );
    assert.match(prompt, /\[3\]\[7\]/, 'the multi-citation shape must be shown, not just described');
    // The no-invention floor is untouched — merging is now legal, inventing is not.
    assert.match(prompt, /Do not invent proper nouns/);
    assert.match(prompt, /ONLY facts present/);
  });

  // #5947: "U.S." followed by a CAPITALIZED word ("U.S. President Trump") is
  // genuinely ambiguous — the splitter cannot tell it from a sentence boundary
  // and must fail closed, so the whole brief is rejected. That ambiguity only
  // exists because of the periods, so the prompt removes it at the source.
  //
  // Evidence, stated honestly: on a live digest where the shape occurred, 9 of
  // 24 samples were rejected on the fragment "Iran denied U.S." and none were
  // once this rule was added — but that pair of runs was NOT controlled for
  // digest rotation, so it is not a clean effect measurement. A 40-pair
  // interleaved A/B on one digest later measured the rule as neutral (29/35 vs
  // 31/36) — on a digest where the shape never appeared, so it could only have
  // shown harm, not benefit. The rule is kept because it is mechanistically
  // sound (no periods -> the ambiguity class cannot arise) and measured
  // harmless, NOT because a controlled run proved it helps.
  it('system prompt tells the model to write acronyms without periods', () => {
    const prompt = synthesisSystemPrompt('2026-08-03');
    assert.match(prompt, /acronyms WITHOUT periods/i);
    assert.match(prompt, /"US"/, 'the bare form must be shown, not just described');
  });

  it('system prompt forbids substituting a metonym for the actor the story names', () => {
    // Observed live: the model wrote "not with Washington" against a story
    // reading "but not US" — a proper noun the cited source never contains.
    const prompt = synthesisSystemPrompt('2026-08-03');
    assert.match(prompt, /Washington/, 'the substitution to avoid must be named concretely');
  });

  // The rule above is only safe because acronym grounding is canonicalized on
  // BOTH sides: sources write "U.S." while the brief is now told to write "US".
  // If normalizeDottedAcronyms stopped canonicalizing either side, the prompt
  // change would start manufacturing hallucination flags instead of removing
  // ambiguity — so pin the property the instruction depends on.
  it('grounds a bare-acronym lead against a dotted-acronym source and vice versa', () => {
    const dotted = 'U.S. Embassies Urge Citizens to Consider Leaving the Region';
    const bare = 'US embassies urge citizens to consider leaving the region';
    assert.equal(
      validateNoHallucinatedProperNouns('US embassies urged citizens to leave [2].', dotted).ok,
      true,
      'writing "US" against a "U.S." source must not read as invention',
    );
    assert.equal(
      validateNoHallucinatedProperNouns('U.S. embassies urged citizens to leave [2].', bare).ok,
      true,
      'the reverse must hold too — sources are inconsistent about the style',
    );
  });
});
