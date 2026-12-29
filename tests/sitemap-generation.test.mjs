import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, it } from 'node:test';
import { XMLValidator } from 'fast-xml-parser';

import {
  MACHINE_READABLE_URLS,
  SITE_ORIGIN,
  STATIC_ROUTE_MANIFEST,
  buildSitemapEntries,
  createMaterialLastmodResolver,
  generateSitemapIndexXml,
  generateSitemapXml,
  readDeclaredLastmod,
  validateSitemapEntries,
  validateSitemapIndex,
} from '../scripts/build-sitemap.mjs';
import { INDEXABLE_LANDING_LOCALES, landingHreflangCluster } from '../shared/indexable-landing-locales.ts';
import { gitFileLastmod } from '../scripts/build-crawlable-corpus.mjs';
import { discoverContentCorpusPages } from '../scripts/discover-content-corpus-pages.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const gitLocalEnvVars = execFileSync('git', ['rev-parse', '--local-env-vars'], {
  encoding: 'utf8',
}).trim().split('\n');

function isolatedGitEnv(overrides = {}) {
  const env = { ...process.env, ...overrides };
  for (const name of gitLocalEnvVars) delete env[name];
  return env;
}

function writeCorpusPage(publicDir, relativePath, { canonical, lastmod, robots = 'index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1' }) {
  const target = join(publicDir, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(
    target,
    `<!doctype html><html><head><meta name="robots" content="${robots}">`
      + `<link rel="canonical" href="${canonical}">`
      + `<meta name="lastmod" content="${lastmod}"></head><body>fixture</body></html>`,
  );
}

describe('root sitemap generator', () => {
  it('declares owned material-content sources without copying blog or docs inventories', () => {
    assert.ok(STATIC_ROUTE_MANIFEST.length >= 9);

    const locations = STATIC_ROUTE_MANIFEST.map((route) => route.loc);
    assert.ok(locations.includes(`${SITE_ORIGIN}/`));
    for (const locale of INDEXABLE_LANDING_LOCALES) {
      assert.ok(locations.includes(`${SITE_ORIGIN}${locale.canonicalPath}`), locale.canonicalPath);
    }
    assert.ok(locations.includes(`${SITE_ORIGIN}/dashboard`));
    assert.ok(locations.includes(`${SITE_ORIGIN}/pro`));
    assert.ok(!locations.includes('https://worldmonitor.app/mcp'), '/mcp is the bare-apex transport endpoint, not a www sitemap page');
    assert.ok(locations.includes(`${SITE_ORIGIN}/trust/`), 'the indexable /trust/ page must be in the root sitemap');
    assert.ok(!locations.includes(`${SITE_ORIGIN}/trust`), '/trust 308s to /trust/, so only the slash form is canonical');
    // Markdown twins and llms manifests are files, not pages: a sitemap entry
    // asks Google to index them, and it indexed none of the twelve (#8608).
    assert.equal(MACHINE_READABLE_URLS.length, 12);
    for (const url of MACHINE_READABLE_URLS) {
      assert.ok(!locations.includes(url), `${url} must stay out of the sitemap`);
    }
    assert.ok(locations.includes('https://tech.worldmonitor.app/dashboard'));
    assert.ok(locations.every((loc) => !new URL(loc).pathname.startsWith('/blog')));
    assert.ok(locations.every((loc) => !new URL(loc).pathname.startsWith('/docs')));

    for (const route of STATIC_ROUTE_MANIFEST) {
      assert.ok(route.family, `${route.loc} must declare a family`);
      assert.ok(route.materialSources.length > 0, `${route.loc} must declare material sources`);
      for (const sourcePath of route.materialSources) {
        assert.ok(!sourcePath.startsWith('/'), `${route.loc} source paths must be repository-relative`);
      }
    }
  });

  it('generates byte-identical canonical entries from static owners and corpus page metadata', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'wm-sitemap-generator-'));
    const publicDir = join(tempRoot, 'public');
    try {
      writeCorpusPage(publicDir, 'countries/norway/index.html', {
        canonical: `${SITE_ORIGIN}/countries/norway/`,
        lastmod: '2026-05-28',
      });
      writeCorpusPage(publicDir, 'tools/natural-hazard-pulse/index.html', {
        canonical: `${SITE_ORIGIN}/tools/natural-hazard-pulse/`,
        lastmod: '2026-07-20',
      });
      writeCorpusPage(publicDir, 'country-instability-index/index.html', {
        canonical: `${SITE_ORIGIN}/country-instability-index/`,
        lastmod: '2026-07-20',
      });

      const resolveMaterialLastmod = () => '2026-07-21';
      const resolveDeclaredLastmod = () => '2026-07-21';
      const existingSitemapSource = `<?xml version="1.0"?><urlset><url>`
        + `<loc>${SITE_ORIGIN}/countries/norway/</loc>`
        + '<lastmod>2026-07-20</lastmod></url></urlset>';
      const firstEntries = buildSitemapEntries({
        repoRoot,
        publicDir,
        existingSitemapSource,
        resolveMaterialLastmod,
        resolveDeclaredLastmod,
        requireCompleteCorpus: false,
        today: '2026-07-27',
      });
      const secondEntries = buildSitemapEntries({
        repoRoot,
        publicDir,
        existingSitemapSource,
        resolveMaterialLastmod,
        resolveDeclaredLastmod,
        requireCompleteCorpus: false,
        today: '2026-07-27',
      });
      const first = generateSitemapXml(firstEntries);
      const second = generateSitemapXml(secondEntries);

      assert.equal(second, first);
      assert.equal(XMLValidator.validate(first), true);
      assert.match(first, /<loc>https:\/\/www\.worldmonitor\.app\/countries\/norway\/<\/loc>/);
      assert.match(first, /<loc>https:\/\/www\.worldmonitor\.app\/tools\/natural-hazard-pulse\/<\/loc>/);
      assert.equal(
        first.split(`<loc>${SITE_ORIGIN}/country-instability-index/</loc>`).length - 1,
        1,
      );
      assert.match(first, /<lastmod>2026-05-28<\/lastmod>/);
      assert.match(first, /<lastmod>2026-07-20<\/lastmod>/);
      assert.doesNotMatch(first, /<changefreq>|<priority>/);
      assert.match(first, /xmlns:xhtml="http:\/\/www.w3.org\/1999\/xhtml"/);
      for (const alternate of landingHreflangCluster()) {
        assert.match(
          first,
          new RegExp(
            `<xhtml:link rel="alternate" hreflang="${alternate.hreflang}" href="${alternate.href.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"/>`,
          ),
        );
      }
      assert.doesNotMatch(
        first.slice(first.indexOf(`${SITE_ORIGIN}/dashboard`)),
        /<xhtml:link[\s\S]*https:\/\/www\.worldmonitor\.app\/dashboard/,
      );
      assert.doesNotMatch(first, /worldmonitor\.app\/blog/);
      assert.doesNotMatch(first, /worldmonitor\.app\/docs/);

      const locations = firstEntries.map((entry) => entry.loc);
      assert.equal(new Set(locations).size, locations.length);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  // A generated-stat commit between pulse freezes moved the Git date of the
  // landing sources, so the sitemap said 2026-10-24 while the page's own
  // lastmod meta and #software dateModified said 2026-10-19.
  it('dates landing routes from the page-declared lastmod, other routes from Git', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'wm-sitemap-declared-'));
    try {
      const entries = buildSitemapEntries({
        repoRoot,
        publicDir: join(tempRoot, 'public'),
        existingSitemapSource: '',
        resolveMaterialLastmod: () => '2026-07-21',
        resolveDeclaredLastmod: (entry) => {
          assert.equal(entry.declaredLastmodSource, 'pro-test/welcome.html');
          return '2026-07-19';
        },
        requireCompleteCorpus: false,
        today: '2026-07-27',
      });
      const lastmodFor = (loc) => entries.find((entry) => entry.loc === loc)?.lastmod;
      for (const locale of INDEXABLE_LANDING_LOCALES) {
        assert.equal(lastmodFor(`${SITE_ORIGIN}${locale.canonicalPath}`), '2026-07-19', locale.canonicalPath);
      }
      assert.equal(lastmodFor(`${SITE_ORIGIN}/dashboard`), '2026-07-21');
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('reads the committed welcome page date and agrees with its #software dateModified', () => {
    const declared = readDeclaredLastmod(repoRoot, 'pro-test/welcome.html');
    const welcome = readFileSync(join(repoRoot, 'pro-test/welcome.html'), 'utf8');
    assert.match(welcome, new RegExp(`"dateModified": "${declared}"`));
  });

  it('requires the exact Country Instability Index route in a complete corpus', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'wm-sitemap-complete-'));
    const publicDir = join(tempRoot, 'public');
    try {
      for (const pathname of [
        '/countries/norway/',
        '/chokepoints/strait-of-hormuz/',
        '/crises/red-sea-security/',
        '/tools/natural-hazard-pulse/',
        '/research/example/',
        '/reference/changelog/',
        '/country-instability-index/archive/',
      ]) {
        writeCorpusPage(publicDir, `${pathname.slice(1)}index.html`, {
          canonical: `${SITE_ORIGIN}${pathname}`,
          lastmod: '2026-07-20',
        });
      }

      assert.throws(
        () => buildSitemapEntries({
          repoRoot,
          publicDir,
          existingSitemapSource: '',
          resolveMaterialLastmod: () => '2026-07-21',
          requireCompleteCorpus: true,
          today: '2026-07-27',
        }),
        /no \/country-instability-index\/ page/,
      );
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('rejects malformed, noncanonical, duplicate, missing, and future metadata', () => {
    const valid = {
      loc: `${SITE_ORIGIN}/dashboard`,
      lastmod: '2026-07-20',
      family: 'dashboard',
      owner: 'root',
    };

    assert.throws(
      () => validateSitemapEntries([valid, { ...valid }], { today: '2026-07-27' }),
      /duplicate/i,
    );
    assert.throws(
      () => validateSitemapEntries([{ ...valid, loc: 'http://www.worldmonitor.app/dashboard' }], { today: '2026-07-27' }),
      /https/i,
    );
    assert.throws(
      () => validateSitemapEntries([{ ...valid, loc: `${SITE_ORIGIN}/dashboard?lang=fr` }], { today: '2026-07-27' }),
      /query|canonical/i,
    );
    assert.throws(
      () => validateSitemapEntries([{ ...valid, loc: `${SITE_ORIGIN}/dashboard/` }], { today: '2026-07-27' }),
      /trailing slash|canonical/i,
    );
    for (const file of ['/pricing.md', '/llms.txt', '/openapi.json', '/docs/api/x.openapi.yaml']) {
      assert.throws(
        () => validateSitemapEntries([{ ...valid, loc: `${SITE_ORIGIN}${file}` }], { today: '2026-07-27' }),
        /not an HTML page/,
        `${file} must be rejected as a non-HTML sitemap URL`,
      );
    }
    assert.throws(
      () => validateSitemapEntries([{ ...valid, lastmod: null }], { today: '2026-07-27' }),
      /lastmod/i,
    );
    assert.throws(
      () => validateSitemapEntries([{ ...valid, lastmod: '27-07-2026' }], { today: '2026-07-27' }),
      /lastmod/i,
    );
    assert.throws(
      () => validateSitemapEntries([{ ...valid, lastmod: '2026-07-28' }], { today: '2026-07-27' }),
      /future/i,
    );
  });

  it('commits a sitemap that names only HTML pages (#8608)', () => {
    const sitemap = readFileSync(new URL('../public/sitemap-main.xml', import.meta.url), 'utf8');
    const files = [...sitemap.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/g)]
      .map((match) => match[1])
      .filter((loc) => /\/[^/]+\.[a-z0-9]+$/i.test(new URL(loc).pathname));
    assert.deepEqual(files, []);
  });

  it('preserves committed freshness when Git history is shallow', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'wm-sitemap-shallow-'));
    const sourceRoot = join(tempRoot, 'source');
    const shallowRoot = join(tempRoot, 'shallow');
    try {
      mkdirSync(sourceRoot);
      const gitEnv = isolatedGitEnv();
      execFileSync('git', ['init', '--initial-branch=main'], { cwd: sourceRoot, env: gitEnv });
      execFileSync('git', ['config', 'user.email', 'sitemap-test@worldmonitor.app'], {
        cwd: sourceRoot,
        env: gitEnv,
      });
      execFileSync('git', ['config', 'user.name', 'Sitemap Test'], {
        cwd: sourceRoot,
        env: gitEnv,
      });

      writeFileSync(join(sourceRoot, 'material.txt'), 'material version one\n');
      execFileSync('git', ['add', 'material.txt'], { cwd: sourceRoot, env: gitEnv });
      execFileSync('git', ['commit', '-m', 'add material'], {
        cwd: sourceRoot,
        env: isolatedGitEnv({
          GIT_AUTHOR_DATE: '2026-06-01T00:00:00Z',
          GIT_COMMITTER_DATE: '2026-06-01T00:00:00Z',
        }),
      });

      writeFileSync(join(sourceRoot, 'unrelated.txt'), 'release-only change\n');
      execFileSync('git', ['add', 'unrelated.txt'], { cwd: sourceRoot, env: gitEnv });
      execFileSync('git', ['commit', '-m', 'release change'], {
        cwd: sourceRoot,
        env: isolatedGitEnv({
          GIT_AUTHOR_DATE: '2026-07-27T00:00:00Z',
          GIT_COMMITTER_DATE: '2026-07-27T00:00:00Z',
        }),
      });

      execFileSync(
        'git',
        ['clone', '--depth', '1', pathToFileURL(sourceRoot).href, shallowRoot],
        { env: gitEnv },
      );
      assert.equal(
        execFileSync('git', ['rev-parse', '--is-shallow-repository'], {
          cwd: shallowRoot,
          encoding: 'utf8',
          env: gitEnv,
        }).trim(),
        'true',
      );

      const loc = `${SITE_ORIGIN}/pro`;
      const resolveMaterialLastmod = createMaterialLastmodResolver({
        repoRoot: shallowRoot,
        existingSitemapSource: `<?xml version="1.0"?><urlset><url><loc>${loc}</loc>`
          + '<lastmod>2026-06-01</lastmod></url></urlset>',
      });

      assert.equal(
        resolveMaterialLastmod({ loc, materialSources: ['material.txt'] }),
        '2026-06-01',
      );
      assert.equal(
        gitFileLastmod(shallowRoot, 'material.txt'),
        null,
        'corpus source dates must not trust the shallow root commit',
      );
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  // Regression (Vercel deploy failure, 2026-07-27): a commit recorded at
  // 01:21+04:00 has a %cs short date of "tomorrow" relative to a UTC build
  // clock, so the future-lastmod guard rejected a commit that is in the past.
  // Lastmod dates must be rendered in UTC regardless of the commit's own
  // recorded timezone. (Shallow-clone attribution is covered separately by
  // tests/crawlable-corpus.test.mjs.)
  it('renders git lastmod in UTC regardless of the commit timezone', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'wm-sitemap-tz-'));
    const sourceRoot = join(tempRoot, 'source');
    try {
      const gitEnv = isolatedGitEnv();
      mkdirSync(sourceRoot);
      execFileSync('git', ['init', '--initial-branch=main'], { cwd: sourceRoot, env: gitEnv });
      execFileSync('git', ['config', 'user.email', 'sitemap-test@worldmonitor.app'], {
        cwd: sourceRoot,
        env: gitEnv,
      });
      execFileSync('git', ['config', 'user.name', 'Sitemap Test'], {
        cwd: sourceRoot,
        env: gitEnv,
      });

      // 2026-07-28T01:21:52+04:00 is 2026-07-27T21:21:52Z — the UTC date is
      // the truthful lastmod; the recorded-timezone date is in the future.
      writeFileSync(join(sourceRoot, 'material.txt'), 'evening merge\n');
      execFileSync('git', ['add', 'material.txt'], { cwd: sourceRoot, env: gitEnv });
      execFileSync('git', ['commit', '-m', 'evening merge'], {
        cwd: sourceRoot,
        env: isolatedGitEnv({
          GIT_AUTHOR_DATE: '2026-07-28T01:21:52+04:00',
          GIT_COMMITTER_DATE: '2026-07-28T01:21:52+04:00',
        }),
      });

      const resolveMaterialLastmod = createMaterialLastmodResolver({
        repoRoot: sourceRoot,
        existingSitemapSource: '',
      });
      assert.equal(
        resolveMaterialLastmod({ loc: `${SITE_ORIGIN}/pro`, materialSources: ['material.txt'] }),
        '2026-07-27',
        'material lastmod must be the UTC date, not the recorded-timezone date',
      );
      assert.equal(
        gitFileLastmod(sourceRoot, 'material.txt'),
        '2026-07-27',
        'corpus lastmod must be the UTC date, not the recorded-timezone date',
      );
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('keeps the committed artifact generated and robots ownership exact', () => {
    const index = readFileSync(join(repoRoot, 'public/sitemap.xml'), 'utf8');
    const sitemap = readFileSync(join(repoRoot, 'public/sitemap-main.xml'), 'utf8');
    const robots = readFileSync(join(repoRoot, 'public/robots.www.txt'), 'utf8');

    assert.match(index, /<sitemapindex/);
    for (const url of [
      `${SITE_ORIGIN}/sitemap-main.xml`,
      `${SITE_ORIGIN}/blog/sitemap-index.xml`,
      `${SITE_ORIGIN}/docs/sitemap.xml`,
    ]) {
      assert.ok(index.includes(`<loc>${url}</loc>`), `root index must list ${url}`);
    }

    assert.match(sitemap, /Generated by npm run build:sitemap\. Do not edit by hand\./);
    assert.doesNotMatch(sitemap, /<changefreq>|<priority>/);
    assert.doesNotMatch(sitemap, /worldmonitor\.app\/blog/);
    assert.doesNotMatch(sitemap, /<loc>https:\/\/worldmonitor\.app\/mcp<\/loc>/);
    assert.doesNotMatch(sitemap, /\/sources\/[^<]+\/page\/\d+\/<\/loc>/, 'sources pagination is noindex and must stay out of the sitemap');

    for (const url of [
      `${SITE_ORIGIN}/sitemap.xml`,
      `${SITE_ORIGIN}/blog/sitemap-index.xml`,
      `${SITE_ORIGIN}/docs/sitemap.xml`,
    ]) {
      const occurrences = robots.split(`Sitemap: ${url}`).length - 1;
      assert.equal(occurrences, 1, `${url} must be advertised exactly once`);
    }
  });

  it('omits noindex sources pagination while still validating canonicals and guarding page 1', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'wm-sources-discovery-'));
    const publicDir = join(tempRoot, 'public');
    try {
      writeCorpusPage(publicDir, 'sources/news/index.html', {
        canonical: `${SITE_ORIGIN}/sources/news/`,
        lastmod: '2026-12-17',
      });
      writeCorpusPage(publicDir, 'sources/news/page/2/index.html', {
        canonical: `${SITE_ORIGIN}/sources/news/page/2/`,
        lastmod: '2026-12-17',
        robots: 'noindex, follow',
      });

      const discovered = discoverContentCorpusPages({ publicDir }).map((page) => page.loc);
      assert.deepEqual(discovered, [`${SITE_ORIGIN}/sources/news/`]);

      // A mispointed canonical on a noindex pagination page must still fail discovery.
      writeCorpusPage(publicDir, 'sources/news/page/2/index.html', {
        canonical: `${SITE_ORIGIN}/sources/news/page/3/`,
        lastmod: '2026-12-17',
        robots: 'noindex, follow',
      });
      assert.throws(
        () => discoverContentCorpusPages({ publicDir }),
        /canonical \/sources\/news\/page\/3\/ does not match raw static path \/sources\/news\/page\/2\//,
      );

      // Restore valid page 2, then verify page 1 cannot silently become noindex.
      writeCorpusPage(publicDir, 'sources/news/page/2/index.html', {
        canonical: `${SITE_ORIGIN}/sources/news/page/2/`,
        lastmod: '2026-12-17',
        robots: 'noindex, follow',
      });
      writeCorpusPage(publicDir, 'sources/news/index.html', {
        canonical: `${SITE_ORIGIN}/sources/news/`,
        lastmod: '2026-12-17',
        robots: 'noindex, follow',
      });
      assert.throws(
        () => discoverContentCorpusPages({ publicDir }),
        /sources\/news\/index\.html is noindex but would be added to sitemap/,
      );
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

describe('root sitemap index validator', () => {
  const members = (overrides = {}) => ([
    { loc: `${SITE_ORIGIN}/sitemap-main.xml`, lastmod: '2026-09-03' },
    { loc: `${SITE_ORIGIN}/blog/sitemap-index.xml` },
    { loc: `${SITE_ORIGIN}/docs/sitemap.xml` },
  ].map((member) => ({ ...member, ...(overrides[member.loc] ?? {}) })));

  it('accepts the three robots-declared sitemaps with a measured local lastmod', () => {
    assert.deepEqual(validateSitemapIndex(members()), members());
    const xml = generateSitemapIndexXml(members());
    assert.equal(XMLValidator.validate(xml), true);
    assert.match(xml, /<sitemapindex/);
    assert.match(xml, new RegExp(`<loc>${SITE_ORIGIN.replace(/\./g, '\\.')}/sitemap-main\\.xml<\\/loc>\\s*<lastmod>2026-09-03<\\/lastmod>`));
    assert.doesNotMatch(xml, /blog\/sitemap-index\.xml<\/loc>\s*<lastmod>/);
  });

  it('rejects wrong membership, missing local lastmod, and fabricated foreign lastmod', () => {
    assert.throws(
      () => validateSitemapIndex(members().slice(0, 2)),
      /exactly the robots-declared sitemaps/,
    );
    assert.throws(
      () => validateSitemapIndex([...members().slice(0, 2), { loc: `${SITE_ORIGIN}/sitemap-extra.xml` }]),
      /exactly the robots-declared sitemaps/,
    );
    assert.throws(
      () => validateSitemapIndex(members({ [`${SITE_ORIGIN}/sitemap-main.xml`]: { lastmod: undefined } })),
      /measured lastmod/,
    );
    assert.throws(
      () => validateSitemapIndex(members({ [`${SITE_ORIGIN}/blog/sitemap-index.xml`]: { lastmod: '2026-09-03' } })),
      /never fabricate/,
    );
    assert.throws(
      () => validateSitemapIndex(members({ [`${SITE_ORIGIN}/sitemap-main.xml`]: { lastmod: '2999-01-01' } }), { today: '2026-09-03' }),
      /future lastmod/,
    );
  });
});
