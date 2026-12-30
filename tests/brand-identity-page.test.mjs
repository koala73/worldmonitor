// Published-document check by design (#8690, section 2): this suite pins
// the brand page, its discovery links, and Organization JSON-LD identity data.
// Runtime application tests do not check the document bytes crawlers read.
//
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

const BRAND_PAGE = 'public/world-monitor.md';
// One host, not two: /world-monitor.md is not on the Cloudflare apex-exemption
// list, so the api-catalog and the sitemap must both name www or a crawler
// following the catalog pays for a 301 the sitemap does not (#7660).
const BRAND_URL = 'https://www.worldmonitor.app/world-monitor.md';

function organizationBlocks(html) {
  return [...html.matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)]
    .map((match) => JSON.parse(match[1]))
    .filter((block) => block['@type'] === 'Organization');
}

describe('World Monitor brand-identity page', () => {
  it('opens with the brand-named H1 and a NAP table crawlers can quote', () => {
    const body = read(BRAND_PAGE);
    assert.match(body, /^---\n[\s\S]*?\n---\n+# World Monitor\n/, 'world-monitor.md must retain its brand H1 after metadata');
    assert.match(body, /## Official identity \(NAP\)/);
    assert.match(body, /\|\s*Name\s*\|\s*World Monitor\s*\|/);
    assert.match(body, /https:\/\/www\.worldmonitor\.app/);
    assert.match(body, /https:\/\/worldmonitor\.app \(permanent redirect to www\)/);
    assert.match(
      body,
      /^\|\s*Wikidata \(product\)\s*\|\s*https:\/\/www\.wikidata\.org\/wiki\/Q141237754\s*\|$/m,
      'the NAP table must identify the World Monitor product Wikidata item',
    );
    assert.match(
      body,
      /^Founder:.*https:\/\/www\.wikidata\.org\/wiki\/Q121365724.*$/m,
      'the brand page must identify the founder Wikidata item on the founder line',
    );
    assert.match(body, /support@worldmonitor\.app/);
    assert.match(body, /enterprise@worldmonitor\.app/);
    assert.match(body, /\|\s*Locality\s*\|\s*Dubai\s*\|/);
    assert.match(body, /\|\s*Country\s*\|\s*AE \(United Arab Emirates\)\s*\|/);
    assert.match(body, /does not publish a street address or telephone number/i);
    assert.match(body, /## Not World Monitor[\s\S]*world-monitor\.com[\s\S]*worldmonitorintel\.com/, 'brand page must name the same-name sites answer engines confuse with it');
    // The digest email footer linked x.com/worldmonitorapp, an unregistered handle,
    // while every sameAs list names x.com/worldmonitorai.
    // The digest HTML template lives in scripts/lib/digest-email-html.mjs.
    const digest = read('scripts/seed-digest-notifications.mjs') + read('scripts/lib/digest-email-html.mjs');
    assert.doesNotMatch(digest, /x\.com\/worldmonitorapp\b/, 'digest footer must not link the unregistered X handle');
    assert.match(digest, /href="https:\/\/x\.com\/worldmonitorai"/, 'digest footer must link the official X account');
    assert.doesNotMatch(body, /streetAddress|tel:|\bfaxNumber\b|\+\d{8,}/);
    assert.doesNotMatch(body, /\|\s*Telephone\s*\|/i);
    assert.doesNotMatch(body, /\|\s*Street\s*\|/i);
  });

  it('names the same lookalike hosts in llms.txt as on the brand page, with the canonical site (#11509)', () => {
    // Answer engines read llms.txt without following its links, so the list
    // has to be in the file itself, and the two copies must not drift apart.
    const hostRe = /\b(?:[a-z0-9-]+\.)+(?:com|io|app)\b/g;
    const brandSection = read(BRAND_PAGE).match(/## Not World Monitor\n([\s\S]*?)\n## /)[1];
    const brandHosts = [...new Set(brandSection.match(hostRe))].filter((host) => !host.endsWith('github.com')).sort();
    const llms = read('public/llms.txt');
    const llmsLine = llms.match(/^Not affiliated with World Monitor: (.*)$/m)?.[1];
    assert.ok(llmsLine, 'llms.txt must state the not-affiliated list in the file itself');
    assert.deepEqual([...new Set(llmsLine.match(hostRe))].sort(), brandHosts);
    assert.ok(brandHosts.includes('theworldmonitor.com') && brandHosts.includes('worldwidemonitor.com'), brandHosts.join(', '));
    assert.match(llmsLine, /copies of the code under other GitHub accounts/);
    assert.match(llms, /^The canonical site is https:\/\/www\.worldmonitor\.app; the MCP server and OAuth run on the apex, worldmonitor\.app\. The maintained source is https:\/\/github\.com\/koala73\/worldmonitor\.$/m);
  });

  it('cites press mentions that already name World Monitor and link the product', () => {
    const body = read(BRAND_PAGE);
    assert.match(body, /www\.wired\.com\/story\/world-monitor-elie-habib/);
    assert.match(body, /mena\.entrepreneur\.com/);
    assert.match(body, /siliconcanals\.com/);
    assert.match(body, /lorientlejour\.com/);
  });

  it('names both Wikidata items so agents can resolve the product, not only the founder (#7373)', () => {
    const body = read(BRAND_PAGE);
    // The founder's item was already here; the product's item -- the one every
    // AI engine reconciles "World Monitor" against -- was not. A brand-identity
    // record that cites only the person leaves the product unresolvable.
    assert.match(body, /https:\/\/www\.wikidata\.org\/wiki\/Q121365724/, 'brand page must cite the founder Wikidata item');
    assert.match(body, /https:\/\/www\.wikidata\.org\/wiki\/Q141237754/, 'brand page must cite the World Monitor Wikidata item');
  });

  it('is advertised on catalog, llms, agents, and IndexNow discovery surfaces', () => {
    const catalog = JSON.parse(read('public/.well-known/api-catalog'));
    const hrefs = catalog.linkset.flatMap((ctx) =>
      Object.values(ctx).flatMap((value) => (Array.isArray(value) ? value.map((entry) => entry.href) : [])),
    );
    assert.ok(hrefs.includes(BRAND_URL), 'api-catalog must advertise world-monitor.md');

    for (const path of ['public/llms.txt', 'public/llms-full.txt', 'public/agents.md', 'public/home.md']) {
      assert.ok(read(path).includes('/world-monitor.md'), `${path} must link world-monitor.md`);
    }

    // A file, not a page: it left the sitemap (#8608) and is announced through
    // IndexNow and llms.txt instead, still on the www host.
    const sitemap = read('public/sitemap-main.xml');
    assert.ok(!sitemap.includes(`<loc>${BRAND_URL}</loc>`), 'sitemap-main.xml must not declare the brand markdown');
    assert.match(read('scripts/build-sitemap.mjs'), /`\$\{SITE_ORIGIN\}\/world-monitor\.md`/);
  });
});

describe('Organization JSON-LD NAP alignment', () => {
  it('keeps index.html linked to the canonical Organization without redeclaring it', () => {
    const orgs = organizationBlocks(read('index.html'));
    assert.equal(orgs.length, 0, 'the dashboard must not redeclare Organization');
    const html = read('index.html');
    assert.match(html, /"publisher": \{\s*"@id": "https:\/\/www\.worldmonitor\.app\/#organization"\s*\}/);
  });

  it('keeps the canonical welcome Organization NAP aligned', () => {
    const welcome = organizationBlocks(read('pro-test/welcome.html'));
    assert.equal(welcome.length, 1, 'welcome.html must declare one Organization');
    for (const org of welcome) {
      assert.equal(org.address?.addressLocality, 'Dubai');
      assert.equal(org.address?.addressCountry, 'AE');
      assert.equal(org.address?.streetAddress, undefined);
      assert.equal(org.telephone, undefined);
      assert.ok(org.sameAs.includes('https://x.com/eliehabib'));
    }
    assert.match(
      read('pro-test/welcome.html'),
      /rel="alternate" type="text\/markdown" href="\/world-monitor\.md"/,
    );
    assert.doesNotMatch(read('pro-test/prerender.mjs'), /Organization JSON-LD|ORGANIZATION_JSONLD/);
  });

  it('links the organization profile and owned packages, never foreign identities', () => {
    const [org] = organizationBlocks(read('pro-test/welcome.html'));
    for (const edge of [
      'https://www.crunchbase.com/organization/world-monitor',
      'https://www.wikidata.org/wiki/Q141437464',
      'https://rubygems.org/gems/worldmonitor',
      'https://pypi.org/project/worldmonitor-sdk/',
      'https://pkg.go.dev/github.com/koala73/worldmonitor/sdk/go',
    ]) {
      assert.ok(org.sameAs.includes(edge), `Organization sameAs must include ${edge}`);
    }
    // Claimed review-platform profiles: the Organization node and the brand
    // page must name the same URLs.
    const brand = read('public/world-monitor.md');
    for (const review of [
      'https://www.trustpilot.com/review/worldmonitor.app',
      'https://www.g2.com/products/world-monitor/reviews',
      'https://www.capterra.com/p/10304558/World-Monitor/',
      'https://alternativeto.net/software/worldmonitor/about/',
    ]) {
      assert.ok(org.sameAs.includes(review), `Organization sameAs must include ${review}`);
      assert.ok(brand.includes(review), `world-monitor.md must list ${review}`);
    }
    // The owned YouTube channel is @WorldMonitorai. UCqMywHwOgtoP2y0kNPesyNQ
    // is an unrelated channel that was listed by mistake.
    const youtube = 'https://www.youtube.com/@WorldMonitorai';
    assert.ok(org.sameAs.includes(youtube), 'Organization sameAs must name the owned YouTube channel');
    for (const file of ['pro-test/welcome.html', 'public/world-monitor.md', 'public/llms.txt']) {
      assert.ok(read(file).includes(youtube), `${file} must link the owned YouTube channel`);
      assert.ok(!read(file).includes('UCqMywHwOgtoP2y0kNPesyNQ'), `${file} must not link the unrelated YouTube channel`);
    }
    assert.doesNotMatch(
      read('pro-test/welcome.html'),
      /pypi\.org\/project\/worldmonitor\//,
      'the foreign same-name PyPI project is not ours and must not appear',
    );
    // Q141237754 is instance-of web application, not an organization: it belongs
    // on the SoftwareApplication node (pinned by schema-graph-contract), and
    // attaching it here would assert a false identity.
    assert.equal(
      org.sameAs.includes('https://www.wikidata.org/wiki/Q141237754'),
      false,
      'the web-application item must not be attached to the Organization node',
    );
  });

  it('names the product review and directory listings on every SoftwareApplication node', () => {
    // Product listings belong to #software. Trustpilot reviews the company.
    const claudeListings = [
      'https://claude.ai/directory/world-monitor',
      'https://claude.ai/plugins/id/5c3272eb-b95f-45f5-ae17-8bfe98582990%40anthropic-plugin-directory',
    ];
    const listings = [
      ...claudeListings,
      'https://www.g2.com/products/world-monitor/reviews',
      'https://www.capterra.com/p/10304558/World-Monitor/',
      'https://www.getapp.com/all-software/a/world-monitor/',
      'https://www.softwareadvice.com/product/811884-World-Monitor/',
      'https://alternativeto.net/software/worldmonitor/about/',
      'https://www.producthunt.com/products/world-monitor',
      'https://sourceforge.net/software/product/World-Monitor/',
      'https://slashdot.org/software/p/World-Monitor/',
    ];
    const brand = read('public/world-monitor.md');
    for (const file of ['index.html', 'pro-test/index.html', 'pro-test/welcome.html']) {
      const apps = [...read(file).matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)]
        .map((match) => JSON.parse(match[1]))
        .filter((block) => block['@type'] === 'SoftwareApplication');
      assert.equal(apps.length, 1, `${file} must declare one SoftwareApplication node`);
      for (const listing of listings) {
        assert.equal(apps[0].sameAs.filter(url => url === listing).length, 1, `${file} must list ${listing} exactly once`);
      }
      assert.ok(
        !apps[0].sameAs.includes('https://www.trustpilot.com/review/worldmonitor.app'),
        `${file} SoftwareApplication sameAs must not claim the company Trustpilot profile`,
      );
    }
    for (const listing of listings) {
      assert.ok(brand.includes(listing), `world-monitor.md must list ${listing}`);
    }
    for (const path of ['docs/mcp-quickstart.mdx', 'docs/zh/mcp-quickstart.mdx', 'docs/mcp-overview.mdx', 'docs/zh/mcp-overview.mdx']) {
      const doc = read(path);
      for (const url of claudeListings) {
        assert.ok(doc.includes(`](${url})`), `${path} must link to ${url}`);
      }
    }
  });

  it('names each Wikidata item only on the node it identifies (#8699)', () => {
    // Two items, two entities: Q141437464 is the company, Q141237754 the web
    // application. A single page carries both, so the check is per node, not
    // "every ID on the page is the same".
    const COMPANY = 'Q141437464';
    const APPLICATION = 'Q141237754';
    const blocks = [...read('pro-test/welcome.html').matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)]
      .map((match) => JSON.parse(match[1]));
    const [org] = blocks.filter((block) => block['@type'] === 'Organization');
    const [app] = blocks.filter((block) => block['@type'] === 'SoftwareApplication');
    const itemsIn = (value) => new Set(JSON.stringify(value ?? null).match(/Q\d+/g) ?? []);
    const wikidataSameAs = (node) => node.sameAs.filter((url) => url.startsWith('https://www.wikidata.org/'));

    assert.deepEqual(wikidataSameAs(org), [`https://www.wikidata.org/wiki/${COMPANY}`]);
    assert.deepEqual(wikidataSameAs(app), [`https://www.wikidata.org/wiki/${APPLICATION}`]);
    assert.ok(
      itemsIn(org.disambiguatingDescription).has(COMPANY),
      'the Organization description must name the company item it is the sameAs of',
    );
    assert.match(
      org.disambiguatingDescription,
      new RegExp(`the company ${COMPANY} and the web application ${APPLICATION}`),
      'a second item in the Organization text must say which entity it is',
    );
    assert.ok(!itemsIn(app).has(COMPANY), 'the application node must not carry the company item');
  });

  it('keeps star counts out of the source template for build-time injection', () => {
    const source = read('pro-test/welcome.html');
    assert.doesNotMatch(source, /"userInteractionCount":\s*\d+/, 'star counts must not be hardcoded in the source template');
    assert.doesNotMatch(source, /GITHUB_STARS/, 'the source template must not carry injection tokens');
  });
});
