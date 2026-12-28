/** Story cache identity and shared editorial behavior contracts. */

import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import {
  validateNoHallucinatedFacts,
  validateNoHallucinatedProperNouns,
  WHY_MATTERS_SYSTEM,
  WHY_MATTERS_V1_MAX_CHARS,
  WHY_MATTERS_V1_MIN_CHARS,
  WHY_MATTERS_V2_MAX_CHARS,
  WHY_MATTERS_V2_MIN_CHARS,
  briefDateLine,
  buildWhyMattersUserPrompt,
  hasTerminalPunctuation,
  hashBriefStory,
  parseWhyMatters,
} from '../shared/brief-llm-core.js';

function nodeHashBriefStory(story) {
  const material = JSON.stringify([
    story.headline ?? '',
    story.source ?? '',
    story.threatLevel ?? '',
    story.category ?? '',
    story.country ?? '',
    story.description ?? '',
  ]);
  return createHash('sha256').update(material).digest('hex');
}

const FIXTURE = {
  headline: 'Iran closes Strait of Hormuz',
  source: 'Reuters',
  threatLevel: 'critical',
  category: 'Geopolitical Risk',
  country: 'IR',
};

describe('hasTerminalPunctuation — shared wire/cache completion gate', () => {
  it('accepts sentence punctuation with optional closing quotes', () => {
    assert.equal(hasTerminalPunctuation('Complete sentence.'), true);
    assert.equal(hasTerminalPunctuation('Complete question?\u201D'), true);
    assert.equal(hasTerminalPunctuation('Complete exclamation!"'), true);
  });

  it('rejects fragments even when they end in a closing quote', () => {
    assert.equal(hasTerminalPunctuation('With the ceasefire collapsed, the'), false);
    assert.equal(hasTerminalPunctuation('With the ceasefire collapsed, the\u201D'), false);
    assert.equal(hasTerminalPunctuation(null), false);
  });

  it('rejects ASCII and Unicode ellipses with optional closing quotes', () => {
    assert.equal(hasTerminalPunctuation('The negotiations remain unresolved...'), false);
    assert.equal(hasTerminalPunctuation('The negotiations remain unresolved...\u201D'), false);
    assert.equal(hasTerminalPunctuation('The negotiations remain unresolved\u2026'), false);
    assert.equal(hasTerminalPunctuation('The negotiations remain unresolved\u2026"'), false);
  });
});

describe('whyMatters character bounds — shared parser contracts', () => {
  it('wires the exported v1 bounds into parseWhyMatters', () => {
    assert.equal(WHY_MATTERS_V1_MIN_CHARS, 30);
    assert.equal(WHY_MATTERS_V1_MAX_CHARS, 400);
    assert.equal(parseWhyMatters(`${'x'.repeat(WHY_MATTERS_V1_MIN_CHARS - 1)}.`)?.length, WHY_MATTERS_V1_MIN_CHARS);
    assert.equal(parseWhyMatters(`${'x'.repeat(WHY_MATTERS_V1_MIN_CHARS - 2)}.`), null);
    assert.equal(parseWhyMatters(`${'x'.repeat(WHY_MATTERS_V1_MAX_CHARS - 1)}.`)?.length, WHY_MATTERS_V1_MAX_CHARS);
    assert.equal(parseWhyMatters(`${'x'.repeat(WHY_MATTERS_V1_MAX_CHARS)}.`), null);
  });

  it('wires the exported v2 bounds into parseWhyMattersV2', async () => {
    const { parseWhyMattersV2 } = await import('../shared/brief-llm-core.js');
    assert.equal(WHY_MATTERS_V2_MIN_CHARS, 100);
    assert.equal(WHY_MATTERS_V2_MAX_CHARS, 500);
    assert.equal(parseWhyMattersV2(`${'x'.repeat(WHY_MATTERS_V2_MIN_CHARS - 1)}.`)?.length, WHY_MATTERS_V2_MIN_CHARS);
    assert.equal(parseWhyMattersV2(`${'x'.repeat(WHY_MATTERS_V2_MIN_CHARS - 2)}.`), null);
    assert.equal(parseWhyMattersV2(`${'x'.repeat(WHY_MATTERS_V2_MAX_CHARS - 1)}.`)?.length, WHY_MATTERS_V2_MAX_CHARS);
    assert.equal(parseWhyMattersV2(`${'x'.repeat(WHY_MATTERS_V2_MAX_CHARS)}.`), null);
  });
});

describe('hashBriefStory — Web Crypto parity with node:crypto', () => {
  it('matches the full SHA-256 digest of the ordered JSON tuple', async () => {
    const expected = nodeHashBriefStory(FIXTURE);
    const actual = await hashBriefStory(FIXTURE);
    assert.equal(actual, expected);
  });

  it('is 64 lowercase hex characters', async () => {
    const h = await hashBriefStory(FIXTURE);
    assert.equal(h.length, 64);
    assert.match(h, /^[0-9a-f]{64}$/);
  });

  it('is stable across multiple invocations', async () => {
    const a = await hashBriefStory(FIXTURE);
    const b = await hashBriefStory(FIXTURE);
    const c = await hashBriefStory(FIXTURE);
    assert.equal(a, b);
    assert.equal(b, c);
  });

  it('differs when any hash-material field differs', async () => {
    const baseline = await hashBriefStory(FIXTURE);
    for (const field of ['headline', 'source', 'threatLevel', 'category', 'country']) {
      const mutated = { ...FIXTURE, [field]: `${FIXTURE[field]}!` };
      const h = await hashBriefStory(mutated);
      assert.notEqual(h, baseline, `${field} must be part of the cache identity`);
    }
  });

  it('description is part of cache identity (v5 regression guard)', async () => {
    // Pinned from PR #3269 review P1: adding `description` to the
    // analyst prompt without adding it to the hash caused same-story-
    // diff-description to collide on one cache entry, so callers got
    // prose grounded in a PREVIOUS caller's description.
    const withDescA = {
      ...FIXTURE,
      description: 'Tehran publicly reopened commercial shipping.',
    };
    const withDescB = {
      ...FIXTURE,
      description: 'Iran formally blockaded outbound tankers.',
    };
    const noDesc = { ...FIXTURE };

    const hashA = await hashBriefStory(withDescA);
    const hashB = await hashBriefStory(withDescB);
    const hashNone = await hashBriefStory(noDesc);

    assert.notEqual(hashA, hashB, 'different descriptions must produce different hashes');
    assert.notEqual(hashA, hashNone, 'description present vs absent must differ');
    assert.notEqual(hashB, hashNone);
  });

  it('treats missing fields as empty strings (backcompat)', async () => {
    const partial = { headline: FIXTURE.headline };
    const expected = nodeHashBriefStory(partial);
    const actual = await hashBriefStory(partial);
    assert.equal(actual, expected);
  });
});

describe('WHY_MATTERS_SYSTEM — pinned editorial voice', () => {
  it('is a non-empty string with the one-sentence contract wording', () => {
    assert.equal(typeof WHY_MATTERS_SYSTEM, 'string');
    assert.ok(WHY_MATTERS_SYSTEM.length > 100);
    assert.match(WHY_MATTERS_SYSTEM, /ONE concise sentence \(18–30 words\)/);
    assert.match(WHY_MATTERS_SYSTEM, /One sentence only\.$/);
  });
});

describe('briefDateLine — date-grounding instruction (plan F6)', () => {
  it('uses the injected ISO date verbatim', () => {
    const line = briefDateLine('2026-05-14');
    assert.match(line, /^Today is 2026-05-14\./);
    assert.match(line, /Do not state any year or date that contradicts/);
  });

  it('falls back to the current UTC date for missing / malformed input', () => {
    for (const bad of [undefined, null, '', 'not-a-date', '2026/05/14', 14]) {
      // `before`/`after` bracket each call so a UTC-midnight rollover
      // mid-test still matches one of the two valid dates — the date is
      // read inside briefDateLine, not captured once up front.
      const before = new Date().toISOString().slice(0, 10);
      const line = briefDateLine(bad);
      const after = new Date().toISOString().slice(0, 10);
      const m = line.match(/^Today is (\d{4}-\d{2}-\d{2})\./);
      assert.ok(m, `malformed input ${JSON.stringify(bad)} must still produce a dated line`);
      assert.ok(
        m[1] === before || m[1] === after,
        `malformed input ${JSON.stringify(bad)} must fall back to the current UTC date (got ${m[1]}, expected ${before} or ${after})`,
      );
    }
  });
});

describe('buildWhyMattersUserPrompt — shape', () => {
  it('emits the exact 5-line format pinned by the cache-identity contract', () => {
    // todayIso is injected so the system-prompt assertion is deterministic;
    // the USER prompt (the cache-identity contract) is unchanged by F6.
    const { system, user } = buildWhyMattersUserPrompt(FIXTURE, '2026-05-14');
    assert.equal(system, `${WHY_MATTERS_SYSTEM}\n${briefDateLine('2026-05-14')}`);
    assert.equal(
      user,
      [
        'Headline: Iran closes Strait of Hormuz',
        'Source: Reuters',
        'Severity: critical',
        'Category: Geopolitical Risk',
        'Country: IR',
        '',
        'One editorial sentence on why this matters:',
      ].join('\n'),
    );
  });
});

describe('parseWhyMatters — pure sentence validator', () => {
  it('rejects non-strings, empty, whitespace-only', () => {
    assert.equal(parseWhyMatters(null), null);
    assert.equal(parseWhyMatters(undefined), null);
    assert.equal(parseWhyMatters(42), null);
    assert.equal(parseWhyMatters(''), null);
    assert.equal(parseWhyMatters('   '), null);
  });

  it('rejects too-short (<30) and too-long (>400)', () => {
    assert.equal(parseWhyMatters('Too brief.'), null);
    assert.equal(parseWhyMatters('x'.repeat(401)), null);
  });

  it('strips surrounding quotes while preserving complete prose', () => {
    const input = '"Closure would spike oil markets and force a naval response. Secondary clause."';
    const out = parseWhyMatters(input);
    assert.equal(out, 'Closure would spike oil markets and force a naval response. Secondary clause.');
  });

  it('rejects the stub echo', () => {
    const stub = 'Story flagged by your sensitivity settings. Open for context.';
    assert.equal(parseWhyMatters(stub), null);
  });

  it('preserves a valid one-sentence output verbatim', () => {
    const s = 'Closure of the Strait of Hormuz would spike global oil prices and force a US naval response.';
    assert.equal(parseWhyMatters(s), s);
  });

  it('does not split a valid sentence inside a dotted abbreviation', () => {
    const s = 'The ruling would reshape alliance planning as U.S. officials prepare for the 2027 vote.';
    assert.equal(parseWhyMatters(s), s);
    const capitalized = 'The ruling could alter European coordination with the U.S. Navy as regional tensions rise.';
    assert.equal(parseWhyMatters(capitalized), capitalized);
    const hyphenated = 'The sanctions would constrain trade while forcing the U.S.-led coalition to respond.';
    assert.equal(parseWhyMatters(hyphenated), hyphenated);
  });

  it('preserves complete multi-sentence output instead of guessing after an abbreviation', () => {
    const input = 'The decision would immediately change policy across the U.S. Markets repriced risk across Europe.';
    assert.equal(parseWhyMatters(input), input);
  });

  it('rejects a max-token clip with no terminal punctuation', () => {
    const clipped =
      'Marine Le Pen\u2019s conviction on appeal leaves her legally eligible for the 2027 presidential election, creating a high-stakes';
    assert.equal(parseWhyMatters(clipped), null);
  });
});

describe('parseWhyMattersV2 — multi-sentence, analyst-path only', () => {
  it('accepts 2–3 sentences totalling 100–500 chars', async () => {
    const { parseWhyMattersV2 } = await import('../shared/brief-llm-core.js');
    const good =
      "Iran's closure of the Strait of Hormuz on April 21 halts roughly 20% of global seaborne oil. " +
      'The disruption forces an immediate repricing of sovereign risk across Gulf energy exporters. ' +
      'Watch IMF commentary in the next 48 hours for cascading guidance.';
    assert.ok(good.length >= 100 && good.length <= 500);
    assert.equal(parseWhyMattersV2(good), good);
  });

  it('rejects private forecast percentages regardless of wording, distance, or newlines', async () => {
    const { parseWhyMattersV2 } = await import('../shared/brief-llm-core.js');
    const privateForecasts = 'WorldMonitor disruption model: Strait closure remains 84% likely.';
    const evasive =
      'WorldMonitor sees shipping pressure rising through the Gulf as insurers reassess the route. ' +
      'After several unrelated clauses and a line break, the internal outlook puts disruption risk at\n84 percent.';
    assert.equal(parseWhyMattersV2(evasive, {
      publicStory: {
        headline: 'Insurers reassess Gulf shipping routes',
        description: 'Carriers are reviewing transit plans after new regional threats.',
        source: 'Reuters',
      },
      privateForecasts,
    }), null);
  });

  it('accepts sourced public forecast percentages even when private context has the same value', async () => {
    const { parseWhyMattersV2 } = await import('../shared/brief-llm-core.js');
    const sourced =
      'NOAA forecasts an 80% chance of above-normal Atlantic hurricane activity this season, according to its public outlook. ' +
      'Ports and carriers are bringing contingency planning forward before peak storm months.';
    assert.equal(parseWhyMattersV2(sourced, {
      publicStory: {
        headline: 'NOAA forecasts 80% chance of above-normal Atlantic hurricane season',
        description: 'The public NOAA outlook assigns an 80 percent chance to above-normal activity.',
        source: 'Reuters',
      },
      privateForecasts: 'WorldMonitor storm disruption forecast: 80.0% probability.',
    }), sourced);
  });

  it('accepts output percentages that do not match private forecast context', async () => {
    const { parseWhyMattersV2 } = await import('../shared/brief-llm-core.js');
    const sourced =
      'Reuters reports that the central bank forecasts inflation at 4% next year after the latest policy review. ' +
      'The revised path gives officials more room to hold rates steady while monitoring wage growth.';
    assert.equal(parseWhyMattersV2(sourced, {
      publicStory: {
        headline: 'Central bank forecasts inflation at 4%',
        description: 'Reuters reports a revised public inflation projection.',
        source: 'Reuters',
      },
      privateForecasts: 'WorldMonitor political-instability forecast: 84% probability.',
    }), sourced);
  });

  it('rejects a clipped final sentence even when an earlier sentence is complete', async () => {
    const { parseWhyMattersV2 } = await import('../shared/brief-llm-core.js');
    const clipped =
      'Marine Le Pen\u2019s conviction on appeal leaves her legally eligible for the 2027 presidential election. ' +
      'The ruling reshapes the campaign while leaving debate over democratic norms and';
    assert.equal(parseWhyMattersV2(clipped), null);
  });

  it('rejects <100 chars (too terse for the analyst contract)', async () => {
    const { parseWhyMattersV2 } = await import('../shared/brief-llm-core.js');
    assert.equal(parseWhyMattersV2('Short.'), null);
    assert.equal(parseWhyMattersV2('x'.repeat(99)), null);
  });

  it('rejects >500 chars (runaway generation)', async () => {
    const { parseWhyMattersV2 } = await import('../shared/brief-llm-core.js');
    assert.equal(parseWhyMattersV2('a'.repeat(501)), null);
  });

  it('rejects preamble the system prompt banned', async () => {
    const { parseWhyMattersV2 } = await import('../shared/brief-llm-core.js');
    const cases = [
      'This matters because global energy markets depend on the Strait of Hormuz remaining open for transit and this is therefore a critical development.',
      'The importance of this development cannot be overstated given the potential for cascading economic impacts across multiple regions and industries.',
      'It is important to note that the ongoing situation in the Strait of Hormuz has implications that extend far beyond simple maritime concerns.',
      'Importantly, the developments in the Strait of Hormuz today signal a shift in regional dynamics that could reshape global energy markets for months.',
      'In summary, the current situation presents significant risks to global stability and requires careful monitoring of diplomatic and military channels.',
      'To summarize the situation, the Strait of Hormuz developments represent a critical juncture in regional power dynamics with broad implications.',
    ];
    for (const c of cases) {
      assert.ok(c.length >= 100 && c.length <= 500);
      assert.equal(parseWhyMattersV2(c), null, `should reject preamble: ${c.slice(0, 40)}…`);
    }
  });

  it('rejects markdown / leaked section labels the prompt told it to omit', async () => {
    const { parseWhyMattersV2 } = await import('../shared/brief-llm-core.js');
    const cases = [
      '# Situation\nIran closed the strait on April 21, halting 20% of seaborne oil. Analysis: sovereign risk repricing follows immediately for Gulf exporters.',
      '- Bullet one that should not open the response at all given the plain-prose rule in the system message.\n- Bullet two of the banned response.',
      '* Leading bullet with asterisk that should also trip the markdown rejection because analyst prose should be plain paragraphs across 2–3 sentences.',
      '1. Numbered point opening the response is equally banned by the system prompt requiring plain prose across two to three sentences with grounded references.',
      'SITUATION: Iran closed Hormuz today. ANALYSIS: cascading sovereign repricing follows. WATCH: IMF Gulf commentary in 48h. This mirrors the 2019 pattern.',
      'Analysis — the Strait closure triggers a cascading sovereign risk repricing across Gulf exporters with immediate effect on global markets and shipping lanes.',
    ];
    for (const c of cases) {
      assert.equal(parseWhyMattersV2(c), null, `should reject leaked label: ${c.slice(0, 40)}…`);
    }
  });

  it('still rejects the stub echo', async () => {
    const { parseWhyMattersV2 } = await import('../shared/brief-llm-core.js');
    const stub =
      'Story flagged by your sensitivity settings. Open for context. This stub is long enough to clear the 100-char floor but must still be rejected as non-enrichment output.';
    assert.equal(parseWhyMattersV2(stub), null);
  });

  it('strips surrounding smart-quotes before validation', async () => {
    const { parseWhyMattersV2 } = await import('../shared/brief-llm-core.js');
    const raw =
      '\u201CIran closed the Strait on April 21, halting 20% of seaborne oil. The disruption forces an immediate repricing of sovereign risk across Gulf exporters.\u201D';
    const out = parseWhyMattersV2(raw);
    assert.ok(out && !out.startsWith('\u201C'));
    assert.ok(out && !out.endsWith('\u201D'));
  });
});

describe('validateNoHallucinatedProperNouns — May 19 regression + class', () => {
  it('does not treat sentence-opening connective adverbs as invented names', async () => {
    const { validateNoHallucinatedProperNouns: validate } = await import('../shared/brief-llm-core.js');
    for (const adverb of ['Simultaneously', 'Concurrently', 'Domestically']) {
      assert.equal(validate(`${adverb}, Finland faces disruption.`, 'Finland faces disruption.', { failClosed: true }).ok, true);
      assert.equal(validate(`${adverb}, Tamar faces disruption.`, 'Finland faces disruption.', { failClosed: true }).ok, false);
      assert.equal(validate(`The company ${adverb} faces disruption.`, 'Finland faces disruption.', { failClosed: true }).ok, false);
    }
  });
  it('treats typographic hyphens in the same source name as equivalent', async () => {
    const { validateNoHallucinatedProperNouns: validate } = await import('../shared/brief-llm-core.js');
    for (const hyphen of ['\u2010', '\u2011']) {
      assert.equal(validate(`The El Niño${hyphen}related flooding continues.`, 'El Niño-related flooding', { failClosed: true }).ok, true);
      assert.equal(validate(`The El Niño${hyphen}related flooding continues.`, 'Tamar operations resume', { failClosed: true }).ok, false);
    }
  });
  let validateNoHallucinatedProperNouns;
  let extractProperNounSequences;
  before(async () => {
    ({ validateNoHallucinatedProperNouns, extractProperNounSequences } = await import('../shared/brief-llm-core.js'));
  });

  // Captured fixture: the actual 2026-05-19 LLM hallucination.
  const MAY_19_LEBANON_HEADLINE =
    "Lebanese president vows to 'do the impossible' to end war with Israel as strikes continue despite ceasefire";
  const MAY_19_LEBANON_CAPTURED_SUMMARY =
    "Lebanese President Michel Aoun pledged to pursue all avenues to end the ongoing conflict with Israel, even as Israeli strikes continued despite a declared ceasefire.";

  it('REGRESSION (captured): "Michel Aoun" not in headline → flagged', () => {
    const r = validateNoHallucinatedProperNouns(MAY_19_LEBANON_CAPTURED_SUMMARY, MAY_19_LEBANON_HEADLINE);
    assert.equal(r.ok, false);
    assert.ok(r.hallucinated.includes('michel') || r.hallucinated.includes('aoun'),
      `expected hallucinated to include 'michel' or 'aoun'; got ${JSON.stringify(r.hallucinated)}`);
  });

  it('CLASS (synthesized variant 1): "President Michel Aoun reportedly stated..." → flagged', () => {
    const summary = "President Michel Aoun reportedly stated he would pursue all paths to end the war.";
    const r = validateNoHallucinatedProperNouns(summary, MAY_19_LEBANON_HEADLINE);
    assert.equal(r.ok, false, 'LLM non-determinism must not let a different phrasing slip through');
  });

  it('CLASS (synthesized variant 2): "Lebanese leader Aoun..." → flagged', () => {
    const summary = "Lebanese leader Aoun, who reportedly pledged action, faces ongoing strikes.";
    const r = validateNoHallucinatedProperNouns(summary, MAY_19_LEBANON_HEADLINE);
    assert.equal(r.ok, false);
  });

  it('CLASS (synthesized variant 3): "Aoun, the Lebanese president, said..." → flagged', () => {
    const summary = "Aoun, the Lebanese president, said the war with Israel must end.";
    const r = validateNoHallucinatedProperNouns(summary, MAY_19_LEBANON_HEADLINE);
    assert.equal(r.ok, false);
  });

  it('happy path: every summary proper noun grounded in headline', () => {
    // Note: the original draft of this test summary said "the planned US
    // strike against Iran" — "US" is NOT in the headline, so the
    // validator correctly flags that. Rewrite the summary to introduce
    // only proper nouns the headline contains. This is exactly the
    // contract: an LLM rewrite that ADDS a new entity ("US") gets
    // flagged; one that paraphrases without introducing entities passes.
    const headline = "Trump says Iran attack postponed at request of Gulf allies";
    const summary = "Trump revealed that the planned attack against Iran was postponed at the request of Gulf allies.";
    const r = validateNoHallucinatedProperNouns(summary, headline);
    assert.equal(r.ok, true, `unexpectedly flagged: ${JSON.stringify(r)}`);
  });

  it('hallucination by addition: summary adds entity not in headline → flagged', () => {
    // The "US" case from the failed draft test above — codified as its
    // own regression. A real test of the hallucination class.
    const headline = "Trump says Iran attack postponed at request of Gulf allies";
    const summary = "Trump revealed that the planned US strike against Iran was postponed.";
    const r = validateNoHallucinatedProperNouns(summary, headline);
    assert.equal(r.ok, false, 'summary introduced "US" not in headline — must flag');
  });

  it('title-prefix stop list: "former President Trump" passes when headline has "Trump"', () => {
    const headline = "Trump signs trade bill into law";
    const summary = "Former President Trump approved the legislation today.";
    const r = validateNoHallucinatedProperNouns(summary, headline);
    assert.equal(r.ok, true);
  });

  it('demonym rule: "Israeli" headline ↔ "Israel" summary equivalent', () => {
    const headline = "Israeli strikes hit Beirut suburbs";
    const summary = "Israel struck Beirut's southern suburbs in pre-dawn raids.";
    const r = validateNoHallucinatedProperNouns(summary, headline);
    assert.equal(r.ok, true);
  });

  it('demonym rule: "Iranian" headline ↔ "Iran" summary equivalent', () => {
    const headline = "Iranian officials confirm uranium enrichment progress";
    const summary = "Iran confirmed reaching weapons-grade enrichment thresholds today.";
    const r = validateNoHallucinatedProperNouns(summary, headline);
    assert.equal(r.ok, true);
  });

  it('acronym↔expansion: WHO headline ↔ "World Health Organization" summary', () => {
    const headline = "WHO declares Ebola emergency in DR Congo";
    const summary = "World Health Organization declared the Ebola outbreak in Democratic Republic of Congo a public health emergency.";
    const r = validateNoHallucinatedProperNouns(summary, headline);
    assert.equal(r.ok, true);
  });

  it('acronym↔expansion: reverse direction (expansion headline ↔ acronym summary)', () => {
    const headline = "United States imposes new sanctions on Cuba";
    const summary = "The US announced new sanctions targeting Cuban leadership today.";
    const r = validateNoHallucinatedProperNouns(summary, headline);
    assert.equal(r.ok, true);
  });

  it('multi-word with joiner: "Democratic Republic of Congo" → preserved as one sequence', () => {
    const seqs = extractProperNounSequences("The Democratic Republic of Congo declared an emergency.");
    // Should be one sequence containing all 4 tokens, not 2 separate sequences.
    const longest = seqs.reduce((max, s) => (s.length > max.length ? s : max), []);
    assert.ok(longest.includes('democratic') && longest.includes('republic') && longest.includes('congo'),
      `expected DRC tokens in one sequence; got ${JSON.stringify(seqs)}`);
  });

  it('sentence-start "The" not registered as a proper noun', () => {
    const seqs = extractProperNounSequences("The UN said the EU agreed.");
    // 'The' should not appear as a sequence; UN and EU should.
    const flat = seqs.flat();
    assert.ok(!flat.includes('the'));
    assert.ok(flat.includes('un'));
    assert.ok(flat.includes('eu'));
  });

  it('no proper nouns either side → ok', () => {
    const r = validateNoHallucinatedProperNouns("the situation continues to evolve", "no proper nouns here");
    assert.equal(r.ok, true);
  });

  it('recognizes Unicode capitals, including non-decomposing Latin initials', () => {
    for (const name of ['Ørsted', 'Łódź', 'ΔΕΗ', 'Роскосмос', '3M', '7-Eleven', 'eBay', 'iPhone']) {
      assert.deepEqual(extractProperNounSequences(`${name} resumes operations.`), [[name.toLowerCase()]]);
      assert.equal(validateNoHallucinatedProperNouns(`${name} faces disruption.`, 'Talks resume.').ok, false);
      assert.equal(validateNoHallucinatedProperNouns(`${name} faces disruption.`, `${name} resumes operations.`).ok, true);
    }
    assert.equal(validateNoHallucinatedProperNouns('3M faces disruption.', 'a 3m barrier was installed.').ok, false);
  });

  it('out-of-scope: headline already contains a wrong name → validator does NOT fact-check', () => {
    // Source-level errors are explicitly out of scope (see plan Scope Boundaries).
    // The validator catches LLM invention only — if the headline ships the
    // wrong name from a wire-service typo, the summary using that name OKs.
    const headline = "Lebanese President Michel Aoun vows to end war"; // typo'd headline
    const summary = "Michel Aoun pledged action today.";
    const r = validateNoHallucinatedProperNouns(summary, headline);
    assert.equal(r.ok, true);
  });

  it('fails closed on missing evidence when used for public citations', () => {
    for (const headline of [null, undefined, '', '   ', 42]) {
      assert.equal(validateNoHallucinatedProperNouns('Tamar closed.', headline, { failClosed: true }).ok, false);
      assert.equal(validateNoHallucinatedProperNouns('Tamar closed.', headline).ok, headline !== '   ');
    }
  });

  it('headline has "Trump", summary adds "Mar-a-Lago" not in headline → flagged', () => {
    const headline = "FBI raids Trump residence in Florida";
    const summary = "FBI agents conducted a raid on Mar-a-Lago today.";
    const r = validateNoHallucinatedProperNouns(summary, headline);
    assert.equal(r.ok, false);
  });

  it('REGRESSION (PR #3836 review): dotted-acronym summary against bare headline → ok', () => {
    // "U.S." tokenized as ['U', 'S'] — single-char tokens fail the
    // 2–6-char acronym rule. Preprocessing pass `normalizeDottedAcronyms`
    // collapses `U.S.` to `US` before tokenization so the existing
    // acronym↔expansion normalization can do its job.
    const headline = "US announces new sanctions on Iran";
    const summary = "The U.S. announced new sanctions against Iran today.";
    const r = validateNoHallucinatedProperNouns(summary, headline);
    assert.equal(r.ok, true, `dotted-acronym summary should match bare headline; got ${JSON.stringify(r)}`);
  });

  it('REGRESSION (PR #3836 review): dotted-acronym summary against expanded headline → ok', () => {
    const headline = "United States announces new sanctions on Iran";
    const summary = "The U.S. announced new sanctions against Iran today.";
    const r = validateNoHallucinatedProperNouns(summary, headline);
    assert.equal(r.ok, true, `"U.S." summary should match "United States" headline; got ${JSON.stringify(r)}`);
  });

  it('REGRESSION (PR #3836 review): three-letter dotted acronym U.S.A.', () => {
    const headline = "United States delegation arrives";
    const summary = "The U.S.A. delegation arrived today.";
    const r = validateNoHallucinatedProperNouns(summary, headline);
    assert.equal(r.ok, true);
  });

  it('dotted-acronym extractor: "U.S." extracts as ["us"] sequence', () => {
    const seqs = extractProperNounSequences("The U.S. announced sanctions.");
    const flat = seqs.flat();
    assert.ok(flat.includes('us'), `expected 'us' in extracted sequences; got ${JSON.stringify(seqs)}`);
  });

  it('dotted-acronym extractor does not false-positive on lowercase "i.e."', () => {
    // Lowercase dotted patterns (i.e., e.g., p.m., a.m.) must NOT collapse.
    const seqs = extractProperNounSequences("The result was, i.e., a postponement.");
    const flat = seqs.flat();
    // No proper noun expected from "i.e."; should not become "ie" and register.
    assert.ok(!flat.includes('ie'));
  });

  it('dotted-acronym single sentence-final initial does not over-collapse', () => {
    // "I had a meeting with J." — single capital-then-dot at sentence end
    // should NOT collapse (needs at least 2 letter-dot pairs to trigger).
    const seqs = extractProperNounSequences("I had a meeting with J.");
    const flat = seqs.flat();
    // 'j' alone shouldn't appear (single-char, not all-caps acronym ≥ 2).
    assert.ok(!flat.includes('j'));
  });

  // #6109: a common noun capitalized ONLY because it opens the sentence carries
  // no proper-noun signal — orthography forced the capital. The source has the
  // same word lowercase mid-sentence, so it is not extracted as a proper noun
  // there and the summary's copy was flagged as invented, rejecting the whole
  // brief. Observed live in both arms of a 40-pair A/B, so it is not a
  // prompt artifact. SENTENCE_START_AMBIGUOUS cannot fix this by enumeration:
  // covering every English common noun would also swallow the real proper nouns
  // ("Trump said…", "Israel announced…") that the list deliberately lets pass.
  it('accepts a sentence-initial common noun that appears lowercased in the source', () => {
    const ground = 'After Donald Trump latest U-turn, uncertainty remains over the diplomatic path';
    const summary = 'Uncertainty persists over the diplomatic path [6].';
    assert.equal(
      validateNoHallucinatedProperNouns(summary, ground).ok,
      true,
      '"uncertainty" is present in the source — capitalization is forced by sentence position',
    );
  });

  it('still rejects a sentence-initial proper noun absent from the source', () => {
    const ground = 'After Donald Trump latest U-turn, uncertainty remains over the diplomatic path';
    const summary = 'Belarus escalated its posture overnight [6].';
    assert.equal(
      validateNoHallucinatedProperNouns(summary, ground).ok,
      false,
      'sentence-initial position must not become a blanket amnesty',
    );
  });

  // The two guards below must ISOLATE the condition they pin. An earlier
  // version of each rejected for an unrelated reason (a different ungrounded
  // token earlier in the sentence short-circuited the loop), so both stayed
  // green under a mutant that deleted the very narrowing they claim to protect.
  // Each lead below is built so the token under test is the ONLY candidate.
  it('still rejects a MID-sentence capitalized word even when the source has it lowercased', () => {
    // The source says "apple" the fruit; the summary means Apple the company.
    // Mid-sentence capitalization is a deliberate signal, not orthography, so
    // the sentence-initial allowance must NOT extend here. "The" is a
    // sentence-start stopword, so "Apple" is the only candidate in the lead.
    const ground = 'regional apple prices rose sharply last quarter';
    const summary = 'The Apple harvest disappointed growers [1].';
    assert.equal(
      validateNoHallucinatedProperNouns(summary, ground).ok,
      false,
      'dropping the sentence-initial narrowing would wrongly accept this',
    );
  });

  // Months are the one class where the capital is NOT mere orthography: it
  // separates a calendar claim from an ordinary word. Caught by diffing this
  // change against origin/main — the first version of the allowance newly
  // ACCEPTED both of these, where the old code rejected them. The date
  // validator does not cover a bare month (it needs an adjacent day/year).
  it('does not let a sentence-initial month be grounded by a lowercase homograph', () => {
    const ground = 'the march on the capital continued overnight';
    const summary = 'March saw heavy fighting in the capital [1].';
    assert.equal(
      validateNoHallucinatedProperNouns(summary, ground).ok,
      false,
      '"march" the noun must not license "March" the month',
    );
  });

  it('does not let a sentence-initial "May" be grounded by the modal verb', () => {
    const ground = 'officials may authorise the strike';
    const summary = 'May brought renewed strikes [1].';
    assert.equal(validateNoHallucinatedProperNouns(summary, ground).ok, false);
  });

  it('still accepts a month the source actually names', () => {
    // The exclusion costs nothing here: the normal capitalized-sequence path
    // grounds it, so blocking the lowercase fallback changes no real month.
    const ground = 'March 5 offensive began at dawn';
    const summary = 'March operations continued into the night [1].';
    assert.equal(validateNoHallucinatedProperNouns(summary, ground).ok, true);
  });

  // Found by adversarial review (two reviewers independently). groundTokenSet
  // ran EVERY source word through ACRONYM_NORMALIZE / DEMONYM_NORMALIZE, so the
  // relative pronoun "who" entered the ground set as the canonical WHO and the
  // object pronoun "us" as US — letting the lead attribute a claim to an
  // organization the source never mentioned. Verified as a live false-accept
  // against origin/main. The table promotion is now refused for a token the
  // source wrote in lowercase.
  it('does not let the lowercase pronoun "who" ground a claim attributed to WHO', () => {
    const ground = 'Doctors who treated cholera patients flee Sudan violence';
    const summary = 'WHO warned of cholera spreading in Sudan [1].';
    assert.equal(validateNoHallucinatedProperNouns(summary, ground).ok, false);
  });

  it('does not let the lowercase pronoun "us" ground a claim about the US', () => {
    const ground = 'they ambushed us near the border';
    const summary = 'US forces were ambushed near the border [1].';
    assert.equal(validateNoHallucinatedProperNouns(summary, ground).ok, false);
  });

  it('still promotes a CAPITALIZED demonym in the source', () => {
    // The gate is on the source's capitalization, not on the table itself.
    const ground = 'Israeli jets struck the depot';
    const summary = 'Israel struck the depot overnight [1].';
    assert.equal(validateNoHallucinatedProperNouns(summary, ground).ok, true);
  });

  it('does not promote a LOWERCASE demonym into its nation', () => {
    // Discriminates the groundTokenSet capitalization gate specifically: the
    // only proper-noun candidate here is "Israel", and the source writes the
    // demonym lowercase, so the table must not promote it.
    const ground = 'israeli jets struck the depot overnight';
    const summary = 'Israel struck the depot overnight [1].';
    assert.equal(validateNoHallucinatedProperNouns(summary, ground).ok, false);
  });

  // Sentence position can force the FIRST letter to be a capital; it cannot
  // force the interior ones. An ALL-CAPS token is a deliberate acronym, so the
  // allowance's premise does not cover it.
  // These two must contain NO other ungrounded proper noun, or they reject for
  // the wrong reason and stay green with the all-caps guard deleted. A first
  // draft used "SWIFT access for Russian banks…" and rejected on "Russian".
  it('does not extend the allowance to an ALL-CAPS acronym at sentence start', () => {
    const ground = 'EU vows swift response to the incident';
    const summary = 'SWIFT curbs took effect at midnight [1].';
    assert.equal(validateNoHallucinatedProperNouns(summary, ground).ok, false);
  });

  it('does not let "ice storm" ground an ICE agency claim', () => {
    const ground = 'the region was crippled by ice storm damage';
    const summary = 'ICE raids continued through the night [1].';
    assert.equal(validateNoHallucinatedProperNouns(summary, ground).ok, false);
  });

  // The homograph class the month blocklist opened: a state or person name that
  // is also an ordinary lowercase word in a wire story. Neither 'china' nor
  // 'turkey' is in the acronym/demonym tables, so the source-capitalization
  // gate above cannot close these — only the explicit block does.
  it('does not let "fine china" ground a claim about China', () => {
    const ground = 'tariffs on fine china rose sharply at auction last week';
    const summary = 'China imposed new export controls overnight [1].';
    assert.equal(validateNoHallucinatedProperNouns(summary, ground).ok, false);
  });

  it('does not let "turkey" the bird ground a claim about Turkey', () => {
    const ground = 'prices for turkey soar before the holiday';
    const summary = 'Turkey rejected the proposal outright [1].';
    assert.equal(validateNoHallucinatedProperNouns(summary, ground).ok, false);
  });

  it('does not let a legislative "bill" ground a person named Bill', () => {
    const ground = 'the senate defense bill heads to the floor';
    const summary = 'Bill passed the chamber unopposed [1].';
    assert.equal(validateNoHallucinatedProperNouns(summary, ground).ok, false);
  });

  // #13104: the tokenizer keeps ASCII hyphens inside a token, so a title's
  // "Ukraine-Russia" used to enter the ground set as the single compound
  // "ukraine-russia". A lead that named only "Russia" was then dropped.
  it('grounds a sentence-initial name that appears only inside a hyphenated title compound', () => {
    const ground = 'Ukraine-Russia war latest: Moscow rejects permanent ceasefire saying Kyiv will use pause to regroup forces';
    const summary = 'Russia rejected a permanent ceasefire, claiming Kyiv would use a pause to regroup [1].';
    assert.equal(validateNoHallucinatedProperNouns(summary, ground).ok, true); // pragma: allowlist secret
  });

  it('grounds capitalized hyphenated acronym and demonym compounds', () => {
    assert.equal(
      validateNoHallucinatedProperNouns('The US sought direct talks with Iran [1].', 'US-Iran talks resume in Geneva').ok,
      true, // pragma: allowlist secret
    );
    assert.equal(
      validateNoHallucinatedProperNouns('Israel struck overnight [1].', 'Israeli-Lebanese border clashes continued').ok,
      true, // pragma: allowlist secret
    );
    assert.equal(
      validateNoHallucinatedProperNouns('Lebanon closed the crossing [1].', 'Israeli-Lebanese border clashes continued').ok,
      true, // pragma: allowlist secret
    );
    assert.equal(
      validateNoHallucinatedProperNouns('The US sought talks with Israel and Iran [1].', 'US-Israel-Iran summit opens').ok,
      true, // pragma: allowlist secret
    );
  });

  it('does not promote lowercase hyphenated parts into acronyms or nations', () => {
    assert.equal(
      validateNoHallucinatedProperNouns('US forces moved overnight [1].', 'anti-us protests spread overnight').ok,
      false, // pragma: allowlist secret
    );
    assert.equal(
      validateNoHallucinatedProperNouns('WHO warned of cholera spreading [1].', 'pro-who rally gathered in Geneva').ok,
      false, // pragma: allowlist secret
    );
    assert.equal(
      validateNoHallucinatedProperNouns('Poland readied troops overnight [1].', 'non-polish volunteers arrived overnight').ok,
      false, // pragma: allowlist secret
    );
  });

  it('still grounds a capitalized acronym written inside a hyphenated compound', () => {
    assert.equal(
      validateNoHallucinatedProperNouns('WHO warned of cholera spreading [1].', 'pro-WHO rally gathered in Geneva').ok,
      true, // pragma: allowlist secret
    );
  });

  it('grounds typographic U+2010 and U+2011 hyphen compounds the same as ASCII hyphens', () => {
    const asciiUsIran = validateNoHallucinatedProperNouns(
      'The US sought talks with Iran [1].',
      'US-Iran talks resume',
    );
    const nbUsIran = validateNoHallucinatedProperNouns(
      'The US sought talks with Iran [1].',
      'US\u2011Iran talks resume',
    );
    const asciiUkraineRussia = validateNoHallucinatedProperNouns(
      'Russia rejected a permanent ceasefire [1].',
      'Ukraine-Russia war latest',
    );
    const hyphenUkraineRussia = validateNoHallucinatedProperNouns(
      'Russia rejected a permanent ceasefire [1].',
      'Ukraine\u2010Russia war latest',
    );
    assert.equal(asciiUsIran.ok, true); // pragma: allowlist secret
    assert.equal(nbUsIran.ok, asciiUsIran.ok);
    assert.equal(asciiUkraineRussia.ok, true); // pragma: allowlist secret
    assert.equal(hyphenUkraineRussia.ok, asciiUkraineRussia.ok);
  });

  it('does not let a blocked hyphen part license an invented outlet attribution', () => {
    assert.equal(
      validateNoHallucinatedProperNouns(
        'The Post reported unrest in London overnight [1].',
        'Post-election unrest continued in London overnight',
      ).ok,
      false, // pragma: allowlist secret
    );
    assert.equal(
      validateNoHallucinatedProperNouns('The US sought direct talks with Iran [1].', 'US-Iran talks resume in Geneva').ok,
      true, // pragma: allowlist secret
    );
    assert.equal(
      validateNoHallucinatedProperNouns(
        'Russia rejected a permanent ceasefire [1].',
        'Ukraine-Russia war latest: Moscow rejects permanent ceasefire',
      ).ok,
      true, // pragma: allowlist secret
    );
  });

  it('grounds mixed-case hyphen parts such as eBay and 3M', () => {
    assert.equal(
      validateNoHallucinatedProperNouns('The eBay sale closed [1].', 'eBay-linked deal closes').ok,
      true, // pragma: allowlist secret
    );
    assert.equal(
      validateNoHallucinatedProperNouns('The 3M plant expanded overnight [1].', '3M-backed factory opens overnight').ok,
      true, // pragma: allowlist secret
    );
  });

  it('does not split atomic hyphenated country names into a standalone part', () => {
    assert.equal(
      validateNoHallucinatedProperNouns('Guinea closed the border overnight [1].', 'Guinea-Bissau coup attempt foiled').ok,
      false, // pragma: allowlist secret
    );
    assert.equal(
      validateNoHallucinatedProperNouns('Guinea-Bissau closed the border overnight [1].', 'Guinea-Bissau coup attempt foiled').ok,
      true, // pragma: allowlist secret
    );
    assert.equal(
      validateNoHallucinatedProperNouns('Timor opened the talks overnight [1].', 'Timor-Leste opened coastal talks').ok,
      false, // pragma: allowlist secret
    );
  });

  it('keeps atomic hyphenated names intact inside longer compounds', () => {
    assert.equal(
      validateNoHallucinatedProperNouns(
        'The Guinea delegation arrived overnight [1].',
        'Guinea-Bissau-based delegation arrived overnight',
      ).ok,
      false, // pragma: allowlist secret
    );
    assert.equal(
      validateNoHallucinatedProperNouns(
        'Guinea-Bissau sent a delegation overnight [1].',
        'Guinea-Bissau-based delegation arrived overnight',
      ).ok,
      true, // pragma: allowlist secret
    );
    assert.equal(
      validateNoHallucinatedProperNouns(
        'The Timor delegation arrived overnight [1].',
        'Timor-Leste-based delegation arrived overnight',
      ).ok,
      false, // pragma: allowlist secret
    );
    assert.equal(
      validateNoHallucinatedProperNouns('The US sought direct talks with Iran [1].', 'US-Iran talks resume in Geneva').ok,
      true, // pragma: allowlist secret
    );
    assert.equal(
      validateNoHallucinatedProperNouns(
        'Russia rejected a permanent ceasefire [1].',
        'Ukraine-Russia war latest: Moscow rejects permanent ceasefire',
      ).ok,
      true, // pragma: allowlist secret
    );
    assert.equal(
      validateNoHallucinatedProperNouns(
        'The US met Guinea-Bissau envoys overnight [1].',
        'US-Guinea-Bissau talks resumed overnight',
      ).ok,
      true, // pragma: allowlist secret
    );
    assert.equal(
      validateNoHallucinatedProperNouns(
        'The Guinea delegation arrived overnight [1].',
        '‘Guinea-Bissau’-based delegation arrived overnight',
      ).ok,
      false, // pragma: allowlist secret
    );
  });

  it('does not treat headline-initial Trade-off capitalization as a Trade name', () => {
    assert.equal(
      validateNoHallucinatedProperNouns(
        'The Trade deal was signed overnight [1].',
        'Trade-off talks stall overnight',
      ).ok,
      false, // pragma: allowlist secret
    );
    assert.equal(
      validateNoHallucinatedProperNouns(
        'Russia rejected a permanent ceasefire [1].',
        'Ukraine-Russia war latest: Moscow rejects permanent ceasefire',
      ).ok,
      true, // pragma: allowlist secret
    );
    assert.equal(
      validateNoHallucinatedProperNouns('The US sought direct talks with Iran [1].', 'US-Iran talks resume in Geneva').ok,
      true, // pragma: allowlist secret
    );
    assert.equal(
      validateNoHallucinatedProperNouns('Israel struck overnight [1].', 'Israeli-Lebanese border clashes continued').ok,
      true, // pragma: allowlist secret
    );
    assert.equal(
      validateNoHallucinatedProperNouns(
        'The Trade deal was signed overnight [1].',
        'Talks stall after a Trade-off overnight',
      ).ok,
      true, // pragma: allowlist secret
    );
    assert.equal(
      validateNoHallucinatedProperNouns(
        'The protests targeted Russia overnight [1].',
        'anti-Russia protests continued overnight',
      ).ok,
      true, // pragma: allowlist secret
    );
    assert.equal(
      validateNoHallucinatedProperNouns('US forces moved overnight [1].', 'anti-us protests continued overnight').ok,
      false, // pragma: allowlist secret
    );
  });

  it('grounds hyphenated compounds with possessives, doubled hyphens, and edge hyphens', () => {
    assert.equal(
      validateNoHallucinatedProperNouns('Russia rejected a ceasefire [1].', "Ukraine-Russia's ceasefire talks stalled").ok,
      true, // pragma: allowlist secret
    );
    assert.equal(
      validateNoHallucinatedProperNouns('US sought talks [1].', 'US--Iran talks resume').ok,
      true, // pragma: allowlist secret
    );
    assert.equal(
      validateNoHallucinatedProperNouns('Iran rejected talks [1].', '-Iran envoys arrived overnight').ok,
      true, // pragma: allowlist secret
    );
    assert.equal(
      validateNoHallucinatedProperNouns('Iran rejected talks [1].', 'Iran- envoys arrived overnight').ok,
      true, // pragma: allowlist secret
    );
  });

  it('does not relax multi-token sequences whose tokens are individually present', () => {
    // Both "Swat" and "Pakistan" appear in the source, but never adjacently.
    // The contiguous-match rule is what stops the model from fusing two
    // separate entities into one it was never given; the single-token
    // narrowing is what keeps that rule reachable.
    const ground = 'Pakistan condemned the bombing near a police station in Swat';
    const summary = 'Swat Pakistan reported 19 deaths [8].';
    assert.equal(
      validateNoHallucinatedProperNouns(summary, ground).ok,
      false,
      'dropping the single-token narrowing would wrongly accept this',
    );
  });

  it('defensive: malformed inputs return ok (do not throw)', () => {
    assert.doesNotThrow(() => validateNoHallucinatedProperNouns(undefined, "x"));
    assert.equal(validateNoHallucinatedProperNouns(undefined, "x").ok, true);
    assert.equal(validateNoHallucinatedProperNouns(null, "x").ok, true);
    assert.equal(validateNoHallucinatedProperNouns("", "x").ok, true);
    assert.equal(validateNoHallucinatedProperNouns("x", "").ok, true);
    assert.equal(validateNoHallucinatedProperNouns(42, "x").ok, true);
    assert.equal(validateNoHallucinatedProperNouns("<script>alert(1)</script>", "x").ok, true);
  });

  it('defensive: 10x-longer summaries do not crash extractor', () => {
    const headline = "Trump signs bill";
    const summary = "Trump ".repeat(2000) + "approved the legislation.";
    assert.doesNotThrow(() => validateNoHallucinatedProperNouns(summary, headline));
  });
});

describe('coordinating and is grammar, not a name joiner', () => {
  let validateNoHallucinatedProperNouns;
  let extractProperNounSequences;
  before(async () => {
    ({ validateNoHallucinatedProperNouns, extractProperNounSequences } = await import('../shared/brief-llm-core.js'));
  });

  it('AE1: Ukraine and Russia against separately named headline accepts', () => {
    const headline = 'Ukraine launches one of its largest aerial attacks of the war, killing at least 6 people in Russia';
    const summary = 'Ukraine and Russia traded aerial attacks.';
    assert.equal(validateNoHallucinatedProperNouns(summary, headline).ok, true);
    const seqs = extractProperNounSequences(summary).map((s) => s.join(' '));
    assert.ok(!seqs.includes('ukraine and russia'), `must not extract one joined run: ${JSON.stringify(seqs)}`);
  });

  it('AE9: title-case And does not glue Ukraine And Russia', () => {
    const headline = 'Ukraine launches one of its largest aerial attacks of the war, killing at least 6 people in Russia';
    const summary = 'Ukraine And Russia traded aerial attacks.';
    assert.equal(validateNoHallucinatedProperNouns(summary, headline).ok, true);
    const seqs = extractProperNounSequences(summary).map((s) => s.join(' '));
    assert.ok(!seqs.includes('ukraine and russia'), `title-case And must not join: ${JSON.stringify(seqs)}`);
  });

  it('AE9: all-caps AND does not glue Ukraine AND Russia', () => {
    const headline = 'Ukraine launches one of its largest aerial attacks of the war, killing at least 6 people in Russia';
    const summary = 'Ukraine AND Russia traded aerial attacks.';
    assert.equal(validateNoHallucinatedProperNouns(summary, headline).ok, true);
    const seqs = extractProperNounSequences(summary).map((s) => s.join(' '));
    assert.ok(!seqs.includes('ukraine and russia'), `all-caps AND must not join: ${JSON.stringify(seqs)}`);
    assert.ok(!seqs.some((s) => s.includes('and')), `AND must not remain a name token: ${JSON.stringify(seqs)}`);
  });

  it('AE6: Bosnia and Herzegovina extracts as two tokens and accepts', () => {
    const headline = 'Bosnia and Herzegovina appeals for aid';
    const summary = 'Bosnia and Herzegovina appealed.';
    assert.equal(validateNoHallucinatedProperNouns(summary, headline).ok, true);
    const seqs = extractProperNounSequences(summary).map((s) => s.join(' '));
    assert.deepEqual(seqs, ['bosnia', 'herzegovina']);
  });

  it('AE3: Democratic Republic of Congo stays one official name', () => {
    const headline = 'Democratic Republic of Congo reports outbreak';
    const summary = 'The Democratic Republic of Congo reported an outbreak.';
    assert.equal(validateNoHallucinatedProperNouns(summary, headline).ok, true);
    const seqs = extractProperNounSequences('Democratic Republic of Congo');
    assert.ok(seqs.some((s) => s.join(' ') === 'democratic republic of congo'));
  });

  it('AE8: Centers for Disease Control stays one official name', () => {
    const headline = 'Centers for Disease Control issues travel notice';
    const summary = 'The Centers for Disease Control issued a travel notice.';
    assert.equal(validateNoHallucinatedProperNouns(summary, headline).ok, true);
    const seqs = extractProperNounSequences('Centers for Disease Control');
    assert.ok(seqs.some((s) => s.join(' ') === 'centers for disease control'));
  });

  it('AE5: Tehran against Iran-only headline still rejects', () => {
    const headline = 'Iran struck another ship in the Strait of Hormuz';
    const summary = 'Tehran struck another ship.';
    assert.equal(validateNoHallucinatedProperNouns(summary, headline).ok, false);
  });

  it('preserves the SEC acronym expansion across and in both directions', () => {
    assert.equal(
      validateNoHallucinatedProperNouns(
        'SEC announced enforcement.',
        'Securities and Exchange Commission announced enforcement.',
      ).ok,
      true,
    );
    assert.equal(
      validateNoHallucinatedProperNouns(
        'Securities and Exchange Commission announced enforcement.',
        'SEC announced enforcement.',
      ).ok,
      true,
    );
  });

  it('does not ground Johnson and Johnson from one Johnson occurrence', () => {
    assert.equal(
      validateNoHallucinatedProperNouns(
        'Johnson and Johnson halted vaccine production.',
        'Prime Minister Boris Johnson halted talks.',
      ).ok,
      false,
    );
    assert.equal(
      validateNoHallucinatedProperNouns(
        'Johnson and Johnson halted vaccine production.',
        'Johnson and Johnson halted vaccine production.',
      ).ok,
      true,
    );
    assert.equal(
      validateNoHallucinatedProperNouns(
        'Bank of America and Bank of America announced a merger.',
        'Bank of America announced a merger.',
      ).ok,
      false,
    );
  });
});

describe('captured country headline spelling', () => {
  it('grounds Philippine adjectives and the ICC expansion without licensing other countries or courts', () => {
    assert.equal(validateNoHallucinatedProperNouns('The Philippine defense chief called out China.', 'Philippines defence chief calls out China', { failClosed: true }).ok, true);
    assert.equal(validateNoHallucinatedProperNouns('The International Criminal Court hears calls for reparations.', 'ICC hears calls for reparations', { failClosed: true }).ok, true);
    assert.equal(validateNoHallucinatedProperNouns('The International Court of Justice hears calls for reparations.', 'ICC hears calls for reparations', { failClosed: true }).ok, false);
    assert.equal(validateNoHallucinatedProperNouns('The Philippine defense chief called out China.', 'Sudan defence chief calls out China', { failClosed: true }).ok, false);
  });
  it('normalizes the captured bil abbreviation while rejecting a different amount', () => {
    assert.equal(validateNoHallucinatedFacts('The plan costs US$34 billion.', 'Plan costs US$34bil').ok, true);
    assert.equal(validateNoHallucinatedFacts('The plan costs US$35 billion.', 'Plan costs US$34bil').ok, false);
    assert.equal(validateNoHallucinatedFacts('The plan costs US$34 billion.', 'Plan costs US$34').ok, false);
  });
});

describe('validateNoHallucinatedStatusQualifiers — Sep 20 "former President Trump" regression + class', () => {
  let validate;
  before(async () => {
    ({ validateNoHallucinatedStatusQualifiers: validate } = await import('../shared/brief-llm-core.js'));
  });

  const SEP_20_HEADLINE = 'Trump Returns to UN as Iran War Spreads Across Shipping Chokepoints';
  const SEP_20_CARD =
    'Former President Trump returned to the UN General Assembly amidst escalating maritime tensions as Iranian-linked attacks on shipping chokepoints intensified globally.';
  const SEP_20_LEAD_TAIL =
    'This development comes as former President Trump returns to the UN, with the ongoing conflict in the Persian Gulf spreading to critical shipping chokepoints.';

  it('REGRESSION (captured card): "Former President Trump" against a headline naming only Trump → flagged', () => {
    const r = validate(SEP_20_CARD, SEP_20_HEADLINE);
    assert.equal(r.ok, false);
    assert.match(r.hallucinated[0], /former president trump/i);
  });

  it('REGRESSION (captured lead): lowercase mid-sentence "former" is flagged too', () => {
    assert.equal(validate(SEP_20_LEAD_TAIL, SEP_20_HEADLINE).ok, false);
  });

  it('CLASS: interleaved nationality and dotted acronyms still resolve to the claim', () => {
    assert.equal(validate('This comes as former US President Trump prepares to address the UN.', SEP_20_HEADLINE).ok, false);
    assert.equal(validate('This comes as former U.S. President Trump prepares to address the UN.', SEP_20_HEADLINE).ok, false);
    assert.equal(validate('Former Lebanese Prime Minister Hariri returned to Beirut.', 'Hariri returns to Beirut').ok, false);
  });

  it('CLASS: every qualifier class is caught when the source lacks it', () => {
    const cases = [
      ['Ex-President Yoon appeared in court.', 'Yoon appears in court'],
      ['The then-Senator Obama backed the bill.', 'Obama backed the bill'],
      ['The late Queen Elizabeth opened the session.', 'Elizabeth opens the session'],
      ['Acting Prime Minister Vance chaired the meeting.', 'Vance chairs the meeting'],
      ['Interim head of Mossad Barnea briefed the cabinet.', 'Barnea briefs the cabinet'],
      ['Outgoing Chancellor Scholz met the delegation.', 'Scholz meets the delegation'],
      ['Retired General Petraeus warned of escalation.', 'Petraeus warns of escalation'],
      ['Incoming Governor Shapiro named his cabinet.', 'Shapiro names his cabinet'],
    ];
    for (const [summary, headline] of cases) {
      assert.equal(validate(summary, headline).ok, false, summary);
    }
  });

  it('grounded: the source itself carries the qualifier → ok', () => {
    assert.equal(validate(SEP_20_CARD, 'Former President Trump returns to UN as Iran war spreads').ok, true);
    assert.equal(validate('Former President Bolsonaro was sentenced.', 'Ex-president Bolsonaro sentenced to 27 years').ok, true);
    assert.equal(validate('Interim Prime Minister Bennett resigned.', 'Acting PM Bennett resigns').ok, true);
  });

  it('classes are not synonyms of each other: summary "acting", source "former" → flagged', () => {
    assert.equal(validate('Acting President Trump addressed the UN.', 'Former President Trump addresses the UN').ok, false);
  });

  it('per-story ground: the qualifier must sit in the SAME story as the name', () => {
    const pool = ['Former President Bolsonaro sentenced to 27 years', SEP_20_HEADLINE];
    assert.equal(validate(SEP_20_CARD, pool).ok, false);
    assert.equal(validate(SEP_20_CARD, ['Former President Trump to address UN', 'Bolsonaro sentenced']).ok, true);
  });

  it('not our claim: qualifier without a person title, or a title without a capitalized name → ok', () => {
    assert.equal(validate('The former Soviet republic of Georgia held elections.', 'Georgia holds elections').ok, true);
    assert.equal(validate('Former officials said the deal was near.', 'Deal nears, officials say').ok, true);
    assert.equal(validate('The two leaders met late Tuesday, President Trump said.', 'Trump comments on the meeting').ok, true);
  });

  it('a lowercase word after the title is not the name; the engine backtracks to the capitalized one', () => {
    const r = validate('Former official adviser John Smith warned of escalation.', 'Smith warns of escalation');
    assert.equal(r.ok, false);
    assert.match(r.hallucinated[0], /John$/);
  });

  it('a hyphenated "then-" in the source grounds "then-President"; the bare adverb does not', () => {
    assert.equal(validate('The senator, then-President Obama, backed it.', 'then-President Obama backs it').ok, true);
    assert.equal(validate('The senator, then-President Obama, backed it.', 'and then President Obama backed it').ok, false);
  });

  it('adverb "then" without a hyphen is not a qualifier', () => {
    assert.equal(validate('Talks stalled, and then President Trump left the summit.', 'Trump leaves the summit').ok, true);
  });

  it('the bridge between qualifier and title holds only office words, not clause words (#8441 review)', () => {
    // Ordinary news phrasing with a qualifier word that qualifies nothing about
    // the named person. Each was flagged when the bridge accepted any word.
    const ground = 'Trump announces new tariffs on China';
    for (const summary of [
      'Former officials said President Trump announced tariffs.',
      'Late on Tuesday President Trump announced tariffs.',
      'Late last night President Trump announced tariffs.',
      'Late Tuesday President Trump announced tariffs.',
      'Acting swiftly President Trump announced tariffs.',
      'Interim results show President Trump gained.',
      'Former aides told reporters President Trump would sign.',
    ]) {
      assert.equal(validate(summary, ground).ok, true, summary);
    }
    // Office modifiers and nationality words between qualifier and title still bind.
    for (const [summary, headline] of [
      ['The former US President Trump announced tariffs.', ground],
      ['Former Brazilian president Bolsonaro began a sentence.', 'Bolsonaro begins sentence'],
      ['Former deputy prime minister Freeland resigned.', 'Freeland resigns'],
      ['Former national security adviser Bolton criticized the deal.', 'Bolton criticizes deal'],
      ['The late Israeli prime minister Rabin was honored.', 'Rabin honored at ceremony'],
    ]) {
      assert.equal(validate(summary, headline).ok, false, summary);
    }
  });

  it('a sentence boundary ends the bridge between qualifier and title', () => {
    assert.equal(validate('Former officials met. President Trump then spoke.', 'Trump speaks after officials meet').ok, true);
  });

  it('malformed inputs accept without throwing', () => {
    for (const bad of [null, undefined, '', 42, {}]) {
      assert.equal(validate(bad, SEP_20_HEADLINE).ok, true);
      assert.equal(validate(SEP_20_CARD, bad).ok, true);
    }
    assert.equal(validate(SEP_20_CARD, []).ok, true);
    assert.equal(validate(SEP_20_CARD, ['', null]).ok, true);
  });
});
