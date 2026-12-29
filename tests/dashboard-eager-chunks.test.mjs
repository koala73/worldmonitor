import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { guardBuiltOutput, shouldSkipBuiltOutput } from './_lib/built-output-guard.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const distDir = resolve(repoRoot, 'dist');
const dashboardHtml = resolve(distDir, 'dashboard.html');

function shouldSkipDashboard() {
  return shouldSkipBuiltOutput(dashboardHtml);
}

// Large static config DATA TABLES intentionally kept OFF the eager dashboard
// critical path (#4404 — main.js diet round 2). Each must (a) build as its own
// chunk and (b) NOT appear in dashboard.html modulepreload or be statically
// imported by the main entry chunk. A re-added @/config barrel value re-export
// or a new eager consumer would re-eagerise the table and fail this guard.
//
// Dist-gated: skips when dist/dashboard.html is absent (unless
// WM_EXPECT_BUILT_OUTPUT=1 is set, which makes it fail instead so CI cannot
// silently skip). CI exports WM_EXPECT_BUILT_OUTPUT=1 before `npm run test:data`
// and builds the dashboard first (the step added in #4393).
const DEFERRED_TABLE_CHUNKS = ['tech-geo-data', 'airports-data', 'ai-datacenters-data', 'geo-map-data', 'military-bases-data'];
const DEFERRED_SENTRY_CHUNKS = ['sentry-init', 'sentry'];
// agent-bus-applier + shared/agent-bus-actions pull in zod (~69KB raw). They are
// only reachable through the lazy chat-analyst panel's action handler, so they
// must ship in the chat-analyst graph (agent-bus-actions chunk), NOT eager main.
// Re-adding a static `import { applyAgentBusAction }` to panel-layout would inline
// the subtree (and zod) into main — collapsing this chunk and failing the guard.
const DEFERRED_AGENT_BUS_CHUNKS = ['agent-bus-actions'];
// npm libs only needed by opt-in/non-boot features, lazy-loaded off the eager entry:
//   satellite.es  — satellite.js, loaded by the satellite layer (ensureSatelliteLib)
//   confetti.module — canvas-confetti, loaded on the first milestone celebration
// Re-adding a static `import` of either would re-eagerise it into main and fail this.
const DEFERRED_NPM_LIB_CHUNKS = ['satellite.es', 'confetti.module'];
// Checkout catalog and widget HTML sanitization are needed only after an
// upgrade/custom-widget action. Keep them out of the dashboard's static graph;
// otherwise their shared dependencies rejoin the post-hydration long-task wave.
const DEFERRED_CHECKOUT_CHUNKS = ['products', 'widget-sanitizer'];
// Enrichment SERVICE tail deferred off the eager boot graph (#4486 — service-graph
// split, Phase A). Each runs only AFTER first paint — correlation-engine.run() is
// post-loadAllData fire-and-forget; story-renderer fires on story-modal open — so its
// bytes belong in a lazy chunk, NOT eager main. A re-added static import (App.ts for
// correlation-engine; country-intel/StoryModal for story-renderer) would re-eagerise
// it and fail this guard. correlation-engine gets its name from a manualChunks naming
// rule (dir-index would otherwise emit an ambiguous `index-*.js`); story-renderer
// (single file) names itself.
const DEFERRED_SERVICE_CHUNKS = [
  'correlation-engine',
  'story-renderer',
  'rss',
  'trending-keywords',
  'daily-market-brief',
  'signal-aggregator',
  'military-vessels',
  'cross-module-integration',
];
const DEFERRED_RPC_CLIENT_CHUNKS = [
  'rpc-client-aviation-v1',
  'rpc-client-climate-v1',
  'rpc-client-conflict-v1',
  'rpc-client-consumer-prices-v1',
  'rpc-client-cyber-v1',
  'rpc-client-displacement-v1',
  'rpc-client-economic-v1',
  'rpc-client-forecast-v1',
  'rpc-client-giving-v1',
  'rpc-client-health-v1',
  'rpc-client-infrastructure-v1',
  'rpc-client-intelligence-v1',
  'rpc-client-market-v1',
  'rpc-client-maritime-v1',
  'rpc-client-military-v1',
  'rpc-client-natural-v1',
  'rpc-client-news-v1',
  'rpc-client-orbital-v1',
  'rpc-client-positive-events-v1',
  'rpc-client-prediction-v1',
  'rpc-client-radiation-v1',
  'rpc-client-research-v1',
  'rpc-client-resilience-v1',
  'rpc-client-sanctions-v1',
  'rpc-client-scenario-v1',
  'rpc-client-seismology-v1',
  'rpc-client-supply-chain-v1',
  'rpc-client-thermal-v1',
  'rpc-client-trade-v1',
  'rpc-client-unrest-v1',
  'rpc-client-webcam-v1',
  'rpc-client-wildfire-v1',
];
const GENERATED_RPC_ENDPOINT_MARKERS = [
  '/api/market/v1/list-market-quotes',
  '/api/economic/v1/get-economic-stress',
  '/api/intelligence/v1/get-country-facts',
  '/api/news/v1/summarize-article',
  '/api/research/v1/list-arxiv-papers',
  '/api/conflict/v1/list-acled-events',
];
const MILITARY_BASE_DIRECT_IMPORT_FORBIDDEN = [
  'src/app/country-intel.ts',
  'src/app/search-manager.ts',
  'src/components/DeckGLMap.ts',
  'src/components/GlobeMap.ts',
  'src/components/Map.ts',
  'src/services/related-assets.ts',
];

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function loadDashboardBuild() {
  const html = readFileSync(dashboardHtml, 'utf-8');
  const assetsDir = resolve(distDir, 'assets');
  const assets = existsSync(assetsDir) ? readdirSync(assetsDir) : [];
  const mainFile = assets.find((f) => /^main-[A-Za-z0-9_-]+\.js$/.test(f));
  const mainJs = mainFile ? readFileSync(resolve(assetsDir, mainFile), 'utf-8') : '';
  const modulepreloadHrefs = [...html.matchAll(/<link\b[^>]*>/g)]
    .map((match) => match[0])
    .filter((tag) => /\brel=["']modulepreload["']/.test(tag))
    .map((tag) => tag.match(/\bhref=["']([^"']+)["']/)?.[1])
    .filter(Boolean);
  return { html, assets, mainFile, mainJs, modulepreloadHrefs };
}

function hasModulepreloadForChunk(modulepreloadHrefs, chunk) {
  const escaped = escapeRegExp(chunk);
  const hrefRe = new RegExp(`(?:^|/)assets/${escaped}-[A-Za-z0-9_-]+\\.js$`);
  return modulepreloadHrefs.some((href) => hrefRe.test(href));
}

function getStaticChunkImports(assetsDir, chunkFile) {
  const js = readFileSync(resolve(assetsDir, chunkFile), 'utf-8');
  const imports = new Set();
  for (const match of js.matchAll(/\bfrom\s*"\.\/([^"]+\.js)"/g)) imports.add(match[1]);
  for (const match of js.matchAll(/\bimport\s*"\.\/([^"]+\.js)"/g)) imports.add(match[1]);
  return [...imports];
}

function collectStaticChunkGraph(entryFile) {
  const assetsDir = resolve(distDir, 'assets');
  const seen = new Set();
  const queue = [entryFile];
  while (queue.length > 0) {
    const chunkFile = queue.shift();
    if (!chunkFile || seen.has(chunkFile) || !existsSync(resolve(assetsDir, chunkFile))) continue;
    seen.add(chunkFile);
    for (const imported of getStaticChunkImports(assetsDir, chunkFile)) {
      if (!seen.has(imported)) queue.push(imported);
    }
  }
  return [...seen];
}

function registerDeferredChunkAssertions(chunks, options) {
  const { assets, mainFile, mainJs, modulepreloadHrefs } = loadDashboardBuild();

  for (const chunk of chunks) {
    const escaped = escapeRegExp(chunk);

    it(`${chunk}: built as its own isolated chunk`, () => {
      assert.ok(
        assets.some((f) => f.startsWith(`${chunk}-`) && f.endsWith('.js')),
        options.missingMessage(chunk),
      );
    });

    it(`${chunk}: absent from dashboard.html modulepreload`, () => {
      assert.ok(
        !hasModulepreloadForChunk(modulepreloadHrefs, chunk),
        options.preloadMessage(chunk),
      );
    });

    it(`${chunk}: not statically imported by the main entry chunk`, () => {
      assert.ok(mainFile, 'main-*.js entry chunk should exist in dist/assets');
      const staticImportRe = new RegExp(`(?:from|import)"\\./${escaped}-[A-Za-z0-9_-]+\\.js"`);
      assert.ok(
        !staticImportRe.test(mainJs),
        `${chunk} must not be statically imported by ${mainFile} (dynamic preload-manifest references are fine)`,
      );
    });
  }
}

function guardDashboardBuild() {
  guardBuiltOutput(dashboardHtml);
}

describe('eager chunk budget: lazy-only config data tables stay off the entry', { skip: shouldSkipDashboard() }, () => {
  guardDashboardBuild();
  const html = readFileSync(dashboardHtml, 'utf-8');
  const assetsDir = resolve(distDir, 'assets');
  const assets = existsSync(assetsDir) ? readdirSync(assetsDir) : [];
  const mainFile = assets.find((f) => /^main-[A-Za-z0-9_-]+\.js$/.test(f));
  const mainJs = mainFile ? readFileSync(resolve(assetsDir, mainFile), 'utf-8') : '';

  for (const chunk of DEFERRED_TABLE_CHUNKS) {
    it(`${chunk}: built as its own isolated chunk`, () => {
      assert.ok(
        assets.some((f) => f.startsWith(`${chunk}-`) && f.endsWith('.js')),
        `${chunk}-*.js chunk should exist (manualChunks rule present)`,
      );
    });

    it(`${chunk}: absent from dashboard.html modulepreload`, () => {
      assert.ok(
        !html.includes(chunk),
        `${chunk} must not be eagerly modulepreloaded in dashboard.html — a barrel value re-export or eager consumer re-eagerised it`,
      );
    });

    it(`${chunk}: not statically imported by the main entry chunk`, () => {
      assert.ok(mainFile, 'main-*.js entry chunk should exist in dist/assets');
      // A STATIC import is `from"./<chunk>-hash.js"` / `import"./<chunk>-hash.js"`.
      // The bare filename also appears in Vite's dynamic-import preload manifest
      // (`"assets/<chunk>-hash.js"` inside an array) — that's expected for a lazy
      // chunk and must NOT fail the guard, so match the static-import form only.
      const staticImportRe = new RegExp(`(?:from|import)"\\./${chunk}-[A-Za-z0-9_-]+\\.js"`);
      assert.ok(
        !staticImportRe.test(mainJs),
        `${chunk} must not be statically imported by ${mainFile} (dynamic preload-manifest references are fine)`,
      );
    });
  }
});

describe('eager chunk budget: military base data stays behind its lazy loader', () => {
  it('runtime consumers do not statically import the military-bases data chunk', () => {
    for (const sourcePath of MILITARY_BASE_DIRECT_IMPORT_FORBIDDEN) {
      const src = readFileSync(resolve(repoRoot, sourcePath), 'utf-8');
      assert.ok(
        !src.includes("from '@/config/military-bases'") && !src.includes('from "@/config/military-bases"'),
        `${sourcePath} must use src/services/military-base-config.ts instead of directly importing the base data chunk`,
      );
    }
  });

  it('military surge analysis remains isolated from the broad military fetch catch', () => {
    const src = readFileSync(resolve(repoRoot, 'src/app/data-loader.ts'), 'utf-8');
    const importMatches = src.match(/import\('@\/services\/military-surge'\)/g) ?? [];
    assert.equal(importMatches.length, 1, 'military-surge should be imported only inside the non-fatal helper');
    assert.match(src, /private async runMilitarySurgeAnalysis\(flights: MilitaryFlight\[\]\): Promise<void>/);
    assert.match(src, /\[Intelligence\] Military surge analysis skipped/);
  });
});

describe('eager chunk budget: Sentry stays behind the deferred scheduler', { skip: shouldSkipDashboard() }, () => {
  guardDashboardBuild();
  const html = readFileSync(dashboardHtml, 'utf-8');
  const assetsDir = resolve(distDir, 'assets');
  const assets = existsSync(assetsDir) ? readdirSync(assetsDir) : [];
  const mainFile = assets.find((f) => /^main-[A-Za-z0-9_-]+\.js$/.test(f));
  const mainJs = mainFile ? readFileSync(resolve(assetsDir, mainFile), 'utf-8') : '';

  for (const chunk of DEFERRED_SENTRY_CHUNKS) {
    const chunkFileRe = new RegExp(`^${escapeRegExp(chunk)}-[A-Za-z0-9_-]{8}\\.js$`);
    it(`${chunk}: built as its own isolated chunk`, () => {
      assert.ok(
        assets.some((f) => chunkFileRe.test(f)),
        `${chunk}-*.js chunk should exist (manualChunks rule present)`,
      );
    });

    it(`${chunk}: absent from dashboard.html modulepreload`, () => {
      const modulepreloadRe = new RegExp(`<link\\b[^>]+rel=["']modulepreload["'][^>]+href=["']/assets/${escapeRegExp(chunk)}-[A-Za-z0-9_-]{8}\\.js["']`);
      assert.ok(
        !modulepreloadRe.test(html),
        `${chunk} must not be eagerly modulepreloaded in dashboard.html — Sentry must load through the deferred scheduler`,
      );
    });

    it(`${chunk}: not statically imported by the main entry chunk`, () => {
      assert.ok(mainFile, 'main-*.js entry chunk should exist in dist/assets');
      const staticImportRe = new RegExp(`(?:from|import)"\\./${escapeRegExp(chunk)}-[A-Za-z0-9_-]{8}\\.js"`);
      assert.ok(
        !staticImportRe.test(mainJs),
        `${chunk} must not be statically imported by ${mainFile} (dynamic preload-manifest references are fine)`,
      );
    });
  }
});

describe('eager chunk budget: opt-in npm libs stay off the entry', { skip: shouldSkipDashboard() }, () => {
  guardDashboardBuild();
  registerDeferredChunkAssertions(DEFERRED_NPM_LIB_CHUNKS, {
    missingMessage: (chunk) => `${chunk}-*.js chunk should exist — if missing, the lib was inlined into another chunk by a static import`,
    preloadMessage: (chunk) => `${chunk} must not be eagerly modulepreloaded — it loads on demand`,
  });
});

describe('eager chunk budget: checkout-only code stays off the dashboard entry', { skip: shouldSkipDashboard() }, () => {
  guardDashboardBuild();
  registerDeferredChunkAssertions(DEFERRED_CHECKOUT_CHUNKS, {
    missingMessage: (chunk) => `${chunk}-*.js chunk should exist — checkout/widget work must remain code-split`,
    preloadMessage: (chunk) => `${chunk} must not be eagerly modulepreloaded — it loads only after checkout or widget interaction`,
  });
});

describe('eager chunk budget: agent-bus + zod stay behind the lazy chat-analyst panel', { skip: shouldSkipDashboard() }, () => {
  guardDashboardBuild();
  registerDeferredChunkAssertions(DEFERRED_AGENT_BUS_CHUNKS, {
    missingMessage: (chunk) => `${chunk}-*.js chunk should exist — if it was inlined into main, a static import re-eagerised agent-bus-applier (and zod)`,
    preloadMessage: (chunk) => `${chunk} must not be eagerly modulepreloaded — agent-bus loads through the lazy chat-analyst panel`,
  });
});

describe('eager chunk budget: post-paint enrichment services stay off the entry', { skip: shouldSkipDashboard() }, () => {
  guardDashboardBuild();
  registerDeferredChunkAssertions(DEFERRED_SERVICE_CHUNKS, {
    missingMessage: (chunk) => `${chunk}-*.js chunk should exist — if missing, a static import inlined the service into the entry (correlation-engine: App.ts; story-renderer: country-intel/StoryModal)`,
    preloadMessage: (chunk) => `${chunk} must not be eagerly modulepreloaded — it loads post-first-paint on demand`,
  });
});

describe('eager chunk budget: generated RPC clients stay lazy', { skip: shouldSkipDashboard() }, () => {
  guardDashboardBuild();
  registerDeferredChunkAssertions(DEFERRED_RPC_CLIENT_CHUNKS, {
    missingMessage: (chunk) => `${chunk}-*.js chunk should exist — generated RPC constructors must load through the lazy runtime shim`,
    preloadMessage: (chunk) => `${chunk} must not be eagerly modulepreloaded — RPC constructors load on first RPC call`,
  });

  it('keeps generated RPC client chunks outside the main static dependency graph', () => {
    const { mainFile } = loadDashboardBuild();
    assert.ok(mainFile, 'main-*.js entry chunk should exist in dist/assets');
    const reachableRpcChunks = collectStaticChunkGraph(mainFile).filter((chunk) => /^rpc-client-.*\.js$/.test(chunk));
    assert.deepEqual(
      reachableRpcChunks,
      [],
      'generated RPC chunks must not be reachable through main static imports',
    );
  });

  it('does not eagerly preload or statically import any generated RPC client chunk', () => {
    const { mainFile, mainJs, modulepreloadHrefs } = loadDashboardBuild();
    assert.ok(mainFile, 'main-*.js entry chunk should exist in dist/assets');
    assert.ok(
      !modulepreloadHrefs.some((href) => /(?:^|\/)assets\/rpc-client-[A-Za-z0-9_-]+-[A-Za-z0-9_-]+\.js$/.test(href)),
      'no rpc-client-*.js chunk should be eagerly modulepreloaded by dashboard.html',
    );
    assert.ok(
      !/(?:from|import)"\.\/rpc-client-[A-Za-z0-9_-]+-[A-Za-z0-9_-]+\.js"/.test(mainJs),
      mainFile + ' must not statically import any rpc-client-*.js chunk',
    );
  });

  it('does not inline representative generated RPC method bodies into main', () => {
    const { mainFile, mainJs } = loadDashboardBuild();
    assert.ok(mainFile, 'main-*.js entry chunk should exist in dist/assets');
    for (const endpoint of GENERATED_RPC_ENDPOINT_MARKERS) {
      assert.ok(
        !mainJs.includes(endpoint),
        `${endpoint} generated RPC method body must stay out of ${mainFile}`,
      );
    }
  });
});

describe('country-qualified observations stay outside the dashboard App graph', { skip: shouldSkipDashboard() }, () => {
  guardDashboardBuild();
  it('loads qualified validation and military IO only for the country feature', () => {
    const { assets } = loadDashboardBuild();
    const appFile = assets.find(file => /^App-[A-Za-z0-9_-]+\.js$/.test(file));
    assert.ok(appFile, 'dashboard App chunk must exist');
    const graph = collectStaticChunkGraph(appFile);
    for (const name of ['country-signal-observations', 'country-signal-projection', 'country-qualified-military']) {
      const file = assets.find(asset => asset.startsWith(`${name}-`) && asset.endsWith('.js'));
      assert.ok(file, `${name} must remain an on-demand chunk`);
      assert.ok(!graph.includes(file), `${name} must not be statically reachable from App`);
    }
  });
});

// The map popup ships with every dashboard visit (MapContainer → Map/deck-stack),
// but the satellite-pass engine behind its reservoir and imagery rows runs only
// when someone opens one of those popups. A static import from the popup graph
// put the engine (~57 KB gz) and satellite.js (~12 KB gz) on every landing.
// The markers are string literals that survive minification: one from the pass
// client, one from the object-imagery loader.
const LANDING_GRAPH_ENTRIES = ['App', 'MapContainer', 'Map', 'deck-stack'];
const ORBITAL_ENGINE_MARKERS = [
  'Orbital pass worker did not become ready',
  'radar water-extent summary unavailable',
];

describe('orbital pass engine stays out of the landing map graph', { skip: shouldSkipDashboard() }, () => {
  guardDashboardBuild();
  const { assets } = loadDashboardBuild();
  const assetsDir = resolve(distDir, 'assets');
  const entryFiles = LANDING_GRAPH_ENTRIES
    .map(name => assets.find(file => new RegExp(`^${escapeRegExp(name)}-[A-Za-z0-9_-]+\\.js$`).test(file)))
    .filter(Boolean);
  const landingGraph = [...new Set(entryFiles.flatMap(file => collectStaticChunkGraph(file)))];

  it('finds the landing map entry chunks', () => {
    for (const name of ['App', 'MapContainer', 'Map']) {
      assert.ok(entryFiles.some(file => file.startsWith(`${name}-`)), `${name}-*.js chunk should exist in dist/assets`);
    }
  });

  it('keeps satellite.js out of the static graph', () => {
    const reachable = landingGraph.filter(file => file.startsWith('satellite.es-'));
    assert.deepEqual(reachable, [], 'satellite.es must load only when a pass is computed');
  });

  it('keeps the pass client and imagery loader out of the static graph', () => {
    for (const marker of ORBITAL_ENGINE_MARKERS) {
      const holders = landingGraph.filter(file => readFileSync(resolve(assetsDir, file), 'utf-8').includes(marker));
      assert.deepEqual(holders, [], `"${marker}" must sit in a chunk the map popup imports on demand`);
    }
  });
});

describe('correlation-engine lazy boot failure handling', () => {
  it('keeps the dynamic import locally handled', () => {
    const src = readFileSync(resolve(repoRoot, 'src/App.ts'), 'utf-8');
    const methodStart = src.indexOf('private async loadInitialCorrelationEngine(): Promise<void>');
    assert.notEqual(methodStart, -1, 'App should isolate correlation-engine lazy boot in loadInitialCorrelationEngine');
    const methodEnd = src.indexOf('public async init(', methodStart);
    assert.notEqual(methodEnd, -1, 'loadInitialCorrelationEngine should be declared before init()');
    const method = src.slice(methodStart, methodEnd);

    assert.ok(
      method.includes("await import('@/services/correlation-engine')"),
      'correlation-engine should still load through a dynamic import',
    );
    assert.ok(
      method.includes('} catch (error) {'),
      'correlation-engine lazy boot should catch chunk-load/run failures locally',
    );
    assert.ok(
      method.includes("console.warn('[CorrelationEngine] Initial lazy load/run failed:', error);"),
      'correlation-engine lazy boot failures should be logged for diagnosis',
    );
    assert.ok(
      !src.includes("void import('@/services/correlation-engine').then("),
      'correlation-engine lazy boot must not use an unhandled void import().then() chain',
    );
  });
});
