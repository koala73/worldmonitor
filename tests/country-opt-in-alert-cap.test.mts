import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { createRequire } from 'node:module';

import { computeImportanceScore } from '../server/worldmonitor/news/v1/list-feed-digest.ts';
import {
  UNCORROBORATED_OPT_IN_SCORE_CAP,
  capUncorroboratedLocalOptInScore,
  createLocalOptInSourceSet,
  effectiveImportanceTier,
  isUncorroboratedLocalOptIn,
} from '../shared/country-opt-in-alert-cap.js';
import { publisherFamilyFor } from '../shared/publisher-families.js';
import { recordedMatcher, replayIncident, type Incident } from './helpers/alert-replay-harness.mts';

const require = createRequire(import.meta.url);
const { NEWS_GLOBAL_IMPORTANCE_SCORE, NEWS_LOCAL_IMPORTANCE_SCORE } = require('../scripts/lib/notification-delivery-tiers.cjs');

const sourceTiers: Record<string, number> = JSON.parse(
  readFileSync(new URL('../scripts/shared/source-tiers.json', import.meta.url), 'utf8'),
);
const countryOptIns: string[] = JSON.parse(
  readFileSync(new URL('../shared/country-news-opt-ins.json', import.meta.url), 'utf8'),
);

describe('country-coverage opt-in alert cap', () => {
  const localOptIns = createLocalOptInSourceSet(sourceTiers, countryOptIns, publisherFamilyFor);

  it('includes truly local opt-in papers and excludes global-family opt-ins', () => {
    for (const localPaper of ['Jordan News', 'Arab Times Kuwait', 'Myanmar Now', 'Sun Online', 'Express Tribune', 'Business Recorder']) {
      assert.equal(localOptIns.has(localPaper), true, `expected ${localPaper} in localOptIns`);
    }
    for (const globalDesk of ['AP — Bahrain', 'BBC — Angola', 'Reuters — Panama', 'Al Jazeera — Micronesia', 'BBC Korean', 'Radio Ozodi']) {
      assert.equal(localOptIns.has(globalDesk), false, `expected ${globalDesk} excluded from localOptIns`);
    }
    for (const globalCore of ['Reuters', 'AP News', 'BBC World', 'Al Jazeera', 'Gulf News', 'The National', 'NBC News']) {
      assert.equal(localOptIns.has(globalCore), false, `expected ${globalCore} excluded from localOptIns`);
    }
  });

  it('caps uncorroborated local opt-in critical headlines below global 82 while keeping local 78', () => {
    const now = Date.now();
    for (const source of ['Jordan News', 'Arab Times Kuwait', 'Myanmar Now', 'Sun Online', 'Express Tribune']) {
      const score = computeImportanceScore('critical', source, 1, now);
      assert.equal(score, 78, `${source} uncorroborated critical should score 78`);
      assert.ok(score >= NEWS_LOCAL_IMPORTANCE_SCORE, `${source} should still reach local country-scoped rules`);
      assert.ok(score < NEWS_GLOBAL_IMPORTANCE_SCORE, `${source} must stay below global realtime bar`);
    }
  });

  it('prevents diplomacy flashpoint boost from pushing an uncorroborated local opt-in over global 82', () => {
    const now = Date.now();
    const score = computeImportanceScore('critical', 'Jordan News', 1, now, {
      title: 'Iran ceasefire talks collapse after overnight strike',
      classSource: 'llm',
    });
    assert.equal(score, UNCORROBORATED_OPT_IN_SCORE_CAP);
    assert.ok(score < NEWS_GLOBAL_IMPORTANCE_SCORE);
  });

  it('lifts the cap once a second independent publisher corroborates the story', () => {
    const now = Date.now();
    const score = computeImportanceScore('critical', 'Jordan News', 2, now);
    assert.equal(score, 86);
    assert.ok(score >= NEWS_GLOBAL_IMPORTANCE_SCORE);
  });

  it('does not cap global-family opt-ins or default-enabled Tier 2 outlets', () => {
    const now = Date.now();
    assert.equal(computeImportanceScore('critical', 'AP — Bahrain', 1, now), 88);
    assert.equal(computeImportanceScore('critical', 'BBC Korean', 1, now), 83);
    assert.equal(computeImportanceScore('critical', 'BBC World', 1, now), 83);
    assert.equal(computeImportanceScore('critical', 'Gulf News', 1, now), 83);
    assert.equal(computeImportanceScore('critical', 'Al Jazeera', 1, now), 83);
  });

  it('handles non-finite or zero corroboration counts fail-closed', () => {
    assert.equal(isUncorroboratedLocalOptIn('Jordan News', 0, localOptIns), true);
    assert.equal(isUncorroboratedLocalOptIn('Jordan News', Number.NaN, localOptIns), true);
    assert.equal(isUncorroboratedLocalOptIn('Jordan News', undefined, localOptIns), true);
    assert.equal(isUncorroboratedLocalOptIn('Jordan News', 2, localOptIns), false);
    assert.equal(effectiveImportanceTier(2, 'Jordan News', 1, localOptIns), 3);
    assert.equal(effectiveImportanceTier(4, 'Jordan News', 1, localOptIns), 4);
    assert.equal(capUncorroboratedLocalOptInScore(83, 'Jordan News', 1, localOptIns), 81);
    assert.equal(capUncorroboratedLocalOptInScore(86, 'Jordan News', 2, localOptIns), 86);
  });

  it('replay: uncorroborated local opt-in routes to local tier, then reaches realtime once cross-wording corroborates it', async () => {
    const incident: Incident = {
      id: 'local-opt-in-corroboration-lift',
      expected: 'alert',
      wordings: [
        {
          source: 'Myanmar Now',
          title: 'Myanmar junta airstrike kills at least 18, including schoolchildren, in Magway Region',
          label: 'critical',
          variant: 'full',
          publishedAt: '2026-11-27T10:40:00.000Z',
          firstSeen: '2026-11-27T10:50:00.000Z',
          seenAt: '2026-11-27T10:54:00.000Z',
          corroboration: 1,
          observedScore: 78,
          scoreNow: 78,
          reaches: 'local',
        },
        {
          source: 'Malay Mail',
          title: 'Myanmar military airstrike hits Magway school, killing 18 civilians',
          label: 'critical',
          variant: 'full',
          publishedAt: '2026-11-27T11:00:00.000Z',
          firstSeen: '2026-11-27T11:05:00.000Z',
          seenAt: '2026-11-27T11:08:00.000Z',
          corroboration: 1,
          observedScore: 86,
          scoreNow: 86,
          reaches: 'realtime',
          corroboratedBy: ['label:malay mail', 'label:myanmar now'],
        },
      ],
      matches: [
        {
          candidate: 'Myanmar military airstrike hits Magway school, killing 18 civilians',
          earlier: 'Myanmar junta airstrike kills at least 18, including schoolchildren, in Magway Region',
          similarity: 0.84,
          same: true,
        },
      ],
      rewrites: [
        {
          candidate: 'Myanmar military airstrike hits Magway school, killing 18 civilians',
          earlier: ['Myanmar junta airstrike kills at least 18, including schoolchildren, in Magway Region'],
          votes: [1, 1],
        },
      ],
    };
    const matcher = recordedMatcher(incident);
    const rows = await replayIncident(incident, matcher);
    assert.deepEqual(matcher.missing, []);

    assert.equal(rows[0]!.score, 78);
    assert.equal(rows[0]!.reaches, 'local');
    assert.equal(rows[0]!.repeatCheckError, null);
    assert.equal(rows[1]!.score, 86);
    assert.equal(rows[1]!.reaches, 'realtime');
    assert.equal(rows[1]!.repeatOf, null, 'global subscriber never got the local-only alert');
    assert.deepEqual([...rows[1]!.corroboratedBy].sort(), ['label:malay mail', 'label:myanmar now']);
  });
});
