import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { listTrackedApiSourceFiles } from '../scripts/check-edge-function-bundles.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '..');
const apiDir = join(root, 'api');
const apiOauthDir = join(apiDir, 'oauth');
const sharedDir = join(root, 'shared');
const scriptsSharedDir = join(root, 'scripts', 'shared');

const trackedApiSources = listTrackedApiSourceFiles(root);

// Both api-wide guards below register one `it()` PER DISCOVERED FILE, so an
// empty discovery makes them emit zero assertions and this suite reports green
// while checking nothing — a `node:` import smuggled into an edge function
// would ship unnoticed. `git ls-files` exits 0 with empty output whenever the
// pathspec matches nothing, so that is reachable; the previous readdirSync
// implementation threw instead. Fail closed, mirroring the checker's own
// zero-entry guard.
describe('tracked api/ discovery', () => {
  it('finds at least one tracked api/ source', () => {
    assert.ok(
      trackedApiSources.length > 0,
      'listTrackedApiSourceFiles returned nothing — the guards below would pass vacuously',
    );
  });
});

// Legacy JS entrypoints at api/ and api/oauth/ have stricter isolation rules.
const allEdgeFunctions = trackedApiSources
  .filter((file) => file.endsWith('.js'))
  .filter((file) => ['api', 'api/oauth'].includes(dirname(file)))
  .map((file) => ({ name: file.slice('api/'.length), path: join(root, file) }));

// All tracked .js and .ts files under api/ are used for node: built-in checks.
// Note: .ts edge functions are intentionally excluded from the
// module-isolation describe below because Vercel bundles them at build time, so
// imports from '../server/' are valid. The node: built-in check still applies
// regardless of depth, since Vercel Edge Runtime rejects node: imports at runtime.
const allApiFiles = trackedApiSources.map((file) => ({
  name: file.slice('api/'.length),
  path: join(root, file),
}));

describe('scripts/shared/ stays in sync with shared/', () => {
  // Explicit allowlist of runtime files mirrored into scripts/shared/ for
  // Railway `nixpacks-root-scripts` services (whose container root IS scripts/).
  // Keep this list minimal: repo-root scripts, Dockerfiles, browser/edge-only
  // assets, and .d.ts files must NOT be mirrored here. For new code shared
  // with Nixpacks workers, prefer placing the single canonical file directly
  // in scripts/shared/ (matching shared/country-sanctions-signals.mjs).
  const NIXPACKS_MIRRORED_FILES = [
    'ai-tokens.json',
    'article-url.js',
    'brief-claim-rules.js',
    'brief-llm-core.js',
    'china-corporate-disclosure-policy.js',
    'commodities.json',
    'compare-and-delete-script.cjs',
    'correlation-findings-core.d.ts',
    'correlation-findings-core.js',
    'correlation-runtime-mode.js',
    'country-bboxes.json',
    'country-mention.js',
    'country-name-to-iso2.cjs',
    'country-names.json',
    'crawlable-crises.json',
    'crypto.json',
    'defi-tokens.json',
    'diplomacy-keywords.json',
    'entity-extraction-core.js',
    'entity-registry.js',
    'etfs.json',
    'event-triggers.json',
    'food-price-sources.json',
    'gdelt-tension-pairs.json',
    'geo-distance.js',
    'geography.js',
    'grid-disruption-clock.js',
    'grocery-basket.json',
    'gulf.json',
    'hapi-app-identifier.json',
    'hormuz-crisis.js',
    'investigation-domain-core.js',
    'iso2-to-iso3.json',
    'iso2-to-region.json',
    'iso3-to-iso2.json',
    'market-alert-core.js',
    'media-framing.js',
    'military-bases-data.js',
    'military-surge-core.js',
    'news-catalog.json',
    'news-clustering-core.js',
    'oil-trade-windows.js',
    'orbital/country-rollup.js',
    'orbital/coverage.js',
    'orbital/flag-record.js',
    'orbital/land-coast-mask.data.js',
    'orbital/mission-coverage.data.js',
    'orbital/pass-geometry.js',
    'orbital/sensor-profiles.js',
    'orbital/sun.js',
    'orbital/tiers.js',
    'other-tokens.json',
    'outlet-profile.json',
    'physical-divergence-contract.js',
    'physical-divergence-staleness.js',
    'publisher-families.js',
    'publisher-name.js',
    'rss-allowed-domains.json',
    'source-tiers.json',
    'stablecoin-classifier.cjs',
    'stablecoins.json',
    'story-identity.js',
    'syndication.js',
    'text-analysis-core.js',
    'un-to-iso2.json',
    'wgi-indicator-keys.json',
    'wire-reprints.js',
    'world-bank-rpc-cache.js',
  ];
  // Same-name files that are NOT byte-identical mirrors:
  // - country-sanctions-signals.mjs: shared/ is a 1-line re-export of scripts/shared/
  // - wgi-source-provenance.js: scripts/shared/ carries only the producer-side ID helper
  const NON_MIRROR_SAME_NAME = new Set([
    'country-sanctions-signals.mjs',
    'wgi-source-provenance.js',
  ]);
  const allowedMirrors = new Set(NIXPACKS_MIRRORED_FILES);

  const listRelFiles = (dir, prefix = '') => {
    const out = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) out.push(...listRelFiles(join(dir, entry.name), rel));
      else out.push(rel);
    }
    return out;
  };

  for (const file of NIXPACKS_MIRRORED_FILES) {
    it(`scripts/shared/${file} matches shared/${file}`, () => {
      const srcPath = join(scriptsSharedDir, file);
      assert.ok(existsSync(srcPath), `scripts/shared/${file} is missing — run: cp shared/${file} scripts/shared/${file}`);
      const original = readFileSync(join(sharedDir, file), 'utf8');
      const copy = readFileSync(srcPath, 'utf8');
      assert.strictEqual(copy, original, `scripts/shared/${file} is out of sync with shared/${file} — run: cp shared/${file} scripts/shared/${file}`);
    });
  }

  it('no untracked duplicate of shared/ exists in scripts/shared/', () => {
    const sharedSet = new Set(listRelFiles(sharedDir));
    const unexpected = listRelFiles(scriptsSharedDir)
      .filter((rel) => sharedSet.has(rel) && !allowedMirrors.has(rel) && !NON_MIRROR_SAME_NAME.has(rel))
      .sort();
    assert.deepStrictEqual(
      unexpected,
      [],
      `Unregistered duplicate(s) in scripts/shared/ — keep canonical in scripts/shared/ (with a re-export in shared/ if needed) or add to NIXPACKS_MIRRORED_FILES: ${unexpected.join(', ')}`,
    );
  });
});

describe('Edge Function shared helpers resolve', () => {
  it('_rss-allowed-domains.js re-exports shared domain list', async () => {
    const mod = await import(pathToFileURL(join(apiDir, '_rss-allowed-domains.js')).href);
    const domains = mod.default;
    assert.ok(Array.isArray(domains), 'Expected default export to be an array');
    // Content parity, not just a smoke check. api/_rss-allowed-domains.js is a
    // hand-maintained literal mirror of the shared JSON (Vercel edge esbuild
    // cannot import JSON via import attributes, and api/*.js cannot import from
    // ../shared), so this assertion is the only thing stopping it drifting from
    // the source of truth. A domain added to shared/ but missed here 403s in the
    // edge proxy while every other consumer works — the same silent-drift class
    // the scripts/shared/ check above already guards against.
    const shared = JSON.parse(readFileSync(join(sharedDir, 'rss-allowed-domains.json'), 'utf8'));
    assert.deepStrictEqual(
      domains,
      shared,
      'api/_rss-allowed-domains.js is out of sync with shared/rss-allowed-domains.json — ' +
        'update the literal array in api/_rss-allowed-domains.js to match',
    );
  });
});

describe('Edge Function no node: built-ins', () => {
  for (const { name, path } of allApiFiles) {
    it(`${name} does not import node: built-ins (unsupported in Vercel Edge Runtime)`, () => {
      const src = readFileSync(path, 'utf-8');
      const match = src.match(/from\s+['"]node:(\w+)['"]/);
      assert.ok(
        !match,
        `${name}: imports node:${match?.[1]} — Vercel Edge Runtime does not support node: built-in modules. Use an edge-compatible alternative.`,
      );
    });
  }
});

// Vercel's Node runtime compiles each file on its own and loads the result as
// native ESM ("type": "module"), so a relative import must name the file it
// resolves to. An extensionless `../server/_shared/x` bundles fine on Edge and
// runs fine under tsx, then fails at module load in production with
// ERR_MODULE_NOT_FOUND on every request. That is what reverted #7578 (GHSA-887j).
// Walk each Node-runtime route's whole local import graph and require it.
describe('Node-runtime routes load as native ESM', () => {
  const nodeRuntimeRoutes = trackedApiSources
    .filter((file) => ['api', 'api/oauth'].includes(dirname(file)))
    .filter((file) => !/export\s+const\s+config\s*=\s*\{[^}]*\bruntime\s*:\s*['"]edge['"]/.test(readFileSync(join(root, file), 'utf-8')));

  it('finds the Node-runtime routes, so the guard cannot pass vacuously', () => {
    assert.ok(nodeRuntimeRoutes.includes('api/mcp-proxy.ts'), `found: ${nodeRuntimeRoutes.join(', ')}`);
  });

  for (const route of nodeRuntimeRoutes) {
    it(`${route} names the file of every relative import in its graph`, async () => {
      const { build } = await import('esbuild');
      const { metafile } = await build({
        entryPoints: [join(root, route)],
        absWorkingDir: root,
        bundle: true,
        write: false,
        metafile: true,
        platform: 'node',
        format: 'esm',
        packages: 'external',
        logLevel: 'silent',
      });
      const unresolvable = [];
      for (const [file, input] of Object.entries(metafile.inputs)) {
        for (const { original, external } of input.imports) {
          if (!external && original?.startsWith('.') && !/\.(?:m?js|cjs)$/.test(original)) {
            unresolvable.push(`${file}: '${original}'`);
          }
        }
      }
      assert.deepEqual(unresolvable, [], 'give each relative import its .js file name; a .ts source is imported as .js');
    });
  }
});

// AGENTS.md: legacy JS entries share code only through `_*.js` helpers or
// packages. Importing another route entry couples two deployables and bundles
// the whole sibling handler (#8305 briefly had authorize.js import register.js).
describe('Legacy JS entries import only _-prefixed relative modules', () => {
  for (const { name, path } of allEdgeFunctions) {
    it(`${name} imports no sibling route entry`, () => {
      const src = readFileSync(path, 'utf-8');
      const specs = [...src.matchAll(/(?:from|import\()\s*['"](\.[^'"]+)['"]/g)].map((m) => m[1]);
      const routes = specs.filter((spec) => !spec.split('/').pop().startsWith('_'));
      assert.deepEqual(routes, [], `${name}: move shared code into a _-prefixed helper`);
    });
  }
});

// The legacy api/*.js allowlist that previously lived here was replaced by
// api/api-route-exceptions.json + scripts/enforce-sebuf-api-contract.mjs (see
// docs/adding-endpoints.mdx). The new check covers nested paths and .ts files,
// which this block missed.

describe('reverse-geocode Redis write', () => {
  const geocodePath = join(apiDir, 'reverse-geocode.js');

  it('uses ctx.waitUntil for Redis write (non-blocking, survives isolate teardown)', () => {
    const src = readFileSync(geocodePath, 'utf-8');
    assert.ok(
      src.includes('ctx.waitUntil('),
      'reverse-geocode.js: Redis cache write must use ctx.waitUntil() so the response is not blocked by the write',
    );
    assert.ok(
      !src.includes('await fetch(redisUrl'),
      'reverse-geocode.js: Redis write must not be awaited before returning the response',
    );
  });

  it('bounds the Redis write with AbortSignal.timeout', () => {
    const src = readFileSync(geocodePath, 'utf-8');
    assert.ok(
      src.includes('AbortSignal.timeout'),
      'reverse-geocode.js: Redis write must have AbortSignal.timeout to bound slow writes',
    );
  });
});

describe('oauth/authorize.js consent page safety', () => {
  const authorizePath = join(apiOauthDir, 'authorize.js');

  it('uses _js POST body field (not X-Requested-With header) for XHR detection — avoids CORS preflight', () => {
    const src = readFileSync(authorizePath, 'utf-8');
    assert.ok(
      !src.includes("'X-Requested-With'"),
      'authorize.js: must not send X-Requested-With header in fetch — it triggers CORS preflight which fails in WebView. Use _js POST body field instead.',
    );
    assert.ok(
      src.includes("params.get('_js') === '1'"),
      "authorize.js: must detect JS path via params.get('_js') === '1' from POST body.",
    );
  });

  it('allows null origin for WebView compatibility', () => {
    const src = readFileSync(authorizePath, 'utf-8');
    assert.ok(
      src.includes("origin !== 'null'"),
      "authorize.js: origin check must allow the string 'null' (WebView opaque origin). Without this, Connectors UI gets 403.",
    );
  });

  it('consent form includes _js hidden field set by inline script before FormData', () => {
    const src = readFileSync(authorizePath, 'utf-8');
    assert.ok(
      src.includes('name="_js"'),
      'authorize.js: consent form must include <input name="_js"> for JS-path detection.',
    );
    assert.ok(
      src.includes("jf.value='1'"),
      "authorize.js: inline script must set jf.value='1' before building FormData.",
    );
  });

  it('OPTIONS response includes Access-Control-Allow-Headers', () => {
    const src = readFileSync(authorizePath, 'utf-8');
    assert.ok(
      src.includes('Access-Control-Allow-Headers'),
      'authorize.js: OPTIONS response must include Access-Control-Allow-Headers.',
    );
  });
});

describe('api/slack/oauth/start.ts safety', () => {
  const startPath = join(root, 'api', 'slack', 'oauth', 'start.ts');

  it('uses crypto.getRandomValues for CSRF state (not Math.random)', () => {
    const src = readFileSync(startPath, 'utf-8');
    assert.ok(
      src.includes('crypto.getRandomValues'),
      'start.ts: CSRF state must use crypto.getRandomValues — Math.random is predictable and exploitable',
    );
    assert.ok(
      !src.includes('Math.random'),
      'start.ts: must not use Math.random for state generation',
    );
  });

  it('stores state in Upstash with EX TTL via pipeline (atomic)', () => {
    const src = readFileSync(startPath, 'utf-8');
    assert.ok(
      src.includes("'EX'") || src.includes('"EX"'),
      "start.ts: Upstash state entry must include 'EX' TTL to auto-expire unused tokens",
    );
    assert.ok(
      src.includes('/pipeline'),
      'start.ts: must use Upstash pipeline endpoint for atomic state storage',
    );
  });

  it('uses AbortSignal.timeout on Upstash pipeline fetch', () => {
    const src = readFileSync(startPath, 'utf-8');
    assert.ok(
      src.includes('AbortSignal.timeout'),
      'start.ts: Upstash pipeline fetch must have AbortSignal.timeout to prevent hanging edge isolates',
    );
  });

  it('validates bearer token before generating state', () => {
    const src = readFileSync(startPath, 'utf-8');
    // validateBearerToken must appear before getRandomValues
    const validateIdx = src.indexOf('validateBearerToken');
    const randomIdx = src.indexOf('getRandomValues');
    assert.ok(validateIdx !== -1, 'start.ts: must call validateBearerToken');
    assert.ok(randomIdx !== -1, 'start.ts: must call getRandomValues');
    assert.ok(
      validateIdx < randomIdx,
      'start.ts: validateBearerToken must come before getRandomValues — generate state only for authenticated users',
    );
  });
});

describe('api/slack/oauth/callback.ts safety', () => {
  const callbackPath = join(root, 'api', 'slack', 'oauth', 'callback.ts');

  it('posts the success message only to the opener origin stored with the state', () => {
    const src = readFileSync(callbackPath, 'utf-8');
    assert.ok(
      src.includes('postMessage(${msg},${safeJsonInScript(openerOrigin)})'),
      'callback.ts: the connected message carries channel and workspace names, so it must target the ' +
      "opener origin recorded by start (server/_shared/channel-oauth-state.ts), not '*'.",
    );
    assert.ok(
      src.includes("callbackMatchesBrowser('slack', req, oauthState)"),
      'callback.ts: must refuse a callback from a browser that did not call start',
    );
  });

  it('HTML-escapes the error param before embedding in response body (no XSS)', () => {
    const src = readFileSync(callbackPath, 'utf-8');
    assert.ok(
      src.includes('escapeHtml(error)'),
      'callback.ts: error param from Slack redirect must be HTML-escaped before embedding in response body — raw interpolation is a reflected XSS vector',
    );
  });

  it('atomically consumes CSRF state from Upstash (prevents concurrent replay)', () => {
    const src = readFileSync(callbackPath, 'utf-8');
    assert.ok(
      src.includes('upstashGetDel'),
      'callback.ts: must use a single atomic upstashGetDel operation to validate and consume state',
    );
    assert.ok(
      src.includes('/getdel/'),
      'callback.ts: state consumption must use Upstash GETDEL, not separate GET and DEL requests',
    );
    assert.ok(
      !src.includes('/get/') && !src.includes('/del/'),
      'callback.ts: split GET/DEL state consumption permits concurrent replay',
    );
  });

  it('uses AbortSignal.timeout on all Upstash fetches', () => {
    const src = readFileSync(callbackPath, 'utf-8');
    // Both upstashGet and upstashDel must have timeouts — count occurrences
    const timeoutCount = (src.match(/AbortSignal\.timeout/g) ?? []).length;
    assert.ok(
      timeoutCount >= 2,
      `callback.ts: all Upstash fetches must have AbortSignal.timeout — found ${timeoutCount}, expected at least 2 (upstashGet + upstashDel)`,
    );
  });

  it('does not redirect main window to Slack (dead-end fallback removed)', () => {
    const src = readFileSync(callbackPath, 'utf-8');
    assert.ok(
      !src.includes('window.location.href'),
      'callback.ts: must not redirect main window to Slack — without window.opener the user lands on a dead-end page. Show an allow-popups error instead.',
    );
  });
});

describe('vercel.json CSP: Slack OAuth callback has unsafe-inline override', () => {
  const vercelJson = JSON.parse(readFileSync(join(root, 'vercel.json'), 'utf-8'));

  it('vercel.json has a CSP override for /api/slack/oauth/callback allowing unsafe-inline scripts', () => {
    const rule = vercelJson.headers?.find((r) => r.source === '/api/slack/oauth/callback');
    assert.ok(rule, 'vercel.json: missing header rule for /api/slack/oauth/callback — the callback page serves inline JS (postMessage + window.close) which is blocked by the global CSP');
    const csp = rule.headers?.find((h) => h.key === 'Content-Security-Policy');
    assert.ok(csp, 'vercel.json: /api/slack/oauth/callback rule must include a Content-Security-Policy header');
    assert.ok(
      csp.value.includes("'unsafe-inline'"),
      "vercel.json: /api/slack/oauth/callback CSP must include 'unsafe-inline' in script-src — the callback page uses an inline <script> to call postMessage and window.close()",
    );
  });

  it('/api/slack/oauth/callback CSP override appears after the global CSP rule (must override it)', () => {
    const headers = vercelJson.headers ?? [];
    const globalIdx = headers.findIndex((rule) => rule.headers?.some(
      (header) => header.key === 'X-Frame-Options' && header.value === 'SAMEORIGIN',
    ));
    const callbackIdx = headers.findIndex((r) => r.source === '/api/slack/oauth/callback');
    assert.ok(globalIdx !== -1, 'vercel.json: global CSP rule not found');
    assert.ok(callbackIdx !== -1, 'vercel.json: callback CSP override not found');
    assert.ok(
      callbackIdx > globalIdx,
      'vercel.json: /api/slack/oauth/callback CSP override must appear AFTER the global rule — Vercel applies rules in order and the last match wins',
    );
  });
});

describe('Edge Function module isolation', () => {
  for (const { name, path } of allEdgeFunctions) {
    it(`${name} does not import from ../server/ (Edge Functions cannot resolve cross-directory TS)`, () => {
      const src = readFileSync(path, 'utf-8');
      assert.ok(
        !src.includes("from '../server/"),
        `${name}: imports from ../server/ — Vercel Edge Functions cannot resolve cross-directory TS imports. Inline the code or move to a same-directory .js helper.`,
      );
    });

    it(`${name} does not import from ../src/ (Edge Functions cannot resolve TS aliases)`, () => {
      const src = readFileSync(path, 'utf-8');
      assert.ok(
        !src.includes("from '../src/"),
        `${name}: imports from ../src/ — Vercel Edge Functions cannot resolve @/ aliases or cross-directory TS. Inline the code instead.`,
      );
    });
  }
});

// Scenario endpoints (run / status / templates) were migrated from literal-filename
// edge functions to ScenarioService RPCs in PR #3207 commit 7. See
// tests/scenario-handler.test.mjs for the handler-level coverage that preserves
// the security invariants (405/POST guard via sebuf service-config, scenarioId +
// iso2 validation, JOB_ID_RE path-traversal guard, per-IP 10/min rate limit via
// gateway, queue-depth backpressure, AbortSignal.timeout on Redis pipelines).
