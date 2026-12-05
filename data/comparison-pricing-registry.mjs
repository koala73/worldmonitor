// Canonical competitor prices for /compare and the comparison blog posts.
// World Monitor prices are not copied here. They are the plan prices in
// shared/product-facts.generated.json, which generate the public /pro catalog.
//
// A matrix Price cell must be one of `priceCells`. A currency amount next to a
// competitor must be one of `amounts`, as printed. `sourceUrl` is the page
// checked for that entry. `verifiedAt` is the day that check was recorded.

import { readFileSync } from 'node:fs';

const PRODUCT_FACTS = JSON.parse(readFileSync(new URL('../shared/product-facts.generated.json', import.meta.url), 'utf8'));

export const WORLD_MONITOR_PRICING_SOURCE = 'shared/product-facts.generated.json';
export const WORLD_MONITOR_PRICING_URL = PRODUCT_FACTS.product.pricingUrl;

const CATALOG_PRICES = new Set(PRODUCT_FACTS.plans.map((plan) => plan.price).filter(Number.isFinite));

export const COMPARISON_PRICING_FILES = [
  'scripts/build-comparison-pages.mjs',
  'scripts/comparison-page-narratives.mjs',
  'scripts/comparison-shortlist.mjs',
  'blog-site/src/content/blog/free-vs-paid-real-time-intelligence-dashboards.md',
  'blog-site/src/content/blog/worldmonitor-vs-traditional-intelligence-tools.md',
  'blog-site/src/content/guides/vs',
  'blog-site/src/content/guides/alternatives',
  'blog-site/src/content/guides/best',
];

const AMOUNT_RE = /[$£€]\d+(?:,\d{3})*(?:\.\d+)?/g;
const UNSUPPORTED_AMOUNT_RE = /[$£€]\d+(?:,\d{3})*,(?:\d{1,2}|\d{4,})(?!\d)|\b(?:USD|GBP|EUR)\s*\d|\d\s*(?:USD|GBP|EUR)\b|US\$|[$£€]\s+\d|\d\s*(?:dollars|pounds|euros|€)|[$£€]\d[\d,.]*\s*(?:k|m|bn|thousand|million|billion)\b/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function entry(spec) {
  if (!spec.id || !spec.names?.length) throw new Error('pricing entry needs an id and names');
  if (!Array.isArray(spec.priceCells)) throw new Error(`${spec.id} needs priceCells`);
  if (!spec.sourceUrl?.startsWith('https://')) throw new Error(`${spec.id} needs an https sourceUrl`);
  if (!DATE_RE.test(spec.verifiedAt)) throw new Error(`${spec.id} needs verifiedAt as YYYY-MM-DD`);
  return {
    amounts: [],
    fetch: '200',
    ...spec,
  };
}

export const COMPETITOR_PRICING = [
  entry({
    id: 'liveuamap',
    names: ['Liveuamap'],
    priceCells: [
      'Free tier; API Pro $150/mo (200 req/day); Enterprise from $1,000/mo',
      'Free; PRO from $7/mo; API Pro $150/mo (200 req/day); Enterprise from $1,000/mo',
    ],
    amounts: ['$0', '$7', '$9.54', '$150', '$1,000'],
    sourceUrl: 'https://web.archive.org/web/20261129014748/https://liveuamap.com/promo/api',
    verifiedAt: '2026-12-02',
    fetch: 'live-403; archive-200',
  }),
  entry({
    id: 'acled',
    names: ['ACLED', 'ACLED (myACLED)'],
    priceCells: ['Open access available; commercial use requires a license'],
    sourceUrl: 'https://acleddata.com/pricing',
    verifiedAt: '2026-12-02',
    fetch: '404',
  }),
  entry({
    id: 'gdelt',
    names: ['GDELT Project', 'GDELT', 'GDELT Cloud', 'GDELT MCP (community)', 'GDELT (DOC 2.0 REST free and keyless; BigQuery for bulk)'],
    priceCells: [
      'Free keyless DOC 2.0 REST; BigQuery for bulk',
      'Free (keyless REST); BigQuery for bulk',
      'Free upstream; BigQuery for bulk',
      'API key and paid plan',
    ],
    sourceUrl: 'https://www.gdeltproject.org/',
    verifiedAt: '2026-12-02',
  }),
  entry({
    id: 'event-registry',
    names: ['Event Registry', 'Event Registry (NewsAPI.ai)'],
    priceCells: ['Free test tokens; paid plans for ongoing use'],
    sourceUrl: 'https://newsapi.ai/documentation',
    verifiedAt: '2026-11-26',
  }),
  entry({
    id: 'ucdp-api',
    names: ['UCDP', 'UCDP API'],
    priceCells: ['Free (with access token)'],
    sourceUrl: 'https://ucdp.uu.se/apidocs/',
    verifiedAt: '2026-11-26',
  }),
  entry({
    id: 'portwatch',
    names: ['IMF PortWatch', 'IMF PortWatch MCP'],
    priceCells: ['Free'],
    sourceUrl: 'https://portwatch.imf.org/',
    verifiedAt: '2026-12-02',
  }),
  entry({
    id: 'dataminr',
    names: ['Dataminr', 'Dataminr (Pulse)'],
    priceCells: ['Enterprise-negotiated (undisclosed)', 'Undisclosed (enterprise-negotiated)'],
    amounts: ['$65,000', '$22,000', '$15,000', '$62,500'],
    sourceUrl: 'https://aws.amazon.com/marketplace/pp/prodview-3tflfnrcskima',
    verifiedAt: '2026-12-02',
    fetch: 'aws-200; dataminr.com-403',
  }),
  entry({
    id: 'recorded-future',
    names: ['Recorded Future'],
    priceCells: ['Enterprise-negotiated (undisclosed)', 'Undisclosed (enterprise-negotiated)'],
    amounts: ['$72,703', '£135,000', '£21,600'],
    sourceUrl: 'https://www.vendr.com/marketplace/recorded-future',
    verifiedAt: '2026-12-02',
    fetch: 'vendr-200; own-pricing-200-no-list-price; gcloud-pdf-200-text-not-extracted',
  }),
  entry({
    id: 'deep-state-map',
    names: ['Deep State Map', 'Deep State Map (free)'],
    priceCells: ['Free (ad-supported)'],
    sourceUrl: 'https://deepstatemap.live/',
    verifiedAt: '2026-12-02',
    fetch: '200-shell',
  }),
  entry({
    id: 'orreryx',
    names: ['OrreryX'],
    priceCells: ['Free; Analyst $14.99/mo; Command $34.99/mo'],
    amounts: ['$0', '$14.99', '$34.99'],
    sourceUrl: 'https://www.orreryx.io/pricing',
    verifiedAt: '2026-12-02',
  }),
  entry({
    id: 'crisiswatch',
    names: ['ICG CrisisWatch'],
    priceCells: ['Free'],
    sourceUrl: 'https://www.crisisgroup.org/crisiswatch',
    verifiedAt: '2026-12-02',
    fetch: '403',
  }),
  entry({
    id: 'crisis24',
    names: ['Crisis24'],
    priceCells: ['Undisclosed (enterprise-negotiated)', 'Enterprise-negotiated (undisclosed)'],
    sourceUrl: 'https://www.crisis24.com/',
    verifiedAt: '2026-12-02',
  }),
  entry({
    id: 'international-sos',
    names: ['International SOS'],
    priceCells: ['Undisclosed (enterprise-negotiated)'],
    sourceUrl: 'https://www.internationalsos.com/',
    verifiedAt: '2026-12-02',
  }),
  entry({
    id: 'conflictzone',
    names: ['ConflictZone.io'],
    priceCells: ['Free'],
    amounts: ['$0'],
    sourceUrl: 'https://conflictzone.io/',
    verifiedAt: '2026-12-02',
  }),
  entry({
    id: 'isw',
    names: ['ISW'],
    priceCells: ['Free (publications)'],
    sourceUrl: 'https://www.understandingwar.org/',
    verifiedAt: '2026-12-02',
    fetch: '403',
  }),
  entry({
    id: 'unosat',
    names: ['UNOSAT'],
    priceCells: ['Free (UN products)'],
    sourceUrl: 'https://unosat.org/',
    verifiedAt: '2026-12-02',
    fetch: '200-shell',
  }),
  entry({
    id: 'conflictradar',
    names: ['ConflictRadar'],
    priceCells: ['Undisclosed'],
    sourceUrl: 'https://conflictradar.org/',
    verifiedAt: '2026-12-02',
    fetch: 'dns-failure',
  }),
  entry({
    id: 'seerist',
    names: ['Seerist'],
    priceCells: ['$75,000/yr for 5 named users (AWS Marketplace listing)'],
    amounts: ['$75,000'],
    sourceUrl: 'https://aws.amazon.com/marketplace/pp/prodview-rwny7yfqed4ey',
    verifiedAt: '2026-12-02',
  }),
  entry({
    id: 'factal',
    names: ['Factal'],
    priceCells: ['Not published', 'Not published (flat fee per team; 30-day free trial)'],
    sourceUrl: 'https://www.factal.com/',
    verifiedAt: '2026-12-02',
  }),
  entry({
    id: 'off-nadir',
    names: ['Off-Nadir Delta'],
    priceCells: ['Free (200 tokens/mo, non-commercial); Starter $19/mo; Pro $59/mo (commercial); Business $199/mo (3 seats)'],
    amounts: ['$0', '$5', '$15', '$19', '$40', '$49', '$59', '$90', '$190', '$199', '$590', '$1,990'],
    sourceUrl: 'https://offnadir-delta.com/pricing',
    verifiedAt: '2026-12-02',
  }),
  entry({
    id: 'flare',
    names: ['Flare'],
    priceCells: ['Undisclosed (subscription)'],
    sourceUrl: 'https://flare.io/',
    verifiedAt: '2026-12-02',
    fetch: '200-no-product-price; /pricing-404',
  }),
  entry({
    id: 'misp',
    names: ['MISP'],
    priceCells: ['Free (open source, self-hosted)'],
    sourceUrl: 'https://www.misp-project.org/',
    verifiedAt: '2026-12-02',
  }),
  entry({
    id: 'world-intel-mcp',
    names: ['world-intel-mcp'],
    priceCells: ['Free (MIT, self-hosted)'],
    sourceUrl: 'https://github.com/marc-shade/world-intel-mcp',
    verifiedAt: '2026-12-02',
  }),
  entry({
    id: 'satellite-mcp',
    names: ['Satellite MCP'],
    priceCells: ['Free (open source, self-hosted)'],
    sourceUrl: 'https://github.com/badchars/satellite-mcp',
    verifiedAt: '2026-12-02',
  }),
  entry({
    id: 'osint-mcp',
    names: ['OSINT MCP'],
    priceCells: ['Free (open source, self-hosted)'],
    sourceUrl: 'https://github.com/badchars/osint-mcp-server',
    verifiedAt: '2026-12-02',
  }),
  entry({
    id: 'war-dashboard-data',
    names: ['war-dashboard-data'],
    priceCells: ['Free (open source, self-hosted)'],
    sourceUrl: 'https://github.com/cct15/war-dashboard-data',
    verifiedAt: '2026-12-02',
  }),
  entry({
    id: 'marinetraffic',
    names: ['MarineTraffic'],
    priceCells: ['Free tier; enterprise tiers negotiated (Kpler)'],
    sourceUrl: 'https://www.marinetraffic.com/en/online-services',
    verifiedAt: '2026-12-02',
    fetch: '403',
  }),
  entry({
    id: 'kpler',
    names: ['Kpler'],
    priceCells: ['Enterprise-negotiated (undisclosed)'],
    sourceUrl: 'https://www.kpler.com/',
    verifiedAt: '2026-12-02',
    fetch: '200; /pricing-404',
  }),
  entry({
    id: 'lloyds',
    names: ["Lloyd's List Intelligence"],
    priceCells: ['Enterprise-negotiated (undisclosed)'],
    sourceUrl: 'https://www.lloydslistintelligence.com/',
    verifiedAt: '2026-12-02',
  }),
  entry({
    id: 'windward',
    names: ['Windward'],
    priceCells: ['Enterprise-negotiated (undisclosed)'],
    sourceUrl: 'https://windward.ai/',
    verifiedAt: '2026-12-02',
    fetch: '200; /pricing-404',
  }),
  entry({
    id: 'sentinel-gip',
    names: ['SENTINEL GIP'],
    priceCells: ['From $29.99/mo'],
    amounts: ['$29.99'],
    sourceUrl: 'https://sentinelgip.com/',
    verifiedAt: '2026-12-02',
    fetch: 'tls-handshake-failure',
  }),
  entry({
    id: 'straits-live',
    names: ['straits.live'],
    priceCells: ['Free'],
    sourceUrl: 'https://straits.live/',
    verifiedAt: '2026-12-02',
  }),
  entry({
    id: 'the-world-now',
    names: ['the-world-now.com', 'The World Now'],
    priceCells: ['Free account (limited); Pro $1.99/mo ($19.90/yr)'],
    amounts: ['$0', '$1.99', '$9', '$19.90', '$29'],
    sourceUrl: 'https://www.the-world-now.com/pricing',
    verifiedAt: '2026-12-02',
  }),
  entry({
    id: 'sentinel-axonia',
    names: ['Sentinel (Axonia)'],
    priceCells: ['Free (no sign-in); Pro price not published'],
    sourceUrl: 'https://axonia.us/',
    verifiedAt: '2026-12-02',
    fetch: '200-no-dollar-price; /pricing-404',
  }),
  entry({
    id: 'blackrock-grd',
    names: ['BlackRock GRD', 'BlackRock'],
    priceCells: ['Client-only'],
    sourceUrl: 'https://www.blackrock.com/corporate/insights/blackrock-investment-institute/interactive-charts/geopolitical-risk-dashboard',
    verifiedAt: '2026-12-02',
  }),
  entry({
    id: 'riskline',
    names: ['Riskline'],
    priceCells: ['Undisclosed (enterprise-negotiated)'],
    sourceUrl: 'https://riskline.com/',
    verifiedAt: '2026-12-02',
    fetch: '200; /pricing-404',
  }),
  entry({
    id: 'everbridge',
    names: ['Everbridge'],
    priceCells: ['Core from under $9,000; higher tiers contact sales'],
    amounts: ['$9,000'],
    sourceUrl: 'https://www.everbridge.com/pricing',
    verifiedAt: '2026-12-02',
  }),
  entry({
    id: 'samdesk',
    names: ['Samdesk'],
    priceCells: ['Undisclosed (subscription)'],
    sourceUrl: 'https://www.samdesk.io/',
    verifiedAt: '2026-12-02',
    fetch: '200; /pricing-404',
  }),
  entry({
    id: 'bloomberg',
    names: ['Bloomberg Terminal', 'Bloomberg'],
    priceCells: [],
    amounts: ['$24,000'],
    sourceUrl: 'https://qz.com/84961/this-is-how-much-a-bloomberg-terminal-costs',
    verifiedAt: '2026-12-02',
    fetch: 'cited-2022-report',
  }),
  entry({
    id: 'osiris',
    names: ['OSIRIS'],
    priceCells: ['Free (no published paid plan)'],
    sourceUrl: 'https://github.com/simplifaisoul/osiris',
    verifiedAt: '2026-12-02',
  }),
];

const byName = new Map();
for (const item of COMPETITOR_PRICING) {
  for (const name of item.names) {
    if (byName.has(name)) throw new Error(`duplicate pricing name ${name}`);
    byName.set(name, item);
  }
}

export function isWorldMonitorProduct(name) {
  return name === 'World Monitor' || name.startsWith('World Monitor ');
}

export function competitorFor(productName) {
  return byName.get(productName) ?? null;
}

export function isCatalogAmount(amount) {
  return amount.startsWith('$') && CATALOG_PRICES.has(Number(amount.slice(1).replaceAll(',', '')));
}

export function currencyAmounts(value) {
  return [...String(value).matchAll(AMOUNT_RE)].map((match) => match[0]);
}

const WORLD_MONITOR_NAMES = [
  'World Monitor API Starter',
  'World Monitor API Business',
  'World Monitor API',
  'World Monitor Pro',
  'World Monitor MCP',
  'World Monitor Free',
  'World Monitor (hosted)',
  'World Monitor',
];

const PRODUCT_NAMES = [...WORLD_MONITOR_NAMES, ...byName.keys()];

function namesIn(text, names) {
  return names.filter((name) => text.includes(name));
}

function productOccurrences(text) {
  const found = [];
  for (const name of PRODUCT_NAMES) {
    let from = 0;
    while (from < text.length) {
      const at = text.indexOf(name, from);
      if (at < 0) break;
      found.push({ name, at, end: at + name.length });
      from = at + name.length;
    }
  }
  return found.filter((item) => !found.some((other) => other.at === item.at && other.name.length > item.name.length));
}

function closest(products, gapOf) {
  return products
    .map((product) => ({ ...product, gap: gapOf(product) }))
    .sort((left, right) => left.gap - right.gap || right.name.length - left.name.length)[0];
}

function ownerOf(sentence, index, amountLength) {
  const products = productOccurrences(sentence);
  const boundary = /;|\band\b|\bvs\.?\b|\bversus\b/i;
  const beforeSameClause = products.filter((product) => product.end <= index && !boundary.test(sentence.slice(product.end, index)));
  const afterSameClause = products.filter((product) => product.at >= index + amountLength
    && !/;|,|\band\b|\bvs\.?\b|\bversus\b/i.test(sentence.slice(index + amountLength, product.at)));
  const before = closest(beforeSameClause, (product) => index - product.end);
  const after = closest(afterSameClause, (product) => product.at - (index + amountLength));
  if (after && /^[\s,]*(?:for|buys)\s*$/i.test(sentence.slice(index + amountLength, after.at))) return after.name;
  if (after && (!before || after.gap < before.gap)) return after.name;
  if (before) return before.name;
  const earlier = closest(
    products.filter((product) => product.end <= index),
    (product) => index - product.end,
  );
  return earlier?.name;
}

export function prosePricingViolations(label, text) {
  const violations = [];
  const source = String(text);
  const unsupported = source.match(UNSUPPORTED_AMOUNT_RE);
  if (unsupported) violations.push(`${label} has an unreadable price spelling "${unsupported[0]}"`);
  for (const paragraph of source.split(/\n\s*\n/)) {
    for (const sentence of paragraph.split(/(?<=[.!?])\s+/)) {
      for (const match of sentence.matchAll(AMOUNT_RE)) {
        const amount = match[0];
        const owner = ownerOf(sentence, match.index, amount.length);
        if (owner && isWorldMonitorProduct(owner)) {
          if (!isCatalogAmount(amount)) violations.push(`${label} amount ${amount} is not a World Monitor catalog price`);
          continue;
        }
        if (owner && byName.has(owner)) {
          if (byName.get(owner).amounts.includes(amount)) continue;
          violations.push(`${label} amount ${amount} for ${owner} is not in the pricing registry`);
          continue;
        }
        if (isCatalogAmount(amount)) continue;
        const prior = paragraph.slice(0, Math.max(0, paragraph.indexOf(sentence)));
        const inherited = ownerOf(prior, prior.length, 0);
        if (inherited && byName.has(inherited) && byName.get(inherited).amounts.includes(amount)) continue;
        if (inherited && isWorldMonitorProduct(inherited) && isCatalogAmount(amount)) continue;
        violations.push(`${label} amount ${amount} is not a catalog price or a cited competitor price`);
      }
    }
  }
  return violations;
}

export function matrixPricingViolations(rows) {
  const violations = [];
  for (const row of rows) {
    const product = row[0];
    const price = row[1];
    if (UNSUPPORTED_AMOUNT_RE.test(String(price))) {
      violations.push(`${product} matrix price has an unreadable spelling`);
      continue;
    }
    if (isWorldMonitorProduct(product)) {
      for (const amount of currencyAmounts(price)) {
        if (!isCatalogAmount(amount)) violations.push(`${product} matrix price ${amount} is not a catalog price`);
      }
      continue;
    }
    const item = competitorFor(product);
    if (!item) {
      violations.push(`no pricing registry entry for matrix product ${product}`);
      continue;
    }
    if (!item.priceCells.includes(price)) {
      violations.push(`${product} matrix price ${JSON.stringify(price)} is not a registry price cell`);
    }
  }
  return violations;
}

export const STALE_PRICING_PATTERNS = [
  { re: /Sentinel \(Axonia\)[\s\S]{0,220}\$3\.99|\$3\.99[\s\S]{0,120}Sentinel \(Axonia\)/g, label: 'Sentinel (Axonia) has no public $3.99 price' },
  { re: /Team Plus|\$499(?![\d,])/g, label: 'Off-Nadir Team Plus at $499/mo is no longer on the pricing page' },
  { re: /\$899,99\.99/g, label: 'World Monitor API annual price is $899.99, not $899,99.99' },
];
