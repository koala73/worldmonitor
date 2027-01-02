import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { readFileSync as originalReadFileSync, existsSync, readdirSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { tmpdir } from 'node:os';
import { MACHINE_READABLE_URLS } from '../scripts/build-sitemap.mjs';
import { nonDefaultLandingLocales } from '../shared/indexable-landing-locales.ts';
import { dirname, join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';
function readFileSync(path, options) {
  const content = originalReadFileSync(path, options);
  if (typeof content === 'string') {
    return content.replace(/\r\n/g, '\n');
  }
  return content;
}

// Consecutive User-agent lines share one robots.txt group. A blank line, or a
// User-agent line after rules, starts a new group; comments do not end a group.
function parseRobotsGroups(source) {
  const groups = [];
  let current = null;
  for (const raw of source.split('\n')) {
    const line = raw.trim();
    if (line === '') {
      current = null;
      continue;
    }
    if (line.startsWith('#')) continue;
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key === 'user-agent') {
      if (!current || current.rules.length > 0) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
    } else if (current && (key === 'allow' || key === 'disallow')) {
      current.rules.push(`${key}: ${value}`);
    }
  }
  return groups;
}
import { fileURLToPath } from 'node:url';
import {
  guardProBuiltOutput,
  isProBuiltOutputPath,
  shouldSkipProBuiltOutput,
  withoutUnbuiltProPaths,
} from './_lib/pro-built-output.mjs';
import { CACHE_POLICY_HEADER_NAME, isSharedCacheable } from './helpers/shared-cache-policy.mjs';
import {
  CONTENT_CORPUS_PREFIXES,
  discoverContentCorpusPages,
} from '../scripts/discover-content-corpus-pages.mjs';
import { guardBuiltOutput, shouldSkipBuiltOutput } from './_lib/built-output-guard.mjs';
import { AGENT_TEXT_FILES } from '../scripts/cloudflare-cache-rule.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const packageJson = JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf-8'));
const vercelConfig = JSON.parse(readFileSync(resolve(__dirname, '../vercel.json'), 'utf-8'));
const viteConfigSource = readFileSync(resolve(__dirname, '../vite.config.ts'), 'utf-8');
const proViteConfigSource = readFileSync(resolve(__dirname, '../pro-test/vite.config.ts'), 'utf-8');
const playwrightConfigSource = readFileSync(resolve(__dirname, '../playwright.config.ts'), 'utf-8');
const embedE2eSource = readFileSync(resolve(__dirname, '../e2e/embed.spec.ts'), 'utf-8');
const webMcpE2eSource = readFileSync(resolve(__dirname, '../e2e/webmcp.spec.ts'), 'utf-8');
const webMcpCancellationE2eSource = readFileSync(
  resolve(__dirname, '../e2e/helpers/webmcp-cancellation.ts'),
  'utf-8',
);
const testWorkflowSource = readFileSync(resolve(__dirname, '../.github/workflows/test.yml'), 'utf-8');
const sitemapSource = readFileSync(resolve(__dirname, '../public/sitemap-main.xml'), 'utf-8');
const robotsSource = readFileSync(resolve(__dirname, '../public/robots.www.txt'), 'utf-8');
const mainSource = readFileSync(resolve(__dirname, '../src/main.ts'), 'utf-8');
const zodCspSource = readFileSync(resolve(__dirname, '../src/bootstrap/zod-csp.ts'), 'utf-8');
const proIndexCssSource = readFileSync(resolve(__dirname, '../pro-test/src/index.css'), 'utf-8');
const middlewareSource = readFileSync(resolve(__dirname, '../middleware.ts'), 'utf-8');
const dockerfileSource = readFileSync(resolve(__dirname, '../Dockerfile'), 'utf-8');
const dockerNginxSource = readFileSync(resolve(__dirname, '../docker/nginx.conf'), 'utf-8');
const frontendDockerfileSource = readFileSync(resolve(__dirname, '../docker/Dockerfile'), 'utf-8');
const dockerignoreSource = readFileSync(resolve(__dirname, '../.dockerignore'), 'utf-8');
const vercelIgnoreSource = readFileSync(resolve(__dirname, '../scripts/vercel-ignore.sh'), 'utf-8');
const variantDashboardSource = readFileSync(resolve(__dirname, '../src/config/variant-dashboard-html.ts'), 'utf-8');
const SPA_HTML_CACHE_SOURCE = '/((?!api|mcp|a2a|ask|oauth|assets|plugin/assets|blog|docs|country-instability-index|countries|chokepoints|compare|crises|tools|research|reference|changelog|sources|use-cases|accuracy|monitor-the-situation|src|tmp|server|embed|embed\\.html|favico|map-styles|data|textures|pro|sw\\.js|workbox-[a-f0-9]+\\.js|manifest\\.webmanifest|offline\\.html|robots\\.txt|robots\\.www\\.txt|robots\\.variant\\.txt|robots\\.api\\.txt|sitemap\\.xml|sitemap-main\\.xml|schemamap\\.xml|schema-feed\\.jsonl|sandbox|llms\\.txt|llms-full\\.txt|llms\\*\\.txt|openapi\\.yaml|openapi\\.json|plugin\\.json|auth\\.md|pricing\\.md|support\\.md|ai-search\\.md|agents\\.md|developers\\.md|developers/llms\\.txt|mcp-server\\.md|openapi\\.md|sdks\\.md|world-monitor\\.md|api-versioning\\.md|agent\\.txt|\\.well-known|wm-widget-sandbox\\.html|mcp-grant\\.html|mcp-grant|mcp-upgrade\\.html|mcp-upgrade|desktop-sign-in\\.html|desktop-sign-in|.*\\.md$).*)';
const GLOBAL_SECURITY_HEADER_SOURCE = '/((?!docs|embed|embed\\.html|wm-widget-sandbox\\.html).*)';
const APP_ROOT_HOST_PATTERN = '^(?:(?:www|tech|finance|commodity|happy|energy)\\.)?worldmonitor\\.app$';
const WEBMCP_PRODUCTION_HOST_PATTERN = '^(?:www|tech|finance|commodity|happy|energy)\\.worldmonitor\\.app$';
const WEBMCP_PRODUCTION_HOSTS = [
  'www.worldmonitor.app',
  'tech.worldmonitor.app',
  'finance.worldmonitor.app',
  'commodity.worldmonitor.app',
  'happy.worldmonitor.app',
  'energy.worldmonitor.app',
];
const WEBMCP_TRIAL_EXPIRY = 1_806_364_800;
const WEBMCP_TOKEN_RENEWAL_BUFFER_SECONDS = 14 * 24 * 60 * 60;
const WEBMCP_TOKEN_SHA256_BY_HOST = {
  'www.worldmonitor.app': '552d58ed3da1968f39f1576e7d94402079869f7f344d81b78c6bb883129acbc4',
  'tech.worldmonitor.app': '675f2fadcf1999b06566207fd29b71c40300dcb95de2393f369e9671592cda2a',
  'finance.worldmonitor.app': '0c87a1ec606efb59910f4744204c6ee8fff2eb42a418a68cc29f3c1ea801c449',
  'commodity.worldmonitor.app': 'c6ae7f7c91dc7cda5c7143e10ac1fe95ab61c528be8c73c389df0288feaad924',
  'happy.worldmonitor.app': '9c3337b1b80f2050f473ed64943f0d6d135d9c9ca0126b2631cef01fdf97b0da',
  'energy.worldmonitor.app': '49eb184a6eb92c01c868c97620168f8a2881b0106416955b4309512decd7b71f',
};
const GLOBAL_CSP_INLINE_SCRIPT_HTML_FILES = [
  'index.html',
  'settings.html',
  'live-channels.html',
  'mcp-grant.html',
  'desktop-sign-in.html',
  'verify.html',
  'public/offline.html',
  'public/pro/index.html',
  'public/pro/welcome.html',
];
const GLOBAL_CSP_EXTERNAL_SCRIPT_HTML_FILES = [
  'index.html',
  'settings.html',
  'live-channels.html',
  'mcp-grant.html',
  'desktop-sign-in.html',
  'verify.html',
  'public/pro/index.html',
  'public/pro/welcome.html',
];
const STATIC_SCRIPT_NONCE = 'wm-static-bootstrap';
const WEBMCP_PLAYWRIGHT_ENV_KEYS = [
  'WM_REQUIRE_WEBMCP',
  'WM_WEBMCP_PRODUCTION',
  'WM_WEBMCP_PRODUCTION_URL',
  'WM_WEBMCP_DEPLOYED_SHA',
  'WM_WEBMCP_CHROME_CHANNEL',
  'WM_WEBMCP_CHROME_EXECUTABLE_PATH',
];

function probePlaywrightWebMcpEnvironment(overrides = {}) {
  const env = { ...process.env, NODE_NO_WARNINGS: '1' };
  for (const key of WEBMCP_PLAYWRIGHT_ENV_KEYS) delete env[key];
  Object.assign(env, overrides);

  return new Promise((resolvePromise, reject) => {
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        [
          "const { default: config } = await import('./playwright.config.ts');",
          "const chromium = config.projects?.find(({ name }) => name === 'chromium');",
          'console.log(JSON.stringify({',
          '  baseURL: config.use?.baseURL ?? null,',
          '  hasWebServer: Boolean(config.webServer),',
          '  launchArgs: chromium?.use?.launchOptions?.args ?? [],',
          '  testMatch: config.testMatch ?? null,',
          '}));',
        ].join('\n'),
      ],
      {
        cwd: resolve(__dirname, '..'),
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (status) => {
      resolvePromise({ status: status ?? 1, stdout, stderr });
    });
  });
}

const HTML_ENTRY_BROWSER_CACHE = 'public, max-age=0, must-revalidate';
const HTML_ENTRY_EDGE_CACHE = 'public, s-maxage=600, stale-while-revalidate=60';

const getCacheHeaderValue = (sourcePath) => {
  let value = null;
  for (const rule of vercelConfig.headers.filter((entry) => entry.source === sourcePath)) {
    const header = rule.headers?.find((item) => item.key.toLowerCase() === 'cache-control');
    if (header) value = header.value;
  }
  return value;
};

const getHeadersForSource = (sourcePath) => {
  return vercelConfig.headers
    .filter((entry) => entry.source === sourcePath)
    .flatMap((entry) => entry.headers ?? []);
};

// Convert a vercel.json `source` (the path-to-regexp subset used in this file)
// into a RegExp: literal segments, inline regex groups `(...)` kept raw,
// `:name(regex)` custom matchers, and `:name*` catch-all params. Lets tests
// evaluate which rules match a concrete URL instead of only asserting on a
// rule in isolation.
const sourceToRegExp = (source) => {
  let out = '';
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === '(') {
      let depth = 0;
      let j = i;
      for (; j < source.length; j++) {
        if (source[j] === '(') depth++;
        else if (source[j] === ')') {
          depth--;
          if (depth === 0) break;
        }
      }
      out += source.slice(i, j + 1);
      i = j;
    } else if (ch === ':') {
      let j = i + 1;
      while (j < source.length && /[A-Za-z0-9_]/.test(source[j])) j++;
      if (source[j] === '(') {
        // `:name(regex)` custom matcher — drop the name, keep the group.
        let depth = 0;
        let k = j;
        for (; k < source.length; k++) {
          if (source[k] === '(') depth++;
          else if (source[k] === ')') {
            depth--;
            if (depth === 0) break;
          }
        }
        out += source.slice(j, k + 1);
        i = k;
      } else if (source[j] === '*') {
        // Vercel compiles `source` with path-to-regexp in STRICT mode: a `*`
        // param is a run of NON-EMPTY segments and no optional trailing slash
        // is appended. So `/countries/:path*` matches `/countries` and
        // `/countries/japan`, but neither `/countries/` nor `/countries/japan/`
        // — and every crawlable-corpus URL canonicalises to the trailing-slash
        // form. This modelled `(?:/.*)?` until #7530, which matched both forms
        // and kept the corpus cache assertions green while production served
        // Vercel's static default on all 250 corpus routes (see the strict-mode
        // cases in 'vercel.json source matching'). Raw `(.*)` groups are
        // unaffected — they are copied through verbatim above.
        out = out.replace(/\/$/, '');
        out += '(?:/[^/]+)*';
        i = j;
      } else {
        out += '[^/]+';
        i = j - 1;
      }
    } else if (ch === '\\' && i + 1 < source.length) {
      // A backslash already in the source is the author escaping the NEXT
      // character (`(.*)\.json`). Copy both through verbatim. Without this the
      // helper escaped the backslash itself, producing `\\.` — a literal
      // backslash followed by any char — so such a source modelled as matching
      // nothing and every `assert.equal(effectiveHeader(p, k), null)` against it
      // passed vacuously. No source in vercel.json needs it today; the branch
      // exists so the first one that does is not silently green.
      out += source[i] + source[i + 1];
      i += 1;
    } else {
      out += /[.*+?^${}|[\]\\]/.test(ch) ? `\\${ch}` : ch;
    }
  }
  return new RegExp(`^${out}$`);
};

const conditionMatchesRequest = (condition, { host, query = {} }) => {
  if (condition.type === 'host') return new RegExp(condition.value).test(host);
  if (condition.type === 'query') {
    const actual = query[condition.key];
    if (actual === undefined) return false;
    return condition.value === undefined || new RegExp(`^(?:${condition.value})$`).test(actual);
  }
  return false;
};

const firstRedirectFor = ({ host, path, query = {} }) => {
  for (const rule of vercelConfig.redirects) {
    if (!sourceToRegExp(rule.source).test(path)) continue;
    if (!(rule.has ?? []).every((condition) => conditionMatchesRequest(condition, { host, query }))) continue;
    if ((rule.missing ?? []).some((condition) => conditionMatchesRequest(condition, { host, query }))) continue;
    return rule;
  }
  return null;
};

const firstRewriteFor = ({ host, path, query = {} }) => {
  for (const rule of vercelConfig.rewrites) {
    if (!sourceToRegExp(rule.source).test(path)) continue;
    if (!(rule.has ?? []).every((condition) => conditionMatchesRequest(condition, { host, query }))) continue;
    if ((rule.missing ?? []).some((condition) => conditionMatchesRequest(condition, { host, query }))) continue;
    return rule;
  }
  return null;
};

const headerRuleMatchesRequest = (rule, { path, host, query = {} }) => {
  if (!sourceToRegExp(rule.source).test(path)) return false;
  const conditionMatches = (condition) => {
    if (condition.type === 'host') return new RegExp(condition.value).test(host);
    if (condition.type === 'query') {
      const actual = query[condition.key];
      if (actual === undefined) return false;
      return condition.value === undefined || new RegExp(`^(?:${condition.value})$`).test(actual);
    }
    return false;
  };
  return (rule.has ?? []).every(conditionMatches) && !(rule.missing ?? []).some(conditionMatches);
};

// Vercel applies every matching `headers` entry in file order; when several
// set the same header key, the LAST matching rule wins.
const effectiveCacheControl = (path) => {
  let value = null;
  for (const entry of vercelConfig.headers) {
    if (!sourceToRegExp(entry.source).test(path)) continue;
    const header = entry.headers?.find((h) => h.key.toLowerCase() === 'cache-control');
    if (header) value = header.value;
  }
  return value;
};

const effectiveHeader = (path, key) => {
  let value = null;
  for (const entry of vercelConfig.headers) {
    if (!sourceToRegExp(entry.source).test(path)) continue;
    const header = entry.headers?.find((h) => h.key.toLowerCase() === key.toLowerCase());
    if (header) value = header.value;
  }
  return value;
};

const assertPublicHtmlEntryCache = (route) => {
  assert.equal(
    effectiveCacheControl(route),
    HTML_ENTRY_BROWSER_CACHE,
    `${route} must keep a browser-only revalidation policy after all matching rules apply`,
  );
  assert.ok(
    !effectiveCacheControl(route).includes('no-store'),
    'HTML must not set no-store — it disables bfcache',
  );
  assert.doesNotMatch(
    effectiveCacheControl(route),
    /\bs-maxage\b/,
    `${route} Cache-Control must not carry s-maxage; Vercel consumes it and forwards max-age=0 to Cloudflare`,
  );
  assert.equal(
    effectiveHeader(route, 'CDN-Cache-Control'),
    HTML_ENTRY_EDGE_CACHE,
    `${route} must advertise the 600s Cloudflare TTL on CDN-Cache-Control`,
  );
  assert.equal(
    effectiveHeader(route, 'Vercel-CDN-Cache-Control'),
    HTML_ENTRY_EDGE_CACHE,
    `${route} must advertise the 600s Vercel TTL on Vercel-CDN-Cache-Control`,
  );
};

const getHeaderValueForSource = (sourcePath, key) => {
  const headers = getHeadersForSource(sourcePath);
  const header = headers.find((h) => h.key.toLowerCase() === key.toLowerCase());
  return header?.value ?? null;
};

const decodeOriginTrialTokenPayload = (token) => {
  assert.match(token, /^[A-Za-z0-9+/]+={0,2}$/, 'Origin-trial token must be canonical base64');
  assert.equal(token.length % 4, 0, 'Origin-trial token base64 must have complete quanta');
  const bytes = Buffer.from(token, 'base64');
  assert.equal(bytes.toString('base64'), token, 'Origin-trial token must round-trip without ignored bytes');
  assert.equal(bytes[0], 2, 'WebMCP origin-trial tokens must use the expected token version');
  assert.ok(bytes.length >= 69, 'Origin-trial token must contain its signature and payload length');
  const payloadLength = bytes.readUInt32BE(65);
  assert.equal(
    bytes.length,
    69 + payloadLength,
    'Origin-trial token payload length must cover the complete token without trailing bytes',
  );
  return JSON.parse(bytes.subarray(69).toString('utf8'));
};

const getCspDirectiveTokens = (csp, directive) => {
  const directiveSource = csp
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${directive} `));
  const tokens = directiveSource?.slice(directive.length).trim().split(/\s+/).filter(Boolean) ?? [];
  return [...new Set(tokens)].sort();
};

// frame-src is a BOUNDED allowlist, not a closed host list: it legitimately
// carries vendor wildcard subdomains. Pin them, so a NEW wildcard or any
// scheme-wide source is flagged while the known ones stay quiet.
const KNOWN_FRAME_WILDCARDS = [
  'https://*.clerk.accounts.dev',
  'https://*.dodopayments.com',
  'https://*.hs.dodopayments.com',
  'https://*.custom.hs.dodopayments.com',
];
const OPEN_CSP_SOURCES = ['*', 'https:', 'http:', 'data:', 'blob:'];
const findOpenDesktopScriptSources = (tokens) => tokens.filter((token) =>
  token === "'unsafe-inline'" || token === "'unsafe-eval'" ||
  OPEN_CSP_SOURCES.includes(token) ||
  (token.includes('*') && token !== 'https://*.clerk.accounts.dev')
);
// Exported-by-hoisting so the guard's own negative test can drive it directly
// rather than asserting through the real config, which cannot show a widening.
const findOpenFrameSources = (tokens) => tokens.filter((token) => {
  if (KNOWN_FRAME_WILDCARDS.includes(token)) return false;
  // Tokens keep their scheme (`https://*.vercel.app`), so the wildcard test has
  // to run on the host part or it matches nothing at all.
  const host = token.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  return OPEN_CSP_SOURCES.includes(token) || host === '*' || host.startsWith('*.');
});

const hasTrustedStaticNonce = (attributes) => (
  new RegExp(`\\bnonce=["']${STATIC_SCRIPT_NONCE}["']`).test(attributes)
);

const getInlineScriptHashTokens = (htmlSource) => {
  return [...htmlSource.matchAll(/<script\b(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/gi)]
    .filter((match) => !hasTrustedStaticNonce(match[1]))
    .map((match) => match[2])
    .filter((body) => body.trim().length > 0)
    .map((body) => `'sha256-${createHash('sha256').update(body).digest('base64')}'`);
};

const hasCspMeta = (htmlSource) => /<meta\b[^>]+http-equiv=["']Content-Security-Policy["']/i.test(htmlSource);

const getExternalScriptTags = (htmlSource) => {
  return [...htmlSource.matchAll(/<script\b[^>]*\bsrc=["'][^"']+["'][^>]*>/gi)]
    .map((match) => match[0]);
};

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const getVariantHosts = () => {
  const variantMetaSource = readFileSync(resolve(__dirname, '../src/config/variant-meta.ts'), 'utf-8');
  return [...variantMetaSource.matchAll(/url:\s*'https:\/\/([^/']+)\//g)]
    .map((match) => match[1])
    .sort();
};

const getVariantUrls = () => {
  const variantMetaSource = readFileSync(resolve(__dirname, '../src/config/variant-meta.ts'), 'utf-8');
  return Object.fromEntries(
    [...variantMetaSource.matchAll(/\n\s{2}([a-z]+):\s*\{[\s\S]*?url:\s*'([^']+)'/g)]
      .map((match) => [match[1], match[2]])
  );
};


// `sourceToRegExp` is this suite's model of how Vercel compiles a `source`.
// Pin its strict-mode semantics directly: while the model was more permissive
// than Vercel's compiler, every assertion built on it reported a match that
// production did not make, and ~22 dead corpus cache rules shipped unnoticed
// (#7530). Each case below was verified against production before being pinned.
describe('vercel.json source matching', () => {
  it('models a :param* catch-all as non-empty segments with no trailing slash', () => {
    const matches = (path) => sourceToRegExp('/countries/:path*').test(path);
    assert.equal(matches('/countries'), true);
    assert.equal(matches('/countries/japan'), true);
    assert.equal(matches('/countries/japan/kanto'), true);
    // The forms the corpus actually canonicalises to — Vercel does not match
    // these, which is the whole defect.
    assert.equal(matches('/countries/'), false);
    assert.equal(matches('/countries/japan/'), false);
  });

  it('models a raw regex group as matching the empty string and trailing slashes', () => {
    const matches = (path) => sourceToRegExp('/countries/(.*)').test(path);
    // Verified in production against the equivalently shaped `/assets/(.*)`
    // rule: `/assets/` returns the configured immutable cache header, so the
    // group does match empty.
    assert.equal(matches('/countries/'), true);
    assert.equal(matches('/countries/japan/'), true);
    assert.equal(matches('/countries/japan'), true);
    assert.equal(matches('/countries'), false, 'the literal /countries rule covers the bare form');
  });

  // The load-bearing form for the shared-content 308s: a named param with an
  // explicit `.*` pattern behaves like the raw group but keeps the `:match`
  // destination interpolation every other redirect in this file already uses,
  // so no rule depends on `$1` support we have no in-repo evidence for.
  it('models a :name(regex) custom matcher like the equivalent raw group', () => {
    const named = (path) => sourceToRegExp('/countries/:match(.*)').test(path);
    const raw = (path) => sourceToRegExp('/countries/(.*)').test(path);
    for (const path of ['/countries/', '/countries/japan', '/countries/japan/', '/countries']) {
      assert.equal(named(path), raw(path), `${path} must match both forms identically`);
    }
    assert.equal(named('/countries/'), true);
    assert.equal(named('/countries/japan/'), true);
    assert.equal(named('/countries'), false);
  });

  it('models a literal source as exact, with no optional trailing slash', () => {
    assert.equal(sourceToRegExp('/countries').test('/countries'), true);
    assert.equal(sourceToRegExp('/countries').test('/countries/'), false);
    assert.equal(sourceToRegExp('/offline.html').test('/offline.html'), true);
  });
});

// v1 is frozen at its last day; v2 publishes daily (#13158). Both stay served.
for (const version of ['v1', 'v2']) describe(`open data under /data/${version}`, () => {
  it('revalidates versioned open data hourly instead of caching it as immutable', () => {
    assert.equal(effectiveCacheControl(`/data/${version}/chokepoints/latest.json`), 'public, max-age=3600');
  });

  it('keeps open data readable cross-origin', () => {
    assert.equal(effectiveHeader(`/data/${version}/chokepoints/latest.csv`, 'Access-Control-Allow-Origin'), '*');
  });

  it('lets the CDN serve stale open data briefly while it revalidates', () => {
    assert.equal(
      effectiveHeader(`/data/${version}/chokepoints/latest.json`, 'CDN-Cache-Control'),
      'public, s-maxage=3600, stale-while-revalidate=600',
    );
  });

  it('leaves unversioned /data assets immutable', () => {
    assert.equal(effectiveCacheControl('/data/countries-50m.json'), 'public, max-age=31536000, immutable');
  });

  it('sends the bare dataset path to the committed datasheet instead of a 404', () => {
    const datasheet = `/data/${version}/chokepoints/README.md`;
    for (const source of [`/data/${version}/chokepoints`, `/data/${version}/chokepoints/`]) {
      const redirect = vercelConfig.redirects.find((entry) => entry.source === source);
      assert.deepEqual(redirect, { source, destination: datasheet, permanent: false }, `${source} must redirect to the datasheet`);
    }
    assert.ok(readFileSync(resolve(__dirname, `../public${datasheet}`), 'utf-8').length > 0);
    const rewrite = vercelConfig.rewrites.find((entry) => entry.source.startsWith(`/data/${version}/chokepoints/`));
    assert.equal(rewrite.destination, `/api/open-data-chokepoints?version=${version.slice(1)}&file=:file`);
    const [prefix, pattern] = rewrite.source.split(':file');
    assert.equal(
      new RegExp(`^${pattern}$`).test(datasheet.slice(prefix.length)),
      false,
      'the datasheet must stay a static file, not a Redis read',
    );
  });

  const nginxLocation = (prefix) => {
    const match = dockerNginxSource.match(new RegExp(`^ {4}location ${prefix.replace(/\//g, '\\/')} \\{\\n([\\s\\S]*?)^ {4}\\}`, 'm'));
    assert.ok(match, `docker/nginx.conf must declare location ${prefix}`);
    return match[1];
  };

  it(`gives the self-hosted image the same hourly, cross-origin rule for /data/${version}/`, () => {
    const block = nginxLocation(`/data/${version}/`);
    assert.match(block, /add_header Cache-Control "public, max-age=3600";/);
    assert.match(block, /add_header Access-Control-Allow-Origin "\*" always;/);
    assert.match(nginxLocation('/data/'), /add_header Cache-Control "public, max-age=31536000, immutable";/);
  });
});

describe('self-host installer at /install.sh', () => {
  const INSTALLER_SOURCE = 'https://raw.githubusercontent.com/koala73/worldmonitor/main/scripts/install.sh';

  it('serves the repo installer from www.worldmonitor.app without a redirect', () => {
    assert.equal(firstRedirectFor({ host: 'www.worldmonitor.app', path: '/install.sh' }), null);
    assert.equal(firstRewriteFor({ host: 'www.worldmonitor.app', path: '/install.sh' })?.destination, INSTALLER_SOURCE);
  });

  it('proxies a script that exists, with no public/ copy shadowing the rewrite', () => {
    assert.equal(existsSync(resolve(__dirname, '..', 'scripts/install.sh')), true);
    assert.equal(existsSync(resolve(__dirname, '..', 'public/install.sh')), false);
  });

  it('documents the worldmonitor.app URL wherever the one-liner appears', () => {
    for (const file of ['README.md', 'SELF_HOSTING.md', 'scripts/install.sh']) {
      const text = readFileSync(resolve(__dirname, '..', file), 'utf8');
      assert.match(text, /curl -fsSL https:\/\/www\.worldmonitor\.app\/install\.sh \| bash/, file);
      assert.doesNotMatch(text, /raw\.githubusercontent\.com\/koala73\/worldmonitor\/main\/scripts\/install\.sh/, file);
    }
  });
});

describe('crawlable content corpus deployment contracts', () => {
  const staticCorpusPaths = [
    '/countries/ukraine/',
    '/chokepoints/suez-canal/',
    '/research/strait-of-hormuz-transit-report-2026-07/',
    '/crises/ukraine-war/',
    '/tools/natural-hazard-pulse/',
    '/reference/changelog/page/2/',
  ];

  // #6575: the negative-lookahead SPA catch-all is gone. The dashboard
  // document is only served by the explicit /dashboard rewrites plus the
  // enumerated client-side History routes (/stocks, /stocks/:symbol, /story).
  const getSpaFallbackRewrites = () => vercelConfig.rewrites.filter((r) =>
    r.destination === DASHBOARD_HTML_DESTINATION && r.source !== '/dashboard'
  );

  const writeFixturePage = (publicDir, relativePath, head = '') => {
    const target = join(publicDir, relativePath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, '<!doctype html><html><head>' + head + '</head><body>fixture</body></html>');
  };

  it('pins the deploy build command in vercel.json to a script that builds /pro', () => {
    // vercel.json overrides the dashboard's Build Command, which is where this
    // used to live -- invisible to the repo and changeable without a diff. Since
    // #6898 stopped committing public/pro/, a dashboard edit away from a
    // build:pro-chaining script no longer ships a STALE /pro, it ships no /pro:
    // a 404 on www, and the dashboard SPA shell at 200 in the root Docker image.
    //
    // Deliberately resolved through package.json rather than string-matched
    // against 'npm run build:full'. The property that matters is "the deploy
    // builds /pro before Vite copies public/ into dist/", so pointing
    // buildCommand at any other script (build:tech, a bare `vite build`) has to
    // fail here -- a literal comparison would pass anything spelled right and
    // prove nothing about what that script does.
    const buildCommand = vercelConfig.buildCommand;
    assert.equal(
      typeof buildCommand,
      'string',
      'vercel.json must pin buildCommand so the deploy contract lives in the repo, not the dashboard',
    );

    const scriptName = buildCommand.match(
      /^node scripts\/check-crawlable-live-pulse\.mjs && node scripts\/github-stars-snapshot\.mjs && npm run ([\w:-]+)$/,
    )?.[1];
    assert.ok(
      scriptName,
      `vercel.json buildCommand must check live-pulse and star-snapshot freshness before running a package script, got: ${buildCommand}`,
    );

    const script = packageJson.scripts[scriptName];
    assert.ok(script, `vercel.json buildCommand names scripts["${scriptName}"], which does not exist`);
    assert.ok(
      script.includes('npm run build:pro'),
      `the deploy build command (${buildCommand}) must chain build:pro — public/pro/ is gitignored, so nothing else produces /pro`,
    );
    assert.ok(
      script.indexOf('npm run build:pro') < script.indexOf('vite build'),
      `the deploy build command (${buildCommand}) must build /pro before Vite copies public/ into dist/`,
    );
  });

  it('runs content corpus sitemap integration after generated blog pages but before Vite builds', () => {
    // #8604 prepends the country slug generator. api/story.js canonicalises
    // every share stub against api/_country-corpus-slugs.generated.js, which is
    // derived from the same resilience snapshot this builder reads, so the map
    // has to be regenerated in the same step that republishes the pages -- a
    // map that lags the corpus emits a canonical to a slug that 404s. The
    // corpus builder stays the tail of the command, so the ordering assertions
    // below still describe where the pages are produced.
    assert.match(
      packageJson.scripts['build:crawlable-corpus'],
      /^npm run corpus:country-slugs && node --import tsx scripts\/build-crawlable-corpus\.mjs$/
    );
    assert.equal(
      packageJson.scripts['build:sitemap'],
      'node --import tsx scripts/build-sitemap.mjs'
    );

    for (const scriptName of ['build', 'build:full']) {
      const script = packageJson.scripts[scriptName];
      assert.ok(script.includes('npm run build:blog'), scriptName + ' must build the Astro blog first');
      assert.ok(script.includes('npm run build:crawlable-corpus'), scriptName + ' must build the static corpus');
      assert.ok(script.includes('npm run build:sitemap'), scriptName + ' must run root sitemap generation');
      assert.ok(
        script.indexOf('npm run build:blog') < script.indexOf('npm run build:crawlable-corpus'),
        scriptName + ' must build /blog first so existing /blog/glossary remains delegated to the blog sitemap'
      );
      assert.ok(
        script.indexOf('npm run build:crawlable-corpus') < script.indexOf('npm run build:sitemap'),
        scriptName + ' must scan the corpus only after the page generator runs'
      );
      assert.ok(
        script.indexOf('npm run build:sitemap') < script.indexOf('vite build'),
        scriptName + ' must update the public sitemap index and urlset before Vite copies public/ into dist/'
      );
      // public/pro/ is a BUILD PRODUCT, not committed bytes (#6898). Vercel's
      // build command is `npm run build:full`, so if that chain stops running
      // build:pro the deploy ships a dist/ with no /pro at all -- a 404 on the
      // pricing page rather than the stale-bundle class this replaced.
      assert.ok(
        script.includes('npm run build:pro'),
        scriptName + ' must build pro-test -- public/pro/ is gitignored, so nothing else produces /pro'
      );
      // The ordering checks above only prove the STRING is chained. Without this,
      // build:pro could be rewritten to a no-op and every assertion here stays
      // green while the deploy quietly stops producing /pro. Accept either
      // `cd pro-test && npm run build` or `npm --prefix pro-test run build`.
      assert.match(
        packageJson.scripts['build:pro'],
        /(?:cd pro-test\b[\s\S]*npm run build\b|npm --prefix pro-test run build\b)/,
        'build:pro must actually run pro-test\'s build, not just exist as a chained name'
      );
      assert.ok(
        script.indexOf('npm run build:pro') < script.indexOf('vite build'),
        scriptName + ' must build /pro before Vite copies public/ into dist/'
      );
    }

    for (const [name, source] of [
      ['Dockerfile', dockerfileSource],
      ['docker/Dockerfile', frontendDockerfileSource],
    ]) {
      assert.ok(source.includes('npm run build:crawlable-corpus'), name + ' must build the static corpus');
      assert.ok(source.includes('npm run build:sitemap'), name + ' must generate the root sitemap');
      assert.ok(
        source.indexOf('npm run build:crawlable-corpus') < source.indexOf('npm run build:sitemap'),
        name + ' must scan the sitemap only after corpus pages exist'
      );
      assert.ok(
        source.indexOf('npm run build:sitemap') < source.indexOf('npx vite build'),
        name + ' must update the public sitemap index and urlset before Vite copies public/ into dist/'
      );
      // Unlike /blog (deliberately skipped in the images), docker/nginx.conf.template
      // routes `location ^~ /pro` and `/pro/assets/`, so a self-hosted image that
      // never builds pro-test serves a 404 behind a live route.
      assert.ok(
        source.includes('npm run build:pro'),
        name + ' must build pro-test -- nginx.conf.template routes /pro and public/pro/ is gitignored'
      );
      assert.ok(
        source.indexOf('npm run build:pro') < source.indexOf('npx vite build'),
        name + ' must build /pro before Vite copies public/ into dist/'
      );
      assert.ok(
        source.indexOf('node scripts/generate-inventory-facts.mjs') < source.indexOf('npx vite build'),
        name + ' must generate ignored inventory assets in a clean build context before Vite runs',
      );
      // generate-inventory-facts and build-handlers write untracked .js into
      // SOURCE_ROOTS. The corpus step runs the attribution drift gate against
      // those same roots, so it must see the pristine tree (#7435).
      assert.ok(
        source.indexOf('npm run build:crawlable-corpus') < source.indexOf('node scripts/generate-inventory-facts.mjs'),
        name + ' must run the attribution gate before inventory-facts writes untracked JS into api/',
      );
    }
    assert.ok(
      dockerfileSource.indexOf('node scripts/generate-inventory-facts.mjs') < dockerfileSource.indexOf('node docker/build-handlers.mjs'),
      'the self-host image must generate the Edge inventory module before handler bundling',
    );
    assert.ok(
      dockerfileSource.indexOf('npm run build:crawlable-corpus') < dockerfileSource.indexOf('node docker/build-handlers.mjs'),
      'the self-host image must run the attribution gate before build-handlers writes compiled .js into api/',
    );
    assert.match(frontendDockerfileSource, /RUN test -s dist\/product-facts\.json/);
    assert.ok(!packageJson.scripts['build:full'].includes('npm run build:blog &&'), 'build:full must not regenerate inventory facts inside build:blog');
  });

  it('builds frontend assets on the host platform and keeps nginx on the target platform', () => {
    const stages = frontendDockerfileSource.match(/^FROM .+$/gm);
    assert.equal(stages.length, 2);
    assert.match(stages[0], /^FROM --platform=\$BUILDPLATFORM node:.+ AS builder$/);
    assert.match(stages[1], /^FROM nginx:.+ AS runtime$/);
    assert.match(frontendDockerfileSource, /^COPY --from=builder \/app\/dist\/ \.\/$/m);
    assert.doesNotMatch(frontendDockerfileSource, /^COPY --from=builder .*node_modules/m);
  });

  it('builds Vercel when corpus source files change', () => {
    assert.ok(vercelIgnoreSource.includes("'CHANGELOG.md'"));
    assert.ok(vercelIgnoreSource.includes("'docs/snapshots/'"));
    for (const path of [
      'data/telegram-channels.json',
      'docs/docs.json',
      'scripts/shared/',
      ':(exclude)scripts/shared/data-test-durations.json',
      'scripts/build-comparison-pages.mjs',
      'scripts/comparison-page-narratives.mjs',
      'scripts/comparison-shortlist.mjs',
      'scripts/unranked-country-inventory.mjs',
      'scripts/build-use-cases.mjs',
      'scripts/data/use-case-workflows.mjs',
      'scripts/build-accuracy-page.mjs',
      'scripts/build-situation-page.mjs',
      'scripts/situation-page/',
      'scripts/slugify.mjs',
      'scripts/crawlable-sources-page.mjs',
      'scripts/source-origin.mjs',
      'scripts/source-origin.d.mts',
      'scripts/generate-inventory-facts.mjs',
      'scripts/docs-stats.mjs',
      'scripts/source-attribution.mjs',
      'scripts/country-related-links.mjs',
      'scripts/data/country-centroids.json',
      'scripts/related-reading.mjs',
      'scripts/data/related-reading.json',
      'scripts/chokepoint-page-content.mjs',
      'scripts/live-pages/',
      'scripts/build-live-topic-pages.mjs',
      'scripts/data/crisis-editorial.json',
      'scripts/data/search-links/',
      'scripts/search-links.mjs',
      'scripts/lib/search-links.mjs',
      'scripts/lib/main-module.mjs',
      'scripts/check-crawlable-live-pulse.mjs',
      'scripts/github-stars-snapshot.mjs',
    ]) {
      assert.equal(vercelIgnoreSource.split(`'${path}'`).length - 1, 2, `${path} must trigger main and preview builds`);
    }
  });

  it('builds Vercel on main and preview for generated web-input changes', () => {
    const fixture = mkdtempSync(join(tmpdir(), 'wm-vercel-ignore-'));
    try {
      const fixtureEnv = { ...process.env };
      for (const key of ['GIT_COMMON_DIR', 'GIT_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_WORK_TREE']) {
        delete fixtureEnv[key];
      }
      const git = (...args) => execFileSync('git', args, { cwd: fixture, env: fixtureEnv, encoding: 'utf8' });

      git('init', '-q');
      git('config', 'user.email', 'test@example.com');
      git('config', 'user.name', 'Test');
      writeFileSync(join(fixture, 'README.md'), 'base\n');
      git('add', 'README.md');
      git('commit', '-qm', 'base');

      for (const path of [
        'docs/docs.json',
        'scripts/build-comparison-pages.mjs',
      'scripts/comparison-page-narratives.mjs',
      'scripts/comparison-shortlist.mjs',
        'scripts/unranked-country-inventory.mjs',
        'scripts/build-use-cases.mjs',
        'scripts/data/use-case-workflows.mjs',
        'scripts/build-accuracy-page.mjs',
        'scripts/build-situation-page.mjs',
        'scripts/situation-page/sections.mjs',
        'scripts/slugify.mjs',
        'scripts/crawlable-sources-page.mjs',
        'scripts/source-origin.mjs',
        'scripts/source-origin.d.mts',
        'scripts/generate-inventory-facts.mjs',
        'scripts/docs-stats.mjs',
        'scripts/source-attribution.mjs',
        'scripts/country-related-links.mjs',
        'scripts/data/country-centroids.json',
        'scripts/related-reading.mjs',
        'scripts/data/related-reading.json',
        'scripts/chokepoint-page-content.mjs',
        'scripts/live-pages/related-links.mjs',
        'scripts/build-live-topic-pages.mjs',
        'scripts/data/crisis-editorial.json',
        'scripts/data/search-links/countries.json',
        'scripts/search-links.mjs',
        'scripts/lib/search-links.mjs',
        'scripts/lib/main-module.mjs',
      ]) {
        const previous = git('rev-parse', 'HEAD').trim();
        mkdirSync(dirname(join(fixture, path)), { recursive: true });
        writeFileSync(join(fixture, path), `${path}\n`);
        git('add', path);
        git('commit', '-qm', path);
        assert.throws(
          () => execFileSync('/bin/bash', [resolve(__dirname, '../scripts/vercel-ignore.sh')], {
            cwd: fixture,
            env: { ...fixtureEnv, VERCEL_GIT_COMMIT_REF: 'main', VERCEL_GIT_PREVIOUS_SHA: previous },
          }),
          (error) => error?.status === 1,
          `${path} must request a Vercel build`,
        );
        git('update-ref', 'refs/remotes/origin/main', previous);
        assert.throws(
          () => execFileSync('/bin/bash', [resolve(__dirname, '../scripts/vercel-ignore.sh')], {
            cwd: fixture,
            env: { ...fixtureEnv, VERCEL_GIT_COMMIT_REF: 'feature/source-catalog' },
          }),
          (error) => error?.status === 1,
          `${path} must request a Vercel preview build`,
        );
      }
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it('builds the prediction policy merge on main and preview while skipping unrelated scripts and tests', () => {
    const fixture = mkdtempSync(join(tmpdir(), 'wm-vercel-policy-'));
    try {
      const fixtureEnv = { ...process.env };
      for (const key of ['GIT_COMMON_DIR', 'GIT_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_WORK_TREE']) {
        delete fixtureEnv[key];
      }
      const git = (...args) => execFileSync('git', args, { cwd: fixture, env: fixtureEnv, encoding: 'utf8' });
      git('init', '-q');
      git('config', 'user.email', 'test@example.com');
      git('config', 'user.name', 'Test');
      writeFileSync(join(fixture, 'README.md'), 'base\n');
      git('add', 'README.md');
      git('commit', '-qm', 'base');
      const actual = [];
      const expected = [];
      for (const { paths, status } of [
        { paths: ['scripts/shared/prediction-country-language.json', 'tests/prediction-country-index.test.mjs', 'tests/prediction-country-markets-pools.test.mts'], status: 1 },
        { paths: ['scripts/shared/news-catalog.json'], status: 1 },
        { paths: ['data/telegram-channels.json'], status: 1 },
        { paths: ['data/unrelated.json'], status: 0 },
        { paths: ['scripts/shared/story-identity.js'], status: 1 },
        { paths: ['scripts/shared/orbital/pass-geometry.js'], status: 1 },
        { paths: ['scripts/shared/data-test-durations.json'], status: 0 },
        { paths: ['scripts/seed-unrelated.mjs'], status: 0 },
        { paths: ['tests/unrelated.test.mjs'], status: 0 },
      ]) {
        const previous = git('rev-parse', 'HEAD').trim();
        for (const path of paths) {
          mkdirSync(dirname(join(fixture, path)), { recursive: true });
          writeFileSync(join(fixture, path), `${path}\n`);
        }
        git('add', '.');
        git('commit', '-qm', paths.join(', '));
        git('update-ref', 'refs/remotes/origin/main', previous);
        for (const ref of ['main', 'feature/prediction-policy']) {
          const result = spawnSync('/bin/bash', [resolve(__dirname, '../scripts/vercel-ignore.sh')], {
            cwd: fixture,
            env: { ...fixtureEnv, VERCEL_GIT_COMMIT_REF: ref, VERCEL_GIT_PREVIOUS_SHA: previous },
            encoding: 'utf8',
          });
          assert.ifError(result.error);
          actual.push({ paths, ref, status: result.status });
          expected.push({ paths, ref, status });
        }
      }
      assert.deepEqual(actual, expected);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it('builds a deliberate same-commit redeploy on main so rotated env vars reach production (#8216)', () => {
    const fixture = mkdtempSync(join(tmpdir(), 'wm-vercel-redeploy-'));
    try {
      const fixtureEnv = { ...process.env };
      for (const key of ['GIT_COMMON_DIR', 'GIT_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_WORK_TREE']) {
        delete fixtureEnv[key];
      }
      const git = (...args) => execFileSync('git', args, { cwd: fixture, env: fixtureEnv, encoding: 'utf8' });
      git('init', '-q');
      git('config', 'user.email', 'test@example.com');
      git('config', 'user.name', 'Test');
      writeFileSync(join(fixture, 'README.md'), 'base\n');
      git('add', 'README.md');
      git('commit', '-qm', 'base');
      const deployed = git('rev-parse', 'HEAD').trim();
      const run = (previous) => spawnSync('/bin/bash', [resolve(__dirname, '../scripts/vercel-ignore.sh')], {
        cwd: fixture,
        env: { ...fixtureEnv, VERCEL_GIT_COMMIT_REF: 'main', VERCEL_GIT_PREVIOUS_SHA: previous },
        encoding: 'utf8',
      });

      // Vercel sets VERCEL_GIT_PREVIOUS_SHA to the last successful deployment, so it
      // equals HEAD only when that same commit is redeployed after an env change.
      const redeploy = run(deployed);
      assert.ifError(redeploy.error);
      assert.equal(redeploy.status, 1, 'a same-commit redeploy must build');

      mkdirSync(join(fixture, 'scripts'), { recursive: true });
      writeFileSync(join(fixture, 'scripts/seed-unrelated.mjs'), 'seed\n');
      git('add', '.');
      git('commit', '-qm', 'seed only');
      const push = run(deployed);
      assert.ifError(push.error);
      assert.equal(push.status, 0, 'a new commit with no web changes must still skip');
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it('builds a same-commit preview redeploy when the shallow clone has no origin/main', () => {
    const fixture = mkdtempSync(join(tmpdir(), 'wm-vercel-preview-redeploy-'));
    try {
      const fixtureEnv = { ...process.env };
      for (const key of ['GIT_COMMON_DIR', 'GIT_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_WORK_TREE']) {
        delete fixtureEnv[key];
      }
      const git = (...args) => execFileSync('git', args, { cwd: fixture, env: fixtureEnv, encoding: 'utf8' });
      git('init', '-q');
      git('config', 'user.email', 'test@example.com');
      git('config', 'user.name', 'Test');
      writeFileSync(join(fixture, 'README.md'), 'base\n');
      git('add', 'README.md');
      git('commit', '-qm', 'base');
      const deployed = git('rev-parse', 'HEAD').trim();
      const run = (previous) => spawnSync('/bin/bash', [resolve(__dirname, '../scripts/vercel-ignore.sh')], {
        cwd: fixture,
        env: { ...fixtureEnv, VERCEL_GIT_COMMIT_REF: 'feat/env-flag', VERCEL_GIT_PREVIOUS_SHA: previous },
        encoding: 'utf8',
      });

      // Vercel's preview clone has no origin/main, so the script falls back to
      // PREVIOUS_SHA. A redeploy to pick up a preview env var sets it to HEAD.
      const redeploy = run(deployed);
      assert.ifError(redeploy.error);
      assert.equal(redeploy.status, 1, 'a same-commit preview redeploy must build');

      mkdirSync(join(fixture, 'scripts'), { recursive: true });
      writeFileSync(join(fixture, 'scripts/seed-unrelated.mjs'), 'seed\n');
      git('add', '.');
      git('commit', '-qm', 'seed only');
      const push = run(deployed);
      assert.ifError(push.error);
      assert.equal(push.status, 0, 'a new preview commit with no web changes must still skip');
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it('keeps corpus inputs available in Docker build contexts', () => {
    const markdownIgnore = dockerignoreSource.indexOf('*.md');
    const changelogInclude = dockerignoreSource.indexOf('!CHANGELOG.md');
    assert.ok(markdownIgnore >= 0, 'expected the broad markdown ignore rule to be present');
    assert.ok(changelogInclude > markdownIgnore, 'CHANGELOG.md must be re-included after *.md for Docker corpus builds');
  });

  it('keeps local self-hosting credentials out of Docker build contexts', () => {
    const ignoreRules = new Set(
      dockerignoreSource
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#'))
    );

    for (const path of ['docker-compose.override.yml', 'secrets/']) {
      assert.ok(ignoreRules.has(path), `${path} must never enter Docker build contexts or caches`);
    }
  });

  it('marks stock workspaces and their markdown twins noindex without breaking deep links (#7905)', () => {
    for (const path of ['/stocks', '/stocks/', '/stocks.md', '/stocks/AAPL', '/stocks/ZZZZFAKE',
      '/stocks/aapl/', '/stocks/BRK.B', '/stocks/7203.T', '/stocks/AAPL.md', '/stocks/ZZZZFAKE.md']) {
      assert.equal(effectiveHeader(path, 'X-Robots-Tag'), 'noindex, follow', path);
    }
    for (const path of ['/dashboard', '/stocksmith', '/countries/united-states']) {
      assert.equal(effectiveHeader(path, 'X-Robots-Tag'), null, path);
    }
    for (const symbol of ['AAPL', 'ZZZZFAKE', 'BRK.B', '7203.T']) {
      assert.equal(firstRewriteFor({ host: 'www.worldmonitor.app', path: `/stocks/${symbol}` })?.destination, DASHBOARD_HTML_DESTINATION);
    }
  });

  // #8608: the corpus dataset downloads, the OpenAPI/plugin descriptors and the
  // .well-known JSON descriptors are machine-readable files, not pages. They
  // answered 200 with no robots directive, which made them the largest
  // actionable slice of the 2026-09-24 "Crawled - currently not indexed" export
  // (178 of 1,000 sampled rows, 103 of them /countries/<slug>/resilience.json).
  // `noindex, follow` keeps them fetchable, which a robots.txt Disallow would
  // not: every corpus page carries a schema.org DataDownload `contentUrl`
  // pointing at these files, and a disallowed URL is a claim Google is
  // forbidden to verify (#7660).
  it('marks the machine-readable data surface noindex without touching corpus HTML or the AI-citation surface (#8608)', () => {
    const dataHeaderRules = vercelConfig.headers
      .filter(({ source }) => /\.(?:json|ya?ml)$/i.test(source))
      .filter(({ source }) => !source.replaceAll('\\', '').startsWith('/.well-known/'));
    for (const { source, headers } of dataHeaderRules) {
      const robotsTag = headers.find(({ key }) => key.toLowerCase() === 'x-robots-tag');
      assert.equal(robotsTag?.value ?? null, 'noindex, follow', source);
    }

    const dataFiles = [
      // Corpus dataset downloads - scripts/build-crawlable-corpus.mjs.
      '/country-instability-index/cii-ranking.json',
      '/countries/resilience-ranking.json',
      '/countries/iran/resilience.json',
      '/countries/iran/cii.json',
      '/chokepoints/status.json',
      '/chokepoints/strait-of-hormuz/reference.json',
      '/crises/sudan/tracker.json',
      '/accuracy/scorecard.json',
      '/sources/search-index.json',
      '/research/grain-corridor/grain-corridor.json',
      // Service descriptions.
      '/openapi.json',
      '/openapi.yaml',
      '/plugin.json',
      '/docs/api/ForecastService.openapi.yaml',
      '/docs/snapshots/github-stars-2026-09-03.json',
      // Standalone machine JSON outside the corpus families.
      '/product-facts.json',
      '/agent-view.json',
      '/sandbox/index.json',
    ];
    for (const path of dataFiles) {
      assert.equal(effectiveHeader(path, 'X-Robots-Tag'), 'noindex, follow', path);
    }

    for (const prefix of CONTENT_CORPUS_PREFIXES) {
      // Every corpus family, not only the ones shipping a dataset today.
      for (const file of [`/${prefix}/example.json`, `/${prefix}/example/nested.json`]) {
        assert.equal(effectiveHeader(file, 'X-Robots-Tag'), 'noindex, follow', file);
      }
      // The HTML these files hang off must stay indexable. A rule anchored on
      // the prefix rather than the extension would de-index the whole corpus.
      for (const route of [`/${prefix}`, `/${prefix}/`, `/${prefix}/example`, `/${prefix}/example/`]) {
        assert.equal(effectiveHeader(route, 'X-Robots-Tag'), null, route);
      }
    }
    assert.equal(effectiveHeader('/countries/united-states', 'X-Robots-Tag'), null);
    assert.equal(effectiveHeader('/countries/united-states/', 'X-Robots-Tag'), null);

    // Scope item 2 of #8608 deliberately leaves the AI-citation surface alone:
    // it is not established that OAI-SearchBot, PerplexityBot or
    // Claude-SearchBot read `X-Robots-Tag: noindex` as "do not index" rather
    // than "do not cite", so noindex here would risk trading a Search Console
    // count for citability. That stays an owner decision, not a drive-by.
    // `.well-known` is entirely agent-discovery surface, including the JSON.
    // agent-skills/index.json is 17 kB whose `instructions` field is prose
    // written to persuade an agent to call us -- the same citation risk as the
    // SKILL.md files it lists, not inert data. Sorting this surface by file
    // extension would have noindexed the pitch and spared the chapters.
    for (const path of ['/llms.txt', '/llms-full.txt', '/api/llms.txt', '/agents.md', '/developers.md',
      '/pricing.md', '/openapi.md', '/world-monitor.md', '/.well-known/security.txt',
      '/.well-known/agent-skills/check-country-risk/SKILL.md',
      '/.well-known/agent-skills/index.json', '/.well-known/agent-card.json',
      '/.well-known/ai-catalog.json', '/.well-known/mcp/server-card.json']) {
      assert.equal(effectiveHeader(path, 'X-Robots-Tag'), null, path);
    }

    // The matcher must model a pre-escaped dot the way Vercel does. Before
    // #8608 the helper escaped the backslash itself, so `(.*)\\.json` compiled
    // to "backslash then any char" and matched nothing at all - which would
    // have made every null assertion above pass without proving anything.
    assert.ok(sourceToRegExp('/countries/(.*)\\.json').test('/countries/iran/resilience.json'));
    assert.ok(!sourceToRegExp('/countries/(.*)\\.json').test('/countries/iran/resilienceXjson'));
    assert.ok(sourceToRegExp('/countries/(.*).json').test('/countries/iran/resilience.json'));
    assert.ok(!sourceToRegExp('/countries/(.*).json').test('/countries/united-states'));

    // Sitemaps and robots.txt stay plain - a noindex sitemap is simply dropped,
    // and #8608 does not touch them.
    for (const path of ['/robots.txt', '/robots.www.txt', '/sitemap.xml', '/sitemap-main.xml', '/schemamap.xml', '/schema-feed.jsonl']) {
      assert.equal(effectiveHeader(path, 'X-Robots-Tag'), null, path);
    }
  });

  it('serves no SPA fallback for generated corpus paths while keeping real client deep links', () => {
    // #6575: unknown paths must fall through to the filesystem (404), so the
    // only dashboard-serving rewrites left are the explicit client History
    // routes. Corpus HTML keeps resolving as raw static files.
    const fallbacks = getSpaFallbackRewrites();
    assert.deepEqual(
      fallbacks.map((r) => r.source).sort(),
      ['/stocks', '/stocks/:symbol', '/story'],
      'the SPA fallback inventory must stay enumerable — every entry is a real client-side route'
    );

    for (const path of [...staticCorpusPaths, '/blog/glossary/country-instability-index/']) {
      const matched = fallbacks.find((r) => sourceToRegExp(r.source).test(path));
      assert.equal(
        matched,
        undefined,
        path + ' must resolve as raw static HTML, not /dashboard.html'
      );
    }

    assert.equal(firstRewriteFor({ host: 'www.worldmonitor.app', path: '/stocks' })?.destination, DASHBOARD_HTML_DESTINATION);
    assert.equal(firstRewriteFor({ host: 'www.worldmonitor.app', path: '/stocks/AAPL' })?.destination, DASHBOARD_HTML_DESTINATION);
    assert.equal(firstRewriteFor({ host: 'www.worldmonitor.app', path: '/story' })?.destination, DASHBOARD_HTML_DESTINATION);
    assert.equal(firstRewriteFor({ host: 'www.worldmonitor.app', path: '/stocks/foo/bar' }), null);
    assert.equal(firstRedirectFor({ host: 'www.worldmonitor.app', path: '/story/' })?.destination, '/story');
    assert.equal(firstRedirectFor({ host: 'www.worldmonitor.app', path: '/dashboard/' })?.destination, '/dashboard');
    // Unknown garbage used to soft-404 the dashboard through the catch-all.
    assert.equal(firstRewriteFor({ host: 'www.worldmonitor.app', path: '/this-is-not-a-page' }), null);
    assert.equal(firstRewriteFor({ host: 'www.worldmonitor.app', path: '/security' }), null);
  });

  it('serves static corpus HTML with public revalidating cache headers', () => {
    for (const prefix of CONTENT_CORPUS_PREFIXES) {
      const expected = 'public, max-age=3600, must-revalidate';
      assert.equal(getCacheHeaderValue('/' + prefix), expected, '/' + prefix + ' must have a cache policy');
      assert.equal(getCacheHeaderValue('/' + prefix + '/(.*)'), expected, '/' + prefix + '/(.*) must have a cache policy');
      // Both canonical forms. The corpus canonicalises to a trailing slash, so
      // the second is the only one crawlers ever request (#7530).
      assert.equal(effectiveCacheControl('/' + prefix + '/example'), expected, '/' + prefix + '/example must not inherit SPA HTML cache headers');
      assert.equal(effectiveCacheControl('/' + prefix + '/example/'), expected, '/' + prefix + '/example/ must not inherit SPA HTML cache headers');
      assert.equal(effectiveCacheControl('/' + prefix + '/'), expected, '/' + prefix + '/ must not inherit SPA HTML cache headers');
    }
  });

  // A `:path*` source cannot match a trailing-slash URL under Vercel's strict
  // path-to-regexp compilation, so no corpus source may use one: that is the
  // exact shape that left every corpus cache rule inert in production while
  // this suite stayed green (#7530). Production evidence at the time:
  // `/countries/japan/` and `/chokepoints/` both served Vercel's static default
  // `public, max-age=0, must-revalidate`, never the configured max-age=3600,
  // while `/assets/(.*)` — a raw regex group — applied correctly.
  // Scoped to CONTENT_CORPUS_PREFIXES on its first pass, this could not see the
  // same shape surviving on /pro and /docs — `/pro/` was measured in production
  // serving 200 with `public, max-age=0, must-revalidate` where the rule intends
  // `private, no-cache` on an authenticated surface. Sweep EVERY header rule
  // instead, with an explicit allowlist for the sources where the shape is
  // correct because those URLs never carry a trailing slash.
  it('never guards a route with a trailing-slash-blind :param* header source', () => {
    // Mintlify serves /docs/<page> with no trailing slash, so its proxy rewrite
    // is the one place the shape is right. It is a rewrite, not a header rule,
    // and is asserted separately — nothing here should need an exemption.
    const EXEMPT = new Set();
    const blind = vercelConfig.headers
      .map((entry) => entry.source)
      .filter((source) => /:[A-Za-z0-9_]+\*/.test(source) && !EXEMPT.has(source));
    assert.deepEqual(
      blind,
      [],
      'these header sources use a :param* catch-all, which Vercel compiles in strict mode'
        + ' and which therefore never matches the trailing-slash form of the URL',
    );

    // Positive control: the sweep must actually be looking at rules.
    assert.ok(vercelConfig.headers.length > 50, 'expected the header rule set to be non-trivial');
    assert.ok(
      CONTENT_CORPUS_PREFIXES.every((prefix) => vercelConfig.headers.some(
        (entry) => entry.source === `/${prefix}` || entry.source.startsWith(`/${prefix}/`),
      )),
      'every corpus family must still have its own header rule',
    );
  });

  it('applies the /pro and /docs header rules to their trailing-slash forms', () => {
    assert.equal(
      effectiveCacheControl('/pro/'),
      'private, no-cache, must-revalidate',
      '/pro/ is an authenticated surface; a shared cache must not be allowed to store it',
    );
    assert.equal(effectiveCacheControl('/pro/welcome/'), 'private, no-cache, must-revalidate');
    assert.equal(effectiveHeader('/docs/', 'X-Content-Type-Options'), 'nosniff');
    assert.equal(effectiveHeader('/docs/zh/about/', 'X-Content-Type-Options'), 'nosniff');
  });

  it('advertises the edge cache and the RFC 8288 service linkset on every corpus route', () => {
    const linkset = effectiveHeader('/', 'Link');
    assert.match(linkset, /rel="api-catalog"/, 'the homepage linkset is the reference value');
    for (const prefix of CONTENT_CORPUS_PREFIXES) {
      for (const route of [`/${prefix}`, `/${prefix}/`, `/${prefix}/example/`]) {
        assert.equal(
          effectiveHeader(route, 'CDN-Cache-Control'),
          HTML_ENTRY_EDGE_CACHE,
          // Necessary but not sufficient — and this suite has now been the green
          // half of that pair twice in two days, one layer apart:
          //   #7590 (2026-09-03): the `:param*` source never matched the corpus's
          //     trailing-slash URLs, so all ~22 rules were inert at Vercel while
          //     the model here matched both forms and stayed green.
          //   #7659 (2026-09-04): the header was finally reaching production and
          //     Cloudflare still answered DYNAMIC, because a zone cache rule had
          //     already declared the response ineligible — origin headers get no
          //     vote once that happens.
          // The lesson both times: no assertion over vercel.json can see whether a
          // layer downstream honoured it. The live counterpart is the corpus probe
          // in tests/live-api-cache-auth-regression.test.mjs, and the rule itself is
          // scripts/cloudflare-cache-rule.mjs (tests/cloudflare-cache-rule.test.mjs).
          `${route} must advertise the 600s Cloudflare TTL; without it the zone cache rule has no TTL to honour`,
        );
        assert.equal(
          effectiveHeader(route, 'Vercel-CDN-Cache-Control'),
          HTML_ENTRY_EDGE_CACHE,
          `${route} must advertise the 600s Vercel TTL`,
        );
        assert.equal(
          effectiveHeader(route, 'Link'),
          linkset,
          `${route} must carry the same service linkset as the homepage`,
        );
      }
    }
  });

  it('advertises the edge cache on the blog, the proxied docs and the root agent text files (#7747)', () => {
    // The vercel.json half of the pair. The Cloudflare half is
    // scripts/cloudflare-cache-rule.mjs, and tests/cloudflare-cache-rule.test.mjs
    // fails when the two halves cover different surfaces.
    for (const route of ['/blog', '/blog/', '/blog/glossary/ais/', '/blog/rss.xml', '/blog/llms.txt', '/blog/sitemap-index.xml']) {
      assert.equal(effectiveHeader(route, 'CDN-Cache-Control'), HTML_ENTRY_EDGE_CACHE, `${route} must advertise the 600s Cloudflare TTL`);
      assert.equal(effectiveHeader(route, 'Vercel-CDN-Cache-Control'), HTML_ENTRY_EDGE_CACHE, `${route} must advertise the 600s Vercel TTL`);
    }
    // Blog assets keep their own policies: immutable hashed bundles, and the
    // zone's month-long "Blog" rule for OG and post images. A shared 600s TTL
    // would shorten Vercel's cache of the bundles and make the document rule the
    // last writer of edge_ttl for the images.
    for (const route of ['/blog/_astro/index.abc123.js', '/blog/og/post.png', '/blog/images/post.png']) {
      assert.equal(effectiveHeader(route, 'CDN-Cache-Control'), null, `${route} must not inherit the document TTL`);
      assert.equal(effectiveHeader(route, 'Vercel-CDN-Cache-Control'), null, `${route} must not inherit the document TTL`);
    }
    assert.equal(effectiveCacheControl('/blog/_astro/index.abc123.js'), 'public, max-age=31536000, immutable');

    // /docs is a proxy to Mintlify, which negotiates markdown on Accept without
    // a matching Vary and serves RSC flights at the document URL. Cloudflare gets
    // the TTL and keys the negotiating requests out in the zone rule; Vercel's
    // own cache must not store these at all, because it would key HTML and
    // markdown under one URL. Vercel strips Vercel-CDN-Cache-Control before the
    // response leaves, so the browser never sees the no-store.
    for (const route of ['/docs/documentation', '/docs/mcp-overview', '/docs/zh/about/', '/docs/documentation.md', '/docs/sitemap.xml']) {
      assert.equal(effectiveHeader(route, 'CDN-Cache-Control'), HTML_ENTRY_EDGE_CACHE, `${route} must advertise the 600s Cloudflare TTL`);
      assert.equal(effectiveHeader(route, 'Vercel-CDN-Cache-Control'), 'no-store', `${route} must keep Vercel's cache out of the Mintlify proxy`);
      assert.equal(effectiveHeader(route, 'X-Content-Type-Options'), 'nosniff', `${route} must still carry the docs security headers`);
    }
    for (const route of ['/docs/mcp', '/docs/mcp/', '/docs/mcp/session', '/docs/_next/static/chunks/a.js', '/docs/_mintlify/favicons/a.png']) {
      assert.equal(effectiveHeader(route, 'CDN-Cache-Control'), null, `${route} is not a document and must not advertise the TTL`);
      assert.equal(effectiveHeader(route, 'Vercel-CDN-Cache-Control'), null, `${route} is not a document and must not carry a Vercel cache policy`);
    }

    // The sitemaps joined AGENT_TEXT_FILES in #7869 and keep the stricter
    // browser policy they have always had — the crawler that re-fetches a
    // sitemap wants a revalidation, and the shared edge TTL is unaffected.
    const SITEMAPS = new Set(['sitemap.xml', 'sitemap-main.xml']);
    for (const file of AGENT_TEXT_FILES) {
      const route = `/${file}`;
      assert.equal(effectiveHeader(route, 'CDN-Cache-Control'), HTML_ENTRY_EDGE_CACHE, `${route} must advertise the 600s Cloudflare TTL`);
      assert.equal(effectiveHeader(route, 'Vercel-CDN-Cache-Control'), HTML_ENTRY_EDGE_CACHE, `${route} must advertise the 600s Vercel TTL`);
      assert.equal(
        effectiveCacheControl(route),
        SITEMAPS.has(file) ? 'public, max-age=3600, must-revalidate' : 'public, max-age=3600',
        `${route} must keep its browser policy`,
      );
      assert.ok(existsSync(resolve(__dirname, '../public', file)), `${route} must be a static file in public/`);
    }
    // /index.md reaches the origin under its own name and is rewritten to
    // /home.md there; robots.txt is left to the zone bypass on purpose (it is
    // re-fetched rarely and cheap to serve); the nested llms.txt twins are not
    // root files. /schemamap.xml is not in the sitemap index and no crawler is
    // pointed at it.
    for (const route of ['/index.md', '/robots.txt', '/schemamap.xml', '/schema-feed.jsonl', '/api/download.md', '/developers/llms.txt']) {
      assert.equal(effectiveHeader(route, 'CDN-Cache-Control'), null, `${route} must not advertise the document TTL`);
    }
  });

  it('keeps robots.txt advertising root, blog, and Mintlify docs sitemaps', () => {
    assert.match(robotsSource, /^Sitemap: https:\/\/www\.worldmonitor\.app\/sitemap\.xml$/m);
    assert.match(robotsSource, /^Sitemap: https:\/\/www\.worldmonitor\.app\/blog\/sitemap-index\.xml$/m);
    assert.match(robotsSource, /^Sitemap: https:\/\/www\.worldmonitor\.app\/docs\/sitemap\.xml$/m);
  });

  // #7749 gave the sitemaps the Vercel half of the pair and deliberately left
  // the Cloudflare bypass alone. Round 7 then measured both still DYNAMIC under
  // a GET while every other corpus route hit, which is what the half-pair
  // predicts: the bypass rule names /sitemap.xml and .xml is outside
  // Cloudflare's default-cacheable extensions. #7869 completes the pair — the
  // claim lives in scripts/cloudflare-cache-rule.mjs (AGENT_TEXT_FILES).
  it('caches root sitemaps at both shared caches (#7869, supersedes #7749)', () => {
    for (const route of ['/sitemap.xml', '/sitemap-main.xml']) {
      assert.equal(effectiveCacheControl(route), 'public, max-age=3600, must-revalidate');
      assert.equal(effectiveHeader(route, 'Vercel-CDN-Cache-Control'), HTML_ENTRY_EDGE_CACHE);
      assert.equal(effectiveHeader(route, 'CDN-Cache-Control'), HTML_ENTRY_EDGE_CACHE);
    }
  });

  it('keeps the root sitemap generated while delegating blog and docs inventories', () => {
    assert.ok(sitemapSource.includes('Generated by npm run build:sitemap. Do not edit by hand.'));
    assert.ok(!sitemapSource.includes('https://www.worldmonitor.app/blog/'));
    assert.ok(!sitemapSource.includes('https://www.worldmonitor.app/docs/'));
    assert.ok(!sitemapSource.includes('<changefreq>'));
    assert.ok(!sitemapSource.includes('<priority>'));
  });

  it('discovers canonical generated corpus pages and validates changelog pagination links', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'wm-content-corpus-'));
    const publicDir = join(tempRoot, 'public');
    try {
      writeFixturePage(
        publicDir,
        'countries/ukraine/index.html',
        '<link rel="canonical" href="https://www.worldmonitor.app/countries/ukraine/" /><meta name="lastmod" content="2026-07-08" />'
      );
      writeFixturePage(
        publicDir,
        'chokepoints/suez-canal/index.html',
        '<link rel="canonical" href="https://www.worldmonitor.app/chokepoints/suez-canal/" />'
      );
      writeFixturePage(
        publicDir,
        'crises/ukraine-war/index.html',
        '<link rel="canonical" href="https://www.worldmonitor.app/crises/ukraine-war/" />'
      );
      writeFixturePage(
        publicDir,
        'tools/natural-hazard-pulse/index.html',
        '<link rel="canonical" href="https://www.worldmonitor.app/tools/natural-hazard-pulse/" />'
      );
      writeFixturePage(
        publicDir,
        'reference/changelog/index.html',
        '<meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1" /><link rel="canonical" href="https://www.worldmonitor.app/reference/changelog/" /><link rel="next" href="https://www.worldmonitor.app/reference/changelog/page/2/" />'
      );
      writeFixturePage(
        publicDir,
        'reference/changelog/page/2/index.html',
        '<meta name="robots" content="noindex, follow" /><link rel="canonical" href="https://www.worldmonitor.app/reference/changelog/page/2/" /><link rel="prev" href="https://www.worldmonitor.app/reference/changelog/" />'
      );

      const pages = discoverContentCorpusPages({ publicDir });
      const locations = pages.map((page) => page.loc).sort();
      assert.deepEqual(locations, [
        'https://www.worldmonitor.app/reference/changelog/',
        'https://www.worldmonitor.app/chokepoints/suez-canal/',
        'https://www.worldmonitor.app/crises/ukraine-war/',
        'https://www.worldmonitor.app/countries/ukraine/',
        'https://www.worldmonitor.app/tools/natural-hazard-pulse/',
      ].sort());
      assert.ok(
        !locations.some((loc) => loc.includes('/changelog/page/')),
        'paginated changelog URLs must be omitted from the sitemap inventory',
      );

      writeFixturePage(
        publicDir,
        'reference/changelog/page/3/index.html',
        '<meta name="robots" content="noindex, follow" /><link rel="canonical" href="https://www.worldmonitor.app/reference/changelog/page/3/" />'
      );
      assert.throws(
        () => discoverContentCorpusPages({ publicDir }),
        /missing rel="(?:prev|next)" pagination link/
      );
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('rejects noindex changelog pagination whose canonical path does not match the file', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'wm-content-corpus-'));
    const publicDir = join(tempRoot, 'public');
    try {
      writeFixturePage(
        publicDir,
        'reference/changelog/index.html',
        '<meta name="robots" content="index, follow" /><link rel="canonical" href="https://www.worldmonitor.app/reference/changelog/" /><link rel="next" href="https://www.worldmonitor.app/reference/changelog/page/2/" />'
      );
      writeFixturePage(
        publicDir,
        'reference/changelog/page/2/index.html',
        '<meta name="robots" content="noindex, follow" /><link rel="canonical" href="https://www.worldmonitor.app/reference/changelog/page/3/" /><link rel="prev" href="https://www.worldmonitor.app/reference/changelog/" />'
      );

      assert.throws(
        () => discoverContentCorpusPages({ publicDir }),
        /canonical \/reference\/changelog\/page\/3\/ does not match raw static path \/reference\/changelog\/page\/2\//
      );
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

describe('deploy/cache configuration guardrails', () => {
  it('requires revalidation for HTML entry routes on Vercel without disabling bfcache', () => {
    // /mcp-grant added to the negative-lookahead by plan 2026-05-10-001 U3 — apex
    // Pro-MCP consent page must opt out of the SPA catch-all rewrite (it is its
    // own HTML entry registered in vite.config.ts rollupOptions.input).
    //
    // The exclusion uses literal alternation (`mcp-grant\\.html|mcp-grant`)
    // rather than a non-capturing group with `?` quantifier — Vercel's
    // path-to-regexp source-pattern parser rejects `(?:...)` in `source` fields
    // (deploy-fail PR #3646 round-2 review).
    //
    // Stacked-CDN HTML entries keep browser `Cache-Control` at max-age=0
    // (must-revalidate, never no-store — #3993/#4004) and put the 600s TTL on
    // CDN-Cache-Control + Vercel-CDN-Cache-Control. A combined Cache-Control
    // value lets Vercel consume s-maxage and forward max-age=0 to Cloudflare,
    // which then refuses to cache HTML.
    const spaNoCache = getCacheHeaderValue(SPA_HTML_CACHE_SOURCE);
    assert.equal(spaNoCache, 'private, no-cache, must-revalidate');
    assert.ok(!spaNoCache.includes('no-store'), 'HTML must not set no-store — it disables bfcache');
    for (const route of ['/', '/dashboard', '/dashboard.html']) {
      assertPublicHtmlEntryCache(route);
    }
  });

  it('disables caching for the apex /mcp-grant Pro-MCP consent page (both URL forms)', () => {
    // The Pro-MCP consent page is its own HTML entry. Both /mcp-grant (the
    // pretty URL, rewritten to /mcp-grant.html by vercel.json:12) and
    // /mcp-grant.html (the bundle path) must carry no-store. Vercel needs
    // explicit per-source rules — `(?:\\.html)?` quantifiers aren't supported.
    assert.equal(
      getCacheHeaderValue('/mcp-grant'),
      'no-cache, no-store, must-revalidate'
    );
    assert.equal(
      getCacheHeaderValue('/mcp-grant.html'),
      'no-cache, no-store, must-revalidate'
    );
  });

  it('keeps immutable caching for hashed static assets', () => {
    assert.equal(
      getCacheHeaderValue('/assets/(.*)'),
      'public, max-age=31536000, immutable'
    );
  });

  it('serves /pro hashed assets immutable — broader /pro rules must not override', () => {
    // /pro/:path* also matches /pro/assets/*; because the last matching rule
    // wins per header key, the immutable /pro/assets rule has to be ordered
    // AFTER the /pro catch-alls or every hashed chunk (including the ~3MB
    // Clerk bundle) is re-downloaded on each repeat visit.
    assert.equal(
      effectiveCacheControl('/pro/assets/clerk-abc123.js'),
      'public, max-age=31536000, immutable'
    );
    assert.equal(
      effectiveCacheControl('/pro/assets/worldmonitor-7-mar-2026-abc.jpg'),
      'public, max-age=31536000, immutable'
    );
    // HTML entries under /pro keep revalidating.
    assert.equal(effectiveCacheControl('/pro'), 'private, no-cache, must-revalidate');
    assert.equal(effectiveCacheControl('/pro/welcome.html'), 'private, no-cache, must-revalidate');
    // Main-app hashed assets stay immutable end-to-end too.
    assert.equal(
      effectiveCacheControl('/assets/index-abc.js'),
      'public, max-age=31536000, immutable'
    );
  });

  it('serves hashed MCP App plugin chunks immutable while the plugin documents revalidate', () => {
    // A cold MCP App load fetched every plugin chunk again because the HTML
    // catch-all marked /plugin/assets/* private no-cache, so the edge bypassed.
    for (const path of ['/plugin/assets/plugin-abc123.js', '/plugin/assets/plugin-abc123.css', '/plugin/assets/boot-2/plugin-abc123.js']) {
      assert.equal(sourceToRegExp(SPA_HTML_CACHE_SOURCE).test(path), false, `${path} must be excluded from the HTML no-cache catch-all`);
      assert.equal(effectiveCacheControl(path), 'public, max-age=31536000, immutable', path);
      assert.equal(effectiveHeader(path, 'Access-Control-Allow-Origin'), '*', path);
      assert.equal(effectiveHeader(path, 'X-Robots-Tag'), 'noindex', path);
    }
    // The loader fetches these with no-store to pick up each deployment.
    for (const path of ['/plugin/plugin.html', '/plugin/country.html', '/plugin/market.html']) {
      assert.equal(effectiveCacheControl(path), 'private, no-cache, must-revalidate', path);
    }
  });

  it('keeps PWA precache glob free of HTML files', () => {
    assert.match(viteConfigSource, /includeManifestIcons:\s*false/);
    assert.match(
      viteConfigSource,
      /globPatterns:\s*\['assets\/\*\*\/\*\.\{js,css\}'\]/
    );
    assert.match(viteConfigSource, /manifestTransforms:\s*\[dashboardPrecache\.manifestTransform\]/);
  });

  it('routes sourcemap output through the policy that keeps production maps Sentry-only (#7382)', () => {
    assert.match(viteConfigSource, /const emitPublicSourceMaps = shouldEmitPublicSourceMaps\(process\.env\)/);
    assert.match(viteConfigSource, /sourcemap:\s*viteSourcemapSetting\(process\.env\)/);
    assert.match(viteConfigSource, /emitPublicSourceMaps \? \[\] : \[stripPrivateSourceMapsPlugin\(\)\]/);
  });


  it('assigns a stable chunk name to the Clerk SDK', () => {
    assert.match(
      viteConfigSource,
      /if\s*\(\s*id\.includes\('\/@clerk\/clerk-js\/'\)\s*\)\s*\{[^{}]*\breturn 'clerk';\s*\}/
    );
  });

  const swPath = resolve(__dirname, '../dist/sw.js');
  guardBuiltOutput(swPath);
  function readPwaWorker() {
    let manifest;
    let appChunkCache;
    function workboxStub() {} // Used as both a constructor and an ordinary helper.
    const workbox = new Proxy({
      precacheAndRoute(entries) { manifest = entries; },
      ExpirationPlugin: class {
        constructor(options) { Object.assign(this, options); }
      },
      StaleWhileRevalidate: class {
        constructor(options) {
          if (options.cacheName === 'app-chunks') appChunkCache = options;
        }
      },
    }, { get: (target, name) => target[name] ?? workboxStub });
    const define = (_dependencies, factory) => factory(workbox);
    runInNewContext(readFileSync(swPath, 'utf8'), {
      define,
      self: { define, skipWaiting() {}, addEventListener() {} },
      importScripts() {},
    }, { timeout: 5_000 });
    assert.ok(Array.isArray(manifest) && manifest.length > 0, 'generated SW must register a precache');
    return { manifest, appChunkCache };
  }

  function assertPwaPrecache(manifest) {
    // Skew-protected builds precache shell assets as `assets/<file>?dpl=<id>`.
    const urls = Array.from(manifest, ({ url }) => url.replace(/\?dpl=[A-Za-z0-9_-]+$/, ''));
    assert.ok(urls.length <= 32, `PWA precache has ${urls.length} entries; budget is 32`);
    let totalBytes = 0;
    const dist = dirname(swPath);
    for (const url of urls) {
      const path = resolve(dist, url);
      assert.ok(path.startsWith(`${dist}${sep}`), `precache URL escapes dist: ${url}`);
      totalBytes += statSync(path).size;
      assert.doesNotMatch(url, /^(?:pro|blog|textures|trust|research-assets)\//);
      if (!url.startsWith('favico/')) assert.doesNotMatch(url, /\.(?:woff2?|png|svg)$/i);
      assert.doesNotMatch(url, /(?:^|\/)(?:App-|MapContainer-|GlobeMap-|maplibre-|protomaps-|deck-stack-|h3-js-|UnifiedSettings-|settings-window-|checkout-|rpc-client-|panel-support-|panels-(?:economy|markets|risk|energy|defense|news|intel)-)/, `Optional chunk must stay out of precache: ${url}`);
      if (/\.html$/.test(url)) assert.equal(url, 'offline.html');
    }
    assert.ok(totalBytes <= 2 * 1024 * 1024, `PWA precache is ${totalBytes} bytes; budget is 2 MiB`);
    for (const url of ['offline.html', 'manifest.webmanifest', 'favico/favicon.ico', 'favico/apple-touch-icon.png', 'favico/favicon-32x32.png']) {
      assert.ok(urls.includes(url), `missing required precache file: ${url}`);
    }
    assert.ok(urls.some((url) => /^assets\/main-.*\.js$/.test(url)), 'dashboard entry is missing');
  }

  it('bounds the generated PWA precache and excludes optional/off-page assets (#5373)', {
    skip: shouldSkipBuiltOutput(swPath),
  }, () => {
    assertPwaPrecache(readPwaWorker().manifest);
  });

  it('keeps enough runtime-cache capacity for the emitted JS/CSS build (#5373)', {
    skip: shouldSkipBuiltOutput(swPath),
  }, () => {
    const { appChunkCache } = readPwaWorker();
    assert.ok(appChunkCache, 'generated SW must register the app chunk runtime cache');
    const expiration = appChunkCache.plugins.find((plugin) => Number.isFinite(plugin.maxEntries));
    assert.ok(expiration, 'app chunk runtime cache must have bounded capacity');
    // Counting every chunk is conservative: shell and locale routes own some of them.
    const assets = readdirSync(resolve(dirname(swPath), 'assets')).filter((name) => /\.(?:js|css)$/i.test(name));
    assert.ok(expiration.maxEntries >= assets.length,
      `Runtime cache holds ${expiration.maxEntries} entries but the build emits ${assets.length} JS/CSS files; normal use can evict the app entry`);
  });

  it('rejects forbidden map and panel chunks even when they fit the precache budgets (#5373)', {
    skip: shouldSkipBuiltOutput(swPath),
  }, () => {
    const { manifest } = readPwaWorker();
    const dist = dirname(swPath);
    const assets = readdirSync(resolve(dist, 'assets'));
    for (const prefix of [
      'protomaps-', 'h3-js-', 'UnifiedSettings-', 'settings-window-', 'checkout-',
      'panel-support-', 'panels-news-', 'panels-intel-',
    ]) {
      const asset = assets.find((name) => name.startsWith(prefix) && name.endsWith('.js'));
      assert.ok(asset, `missing built chunk for negative test: ${prefix}`);
      const polluted = [...manifest, { url: `assets/${asset}`, revision: null }];
      assert.ok(polluted.length <= 32, 'negative test must stay within the entry budget');
      const bytes = polluted.reduce((sum, { url }) => sum + statSync(resolve(dist, url.split('?', 1)[0])).size, 0);
      assert.ok(bytes <= 2 * 1024 * 1024, 'negative test must stay within the byte budget');
      assert.throws(() => assertPwaPrecache(polluted), /Optional chunk must stay out of precache/);
    }
  });

  it('explicitly disables navigateFallback when HTML is not precached', () => {
    assert.match(viteConfigSource, /navigateFallback:\s*null/);
    assert.doesNotMatch(viteConfigSource, /navigateFallbackDenylist:\s*\[/);
  });

  it('delegates navigation requests to the SW script with an offline fallback', () => {
    // Navigations are handled by public/sw-navigation.js: network-first with
    // NO cache write (a cached index.html outlives its hashed chunks across
    // deploys -> blank offline reloads), falling back to the precached
    // offline.html when the network is unreachable.
    assert.match(viteConfigSource, /importScripts:\s*\[[^\]]*'\/sw-navigation\.js'/);
    assert.doesNotMatch(viteConfigSource, /html-navigation/);
    const navScript = readFileSync(resolve(__dirname, '../public/sw-navigation.js'), 'utf-8');
    assert.match(navScript, /request\.mode !== 'navigate'/);
    assert.match(navScript, /OFFLINE_URL = '\/offline\.html'/);
    assert.match(navScript, /caches\.match\(OFFLINE_URL/);
  });

  it('contains variant-specific metadata fields used by html replacement and manifest', () => {
    const variantMetaSource = readFileSync(resolve(__dirname, '../src/config/variant-meta.ts'), 'utf-8');
    assert.match(variantMetaSource, /shortName:\s*'/);
    assert.match(variantMetaSource, /subject:\s*'/);
    assert.match(variantMetaSource, /classification:\s*'/);
    assert.match(variantMetaSource, /categories:\s*\[/);
    assert.match(
      viteConfigSource,
      /\.replace\(\/<meta name="subject" content="\.\*\?" \\\/>\/,\s*`<meta name="subject"/
    );
    assert.match(
      viteConfigSource,
      /\.replace\(\/<meta name="classification" content="\.\*\?" \\\/>\/,\s*`<meta name="classification"/
    );
  });
});

const DASHBOARD_HTML_DESTINATION = '/dashboard.html';

// Root marketing landing page — a second HTML entry in the pro-test bundle
// (vite rollupOptions.input), served from public/pro/welcome.html on the full
// site and app variant roots. Variant dashboards live at /dashboard so the root
// welcome route is consistent across worldmonitor.app, finance.worldmonitor.app,
// tech.worldmonitor.app, commodity.worldmonitor.app, happy.worldmonitor.app, and
// energy.worldmonitor.app.
// The dashboard source template remains index.html, but the web build renames
// its output to dashboard.html so Vercel's filesystem cannot shadow the /
// rewrite. /welcome and /index.html redirect to root so crawlers and humans do
// not see duplicate landing URLs.
// Both affiliate param names, in URL position. Mirrors REFERRAL_PARAM_NAMES in
// src/services/referral-capture.ts — a CTA spelled with either one is captured
// as an affiliate code and forwarded to Dodo.
const AFFILIATE_PARAM_IN_URL = /[?&](?:ref|wm_referral)=/;
// Dashboard-bound CTAs, in the shapes the welcome sections use: the
// DASHBOARD_PATH constant (bare or interpolated) and an absolute variant-host
// URL. The capture is the tail AFTER the path, so an untagged CTA matches with
// an empty capture and a tagged one exposes its query — matching only on `?`
// would make the scan silently skip every CTA the moment tagging stops.
// The tail includes a quoted concatenation (`DASHBOARD_PATH + '?utm_source=…'`).
// Stopping at the space left that tail empty, so the CTA still counted as clean.
const DASHBOARD_CTA = /href[=:]\s*[{`'"]*(?:\$\{DASHBOARD_PATH\}|DASHBOARD_PATH|https:\/\/[a-z]+\.worldmonitor\.app\/dashboard)((?:[^`'"\s,}]|\s*\+\s*['"][^'"]*['"])*)/g;
const INDEX_NOISE_IN_HREF = /href\s*[:=]\s*["'`][^"'`]*[?&](?:utm_[a-z0-9_]+|ref|wm_referral)=/i;

// The strip prerenders news links exactly as each publisher's feed supplies
// them, and some carry utm_* or ref. Neither our middleware nor the affiliate
// capture reads another site's URL, so only same-site URLs are held to those
// bans. Only a URL that opens a quoted value is dropped, so one nested in a
// same-site query stays in the scan, as does one with an interpolated host.
function withoutExternalUrls(source) {
  return source.replace(/(?<=["'`])https?:\/\/([a-z0-9.-]+)[/?#][^\s"'`<>\\]*/gi, (url, host) =>
    /(^|\.)worldmonitor\.app\.?$/i.test(host) ? url : '');
}

function readWelcomeSources() {
  const welcomeDir = resolve(__dirname, '../pro-test/src/welcome');
  const files = readdirSync(welcomeDir).filter((file) => file.endsWith('.tsx'));
  assert.ok(files.length > 0, 'expected welcome section sources to scan');
  return files.map((file) => [file, readFileSync(resolve(welcomeDir, file), 'utf-8')]);
}

function readGeneratedWelcomeAsset(generatedWelcomeHtml) {
  const welcomeAssetPath = generatedWelcomeHtml.match(/src="\/pro\/(assets\/welcome-[^"]+\.js)"/)?.[1];
  assert.ok(welcomeAssetPath, 'generated welcome HTML must reference a hashed welcome JS entry');
  return readFileSync(resolve(__dirname, '../public/pro', welcomeAssetPath), 'utf-8');
}

describe('welcome landing page routing', () => {
  // Cases below read the prerendered public/pro/ pages, built by
  // `npm run build:pro` rather than committed (#6898): they skip in an
  // unbuilt checkout and this fails the suite when CI says it built them.
  guardProBuiltOutput();
  // A `/` rewrite gated on a query condition (e.g. /?mode=agent →
  // /agent-view.json) never matches a plain navigation, so the app-root
  // welcome rewrite is the first `/` rule WITHOUT a query condition.
  const getRootRewrite = () =>
    vercelConfig.rewrites.find(
      (r) => r.source === '/' && !(r.has ?? []).some((condition) => condition.type === 'query')
    );
  // #6575: with the SPA catch-all removed, a host that matches no `/` rule
  // falls through to the filesystem — there is no public/index.* (#4825), so
  // the result is a real 404, not the dashboard document.
  const rootDestinationForHost = (host) => {
    const rewrite = getRootRewrite();
    assert.ok(rewrite, 'expected a rewrite for /');
    const hostCondition = rewrite.has?.find((condition) => condition.type === 'host');
    if (!hostCondition || new RegExp(hostCondition.value).test(host)) return rewrite.destination;
    return null;
  };

  it('declares / as the app-root welcome rewrite after moving dashboard HTML off root index', () => {
    const rewrite = getRootRewrite();
    assert.ok(rewrite, 'expected a rewrite for /');
    assert.equal(rewrite.destination, '/pro/welcome.html');
    assert.deepEqual(rewrite.has, [
      { type: 'host', value: '^(?:www\\.)?worldmonitor\\.app$' },
    ]);
  });

  // #4825: public/index.md became Vercel's DIRECTORY INDEX for `/` — filesystem
  // resolution beats the `/` → /pro/welcome.html rewrite, so the apex homepage
  // served raw text/markdown to browsers. No `index.*` file may exist in public/;
  // the markdown homepage twin is built at public/pro/home.md and keeps its scored URL
  // through the /index.md rewrite below.
  it('keeps public/ free of index.* files so filesystem resolution cannot hijack the / rewrite', () => {
    const publicDir = resolve(__dirname, '../public');
    const offenders = readdirSync(publicDir).filter((f) => /^index\./i.test(f));
    assert.deepEqual(offenders, [], `public/${offenders[0] ?? ''} would shadow the / welcome rewrite as a directory index`);
  });

  it('serves the complete built markdown homepage at /index.md', () => {
    if (!shouldSkipProBuiltOutput()) {
      assert.ok(existsSync(resolve(__dirname, '../public/pro/home.md')), 'expected built public/pro/home.md');
    }
    const rewrite = vercelConfig.rewrites.find((r) => r.source === '/index.md');
    assert.ok(rewrite, 'expected a rewrite for /index.md');
    assert.equal(rewrite.destination, '/pro/home.md');
    // #6575: the SPA catch-all this ordering guarded is gone; /index.md only
    // needs its own explicit rewrite to win over filesystem resolution.
    assert.equal(vercelConfig.rewrites.filter((r) => r.source === '/index.md').length, 1);
  });

  it('routes app roots to welcome; unknown-host and variant roots never soft-404 the dashboard', () => {
    assert.equal(rootDestinationForHost('worldmonitor.app'), '/pro/welcome.html');
    assert.equal(rootDestinationForHost('www.worldmonitor.app'), '/pro/welcome.html');
    // #6575: a host outside the product family gets a real 404 at /.
    assert.equal(rootDestinationForHost('worldmonitor.app.evil.example'), null);

    const variantHosts = getVariantHosts().filter((host) => host !== 'www.worldmonitor.app');
    for (const host of variantHosts) {
      const redirect = firstRedirectFor({ host, path: '/' });
      assert.equal(redirect?.destination, '/dashboard', `${host}/ must 308 to /dashboard in production`);
      assert.equal(rootDestinationForHost(host), null, `${host}/ must not also match the www welcome rewrite`);
    }
  });

  it('opens deployment and branch preview roots through the dashboard route', () => {
    for (const host of [
      'worldmonitor-h0zk88n4l-eliewm.vercel.app',
      'worldmonitor-git-perf-defer-dashboard-app-eliewm.vercel.app',
    ]) {
      const redirect = firstRedirectFor({ host, path: '/' });
      assert.equal(redirect?.destination, '/dashboard');
      assert.equal(redirect.permanent, false);
      assert.equal(firstRewriteFor({ host, path: redirect.destination })?.destination, DASHBOARD_HTML_DESTINATION);
      assert.equal(firstRedirectFor({ host, path: '/', query: { mode: 'agent' } }), null);
      assert.equal(firstRewriteFor({ host, path: '/', query: { mode: 'agent' } })?.destination, '/agent-view.json');
    }
  });

  it('keeps preview root routing off production homepages, unknown pages, and lookalike hosts', () => {
    for (const host of ['worldmonitor.app', 'www.worldmonitor.app', 'example.com', 'preview.vercel.app.evil.example']) {
      assert.equal(firstRedirectFor({ host, path: '/' }), null);
    }
    assert.equal(firstRedirectFor({ host: 'preview.vercel.app', path: '/missing-page' }), null);
  });

  it('keeps variant canonicals aligned with the /dashboard routing strategy', () => {
    const variantUrls = getVariantUrls();
    assert.equal(variantUrls.full, 'https://www.worldmonitor.app/dashboard');

    const nonFullUrls = Object.entries(variantUrls).filter(([variant]) => variant !== 'full');
    assert.ok(nonFullUrls.length >= 5, 'expected non-full variant metadata entries');
    for (const [variant, url] of nonFullUrls) {
      assert.equal(
        new URL(url).pathname,
        '/dashboard',
        `${variant} canonical must point at /dashboard while the root serves welcome`
      );
    }
  });

  it('redirects legacy root map-state deep links to /dashboard before welcome routing', () => {
    assert.match(
      middlewareSource,
      /LEGACY_DASHBOARD_ROOT_QUERY_KEYS = \['lat', 'lon', 'zoom', 'view', 'timeRange', 'layers', 'c', 'country', 'chokepoint'\]/,
      'middleware must list dashboard URL-state params that bypass the root welcome page',
    );
    assert.match(
      middlewareSource,
      /path === '\/' && hasLegacyDashboardRootState\(url\.searchParams\)/,
      'middleware must detect legacy dashboard state on root requests',
    );
    assert.match(
      middlewareSource,
      /dashboardUrl\.pathname = '\/dashboard'/,
      'middleware must move legacy dashboard-state root links to /dashboard',
    );
    // Hand-built rather than Response.redirect() so the response can carry
    // Vary (#7660). The same URL now yields two different Locations depending
    // on the User-Agent, and a 308 is cacheable by default (RFC 9110
    // §15.4.9) — an unkeyed cache would replay one branch's Location to the
    // other's client.
    assert.match(
      middlewareSource,
      /headers: uaConditionedRedirectHeaders\(dashboardUrl\)/,
      'the legacy root redirect must preserve the query string AND declare the User-Agent cache key',
    );
    assert.match(
      middlewareSource,
      /'CDN-Cache-Control': 'no-store',\n\s*'Vercel-CDN-Cache-Control': 'no-store',/,
      'Cache-Control alone loses to the CDN directives on the / route',
    );
    assert.doesNotMatch(
      middlewareSource,
      /Response\.redirect\(dashboardUrl\.toString\(\), 308\)/,
      'Response.redirect() cannot set Vary, so it cannot be used for a UA-conditioned redirect',
    );
  });

  it('rewrites /dashboard to the existing SPA shell', () => {
    // Host-conditioned variant rules (#4996) sit in front; the fallback for
    // every other host is the un-conditioned rule.
    const rewrite = vercelConfig.rewrites.find((r) => r.source === '/dashboard' && !r.has);
    assert.ok(rewrite, 'expected an un-conditioned rewrite for /dashboard');
    assert.equal(rewrite.destination, DASHBOARD_HTML_DESTINATION);
  });

  it('does not point any rewrite at root index.html', () => {
    const indexRewrites = vercelConfig.rewrites.filter((r) => r.destination === '/index.html');
    assert.deepEqual(
      indexRewrites,
      [],
      'dashboard rewrites must target dashboard.html so Vercel filesystem precedence cannot serve a root index.html at /'
    );
  });

  it('renames the web dashboard HTML output away from root index.html', () => {
    // Assert the build's OUTPUT, not the plugin's internals. Vercel's
    // filesystem precedence serves a root index.html at / ahead of every
    // rewrite above, so what matters is that the web build emits
    // dashboard.html and leaves no index.html behind — however the plugin
    // happens to accomplish it.
    const distDir = resolve(__dirname, '../dist');
    const dashboardHtml = join(distDir, 'dashboard.html');
    if (shouldSkipBuiltOutput(dashboardHtml)) return;
    guardBuiltOutput(dashboardHtml);

    assert.ok(existsSync(dashboardHtml), 'web build must emit dist/dashboard.html');
    assert.ok(
      !existsSync(join(distDir, 'index.html')),
      'web build must not leave a root dist/index.html — Vercel would serve it at / ahead of the dashboard rewrite',
    );
  });

  it('does not reintroduce a negative-lookahead SPA catch-all rewrite', () => {
    const catchAll = vercelConfig.rewrites.find((r) =>
      r.destination === DASHBOARD_HTML_DESTINATION && r.source.startsWith('/((?!')
    );
    assert.equal(
      catchAll,
      undefined,
      'unknown paths must 404 instead of soft-404ing the dashboard (#6575); the fallback inventory is /dashboard, /stocks, /stocks/:symbol, /story only'
    );
  });

  it('redirects legacy /welcome to / permanently', () => {
    const redirect = vercelConfig.redirects.find((r) => r.source === '/welcome');
    assert.ok(redirect, 'expected a redirect for /welcome');
    assert.equal(redirect.destination, '/');
    assert.equal(redirect.permanent, true);
  });

  it('sends a followed Clerk virtual-router href back to the dashboard instead of a 404', () => {
    const redirect = firstRedirectFor({
      host: 'www.worldmonitor.app',
      path: '/CLERK-ROUTER/VIRTUAL/sign-in/factor-one',
    });
    assert.ok(redirect, 'expected a redirect for /CLERK-ROUTER/*');
    assert.equal(redirect.destination, '/dashboard');
    assert.equal(redirect.permanent, false);
  });

  it('redirects direct /index.html requests to / permanently', () => {
    const redirect = vercelConfig.redirects.find((r) => r.source === '/index.html');
    assert.ok(redirect, 'expected a redirect for /index.html');
    assert.equal(redirect.destination, '/');
    assert.equal(redirect.permanent, true);
  });

  it('redirects the human pricing route to the canonical pricing section before SPA routing', () => {
    const redirect = vercelConfig.redirects.find((r) => r.source === '/pricing');
    assert.ok(redirect, 'expected a redirect for /pricing');
    assert.equal(redirect.destination, '/pro#pricing');
    assert.equal(redirect.permanent, true);

    assert.equal(
      vercelConfig.redirects.some((r) => r.source === '/pricing.md'),
      false,
      'the machine-readable pricing contract must remain a static asset',
    );
    assert.equal(
      vercelConfig.redirects.some((r) => r.source === '/api/product-catalog'),
      false,
      'the live product catalog endpoint must remain unchanged',
    );
    assert.equal(
      vercelConfig.rewrites.some((r) => r.source === '/pricing'),
      false,
      '/pricing must be handled in the redirects phase before the SPA rewrites phase',
    );
  });

  it('redirects blog and /pro URLs onto the form their canonical declares', () => {
    const www = 'www.worldmonitor.app';
    const cases = [
      ['/blog', '/blog/'],
      ['/blog/posts', '/blog/'],
      ['/blog/posts/osint-for-everyone-open-source-intelligence-democratized', '/blog/posts/:slug/'],
      ['/blog/glossary/country-instability-index', '/blog/glossary/:slug/'],
      ['/blog/vs/example-tool', '/compare/worldmonitor-vs-:slug/'],
      ['/blog/vs/example-tool/', '/compare/worldmonitor-vs-:slug/'],
      ['/blog/alternatives/example-tool', '/compare/:slug-alternatives/'],
      ['/blog/alternatives/example-tool/', '/compare/:slug-alternatives/'],
      ['/blog/best/intelligence-apis-for-developers', '/blog/best/:slug/'],
      ['/pro/', '/pro'],
    ];
    for (const [path, destination] of cases) {
      const redirect = firstRedirectFor({ host: www, path });
      assert.equal(redirect?.destination, destination, `${path} must 308 to ${destination}`);
      assert.equal(redirect.permanent, true, `${path} redirect must be permanent`);
    }
    for (const path of [
      '/blog/',
      '/blog/posts/osint-for-everyone-open-source-intelligence-democratized/',
      '/blog/posts/osint-for-everyone-open-source-intelligence-democratized.md',
      '/blog/glossary/',
      '/blog/glossary/country-instability-index/',
      '/blog/best/intelligence-apis-for-developers/',
      '/blog/authors/elie-habib/',
      '/blog/rss.xml',
      '/blog/og/post.png',
      '/pro',
    ]) {
      assert.equal(firstRedirectFor({ host: www, path }), null, `${path} is final and must not redirect`);
    }
    const variant = firstRedirectFor({ host: 'tech.worldmonitor.app', path: '/blog' });
    assert.equal(variant?.destination, 'https://www.worldmonitor.app/blog/', 'variant hosts still leave for www first');
  });

  it('redirects bare corpus roots to canonical generated pages', () => {
    const changelog = vercelConfig.redirects.find((r) => r.source === '/changelog' && !r.has);
    assert.ok(changelog, 'expected a host-agnostic redirect for /changelog');
    assert.equal(changelog.destination, '/reference/changelog/');
    assert.equal(changelog.permanent, true);

    const reference = vercelConfig.redirects.find((r) => r.source === '/reference' && !r.has);
    assert.ok(reference, 'expected a host-agnostic redirect for /reference');
    assert.equal(reference.destination, '/reference/changelog/');
    assert.equal(reference.permanent, false);
  });

  it('requires revalidation for /dashboard HTML without disabling bfcache', () => {
    assertPublicHtmlEntryCache('/dashboard');
  });

  it('requires revalidation for root welcome HTML without disabling bfcache', () => {
    assertPublicHtmlEntryCache('/');
  });

  it('gives indexable locale landings the same public HTML cache as the English homepage', () => {
    // Last matching header wins. Without an explicit later rule, /es/ inherits
    // the SPA catch-all `private, no-cache` instead of the homepage CDN policy.
    // Two-letter locale ids stay out of that catch-all's prefix lookahead so
    // `/debug` or `/archive` cannot be excluded by `de` / `ar`.
    const homepageLink = effectiveHeader('/', 'Link');
    for (const locale of nonDefaultLandingLocales()) {
      assertPublicHtmlEntryCache(`/${locale.pathSegment}`);
      assertPublicHtmlEntryCache(locale.canonicalPath);
      assert.equal(effectiveHeader(locale.canonicalPath, 'Link'), homepageLink);
      assert.equal(
        effectiveCacheControl(`/${locale.pathSegment}/not-a-landing`),
        'private, no-cache, must-revalidate',
        `/${locale.pathSegment}/not-a-landing must stay on the SPA HTML cache policy`,
      );
    }
  });

  it('requires revalidation for direct dashboard.html without disabling bfcache', () => {
    assertPublicHtmlEntryCache('/dashboard.html');
  });

  it('redirects bare /api to the docs API reference hub (#7382)', () => {
    for (const source of ['/api', '/api/']) {
      const apiRedirect = vercelConfig.redirects.find((r) => r.source === source);
      assert.ok(apiRedirect, `expected a redirect for ${source}`);
      assert.equal(apiRedirect.destination, '/docs/api-reference');
      assert.equal(apiRedirect.permanent, false);
    }
  });

  for (const [shortcut, listing] of [
    ['/chatgpt', 'https://chatgpt.com/plugins/plugin_asdk_app_6ae6004c179c81918401363068a661ba'],
    ['/claude', 'https://claude.ai/customize/plugins/id/5c3272eb-b95f-45f5-ae17-8bfe98582990%40anthropic-plugin-directory?via=directory'],
  ]) {
    it(`sends ${shortcut} to the plugin listing with a temporary redirect`, () => {
      for (const host of ['www.worldmonitor.app', 'worldmonitor.app']) {
        for (const path of [shortcut, `${shortcut}/`]) {
          const redirect = firstRedirectFor({ host, path });
          assert.ok(redirect, `expected a redirect for ${host}${path}`);
          assert.equal(redirect.destination, listing);
          // A cached 308 would outlive a change to the directory listing ID.
          assert.equal(redirect.permanent, false);
        }
      }
    });
  }

  it('redirects bare /docs to the docs home permanently, with or without a trailing slash', () => {
    for (const source of ['/docs', '/docs/']) {
      const docsRedirect = vercelConfig.redirects.find((r) => r.source === source);
      assert.ok(docsRedirect, `expected a redirect for ${source}`);
      assert.equal(docsRedirect.destination, '/docs/documentation');
      assert.equal(docsRedirect.permanent, true);
    }
  });

  it('starts installed PWAs on /dashboard, not the public welcome page', () => {
    assert.match(viteConfigSource, /start_url:\s*'\/dashboard'/);
  });

  it('sitemap lists dashboard routes and does not list legacy /welcome', () => {
    const sitemap = readFileSync(resolve(__dirname, '../public/sitemap-main.xml'), 'utf-8');
    assert.ok(
      sitemap.includes('<loc>https://www.worldmonitor.app/dashboard</loc>'),
      'public/sitemap-main.xml must list https://www.worldmonitor.app/dashboard'
    );
    for (const host of ['tech', 'finance', 'commodity', 'happy', 'energy']) {
      assert.ok(
        sitemap.includes(`<loc>https://${host}.worldmonitor.app/dashboard</loc>`),
        `public/sitemap-main.xml must list https://${host}.worldmonitor.app/dashboard`
      );
    }
    assert.ok(
      !sitemap.includes('<loc>https://www.worldmonitor.app/welcome</loc>'),
      'public/sitemap-main.xml must not list legacy https://www.worldmonitor.app/welcome'
    );
  });

  it('pins welcome and dashboard SEO canonicals to their new routes', { skip: shouldSkipProBuiltOutput() }, () => {
    const welcomeHtml = readFileSync(resolve(__dirname, '../pro-test/welcome.html'), 'utf-8');
    const generatedWelcomeHtml = readFileSync(resolve(__dirname, '../public/pro/welcome.html'), 'utf-8');
    const dashboardHtml = readFileSync(resolve(__dirname, '../index.html'), 'utf-8');
    assert.ok(
      welcomeHtml.includes('<link rel="canonical" href="https://www.worldmonitor.app/" />'),
      'welcome source must canonicalize to root'
    );
    assert.ok(
      !welcomeHtml.includes('https://www.worldmonitor.app/welcome'),
      'welcome source must not emit legacy /welcome SEO URLs'
    );
    assert.ok(
      generatedWelcomeHtml.includes('<link rel="canonical" href="https://www.worldmonitor.app/" />'),
      'generated welcome HTML must canonicalize to root'
    );
    assert.ok(
      !generatedWelcomeHtml.includes('https://www.worldmonitor.app/welcome'),
      'generated welcome HTML must not emit legacy /welcome SEO URLs'
    );
    assert.ok(
      generatedWelcomeHtml.includes('https://www.worldmonitor.app/dashboard'),
      'generated welcome HTML must launch the dashboard at /dashboard'
    );
    assert.ok(
      dashboardHtml.includes('<link rel="canonical" href="https://www.worldmonitor.app/dashboard" />'),
      'dashboard shell must canonicalize to /dashboard'
    );
  });

  it('keeps welcome dashboard launch CTAs off the root welcome route', { skip: shouldSkipProBuiltOutput() }, () => {
    const welcomeSources = readWelcomeSources();
    const generatedWelcomeHtml = readFileSync(resolve(__dirname, '../public/pro/welcome.html'), 'utf-8');
    const generatedWelcomeAsset = readGeneratedWelcomeAsset(generatedWelcomeHtml);

    // Param-agnostic on purpose: these once keyed off `?ref=welcome-`, and
    // when #6493 moved the CTAs to `?utm_source=` both regexes quietly stopped
    // matching anything, leaving the guard green over code it no longer
    // described. What is actually forbidden is a query-carrying link to a ROOT
    // route (`/?…`), which lands back on the welcome page instead of the
    // dashboard — whatever the query happens to be called. The established
    // `/?mode=agent` discovery route is intentionally served ahead of the
    // welcome rewrite and is not a dashboard launch CTA. The exemption only
    // covers a literal that ENDS at its closing quote: a quote followed by
    // `+` is a runtime concatenation (`href:"/?mode=agent"+x` in the minified
    // asset), whose final URL is no longer exactly `/?mode=agent` and would
    // fall through Vercel's exact-value mode=agent rewrite back onto the
    // welcome page — so it stays forbidden.
    const rootWelcomeLaunchLink = /href\s*[:=]\s*["'`]\/\?(?!mode=agent["'`](?!\s*\+))/;
    const variantRootWelcomeLaunchLink = /https:\/\/(?:tech|finance|commodity|happy|energy)\.worldmonitor\.app\/\?/;
    assert.doesNotMatch(
      'href="/?mode=agent"',
      rootWelcomeLaunchLink,
      'the exact agent-view discovery URL must remain allowed'
    );
    assert.match(
      'href="/?utm_source=welcome"',
      rootWelcomeLaunchLink,
      'the guard must detect ordinary query-carrying root URLs'
    );
    assert.match(
      'href="/?mode=agent&utm_source=welcome"',
      rootWelcomeLaunchLink,
      'the agent-view exception must not hide a query-carrying launch URL'
    );
    assert.doesNotMatch(
      'href:"/?mode=agent",',
      rootWelcomeLaunchLink,
      'the minified-asset form of the exact agent-view URL must remain allowed'
    );
    assert.match(
      'href:"/?mode=agent"+e',
      rootWelcomeLaunchLink,
      'a concatenation-built agent URL is not the exact discovery URL and must stay forbidden'
    );
    for (const [file, source] of welcomeSources) {
      assert.doesNotMatch(
        source,
        rootWelcomeLaunchLink,
        `${file}: welcome source must not route launch CTAs back to the root welcome page`
      );
      assert.doesNotMatch(
        source,
        variantRootWelcomeLaunchLink,
        `${file}: welcome source must not route variant launch CTAs back to variant root welcome pages`
      );
    }
    assert.doesNotMatch(
      generatedWelcomeAsset,
      rootWelcomeLaunchLink,
      'generated welcome JS must not route launch CTAs back to the root welcome page'
    );
    assert.doesNotMatch(
      generatedWelcomeAsset,
      variantRootWelcomeLaunchLink,
      'generated welcome JS must not route variant launch CTAs back to variant root welcome pages'
    );
  });

  it('leaves welcome dashboard CTAs untagged, and never uses an affiliate referral param', { skip: shouldSkipProBuiltOutput() }, () => {
    // `ref=` and `wm_referral=` on a dashboard URL are read by
    // src/services/referral-capture.ts as an AFFILIATE code: persisted for 7
    // days and forwarded to Dodo as `affonso_referral`. Internal welcome CTAs
    // tagged that way credit "welcome-nav" for organic purchases (#6493).
    // Both param names are banned: wm_referral is read FIRST, so a CTA spelled
    // that way is the identical bug.
    //
    // The utm_* replacement these CTAs used to carry is banned too (#8603):
    // middleware strips every INDEX_NOISE_QUERY_KEY with a 308, so a tagged
    // internal link sent Googlebot through a redirect on every welcome CTA.
    // Attribution rides data-umami-event-target, which Umami reports natively
    // and which costs no redirect hop.
    const welcomeSources = readWelcomeSources();

    let scannedCtas = 0;
    for (const [file, source] of welcomeSources) {
      assert.doesNotMatch(
        source,
        AFFILIATE_PARAM_IN_URL,
        `${file}: welcome CTAs must never use an affiliate referral param (see REFERRAL_PARAM_NAMES in referral-capture.ts)`
      );
      for (const [, tail] of source.matchAll(DASHBOARD_CTA)) {
        assert.equal(
          tail,
          '',
          `${file}: dashboard CTA carries "${tail}" — middleware 308s index-noise query keys away`
        );
        scannedCtas += 1;
      }
    }
    // Exact, not a floor: a floor with slack lets a CTA drop out of the scan
    // (moved behind a helper, or re-pointed off /dashboard) while still
    // reading as covered. Bump this deliberately when a CTA is added.
    assert.equal(scannedCtas, 12, `expected all 12 welcome dashboard CTAs to be scanned, saw ${scannedCtas}`);

    const welcomeHtml = readFileSync(resolve(__dirname, '../public/pro/welcome.html'), 'utf-8');
    const generatedWelcomeJs = withoutExternalUrls(readGeneratedWelcomeAsset(welcomeHtml));
    // React serializes `&` as `&amp;` in attribute values, so a second-position
    // param reads `&amp;ref=` in the prerendered HTML and would slip past a
    // bare `[?&]` character class.
    const generatedWelcomeHtml = withoutExternalUrls(welcomeHtml.replace(/&amp;/g, '&'));
    assert.doesNotMatch(
      generatedWelcomeJs,
      AFFILIATE_PARAM_IN_URL,
      'generated welcome JS still ships affiliate referral CTAs — rebuild pro-test (npm run build:pro)'
    );
    assert.doesNotMatch(
      generatedWelcomeHtml,
      AFFILIATE_PARAM_IN_URL,
      'prerendered welcome HTML still ships affiliate referral CTAs — rebuild pro-test (npm run build:pro)'
    );
    assert.doesNotMatch(
      generatedWelcomeJs,
      INDEX_NOISE_IN_HREF,
      'generated welcome JS still ships an index-noise query on an href — middleware 308s utm_*, ref, and wm_referral'
    );
    assert.doesNotMatch(
      generatedWelcomeHtml,
      INDEX_NOISE_IN_HREF,
      'prerendered welcome HTML still ships an index-noise query on an href'
    );
  });

  it('holds same-site links, and not publisher links, to the tracking-param bans', () => {
    for (const publisher of [
      'href="https://rt-english.com/news/1/?utm_source=rss&utm_medium=rss"',
      'href="https://publisher.example/story?ref=rss"',
      'href="https://worldmonitor.app.publisher.example/story?ref=rss"',
    ]) {
      assert.doesNotMatch(withoutExternalUrls(publisher), INDEX_NOISE_IN_HREF, publisher);
      assert.doesNotMatch(withoutExternalUrls(publisher), AFFILIATE_PARAM_IN_URL, publisher);
    }
    for (const sameSite of [
      'href="/dashboard?ref=welcome-nav"',
      'href="https://worldmonitor.app/dashboard?ref=welcome-nav"',
      'href="https://tech.worldmonitor.app/dashboard?a=1&ref=welcome-nav"',
      'href="https://tech.worldmonitor.app./dashboard?ref=welcome-nav"',
      'href:`https://${host}/dashboard?ref=welcome-nav`',
      'href="/dashboard?returnTo=https://publisher.example/story&ref=welcome-nav"',
    ]) {
      assert.match(withoutExternalUrls(sameSite), INDEX_NOISE_IN_HREF, sameSite);
      assert.match(withoutExternalUrls(sameSite), AFFILIATE_PARAM_IN_URL, sameSite);
    }
  });

  it('treats a concatenated dashboard query as part of the CTA', () => {
    const tagged = [..."href={DASHBOARD_PATH + '?utm_source=welcome'}".matchAll(DASHBOARD_CTA)].map((match) => match[1]);
    assert.deepEqual(tagged, [" + '?utm_source=welcome'"]);
    assert.notEqual(tagged[0], '');
    for (const clean of [
      'href={DASHBOARD_PATH}',
      'href={`${DASHBOARD_PATH}`}',
      'href="https://tech.worldmonitor.app/dashboard"',
    ]) {
      const tails = [...clean.matchAll(DASHBOARD_CTA)].map((match) => match[1]);
      assert.deepEqual(tails, [''], clean);
    }
  });

  it('keeps every critical-CSS anchor rule bound to an anchor the prerender actually emits', { skip: shouldSkipProBuiltOutput() }, () => {
    // The inline critical CSS styles the above-the-fold CTAs by attribute
    // selector before Tailwind loads. Those selectors key off values that live
    // in the components (an href query, an aria-label), so renaming one there
    // silently kills the rule and the CTA renders unstyled on first paint.
    const prerenderSource = readFileSync(resolve(__dirname, '../pro-test/prerender.mjs'), 'utf-8')
      // Comments in this file discuss selectors (including ones that no longer
      // exist); scanning them would fail the guard over prose.
      .replace(/^[ \t]*\/\/.*$/gm, '');
    // Every landing the prerender writes ships this same critical CSS, and
    // the localized ones translate attribute text such as aria-label, so a
    // rule must bind on each of them, not only on the English page.
    const generatedWelcomePages = [
      ['public/pro/welcome.html', readFileSync(resolve(__dirname, '../public/pro/welcome.html'), 'utf-8')],
      ...nonDefaultLandingLocales().map((locale) => {
        const rel = `public/${locale.pathSegment}/index.html`;
        return [rel, readFileSync(resolve(__dirname, '..', rel), 'utf-8')];
      }),
    ];

    // Region-scoped: a `main a[...]` rule is dead if only a <nav> anchor
    // matches it, so each selector is checked against anchors from its own
    // region rather than the whole document.
    const anchorsByRegionFor = (html, page) => {
      const byRegion = new Map(['main', 'nav'].map((region) => {
        const markup = html.match(new RegExp(`<${region}\\b[\\s\\S]*?</${region}>`))?.[0] ?? '';
        return [region, markup.match(/<a\b[^>]*>/g) ?? []];
      }));
      for (const [region, anchors] of byRegion) {
        assert.ok(anchors.length > 0, `${page} must contain <${region}> anchors`);
      }
      return byRegion;
    };
    const pageAnchors = generatedWelcomePages.map(([page, html]) => [page, anchorsByRegionFor(html, page)]);

    // `[~|^$*]?` covers every CSS attribute operator, so a rule rewritten with
    // one we do not model fails loudly below instead of dropping out of the
    // scanned set.
    // `nav` matches with or without the header marker so an un-scoped rule is
    // still scanned here; the required list below is what fails on it.
    const selectors = [...prerenderSource.matchAll(/(main|nav(?:\[data-wm-nav\])?) a\[([a-zA-Z-]+)([~|^$*]?)="([^"]+)"\]/g)];
    const scanned = new Set(selectors.map(([, region, attribute, operator, value]) => `${region} a[${attribute}${operator}="${value}"]`));
    // Named, not counted: a floor equal to the post-deletion count is green
    // when the rule it exists to protect is deleted outright.
    for (const required of [
      'main a[data-umami-event-target="welcome-hero"]',
      // The Pro-price hero CTA, by marker: since #7608 `main` also carries
      // headline anchors whose href is a third-party article URL, so an href
      // substring rule could paint a story link as a hero CTA.
      'main a[data-umami-event-target="welcome-hero-pro"]',
      // The analytics marker, not the aria-label: localized landings
      // translate the label ("Dashboard starten"), so an `aria-label*="Launch"`
      // rule left their Launch button unstyled until the stylesheet landed.
      'nav[data-wm-nav] a[data-umami-event-target="welcome-nav"]',
    ]) {
      assert.ok(scanned.has(required), `critical CSS must still style the welcome CTA via ${required}`);
    }

    for (const [, region, attribute, operator, value] of selectors) {
      assert.ok(
        operator === '' || operator === '*',
        `critical CSS selector a[${attribute}${operator}="${value}"] uses an attribute operator this guard does not model — teach it the operator or it silently stops checking that rule`
      );
      // `nav[data-wm-nav]` is the header nav's marker (see prerender.mjs); the
      // anchor pool is keyed by the landmark element, so map it back. Asserted
      // rather than defaulted: an unknown region silently reports every rule in
      // it as dead, which reads as a broken CTA instead of a broken guard.
      const anchorRegion = region.startsWith('nav') ? 'nav' : region;
      for (const [page, anchorsByRegion] of pageAnchors) {
        assert.ok(
          anchorsByRegion.has(anchorRegion),
          `critical CSS region "${region}" has no anchor pool — teach this guard the region or it stops checking every rule inside it`
        );
        const matched = anchorsByRegion.get(anchorRegion).some((tag) => {
          const actual = tag.match(new RegExp(`\\b${attribute}="([^"]*)"`))?.[1];
          if (actual === undefined) return false;
          return operator === '*' ? actual.includes(value) : actual === value;
        });
        assert.ok(
          matched,
          `critical CSS selector ${region} a[${attribute}${operator}="${value}"] matches no prerendered <${region}> anchor in ${page} — the rule is dead there and its CTA paints unstyled`
        );
      }
    }
  });

  it('scopes every nav critical-CSS rule to the primary header nav, not to every <nav> on the page', { skip: shouldSkipProBuiltOutput() }, async () => {
    // The inline critical CSS is UNLAYERED, so a bare `nav` type selector beats
    // every Tailwind utility on EVERY nav landmark the page renders — including
    // ones added later, in the footer, by someone who never opened this file.
    // The legal footer nav (#6982) landed under `nav{position:fixed;top:0;
    // z-index:50}` and painted itself across the header, over the Launch CTA.
    const { Window } = await import('happy-dom');
    const prerenderSource = readFileSync(resolve(__dirname, '../pro-test/prerender.mjs'), 'utf-8')
      .replace(/^[ \t]*\/\/.*$/gm, '');
    const criticalCssArray = prerenderSource.match(/const CRITICAL_CSS = \[([\s\S]*?)\n\]\.join\(''\);/)?.[1];
    assert.ok(criticalCssArray, 'could not find the CRITICAL_CSS array in prerender.mjs — teach this guard its new shape');
    const criticalCss = [...criticalCssArray.matchAll(/'((?:[^'\\]|\\.)*)'/g)]
      .map(([, literal]) => literal.replace(/\\'/g, "'"))
      .join('');

    // Leaf rules only: an `@media (...)` prelude can never complete this match
    // (its body opens another `{`), so a media block contributes the rules
    // inside it and nothing else.
    const navSelectors = [...criticalCss.matchAll(/([^{}]+)\{[^{}]*\}/g)]
      .flatMap(([, selectorList]) => selectorList.split(',').map((one) => one.trim()))
      .filter((selector) => /^nav\b/.test(selector));

    // Only the nav landmarks are parsed: every selector above is rooted at
    // `nav`, so nothing outside one can match, and parsing the whole 130KB
    // prerendered page instead costs ~10s of suite time. <nav> does not nest,
    // so the non-greedy sweep takes each landmark whole.
    const navMarkup = readFileSync(resolve(__dirname, '../public/pro/welcome.html'), 'utf-8')
      .match(/<nav\b[\s\S]*?<\/nav>/g) ?? [];
    assert.ok(
      navMarkup.length > 1,
      'positive control: the prerendered welcome page must render a second <nav> (the legal footer row) or the containment check below proves nothing'
    );
    const window = new Window({
      url: 'https://www.worldmonitor.app/',
      settings: {
        disableJavaScriptEvaluation: true,
        disableJavaScriptFileLoading: true,
        disableCSSFileLoading: true,
      },
    });
    window.document.write(`<!doctype html><html><body>${navMarkup.join('')}</body></html>`);
    const { document } = window;

    // Two positive controls, because "nothing over-matched" is green on a page
    // that renders one nav, and green again if the rules were deleted outright.
    const headerPin = navSelectors.filter((selector) => criticalCss.includes(`${selector}{position:fixed`));
    assert.equal(
      headerPin.length,
      1,
      `positive control: exactly one nav critical-CSS rule must still pin the header before Tailwind loads (found ${headerPin.length})`
    );
    const pinned = [...document.querySelectorAll(headerPin[0])];
    assert.equal(
      pinned.length,
      1,
      `critical CSS "${headerPin[0]}" pins ${pinned.length} elements — it must pin the header nav and nothing else`
    );
    const header = pinned[0];

    // A `nav`-rooted selector can only reach a nav landmark or its descendants,
    // so the other landmarks and their subtrees are the complete population at
    // risk — and testing that population beats re-querying the whole document
    // once per selector, which costs seconds per query at this page size.
    const outsideHeader = [...document.querySelectorAll('nav')]
      .filter((nav) => nav !== header && !header.contains(nav))
      .flatMap((nav) => [nav, ...nav.querySelectorAll('*')]);

    for (const selector of navSelectors) {
      for (const element of outsideHeader) {
        assert.ok(
          !element.matches(selector),
          `critical CSS selector "${selector}" also matches <${element.tagName.toLowerCase()} `
          + `${element.getAttribute('aria-label') ?? element.className}> outside the header nav — `
          + 'these rules are unlayered, so scope them to the header marker instead of the bare `nav` element'
        );
      }
    }

    await window.happyDOM.close();
  });

  it('redirects signed-in welcome visitors to /dashboard client-side without loading the Clerk SDK', () => {
    const welcomeApp = readFileSync(resolve(__dirname, '../pro-test/src/WelcomeApp.tsx'), 'utf-8');
    // The 3MB Clerk SDK must NOT be on the welcome critical path (issue #4428):
    // the redirect is decided from the live __session JWT alone.
    assert.ok(!welcomeApp.includes("import('./services/clerk')"));
    assert.ok(!welcomeApp.includes("import('./services/checkout')"));
    assert.ok(welcomeApp.includes('maybeRedirectWelcomeVisitor(readDocumentCookie(), window.location)'));
    assert.ok(welcomeApp.includes("import { readDocumentCookie } from './services/clerk-session'"));
  });
});

describe('deploy/API CORS guardrails', () => {
  it('does not define static CORS headers for /api routes in vercel.json', () => {
    const corsHeaderKeys = new Set([
      'access-control-allow-origin',
      'access-control-allow-methods',
      'access-control-allow-headers',
      'access-control-allow-credentials',
    ]);
    const apiCorsRules = vercelConfig.headers
      .filter((entry) => entry.source.startsWith('/api'))
      .filter((entry) => !entry.source.endsWith('.md'))
      .filter((entry) => entry.headers?.some((header) => corsHeaderKeys.has(header.key.toLowerCase())))
      .map((entry) => entry.source);

    assert.deepEqual(
      apiCorsRules,
      [],
      'JSON API CORS must be emitted by handlers so credentialed requests get origin-specific ACAO plus ACAC=true. Static /api/*.md twins are public agent documents and may set ACAO * in vercel.json.'
    );
  });
});

describe('docker runtime dependency guardrails', () => {
  const runtimePackage = JSON.parse(readFileSync(resolve(__dirname, '../docker/runtime-package.json'), 'utf-8'));
  const runtimeLock = JSON.parse(readFileSync(resolve(__dirname, '../docker/runtime-package-lock.json'), 'utf-8'));

  it('installs runtime node_modules from a minimal dependency stage', () => {
    assert.match(dockerfileSource, /^FROM\s+node:\d+-alpine@sha256:[a-f0-9]{64}\s+AS\s+runtime-deps$/m);
    assert.match(dockerfileSource, /npm ci --omit=dev --omit=optional --ignore-scripts/);
    assert.match(dockerfileSource, /COPY --from=runtime-deps (?:--\S+ )*\/app\/node_modules \.\/node_modules/);
    assert.doesNotMatch(dockerfileSource, /npm prune --omit=dev/);
    assert.doesNotMatch(dockerfileSource, /COPY (?:--\S+ )*--from=builder (?:--\S+ )*\/app\/node_modules \.\/node_modules/);
  });

  it('keeps raw JS handler packages without copying the full app dependency graph', () => {
    assert.deepEqual(Object.keys(runtimePackage.dependencies).sort(), [
      '@upstash/ratelimit',
      '@upstash/redis',
      'convex',
    ]);
    assert.deepEqual(
      Object.keys(runtimeLock.packages[''].dependencies).sort(),
      Object.keys(runtimePackage.dependencies).sort()
    );

    const lockPackageNames = Object.keys(runtimeLock.packages);
    for (const omitted of ['node_modules/@xenova/transformers', 'node_modules/onnxruntime-web', 'node_modules/playwright']) {
      assert.ok(!lockPackageNames.includes(omitted), `${omitted} should not be in Docker runtime deps`);
    }
  });
});

const getSecurityHeaders = () => {
  const rule = vercelConfig.headers.find((entry) => entry.source === GLOBAL_SECURITY_HEADER_SOURCE);
  return rule?.headers ?? [];
};

const getHeaderValue = (key) => {
  const headers = getSecurityHeaders();
  const header = headers.find((h) => h.key.toLowerCase() === key.toLowerCase());
  return header?.value ?? null;
};

const getNginxHeaderValueFrom = (file, key) => {
  const nginxConf = readFileSync(resolve(__dirname, `../${file}`), 'utf-8');
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const line = nginxConf
    .split('\n')
    .find((candidate) => new RegExp(`^add_header\\s+${escapedKey}\\s+"`, 'i').test(candidate));
  const match = line?.match(/^add_header\s+\S+\s+"(.*)"\s+always;(?:\s*#.*)?$/i);
  return match?.[1].replace(/\\"/g, '"') ?? null;
};

const getNginxHeaderValue = (key) => getNginxHeaderValueFrom('docker/nginx-security-headers.conf', key);

describe('security header guardrails', () => {
  // Cases below read the prerendered public/pro/ pages, built by
  // `npm run build:pro` rather than committed (#6898): they skip in an
  // unbuilt checkout and this fails the suite when CI says it built them.
  guardProBuiltOutput();
  it('includes required security headers on catch-all route', () => {
    const required = [
      'X-Content-Type-Options',
      'Strict-Transport-Security',
      'Referrer-Policy',
      'Permissions-Policy',
      'Content-Security-Policy',
    ];
    const headerKeys = getSecurityHeaders().map((h) => h.key);
    for (const name of required) {
      assert.ok(headerKeys.includes(name), `Missing security header: ${name}`);
    }
  });

  it('sends no COOP/COEP report-only headers on any route', () => {
    // The report-only rollout (#3912) ran from 2026-05 without enforcement and
    // cost about 3,200 Vercel invocations per 25 minutes to /api/security/report
    // (2026-12-24 sample). Re-adding it should be a decision, not a default.
    const prohibited = new Set([
      'reporting-endpoints',
      'cross-origin-opener-policy-report-only',
      'cross-origin-embedder-policy-report-only',
      'cross-origin-opener-policy',
      'cross-origin-embedder-policy',
    ]);
    assert.ok(vercelConfig.headers.length > 1);
    for (const rule of vercelConfig.headers) {
      for (const { key } of rule.headers ?? []) {
        assert.ok(!prohibited.has(key.toLowerCase()), `${rule.source} sets ${key}`);
      }
    }
  });

  it('keeps self-hosted nginx security headers aligned: no COOP/COEP reporting', () => {
    const nginxHeaders = readFileSync(
      resolve(__dirname, '../docker/nginx-security-headers.conf'),
      'utf-8',
    );
    assert.doesNotMatch(nginxHeaders, /Reporting-Endpoints|Cross-Origin-(Opener|Embedder)-Policy/);
  });

  it('Permissions-Policy disables all expected browser APIs', () => {
    const policy = getHeaderValue('Permissions-Policy');
    const expectedDisabled = [
      'camera=()',
      'microphone=()',
      'accelerometer=()',
      'bluetooth=()',
      'display-capture=()',
      'gyroscope=()',
      'hid=()',
      'idle-detection=()',
      'magnetometer=()',
      'midi=()',
      'payment=(self "https://checkout.dodopayments.com" "https://test.checkout.dodopayments.com" "https://pay.google.com" "https://hooks.stripe.com" "https://js.stripe.com")',
      'screen-wake-lock=()',
      'serial=()',
      'usb=()',
      'xr-spatial-tracking=("https://challenges.cloudflare.com")',
    ];
    for (const directive of expectedDisabled) {
      assert.ok(policy.includes(directive), `Permissions-Policy missing: ${directive}`);
    }
  });

  it('Permissions-Policy delegates media APIs to allowed origins', () => {
    const policy = getHeaderValue('Permissions-Policy');
    // autoplay and encrypted-media delegate to self + YouTube
    for (const api of ['autoplay', 'encrypted-media']) {
      assert.match(
        policy,
        new RegExp(`${api}=\\(self "https://www\\.youtube\\.com" "https://www\\.youtube-nocookie\\.com"\\)`),
        `Permissions-Policy should delegate ${api} to YouTube origins`
      );
    }
    // geolocation delegates to self (used by user-location.ts)
    assert.ok(
      policy.includes('geolocation=(self)'),
      'Permissions-Policy should delegate geolocation to self'
    );
    // picture-in-picture delegates to self + YouTube + Turnstile
    assert.match(
      policy,
      /picture-in-picture=\(self "https:\/\/www\.youtube\.com" "https:\/\/www\.youtube-nocookie\.com" "https:\/\/challenges\.cloudflare\.com"\)/,
      'Permissions-Policy should delegate picture-in-picture to YouTube + Turnstile origins'
    );
  });

  it('Permissions-Policy explicitly opts embedded documents into unload handlers', () => {
    const policy = getHeaderValue('Permissions-Policy');
    assert.ok(
      policy.includes('unload=(*)'),
      'Permissions-Policy should explicitly allow embedded unload handlers to avoid third-party iframe console violations'
    );
  });

  it('Permissions-Policy exposes WebMCP tools only to same-origin agents', () => {
    const policy = getHeaderValue('Permissions-Policy');
    assert.ok(
      policy.includes('tools=(self)'),
      'Dashboard/homepage Permissions-Policy must keep WebMCP same-origin',
    );
    assert.doesNotMatch(policy, /tools=\(\*\)/, 'WebMCP tools must never be exposed to every origin');
  });

  it('mirrors WebMCP origin isolation and embed denial in local development without enrolling localhost', () => {
    const pluginSource = viteConfigSource.match(
      /function webMcpDevSecurityHeadersPlugin\(\): Plugin \{[\s\S]*?\n\}/,
    )?.[0] ?? '';
    assert.ok(pluginSource, 'Vite must define the local WebMCP security-header plugin');
    assert.match(pluginSource, /res\.setHeader\('Origin-Agent-Cluster', '\?1'\)/);
    assert.match(pluginSource, /isEmbedDocument \? 'tools=\(\)' : 'tools=\(self\)'/);
    assert.doesNotMatch(pluginSource, /Origin-Trial/, 'localhost must use Chrome testing mode, not a trial token');
    assert.match(viteConfigSource, /\n\s+webMcpDevSecurityHeadersPlugin\(\),/);
    assert.match(proViteConfigSource, /'Origin-Agent-Cluster': '\?1'/);
    assert.match(proViteConfigSource, /'Permissions-Policy': 'tools=\(self\)'/);
    assert.doesNotMatch(
      proViteConfigSource,
      /Origin-Trial/,
      'the local homepage must use Chrome testing mode, not a trial token',
    );
  });

  it('keeps local suites local unless the complete production-smoke environment is present', async () => {
    const deployedSha = 'a'.repeat(40);
    const matrix = [
      {
        name: 'ordinary suite',
        env: {},
        expected: {
          baseURL: 'http://127.0.0.1:4173',
          hasWebServer: true,
          testingFlag: false,
          testMatch: null,
        },
      },
      {
        name: 'strict local WebMCP suite',
        env: { WM_REQUIRE_WEBMCP: '1' },
        expected: {
          baseURL: 'http://127.0.0.1:4173',
          hasWebServer: true,
          testingFlag: true,
          testMatch: null,
        },
      },
      {
        name: 'strict local WebMCP evidence with a deployed SHA',
        env: {
          WM_REQUIRE_WEBMCP: '1',
          WM_WEBMCP_DEPLOYED_SHA: deployedSha,
        },
        expected: {
          baseURL: 'http://127.0.0.1:4173',
          hasWebServer: true,
          testingFlag: true,
          testMatch: null,
        },
      },
      {
        name: 'bounded production smoke',
        env: {
          WM_REQUIRE_WEBMCP: '1',
          WM_WEBMCP_PRODUCTION: '1',
          WM_WEBMCP_PRODUCTION_URL: 'https://www.worldmonitor.app',
          WM_WEBMCP_DEPLOYED_SHA: deployedSha,
        },
        expected: {
          baseURL: 'https://www.worldmonitor.app',
          hasWebServer: false,
          testingFlag: false,
          testMatch: '**/webmcp.spec.ts',
        },
      },
    ];

    const results = await Promise.all(matrix.map(async (entry) => ({
      entry,
      probe: await probePlaywrightWebMcpEnvironment(entry.env),
    })));
    for (const { entry, probe } of results) {
      assert.equal(
        probe.status,
        0,
        `${entry.name} should load playwright.config.ts:\n${probe.stderr}`,
      );
      const resolved = JSON.parse(probe.stdout.trim());
      assert.equal(resolved.baseURL, entry.expected.baseURL, `${entry.name} baseURL`);
      assert.equal(resolved.hasWebServer, entry.expected.hasWebServer, `${entry.name} webServer`);
      assert.equal(resolved.testMatch, entry.expected.testMatch, `${entry.name} testMatch`);
      assert.equal(
        resolved.launchArgs.includes('--enable-features=WebMCPTesting,WebMCP'),
        entry.expected.testingFlag,
        `${entry.name} testing flag`,
      );
    }
  });

  it('rejects every incomplete or inconsistent WebMCP evidence environment', async () => {
    const deployedSha = 'b'.repeat(40);
    const matrix = [
      {
        name: 'URL without production mode',
        env: { WM_WEBMCP_PRODUCTION_URL: 'https://www.worldmonitor.app' },
        error: /WM_WEBMCP_PRODUCTION_URL requires WM_WEBMCP_PRODUCTION=1/,
      },
      {
        name: 'local SHA without strict WebMCP mode',
        env: { WM_WEBMCP_DEPLOYED_SHA: deployedSha },
        error: /WM_WEBMCP_DEPLOYED_SHA requires WM_REQUIRE_WEBMCP=1 outside production mode/,
      },
      {
        name: 'explicit local mode with a remote URL',
        env: {
          WM_WEBMCP_PRODUCTION: '0',
          WM_WEBMCP_PRODUCTION_URL: 'https://www.worldmonitor.app',
        },
        error: /WM_WEBMCP_PRODUCTION_URL requires WM_WEBMCP_PRODUCTION=1/,
      },
      {
        name: 'strict local mode with a malformed deployed SHA',
        env: {
          WM_REQUIRE_WEBMCP: '1',
          WM_WEBMCP_DEPLOYED_SHA: 'not-a-sha',
        },
        error: /WM_WEBMCP_DEPLOYED_SHA must record an exact 40-character hexadecimal SHA/,
      },
      {
        name: 'strict local mode with an empty deployed SHA',
        env: {
          WM_REQUIRE_WEBMCP: '1',
          WM_WEBMCP_DEPLOYED_SHA: '',
        },
        error: /WM_WEBMCP_DEPLOYED_SHA must record an exact 40-character hexadecimal SHA/,
      },
      {
        name: 'strict local mode with a whitespace-only deployed SHA',
        env: {
          WM_REQUIRE_WEBMCP: '1',
          WM_WEBMCP_DEPLOYED_SHA: '   ',
        },
        error: /WM_WEBMCP_DEPLOYED_SHA must record an exact 40-character hexadecimal SHA/,
      },
      {
        name: 'production mode without strict WebMCP mode',
        env: {
          WM_WEBMCP_PRODUCTION: '1',
          WM_WEBMCP_PRODUCTION_URL: 'https://www.worldmonitor.app',
          WM_WEBMCP_DEPLOYED_SHA: deployedSha,
        },
        error: /WM_WEBMCP_PRODUCTION=1 requires WM_REQUIRE_WEBMCP=1/,
      },
      {
        name: 'production mode without a URL',
        env: {
          WM_REQUIRE_WEBMCP: '1',
          WM_WEBMCP_PRODUCTION: '1',
          WM_WEBMCP_DEPLOYED_SHA: deployedSha,
        },
        error: /WM_WEBMCP_PRODUCTION_URL must be https:\/\/www\.worldmonitor\.app/,
      },
      {
        name: 'production mode with a different URL',
        env: {
          WM_REQUIRE_WEBMCP: '1',
          WM_WEBMCP_PRODUCTION: '1',
          WM_WEBMCP_PRODUCTION_URL: 'https://tech.worldmonitor.app',
          WM_WEBMCP_DEPLOYED_SHA: deployedSha,
        },
        error: /WM_WEBMCP_PRODUCTION_URL must be https:\/\/www\.worldmonitor\.app/,
      },
      {
        name: 'production mode without a deployed SHA',
        env: {
          WM_REQUIRE_WEBMCP: '1',
          WM_WEBMCP_PRODUCTION: '1',
          WM_WEBMCP_PRODUCTION_URL: 'https://www.worldmonitor.app',
        },
        error: /WM_WEBMCP_DEPLOYED_SHA must record the exact 40-character SHA/,
      },
      {
        name: 'production mode with a malformed deployed SHA',
        env: {
          WM_REQUIRE_WEBMCP: '1',
          WM_WEBMCP_PRODUCTION: '1',
          WM_WEBMCP_PRODUCTION_URL: 'https://www.worldmonitor.app',
          WM_WEBMCP_DEPLOYED_SHA: 'not-a-sha',
        },
        error: /WM_WEBMCP_DEPLOYED_SHA must record the exact 40-character SHA/,
      },
    ];

    const results = await Promise.all(matrix.map(async (entry) => ({
      entry,
      probe: await probePlaywrightWebMcpEnvironment(entry.env),
    })));
    for (const { entry, probe } of results) {
      assert.notEqual(probe.status, 0, `${entry.name} must fail closed`);
      assert.match(`${probe.stdout}\n${probe.stderr}`, entry.error, entry.name);
    }
  });

  it('runs strict WebMCP invocation and iframe probes in an enabled Chrome milestone', () => {
    const script = packageJson.scripts?.['test:e2e:webmcp'] ?? '';
    const productionScript = packageJson.scripts?.['test:e2e:webmcp:production'] ?? '';
    const variantSmokeJob = testWorkflowSource.match(
      /\n {2}variant-smoke-pro-webmcp:\n[\s\S]*?(?=\n {2}[a-z][a-z0-9-]+:\n|$)/,
    )?.[0] ?? '';
    assert.match(script, /WM_REQUIRE_WEBMCP=1/);
    assert.match(script, /e2e\/webmcp\.spec\.ts/);
    assert.match(script, /e2e\/embed\.spec\.ts/);
    assert.match(script, /--project=chromium/);
    assert.match(productionScript, /WM_REQUIRE_WEBMCP=1/);
    assert.match(productionScript, /WM_WEBMCP_PRODUCTION=1/);
    assert.match(productionScript, /e2e\/webmcp\.spec\.ts/);
    assert.match(productionScript, /--headed/);
    assert.ok(variantSmokeJob, 'Test workflow must define the full-variant smoke job');
    assert.match(
      variantSmokeJob,
      /run: npm run test:e2e:webmcp/,
      'PR CI must fail when the strict WebMCP iframe probe fails or is unavailable',
    );
    assert.match(playwrightConfigSource, /process\.env\.WM_REQUIRE_WEBMCP === '1'/);
    assert.match(playwrightConfigSource, /process\.env\.WM_WEBMCP_CHROME_EXECUTABLE_PATH/);
    assert.match(playwrightConfigSource, /channel: webMcpChromeChannel/);
    assert.match(playwrightConfigSource, /executablePath: webMcpChromeExecutablePath/);
    // Chrome 157 dropped the WebMCPTesting name for document.modelContext; 156 still
    // needs it. Both must stay or one runner-image major loses the native provider.
    assert.match(playwrightConfigSource, /--enable-features=WebMCPTesting,WebMCP'/);
    assert.match(playwrightConfigSource, /requireWebMcp && !webMcpProduction/);
    assert.match(playwrightConfigSource, /https:\/\/www\.worldmonitor\.app/);
    assert.match(playwrightConfigSource, /WM_WEBMCP_DEPLOYED_SHA/);
    assert.match(webMcpE2eSource, /document\.modelContext/);
    assert.match(webMcpE2eSource, /\.getTools\(\)/);
    assert.match(webMcpE2eSource, /provider\.executeTool/);
    assert.match(webMcpCancellationE2eSource, /new AbortController\(\)/);
    assert.match(webMcpCancellationE2eSource, /page\.on\('pageerror'/);
    assert.match(webMcpCancellationE2eSource, /window\.addEventListener\('unhandledrejection'/);
    assert.match(webMcpCancellationE2eSource, /lateLeakWindowMs/);
    assert.match(webMcpE2eSource, /headers\['origin-trial'\]/);
    assert.match(
      webMcpE2eSource,
      /const unconfiguredLocalFixture =\s*!productionSmoke && accessSnapshot\.clerk === 'unavailable'/,
      'clerk_unavailable is only valid on the local unconfigured Clerk fixture',
    );
    assert.match(
      webMcpE2eSource,
      /production smoke must open the real Clerk sign-in modal/,
      'production WebMCP smoke must require the real Clerk modal',
    );
    assert.match(
      webMcpE2eSource,
      /signIn: \{ tool: 'open_sign_in'/,
      'production smoke must attach open_sign_in modal evidence',
    );
    assert.match(webMcpE2eSource, /testInfo\.outputPath\(name\)/);
    assert.match(webMcpE2eSource, /writeFile\(path/);
    assert.match(webMcpE2eSource, /testInfo\.attach\(name, \{ path/);
    assert.match(webMcpE2eSource, /webmcp-production-matrix\.json/);
    assert.match(webMcpE2eSource, /build-hash\.txt/);
    assert.match(webMcpE2eSource, /expect\(servedSha,[\s\S]*?\.toBe\(expectedDeployedSha\)/);
    assert.match(webMcpE2eSource, /https:\/\/tech\.worldmonitor\.app\/embed/);
    assert.match(webMcpE2eSource, /redirectHeaders\['origin-trial'\]/);
    assert.match(playwrightConfigSource, /preserveOutput:\s*'always'/);
    assert.match(embedE2eSource, /WEBMCP_MIN_CHROME_MAJOR = 149/);
    assert.match(embedE2eSource, /WM_REQUIRE_WEBMCP requires Chrome/);
  });

  it('origin-keys only the intended production web origins', () => {
    const rules = vercelConfig.headers.filter((entry) =>
      entry.headers?.some((header) => header.key.toLowerCase() === 'origin-agent-cluster')
    );
    assert.equal(rules.length, 1, 'Expected one reviewable Origin-Agent-Cluster rule');
    const [rule] = rules;
    assert.equal(rule.source, '/(.*)', 'Origin-Agent-Cluster must be consistent across each enrolled origin');
    assert.deepEqual(rule.has, [{ type: 'host', value: WEBMCP_PRODUCTION_HOST_PATTERN }]);
    assert.equal(
      rule.headers.find((header) => header.key.toLowerCase() === 'origin-agent-cluster')?.value,
      '?1',
    );
    assert.ok(!rule.has[0].value.includes('vercel'), 'Preview deployments must not be origin-trial candidates');
    assert.equal(getNginxHeaderValue('Origin-Agent-Cluster'), '?1');
    assert.equal(
      getNginxHeaderValueFrom('docker/nginx-embed-security-headers.conf', 'Origin-Agent-Cluster'),
      '?1',
      'Embedded documents must keep the same origin-keying opt-in while tools=() denies WebMCP',
    );

    const sidecarLocationBlocks = [...dockerNginxSource.matchAll(/^ {4}location [^{]+\{\n([\s\S]*?)^ {4}\}/gm)];
    assert.ok(sidecarLocationBlocks.length > 0, 'docker/nginx.conf must define route locations');
    for (const [locationBlock] of sidecarLocationBlocks) {
      const location = locationBlock.match(/^ {4}location ([^{]+)\{/)?.[1].trim() ?? '<unknown>';
      assert.match(
        locationBlock,
        /add_header Origin-Agent-Cluster "\?1" always;/,
        `docker/nginx.conf ${location} must preserve origin-keying on direct navigations`,
      );
    }

    const nginxTemplate = readFileSync(resolve(__dirname, '../docker/nginx.conf.template'), 'utf-8');
    const frontendLocationBlocks = [...nginxTemplate.matchAll(/^ {4}location [^{]+\{\n([\s\S]*?)^ {4}\}/gm)];
    assert.ok(frontendLocationBlocks.length > 0, 'docker/nginx.conf.template must define route locations');
    for (const [locationBlock] of frontendLocationBlocks) {
      const location = locationBlock.match(/^ {4}location ([^{]+)\{/)?.[1].trim() ?? '<unknown>';
      assert.match(
        locationBlock,
        /include \/etc\/nginx\/(?:embed_|oauth_authorize_|youtube_embed_)?security_headers\.conf;/,
        `docker/nginx.conf.template ${location} must include an origin-keying header set`,
      );
    }
  });

  it('keeps every self-hosted image route out of search indexes', () => {
    // Self-hosted pages keep www.worldmonitor.app canonicals, so an indexed copy can
    // only compete with the official page (wm.tanukihitokiri.ru, 2026-11).
    const noindex = /add_header X-Robots-Tag "noindex, follow" always;/;

    const sidecarLocationBlocks = [...dockerNginxSource.matchAll(/^ {4}location [^{]+\{\n([\s\S]*?)^ {4}\}/gm)];
    assert.ok(sidecarLocationBlocks.length > 0, 'docker/nginx.conf must define route locations');
    for (const [locationBlock] of sidecarLocationBlocks) {
      const location = locationBlock.match(/^ {4}location ([^{]+)\{/)?.[1].trim() ?? '<unknown>';
      assert.match(locationBlock, noindex, `docker/nginx.conf ${location} must send X-Robots-Tag noindex`);
    }

    const includedHeaderFiles = {
      'security_headers.conf': 'docker/nginx-security-headers.conf',
      'embed_security_headers.conf': 'docker/nginx-embed-security-headers.conf',
      'oauth_authorize_security_headers.conf': 'docker/nginx-oauth-authorize-security-headers.conf',
      'youtube_embed_security_headers.conf': 'docker/nginx-youtube-embed-security-headers.conf',
    };
    const nginxTemplate = readFileSync(resolve(__dirname, '../docker/nginx.conf.template'), 'utf-8');
    const frontendLocationBlocks = [...nginxTemplate.matchAll(/^ {4}location [^{]+\{\n([\s\S]*?)^ {4}\}/gm)];
    assert.ok(frontendLocationBlocks.length > 0, 'docker/nginx.conf.template must define route locations');
    for (const [locationBlock] of frontendLocationBlocks) {
      const location = locationBlock.match(/^ {4}location ([^{]+)\{/)?.[1].trim() ?? '<unknown>';
      const included = locationBlock.match(/include \/etc\/nginx\/(\S+\.conf);/)?.[1];
      const source = included
        ? readFileSync(resolve(__dirname, `../${includedHeaderFiles[included]}`), 'utf-8')
        : locationBlock;
      assert.match(source, noindex, `docker/nginx.conf.template ${location} must send X-Robots-Tag noindex`);
    }
  });

  it('enrolls only eligible production documents with exact-origin WebMCP trial tokens', () => {
    const rules = vercelConfig.headers.filter((entry) =>
      entry.headers?.some((header) => header.key.toLowerCase() === 'origin-trial')
    );
    assert.equal(rules.length, 4 + (WEBMCP_PRODUCTION_HOSTS.length - 1) * 2);

    for (const host of WEBMCP_PRODUCTION_HOSTS) {
      const hostPattern = '^' + host.replaceAll('.', '\\.') + '$';
      const hostRules = rules.filter((rule) =>
        rule.has?.some((condition) => condition.type === 'host' && condition.value === hostPattern)
      );
      const expectedSources = host === 'www.worldmonitor.app'
        ? ['/', '/(es|pt|ru|fr|de|ar|id|ja)/', '/dashboard', '/dashboard.html']
        : ['/dashboard', '/dashboard.html'];
      assert.deepEqual(
        hostRules.map((rule) => rule.source).sort(),
        expectedSources.slice().sort(),
        host + ' must enroll only documents that directly return WebMCP HTML',
      );
      if (host === 'www.worldmonitor.app') {
        const rootRule = hostRules.find((rule) => rule.source === '/');
        assert.ok(rootRule, host + ' must define a homepage origin-trial rule');
        assert.deepEqual(
          rootRule.missing,
          [{ type: 'query', key: 'mode', value: 'agent' }],
          host + ' must exclude the /?mode=agent JSON representation from enrollment',
        );
        assert.equal(headerRuleMatchesRequest(rootRule, { path: '/', host }), true);
        assert.equal(headerRuleMatchesRequest(rootRule, { path: '/', host, query: { mode: 'reader' } }), true);
        assert.equal(
          headerRuleMatchesRequest(rootRule, { path: '/', host, query: { mode: 'agent' } }),
          false,
          host + ' must not attach an Origin-Trial token to /?mode=agent',
        );
        const landingRule = hostRules.find((rule) => rule.source === '/(es|pt|ru|fr|de|ar|id|ja)/');
        assert.ok(landingRule, host + ' must enroll prerendered locale landings');
        assert.deepEqual(
          landingRule.missing,
          [{ type: 'query', key: 'mode', value: 'agent' }],
          host + ' must exclude locale-landing ?mode=agent from enrollment',
        );
        for (const locale of nonDefaultLandingLocales()) {
          assert.equal(headerRuleMatchesRequest(landingRule, { path: locale.canonicalPath, host }), true);
          assert.equal(
            headerRuleMatchesRequest(landingRule, { path: locale.canonicalPath, host, query: { mode: 'agent' } }),
            false,
          );
        }
      }
      assert.equal(
        hostRules.some((rule) => headerRuleMatchesRequest(rule, { path: '/dashboard', host })),
        true,
        host + ' must enroll the canonical dashboard route',
      );
      assert.equal(
        hostRules.some((rule) => headerRuleMatchesRequest(rule, { path: '/dashboard.html', host })),
        true,
        host + ' must enroll the directly navigable dashboard document',
      );
      const tokens = new Set(hostRules.map((rule) =>
        rule.headers.find((header) => header.key.toLowerCase() === 'origin-trial')?.value
      ));
      assert.equal(tokens.size, 1, host + ' must use one token consistently across eligible routes');
      const [token] = tokens;
      assert.ok(token && !token.includes('REPLACE_WITH'), host + ' must not ship a placeholder token');

      const payload = decodeOriginTrialTokenPayload(token);
      assert.deepEqual(
        Object.keys(payload).sort(),
        ['expiry', 'feature', 'origin'],
        host + ' token must not carry subdomain, third-party, or usage-restriction scope',
      );
      assert.equal(payload.origin, 'https://' + host + ':443');
      assert.equal(payload.feature, 'WebMCP');
      assert.equal(payload.expiry, WEBMCP_TRIAL_EXPIRY);
      assert.ok(
        payload.expiry > Math.floor(Date.now() / 1000) + WEBMCP_TOKEN_RENEWAL_BUFFER_SECONDS,
        host + ' WebMCP token expires within 14 days; renew it or remove the completed trial enrollment',
      );
      assert.equal(
        createHash('sha256').update(token).digest('hex'),
        WEBMCP_TOKEN_SHA256_BY_HOST[host],
        host + ' complete signed token must match its independently pinned digest',
      );
    }

    assert.equal(
      new Set(rules.map((rule) =>
        rule.headers.find((header) => header.key.toLowerCase() === 'origin-trial')?.value
      )).size,
      WEBMCP_PRODUCTION_HOSTS.length,
      'Each production origin must have its own exact-origin token',
    );
    assert.ok(
      rules.every((rule) => !rule.has?.some((condition) => condition.value.includes('vercel'))),
      'Preview deployments must not receive WebMCP trial tokens',
    );
    for (const request of [
      { path: '/embed', host: 'www.worldmonitor.app' },
      { path: '/embed.html', host: 'www.worldmonitor.app' },
      { path: '/docs/documentation', host: 'www.worldmonitor.app' },
      { path: '/api/health', host: 'www.worldmonitor.app' },
      { path: '/oauth/authorize', host: 'www.worldmonitor.app' },
      { path: '/dashboard', host: 'worldmonitor.app' },
      { path: '/dashboard', host: 'worldmonitor-git-main-example.vercel.app' },
    ]) {
      assert.equal(
        rules.some((rule) => headerRuleMatchesRequest(rule, request)),
        false,
        request.host + request.path + ' must remain outside the WebMCP origin trial',
      );
    }
  });

  it('Permissions-Policy is in sync between vercel.json header and docker/nginx-security-headers.conf', () => {
    assert.equal(
      getNginxHeaderValue('Permissions-Policy'),
      getHeaderValue('Permissions-Policy'),
      'Self-hosted docker users must have the same Permissions-Policy as Vercel.'
    );
  });

  it('every shipped CSP directive name is a real CSP directive', () => {
    // A detect-secrets pragma once leaked into the header value itself
    // (`object-src 'none'; x-allowlist // pragma: allowlist secret;
    // form-action ...`), which Chrome reported on every production page load
    // as "Unrecognized Content-Security-Policy directive 'x-allowlist'". JSON
    // has no comment syntax, so any such annotation ships to browsers.
    const KNOWN_CSP_DIRECTIVES = new Set([
      'base-uri', 'block-all-mixed-content', 'child-src', 'connect-src',
      'default-src', 'font-src', 'form-action', 'frame-ancestors', 'frame-src',
      'img-src', 'manifest-src', 'media-src', 'object-src', 'prefetch-src',
      'report-to', 'report-uri', 'require-trusted-types-for', 'sandbox',
      'script-src', 'script-src-attr', 'script-src-elem', 'style-src',
      'style-src-attr', 'style-src-elem', 'trusted-types',
      'upgrade-insecure-requests', 'worker-src',
    ]);
    const surfaces = [
      ['vercel', getHeaderValue('Content-Security-Policy')],
      ['docker/nginx', getNginxHeaderValue('Content-Security-Policy')],
    ];
    for (const [label, csp] of surfaces) {
      assert.ok(csp, `${label} must define a Content-Security-Policy`);
      for (const segment of csp.split(';')) {
        const name = segment.trim().split(/\s+/)[0];
        if (!name) continue;
        assert.ok(
          KNOWN_CSP_DIRECTIVES.has(name),
          `${label} CSP ships unrecognized directive "${name}" — browsers ignore it and log an error on every page load`,
        );
      }
    }
  });

  it('CSP connect-src does not allow unencrypted WebSocket (ws:)', () => {
    const csp = getHeaderValue('Content-Security-Policy');
    const connectSrc = csp.match(/connect-src\s+([^;]+)/)?.[1] ?? '';
    assert.ok(!connectSrc.includes(' ws:'), 'CSP connect-src must not contain ws: (unencrypted WebSocket)');
    assert.ok(connectSrc.includes('wss:'), 'CSP connect-src should keep wss: for secure WebSocket');
  });

  it('dashboard CSP is header-only and keeps https: for runtime fetch/media', () => {
    const indexHtml = readFileSync(resolve(__dirname, '../index.html'), 'utf-8');
    const headerCsp = getHeaderValue('Content-Security-Policy');
    assert.equal(hasCspMeta(indexHtml), false, 'index.html must not ship a CSP meta tag');

    const headerConnectSrc = headerCsp.match(/connect-src\s+([^;]+)/)?.[1] ?? '';
    const headerMediaSrc = headerCsp.match(/media-src\s+([^;]+)/)?.[1] ?? '';

    assert.ok(headerConnectSrc.split(/\s+/).includes('https:'), 'header connect-src must keep https: for runtime APIs and CSP filtering');
    assert.ok(headerMediaSrc.split(/\s+/).includes('https:'), 'header media-src must keep https: for live media and CSP filtering');
  });

  it('desktop (Tauri) CSP lets the sidecar YouTube embed frame and HLS media load', () => {
    // Desktop Live News plays YouTube through the sidecar's /api/youtube-embed page on
    // 127.0.0.1/localhost, and HLS streams directly from https CDNs.
    const tauriConfig = JSON.parse(readFileSync(resolve(__dirname, '../src-tauri/tauri.conf.json'), 'utf-8'));
    const tauriCsp = tauriConfig.app.security.csp;
    const sidecarOrigins = ['http://127.0.0.1:*', 'http://localhost:*'];
    const frameSrc = getCspDirectiveTokens(tauriCsp, 'frame-src');
    const mediaSrc = getCspDirectiveTokens(tauriCsp, 'media-src');
    for (const origin of sidecarOrigins) {
      assert.ok(frameSrc.includes(origin), `Tauri CSP frame-src must allow ${origin} for the sidecar embed iframe`);
      assert.ok(mediaSrc.includes(origin), `Tauri CSP media-src must allow ${origin} for sidecar media`);
    }
    assert.ok(mediaSrc.includes('https:'), 'Tauri CSP media-src must allow https: for direct HLS CDN streams');
  });

  it('desktop (Tauri) CSP limits cleartext WebSockets to loopback dev servers', () => {
    const tauriConfig = JSON.parse(readFileSync(resolve(__dirname, '../src-tauri/tauri.conf.json'), 'utf-8'));
    const connectSrc = getCspDirectiveTokens(tauriConfig.app.security.csp, 'connect-src');
    const cleartextWebSockets = connectSrc.filter((token) => token === 'ws:' || token.startsWith('ws://')).sort();
    assert.deepEqual(cleartextWebSockets, ['ws://127.0.0.1:*', 'ws://localhost:*'], 'only Vite HMR on loopback may use a cleartext WebSocket under tauri dev');
    assert.ok(connectSrc.includes('wss:'), 'Tauri CSP connect-src must keep wss: for the relay');
  });

  it('desktop (Tauri) CSP admits the production Clerk Frontend API and Turnstile (#9134)', () => {
    // loadClerkUmd() derives the script host from the publishable key, so a
    // pk_live build loads clerk.browser.js and ui.browser.js from
    // clerk.worldmonitor.app, not *.clerk.accounts.dev. Sign-up then loads
    // Turnstile from challenges.cloudflare.com as a script and a frame.
    const tauriConfig = JSON.parse(readFileSync(resolve(__dirname, '../src-tauri/tauri.conf.json'), 'utf-8'));
    const tauriCsp = tauriConfig.app.security.csp;
    const scriptSrc = getCspDirectiveTokens(tauriCsp, 'script-src');
    const frameSrc = getCspDirectiveTokens(tauriCsp, 'frame-src');
    for (const origin of ['https://clerk.worldmonitor.app', 'https://challenges.cloudflare.com']) {
      assert.ok(scriptSrc.includes(origin), `Tauri CSP script-src must allow ${origin}`);
      assert.ok(frameSrc.includes(origin), `Tauri CSP frame-src must allow ${origin}`);
    }
    assert.deepEqual(findOpenDesktopScriptSources(scriptSrc), [],
      'Tauri CSP script-src must stay an exact-origin allowlist except for the known Clerk dev wildcard');
  });

  it('the desktop script-src guard rejects unsafe keywords and unapproved open sources', () => {
    for (const widened of [
      "'unsafe-inline'",
      "'unsafe-eval'",
      'https://*.example.com',
      'http://*.example.com',
      'https://*',
      '*.example.com',
      '*',
      'https:',
      'http:',
      'data:',
      'blob:',
    ]) {
      assert.deepEqual(findOpenDesktopScriptSources([widened]), [widened],
        `guard must reject ${widened} in desktop script-src`);
    }
    assert.deepEqual(findOpenDesktopScriptSources([
      "'self'",
      "'wasm-unsafe-eval'",
      'https://*.clerk.accounts.dev',
      'https://clerk.worldmonitor.app',
      'https://challenges.cloudflare.com',
    ]), []);
  });

  it('CSP connect-src does not contain localhost in production', () => {
    const csp = getHeaderValue('Content-Security-Policy');
    const connectSrc = csp.match(/connect-src\s+([^;]+)/)?.[1] ?? '';
    assert.ok(!connectSrc.includes('http://localhost'), 'CSP connect-src must not contain http://localhost in production');
  });

  it('dashboard CSP font and style sources are first-party across deploy surfaces', () => {
    const indexHtml = readFileSync(resolve(__dirname, '../index.html'), 'utf-8');
    const headerCsp = getHeaderValue('Content-Security-Policy');
    assert.equal(hasCspMeta(indexHtml), false, 'index.html must not ship a CSP meta tag');
    const nginxCsp = getNginxHeaderValue('Content-Security-Policy');
    assert.ok(nginxCsp, 'nginx-security-headers.conf must have a Content-Security-Policy header');

    const surfaces = [
      ['vercel', headerCsp],
      ['docker/nginx', nginxCsp],
    ];

    for (const directive of ['style-src', 'font-src']) {
      const baseline = getCspDirectiveTokens(headerCsp, directive);
      for (const [label, csp] of surfaces) {
        const tokens = getCspDirectiveTokens(csp, directive);
        assert.deepEqual(
          tokens,
          baseline,
          `${directive} tokens in ${label} must match vercel.json: ${tokens.join(', ')}`
        );
        assert.ok(!tokens.includes('https:'), `${label} ${directive} must not allow all HTTPS origins`);
        assert.ok(
          !tokens.some((token) => token.includes('fonts.googleapis.com') || token.includes('fonts.gstatic.com')),
          `${label} ${directive} must not allow Google Fonts after the dashboard self-hosts fonts`
        );
      }
    }
  });

  it('dashboard CSP font-src admits ZERO cross-origin sources — the CSP filter depends on it', () => {
    // This is the license for the blanket font-src suppression in src/main.ts
    // (`cspFontSrcAllowsCrossOrigin`). That filter drops EVERY cross-origin font
    // block on the reasoning that this policy admits none, so such a block can
    // only be an injected stylesheet. It replaced sixteen host-pinned rules that
    // each re-derived the same premise (WORLDMONITOR-TR rounds 1-9).
    //
    // If the app ever adopts a cross-origin font host, this assertion fails
    // FIRST — before the filter silently starts hiding a real regression. The
    // fix then is to feed the real policy into the filter, not to delete this.
    const surfaces = [
      ['vercel', getHeaderValue('Content-Security-Policy')],
      ['docker/nginx', getNginxHeaderValue('Content-Security-Policy')],
    ];
    for (const [label, csp] of surfaces) {
      const tokens = getCspDirectiveTokens(csp, 'font-src');
      assert.ok(tokens.length > 0, `${label} must declare an explicit font-src`);
      const crossOrigin = tokens.filter(
        (token) => !/^'[^']*'$/.test(token) && !/^(?:data|blob):$/.test(token),
      );
      assert.deepEqual(
        crossOrigin,
        [],
        `${label} font-src must admit no cross-origin source (found: ${crossOrigin.join(', ')}). ` +
          'src/main.ts suppresses all cross-origin font-src violations on the strength of this; ' +
          'adopting a remote font host requires revisiting that filter in the same change.',
      );
    }
  });

  it('CSP script-src includes wasm-unsafe-eval for WebAssembly support', () => {
    const csp = getHeaderValue('Content-Security-Policy');
    const scriptSrc = csp.match(/script-src\s+([^;]+)/)?.[1] ?? '';
    assert.ok(scriptSrc.includes("'wasm-unsafe-eval'"), 'CSP script-src must include wasm-unsafe-eval for WASM support');
    assert.ok(scriptSrc.includes("'self'"), 'CSP script-src must include self');
  });

  // Split deliberately (#6898). The exact-set assertion below needs EVERY file
  // in the list, including the two built /pro pages, so it has to be gated. But
  // five of the seven are committed HTML that has nothing to do with /pro, and
  // gating the whole case dropped their CSP coverage in any checkout without a
  // /pro build. This subset half keeps that coverage unconditional: every inline
  // script in a committed file must already be trusted by the header CSP.
  it('CSP script-src trusts every un-nonced inline script in committed HTML', () => {
    const csp = getHeaderValue('Content-Security-Policy');
    const scriptHashTokens = getCspDirectiveTokens(csp, 'script-src')
      .filter((token) => token.startsWith("'sha256-"));
    const committedFiles = GLOBAL_CSP_INLINE_SCRIPT_HTML_FILES
      .filter((file) => !isProBuiltOutputPath(file));
    assert.ok(
      committedFiles.length > 0,
      'committed-HTML population is empty — this guard would pass vacuously',
    );
    const committedHashTokens = [...new Set(committedFiles.flatMap((file) => {
      const html = readFileSync(resolve(__dirname, '..', file), 'utf-8');
      return getInlineScriptHashTokens(html);
    }))].sort();
    assert.ok(committedHashTokens.length > 0, 'expected inline scripts in committed HTML');
    const untrusted = committedHashTokens.filter((token) => !scriptHashTokens.includes(token));
    assert.deepEqual(
      untrusted,
      [],
      'committed HTML ships un-nonced inline scripts the header CSP does not trust: ' +
        committedFiles.join(', ')
    );
  });

  it('CSP script-src hashes exactly match un-nonced inline scripts served under the global CSP', { skip: shouldSkipProBuiltOutput() }, () => {
    const csp = getHeaderValue('Content-Security-Policy');
    const scriptHashTokens = getCspDirectiveTokens(csp, 'script-src')
      .filter((token) => token.startsWith("'sha256-"));
    const inlineHashTokens = [...new Set(GLOBAL_CSP_INLINE_SCRIPT_HTML_FILES.flatMap((file) => {
      const html = readFileSync(resolve(__dirname, '..', file), 'utf-8');
      return getInlineScriptHashTokens(html);
    }))].sort();

    assert.ok(inlineHashTokens.length > 0, 'expected inline scripts under the global CSP');
    assert.deepEqual(
      scriptHashTokens,
      inlineHashTokens,
      'CSP script-src hashes must be the exact set required by un-nonced deployed HTML scripts: ' +
        GLOBAL_CSP_INLINE_SCRIPT_HTML_FILES.join(', ')
    );
  });

  it('Pro landing CSS stays first-party under the global CSP', () => {
    assert.doesNotMatch(
      proIndexCssSource,
      /@import\s+url\(['"]?https:|fonts\.googleapis\.com|fonts\.gstatic\.com/,
      'Pro CSS must not import remote fonts blocked by the global CSP'
    );
  });

  it('CSP script-src uses strict-dynamic with nonce/hash trust, not script host allowlists', () => {
    const csp = getHeaderValue('Content-Security-Policy');
    const tokens = getCspDirectiveTokens(csp, 'script-src');
    assert.ok(
      tokens.includes("'strict-dynamic'"),
      'CSP script-src must include strict-dynamic so trusted bootstrap scripts can load secondary scripts'
    );
    assert.ok(
      tokens.includes(`'nonce-${STATIC_SCRIPT_NONCE}'`),
      'CSP script-src must include the static entry-script nonce used by parser-inserted HTML entries'
    );
    assert.ok(
      tokens.some((token) => token.startsWith("'sha256-")),
      'CSP script-src must include hashes for inline bootstrap scripts'
    );
    assert.deepEqual(
      tokens.filter((token) => /^https?:/.test(token) || token.includes('*.')),
      [],
      'CSP script-src must not rely on script host allowlists'
    );
  });

  it('disables Zod parser JIT because production script-src forbids unsafe-eval', () => {
    const csp = getHeaderValue('Content-Security-Policy');
    const tokens = getCspDirectiveTokens(csp, 'script-src');
    assert.ok(!tokens.includes("'unsafe-eval'"), 'production script-src must not allow unsafe-eval');
    assert.match(
      mainSource,
      /import '\.\/bootstrap\/zod-csp';/,
      'main.ts must apply the Zod CSP bootstrap before the app graph'
    );
    // Zod v4 runs its `new Function` probe when a z.object() is constructed,
    // so any script module evaluated before zod-csp could trip the CSP.
    // Spans lines so `import {\n  a,\n} from 'x';` counts as an import of 'x'.
    const scriptImportsOf = (source) =>
      [...source.matchAll(/^import\s(?:[^'";]*?\sfrom\s)?['"]([^'"]+)['"]/gm)]
        .map((match) => match[1])
        .filter((specifier) => !specifier.endsWith('.css'));
    assert.deepEqual(
      scriptImportsOf("import './a.css';\nimport {\n  one,\n  two,\n} from './early';\nimport type { T } from './t';\nimport './bootstrap/zod-csp';\n"),
      ['./early', './t', './bootstrap/zod-csp'],
      'the import scan must see multiline and type-only declarations'
    );
    const scriptImports = scriptImportsOf(mainSource);
    assert.equal(
      scriptImports[0],
      './bootstrap/zod-csp',
      'zod-csp must be the first script import in main.ts so no module graph evaluates before it'
    );
    assert.match(
      zodCspSource,
      /configureZod\(\{\s*jitless:\s*true\s*\}\)/,
      'Zod must stay on the non-JIT parser path under the hardened CSP'
    );
  });

  it('CSP frame-src includes Clerk origin for auth modals', () => {
    const csp = getHeaderValue('Content-Security-Policy');
    const frameSrc = csp.match(/frame-src\s+([^;]+)/)?.[1] ?? '';
    assert.ok(
      frameSrc.includes('clerk.accounts.dev') || frameSrc.includes('clerk.worldmonitor.app'),
      'CSP frame-src must include Clerk origin for sign-in modal'
    );
  });

  it('docker/nginx CSP frame-src includes Clerk origin for auth modals', () => {
    // Parity with the Vercel/index.html frame-src above. The sign-in modal itself
    // renders in-DOM (no clerk-origin iframe today), so this is defense-in-depth
    // for self-hosted deploys should Clerk reintroduce a handshake iframe — and it
    // keeps the docker surface from silently drifting from the hosted one.
    const nginxCsp = getNginxHeaderValue('Content-Security-Policy');
    assert.ok(nginxCsp, 'nginx-security-headers.conf must have a Content-Security-Policy header');
    const frameSrc = nginxCsp.match(/frame-src\s+([^;]+)/)?.[1] ?? '';
    assert.ok(
      frameSrc.includes('clerk.accounts.dev') || frameSrc.includes('clerk.worldmonitor.app'),
      'docker/nginx CSP frame-src must include Clerk origin for the self-hosted sign-in modal'
    );
  });

  it('CSP frame directives include every variant hostname', () => {
    const variantHosts = getVariantHosts();
    const headerCsp = getHeaderValue('Content-Security-Policy');
    const indexHtml = readFileSync(resolve(__dirname, '../index.html'), 'utf-8');
    assert.equal(hasCspMeta(indexHtml), false, 'index.html must not ship a CSP meta tag');
    const nginxCsp = getNginxHeaderValue('Content-Security-Policy');
    assert.ok(nginxCsp, 'nginx-security-headers.conf must have a Content-Security-Policy header');

    const surfaces = [
      ['vercel frame-src', getCspDirectiveTokens(headerCsp, 'frame-src')],
      ['vercel frame-ancestors', getCspDirectiveTokens(headerCsp, 'frame-ancestors')],
      ['nginx frame-src', getCspDirectiveTokens(nginxCsp, 'frame-src')],
      ['nginx frame-ancestors', getCspDirectiveTokens(nginxCsp, 'frame-ancestors')],
    ];

    for (const [label, tokens] of surfaces) {
      const missing = variantHosts.filter((host) => !tokens.includes(`https://${host}`));
      assert.deepEqual(
        missing,
        [],
        `${label} is missing variant host(s): ${missing.join(', ')}`
      );
    }
  });

  it('CSP framing rejects unrelated Vercel projects while preserving same-origin previews and the toolbar', () => {
    const csp = getHeaderValue('Content-Security-Policy');
    for (const directive of ['frame-src', 'frame-ancestors']) {
      const tokens = getCspDirectiveTokens(csp, directive);
      assert.ok(tokens.includes("'self'"), `${directive} must allow same-origin preview frames`);
      assert.ok(tokens.some((token) => token === 'https://vercel.live'), `${directive} must allow the Vercel toolbar`);
      assert.ok(!tokens.includes('https://*.vercel.app'), `${directive} must not trust every Vercel team`);
    }
    assert.deepEqual(findOpenFrameSources(getCspDirectiveTokens(csp, 'frame-ancestors')), []);
  });

  // Per-file assertions, so the built /pro pages drop out of the population
  // rather than taking the five committed files down with them (#6898).
  it('HTML entry script tags carry the nonce trusted by the header CSP', () => {
    const indexHtml = readFileSync(resolve(__dirname, '../index.html'), 'utf-8');
    const headerCsp = getHeaderValue('Content-Security-Policy');
    assert.equal(hasCspMeta(indexHtml), false, 'index.html must not ship a CSP meta tag');
    assert.ok(
      getCspDirectiveTokens(headerCsp, 'script-src').includes(`'nonce-${STATIC_SCRIPT_NONCE}'`),
      'header script-src must trust the static entry-script nonce'
    );
    assert.match(
      viteConfigSource,
      /cspNonce:\s*STATIC_SCRIPT_NONCE/,
      'Vite must stamp emitted HTML entry scripts with the nonce trusted by the header CSP'
    );
    assert.match(
      proViteConfigSource,
      /cspNonce:\s*STATIC_SCRIPT_NONCE/,
      'Pro Vite builds must stamp emitted HTML entry scripts with the nonce trusted by the header CSP'
    );

    const externalScriptFiles = withoutUnbuiltProPaths(GLOBAL_CSP_EXTERNAL_SCRIPT_HTML_FILES);
    assert.ok(
      externalScriptFiles.length > 0,
      'external-script HTML population is empty — this guard would pass vacuously',
    );
    for (const file of externalScriptFiles) {
      const html = readFileSync(resolve(__dirname, '..', file), 'utf-8');
      assert.equal(hasCspMeta(html), false, `${file} must not ship a CSP meta tag`);
      const scriptTags = getExternalScriptTags(html);
      assert.ok(scriptTags.length > 0, `${file} must have at least one external entry script`);
      const missingNonce = scriptTags.filter((tag) => !new RegExp(`\\bnonce=["']${STATIC_SCRIPT_NONCE}["']`).test(tag));
      assert.deepEqual(
        missingNonce,
        [],
        `${file} has parser-inserted external scripts without the CSP nonce`
      );
    }
  });

  it('CSP script-src is in sync between vercel.json header and docker/nginx-security-headers.conf', () => {
    const headerCsp = getHeaderValue('Content-Security-Policy');
    const nginxCsp = getNginxHeaderValue('Content-Security-Policy');
    assert.ok(nginxCsp, 'nginx-security-headers.conf must have a Content-Security-Policy header');

    const headerTokens = getCspDirectiveTokens(headerCsp, 'script-src');
    const nginxTokens = getCspDirectiveTokens(nginxCsp, 'script-src');

    const onlyHeader = headerTokens.filter((token) => !nginxTokens.includes(token));
    const onlyNginx = nginxTokens.filter((token) => !headerTokens.includes(token));

    assert.deepEqual(onlyHeader, [],
      `script-src tokens in vercel.json but missing from nginx-security-headers.conf: ${onlyHeader.join(', ')}. ` +
      'Self-hosted docker users must have the same CSP parity.');
    assert.deepEqual(onlyNginx, [],
      `script-src tokens in nginx-security-headers.conf but missing from vercel.json: ${onlyNginx.join(', ')}. ` +
      'Self-hosted docker users must have the same CSP parity.');

    const nginxScriptSrc = nginxCsp.match(/script-src\s+([^;]+)/)?.[1] ?? '';
    assert.ok(!nginxScriptSrc.includes("'unsafe-inline'"), "nginx script-src must not contain 'unsafe-inline' to maintain CSP parity with Vercel.");
  });

  it('CSP payment frame and form directives stay in sync between Vercel and docker/nginx', () => {
    const headerCsp = getHeaderValue('Content-Security-Policy');
    const nginxCsp = getNginxHeaderValue('Content-Security-Policy');
    assert.ok(nginxCsp, 'nginx-security-headers.conf must have a Content-Security-Policy header');

    for (const directive of ['frame-src', 'form-action']) {
      const headerTokens = getCspDirectiveTokens(headerCsp, directive);
      const nginxTokens = getCspDirectiveTokens(nginxCsp, directive);
      const onlyHeader = headerTokens.filter((token) => !nginxTokens.includes(token));
      const onlyNginx = nginxTokens.filter((token) => !headerTokens.includes(token));

      assert.deepEqual(onlyHeader, [],
        `${directive} tokens in vercel.json but missing from nginx-security-headers.conf: ${onlyHeader.join(', ')}. ` +
        'Payment/auth iframe and form targets must stay deploy-surface identical.');
      assert.deepEqual(onlyNginx, [],
        `${directive} tokens in nginx-security-headers.conf but missing from vercel.json: ${onlyNginx.join(', ')}. ` +
        'Payment/auth iframe and form targets must stay deploy-surface identical.');
    }
  });

  it('CSP frame-src stays a bounded host allowlist (load-bearing for a Sentry suppression rule)', () => {
    // `shouldSuppressCspViolation` in src/main.ts discards frame-src violation
    // reports for `div.show` on the argument that frame-src enumerates every
    // host we embed, so a host we never reference can only have been injected
    // from outside. That argument holds only while the directive stays a closed
    // allowlist -- adding a scheme-wide or wildcard source would make foreign
    // frames legal, and the suppression would then be hiding a real policy
    // change rather than third-party noise. The existing frame-src tests pin
    // that Clerk is PRESENT and that the deploy surfaces agree; neither would
    // fail on a widening, so this pins the property the suppression depends on.
    for (const [label, csp] of [
      ['vercel.json', getHeaderValue('Content-Security-Policy')],
      ['docker/nginx', getNginxHeaderValue('Content-Security-Policy')],
    ]) {
      assert.ok(csp, `${label} must have a Content-Security-Policy header`);
      const tokens = getCspDirectiveTokens(csp, 'frame-src');
      assert.ok(tokens.length > 0, `${label} must declare an explicit frame-src`);
      const open = findOpenFrameSources(tokens);
      assert.deepEqual(open, [],
        `${label} frame-src must stay a bounded host allowlist; found open source(s): ${open.join(', ')}. ` +
        'The div.show suppression in src/main.ts assumes any non-allowlisted frame is third-party injection.');
    }
  });

  it('the frame-src allowlist guard actually fires on a widening', () => {
    // The first version of this guard tested `token.startsWith('*.')`, which can
    // never match: getCspDirectiveTokens returns tokens WITH their scheme
    // (`https://*.vercel.app`). It therefore passed while dead. Drive the
    // predicate directly against widenings written the way they'd really appear.
    for (const widened of [
      'https://*.vercel.app', // arbitrary projects on other Vercel teams
      'https://*.evil.com',   // a new vendor wildcard
      'https://*',            // scheme-wide with a wildcard host
      'http://*.evil.com',
      '*',
      'https:',
      '*.evil.com',           // scheme-less
    ]) {
      assert.deepEqual(findOpenFrameSources([widened]), [widened],
        `guard must flag ${widened} as an open frame-src source`);
    }
    // ...and must stay quiet on the bounded sources the policy legitimately has.
    assert.deepEqual(
      findOpenFrameSources(["'self'", 'https://www.worldmonitor.app', ...KNOWN_FRAME_WILDCARDS]),
      []
    );
  });

  it('security.txt exists in public/.well-known/', () => {
    const secTxt = readFileSync(resolve(__dirname, '../public/.well-known/security.txt'), 'utf-8');
    assert.match(secTxt, /^Contact:/m, 'security.txt must have a Contact field');
    assert.match(secTxt, /^Expires:/m, 'security.txt must have an Expires field');
  });

  it('security.txt points GitHub disclosures at the repository SECURITY.md names', () => {
    const secTxt = readFileSync(resolve(__dirname, '../public/.well-known/security.txt'), 'utf-8');
    const securityMd = readFileSync(resolve(__dirname, '../SECURITY.md'), 'utf-8');
    const policyRepo = securityMd.match(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/security\/advisories\/new/)?.[1];
    assert.ok(policyRepo, 'SECURITY.md must link the private vulnerability reporting form');

    const githubUrls = [...secTxt.matchAll(/https:\/\/github\.com\/[^\s]+/g)].map(([url]) => url);
    assert.ok(githubUrls.length > 0, 'security.txt must offer a GitHub disclosure channel');
    for (const url of githubUrls) {
      assert.ok(url.startsWith(`https://github.com/${policyRepo}/`), `${url} must name ${policyRepo}`);
    }
    assert.match(secTxt, new RegExp(`^Contact: https://github\\.com/${policyRepo}/security/advisories/new$`, 'm'));
    assert.match(secTxt, new RegExp(`^Policy: https://github\\.com/${policyRepo}/security/policy$`, 'm'));
  });
});

describe('embeddable map route guardrails', () => {
  it('registers embed.html as a Vite HTML entry', () => {
    assert.match(viteConfigSource, /embed:\s*resolve\(__dirname,\s*'embed\.html'\)/);
  });

  it('rewrites /embed to the dedicated embed.html entry', () => {
    // #6575: the SPA catch-all this rule used to precede is gone; the explicit
    // /embed rewrite only needs to beat filesystem resolution, which it does.
    const rewrite = vercelConfig.rewrites.find((r) => r.source === '/embed');
    assert.ok(rewrite, 'expected /embed rewrite');
    assert.equal(rewrite.destination, '/embed.html');
  });

  it('keeps /embed and /embed.html off the dashboard document and the SPA cache header', () => {
    // #6575: no dashboard-serving rewrite may match the public embed entry.
    for (const path of ['/embed', '/embed.html']) {
      const shadow = vercelConfig.rewrites.find((r) =>
        r.destination === DASHBOARD_HTML_DESTINATION && sourceToRegExp(r.source).test(path)
      );
      assert.equal(shadow, undefined, path + ' must serve the public embed entry, not the app shell');
    }
    assert.ok(SPA_HTML_CACHE_SOURCE.includes('|embed|embed\\.html|'), 'HTML cache catch-all must keep excluding the public embed entry');
    assert.equal(getCacheHeaderValue(SPA_HTML_CACHE_SOURCE), 'private, no-cache, must-revalidate');
  });

  it('no vercel.json rule re-enables shared caching of /api/geo', () => {
    // /api/geo's body IS the caller's IP-geo, so it ships `Cache-Control: no-store`
    // (api/geo.js) and tests/geo-per-visitor-cache.test.mts pins that. But a
    // vercel.json header rule is ADDITIVE and outranks the handler at the CDN --
    // Vercel reads Vercel-CDN-Cache-Control > CDN-Cache-Control > Cache-Control --
    // so adding a cache directive to the existing `/api/(.*)` block would make the
    // per-visitor body shared-cacheable again while the handler-level test stays
    // green. This is the half of that guard the handler test cannot see.
    // Judge the VALUE, not just the header name: a deployment rule that sets
    // `Vercel-CDN-Cache-Control: no-store` reinforces the endpoint's contract and
    // must not fail CI. Only a value a shared cache may actually store is an
    // offender. Shares one predicate with the handler-level guard so the two
    // cannot drift apart.
    const offenders = [];
    for (const rule of vercelConfig.headers) {
      if (!sourceToRegExp(rule.source).test('/api/geo')) continue;
      for (const header of rule.headers ?? []) {
        if (!CACHE_POLICY_HEADER_NAME.test(header.key)) continue;
        if (isSharedCacheable(header.value)) {
          offenders.push(`${rule.source} -> ${header.key}: ${header.value}`);
        }
      }
    }
    assert.deepEqual(
      offenders,
      [],
      'a vercel.json rule sets a cache-policy header on /api/geo, overriding the handler no-store at the CDN',
    );
  });

  it('the /api/geo cache guard judges header values, not just header names', () => {
    // Control for the guard above, both directions. A deployment rule that pins a
    // non-storable policy REINFORCES the endpoint's contract and must not be
    // reported; only a storable value is an offender.
    assert.equal(isSharedCacheable('no-store'), false, 'a no-store deployment rule must not be flagged');
    assert.equal(isSharedCacheable('private, max-age=300'), false);
    assert.equal(isSharedCacheable('public, s-maxage=3600'), true);
    assert.equal(isSharedCacheable('max-age=300'), true, 'bare max-age is still shared-storable');
    assert.ok(CACHE_POLICY_HEADER_NAME.test('Vercel-CDN-Cache-Control'));
    assert.ok(CACHE_POLICY_HEADER_NAME.test('Cloudflare-CDN-Cache-Control'));
    assert.equal(CACHE_POLICY_HEADER_NAME.test('RateLimit-Limit'), false);
  });

  it('the /api/geo cache guard is wired to a rule source that really matches it', () => {
    // Positive control for the guard above: prove sourceToRegExp actually matches
    // /api/geo against a real rule in the file. Without this, a change to the
    // matcher (or a renamed route) would make the guard vacuous -- it would scan
    // zero rules and pass forever.
    const matching = vercelConfig.headers.filter((rule) => sourceToRegExp(rule.source).test('/api/geo'));
    assert.ok(
      matching.some((rule) => rule.source === '/api/(.*)'),
      'expected the /api/(.*) header rule to match /api/geo; the cache guard above scans nothing if it does not',
    );
  });

  it('keeps the global security header anti-framing rule off the embed entries', () => {
    // Both /embed (partner iframe) and /wm-widget-sandbox.html (agent widget
    // sandbox) need cross-origin framing + their own dedicated CSP; the
    // global SAMEORIGIN/dashboard-CSP rule must skip both.
    assert.equal(GLOBAL_SECURITY_HEADER_SOURCE, '/((?!docs|embed|embed\\.html|wm-widget-sandbox\\.html).*)');
    const globalXfo = getHeaderValueForSource(GLOBAL_SECURITY_HEADER_SOURCE, 'X-Frame-Options');
    assert.equal(globalXfo, 'SAMEORIGIN');
  });

  it('/wm-widget-sandbox.html keeps its dedicated headers instead of inheriting app XFO/CSP', () => {
    const source = '/wm-widget-sandbox.html';
    assert.equal(
      sourceToRegExp(GLOBAL_SECURITY_HEADER_SOURCE).test(source),
      false,
      `${source} must not match the global security-header rule`,
    );
    assert.equal(getHeaderValueForSource(source, 'X-Frame-Options'), null);
    const csp = getHeaderValueForSource(source, 'Content-Security-Policy') ?? '';
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /(?:^|;\s*)sandbox allow-scripts(?:;|$)/, 'sandbox response must retain script execution in an opaque origin');
    assert.equal(
      getHeaderValueForSource(source, 'Cache-Control'),
      'public, max-age=0, must-revalidate',
      'unversioned sandbox policy documents must revalidate on every request',
    );
  });

  for (const source of ['/embed', '/embed.html']) {
    it(`${source} allows cross-origin iframe embedding without inheriting app XFO`, () => {
      const headers = getHeadersForSource(source);
      assert.ok(headers.length > 0, `${source} must have an explicit header rule`);
      assert.equal(getHeaderValueForSource(source, 'X-Frame-Options'), null);
      assert.equal(getHeaderValueForSource(source, 'Cache-Control'), 'private, no-cache, must-revalidate');
      const csp = getHeaderValueForSource(source, 'Content-Security-Policy');
      const permissionsPolicy = getHeaderValueForSource(source, 'Permissions-Policy');
      assert.ok(csp, `${source} must have a CSP`);
      assert.ok(permissionsPolicy?.includes('tools=()'), `${source} must explicitly deny WebMCP tools`);
      assert.ok(!permissionsPolicy?.includes('tools=(self)'), `${source} must not expose same-origin WebMCP tools`);
      assert.match(csp, /frame-ancestors \*/);
      assert.match(csp, /script-src 'self'(?:;|$)/);
      assert.doesNotMatch(csp, /clerk|dodopayments|stripe/);
      assert.ok(!getCspDirectiveTokens(csp, 'script-src').includes("'unsafe-inline'"));
    });
  }

  it('keeps Docker embed routes on the locked-down embed security headers', () => {
    const nginxTemplate = readFileSync(resolve(__dirname, '../docker/nginx.conf.template'), 'utf-8');
    assert.match(nginxTemplate, /location = \/embed \{[\s\S]*?include \/etc\/nginx\/embed_security_headers\.conf;/);
    assert.match(nginxTemplate, /location = \/embed\.html \{[\s\S]*?include \/etc\/nginx\/embed_security_headers\.conf;/);
    assert.match(frontendDockerfileSource, /COPY docker\/nginx-embed-security-headers\.conf \/etc\/nginx\/embed_security_headers\.conf/);
    assert.match(dockerNginxSource, /location = \/embed \{[\s\S]*?add_header Permissions-Policy "camera=\(\), microphone=\(\), geolocation=\(\), accelerometer=\(\)/);
    assert.match(dockerNginxSource, /location = \/embed\.html \{[\s\S]*?add_header Permissions-Policy "camera=\(\), microphone=\(\), geolocation=\(\), accelerometer=\(\)/);

    const lockedPolicy = getHeaderValueForSource('/embed', 'Permissions-Policy');
    const dockerLockedPolicy = getNginxHeaderValueFrom('docker/nginx-embed-security-headers.conf', 'Permissions-Policy');
    assert.equal(dockerLockedPolicy, lockedPolicy, 'Docker embed Permissions-Policy must match Vercel embed policy');
    for (const directive of [
      'accelerometer=()',
      'bluetooth=()',
      'gyroscope=()',
      'magnetometer=()',
      'picture-in-picture=()',
      'payment=()',
      'tools=()',
    ]) {
      assert.ok(dockerLockedPolicy.includes(directive), `Docker embed policy must keep ${directive}`);
    }

    const dockerEmbedCsp = getNginxHeaderValueFrom('docker/nginx-embed-security-headers.conf', 'Content-Security-Policy');
    assert.equal(dockerEmbedCsp, getHeaderValueForSource('/embed', 'Content-Security-Policy'));
  });

  it('serves /embed.js as a cross-origin loader without iframe CSP', () => {
    assert.equal(getHeaderValueForSource('/embed.js', 'Access-Control-Allow-Origin'), '*');
    assert.equal(getHeaderValueForSource('/embed.js', 'Cache-Control'), 'public, max-age=3600');
    assert.equal(getHeaderValueForSource('/embed.js', 'Cross-Origin-Resource-Policy'), 'cross-origin');
    assert.equal(getHeaderValueForSource('/embed.js', 'Content-Security-Policy'), null);
    assert.equal(getHeaderValueForSource('/embed.js', 'X-Frame-Options'), null);

    const nginxTemplate = readFileSync(resolve(__dirname, '../docker/nginx.conf.template'), 'utf-8');
    assert.match(nginxTemplate, /location = \/embed\.js \{[\s\S]*?Access-Control-Allow-Origin "\*"/);
    assert.match(dockerNginxSource, /location = \/embed\.js \{[\s\S]*?Access-Control-Allow-Origin "\*"/);
    assert.doesNotMatch(
      dockerNginxSource.match(/location = \/embed\.js \{[\s\S]*?\n {4}\}/)?.[0] ?? '',
      /frame-ancestors/,
    );
  });

  it('self-hosted docker/nginx.conf SPA fallback ships the full dashboard CSP', () => {
    // Image A (root Dockerfile -> docker/nginx.conf, nginx + Node API under
    // supervisord) inlines headers per location instead of including
    // security_headers.conf. The SPA fallback (location /) must still carry the
    // dashboard CSP, or the containerized dashboard runs CSP-less while /embed
    // stays locked down.
    const canonicalCsp = getNginxHeaderValue('Content-Security-Policy');
    assert.ok(canonicalCsp, 'docker/nginx-security-headers.conf must define a dashboard CSP');

    const block = dockerNginxSource.match(/\n {4}location \/ \{\n([\s\S]*?)\n {4}\}/);
    assert.ok(block, 'docker/nginx.conf must define a location / block');
    const cspLine = block[1]
      .split('\n')
      .find((line) => /add_header Content-Security-Policy "/.test(line));
    assert.ok(cspLine, 'docker/nginx.conf location / must ship a Content-Security-Policy header');
    const value = cspLine.match(/add_header Content-Security-Policy "(.*)" always;/)?.[1];
    assert.ok(value, 'could not extract CSP value from docker/nginx.conf location / Content-Security-Policy line');
    assert.equal(
      value,
      canonicalCsp,
      'docker/nginx.conf location / CSP must match docker/nginx-security-headers.conf (and thus vercel.json)',
    );
  });
});

describe('self-hosted docker nginx SPA entry', () => {
  it('both nginx confs serve dashboard.html as the SPA entry', () => {
    // dashboardHtmlOutputPlugin (vite.config.ts, !isDesktopBuild) renames the
    // built SPA entry index.html -> dashboard.html for every web build, so dist/
    // ships no index.html. BOTH self-hosted images must point the `index`
    // directive and the SPA fallback at dashboard.html, or `/` 403s:
    //   root Dockerfile   -> docker/nginx.conf          (docker-compose stack)
    //   docker/Dockerfile -> docker/nginx.conf.template (published ghcr image)
    for (const conf of ['docker/nginx.conf', 'docker/nginx.conf.template']) {
      const src = readFileSync(resolve(__dirname, `../${conf}`), 'utf-8');
      assert.match(src, /^\s*index dashboard\.html index\.html;/m, `${conf}: index directive must prefer dashboard.html then serve corpus index.html`);
      assert.match(src, /try_files \$uri \$uri\/ \$uri\/index\.html \/dashboard\.html;/, `${conf}: SPA fallback must serve corpus index.html before /dashboard.html`);
      assert.doesNotMatch(src, /try_files \$uri \$uri\/ \/index\.html;/, `${conf}: must not keep the broken /index.html SPA fallback`);
    }
  });

  it('serves the branded 500 page on document routes only, never on /api/', () => {
    // A server-level error_page is inherited by every location. On /api/ it
    // swapped nginx's 502 for the HTML page and dropped the CORS header the
    // template's /api/ sets with `always` (reproduced in nginx:alpine on #10290).
    for (const conf of ['docker/nginx.conf', 'docker/nginx.conf.template']) {
      const src = readFileSync(resolve(__dirname, `../${conf}`), 'utf-8');
      const blocks = [...src.matchAll(/^ {4}location ([^{]+)\{\n([\s\S]*?)^ {4}\}/gm)]
        .map(([, location, body]) => ({ location: location.trim(), body }));
      const outsideLocations = src.replace(/^ {4}location [^{]+\{\n[\s\S]*?^ {4}\}/gm, '');
      assert.doesNotMatch(outsideLocations, /\berror_page\b/, `${conf}: error_page must not sit at server level, where /api/ inherits it`);
      const root = blocks.find((b) => b.location === '/');
      assert.ok(root, `${conf}: must define location /`);
      assert.match(root.body, /^\s*error_page 500 502 503 504 \/500\.html;/m, `${conf}: location / must serve the branded 500 page`);
      for (const { location, body } of blocks.filter((b) => b.location.includes('/api'))) {
        assert.doesNotMatch(body, /\berror_page\b/, `${conf}: ${location} must keep upstream and nginx error bodies`);
      }
    }
  });
});

// Per-route CSP override for the hosted brief magazine. The renderer
// emits an inline <script> (swipe/arrow/wheel/touch nav IIFE) whose
// hash is NOT on the global script-src allowlist, so the catch-all
// CSP silently blocks it. This rule relaxes script-src to
// 'unsafe-inline' for /api/brief/* only. All Redis-sourced content
// flows through escapeHtml() in brief-render.js before interpolation,
// so unsafe-inline doesn't open an XSS surface.
const getBriefSecurityHeaders = () => {
  const rule = vercelConfig.headers.find((entry) => entry.source === '/api/brief/(.*)');
  return rule?.headers ?? [];
};

const getBriefCspValue = () => {
  const headers = getBriefSecurityHeaders();
  const header = headers.find((h) => h.key.toLowerCase() === 'content-security-policy');
  return header?.value ?? null;
};

describe('brief magazine CSP override', () => {
  it('rule exists for /api/brief/(.*) with a Content-Security-Policy header', () => {
    const csp = getBriefCspValue();
    assert.ok(csp, 'Missing per-route CSP override for /api/brief/(.*) — the magazine nav IIFE will be blocked');
  });

  it('script-src includes unsafe-inline so the nav IIFE can execute', () => {
    const csp = getBriefCspValue();
    const scriptSrc = csp.match(/script-src\s+([^;]+)/)?.[1] ?? '';
    assert.ok(
      scriptSrc.includes("'unsafe-inline'"),
      "brief CSP script-src must include 'unsafe-inline' — without it swipe/arrow nav is silently blocked",
    );
  });

  it('connect-src allows Cloudflare Insights analytics beacon to POST', () => {
    const csp = getBriefCspValue();
    const connectSrc = csp.match(/connect-src\s+([^;]+)/)?.[1] ?? '';
    assert.ok(
      connectSrc.includes('https://cloudflareinsights.com'),
      'brief CSP connect-src must allow cloudflareinsights.com so the CF beacon can POST to /cdn-cgi/rum',
    );
  });

  it('loads fonts only from the site itself (self-hosted brief fonts, no Google Fonts)', () => {
    const csp = getBriefCspValue();
    const styleSrc = csp.match(/style-src\s+([^;]+)/)?.[1] ?? '';
    const fontSrc = csp.match(/font-src\s+([^;]+)/)?.[1] ?? '';
    assert.equal(fontSrc.trim(), "'self' data:");
    assert.doesNotMatch(styleSrc, /googleapis|gstatic/);
  });

  it('keeps tight defaults for non-script directives', () => {
    const csp = getBriefCspValue();
    for (const directive of [
      "default-src 'self'",
      "object-src 'none'",
      "form-action 'none'",
      "base-uri 'self'",
    ]) {
      assert.ok(csp.includes(directive), `brief CSP missing tight directive: ${directive}`);
    }
  });
});

// Agent readiness: RFC 9727 API catalog at /.well-known/api-catalog and
// the build-time copy of the OpenAPI spec from docs/api/ into public/.
// These guardrails protect against:
//   (1) the status endpoint href drifting away from /api/health (the
//       real JSON endpoint; the apex /health serves the SPA HTML);
//   (2) variant build scripts dropping the `npm run build:openapi`
//       prefix and silently shipping web bundles without the spec;
//   (3) the openapi source under docs/ being deleted without a
//       matching removal of the build step;
//   (4) linkset[0] losing its RFC 9727 `item` enumeration (agent
//       crawlers read the catalog anchor's item links to find every API).
describe('agent readiness: api-catalog + openapi build', () => {
  const apiCatalog = JSON.parse(
    readFileSync(resolve(__dirname, '../public/.well-known/api-catalog'), 'utf-8')
  );
  const pkg = JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf-8'));

  const catalogEntry = apiCatalog.linkset[0];
  const apiEntry = apiCatalog.linkset.find((entry) => entry.anchor === 'https://api.worldmonitor.app/');

  it('linkset[0] is the catalog anchor and enumerates each API via RFC 9727 item links', () => {
    assert.equal(catalogEntry.anchor, 'https://worldmonitor.app/.well-known/api-catalog');
    assert.ok(Array.isArray(catalogEntry.item), 'linkset[0] must carry an "item" array (RFC 9727 §4)');
    assert.ok(catalogEntry.item.length > 0, 'linkset[0].item must enumerate at least one API');
    // Each item MUST resolve to a linkset context object that describes that API.
    const anchors = new Set(apiCatalog.linkset.map((entry) => entry.anchor));
    for (const item of catalogEntry.item) {
      assert.ok(item.href, 'each item entry must carry an href');
      assert.ok(
        anchors.has(item.href),
        `item href ${item.href} must match a linkset context anchor`
      );
    }
    const itemHrefs = catalogEntry.item.map((i) => i.href);
    assert.ok(itemHrefs.includes('https://api.worldmonitor.app/'), 'item list must enumerate the REST API host root');
    assert.ok(itemHrefs.includes('https://worldmonitor.app/mcp'), 'item list must enumerate the MCP server');
    assert.ok(
      itemHrefs.includes('https://www.worldmonitor.app/docs/mcp'),
      'item list must enumerate the docs MCP server (#4958 — it ran unadvertised for weeks)'
    );
  });

  // #4958 — Mintlify serves a working docs MCP server (search/retrieval over
  // the documentation) at /docs/mcp; it existed for weeks with zero
  // advertisement anywhere. Every agent-facing discovery surface must name it
  // so multi-surface MCP coverage is discoverable.
  it('advertises the docs MCP server on every discovery surface', () => {
    const docsMcpUrl = 'https://www.worldmonitor.app/docs/mcp';
    for (const surface of ['llms.txt', 'agents.md', 'api/llms.txt']) {
      const content = readFileSync(resolve(__dirname, `../public/${surface}`), 'utf-8');
      assert.ok(content.includes(docsMcpUrl), `public/${surface} must advertise the docs MCP server`);
    }
  });

  it('the docs MCP anchor describes itself with the first-party server-card (service-desc parity with product MCP)', () => {
    const docsAnchor = apiCatalog.linkset.find((e) => e.anchor === 'https://www.worldmonitor.app/docs/mcp');
    assert.ok(docsAnchor, 'api-catalog must carry a context object anchored at the docs MCP endpoint');
    const desc = docsAnchor['service-desc'] ?? [];
    // Must be the first-party card, NOT Mintlify's card (whose url 404s) — #4964 review.
    assert.ok(
      desc.some((d) => d.href === 'https://www.worldmonitor.app/.well-known/mcp/docs-server-card.json'),
      'docs MCP anchor must advertise the first-party server-card as service-desc'
    );
    assert.ok(
      !desc.some((d) => /\/docs\/\.well-known\/mcp\/server-card\.json/.test(d.href)),
      'docs MCP anchor must NOT advertise Mintlify\'s card (its url points at a dead mintlify.dev endpoint)'
    );
  });

  it('the first-party docs server-card advertises the working /docs/mcp endpoint, not the dead mintlify url', () => {
    // The whole point of #4964's fix: a card-following agent must land on an
    // endpoint that actually initializes. worldmonitor.mintlify.dev/mcp 404s;
    // www.worldmonitor.app/docs/mcp returns 200. The committed card must carry
    // the working facade URL and must not smuggle the mintlify.dev host.
    const card = JSON.parse(
      readFileSync(resolve(__dirname, '../public/.well-known/mcp/docs-server-card.json'), 'utf-8')
    );
    const WORKING = 'https://www.worldmonitor.app/docs/mcp';
    assert.equal(card.url, WORKING, 'docs card url must be the working /docs/mcp facade');
    assert.equal(card.serverUrl, WORKING, 'docs card serverUrl must be the working /docs/mcp facade');
    assert.ok(
      !JSON.stringify({ url: card.url, serverUrl: card.serverUrl }).includes('mintlify.dev'),
      'docs card endpoint fields must not point at the dead mintlify.dev host'
    );
    assert.deepEqual(card.remotes, [{ type: 'streamable-http', url: WORKING }], 'docs card remotes[].url must name the facade');
    // Under the v1 $schema the live tools/list is authoritative; the docs
    // server is anonymous, so a copied tools[] only goes stale.
    assert.equal(card.tools, undefined, 'docs card must not carry tools[]');
  });

  it('publishes the docs server card where card-following scanners look', () => {
    // orank resolves a card per MCP server from ai-catalog.json entries or
    // <server URL>/server-card, matched on remotes[].url. The Link header
    // alone left the docs server without a card.
    const catalog = JSON.parse(readFileSync(resolve(__dirname, '../public/.well-known/ai-catalog.json'), 'utf-8'));
    const docsEntry = catalog.entries.find((e) => e.url === 'https://www.worldmonitor.app/.well-known/mcp/docs-server-card.json');
    assert.ok(docsEntry, 'ai-catalog must list the docs MCP server card');
    assert.equal(docsEntry.type, 'application/mcp-server-card+json');

    const rewrites = vercelConfig.rewrites;
    const cardIdx = rewrites.findIndex((r) => r.source === '/docs/mcp/server-card');
    assert.ok(cardIdx >= 0, 'missing /docs/mcp/server-card rewrite');
    assert.equal(rewrites[cardIdx].destination, '/.well-known/mcp/docs-server-card.json');
    assert.equal(getHeaderValueForSource('/docs/mcp/server-card', 'Content-Type'), 'application/json; charset=utf-8');
    assert.equal(getHeaderValueForSource('/docs/mcp/server-card', 'Access-Control-Allow-Origin'), '*');
  });

  it('publishes the product server card at <server URL>/server-card', () => {
    // The server-card extension's per-server location. Scanners that reach the
    // transport on www (orank probes the scanned origin's /mcp) look here, and
    // the card they find names the canonical apex transport.
    const rewrite = vercelConfig.rewrites.find((r) => r.source === '/mcp/server-card');
    assert.ok(rewrite, 'missing /mcp/server-card rewrite');
    assert.equal(rewrite.destination, '/.well-known/mcp/server-card.json');
    assert.equal(getHeaderValueForSource('/mcp/server-card', 'Content-Type'), 'application/json; charset=utf-8');
    assert.equal(getHeaderValueForSource('/mcp/server-card', 'Access-Control-Allow-Origin'), '*');
    assert.equal(getHeaderValueForSource('/mcp/server-card', 'Cache-Control'), 'public, max-age=3600');
    const card = JSON.parse(readFileSync(resolve(__dirname, '../public/.well-known/mcp/server-card.json'), 'utf-8'));
    assert.deepEqual(card.remotes.map((r) => r.url), ['https://worldmonitor.app/mcp']);
  });

  it('the api host root has its own context object', () => {
    assert.ok(apiEntry, 'linkset must contain a context object anchored at https://api.worldmonitor.app/');
  });

  it('status href points at the KEYLESS compact form of /api/health', () => {
    // Two drift classes guarded here:
    //   (1) the SPA lives at /health — a bare-host href would 200 HTML and
    //       look healthy;
    //   (2) #4715 gated detailed /api/health behind an operator key, so the
    //       bare endpoint 401s keyless callers. An advertised status URL must
    //       return 2xx WITHOUT credentials — that is ?compact=1 (#4856; an
    //       agent-journey run read the stale bare-URL advertisement, got 401,
    //       and flagged the whole status surface as broken).
    const statusHref = apiEntry.status[0].href;
    assert.ok(
      statusHref.startsWith('https://api.worldmonitor.app'),
      `status href must be on api.worldmonitor.app, got: ${statusHref}`
    );
    assert.equal(
      statusHref,
      'https://api.worldmonitor.app/api/health?compact=1',
      'status href must be the keyless compact health form'
    );
  });

  it('every vercel.json Link rel="status" advertisement uses the keyless compact form', () => {
    // Same #4715→#4856 drift class as above, for the Link-header copies: an
    // auth-gating change on /api/health must not silently strand the
    // machine-readable status advertisements on a URL that 401s keyless.
    const vercelRaw = readFileSync(resolve(__dirname, '../vercel.json'), 'utf-8');
    const statusLinks = vercelRaw.match(/<[^>]*>;\s*rel=\\"status\\"/g) ?? [];
    assert.ok(statusLinks.length > 0, 'expected at least one Link rel="status" advertisement in vercel.json');
    for (const link of statusLinks) {
      assert.ok(
        link.startsWith('</api/health?compact=1>'),
        `Link rel="status" must point at /api/health?compact=1 (keyless), got: ${link}`
      );
    }
  });

  it('service-meta advertises the machine-readable pricing + support surfaces', () => {
    // Pricing/support were previously discoverable ONLY via llms.txt; agents
    // entering through the Link-header → api-catalog chain never saw them and
    // fell back to slug-guessing (#4854, #4857). RFC 9727 allows arbitrary
    // link relations on a context object; service-meta is the metadata slot.
    const meta = apiEntry['service-meta'];
    assert.ok(Array.isArray(meta) && meta.length > 0, 'api context must carry service-meta entries');
    const hrefs = meta.map((entry) => entry.href);
    // www, not apex: neither path is on the Cloudflare apex-exemption list, so
    // the apex form is a 301 an agent pays for before reaching the file (#7660).
    assert.ok(hrefs.includes('https://www.worldmonitor.app/pricing.md'), 'service-meta must advertise pricing.md');
    assert.ok(
      hrefs.includes('https://www.worldmonitor.app/api/product-catalog'),
      'service-meta must advertise the live product-catalog JSON endpoint'
    );
    assert.ok(hrefs.includes('https://www.worldmonitor.app/support.md'), 'service-meta must advertise support.md');
    assert.ok(hrefs.includes('https://www.worldmonitor.app/agents.md'), 'service-meta must advertise agents.md (#4952)');
    assert.ok(hrefs.includes('https://www.worldmonitor.app/world-monitor.md'), 'service-meta must advertise world-monitor.md');
    assert.ok(hrefs.includes('https://www.worldmonitor.app/api-versioning.md'), 'service-meta must advertise api-versioning.md');
    assert.ok(hrefs.includes('https://www.worldmonitor.app/plugin.json'), 'service-meta must advertise /plugin.json');
    // The Commerce spec lives outside the root openapi bundle (size budget,
    // #4853) — without this link no advertised descriptor reaches it
    // (post-#4867 review finding); Mintlify serves the raw YAML at this URL.
    const commerceSpec = meta.find(
      (entry) => entry.href === 'https://www.worldmonitor.app/docs/openapi/CommerceService.openapi.yaml'
    );
    assert.ok(commerceSpec, 'service-meta must link the Commerce OpenAPI spec');
    assert.equal(commerceSpec.type, 'application/vnd.oai.openapi');
  });

  it('service-desc points at /openapi.yaml with the OpenAPI media type', () => {
    const serviceDesc = apiEntry['service-desc'][0];
    assert.ok(
      serviceDesc.href.endsWith('/openapi.yaml'),
      `service-desc href must end with /openapi.yaml, got: ${serviceDesc.href}`
    );
    assert.equal(serviceDesc.type, 'application/vnd.oai.openapi');
  });

  it('also advertises a JSON service-desc at /openapi.json for JSON-only parsers', () => {
    // Some agent-readiness scanners (ora.ai / orank) run the spec straight
    // through a JSON parser; YAML input trips them ("found but failed to
    // parse"). The JSON mirror is a second service-desc so those scanners
    // have a parseable spec. YAML stays at [0] (human-readable canonical).
    // Read from apiEntry (the api.worldmonitor.app context object), not
    // linkset[0] — since #4691 added the RFC 9727 catalog anchor, linkset[0]
    // is the catalog itself (item enumeration, no service-desc). The sibling
    // /openapi.yaml assertion above already uses apiEntry for the same reason.
    const jsonDesc = apiEntry['service-desc'][1];
    assert.ok(jsonDesc, 'api anchor must have a second service-desc entry (JSON mirror)');
    assert.ok(
      jsonDesc.href.endsWith('/openapi.json'),
      `second service-desc href must end with /openapi.json, got: ${jsonDesc.href}`
    );
    assert.equal(jsonDesc.type, 'application/json');
  });

  it('has a second anchor for the MCP server-card', () => {
    const mcpEntry = apiCatalog.linkset.find((entry) => entry.anchor === 'https://worldmonitor.app/mcp');
    assert.ok(mcpEntry, 'linkset must contain an anchor for https://worldmonitor.app/mcp');
    const mcpServiceDesc = mcpEntry['service-desc']?.[0];
    assert.ok(mcpServiceDesc, 'mcp anchor must have a service-desc entry');
    assert.ok(
      mcpServiceDesc.href.endsWith('/.well-known/mcp/server-card.json'),
      `mcp service-desc href must end with /.well-known/mcp/server-card.json, got: ${mcpServiceDesc.href}`
    );
  });

  it('exposes a build:openapi script that copies docs/api → public/openapi.yaml AND emits public/openapi.json', () => {
    const buildOpenapi = pkg.scripts['build:openapi'];
    assert.ok(buildOpenapi, 'package.json must define scripts["build:openapi"]');
    assert.ok(
      buildOpenapi.includes('docs/api/worldmonitor.openapi.yaml'),
      `build:openapi must reference docs/api/worldmonitor.openapi.yaml, got: ${buildOpenapi}`
    );
    assert.ok(
      buildOpenapi.includes('public/openapi.yaml'),
      `build:openapi must write to public/openapi.yaml, got: ${buildOpenapi}`
    );
    // The JSON mirror (served at /openapi.json for JSON-only scanners) is
    // generated by scripts/build-openapi-json.mjs in the same step.
    assert.ok(
      buildOpenapi.includes('build-openapi-json.mjs'),
      `build:openapi must run scripts/build-openapi-json.mjs to emit public/openapi.json, got: ${buildOpenapi}`
    );
    assert.ok(
      existsSync(resolve(__dirname, '../scripts/build-openapi-json.mjs')),
      'scripts/build-openapi-json.mjs must exist'
    );
  });

  it('no dashboard-serving rewrite can shadow the static /openapi.json spec', () => {
    // #6575: the SPA catch-all is gone, so /openapi.json resolves as a static
    // file by default. Guard that no dashboard rewrite ever matches it again
    // and that the pinned HTML-cache exclusion stays in place.
    const shadow = vercelConfig.rewrites.find((r) =>
      r.destination === DASHBOARD_HTML_DESTINATION && sourceToRegExp(r.source).test('/openapi.json')
    );
    assert.equal(shadow, undefined, '/openapi.json must serve the static spec, not the app shell');
    assert.ok(
      SPA_HTML_CACHE_SOURCE.includes('openapi'),
      'HTML cache catch-all must keep excluding openapi.json'
    );
  });

  it('no dashboard-serving rewrite can shadow the static /plugin.json Agent Plugin manifest', () => {
    const shadow = vercelConfig.rewrites.find((r) =>
      r.destination === DASHBOARD_HTML_DESTINATION && sourceToRegExp(r.source).test('/plugin.json')
    );
    assert.equal(shadow, undefined, '/plugin.json must serve the static manifest, not the app shell');
    assert.ok(
      SPA_HTML_CACHE_SOURCE.includes('plugin\\.json'),
      'HTML cache catch-all must keep excluding plugin.json'
    );
    assert.equal(getHeaderValueForSource('/plugin.json', 'Content-Type'), 'application/json; charset=utf-8');
    assert.equal(getHeaderValueForSource('/plugin.json', 'Access-Control-Allow-Origin'), '*');
    assert.equal(effectiveCacheControl('/plugin.json'), 'public, max-age=3600');
  });

  const declaredVariants = variantDashboardSource
    .match(/WEB_DASHBOARD_VARIANTS\s*=\s*\[([^\]]+)\]/)?.[1]
    .match(/'[^']+'/g)
    ?.map((value) => value.slice(1, -1)) ?? [];

  it('every web-variant build regenerates inventory facts and OpenAPI', () => {
    // build:desktop and build:pro are intentionally excluded — Tauri
    // sidecar builds and the standalone pro-test workspace don't ship
    // the OpenAPI spec.
    assert.ok(declaredVariants?.length, 'WEB_DASHBOARD_VARIANTS extraction must not be empty');

    for (const variant of ['full', ...declaredVariants]) {
      const buildName = `build:${variant}`;
      const prebuildName = `prebuild:${variant}`;
      const script = pkg.scripts[buildName];
      assert.ok(script, `package.json must define scripts["${buildName}"]`);
      assert.ok(
        script.includes('npm run build:openapi'),
        `scripts["${buildName}"] must chain "npm run build:openapi" so the web bundle ships the spec; got: ${script}`
      );
      assert.ok(
        pkg.scripts[prebuildName]?.split(' && ').includes('npm run product:facts'),
        `scripts["${prebuildName}"] must regenerate ignored inventory facts before ${buildName}`,
      );
    }
  });

  it('checks browser and worker types before bundling the dashboard', () => {
    const { scripts } = pkg;
    assert.equal(scripts['typecheck:frontend'], 'npm run typecheck && npm run typecheck:workers');
    assert.match(scripts['typecheck:workers'], /\btsc\b.+\btsconfig\.workers\.json\b/);

    const dashboardBuilds = ['build', 'build:desktop', 'build:full', ...declaredVariants.map((variant) => `build:${variant}`)];
    const otherBuilds = [
      'build:agent-skills', 'build:ai-search', 'build:ai-search:check', 'build:blog', 'build:blog:raw',
      'build:crawlable-corpus', 'build:llms-full', 'build:llms-full:check', 'build:openapi',
      'build:plugin', 'build:pro', 'build:sitemap', 'build:sitemap:check',
    ];
    assert.deepEqual(Object.keys(scripts).filter((name) => /^build(?::|$)/.test(name)).sort(),
      [...dashboardBuilds, ...otherBuilds].sort(), 'Classify every build command');
    for (const name of dashboardBuilds) {
      assert.match(scripts[name], / && npm run typecheck:frontend && (?:cross-env VITE_VARIANT=\w+ )?vite build\b/, name);
    }
    for (const [file, recipe] of [['Dockerfile', dockerfileSource], ['docker/Dockerfile', frontendDockerfileSource]]) {
      assert.match(recipe, /^RUN npm run typecheck:frontend && npx vite build$/m, file);
    }
  });

  it('keeps a prebuild hook so the default `npm run build` path also copies the spec', () => {
    assert.ok(
      pkg.scripts.prebuild?.includes('npm run product:facts'),
      'package.json scripts["prebuild"] must regenerate ignored product and inventory facts',
    );
    assert.ok(
      pkg.scripts.prebuild?.includes('npm run build:openapi'),
      'package.json scripts["prebuild"] must copy the generated OpenAPI spec',
    );
  });

  it('does not regenerate committed product config before build:pro', () => {
    // build:pro runs in the CI unit job immediately before
    // `WM_EXPECT_BUILT_OUTPUT=1 npm run test:data` (#6898). A prebuild:pro hook
    // would fire `npm run product:facts` there and REWRITE the committed
    // generated config on disk -- and
    // tests/product-catalog-freshness.test.mjs proves freshness by reading
    // those files, re-running the generator, and diffing the two. Regenerating
    // first makes both sides identical, so a genuinely stale commit passes.
    // Verified by mutation: staling products.generated.ts fails that suite, and
    // fails it no longer once `npm run product:facts` has run first.
    //
    // Nothing needs the hook: build/build:full regenerate via
    // prebuild/prebuild:full, pro-bundle-freshness.yml has its own
    // `npm run product:facts` step, and .husky/pre-push runs
    // generate-product-config.mjs directly.
    assert.equal(
      pkg.scripts['prebuild:pro'],
      undefined,
      'package.json must NOT define scripts["prebuild:pro"] — it disarms the freshness guard in the CI unit job',
    );
  });

  it('regenerates ignored inventory facts before the Tauri desktop build', () => {
    assert.equal(
      pkg.scripts['prebuild:desktop'],
      'npm run product:facts',
      'Tauri packages api/ and public/ resources, so build:desktop must regenerate ignored facts',
    );
  });

  it('openapi source exists at docs/api/worldmonitor.openapi.yaml', () => {
    // Catches the class of regression where someone cleans generated
    // artifacts and forgets to regenerate before committing — the
    // prebuild step would then fail silently at deploy time.
    const openapiPath = resolve(__dirname, '../docs/api/worldmonitor.openapi.yaml');
    assert.ok(
      existsSync(openapiPath),
      `docs/api/worldmonitor.openapi.yaml must exist — without it, build:openapi fails at deploy time`
    );
  });
});

// The MCP endpoint and OAuth protected-resource metadata must be
// self-consistent per host. The static file that used to live at
// public/.well-known/oauth-protected-resource was replaced with a
// dynamic edge function at api/oauth-protected-resource.ts that
// derives `resource` and `authorization_servers` from the request
// Host header, so every origin (apex / www / api) sees same-origin
// metadata regardless of which host the scanner entered from.
// Scanners like isitagentready.com (and Cloudflare's reference at
// mcp.cloudflare.com) enforce that `authorization_servers[*]` share
// origin with `resource` — this construction guarantees that.
describe('agent readiness: MCP/OAuth origin alignment', () => {
  it('oauth-protected-resource handler returns origin-matching metadata per host', async () => {
    // Runtime test (not source-regex): dynamically import the edge handler
    // and invoke it against synthetic Host headers to prove the response
    // is actually same-origin per host, with correct Vary + Content-Type.
    const mod = await import('../api/oauth-protected-resource.ts');
    const handler = mod.default;
    assert.equal(typeof handler, 'function', 'handler must be the default export');

    const hosts = ['worldmonitor.app', 'www.worldmonitor.app', 'api.worldmonitor.app'];
    for (const host of hosts) {
      const req = new Request(`https://${host}/.well-known/oauth-protected-resource`, {
        headers: { host },
      });
      const res = await handler(req);
      assert.equal(res.status, 200, `status 200 for ${host}`);
      assert.equal(res.headers.get('content-type'), 'application/json', `JSON for ${host}`);
      assert.equal(res.headers.get('vary'), 'Host', `Vary: Host for ${host}`);
      const json = await res.json();
      assert.equal(json.resource, `https://${host}`, `resource matches ${host}`);
      assert.deepEqual(json.authorization_servers, [`https://${host}`], `auth_servers match ${host}`);
      assert.deepEqual(json.bearer_methods_supported, ['header']);
      assert.deepEqual(json.scopes_supported, ['mcp', 'mcp:write']);
    }
  });

  it('MCP server card authentication.resource is a valid https URL on a known host', () => {
    const mcpCard = JSON.parse(
      readFileSync(resolve(__dirname, '../public/.well-known/mcp/server-card.json'), 'utf-8')
    );
    const u = new URL(mcpCard.authentication.resource);
    assert.equal(u.protocol, 'https:');
    assert.ok(
      ['worldmonitor.app', 'www.worldmonitor.app', 'api.worldmonitor.app'].includes(u.host),
      `unexpected host: ${u.host}`
    );
  });

  it('api/mcp.ts resource_metadata is host-derived, not hardcoded', () => {
    // After the structural split (refactor PR), the host-derivation
    // (`requestHost = req.headers.get('host') ?? ...`) lives in
    // api/mcp/handler.ts and the template-literal that emits
    // `resource_metadata="${url}"` lives in api/_www-authenticate.ts (the
    // `wwwAuthHeader` helper, re-exported by api/mcp/auth.ts since #4840 so
    // the gateway's API-key challenge lives alongside it). Concatenate all three so the sub-greps
    // below still see the same byte surface they did pre-split.
    const source = readFileSync(resolve(__dirname, '../api/mcp/handler.ts'), 'utf-8')
      + '\n'
      + readFileSync(resolve(__dirname, '../api/mcp/auth.ts'), 'utf-8')
      + '\n'
      + readFileSync(resolve(__dirname, '../api/_www-authenticate.ts'), 'utf-8');
    // Must NOT contain a hardcoded apex or api URL for resource_metadata —
    // that regressed once (PR #3351 review: apex pointer emitted from
    // api.worldmonitor.app/mcp 401s) and the grep-only test didn't catch it.
    assert.ok(
      !/resource_metadata="https:\/\/(?:api\.)?worldmonitor\.app\/\.well-known\//.test(source),
      'api/mcp.ts must not hardcode resource_metadata URL — derive from request host'
    );
    // Must contain a template-literal construction that uses a host variable.
    assert.match(
      source,
      /resource_metadata="\$\{[A-Za-z_][A-Za-z0-9_]*\}"|`[^`]*resource_metadata="\$\{[^}]+\}"/,
      'api/mcp.ts must construct resource_metadata from a host-derived variable'
    );
    // Must derive the origin from the request, through the shared resolver that
    // validates Host against the allowlist (api/_agent-metadata.ts). Reading the
    // raw header directly would reflect a spoofed Host into the discovery
    // pointer, and could name a host whose metadata document we never serve.
    assert.match(
      source,
      /resolveMetadataOrigin\(req(?:uest)?\)/,
      'api/mcp.ts must derive the resource_metadata origin via resolveMetadataOrigin'
    );
  });

  it('vercel.json rewrites /.well-known/oauth-protected-resource to the edge fn', () => {
    const rewrite = vercelConfig.rewrites.find(
      (r) => r.source === '/.well-known/oauth-protected-resource'
    );
    assert.ok(rewrite, 'expected a rewrite for /.well-known/oauth-protected-resource');
    assert.equal(rewrite.destination, '/api/oauth-protected-resource');
  });

  // RFC 8414 authorization-server metadata is ALSO a dynamic edge fn (was a
  // static file at public/.well-known/oauth-authorization-server). Host
  // derivation keeps `issuer` == the origin the PRM advertises, so ora.ai/orank
  // can cross-check that PRM `authorization_servers` resolves to an AS document
  // whose `issuer` matches — while same-origin also satisfies isitagentready.
  it('oauth-authorization-server handler returns host-derived RFC 8414 metadata + WorkOS agent_auth block', async () => {
    const mod = await import('../api/oauth-authorization-server.ts');
    const handler = mod.default;
    assert.equal(typeof handler, 'function', 'handler must be the default export');

    const hosts = ['worldmonitor.app', 'www.worldmonitor.app', 'api.worldmonitor.app'];
    for (const host of hosts) {
      const req = new Request(`https://${host}/.well-known/oauth-authorization-server`, {
        headers: { host },
      });
      const res = await handler(req);
      assert.equal(res.status, 200, `status 200 for ${host}`);
      assert.equal(res.headers.get('content-type'), 'application/json', `JSON for ${host}`);
      assert.equal(res.headers.get('vary'), 'Host', `Vary: Host for ${host}`);
      assert.equal(res.headers.get('cache-control'), 'public, max-age=3600', `cacheable for ${host}`);
      const json = await res.json();

      // RFC 8414 issuer + endpoints are all self-origin.
      assert.equal(json.issuer, `https://${host}`, `issuer matches ${host}`);
      assert.equal(json.authorization_endpoint, `https://${host}/oauth/authorize`);
      assert.equal(json.token_endpoint, `https://${host}/oauth/token`);
      assert.equal(json.registration_endpoint, `https://${host}/oauth/register`);
      assert.deepEqual(json.code_challenge_methods_supported, ['S256']);
      assert.deepEqual(json.token_endpoint_auth_methods_supported, ['none']);
      assert.deepEqual(json.scopes_supported, ['mcp', 'mcp:write', 'ema_issuer:manage']);
      // Enterprise Managed Auth: Claude exchanges an identity assertion here.
      assert.ok(json.grant_types_supported.includes('urn:ietf:params:oauth:grant-type:jwt-bearer'));

      // WorkOS auth.md agent_auth discovery block (only `anonymous` is honest —
      // WM has no auth.md identity endpoint, so identity_assertion is not advertised).
      assert.ok(json.agent_auth, `agent_auth block present for ${host}`);
      // ora.ai compares skill with the /auth.md published on the scanned domain,
      // so every host names the apex copy. The apex serves it because /auth.md
      // is exempt from the Cloudflare apex→www 301 (ARCHITECTURE.md §2).
      assert.equal(json.agent_auth.skill, 'https://worldmonitor.app/auth.md', `skill is the apex /auth.md for ${host}`);
      assert.equal(json.agent_auth.register_uri, `https://${host}/oauth/register`);
      // auth.md v0.2's identity_endpoint takes {"type":"anonymous"} and returns
      // an identity_assertion; /oauth/register is RFC 7591 DCR, so it must not
      // be advertised under that key.
      assert.equal(json.agent_auth.identity_endpoint, undefined);
      assert.deepEqual(json.agent_auth.identity_types_supported, ['anonymous']);
      // Only `access_token` — an api_key is user-minted (carries a user
      // identity), so it is not an anonymous-registration credential.
      assert.deepEqual(
        json.agent_auth.anonymous.credential_types_supported,
        ['access_token'],
        `anonymous sibling block enumerates credential types for ${host}`
      );
      // The anonymous registration method requires a claim URI (readiness
      // scanners reject the method without it). Anonymous credentials are
      // claimed at authorization time, so claim_uri == the authorization
      // endpoint. Advertised both at the agent_auth top level (parallel to
      // register_uri) and inside the anonymous method object.
      assert.equal(
        json.agent_auth.claim_uri,
        `https://${host}/oauth/authorize`,
        `agent_auth.claim_uri = authorization endpoint for ${host}`
      );
      assert.equal(
        json.agent_auth.anonymous.claim_uri,
        `https://${host}/oauth/authorize`,
        `anonymous method advertises claim_uri for ${host}`
      );
    }
  });

  // The Host header is client-controlled; both discovery handlers derive their
  // origin through the shared allowlist (api/_agent-metadata.ts) so a spoofed
  // Host cannot be reflected into issuer/resource/endpoints. They also guard the
  // HTTP method (read-only docs).
  it('discovery handlers reject spoofed Host (apex fallback) and non-GET methods', async () => {
    const prm = (await import('../api/oauth-protected-resource.ts')).default;
    const as = (await import('../api/oauth-authorization-server.ts')).default;

    // Spoofed / unrecognized Host → apex fallback, never reflected.
    for (const host of ['evil.com', 'worldmonitor.app.evil.com', 'evilworldmonitor.app', 'x.y.worldmonitor.app']) {
      const prmRes = await prm(new Request('https://worldmonitor.app/.well-known/oauth-protected-resource', { headers: { host } }));
      const prmJson = await prmRes.json();
      assert.equal(prmJson.resource, 'https://worldmonitor.app', `PRM must not reflect spoofed host ${host}`);
      assert.deepEqual(prmJson.authorization_servers, ['https://worldmonitor.app']);

      const asRes = await as(new Request('https://worldmonitor.app/.well-known/oauth-authorization-server', { headers: { host } }));
      const asJson = await asRes.json();
      assert.equal(asJson.issuer, 'https://worldmonitor.app', `AS must not reflect spoofed host ${host}`);
      assert.equal(asJson.token_endpoint, 'https://worldmonitor.app/oauth/token', `AS token_endpoint must not carry spoofed host ${host}`);
      assert.equal(asJson.agent_auth.register_uri, 'https://worldmonitor.app/oauth/register');
      assert.equal(asJson.agent_auth.claim_uri, 'https://worldmonitor.app/oauth/authorize', `AS claim_uri must not carry spoofed host ${host}`);
      assert.equal(asJson.agent_auth.anonymous.claim_uri, 'https://worldmonitor.app/oauth/authorize');
    }

    // Legit subdomain still self-describes.
    const variant = await as(new Request('https://tech.worldmonitor.app/.well-known/oauth-authorization-server', { headers: { host: 'tech.worldmonitor.app' } }));
    assert.equal((await variant.json()).issuer, 'https://tech.worldmonitor.app');

    // Method guard: OPTIONS → 204 preflight, other verbs → 405 + Allow, GET → 200.
    for (const handler of [prm, as]) {
      const opt = await handler(new Request('https://worldmonitor.app/x', { method: 'OPTIONS', headers: { host: 'worldmonitor.app' } }));
      assert.equal(opt.status, 204, 'OPTIONS is a CORS preflight');
      assert.equal(opt.headers.get('access-control-allow-methods'), 'GET, HEAD, OPTIONS');

      const post = await handler(new Request('https://worldmonitor.app/x', { method: 'POST', headers: { host: 'worldmonitor.app' } }));
      assert.equal(post.status, 405, 'non-GET/HEAD is rejected');
      assert.equal(post.headers.get('allow'), 'GET, HEAD, OPTIONS');

      const get = await handler(new Request('https://worldmonitor.app/x', { headers: { host: 'worldmonitor.app' } }));
      assert.equal(get.status, 200, 'GET is served');
    }
  });

  it('vercel.json rewrites /.well-known/oauth-authorization-server to the edge fn and the static file is gone', () => {
    const rewrite = vercelConfig.rewrites.find(
      (r) => r.source === '/.well-known/oauth-authorization-server'
    );
    assert.ok(rewrite, 'expected a rewrite for /.well-known/oauth-authorization-server');
    assert.equal(rewrite.destination, '/api/oauth-authorization-server');
    // The static file MUST be deleted — Vercel serves real files before
    // rewrites, so a leftover static doc would shadow the dynamic handler.
    assert.ok(
      !existsSync(resolve(__dirname, '../public/.well-known/oauth-authorization-server')),
      'static public/.well-known/oauth-authorization-server must be removed so the edge fn is not shadowed'
    );
  });
});

// Agent readiness: a WorkOS-spec /auth.md walkthrough that agents can fetch to
// learn the registration flow, cross-linked from the AS metadata agent_auth.skill.
describe('agent readiness: auth.md walkthrough', () => {
  const authMd = readFileSync(resolve(__dirname, '../public/auth.md'), 'utf-8');

  it('opens with its title and describes API key and OAuth authentication', () => {
    assert.match(
      authMd,
      /^# WorldMonitor — Agent Authentication \(auth\.md\)\n/,
      'auth.md must open directly with its H1 for scanner compatibility'
    );
    assert.match(authMd, /API keys?.*OAuth|OAuth.*API keys?/i);
  });

  it('publishes /auth.md with the WorkOS-prescribed sections', () => {
    for (const heading of ['Discover', 'Pick a method', 'Register', 'Claim', 'Use the credential', 'Errors', 'Revocation']) {
      assert.match(
        authMd,
        new RegExp(`^##\\s+${escapeRegExp(heading)}\\s*$`, 'm'),
        `auth.md must have a "## ${heading}" section`
      );
    }
  });

  it('references the auth.md spec and carries the spec anchor keywords', () => {
    assert.ok(authMd.includes('https://workos.com/auth-md'), 'auth.md must reference the WorkOS spec');
    for (const keyword of ['agent_auth', 'register_uri', 'claim_uri', 'identity_assertion', 'id-jag', 'WWW-Authenticate']) {
      assert.ok(authMd.includes(keyword), `auth.md must mention spec keyword: ${keyword}`);
    }
  });

  it('keeps every section header within the scanner read budget (~5 KB truncation)', () => {
    // isitagentready / ora.ai reads only the first ~5 KB of auth.md; any `## `
    // section header past that byte offset is dropped and the section reported
    // missing (regressing auth-md-structure). This has bitten us before, so
    // guard with a conservative ceiling — an edit that bloats an earlier
    // section fails HERE instead of silently regressing the live scan.
    const HEADER_BUDGET = 4800;
    let offset = 0;
    for (const line of authMd.split('\n')) {
      if (line.startsWith('## ')) {
        assert.ok(
          offset < HEADER_BUDGET,
          `"${line.trim()}" starts at byte ${offset}; must be < ${HEADER_BUDGET} to survive the ~5 KB scanner truncation`
        );
      }
      offset += Buffer.byteLength(line, 'utf8') + 1; // + the newline that split() dropped
    }
  });

  it('advertises a register endpoint that resolves (matches the agent_auth register_uri path)', () => {
    assert.match(
      authMd,
      /https:\/\/(?:api\.)?worldmonitor\.app\/oauth\/register/,
      'auth.md must document the reachable /oauth/register endpoint so the discovery chain is not stale'
    );
  });

  it('serves /auth.md as markdown, never the app shell', () => {
    assert.equal(getHeaderValueForSource('/auth.md', 'Content-Type'), 'text/markdown; charset=utf-8');
    assert.equal(getHeaderValueForSource('/auth.md', 'Access-Control-Allow-Origin'), '*');
    // #6575: the SPA catch-all rewrite is gone, so the real file is served (or
    // a deletion 404s) by default. Guard both directions.
    const dashboardShadow = (path) => vercelConfig.rewrites.find((r) =>
      r.destination === DASHBOARD_HTML_DESTINATION && sourceToRegExp(r.source).test(path)
    );
    assert.equal(dashboardShadow('/auth.md'), undefined, '/auth.md must serve the real file, not the dashboard');
    assert.ok(SPA_HTML_CACHE_SOURCE.includes('|auth\\.md|'), 'HTML cache catch-all must keep excluding /auth.md');
  });
});

// orank "Markdown URL fallback": homepage /index.md already returns markdown,
// but the scanner sampled GET /api/download as the content page and then
// requested /api/download.md. That path used to hit api/[...notfound].ts as
// JSON 404. Cloudflare Markdown for Agents cannot fill this gap — it converts
// HTML only when Accept: text/markdown, and /api/download is a 302, not HTML.
describe('agent readiness: /api/download.md URL twin', () => {
  const downloadMdPath = resolve(__dirname, '../public/api/download.md');
  const downloadMd = readFileSync(downloadMdPath, 'utf-8');

  it('publishes heading-led markdown at public/api/download.md', () => {
    assert.ok(existsSync(downloadMdPath), 'expected public/api/download.md (markdown twin of GET /api/download)');
    assert.match(downloadMd, /^# /m, '/api/download.md must open with a heading so scanners accept a non-HTML body');
    assert.match(downloadMd, /platform=windows-exe/);
    assert.match(downloadMd, /platform=macos-arm64/);
    assert.match(downloadMd, /platform=linux-appimage/);
  });

  it('serves /api/download.md as markdown with CORS and a self-canonical Link', () => {
    assert.equal(getHeaderValueForSource('/api/download.md', 'Content-Type'), 'text/markdown; charset=utf-8');
    assert.equal(getHeaderValueForSource('/api/download.md', 'Access-Control-Allow-Origin'), '*');
    assert.equal(
      getHeaderValueForSource('/api/download.md', 'Link'),
      '<https://www.worldmonitor.app/api/download.md>; rel="canonical"'
    );
  });

  it('is not rewritten to the dashboard shell', () => {
    const dashboardShadow = (path) => vercelConfig.rewrites.find((r) =>
      r.destination === DASHBOARD_HTML_DESTINATION && sourceToRegExp(r.source).test(path)
    );
    assert.equal(dashboardShadow('/api/download.md'), undefined, '/api/download.md must serve the static twin, not the dashboard');
    assert.ok(
      SPA_HTML_CACHE_SOURCE.startsWith('/((?!api|'),
      '/api/* (including /api/download.md) must stay outside the HTML-cache catch-all'
    );
  });
});

// orank "Markdown URL fallback" is site-wide (`/docs/auth` → `/docs/auth.md`),
// not a single sampled URL. Static public/*.md files still win (afterFiles).
// Docs Markdown is served by middleware. /index.md stays ahead of the generic fallback. /api/*.md is excluded from this rewrite so
// the filesystem catch-all (api/[...notfound].ts) can emit markdown without
// reintroducing a shadowing /api/:path* rewrite (#4724).
describe('agent readiness: generic markdown URL-fallback rewrite', () => {
  const mdTwinRewrite = vercelConfig.rewrites.find((r) =>
    typeof r.destination === 'string' && r.destination.startsWith('/api/md-twin')
  );
  const rewriteIndex = (source) => vercelConfig.rewrites.findIndex((r) => r.source === source);

  it('rewrites unmatched /{page}.md to /api/md-twin after docs and /index.md', () => {
    assert.ok(mdTwinRewrite, 'expected a generic /{page}.md → /api/md-twin rewrite');
    assert.match(mdTwinRewrite.source, /api\//, 'rewrite must exclude /api/*.md (handled by the not-found catch-all)');
    assert.match(mdTwinRewrite.source, /:mdPath|:path/, 'rewrite must capture the sibling path as a Vercel :param');
    assert.doesNotMatch(
      mdTwinRewrite.source,
      /\(\?</,
      'PCRE named groups are not Vercel :params; destination :mdPath would fail deploy (invalid-route-destination-segment)',
    );
    const mdIdx = vercelConfig.rewrites.indexOf(mdTwinRewrite);
    assert.ok(mdIdx > rewriteIndex('/index.md'), '/index.md → /pro/home.md must stay ahead of the generic .md fallback');
  });

  it('does not reintroduce a shadowing /api/:path* → /api/not-found rewrite', () => {
    const shadow = (vercelConfig.rewrites ?? []).find((r) =>
      r.destination === '/api/not-found' && /^\/api\/(?::[^/]*\*|\(\.\*\))$/.test(r.source ?? '')
    );
    assert.equal(shadow, undefined, 'do not add /api/:path* → /api/not-found; it shadows [rpc].ts gateways (#4724)');
  });

  it('sends content-page .md twins to the generator, not the dashboard shell', () => {
    assert.equal(firstRewriteFor({ host: 'www.worldmonitor.app', path: '/dashboard.md' })?.destination, '/api/md-twin?path=:mdPath');
    assert.equal(firstRewriteFor({ host: 'www.worldmonitor.app', path: '/stocks/AAPL.md' })?.destination, '/api/md-twin?path=:mdPath');
    assert.equal(firstRewriteFor({ host: 'www.worldmonitor.app', path: '/index.md' })?.destination, '/pro/home.md');
    assert.equal(firstRewriteFor({ host: 'www.worldmonitor.app', path: '/api/health.md' }), null);
  });

  it('keeps HTML-cache catch-all from applying to generated .md twins', () => {
    assert.ok(SPA_HTML_CACHE_SOURCE.includes('|.*\\.md$'), 'HTML cache catch-all must exclude every *.md path');
    assert.equal(sourceToRegExp(SPA_HTML_CACHE_SOURCE).test('/dashboard.md'), false);
    assert.equal(sourceToRegExp(SPA_HTML_CACHE_SOURCE).test('/dashboard'), true);
  });

  it('never declares a static canonical over the unbounded generated .md space', () => {
    // The curated twins (pricing.md, developers.md, …) are standalone documents
    // with no HTML sibling, so their literal self-canonical header rules are
    // correct. The generated space is unbounded — /countries/iran.md and an
    // invented /countries/does-not-exist-xyz.md both land on /api/md-twin — so a
    // canonical rule that reached them would mint a self-canonical soft-404 that
    // no handler change can retract (#7860). Only the handler may set a
    // canonical there, and it points at the sibling HTML page.
    const generatedTwins = ['/countries/iran.md', '/countries/does-not-exist-xyz.md', '/stocks/AAPL.md'];
    for (const rule of vercelConfig.headers ?? []) {
      const declaresCanonical = (rule.headers ?? []).some(
        (h) => h.key?.toLowerCase() === 'link' && /rel="?canonical"?/.test(h.value ?? ''),
      );
      if (!declaresCanonical) continue;
      for (const path of generatedTwins) {
        assert.equal(
          sourceToRegExp(rule.source).test(path),
          false,
          `header rule "${rule.source}" declares a canonical over generated twin ${path}`,
        );
      }
    }
  });
});

describe('agent readiness: remaining markdown twins', () => {
  // pricing.md and support.md are advertised in api-catalog service-meta and
  // llms.txt (#4854/#4857), agents.md is the agent-discovery entry point
  // (#4952), so they get the same three-way pinning as auth.md:
  // explicit markdown Content-Type + CORS, catch-all exclusion (deleting or
  // renaming the static file must 404, not silently serve the dashboard HTML
  // misleading-200 the journey runs flagged), and this guard. /ai-search.md
  // joined the set with its canonical Link header (#4999): it is
  // sitemap-listed, and without the catch-all exclusion the SPA cache-header
  // catch-all (later in the headers array) overrides its max-age rule.
  for (const mdPath of ['/pricing.md', '/support.md', '/agents.md', '/ai-search.md', '/world-monitor.md', '/api-versioning.md']) {
    it(`serves ${mdPath} as markdown, never the app shell`, () => {
      assert.equal(getHeaderValueForSource(mdPath, 'Content-Type'), 'text/markdown; charset=utf-8');
      assert.equal(getHeaderValueForSource(mdPath, 'Access-Control-Allow-Origin'), '*');
      // #6575: no dashboard-serving rewrite may match the static markdown page.
      const shadow = vercelConfig.rewrites.find((r) =>
        r.destination === DASHBOARD_HTML_DESTINATION && sourceToRegExp(r.source).test(mdPath)
      );
      assert.equal(shadow, undefined, `${mdPath} must serve the real file, not the dashboard`);
      const token = mdPath.slice(1).replaceAll('.', '\\.');
      assert.ok(SPA_HTML_CACHE_SOURCE.includes(`|${token}|`), `HTML cache catch-all must keep excluding ${mdPath}`);
      assert.ok(
        existsSync(resolve(__dirname, `../public${mdPath}`)),
        `public${mdPath} must exist — it is advertised in api-catalog service-meta and llms.txt`
      );
    });
  }

  // /agent.txt (#4958 follow-up): the when-to-use agent-instruction file
  // (agent.txt convention; telnyx-parity). Same three-way pinning, but plain
  // text rather than markdown.
  it('serves /agent.txt as plain text, never the app shell', () => {
    assert.equal(getHeaderValueForSource('/agent.txt', 'Content-Type'), 'text/plain; charset=utf-8');
    assert.equal(getHeaderValueForSource('/agent.txt', 'Access-Control-Allow-Origin'), '*');
    const dashboardShadow = (path) => vercelConfig.rewrites.find((r) =>
      r.destination === DASHBOARD_HTML_DESTINATION && sourceToRegExp(r.source).test(path)
    );
    assert.equal(dashboardShadow('/agent.txt'), undefined, '/agent.txt must serve the real file, not the dashboard');
    assert.ok(SPA_HTML_CACHE_SOURCE.includes('|agent\\.txt|'), 'HTML cache catch-all must keep excluding /agent.txt');
    const agentTxt = readFileSync(resolve(__dirname, '../public/agent.txt'), 'utf-8');
    assert.match(agentTxt, /When to use/i, 'agent.txt must carry when-to-use guidance');
    assert.ok(agentTxt.includes('https://worldmonitor.app/mcp'), 'agent.txt must point at the MCP server');
  });
});

// PR history: #3204 / #3206 forced the resvg linux-x64-gnu native
// binding into the carousel function via vercel.json
// `functions.includeFiles`. That entire workaround became unnecessary
// once the route moved to @vercel/og on Edge runtime (see
// api/brief/carousel/...), which bundles satori + resvg-wasm with
// Vercel-native support. The `functions` block was removed.
//
// If any future route ever needs a Vercel `functions` config, keep
// in mind: the keys are micromatch globs, NOT literal paths.
// `[userId]` is a character class (match one of u/s/e/r/I/d), not a
// dynamic segment placeholder. Use `api/foo/**` for routes with
// dynamic brackets. See skill `vercel-native-binding-peer-dep-missing`
// for the full story.
describe('vercel.json functions config (none expected after carousel moved to edge)', () => {
  it('does not define any `functions` block (carousel now uses @vercel/og on edge)', () => {
    assert.equal(
      vercelConfig.functions,
      undefined,
      'No routes currently require a functions config. If adding one, ' +
        'remember Vercel treats the key as a micromatch glob — ' +
        '`[userId]` will silently match one of {u,s,e,r,I,d} and your ' +
        'rule will apply to nothing. See skill ' +
        'vercel-native-binding-peer-dep-missing for the gotcha.',
    );
  });
});

// Agent readiness: RFC 8288 Link response headers on the homepage and
// dashboard entry.
// Scanners like isitagentready.com fetch GET / and expect a Link
// header advertising every well-known resource. Each rel is either
// an IANA-registered token (api-catalog, service-desc, service-doc,
// status) or the full IANA URI form (RFC 9728 OAuth rels). The MCP
// card rel carries an absolute apex anchor because the server card
// describes the apex /mcp endpoint, not the document URL being fetched; a
// relative anchor resolves against the www page and names the 410 alias (#9722).
describe('agent readiness: public document Link headers', () => {
  const vercel = JSON.parse(readFileSync(resolve(__dirname, '../vercel.json'), 'utf-8'));

  it('keeps discovery headers off blog and pro asset routes', () => {
    for (const path of ['/blog/_astro/main.js', '/blog/og/post.png', '/blog/images/post.jpg', '/pro/assets/main.js']) {
      assert.equal(effectiveHeader(path, 'Link'), null, path);
    }
  });

  for (const source of ['/', '/dashboard', '/dashboard.html', '/blog', '/blog/', '/blog/glossary/ais/', '/blog/example/', '/pro', '/pro/']) {
    it(`${source} emits a Link header`, () => {
      const linkHeader = { value: effectiveHeader(source, 'Link') };
      assert.ok(linkHeader.value, `expected a Link header on ${source}`);

      // Must advertise each required rel at least once
      const requiredRels = [
        'rel="api-catalog"',
        'rel="service-desc"',
        'rel="service-doc"',
        'rel="status"',
        'rel="http://www.iana.org/assignments/relation/oauth-protected-resource"',
        'rel="http://www.iana.org/assignments/relation/oauth-authorization-server"',
        'rel="mcp-server-card"',
        'rel="agent-skills-index"',
        'rel="deprecation"',
      ];
      for (const rel of requiredRels) {
        assert.ok(
          linkHeader.value.includes(rel),
          `Link header missing ${rel}`
        );
      }

      assert.match(
        linkHeader.value,
        /<\/\.well-known\/mcp\/server-card\.json>[^,]*anchor="https:\/\/worldmonitor\.app\/mcp"/,
        'mcp-server-card rel must carry the absolute canonical anchor; anchor="/mcp" resolves to www/mcp, which answers 410'
      );

      // The docs MCP server (#4958) is advertised in the Link header directly —
      // header-first crawlers should not have to follow rel="api-catalog" to
      // discover the second MCP surface. Same rel as the product card, but
      // anchored to /docs/mcp (the card describes the docs endpoint). We
      // advertise a FIRST-PARTY card (/.well-known/mcp/docs-server-card.json),
      // NOT Mintlify's /docs/.well-known/mcp/server-card.json, because that
      // card's url points at worldmonitor.mintlify.dev/mcp which 404s on
      // initialize — a card-following agent would land on a dead endpoint
      // (#4964 review). The first-party card advertises the working
      // /docs/mcp facade.
      assert.match(
        linkHeader.value,
        /<\/\.well-known\/mcp\/docs-server-card\.json>[^,]*rel="mcp-server-card"[^,]*anchor="\/docs\/mcp"/,
        'docs mcp-server-card rel must point at the first-party /.well-known/mcp/docs-server-card.json with anchor="/docs/mcp"'
      );

      // `service-desc` is advertised twice — the JSON spec (/openapi.json,
      // parseable by JSON-only scanners like ora.ai/orank) first, then the
      // human-readable YAML (/openapi.yaml). Both must be present.
      assert.match(
        linkHeader.value,
        /<\/openapi\.json>; rel="service-desc"; type="application\/json"/,
        'Link header must advertise /openapi.json as a JSON service-desc'
      );
      assert.match(
        linkHeader.value,
        /<\/openapi\.yaml>; rel="service-desc"; type="application\/vnd\.oai\.openapi"/,
        'Link header must still advertise /openapi.yaml as the OpenAPI service-desc'
      );
      assert.match(
        linkHeader.value,
        /<\/api-versioning\.md>; rel="deprecation"; type="text\/markdown"/,
        'Link header must advertise the static REST deprecation policy'
      );

      // Target URIs must be root-relative (start with /, not http://).
      // One target per required rel, plus two rels advertised with a second
      // target: service-desc (/openapi.json + /openapi.yaml) and
      // mcp-server-card (product /mcp card + docs /docs/mcp card) — hence +2.
      const EXTRA_DOUBLE_ADVERTISED_RELS = 2;
      const targetMatches = [...linkHeader.value.matchAll(/<([^>]+)>/g)];
      assert.strictEqual(
        targetMatches.length,
        requiredRels.length + EXTRA_DOUBLE_ADVERTISED_RELS,
        `expected exactly ${requiredRels.length + EXTRA_DOUBLE_ADVERTISED_RELS} link targets, got ${targetMatches.length}`
      );
      for (const [, target] of targetMatches) {
        assert.ok(
          target.startsWith('/'),
          `link target must be root-relative, got ${target}`
        );
      }
    });
  }

  // /dashboard and /dashboard.html serve the same document; their Link headers
  // must stay in lockstep. Hardcoded duplication in vercel.json otherwise
  // silently drifts — this guard catches the drift at CI time.
  it('/dashboard and /dashboard.html Link headers are identical', () => {
    const dashboard = vercel.headers
      .filter((h) => h.source === '/dashboard')
      .flatMap((entry) => entry.headers)
      .find((h) => h.key === 'Link');
    const dashboardHtml = vercel.headers
      .filter((h) => h.source === '/dashboard.html')
      .flatMap((entry) => entry.headers)
      .find((h) => h.key === 'Link');
    assert.strictEqual(dashboard.value, dashboardHtml.value);
  });
});

// Content-Signal (contentsignals.org draft RFC) is declared in TWO places:
// the robots.txt group directive (what agent-readiness scanners read) and the
// origin-wide HTTP response header in vercel.json. The two values must never
// drift apart, and the robots.txt line must live inside the `User-agent: *`
// group (a blank line would end the group and orphan the directive).
// Lighthouse's robots.txt validator safelists `content-signal`, so the
// directive no longer costs SEO points (#4471 history).
describe('agent readiness: Content-Signal declarations', () => {
  const robotsFiles = ['robots.www.txt', 'robots.variant.txt', 'robots.api.txt'];
  const robotsSource = readFileSync(resolve(__dirname, '../public/robots.www.txt'), 'utf-8');

  const headerValue = () => {
    for (const block of vercelConfig.headers ?? []) {
      const hit = (block.headers ?? []).find((h) => h.key === 'Content-Signal');
      if (hit) return hit.value;
    }
    return null;
  };

  it('vercel.json serves an origin-wide Content-Signal header', () => {
    const value = headerValue();
    assert.ok(value, 'vercel.json must carry a Content-Signal response header');
    // Owner decision: training by assistant vendors is welcome (brand recall in
    // future models). The training crawlers are allowed in robots.txt, so the
    // signal must say yes — a `no` here contradicts the crawl rules.
    assert.match(value, /ai-train=yes/);
    assert.match(value, /search=(yes|no)/);
    assert.match(value, /ai-input=(yes|no)/);
  });

  it('every host robots file declares the same Content-Signal inside the User-agent group', () => {
    for (const file of robotsFiles) {
      const source = readFileSync(resolve(__dirname, '../public', file), 'utf-8');
      const lines = source.split('\n');
      const uaIndex = lines.findIndex((l) => l.trim().toLowerCase() === 'user-agent: *');
      assert.ok(uaIndex !== -1, `${file} must have a \`User-agent: *\` group`);
      const signalIndex = lines.findIndex((l) => l.startsWith('Content-Signal:'));
      assert.ok(signalIndex > uaIndex, `${file} Content-Signal must appear after \`User-agent: *\``);
      for (let i = uaIndex + 1; i < signalIndex; i++) {
        assert.notStrictEqual(
          lines[i].trim(),
          '',
          `${file} Content-Signal must not be separated from its User-agent group by a blank line`
        );
      }
      const robotsValue = lines[signalIndex].slice('Content-Signal:'.length).trim();
      assert.strictEqual(
        robotsValue,
        headerValue(),
        `${file} Content-Signal must match the vercel.json header value`
      );
    }
  });

  it('robots.txt declares the same Content-Signal inside the User-agent group', () => {
    const lines = robotsSource.split('\n');
    const uaIndex = lines.findIndex((l) => l.trim().toLowerCase() === 'user-agent: *');
    assert.ok(uaIndex !== -1, 'robots.txt must have a `User-agent: *` group');
    const signalIndex = lines.findIndex((l) => l.startsWith('Content-Signal:'));
    assert.ok(signalIndex > uaIndex, 'Content-Signal directive must appear after `User-agent: *`');
    for (let i = uaIndex + 1; i < signalIndex; i++) {
      assert.notStrictEqual(
        lines[i].trim(),
        '',
        'Content-Signal must not be separated from its User-agent group by a blank line'
      );
    }
    const robotsValue = lines[signalIndex].slice('Content-Signal:'.length).trim();
    assert.strictEqual(
      robotsValue,
      headerValue(),
      'robots.txt Content-Signal must match the vercel.json header value'
    );
  });

  it('every Content-Signal line in robots.txt matches the header (multi-group)', () => {
    // The AI-agent groups added in #4952 carry their own Content-Signal
    // directive; none of the copies may drift from the origin-wide header.
    for (const file of robotsFiles) {
      const signalLines = readFileSync(resolve(__dirname, '../public', file), 'utf-8')
        .split('\n')
        .filter((l) => l.startsWith('Content-Signal:'));
      assert.ok(signalLines.length >= 1, `${file} must declare Content-Signal`);
      for (const line of signalLines) {
        assert.strictEqual(
          line.slice('Content-Signal:'.length).trim(),
          headerValue(),
          `${file} Content-Signal must match the vercel.json header value`
        );
      }
    }
  });
});

// #4952 — a named `User-agent` group replaces the `*` group for that crawler.
// Autonomous search crawlers restate the full `*` rule set. User-triggered
// fetchers keep the bounded path protections but can open shared map links.
// Autonomous AI crawlers (search indexers AND training crawlers of vendors
// whose assistants cite us) share one group. The bulk-scraper group stays a
// hard `Disallow: /`.
describe('agent readiness: robots.txt AI crawler policy', () => {
  const robotsSource = readFileSync(resolve(__dirname, '../public/robots.www.txt'), 'utf-8');

  const groups = parseRobotsGroups(robotsSource);
  const starGroup = groups.find((g) => g.agents.includes('*'));
  const aiAllowGroup = groups.find((g) => g.agents.includes('gptbot'));
  const userFetchGroup = groups.find((g) => g.agents.includes('chatgpt-user'));
  const trainingBlockGroup = groups.find((g) => g.agents.includes('ccbot'));

  const REQUIRED_AI_SEARCH_AGENTS = [
    'oai-searchbot',
    'claude-searchbot',
    'perplexitybot',
    'duckassistbot',
  ];
  // Training crawlers / training-control tokens. Allowed because ai-train=yes.
  const REQUIRED_AI_TRAINING_AGENTS = [
    'gptbot',
    'claudebot',
    'google-extended',
    'applebot-extended',
  ];
  const REQUIRED_USER_FETCH_AGENTS = [
    'chatgpt-user',
    'claude-user',
    'perplexity-user',
    'mistralai-user',
  ];
  const BLOCKED_TRAINING_AGENTS = ['ccbot', 'bytespider'];

  it('explicitly allows the AI search and training crawlers in one named group', () => {
    assert.ok(aiAllowGroup, 'robots.txt must have a named AI crawler group (GPTBot et al.)');
    for (const agent of [...REQUIRED_AI_SEARCH_AGENTS, ...REQUIRED_AI_TRAINING_AGENTS]) {
      assert.ok(
        aiAllowGroup.agents.includes(agent),
        `AI crawler group must include User-agent: ${agent}`
      );
    }
    assert.ok(
      aiAllowGroup.rules.includes('allow: /'),
      'AI search group must Allow: /'
    );
  });

  it('keeps the AI allow-group rules in parity with the `*` group', () => {
    assert.ok(starGroup, 'robots.txt must have a `User-agent: *` group');
    assert.deepStrictEqual(
      [...aiAllowGroup.rules].sort(),
      [...starGroup.rules].sort(),
      'the AI allow-group must restate the exact `*` rule set — named groups do not inherit, so a drift here silently opens /api/ (or blocks paths) for AI crawlers'
    );
  });

  it('keeps user-triggered fetchers in their own crawl-permitting group', () => {
    assert.ok(userFetchGroup, 'robots.txt must have a user-triggered assistant group');
    for (const agent of REQUIRED_USER_FETCH_AGENTS) {
      assert.ok(userFetchGroup.agents.includes(agent), `user fetch group must include User-agent: ${agent}`);
      assert.ok(!aiAllowGroup.agents.includes(agent), `${agent} must not inherit autonomous crawl limits`);
    }
    assert.ok(userFetchGroup.rules.includes('allow: /'), 'user fetch group must Allow: /');
  });

  it('disallows the bulk training-only scrapers entirely', () => {
    assert.ok(trainingBlockGroup, 'robots.txt must have a training-scraper block group (CCBot et al.)');
    for (const agent of BLOCKED_TRAINING_AGENTS) {
      assert.ok(
        trainingBlockGroup.agents.includes(agent),
        `training block group must include User-agent: ${agent}`
      );
    }
    assert.deepStrictEqual(
      trainingBlockGroup.rules,
      ['disallow: /'],
      'training-only scrapers must be blocked with exactly `Disallow: /`'
    );
  });

  it('never lists an allowed AI agent in the blocked group (and vice versa)', () => {
    for (const agent of [
      ...REQUIRED_AI_SEARCH_AGENTS,
      ...REQUIRED_AI_TRAINING_AGENTS,
      ...REQUIRED_USER_FETCH_AGENTS,
    ]) {
      assert.ok(
        !trainingBlockGroup.agents.includes(agent),
        `${agent} drives citations and must not be in the blocked group`
      );
    }
    for (const agent of BLOCKED_TRAINING_AGENTS) {
      assert.ok(
        !aiAllowGroup.agents.includes(agent),
        `${agent} is training-only and must not be in the allow group`
      );
    }
  });

  it('every crawl-permitting group keeps /api/ protected', () => {
    for (const group of groups) {
      if (group.rules.includes('allow: /')) {
        assert.ok(
          group.rules.includes('disallow: /api/'),
          `group [${group.agents.join(', ')}] allows crawling but does not restate Disallow: /api/`
        );
      }
    }
  });
});

// #7660: autonomous crawl groups block unbounded coordinate state and /tmp/
// paths. User-triggered fetchers can follow shared map links.
describe('agent readiness: crawl-budget disallows (#7660)', () => {
  const CRAWL_BUDGET_DISALLOWS = [
    'disallow: /tmp/',
    'disallow: /*?*lat=',
    'disallow: /*?*lon=',
    'disallow: /*?*zoom=',
  ];

  // The inverse half of the contract, and the more important one. robots.txt is
  // a crawl control, not a canonicalization tool: a disallowed URL is never
  // fetched, so Google reads neither its rel=canonical nor its redirect. These
  // families already consolidate — middleware 308s a crawler off ref/
  // wm_referral/utm_* (a 308 passes the link equity that affiliates' pasted
  // /pro?ref=… URLs carry), and wm_content_* answers 200 with a canonical.
  // Blocking them would replace a working mechanism with a worse one.
  const MUST_STAY_CRAWLABLE = [
    'disallow: /*?*ref=',
    'disallow: /*?*wm_referral=',
    'disallow: /*?*wm_content_',
    'disallow: /*?*utm_',
    // `layers` looks like map state but is not what makes the space unbounded.
    // src/utils/urlState.ts sets `zoom` unconditionally on every share URL, so
    // `/*?*zoom=` already catches the whole family; `layers` added no coverage
    // and disallowed the bounded dashboard CTAs build-use-cases.mjs publishes
    // with layers and no coordinates (PR #7689 review).
    'disallow: /*?*layers=',
  ];

  for (const file of ['robots.www.txt', 'robots.variant.txt']) {
    it(`${file} lets user-triggered assistant fetchers open shared map links`, () => {
      const groups = parseRobotsGroups(readFileSync(resolve(__dirname, `../public/${file}`), 'utf-8'));
      const starGroup = groups.find((group) => group.agents.includes('*'));
      const userFetchGroup = groups.find((group) => group.agents.includes('chatgpt-user'));
      assert.ok(starGroup, `${file} must have a default group`);
      assert.ok(userFetchGroup, `${file} must have a user-triggered assistant group`);
      for (const agent of ['chatgpt-user', 'claude-user', 'perplexity-user', 'mistralai-user']) {
        assert.ok(userFetchGroup.agents.includes(agent), `${file} must include ${agent}`);
      }
      const coordinateRules = new Set(CRAWL_BUDGET_DISALLOWS.slice(1));
      const expectedRules = starGroup.rules.filter((rule) => !coordinateRules.has(rule));
      assert.deepStrictEqual(
        [...userFetchGroup.rules].sort(),
        [...expectedRules].sort(),
        `${file} user-triggered fetchers must omit only the coordinate rules`
      );
    });

    it(`${file} carries every crawl-budget disallow in every autonomous crawl group`, () => {
      const groups = parseRobotsGroups(readFileSync(resolve(__dirname, `../public/${file}`), 'utf-8'));
      const crawling = groups.filter((g) => g.rules.includes('allow: /'));
      const autonomous = crawling.filter((g) => !g.agents.includes('chatgpt-user'));
      assert.ok(autonomous.length >= 2, `${file} must have a * group and a named AI group that crawl`);
      for (const group of autonomous) {
        for (const rule of CRAWL_BUDGET_DISALLOWS) {
          assert.ok(
            group.rules.includes(rule),
            `${file} group [${group.agents.join(', ')}] is missing \`${rule.replace('disallow:', 'Disallow:')}\` — ` +
              'robots groups do not inherit, so this crawler still burns budget on the space the others no longer crawl'
          );
        }
      }
      for (const group of crawling) {
        for (const rule of MUST_STAY_CRAWLABLE) {
          assert.ok(
            !group.rules.includes(rule),
            `${file} group [${group.agents.join(', ')}] added \`${rule.replace('disallow:', 'Disallow:')}\` — ` +
              'that family already consolidates via a 308 or a rel=canonical, and a disallowed URL is never ' +
              'fetched, so blocking it strands the signal instead of folding it'
          );
        }
      }
    });
  }

  it('leaves the canonical param-free documents crawlable', () => {
    // The disallows are query-scoped on purpose: `/dashboard` and `/pro` are
    // the consolidation targets the canonicals point at, so blocking the bare
    // paths would delete the pages this change exists to protect.
    for (const file of ['robots.www.txt', 'robots.variant.txt']) {
      const body = readFileSync(resolve(__dirname, `../public/${file}`), 'utf-8');
      assert.doesNotMatch(body, /^Disallow: \/dashboard$/m, `${file} must keep /dashboard crawlable`);
      assert.doesNotMatch(body, /^Disallow: \/docs$/m, `${file} must keep /docs crawlable`);
      for (const line of body.split('\n')) {
        const match = /^Disallow: (\/\*.*)$/.exec(line.trim());
        if (!match) continue;
        assert.match(
          match[1],
          /^\/\*\?\*/,
          `${line.trim()} must be query-scoped (\`/*?*\`) — a bare wildcard would block the canonical document too`
        );
      }
    }
  });

  // Rule presence is not the contract — what the rules MATCH is. This resolves
  // real request paths against the `*` group using Google's documented
  // semantics (`*` = any sequence, `$` = end of URL, longest match wins,
  // Allow beats an equal-length Disallow) so a future edit that quietly
  // narrows or widens a pattern fails here rather than in Search Console.
  describe('resolved against the paths Search Console actually reported', () => {
    const escapeRe = (part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Google's robots.txt path matching: `*` is any sequence, a trailing `$`
    // anchors the end of the URL (query string included), everything else is
    // a literal prefix match.
    const pathMatches = (pattern, path) => {
      const source = pattern.endsWith('$')
        ? `^${pattern.slice(0, -1).split('*').map(escapeRe).join('.*')}$`
        : `^${pattern.split('*').map(escapeRe).join('.*')}`;
      return new RegExp(source).test(path);
    };

    const ruleCache = new Map();
    const starGroupRules = (file) => {
      if (!ruleCache.has(file)) {
        const groups = parseRobotsGroups(readFileSync(resolve(__dirname, `../public/${file}`), 'utf-8'));
        const star = groups.find((g) => g.agents.includes('*'));
        assert.ok(star, `${file} must have a * group`);
        ruleCache.set(
          file,
          star.rules.map((rule) => {
            const [key, ...rest] = rule.split(': ');
            return { allow: key === 'allow', pattern: rest.join(': ') };
          })
        );
      }
      return ruleCache.get(file);
    };

    const isCrawlable = (file, path) => {
      let best = null;
      for (const rule of starGroupRules(file)) {
        if (!pathMatches(rule.pattern, path)) continue;
        if (!best || rule.pattern.length > best.pattern.length) best = rule;
        else if (rule.pattern.length === best.pattern.length && rule.allow) best = rule;
      }
      return best ? best.allow : true;
    };

    // Verbatim shapes from the 2026-09-04 GSC "Page with redirect" and
    // "Not found (404)" exports.
    const BLOCKED = [
      '/?lat=20.0000&lon=0.0000&zoom=1.00&view=global&timeRange=7d&layers=conflicts,bases',
      '/index?lat=NaN&lon=NaN&zoom=2.50&view=america&timeRange=7d&layers=conflicts',
      '/dashboard?lat=20.0000&lon=0.0000&zoom=1.00',
      '/tmp/gem-pipelines.json',
    ];
    const CRAWLABLE = [
      '/',
      '/dashboard',
      '/pro',
      '/countries/iran/',
      '/compare/iran-vs-israel/',
      '/docs/mcp-overview',
      // #7660 proposed Disallow: /docs/_next/ for the 139 stale hashed chunks
      // that 404 after every Mintlify redeploy. Measured instead: a live
      // /docs/* page pulls 76 assets from that prefix, JS and CSS both, and
      // the current deploy's assets carry the same `?dpl=` pin as the stale
      // ones — no pattern separates them. Blocking it would hide every render
      // resource from Googlebot on the pages already stuck in "crawled -
      // currently not indexed", which costs more than a cheap 404.
      '/docs/_next/static/chunks/462bacc63bed9960.css?dpl=dpl_6TpKozpvfbf2eKSzPrrzWSvEC9fx',
      // docs/embed-live-map.mdx documents this exact iframe src. The map-param
      // rules would otherwise stop Googlebot fetching our widget while it
      // renders a partner's page.
      '/embed?layers=conflicts,earthquakes,weather&center=20,0&zoom=1&theme=dark&variant=full',
      '/embed?panel=fear-greed&theme=dark',
      // Bounded, already-consolidating families: the middleware 308 and the
      // rel=canonical only work if the crawler is allowed to fetch them.
      '/pro?ref=affiliate',
      '/pro?wm_referral=abc123',
      '/pro?wm_content_source=use-cases&wm_content_medium=internal',
      '/countries/iran/?utm_source=newsletter',
      '/blog/',
      '/api/llms.txt',
    ];

    for (const file of ['robots.www.txt', 'robots.variant.txt']) {
      it(`${file} blocks the reported crawl-waste URLs`, () => {
        for (const path of BLOCKED) {
          assert.equal(isCrawlable(file, path), false, `${file} must block ${path}`);
        }
      });

      it(`${file} still allows the canonical corpus`, () => {
        for (const path of CRAWLABLE) {
          // /pro and its query forms are deliberately Disallowed on variant
          // hosts (#6835) — /pro/welcome.html stays 200 there.
          if (file === 'robots.variant.txt' && path.startsWith('/pro')) continue;
          assert.equal(isCrawlable(file, path), true, `${file} must keep ${path} crawlable`);
        }
      });
    }

    // Probed against production 2026-09-04: Vercel applies vercel.json
    // `redirects` BEFORE middleware. On a variant host, `/?ref=x` answers
    // 308 -> `/dashboard?ref=x` with the param intact, while the same request
    // on www answers 308 -> `/` with it stripped — so the middleware never
    // runs for `/` there, and crawlerCanonicalUrl() cannot collapse variant
    // map-state URLs.
    //
    // That makes the variant robots rules load-bearing rather than
    // belt-and-braces: they are the ONLY thing keeping a compliant crawler off
    // the variant hosts' share of the space (415 of the 1,000 exported
    // redirect URLs). If the `/` -> `/dashboard` host redirect is ever
    // removed, middleware takes over and this coupling changes — so assert the
    // pair together rather than leaving the dependency unwritten.
    it('keeps the variant map-state rules load-bearing while the / host redirect exists', () => {
      const variantRootRedirect = vercelConfig.redirects.find(
        (r) =>
          r.source === '/' &&
          Array.isArray(r.has) &&
          r.has.some((h) => h.type === 'host' && /tech|finance|commodity|happy|energy/.test(h.value))
      );
      if (!variantRootRedirect) return;
      assert.equal(variantRootRedirect.destination, '/dashboard');
      for (const path of [
        '/?lat=20.0000&lon=0.0000&zoom=1.00',
        '/dashboard?lat=20.0000&lon=0.0000&zoom=1.00',
      ]) {
        assert.equal(
          isCrawlable('robots.variant.txt', path),
          false,
          `robots.variant.txt must block ${path} itself — the middleware collapse never runs on a variant host`
        );
      }
    });

    // The sitemap covers the documents we declare. This covers the links those
    // documents CONTAIN — a different failure, and the one a crawl-budget rule
    // is most likely to cause: publishing a link on ~240 generated pages while
    // telling Google it may not follow it. Blocking a link you keep emitting is
    // the worst of both, and it moves the volume into "Blocked by robots.txt"
    // rather than removing it.
    //
    // Shapes are the ones the corpus builders actually emit: the parameterised
    // dashboard deep links in scripts/build-crawlable-corpus.mjs and
    // scripts/build-research-reports.mjs, plus the wm_content_* attribution in
    // scripts/build-use-cases.mjs. The utm_source wrapper that used to sit on
    // top of those was deleted in #8603.
    // `/*?*lat=` is a substring match over the whole query, not a parameter-NAME
    // match: it also catches any param ending in the token (`?colon=` matches
    // `/*?*lon=`) and value-side text (`?q=flat=earth` matches `/*?*lat=`).
    //
    // That cannot be fixed in robots.txt. Name-anchoring needs `/*&lat=` for a
    // non-first parameter, and a literal `&` in a rule path never matches —
    // verified against Protego, which implements Google's spec: `/*&lat=` does
    // not match `/d?view=g&lat=1` while `/*?*lat=` does. Anchoring would have
    // silently stopped blocking every map URL whose lat is not the first param.
    //
    // So the exposure is real and permanent, and the guard is on the other
    // side: no parameter this application actually reads may end in one of the
    // blocked tokens. 96 params read via searchParams today, zero collisions —
    // this fails the day someone adds `?colon=`, `?salon=`, `?pylon=` or
    // `?flat=`, which is when it matters.
    it('has no live collision between a blocked token and a real parameter', () => {
      const BLOCKED_TOKENS = ['lat', 'lon', 'zoom', 'layers'];
      const SOURCE_DIRS = ['src', 'server', 'api', 'scripts', 'shared'];
      // Both spellings: `url.searchParams.get('x')` and the bare
      // `params.get('x')` / `params.set('x', …)` used once a URLSearchParams is
      // in a local (src/utils/urlState.ts reads zoom and layers that way).
      const PARAM_RE = /(?:searchParams|params)\.(?:get|has|set)\(\s*['"]([A-Za-z0-9_]+)['"]/g;

      const collectParams = (dir, acc) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
          const full = join(dir, entry.name);
          if (entry.isDirectory()) {
            collectParams(full, acc);
            continue;
          }
          if (!/\.(ts|tsx|mts|mjs|js|cjs)$/.test(entry.name)) continue;
          for (const m of readFileSync(full, 'utf-8').matchAll(PARAM_RE)) acc.add(m[1]);
        }
        return acc;
      };

      const params = new Set();
      for (const dir of SOURCE_DIRS) collectParams(resolve(__dirname, '..', dir), params);
      assert.ok(params.size > 50, `expected to find the app's query params, got ${params.size}`);
      for (const token of BLOCKED_TOKENS) assert.ok(params.has(token), `${token} must be a real param`);

      // The bounding-box params collide on the token but never on a crawlable
      // URL: they exist only on `/api/*` RPC routes, which `Disallow: /api/`
      // has covered since long before these rules. Allowlisted explicitly, and
      // re-proved below, so a NEW collision on a crawlable surface still fails.
      const API_ONLY_COLLISIONS = ['sw_lat', 'sw_lon', 'ne_lat', 'ne_lon'];

      const collisions = [...params].filter(
        (name) => !BLOCKED_TOKENS.includes(name) && BLOCKED_TOKENS.some((t) => name.endsWith(t))
      );
      assert.deepEqual(
        collisions.filter((name) => !API_ONLY_COLLISIONS.includes(name)).sort(),
        [],
        'these parameters end in a blocked token, so `/*?*<token>=` would disallow every URL ' +
          `carrying them: ${collisions.join(', ')}. Rename the param, or drop the rule.`
      );

      // The allowlist cannot rot: every file that names one of these must also
      // name an /api/ path, so the day one is used on a crawlable URL this
      // fails instead of quietly widening the exemption.
      const filesNaming = (needle, dir, acc = []) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
          const full = join(dir, entry.name);
          if (entry.isDirectory()) {
            filesNaming(needle, full, acc);
            continue;
          }
          if (!/\.(ts|tsx|mts|mjs|js|cjs)$/.test(entry.name)) continue;
          const body = readFileSync(full, 'utf-8');
          // As a query KEY only — quoted, or written into a query string. A
          // bare prose mention (`// [sw_lat, sw_lon, …]` documenting an array
          // order) is not a parameter and must not trip this.
          const asQueryKey = new RegExp(`['"\`]${needle}['"\`]|[?&]${needle}=`);
          // MCP tool arguments travel in JSON-RPC POST bodies, never in a URL.
          const mcpArgument = relative(resolve(__dirname, '..'), full).startsWith(join('api', 'mcp') + sep);
          if (asQueryKey.test(body)) acc.push({ path: full, apiScoped: body.includes('/api/') || mcpArgument });
        }
        return acc;
      };
      for (const name of API_ONLY_COLLISIONS) {
        for (const dir of SOURCE_DIRS) {
          for (const hit of filesNaming(name, resolve(__dirname, '..', dir))) {
            assert.ok(
              hit.apiScoped,
              `${name} is allowlisted as /api/-only, but ${relative(resolve(__dirname, '..'), hit.path)} ` +
                'names it without any /api/ path — if it now reaches a crawlable URL, `/*?*lat=` disallows that URL'
            );
          }
        }
      }
    });

    it('never blocks a link shape our own build emits', () => {
      // Read the hrefs out of the builders rather than sampling them by hand.
      // The hand-written sample was the bug: it listed twelve shapes and missed
      // the two `layers=` dashboard CTAs in build-use-cases.mjs, so the rules
      // shipped blocking links the site publishes (PR #7689 review).
      const BUILDERS = [
        'scripts/build-crawlable-corpus.mjs',
        'scripts/build-use-cases.mjs',
        'scripts/crawlable-sources-page.mjs',
        'scripts/build-research-reports.mjs',
      ];
      // A quoted or backticked literal that starts with `/` and has a query.
      const HREF_RE = /['"`](\/[A-Za-z0-9._\-/${}]*\?[^'"`]*)['"`]/g;

      const emitted = new Map();
      for (const builder of BUILDERS) {
        const src = readFileSync(resolve(__dirname, '..', builder), 'utf-8');
        src.split('\n').forEach((line, index) => {
          for (const match of line.matchAll(HREF_RE)) {
            const raw = match[1];
            if (raw.includes('://')) continue;
            // Template interpolation stands in as a concrete value; the rules
            // key on parameter names, so the substituted value is irrelevant.
            emitted.set(raw.replace(/\$\{[^}]*\}/g, 'X'), `${builder}:${index + 1}`);
          }
        });
      }

      // Six: the parameterised dashboard deep links, including both `layers=`
      // use-case CTAs this test was written to catch. It was eight until #8603
      // deleted the two `?utm_source=` literals, which were redirect hops.
      assert.ok(
        emitted.size >= 6,
        `expected to read the corpus builders' query-bearing hrefs, found ${emitted.size} — ` +
          'the extraction regex probably stopped matching, which would make this test vacuous'
      );

      // The attribution wrapper build-use-cases.mjs applies on top of those
      // literals. wm_content_* only: utm_* keys were removed in #8603 because
      // middleware 308s them away.
      const TAGGED = (href) =>
        `${href}${href.includes('?') ? '&' : '?'}wm_content_source=worldmonitor-use-cases`;

      const blocked = [];
      for (const [href, where] of emitted) {
        for (const candidate of [href, TAGGED(href)]) {
          if (!isCrawlable('robots.www.txt', candidate)) blocked.push(`  ${where}  ${candidate}`);
        }
      }
      assert.deepEqual(
        blocked,
        [],
        'robots.www.txt blocks links the build emits on generated pages. Blocking a link you keep ' +
          'publishing does not remove the crawl volume, it relabels it "Blocked by robots.txt" and ' +
          `tells Google not to follow your own internal graph:\n${blocked.join('\n')}`
      );
    });

    it('blocks nothing we declare in the sitemap', () => {
      // The failure mode worth guarding: a crawl-budget rule that also deletes
      // part of the 845-URL declared inventory it exists to protect. Resolved
      // against every <loc> rather than a sample.
      const sitemap = readFileSync(resolve(__dirname, '../public/sitemap-main.xml'), 'utf-8');
      const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
      assert.ok(locs.length > 100, `expected a populated sitemap, got ${locs.length} entries`);
      for (const loc of locs) {
        const { pathname, search } = new URL(loc);
        assert.equal(
          isCrawlable('robots.www.txt', `${pathname}${search}`),
          true,
          `robots.www.txt blocks a sitemap-declared URL: ${loc}`
        );
      }
    });
  });
});

describe('vercel deployment excludes api test files', () => {
  // Vercel deploys every non-underscore file under api/ as a live serverless
  // function. A deployed *.test.mjs is a public endpoint that executes its
  // whole node:test suite (with production env + Sentry) on every request —
  // WORLDMONITOR-VD flooded Sentry with "Upstash Redis is not configured"
  // because wm-session.test.mjs deletes the Upstash env vars to exercise the
  // fail-closed path, and something polls /api/wm-session.test every ~2 min.
  const vercelignore = readFileSync(resolve(__dirname, '../.vercelignore'), 'utf-8');
  const ignoreRules = vercelignore
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));

  const collectApiTestFiles = (dir) => {
    const found = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = resolve(dir, entry.name);
      if (entry.isDirectory()) found.push(...collectApiTestFiles(full));
      else if (/\.test\.[cm]?[jt]sx?$/.test(entry.name)) found.push(full);
    }
    return found;
  };
  const apiTestFiles = collectApiTestFiles(resolve(__dirname, '../api'));

  it('.vercelignore excludes api/**/*.test.mjs', () => {
    assert.ok(
      ignoreRules.includes('api/**/*.test.mjs'),
      '.vercelignore must contain "api/**/*.test.mjs" — without it every api test file deploys as a live production function'
    );
  });

  it('every api test file uses the .test.mjs extension the ignore rule covers', () => {
    assert.ok(apiTestFiles.length > 0, 'expected api test files to exist (walker broke?)');
    for (const file of apiTestFiles) {
      assert.match(
        file,
        /\.test\.mjs$/,
        `${file}: api test files must end in .test.mjs so the .vercelignore rule excludes them from deployment — extend both if introducing a new extension`
      );
    }
  });
});

// Registry branding + ARD catalog (ora.ai Discovery checks). The MCP
// server-card must carry the full branding trio (name, icon, description —
// `registry-branding`), and /.well-known/ai-catalog.json publishes the ARD
// manifest (`ard-catalog` bonus): host identity plus domain-anchored
// urn:air: entries, each with a media type, URL, and trust manifest —
// mirroring ora's own /api/ard/catalog dialect, which is what their parser
// reads.
describe('agent readiness: registry branding + ARD catalog', () => {
  const serverCard = JSON.parse(
    readFileSync(resolve(__dirname, '../public/.well-known/mcp/server-card.json'), 'utf-8')
  );
  const aiCatalog = JSON.parse(
    readFileSync(resolve(__dirname, '../public/.well-known/ai-catalog.json'), 'utf-8')
  );

  it('server-card carries the full branding trio and the icon asset exists', () => {
    assert.ok(serverCard.name, 'server-card must have a name');
    assert.ok(serverCard.description, 'server-card must have a description');
    assert.match(
      serverCard.icon ?? '',
      /^https:\/\/(www\.)?worldmonitor\.app\//,
      'server-card icon must be an absolute worldmonitor.app URL'
    );
    const iconPath = new URL(serverCard.icon).pathname;
    assert.ok(
      existsSync(resolve(__dirname, `../public${iconPath}`)),
      `server-card icon must point at a real public asset (public${iconPath})`
    );
  });

  it('ai-catalog.json declares the World Monitor host identity', () => {
    assert.strictEqual(aiCatalog.specVersion, '1.0');
    assert.strictEqual(aiCatalog.host?.displayName, 'World Monitor');
    assert.strictEqual(aiCatalog.host?.identifier, 'did:web:worldmonitor.app');
    assert.ok(Array.isArray(aiCatalog.entries) && aiCatalog.entries.length >= 2);
  });

  it('every ai-catalog entry is domain-anchored and complete', () => {
    for (const entry of aiCatalog.entries) {
      const label = `ai-catalog entry ${entry.identifier}`;
      assert.match(
        entry.identifier ?? '',
        /^urn:air:worldmonitor\.app:[a-z-]+:[a-z0-9-]+$/,
        `${label} must be a domain-anchored urn:air URN`
      );
      assert.ok(entry.displayName, `${label} needs a displayName`);
      assert.ok(entry.type, `${label} needs a media type`);
      assert.ok(entry.description, `${label} needs a description`);
      assert.match(
        entry.url ?? '',
        /^https:\/\/(www\.)?worldmonitor\.app\//,
        `${label} URL must be same-origin`
      );
      assert.strictEqual(
        entry.trustManifest?.identity,
        'did:web:worldmonitor.app',
        `${label} trust identity must be the domain DID`
      );
    }
  });

  it('the ai-catalog MCP entry points at the real server-card path', () => {
    const mcpEntry = aiCatalog.entries.find((e) => e.type === 'application/mcp-server-card+json');
    assert.ok(mcpEntry, 'ai-catalog must list the MCP server');
    assert.ok(
      mcpEntry.url.endsWith('/.well-known/mcp/server-card.json'),
      'MCP entry URL must target the published server-card'
    );
    assert.ok(
      existsSync(resolve(__dirname, '../public/.well-known/agent-skills/index.json')) ===
        aiCatalog.entries.some((e) => e.url.endsWith('/.well-known/agent-skills/index.json')),
      'agent-skills entry must exist iff the skills index is published'
    );
  });
});

describe('variant subdomain dashboard SEO (#4996)', () => {
  const dashboardRewrites = vercelConfig.rewrites.filter((r) => r.source === '/dashboard');

  const rewriteVariants = dashboardRewrites
    .filter((r) => r.has)
    .map((r) => {
      const host = (r.has ?? []).find((h) => h.type === 'host')?.value ?? '';
      return host.replace('.worldmonitor.app', '');
    })
    .sort();

  const variantHtmlSource = readFileSync(resolve(__dirname, '../src/config/variant-dashboard-html.ts'), 'utf-8');
  const generatorArrayMatch = variantHtmlSource.match(/WEB_DASHBOARD_VARIANTS = \[([^\]]+)\]/);
  const generatorVariants = (generatorArrayMatch?.[1] ?? '')
    .split(',')
    .map((s) => s.trim().replace(/['"]/g, ''))
    .filter(Boolean)
    .sort();

  it('extracts both the rewrite and generator variant sets', () => {
    assert.ok(rewriteVariants.length > 0, 'no host-conditioned /dashboard rewrites found in vercel.json');
    assert.ok(generatorVariants.length > 0, 'WEB_DASHBOARD_VARIANTS extraction from variant-dashboard-html.ts found nothing');
  });

  it('vercel.json rewrites and the generator cover the same variant set', () => {
    assert.deepEqual(rewriteVariants, generatorVariants, 'vercel.json /dashboard host rewrites vs WEB_DASHBOARD_VARIANTS diverged');
  });

  it('each variant host rewrite targets its generated variant file', () => {
    for (const rule of dashboardRewrites.filter((r) => r.has)) {
      const host = (rule.has ?? []).find((h) => h.type === 'host')?.value ?? '';
      const variant = host.replace('.worldmonitor.app', '');
      assert.match(host, /^[a-z]+\.worldmonitor\.app$/, `unexpected host condition shape: ${host}`);
      assert.strictEqual(
        rule.destination,
        `/dashboard-${variant}.html`,
        `${host} rewrite must target the build-generated variant file`
      );
    }
  });

  it('keeps the host-specific rules BEFORE the generic /dashboard rewrite (order is match priority)', () => {
    const genericIndex = dashboardRewrites.findIndex((r) => !r.has);
    assert.ok(genericIndex >= 0, 'generic /dashboard -> /dashboard.html rewrite must exist');
    assert.strictEqual(
      genericIndex,
      dashboardRewrites.length - 1,
      'the un-conditioned /dashboard rewrite must come last so host rules win'
    );
    assert.strictEqual(dashboardRewrites.length, rewriteVariants.length + 1, 'exactly one un-conditioned /dashboard rewrite expected');
  });

  it('vite build emits the variant dashboard files the rewrites point at (web full build only)', () => {
    assert.match(
      viteConfigSource,
      /!isDesktopBuild && activeVariant === 'full' && variantDashboardHtmlPlugin\(\)/,
      'variantDashboardHtmlPlugin must be registered for web full builds'
    );
  });
});

describe('docs host scoping — Mintlify proxy is www-only (#5345)', () => {
  // The /docs rewrite proxies worldmonitor.mintlify.dev with no host condition,
  // so every variant subdomain served the full docs site and Googlebot crawled
  // the duplicates. Redirects run before rewrites on Vercel, so a host-scoped
  // redirect entry is what keeps subdomain /docs requests from reaching the
  // proxy. The host list is derived from the /dashboard variant rewrites so a
  // new variant subdomain cannot ship outside the docs redirect.
  const docsHostRedirect = vercelConfig.redirects.find(
    (r) => r.source === '/docs/:match(.*)' && r.has
  );
  const variantHosts = vercelConfig.rewrites
    .filter((r) => r.source === '/dashboard' && r.has)
    .map((r) => (r.has ?? []).find((h) => h.type === 'host')?.value ?? '');

  it('redirects subdomain /docs/* to www permanently', () => {
    assert.ok(docsHostRedirect, 'expected a host-conditioned redirect for /docs/:match(.*)');
    assert.equal(docsHostRedirect.destination, 'https://www.worldmonitor.app/docs/:match');
    assert.equal(docsHostRedirect.permanent, true);
  });

  it('the host condition covers every variant subdomain plus api., and never www.', () => {
    const hostValue = (docsHostRedirect?.has ?? []).find((h) => h.type === 'host')?.value ?? '';
    const hostRe = new RegExp(hostValue);
    assert.ok(variantHosts.length > 0, 'variant host extraction from /dashboard rewrites found nothing');
    for (const host of [...variantHosts, 'api.worldmonitor.app']) {
      assert.match(host, hostRe, `${host} must be caught by the docs host redirect`);
    }
    assert.ok(!hostRe.test('www.worldmonitor.app'), 'www must keep serving the docs proxy');
  });

  it('redirects prefix-less /api-reference/* (Googlebot fetches Mintlify RSC route strings) into /docs on www', () => {
    // Mintlify's RSC flight payload embeds its internal routes without the
    // /docs base path; Googlebot speculatively fetches those strings against
    // whatever host served the page. Without this redirect they 404 (the SPA
    // catch-all excludes ^api), flooding GSC.
    const redirect = vercelConfig.redirects.find((r) => r.source === '/api-reference/:match*');
    assert.ok(redirect, 'expected a redirect for /api-reference/:match*');
    assert.equal(redirect.destination, 'https://www.worldmonitor.app/docs/api-reference/:match*');
    assert.equal(redirect.permanent, true);
    assert.equal(redirect.has, undefined, 'must apply on every host, www included');
  });

  it('routes docs assets to middleware with no direct Mintlify rewrite', () => {
    const middleware = readFileSync(resolve(__dirname, '../middleware.ts'), 'utf-8');
    assert.ok(middleware.includes("'/docs/:path*'"), 'dotted docs assets must match middleware');
    assert.ok(!vercelConfig.rewrites.some((r) => String(r.destination).includes('mintlify.dev')));
  });

  it('frames docs only same-origin and denies powerful features there', () => {
    assert.equal(getHeaderValueForSource('/docs/(.*)', 'X-Frame-Options'), 'SAMEORIGIN');
    const permissions = getHeaderValueForSource('/docs/(.*)', 'Permissions-Policy') ?? '';
    for (const feature of ['camera', 'microphone', 'geolocation', 'payment', 'usb', 'serial', 'bluetooth']) {
      assert.match(permissions, new RegExp(`(?:^|, )${feature}=\\(\\)`), `${feature} must be denied on /docs`);
    }
  });
});

describe('OAuth callback and widget sandbox headers', () => {
  it('Slack, Discord and Notion callbacks cannot be framed and allow no base, form or object targets', () => {
    for (const source of ['/api/slack/oauth/callback', '/api/discord/oauth/callback', '/api/notion/oauth/callback']) {
      const csp = getHeaderValueForSource(source, 'Content-Security-Policy') ?? '';
      for (const directive of ["frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'", "object-src 'none'"]) {
        assert.ok(csp.includes(directive), `${source} CSP must include ${directive}`);
      }
    }
  });

  it('the widget sandbox sends no referrer and only the app may frame it', () => {
    const source = '/wm-widget-sandbox.html';
    assert.equal(getHeaderValueForSource(source, 'Referrer-Policy'), 'no-referrer');
    assert.equal(getHeaderValueForSource(source, 'X-Content-Type-Options'), 'nosniff');
    assert.match(getHeaderValueForSource(source, 'Strict-Transport-Security') ?? '', /max-age=\d+/);
    assert.match(
      getHeaderValueForSource(source, 'Content-Security-Policy') ?? '',
      /frame-ancestors 'self' https:\/\/\*\.worldmonitor\.app https:\/\/worldmonitor\.app;/,
    );
  });
});

describe('markdown canonical Link headers (#4999)', () => {
  // The sitemap-listed markdown pages are intentionally raw text/markdown for
  // agents, so they cannot carry a <link rel="canonical">. RFC 6596 allows the
  // HTTP Link header form; without it these are the only indexable URLs with
  // no canonical signal at all.
  const MD_PAGES = ['/pricing.md', '/support.md', '/ai-search.md', '/developers.md', '/mcp-server.md', '/openapi.md', '/sdks.md', '/auth.md', '/agents.md', '/home.md', '/world-monitor.md', '/api-versioning.md'];

  for (const page of MD_PAGES) {
    it(`${page} declares a self-referencing canonical Link header`, () => {
      assert.strictEqual(
        getHeaderValueForSource(page, 'Link'),
        `<https://www.worldmonitor.app${page}>; rel="canonical"`,
        `${page} must self-canonicalize on the www host via the Link header`
      );
      assert.strictEqual(
        getHeaderValueForSource(page, 'Content-Type'),
        'text/markdown; charset=utf-8'
      );
    });
  }

  const CORPUS_PAGES = ['/llms.txt', '/llms-full.txt', '/agent.txt', '/openapi.yaml', '/openapi.json', '/plugin.json', '/schemamap.xml', '/schema-feed.jsonl'];

  for (const page of CORPUS_PAGES) {
    it(`${page} declares a www canonical Link header`, () => {
      assert.strictEqual(
        getHeaderValueForSource(page, 'Link'),
        `<https://www.worldmonitor.app${page}>; rel="canonical"`,
        `${page} must self-canonicalize on the www host via the Link header`
      );
    });
  }

  it('every announced .md URL has the canonical Link header rule', () => {
    // The markdown twins left the sitemap (#8608); MACHINE_READABLE_URLS is
    // now the list IndexNow announces, so the canonical-header sweep reads it.
    const mdUrls = MACHINE_READABLE_URLS
      .map((url) => new URL(url))
      .filter((url) => url.hostname === 'www.worldmonitor.app' && url.pathname.endsWith('.md'))
      .map((url) => url.pathname);
    assert.ok(mdUrls.length > 0, 'expected .md entries in MACHINE_READABLE_URLS');
    for (const path of mdUrls) {
      assert.ok(MD_PAGES.includes(path), `${path} is announced but has no canonical Link header rule — add it to vercel.json and this test`);
    }
  });
});

// #4953 — developer-resource discoverability: an agent web-searching "World
// Monitor MCP server", "World Monitor OpenAPI", "World Monitor developer
// portal", or "World Monitor SDK" must land on a crawlable page whose H1 names
// that resource type. Each named page mirrors the auth.md/ai-search.md serving
// pattern (static public/*.md, excluded from the SPA catch-all, advertised in
// the discovery chain).
describe('agent readiness: named developer-resource pages (#4953)', () => {
  const DEV_PAGES = [
    { file: 'developers.md', path: '/developers.md', h1: '# World Monitor Developer Portal' },
    { file: 'mcp-server.md', path: '/mcp-server.md', h1: '# World Monitor MCP Server' },
    { file: 'openapi.md', path: '/openapi.md', h1: '# World Monitor OpenAPI Specification' },
    { file: 'sdks.md', path: '/sdks.md', h1: '# World Monitor SDKs' },
  ];


  for (const page of DEV_PAGES) {
    it(`public/${page.file} opens with the brand-named H1 "${page.h1}"`, () => {
      const body = readFileSync(resolve(__dirname, `../public/${page.file}`), 'utf-8');
      const content = body.replace(/^---\n[\s\S]*?\n---\n+/, '');
      assert.ok(content.startsWith(`${page.h1}\n`), `public/${page.file} must open with "${page.h1}" after metadata`);
    });

    it(`${page.path} serves the static page, never the app shell`, () => {
      // #6575: the SPA catch-all is gone; guard that it stays that way per page.
      const shadow = vercelConfig.rewrites.find((r) =>
        r.destination === DASHBOARD_HTML_DESTINATION && sourceToRegExp(r.source).test(page.path)
      );
      assert.equal(shadow, undefined, `${page.path} must not be rewritten to the app shell`);
      assert.ok(
        !sourceToRegExp(SPA_HTML_CACHE_SOURCE).test(page.path),
        `${page.path} must be excluded from the pinned HTML-cache catch-all`
      );
    });
  }

  it('advertises the developer portal + resource pages across the discovery chain', () => {
    // Mirror the #4958 "advertises...on every discovery surface" guard: a page
    // that is supposed to be advertised everywhere silently going unadvertised
    // on one surface was a real drift incident. Check the api-catalog plus every
    // text discovery surface the PR wires (llms.txt, llms-full.txt, agents.md,
    // api/llms.txt).
    const catalog = JSON.parse(readFileSync(resolve(__dirname, '../public/.well-known/api-catalog'), 'utf-8'));
    const catalogHrefs = catalog.linkset.flatMap((ctx) =>
      Object.values(ctx).flatMap((v) => (Array.isArray(v) ? v.map((e) => e.href) : []))
    );
    const surfaces = ['llms.txt', 'llms-full.txt', 'agents.md', 'api/llms.txt'].map((f) => [
      f,
      readFileSync(resolve(__dirname, `../public/${f}`), 'utf-8'),
    ]);
    // IndexNow and the indexed "Build on World Monitor" blog post are the two
    // web-search discovery surfaces (candidate fixes #1/#3 of the issue). The
    // pages left the sitemap in #8608 because they are files, not pages; the
    // IndexNow list replaced it here.
    const sitemap = readFileSync(resolve(__dirname, '../public/sitemap-main.xml'), 'utf-8');
    const blogPost = readFileSync(
      resolve(__dirname, '../blog-site/src/content/blog/build-on-worldmonitor-developer-api-open-source.md'),
      'utf-8'
    );
    for (const page of DEV_PAGES) {
      // www, not apex (#7660): the developer-resource pages 301 off the apex.
      const url = `https://www.worldmonitor.app${page.path}`;
      assert.ok(catalogHrefs.includes(url), `api-catalog must advertise ${url}`);
      for (const [name, content] of surfaces) {
        assert.ok(content.includes(page.path), `public/${name} must link ${page.path}`);
      }
      assert.ok(MACHINE_READABLE_URLS.includes(url), `IndexNow must announce ${url}`);
      assert.ok(!sitemap.includes(`<loc>${url}</loc>`), `sitemap-main.xml must not declare the file ${page.path}`);
      assert.ok(blogPost.includes(page.path), `the developer blog post must cross-link ${page.path}`);
    }
  });
});

// Schema Feeds v0.1 (/schemamap.xml + /schema-feed.jsonl): keep the Schema Map
// published in the SCHEMA_SPEC.md <urlset> format without advertising it
// through robots.txt. Lighthouse rejects the emerging `Schemamap:` directive as
// unknown, dropping SEO 100 -> 92 on every route; #4835 tracks the upstream
// safelist unblock. Every <loc> must still resolve to a tracked file or a live
// route — a schemamap pointing at a 404 is worse than none (same dead-pointer
// class as the deleted Wikidata QID incident).
describe('NLWeb schemamap (/schemamap.xml)', () => {
  const schemamapSource = readFileSync(resolve(__dirname, '../public/schemamap.xml'), 'utf-8');
  const schemaFeedSource = readFileSync(resolve(__dirname, '../public/schema-feed.jsonl'), 'utf-8');

  it('keeps the file published in Schema Feeds <urlset> format without an unsupported robots.txt directive', () => {
    assert.doesNotMatch(
      robotsSource,
      /^Schemamap:/mi,
      'Lighthouse rejects Schemamap as an unknown robots.txt directive; see #4835'
    );
    assert.match(schemamapSource, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
    assert.ok(
      schemamapSource.includes('xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"'),
      'schemamap must declare the sitemaps namespace'
    );
    assert.ok(
      schemamapSource.includes('xmlns:sf="http://schema.org/schemas/schemafeed/0.1"'),
      'schemamap must declare the Schema Feeds sf namespace'
    );
    assert.match(schemamapSource, /<urlset\b[\s\S]*<\/urlset>/);
  });

  it('every advertised <loc> resolves to a tracked file or a live route with a valid sf:contentType', () => {
    const locs = [...schemamapSource.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    assert.ok(locs.length >= 2, 'schemamap must index at least the schema.org JSONL feed and RSS feed');
    const resolvable = {
      'https://www.worldmonitor.app/schema-feed.jsonl': () =>
        existsSync(resolve(__dirname, '../public/schema-feed.jsonl')),
      'https://www.worldmonitor.app/blog/rss.xml': () =>
        existsSync(resolve(__dirname, '../blog-site/src/pages/rss.xml.ts')),
    };
    for (const loc of locs) {
      const probe = resolvable[loc];
      assert.ok(probe, `schemamap <loc> ${loc} has no resolvability probe — add one when adding entries`);
      assert.ok(probe(), `schemamap <loc> ${loc} does not resolve to a tracked file or live route`);
    }
    const entries = schemamapSource.match(/^ {2}<url>$/gm) || [];
    const contentTypes = [...schemamapSource.matchAll(/<sf:contentType>([^<]+)<\/sf:contentType>/g)].map((m) => m[1]);
    assert.equal(entries.length, locs.length);
    assert.equal(contentTypes.length, locs.length, 'every schemamap entry needs an <sf:contentType>');
    for (const ct of contentTypes) {
      assert.ok(
        ct === 'structuredData/schema.org' || ct === 'structuredData/rss',
        `unsupported sf:contentType: ${ct}`
      );
    }
  });

  it('publishes valid schema.org JSON-LD lines in /schema-feed.jsonl', () => {
    const lines = schemaFeedSource.trim().split('\n');
    assert.ok(lines.length >= 3, 'schema-feed.jsonl must publish core entity records');
    const types = new Set();
    for (const [idx, line] of lines.entries()) {
      const obj = JSON.parse(line);
      assert.equal(obj['@context'], 'https://schema.org', `line ${idx + 1} must set @context to https://schema.org`);
      assert.equal(typeof obj['@type'], 'string', `line ${idx + 1} must declare @type`);
      assert.ok(obj['@id'] || obj.url, `line ${idx + 1} must declare @id or url`);
      if (typeof obj.url === 'string') {
        assert.equal(new URL(obj.url).origin, 'https://www.worldmonitor.app', `line ${idx + 1} url must use canonical www host`);
      }
      types.add(obj['@type']);
    }
    assert.ok(types.has('Organization'), 'schema-feed.jsonl must include Organization');
    assert.ok(types.has('WebSite'), 'schema-feed.jsonl must include WebSite');
    assert.ok(types.has('SoftwareApplication'), 'schema-feed.jsonl must include SoftwareApplication');
  });

  it('the schemamap.xml and schema-feed.jsonl headers rules serve XML/NDJSON with CORS', () => {
    const xmlRule = vercelConfig.headers.find((h) => h.source === '/schemamap.xml');
    assert.ok(xmlRule, 'vercel.json must carry a /schemamap.xml headers rule');
    const xmlKeys = Object.fromEntries(xmlRule.headers.map((h) => [h.key, h.value]));
    assert.match(xmlKeys['Content-Type'], /application\/xml/);
    assert.equal(xmlKeys['Access-Control-Allow-Origin'], '*');

    const jsonlRule = vercelConfig.headers.find((h) => h.source === '/schema-feed.jsonl');
    assert.ok(jsonlRule, 'vercel.json must carry a /schema-feed.jsonl headers rule');
    const jsonlKeys = Object.fromEntries(jsonlRule.headers.map((h) => [h.key, h.value]));
    assert.match(jsonlKeys['Content-Type'], /application\/x-ndjson/);
    assert.equal(jsonlKeys['Access-Control-Allow-Origin'], '*');
  });
});

// Docs MCP facade: /docs/mcp must hit api/docs-mcp.ts (which lifts the
// upstream's protocol-level tool-call failures into real JSON-RPC errors).
describe('docs MCP facade (/docs/mcp)', () => {
  it('rewrites /docs/mcp to /api/docs-mcp', () => {
    const rewrites = vercelConfig.rewrites;
    const facadeIdx = rewrites.findIndex(
      (r) => r.source === '/docs/mcp' && r.destination === '/api/docs-mcp'
    );
    assert.ok(facadeIdx >= 0, 'missing /docs/mcp → /api/docs-mcp rewrite');
    assert.ok(existsSync(resolve(__dirname, '../api/docs-mcp.ts')), 'api/docs-mcp.ts must exist');
  });

  it('the first-party docs server card still points at the facade URL', () => {
    const card = JSON.parse(
      readFileSync(resolve(__dirname, '../public/.well-known/mcp/docs-server-card.json'), 'utf-8')
    );
    assert.equal(card.url, 'https://www.worldmonitor.app/docs/mcp');
    assert.equal(card.serverUrl, 'https://www.worldmonitor.app/docs/mcp');
  });
});

// Modular llms.txt (orank "Modular llms.txt per product area"): section-scoped
// files must exist and the site-wide llms.txt must cross-link every section so
// agents can discover them without probing paths blind.
describe('section-scoped llms.txt files', () => {
  it('tracked section files exist', () => {
    for (const path of ['../public/api/llms.txt', '../public/developers/llms.txt', '../blog-site/src/pages/llms.txt.ts']) {
      assert.ok(existsSync(resolve(__dirname, path)), `${path} must exist`);
    }
  });

  it('the site-wide llms.txt cross-links every section file and the sandbox', () => {
    const llms = readFileSync(resolve(__dirname, '../public/llms.txt'), 'utf-8');
    for (const url of [
      'https://www.worldmonitor.app/api/llms.txt',
      'https://www.worldmonitor.app/docs/llms.txt',
      'https://www.worldmonitor.app/developers/llms.txt',
      'https://www.worldmonitor.app/blog/llms.txt',
      'https://www.worldmonitor.app/sandbox/index.json',
      'https://www.worldmonitor.app/schemamap.xml',
    ]) {
      assert.ok(llms.includes(url), `public/llms.txt must link ${url}`);
    }
  });
});

describe('skeleton brand text extraction (#5541)', () => {
  const indexHtml = readFileSync(resolve(__dirname, '../index.html'), 'utf-8');

  it('.skeleton-brand raw textContent does not contain "WWorld"', () => {
    const match = indexHtml.match(/<div class="skeleton-brand">([\s\S]*?)<\/div>/);
    assert.ok(match, 'index.html must contain .skeleton-brand element');
    // Simulate raw textContent: strip all HTML tags
    const rawText = match[1].replace(/<[^>]+>/g, '');
    assert.doesNotMatch(rawText, /WWorld/, 'skeleton-brand raw text must not concatenate as "WWorld Monitor"');
    assert.match(rawText, /World Monitor/, 'skeleton-brand raw text must contain "World Monitor"');
  });

  it('.skeleton-brand-mark is aria-hidden and has no text content', () => {
    const markMatch = indexHtml.match(/<span class="skeleton-brand-mark"[^>]*>([\s\S]*?)<\/span>/);
    assert.ok(markMatch, 'index.html must contain .skeleton-brand-mark element');
    assert.match(markMatch[0], /aria-hidden="true"/, 'skeleton-brand-mark must be aria-hidden');
    const markText = markMatch[1].replace(/<[^>]+>/g, '').trim();
    assert.equal(markText, '', 'skeleton-brand-mark must have no text content (use CSS ::after instead)');
  });

  it('.skeleton-brand-mark renders "W" via CSS content pseudo-element', () => {
    assert.match(indexHtml, /\.skeleton-brand-mark::after\s*\{\s*content:\s*"W"\s*\}/, 'skeleton-brand-mark must render W via CSS ::after content');
  });
});

// #6832/#6833/#6834/#6835/#6836 — one Vercel project serves every host, so
// shared HTML/XML on tech/finance/commodity/happy/energy/api is crawled as
// alternates (or, for RSS, duplicates with no user-selected canonical).
describe('variant-host canonicalization (#6833–#6836)', () => {
  const docsHostRedirect = vercelConfig.redirects.find(
    (r) => r.source === '/docs/:match(.*)' && r.has
  );
  const sharedHostValue = (docsHostRedirect?.has ?? []).find((h) => h.type === 'host')?.value ?? '';
  const sharedHostRe = new RegExp(sharedHostValue);
  const dashboardVariantHosts = vercelConfig.rewrites
    .filter((r) => r.source === '/dashboard' && r.has)
    .map((r) => (r.has ?? []).find((h) => h.type === 'host')?.value ?? '')
    .filter(Boolean);

  const hostRedirect = (source, hostNeedle) =>
    vercelConfig.redirects.find((r) => {
      if (r.source !== source) return false;
      const hostValue = (r.has ?? []).find((h) => h.type === 'host')?.value ?? '';
      return hostNeedle ? hostValue.includes(hostNeedle) : Boolean(r.has);
    });

  const SHARED_WWW_PREFIXES = [
    'blog',
    'country-instability-index',
    'countries',
    'chokepoints',
    'compare',
    'research',
    'tools',
    'crises',
    'use-cases',
    'reference',
    'sources',
    'accuracy',
    'monitor-the-situation',
    'changelog',
  ];

  it('keeps the docs host regex as the single shared-content host list', () => {
    assert.ok(sharedHostValue, 'docs host redirect must exist so shared-content 308s can share its host list');
    for (const host of [...dashboardVariantHosts, 'api.worldmonitor.app']) {
      assert.match(host, sharedHostRe, `${host} must stay in the shared-content host regex`);
    }
    assert.ok(!sharedHostRe.test('www.worldmonitor.app'), 'www must not be redirected off itself');
    assert.ok(!sharedHostRe.test('worldmonitor.app'), 'apex must not inherit variant 308s');
  });

  for (const prefix of SHARED_WWW_PREFIXES) {
    const canonicalPrefix = prefix === 'changelog' ? 'reference/changelog' : prefix;
    it(`308s variant/api /${prefix}/* to www (#6833)`, () => {
      const redirect = hostRedirect(`/${prefix}/:match(.*)`, 'tech');
      assert.ok(redirect, `expected a host-conditioned 308 for /${prefix}/:match(.*)`);
      assert.equal(redirect.destination, `https://www.worldmonitor.app/${canonicalPrefix}/:match`);
      assert.equal(redirect.permanent, true);
      const hostValue = (redirect.has ?? []).find((h) => h.type === 'host')?.value;
      assert.equal(
        hostValue,
        sharedHostValue,
        `/${prefix}/:match(.*) must reuse the /docs host regex so a new variant cannot ship uncovered`
      );
    });
  }

  // The shared corpus canonicalises to a trailing slash, so the trailing-slash
  // form is the ONLY one a crawler requests. `/${prefix}/:match*` matched
  // neither `/countries/` nor `/countries/japan/` under Vercel's strict
  // path-to-regexp, so until #7530 every variant subdomain served the whole
  // shared corpus as a 200 instead of 308-ing it to www — ~1,250 duplicate
  // crawlable URLs across five subdomains, held together only by the canonical
  // tag the pages happen to carry. Assert the canonical form explicitly.
  for (const prefix of SHARED_WWW_PREFIXES) {
    const canonicalPrefix = prefix === 'changelog' ? 'reference/changelog' : prefix;
    it(`308s the trailing-slash form of /${prefix}/ off variant hosts (#7530)`, () => {
      // Bare `/reference/` is claimed earlier by the host-agnostic hop to
      // /reference/changelog/, which the shared-content 308 then hands to www.
      const paths = prefix === 'reference'
        ? [`/${prefix}/example/`, `/${prefix}/example`]
        : [`/${prefix}/`, `/${prefix}/example/`, `/${prefix}/example`];
      for (const path of paths) {
        const redirect = firstRedirectFor({ host: 'tech.worldmonitor.app', path });
        assert.ok(redirect, `${path} must 308 off tech.worldmonitor.app, not serve a duplicate 200`);
        assert.equal(
          redirect.destination,
          `https://www.worldmonitor.app/${canonicalPrefix}/:match`,
          `${path} must land on the www canonical`,
        );
      }

      if (prefix !== 'reference') {
        const bareRedirect = firstRedirectFor({ host: 'tech.worldmonitor.app', path: `/${prefix}` });
        assert.ok(bareRedirect, `/${prefix} must 308 directly off tech.worldmonitor.app`);
        assert.equal(
          bareRedirect.destination,
          `https://www.worldmonitor.app/${canonicalPrefix}/`,
          `/${prefix} must reach the www canonical in a single 308 hop`,
        );
        assert.equal(bareRedirect.permanent, true);
      }

      // The BARE form is the gap this guard missed on its first pass. Because
      // `:match(.*)` no longer matches `/tools`, that path now escapes the
      // variant host only via the host-agnostic `/tools` -> `/tools/` hop, and
      // deleting that hop left the whole suite green while the tracer reported
      // the page served as a 200 duplicate. Follow the chain to its terminus
      // instead of asserting a single rule, so whichever rule carries the bare
      // form, it must still end on www.
      let path = `/${prefix}`;
      let landed = null;
      for (let hop = 0; hop < 4; hop += 1) {
        const redirect = firstRedirectFor({ host: 'tech.worldmonitor.app', path });
        assert.ok(
          redirect,
          `/${prefix} must not be served as a 200 duplicate on tech.worldmonitor.app`
            + ` (chain stalled at ${path} after ${hop} hop(s))`,
        );
        const destination = String(redirect.destination);
        if (destination.startsWith('https://www.worldmonitor.app')) {
          landed = destination;
          break;
        }
        assert.ok(
          destination.startsWith('/'),
          `/${prefix} hopped to ${destination}, which is neither www nor a same-host path`,
        );
        assert.notEqual(destination, path, `/${prefix} redirect loop at ${path}`);
        path = destination;
      }
      assert.ok(landed, `/${prefix} must reach www.worldmonitor.app within 4 hops`);
    });
  }

  it('308s variant/api /agent and /trust exactly without shadowing subpaths', () => {
    for (const [slug, untouchedSubpaths] of [
      ['agent', ['/agent/auth', '/agent/agent.js']],
      ['trust', ['/trust/trust.css', '/trust/trust.js']],
    ]) {
      for (const source of [`/${slug}`, `/${slug}/`]) {
        const redirect = hostRedirect(source, 'tech');
        assert.ok(redirect, `expected a host-conditioned 308 for ${source}`);
        assert.equal(redirect.destination, `https://www.worldmonitor.app/${slug}/`);
        assert.equal(redirect.permanent, true);
        assert.equal((redirect.has ?? []).find((h) => h.type === 'host')?.value, sharedHostValue);
        for (const host of ['tech.worldmonitor.app', 'api.worldmonitor.app']) {
          const hit = firstRedirectFor({ host, path: source });
          assert.equal(hit?.destination, `https://www.worldmonitor.app/${slug}/`, `${host}${source} must 308 to www`);
        }
      }
      for (const subpath of untouchedSubpaths) {
        for (const host of ['tech.worldmonitor.app', 'api.worldmonitor.app']) {
          assert.equal(
            firstRedirectFor({ host, path: subpath }),
            null,
            `${host}${subpath} must not be shadowed by /${slug} variant redirects`,
          );
        }
      }
    }
  });

  it('308s variant/api /pro exactly, never /pro/assets (#6833)', () => {
    const redirect = hostRedirect('/pro', 'tech');
    assert.ok(redirect, 'expected a host-conditioned 308 for /pro');
    assert.equal(redirect.destination, 'https://www.worldmonitor.app/pro');
    assert.equal(redirect.permanent, true);
    assert.equal((redirect.has ?? []).find((h) => h.type === 'host')?.value, sharedHostValue);
    assert.equal(
      vercelConfig.redirects.some((r) => r.source === '/pro/:match*' && r.has),
      false,
      '/pro/:match* would 308 hashed /pro/assets/* off the variant host'
    );
  });

  it('308s prefix-less /zh/* into /docs/zh on www on every host (#6833)', () => {
    const redirect = vercelConfig.redirects.find((r) => r.source === '/zh/:match*');
    assert.ok(redirect, 'expected a redirect for /zh/:match*');
    assert.equal(redirect.destination, 'https://www.worldmonitor.app/docs/zh/:match*');
    assert.equal(redirect.permanent, true);
    assert.equal(redirect.has, undefined, '/zh/* is a Mintlify leak — must apply on www too');
  });

  it('308s product-variant / to same-host /dashboard (#6833)', () => {
    const redirect = vercelConfig.redirects.find((r) =>
      r.source === '/' && r.destination === '/dashboard'
    );
    assert.ok(redirect, 'expected a host-conditioned 308 for product-variant /');
    assert.equal(redirect.destination, '/dashboard');
    assert.equal(redirect.permanent, true);
    const hostRe = new RegExp((redirect.has ?? []).find((h) => h.type === 'host')?.value ?? '');
    for (const host of dashboardVariantHosts) {
      assert.match(host, hostRe, `${host}/ must 308 to /dashboard`);
    }
    assert.ok(!hostRe.test('www.worldmonitor.app'), 'www / must stay the welcome page');
    assert.ok(!hostRe.test('worldmonitor.app'), 'apex / must stay the welcome page');
    assert.ok(!hostRe.test('api.worldmonitor.app'), 'api / is not a product variant');
  });

  it('308s api / to www / (#6833)', () => {
    const redirect = firstRedirectFor({ host: 'api.worldmonitor.app', path: '/' });
    assert.ok(redirect, 'expected a host-conditioned 308 for api.worldmonitor.app/');
    assert.equal(redirect.destination, 'https://www.worldmonitor.app/');
    assert.equal(redirect.permanent, true);
    const hostValue = (redirect.has ?? []).find((h) => h.type === 'host')?.value ?? '';
    assert.ok(new RegExp(hostValue).test('api.worldmonitor.app'));
    assert.ok(!new RegExp(hostValue).test('www.worldmonitor.app'));
  });

  it('evaluates first-match redirects by host and path (#6833)', () => {
    const tech = 'tech.worldmonitor.app';
    assert.equal(firstRedirectFor({ host: tech, path: '/' })?.destination, '/dashboard');
    assert.equal(firstRedirectFor({ host: tech, path: '/', query: { mode: 'agent' } }), null);
    assert.equal(firstRedirectFor({ host: 'www.worldmonitor.app', path: '/' }), null);
    assert.equal(firstRedirectFor({ host: 'worldmonitor.app', path: '/' }), null);
    assert.equal(firstRedirectFor({ host: 'api.worldmonitor.app', path: '/' })?.destination, 'https://www.worldmonitor.app/');
    assert.equal(
      firstRedirectFor({ host: tech, path: '/blog/rss.xml' })?.destination,
      'https://www.worldmonitor.app/blog/:match'
    );
    assert.equal(firstRedirectFor({ host: tech, path: '/pro' })?.destination, 'https://www.worldmonitor.app/pro');
    assert.equal(firstRedirectFor({ host: tech, path: '/pro/' })?.destination, 'https://www.worldmonitor.app/pro');
    assert.equal(firstRedirectFor({ host: tech, path: '/pro/assets/index-abc.js' }), null);
    assert.equal(firstRedirectFor({ host: tech, path: '/dashboard' }), null);
    assert.equal(
      firstRedirectFor({ host: tech, path: '/zh/mcp-error-catalog' })?.destination,
      'https://www.worldmonitor.app/docs/zh/:match*'
    );
    assert.equal(firstRewriteFor({ host: tech, path: '/', query: { mode: 'agent' } })?.destination, '/agent-view.json');
  });

  it('does not 308 variant /dashboard to www (#6833)', () => {
    const dashboardToWww = vercelConfig.redirects.filter((r) =>
      r.source === '/dashboard' && String(r.destination).includes('www.worldmonitor.app')
    );
    assert.deepEqual(dashboardToWww, [], 'variant /dashboard is the indexable product URL');
  });

  it('places shared-content 308s before host-agnostic trailing-slash redirects (#6833)', () => {
    const blogIdx = vercelConfig.redirects.findIndex((r) => r.source === '/blog/:match(.*)' && r.has);
    const slashIdx = vercelConfig.redirects.findIndex((r) => r.source === '/countries' && !r.has);
    assert.ok(blogIdx >= 0, 'missing /blog/:match(.*) host 308');
    assert.ok(slashIdx >= 0, 'missing /countries trailing-slash redirect');
    assert.ok(blogIdx < slashIdx, 'host 308s must run before same-host slash normalization');
  });

  it('advertises the www RSS feed as the user-selected canonical (#6834)', () => {
    assert.equal(
      getHeaderValueForSource('/blog/rss.xml', 'Link'),
      '<https://www.worldmonitor.app/blog/rss.xml>; rel="canonical"'
    );
    assert.equal(getHeaderValueForSource('/blog/rss.xml', 'X-Robots-Tag'), 'noindex, follow');
  });

  it('blog HTML autodiscovery points at the absolute www feed (#6834)', () => {
    const layout = readFileSync(resolve(__dirname, '../blog-site/src/layouts/Base.astro'), 'utf-8');
    assert.match(
      layout,
      /rel="alternate"[^>]*type="application\/rss\+xml"[^>]*href="https:\/\/www\.worldmonitor\.app\/blog\/rss\.xml"/
    );
    assert.doesNotMatch(
      layout,
      /rel="alternate"[^>]*href="\/blog\/rss\.xml"/,
      'relative /blog/rss.xml on a variant-host 200 teaches Google a new feed URL'
    );
    const rss = readFileSync(resolve(__dirname, '../blog-site/src/pages/rss.xml.ts'), 'utf-8');
    assert.match(rss, /atom:link href="https:\/\/www\.worldmonitor\.app\/blog\/rss\.xml" rel="self"/);
  });

  it('rewrites variant and api /robots.txt to dedicated files (#6835)', () => {
    assert.equal(
      existsSync(resolve(__dirname, '../public/robots.txt')),
      false,
      'public/robots.txt would win filesystem precedence and ignore host rewrites (#4825 class)'
    );
    assert.ok(existsSync(resolve(__dirname, '../public/robots.www.txt')));
    assert.equal(firstRewriteFor({ host: 'tech.worldmonitor.app', path: '/robots.txt' })?.destination, '/robots.variant.txt');
    assert.equal(firstRewriteFor({ host: 'happy.worldmonitor.app', path: '/robots.txt' })?.destination, '/robots.variant.txt');
    assert.equal(firstRewriteFor({ host: 'api.worldmonitor.app', path: '/robots.txt' })?.destination, '/robots.api.txt');
    assert.equal(firstRewriteFor({ host: 'www.worldmonitor.app', path: '/robots.txt' })?.destination, '/robots.www.txt');
    assert.equal(
      vercelConfig.redirects.some((r) => r.source === '/robots.txt'),
      false,
      '/robots.txt must 200 on every host — never 308 to www'
    );
  });

  it('variant robots.txt keeps /dashboard crawlable and does not Disallow 308 families (#6835)', () => {
    const body = readFileSync(resolve(__dirname, '../public/robots.variant.txt'), 'utf-8');
    for (const path of [...SHARED_WWW_PREFIXES.map((p) => `/${p}`), '/docs', '/zh']) {
      assert.doesNotMatch(
        body,
        new RegExp(`^Disallow: ${path.replace('/', '\\/')}$`, 'm'),
        `Disallow ${path} would hide the 308 from a compliant crawler`
      );
    }
    for (const path of ['/pro', '/api/', '/tests/']) {
      assert.match(body, new RegExp(`^Disallow: ${path.replace('/', '\\/')}$`, 'm'), `variant robots must Disallow ${path}`);
    }
    // End-anchored since #7660. Unanchored, `/dashboard` is 10 characters and
    // out-ranks the 8-9 character `/*?*lat=`, `/*?*lon=`, `/*?*zoom=`,
    // `/*?*ref=` and `/*?*utm_` rules, so any map URL omitting `layers` slipped
    // straight through on the one path that generates the space. `$` keeps the
    // bare document explicitly crawlable without covering its query forms.
    assert.match(body, /^Allow: \/dashboard\$$/m);
    assert.doesNotMatch(body, /^Allow: \/dashboard$/m);
    assert.doesNotMatch(body, /^Disallow: \/dashboard\$?$/m);
    assert.match(body, /^Sitemap: https:\/\/www\.worldmonitor\.app\/sitemap\.xml$/m);
  });

  it('api robots.txt does not invite a marketing crawl of / (#6835)', () => {
    const body = readFileSync(resolve(__dirname, '../public/robots.api.txt'), 'utf-8');
    assert.match(body, /^Disallow: \/$/m);
    assert.match(body, /^Allow: \/api\/llms\.txt$/m);
    assert.match(body, /^Allow: \/api\/product-catalog$/m);
    assert.match(body, /^Allow: \/\.well-known\/$/m);
    assert.match(body, /^Allow: \/mcp$/m);
    assert.match(body, /^Allow: \/a2a$/m);
    assert.match(body, /^Allow: \/llms\.txt$/m);
    assert.match(body, /^Disallow: \/pro$/m);
  });

  it('308s www /reference/ to the changelog so empty :match* is not a 404', () => {
    assert.equal(
      firstRedirectFor({ host: 'www.worldmonitor.app', path: '/reference/' })?.destination,
      '/reference/changelog/',
    );
    assert.equal(
      firstRedirectFor({ host: 'tech.worldmonitor.app', path: '/reference/' })?.destination,
      '/reference/changelog/',
    );
    // Bare `/reference` is normalised on the variant host first, then handed to
    // www by the shared-content 308 — two hops, same destination.
    assert.equal(
      firstRedirectFor({ host: 'tech.worldmonitor.app', path: '/reference' })?.destination,
      '/reference/changelog/',
    );
    assert.equal(
      firstRedirectFor({ host: 'tech.worldmonitor.app', path: '/reference/changelog/' })?.destination,
      'https://www.worldmonitor.app/reference/:match',
    );
  });

  it('keeps the pinned HTML-cache catch-all header without a serving counterpart', () => {
    // #6575: the negative-lookahead rewrite is gone (unknown paths 404). The
    // cache-header catch-all stays as the pinned no-cache rule for HTML-ish
    // paths; it no longer needs a byte-identical rewrite sibling.
    const catchAllHeader = vercelConfig.headers.find((r) => r.source === SPA_HTML_CACHE_SOURCE);
    assert.ok(catchAllHeader, 'expected the pinned SPA cache-header rule');
    assert.equal(getCacheHeaderValue(SPA_HTML_CACHE_SOURCE), 'private, no-cache, must-revalidate');
    // Explicit /dashboard entry uses the stacked public HTML policy; other SPA
    // pretty-URLs still inherit the catch-all private policy.
    assertPublicHtmlEntryCache('/dashboard');
    for (const path of ['/stocks', '/stocks/AAPL', '/story']) {
      assert.equal(effectiveCacheControl(path), 'private, no-cache, must-revalidate', path + ' must stay no-cache');
    }
  });

  it('variant and api robots keep AI-group rule parity with their own * group (#6835)', () => {
    for (const file of ['robots.variant.txt', 'robots.api.txt']) {
      const groups = parseRobotsGroups(readFileSync(resolve(__dirname, `../public/${file}`), 'utf-8'));
      const star = groups.find((g) => g.agents.includes('*'));
      const ai = groups.find((g) => g.agents.includes('gptbot'));
      const training = groups.find((g) => g.agents.includes('ccbot'));
      assert.ok(star, `${file} must have a * group`);
      assert.ok(ai, `${file} must restate the AI search/assistant group`);
      assert.deepStrictEqual(
        [...ai.rules].sort(),
        [...star.rules].sort(),
        `${file} AI group must restate the * rules`
      );
      assert.deepStrictEqual(training?.rules, ['disallow: /']);
    }
  });

  it('keeps leaked source/tmp/server paths off the dashboard document (#6836, #6575)', () => {
    for (const path of [
      '/src/generated/server/worldmonitor/seismology/v1/service_server',
      '/tmp/gem-drops.log',
      '/server/worldmonitor/intelligence/v1/_risk-config.ts',
      '/llms*.txt',
      '/country-intel',
    ]) {
      const shadow = vercelConfig.rewrites.find((r) =>
        r.destination === DASHBOARD_HTML_DESTINATION && sourceToRegExp(r.source).test(path)
      );
      assert.equal(shadow, undefined, `${path} must 404 instead of serving dashboard.html`);
    }
    // The real client-side History routes keep reaching the SPA document.
    assert.equal(firstRewriteFor({ host: 'www.worldmonitor.app', path: '/stocks' })?.destination, DASHBOARD_HTML_DESTINATION);
    assert.equal(firstRewriteFor({ host: 'www.worldmonitor.app', path: '/stocks/AAPL' })?.destination, DASHBOARD_HTML_DESTINATION);
    assert.equal(firstRewriteFor({ host: 'www.worldmonitor.app', path: '/story' })?.destination, DASHBOARD_HTML_DESTINATION);
    assert.equal(firstRewriteFor({ host: 'www.worldmonitor.app', path: '/stocks/foo/bar' }), null);
    assert.ok(SPA_HTML_CACHE_SOURCE.includes('|src|'), 'HTML cache catch-all must exclude /src');
    assert.ok(SPA_HTML_CACHE_SOURCE.includes('|tmp|'), 'HTML cache catch-all must exclude /tmp');
    assert.ok(SPA_HTML_CACHE_SOURCE.includes('|server|'), 'HTML cache catch-all must exclude /server');
  });
});

describe('cold-load metric evidence reaches the CI artifact (#7837)', () => {
  const mapBudgetE2eSource = readFileSync(
    resolve(__dirname, '../e2e/map-overlay-marker-budget.spec.ts'),
    'utf-8',
  );

  // The failure this pins is SILENT. `testInfo.attach({ body })` keeps the
  // bytes in memory for a reporter to persist, and the `list` reporter this
  // project runs persists nothing — so the spec passed while its cold-load
  // metrics never reached the uploaded artifact (shard-1 of run 34144452921
  // contained zero files for this spec). Nothing goes red when that regresses;
  // the evidence simply stops existing, which is how #7837's own acceptance
  // criteria became unanswerable.
  it('attaches the cold-load metrics by path, never by body', () => {
    assert.match(mapBudgetE2eSource, /testInfo\.outputPath\('cold-dashboard-metrics\.json'\)/);
    assert.match(mapBudgetE2eSource, /await writeFile\(path, payload, 'utf8'\)/);
    assert.match(
      mapBudgetE2eSource,
      /testInfo\.attach\('cold-dashboard-metrics\.json', \{ path, contentType: 'application\/json' \}\)/,
    );
    assert.doesNotMatch(
      mapBudgetE2eSource,
      /attach\('cold-dashboard-metrics\.json', \{[\s\S]{0,80}?body:/,
      'a body attachment is dropped by the list reporter and never reaches test-results/',
    );
    // A path attachment only survives a PASSING test because output is kept.
    assert.match(playwrightConfigSource, /preserveOutput:\s*'always'/);
    // ...and test-results/ is what the smoke job uploads.
    assert.match(testWorkflowSource, /path: test-results\//);
  });

  // #7867 gives the first-paint sample its own CI-derived budget. The settled
  // diagnostic remains optional because hydration readiness is incomplete on CI.
  it('asserts the first-paint budgets against the first-paint sample only', () => {
    assert.match(
      mapBudgetE2eSource,
      /assertDashboardMetricBudgets\(samples\.map\(\(sample\) => sample\.firstPaint\.postGc\), FIRST_PAINT_METRIC_BUDGETS\)/,
    );
    assert.doesNotMatch(
      mapBudgetE2eSource,
      /assertDashboardMetricBudgets\(samples\.map\(\(sample\) => sample\.quiescence/,
      'the settled sample is recorded, never asserted (#7837)',
    );
  });
});

// Google Connected Console fetches this file to verify domain ownership and
// rejects any redirect (https://developers.google.com/connected-apps/gpc/perform-the-steps).
// The file's own shape is pinned in tests/google-connected-apps-verification.test.mjs.
describe('Google Connected Apps verification route', () => {
  const path = '/.well-known/google-connected-apps';

  it('is served directly as JSON on every host Google may fetch', () => {
    for (const host of ['worldmonitor.app', 'www.worldmonitor.app']) {
      assert.equal(firstRedirectFor({ host, path }), null, `${host}${path} must not redirect`);
      assert.equal(firstRewriteFor({ host, path }), null, `${host}${path} must serve the static file`);
    }
    assert.equal(effectiveHeader(path, 'content-type'), 'application/json; charset=utf-8');
  });

  it('would catch a wildcard rule that does not name the file', () => {
    for (const source of ['/.well-known/(.*)', '/.well-known/:path*', '/:path*']) {
      assert.equal(sourceToRegExp(source).test(path), true, `${source} must be modelled as matching ${path}`);
    }
  });
});

// Muse (Meta) verifies control of the MCP host by fetching
// https://worldmonitor.app/.well-known/muse-challenge/<token> over HTTPS. It
// needs HTTP 200 with no redirect or sign-in, and a plain-text body holding
// only `muse-challenge=<token>`. The connector portal issues the token.
describe('Muse connector verification route', () => {
  const dir = resolve(__dirname, '../public/.well-known/muse-challenge');
  const tokens = readdirSync(dir).filter((name) => !name.startsWith('.'));

  it('holds one plain-text file per token, containing only that token', () => {
    assert.ok(tokens.length > 0, 'at least one challenge file is published');
    for (const token of tokens) {
      assert.match(token, /^[0-9a-f]{64}$/, `${token} is a portal-issued token`);
      assert.equal(readFileSync(join(dir, token), 'utf-8').trim(), `muse-challenge=${token}`);
    }
  });

  it('is served directly as plain text on the MCP host', () => {
    for (const token of tokens) {
      const path = `/.well-known/muse-challenge/${token}`;
      for (const host of ['worldmonitor.app', 'www.worldmonitor.app']) {
        assert.equal(firstRedirectFor({ host, path }), null, `${host}${path} must not redirect`);
        assert.equal(firstRewriteFor({ host, path }), null, `${host}${path} must serve the static file`);
      }
      assert.equal(effectiveHeader(path, 'content-type'), 'text/plain; charset=utf-8');
    }
  });
});

// @vercel/node compiles each TypeScript function with the nearest tsconfig.json.
// api/tsconfig.json keeps that build off the root browser config (which
// type-checks all of src/ per function) without changing emitted code.
describe('Vercel function TypeScript config', () => {
  const rawCompilerOptions = (path) => {
    const { config, error } = ts.readConfigFile(path, ts.sys.readFile);
    assert.equal(error, undefined, `${path} must parse`);
    return config;
  };

  it('compiles functions without type checking or the browser program', () => {
    const config = rawCompilerOptions('api/tsconfig.json');
    assert.equal(config.extends, '../tsconfig.json');
    assert.equal(config.compilerOptions.noCheck, true);
    assert.deepEqual(config.files, []);
    assert.deepEqual(config.include, []);
  });

  it('pins the emit options the builder would otherwise default', () => {
    // The builder reads these before resolving `extends`; a missing one becomes
    // ES2021 or NodeNext and changes the deployed function code.
    const api = rawCompilerOptions('api/tsconfig.json').compilerOptions;
    const root = rawCompilerOptions('tsconfig.json').compilerOptions;
    for (const option of ['target', 'module', 'esModuleInterop']) {
      assert.notEqual(api[option], undefined, `api/tsconfig.json must set ${option}`);
      assert.equal(api[option], root[option], `api/tsconfig.json ${option} must match tsconfig.json`);
    }
  });
});
