import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  clusterItems,
  computeEntityCorroboration,
  isBriefLeadEligible,
  publisherFamilyCount,
  scoreImportance,
  selectTopStories,
} from '../scripts/_clustering.mjs';
import { pickBriefCluster } from '../scripts/_insights-brief.mjs';

describe('_clustering.mjs', () => {
  describe('clusterItems', () => {
    it('groups similar titles into one cluster', () => {
      const items = [
        { title: 'Iran launches missile strikes on targets in Syria overnight', source: 'Reuters', link: 'http://a' },
        { title: 'Iran launches missile strikes on targets in Syria overnight says officials', source: 'AP', link: 'http://b' },
      ];
      const clusters = clusterItems(items);
      assert.equal(clusters.length, 1);
      assert.equal(clusters[0].sourceCount, 2);
    });

    it('keeps different titles as separate clusters', () => {
      const items = [
        { title: 'Iran launches missile strikes on targets in Syria', source: 'Reuters', link: 'http://a' },
        { title: 'Stock market rallies on tech earnings report', source: 'CNBC', link: 'http://b' },
      ];
      const clusters = clusterItems(items);
      assert.equal(clusters.length, 2);
    });

    it('returns empty array for empty input', () => {
      assert.deepEqual(clusterItems([]), []);
    });

    it('#11274: one top-story cluster for reworded reports of the Solomon Islands treaty', () => {
      const items = [
        { title: 'Solomon Islands names Australia as its primary security partner in a new treaty that excludes China - AP News', source: 'AP — Tuvalu', link: 'http://ap' },
        { title: 'Australia, Solomon Islands sign security pact in blow to China - Reuters', source: 'Reuters — Papua New Guinea', link: 'http://reuters' },
        { title: 'Australia’s security pact with Solomon Islands a blow to China’s influence in the Pacific - The Guardian', source: 'Guardian — Nauru', link: 'http://guardian' },
        { title: 'Solomon Islands ends controversial security pact with China for Australian treaty', source: 'BBC Asia', link: 'http://bbc' },
        { title: 'Solomon Islands opposition leader calls for snap election', source: 'Solomon Times', link: 'http://st' },
      ];
      const clusters = clusterItems(items);
      assert.equal(clusters.length, 2);
      const treaty = clusters.find((c) => c.sourceCount === 4);
      assert.ok(treaty, 'the four treaty reports form one cluster');
      assert.ok(!treaty.memberTitles.some((t) => t.includes('snap election')), 'the unrelated story stays out');
    });

    it('preserves primaryTitle from highest-tier source', () => {
      const items = [
        { title: 'Iran strikes Syria overnight', source: 'Blog', link: 'http://b', tier: 5 },
        { title: 'Iran strikes Syria overnight confirms officials', source: 'Reuters', link: 'http://a', tier: 1 },
      ];
      const clusters = clusterItems(items);
      assert.equal(clusters.length, 1);
      assert.equal(clusters[0].primarySource, 'Reuters');
    });
  });

  describe('scoreImportance', () => {
    it('scores military/violence headlines higher than business', () => {
      const military = { primaryTitle: 'Troops deployed after missile attack in Ukraine', sourceCount: 2 };
      const business = { primaryTitle: 'Tech startup raises funding in quarterly earnings', sourceCount: 2 };
      assert.ok(scoreImportance(military) > scoreImportance(business));
    });

    it('gives combo bonus for flashpoint + violence', () => {
      const flashpointViolence = { primaryTitle: 'Iran crackdown killed dozens in Tehran protests', sourceCount: 1 };
      const violenceOnly = { primaryTitle: 'Crackdown killed dozens in protests', sourceCount: 1 };
      assert.ok(scoreImportance(flashpointViolence) > scoreImportance(violenceOnly));
    });

    it('demotes business context', () => {
      const pure = { primaryTitle: 'Strike hits military targets', sourceCount: 1 };
      const business = { primaryTitle: 'Strike hits military targets says CEO in earnings call', sourceCount: 1 };
      assert.ok(scoreImportance(pure) > scoreImportance(business));
    });

    it('does not make alerts brief-lead eligible without corroboration', () => {
      const noAlert = { primaryTitle: 'Earthquake hits region', sourceCount: 1, isAlert: false };
      const alert = { primaryTitle: 'Earthquake hits region', sourceCount: 1, isAlert: true };
      assert.equal(scoreImportance(alert), scoreImportance(noAlert));
      assert.equal(isBriefLeadEligible(alert), false);
    });

    it('does not treat generic business deals as diplomacy', () => {
      const top = selectTopStories([
        {
          primaryTitle: 'Apple closes deal for new supplier contract',
          primarySource: 'Reuters',
          primaryLink: 'http://apple',
          sources: ['Reuters'],
          sourceCount: 1,
          sourceTier: 1,
          isAlert: false,
        },
      ]);
      assert.equal(top.length, 0);
    });
  });

  describe('selectTopStories', () => {
    it('returns at most maxCount stories', () => {
      const clusters = Array.from({ length: 20 }, (_, i) => ({
        primaryTitle: `War conflict attack story number ${i}`,
        primarySource: `Source${i % 5}`,
        primaryLink: `http://${i}`,
        sourceCount: 3,
        isAlert: false,
      }));
      const top = selectTopStories(clusters, 5);
      assert.ok(top.length <= 5);
    });

    it('filters out low-scoring single-source non-alert stories', () => {
      const clusters = [
        { primaryTitle: 'Nice weather today', primarySource: 'Blog', primaryLink: 'http://a', sourceCount: 1, isAlert: false },
      ];
      const top = selectTopStories(clusters, 8);
      assert.equal(top.length, 0);
    });

    it('includes high-scoring single-source stories', () => {
      const clusters = [
        { primaryTitle: 'Iran missile attack kills dozens in massive airstrike', primarySource: 'Reuters', primaryLink: 'http://a', sourceCount: 1, isAlert: false },
      ];
      const top = selectTopStories(clusters, 8);
      assert.equal(top.length, 1);
    });

    it('limits per-source diversity', () => {
      const clusters = Array.from({ length: 10 }, (_, i) => ({
        primaryTitle: `War attack missile strike story ${i}`,
        primarySource: 'SameSource',
        primaryLink: `http://${i}`,
        sourceCount: 2,
        isAlert: false,
      }));
      const top = selectTopStories(clusters, 8);
      assert.ok(top.length <= 3);
    });

    it('elevates split US-Iran deal coverage into top 5 and brief lead via entity corroboration', () => {
      const now = Date.now();
      const fresh = new Date(now - 30 * 60_000).toISOString();
      const stale = new Date(now - 30 * 3600_000).toISOString();
      const items = [
        {
          title: 'US and Iran close deal to ease Hormuz tensions',
          source: 'Reuters',
          link: 'http://deal-1',
          pubDate: fresh,
          importanceScore: 62,
          threat: { level: 'medium', source: 'llm', category: 'geopolitical' },
        },
        {
          title: 'Iran deal could calm oil markets after Hormuz alarm',
          source: 'AP News',
          link: 'http://deal-2',
          pubDate: fresh,
          importanceScore: 60,
          threat: { level: 'medium', source: 'llm', category: 'geopolitical' },
        },
        {
          title: 'Axios: US-Iran deal averts immediate Hormuz disruption',
          source: 'Axios',
          link: 'http://deal-3',
          pubDate: fresh,
          importanceScore: 59,
          threat: { level: 'medium', source: 'llm', category: 'geopolitical' },
        },
        {
          title: 'BBC World reports Iran deal talks lower Gulf risk',
          source: 'BBC World',
          link: 'http://deal-4',
          pubDate: fresh,
          importanceScore: 58,
          threat: { level: 'medium', source: 'llm', category: 'geopolitical' },
        },
        {
          title: 'Reuters World: Iran deal framework discussed with US officials',
          source: 'Reuters World',
          link: 'http://deal-5',
          pubDate: fresh,
          importanceScore: 57,
          threat: { level: 'medium', source: 'llm', category: 'geopolitical' },
        },
        {
          title: 'Missile attack kills dozens as troops strike border city',
          source: 'Unknown Wire',
          link: 'http://stale-1',
          pubDate: stale,
          importanceScore: 75,
          isAlert: true,
          threat: { level: 'critical', source: 'keyword', category: 'conflict' },
        },
        {
          title: 'Iran missile attack kills dozens in airstrike',
          source: 'Unknown Wire 2',
          link: 'http://stale-2',
          pubDate: stale,
          importanceScore: 74,
          isAlert: true,
          threat: { level: 'critical', source: 'keyword', category: 'conflict' },
        },
      ];

      const clusters = clusterItems(items);
      const top = selectTopStories(clusters, 5);
      const deal = top.find(story => /iran/i.test(story.primaryTitle) && /deal/i.test(story.primaryTitle));
      assert.ok(deal, 'expected at least one US-Iran deal cluster in the top 5');
      assert.equal(deal.entityCorroboration, true);

      const lead = pickBriefCluster(top);
      assert.ok(lead, 'expected a corroborated brief lead');
      assert.match(lead.primaryTitle, /iran/i);
      assert.match(lead.primaryTitle, /deal/i);
    });

    it('matches normalized word starts, including a later match after an embedded one', () => {
      const now = Date.now();
      const clusters = [
        { primaryTitle: 'Iranian officials discuss a deal', sources: ['Reuters'], lastUpdated: now },
        { primaryTitle: 'An ideal outcome: Iran\t—\n deal agreed', sources: ['AP'], lastUpdated: now },
        { primaryTitle: 'Iran names ideal venue', sources: ['BBC News'], lastUpdated: now },
      ];
      computeEntityCorroboration(clusters, now);
      assert.deepEqual(clusters.map(c => c.corroborationSourceCount), [2, 2, 0]);
    });

    it('does not entity-corroborate Reuters-only reposts', () => {
      const now = Date.now();
      const clusters = clusterItems([
        { title: 'US and Iran close deal to ease Hormuz tensions', source: 'Reuters', link: 'http://a', pubDate: new Date(now).toISOString() },
        { title: 'Iran deal may ease Hormuz pressure', source: 'Reuters', link: 'http://b', pubDate: new Date(now).toISOString() },
        { title: 'US-Iran deal calms oil market fears', source: 'Reuters', link: 'http://c', pubDate: new Date(now).toISOString() },
      ]);
      computeEntityCorroboration(clusters, now);
      assert.equal(clusters.some(c => c.entityCorroboration), false);
      assert.equal(pickBriefCluster(selectTopStories(clusters, 8)), null);
    });

    it('does not entity-corroborate stale diplomacy pairs older than 24h', () => {
      const now = Date.now();
      const old = new Date(now - 25 * 3600_000).toISOString();
      const clusters = clusterItems([
        { title: 'US and Iran close deal to ease Hormuz tensions', source: 'Reuters', link: 'http://a', pubDate: old },
        { title: 'Iran deal may ease Hormuz pressure', source: 'AP News', link: 'http://b', pubDate: old },
      ]);
      computeEntityCorroboration(clusters, now);
      assert.equal(clusters.some(c => c.entityCorroboration), false);
    });
  });

  // #5947: production ran 35 consecutive INSIGHTS_SYNTHESIS_MISSING_CLUSTER
  // rejections while 11 corroborated clusters sat in the corpus. The brief's
  // lead requires a corroborated cluster, but selection admits single-source
  // alerts (isAlert / score > 100) and ranks by score * recencyWeight — and
  // corroborated clusters are inherently OLDER (a second source takes time to
  // arrive), so recency systematically pushes them out. On an alert-heavy news
  // cycle every top-8 slot went to a single-source alert and the brief could
  // never publish. Selection must guarantee the brief's own precondition
  // whenever the corpus can satisfy it.
  describe('brief-lead reservation (#5947)', () => {
    const now = Date.now();
    const ageISO = (hours) => new Date(now - hours * 3600_000).toISOString();
    // Fresh, high-intensity single-source alerts — the Iran/Ukraine cycle that
    // swept production's top-8 (effective scores ~145-170 here).
    const alertClusters = Array.from({ length: 12 }, (_, i) => ({
      primaryTitle: `Iran war latest: missile attack kills troops in massive airstrike on base ${i}`,
      primarySource: `Alert Wire ${i}`,
      primaryLink: `http://alert-${i}`,
      sources: [`Alert Wire ${i}`],
      sourceCount: 1,
      isAlert: true,
      pubDate: ageISO(0.1),
      lastUpdated: ageISO(0.1),
    }));
    // Corroborated but lower-intensity and older, so score * recencyWeight
    // ranks it below every alert (effective score ~81) — production's
    // 4-source avalanche story sat at rank 9+ for the same reason.
    const corroborated = {
      primaryTitle: 'Mountaineer killed in Pakistan avalanche, his company confirms',
      primarySource: 'BBC World',
      primaryLink: 'http://corroborated',
      sources: ['BBC World', 'CNN', 'Sky News', 'CBS News'],
      sourceCount: 4,
      isAlert: false,
      pubDate: ageISO(6),
      lastUpdated: ageISO(6),
    };

    it('keeps a corroborated cluster in top stories when alerts sweep the ranking', () => {
      const stats = {};
      const top = selectTopStories([...alertClusters, corroborated], 8, stats);
      assert.equal(top.length, 8);
      // Assert the premise too: if scoring drifts so the corroborated cluster
      // ranks top-8 on merit, this test would still pass while silently no
      // longer exercising the reservation.
      assert.equal(stats.briefEligiblePromoted, true, 'fixture must still force the reservation path');
      assert.ok(
        top.some(isBriefLeadEligible),
        'top stories must retain a brief-eligible cluster when one exists in the corpus',
      );
    });

    it('yields a usable brief lead instead of MISSING_CLUSTER', () => {
      const stats = {};
      const top = selectTopStories([...alertClusters, corroborated], 8, stats);
      assert.equal(stats.briefEligiblePromoted, true, 'fixture must still force the reservation path');
      const lead = pickBriefCluster(top);
      assert.notEqual(lead, null, 'pickBriefCluster must not return null when the corpus has a corroborated cluster');
      assert.equal(lead.primarySource, 'BBC World');
    });

    it('reserves the highest-ranked eligible candidate, not just any', () => {
      const weaker = {
        ...corroborated,
        primaryTitle: 'Local council approves a new footpath in a quiet village',
        primarySource: 'Village Gazette',
        primaryLink: 'http://weaker',
        sources: ['Village Gazette', 'County Wire'],
        pubDate: ageISO(14),
        lastUpdated: ageISO(14),
      };
      const stats = {};
      const top = selectTopStories([...alertClusters, weaker, corroborated], 8, stats);
      assert.equal(stats.briefEligibleConsidered, 2);
      assert.equal(stats.briefEligiblePromoted, true);
      const eligible = top.filter(isBriefLeadEligible);
      assert.equal(eligible.length, 1, 'exactly one slot is reserved');
      assert.equal(
        eligible[0].primarySource,
        'BBC World',
        'the better-ranked eligible cluster must win the reserved slot',
      );
    });

    it('reports the reservation in selection stats', () => {
      const stats = {};
      selectTopStories([...alertClusters, corroborated], 8, stats);
      assert.equal(stats.briefEligibleConsidered, 1);
      assert.equal(stats.briefEligiblePromoted, true);
    });

    it('does not promote when the top stories already carry a corroborated cluster', () => {
      const stats = {};
      const top = selectTopStories([corroborated, ...alertClusters.slice(0, 3)], 8, stats);
      assert.ok(top.some(isBriefLeadEligible));
      assert.equal(stats.briefEligiblePromoted, false);
    });

    it('leaves a genuinely uncorroborated corpus degraded', () => {
      const stats = {};
      const top = selectTopStories(alertClusters, 8, stats);
      assert.equal(top.length, 8);
      assert.equal(stats.briefEligibleConsidered, 0);
      assert.equal(stats.briefEligiblePromoted, false);
      assert.equal(pickBriefCluster(top), null);
    });

    it('respects the per-source cap while promoting', () => {
      // 5 same-source candidates against 8 slots: the cap must bind and drop
      // 2, otherwise this asserts nothing (the slots would run out first).
      const capped = Array.from({ length: 5 }, (_, i) => ({
        primaryTitle: `Iran war latest: missile attack kills troops in airstrike variant ${i}`,
        primarySource: 'Capped Wire',
        primaryLink: `http://capped-${i}`,
        sources: ['Capped Wire', 'Second Wire'],
        sourceCount: 2,
        isAlert: true,
        pubDate: ageISO(0.1),
        lastUpdated: ageISO(0.1),
      }));
      const stats = {};
      const top = selectTopStories([...alertClusters.slice(0, 3), ...capped], 8, stats);
      const fromCapped = top.filter(s => s.primarySource === 'Capped Wire').length;
      assert.equal(fromCapped, 3, 'per-source cap must admit exactly MAX_PER_SOURCE');
      assert.ok(stats.sourceCapDropped >= 2, `cap must actually bind, got ${stats.sourceCapDropped}`);
      assert.ok(top.some(isBriefLeadEligible));
    });

    it('does not claim a promotion when no slot exists', () => {
      const stats = {};
      const top = selectTopStories([...alertClusters, corroborated], 0, stats);
      assert.deepEqual(top, []);
      assert.equal(stats.briefEligiblePromoted, false, 'no slot means no promotion to report');
    });

    it('gives the single available slot to the corroborated cluster', () => {
      const stats = {};
      const top = selectTopStories([...alertClusters, corroborated], 1, stats);
      assert.equal(top.length, 1);
      assert.equal(stats.briefEligiblePromoted, true);
      assert.equal(top[0].primarySource, 'BBC World');
    });

    it('reserves a slot for an entity-corroborated single-source cluster', () => {
      // isBriefLeadEligible has two arms; the >=2-sources arm is covered above.
      // Corroboration must be EARNED through computeEntityCorroboration (which
      // selectTopStories recomputes, resetting any hand-set flag), so these two
      // single-source clusters share the iran+deal bigram inside the 24h window.
      const entityPair = [
        {
          primaryTitle: 'Iran deal talks resume in Geneva',
          primarySource: 'Wire Desk',
          primaryLink: 'http://entity-a',
          sources: ['Wire Desk'],
          sourceCount: 1,
          isAlert: false,
          pubDate: ageISO(6),
          lastUpdated: ageISO(6),
          memberTitles: ['Iran deal talks resume in Geneva'],
        },
        {
          primaryTitle: 'Officials say Iran deal framework is close',
          primarySource: 'Second Desk',
          primaryLink: 'http://entity-b',
          sources: ['Second Desk'],
          sourceCount: 1,
          isAlert: false,
          pubDate: ageISO(6),
          lastUpdated: ageISO(6),
          memberTitles: ['Officials say Iran deal framework is close'],
        },
      ];
      const stats = {};
      const top = selectTopStories([...alertClusters, ...entityPair], 8, stats);
      assert.equal(stats.briefEligiblePromoted, true);
      const lead = pickBriefCluster(top);
      assert.notEqual(lead, null, 'entity corroboration alone must satisfy the reservation');
      assert.equal(lead.entityCorroboration, true);
      assert.equal(lead.sources.length, 1, 'this arm covers single-source entity corroboration');
    });
  });

  // #6428: every corroboration gate counted FEED LABELS. One publisher's own
  // editions — nine BBC feeds, eight Reuters feeds — read as that many
  // independent sources, so a single story reprinted across one newsroom's
  // own labels cleared a gate whose stated intent is independent sourcing.
  describe('publisher-family corroboration', () => {
    const ONE_WIRE_MANY_LABELS = [
      'Reuters World',
      'Reuters US',
      'Reuters Business',
      'Reuters Asia',
      'Reuters Energy',
      'Reuters Commodities',
    ];

    const wireCluster = (overrides = {}) => ({
      primaryTitle: 'Missile attack kills troops in border strike, officials say',
      primarySource: 'Reuters World',
      primaryLink: 'http://wire',
      sources: ONE_WIRE_MANY_LABELS,
      sourceCount: ONE_WIRE_MANY_LABELS.length,
      sourceTier: 1,
      isAlert: false,
      ...overrides,
    });

    it('counts many labels of one wire as a single publisher', () => {
      assert.equal(publisherFamilyCount(wireCluster()), 1);
    });

    it('resolves uniquePublisherCount onto the cluster itself', () => {
      // seed-insights reads this field for uniqueSourceCount and
      // multiSourceCount rather than recomputing, so it is load-bearing:
      // if clusterItems stopped setting it, both published numbers would
      // silently fail closed to 0 instead of erroring.
      const oneWire = clusterItems([
        { title: 'Missile attack kills troops in border strike officials say', source: 'Reuters World', link: 'http://a' },
        { title: 'Missile attack kills troops in border strike officials say more', source: 'Reuters US', link: 'http://b' },
      ]);
      assert.equal(oneWire.length, 1, 'fixture must cluster or this asserts nothing');
      assert.equal(oneWire[0].sourceCount, 2, 'sourceCount stays the article count');
      assert.equal(oneWire[0].uniquePublisherCount, 1);

      const twoPublishers = clusterItems([
        { title: 'Missile attack kills troops in border strike officials say', source: 'Reuters World', link: 'http://a' },
        { title: 'Missile attack kills troops in border strike officials say more', source: 'BBC World', link: 'http://b' },
      ]);
      assert.equal(twoPublishers.length, 1);
      assert.equal(twoPublishers[0].uniquePublisherCount, 2);
    });

    it('denies brief-lead eligibility to a cluster carried by one publisher only', () => {
      assert.equal(isBriefLeadEligible(wireCluster()), false);
    });

    it('keeps a genuinely multi-publisher cluster eligible', () => {
      const multi = wireCluster({
        sources: ['Reuters World', 'BBC World', 'Al Jazeera'],
        sourceCount: 3,
      });
      assert.equal(publisherFamilyCount(multi), 3);
      assert.equal(isBriefLeadEligible(multi), true);
    });

    it('still admits an unmapped label as its own publisher (fails closed, never merges)', () => {
      const fresh = wireCluster({ sources: ['Brand New Feed', 'Another Brand New Feed'], sourceCount: 2 });
      assert.equal(publisherFamilyCount(fresh), 2);
      assert.equal(isBriefLeadEligible(fresh), true);
    });

    it('does not pay the source-breadth ranking boost for one publisher repeated', () => {
      const oneWire = wireCluster();
      const sixPublishers = wireCluster({
        sources: ['Reuters World', 'BBC World', 'Al Jazeera', 'AP News', 'AFP', 'Le Monde'],
      });
      assert.ok(
        scoreImportance(sixPublishers) > scoreImportance(oneWire),
        'six publishers must outscore six labels of one publisher',
      );
      // And the collapsed cluster must score as the single publisher it is.
      const singleLabel = wireCluster({ sources: ['Reuters World'], sourceCount: 1 });
      assert.equal(scoreImportance(oneWire), scoreImportance(singleLabel));
    });

    it('takes the most generous of the three counts, but only among family counts', () => {
      // publisherFamilyCount keeps Math.max over the cluster's own sources, the
      // entity-bucket count, and the digest's story-identity count: each measures
      // a different corpus, so the max is the best available breadth evidence.
      // What #6428 removed is the label basis under all three.
      const withUpstream = wireCluster({ corroborationCount: 4, corroborationSourceCount: 2 });
      assert.equal(publisherFamilyCount(withUpstream), 4);
      assert.equal(publisherFamilyCount(wireCluster({ corroborationCount: 0 })), 1);
    });

    it('never reports fewer than one publisher', () => {
      assert.equal(publisherFamilyCount({ sources: [] }), 1);
      assert.equal(publisherFamilyCount({}), 1);
    });

    it('does not let one publisher entity-corroborate itself across clusters', () => {
      const nowMs = Date.now();
      const iso = (hoursAgo) => new Date(nowMs - hoursAgo * 3600000).toISOString();
      const selfCorroborating = [
        {
          primaryTitle: 'Iran deal talks resume in Geneva',
          primarySource: 'Reuters World',
          sources: ['Reuters World'],
          sourceCount: 1,
          lastUpdated: iso(2),
          memberTitles: ['Iran deal talks resume in Geneva'],
        },
        {
          primaryTitle: 'Officials say Iran deal framework is close',
          primarySource: 'Reuters US',
          sources: ['Reuters US'],
          sourceCount: 1,
          lastUpdated: iso(2),
          memberTitles: ['Officials say Iran deal framework is close'],
        },
      ];
      computeEntityCorroboration(selfCorroborating, nowMs);
      assert.equal(selfCorroborating[0].entityCorroboration, false);
      assert.equal(selfCorroborating[1].entityCorroboration, false);
      assert.equal(selfCorroborating[0].corroborationSourceCount, 0);

      // Premise check: the same pair under two genuinely different publishers
      // must still corroborate, or the assertion above proves only that the
      // bigram never matched.
      const genuine = selfCorroborating.map((c, i) => ({
        ...c,
        primarySource: i === 0 ? 'Reuters World' : 'BBC World',
        sources: [i === 0 ? 'Reuters World' : 'BBC World'],
      }));
      computeEntityCorroboration(genuine, nowMs);
      assert.equal(genuine[0].entityCorroboration, true);
      assert.equal(genuine[0].corroborationSourceCount, 2);
    });
  });
});

// #9095 follow-up: the brief-lead gate counts same-copy outlets once, like
// every other publisher count. EuroNews and Africanews are both outside the
// curated family map, so only their shared copy can join them.
describe('_clustering.mjs same-copy syndication', () => {
  const TITLE = 'Iran deal talks resume in Geneva as envoys trade new proposals';
  const LEAD = 'Negotiators from Iran and three European capitals met in Geneva on Thursday to restart talks on a nuclear deal, officials said, with both sides exchanging written proposals on sanctions relief and enrichment limits for the first time in months.';
  const nowMs = Date.now();
  const at = new Date(nowMs - 3600000).toISOString();
  const item = (source, snippet) => ({ title: TITLE, source, link: `http://${source.replace(/\s/g, '')}`, pubDate: at, snippet });

  it('counts two outlets carrying the same copy as one publisher, and denies the brief lead', () => {
    const [cluster, ...rest] = clusterItems([item('EuroNews', LEAD), item('Africanews', LEAD)]);
    assert.equal(rest.length, 0, 'fixture must cluster or this asserts nothing');
    assert.deepEqual(cluster.sources, ['EuroNews', 'Africanews'], 'both outlets stay credited');
    assert.equal(cluster.uniquePublisherCount, 1);
    assert.equal(cluster.sameCopy.length, 1);
    assert.equal(publisherFamilyCount(cluster), 1);
    assert.equal(isBriefLeadEligible(cluster), false);
  });

  it('keeps the same two outlets as two publishers when they wrote different copy', () => {
    const [cluster] = clusterItems([item('EuroNews', LEAD), item('Africanews', '')]);
    assert.equal(cluster.uniquePublisherCount, 2);
    assert.equal('sameCopy' in cluster, false);
    assert.equal(isBriefLeadEligible(cluster), true);
  });

  it('does not let a same-copy cluster entity-corroborate itself', () => {
    const syndicated = clusterItems([item('EuroNews', LEAD), item('Africanews', LEAD)]);
    computeEntityCorroboration(syndicated, nowMs);
    assert.equal(syndicated[0].entityCorroboration, false);
    assert.equal(syndicated[0].corroborationSourceCount, 0);

    // Premise check: without the shared lead the same cluster does corroborate.
    const independent = clusterItems([item('EuroNews', LEAD), item('Africanews', '')]);
    computeEntityCorroboration(independent, nowMs);
    assert.equal(independent[0].entityCorroboration, true);
  });

  it('never counts more publishers than the labels name, whatever the cluster claims', () => {
    assert.equal(isBriefLeadEligible({ sources: ['EuroNews'], uniquePublisherCount: 5 }), false);
    assert.equal(isBriefLeadEligible({ sources: ['EuroNews', 'BBC World'] }), true);
  });

  it('does not pick a same-copy cluster as the brief lead', () => {
    const clusters = clusterItems([item('EuroNews', LEAD), item('Africanews', LEAD)]);
    computeEntityCorroboration(clusters, nowMs);
    assert.equal(pickBriefCluster(selectTopStories(clusters, 8)), null);
  });
});
