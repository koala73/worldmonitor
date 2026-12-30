import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { describe, it } from 'node:test';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DOCS_PUBLIC_ORIGIN,
  DOCS_UPSTREAM_TIMEOUT_MS,
  DOCS_ZH_HREFLANG,
  ROUTING_MIDDLEWARE_RESPONSE_DEADLINE_MS,
  buildDocsHreflangLinkTags,
  filterDocsSitemapXml,
  isDocsFullDocumentRequest,
  isDocsGeneratedApiEndpointPath,
  isDocsHtmlDocumentPath,
  resolveDocsLocalePair,
  rewriteDocsEntityGraph,
  rewriteDocsLocaleHtml,
  shouldTransformDocsUpstreamHtml,
} from '../src/config/docs-locale-seo.ts';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const ORGANIZATION_AUTHOR = {
  '@id': 'https://www.worldmonitor.app/#organization',
  '@type': 'Organization',
  name: 'World Monitor',
  url: 'https://www.worldmonitor.app/',
};

describe('docs locale SEO path gating', () => {
  it('accepts document paths and rejects Mintlify assets', () => {
    assert.equal(isDocsHtmlDocumentPath('/docs/about'), true);
    assert.equal(isDocsHtmlDocumentPath('/docs/zh/about'), true);
    assert.equal(isDocsHtmlDocumentPath('/docs/_next/static/chunk.js'), false);
    assert.equal(isDocsHtmlDocumentPath('/docs/sitemap.xml'), false);
    assert.equal(isDocsHtmlDocumentPath('/docs/about.md'), false);
    assert.equal(isDocsHtmlDocumentPath('/docs/mcp'), false);
  });

  it('classifies generated OpenAPI endpoint leaves separately from curated guides', () => {
    assert.equal(isDocsGeneratedApiEndpointPath('/docs/api-reference/marketservice/getfeargreedindex'), true);
    assert.equal(isDocsGeneratedApiEndpointPath('/docs/zh/api-reference/marketservice/getfeargreedindex/'), true);
    assert.equal(isDocsGeneratedApiEndpointPath('/docs/api-reference'), false);
    assert.equal(isDocsGeneratedApiEndpointPath('/docs/api-reference/shippingv2service/chokepoint-disruption-alert-outbound-signed'), false);
    const filtered = filterDocsSitemapXml('<urlset><url><loc>https://www.worldmonitor.app/docs/api-reference</loc></url><url><loc>https://www.worldmonitor.app/docs/api-reference/marketservice/getfeargreedindex</loc></url></urlset>');
    assert.match(filtered, /\/docs\/api-reference</);
    assert.doesNotMatch(filtered, /getfeargreedindex/);
  });

  it('skips RSC / flight requests', () => {
    assert.equal(
      isDocsFullDocumentRequest(
        new Request('https://www.worldmonitor.app/docs/zh/about', {
          headers: { accept: 'text/html', rsc: '1' },
        }),
      ),
      false,
    );
    assert.equal(
      isDocsFullDocumentRequest(
        new Request('https://www.worldmonitor.app/docs/zh/about', {
          headers: { accept: 'text/html' },
        }),
      ),
      true,
    );
    assert.equal(
      isDocsFullDocumentRequest(
        new Request('https://www.worldmonitor.app/docs/zh/about', {
          headers: { accept: '*/*' },
        }),
      ),
      true,
    );
  });
});

describe('docs locale pair + hreflang cluster', () => {
  it('maps en and zh document paths onto each other', () => {
    assert.deepEqual(resolveDocsLocalePair('/docs/about'), {
      enPath: '/docs/about',
      zhPath: '/docs/zh/about',
      active: 'en',
    });
    assert.deepEqual(resolveDocsLocalePair('/docs/zh/about'), {
      enPath: '/docs/about',
      zhPath: '/docs/zh/about',
      active: 'zh',
    });
  });

  it('emits reciprocal en / zh-Hans / x-default link tags', () => {
    const tags = buildDocsHreflangLinkTags('/docs/zh/about');
    assert.deepEqual(tags, [
      `<link rel="alternate" hreflang="x-default" href="${DOCS_PUBLIC_ORIGIN}/docs/about" />`,
      `<link rel="alternate" hreflang="en" href="${DOCS_PUBLIC_ORIGIN}/docs/about" />`,
      `<link rel="alternate" hreflang="${DOCS_ZH_HREFLANG}" href="${DOCS_PUBLIC_ORIGIN}/docs/zh/about" />`,
    ]);
    assert.deepEqual(
      buildDocsHreflangLinkTags('/docs/about'),
      tags,
    );
  });

  it('keeps the cluster for a methodology page and its zh twin', () => {
    const tags = buildDocsHreflangLinkTags('/docs/methodology/cii-risk-scores');
    assert.deepEqual(tags, [
      `<link rel="alternate" hreflang="x-default" href="${DOCS_PUBLIC_ORIGIN}/docs/methodology/cii-risk-scores" />`,
      `<link rel="alternate" hreflang="en" href="${DOCS_PUBLIC_ORIGIN}/docs/methodology/cii-risk-scores" />`,
      `<link rel="alternate" hreflang="${DOCS_ZH_HREFLANG}" href="${DOCS_PUBLIC_ORIGIN}/docs/zh/methodology/cii-risk-scores" />`,
    ]);
    assert.deepEqual(buildDocsHreflangLinkTags('/docs/zh/methodology/cii-risk-scores'), tags);
  });

  it('emits no alternates for English pages without a zh twin', () => {
    for (const pathname of [
      '/docs/api-reference/aviationservice/getairportopssummary',
      '/docs/methodology/known-limitations',
      '/docs/no-such-page',
    ]) {
      assert.deepEqual(buildDocsHreflangLinkTags(pathname), [], pathname);
    }
  });

  it('keeps lang="en" but strips upstream alternates on a page without a zh twin', () => {
    const pathname = '/docs/api-reference/aviationservice/getairportopssummary';
    const seed = `<!DOCTYPE html><html lang="zh"><head>
<link rel="alternate" hreflang="zh-Hans" href="${DOCS_PUBLIC_ORIGIN}/docs/zh${pathname.slice('/docs'.length)}"/>
<title>Airport ops</title></head><body></body></html>`;
    const html = rewriteDocsLocaleHtml(seed, pathname);
    assert.match(html, /<html[^>]*\blang="en"/);
    assert.doesNotMatch(html, /hreflang=/);
    assert.match(html, new RegExp(`rel="canonical" href="${DOCS_PUBLIC_ORIGIN}${pathname}"`));
  });
});

describe('rewriteDocsLocaleHtml', () => {
  it('pins Mintlify page metadata to the same public docs base', () => {
    const config = JSON.parse(readFileSync(join(repoRoot, 'docs/docs.json'), 'utf8'));
    assert.equal(config.seo.metatags.canonical, `${DOCS_PUBLIC_ORIGIN}/docs`);
  });

  it('replaces missing, relative, foreign and duplicate canonicals in either locale', () => {
    for (const pathname of ['/docs/country-instability-index', '/docs/zh/country-instability-index']) {
      for (const links of [
        '',
        '<link href="/wm-proxy/docs/about" rel="canonical">',
        "<link rel='canonical' href='https://copy.example/docs/about'>",
        '<link rel="canonical" href="https://copy.example/a"><link rel="canonical" href="https://copy.example/b">',
      ]) {
        const seed = `<!DOCTYPE html><html><head>${links}<title>CII</title></head><body>CII</body></html>`;
        const html = rewriteDocsLocaleHtml(seed, pathname);
        const head = html.match(/<head>([\s\S]*?)<\/head>/)?.[1] ?? '';
        assert.deepEqual(head.match(/<link\b[^>]*rel="canonical"[^>]*>/g), [
          `<link rel="canonical" href="${DOCS_PUBLIC_ORIGIN}${pathname}" />`,
        ]);
        assert.equal(rewriteDocsLocaleHtml(html, pathname), html, 'rewriting is idempotent');
        assert.match(html, /<body>CII<\/body>/);
      }
    }
  });

  const zhSeed = `<!DOCTYPE html><html lang="en" class="x"><head>
<meta name="og:locale" content="en_US"/>
<link rel="canonical" href="https://www.worldmonitor.app/docs/zh/about"/>
<title>关于</title>
</head><body></body></html>`;

  const enSeed = `<!DOCTYPE html><html lang="en"><head>
<meta name="og:locale" content="en_US"/>
<link rel="canonical" href="https://www.worldmonitor.app/docs/about"/>
<title>About</title>
</head><body></body></html>`;

  it('forces zh-Hans lang and reciprocal hreflang on Chinese docs HTML', () => {
    const html = rewriteDocsLocaleHtml(zhSeed, '/docs/zh/about');
    assert.match(html, /<html[^>]*\blang="zh-Hans"/);
    assert.match(html, /name="og:locale"[^>]*content="zh_CN"/);
    assert.match(
      html,
      /hreflang="zh-Hans" href="https:\/\/www\.worldmonitor\.app\/docs\/zh\/about"/,
    );
    assert.match(
      html,
      /hreflang="en" href="https:\/\/www\.worldmonitor\.app\/docs\/about"/,
    );
    assert.match(
      html,
      /hreflang="x-default" href="https:\/\/www\.worldmonitor\.app\/docs\/about"/,
    );
  });

  it('keeps English lang and adds the zh-Hans alternate on English docs HTML', () => {
    const html = rewriteDocsLocaleHtml(enSeed, '/docs/about');
    assert.match(html, /<html[^>]*\blang="en"/);
    assert.match(
      html,
      /hreflang="zh-Hans" href="https:\/\/www\.worldmonitor\.app\/docs\/zh\/about"/,
    );
    assert.match(
      html,
      /hreflang="en" href="https:\/\/www\.worldmonitor\.app\/docs\/about"/,
    );
  });

  it('replaces a broken Mintlify hreflang set instead of duplicating it', () => {
    const seeded = enSeed.replace(
      '</head>',
      '<link rel="alternate" hreflang="en" href="https://www.worldmonitor.app/docs/about"></head>',
    );
    const html = rewriteDocsLocaleHtml(seeded, '/docs/about');
    const matches = html.match(/rel="alternate" hreflang=/g) ?? [];
    assert.equal(matches.length, 3);
  });

  it('keeps the Mintlify fetch timeout below the routing-middleware deadline', () => {
    assert.ok(DOCS_UPSTREAM_TIMEOUT_MS > 0);
    assert.ok(DOCS_UPSTREAM_TIMEOUT_MS < ROUTING_MIDDLEWARE_RESPONSE_DEADLINE_MS);
  });

  it('only transforms HTML content types for document paths', () => {
    assert.equal(
      shouldTransformDocsUpstreamHtml('/docs/zh/about', 'text/html; charset=utf-8'),
      true,
    );
    assert.equal(
      shouldTransformDocsUpstreamHtml('/docs/zh/about', 'application/javascript'),
      false,
    );
    assert.equal(
      shouldTransformDocsUpstreamHtml('/docs/_next/static/x.js', 'text/html'),
      false,
    );
  });
});

describe('docs entity-graph rewrite (#7459d)', () => {
  const CANONICAL_WEBSITE = 'https://www.worldmonitor.app/#website';
  const mintlifySeed = `<!DOCTYPE html><html lang="en"><head>
<link rel="canonical" href="https://www.worldmonitor.app/docs/getting-started"/>
<script type="application/ld+json">{"@context":"https://schema.org","@type":"WebSite","name":"World Monitor","creator":{"@type":"Organization","name":"Mintlify","url":"https://mintlify.com"}}</script>
<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"Organization","@id":"https://www.worldmonitor.app/#organization","name":"World Monitor"},{"@type":"WebSite","@id":"https://www.worldmonitor.app/docs#website","name":"World Monitor","url":"https://www.worldmonitor.app/docs","publisher":{"@id":"https://www.worldmonitor.app/#organization"}},{"@type":"WebPage","@id":"https://www.worldmonitor.app/docs/getting-started#webpage","isPartOf":{"@id":"https://www.worldmonitor.app/docs#website"}}]}</script>
</head><body></body></html>`;

  function jsonLdBlocks(html: string): Record<string, unknown>[] {
    return [...html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)]
      .map((match) => JSON.parse(match[1]));
  }

  it('drops the vendor-attributed WebSite and joins docs pages to the canonical website', () => {
    const html = rewriteDocsLocaleHtml(mintlifySeed, '/docs/getting-started');
    const blocks = jsonLdBlocks(html);
    assert.equal(
      blocks.some((block) => (
        block['@type'] === 'WebSite'
        && typeof block.creator === 'object'
        && block.creator !== null
        && (block.creator as { name?: string }).name === 'Mintlify'
      )),
      false,
      'Mintlify-attributed WebSite must not survive the docs rewrite',
    );
    assert.doesNotMatch(html, /docs#website/);
    const graph = blocks.find((block) => Array.isArray(block['@graph']))?.['@graph'] as Record<string, unknown>[];
    assert.ok(graph, 'Mintlify @graph must remain');
    const website = graph.find((node) => node['@type'] === 'WebSite' || node['@id'] === CANONICAL_WEBSITE);
    assert.ok(website, 'docs graph must keep a WebSite node');
    assert.equal(website['@id'], CANONICAL_WEBSITE);
    assert.equal(website.url, undefined);
    const webPage = graph.find((node) => node['@type'] === 'WebPage');
    assert.deepEqual(webPage?.isPartOf, { '@id': CANONICAL_WEBSITE });
    assert.deepEqual(webPage?.speakable, {
      '@type': 'SpeakableSpecification',
      cssSelector: ['h1'],
    });
  });

  // Mintlify emits the docs page node as ["Article","TechArticle"] with
  // dateModified and publisher but no author, which Google requires — the docs
  // were rich-result ineligible (#7530). Use the real upstream shape.
  const articleSeed = `<!DOCTYPE html><html lang="en"><head>
<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":["Article","TechArticle"],"@id":"https://www.worldmonitor.app/docs/about#article","headline":"About World Monitor","dateModified":"2026-08-30T00:00:00Z","publisher":{"@id":"https://www.worldmonitor.app/#organization"}}]}</script>
</head><body></body></html>`;

  it('attributes the docs Article to the canonical Organization', async () => {
    const { DOCS_PAGE_DATES } = await import('../src/config/docs-page-dates.generated.ts');
    const graph = jsonLdBlocks(rewriteDocsLocaleHtml(articleSeed, '/docs/about'))
      .find((block) => Array.isArray(block['@graph']))?.['@graph'] as Record<string, unknown>[];
    const article = graph.find((node) => Array.isArray(node['@type']));
    assert.ok(article, 'the Article node must survive the rewrite');
    assert.deepEqual(article.author, ORGANIZATION_AUTHOR);
    assert.deepEqual(article.publisher, { '@id': 'https://www.worldmonitor.app/#organization' });
    assert.equal(article.dateModified, '2026-08-30T00:00:00Z');
    assert.equal(article.datePublished, DOCS_PAGE_DATES.about.datePublished);
  });

  it('attributes a singular TechArticle and never overwrites an existing author', () => {
    const singular = articleSeed.replace('["Article","TechArticle"]', '"TechArticle"');
    const graph = jsonLdBlocks(rewriteDocsLocaleHtml(singular, '/docs/about'))
      .find((block) => Array.isArray(block['@graph']))?.['@graph'] as Record<string, unknown>[];
    assert.deepEqual(
      graph.find((node) => node['@type'] === 'TechArticle')?.author,
      ORGANIZATION_AUTHOR,
    );

    const byline = articleSeed.replace(
      '"publisher"',
      '"author":{"@type":"Person","name":"A Named Author"},"publisher"',
    );
    const bylineGraph = jsonLdBlocks(rewriteDocsLocaleHtml(byline, '/docs/about'))
      .find((block) => Array.isArray(block['@graph']))?.['@graph'] as Record<string, unknown>[];
    assert.deepEqual(
      bylineGraph.find((node) => Array.isArray(node['@type']))?.author,
      { '@type': 'Person', name: 'A Named Author' },
      'an upstream byline must win over the Organization fallback',
    );

    const stub = articleSeed.replace(
      '"publisher"',
      '"author":{"@id":"https://www.worldmonitor.app/#organization"},"publisher"',
    );
    const stubGraph = jsonLdBlocks(rewriteDocsLocaleHtml(stub, '/docs/about'))
      .find((block) => Array.isArray(block['@graph']))?.['@graph'] as Record<string, unknown>[];
    assert.deepEqual(
      stubGraph.find((node) => Array.isArray(node['@type']))?.author,
      ORGANIZATION_AUTHOR,
      'a bare Organization author stub must be expanded on the first rewrite',
    );
  });

  // #7980: the methodology family is editorial judgment a named human owns —
  // weights chosen, thresholds set, limitations written — and each page renders
  // a maintainer byline saying so. Organization is the honest author everywhere
  // the docs are generated or unbylined product documentation; Person is the
  // honest author here, and it is the Expertise signal the scored pages lean on.
  // #7980: the methodology family is editorial judgment a named human owns —
  // weights chosen, thresholds set, limitations written — and each page renders
  // a maintainer byline saying so. Organization is the honest author everywhere
  // the docs are generated or unbylined product documentation; Person is the
  // honest author here, and it is the Expertise signal the scored pages lean on.
  const PERSON = {
    '@id': 'https://www.worldmonitor.app/blog/authors/elie-habib/#person',
    '@type': 'Person',
    name: 'Elie Habib',
  };
  const ORGANIZATION = { '@id': 'https://www.worldmonitor.app/#organization' };

  // Attribution keys on the PATHNAME, so vary only that. An earlier version of
  // this test also rewrote the seed's `@id` per pathname, which quietly implied
  // the node's own identity drives the choice and left the test unable to tell
  // the two implementations apart.
  const authorFor = (pathname: string, seed = articleSeed) => {
    const graph = jsonLdBlocks(rewriteDocsLocaleHtml(seed, pathname))
      .find((block) => Array.isArray(block['@graph']))?.['@graph'] as Record<string, unknown>[];
    return graph.find((node) => Array.isArray(node['@type']))?.author;
  };

  it('attributes the methodology family to the canonical Person (#7980)', () => {
    for (const pathname of ['/docs/methodology/cii-risk-scores', '/docs/methodology/chokepoints']) {
      assert.deepEqual(authorFor(pathname), PERSON, pathname);
    }
    // The Chinese mirror is the same editorial work under a locale prefix.
    assert.deepEqual(authorFor('/docs/zh/methodology/cii-risk-scores'), PERSON);
    // Everything outside the family keeps the Organization attribution, including
    // the near-misses a bare prefix match would swallow.
    for (const pathname of [
      '/docs/about',
      '/docs/getting-started',
      '/docs/corrections',
      '/docs/methodology-overview',
      '/docs/api-reference/methodology/foo',
    ]) {
      assert.deepEqual(authorFor(pathname), ORGANIZATION_AUTHOR, pathname);
    }
  });

  it('keeps a self-describing Organization author across a second rewrite (#8073)', () => {
    const html = rewriteDocsLocaleHtml(articleSeed, '/docs/about');
    assert.deepEqual(authorFor('/docs/about', html), ORGANIZATION_AUTHOR);
    assert.equal(rewriteDocsLocaleHtml(html, '/docs/about'), html, 'rewriting is idempotent');
  });

  // Live Mintlify ships a bare WebPage with no Article at all, so INJECTION —
  // not the attribute-an-existing-Article path above — is what production
  // actually exercises. Without this case, reverting the injected Article's
  // author to Organization leaves every other guard in this file green.
  it('attributes an INJECTED methodology Article to the Person (#7980)', () => {
    const barePage = `<!DOCTYPE html><html lang="en"><head>
<script type="application/ld+json">{"@context":"https://schema.org","@type":"WebPage","name":"CII Risk Scoring Methodology","url":"https://www.worldmonitor.app/docs/methodology/cii-risk-scores"}</script>
</head><body></body></html>`;

    const injected = jsonLdBlocks(rewriteDocsLocaleHtml(barePage, '/docs/methodology/cii-risk-scores'))
      .flatMap((block) => (Array.isArray(block['@graph']) ? block['@graph'] : [block])) as Record<string, unknown>[];
    const article = injected.find((node) => Array.isArray(node['@type']));
    assert.ok(article, 'the bare WebPage must gain an injected Article');
    assert.deepEqual(article.author, PERSON, 'an injected methodology Article must carry the Person');
    assert.deepEqual(article.publisher, ORGANIZATION, 'the publisher stays the Organization');

    // Same injection path, outside the family, still attributes to the Organization.
    const bareAbout = barePage.replace(/methodology\/cii-risk-scores/g, 'about');
    const aboutGraph = jsonLdBlocks(rewriteDocsLocaleHtml(bareAbout, '/docs/about'))
      .flatMap((block) => (Array.isArray(block['@graph']) ? block['@graph'] : [block])) as Record<string, unknown>[];
    assert.deepEqual(
      aboutGraph.find((node) => Array.isArray(node['@type']))?.author,
      ORGANIZATION_AUTHOR,
    );
  });

  // The schema claim and the rendered claim must not drift apart. Attribution
  // keys on a slug prefix, so a new methodology page added without the byline
  // would silently claim a named human wrote it — the one dishonest outcome
  // this attribution must never produce.
  it('names the maintainer on every page it attributes to the Person (#7980)', () => {
    const families = [
      { dir: 'docs/methodology', prefix: '/docs/methodology', byline: 'Methodology maintained by [Elie Habib]' },
      { dir: 'docs/zh/methodology', prefix: '/docs/zh/methodology', byline: '本方法论由 World Monitor 创始人 [Elie Habib]' },
    ];
    let checked = 0;
    for (const { dir, prefix, byline } of families) {
      const pages = readdirSync(new URL(`../${dir}`, import.meta.url))
        .filter((name) => name.endsWith('.mdx'));
      assert.ok(pages.length > 15, `${dir}: expected the published methodology family, saw ${pages.length}`);
      for (const page of pages) {
        checked += 1;
        const slug = page.replace(/\.mdx$/, '');
        const source = readFileSync(new URL(`../${dir}/${page}`, import.meta.url), 'utf8');
        assert.ok(source.includes(byline), `${dir}/${page} is attributed to a person but names no maintainer`);
        assert.deepEqual(authorFor(`${prefix}/${slug}`), PERSON, `${dir}/${page}`);
      }
    }
    assert.ok(checked > 40, `expected both mirrors of the family, checked ${checked}`);
  });

  it('does not attribute a non-Article node', () => {
    const graph = jsonLdBlocks(rewriteDocsLocaleHtml(mintlifySeed, '/docs/getting-started'))
      .find((block) => Array.isArray(block['@graph']))?.['@graph'] as Record<string, unknown>[];
    for (const node of graph) {
      assert.equal(node.author, undefined, `${String(node['@type'])} must not gain an author`);
    }
  });
});

// Mintlify's HTML is third-party output we do not control, so the rewrite must
// survive shapes other than the one the seed fixture happens to use. Each case
// below was verified to SURVIVE the pre-fix implementation.
describe('docs entity-graph rewrite handles alternate vendor shapes (#7459d)', () => {
  const CANONICAL_WEBSITE = 'https://www.worldmonitor.app/#website';
  const MINTLIFY = { '@type': 'Organization', name: 'Mintlify', url: 'https://mintlify.com' };

  const wrap = (payload: unknown) =>
    `<html><head><script type="application/ld+json">${JSON.stringify(payload)}</script></head><body></body></html>`;

  const blocks = (html: string): any[] =>
    [...html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)]
      .map((m) => JSON.parse(m[1].replace(/\\u003c/g, '<')));

  const survivingMintlify = (html: string): boolean => JSON.stringify(blocks(html)).includes('Mintlify');

  it('preserves unrelated publishers whose URL only contains the vendor domain', () => {
    for (const url of ['https://notmintlify.com', 'https://mintlify.com.example.org', 'https://example.org/mintlify.com']) {
      const html = rewriteDocsEntityGraph(wrap({ '@type': 'WebSite', '@id': CANONICAL_WEBSITE, creator: { name: 'Other', url } }));
      assert.ok(html.includes(CANONICAL_WEBSITE), url);
    }
  });

  it('drops a vendor WebSite inside a top-level array', () => {
    const html = rewriteDocsEntityGraph(wrap([
      { '@type': 'WebSite', name: 'World Monitor', creator: MINTLIFY },
      { '@type': 'WebPage', '@id': 'https://www.worldmonitor.app/docs/x#webpage' },
    ]));
    assert.equal(survivingMintlify(html), false);
  });

  it('drops a WebSite attributed via publisher rather than creator', () => {
    const html = rewriteDocsEntityGraph(wrap({
      '@graph': [{ '@type': 'WebSite', name: 'World Monitor', publisher: MINTLIFY }],
    }));
    assert.equal(survivingMintlify(html), false);
  });

  it('drops a WebSite whose @type is an array', () => {
    const html = rewriteDocsEntityGraph(wrap({
      '@graph': [{ '@type': ['WebSite', 'Thing'], name: 'World Monitor', creator: MINTLIFY }],
    }));
    assert.equal(survivingMintlify(html), false);
  });

  it('drops a vendor WebSite nested below the first @graph level', () => {
    const html = rewriteDocsEntityGraph(wrap({
      '@type': 'WebPage',
      mainEntity: { '@type': 'WebSite', name: 'World Monitor', creator: MINTLIFY },
    }));
    assert.equal(survivingMintlify(html), false);
  });

  it('retargets the trailing-slash docs WebSite id onto the canonical node', () => {
    const html = rewriteDocsEntityGraph(wrap({
      '@graph': [{ '@type': 'WebSite', '@id': 'https://www.worldmonitor.app/docs/#website', name: 'Docs' }],
    }));
    assert.doesNotMatch(html, /docs\/?#website/);
    const graph = blocks(html)[0]['@graph'];
    assert.equal(graph[0]['@id'], CANONICAL_WEBSITE);
  });

  it('escapes < so a </script> inside a value cannot close the element early', () => {
    // Upstream escapes the sequence so its own tag survives; JSON.parse restores
    // a LITERAL '</script>', and an unescaped re-emit would terminate the script
    // element mid-payload. Build the fixture the way Mintlify actually ships it.
    const payload = JSON.stringify({
      '@type': 'WebPage',
      description: 'Use </script> to close a script tag.',
    }).replace(/</g, '\\u003c');
    const source = `<html><head><script type="application/ld+json">${payload}</script></head><body></body></html>`;

    // Precondition: the fixture has exactly one closing tag, so any extra one in
    // the output came from the rewrite.
    assert.equal(source.match(/<\/script>/g)?.length, 1);

    const html = rewriteDocsEntityGraph(source);
    assert.equal(html.match(/<\/script>/g)?.length, 1, 'rewrite must not emit a second </script>');
    const parsed = blocks(html);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].description, 'Use </script> to close a script tag.');
  });

  it('leaves an unparseable block untouched rather than dropping it', () => {
    const broken = '<html><head><script type="application/ld+json">{not json</script></head><body></body></html>';
    assert.equal(rewriteDocsEntityGraph(broken), broken);
  });
});

// Live upstream emits a bare WebPage with no Article node (verified against
// production /docs/architecture); the rewrite injects the article from the
// page node plus the build-time date manifest (#7616 U6).
describe('docs article injection for bare WebPage output', () => {
  const ORG_ID = 'https://www.worldmonitor.app/#organization';

  const seed = (page: unknown) =>
    `<html><head><script type="application/ld+json">${JSON.stringify(page)}</script></head><body></body></html>`;

  const flatNodes = (html: string): Record<string, unknown>[] =>
    [...html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)]
      .flatMap((m) => {
        const parsed = JSON.parse((m[1] as string).replace(/\\u003c/g, '<')) as unknown;
        const blocks = Array.isArray(parsed) ? parsed : [parsed];
        return blocks.flatMap((block) =>
          Array.isArray((block as Record<string, unknown>)['@graph'])
            ? (block as Record<string, unknown>)['@graph'] as Record<string, unknown>[]
            : [block as Record<string, unknown>],
        );
      });

  const isArticle = (node: Record<string, unknown>) => {
    const type = node['@type'];
    return type === 'Article' || type === 'TechArticle'
      || (Array.isArray(type) && (type.includes('Article') || type.includes('TechArticle')));
  };

  it('injects an Article node with manifest date, publisher, and author', async () => {
    const { DOCS_PAGE_DATES } = await import('../src/config/docs-page-dates.generated.ts');
    const html = rewriteDocsEntityGraph(seed({
      '@context': 'https://schema.org',
      '@type': 'WebPage',
      '@id': 'https://www.worldmonitor.app/docs/architecture#webpage',
      name: 'Design Philosophy - World Monitor',
      url: 'https://www.worldmonitor.app/docs/architecture',
    }), '/docs/architecture');
    const article = flatNodes(html).find(isArticle);
    assert.ok(article, 'a bare WebPage must gain an Article node');
    assert.equal(article?.dateModified, DOCS_PAGE_DATES['architecture'].dateModified);
    assert.deepEqual(article?.publisher, { '@id': ORG_ID });
    assert.deepEqual(article?.author, ORGANIZATION_AUTHOR);
    assert.equal(article?.datePublished, DOCS_PAGE_DATES['architecture'].datePublished);
  });

  it('never invents an article when the slug has no manifest date', () => {
    const html = rewriteDocsEntityGraph(seed({
      '@context': 'https://schema.org',
      '@type': 'WebPage',
      '@id': 'https://www.worldmonitor.app/docs/no-such-page#webpage',
      name: 'Nowhere',
      url: 'https://www.worldmonitor.app/docs/no-such-page',
    }), '/docs/no-such-page');
    assert.equal(flatNodes(html).filter(isArticle).length, 0);
  });

  it('backfills both dates onto an upstream Article that drops them', async () => {
    const { DOCS_PAGE_DATES } = await import('../src/config/docs-page-dates.generated.ts');
    const html = rewriteDocsEntityGraph(seed({
      '@context': 'https://schema.org',
      '@graph': [{
        '@type': ['Article', 'TechArticle'],
        '@id': 'https://www.worldmonitor.app/docs/about#article',
        headline: 'About World Monitor',
        publisher: { '@id': 'https://www.worldmonitor.app/#organization' },
      }],
    }), '/docs/about');
    const article = flatNodes(html).find(isArticle);
    assert.ok(article, 'the upstream Article must survive');
    assert.equal(article?.dateModified, DOCS_PAGE_DATES['about'].dateModified);
    assert.equal(article?.datePublished, DOCS_PAGE_DATES['about'].datePublished);
    assert.deepEqual(article?.author, ORGANIZATION_AUTHOR);
  });

  it('preserves upstream dates and leaves unknown slugs untouched', () => {
    const upstream = {
      '@context': 'https://schema.org',
      '@type': 'TechArticle',
      headline: 'About',
      datePublished: '2026-01-01',
      dateModified: '2026-02-01',
    };
    const article = flatNodes(rewriteDocsEntityGraph(seed(upstream), '/docs/about')).find(isArticle);
    assert.equal(article?.datePublished, upstream.datePublished);
    assert.equal(article?.dateModified, upstream.dateModified);
    const unknown = flatNodes(rewriteDocsEntityGraph(seed({ '@type': 'Article', headline: 'Unknown' }), '/docs/no-such-page')).find(isArticle);
    assert.equal(unknown?.datePublished, undefined);
    assert.equal(unknown?.dateModified, undefined);
  });

  it('does not inject a second Article when another JSON-LD script already has one', async () => {
    const { DOCS_PAGE_DATES } = await import('../src/config/docs-page-dates.generated.ts');
    const html = rewriteDocsEntityGraph(`<html><head>
<script type="application/ld+json">${JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'WebPage',
      '@id': 'https://www.worldmonitor.app/docs/about#webpage',
      name: 'About World Monitor',
      url: 'https://www.worldmonitor.app/docs/about',
    })}</script>
<script type="application/ld+json">${JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'Article',
      '@id': 'https://www.worldmonitor.app/docs/about#article',
      headline: 'About World Monitor',
    })}</script>
</head><body></body></html>`, '/docs/about');
    const nodes = flatNodes(html);
    const articles = nodes.filter(isArticle);

    assert.equal(articles.length, 1, 'the complete document must contain at most one Article');
    assert.equal(articles[0]?.dateModified, DOCS_PAGE_DATES.about.dateModified);
    assert.equal(articles[0]?.datePublished, DOCS_PAGE_DATES.about.datePublished);
    assert.deepEqual(articles[0]?.author, ORGANIZATION_AUTHOR);
    assert.deepEqual(
      nodes.find((node) => node['@type'] === 'WebPage')?.speakable,
      { '@type': 'SpeakableSpecification', cssSelector: ['h1'] },
    );
  });

  it('injects at most one Article across multiple bare WebPage scripts', () => {
    const html = rewriteDocsEntityGraph(`<html><head>
<script type="application/ld+json">${JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'WebPage',
      name: 'About World Monitor',
      url: 'https://www.worldmonitor.app/docs/about',
    })}</script>
<script type="application/ld+json">${JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'WebPage',
      name: 'About World Monitor alternate graph',
      url: 'https://www.worldmonitor.app/docs/about',
    })}</script>
</head><body></body></html>`, '/docs/about');

    assert.equal(flatNodes(html).filter(isArticle).length, 1);
  });

  it('injects through the zh locale slug mapping', async () => {
    const { DOCS_PAGE_DATES } = await import('../src/config/docs-page-dates.generated.ts');
    const html = rewriteDocsEntityGraph(seed({
      '@context': 'https://schema.org',
      '@type': 'WebPage',
      '@id': 'https://www.worldmonitor.app/docs/zh/about#webpage',
      name: '关于 World Monitor',
      url: 'https://www.worldmonitor.app/docs/zh/about',
    }), '/docs/zh/about');
    const article = flatNodes(html).find(isArticle);
    assert.ok(article, 'a bare zh WebPage must gain an Article node');
    assert.equal(article?.dateModified, DOCS_PAGE_DATES['zh/about'].dateModified);
    assert.equal(article?.datePublished, DOCS_PAGE_DATES['zh/about'].datePublished);
  });

  it('covers every committed docs slug in the date manifest', async () => {
    const { DOCS_PAGE_DATES } = await import('../src/config/docs-page-dates.generated.ts');
    const slugs: string[] = [];
    const walk = (dir: string, prefix: string) => {
      for (const entry of readdirSync(join(repoRoot, dir), { withFileTypes: true })) {
        if (entry.isDirectory()) walk(`${dir}/${entry.name}`, `${prefix}${entry.name}/`);
        else if (entry.name.endsWith('.mdx')) slugs.push(`${prefix}${entry.name.slice(0, -'.mdx'.length)}`);
      }
    };
    walk('docs', '');
    for (const slug of slugs) {
      for (const field of ['datePublished', 'dateModified'] as const) {
        assert.match(
          DOCS_PAGE_DATES[slug]?.[field] ?? '',
          /^\d{4}-\d{2}-\d{2}$/,
          `date manifest must carry ${field} for docs/${slug}.mdx — run npm run docs:dates`,
        );
      }
    }
    for (const slug of Object.keys(DOCS_PAGE_DATES)) {
      if (slug.startsWith('api-reference/')) continue; // Generated from configured OpenAPI sources.
      assert.equal(
        existsSync(join(repoRoot, `docs/${slug}.mdx`)),
        true,
        `date manifest must not retain removed page docs/${slug}.mdx`,
      );
    }
  });
});

it('keeps canonical-looking script text intact with alternate closing tags', () => {
  const script = `<script>const example = '<link rel="canonical" href="https://example.org">';</script foo="bar">`;
  const html = rewriteDocsLocaleHtml(`<html><head>${script}</head><body></body></html>`, '/docs/about');
  assert.ok(html.includes(script));
});

it('preserves closing-head text inside scripts while inserting real head links', () => {
  for (const prefix of ['', '<link rel="canonical" href="https://old.example">']) {
    const script = '<script>const closing = "</head>";</script>';
    const html = rewriteDocsLocaleHtml(`<html><head>${prefix}${script}</head><body></body></html>`, '/docs/about');
    assert.ok(html.includes(script));
    assert.equal(html.match(/rel="canonical"/g)?.length, 1);
    assert.ok(html.includes('hreflang="en"'));
  }
});
