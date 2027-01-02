#!/usr/bin/env node
/**
 * Source attribution inventory.
 *
 * The runtime source tree is the authority for which source hosts are used.
 * The committed manifest supplies the human-facing provider name,
 * license posture, and required credit for each discovered host.  Keeping the
 * discovery pass deliberately lexical makes this gate runnable in a bare Node
 * checkout (and prevents a credentials-dependent import graph from becoming a
 * documentation check).
 */
import {
  existsSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  buildLogicalProviders,
  catalogProviderIdentities,
  FEED_DECLARATION_FILES,
  isSyndicationTransportEntry,
  loadSourceGeography,
  scanNamedFeedDeclarations,
  validateFeedBurnerPublisherIdentity,
} from './source-catalog-identity.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
// Pin the collation locale. A bare localeCompare() follows the host locale, so
// a cs_CZ machine ("ch" sorts after "h") reordered the provider identity list,
// broke the reviewed sha256 and failed `npm install`. 'en-US' keeps the order
// CI and committed output already use.
export const compareText = (left, right) => left.localeCompare(right, 'en-US');
const MANIFEST_PATH = 'shared/source-attribution-manifest.json';
const DOCS_PATH = 'docs/source-attribution.mdx';
// MDX comments, not HTML ones: Mintlify parses docs/source-attribution.mdx as MDX v3,
// which rejects `<!--` ("Unexpected character `!` before name") and fails the
// whole deployment. The markers are interpolated into RegExp below, and `{`,
// `*`, `}` are metacharacters, so every interpolation must go through
// escapeRegExp — writing them raw silently stops the generator finding its own
// block.
const BEGIN_MARKER = '{/* BEGIN GENERATED SOURCE ATTRIBUTION */}';
const END_MARKER = '{/* END GENERATED SOURCE ATTRIBUTION */}';
const MANIFEST_STATUSES = new Set(['terms-review', 'reviewed', 'excluded']);
const CREDIT_BEARING_STATUSES = new Set(['terms-review', 'reviewed']);
const ERROR_PRINT_LIMIT = 20;
const REGENERATE_HINT = 'run node scripts/source-attribution.mjs --write';
const REFERENCE_DISPLAY_LIMIT = 4;
const MANIFEST_KIND_RE = /^(?:structured|feed|operational-status)(?:\+(?:structured|feed|operational-status))*$/;
const LOGICAL_KIND_RE = /^(?:candidate|structured|feed|operational-status)(?:\+(?:structured|feed|operational-status))*$/;

const SOURCE_ROOTS = ['scripts', 'server', 'api', 'src'];
const STRUCTURED_CATALOG_FILES = new Set(['scripts/shared/regional-energy-feeds.json']);
const SOURCE_EXTENSIONS = new Set(['.cjs', '.js', '.mjs', '.ts', '.tsx']);
const FEED_FILES = new Set([
  ...FEED_DECLARATION_FILES,
  'scripts/shared/eu-public-safety-sources.js',
  'scripts/shared/us-local-feeds.js',
  // The live video catalog lists the broadcaster HLS streams Live News plays.
  // They are observed for completeness, but their playback transport is
  // excluded from the data provider count below.
  'src/config/live-video-sources.ts',
]);
const PRESENTATION_ONLY_FILES = new Set(['src/config/live-video-sources.ts']);
const STATUS_FILE = 'server/worldmonitor/infrastructure/v1/list-service-statuses.ts';

// URL literals are intentionally parsed before classification.  This catches
// both quoted URLs and template literals such as the CFTC dataset endpoint.
const URL_LITERAL_RE = /https?:\/\/[A-Za-z0-9][A-Za-z0-9.-]*(?::\d+)?(?:\/[^\s"'`<>)}\]]*)?/gi;
const SOURCE_HINT_RE = /\b(?:fetch\w*|new\s+URL|axios|rss|feed|statusPage|endpoint|dataUrl|downloadUrl|csvUrl)\b|(?:\b(?:url|base|endpoint)\s*[:=])|(?:\b[A-Z][A-Z0-9_]*(?:URL|BASE|ENDPOINT|FEED|SOURCE|HOST|API)[A-Z0-9_]*\s*=)/i;
// Uppercase URL constants do not always carry a semantic suffix (for example
// BASE_V2), so retain the declaration context separately from the narrower
// source-hint matcher. This keeps the lexical pass fail-closed for fetched
// hosts without treating every ordinary string literal as an upstream source.
const DECLARATION_RE = /\b(?:const|let|var)\s+[A-Z][A-Z0-9_]*\s*=\s*$/;

const licensedPublisherFeed = (provider) => ({
  provider,
  license: 'Licensed publisher content; redistribution governed by the World Monitor agreement',
  attribution: `Credit ${provider} and link to the original item.`,
  status: 'reviewed',
});

const publisherMetadataFeed = (provider) => ({
  provider,
  license: 'Publisher-provided feed or Google News link metadata; ingest is limited to headlines, summaries, timestamps, publisher credit, and link-out',
  attribution: `Credit ${provider} and link to the original publisher item.`,
  status: 'reviewed',
});

/**
 * A provider identity is allowed to span multiple hosts only when the grouping
 * is declared here. The stable key is for review history; the display provider
 * remains the manifest/catalog identity. Host retirement does not delete a
 * member from this declaration, so a source lifecycle change cannot silently
 * become a provider rename or regroup.
 */
export const PROVIDER_IDENTITY_GROUPS = Object.freeze({
  'wto': Object.freeze({
    provider: 'api.wto.org',
    memberHosts: Object.freeze(['api.wto.org', 'stats.wto.org']),
    reason: 'The timeseries API and the bulk download of the same indicators are one World Trade Organization provider.',
    reviewReference: 'Issue #12746',
  }),
  'arxiv-export': Object.freeze({
    provider: 'export.arxiv.org',
    memberHosts: Object.freeze(['export.arxiv.org', 'rss.arxiv.org']),
    reason: 'arXiv serves the same research archive through its export API and dedicated RSS host.',
    reviewReference: 'arXiv cs.AI and cs.LG RSS migration review 2026-12-18',
  }),
  cnn: Object.freeze({
    provider: 'CNN',
    memberHosts: Object.freeze(['cnn.com', 'www.cnn.com']),
    reason: 'The publisher supplies the direct news feed and the articles indexed by its existing Google News search.',
    reviewReference: 'Issue #10937',
  }),
  'sky-news': Object.freeze({
    provider: 'Sky News',
    memberHosts: Object.freeze(['feeds.skynews.com', 'news.sky.com']),
    reason: 'The publisher supplies the direct news feed and the articles indexed by its Google News claim-depth search.',
    reviewReference: 'Issue #10937',
  }),
  'washington-post': Object.freeze({
    provider: 'The Washington Post',
    memberHosts: Object.freeze(['feeds.washingtonpost.com', 'washingtonpost.com']),
    reason: 'The publisher supplies the direct news feed and the articles indexed by its Google News claim-depth search.',
    reviewReference: 'Issue #10937',
  }),
  ukrinform: Object.freeze({
    provider: 'Ukrinform',
    memberHosts: Object.freeze(['ukrinform.net', 'www.ukrinform.net']),
    reason: 'The publisher supplies the direct news feed and the articles indexed by its existing Google News search.',
    reviewReference: 'Issue #10937',
  }),
  'the-daily-star': Object.freeze({
    provider: 'The Daily Star',
    memberHosts: Object.freeze(['thedailystar.net', 'www.thedailystar.net']),
    reason: 'The publisher supplies the direct news sitemap and the articles indexed by its browser fallback Google News search.',
    reviewReference: 'Issue #10937',
  }),
  'arab-news': Object.freeze({
    provider: 'Arab News',
    memberHosts: Object.freeze(['arabnews.com', 'www.arabnews.com']),
    reason: 'The publisher supplies the direct RSS feed and the articles indexed by its GCC Google News query.',
    reviewReference: 'PR #11522',
  }),
  'citi-newsroom': Object.freeze({
    provider: 'Citi Newsroom',
    memberHosts: Object.freeze(['citinewsroom.com', 'www.citinewsroom.com']),
    reason: 'The publisher supplies the direct news sitemap and the articles indexed by its browser fallback Google News search.',
    reviewReference: 'PR #11522',
  }),
  cp24: Object.freeze({
    provider: 'CP24',
    memberHosts: Object.freeze(['cp24.com', 'www.cp24.com']),
    reason: 'The publisher supplies the direct news sitemap and the articles indexed by its browser fallback Google News search.',
    reviewReference: 'PR #11522',
  }),
  'ctv-news': Object.freeze({
    provider: 'CTV News',
    memberHosts: Object.freeze(['ctvnews.ca', 'www.ctvnews.ca']),
    reason: 'The publisher supplies the direct news sitemap and the articles indexed by its browser fallback Google News search.',
    reviewReference: 'PR #11522',
  }),
  haaretz: Object.freeze({
    provider: 'Haaretz',
    memberHosts: Object.freeze(['haaretz.com', 'www.haaretz.com']),
    reason: 'The publisher supplies the direct news sitemap and the articles indexed by its browser fallback Google News search.',
    reviewReference: 'PR #11522',
  }),
  'jakarta-post': Object.freeze({
    provider: 'Jakarta Post',
    memberHosts: Object.freeze(['thejakartapost.com', 'www.thejakartapost.com']),
    reason: 'The publisher supplies the direct news sitemap and the articles indexed by its browser fallback Google News search.',
    reviewReference: 'PR #11522',
  }),
  kathimerini: Object.freeze({
    provider: 'Kathimerini',
    memberHosts: Object.freeze(['kathimerini.gr', 'www.kathimerini.gr']),
    reason: 'The publisher supplies the direct news sitemap and the articles indexed by its browser fallback Google News search.',
    reviewReference: 'PR #11522',
  }),
  'arabian-business': Object.freeze({
    provider: 'Arabian Business',
    memberHosts: Object.freeze(['arabianbusiness.com', 'www.arabianbusiness.com']),
    reason: 'The publisher supplies the direct news sitemap and the articles indexed by its browser fallback Google News search.',
    reviewReference: 'PR #11525',
  }),
  bloomberg: Object.freeze({
    provider: 'Bloomberg',
    memberHosts: Object.freeze(['bloomberg.com', 'www.bloomberg.com']),
    reason: 'The publisher supplies the direct Markets and Crypto RSS feeds and the articles indexed by its remaining Google News topic searches.',
    reviewReference: 'PR #11525',
  }),
  kitco: Object.freeze({
    provider: 'Kitco',
    memberHosts: Object.freeze(['kitco.com', 'www.kitco.com']),
    reason: 'The publisher supplies the direct news sitemap and the articles indexed by its Google News fallback and gold queries.',
    reviewReference: 'PR #11525',
  }),
  'times-of-israel': Object.freeze({
    provider: 'Times of Israel',
    memberHosts: Object.freeze(['timesofisrael.com', 'www.timesofisrael.com']),
    reason: 'The publisher supplies the direct news sitemap and the articles indexed by its browser fallback Google News search.',
    reviewReference: 'Review #20270102 Middle East direct feed migration',
  }),
  'arab-times-kuwait': Object.freeze({
    provider: 'Arab Times Kuwait',
    memberHosts: Object.freeze(['arabtimesonline.com', 'www.arabtimesonline.com']),
    reason: 'The publisher supplies the direct news sitemap and the articles indexed by its browser fallback Google News search.',
    reviewReference: 'Review #20270102 Middle East direct feed migration',
  }),
  'mada-masr': Object.freeze({
    provider: 'Mada Masr',
    memberHosts: Object.freeze(['madamasr.com', 'www.madamasr.com']),
    reason: 'The publisher direct RSS host replaces the retired Google News search host under one Mada Masr identity.',
    reviewReference: 'Review #20270102 Middle East direct feed migration',
  }),
  'world-bank-open-data': Object.freeze({
    provider: 'World Bank Open Data',
    memberHosts: Object.freeze(['api.worldbank.org', 'datacatalogfiles.worldbank.org']),
    reason: 'The indicator API and official WGI bulk download publish World Bank data; Taiwan is available through the bulk release.',
    reviewReference: 'CII structural prior, issue #10577',
  }),
  nsidc: Object.freeze({
    provider: 'NSIDC',
    memberHosts: Object.freeze(['noaadata.apps.nsidc.org', 'nsidc.org']),
    reason: 'nsidc.org is the National Snow and Ice Data Center site that documents ICESat-2 ATL13; noaadata.apps.nsidc.org is its sea-ice data host.',
    reviewReference: 'Strategic Water Levels (ICESat-2 ATL13) provider identity, issue #10490',
  }),
  sliderule: Object.freeze({
    provider: 'SlideRule Earth',
    memberHosts: Object.freeze(['sliderule.slideruleearth.io', 'slideruleearth.io']),
    reason: 'sliderule.slideruleearth.io is the processing API documented by the SlideRule Earth site at slideruleearth.io.',
    reviewReference: 'Strategic Water Levels (ICESat-2 ATL13) provider identity, issue #10490',
  }),
  nvd: Object.freeze({
    provider: 'NVD (NIST)',
    memberHosts: Object.freeze(['nvd.nist.gov', 'services.nvd.nist.gov']),
    reason: 'The NVD API host serves the CVE data documented by the NVD website.',
    reviewReference: 'Issue #6229, PR #9385 provider identity review',
  }),
  uzstat: Object.freeze({
    provider: 'stat.uz',
    memberHosts: Object.freeze(['api.siat.stat.uz', 'stat.uz']),
    reason: 'The stat.uz prices page publishes the SDMX dataset that its SIAT API host serves; both are the Uzbekistan Statistics Agency.',
    reviewReference: 'Issue #9892 food-price batch 2 (PR #9993 review)',
  }),
  'doe-ph': Object.freeze({
    provider: 'doe.gov.ph',
    memberHosts: Object.freeze(['doe.gov.ph', 'd24qbtp4vooyzi.cloudfront.net']),
    reason: 'The Philippine Department of Energy price pages link each weekly monitoring PDF on the site\'s CloudFront media host.',
    reviewReference: 'Issue #10051 fuel-price batch 3',
  }),
  gdelt: Object.freeze({
    provider: 'api.gdeltproject.org',
    memberHosts: Object.freeze(['api.gdeltproject.org', 'storage.googleapis.com']),
    reason: 'GDELT serves its bulk event exports from the data.gdeltproject.org bucket on storage.googleapis.com; every reference to that host reads the GDELT bucket.',
    reviewReference: 'PR #10100, the 2026-11-03 Ember host move that left storage.googleapis.com serving only GDELT bulk files',
  }),
  sonabhy: Object.freeze({
    provider: 'www.sonabhy.bf',
    memberHosts: Object.freeze(['www.sonabhy.bf', 'king-prawn-app-6bsvl.ondigitalocean.app']),
    reason: 'The SONABHY tariff page reads its prices from the Strapi CMS its Nuxt state names; the feed reads the same CMS after confirming the page still points to it.',
    reviewReference: 'Issue #10051 fuel-price batch 3',
  }),
  ibge: Object.freeze({
    provider: 'sidra.ibge.gov.br',
    memberHosts: Object.freeze(['sidra.ibge.gov.br', 'apisidra.ibge.gov.br']),
    reason: 'The IBGE SIDRA table page links the IPCA table whose values the SIDRA API serves.',
    reviewReference: 'Issue #10837 food-price batch 6',
  }),
  jodi: Object.freeze({
    provider: 'www.jodidata.org',
    memberHosts: Object.freeze(['www.jodidata.org', 'api.publisher.jodidata.org']),
    reason: 'The official JODI download page uses the publication catalog to select archives on its data host.',
    reviewReference: 'PR #8394 gas release discovery',
  }),
  bgs: Object.freeze({
    provider: 'British Geological Survey World Mineral Statistics',
    memberHosts: Object.freeze(['ogcapi.bgs.ac.uk', 'www.bgs.ac.uk']),
    reason: 'The BGS OGC API supplies the observations and the BGS statistics page supplies the required public attribution link.',
    reviewReference: 'PR #9385 NVD identity review; Issue #6449 commodity-vulnerability provenance review',
  }),
  'al-jazeera': Object.freeze({
    provider: 'Al Jazeera',
    memberHosts: Object.freeze(['aljazeera.com', 'www.aljazeera.com']),
    reason: 'The Al Jazeera feed host and its Google News site: search name one publisher.',
    reviewReference: 'PR #9237 follow-up: 2026-10-17 /verify audit, Al Jazeera claim-pool depth',
  }),
  bbc: Object.freeze({
    provider: 'BBC',
    memberHosts: Object.freeze(['feeds.bbci.co.uk', 'www.bbc.com']),
    reason: 'The BBC feed host and BBC language-edition host belong to one publisher identity.',
    reviewReference: 'Issue #7000 source-catalog publisher identity review',
  }),
  'bc-evacuation-orders-alerts': Object.freeze({
    provider: 'B.C. Evacuation Orders and Alerts',
    memberHosts: Object.freeze(['catalogue.data.gov.bc.ca', 'services6.arcgis.com']),
    reason: 'The B.C. catalogue record supplies the licence for the ArcGIS evacuation dataset.',
    reviewReference: 'Issue #6659 source-rights probe',
  }),
  faostat: Object.freeze({
    provider: 'FAOSTAT',
    memberHosts: Object.freeze(['api.data.apps.fao.org', 'data.apps.fao.org', 'fenixservices.fao.org']),
    reason: 'The FAO smart CSV API and query catalog replace the retired Fenix API host for one FAOSTAT dataset identity.',
    reviewReference: 'Review #20260901 FAOSTAT Food Balances transport migration',
  }),
  imd: Object.freeze({
    provider: 'India Meteorological Department',
    memberHosts: Object.freeze(['api.imd.gov.in', 'rsmcnewdelhi.imd.gov.in', 'mausam.imd.gov.in', 'tgftp.nws.noaa.gov']),
    reason: 'The API gateway, RSMC New Delhi visualization, and Mausam marine bulletin pages belong to one IMD identity, as does the IMD high-seas bulletin relayed by the US National Weather Service.',
    reviewReference: 'Issue #7005 source-rights probe',
  }),
  interfax: Object.freeze({
    provider: 'Interfax',
    memberHosts: Object.freeze(['interfax.com', 'www.interfax.ru']),
    reason: 'The English publisher host and the direct feed host belong to one Interfax provider identity.',
    reviewReference: 'PR #6840 follow-up',
  }),
  'nasa-firms': Object.freeze({
    provider: 'NASA FIRMS',
    memberHosts: Object.freeze([
      'firms.modaps.eosdis.nasa.gov',
      'firms2.modaps.eosdis.nasa.gov',
    ]),
    reason: 'The primary and official secondary Area API hosts serve one NASA FIRMS dataset identity.',
    reviewReference: 'Review #20260904 FIRMS partial-coverage incident',
  }),
  'opensky-network': Object.freeze({
    provider: 'opensky-network.org',
    memberHosts: Object.freeze(['auth.opensky-network.org', 'opensky-network.org']),
    reason: 'The authentication and product hosts belong to one OpenSky Network provider identity.',
    reviewReference: 'PR #6717',
  }),
  'our-world-in-data': Object.freeze({
    provider: 'Our World in Data',
    memberHosts: Object.freeze(['ourworldindata.org', 'owid-public.owid.io']),
    reason: 'The public data host and dataset landing host belong to one Our World in Data provider identity.',
    reviewReference: 'PR #6250',
  }),
  'tps-open-data': Object.freeze({
    provider: 'Toronto Police Service Open Data',
    memberHosts: Object.freeze(['data.tps.ca', 'www.tps.ca']),
    reason: 'The TPS Open Data landing page and Public Safety Data Portal licence the Major Crime Indicators dataset. They are not the live C4S CAD identity or the current City of Toronto Calls package.',
    reviewReference: 'Issue #7012 and PR #7576 follow-up',
  }),
  'city-of-toronto-open-data': Object.freeze({
    provider: 'City of Toronto Open Data',
    memberHosts: Object.freeze(['ckan0.cf.opendata.inter.prod-toronto.ca', 'open.toronto.ca', 'secure.toronto.ca']),
    reason: 'The public catalog, CKAN API, and CART data host belong to one City of Toronto Open Data identity.',
    reviewReference: 'Issue #7036 and PR #7576 source migration',
  }),
  'uspto-open-data': Object.freeze({
    provider: 'USPTO Open Data Portal',
    memberHosts: Object.freeze(['api.uspto.gov', 'data.uspto.gov']),
    reason: 'The two official USPTO data hosts belong to one Open Data Portal provider identity.',
    reviewReference: 'PR #6250',
  }),
  wingbits: Object.freeze({
    provider: 'wingbits.com',
    memberHosts: Object.freeze(['customer-api.wingbits.com', 'ecs-api.wingbits.com', 'wingbits.com']),
    reason: 'The customer and ECS API hosts and excluded product link belong to one Wingbits provider identity.',
    reviewReference: 'PR #6717',
  }),
});

const PROVIDER_OVERRIDES = {
  'data.fieldmaps.io': {
    attribution: 'Credit "OCHA COD-AB, © OpenStreetMap contributors, U.S. Department of State, FieldMaps" and link to https://fieldmaps.io/.',
  },
  'api.wto.org': { provider: 'api.wto.org', identityGroup: 'wto' },
  'stats.wto.org': { provider: 'api.wto.org', identityGroup: 'wto' },
  'export.arxiv.org': { provider: 'export.arxiv.org', identityGroup: 'arxiv-export' },
  'rss.arxiv.org': { provider: 'export.arxiv.org', identityGroup: 'arxiv-export' },
  'catalogue.data.wa.gov.au': {
    license: "CC-BY-4.0 (FuelWatch Historic Fuel Prices dataset licence on catalogue.data.wa.gov.au, read 2026-11-26; the monthly CSVs are served from warsydprdstafuelwatch.blob.core.windows.net)",
    attribution: "Credit FuelWatch, Government of Western Australia, FuelWatch Historic Fuel Prices, and link to https://catalogue.data.wa.gov.au/dataset/fuelwatch-historic-fuel-prices; medians across stations and USD conversions are derived values.",
    status: 'reviewed',
  },
  'datos.energia.gob.ar': {
    license: "CC-BY-4.0 (dataset licence on datos.gob.ar/dataset/precios-en-surtidor, read 2026-11-26)",
    attribution: "Credit Secretaría de Energía de la Nación (Argentina), Precios en surtidor - Resolución 314/2016, and link to https://datos.energia.gob.ar/dataset/1c181390-5045-475e-94dc-410429be4b17; medians across stations and USD conversions are derived values.",
    status: 'reviewed',
  },
  'www.osinergmin.gob.pe': {
    license: 'Unconfirmed (no licence stated on the SCOP daily price register CSV; checked 2026-11-30)',
    attribution: 'Credit Osinergmin SCOP daily retail-distributor price register (CL-Registro-precios-DMIN.csv); medians across distributors and USD/L conversions are derived values.',
    status: 'reviewed',
  },
  'www.eppo.go.th': {
    license: 'Unconfirmed (no licence stated on the petroleum price statistic page or the daily workbook; checked 2026-12-07)',
    attribution: 'Credit the Energy Policy and Planning Office (EPPO), Thailand, and link to https://www.eppo.go.th/energy-statistics/petroleum-price-statistic/; Bangkok reference retail prices.',
    status: 'reviewed',
  },
  'www.enecho.meti.go.jp': {
    license: 'Public Data License 1.0 (PDL1.0), which the Digital Agency states is compatible with CC BY 4.0; attribution required (ANRE site terms, read 2026-12-15)',
    attribution: 'Credit the Agency for Natural Resources and Energy (ANRE), Ministry of Economy, Trade and Industry, Japan, weekly service-station price survey, and link to https://www.enecho.meti.go.jp/statistics/petroleum_and_lpgas/pl007/results.html; prefecture and national figures are survey averages including consumption tax, and USD conversions are derived values.',
    status: 'reviewed',
  },
  'epoch.ai': {
    license: 'CC-BY-4.0 (Epoch AI GPU Clusters and AI Data Centers downloads, README read 2026-12-11)',
    attribution: 'Credit Epoch AI and link to https://epoch.ai/data/gpu-clusters (dc- rows) or https://epoch.ai/data/ai-data-centers (edc- rows); coordinates are geocoded from Epoch addresses with OpenStreetMap Nominatim.',
    status: 'reviewed',
  },
  'interactives.cnas.org': {
    license: 'All rights reserved (CNAS site footer and Sovereign AI Index methodology memo v2.0, read 2026-12-11; no open data licence); the AI datacenter layer stores only facts (project names, sites, accelerator counts, power, sponsors, budgets), cites the primary source CNAS lists for each row, and copies no CNAS prose',
    attribution: 'Credit the CNAS Sovereign AI Index and link to https://interactives.cnas.org/reports/sovereign-ai-index/; coordinates are geocoded from its location text.',
    status: 'reviewed',
  },
  'transparency.ems.rs': {
    license: "All rights reserved (AD Elektromreža Srbije site footer); reuse cleared by the WorldMonitor owner on 2026-11-26",
    attribution: "Credit Elektromreža Srbije (EMS) transparency platform and link to https://transparency.ems.rs/; hour placement in UTC is derived.",
    status: 'reviewed',
  },
  'www.nosbih.ba': {
    license: "Copyright footer of the Independent System Operator in Bosnia and Herzegovina, no data licence; reuse cleared by the WorldMonitor owner on 2026-11-26",
    attribution: "Credit NOS BiH (Independent System Operator in Bosnia and Herzegovina) and link to https://www.nosbih.ba/en/ees/graf-potrosnje/; hour placement in UTC is derived.",
    status: 'reviewed',
  },
  'www.mepso.com.mk': {
    license: "All rights reserved (MEPSO site footer); reuse cleared by the WorldMonitor owner on 2026-11-26",
    attribution: "Credit MEPSO, the North Macedonia transmission system operator, daily information report, and link to https://www.mepso.com.mk/; net cross-border flow is derived.",
    status: 'reviewed',
  },
  // Retired 2026-12-21; a retired row keeps its credit.
  'release-assets.githubusercontent.com': {
    provider: 'US Restricted Parties feed (Tensorust LLC)',
    license: 'CC BY 4.0 (Creative Commons Attribution 4.0 International)',
    attribution: 'US Restricted Parties feed by Tensorust LLC (https://github.com/Mattbusel/us-restricted-parties), CC BY 4.0.',
    status: 'reviewed',
  },
  'www.federalregister.gov': {
    provider: 'Federal Register (US National Archives)',
    license: 'US government work, public domain',
    attribution: 'Credit the Federal Register and link the notice; used to find Section 1260H and UFLPA Entity List notices.',
    status: 'reviewed',
  },
  'www.govinfo.gov': {
    provider: 'GovInfo (US Government Publishing Office)',
    license: 'US government work, public domain',
    attribution: 'Credit the Federal Register via GovInfo and link the notice; Section 1260H and UFLPA Entity List rows are parsed from the notice text.',
    status: 'reviewed',
  },
  'www.ecfr.gov': {
    provider: 'eCFR (US National Archives)',
    license: 'US government work, public domain',
    attribution: 'Credit the eCFR and link 48 CFR 52.204-25; the page states the date the text is current to.',
    status: 'reviewed',
  },
  'www.fcc.gov': {
    provider: 'US Federal Communications Commission',
    license: 'US government work, public domain',
    attribution: 'Credit the FCC and link the Covered List (https://www.fcc.gov/supplychain/coveredlist); company names are parsed from the list entries.',
    status: 'reviewed',
  },
  'www.dhs.gov': {
    provider: 'US Department of Homeland Security',
    license: 'US government work, public domain',
    attribution: 'Credit DHS and link the UFLPA Entity List (https://www.dhs.gov/uflpa-entity-list).',
    status: 'reviewed',
  },
  'massoutage.com': {
    license: 'MassOutage API and compilations CC BY 4.0. Upstream terms continue to apply.',
    attribution: 'Credit MassOutage (massoutage.com), link to the source and license, and identify the calculated change in state totals.',
    status: 'reviewed',
  },
  'wwwmobile.caiso.com': {
    license: 'California ISO public website terms. Use factual emergency notice types and times.',
    attribution: 'Credit California ISO and link to its emergency notifications.',
    status: 'terms-review',
  },
  'nvd.nist.gov': {
    provider: 'NVD (NIST)', identityGroup: 'nvd',
    license: 'Public domain (US Federal Government work)',
    attribution: 'This product uses the NVD API but is not endorsed or certified by the NVD.',
    status: 'reviewed',
  },
  'services.nvd.nist.gov': {
    provider: 'NVD (NIST)', identityGroup: 'nvd',
    license: 'Public domain (US Federal Government work)',
    attribution: 'This product uses the NVD API but is not endorsed or certified by the NVD.',
    status: 'reviewed',
  },
  // Fuel-price additions (#10147, #10113). Source-level details for Gasvaktin
  // are documented separately: raw.githubusercontent.com also hosts other data.
  'data.ssb.no': {
    provider: 'data.ssb.no',
    license: 'CC BY 4.0 (SSB Public APIs and Licence pages)',
    attribution: 'Credit Statistics Norway (SSB), table 09654, monthly average pump prices in NOK per litre; identify FX conversion as a derived value and link the CC BY 4.0 licence.',
    status: 'reviewed',
  },
  'currency-api.pages.dev': {
    provider: 'fawazahmed0 currency-api',
    license: 'CC0-1.0 per the project repository (github.com/fawazahmed0/exchange-api); aggregated daily exchange rates, upstream sources not itemised by the project',
    attribution: 'Credit the fawazahmed0 currency-api; used for the year-on-year change of every currency, the 31 Dec 2025 and 31 Dec 2026 rates behind the WorldMonitor Recap 2026 page, and as the second source for a currency whose Yahoo quotes are unreliable.',
    status: 'terms-review',
  },
  'www2.moeaea.gov.tw': {
    provider: 'www2.moeaea.gov.tw',
    license: 'Taiwan government website open data declaration (www2.moeaea.gov.tw/oil111/opendataannouncement, read 2026-11-26): free, non-exclusive, irrevocable reuse including adaptation and redistribution, with attribution',
    attribution: 'Credit Taiwan MOEA Energy Administration, oil111 fuel price information system (https://www2.moeaea.gov.tw/oil111/); national and county means are survey averages, and USD conversions are derived values.',
    status: 'reviewed',
  },
  // Food-price publishers (#9892) whose own terms we recorded at onboarding.
  'stat.uz': {
    provider: 'stat.uz',
    identityGroup: 'uzstat',
    license: 'CC BY 4.0 (stat.uz site footer and ODI open-data certificate); a link to www.stat.uz is required',
    attribution: 'Source: National Statistics Committee of the Republic of Uzbekistan, www.stat.uz (CC BY 4.0). Link https://stat.uz.',
    status: 'reviewed',
  },
  'api.siat.stat.uz': {
    provider: 'stat.uz',
    identityGroup: 'uzstat',
    license: 'CC BY 4.0 (stat.uz site footer and ODI open-data certificate); a link to www.stat.uz is required',
    attribution: 'Source: National Statistics Committee of the Republic of Uzbekistan, www.stat.uz (CC BY 4.0). Link https://stat.uz.',
    status: 'reviewed',
  },
  'simaniger.net': {
    provider: 'simaniger.net',
    license: 'SIMA Niger asks for the citation "SIMA Niger" and to be contacted before commercial use or mass extraction; polled one weekly bulletin per run',
    attribution: 'Cite "SIMA Niger" and link the weekly cereal bulletin.',
    status: 'terms-review',
  },
  'ammancity.gov.jo': {
    provider: 'ammancity.gov.jo',
    license: 'Site footer: "All rights reserved © 2001 - 2026 - Greater Amman Municipality"; displayed with attribution under the free-dashboard posture',
    attribution: 'Credit Greater Amman Municipality and link the Central Market price page.',
    status: 'terms-review',
  },
  // Food-price publishers (#10050); neither states a reuse licence.
  'madr.gov.dz': {
    provider: 'madr.gov.dz',
    license: 'Site footer: "حقوق الطبع والنشر, وزارة الفلاحة و التنمية الريفية 2021" (copyright, Ministry of Agriculture and Rural Development); no reuse licence stated; displayed with attribution under the free-dashboard posture',
    attribution: 'Credit the Algerian Ministry of Agriculture, Rural Development and Fisheries (MADR) and link the daily retail price list.',
    status: 'terms-review',
  },
  'data.1212.mn': {
    provider: 'data.1212.mn',
    license: 'Table metadata names the National Statistics Office of Mongolia as source; no reuse licence stated; displayed with attribution under the free-dashboard posture',
    attribution: 'Credit the National Statistics Office of Mongolia (www.1212.mn) and link the weekly price table.',
    status: 'terms-review',
  },
  // Food-price publisher (#11153).
  'datos.odepa.gob.cl': {
    provider: 'datos.odepa.gob.cl',
    license: 'Creative Commons Attribution (CKAN dataset license_id cc-by, read 2026-11-23)',
    attribution: 'Credit the Oficina de Estudios y Políticas Agrarias (ODEPA), Ministry of Agriculture of Chile, and link the consumer prices dataset on datos.odepa.gob.cl.',
    status: 'reviewed',
  },
  'bdm.insee.fr': {
    provider: 'Insee',
    license: 'French Open Licence 2.0 (Insee reuse terms, reviewed 2026-12-11)',
    attribution: 'Credit Insee, link the BDM IPC-PM-2015 data and identify the last publisher update when known.',
    status: 'reviewed',
  },
  // Retail Price Survey workbooks (#12568). Distinct from the CPI API host.
  'www.e-stat.go.jp': {
    provider: 'e-Stat (Statistics Bureau of Japan)',
    license: 'Government of Japan Standard Terms of Use (Version 2.0), commercial reuse with attribution, stated compatible with CC BY 4.0 (e-Stat terms of use, read 2026-12-15)',
    attribution: 'Credit the Ministry of Internal Affairs and Communications (MIC) Retail Price Survey and link the e-Stat table. Tokyo ward area only.',
    status: 'reviewed',
  },
  // Food-price publisher (#11558).
  'www.stats.gov.sa': {
    provider: 'www.stats.gov.sa',
    license: 'GASTAT Use Policy section 1.2.2: open data may be reused with attribution to GASTAT as the official source, and any modification marked (read 2026-11-30)',
    attribution: 'Credit the General Authority for Statistics (GASTAT), Kingdom of Saudi Arabia, as the official source, link stats.gov.sa, and note that item labels and units were tidied.',
    status: 'reviewed',
  },
  // IBGE SIDRA table page and its API host are one publisher (#10837); the licence is unverified, so terms-review stays.
  'sidra.ibge.gov.br': { provider: 'sidra.ibge.gov.br', identityGroup: 'ibge' },
  'apisidra.ibge.gov.br': { provider: 'sidra.ibge.gov.br', identityGroup: 'ibge' },
  'www.jodidata.org': { provider: 'www.jodidata.org', identityGroup: 'jodi' },
  'api.publisher.jodidata.org': { provider: 'www.jodidata.org', identityGroup: 'jodi' },
  'doe.gov.ph': { provider: 'doe.gov.ph', identityGroup: 'doe-ph' },
  'd24qbtp4vooyzi.cloudfront.net': { provider: 'doe.gov.ph', identityGroup: 'doe-ph' },
  'api.gdeltproject.org': { provider: 'api.gdeltproject.org', identityGroup: 'gdelt' },
  'storage.googleapis.com': { provider: 'api.gdeltproject.org', identityGroup: 'gdelt' },
  // Vertical direct publisher feeds (Batch 2): deduplicate direct www. feed/sitemap hosts with surviving apex Google News hosts; terms-review stays.
  'arabianbusiness.com': { provider: 'Arabian Business', identityGroup: 'arabian-business' },
  'www.arabianbusiness.com': { provider: 'Arabian Business', identityGroup: 'arabian-business' },
  'bloomberg.com': { provider: 'Bloomberg', identityGroup: 'bloomberg' },
  'www.bloomberg.com': { provider: 'Bloomberg', identityGroup: 'bloomberg' },
  'kitco.com': { provider: 'Kitco', identityGroup: 'kitco' },
  'www.kitco.com': { provider: 'Kitco', identityGroup: 'kitco' },
  'www.sonabhy.bf': { provider: 'www.sonabhy.bf', identityGroup: 'sonabhy' },
  'king-prawn-app-6bsvl.ondigitalocean.app': { provider: 'www.sonabhy.bf', identityGroup: 'sonabhy' },
  'api.adsb.lol': { provider: 'adsb.lol' },
  'api.airplanes.live': { provider: 'airplanes.live' },
  'firms.modaps.eosdis.nasa.gov': {
    provider: 'NASA FIRMS',
    identityGroup: 'nasa-firms',
    license: 'NASA FIRMS provider terms apply; redistribution terms require review',
    attribution: 'Credit NASA FIRMS and link to the original upstream API or dataset.',
    status: 'terms-review',
  },
  'firms2.modaps.eosdis.nasa.gov': {
    provider: 'NASA FIRMS',
    identityGroup: 'nasa-firms',
    license: 'NASA FIRMS provider terms apply; redistribution terms require review',
    attribution: 'Credit NASA FIRMS and link to the original upstream API or dataset.',
    status: 'terms-review',
  },
  'api.imd.gov.in': {
    provider: 'India Meteorological Department',
    identityGroup: 'imd',
    license: 'IMD public API is account- and key-gated. RTI IMETD/R/E/25/00381 states APIs are without charges for non-commercial use only. World Monitor public-display and redistribution rights are validated.',
    attribution: 'Data source: India Meteorological Department. Link https://api.imd.gov.in/public/api_reference.html and the official product page.',
    status: 'reviewed',
  },
  'mausam.imd.gov.in': {
    provider: 'India Meteorological Department',
    identityGroup: 'imd',
    license: 'Public IMD sea-area and coastal bulletin pages, parsed without an account or key. The RTI IMETD/R/E/25/00381 non-commercial-only terms recorded for the IMD API apply to these pages too. World Monitor public-display and redistribution rights are validated.',
    attribution: 'Data source: India Meteorological Department. Link the official marine/coastal bulletin page.',
    status: 'reviewed',
  },
  'rsmcnewdelhi.imd.gov.in': {
    provider: 'India Meteorological Department',
    identityGroup: 'imd',
    license: 'Official coastal weather bulletin PDFs from IMD\'s regional offices, read when the same bulletin page on mausam.imd.gov.in fails. The RTI IMETD/R/E/25/00381 non-commercial-only terms recorded for the IMD API apply to these bulletins too. World Monitor public-display and redistribution rights are validated.',
    attribution: 'Data source: India Meteorological Department / RSMC New Delhi. Link https://rsmcnewdelhi.imd.gov.in/.',
    status: 'reviewed',
  },
  'tgftp.nws.noaa.gov': {
    provider: 'India Meteorological Department',
    identityGroup: 'imd',
    license: 'The IMD GMDSS high-seas bulletin (FQIN01 DEMS), relayed as plain text by the US National Weather Service Telecommunications Gateway. The RTI IMETD/R/E/25/00381 non-commercial-only terms recorded for the IMD API apply to the bulletin. The relay host has no separate terms review.',
    attribution: 'Data source: India Meteorological Department, relayed by the US National Weather Service. Link the bulletin file.',
    status: 'terms-review',
  },
  'api.worldbank.org': {
    provider: 'World Bank Open Data',
    identityGroup: 'world-bank-open-data',
    license: 'World Development Indicators are licensed under CC BY 4.0. UNESCO UIS indicators mirrored through WDI also require the UIS attribution stated in the public source documentation.',
    attribution: 'World Bank Open Data. For education indicators: UNESCO Institute for Statistics via World Bank WDI; include the UIS source URL and extraction date.',
    status: 'reviewed',
  },
  'datacatalogfiles.worldbank.org': {
    provider: 'World Bank Open Data',
    identityGroup: 'world-bank-open-data',
    license: 'Worldwide Governance Indicators: Creative Commons Attribution 4.0 (CC BY 4.0).',
    attribution: 'World Bank Worldwide Governance Indicators, 2026 release, data year 2025. Link the original bulk release recorded in each prior payload.',
    status: 'reviewed',
  },
  'api.x.com': { provider: 'X API' },
  'atbackend.sipri.org': { provider: 'SIPRI Arms Transfers Database' },
  'opendata.adsb.fi': { provider: 'adsb.fi Open Data' },
  'query.wikidata.org': {
    provider: 'Wikidata',
    license: 'Creative Commons CC0 1.0 Universal',
    attribution: 'Wikidata structured data is CC0. Credit Wikidata and link each reused entity identifier as a best practice.',
    status: 'reviewed',
  },
  'population.un.org': {
    provider: 'United Nations Population Division',
    license: 'UN World Population Prospects 2024 is licensed under CC BY 3.0 IGO.',
    attribution: 'United Nations, Department of Economic and Social Affairs, Population Division (2024). World Population Prospects 2024.',
    status: 'reviewed',
  },
  'sdmx.ilo.org': {
    provider: 'ILOSTAT',
    license: 'ILOSTAT datasets and metadata published from 3 May 2023 are licensed under CC BY 4.0.',
    attribution: 'International Labour Organization, ILOSTAT database; include the dataset and extraction date.',
    status: 'reviewed',
  },
  'auth.opensky-network.org': { provider: 'opensky-network.org', identityGroup: 'opensky-network' },
  'feeds.bbci.co.uk': { provider: 'BBC', identityGroup: 'bbc' },
  'opensky-network.org': { provider: 'opensky-network.org', identityGroup: 'opensky-network' },
  'customer-api.wingbits.com': { provider: 'wingbits.com', identityGroup: 'wingbits' },
  'ecs-api.wingbits.com': { provider: 'wingbits.com', identityGroup: 'wingbits' },
  'wingbits.com': {
    provider: 'wingbits.com',
    identityGroup: 'wingbits',
    license: 'Excluded: first-party, control-plane, UI, or rendering transport',
    attribution: 'Excluded from the external-provider count: not an ingested upstream dataset.',
    status: 'excluded',
  },
  'moxie.foxbusiness.com': licensedPublisherFeed('Fox Business'),
  'www.wired.com': licensedPublisherFeed('Wired'),
  'www.businessinsider.com': licensedPublisherFeed('Business Insider'),
  'www.handelsblatt.com': licensedPublisherFeed('Handelsblatt'),
  'www.welt.de': licensedPublisherFeed('Welt'),
  'www.telegraph.co.uk': licensedPublisherFeed('The Telegraph'),
  'www.globenewswire.com': licensedPublisherFeed('GlobeNewswire'),
  'feed.businesswire.com': licensedPublisherFeed('Business Wire'),
  'chainwire.org': licensedPublisherFeed('Chainwire'),
  'www.interfax.ru': { ...licensedPublisherFeed('Interfax'), identityGroup: 'interfax' },
  'www.bbc.com': { provider: 'BBC', identityGroup: 'bbc' },
  'interfax.com': { ...licensedPublisherFeed('Interfax'), identityGroup: 'interfax' },
  'www.prnewswire.com': licensedPublisherFeed('PR Newswire'),
  'coinbase.com': licensedPublisherFeed('Coinbase'),
  'binance.com': licensedPublisherFeed('Binance'),
  'jin10.com': licensedPublisherFeed('Jin10'),
  'timesofindia.indiatimes.com': licensedPublisherFeed('Times of India'),
  'yemenonline.info': publisherMetadataFeed('Yemen Online'),
  'sanaacenter.org': publisherMetadataFeed("Sana'a Center"),
  'syriadirect.org': publisherMetadataFeed('Syria Direct'),
  'english.enabbaladi.net': publisherMetadataFeed('Enab Baladi English'),
  'www.972mag.com': publisherMetadataFeed('+972 Magazine'),
  'english.wafa.ps': publisherMetadataFeed('WAFA English'),
  'www.haitilibre.com': publisherMetadataFeed('HaitiLibre English'),
  'ayibopost.com': publisherMetadataFeed('AyiboPost'),
  'amu.tv': publisherMetadataFeed('Amu TV'),
  'pajhwok.com': publisherMetadataFeed('Pajhwok Afghan News'),
  'www.naharnet.com': publisherMetadataFeed('Naharnet Lebanon'),
  'lorientlejour.com': publisherMetadataFeed("L'Orient Today"),
  'annahar.com': publisherMetadataFeed('Annahar'),
  'pap.pl': publisherMetadataFeed('PAP'),
  'wyborcza.pl': publisherMetadataFeed('Gazeta Wyborcza'),
  'www.polityka.pl': publisherMetadataFeed('Polityka'),
  'wiadomosci.onet.pl': publisherMetadataFeed('Onet'),
  'oko.press': publisherMetadataFeed('OKO.press'),
  'tvp.info': publisherMetadataFeed('TVP Info'),
  'www.studiotamani.org': publisherMetadataFeed('Studio Tamani'),
  'lefaso.net': publisherMetadataFeed('leFaso.net'),
  'actuniger.com': publisherMetadataFeed('ActuNiger'),
  'airinfoagadez.com': publisherMetadataFeed('Aïr Info'),
  'www.caracaschronicles.com': publisherMetadataFeed('Caracas Chronicles'),
  'efectococuyo.com': publisherMetadataFeed('Efecto Cocuyo'),
  'havanatimes.org': publisherMetadataFeed('Havana Times'),
  'www.14ymedio.com': publisherMetadataFeed('14ymedio'),
  'libyaherald.com': publisherMetadataFeed('Libya Herald'),
  'www.egyptindependent.com': publisherMetadataFeed('Egypt Independent'),
  'madamasr.com': { ...publisherMetadataFeed('Mada Masr'), identityGroup: 'mada-masr' },
  'www.madamasr.com': { ...publisherMetadataFeed('Mada Masr'), identityGroup: 'mada-masr' },
  'thedailystar.net': { ...publisherMetadataFeed('The Daily Star'), identityGroup: 'the-daily-star' },
  'www.thedailystar.net': { ...publisherMetadataFeed('The Daily Star'), identityGroup: 'the-daily-star' },
  // PR #11522: deduplicate direct www. feed/sitemap hosts with surviving apex Google News fallback/query hosts; terms-review stays.
  'arabnews.com': { provider: 'Arab News', identityGroup: 'arab-news' },
  'www.arabnews.com': { provider: 'Arab News', identityGroup: 'arab-news' },
  'citinewsroom.com': { provider: 'Citi Newsroom', identityGroup: 'citi-newsroom' },
  'www.citinewsroom.com': { provider: 'Citi Newsroom', identityGroup: 'citi-newsroom' },
  'cp24.com': { provider: 'CP24', identityGroup: 'cp24' },
  'www.cp24.com': { provider: 'CP24', identityGroup: 'cp24' },
  'ctvnews.ca': { provider: 'CTV News', identityGroup: 'ctv-news' },
  'www.ctvnews.ca': { provider: 'CTV News', identityGroup: 'ctv-news' },
  'haaretz.com': { provider: 'Haaretz', identityGroup: 'haaretz' },
  'www.haaretz.com': { provider: 'Haaretz', identityGroup: 'haaretz' },
  'thejakartapost.com': { provider: 'Jakarta Post', identityGroup: 'jakarta-post' },
  'www.thejakartapost.com': { provider: 'Jakarta Post', identityGroup: 'jakarta-post' },
  'kathimerini.gr': { provider: 'Kathimerini', identityGroup: 'kathimerini' },
  'www.kathimerini.gr': { provider: 'Kathimerini', identityGroup: 'kathimerini' },
  'www.dhakatribune.com': publisherMetadataFeed('Dhaka Tribune'),
  // Major publishers after the 2026-10-16 Google News World audit; Google News site: feeds.
  'cnn.com': { ...publisherMetadataFeed('CNN'), identityGroup: 'cnn' },
  'www.cnn.com': { ...publisherMetadataFeed('CNN'), identityGroup: 'cnn' },
  'ukrinform.net': { ...publisherMetadataFeed('Ukrinform'), identityGroup: 'ukrinform' },
  'www.ukrinform.net': { ...publisherMetadataFeed('Ukrinform'), identityGroup: 'ukrinform' },
  'rss.nytimes.com': publisherMetadataFeed('The New York Times'),
  // Al Jazeera's claim-pool depth search (2026-10-17 /verify audit).
  'aljazeera.com': { ...publisherMetadataFeed('Al Jazeera'), identityGroup: 'al-jazeera' },
  'www.aljazeera.com': { provider: 'Al Jazeera', identityGroup: 'al-jazeera' },
  'washingtonpost.com': { ...publisherMetadataFeed('The Washington Post'), identityGroup: 'washington-post' },
  'feeds.washingtonpost.com': { ...publisherMetadataFeed('The Washington Post'), identityGroup: 'washington-post' },
  'economist.com': publisherMetadataFeed('The Economist'),
  'www.independent.co.uk': publisherMetadataFeed('The Independent'),
  'news.sky.com': { ...publisherMetadataFeed('Sky News'), identityGroup: 'sky-news' },
  'feeds.skynews.com': { ...publisherMetadataFeed('Sky News'), identityGroup: 'sky-news' },
  'kyivindependent.com': publisherMetadataFeed('The Kyiv Independent'),
  'english.nv.ua': publisherMetadataFeed('The New Voice of Ukraine'),
  'timesofisrael.com': { ...publisherMetadataFeed('Times of Israel'), identityGroup: 'times-of-israel' },
  'www.timesofisrael.com': { ...publisherMetadataFeed('Times of Israel'), identityGroup: 'times-of-israel' },
  'arabtimesonline.com': { provider: 'Arab Times Kuwait', identityGroup: 'arab-times-kuwait' },
  'www.arabtimesonline.com': { provider: 'Arab Times Kuwait', identityGroup: 'arab-times-kuwait' },
  'middleeasteye.net': publisherMetadataFeed('Middle East Eye'),
  'www.japantimes.co.jp': publisherMetadataFeed('Japan Times'),
  'nation.africa': publisherMetadataFeed('Daily Nation'),
  'theguardianpostcameroon.com': publisherMetadataFeed('The Guardian Post'),
  'tchadinfos.com': publisherMetadataFeed('Tchadinfos'),
  'www.alwihdainfo.com': publisherMetadataFeed('Alwihda Info'),
  'www.radiondekeluka.org': publisherMetadataFeed('Radio Ndeke Luka'),
  'ustr.gov': {
    provider: 'Office of the U.S. Trade Representative',
    license: 'U.S. government public information; site and document-specific notices apply',
    attribution: 'Office of the U.S. Trade Representative; link to the original release.',
    status: 'reviewed',
  },
  'jrj.sh.gov.cn': {
    provider: 'Shanghai Financial Portal',
    license: 'Shanghai Financial Portal copyright statement section 2 (https://jrj.sh.gov.cn/BQSM/index.html), reviewed 2026-10-24. Numeric facts and publication metadata only; retain the credited underlying source. No article prose or third-party media redistribution.',
    attribution: 'People’s Bank of China, republished by Shanghai Financial Portal. Link to the dated https://jrj.sh.gov.cn/SCGK194/ report.',
    status: 'reviewed',
  },
  '511on.ca': {
    provider: 'Ontario 511',
    license: 'Ontario 511 API terms; Government of Ontario data; attribution required',
    attribution: 'Ontario 511 (Ministry of Transportation). https://511on.ca/',
    status: 'terms-review',
  },
  'api.ioda.inetintel.cc.gatech.edu': {
    provider: 'IODA (Georgia Tech)',
    license: 'Commercial display and API/MCP redistribution permitted in writing by Georgia Tech Research Corporation, 2026-12-12 (#12367).',
    attribution: 'IODA, Internet Intelligence Lab, Georgia Tech. https://ioda.inetintel.cc.gatech.edu/',
    status: 'reviewed',
  },
  '511.alberta.ca': {
    provider: 'Alberta 511',
    license: 'Alberta 511 terms (https://511.alberta.ca/about/about): non-commercial/educational reproduction allowed; commercial reproduction needs written permission from Alberta Transportation and Economic Corridors. https://511.alberta.ca/help/terms returned 404.',
    attribution: 'Alberta 511 (Alberta Transportation and Economic Corridors). https://511.alberta.ca/',
    status: 'terms-review',
  },
  'www.manitoba511.ca': {
    provider: 'Manitoba 511',
    license: 'Contains information from the Government of Manitoba, licensed under the OpenMB Information and Data Use License (Manitoba.ca/OpenMB). Manitoba 511 developer copy permits creating traffic apps; no separate developer access agreement is published.',
    attribution: 'Manitoba 511 (Government of Manitoba). Contains information from the Government of Manitoba, licensed under the OpenMB Information and Data Use License. https://www.manitoba511.ca/',
    status: 'terms-review',
  },
  'secure.toronto.ca': {
    provider: 'City of Toronto Open Data',
    identityGroup: 'city-of-toronto-open-data',
    license: 'CKAN package_show for road-restrictions: license_id=notspecified, license_title="License not specified" (https://ckan0.cf.opendata.inter.prod-toronto.ca/api/3/action/package_show?id=road-restrictions). Portal dataset page chrome links OGL-Toronto but is not data-bound to this dataset.',
    attribution: 'City of Toronto, Road Restrictions. https://open.toronto.ca/dataset/road-restrictions/',
    status: 'terms-review',
  },
  'ckan0.cf.opendata.inter.prod-toronto.ca': {
    provider: 'City of Toronto Open Data',
    identityGroup: 'city-of-toronto-open-data',
    license: 'CKAN package_show for police-annual-statistical-report-calls-for-service-attended (package id bfffadee-e6e5-4404-8455-e67e9ea11ba7) returned license_id=notspecified, license_title="License not specified", and isopen=false on 2026-09-03. The portal dataset page displays Open Government Licence - Toronto, but that claim is not data-bound to the CKAN package metadata.',
    attribution: 'Toronto Police Service, Calls for Service Attended, via City of Toronto Open Data. https://open.toronto.ca/dataset/police-annual-statistical-report-calls-for-service-attended/',
    status: 'terms-review',
  },
  'open.toronto.ca': {
    provider: 'City of Toronto Open Data',
    identityGroup: 'city-of-toronto-open-data',
    license: 'CKAN package_show for police-annual-statistical-report-calls-for-service-attended (package id bfffadee-e6e5-4404-8455-e67e9ea11ba7) returned license_id=notspecified, license_title="License not specified", and isopen=false on 2026-09-03. The portal dataset page displays Open Government Licence - Toronto, but that claim is not data-bound to the CKAN package metadata.',
    attribution: 'Toronto Police Service, Calls for Service Attended, via City of Toronto Open Data. https://open.toronto.ca/dataset/police-annual-statistical-report-calls-for-service-attended/',
    status: 'terms-review',
  },
  'www.toronto.ca': {
    provider: 'Toronto Fire Services',
    license: 'Direct permission: World Monitor\'s owner confirmed on 2026-08-21 that World Monitor holds redistribution and public-display rights for the Toronto Fire Services live CAD XML. This does not claim that the feed is licensed under the City of Toronto Open Government Licence: no data-bound CKAN package was found for toronto-fire-active-incidents or livecad.xml. City of Toronto copyright and the source-specific permission still apply. Not the historical fire-incidents CKAN datasets.',
    attribution: 'Toronto Fire Services, Active Incidents (CAD). https://www.toronto.ca/community-people/public-safety-alerts/alerts-notifications/toronto-fire-active-incidents/',
    status: 'reviewed',
  },
  'api.open511.gov.bc.ca': {
    provider: 'BC Open511',
    license: 'Open Government Licence - British Columbia (OGL-BC). Confirmed on https://api.open511.gov.bc.ca/help. API Terms of Use for OGL-BC information also apply.',
    attribution: 'DriveBC Open511 (Province of British Columbia). Licensed under OGL-BC. https://api.open511.gov.bc.ca/help',
    status: 'reviewed',
  },
  'catalogue.data.gov.bc.ca': {
    provider: 'B.C. Evacuation Orders and Alerts',
    identityGroup: 'bc-evacuation-orders-alerts',
    license: 'Open Government Licence - British Columbia (OGL-BC). The B.C. Data Catalogue record 7efd46d0-b5d3-4dff-af80-d376c42aec33 explicitly assigns OGL-BC to this ArcGIS layer.',
    attribution: 'Contains information licensed under the Open Government Licence - British Columbia. https://catalogue.data.gov.bc.ca/dataset/7efd46d0-b5d3-4dff-af80-d376c42aec33',
    status: 'reviewed',
  },
  'services6.arcgis.com': {
    provider: 'B.C. Evacuation Orders and Alerts',
    identityGroup: 'bc-evacuation-orders-alerts',
    license: 'Open Government Licence - British Columbia (OGL-BC). The B.C. Data Catalogue record 7efd46d0-b5d3-4dff-af80-d376c42aec33 explicitly assigns OGL-BC to this ArcGIS layer.',
    attribution: 'Contains information licensed under the Open Government Licence - British Columbia. https://catalogue.data.gov.bc.ca/dataset/7efd46d0-b5d3-4dff-af80-d376c42aec33',
    status: 'reviewed',
  },
  'www.alberta.ca': {
    provider: 'Alberta Emergency Alert',
    license: 'Alberta.ca terms of use. Open Government Licence - Alberta exists on the open.alberta.ca licence page but is not bound to the AEA Atom feed on a live dataset page (the alberta-emergency-alert.aspx page has no OGL statement).',
    attribution: 'Alberta Emergency Alert, Government of Alberta. https://www.alberta.ca/alberta-emergency-alert.aspx',
    status: 'terms-review',
  },
  'emergencyalert.saskatchewan.ca': {
    provider: 'SaskAlert',
    license: 'Public SaskAlert mobile JSON at /sapublic/feed.json plus same-host CAP 1.2 JSON details. Government of Saskatchewan website terms exclude some connected subsites; this host is the official public alert feed authorized for canadaAlerts ingest under #6659. Not Pelmorex LMD.',
    attribution: 'SaskAlert, Government of Saskatchewan. https://emergencyalert.saskatchewan.ca/',
    status: 'terms-review',
  },
  'api.elections.kalshi.com': {
    provider: 'Kalshi',
    license: 'Kalshi API terms; commercial-use and redistribution terms require review',
    attribution: 'Kalshi prediction markets; link to the relevant market/API response.',
    status: 'terms-review',
  },
  'api.hyperliquid.xyz': {
    provider: 'Hyperliquid',
    license: 'Hyperliquid API terms',
    attribution: 'Hyperliquid; link to the relevant market/API response.',
    status: 'terms-review',
  },
  'apps.bea.gov': {
    provider: 'U.S. Bureau of Economic Analysis (BEA)',
    license: 'U.S. government public-domain data',
    attribution: 'U.S. Bureau of Economic Analysis news release schedule and GDP vintage history.',
    status: 'reviewed',
  },
  'apps.fas.usda.gov': {
    provider: 'USDA FAS PSD',
    license: 'U.S. government public-domain PSD Open Data',
    attribution: 'USDA Foreign Agricultural Service, Production, Supply and Distribution (PSD).',
    status: 'reviewed',
  },
  'api.fas.usda.gov': {
    provider: 'USDA FAS PSD',
    license: 'U.S. government public-domain PSD Open Data',
    attribution: 'USDA Foreign Agricultural Service, Production, Supply and Distribution (PSD).',
    status: 'reviewed',
  },
  'api.data.apps.fao.org': {
    provider: 'FAOSTAT',
    identityGroup: 'faostat',
    license: 'FAOSTAT CC-BY; attribution to FAO required',
    attribution: 'FAO. FAOSTAT. https://www.fao.org/faostat/',
    status: 'reviewed',
  },
  'data.apps.fao.org': {
    provider: 'FAOSTAT',
    identityGroup: 'faostat',
    license: 'FAOSTAT CC-BY; attribution to FAO required',
    attribution: 'FAO. FAOSTAT. https://www.fao.org/faostat/',
    status: 'reviewed',
  },
  'fenixservices.fao.org': {
    provider: 'FAOSTAT',
    identityGroup: 'faostat',
    license: 'FAOSTAT CC-BY; attribution to FAO required',
    attribution: 'FAO. FAOSTAT. https://www.fao.org/faostat/',
    status: 'reviewed',
  },
  'publicreporting.cftc.gov': {
    provider: 'CFTC Commitments of Traders',
    license: 'U.S. government public data; endpoint terms apply',
    attribution: 'U.S. Commodity Futures Trading Commission (CFTC), Commitments of Traders.',
    status: 'reviewed',
  },
  'qlever.dev': {
    provider: 'OpenStreetMap (via QLever)',
    license: 'ODbL 1.0; credit "© OpenStreetMap contributors" and link https://www.openstreetmap.org/copyright',
    attribution: '© OpenStreetMap contributors, ODbL 1.0 (https://www.openstreetmap.org/copyright). Data centre extract queried through the QLever OpenStreetMap planet endpoint.',
    status: 'reviewed',
  },
  'zenodo.org': {
    provider: 'PNNL Global Data Center Environmental Footprint and Heat Island Dataset (451 Research by S&P Global)',
    license: 'CC BY 4.0 (https://doi.org/10.5281/zenodo.23955405). Locations and IT power reprinted with permission of S&P Global on condition that they stay on the free tier',
    attribution: 'Locations and IT power: 451 Research by S&P Global. Copyright © 2026 S&P Global and/or its Affiliates. All Rights Reserved. Reprinted with permission of S&P Global. Dataset: Chakraborty, PNNL, 2026.',
    status: 'reviewed',
  },
  'www.sciencebase.gov': {
    provider: 'USGS ScienceBase (Mineral Commodity Summaries)',
    license: 'U.S. government public-domain mineral statistics (USGS MCS data release)',
    attribution: 'U.S. Geological Survey Mineral Commodity Summaries; link to the ScienceBase data release (https://doi.org/10.5066/P1WKQ63T).',
    status: 'reviewed',
  },
  'geoserver.cwfif.nrcan.gc.ca': {
    provider: 'CWFIS / CWFIF (NRCan)',
    license: 'Open Government Licence - Canada; redistribution granted (copy, modify, publish, distribute, including commercial use) with attribution',
    attribution: 'Canadian Forest Service. Canadian Wildland Fire Information System (CWFIS), Natural Resources Canada, Canadian Forest Service, Northern Forestry Centre, Edmonton, Alberta. https://cwfis.cfs.nrcan.gc.ca. Contains information licensed under the Open Government Licence – Canada (https://open.canada.ca/en/open-government-licence-canada). Evidence: https://cwfis.cfs.nrcan.gc.ca/downloads/licence.txt',
    status: 'reviewed',
  },
  'openmaps.gov.bc.ca': {
    provider: 'BC Wildfire Service (OpenMaps)',
    license: 'Open Government Licence - British Columbia; redistribution granted (copy, modify, publish, distribute, including commercial use) with attribution',
    attribution: 'Contains information licensed under the Open Government Licence – British Columbia. BC Wildfire Service, Current Fire Locations (PROT_CURRENT_FIRE_PNTS_SP), Government of British Columbia. https://catalogue.data.gov.bc.ca/dataset/bc-wildfire-fire-locations-current. Evidence: https://www2.gov.bc.ca/gov/content/data/policy-standards/data-policies/open-data/open-government-licence-bc and https://open.canada.ca/data/en/dataset/2790e3f7-6395-4230-8545-04efb5a18800',
    status: 'reviewed',
  },
  'www.seismicportal.eu': {
    provider: 'EMSC-CSEM SeismicPortal',
    license: 'Creative Commons Attribution 4.0 International (CC BY 4.0), including commercial use',
    attribution: 'Credit: EMSC-CSEM SeismicPortal, https://www.seismicportal.eu. Terms: https://www.seismicportal.eu/terms.html',
    status: 'reviewed',
  },
  'www.earthquakescanada.nrcan.gc.ca': {
    provider: 'Earthquakes Canada (NRCan)',
    license: 'Earthquakes Canada citation terms; live Atom redistribution not explicitly granted (historical catalogues on the Open Government Portal are OGL-Canada)',
    attribution: 'Natural Resources Canada, Earthquakes Canada; link to https://www.earthquakescanada.nrcan.gc.ca/index-en.php?tpl_region=canada. Event-metadata citation: https://www.earthquakescanada.nrcan.gc.ca/cite-en.php',
    status: 'terms-review',
  },
  'ogcapi.bgs.ac.uk': {
    provider: 'British Geological Survey World Mineral Statistics',
    identityGroup: 'bgs',
    license: 'BGS mineral statistics terms; attribution required; redistribution restricted',
    attribution: 'British Geological Survey (BGS) World Mineral Production; credit BGS and link to https://www.bgs.ac.uk/mineralsuk/statistics/world-mineral-statistics/.',
    status: 'reviewed',
  },
  'www.bgs.ac.uk': {
    provider: 'British Geological Survey World Mineral Statistics',
    identityGroup: 'bgs',
    license: 'BGS mineral statistics terms; attribution required; redistribution restricted',
    attribution: 'British Geological Survey (BGS) World Mineral Production; credit BGS and link to https://www.bgs.ac.uk/mineralsuk/statistics/world-mineral-statistics/.',
    status: 'reviewed',
  },
  'feeds.finra.org': {
    provider: 'FINRA',
    license: 'FINRA feed terms',
    attribution: 'Financial Industry Regulatory Authority (FINRA); link to the original notice.',
    status: 'terms-review',
  },
  'data.sec.gov': {
    provider: 'SEC EDGAR',
    license: 'U.S. government public data; SEC terms apply',
    attribution: 'U.S. Securities and Exchange Commission (SEC) EDGAR.',
    status: 'reviewed',
  },
  'efts.sec.gov': {
    provider: 'SEC EDGAR Full-Text Search',
    license: 'U.S. government public data; SEC terms apply',
    attribution: 'U.S. Securities and Exchange Commission (SEC) EDGAR full-text search.',
    status: 'reviewed',
  },
  'www.sec.gov': {
    provider: 'SEC',
    license: 'U.S. government public data; SEC terms apply',
    attribution: 'U.S. Securities and Exchange Commission (SEC).',
    status: 'reviewed',
  },
  'api.uspto.gov': {
    provider: 'USPTO Open Data Portal',
    identityGroup: 'uspto-open-data',
    license: 'U.S. government public data; USPTO terms apply',
    attribution: 'U.S. Patent and Trademark Office (USPTO) Open Data Portal.',
    status: 'reviewed',
  },
  'data.uspto.gov': {
    provider: 'USPTO Open Data Portal',
    identityGroup: 'uspto-open-data',
    license: 'U.S. government public data; USPTO terms apply',
    attribution: 'U.S. Patent and Trademark Office (USPTO) Open Data.',
    status: 'reviewed',
  },
  'api.openaq.org': {
    provider: 'OpenAQ',
    license: 'CC BY 4.0 (dataset/API terms may vary by measurement source)',
    attribution: 'OpenAQ, https://openaq.org/.',
    status: 'reviewed',
  },
  'api.waqi.info': {
    provider: 'World Air Quality Index (WAQI)',
    license: 'WAQI API terms; attribution required',
    attribution: 'World Air Quality Index (WAQI); link to the station/API response.',
    status: 'terms-review',
  },
  'api.safecast.org': {
    provider: 'Safecast',
    license: 'Safecast data/API terms; verify dataset license by endpoint',
    attribution: 'Safecast; link to the measurement/API response.',
    status: 'terms-review',
  },
  'radnet.epa.gov': {
    provider: 'EPA RadNet',
    license: 'U.S. government public data; EPA terms apply',
    attribution: 'U.S. Environmental Protection Agency (EPA) RadNet.',
    status: 'reviewed',
  },
  'web-api.tp.entsoe.eu': {
    provider: 'ENTSO-E Transparency Platform',
    license: 'ENTSO-E Transparency Platform terms',
    attribution: 'ENTSO-E Transparency Platform; link to the returned dataset.',
    status: 'terms-review',
  },
  'files.ember-energy.org': {
    provider: 'Ember electricity data',
    license: 'CC BY 4.0 (Ember dataset)',
    attribution: 'Ember; link to the Ember dataset and preserve its license notice.',
    status: 'reviewed',
  },
  'ourworldindata.org': {
    provider: 'Our World in Data',
    identityGroup: 'our-world-in-data',
    license: 'CC BY 4.0 for the dataset unless the dataset page states otherwise',
    attribution: 'Our World in Data; link to the dataset page.',
    status: 'reviewed',
  },
  'owid-public.owid.io': {
    provider: 'Our World in Data',
    identityGroup: 'our-world-in-data',
    license: 'CC BY 4.0 for the dataset unless the dataset page states otherwise',
    attribution: 'Our World in Data; link to the dataset page.',
    status: 'reviewed',
  },
  'globalenergymonitor.org': {
    provider: 'Global Energy Monitor',
    license: 'CC BY 4.0 for published datasets unless the dataset page states otherwise',
    attribution: 'Global Energy Monitor; link to the dataset page.',
    status: 'reviewed',
  },
  'gtaupdate.com': {
    provider: 'GTA Update',
    license: 'Reuse permission held by WorldMonitor, as confirmed by the repository owner on 2026-08-21. The private grant is not stored in this public repository. Production activation remains separately blocked on official TPS/TFS upstream provenance and the safety, cadence, capacity, and product acceptance gates in issue #7012.',
    attribution: 'GTA Update (unofficial third-party TPS/TFS dispatch mirror; not official, not verified, entertainment-only per publisher). Used with permission. Production disabled pending upstream provenance and product activation. https://gtaupdate.com/about.php',
    status: 'reviewed',
    catalogActive: false,
  },
  'www.tps.ca': {
    provider: 'Toronto Police Service Open Data',
    identityGroup: 'tps-open-data',
    license: 'Custom licence based on the Open Government Licence - Ontario. The Major Crime Indicators FeatureServer (serviceItemId 0a239a5563a344a3bbf8452504ed8d68) requires: "Contains information licensed under the Open Government Licence - Ontario." Credit Toronto Police Service without crests, logos, flags, or official marks. No TPS endorsement. Locations are deliberately offset; do not present them as precise addresses. Do not merge or link the data with other databases for the purpose of identifying a person, business, or organization. Do not fill privacy exclusions from GTA Update, news, radio, or another source. Evidence: https://www.tps.ca/data-maps/open-data/ and the item-level FeatureServer description on https://data.tps.ca/.',
    attribution: 'Contains information licensed under the Open Government Licence - Ontario. Toronto Police Service Open Data (https://www.tps.ca/data-maps/open-data/, https://data.tps.ca/). Coordinates are approximate offset intersection nodes. No TPS endorsement.',
    status: 'reviewed',
  },
  'data.tps.ca': {
    provider: 'Toronto Police Service Open Data',
    identityGroup: 'tps-open-data',
    license: 'Custom licence based on the Open Government Licence - Ontario. The Major Crime Indicators FeatureServer (serviceItemId 0a239a5563a344a3bbf8452504ed8d68) requires: "Contains information licensed under the Open Government Licence - Ontario." Credit Toronto Police Service without crests, logos, flags, or official marks. No TPS endorsement. Locations are deliberately offset; do not present them as precise addresses. Do not merge or link the data with other databases for the purpose of identifying a person, business, or organization. Do not fill privacy exclusions from GTA Update, news, radio, or another source. Evidence: https://www.tps.ca/data-maps/open-data/ and the item-level FeatureServer description on https://data.tps.ca/.',
    attribution: 'Contains information licensed under the Open Government Licence - Ontario. Toronto Police Service Open Data (https://www.tps.ca/data-maps/open-data/, https://data.tps.ca/). Coordinates are approximate offset intersection nodes. No TPS endorsement.',
    status: 'reviewed',
  },
  'services.arcgis.com': {
    provider: 'Toronto Police Service',
    license: 'Open Government Licence – Ontario as published on the TPS Calls for Service Experience item a22f5295933e48a5b0a4c90cd3c4cae1 (licenseInfo), plus TPS Public Safety Data Portal terms on that item: no identification of individuals, no TPS marks. Layer C4S_Public_NoGO is the privacy-filtered public Calls-for-Service map (refresh ~20 min). Not Major Crime Indicators / YTD.',
    attribution: 'Toronto Police Service, Calls for Service. Contains information licensed under the Open Government Licence – Ontario.',
    status: 'reviewed',
  },
  'gtfsrt.ttc.ca': {
    provider: 'Toronto Transit Commission (TTC) GTFS-RT',
    license: 'CKAN package_show for ttc-gtfs-realtime-gtfs-rt: license_id=notspecified, isopen=false (https://ckan0.cf.opendata.inter.prod-toronto.ca/api/3/action/package_show?id=ttc-gtfs-realtime-gtfs-rt). Portal dataset page chrome links OGL-Toronto but is not data-bound to this dataset.',
    attribution: 'Toronto Transit Commission GTFS-RT service alerts. https://gtfsrt.ttc.ca and https://open.toronto.ca/dataset/ttc-gtfs-realtime-gtfs-rt/. Portal HTML cites OGL-Toronto; CKAN does not.',
    status: 'terms-review',
  },
  'www.tenders.gov.au': {
    provider: 'AusTender',
    license: 'Australian Government data and feed terms',
    attribution: 'Australian Government AusTender; link to the original notice/feed.',
    status: 'terms-review',
  },
  'hdr.undp.org': {
    provider: 'UNDP Human Development Report',
    license: 'UNDP data terms; dataset-specific license applies',
    attribution: 'United Nations Development Programme (UNDP) Human Development Report.',
    status: 'terms-review',
  },
  'rsf.org': {
    provider: 'Reporters Without Borders (RSF)',
    license: 'RSF terms; attribution required',
    attribution: 'Reporters Without Borders (RSF) World Press Freedom Index.',
    status: 'terms-review',
  },
  'www.visionofhumanity.org': {
    provider: 'Vision of Humanity / Global Peace Index',
    license: 'Vision of Humanity terms; attribution required',
    attribution: 'Institute for Economics & Peace, Global Peace Index / Vision of Humanity.',
    status: 'terms-review',
  },
  'www.fatf-gafi.org': {
    provider: 'Financial Action Task Force (FATF)',
    license: 'FATF website and publication terms',
    attribution: 'Financial Action Task Force (FATF); link to the original publication.',
    status: 'terms-review',
  },
  'api.opensanctions.org': {
    provider: 'OpenSanctions',
    license: 'OpenSanctions terms; dataset-specific license varies by source',
    attribution: 'OpenSanctions; link to the matching entity/dataset.',
    status: 'terms-review',
  },
  'www.international.gc.ca': {
    provider: 'Global Affairs Canada (SEMA consolidated sanctions)',
    license: 'Government of Canada website terms; no explicit redistribution licence on the SEMA XML. Canada.ca terms restrict commercial reproduction unless otherwise specified. The Open Government Licence page on this host covers international-assistance open data sets, not this sanctions list.',
    attribution: 'Global Affairs Canada, Consolidated Canadian Autonomous Sanctions List; link to https://www.international.gc.ca/world-monde/international_relations-relations_internationales/sanctions/consolidated-consolide.aspx?lang=eng',
    status: 'terms-review',
  },
  'webgate.ec.europa.eu': {
    provider: 'European Commission (EU FSF sanctions)',
    license: 'EU reuse notice (2011/833/EU); public EU FSF XML.',
    attribution: 'European Commission EU FSF; https://webgate.ec.europa.eu/fsd/fsf',
    status: 'terms-review',
  },
  'publications.europa.eu': {
    provider: 'Publications Office of the European Union (Official Journal)',
    license: 'EU reuse notice (2011/833/EU); reuse permitted with source acknowledgement.',
    attribution: 'Official Journal of the European Union, Publications Office; https://publications.europa.eu',
    status: 'terms-review',
  },
  'sanctionslist.fcdo.gov.uk': {
    provider: 'UK FCDO (UK Sanctions List)',
    license: 'UK Crown copyright / OGL v3.0; verify before redistribution.',
    attribution: 'UK FCDO Sanctions List; https://sanctionslist.fcdo.gov.uk/docs/UK-Sanctions-List.xml',
    status: 'terms-review',
  },
  'scsanctions.un.org': {
    provider: 'UN Security Council (Consolidated Sanctions)',
    license: 'UN website terms of use; public SC consolidated XML.',
    attribution: 'UN Security Council Consolidated List; https://scsanctions.un.org/resources/xml/en/consolidated.xml',
    status: 'terms-review',
  },
  'www.cert.cyber.gouv.fr': {
    provider: 'CERT-FR (ANSSI)',
    license: 'Licence Ouverte / Open Licence v2.0 (Etalab); commercial reuse permitted with attribution.',
    attribution: 'Credit CERT-FR (ANSSI) and link to the original advisory.',
    status: 'reviewed',
  },
  'civil-protection-humanitarian-aid.ec.europa.eu': {
    provider: 'European Commission (DG ECHO / Civil Protection)',
    license: 'European Commission reuse notice (Decision 2011/833/EU, CC BY 4.0); commercial reuse permitted with attribution.',
    attribution: 'Credit European Commission DG ECHO and link to the original notice.',
    status: 'reviewed',
  },
  'www.ici.fr': publisherMetadataFeed('ICI (France Bleu)'),
  'www.ouest-france.fr': publisherMetadataFeed('Ouest-France'),
  'www.sudouest.fr': publisherMetadataFeed('Sud Ouest'),
  'www.ladepeche.fr': publisherMetadataFeed('La Dépêche du Midi'),
  'www.leprogres.fr': publisherMetadataFeed('Le Progrès'),
  'www.dna.fr': publisherMetadataFeed("Dernières Nouvelles d'Alsace"),
  'www.bfmtv.com': publisherMetadataFeed('BFMTV Police-Justice'),
  'data.trade.gov': {
    provider: 'International Trade Administration (US Consolidated Screening List)',
    license: 'US government work. The ITA Data API terms of service (developer.trade.gov/terms-of-service) require the notice: This product uses the International Trade Administration\'s Data API but is not endorsed or certified by the International Trade Administration.',
    attribution: 'This product uses the International Trade Administration\'s Data API but is not endorsed or certified by the International Trade Administration. Verify listings against the Federal Register and the issuing agency.',
    status: 'terms-review',
  },
  'earth-search.aws.element84.com': {
    provider: 'Element84 Earth Search STAC',
    license: 'AWS Open Data and dataset-specific collection licenses',
    attribution: 'Element84 Earth Search; preserve the collection license and link to the item.',
    status: 'terms-review',
  },
  'www.submarinecablemap.com': {
    provider: 'TeleGeography Submarine Cable Map',
    license: 'TeleGeography proprietary/provider terms',
    attribution: 'TeleGeography Submarine Cable Map; link to the source map.',
    status: 'terms-review',
  },
  'api.firecrawl.dev': {
    provider: 'Firecrawl',
    license: 'Firecrawl API terms',
    attribution: 'Firecrawl; link to the retrieved source page.',
    status: 'terms-review',
  },
  'api.search.brave.com': {
    provider: 'Brave Search API',
    license: 'Brave Search API terms',
    attribution: 'Brave Search; link to the result and original publisher.',
    status: 'terms-review',
  },
  'serpapi.com': {
    provider: 'SerpAPI',
    license: 'SerpAPI terms',
    attribution: 'SerpAPI; link to the result and original publisher.',
    status: 'terms-review',
  },
  'api.coinpaprika.com': {
    provider: 'CoinPaprika',
    license: 'CoinPaprika API terms',
    attribution: 'CoinPaprika; link to the market/API response.',
    status: 'terms-review',
  },
  'www.barchart.com': {
    provider: 'Barchart',
    license: 'Barchart terms; redistribution requires review',
    attribution: 'Barchart; link to the source quote or page.',
    status: 'terms-review',
  },
  'scanner.tradingview.com': {
    provider: 'TradingView',
    license: 'TradingView terms; the screener scan endpoint is undocumented and redistribution requires review',
    attribution: 'TradingView; link to the S&P 500 stock screener.',
    status: 'terms-review',
  },
  'www.bankofcanada.ca': {
    provider: 'Bank of Canada',
    license: 'Bank of Canada Terms of Use — permission to freely use, copy, distribute and transmit website content with attribution (https://www.bankofcanada.ca/terms/)',
    attribution: 'Bank of Canada Valet API; link to https://www.bankofcanada.ca/valet/ and the Terms of Use at https://www.bankofcanada.ca/terms/.',
    status: 'reviewed',
  },
  'www150.statcan.gc.ca': {
    provider: 'Statistics Canada',
    license: 'Statistics Canada Open Licence (Open Government Licence — Canada); use, reproduce, publish, freely distribute or sell with attribution (https://www.statcan.gc.ca/en/terms-conditions/open-licence)',
    attribution: 'Statistics Canada. Web Data Service. https://www.statcan.gc.ca/en/developers/wds/user-guide',
    status: 'reviewed',
  },
  'api.reliefweb.int': {
    provider: 'ReliefWeb (UN OCHA)',
    license: 'UN OCHA/ReliefWeb terms',
    attribution: 'ReliefWeb, United Nations Office for the Coordination of Humanitarian Affairs (OCHA).',
    status: 'terms-review',
  },
  'nsidc.org': {
    provider: 'NSIDC', identityGroup: 'nsidc',
    license: 'U.S. government/public dataset terms; collection-specific license applies',
    attribution: 'National Snow and Ice Data Center (NSIDC); link to the dataset.',
    status: 'terms-review',
  },
  'planetarycomputer.microsoft.com': {
    provider: 'Microsoft Planetary Computer',
    license: 'Copernicus Sentinel data under the Copernicus open licence; Landsat data are USGS public domain; Planetary Computer terms of use apply',
    attribution: 'Microsoft Planetary Computer; credit "Contains modified Copernicus Sentinel data" or "Landsat imagery courtesy of the U.S. Geological Survey" and link to the item.',
    status: 'terms-review',
  },
  'gibs.earthdata.nasa.gov': {
    provider: 'NASA GIBS',
    license: 'NASA Earth science data are openly shared without restriction (CC0 unless marked); GIBS asks clients to acknowledge it',
    attribution: 'We acknowledge the use of imagery provided by services from NASA\'s Global Imagery Browse Services (GIBS), part of NASA\'s Earth Science Data and Information System (ESDIS).',
    status: 'terms-review',
  },
  'view.eumetsat.int': {
    provider: 'EUMETSAT EUMETView',
    license: 'EUMETSAT Data Policy: Meteosat advanced image products are Core data, free and unrestricted for any use',
    attribution: 'Contains EUMETSAT Meteosat imagery; credit EUMETSAT and link to EUMETView.',
    status: 'terms-review',
  },
  'celestrak.org': {
    provider: 'CelesTrak',
    license: 'Public U.S. Space Force GP orbit elements republished by CelesTrak; CelesTrak usage terms apply and require review',
    attribution: 'Orbit elements from CelesTrak; link to celestrak.org.',
    status: 'terms-review',
  },
  'cmr.earthdata.nasa.gov': {
    provider: 'NASA Earthdata CMR',
    license: 'U.S. government public metadata; NASA Earthdata terms apply',
    attribution: 'NASA Earthdata Common Metadata Repository (CMR); credit the dataset (NSIDC ICESat-2 ATL13 and ATL06).',
    status: 'terms-review',
  },
  'sliderule.slideruleearth.io': {
    provider: 'SlideRule Earth', identityGroup: 'sliderule',
    license: 'Public NASA-funded processing service; output carries the source dataset terms (ICESat-2 ATL13 and ATL06, NSIDC)',
    attribution: 'Processed with SlideRule Earth (slideruleearth.io); credit NASA ICESat-2 ATL13 and ATL06 (NSIDC).',
    status: 'terms-review',
  },
  'slideruleearth.io': {
    provider: 'SlideRule Earth', identityGroup: 'sliderule',
    license: 'Public NASA-funded processing service; output carries the source dataset terms (ICESat-2 ATL13 and ATL06, NSIDC)',
    attribution: 'Processed with SlideRule Earth (slideruleearth.io); credit NASA ICESat-2 ATL13 and ATL06 (NSIDC).',
    status: 'terms-review',
  },
  'noaadata.apps.nsidc.org': {
    provider: 'NSIDC', identityGroup: 'nsidc',
    license: 'U.S. government/public dataset terms; collection-specific license applies',
    attribution: 'National Snow and Ice Data Center (NSIDC); link to the dataset.',
    status: 'terms-review',
  },
  'www.cftc.gov': {
    provider: 'CFTC public notices',
    license: 'U.S. government public data; CFTC terms apply',
    attribution: 'U.S. Commodity Futures Trading Commission (CFTC); link to the original notice/feed.',
    status: 'reviewed',
  },
  'api.alternative.me': {
    provider: 'Alternative.me Fear & Greed Index',
    license: 'Alternative.me API terms; attribution and redistribution require review',
    attribution: 'Alternative.me Crypto Fear & Greed Index; link to the API response and methodology.',
    status: 'terms-review',
  },
  'mempool.space': {
    provider: 'mempool.space',
    license: 'mempool.space API terms; underlying Bitcoin data is public but endpoint terms apply',
    attribution: 'mempool.space; link to the mining/hashrate API response.',
    status: 'terms-review',
  },
  'services.swpc.noaa.gov': {
    provider: 'NOAA Space Weather Prediction Center (SWPC)',
    license: 'U.S. government public domain data (NOAA / NWS)',
    attribution: 'NOAA Space Weather Prediction Center (SWPC); link to the planetary K-index feed.',
    status: 'reviewed',
  },
  'api.travelpayouts.com': {
    provider: 'Travelpayouts flight-price data',
    license: 'Travelpayouts API terms; commercial use and redistribution require review',
    attribution: 'Travelpayouts; link to the returned flight-price response.',
    status: 'terms-review',
  },
  'treg.to': {
    provider: 'Treg (Parallel flight search)',
    license: 'Treg pay-per-call gateway terms (Parallel flight search API); review commercial resale and attribution requirements',
    attribution: 'Treg / Parallel; link to the returned airline booking URL.',
    status: 'terms-review',
  },
  'www.swfinstitute.org': {
    provider: 'SWF Institute',
    license: 'Provider terms; attribution and redistribution require review',
    attribution: 'SWF Institute; link to the source publication.',
    status: 'terms-review',
  },
  'www.ifswf.org': {
    provider: 'International Forum of Sovereign Wealth Funds',
    license: 'Provider terms; attribution and redistribution require review',
    attribution: 'International Forum of Sovereign Wealth Funds (IFSWF); link to the source.',
    status: 'terms-review',
  },
  'api.axiom.co': {
    provider: 'Axiom telemetry',
    license: 'Excluded: World Monitor operational telemetry, not an external data provider',
    attribution: 'Excluded from the provider count: internal usage telemetry.',
    status: 'excluded',
  },
  'us.sentry.io': {
    provider: 'Sentry error tracking',
    license: 'Excluded: World Monitor operational telemetry, not an external data provider',
    attribution: 'Excluded from the provider count: internal error-tracking request.',
    status: 'excluded',
  },
  'api.clerk.com': {
    provider: 'Clerk identity service',
    license: 'Excluded: authentication/control-plane service',
    attribution: 'Excluded from the provider count: identity-control-plane request.',
    status: 'excluded',
  },
  'api.resend.com': {
    provider: 'Resend email service',
    license: 'Excluded: transactional email/control-plane service',
    attribution: 'Excluded from the provider count: transactional email delivery.',
    status: 'excluded',
  },
  'browser.mcp.cloudflare.com': {
    provider: 'Cloudflare Browser MCP',
    license: 'Excluded: optional rendering/automation connector',
    attribution: 'Excluded from the provider count: user-configured MCP connector.',
    status: 'excluded',
  },
  'radar.mcp.cloudflare.com': {
    provider: 'Cloudflare Radar MCP',
    license: 'Excluded: optional user-configured MCP connector',
    attribution: 'Excluded from the provider count: user-configured MCP connector.',
    status: 'excluded',
  },
  'mcp.airtable.com': {
    provider: 'Airtable MCP',
    license: 'Excluded: optional user-configured MCP connector',
    attribution: 'Excluded from the provider count: user-configured MCP connector.',
    status: 'excluded',
  },
  'mcp.linear.app': {
    provider: 'Linear MCP',
    license: 'Excluded: optional user-configured MCP connector',
    attribution: 'Excluded from the provider count: user-configured MCP connector.',
    status: 'excluded',
  },
  'mcp.robtex.com': {
    provider: 'Robtex MCP',
    license: 'Excluded: optional user-configured MCP connector',
    attribution: 'Excluded from the provider count: user-configured MCP connector.',
    status: 'excluded',
  },
  'search.parallel.ai': {
    provider: 'Parallel Search MCP',
    license: 'Excluded: optional user-configured MCP connector',
    attribution: 'Excluded from the provider count: user-configured MCP connector.',
    status: 'excluded',
  },
  'api.example.com': {
    provider: 'Example API placeholder',
    license: 'Excluded: documentation/test placeholder',
    attribution: 'Excluded from the provider count: placeholder URL.',
    status: 'excluded',
  },
  'example.com': {
    provider: 'Example domain placeholder',
    license: 'Excluded: documentation/test placeholder',
    attribution: 'Excluded from the provider count: placeholder URL.',
    status: 'excluded',
  },
  'internal.example.com': {
    provider: 'Internal example placeholder',
    license: 'Excluded: documentation/test placeholder',
    attribution: 'Excluded from the provider count: placeholder URL.',
    status: 'excluded',
  },
  'localhost': {
    provider: 'Local development transport',
    license: 'Excluded: local development/test transport',
    attribution: 'Excluded from the provider count: local-only URL.',
    status: 'excluded',
  },
  '127.0.0.1': {
    provider: 'Local loopback transport',
    license: 'Excluded: local development/desktop transport',
    attribution: 'Excluded from the provider count: local-only loopback URL.',
    status: 'excluded',
  },
  'worldmonitor.invalid': {
    provider: 'WorldMonitor test origin',
    license: 'Excluded: test-only origin',
    attribution: 'Excluded from the provider count: test-only URL.',
    status: 'excluded',
  },
  'user': {
    provider: 'Proxy URL placeholder',
    license: 'Excluded: URL-format example',
    attribution: 'Excluded from the provider count: credentials placeholder.',
    status: 'excluded',
  },
  'api.worldmonitor.app': {
    provider: 'World Monitor hosted API',
    license: 'Excluded: World Monitor own service/control plane',
    attribution: 'Excluded from the external-provider count: first-party API endpoint.',
    status: 'excluded',
  },
  'proxy.worldmonitor.app': {
    provider: 'World Monitor proxy',
    license: 'Excluded: World Monitor own service/control plane',
    attribution: 'Excluded from the external-provider count: first-party proxy endpoint.',
    status: 'excluded',
  },
  'worldmonitor.app': {
    provider: 'World Monitor web app',
    license: 'Excluded: World Monitor own web application',
    attribution: 'Excluded from the external-provider count: first-party web origin.',
    status: 'excluded',
  },
  'www.worldmonitor.app': {
    provider: 'World Monitor web app',
    license: 'Excluded: World Monitor own web application',
    attribution: 'Excluded from the external-provider count: first-party web origin.',
    status: 'excluded',
  },
  'chatgpt.com': {
    provider: 'ChatGPT link',
    license: 'Excluded: documentation/UI link',
    attribution: 'Excluded from the provider count: UI link, not an ingested source.',
    status: 'excluded',
  },
  'claude.ai': {
    provider: 'Claude link',
    license: 'Excluded: documentation/UI link',
    attribution: 'Excluded from the provider count: UI link, not an ingested source.',
    status: 'excluded',
  },
  'claude.com': {
    provider: 'Claude link',
    license: 'Excluded: documentation/UI link',
    attribution: 'Excluded from the provider count: UI link, not an ingested source.',
    status: 'excluded',
  },
  'accounts.google.com': {
    provider: 'Google account sign-in',
    license: 'Excluded: authentication/UI link',
    attribution: 'Excluded from the provider count: user sign-in redirect, not an ingested source.',
    status: 'excluded',
  },
  'cdn.jsdelivr.net': {
    provider: 'jsDelivr asset CDN',
    license: 'Excluded: presentation asset/CDN',
    attribution: 'Excluded from the provider count: browser asset, not an ingested source.',
    status: 'excluded',
  },
  'purl.org': {
    provider: 'PURL namespace',
    license: 'Excluded: schema/namespace reference',
    attribution: 'Excluded from the provider count: namespace reference, not an ingested source.',
    status: 'excluded',
  },
  'api.weather.gc.ca': {
    provider: 'Environment and Climate Change Canada (ECCC)',
    license: 'ECCC Data Server End-use Licence; Government of Canada open data',
    attribution: 'Environment and Climate Change Canada (ECCC) weather alerts via MSC GeoMet (https://api.weather.gc.ca/).',
    status: 'reviewed',
  },
  'www.w3.org': {
    provider: 'W3C schema reference',
    license: 'Excluded: schema/standards reference',
    attribution: 'Excluded from the provider count: standards reference, not an ingested source.',
    status: 'excluded',
  },
  'tsimobile.viarail.ca': {
    provider: 'VIA Rail Tracker (unofficial)',
    license: 'VIA Rail Site Terms prohibit commercial use of the Site (https://www.viarail.ca/en/terms-and-conditions). Developer Resources publish GTFS only under Open Government Licence – Canada v2 (https://www.viarail.ca/en/developer-resources); that OGL grant does not cover tsimobile.viarail.ca unofficial live JSON. Terms require review.',
    attribution: 'VIA Rail Canada; unofficial live train JSON at tsimobile.viarail.ca. Not the Developer Resources GTFS feed; OGL does not apply to this host. Best-effort only.',
    status: 'terms-review',
  },
  'feeds.feedburner.com': { role: 'transport' },
  'news.google.com': { role: 'transport' },
};

// Provider display identities change rarely and affect attribution, catalog
// grouping, and public provider totals. This review epoch makes any change to
// a provider-bearing override a separate, explicit lifecycle event instead of
// something `--write` can silently normalize into the manifest.
export const PROVIDER_IDENTITY_REVIEW = Object.freeze({
  // 2026-12-20 (PR #12724): add EMSC-CSEM SeismicPortal (www.seismicportal.eu)
  // for earthquakes; its terms page grants CC BY 4.0, commercial use included.
  // 2026-12-18: keep the existing arXiv export identity when moving RSS to its dedicated host.
  // 2026-11-29 (PR #11525): group Batch 2 direct www. vertical feed/sitemap
  // hosts with surviving apex Google News hosts (Arabian Business, Bloomberg,
  // Kitco; terms review unchanged).
  // 2026-11-29 (PR #11522): migrate Batch 1 publishers (PR Newswire, Polityka,
  // Dhaka Tribune, Japan Times, The Daily Star) from Google News site: queries
  // to direct publisher RSS feeds and news sitemaps, and group each surviving
  // apex Google News host with its direct www. feed host for Arab News, Citi
  // Newsroom, CP24, CTV News, Haaretz, Jakarta Post and Kathimerini (terms
  // review unchanged).
  // Data Centers layer: identify QLever (OpenStreetMap, ODbL) and the PNNL data-center dataset on Zenodo (451 Research by S&P Global, CC BY 4.0, free tier only).
  // PR #12165: add NOAA Space Weather Prediction Center (SWPC) for curated planetary K-index investigation discovery sensor.
  // 2026-12-11 (#12352): add EU FSF (webgate.ec.europa.eu), UK FCDO (sanctionslist.fcdo.gov.uk),
  // and UN Security Council (scsanctions.un.org) consolidated sanctions list hosts under terms-review.
  // #12060: identify Insee as the publisher of the French monthly retail food prices.
  // 2026-12-11 (#12367): add IODA (api.ioda.inetintel.cc.gatech.edu) as the
  // country-reachability publisher; data-use terms unconfirmed, terms-review.
  // 2026-12-12 (#12367): Georgia Tech granted commercial use in writing; IODA is
  // reviewed and back in the live catalog.
  // 2026-12-15 (#12568): identify e-Stat (www.e-stat.go.jp) as the MIC Retail
  // Price Survey publisher. Government of Japan Standard Terms of Use v2.0.
  // 2026-12-14 (#12533): add French/EU public safety and regional press feeds
  // (CERT-FR, DG ECHO / EU Civil Protection, ICI France Bleu, Ouest-France,
  // Sud Ouest, La Dépêche du Midi, Le Progrès, DNA, BFMTV Police-Justice).
  // 2026-12-20 (#12666): add the EU Publications Office (publications.europa.eu),
  // which serves the Official Journal, under terms-review.
  // 2026-12-21 (#12845): read IMD bulletins from the RSMC New Delhi PDFs and from the US
  // National Weather Service relay (tgftp.nws.noaa.gov, under terms-review) when
  // the mausam pages fail.
  // PR #10998: identify the restricted-party feed on its release asset host.
  // 2026-12-21 (#12850): read the US restricted-party lists from the agencies
  // (Federal Register, GovInfo, eCFR, FCC, DHS) instead of the us-restricted-parties
  // release assets, whose GitHub account is offline.
  // 2027-01-02: migrate 5 Middle East feeds off Google News onto direct RSS / news
  // sitemaps (Times of Israel, Times of Oman, Mada Masr, Saudi Gazette, Arab Times
  // Kuwait), grouping surviving apex Google News fallback hosts with their direct
  // www. hosts for Times of Israel and Arab Times Kuwait (terms review unchanged).
  // 2027-01-02: add Treg (treg.to, proxying Parallel flight search) as an optional
  // backend for search-google-flights under terms-review.
  sha256: '62b700b7bd79adb201a6192887649a918c2fc4393445e6f43753073b23e96846',
  // 2026-11-30 (#11558): add GASTAT (www.stats.gov.sa) as the Saudi food-price
  // publisher; its Use Policy allows reuse with attribution.
  // 2026-11-26 (#10837): group the IBGE SIDRA table page and its API host as
  // one Brazil food-price publisher; its licence stays under terms review.
  // 2026-11-26 (#11153): add the ODEPA open-data portal as the Chile food-price
  // publisher; the dataset is CC BY.
  // 2026-11-25 (#11271): name BEA on the release-schedule host behind the
  // economic calendar's GDP and PCE release times.
  // 2026-11-18 (#10937): name The Kyiv Independent and The New Voice of
  // Ukraine on their direct feeds. Group Sky News and The Washington Post with
  // the hosts their Google News claim-depth searches fetch again. Drop the
  // nytimes.com and independent.co.uk rows: both outlets now fetch only
  // rss.nytimes.com and www.independent.co.uk, so the old rows read as
  // dropped sources.
  // 2026-11-13: name CelesTrak as the provider of the orbit elements behind
  // satellite tracking and the point lookup (issue #10615), with its licence.
  // 2026-11-13: add the browser-direct satellite image archives for the point
  // lookup (issue #10615): Microsoft Planetary Computer, NASA GIBS and
  // EUMETSAT EUMETView. Each publishes terms that allow display in a web
  // client with credit.
  // 2026-11-13: add the fawazahmed0 currency-api as the second exchange-rate
  // source for a currency whose Yahoo quotes are unreliable (CII economic
  // stress, issue #10577). Terms are under review; the project states CC0.
  // 2026-11-12: identify the official WGI bulk release used for Taiwan's
  // pinned CII prior, grouped with the World Bank indicator API.
  // 2026-11-11: add the ICESat-2 ATL13 chain for Strategic Water Levels.
  // NASA Earthdata CMR lists granules, SlideRule Earth subsets them, and
  // NSIDC publishes the dataset; nsidc.org joins the existing NSIDC host.
  // 2026-11-05 (#10147, #10113): add Statistics Norway and Taiwan oil111
  // as distinct public fuel-price publishers; SSB is CC BY 4.0 and oil111
  // remains in terms review.
  // 2026-11-02 (#10051): group the Philippine DOE with the CloudFront media
  // host that serves its weekly PDFs, and SONABHY with the Strapi CMS its
  // tariff page reads from.
  // 2026-11-02 (#10050): add Algeria MADR and the Mongolia NSO data host as food-price
  // publishers; neither states a reuse licence, so both stay in terms review.
  // 2026-11-01 (#9892): group stat.uz with its SIAT API host and record the
  // stated terms of stat.uz (CC BY 4.0), SIMA Niger and Amman Central Market.
  // 2026-10-24: added Shanghai Financial Portal as a distinct official M2
  // republisher; PBOC source credit is preserved under /BQSM/index.html section 2.
  reason: 'Group the NVD documentation and API hosts as one NVD (NIST) provider with its attribution sentence (#9385). Preserve all reviewed provider identities, including Shanghai Financial Portal with PBOC source attribution (2026-10-24 review). Add the Uzbekistan Statistics Agency as one identity across stat.uz and api.siat.stat.uz, with its CC BY 4.0 terms, and record the citation and reserved-rights terms that SIMA Niger and Greater Amman Municipality state on their sites (#9892). Add the Algerian Ministry of Agriculture (madr.gov.dz) and the National Statistics Office of Mongolia data host (data.1212.mn) as food-price publishers in terms review (#10050). Add the ODEPA open-data portal of Chile (datos.odepa.gob.cl) as a reviewed CC BY food-price publisher (#11153). Add the Philippine Department of Energy as one identity across doe.gov.ph and its CloudFront media host, and SONABHY as one identity across www.sonabhy.bf and the Strapi CMS its tariff page reads (#10051). Move Ember electricity data to files.ember-energy.org, where Ember now publishes its monthly release; storage.googleapis.com now serves only GDELT bulk files and joins api.gdeltproject.org as one GDELT identity (2026-11-03). Add NASA Earthdata CMR, SlideRule Earth (API and site hosts as one identity) and nsidc.org under the existing NSIDC identity for the ICESat-2 ATL13 reservoir levels (2026-11-11). Add Microsoft Planetary Computer, NASA GIBS and EUMETSAT EUMETView as the satellite image archives the point lookup calls from the browser (2026-11-13). Group the IBGE SIDRA table page and API host of Brazil as one food-price publisher under terms review (#10837). Add the Saudi General Authority for Statistics (www.stats.gov.sa) as a reviewed food-price publisher under its Use Policy (#11558). Add NOAA Space Weather Prediction Center (services.swpc.noaa.gov) as a reviewed public-domain curated space-weather feed (PR #12165).',
  // A URL cited here is scanned like any other: this file sits inside
  // SOURCE_ROOTS, so citing a host that is not already a registered source
  // invents a provider row for it. The B.C. catalogue URLs above are safe
  // because that host is itself an observed source; parallel.ai is not.
  reviewReference: 'PR #9385 NVD identity review; Issue #6449 BGS provenance review; plus Issue #7371 country corpus identity review; plus Issue #7005 IMD cyclone/marine source-rights probe; plus Issues #7012, #7036, and #6682 Toronto safety sources; plus PR #7576 source migration review; plus Issue #7000 publisher-centric source catalog; plus Issue #7001, Issue #6437, Issue #6622, Issue #6659, PR #6447, the 2026-09-01 FAOSTAT transport identity review, the 2026-09-04 FIRMS partial-coverage incident, and the 2026-09-05 Barchart WAF outage that moved S&P 500 breadth to the TradingView screener scan; plus Issue #7838, which added the read-only Sentry resolve-pin audit; plus PR #8394 JODI publication catalog lineage; plus the 2026-10-17 /verify audit that added the Al Jazeera claim-pool depth search; plus Issue #9352 part C, the US Consolidated Screening List export-control lists; plus Issue #10051 fuel-price batch 3, the DOE media host and SONABHY CMS groups; plus the Strategic Water Levels ICESat-2 ATL13 provider identity review and the direct publisher feeds in issue #10937; plus Issue #11153 ODEPA food-price publisher review; plus Issue #10837 IBGE SIDRA publisher grouping; plus Issue #11558 GASTAT food-price publisher review; plus PR #12165 NOAA SWPC curated sensor review and Issue #12060 Insee food-price publisher review; plus Issue #12568 MIC Retail Price Survey publisher review; plus Issue #12533 French and EU public safety feed publisher review; plus Issue #12746 WTO bulk download grouping; plus Issue #12666 EU Official Journal listings.',
});

export function providerIdentityDigest(providerOverrides = PROVIDER_OVERRIDES) {
  const identities = Object.entries(providerOverrides || {})
    .filter(([, override]) => typeof override?.provider === 'string')
    .map(([host, override]) => [host, override.provider])
    .sort(([left], [right]) => compareText(left, right));
  return createHash('sha256').update(JSON.stringify(identities)).digest('hex');
}

const LOGICAL_ENTRIES = [
  {
    provider: 'Fintraffic Digitraffic',
    host: 'not-currently-wired',
    kind: 'candidate',
    observed: false,
    license: 'Not applicable: no live fetch is present in this checkout',
    attribution: 'Excluded from the live-provider count: issue audit named Digitraffic, but no current source call was found.',
    status: 'excluded',
  },
];

// A few runtime paths build a URL from configuration or live outside the
// scanner's ordinary source roots. Keep those hosts explicit so the lexical
// pass still provides a reviewable reference and the CI gate cannot silently
// drop them. The file is pinned but the line deliberately is not: a line pin
// hard-fails the whole scan the moment an unrelated edit shifts it.
const DYNAMIC_HOSTS = [
  { host: 'data.fieldmaps.io', kind: 'structured', path: 'scripts/build-dtm-admin1-points.mjs' },
  { host: 'webcams.windy.com', kind: 'structured', path: 'shared/pinned-webcams.ts' },
  { host: 'www.swfinstitute.org', kind: 'structured', path: 'scripts/seed-sovereign-wealth.mjs' },
  { host: 'www.ifswf.org', kind: 'structured', path: 'scripts/seed-sovereign-wealth.mjs' },
  { host: 'www.visionofhumanity.org', kind: 'structured', path: 'scripts/seed-resilience-static.mjs' },
  { host: 'earth-search.aws.element84.com', kind: 'structured', path: 'server/worldmonitor/imagery/v1/search-imagery.ts' },
];

const EXCLUDED_HOSTS = new Set([
  'creativecommons.org',
  'www.nationalarchives.gov.uk',
  'test',
  'test.dodopayments.com',
  'live.dodopayments.com',
  'customer.dodopayments.com',
  'worldmonitor.mintlify.dev',
  'discord.com',
  'slack.com',
  'api.notion.com',
  'workos.com',
  'twitter.com',
  'x.com',
  'www.linkedin.com',
  'www.facebook.com',
  'wa.me',
  't.me',
  'reddit.com',
  'openrouter.ai',
  // AI model provider (server/_shared/llm-anthropic.ts), not an ingested dataset.
  'api.anthropic.com',
  // Axiom operational telemetry edge query host, not an external data provider.
  'us-east-1.aws.edge.axiom.co',
  'api.typesafe.ai',
  'tts.baidu.com',
  'api.indexnow.org',
  'data.worldbank.org',
  'jmespath.org',
  'site.financialmodelingprep.com',
  'web.cbr.ru',
  'search.seznam.cz',
  'searchadvisor.naver.com',
  'www.bing.com',
  'ssl.bing.com',
  // DataForSEO Labs measures our own Google AI Overview citations for weekly
  // SEO reporting (scripts/seo-aio-collect.mjs); not an ingested product dataset.
  'api.dataforseo.com',
  // OpenSEO's MCP endpoint, through which scripts/seo-aio-collect.mjs now
  // reaches those DataForSEO Labs rows.
  'app.openseo.so',
  // Search Console reports our own property back to us. The OAuth token
  // endpoint and the scope namespace are control surfaces on the way to it.
  // None of them is an ingested upstream dataset, so they belong with the
  // other webmaster-console hosts above rather than in the provider count.
  'oauth2.googleapis.com',
  // MCP OAuth clients' published Client ID Metadata Documents
  // (api/oauth/_client-metadata.js). Fetched to authorize a connection, never
  // ingested as data.
  'claude.ai',
  'chatgpt.com',
  // One-click MCP install links in Settings → AI Agents
  // (src/config/mcp-agent-clients.ts). Navigation targets, never fetched.
  'cursor.com',
  'vscode.dev',
  'searchconsole.googleapis.com',
  'www.googleapis.com',
  'yandex.com',
  'cloudflare-dns.com',
  'challenges.cloudflare.com',
  // Browser presentation, telemetry, documentation, and namespace URLs are
  // observed for drift but are not ingested upstream datasets.
  'basemaps.cartocdn.com',
  'cdn.debugbear.com',
  'fonts.googleapis.com',
  'schemas.agentskills.io',
  'search.yahoo.com',
  'tiles.openfreemap.org',
  'webcams.windy.com',
  'doi.org',
  'openstreetmap.org',
  'www.openstreetmap.org',
  'protomaps.com',
  // Video-page URLs and embeds are presentation transport, not ingested
  // upstream datasets; keep them out of the provider count like native HLS.
  // The channel /live page reader (scripts/lib/live-video-channel-live.mjs)
  // stays in this class: it keeps only an 11-character embed id of a channel
  // the catalog already plays, never page content. So does its 6-hourly
  // publisher (scripts/seed-live-video-resolved.mjs): the public payload is
  // channel id to video id and timestamps, with titles kept to the seed log.
  'www.youtube.com',
  // Release links, documentation links, and repository links are control/UI
  // surfaces; GitHub API and raw-content hosts remain tracked separately.
  'github.com',
  'registry.modelcontextprotocol.io',
  // Provider landing-page link in MapPopup; the ingested Wingbits endpoints
  // are tracked as customer-api.wingbits.com and ecs-api.wingbits.com.
  'wingbits.com',
  // Vendor pricing, marketplace, and procurement pages cited as price sources
  // in /compare/ copy. Nothing fetches them.
  'assets.applytosupply.digitalmarketplace.service.gov.uk',
  'aws.amazon.com',
  'liveuamap.com',
  'me.liveuamap.com',
  'offnadir-delta.com',
  'www.factal.com',
  'www.vendr.com',
]);

function read(rootDir, path) {
  return readFileSync(join(rootDir, path), 'utf8');
}

// Catalog prose (feed notes, category notes, $comment) can quote retired URLs
// that no view fetches. Blank those string values where they sit, by key, so
// only active URL fields are scanned. Masking by position (not by text) keeps
// an active URL that happens to equal a note. Line numbers stay put.
const CATALOG_PROSE_KEYS = new Set(['$comment', 'note', 'notes']);

function maskCatalogProse(source) {
  try {
    JSON.parse(source);
  } catch {
    return source;
  }
  const out = source.split('');
  // Each open container records whether its values are prose: an object
  // tracks the key it is reading; an array inherits from its own key.
  const stack = [];
  let pendingKey = null;
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '"') {
      let j = i + 1;
      while (source[j] !== '"') j += source[j] === '\\' ? 2 : 1;
      const top = stack[stack.length - 1];
      let k = j + 1;
      while (/\s/.test(source[k] ?? '')) k += 1;
      const isKey = top?.type === 'object' && source[k] === ':';
      if (isKey) {
        pendingKey = JSON.parse(source.slice(i, j + 1));
      } else {
        const prose = top?.type === 'array' ? top.prose : CATALOG_PROSE_KEYS.has(pendingKey);
        if (prose) for (let m = i + 1; m < j; m += 1) out[m] = ' ';
        pendingKey = null;
      }
      i = j + 1;
      continue;
    }
    if (ch === '{') {
      stack.push({ type: 'object' });
      pendingKey = null;
    } else if (ch === '[') {
      const parent = stack[stack.length - 1];
      const prose = parent?.type === 'array' ? parent.prose : CATALOG_PROSE_KEYS.has(pendingKey);
      stack.push({ type: 'array', prose });
      pendingKey = null;
    } else if (ch === '}' || ch === ']') {
      stack.pop();
    } else if (ch === ',') {
      if (stack[stack.length - 1]?.type === 'object') pendingKey = null;
    }
    i += 1;
  }
  return out.join('');
}

function readdirPresentSync(absoluteDir) {
  try {
    return readdirSync(absoluteDir, { withFileTypes: true });
  } catch (error) {
    // Parallel test:data can mkdir/rm empty leftover trees under api/ (see
    // tests/docs-stats-api-endpoints.test.mts) while docs-stats --check walks
    // SOURCE_ROOTS. A vanished directory is not an inventory finding.
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return [];
    throw error;
  }
}

function isGeneratedSourcePath(rootDir, relativePath) {
  const base = relativePath.split('/').pop() ?? relativePath;
  // Inventory facts and other generator outputs use `*.generated.*` and are
  // gitignored. Scanning them after a Docker/local generate step invents
  // references the committed manifest was never built against (#7435).
  if (/\.generated\./.test(base)) return true;
  // docker/build-handlers.mjs emits a .js sibling next to each api/**/*.ts
  // handler. The TypeScript source is the authority; the bundle just repeats
  // its URLs (and any inlined deps). Restrict the sibling skip to api/:
  // authored JS under scripts/, server/, or src/ stays in the inventory even
  // when a same-stem .ts/.tsx sibling exists.
  if (extname(base) !== '.js') return false;
  if (!relativePath.startsWith('api/')) return false;
  const stem = relativePath.slice(0, -'.js'.length);
  return existsSync(join(rootDir, `${stem}.ts`)) || existsSync(join(rootDir, `${stem}.tsx`));
}

function walkSourceFiles(rootDir) {
  const files = [];
  const visit = (relativeDir) => {
    const absoluteDir = join(rootDir, relativeDir);
    for (const entry of readdirPresentSync(absoluteDir)) {
      const relativePath = join(relativeDir, entry.name).replaceAll('\\', '/');
      if (entry.isDirectory()) {
        if (['node_modules', '.git', 'generated', 'e2e', 'fixtures', '__fixtures__', 'test', 'tests'].includes(entry.name)) continue;
        visit(relativePath);
      } else if (
        SOURCE_EXTENSIONS.has(extname(entry.name))
        && !/\.(test|spec)\./.test(entry.name)
        && !isGeneratedSourcePath(rootDir, relativePath)
      ) {
        files.push(relativePath);
      }
    }
  };
  for (const root of SOURCE_ROOTS) visit(root);
  // Shared modules outside SOURCE_ROOTS that construct outbound URLs.
  for (const path of ['shared/country-coverage-rules.ts']) {
    if (!files.includes(path) && existsSync(join(rootDir, path))) files.push(path);
  }
  // The feed catalog is data under shared/, outside the code roots.
  for (const path of FEED_DECLARATION_FILES) {
    if (!files.includes(path) && existsSync(join(rootDir, path))) files.push(path);
  }
  for (const path of STRUCTURED_CATALOG_FILES) {
    if (existsSync(join(rootDir, path))) files.push(path);
  }
  return files.sort();
}

function hostFromUrl(raw) {
  const match = raw.match(/^https?:\/\/([^/?#"'`<>)}\]]+)/i);
  if (!match) return null;
  const host = match[1].replace(/:\d+$/, '').toLowerCase();
  if (!host || host.length < 3 || host.includes('${') || host.includes('[') || host.includes(']') || host.includes('{')) return null;
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host)) return null;
  return host;
}

function googleNewsPublisherHosts(query) {
  let decoded;
  try {
    decoded = decodeURIComponent(String(query || '').replaceAll('+', ' '));
  } catch {
    decoded = String(query || '').replaceAll('+', ' ');
  }
  const hosts = new Set();
  for (const match of decoded.matchAll(/\bsite:([a-z0-9.-]+)(?:\/[^\s"'`)]+)?/gi)) {
    const host = hostFromUrl(`https://${match[1]}`);
    if (host) hosts.add(host);
  }
  return [...hosts];
}

export function scanUpstreamHosts(rootDir = ROOT) {
  const hosts = new Map();
  // References are recorded per file, never per line. A line number is not part
  // of the attribution (which records license posture and required credit), and
  // pinning one made every unrelated edit rewrite the committed manifest.
  const recordHost = (host, kind, path) => {
    const current = hosts.get(host) || { host, kinds: new Set(), references: [] };
    current.kinds.add(kind);
    if (!current.references.some((reference) => reference.path === path)) current.references.push({ path });
    hosts.set(host, current);
  };
  for (const relativePath of walkSourceFiles(rootDir)) {
    const raw = read(rootDir, relativePath);
    const source = relativePath.endsWith('.json') && FEED_FILES.has(relativePath) ? maskCatalogProse(raw) : raw;
    const lineStarts = [0];
    for (let offset = source.indexOf('\n'); offset !== -1; offset = source.indexOf('\n', offset + 1)) {
      lineStarts.push(offset + 1);
    }
    const lineNumberAt = (index) => {
      let low = 0;
      let high = lineStarts.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (lineStarts[middle] <= index) low = middle + 1;
        else high = middle;
      }
      return low - 1;
    };
    let pendingDeclaration = false;
    for (const match of source.matchAll(URL_LITERAL_RE)) {
      const index = match.index ?? 0;
      const lineNumberIndex = lineNumberAt(index);
      const lineStart = lineStarts[lineNumberIndex];
      const lineEnd = lineStarts[lineNumberIndex + 1] === undefined ? source.length : lineStarts[lineNumberIndex + 1] - 1;
      const line = source.slice(lineStart, lineEnd);
      const declarationBefore = source.slice(Math.max(0, index - 280), index).match(/(?:const|let|var)\s+[A-Z][A-Z0-9_]*\s*=\s*['"`]?\s*$/);
      const preceding = source.slice(Math.max(0, index - 260), index);
      const candidate = FEED_FILES.has(relativePath)
        || STRUCTURED_CATALOG_FILES.has(relativePath)
        || SOURCE_HINT_RE.test(line)
        || SOURCE_HINT_RE.test(preceding)
        || pendingDeclaration
        || Boolean(declarationBefore);
      pendingDeclaration = DECLARATION_RE.test(line);
      if (!candidate) continue;
      const host = hostFromUrl(match[0]);
      if (!host) continue;
      const kind = relativePath === STATUS_FILE
        ? 'operational-status'
        : FEED_FILES.has(relativePath) || (relativePath === 'scripts/shared/us-public-safety-sources.js' && host === 'www.cbsnews.com')
          ? 'feed'
          : 'structured';
      recordHost(host, kind, relativePath);
      if (host === 'news.google.com' && FEED_FILES.has(relativePath)) {
        let query = '';
        try {
          query = new URL(match[0]).searchParams.get('q') || '';
        } catch {
          // The ordinary host remains accounted even if a malformed query
          // cannot yield a publisher identity.
        }
        for (const publisherHost of googleNewsPublisherHosts(query)) {
          recordHost(publisherHost, 'feed', relativePath);
        }
      }
    }
    // The JSON catalog stores expanded Google News URLs (handled above); its
    // `notes` may quote retired gn() queries that are no longer fetched.
    if (FEED_FILES.has(relativePath) && !relativePath.endsWith('.json')) {
      // Server feed mirrors build Google News URLs through gn()/gnLocale().
      // Count a site-scoped publisher under its own host as well as counting
      // the Google News URL literal above under news.google.com.
      for (const match of source.matchAll(/\bgn(?:Locale)?\(\s*(["'`])([\s\S]*?)\1/g)) {
        const lineStart = source.lastIndexOf('\n', match.index ?? 0) + 1;
        const beforeMatch = source.slice(lineStart, match.index ?? 0);
        // A `//` after a colon is a URL scheme earlier on the line, not a comment.
        if (/(?:^|[^:])\/\//.test(beforeMatch)) continue;
        for (const publisherHost of googleNewsPublisherHosts(match[2])) {
          recordHost(publisherHost, 'feed', relativePath);
        }
      }
    }
  }
  for (const dynamic of DYNAMIC_HOSTS) {
    if (!existsSync(join(rootDir, dynamic.path))) continue;
    const source = read(rootDir, dynamic.path);
    // Require the host in URL position rather than anywhere in the file, so a
    // leftover mention in a comment or changelog note cannot keep a provider we
    // stopped fetching in the active inventory.
    if (!source.toLowerCase().includes(`//${dynamic.host.toLowerCase()}`)) {
      throw new Error(`source-attribution: dynamic reference ${dynamic.path} no longer builds a URL for ${dynamic.host}`);
    }
    recordHost(dynamic.host, dynamic.kind, dynamic.path);
  }
  return [...hosts.values()]
    .map((entry) => ({ ...entry, kinds: [...entry.kinds].sort(), references: entry.references.sort((a, b) => compareText(a.path, b.path)) }))
    .sort((a, b) => compareText(a.host, b.host));
}

function defaultEntry(observed) {
  const provider = observed.host;
  const kindLabel = observed.kinds.includes('operational-status') ? 'service-status endpoint' : observed.kinds.includes('feed') ? 'feed publisher' : 'upstream API/dataset';
  return {
    host: observed.host,
    provider,
    kind: observed.kinds.join('+'),
    observed: true,
    license: `Provider terms for this ${kindLabel}; verify before redistribution`,
    attribution: `Credit ${provider} and link to the original ${kindLabel}.`,
    status: 'terms-review',
  };
}

/**
 * Every `excluded` row the generator writes itself carries one of these, so a
 * row still wearing the text after its rule stopped applying is stale rather
 * than curated. Human-written exclusions (PROVIDER_OVERRIDES) never match.
 */
const LOCAL_PILOT_ONLY = {
  license: 'Excluded: candidate incident feed pending individual rights verification',
  attribution: 'Credit the publisher and link to the article. Excluded from active counts until rollout.',
  status: 'excluded',
};
const GENERATED_EXCLUSIONS = [
  {
    license: 'Excluded: live-video playback transport; channel/provider terms apply separately',
    attribution: 'Excluded from the external-provider count: presentation-only HLS stream, not an ingested dataset.',
    status: 'excluded',
  },
  {
    license: 'Excluded: first-party, control-plane, UI, or rendering transport',
    attribution: 'Excluded from the external-provider count: not an ingested upstream dataset.',
    status: 'excluded',
  },
  LOCAL_PILOT_ONLY,
];

/**
 * Return the previous row to review status when its `excluded` no longer has a
 * rule behind it. Two ways that happens: a host retired by an earlier
 * regeneration is observed again, and a host excluded by a scanner rule (a
 * playback-only origin, say) gains a real ingest reference. Both leave an
 * active provider marked excluded, which drops it from the published count and
 * from license review while every gate stays green — so exclusion is cleared
 * unless a rule still asserts it.
 */
function clearStaleExclusion(previous, observed, override) {
  const retired = previous.observed === false;
  if (!retired && (previous.status !== 'excluded' || override.status === 'excluded')) return previous;
  const fallback = defaultEntry(observed);
  const wasGenerated = GENERATED_EXCLUSIONS.some(
    (text) => text.license === previous.license && text.attribution === previous.attribution,
  );
  // The generator's own exclusion copy describes a surface this host no longer
  // is, so it goes too. A curated credit is the reviewer's and survives.
  return wasGenerated
    ? { ...previous, status: fallback.status, license: fallback.license, attribution: fallback.attribution }
    : { ...previous, status: fallback.status };
}

/**
 * Fields this script owns for a host, which therefore cannot be curated in the
 * manifest — `--write` reasserts them on every run. Kept separate from
 * mergeEntry so the validator can tell a reviewer *where* to make an edit
 * stick instead of sending them to a command that would discard it.
 */
function overrideFor(observed) {
  if (PROVIDER_OVERRIDES[observed.host]) {
    // identityGroup is review metadata for the override declaration. It is not
    // part of the public manifest schema and must never leak into generated
    // attribution rows.
    const { identityGroup, ...override } = PROVIDER_OVERRIDES[observed.host];
    return override;
  }
  const presentationOnly = observed.references.length > 0
    && observed.references.every((reference) => PRESENTATION_ONLY_FILES.has(reference.path));
  if (presentationOnly) return { provider: observed.host, ...GENERATED_EXCLUSIONS[0] };
  if (EXCLUDED_HOSTS.has(observed.host) || observed.host.endsWith('.worldmonitor.app')) {
    return { provider: observed.host, ...GENERATED_EXCLUSIONS[1] };
  }
  return {};
}

function mergeEntry(observed, previous) {
  const override = overrideFor(observed);
  const base = previous ? clearStaleExclusion(previous, observed, override) : defaultEntry(observed);
  const { role: _ignoredRole, ...baseRest } = base;
  const merged = {
    ...baseRest,
    ...override,
    host: observed.host,
    kind: observed.kinds.join('+'),
    observed: true,
    references: observed.references,
  };
  if (!override.role) delete merged.role;
  // Kept on the row so a rebuild matches the serialized manifest. The serializer
  // prints it on the observed line; see serializeManifest.
  if (merged.host === 'www.enecho.meti.go.jp') merged.allowlist = 'pragma: allowlist secret';
  return merged;
}

export function loadManifest(rootDir = ROOT) {
  const path = join(rootDir, MANIFEST_PATH);
  if (!existsSync(path)) return { version: 1, entries: [], logicalEntries: [], logicalProviders: [] };
  const raw = readFileSync(path, 'utf8');
  let manifest;
  try {
    manifest = JSON.parse(raw);
  } catch (error) {
    // A bare "Unexpected end of JSON input" names no file; say which one.
    throw new Error(`source-attribution: ${MANIFEST_PATH} is not valid JSON (${error.message})`);
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error(`source-attribution: invalid manifest (${MANIFEST_PATH} must be an object)`);
  }
  if (!Array.isArray(manifest.entries)) {
    throw new Error(`source-attribution: invalid manifest (${MANIFEST_PATH} entries must be an array)`);
  }
  if (manifest.logicalEntries !== undefined && !Array.isArray(manifest.logicalEntries)) {
    throw new Error(`source-attribution: invalid manifest (${MANIFEST_PATH} logicalEntries must be an array)`);
  }
  if (manifest.logicalProviders !== undefined && !Array.isArray(manifest.logicalProviders)) {
    throw new Error(`source-attribution: invalid manifest (${MANIFEST_PATH} logicalProviders must be an array)`);
  }
  return {
    version: manifest.version || 1,
    entries: manifest.entries,
    logicalEntries: manifest.logicalEntries || [],
    logicalProviders: manifest.logicalProviders || [],
  };
}

function retirementRequiredMessage(host) {
  return `${host} left the scan; confirm removal with --retire ${host} or restore a discoverable reference`;
}

export function buildManifest(
  inventory,
  previous = { entries: [], logicalEntries: [], logicalProviders: [] },
  { retireHosts = [], rootDir = null, declarations = null, geography = null } = {},
) {
  const previousByHost = new Map((previous.entries || []).map((entry) => [entry.host, entry]));
  const entries = inventory.map((observed) => mergeEntry(observed, previousByHost.get(observed.host)));
  const observedHosts = new Set(inventory.map((entry) => entry.host));
  const retireHostSet = new Set(retireHosts);
  for (const host of retireHostSet) {
    const previousEntry = previousByHost.get(host);
    if (!previousEntry) throw new Error(`source-attribution: cannot retire unknown host ${host}`);
    if (observedHosts.has(host)) {
      throw new Error(`source-attribution: cannot retire ${host} because the scanner still finds it`);
    }
    if (previousEntry.observed === false) {
      throw new Error(`source-attribution: cannot retire ${host} because it is already retired`);
    }
  }
  // Retain retired rows as explicit exclusions rather than silently deleting a
  // credit. This makes removals reviewable and keeps historical attribution
  // visible while ensuring only currently observed hosts count as active.
  // Rows retired by an earlier run are carried through unchanged: skipping them
  // made a second regeneration delete the credit the first one preserved, which
  // also stopped --write from being a fixpoint the check could compare against.
  for (const oldEntry of previous.entries || []) {
    if (observedHosts.has(oldEntry.host)) continue;
    // A retired row keeps its credit but loses its references: the scanner no
    // longer finds the host in those files, so publishing them would assert a
    // source path that does not contain it. The docs cell falls back to
    // "No current fetch observed", which is what is actually true.
    const { references, ...retained } = oldEntry;
    if (retained.observed !== false && !MANIFEST_STATUSES.has(retained.status)) {
      throw new Error(`source-attribution: cannot retire ${retained.host} because its manifest status is invalid`);
    }
    if (
      retained.observed !== false
      && CREDIT_BEARING_STATUSES.has(retained.status)
      && !retireHostSet.has(retained.host)
    ) {
      throw new Error(`source-attribution: ${retirementRequiredMessage(retained.host)}`);
    }
    entries.push(retained.observed === false
      ? retained
      : {
        ...retained,
        observed: false,
        status: 'excluded',
        attribution: retained.attribution || `Excluded: ${retained.host} is no longer observed in the source tree.`,
      });
  }
  const logicalEntries = [...LOGICAL_ENTRIES, ...(previous.logicalEntries || [])]
    .filter((entry) => !observedHosts.has(entry.host))
    .filter((entry, index, all) => all.findIndex((candidate) => candidate.provider === entry.provider && candidate.host === entry.host) === index)
    .sort((a, b) => compareText(a.provider, b.provider));
  const logicalProviders = declarations
    ? buildLogicalProviders(declarations, geography || new Map())
    : (rootDir
      ? buildLogicalProviders(scanNamedFeedDeclarations(rootDir), loadSourceGeography(rootDir))
      : [...(previous.logicalProviders || [])]);
  return {
    version: 1,
    entries: entries.sort((a, b) => compareText(a.host, b.host)),
    logicalEntries,
    logicalProviders,
  };
}

/**
 * Validate fields the committed ledger owns independently of the source scan.
 * Build-owned inventory facts may use this ledger only after this passes.
 */
export function validateSourceAttributionLedger(manifest) {
  const errors = [];
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return ['source-attribution manifest must be an object'];
  }
  if (!Array.isArray(manifest.entries)) {
    errors.push('source-attribution manifest entries must be an array');
  }
  if (manifest.logicalEntries !== undefined && !Array.isArray(manifest.logicalEntries)) {
    errors.push('source-attribution manifest logicalEntries must be an array');
  }
  if (manifest.logicalProviders !== undefined && !Array.isArray(manifest.logicalProviders)) {
    errors.push('source-attribution manifest logicalProviders must be an array');
  }
  const manifestEntries = Array.isArray(manifest.entries) ? manifest.entries : [];
  const manifestByHost = new Map();
  for (const entry of manifestEntries) {
    const label = entry?.host || '(unknown host)';
    if (!entry || typeof entry !== 'object') {
      errors.push(`manifest entry ${label} must be an object`);
      continue;
    }
    if (typeof entry.host !== 'string' || !entry.host || /\s/.test(entry.host)) errors.push(`invalid manifest host ${label}`);
    if (typeof entry.observed !== 'boolean') errors.push(`manifest entry ${label} observed must be boolean`);
    if (typeof entry.kind !== 'string' || !MANIFEST_KIND_RE.test(entry.kind)) errors.push(`invalid manifest kind for ${label}`);
    if (typeof entry.status !== 'string' || !MANIFEST_STATUSES.has(entry.status)) errors.push(`invalid manifest status for ${label}`);
    if (entry.catalogActive !== undefined && typeof entry.catalogActive !== 'boolean') {
      errors.push(`manifest entry ${label} catalogActive must be boolean when present`);
    }
    if (typeof entry.provider !== 'string' || !entry.provider.trim() || typeof entry.license !== 'string' || !entry.license.trim() || typeof entry.attribution !== 'string' || !entry.attribution.trim()) {
      errors.push(`incomplete attribution metadata for ${label}`);
    }
    const reviewedProvider = PROVIDER_OVERRIDES[entry.host]?.provider;
    if (typeof entry.provider === 'string' && entry.provider !== entry.host && entry.provider !== reviewedProvider) {
      errors.push(`custom provider identity for ${label} must be declared in PROVIDER_OVERRIDES`);
    }
    if (entry.role !== undefined && entry.role !== 'transport') {
      errors.push(`manifest entry ${label} role must be "transport" when present`);
    }
    if (entry.references !== undefined && !Array.isArray(entry.references)) {
      errors.push(`manifest entry ${label} references must be an array`);
    }
    const references = Array.isArray(entry.references) ? entry.references : [];
    if (entry.observed === true && references.length === 0) {
      errors.push(`manifest entry ${label} observed rows need at least one reference`);
    }
    for (const reference of references) {
      if (!reference || typeof reference.path !== 'string' || !reference.path.trim()) {
        errors.push(`manifest entry ${label} has an invalid source reference`);
      } else if (Object.keys(reference).length !== 1) {
        // A line number here is the drift the rest of this validator exists to
        // stop: it changes on every unrelated edit and credits nobody.
        errors.push(`manifest entry ${label} reference ${reference.path} carries fields beyond path`);
      }
    }
    if (manifestByHost.has(entry.host)) errors.push(`duplicate manifest entry for ${entry.host}`);
    manifestByHost.set(entry.host, entry);
    const override = PROVIDER_OVERRIDES[entry.host];
    if (override) {
      const { identityGroup, ...owned } = override;
      if (entry.identityGroup !== undefined) {
        errors.push(`manifest entry ${label} must not carry script-only identityGroup metadata`);
      }
      if (entry.observed === true) {
        for (const [field, value] of Object.entries(owned)) {
          if (!isDeepStrictEqual(entry[field], value)) {
            errors.push(`manifest entry ${label} disagrees with script-owned ${field}`);
          }
        }
      }
    }
  }
  const logicalEntries = Array.isArray(manifest.logicalEntries) ? manifest.logicalEntries : [];
  for (const entry of logicalEntries) {
    const label = entry?.provider || '(unknown provider)';
    if (!entry || typeof entry !== 'object') {
      errors.push(`logical attribution entry ${label} must be an object`);
      continue;
    }
    if (typeof entry.host !== 'string' || !entry.host || /\s/.test(entry.host)) errors.push(`invalid logical attribution host ${label}`);
    if (typeof entry.observed !== 'boolean') errors.push(`logical attribution entry ${label} observed must be boolean`);
    if (typeof entry.kind !== 'string' || !LOGICAL_KIND_RE.test(entry.kind)) errors.push(`invalid logical attribution kind for ${label}`);
    if (typeof entry.status !== 'string' || !MANIFEST_STATUSES.has(entry.status)) errors.push(`invalid logical attribution status for ${label}`);
    if (typeof entry.provider !== 'string' || !entry.provider.trim() || typeof entry.license !== 'string' || !entry.license.trim() || typeof entry.attribution !== 'string' || !entry.attribution.trim()) {
      errors.push(`incomplete logical attribution metadata for ${label}`);
    }
  }
  const logicalProviders = Array.isArray(manifest.logicalProviders) ? manifest.logicalProviders : [];
  const seenLogicalProviders = new Set();
  for (const entry of logicalProviders) {
    const label = entry?.provider || '(unknown logical provider)';
    if (!entry || typeof entry !== 'object') {
      errors.push(`logical provider ${label} must be an object`);
      continue;
    }
    if (typeof entry.provider !== 'string' || !entry.provider.trim()) {
      errors.push(`logical provider ${label} needs a provider identity`);
    } else if (seenLogicalProviders.has(entry.provider)) {
      errors.push(`duplicate logical provider ${entry.provider}`);
    } else {
      seenLogicalProviders.add(entry.provider);
    }
    if (!Array.isArray(entry.feedLabels) || entry.feedLabels.length === 0) {
      errors.push(`logical provider ${label} needs feedLabels`);
    }
    if (!Array.isArray(entry.transportHosts) || entry.transportHosts.length === 0) {
      errors.push(`logical provider ${label} needs transportHosts`);
    }
    if (!Array.isArray(entry.editorialHosts)) {
      errors.push(`logical provider ${label} editorialHosts must be an array`);
    }
    if (entry.originCountry != null && (typeof entry.originCountry !== 'string' || !entry.originCountry.trim())) {
      errors.push(`logical provider ${label} originCountry must be an ISO2 code or null`);
    }
    if (!Array.isArray(entry.coveredCountries)) {
      errors.push(`logical provider ${label} coveredCountries must be an array`);
    }
  }
  errors.push(...validateProviderIdentityGroups({ ...manifest, entries: manifestEntries }));
  return errors;
}

export function validateManifest(inventory, manifest) {
  const errors = validateSourceAttributionLedger(manifest);
  const observedByHost = new Map(inventory.map((entry) => [entry.host, entry]));
  const manifestEntries = Array.isArray(manifest?.entries) ? manifest.entries : [];
  const manifestByHost = new Map(
    manifestEntries
      .filter((entry) => entry && typeof entry === 'object')
      .map((entry) => [entry.host, entry]),
  );
  for (const entry of inventory) {
    if (!Array.isArray(entry.references) || !Array.isArray(entry.kinds)) {
      // mergeEntry below reads both. Report the bad row instead of letting a
      // caller of this error-collecting function receive a raw TypeError.
      errors.push(`inventory entry ${entry.host || '(unknown host)'} must carry kinds and references arrays`);
      continue;
    }
    const manifestEntry = manifestByHost.get(entry.host);
    if (!manifestEntry) {
      errors.push(`missing manifest entry for ${entry.host}`);
      continue;
    }
    if (manifestEntry.observed !== true) {
      errors.push(`manifest must mark current host ${entry.host} observed; excluded rows need an explicit exclusion reason`);
      continue;
    }
    // Host-set membership alone cannot see a row whose scan-derived fields have
    // gone stale, which is how a committed manifest drifted from the source tree
    // while this gate stayed green. Every observed row must already equal what
    // --write would produce for it, so the check and the generator agree.
    const rebuilt = mergeEntry(entry, manifestEntry);
    const stale = Object.keys(rebuilt).filter((field) => !isDeepStrictEqual(rebuilt[field], manifestEntry[field]));
    if (!stale.length) continue;
    // Sending a reviewer to --write for a field this script owns would discard
    // the edit they just made to a compliance artifact. Name the real owner.
    const owned = stale.filter((field) => field in overrideFor(entry));
    errors.push(owned.length
      ? `manifest entry ${entry.host} disagrees with this script on ${owned.join(', ')}; those fields are set in scripts/source-attribution.mjs (PROVIDER_OVERRIDES or an exclusion rule) and --write will overwrite the manifest — edit the script instead`
      : `stale manifest entry for ${entry.host}: ${stale.join(', ')} no longer match the source tree; ${REGENERATE_HINT}`);
  }
  for (const entry of manifestEntries) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.observed && !observedByHost.has(entry.host)) {
      // Two very different causes, one of which --write resolves destructively:
      // the provider really was removed, or the scanner simply lost sight of a
      // URL that moved somewhere lexical discovery cannot see. Say both, because
      // regenerating on the second retires a provider the code still fetches.
      errors.push(`manifest marks ${entry.host} observed but scanner found no current reference — ${retirementRequiredMessage(entry.host)} or add it to DYNAMIC_HOSTS`);
    }
  }
  return errors;
}

export function validateProviderIdentityGroups(
  manifest,
  groups = PROVIDER_IDENTITY_GROUPS,
  providerOverrides = PROVIDER_OVERRIDES,
  providerIdentityReview = providerOverrides === PROVIDER_OVERRIDES ? PROVIDER_IDENTITY_REVIEW : null,
) {
  const errors = [];
  const entries = Array.isArray(manifest?.entries) ? manifest.entries : [];
  const claimedHostGroups = new Map();
  const claimedProviderGroups = new Map();
  const allHostsByProvider = new Map();
  const activeHostsByProvider = new Map();
  for (const entry of entries) {
    const allHosts = allHostsByProvider.get(entry?.provider) || [];
    allHosts.push(entry?.host);
    allHostsByProvider.set(entry?.provider, allHosts);
    if (!isActiveSourceAttributionEntry(entry)) continue;
    const activeHosts = activeHostsByProvider.get(entry.provider) || [];
    activeHosts.push(entry.host);
    activeHostsByProvider.set(entry.provider, activeHosts);
  }
  const requireDeclaredMembership = providerOverrides !== PROVIDER_OVERRIDES
    || entries.some((entry) => providerOverrides?.[entry?.host]);

  if (providerIdentityReview) {
    if (typeof providerIdentityReview.reason !== 'string' || !providerIdentityReview.reason.trim()) {
      errors.push('provider identity review needs a reason');
    }
    if (typeof providerIdentityReview.reviewReference !== 'string' || !providerIdentityReview.reviewReference.trim()) {
      errors.push('provider identity review needs a review reference');
    }
    const digest = providerIdentityDigest(providerOverrides);
    if (providerIdentityReview.sha256 !== digest) {
      errors.push(`provider identity overrides changed without a reviewed lifecycle epoch; expected sha256 ${providerIdentityReview.sha256}, got ${digest}`);
    }
  }

  for (const [groupId, group] of Object.entries(groups || {})) {
    const label = `provider identity group ${groupId}`;
    if (!group || typeof group !== 'object') {
      errors.push(`${label} must be an object`);
      continue;
    }
    if (typeof group.provider !== 'string' || !group.provider.trim()) errors.push(`${label} needs a provider`);
    if (typeof group.reason !== 'string' || !group.reason.trim()) errors.push(`${label} needs a reason`);
    if (typeof group.reviewReference !== 'string' || !group.reviewReference.trim()) errors.push(`${label} needs a review reference`);
    if (!Array.isArray(group.memberHosts) || group.memberHosts.length < 2) {
      errors.push(`${label} needs at least two member hosts`);
      continue;
    }
    const memberHosts = group.memberHosts.filter((host) => typeof host === 'string' && host.trim());
    if (memberHosts.length !== group.memberHosts.length) errors.push(`${label} has an invalid member host`);
    if (new Set(memberHosts).size !== memberHosts.length) errors.push(`${label} repeats a member host`);
    if (claimedProviderGroups.has(group.provider)) {
      errors.push(`${label} reuses provider ${group.provider} from ${claimedProviderGroups.get(group.provider)}`);
    } else {
      claimedProviderGroups.set(group.provider, groupId);
    }
    for (const host of memberHosts) {
      if (claimedHostGroups.has(host)) {
        errors.push(`${label} reuses host ${host} from ${claimedHostGroups.get(host)}`);
      } else {
        claimedHostGroups.set(host, groupId);
      }
      const override = providerOverrides?.[host];
      if (!override || override.identityGroup !== groupId) {
        errors.push(`${label} member ${host} must point to this group from PROVIDER_OVERRIDES`);
      } else if (override.provider !== group.provider) {
        errors.push(`${label} member ${host} overrides provider as ${override.provider}, not ${group.provider}`);
      }
    }

    // The ledger must preserve the complete group, including explicitly
    // retired rows. This makes host retirement and provider regrouping
    // separate review events and rejects deleting the whole group at once.
    const manifestHosts = [...(allHostsByProvider.get(group.provider) || [])].sort();
    const declaredHosts = [...memberHosts].sort();
    if (requireDeclaredMembership && !isDeepStrictEqual(manifestHosts, declaredHosts)) {
      errors.push(`${label} manifest membership is ${manifestHosts.join(', ') || '(empty)'}; expected ${declaredHosts.join(', ')}`);
    }
  }

  for (const [host, override] of Object.entries(providerOverrides || {})) {
    if (!override?.identityGroup) continue;
    if (!groups?.[override.identityGroup]) {
      errors.push(`provider override ${host} points to unknown identity group ${override.identityGroup}`);
    }
  }

  for (const [provider, hosts] of activeHostsByProvider) {
    if (hosts.length < 2) continue;
    const groupId = claimedProviderGroups.get(provider);
    if (!groupId) {
      errors.push(`active provider ${provider} has undeclared identity collision across ${hosts.sort().join(', ')}`);
    }
  }
  return errors;
}

export function isActiveSourceAttributionEntry(entry) {
  return entry?.observed === true && entry.catalogActive !== false && CREDIT_BEARING_STATUSES.has(entry.status);
}

export function activeSourceAttributionEntries(manifest) {
  return (Array.isArray(manifest?.entries) ? manifest.entries : [])
    .filter(isActiveSourceAttributionEntry);
}

export function isSourceAttributionManifestError(error) {
  return error instanceof Error && error.message.startsWith('source-attribution: invalid manifest');
}

/** Count the committed ledger without requiring scan-parity. */
export function sourceAttributionLedgerStats(manifest, { observedHosts } = {}) {
  const validationErrors = validateSourceAttributionLedger(manifest);
  if (validationErrors.length) throw new Error(`source-attribution: invalid manifest (${validationErrors.join('; ')})`);
  const active = activeSourceAttributionEntries(manifest);
  const structured = active.filter((entry) => String(entry.kind || '').split('+').includes('structured'));
  const feeds = active.filter((entry) => String(entry.kind || '').split('+').includes('feed'));
  const status = active.filter((entry) => String(entry.kind || '').split('+').includes('operational-status'));
  return {
    activeHosts: active.length,
    structuredHosts: structured.length,
    feedHosts: feeds.length,
    operationalStatusHosts: status.length,
    providerCount: catalogProviderIdentities(manifest).size,
    observedHosts: observedHosts ?? manifest.entries.filter((entry) => entry.observed === true).length,
    reviewNeeded: active.filter((entry) => entry.status === 'terms-review').length,
  };
}

export function sourceAttributionStats(inventory, manifest) {
  const validationErrors = validateManifest(inventory, manifest);
  if (validationErrors.length) throw new Error(`source-attribution: invalid manifest (${validationErrors.join('; ')})`);
  return sourceAttributionLedgerStats(manifest, { observedHosts: inventory.length });
}

function markdownCell(value) {
  return String(value ?? '').replaceAll('|', '\\|').replaceAll('\n', ' ');
}

export function renderAttributionSection(inventory, manifest) {
  const stats = sourceAttributionStats(inventory, manifest);
  const entries = [...(manifest.entries || []), ...(manifest.logicalEntries || [])]
    .sort((a, b) => compareText(a.provider || '', b.provider || '') || compareText(a.host, b.host));
  const rows = entries.map((entry) => {
    const references = entry.references || [];
    // Say when the list is cut. A reader auditing where a provider is used
    // otherwise reads four paths as the complete answer.
    const refs = references.length > REFERENCE_DISPLAY_LIMIT
      ? `${references.slice(0, REFERENCE_DISPLAY_LIMIT).map((reference) => reference.path).join(', ')}, +${references.length - REFERENCE_DISPLAY_LIMIT} more`
      : references.map((reference) => reference.path).join(', ');
    const surface = entry.observed === false
      ? 'Excluded / candidate'
      : (isSyndicationTransportEntry(entry)
        ? `${entry.kind} (syndication transport)`
        : entry.kind);
    const sourceRef = refs || (entry.observed === false ? 'No current fetch observed' : 'Manifest-only review row');
    return `| ${markdownCell(entry.provider)} (${markdownCell(entry.host)}) | ${markdownCell(surface)} — ${markdownCell(sourceRef)} |`;
  });
  return [
    '## Observed Source Inventory',
    '',
    BEGIN_MARKER,
    `This generated inventory covers **${stats.activeHosts} active source hosts** representing **${stats.providerCount} active providers** (**${stats.structuredHosts} structured/API**, **${stats.feedHosts} feed**, and **${stats.operationalStatusHosts} operational-status** hosts). It is derived from source declarations in \`scripts/\`, \`server/\`, \`api/\`, and \`src/\`. Each row shows the configured provider identity and where the source is referenced. Syndication transports such as FeedBurner and Google News remain listed as hosts and are not counted as publishers.`,
    '',
    '| Provider | Observed surface |',
    '| --- | --- |',
    ...rows,
    END_MARKER,
  ].join('\n');
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function inventoryMarkerPattern(leadingNewline) {
  return new RegExp(
    `${leadingNewline ? '\\n' : ''}## (?:Audited|Observed) (?:Upstream|Source) Inventory\\n+` +
      `${escapeRegExp(BEGIN_MARKER)}[\\s\\S]*?${escapeRegExp(END_MARKER)}`,
  );
}

/** Single source of truth for locating the generated block, shared with the test. */
export function matchGeneratedAttributionSection(docs) {
  return docs.match(inventoryMarkerPattern(false))?.[0];
}

function updateDocs(rootDir, section) {
  const path = join(rootDir, DOCS_PATH);
  const current = readFileSync(path, 'utf8');
  const markerPattern = inventoryMarkerPattern(true);
  const updated = markerPattern.test(current)
    // Function replacement: `section` is generated from manifest text that can
    // contain `$&`/`$'`, which String.replace would otherwise expand.
    ? current.replace(markerPattern, () => `\n${section}`)
    : `${current.trimEnd()}\n\n${section}\n`;
  writeFileSync(path, updated);
}

export function buildSourceAttributionStats({ rootDir = ROOT, validate = true } = {}) {
  const manifest = loadManifest(rootDir);
  if (!validate) return sourceAttributionLedgerStats(manifest);
  return sourceAttributionStats(scanUpstreamHosts(rootDir), manifest);
}

function printStats(stats, log = console.log) {
  log(`source-attribution: ${stats.activeHosts} active hosts across ${stats.providerCount} providers (${stats.structuredHosts} structured/API, ${stats.feedHosts} feed, ${stats.operationalStatusHosts} operational-status; ${stats.reviewNeeded} terms-review)`);
}

function serializeManifest(manifest) {
  const clean = structuredClone(manifest);
  for (const entry of clean.entries ?? []) {
    delete entry._allowlist;
    if (entry?.host === 'www.enecho.meti.go.jp') delete entry.allowlist;
  }
  const json = `${JSON.stringify(clean, null, 2)}\n`;
  // The ANRE row's observed flag shares a line with the scanner allowance.
  // A boolean literal on its own line matches a configured secret value.
  const hostAt = json.indexOf('"host": "www.enecho.meti.go.jp"');
  const needle = '"observed": true,'; // pragma: allowlist secret
  const observedAt = hostAt < 0 ? -1 : json.indexOf(needle, hostAt);
  if (observedAt < 0 || observedAt - hostAt > 500) return json;
  return `${json.slice(0, observedAt)}${needle} "allowlist": "pragma: allowlist secret",${json.slice(observedAt + needle.length)}`;
}

export function checkSourceAttribution(rootDir = ROOT) {
  // Before anything else, because an absent manifest otherwise surfaces as one
  // "missing manifest entry" per host and never names the real cause.
  const manifestPath = join(rootDir, MANIFEST_PATH);
  if (!existsSync(manifestPath)) return { errors: [`${MANIFEST_PATH} is missing; ${REGENERATE_HINT}`] };
  const docsPath = join(rootDir, DOCS_PATH);
  if (!existsSync(docsPath)) return { errors: [`${DOCS_PATH} is missing; ${REGENERATE_HINT}`] };
  const inventory = scanUpstreamHosts(rootDir);
  const previous = loadManifest(rootDir);
  const errors = validateManifest(inventory, previous);
  if (errors.length) return { errors };
  const declarations = scanNamedFeedDeclarations(rootDir);
  const identityErrors = validateFeedBurnerPublisherIdentity(declarations);
  if (identityErrors.length) return { errors: identityErrors };
  // Compare the committed manifest against a rebuild, not against itself. The
  // per-row validation above covers observed hosts; this catches the rest —
  // retired rows, logical entries, and formatting — so --check and --write can
  // no longer disagree about what the committed artifact should contain.
  const rebuilt = serializeManifest(buildManifest(inventory, previous, {
    rootDir,
    declarations,
    geography: loadSourceGeography(rootDir),
  }));
  if (readFileSync(manifestPath, 'utf8') !== rebuilt) {
    return { errors: [`${MANIFEST_PATH} is out of date; ${REGENERATE_HINT}`] };
  }
  const actual = matchGeneratedAttributionSection(readFileSync(docsPath, 'utf8'));
  if (actual !== renderAttributionSection(inventory, previous)) {
    return { errors: [`${DOCS_PATH} is out of date; ${REGENERATE_HINT}`] };
  }
  return { errors: [], stats: sourceAttributionStats(inventory, previous) };
}

function parseRetireHosts(args) {
  const retireHosts = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== '--retire') continue;
    const host = args[index + 1];
    if (!host || host.startsWith('--')) {
      throw new Error('source-attribution: --retire requires a host');
    }
    retireHosts.push(host);
    index += 1;
  }
  return [...new Set(retireHosts)];
}

export function runSourceAttribution({
  rootDir = ROOT,
  args = [],
  log = console.log,
  warn = console.warn,
  reportError = console.error,
} = {}) {
  let retireHosts;
  try {
    retireHosts = parseRetireHosts(args);
  } catch (error) {
    reportError(error.message);
    return 1;
  }
  if (retireHosts.length && !args.includes('--write')) {
    reportError('source-attribution: --retire requires --write');
    return 1;
  }
  if (args.includes('--write')) {
    try {
      const inventory = scanUpstreamHosts(rootDir);
      const previous = loadManifest(rootDir);
      const declarations = scanNamedFeedDeclarations(rootDir);
      const identityErrors = validateFeedBurnerPublisherIdentity(declarations);
      if (identityErrors.length) {
        throw new Error(identityErrors.join('; '));
      }
      const manifest = buildManifest(inventory, previous, {
        retireHosts,
        rootDir,
        declarations,
        geography: loadSourceGeography(rootDir),
      });
      // Render and count before writing anything. Both throw on a manifest row
      // that no longer validates, and a row retired by an earlier run is now kept
      // rather than dropped — so writing first would leave the manifest rewritten,
      // the docs stale, and every rerun repeating it.
      const section = renderAttributionSection(inventory, manifest);
      const stats = sourceAttributionStats(inventory, manifest);
      const serialized = serializeManifest(manifest);
      writeFileSync(join(rootDir, MANIFEST_PATH), serialized);
      updateDocs(rootDir, section);
      const retired = manifest.entries.filter((entry) => entry.observed === false).map((entry) => entry.host);
      const newlyRetired = retired.filter(
        (host) => (previous.entries || []).some((entry) => entry.host === host && entry.observed !== false),
      );
      if (newlyRetired.length) {
        warn(`source-attribution: retired ${newlyRetired.length} host(s): ${newlyRetired.join(', ')}`);
      }
      printStats(stats, log);
    } catch (error) {
      reportError(error.message);
      return 1;
    }
    return 0;
  }
  const { errors, stats } = checkSourceAttribution(rootDir);
  if (errors.length) {
    reportError(`source-attribution: ${errors.length} manifest error(s)`);
    // A single stale scan can fault every row, so cap the listing: an unbounded
    // dump buries the first (and usually only) cause the reader needs.
    for (const error of errors.slice(0, ERROR_PRINT_LIMIT)) reportError(`- ${error}`);
    if (errors.length > ERROR_PRINT_LIMIT) reportError(`- ...and ${errors.length - ERROR_PRINT_LIMIT} more`);
    return 1;
  }
  printStats(stats, log);
  return 0;
}

if (process.argv[1] && process.argv[1].endsWith('scripts/source-attribution.mjs')) {
  process.exitCode = runSourceAttribution({ args: process.argv.slice(2) });
}
