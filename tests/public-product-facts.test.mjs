import { describe, it } from 'node:test';
import { guardProBuiltOutput, withoutUnbuiltProPaths } from './_lib/pro-built-output.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LISTED_TOOL_REGISTRY } from '../api/mcp/registry/index.ts';
import { PRODUCT_CATALOG } from '../convex/config/productCatalog.ts';
import {
  ACQUISITION_CLAIM_ROOTS,
  collectCurrentAcquisitionClaimFiles,
  computeStats,
  retainedExactContractCoverageFailures,
  validateVolatileInventoryClaims,
  VOLATILE_INVENTORY_CLAIM_RE,
} from '../scripts/docs-stats.mjs';
import { buildSourceAttributionStats } from '../scripts/source-attribution.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(resolve(ROOT, path), 'utf8');
const readJson = (path) => JSON.parse(read(path));

const registryToolNames = () => LISTED_TOOL_REGISTRY.map((tool) => tool.name);
const registryToolCount = () => LISTED_TOOL_REGISTRY.length;
const advertisedAgentCardToolCount = () => {
  const routingSkill = readJson('public/.well-known/agent-card.json').skills
    ?.find((skill) => skill.id === 'route-to-tool');
  assert.ok(routingSkill?.description, 'A2A routing skill must have a description');
  const count = routingSkill.description.match(/\b(\d+)-tool catalog\b/);
  assert.ok(count, 'A2A routing skill must advertise an N-tool catalog');
  return Number.parseInt(count[1], 10);
};
const displayPrice = (price) => (Number.isInteger(price) ? String(price) : price.toFixed(2));

const REQUIRED_ACQUISITION_CLAIM_ROOTS = [
  'README.ja-JP.md',
  'README.md',
  'README.zh-CN.md',
  'blog-site/src/content/blog',
  'cli',
  'docs',
  'index.html',
  'pro-test/index.html',
  'pro-test/src/locales',
  'pro-test/welcome.html',
  'public',
  'public/.well-known/agent-skills',
  'public/.well-known/ai-catalog.json',
  'public/api/llms.txt',
  'scripts/build-agent-skills-index.mjs',
  'server.json',
];

function assertAcquisitionClaimRootClosure(actualRoots) {
  assert.deepEqual([...actualRoots].sort(), REQUIRED_ACQUISITION_CLAIM_ROOTS);
}

const REQUIRED_CURRENT_DOC_EXCLUDES = [
  'docs/Docs_To_Review/',
  'docs/api/',
  'docs/archive/',
  'docs/audits/',
  'docs/brainstorms/',
  'docs/generated/',
  'docs/ideation/',
  'docs/internal/',
  'docs/perf/',
  'docs/plans/',
  'docs/research/',
  'docs/solutions/',
];

function independentlyCollectCurrentDocs() {
  const paths = [];
  const visit = (path) => {
    if (REQUIRED_CURRENT_DOC_EXCLUDES.some((prefix) => path.startsWith(prefix))) return;
    if (['docs/changelog.mdx', 'docs/desktop-parity-matrix.md', 'docs/railway-seed-consolidation-runbook.md', 'docs/source-attribution.mdx', 'docs/zh/changelog.mdx'].includes(path)) return;
    const stat = statSync(join(ROOT, path));
    if (stat.isDirectory()) {
      for (const entry of readdirSync(join(ROOT, path))) visit(`${path}/${entry}`);
      return;
    }
    if (/\.(?:md|mdx)$/.test(path)) paths.push(path);
  };
  visit('docs');
  return paths.sort();
}

function machineReadablePricing() {
  const match = read('public/pricing.md').match(
    /## Machine-Readable Summary[\s\S]*?```json\n([\s\S]*?)\n```/,
  );
  assert.ok(match, 'public/pricing.md must publish a machine-readable pricing summary');
  return JSON.parse(match[1]);
}

function applicationJsonLd(path) {
  const blocks = [...read(path).matchAll(
    /<script\b(?=[^>]*\btype="application\/ld\+json")[^>]*>\s*([\s\S]*?)\s*<\/script>/g,
  )].map((match) => JSON.parse(match[1]));
  const application = blocks.find((block) => (
    block['@type'] === 'SoftwareApplication' || block['@type'] === 'WebApplication'
  ));
  assert.ok(application, `${path} must publish application JSON-LD`);
  return application;
}

const ACQUISITION_ROOTS = [
  'index.html',
  'README.md',
  'README.zh-CN.md',
  'server.json',
  'cli',
  'docs',
  'public',
  'pro-test',
  'blog-site/src',
];

const ACQUISITION_EXTENSIONS = /\.(?:astro|html|json|md|mdx|mjs|txt)$/;
const ACQUISITION_EXCLUDES = [
  'blog-site/node_modules/',
  'docs/Docs_To_Review/',
  'docs/api/',
  'docs/archive/',
  'docs/brainstorms/',
  'docs/ideation/',
  'docs/internal/',
  'docs/plans/',
  'pro-test/node_modules/',
  'public/blog/',
  // public/pro/ joins public/blog/ here for the same reason (#6898): both are
  // BUILT output, so a filesystem walk would silently scan a larger or smaller
  // population depending on whether someone ran the build -- shrinking the
  // surface set without ever reporting a skip. The sources these compile from
  // (pro-test/index.html, pro-test/welcome.html, pro-test/src/locales/) are
  // committed and stay in scope, so nothing is actually left unchecked.
  'public/pro/',
  'public/openapi',
];

function collectAcquisitionSurfaces() {
  const surfaces = [];
  const visit = (path) => {
    if (ACQUISITION_EXCLUDES.some((prefix) => path.startsWith(prefix))) return;
    const fullPath = join(ROOT, path);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      for (const entry of readdirSync(fullPath)) visit(`${path}/${entry}`);
    } else if (ACQUISITION_EXTENSIONS.test(path)) {
      surfaces.push(path);
    }
  };
  for (const path of ACQUISITION_ROOTS) visit(path);
  return surfaces.sort();
}

const CURRENT_FACT_SURFACES = collectAcquisitionSurfaces();
describe('public product facts generation contract', () => {
  // Two cases below read the built public/pro/ pages, which `npm run build:pro`
  // produces rather than git (#6898). They drop those paths in an unbuilt
  // checkout; this makes CI fail instead when it says it built them.
  guardProBuiltOutput();

  it('keeps the acquisition claim scan on the complete registered root set', () => {
    assertAcquisitionClaimRootClosure(ACQUISITION_CLAIM_ROOTS);
    assert.throws(
      () => assertAcquisitionClaimRootClosure(
        ACQUISITION_CLAIM_ROOTS.filter((path) => path !== 'README.ja-JP.md'),
      ),
      /Expected values to be strictly deep-equal/,
      'deleting one registered acquisition root must fail closed',
    );
  });

  it('keeps recursive current documentation in the exact acquisition scan closure', () => {
    const expected = independentlyCollectCurrentDocs();
    const actual = collectCurrentAcquisitionClaimFiles().filter((path) => path.startsWith('docs/'));
    assert.deepEqual(actual, expected);
    assert.ok(actual.includes('docs/panels/news-feeds.mdx'), 'nested panel docs must be scanned');
    assert.throws(
      () => assert.deepEqual(actual.filter((path) => path !== 'docs/panels/news-feeds.mdx'), expected),
      /Expected values to be strictly deep-equal/,
      'deleting one nested current documentation surface must fail closed',
    );
  });

  it('fails closed when a retained exact contract disappears', () => {
    const contract = { path: 'docs/fixed-protocol.mdx', text: /six fixed fields/ };
    assert.deepEqual(retainedExactContractCoverageFailures([contract], new Set([contract])), []);
    assert.deepEqual(
      retainedExactContractCoverageFailures([contract], new Set()),
      ['docs/fixed-protocol.mdx: retained exact count contract is missing or changed: /six fixed fields/'],
    );
  });

  it('keeps stable product facts separate from build-owned inventory facts', () => {
    const stableFacts = readJson('shared/product-facts.generated.json');
    const publicFacts = readJson('public/product-facts.json');
    const relayInventory = readJson('scripts/shared/inventory-facts.generated.json');
    const stats = computeStats();

    assert.equal(stableFacts.capabilities, undefined);
    assert.equal(readJson('shared/product-catalog.generated.json').facts.capabilities, undefined);
    assert.deepEqual(
      Object.fromEntries(Object.entries(publicFacts).filter(([key]) => key !== 'capabilities')),
      stableFacts,
    );
    assert.deepEqual(publicFacts.capabilities, relayInventory.capabilities);
    assert.deepEqual(publicFacts.capabilities, {
      mcpTools: stats.mcpToolCount,
      locales: stats.locales,
      variants: stats.variantCount,
      mapLayers: stats.layerDefinitions,
      panelImplementations: stats.panelClasses,
      feedDefinitions: stats.feedDefinitions,
      freshnessTrackedSourceGroups: stats.freshnessSources,
      sourceAttributionHosts: stats.sourceAttributionHosts,
      sourceAttributionProviders: stats.sourceAttribution.providerCount,
      localeCodes: stats.localeCodes,
    });
    assert.equal(stableFacts.product.lifecycle, 'launched');
    assert.equal(stableFacts.product.pricingUrl, 'https://www.worldmonitor.app/pro#pricing');
    assert.equal(stableFacts.product.primaryCtaLabel, 'View Pro plans');
    assert.equal(stableFacts.currency, 'USD');
    const serverCardNames = readJson('public/.well-known/mcp/server-card.json')
      .tools
      .map((tool) => tool.name);
    assert.deepEqual(serverCardNames.sort(), registryToolNames().sort());
    assert.equal(stats.mcpToolCount, registryToolCount());

    const proMonthly = stableFacts.plans.find((plan) => plan.planKey === 'pro_monthly');
    const proAnnual = stableFacts.plans.find((plan) => plan.planKey === 'pro_annual');
    assert.equal(proMonthly.price, PRODUCT_CATALOG.pro_monthly.priceCents / 100);
    assert.equal(proMonthly.billingDuration, 'P1M');
    assert.equal(proAnnual.price, PRODUCT_CATALOG.pro_annual.priceCents / 100);
    assert.equal(proAnnual.billingDuration, 'P1Y');
    for (const plan of stableFacts.plans.filter((candidate) => candidate.price != null)) {
      assert.equal(plan.priceCurrency, 'USD');
      assert.equal(plan.availability, 'https://schema.org/InStock');
      assert.equal(plan.url, stableFacts.product.pricingUrl);
    }
  });

  it('keeps the A2A routing card tool count aligned with the live registry', () => {
    assert.equal(advertisedAgentCardToolCount(), registryToolCount());
  });

  it('removes stale waitlist lifecycle terms from current acquisition surfaces', () => {
    const banned = /Pro \(Waitlist\)|Get Early Access|pro#waitlist/;
    for (const path of CURRENT_FACT_SURFACES) {
      assert.doesNotMatch(read(path), banned, `${path} still publishes a pre-launch lifecycle term`);
    }

    const localePaths = readdirSync(join(ROOT, 'pro-test/src/locales'))
      .filter((name) => name.endsWith('.json'));
    for (const name of localePaths) {
      const locale = readJson(`pro-test/src/locales/${name}`);
      assert.equal(locale.nav?.reserveAccess, undefined, `${name}: legacy nav waitlist CTA`);
      assert.equal(locale.hero?.reserveEarlyAccess, undefined, `${name}: legacy hero waitlist CTA`);
      assert.equal(locale.hero?.emailPlaceholder, undefined, `${name}: legacy waitlist email field`);
      assert.equal(locale.hero?.emailAriaLabel, undefined, `${name}: legacy waitlist email label`);
      assert.equal(locale.twoPath?.proCta, undefined, `${name}: legacy product waitlist CTA`);
      assert.equal(locale.finalCta?.getPro, undefined, `${name}: legacy final waitlist CTA`);
      assert.equal(locale.footer?.beFirstInLine, undefined, `${name}: legacy queue copy`);
      assert.equal(locale.form, undefined, `${name}: legacy waitlist form copy`);
      assert.equal(locale.referral, undefined, `${name}: legacy waitlist referral copy`);
      // The "Under the hood" band renders measured numerals (depth-stats.json),
      // so the retired adjective value slots must not linger in any locale —
      // a future re-wiring to t('welcome.depth.sNv') would resurrect the
      // non-numeric band the subhead's "every number below is live" contradicts.
      for (let slot = 1; slot <= 15; slot += 1) {
        assert.equal(locale.welcome?.depth?.[`s${slot}v`], undefined, `${name}: retired depth slot value s${slot}v`);
      }
    }
  });

  it('keeps volatile inventory totals out of hand-authored acquisition copy', () => {
    const violations = validateVolatileInventoryClaims();
    assert.deepEqual(
      violations,
      [],
      `hand-authored acquisition copy must use registry-derived or semantic inventory wording:\n${violations.join('\n')}`,
    );
    for (const claim of [
      '30+ live services',
      '500+ curated news feeds',
      '25+ other live services',
      '12+ data source credentials',
      'MCP offers 52 tools',
      'There are 445 API handlers',
      '80+ Vercel Edge Functions',
      '190+ documented operations',
      '24 typed services',
      '26 OSINT channels',
      '31 live webcams',
      'seven live news channels',
      'Panels: 102',
      'six specialized variants',
      'five dashboard variants',
      'five interchangeable surfaces',
      '34 proto-backed domains',
      '27 positive-news feeds',
      '28 supported languages',
      '44 data layers',
      '44 other intelligence layers',
      '20+ separate services',
      '| Live video streams | 8 |',
      '| Languages supported | 27 (including RTL) |',
      '| Airports monitored | 111 |',
      '52個のMCPツール',
      '52個のMCPツールも使える',
      '52個のMCPツールから選べる',
      '52個のMCPツールまで対応',
      '52個のMCPツールより多い',
      '60以上のVercel Edge Functions',
      '6つのダッシュボード',
      '313のAIデータセンターを電力・運営者メタデータ付きでマッピング',
      '26 个 OSINT 频道',
      '210+ military bases',
      '38+ associated military bases',
      '9 strategic theaters',
      '210+ 基地数据库',
      '56-channel Telegram OSINT feed',
      '62 strategic ports',
      '88 mapped pipelines',
      '13 monitored waterways',
      '~100 tracked satellites',
      '80–120 intelligence satellites',
      '25 installable agent skills',
      '跨 30+ 实时服务',
      '500 多个实时数据源',
      '25 个可安装智能体技能',
      '25 个公开智能体配方',
      'Vercel Edge Functions（60+）',
      'Vercel Edge Functions (60 以上)',
    ]) {
      assert.match(claim, VOLATILE_INVENTORY_CLAIM_RE, `modifier form must remain guarded: ${claim}`);
    }
  });

  it('keeps user-visible prices aligned with generated plan facts', () => {
    const facts = readJson('shared/product-facts.generated.json');
    const plans = Object.fromEntries(facts.plans.map((plan) => [plan.planKey, plan]));
    const tiers = Object.fromEntries(
      readJson('pro-test/src/generated/tiers.json').map((tier) => [tier.localeKey, tier]),
    );

    assert.equal(tiers.pro.monthlyPrice, plans.pro_monthly.price);
    assert.equal(tiers.pro.annualPrice, plans.pro_annual.price);
    assert.equal(tiers.api.monthlyPrice, plans.api_starter.price);
    assert.equal(tiers.api.annualPrice, plans.api_starter_annual.price);
    assert.equal(tiers.apiBusiness.monthlyPrice, plans.api_business.price);

    const localePaths = readdirSync(join(ROOT, 'pro-test/src/locales'))
      .filter((name) => name.endsWith('.json'));
    // The comparison table prints prices from the generated tiers, so no
    // locale string may carry a hand-typed price that could drift.
    assert.match(
      read('pro-test/src/components/PlanComparisonTable.tsx'),
      /import tiersJson from '\.\.\/generated\/tiers\.json'/,
      'comparison table must read prices from the generated tiers',
    );
    for (const name of localePaths) {
      const table = readJson(`pro-test/src/locales/${name}`).pricingTable;
      for (const [key, value] of Object.entries(table)) {
        assert.doesNotMatch(String(value), /\$\s?[0-9]/, `${name}: pricingTable.${key} must not hard-code a price`);
      }
    }

    const proMonthly = displayPrice(plans.pro_monthly.price);
    const proAnnual = displayPrice(plans.pro_annual.price);
    const apiMonthly = displayPrice(plans.api_starter.price);
    const apiAnnual = displayPrice(plans.api_starter_annual.price);
    const businessMonthly = displayPrice(plans.api_business.price);
    // The Pro app reads the generated tier values asserted above; the welcome
    // source and its built SSR output also surface the monthly entry price.
    // Do not require the prerender script to carry a second crawler-only copy.
    for (const path of withoutUnbuiltProPaths(['pro-test/welcome.html', 'public/pro/welcome.html'])) {
      assert.match(read(path), new RegExp(`\\$${proMonthly.replace('.', '\\.')}[^\\d]`), `${path}: Pro monthly`);
    }

    for (const path of ['docs/pricing.mdx', 'docs/zh/pricing.mdx', 'public/pricing.md']) {
      const source = read(path);
      for (const price of [proMonthly, proAnnual, apiMonthly, apiAnnual, businessMonthly]) {
        assert.match(source, new RegExp(`\\$${price.replace('.', '\\.')}[^\\d]`), `${path}: $${price}`);
      }
    }

    const summaryPlans = Object.fromEntries(
      machineReadablePricing().plans.map((plan) => [plan.name, plan]),
    );
    assert.equal(summaryPlans.Pro.price_usd_monthly, plans.pro_monthly.price);
    assert.equal(summaryPlans.Pro.price_usd_yearly, plans.pro_annual.price);
    assert.equal(summaryPlans.API.price_usd_monthly, plans.api_starter.price);
    assert.equal(summaryPlans.API.price_usd_yearly, plans.api_starter_annual.price);
    assert.equal(summaryPlans['API Business'].price_usd_monthly, plans.api_business.price);
  });

  it('publishes display-only links for every subscription and billing period', () => {
    const plans = machineReadablePricing().plans;
    const tiers = JSON.parse(read('pro-test/src/generated/tiers.json'));
    for (const tier of tiers) {
      const plan = plans.find(p => p.name === (tier.name === 'API Starter' ? 'API' : tier.name));
      assert.ok(plan, tier.name);
      if (!tier.monthlyProductId) {
        assert.equal(plan.review_urls, undefined);
        continue;
      }
      for (const period of ['monthly', 'annual']) {
        assert.ok(tier[period + 'ProductId']);
        assert.equal(plan.review_urls[period], `https://www.worldmonitor.app/pro?billing=${period}&review=${tier.localeKey}`);
      }
    }
  });

  it('distinguishes API keys from MCP access and hands Enterprise enquiries to a human', () => {
    const plans = Object.fromEntries(machineReadablePricing().plans.map(plan => [plan.name, plan]));
    for (const [name, key] of Object.entries({
      Free: 'free', Pro: 'pro_monthly', 'Pro Business': 'pro_business_monthly',
      API: 'api_starter', 'API Business': 'api_business', Enterprise: 'enterprise',
    })) {
      assert.equal(plans[name].api_key_included, PRODUCT_CATALOG[key].features.apiAccess, name);
    }
    const enquiry = plans.Enterprise.enquiry;
    assert.equal(enquiry.form_url, 'https://www.worldmonitor.app/pro#enterprise-contact');
    assert.deepEqual(enquiry.required_fields, ['name', 'email', 'organization']);
    assert.deepEqual(enquiry.optional_fields, ['phone', 'message']);
    assert.equal(enquiry.email_type, 'work');
    assert.equal(enquiry.agent_action, 'draft_only');
    assert.deepEqual(enquiry.human_actions, ['review', 'verify', 'submit']);
  });

  it('publishes valid, available, canonical offers in source and built HTML', () => {
    const facts = readJson('shared/product-facts.generated.json');
    const pricingUrl = facts.product.pricingUrl;
    const plansByName = new Map(facts.plans.map((plan) => [plan.name, plan]));
    for (const path of withoutUnbuiltProPaths([
      'index.html',
      'pro-test/index.html',
      'pro-test/welcome.html',
      'public/pro/index.html',
      'public/pro/welcome.html',
    ])) {
      const application = applicationJsonLd(path);
      assert.ok(Array.isArray(application.offers) && application.offers.length >= 3);
      for (const offer of application.offers) {
        const expected = plansByName.get(offer.name);
        assert.ok(expected, `${path}: ${offer.name} must map to a generated public plan`);
        assert.equal(offer.priceCurrency, 'USD', `${path}: ${offer.name} currency`);
        assert.equal(offer.availability, 'https://schema.org/InStock', `${path}: ${offer.name} availability`);
        assert.equal(offer.url, pricingUrl, `${path}: ${offer.name} canonical pricing URL`);
        assert.equal(Number(offer.price), expected.price, `${path}: ${offer.name} price`);
        if (Number(offer.price) > 0) {
          assert.equal(
            offer.priceSpecification?.billingDuration,
            expected.billingDuration,
            `${path}: ${offer.name} billing duration`,
          );
          assert.equal(offer.priceSpecification.priceCurrency, offer.priceCurrency);
          assert.equal(Number(offer.priceSpecification.price), Number(offer.price));
        }
      }
    }
  });

  it('keeps stable and build-owned generated facts fresh', () => {
    assert.doesNotThrow(() => {
      execFileSync(
        process.execPath,
        ['--import', 'tsx', 'scripts/generate-public-product-facts.mjs', '--check'],
        { cwd: ROOT, stdio: 'pipe' },
      );
      execFileSync(
        process.execPath,
        ['scripts/generate-inventory-facts.mjs', '--check'],
        { cwd: ROOT, stdio: 'pipe' },
      );
    });
  });

  it('states the measured source inventory on every surface that quotes it', () => {
    const stats = buildSourceAttributionStats({ validate: false });
    const providers = `${stats.providerCount} attributed providers`;
    const hosts = `${stats.activeHosts} observed source hosts`;
    const surfaces = [
      ['index.html', [`${stats.feedHosts} news and OSINT feed hosts from ${providers} across ${hosts}`]],
      ['docs/about.mdx', [`${stats.feedHosts} news and OSINT feed hosts from ${providers}`, `all ${providers}`]],
      ['ARCHITECTURE.md', [hosts]],
      ['public/llms-full.txt', [`${providers} across ${hosts}`]],
      ['blog-site/src/content/blog/what-is-worldmonitor-real-time-global-intelligence.md', [`${providers} across ${hosts}`]],
      ['api/oauth/authorize.js', [`Intelligence data from ${providers}`, 'Real-time news &amp; events</li>']],
      ['mcp-grant.html', [`Intelligence data from ${providers}`, 'Real-time news &amp; events</li>']],
    ];
    for (const [path, phrases] of surfaces) {
      const text = read(path);
      for (const phrase of phrases) assert.ok(text.includes(phrase), `${path} must state "${phrase}"`);
      // The hand-typed totals these surfaces had drifted to before they were restated.
      assert.doesNotMatch(text, /\b(?:578\+? observed upstream hosts|574 active providers|100\+ global sources)\b/, path);
    }
  });

  it('derives hero proof stats from live registries, not literals', async () => {
    const { getCompleteLayerCatalogKeys } = await import('../src/config/map-layer-definitions.ts');
    const { loadManifest, scanUpstreamHosts, sourceAttributionStats } = await import('../scripts/source-attribution.mjs');
    const facts = readJson('shared/product-facts.generated.json');
    const stats = sourceAttributionStats(scanUpstreamHosts(ROOT), loadManifest(ROOT));
    assert.equal(facts.heroProofStats.mapLayers, getCompleteLayerCatalogKeys('full').length);
    assert.equal(facts.heroProofStats.feeds, stats.feedHosts);
    assert.equal(facts.heroProofStats.providers, stats.providerCount);
    assert.equal(facts.heroProofStats.alertOrigins, 5);
  });

  it('derives depth proof stats from live registries, not literals', async () => {
    // The "Under the hood" band sits under a subhead promising "Every number
    // below is live in the dashboard today" (#7745). Each slot must equal its
    // registry — the same sources build-ai-search.mjs publishes in ai-search.md.
    const { AI_DATA_CENTERS } = await import('../src/config/ai-datacenters.ts');
    const { CHOKEPOINT_REGISTRY } = await import('../src/config/chokepoint-registry.ts');
    const { UNDERSEA_CABLES } = await import('../src/config/geo-map.ts');
    const { getCompleteLayerCatalogKeys } = await import('../src/config/map-layer-definitions.ts');
    const { INTEL_HOTSPOTS } = await import('../shared/geo-data.ts');
    const { PIPELINES } = await import('../shared/pipelines-data.ts');
    const { lngFacilityCount } = await import('../scripts/_storage-facility-registry.mjs');
    const { publishedRankedCountries } = await import('../scripts/build-crawlable-corpus.mjs');
    const { commandPaletteCommandCount } = await import('../scripts/lib/command-palette-count.mjs');
    const facts = readJson('shared/product-facts.generated.json');
    const depth = facts.depthProofStats;
    const stats = computeStats();
    assert.equal(depth.mapLayers, getCompleteLayerCatalogKeys('full').length);
    assert.equal(depth.chokepoints, CHOKEPOINT_REGISTRY.length);
    assert.equal(depth.instabilityCountries, stats.tier1Countries);
    assert.equal(depth.resilienceRanked, publishedRankedCountries(ROOT).ranked);
    assert.equal(depth.submarineCables, UNDERSEA_CABLES.length);
    assert.equal(depth.pipelinesLng, PIPELINES.length + lngFacilityCount());
    assert.match(
      read('public/ai-search.md'),
      new RegExp(`- ${PIPELINES.length + lngFacilityCount()} pipelines and LNG assets`),
    );
    assert.equal(depth.aiDatacenters, AI_DATA_CENTERS.length);
    assert.equal(depth.hotspots, INTEL_HOTSPOTS.length);
    assert.equal(depth.stockExchanges, stats.stockExchangeCount);
    assert.equal(depth.mcpTools, LISTED_TOOL_REGISTRY.length);
    assert.equal(depth.commands, commandPaletteCommandCount());
    assert.equal(
      readJson('pro-test/src/locales/en.json').welcome.depth.s13l,
      '⌘K command definitions',
    );
    assert.equal(depth.languages, stats.locales);
    // Slots whose labels match the hero rail publish the same figures.
    assert.equal(depth.feeds, facts.heroProofStats.feeds);
    assert.equal(depth.providers, facts.heroProofStats.providers);
    assert.equal(depth.alertOrigins, facts.heroProofStats.alertOrigins);
  });

  it('fails closed when the command palette registry cannot be counted', async () => {
    const { commandPaletteCommandCount } = await import('../scripts/lib/command-palette-count.mjs');
    assert.throws(
      () => commandPaletteCommandCount({ source: 'export const UNRELATED = 1;' }),
      /could not isolate the COMMANDS array/,
    );
  });

  it('renders the Under the hood band from generated numerals, not locale adjectives', () => {
    const source = read('pro-test/src/welcome/Depth.tsx');
    assert.match(
      source,
      /import depthProofStats from '\.\.\/generated\/depth-stats\.json';/,
      'the band must render build-time measured numerals',
    );
    assert.doesNotMatch(
      source,
      /s\$\{n\}v/,
      'depth slot values must not be read back out of locale keys',
    );
    assert.match(source, /welcome\.depth\.s1l/, 'slot labels stay localized');
    const depthStats = readJson('pro-test/src/generated/depth-stats.json');
    assert.equal(Object.keys(depthStats).length, 15, 'all 15 band slots must carry a measured value');
    for (const [key, value] of Object.entries(depthStats)) {
      assert.equal(
        Number.isInteger(value) && value > 0,
        true,
        `depth-stats.json slot ${key} must be a positive integer, got ${JSON.stringify(value)}`,
      );
    }
  });
});
