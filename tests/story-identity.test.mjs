// shared/story-identity.js — the single "same news story?" definition
// (#4919). The labeled pair set below is the tuning ground truth for
// STORY_SIMILARITY_THRESHOLD: if you change the vectorizer, weights, or
// threshold, this suite tells you whether separation still holds.

import assert from 'node:assert/strict';
import { describe, it, afterEach } from 'node:test';
import {
  STORY_SIMILARITY_THRESHOLD,
  normalizeStoryText,
  stripAttributionSuffix,
  stripOwnSourceTail,
  normalizeNewsStoryTitle,
  newsPublisherCoverageKey,
  candidateTokens,
  storyVector,
  cosineSimilarity,
  storySimilarity,
  isSameStory,
  clusterTexts,
  setStoryVectorProvider,
  setFeatureHashSalt,
  activeFeatureHashSalt,
  deriveFeatureHashSalt,
  CANDIDATE_STOPWORDS,
} from '../shared/story-identity.js';

afterEach(() => {
  setStoryVectorProvider(null);
  setFeatureHashSalt(null);
});

// ── Labeled pairs (tuning ground truth) ────────────────────────────────────
//
// POSITIVES: the edit-variant class this identity MUST merge — source
// suffixes, truncations, qualifier swaps, reorders, light morphology.
// These are the real-world corroboration killers under exact-hash identity.
const POSITIVE_PAIRS = [
  ['Fed holds interest rates steady amid inflation concerns', 'Fed holds rates steady as inflation concerns persist'],
  ['Magnitude 6.8 earthquake strikes northern Chile', '6.8-magnitude earthquake hits northern Chile'],
  ['EU approves 12th sanctions package against Russia', 'European Union approves 12th sanctions package on Russia'],
  ['Ukraine drone strike hits Russian oil refinery in Ryazan region', 'Ukraine drone strike hits Russian oil refinery'],
  ['Iran threatens to close Strait of Hormuz if US blockade continues', 'Iran threatens to close Strait of Hormuz — live updates'],
  ['Apple unveils new AI features at WWDC keynote', 'At WWDC keynote, Apple unveils new AI features'],
  ['Iranian officials threaten Hormuz closure over sanctions', 'Iran officials threaten Hormuz closure over sanctions'],
  ['Nigeria fuel subsidy protests spread to Lagos as unions join', 'Nigeria fuel subsidy protests spread to Lagos'],
  ['Turkey hikes interest rates to 50% in surprise move', 'Turkey hikes rates to 50% in surprise move'],
  ['China exports fall 7.5% in June, worse than expected', 'Chinese exports fell 7.5% in June, worse than expected'],
  // Severe RSS truncation (>=50% token drop) — the containment-rescue
  // class the old word-overlap dedup metric guaranteed (#4924 review).
  ['Nigeria fuel subsidy protests spread to Lagos as unions join nationwide strike over cost of living', 'Nigeria fuel subsidy protests spread to Lagos'],
  ['Turkey central bank hikes interest rates to 50% in surprise move to combat runaway inflation pressures', 'Turkey central bank hikes interest rates'],
  // Source-attribution suffix must not shift identity (#4924 cross-model).
  ['Iran threatens to close Strait of Hormuz - Reuters', 'Iran threatens to close Strait of Hormuz'],
];

// NEGATIVES: same-topic-DIFFERENT-event pairs that must stay apart —
// entity swaps, action swaps, parameter swaps, actor-direction flips.
const NEGATIVE_PAIRS = [
  ['Iran seizes oil tanker in Strait of Hormuz', 'Iran threatens to close Strait of Hormuz'],
  ['Fed holds rates steady amid inflation concerns', 'Fed cuts rates by 25 basis points amid slowing economy'],
  ['Magnitude 6.8 earthquake strikes northern Chile', 'Magnitude 5.9 earthquake strikes southern Peru'],
  ['Ukraine drone strike hits Russian oil refinery', 'Russian drone strike hits Ukrainian energy grid'],
  ['Apple unveils new AI features at WWDC keynote', 'Google unveils new AI features at I/O keynote'],
  ['Turkey hikes interest rates to 50% in surprise move', 'Argentina hikes interest rates to 50% in surprise move'],
  ['Nigeria fuel subsidy protests spread to Lagos', 'Kenya tax protests spread to Nairobi'],
  ['US imposes new sanctions on Iranian oil exports', 'US lifts sanctions on Venezuelan oil exports'],
  ['Israel strikes Hezbollah targets in southern Lebanon', 'Hezbollah strikes Israeli positions in northern Israel'],
  // Shared publisher suffix must NOT pull distinct stories together —
  // pre-fix, the entity-boosted "Reuters" token added shared mass to
  // every same-wrapper pair (#4924 cross-model finding).
  ['Apple unveils new AI features at WWDC keynote - Reuters', 'Google unveils new AI features at I/O keynote - Reuters'],
];

// KNOWN LIMIT (documented, deliberately NOT asserted as separable): two
// events differing by ONE unboosted content token sit above the
// threshold — "China exports fall 7.5%" vs "China imports fall 7.5%",
// "12th sanctions package" vs "13th". No lexical similarity can order
// these below genuine rewrites of one story; the 96h ingest window and
// entity-corroboration signals bound the damage. Revisit when a semantic
// provider lands behind setStoryVectorProvider.

describe('labeled-pair separation (tuning ground truth)', () => {
  it('every edit-variant positive pair clears the threshold', () => {
    for (const [a, b] of POSITIVE_PAIRS) {
      const sim = storySimilarity(a, b);
      assert.ok(
        sim >= STORY_SIMILARITY_THRESHOLD,
        `expected same-story (${sim.toFixed(3)} >= ${STORY_SIMILARITY_THRESHOLD}): "${a}" ~ "${b}"`,
      );
    }
  });

  it('every distinct-event negative pair stays below the threshold', () => {
    for (const [a, b] of NEGATIVE_PAIRS) {
      const sim = storySimilarity(a, b);
      assert.ok(
        sim < STORY_SIMILARITY_THRESHOLD,
        `expected distinct (${sim.toFixed(3)} < ${STORY_SIMILARITY_THRESHOLD}): "${a}" vs "${b}"`,
      );
    }
  });

  it('separation holds with margin on both sides (retune trip-wire)', () => {
    const minPos = Math.min(...POSITIVE_PAIRS.map(([a, b]) => storySimilarity(a, b)));
    const maxNeg = Math.max(...NEGATIVE_PAIRS.map(([a, b]) => storySimilarity(a, b)));
    assert.ok(minPos - STORY_SIMILARITY_THRESHOLD >= 0.015, `positive floor too close: ${minPos.toFixed(3)}`);
    assert.ok(STORY_SIMILARITY_THRESHOLD - maxNeg >= 0.015, `negative ceiling too close: ${maxNeg.toFixed(3)}`);
  });
});

describe('storyVector / cosineSimilarity', () => {
  it('identical texts are similarity 1', () => {
    const sim = storySimilarity('Iran threatens to close Strait of Hormuz', 'Iran threatens to close Strait of Hormuz');
    assert.ok(Math.abs(sim - 1) < 1e-9);
  });

  it('empty/garbage text yields null vector and zero similarity', () => {
    assert.equal(storyVector(''), null);
    assert.equal(storyVector('   —— !!'), null);
    assert.equal(storySimilarity('', 'Iran threatens Hormuz'), 0);
    assert.equal(cosineSimilarity(null, storyVector('Iran threatens Hormuz')), 0);
  });

  it('is symmetric', () => {
    const a = 'Fed holds rates steady amid inflation concerns';
    const b = 'Fed holds interest rates steady';
    assert.ok(Math.abs(storySimilarity(a, b) - storySimilarity(b, a)) < 1e-12);
  });

  it('unsegmented scripts (CJK) still produce vectors and match near-duplicates', () => {
    const a = '日本銀行が金利を引き上げ、市場に衝撃';
    const b = '日本銀行が金利を引き上げ';
    assert.ok(storyVector(a), 'CJK title must vectorize');
    assert.ok(storySimilarity(a, b) > storySimilarity(a, '米国大統領がメキシコ国境を視察'));
  });

  it('case-only differences do not change identity (boost is view-internal)', () => {
    const sim = storySimilarity(
      'IRAN THREATENS TO CLOSE STRAIT OF HORMUZ',
      'Iran threatens to close Strait of Hormuz',
    );
    assert.ok(sim >= STORY_SIMILARITY_THRESHOLD, `all-caps variant must merge (got ${sim.toFixed(3)})`);
  });
});

describe('clusterTexts', () => {
  it('skips dense projections for lexical batches but keeps them for public vectors and custom providers', (t) => {
    const dense = t.mock.method(globalThis, 'Float64Array');
    const titles = ['Markets rally after inflation slows', 'Markets close on a public holiday'];
    assert.deepEqual(clusterTexts(titles), [[0], [1]]);
    assert.equal(dense.mock.callCount(), 0);

    const vector = storyVector(titles[0]);
    assert.ok(vector.u.length && vector.b.length);
    assert.ok(dense.mock.callCount() > 0);
    setStoryVectorProvider(() => ({ u: Float64Array.of(1), b: Float64Array.of(1) }));
    assert.deepEqual(clusterTexts(titles), [[0, 1]]);
  });

  it('still merges the labeled positives after stopwords leave the candidate index', () => {
    const texts = POSITIVE_PAIRS.flat();
    const clusters = clusterTexts(texts);
    for (let i = 0; i < POSITIVE_PAIRS.length; i++) {
      const a = i * 2;
      const cluster = clusters.find((members) => members.includes(a));
      assert.ok(cluster?.includes(a + 1), `positive pair ${i} must share a cluster: ${POSITIVE_PAIRS[i][0]}`);
    }
  });


  it('groups edit variants and keeps distinct events apart', () => {
    const texts = [
      'Iran threatens to close Strait of Hormuz if US blockade continues',
      'Iran threatens to close Strait of Hormuz — live updates',
      'Stock market rallies on tech earnings report',
      'Iran seizes oil tanker in Strait of Hormuz',
    ];
    const clusters = clusterTexts(texts);
    const byMember = new Map();
    clusters.forEach((cluster, ci) => cluster.forEach((i) => byMember.set(i, ci)));
    assert.equal(byMember.get(0), byMember.get(1), 'variants must share a cluster');
    assert.notEqual(byMember.get(0), byMember.get(2), 'unrelated story must not join');
    assert.notEqual(byMember.get(0), byMember.get(3), 'same-topic different event must not join');
    assert.equal(clusters.flat().length, texts.length, 'every index appears exactly once');
  });

  it('#11274: merges reworded reports of one event that name the same parties', () => {
    const texts = [
      'Solomon Islands names Australia as its primary security partner in a new treaty that excludes China - AP News',
      'Australia, Solomon Islands sign security pact in blow to China - Reuters',
      'Australia’s security pact with Solomon Islands a blow to China’s influence in the Pacific - The Guardian',
      'Solomon Islands ends controversial security pact with China for Australian treaty',
      'Australia, Solomon Islands sign sweeping pact stymieing China - Bangkok Post',
      'Solomon Islands opposition leader calls for snap election',
      'Australia and Solomon Islands hold joint naval security drill as China watches',
      'Iran and Saudi Arabia restore ties in China-brokered deal',
      'Iran fires missiles at Saudi Arabia oil site near China-run port',
    ];
    const clusters = clusterTexts(texts);
    const treaty = clusters.find((c) => c.includes(0));
    assert.deepEqual(treaty, [0, 1, 2, 3, 4], 'the five treaty reports share a cluster');
    assert.ok(clusters.some((c) => c.length === 1 && c[0] === 5), 'another Solomon Islands story stays apart');
    assert.ok(clusters.some((c) => c.length === 1 && c[0] === 6), 'a drill by the same parties stays apart');
    assert.ok(!clusters.some((c) => c.includes(7) && c.includes(8)), 'same parties, different events stay apart');
  });

  it('#11274: same parties sharing one topic word stay separate events', () => {
    assert.equal(isSameStory(
      'Iran seizes Saudi Arabia oil tanker near Strait of Hormuz overnight',
      'Iran threatens to close Strait of Hormuz to Saudi Arabia oil exports',
    ), false);
  });

  it('#11274: same-parties similarity does not depend on argument order', () => {
    const a = 'Iran and Iranian guards seize oil tanker off Oman Fujairah';
    const b = 'Iran guards seize oil tanker near Hormuz Oman Fujairah amid fresh regional tensions';
    assert.equal(storySimilarity(a, b), storySimilarity(b, a));
    assert.equal(isSameStory(a, b), false, 'Iran and Iranian are one party, so Hormuz is unmatched');
  });

  it('#11274: a party name variant is not a shared topic word', () => {
    const a = 'Iran says Iranian forces seized a tanker off Oman near Fujairah and Dubai';
    const b = 'Iranian drones strike tanker port used by Iran opposition in Oman, Fujairah, Dubai';
    assert.equal(isSameStory(a, b), false);
  });

  it('#11274: a shared year is not a shared topic word', () => {
    assert.equal(isSameStory(
      'Iran, Saudi Arabia, Qatar and China sign 2026 oil supply pact',
      'Iran warns Saudi Arabia, Qatar, China over 2026 oil price war',
    ), false);
  });

  it('#11274: the same-parties rescue never lowers a containment match', () => {
    const short = 'Australia Solomon Islands China security pact';
    const texts = [short, `${short} war war war war war`];
    assert.equal(clusterTexts(texts, { threshold: 0.8 }).length, 1);
  });

  it('is deterministic and order-stable for a fixed input', () => {
    const texts = [
      'Turkey hikes interest rates to 50% in surprise move',
      'Turkey hikes rates to 50% in surprise move',
      'Kenya tax protests spread to Nairobi',
    ];
    assert.deepEqual(clusterTexts(texts), clusterTexts(texts));
  });

  it('respects an explicit threshold override', () => {
    const texts = ['Fed holds interest rates steady', 'Fed holds rates steady'];
    assert.equal(clusterTexts(texts, { threshold: 0.999 }).length, 2);
    assert.equal(clusterTexts(texts).length, 1);
  });

  it('matches exact pairwise cosineSimilarity connected components across mixed rescues, scripts, degenerate titles, and thresholds', () => {
    const batch = [
      ...POSITIVE_PAIRS.flat(),
      ...NEGATIVE_PAIRS.flat(),
      'Solomon Islands names Australia as its primary security partner in a new treaty that excludes China - AP News',
      'Solomon Islands ends controversial security pact with China for Australian treaty',
      '日本銀行が金利を引き上げ、市場に衝撃',
      '日本銀行が金利を引き上げ',
      '米国大統領がメキシコ国境を視察',
      'and the for with after',
      'and the for with into',
      '   —— !!',
      '',
    ];

    const referenceClusters = (texts, threshold) => {
      const vecs = texts.map((t) => storyVector(t));
      const parent = texts.map((_, idx) => idx);
      const find = (x) => {
        while (parent[x] !== x) {
          parent[x] = parent[parent[x]];
          x = parent[x];
        }
        return x;
      };
      const union = (a, b) => {
        const ra = find(a);
        const rb = find(b);
        if (ra === rb) return;
        if (ra < rb) parent[rb] = ra;
        else parent[ra] = rb;
      };
      const byExact = new Map();
      for (let i = 0; i < texts.length; i++) {
        const norm = normalizeStoryText(texts[i]);
        if (!norm) continue;
        const first = byExact.get(norm);
        if (first === undefined) byExact.set(norm, i);
        else union(first, i);
      }
      const tokenSets = texts.map((t) => candidateTokens(t));
      for (let i = 0; i < texts.length; i++) {
        if (!vecs[i]) continue;
        for (let j = i + 1; j < texts.length; j++) {
          if (!vecs[j]) continue;
          const sharesCandidate = [...tokenSets[i]].some((tok) => tokenSets[j].has(tok));
          if (!sharesCandidate) continue;
          if (cosineSimilarity(vecs[i], vecs[j]) >= threshold) union(i, j);
        }
      }
      const byRoot = new Map();
      for (let i = 0; i < texts.length; i++) {
        const r = find(i);
        const list = byRoot.get(r);
        if (list) list.push(i);
        else byRoot.set(r, [i]);
      }
      return [...byRoot.entries()].sort((a, b) => a[0] - b[0]).map(([, m]) => m);
    };

    for (const salt of [null, 'deploy-secret']) {
      setFeatureHashSalt(salt);
      for (const threshold of [STORY_SIMILARITY_THRESHOLD, 0.45, 0.8, 0.95]) {
        assert.deepEqual(
          clusterTexts(batch, { threshold }),
          referenceClusters(batch, threshold),
          `lexical batch fast path must match pairwise reference at salt=${salt} threshold=${threshold}`,
        );
      }
    }
  });
});

describe('feature-hash salt (#4925 item 2)', () => {
  const TITLE = 'Iran threatens to close Strait of Hormuz';

  it('is unsalted by default and derives a stable non-zero seed from a salt string', () => {
    assert.equal(activeFeatureHashSalt(), 0);
    assert.equal(deriveFeatureHashSalt(undefined), 0);
    assert.equal(deriveFeatureHashSalt(''), 0);
    assert.equal(deriveFeatureHashSalt('   '), 0);
    const seed = deriveFeatureHashSalt('deploy-secret');
    assert.notEqual(seed, 0);
    assert.equal(seed, deriveFeatureHashSalt('deploy-secret'));
    assert.equal(seed, deriveFeatureHashSalt('  deploy-secret  '), 'surrounding whitespace is not part of the salt');
    assert.notEqual(seed, deriveFeatureHashSalt('deploy-secret-2'));
    assert.equal(setFeatureHashSalt('deploy-secret'), seed);
    assert.equal(activeFeatureHashSalt(), seed);
  });

  it('moves every feature to a different projection, so an offline collision search is deploy-specific', () => {
    const unsalted = storyVector(TITLE);
    setFeatureHashSalt('deploy-secret');
    const salted = storyVector(TITLE);
    assert.ok(unsalted && salted);
    const differing = Array.from(unsalted.u).filter((v, i) => Math.abs(v - salted.u[i]) > 1e-12).length;
    assert.ok(differing > 0, 'a salt must change the projection');
    assert.ok(Math.abs(cosineSimilarity(unsalted, salted) - 1) < 1e-9, 'lexical identity is independent of projection salt');
    setFeatureHashSalt('deploy-secret');
    assert.deepEqual(Array.from(storyVector(TITLE).u), Array.from(salted.u), 'same salt, same projection');
  });

  it('keeps the labeled ground truth separating under a salt', () => {
    setFeatureHashSalt('deploy-secret');
    for (const [a, b] of POSITIVE_PAIRS) {
      assert.ok(isSameStory(a, b), `salted positive must merge: ${a} | ${b}`);
    }
    for (const [a, b] of NEGATIVE_PAIRS) {
      assert.ok(!isSameStory(a, b), `salted negative must stay apart: ${a} | ${b}`);
    }
    assert.ok(Math.abs(storySimilarity(TITLE, TITLE) - 1) < 1e-9);
  });

  it('restores the unsalted hashes when cleared', () => {
    const before = Array.from(storyVector(TITLE).u);
    setFeatureHashSalt('deploy-secret');
    setFeatureHashSalt(null);
    assert.equal(activeFeatureHashSalt(), 0);
    assert.deepEqual(Array.from(storyVector(TITLE).u), before);
  });
});

describe('candidateTokens / normalizeStoryText', () => {
  it('drops short ASCII tokens and keeps non-ASCII with bigrams', () => {
    const toks = candidateTokens('US to cut rates 日本');
    assert.ok(!toks.has('to'));
    assert.ok(toks.has('rates'));
    assert.ok(toks.has('日本'));
    assert.ok(toks.has('日本'.slice(0, 2)));
  });

  it('normalizeStoryText strips punctuation and collapses whitespace', () => {
    assert.equal(normalizeStoryText('  Fed — holds,  rates!  '), 'fed holds rates');
  });

  it('drops connector stopwords from the index keys but not from the vector (#4925 item 4)', () => {
    const toks = candidateTokens('Iran says it will close the Strait of Hormuz after new sanctions');
    for (const word of ['says', 'will', 'the', 'after', 'new']) {
      assert.ok(CANDIDATE_STOPWORDS.has(word), `${word} is a listed stopword`);
      assert.ok(!toks.has(word), `${word} must not become an index key`);
    }
    for (const word of ['iran', 'close', 'strait', 'hormuz', 'sanctions']) {
      assert.ok(toks.has(word), `${word} must stay an index key`);
    }
    // Removing connector words changes the vector, even though the index drops them.
    const a = storyVector('Iran says it will close the Strait of Hormuz');
    const b = storyVector('Iran close Strait Hormuz');
    assert.ok(a && b && cosineSimilarity(a, b) < 0.99);
  });

  it('two headlines that share only connector words produce no shared index key', () => {
    const a = candidateTokens('The Fed says it will hold rates after the meeting');
    const b = candidateTokens('The Senate says it will vote after the recess');
    const shared = [...a].filter((t) => b.has(t));
    assert.deepEqual(shared, []);
  });

  it('every stopword is ASCII, lowercase, at least three characters and unique', () => {
    for (const word of CANDIDATE_STOPWORDS) {
      assert.match(word, /^[a-z]{3,}$/, `${word} must be a lowercase ASCII token of 3+ chars (shorter ones are already dropped)`);
    }
  });
});

describe('setStoryVectorProvider (semantic upgrade seam)', () => {
  it('routes storyVector through the provider and restores on null', () => {
    const fixed = { u: new Float64Array(4).fill(0.5), b: new Float64Array(4).fill(0.5) };
    setStoryVectorProvider(() => fixed);
    assert.equal(storyVector('anything'), fixed);
    assert.ok(Math.abs(storySimilarity('a b c', 'x y z') - 1) < 1e-9, 'provider vectors drive similarity');
    setStoryVectorProvider(null);
    assert.notEqual(storyVector('Iran threatens Hormuz closure'), fixed);
  });
});

// ── assignStoryIdentity (list-feed-digest integration surface) ─────────────

import { createHash } from 'node:crypto';
import { assignStoryIdentity, deduplicateHeadlines } from '../server/worldmonitor/news/v1/dedup.mjs';

const sha256Hex = async (text) => createHash('sha256').update(text).digest('hex');
const normalizeTitle = (title) => title.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, '').replace(/\s+/g, ' ').trim();

describe('assignStoryIdentity (#4919 acceptance)', () => {
  it('REGRESSION: corroboration rises when the same event arrives with different wording', async () => {
    // Under the old exact-hash identity these three wordings were three
    // separate stories with corroborationCount=1 each.
    const items = [
      { title: 'Iran threatens to close Strait of Hormuz if US blockade continues', source: 'Reuters' },
      { title: 'Iran threatens to close Strait of Hormuz — live updates', source: 'BBC' },
      { title: 'Iran threatens to close Strait of Hormuz if US blockade continues', source: 'AP News' },
      { title: 'Stock market rallies on tech earnings report', source: 'CNBC' },
    ];
    const assignment = await assignStoryIdentity(items, normalizeTitle, sha256Hex);
    assert.equal(assignment.get(items[0]).corroborationCount, 3, 'three sources, three wordings, ONE story');
    assert.equal(assignment.get(items[0]).titleHash, assignment.get(items[1]).titleHash);
    assert.equal(assignment.get(items[0]).titleHash, assignment.get(items[2]).titleHash);
    assert.equal(assignment.get(items[3]).corroborationCount, 1);
    assert.notEqual(assignment.get(items[3]).titleHash, assignment.get(items[0]).titleHash);
  });

  it('singleton clusters hash exactly as the old identity (story:track keys unchanged)', async () => {
    const items = [{ title: 'Kenya tax protests spread to Nairobi', source: 'AFP' }];
    const assignment = await assignStoryIdentity(items, normalizeTitle, sha256Hex);
    assert.equal(
      assignment.get(items[0]).titleHash,
      await sha256Hex(normalizeTitle(items[0].title)),
    );
  });

  it('canonical hash is order-independent (stable across batch orderings)', async () => {
    const a = { title: 'Iran threatens to close Strait of Hormuz — live updates', source: 'BBC' };
    const b = { title: 'Iran threatens to close Strait of Hormuz', source: 'Reuters' };
    const first = await assignStoryIdentity([a, b], normalizeTitle, sha256Hex);
    const second = await assignStoryIdentity([b, a], normalizeTitle, sha256Hex);
    assert.equal(first.get(a).titleHash, second.get(a).titleHash);
  });

  it('#6428: one publisher across its own feed labels is not corroboration', async () => {
    const items = [
      { title: 'Iran threatens to close Strait of Hormuz if US blockade continues', source: 'Reuters World' },
      { title: 'Iran threatens to close Strait of Hormuz — live updates', source: 'Reuters US' },
      { title: 'Iran threatens to close Strait of Hormuz if US blockade continues', source: 'Reuters Business' },
    ];
    const assignment = await assignStoryIdentity(items, normalizeTitle, sha256Hex);
    assert.equal(
      assignment.get(items[0]).corroborationCount,
      1,
      'three Reuters feed labels are one wire, not three independent sources',
    );

    // Premise check: the same three wordings under three real publishers must
    // still corroborate, or the assertion above would pass on a clustering
    // failure rather than on the family collapse. The third repeats the first
    // headline, so it is a second wire: any other outlet would be a reprint.
    const distinct = items.map((item, i) => ({
      ...item,
      source: ['Reuters World', 'BBC World', 'AP News'][i],
    }));
    const distinctAssignment = await assignStoryIdentity(distinct, normalizeTitle, sha256Hex);
    assert.equal(distinctAssignment.get(distinct[0]).corroborationCount, 3);
  });

  it('duplicate sources within a cluster count once', async () => {
    const items = [
      { title: 'Turkey hikes interest rates to 50% in surprise move', source: 'Reuters' },
      { title: 'Turkey hikes rates to 50% in surprise move', source: 'Reuters' },
    ];
    const assignment = await assignStoryIdentity(items, normalizeTitle, sha256Hex);
    assert.equal(assignment.get(items[0]).corroborationCount, 1, 'same outlet republishing is not corroboration');
  });

  it('every item receives an assignment', async () => {
    const items = [
      { title: 'A completely unique story about lunar mining', source: 'X' },
      { title: '', source: 'Y' },
      { title: '!!!', source: 'Z' },
    ];
    const assignment = await assignStoryIdentity(items, normalizeTitle, sha256Hex);
    for (const item of items) assert.ok(assignment.get(item), `missing assignment for "${item.title}"`);
  });
});

describe('deduplicateHeadlines (shared-similarity rewrite)', () => {
  it('keeps unvectorizable headlines rather than dropping them', () => {
    const result = deduplicateHeadlines(['', '¡!', 'Fed holds rates steady']);
    assert.equal(result.length, 3);
  });
});


// ── #4924 review-round regression tests ────────────────────────────────────

describe('canonical identity stability (#4924 review)', () => {
  it('REGRESSION: a later-published wording that sorts lexicographically earlier must NOT steal the canonical', async () => {
    // Reliability P1 + learnings: pre-fix, canonical = lexicographic-min
    // member of the CURRENT batch, so "Ahead of talks, Iran threatens…"
    // (sorts before "Iran threatens…") joining a live cluster flipped the
    // story:track id, resetting mentionCount/firstSeen and re-firing
    // BREAKING mid-lifecycle.
    const a = { title: 'Iran threatens to close Strait of Hormuz', source: 'Reuters', publishedAt: 100 };
    const b = { title: 'Iran threatens to close Strait of Hormuz — live updates', source: 'BBC', publishedAt: 200 };
    const build1 = await assignStoryIdentity([a, b], normalizeTitle, sha256Hex);

    const c = { title: 'Ahead of talks, Iran threatens to close Strait of Hormuz', source: 'AFP', publishedAt: 300 };
    const build2 = await assignStoryIdentity([a, b, c], normalizeTitle, sha256Hex);

    assert.ok(normalizeTitle(c.title) < normalizeTitle(a.title), 'fixture: C must sort before A for the test to bite');
    assert.equal(build2.get(a).titleHash, build1.get(a).titleHash, 'canonical must stay anchored on the earliest-published member');
    assert.equal(build2.get(c).titleHash, build1.get(a).titleHash, 'new wording adopts the existing identity');
    assert.equal(build2.get(a).corroborationCount, 3);
  });

  it('missing publishedAt falls back to lexicographic-min (deterministic)', async () => {
    const a = { title: 'Iran threatens to close Strait of Hormuz — live updates', source: 'BBC' };
    const b = { title: 'Iran threatens to close Strait of Hormuz', source: 'Reuters' };
    const assignment = await assignStoryIdentity([a, b], normalizeTitle, sha256Hex);
    assert.equal(assignment.get(a).titleHash, await sha256Hex(normalizeTitle(b.title)));
  });

  it('cluster membership is input-order independent (union-find, not greedy seed)', () => {
    // Bridge case: A~B and B~C above threshold, A~C possibly below —
    // greedy first-seed clustering could split this differently
    // depending on which item arrived first; connected components
    // cannot.
    const texts = [
      'Turkey central bank hikes interest rates to 50% in surprise move',
      'Turkey central bank hikes interest rates to 50%',
      'Turkey central bank hikes rates',
      'Kenya tax protests spread to Nairobi',
    ];
    const perms = [
      [0, 1, 2, 3], [3, 2, 1, 0], [1, 3, 0, 2], [2, 0, 3, 1],
    ];
    const canonicalSizes = perms.map((perm) => {
      const clusters = clusterTexts(perm.map((i) => texts[i]));
      return clusters.map((c) => c.length).sort().join(',');
    });
    assert.ok(canonicalSizes.every((sig) => sig === canonicalSizes[0]),
      `cluster size signature must be order-invariant, got: ${canonicalSizes.join(' | ')}`);
  });
});

describe('degenerate titles (#4924 review)', () => {
  it('emoji/punctuation-only titles get per-item sentinel identities, not one shared phantom track', async () => {
    const items = [
      { title: '🔥🔥🔥', source: 'FeedA' },
      { title: '!!!', source: 'FeedB' },
      { title: '🔥🔥🔥', source: 'FeedC' },
    ];
    const assignment = await assignStoryIdentity(items, normalizeTitle, sha256Hex);
    const hashes = items.map((i) => assignment.get(i).titleHash);
    assert.equal(new Set(hashes).size, 3, 'each contentless item gets its own identity');
    for (const item of items) {
      assert.equal(assignment.get(item).corroborationCount, 1, 'contentless titles never corroborate each other');
    }
  });
});

describe('attribution suffixes and length clamp (#4924 review)', () => {
  it('stripAttributionSuffix removes trailing publisher attributions', () => {
    assert.equal(stripAttributionSuffix('Iran threatens Hormuz - Reuters'), 'Iran threatens Hormuz');
    assert.equal(stripAttributionSuffix('Iran threatens Hormuz - example.com'), 'Iran threatens Hormuz');
    assert.equal(stripAttributionSuffix('Iran-Iraq talks resume'), 'Iran-Iraq talks resume', 'mid-title hyphens untouched');
  });

  // #12434: Google News appends "<headline> - <publisher>" to every title, and
  // the publisher list names 17 outlets. Middle East Eye's reprint of a Reuters
  // headline kept " middle east eye" in its story key and took its own claim.
  const HEADLINE = 'Death toll in Israel strike on tents sheltering Gaza displaced people rises to two';
  it('stripOwnSourceTail drops a tail that names the item\'s own source', () => {
    assert.equal(stripOwnSourceTail(`${HEADLINE} - Middle East Eye`, 'Middle East Eye'), HEADLINE);
    assert.equal(stripOwnSourceTail(`${HEADLINE} — middle  east eye `, ' Middle East Eye'), HEADLINE, 'case and spacing are not the name');
    assert.equal(stripOwnSourceTail(`${HEADLINE} | Al-Monitor`, 'Al-Monitor'), HEADLINE, 'a hyphen inside the name stays in the name');
    assert.equal(stripOwnSourceTail(`${HEADLINE} - Radio Free Europe/Radio Liberty`, 'Radio Free Europe/Radio Liberty'), HEADLINE);
  });

  it('stripOwnSourceTail keeps every other tail and the whole title when nothing is left', () => {
    assert.equal(stripOwnSourceTail(`${HEADLINE} - Middle East Eye`, 'Al Jazeera'), `${HEADLINE} - Middle East Eye`, 'another outlet is headline text');
    assert.equal(stripOwnSourceTail(`${HEADLINE} - Middle East Eye`, ''), `${HEADLINE} - Middle East Eye`);
    assert.equal(stripOwnSourceTail(`${HEADLINE} - Middle East Eye`, undefined), `${HEADLINE} - Middle East Eye`);
    assert.equal(stripOwnSourceTail(`${HEADLINE}-Middle East Eye`, 'Middle East Eye'), `${HEADLINE}-Middle East Eye`, 'an unspaced dash is part of a word');
    assert.equal(stripOwnSourceTail('Live: Iran - Middle East Eye', 'Eye'), 'Live: Iran - Middle East Eye', 'part of a name is not the name');
    assert.equal(stripOwnSourceTail(' - Middle East Eye', 'Middle East Eye'), ' - Middle East Eye', 'a credit with no headline stays');
  });

  it('a title with no own-source tail, or one the publisher list already strips, keeps its keys', () => {
    for (const [title, source] of [
      [HEADLINE, 'Middle East Eye'],
      [`${HEADLINE} - Reuters`, 'Reuters'],
      [`${HEADLINE} - Middle East Eye`, 'Al Jazeera'],
    ]) {
      const stripped = stripOwnSourceTail(title, source);
      assert.equal(normalizeNewsStoryTitle(stripped), normalizeNewsStoryTitle(title), title);
      assert.equal(newsPublisherCoverageKey(stripped), newsPublisherCoverageKey(title), title);
    }
    assert.equal(
      newsPublisherCoverageKey(stripOwnSourceTail(`${HEADLINE} - Middle East Eye`, 'Middle East Eye')),
      newsPublisherCoverageKey(`${HEADLINE} - Reuters`),
      'the reprint and the wire copy share one coverage key',
    );
  });

  it('a pathologically long title does not change identity behavior (clamped, still vectorizes)', () => {
    const base = 'Iran threatens to close Strait of Hormuz';
    const long = base + ' ' + 'filler'.repeat(2000);
    assert.ok(storyVector(long), 'clamped long title still vectorizes');
    assert.ok(storySimilarity(base, base + ' amid rising tension') >= STORY_SIMILARITY_THRESHOLD);
  });
});

// ── list-feed-digest integration wiring (source-textual, mirrors the
// digest-buildDigest-*-passthrough test pattern) ───────────────────────────

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

describe('list-feed-digest story-identity wiring (#4924 review)', () => {
  const digestSrc = readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), '../server/worldmonitor/news/v1/list-feed-digest.ts'),
    'utf-8',
  );

  it('assigns story identity before AI-cache enrichment and scoring', () => {
    const assignAt = digestSrc.indexOf('await assignStoryIdentity(allItems');
    const enrichAt = digestSrc.indexOf('await enrichWithAiCache(allItems, lang');
    assert.ok(assignAt > -1 && enrichAt > -1);
    assert.ok(assignAt < enrichAt, 'identity must be assigned before enrichment/scoring consumes it');
  });

  it('both corroboration consumers read the cluster-wide count from the item', () => {
    assert.match(digestSrc, /Math\.max\(item\.corroborationCount, item\.entityCorroborationCount\)/,
      'importance scoring must consume the cluster-wide corroboration');
    assert.match(digestSrc, /const sourceCount = item\.corroborationCount \?\? 1;/,
      'per-category slice must consume the cluster-wide corroboration');
  });

  it('mentionCount increments once per unique hash per cycle, not once per member', () => {
    const hincrbyAt = digestSrc.indexOf("['HINCRBY', trackKey, 'mentionCount', '1']");
    const guardAt = digestSrc.indexOf('if (!writtenHashes.has(hash))');
    assert.ok(guardAt > -1, 'unique-hash guard must exist');
    assert.ok(hincrbyAt > guardAt, 'HINCRBY must sit inside the once-per-hash guard');
    // Per-member set-shaped writes collect all member sources outside the guard and emit variadic SADD.
    const saddAt = digestSrc.indexOf("['SADD', sourcesKey, ...sources]");
    assert.ok(saddAt > hincrbyAt, 'variadic per-member SADD stays outside the once-per-hash block');
  });

  it('coverage-miss fallback is observable, not silent', () => {
    assert.match(digestSrc, /story-identity coverage miss/, 'fallback branch must log');
  });

  it('canonical adoption requires persisted anchor eligibility', () => {
    assert.match(digestSrc, /'anchorEligible', anchorEligible \? '1' : '0'/);
    assert.match(
      digestSrc,
      /isIdentityAnchorEligible\(item, identity\.corroborationCount\)/,
      'the batch-default gate must use cluster-wide corroboration before items are mutated',
    );
    assert.match(digestSrc, /clusterAnchorEligibleByFinalHash/,
      'the persisted eligibility stamp must retain trusted members excluded by the display cap');
    assert.match(digestSrc, /'firstSeen', 'lastSeen', 'anchorEligible'/);
    assert.match(digestSrc, /parseFreshEligibleTrackFirstSeen\(/,
      'legacy or explicitly ineligible tracks must not anchor on firstSeen alone');
    assert.match(digestSrc, /MAX_REDIS_PIPELINE_COMMANDS = 1000/,
      'tracking writes must declare the hard Redis command limit');
    assert.match(digestSrc, /STORY_ALIAS_PUBLISH_SCRIPT/,
      'each alias cohort must use the fenced atomic publication script');
    assert.match(digestSrc, /STORY_ALIAS_PUBLICATION_LOCK_KEY/,
      'alias publication must use one shared cross-isolate lease');
    assert.match(digestSrc, /aliasLockToken/,
      'the publication script must receive the writer token as a fence');
    assert.match(digestSrc, /memberHashes\.size > MAX_REDIS_PIPELINE_COMMANDS/,
      'an oversized alias cohort must be deferred instead of split into a partial generation');
  });
});

describe('hot-bucket mega-story pre-union (#4924 external review)', () => {
  it('251 identical titles cluster together even when every token bucket is hot', () => {
    const texts = Array.from({ length: 251 }, () => 'Iran threatens to close Strait of Hormuz');
    texts.push('Kenya tax protests spread to Nairobi');
    const clusters = clusterTexts(texts);
    const sizes = clusters.map((c) => c.length).sort((a, b) => b - a);
    assert.equal(sizes[0], 251, 'identical titles must union regardless of bucket caps');
    assert.equal(sizes[1], 1);
  });
});

// ── #4924 external-review round: cross-cycle continuity + TTL ordering ─────

import { adoptExistingCanonical } from '../server/worldmonitor/news/v1/dedup.mjs';

const sha256HexNode = sha256Hex;
const normalizeBasic = normalizeTitle;

describe('cross-cycle canonical adoption (#4924 external review P1)', () => {
  it('REGRESSION: two-cycle A+B -> B-only keeps the story identity via alias adoption', async () => {
    const A = { title: 'Iran threatens to close Strait of Hormuz', source: 'Reuters', publishedAt: 1_000 };
    const B = { title: 'Iran warns it may close the Strait of Hormuz', source: 'BBC', publishedAt: 2_000 };

    // Cycle 1: A+B cluster; A (earlier publishedAt) anchors the canonical.
    const cycle1 = await assignStoryIdentity([A, B], normalizeBasic, sha256HexNode);
    const identity1 = cycle1.get(A);
    assert.equal(identity1.titleHash, cycle1.get(B).titleHash, 'A and B share one identity in cycle 1');
    assert.ok(identity1.memberTitleHashes.length >= 2, 'both member hashes exposed for alias persistence');

    // The digest persists memberHash -> canonical alias rows; simulate them.
    const aliasMap = new Map(identity1.memberTitleHashes.map((h) => [h, identity1.titleHash]));

    // Cycle 2: only B appears — batch-derived canonical would be B itself...
    const cycle2 = await assignStoryIdentity([{ ...B }], normalizeBasic, sha256HexNode);
    const identity2 = [...cycle2.values()][0];
    assert.notEqual(identity2.titleHash, identity1.titleHash, 'without adoption, B forks a fresh identity');

    // ...but adoption re-anchors to the live canonical from cycle 1.
    const adopted = adoptExistingCanonical(identity2.memberTitleHashes, identity2.titleHash, aliasMap);
    assert.equal(adopted, identity1.titleHash, 'B-only cycle must continue the cycle-1 story track');
  });

  it('adoption is deterministic: most-common live target wins, ties break lexicographically', () => {
    const aliasMap = new Map([['m1', 'hash-b'], ['m2', 'hash-a'], ['m3', 'hash-b']]);
    assert.equal(adoptExistingCanonical(['m1', 'm2', 'm3'], 'default', aliasMap), 'hash-b');
    const tied = new Map([['m1', 'hash-b'], ['m2', 'hash-a']]);
    assert.equal(adoptExistingCanonical(['m1', 'm2'], 'default', tied), 'hash-a', 'tie -> smallest hash');
    assert.equal(adoptExistingCanonical(['m1'], 'default', new Map()), 'default', 'no live alias -> batch canonical');
    assert.equal(adoptExistingCanonical(undefined, 'default', aliasMap), 'default');
  });
});

describe('adopt-existing-track canonical (#4925 item 1)', () => {
  it('REGRESSION: a backdated hostile wording cannot seize a live story identity', async () => {
    // The genuine story, seen first. Its canonical anchors a story:track row
    // whose firstSeen the digest HSETNXd at that moment.
    const genuine = { title: 'Iran threatens to close Strait of Hormuz', source: 'Reuters', publishedAt: 5_000 };
    const genuineIdentity = [...(await assignStoryIdentity([genuine], normalizeBasic, sha256HexNode)).values()][0];
    const genuineHash = genuineIdentity.titleHash;

    // The hostile feed backdates INSIDE the freshness window, so it wins the
    // publishedAt comparison that picks the batch-derived canonical, and it
    // publishes two wordings so its own alias rows out-number the genuine
    // story's single one.
    const hostileA = { title: 'Iran threatens to close the Strait of Hormuz soon', source: 'Farm A', publishedAt: 1_000 };
    const hostileB = { title: 'Iran threatens to close Strait of Hormuz shortly', source: 'Farm B', publishedAt: 2_000 };
    const batch = await assignStoryIdentity([genuine, hostileA, hostileB], normalizeBasic, sha256HexNode);
    const clustered = batch.get(genuine);
    assert.equal(clustered.titleHash, batch.get(hostileA).titleHash, 'all three wordings must land in one cluster');
    assert.equal(clustered.titleHash, batch.get(hostileB).titleHash, 'all three wordings must land in one cluster');
    const hostileHashA = await sha256HexNode(normalizeBasic(hostileA.title));
    const hostileHashB = await sha256HexNode(normalizeBasic(hostileB.title));
    assert.equal(clustered.titleHash, hostileHashA, 'backdating does win the batch-derived default');

    // The alias vote is most-common-wins, so two hostile wordings out-vote the
    // genuine story and absorb its track: phase re-fires, counts reset.
    const hostileCanonical = 'hostile-canonical-hash';
    const aliasMap = new Map([
      [genuineHash, genuineHash],
      [hostileHashA, hostileCanonical],
      [hostileHashB, hostileCanonical],
    ]);
    assert.equal(
      adoptExistingCanonical(clustered.memberTitleHashes, clustered.titleHash, aliasMap),
      hostileCanonical,
      'alias-only adoption hands the cluster to the hostile canonical',
    );

    // firstSeen is not publisher-controlled: the digest HSETNXs it when it
    // first observes the hash. The genuine story was seen first, so its track
    // is older and the cluster keeps its identity.
    const trackFirstSeen = new Map([
      [genuineHash, 1_000_000],
      [hostileHashA, 9_000_000],
      [hostileHashB, 9_000_001],
    ]);
    assert.equal(
      adoptExistingCanonical(clustered.memberTitleHashes, clustered.titleHash, aliasMap, trackFirstSeen),
      genuineHash,
      'the oldest live story:track row must win over both the backdated default and the alias vote',
    );
  });

  it('REGRESSION: a hostile pre-seed cannot outrank a later trusted anchor', async () => {
    const hostile = {
      title: 'Iran threatens to close Strait of Hormuz',
      source: 'Farm A',
      publishedAt: 1_000,
    };
    const trusted = {
      title: 'Iran warns it may close the Strait of Hormuz',
      source: 'Reuters',
      publishedAt: 2_000,
    };
    const batch = await assignStoryIdentity([hostile, trusted], normalizeBasic, sha256HexNode);
    const clustered = batch.get(hostile);
    const hostileHash = await sha256HexNode(normalizeBasic(hostile.title));
    const trustedHash = await sha256HexNode(normalizeBasic(trusted.title));

    assert.equal(clustered.titleHash, batch.get(trusted).titleHash, 'trusted and hostile wordings must cluster');
    assert.ok(clustered.memberTitleHashes.includes(hostileHash));
    assert.ok(clustered.memberTitleHashes.includes(trustedHash));

    // The reader drops the hostile self-alias/track because its persisted
    // anchorEligible stamp is not '1'. The later trusted member has a valid
    // eligible track, so it wins even though the hostile batch default was
    // backdated earlier.
    const eligibleAliases = new Map([[trustedHash, trustedHash]]);
    const eligibleTracks = new Map([[trustedHash, 2_000_000]]);
    assert.equal(
      adoptExistingCanonical(clustered.memberTitleHashes, hostileHash, eligibleAliases, eligibleTracks),
      trustedHash,
    );
  });

  it('REGRESSION: an ineligible hostile A+B alias cannot bypass a later Reuters anchor', async () => {
    const hostileA = { title: 'Iran threatens to close Strait of Hormuz', source: 'Farm A', publishedAt: 1_000 };
    const hostileB = { title: 'Iran warns it may close the Strait of Hormuz', source: 'Farm A', publishedAt: 1_100 };
    const trusted = { title: 'Iran warns it could close the Strait of Hormuz, Reuters reports', source: 'Reuters', publishedAt: 2_000 };

    // Cycle 1: the hostile feed pre-seeds an A+B canonical and persists B's
    // alias to that canonical. Its target track is explicitly ineligible.
    const cycle1 = await assignStoryIdentity([hostileA, hostileB], normalizeBasic, sha256HexNode);
    const hostileCanonical = cycle1.get(hostileA).titleHash;
    const hostileBHash = await sha256HexNode(normalizeBasic(hostileB.title));

    // Cycle 2: B + Reuters cluster. The hostile alias target is absent from
    // the eligible alias map because its target track failed the anchor gate;
    // Reuters remains the batch-derived/default canonical.
    const cycle2 = await assignStoryIdentity([hostileB, trusted], normalizeBasic, sha256HexNode);
    const clustered = cycle2.get(hostileB);
    const trustedHash = await sha256HexNode(normalizeBasic(trusted.title));
    assert.equal(clustered.titleHash, cycle2.get(trusted).titleHash, 'B and Reuters must cluster');
    assert.ok(clustered.memberTitleHashes.includes(hostileBHash));
    assert.ok(clustered.memberTitleHashes.includes(trustedHash));

    const aliasesAfterTargetValidation = new Map([[trustedHash, trustedHash]]);
    assert.equal(
      adoptExistingCanonical(
        clustered.memberTitleHashes,
        trustedHash,
        aliasesAfterTargetValidation,
        new Map(),
      ),
      trustedHash,
      'a hostile alias whose target track is not anchor-eligible must be ignored',
    );
    assert.notEqual(hostileCanonical, trustedHash, 'the hostile pre-seed must not remain the default');
  });

  it('precedence: oldest live track, then most-common alias, then the batch default', () => {
    const members = ['m1', 'm2', 'm3'];
    const aliasMap = new Map([['m1', 'alias-target'], ['m2', 'alias-target']]);

    // 1. A live track with no superseding alias outranks the alias vote even
    //    when the alias vote is unanimous, because only firstSeen is beyond
    //    a feed's reach.
    assert.equal(
      adoptExistingCanonical(members, 'default', aliasMap, new Map([['m3', 500]])),
      'm3',
    );
    // 2. No track row -> the #4924 alias vote is unchanged.
    assert.equal(adoptExistingCanonical(members, 'default', aliasMap, new Map()), 'alias-target');
    // 3. Neither -> the batch-derived canonical, as before.
    assert.equal(adoptExistingCanonical(members, 'default', new Map(), new Map()), 'default');
    // 4. Omitting the argument entirely keeps the pre-#4925 behaviour, so the
    //    17 existing three-argument call sites are unaffected.
    assert.equal(adoptExistingCanonical(members, 'default', aliasMap), 'alias-target');
  });

  it('REGRESSION: a superseded member track cannot defeat alias continuity across three cycles', () => {
    // Cycle 1: A-only creates A's track and self-alias.
    const tracks = new Map([['A', 100]]);
    let aliases = new Map([['A', 'A']]);
    assert.equal(adoptExistingCanonical(['A'], 'A', aliases, tracks), 'A');

    // Cycle 2: B-only creates its own live track and self-alias.
    tracks.set('B', 200);
    aliases = new Map([['A', 'A'], ['B', 'B']]);
    assert.equal(adoptExistingCanonical(['B'], 'B', aliases, tracks), 'B');

    // Cycle 3: A+B keeps the older A identity. The digest then persists the
    // final aliases, including B -> A, while B's old track is still live.
    assert.equal(adoptExistingCanonical(['A', 'B'], 'A', aliases, tracks), 'A');
    aliases = new Map([['A', 'A'], ['B', 'A']]);

    // Cycle 4: A is absent. B's own live row must not re-fork the story;
    // alias adoption must retain A even though the canonical is not a member.
    assert.equal(
      adoptExistingCanonical(['B'], 'B', aliases, tracks),
      'A',
      'a member track superseded by B -> A must defer to the aliased canonical',
    );
  });

  it('skips only tracks with a different alias and preserves deterministic alias ties', () => {
    const members = ['m1', 'm2'];
    const aliases = new Map([['m1', 'z-canonical'], ['m2', 'a-canonical']]);
    const tracks = new Map([['m1', 1], ['m2', 2]]);

    // Both member tracks are superseded, so the alias tie-break remains
    // lexicographic and independent of member/track insertion order.
    assert.equal(
      adoptExistingCanonical([...members].reverse(), 'default', aliases, tracks),
      'a-canonical',
    );

    // A self-alias is not a supersession: the canonical member's own track
    // remains eligible under rule 1.
    assert.equal(
      adoptExistingCanonical(['m1', 'm2'], 'default', new Map([['m1', 'm1'], ['m2', 'other']]), tracks),
      'm1',
    );
  });

  it('track adoption is deterministic and ignores unusable stamps', () => {
    const members = ['m1', 'm2', 'm3'];
    assert.equal(
      adoptExistingCanonical(members, 'default', new Map(), new Map([['m1', 900], ['m2', 100], ['m3', 400]])),
      'm2',
      'oldest firstSeen wins',
    );
    assert.equal(
      adoptExistingCanonical(members, 'default', new Map(), new Map([['m3', 100], ['m1', 100]])),
      'm1',
      'equal firstSeen ties break to the lexicographically smallest hash',
    );
    assert.equal(
      adoptExistingCanonical(members, 'default', new Map(), { m2: 250 }),
      'm2',
      'a plain object is accepted, matching the alias parameter',
    );
    for (const unusable of [Number.NaN, Infinity, null, undefined, '100']) {
      assert.equal(
        adoptExistingCanonical(members, 'default', new Map(), new Map([['m1', unusable]])),
        'default',
        `an unusable firstSeen (${String(unusable)}) must not anchor the story`,
      );
    }
  });

  it('a canonical absent from the batch still needs the alias vote', () => {
    // Rule 1 reads story:track rows keyed by MEMBER hashes. A canonical that
    // dropped out of the batch is not a member, so it has no row to find here
    // — which is exactly the #4924 case the alias vote exists for. The two
    // rules cover different gaps; neither replaces the other.
    const members = ['m1', 'm2'];
    const aliasMap = new Map([['m1', 'absent-canonical'], ['m2', 'absent-canonical']]);
    assert.equal(
      adoptExistingCanonical(members, 'default', aliasMap, new Map([['nobody', 1]])),
      'absent-canonical',
    );
  });
});

describe('story key TTL ordering (#4924 external review P2)', () => {
  it('EXPIRE for sources/peak keys is queued with the per-member creating writes, never before them', () => {
    const src = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), '../server/worldmonitor/news/v1/list-feed-digest.ts'),
      'utf-8',
    );
    const onceBlock = src.slice(src.indexOf("['HINCRBY', trackKey"), src.indexOf("['ZADD', peakKey, 'GT'"));
    assert.ok(!onceBlock.includes("['EXPIRE', sourcesKey"),
      'sources EXPIRE must not sit in the once-per-hash pre-block — EXPIRE on a missing key is a no-op and the later SADD creates a persistent key');
    assert.ok(!onceBlock.includes("['EXPIRE', peakKey"),
      'peak EXPIRE must not sit in the once-per-hash pre-block');
    const memberBlockStart = src.indexOf("['ZADD', peakKey, 'GT'");
    const memberBlock = src.slice(memberBlockStart, src.indexOf('const evidenceTimeoutMs', memberBlockStart));
    assert.ok(memberBlock.includes("['EXPIRE', sourcesKey") && memberBlock.includes("['EXPIRE', peakKey"),
      'both EXPIREs must follow the creating SADD/ZADD in the per-member block');
    assert.match(src, /String\(STORY_TTL\)/, 'alias rows persisted with story TTL');
    assert.match(src, /aliasResults\.length !== aliasScriptChunk\.length/,
      'a short alias-script batch response must stop remaining groups');
    assert.match(src, /aliasResults\.some\(\(result\) => result\?\.result !== 1\)/,
      'an unconfirmed or stale fenced alias publication must stop remaining groups');
    assert.match(
      src,
      /adoptExistingCanonical\(\s*identity\.memberTitleHashes,\s*batchDefaultHash,\s*aliasTargetByHash,\s*trackFirstSeenByHash,\s*\)/,
      'digest must adopt live canonicals from alias targets AND story:track first-seen stamps (#4925 item 1) before assigning hashes',
    );
    // #4925 item 1: a member hash's alias row and its track row must be read
    // in the SAME atomic transaction, or a cluster can decide from two Redis
    // states observed at different moments.
    assert.match(
      src,
      /runRedisTransaction\(\[\s*\['MGET', \.\.\.chunk\.map\(\(h\) => STORY_ALIAS_KEY\(h\)\)\],\s*\.\.\.chunk\.map\(\(h\) => \['HMGET', STORY_TRACK_KEY\(h\), 'firstSeen', 'lastSeen', 'anchorEligible'\]\),\s*\], false, timeoutMs\)/,
      'alias and story:track reads for a hash must share one atomic transaction',
    );
    // ...and that call must stay bounded: two commands per hash means the hash
    // budget is half the command budget STORY_BATCH_SIZE is sized against.
    const adoptionBatch = src.match(/const ADOPTION_BATCH_SIZE = (\d+);/);
    assert.ok(adoptionBatch, 'canonical adoption must declare a chunk size');
    assert.ok(
      Number(adoptionBatch[1]) * 2 <= 1000,
      `ADOPTION_BATCH_SIZE ${adoptionBatch[1]} issues ${Number(adoptionBatch[1]) * 2} commands per call, over the 1000-command budget STORY_BATCH_SIZE is sized against`,
    );
    assert.match(
      src,
      /offset \+= ADOPTION_BATCH_SIZE/,
      'the adoption read must stride by ADOPTION_BATCH_SIZE, not read every hash in one call',
    );
    assert.match(
      src,
      /lastSeen < freshnessCutoff/,
      'a track outside the digest freshness floor must not be adopted — it is ageing out and the story would re-fork',
    );
  });
});


it('keeps every labeled decision stable across deployment salts', () => {
  for (const salt of ['deploy-3', 'deploy-30', 'secret-92', 'secret-120', ...Array.from({ length: 16 }, (_, i) => `regression-deploy-${i}`)]) {
    setFeatureHashSalt(salt);
    for (const [a, b] of POSITIVE_PAIRS) assert.ok(isSameStory(a, b), `positive split under ${salt}: ${a}`);
    for (const [a, b] of NEGATIVE_PAIRS) assert.ok(!isSameStory(a, b), `negative merged under ${salt}: ${a}`);
  }
});

it('does not alias salts whose old FNV seeds shared nine low bits', () => {
  setFeatureHashSalt('secret-92');
  const first = storyVector('Apple unveils new AI features at WWDC keynote');
  setFeatureHashSalt('secret-120');
  const second = storyVector('Apple unveils new AI features at WWDC keynote');
  assert.notDeepEqual(Array.from(first.u), Array.from(second.u));
});

it('loads the environment salt after import and freezes it on first use', async () => {
  const previous = process.env.STORY_FEATURE_HASH_SALT;
  delete process.env.STORY_FEATURE_HASH_SALT;
  try {
    const fresh = await import(`../scripts/shared/story-identity.js?lazy-env=${Date.now()}`);
    process.env.STORY_FEATURE_HASH_SALT = 'loaded-by-loadEnvFile';
    fresh.storyVector('A headline after environment loading');
    assert.equal(fresh.activeFeatureHashSalt(), fresh.deriveFeatureHashSalt('loaded-by-loadEnvFile'));
    process.env.STORY_FEATURE_HASH_SALT = 'later-edit';
    assert.equal(fresh.activeFeatureHashSalt(), fresh.deriveFeatureHashSalt('loaded-by-loadEnvFile'));
  } finally {
    if (previous === undefined) delete process.env.STORY_FEATURE_HASH_SALT;
    else process.env.STORY_FEATURE_HASH_SALT = previous;
  }
});

it('clusters connector-only headline edits through bounded fallback keys', () => {
  const titles = ['WHO says US must do more', 'WHO says US must do more now'];
  assert.ok(storySimilarity(...titles) >= STORY_SIMILARITY_THRESHOLD);
  assert.ok(candidateTokens(titles[0]).size > 0);
  assert.deepEqual(clusterTexts(titles), [[0, 1]]);
});


it('clusters fallback and keyful headline edits in either input order', () => {
  const titles = ['WHO says US must do more', 'WHO says US must do more on mpox'];
  assert.ok(storySimilarity(...titles) >= STORY_SIMILARITY_THRESHOLD);
  assert.deepEqual(clusterTexts(titles), [[0, 1]]);
  assert.deepEqual(clusterTexts([...titles].reverse()), [[0, 1]]);
});

it('caps secondary candidate buckets for hot connector-only headlines', () => {
  const titles = ['WHO says US must do more', ...Array.from({ length: 251 }, (_, i) => `WHO says US must do more on topic${i}`)];
  assert.equal(clusterTexts(titles).length, titles.length);
});

it('clusters inflected content words when all shared words are connectors', () => {
  const titles = [
    'WHO says there are more reports about a new vaccination now',
    'WHO says there are more reports about a new vaccinations now',
  ];
  assert.ok(storySimilarity(...titles) >= STORY_SIMILARITY_THRESHOLD);
  assert.deepEqual(clusterTexts(titles), [[0, 1]]);
  assert.deepEqual(clusterTexts([...titles].reverse()), [[0, 1]]);
});
