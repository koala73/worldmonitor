/**
 * Source provenance fail-closed defaults (#5390).
 *
 * Regression: unlisted feeds used to default to propaganda risk `low`
 * ("Independent journalism with editorial standards") and source type
 * `other`, which NewsPanel rendered for Tier 1/2 as "Verified News Outlet"
 * (and Tier 1 as a "Wire" label). Official ministry feeds such as
 * official Chinese policy sources therefore looked like independent wire services.
 *
 * Contract:
 * - Missing registry entries → risk `unknown`, type `unknown` (never low/other)
 * - Explicit low only when reviewed in SOURCE_PROPAGANDA_RISK
 * - All six China policy agencies are government sources with high state-affiliated risk
 * - Badge helpers never claim "Verified News Outlet" for unreviewed types
 * - Every configured feed has a definite provenance state via the public API
 *
 * Loading note: `src/config/feeds.ts` pulls `rssProxyUrl` → `import.meta.env.DEV`.
 * Node/tsx has no Vite env object, so we esbuild-bundle with defines — the
 * shared harness lives in tests/_lib/bundle-feeds-module.mts.
 */
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundleFeedsModule } from './_lib/bundle-feeds-module.mts';
import * as sourceProvenance from '../src/config/source-provenance.ts';
import { CONFIGURED_SOURCE_PROVENANCE_DECLARATIONS } from '../shared/source-provenance-declarations';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, '..');
const tempDir = join(repoRoot, 'tmp-source-provenance-test');

interface FeedsModule {
  SOURCE_PROPAGANDA_RISK: Record<string, { risk: string; stateAffiliated?: string; note?: string }>;
  SOURCE_TYPES: Record<string, string>;
  UNREVIEWED_SOURCE_RISK: { risk: string; note?: string };
  describePropagandaBadge: (
    profile: { risk: string; note?: string; stateAffiliated?: string },
    sourceType?: string,
  ) => {
    risk: string;
    label: string;
    shortLabel: string;
    title: string;
  } | null;
  getFeedProvenanceState: (name: string) => {
    risk: string;
    type: string;
    riskDeclared: boolean;
    typeDeclared: boolean;
    riskReviewed: boolean;
    typeReviewed: boolean;
  };
  getSourcePropagandaRisk: (name: string) => { risk: string; stateAffiliated?: string; note?: string };
  getSourceTier: (name: string) => number;
  getSourceTierBadgeTitle: (type: string) => string;
  getSourceType: (name: string) => string;
  hasDeclaredPropagandaRisk: (name: string) => boolean;
  hasDeclaredSourceType: (name: string) => boolean;
  hasReviewedPropagandaRisk: (name: string) => boolean;
  hasReviewedSourceType: (name: string) => boolean;
  listConfiguredFeedNames: () => string[];
}

let feeds: FeedsModule;
let renderer: {
  renderPrimarySourceProvenance: (sourceName: string) => {
    riskBadge: string;
    tierBadge: string;
    facts: string;
  };
  getCorroboratingSourceRiskBadge: (sourceName: string) => { className: string; title: string; label: string } | null;
  renderCredibilityBadge: (
    sourceName: string,
    item?: { credibilityScore?: number; corroborationCount?: number; credibilityUnassessed?: boolean },
  ) => string;
  itemAttribution: (item: { source: string; publisher?: string; originPublisher?: string }) => { publisher: string; provenanceName: string; viaFeed: string | null };
};

before(async () => {
  const feedsBundle = await bundleFeedsModule<FeedsModule>({ repoRoot, tempDir });
  feeds = { ...feedsBundle, ...sourceProvenance } as FeedsModule;
  renderer = await bundleFeedsModule<typeof renderer>({
    repoRoot,
    tempDir,
    outfileName: 'renderer-bundle.mjs',
    entryPoint: join(repoRoot, 'src/components/news/source-provenance.ts'),
  });
});

describe('source provenance defaults (#5390)', () => {
  it('does not map missing risk profiles to independent (low)', () => {
    const profile = feeds.getSourcePropagandaRisk('Completely Unlisted Outlet XYZ');
    assert.equal(profile.risk, 'unknown');
    assert.equal(profile.note, feeds.UNREVIEWED_SOURCE_RISK.note);
    assert.equal(feeds.hasDeclaredPropagandaRisk('Completely Unlisted Outlet XYZ'), false);
    assert.equal(feeds.hasReviewedPropagandaRisk('Completely Unlisted Outlet XYZ'), false);
  });

  it('does not map missing source types to other', () => {
    assert.equal(feeds.getSourceType('Completely Unlisted Outlet XYZ'), 'unknown');
    assert.equal(feeds.hasDeclaredSourceType('Completely Unlisted Outlet XYZ'), false);
    assert.equal(feeds.hasReviewedSourceType('Completely Unlisted Outlet XYZ'), false);
  });

  it('keeps explicit low only for reviewed independent sources', () => {
    assert.equal(feeds.getSourcePropagandaRisk('Reuters').risk, 'low');
    assert.equal(feeds.hasReviewedPropagandaRisk('Reuters'), true);
    assert.equal(feeds.describePropagandaBadge(feeds.getSourcePropagandaRisk('Reuters')), null);
  });

  it('classifies reviewed Chinese ministries, agencies, and data publishers as government', () => {
    for (const name of [
      'CAC (China)',
      'SAMR (China)',
      'MIIT (China)',
      'MOFCOM (China)',
      'NDRC (China)',
      'NBS (China)',
      'PBoC (China)',
      'SAFE (China)',
      'GACC (China)',
    ] as const) {
      assert.equal(feeds.getSourceType(name), 'gov', `${name} type`);
      assert.equal(feeds.SOURCE_TYPES[name], 'gov');
      const risk = feeds.getSourcePropagandaRisk(name);
      assert.equal(risk.risk, 'high', `${name} risk`);
      assert.equal(risk.stateAffiliated, 'China');
      if (name === 'MIIT (China)' || name === 'MOFCOM (China)') {
        assert.equal(feeds.getSourceTier(name), 1, `${name} configured feed tier`);
      }
      const badge = feeds.describePropagandaBadge(risk, feeds.getSourceType(name));
      assert.ok(badge);
      assert.equal(badge!.risk, 'high');
      assert.equal(badge!.label, 'Official Government Source: China');
      assert.doesNotMatch(badge!.title, /State-affiliated/);
      assert.doesNotMatch(badge!.label, /State Media/);
      assert.equal(feeds.getSourceTierBadgeTitle(feeds.getSourceType(name)), 'Official Government Source');
      assert.notEqual(feeds.getSourceType(name), 'wire');
    }
  });

  it('never presents unreviewed types as Verified News Outlet', () => {
    assert.equal(feeds.getSourceTierBadgeTitle('unknown'), 'Source type not yet reviewed');
    assert.doesNotMatch(feeds.getSourceTierBadgeTitle('unknown'), /Verified/i);
    assert.equal(feeds.getSourceTierBadgeTitle('wire'), 'Wire Service - Highest reliability');
    assert.equal(feeds.getSourceTierBadgeTitle('gov'), 'Official Government Source');
    assert.doesNotMatch(feeds.getSourceTierBadgeTitle('mainstream'), /Verified News Outlet/);
  });

  it('surfaces unknown provenance in badge descriptors', () => {
    const badge = feeds.describePropagandaBadge(feeds.getSourcePropagandaRisk('Fars News'));
    assert.ok(badge);
    assert.equal(badge!.risk, 'unknown');
    assert.match(badge!.label, /Unreviewed/);
    assert.match(badge!.title, /not yet reviewed/i);
  });

  it('requires an explicit reviewed-or-unknown declaration for every configured feed', () => {
    const names = feeds.listConfiguredFeedNames();
    assert.ok(names.length > 0, 'configured feed extraction must not be empty');
    assert.ok(names.includes('MIIT (China)'));
    assert.ok(names.includes('MOFCOM (China)'));
    const declaredNames = Object.keys(CONFIGURED_SOURCE_PROVENANCE_DECLARATIONS);
    assert.deepEqual(
      [...declaredNames].sort((a, b) => a.localeCompare(b)),
      [...names].sort((a, b) => a.localeCompare(b)),
      'configured feed names and provenance declarations must match exactly; regenerate after additions or aliases change',
    );

    const falselyIndependent: string[] = [];
    let explicitUnknownDimensions = 0;

    for (const name of names) {
      const state = feeds.getFeedProvenanceState(name);
      const declaration = CONFIGURED_SOURCE_PROVENANCE_DECLARATIONS[name];
      assert.ok(declaration, `${name} missing explicit provenance declaration`);
      assert.ok(state.risk, `${name} missing risk`);
      assert.ok(state.type, `${name} missing type`);
      assert.equal(state.riskDeclared, true, `${name} risk declaration`);
      assert.equal(state.typeDeclared, true, `${name} type declaration`);
      assert.equal(
        declaration.risk,
        state.riskReviewed ? 'reviewed' : 'unknown',
        `${name} risk declaration drift`,
      );
      assert.equal(
        declaration.type,
        state.typeReviewed ? 'reviewed' : 'unknown',
        `${name} type declaration drift`,
      );
      if (declaration.risk === 'unknown') explicitUnknownDimensions += 1;
      if (declaration.type === 'unknown') explicitUnknownDimensions += 1;

      if (state.risk === 'low' && !state.riskReviewed) {
        falselyIndependent.push(name);
      }
      if (!state.riskReviewed) {
        assert.equal(state.risk, 'unknown', `${name} unreviewed risk`);
      }
      if (!state.typeReviewed) {
        assert.equal(state.type, 'unknown', `${name} unreviewed type`);
      }
    }

    assert.deepEqual(falselyIndependent, [], 'unreviewed feeds must not claim low risk');
    assert.ok(explicitUnknownDimensions > 0, 'unreviewed dimensions must be explicitly declared unknown');
  });

  it('SOURCE_PROPAGANDA_RISK entries never use the unknown default sentinel by accident', () => {
    for (const [name, profile] of Object.entries(feeds.SOURCE_PROPAGANDA_RISK)) {
      assert.ok(
        profile.risk === 'low' || profile.risk === 'medium' || profile.risk === 'high',
        `${name} should be an explicit reviewed risk, got ${profile.risk}`,
      );
    }
  });

  it('renders NewsPanel provenance output for unreviewed, government, and reviewed wire sources', () => {
    const unreviewed = renderer.renderPrimarySourceProvenance('Reuters US');
    assert.match(unreviewed.riskBadge, /\? Unreviewed/);
    assert.match(unreviewed.riskBadge, /not yet reviewed/i);
    assert.match(unreviewed.tierBadge, /Source type not yet reviewed/);
    assert.doesNotMatch(unreviewed.tierBadge, />[^<]*Wire/);

    const government = renderer.renderPrimarySourceProvenance('MIIT (China)');
    assert.match(government.riskBadge, /Official Government Source/);
    assert.doesNotMatch(government.riskBadge, /State Media/);
    assert.match(government.tierBadge, /Official Government Source/);
    assert.doesNotMatch(government.tierBadge, />[^<]*Wire/);

    const reviewedWire = renderer.renderPrimarySourceProvenance('Reuters');
    assert.equal(reviewedWire.riskBadge, '');
    assert.match(reviewedWire.tierBadge, /Wire Service - Highest reliability/);
    assert.match(reviewedWire.tierBadge, />★ Wire</);

    assert.equal(renderer.getCorroboratingSourceRiskBadge('Fars News')?.label, '?');
  });

  it('renders existing badge CSS on Telegram channel labels (#6600)', () => {
    const idf = renderer.renderPrimarySourceProvenance('IDF Official');
    assert.match(idf.riskBadge, /propaganda-badge high/);
    assert.match(idf.riskBadge, /Official Government Source/);
    assert.match(idf.tierBadge, /tier-badge tier-1/);
    assert.doesNotMatch(idf.tierBadge, /Wire/);

    const clash = renderer.renderPrimarySourceProvenance('Clash Report');
    assert.match(clash.riskBadge, /propaganda-badge medium/);
    assert.equal(clash.tierBadge, '', 'tier-3 OSINT aggregators do not get the T1/T2 star');

    const dd = renderer.renderPrimarySourceProvenance('DD Geopolitics');
    assert.match(dd.riskBadge, /propaganda-badge medium/);
    assert.match(dd.riskBadge, />! Caution</);
    assert.doesNotMatch(dd.riskBadge, /State Media/);
    assert.equal(dd.tierBadge, '');
  });
});

describe('provenance facts beside the risk badge (#6419)', () => {
  it('renders perspective labels on reviewed-low sources that carry no risk badge', () => {
    const meduza = renderer.renderPrimarySourceProvenance('Meduza');
    assert.equal(meduza.riskBadge, '');
    assert.match(meduza.facts, /<span class="provenance-fact perspective" title="[^"]*not judged neutral[^"]*">Anti-Kremlin<\/span>/);
    assert.deepEqual(
      [renderer.getCorroboratingSourceRiskBadge('Meduza')?.className, renderer.getCorroboratingSourceRiskBadge('Meduza')?.label],
      ['provenance-fact-marker', '◐'],
    );
  });

  it('names the state on the risk badge even when a note fills the badge title', () => {
    const voa = renderer.renderPrimarySourceProvenance('Voice of America');
    assert.match(voa.riskBadge, />! Caution: USA</);
    assert.match(voa.riskBadge, /title="Caution\. State-affiliated: USA\. Perspective: none recorded\. US government-funded\."/);
    assert.equal(voa.facts, '', 'the badge carries the state, so no duplicate chip');
    assert.equal(
      renderer.getCorroboratingSourceRiskBadge('Voice of America')?.title,
      'Caution. State-affiliated: USA. Perspective: none recorded. US government-funded.',
    );
  });

  it('renders a state chip for an affiliated source rated low, which has no risk badge', () => {
    const cna = renderer.renderPrimarySourceProvenance('CNA');
    assert.equal(cna.riskBadge, '');
    assert.match(cna.facts, /class="provenance-fact state"[^>]*>State-affiliated: Singapore</);
  });

  it('renders no facts for a reviewed source with none recorded', () => {
    assert.equal(renderer.renderPrimarySourceProvenance('Reuters').facts, '');
    assert.equal(renderer.getCorroboratingSourceRiskBadge('Reuters'), null);
  });
});

describe('renderCredibilityBadge (#6597)', () => {
  it('renders a distinct CRED badge with a low band for high-propaganda sources', () => {
    const html = renderer.renderCredibilityBadge('RT', { credibilityScore: 21 });
    assert.ok(html.includes('CRED 21'));
    assert.ok(html.includes('credibility-score-badge'));
    assert.ok(html.includes('band-low'));
    assert.ok(!html.includes('importance'));
  });

  it('renders a high band for wire-service scores', () => {
    const html = renderer.renderCredibilityBadge('Reuters', { credibilityScore: 80 });
    assert.ok(html.includes('CRED 80'));
    assert.ok(html.includes('band-high'));
  });

  it('computes a low score for RT when the digest field is absent', () => {
    const html = renderer.renderCredibilityBadge('RT');
    assert.match(html, /CRED \d+/);
    assert.ok(html.includes('band-low'));
  });
});

describe('search feed attribution (#11266)', () => {
  it('credits the named outlet and keeps the search label as a via note', () => {
    assert.deepEqual(
      renderer.itemAttribution({ source: 'Bloomberg Crypto', publisher: 'Yahoo Finance' }),
      { publisher: 'Yahoo Finance', provenanceName: 'Yahoo Finance', viaFeed: 'Bloomberg Crypto' },
    );
    assert.deepEqual(
      renderer.itemAttribution({ source: 'Africa News', publisher: 'IQAir' }),
      { publisher: 'IQAir', provenanceName: 'IQAir', viaFeed: 'Africa News' },
    );
  });

  it('shows the aggregator spelling but looks provenance up under the curated name', () => {
    assert.deepEqual(
      renderer.itemAttribution({ source: 'Trade & Tariffs', publisher: 'The New York Times', originPublisher: 'New York Times' }),
      { publisher: 'The New York Times', provenanceName: 'New York Times', viaFeed: 'Trade & Tariffs' },
    );
  });

  it('keeps the feed label when the publisher is the same newsroom or absent', () => {
    assert.deepEqual(
      renderer.itemAttribution({ source: 'Bloomberg Markets', publisher: 'Bloomberg' }),
      { publisher: 'Bloomberg Markets', provenanceName: 'Bloomberg Markets', viaFeed: null },
    );
    assert.deepEqual(renderer.itemAttribution({ source: 'Reuters World' }), { publisher: 'Reuters World', provenanceName: 'Reuters World', viaFeed: null });
  });

  it('shows unknown credibility instead of a fallback score for an unassessed publisher', () => {
    const html = renderer.renderCredibilityBadge('IQAir', { credibilityScore: 29, credibilityUnassessed: true });
    assert.ok(html.includes('CRED ?'));
    assert.ok(!html.includes('CRED 29'));
    assert.ok(renderer.renderCredibilityBadge('Reuters', { credibilityScore: 80 }).includes('CRED 80'));
  });
});

// Best-effort cleanup; ignore errors if concurrent tests hold the dir
process.on('exit', () => {
  try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
});
