import type {
  ServerContext,
  ListFeedDigestRequest,
  ListFeedDigestResponse,
  CategoryBucket,
  NewsItem as ProtoNewsItem,
  ThreatLevel as ProtoThreatLevel,
  StoryMeta as ProtoStoryMeta,
  StoryPhase as ProtoStoryPhase,
} from '../../../../src/generated/server/worldmonitor/news/v1/service_server';
import { ValidationError } from '../../../../src/generated/server/worldmonitor/news/v1/service_server';
import {
  cachedFetchJsonWithMeta,
  getCachedJson,
  setCachedJson,
  setCachedJsonIfAbsent,
  getCachedJsonBatch,
  getCachedJsonBatchWithStatus,
  type BatchJsonReadOptions,
  type BatchJsonReadResult,
  readCachedJson,
  runRedisPipeline,
  runRedisTransaction,
  REDIS_PIPELINE_TIMEOUT_MS,
} from '../../../_shared/redis';
// @ts-expect-error — JS module, no declaration file
import { captureSilentError } from '../../../../api/_sentry-edge.js';
import { readBoundedResponseBody } from '../../../../api/mcp/bounded-body';
import {
  classifyStaleSnapshot,
  filterRevokedUrls,
  type RevocationRead,
  type StaleReason,
} from './_lastgood';
import {
  beginDigestAttempt,
  completeDigestAttempt,
  deferDigestAttempt,
  publishAcceptedSnapshot,
  publishFailedAttempt,
  readAcceptedSnapshot,
  readRevokedUrlSet,
  recoverFailedAttempt,
  shouldStartDigestAttempt,
  __testing__ as lastGoodStoreTesting,
  type FailedDigestAttempt,
  type LastGoodRead,
} from './_lastgood-store';
import { markNoCacheResponse, setResponseHeader } from '../../../_shared/response-headers';
import { getUsageScope } from '../../../_shared/usage';
import { sha256Hex } from '../../../_shared/hash';
import { CHROME_UA } from '../../../_shared/constants';
import {
  isServerFeedReachableForLanguage,
  orderServerFeedEntries,
  VARIANT_FEEDS,
  INTEL_SOURCES,
  feedHeadlineLanguage,
  SERVER_EDITIONS,
  digestGateProfile,
  type ServerFeed,
} from './_feeds';
import { FUTURE_DATE_TOLERANCE_MS, resolveMaxAgeMs, rssFeedCacheKey, rssFeedCountryCacheKey } from './_rss-cache';
import { classifyByKeyword, hasHistoricalMarker, type ThreatLevel } from './_classifier';
import {
  buildDigestCoverage,
  cachedAttemptFrom,
  classifyFeedAttempt,
  interleaveByCategory,
  resolveTerminalFetchFailure,
  runFeedAttemptBatches,
  summarizeFeedAttempts,
  type FeedFetchAttempt,
} from './_attempts';
import {
  FORECAST_EVIDENCE_KEY,
  FORECAST_EVIDENCE_COVERAGE_KEY,
  FORECAST_EVIDENCE_TTL_S,
  accumulatorPruneBounds,
  advanceForecastEvidenceCoverage,
  buildForecastEvidenceMember,
  buildForecastEvidenceRecordWrite,
  forecastEvidenceLinkHost,
  evidencePruneBounds,
  forecastEvidenceRecordKey,
  isEligibleForecastEvidence,
  parseForecastEvidenceCoverage,
} from '../../../../scripts/_forecast-evidence-archive.mjs';
import { assignStoryIdentity, adoptExistingCanonical } from './dedup.mjs';
import {
  feedPublisherHost,
  isPublisherLink,
  linkHostname,
} from '../../../../shared/publisher-link-gate.js';
import { countryMentionTerms, mentionsCountry, normalizeMentionText } from '../../../../shared/country-mention.js';
import { escapeRegExp } from '../../../../shared/country-headline-match';
import COUNTRY_REGIONS from '../../../../scripts/shared/iso2-to-region.json';
import { newsPublisherCoverageKey, newsPublisherReprintsKey, stripAttributionSuffix } from '../../../../shared/story-identity.js';
// @ts-expect-error — JS module, no declaration file
import { STORY_ALIAS_PUBLISH_SCRIPT } from '../../../../shared/story-alias-publish-script.mjs';
import { RSS_FEED_FAILURE_RENEW_SCRIPT, RSS_FEED_RENEW_SCRIPT } from '../../../../shared/rss-feed-renew-script.mjs';
import { classifyOpinion } from '../../../_shared/opinion-classifier.js';
import { classifyFeelGood } from '../../../_shared/feelgood-classifier.js';
import { classifyEphemeralLiveCoverage } from '../../../../shared/ephemeral-live-classifier.js';
import { isNonEventAlertHeadline } from '../../../../shared/non-event-alert.js';
import { deriveCoreStoryPhase } from '../../../../shared/story-phase.js';
import { buildTickerDictionary, extractTickers } from '../../../../shared/ticker-extract.js';
import stocksData from '../../../../shared/stocks.json';
import { buildClassifyCacheKey, isValidClassifyHit } from '../../intelligence/v1/_shared';
import { SOURCE_TIERS, declaredSourceTier, declaredSourceTierKey, getSourceTier } from '../../../_shared/source-tiers';
import countryNewsOptIns from '../../../../shared/country-news-opt-ins.json';
import {
  capUncorroboratedLocalOptInScore,
  createLocalOptInSourceSet,
  effectiveImportanceTier,
} from '../../../../shared/country-opt-in-alert-cap.js';
import {
  getSourcePropagandaRisk,
  hasReviewedPropagandaRisk,
} from '../../../../shared/source-provenance';
import { computeCredibilityScore } from '../../../../shared/news-credibility.js';
import {
  STORY_CORROBORATION_FIELD,
  STORY_LABEL_FIELD,
  countLabels,
  encodeStoryCorroboration,
  encodeStoryLabel,
  keepUnrecordedLabels,
  labelChangeFor,
  labelCountsCommand,
  recordLabelChanges,
  storyLabel,
  type LabelChange,
  type LabelCounts,
  type StoryLabel,
} from '../../../_shared/label-history';
import {
  STORY_TRACK_KEY,
  STORY_SOURCES_KEY,
  STORY_PEAK_KEY,
  STORY_ALIAS_KEY,
  STORY_ALIAS_PUBLICATION_LOCK_KEY,
  DIGEST_ACCUMULATOR_KEY,
  STORY_TTL,
  DIGEST_ACCUMULATOR_TTL,
} from '../../../_shared/cache-keys';
import { getRelayBaseUrl, getRelayHeaders } from '../../../_shared/relay';
import { writeHeadlineHistory } from './_headline-history';
import diplomacyKeywordsData from '../../../../scripts/shared/diplomacy-keywords.json';
import { normalizeFeedDateZone } from '../../../../shared/feed-date-zone.js';
import { NEWS_LANGUAGES } from '../../../../src/shared/public-rpc-cache';
// #6428: entity corroboration must count publishers, not feed labels.
import {
  MIN_CORROBORATING_PUBLISHERS,
  PUBLISHER_FAMILIES,
  PUBLISHER_FAMILY_DOMAIN_TABLE,
  WIRE_FAMILIES,
  publisherFamilyFor,
  publisherFamilyForItem,
} from '../../../../shared/publisher-families.js';
import { detectSyndication } from '../../../../shared/syndication.js';
import { wireAwareFamilyFor } from '../../../../shared/wire-reprints.js';

const RSS_ACCEPT = 'application/rss+xml, application/xml, text/xml, */*';

export const VALID_VARIANTS = new Set<string>(SERVER_EDITIONS);
// The one digest language set, shared with the gateway's public-shape
// classifier so a CDN-shielded `?lang=xx&public=1` shape and the handler can
// never disagree. Anything outside it is a 400 (#8360).
const DIGEST_LANGUAGES = NEWS_LANGUAGES;
const DEFAULT_DIGEST_LANG = 'en';
const ISOLATE_FALLBACK_MAX_KEYS = 50;
const fallbackDigestCache = new Map<string, { data: ListFeedDigestResponse; ts: number }>();

/**
 * Move an entry to the back of the insertion order so it counts as recently
 * used. Map has no reorder primitive, so delete + re-set is the idiom.
 *
 * #8385 review: recency used to be bumped only when a digest was REBUILT, not
 * when one was served from this tier. `full:en` is the hottest key and the one
 * degraded serving depends on, but it is rebuilt rarely — so it drifted to the
 * front of the order and was evicted first, while being read on every request.
 */
function touchIsolateEntry(key: string): void {
  const entry = fallbackDigestCache.get(key);
  if (!entry) return;
  fallbackDigestCache.delete(key);
  fallbackDigestCache.set(key, entry);
}

/**
 * Evict the least-recently-used entry, never the default-language shard.
 *
 * #8385 review: the cap (50) is below the legitimate key space — VALID_VARIANTS
 * x DIGEST_LANGUAGES is 135 — so ordinary multi-locale traffic, not just
 * abuse, can cycle past it. Pinning `<variant>:en` costs one slot per variant
 * and keeps the shard every degraded serve falls back to, which is the whole
 * point of this tier. Raising the cap to 135 instead would mean ~17MB of 126KB
 * snapshots resident per isolate.
 */
function evictOldestIsolateEntry(): void {
  for (const key of fallbackDigestCache.keys()) {
    if (key.endsWith(`:${DEFAULT_DIGEST_LANG}`)) continue;
    fallbackDigestCache.delete(key);
    return;
  }
  // Every resident entry is a pinned default-lang shard: drop the oldest so the
  // cache still cannot grow without bound.
  const oldest = fallbackDigestCache.keys().next();
  if (!oldest.done) fallbackDigestCache.delete(oldest.value);
}
const ITEMS_PER_FEED = 5;
// Full-variant entries kept past the dashboard cap, for country headlines and
// /verify claim search. A Google News site: feed returns up to 100 entries and
// a wire publishes fast: on 2026-10-17 AP's first 30 covered 6.6 hours, and
// stories Google News World led with sat at AP entries 61, 92 and 95. Keeping
// the whole feed grows the pool from about 4,400 to 8,300 headlines.
const COUNTRY_ITEMS_PER_FEED = 100;
// Beyond-cap fresh (<= ALERT_POOL_WINDOW_MS) items retained per English feed
// for the alert pool (#11492), decoupling breaking-wire alert ingestion from
// the dashboard's ITEMS_PER_FEED=5 UI cap while bounding per-feed cache size.
const ALERT_OVERFLOW_MAX_PER_FEED = 50;
const MAX_ITEMS_PER_CATEGORY = 20;

// Broad policy searches also return shopping deals and unrelated agency
// reports. The AI Policy and Regulation panel keeps headlines about a digital
// subject or a policy action, and never consumer offers.
const DIGITAL_SUBJECT_RE = /\b(?:ai|artificial intelligence|tech|digital|data|privacy|cyber\w*|online|internet|platforms?|apps?|software|algorithm\w*|chips?|semiconductors?|google|apple|amazon|meta|microsoft|nvidia|openai|anthropic|tiktok|social media|gdpr|telecom\w*|encryption|deepfakes?|chatbots?|bots?|crypto\w*|e-commerce|adtech|robot\w*|drones?)\b/i;
const POLICY_ACTION_RE = /\b(?:regulat\w*|laws?|acts?|bills?|rules?|ruling|bans?|antitrust|monopoly|competition|courts?|judge|lawsuit|sues?|sued|fines?|fined|probes?|investigat\w*|polic(?:y|ies)|compliance|guidelines?|legislat\w*|congress\w*|parliament|senate|lawmakers?|governance|enforcement|oversight|executive order|white house|government|national security|consultation|copyright|export controls?|sanctions?|watchdog|regulators?)\b/i;
const CONSUMER_OFFER_RE = /\b(?:(?:best|top|early|holiday|daily|weekend) deals|deals? of the (?:day|week)|discounts?|coupons?|promo codes?|black friday|cyber monday|prime day|on sale\b|lowest[- ]price[sd]?\b|save up to|deals?:)|\$\d[\d,.]*\s+off\b|\b\d+% off\b/i;

// Google News searches match words anywhere on the page, so a site: search
// for one desk returns that publisher's unrelated stories (#11266). Headlines
// from those searches must name the panel's subject. Direct publisher feeds
// are left alone: what a crypto outlet chooses to publish is editorial.
const CENTRAL_BANK_TOPIC_RE = /\b(?:central banks?|monetary|interest rates?|rates? (?:hikes?|cuts?|decisions?|holds?|path|outlook|expectations|bets)|(?:hike|hikes|hiking|raise|raises|raising|cut|cuts|cutting|hold|holds|holding) (?:interest )?rates|inflation|disinflation|deflation|tightening|easing|stimulus|liquidity|reserves?|yield curve|bond[- ]buying|quantitative|balance sheet|policymakers?|policy committee|fpc|mpc|fomc|governor|fed|federal reserve|ecb|lagarde|boe|bank of england|bailey|boj|bank of japan|ueda|pboc|people'?s bank of china|yuan fix|reference rate|(?:loan prime|lending|benchmark) rates?|lpr|rbi|reserve bank|bank of canada|boc|bank of korea|bok|snb|swiss national bank|riksbank|norges bank|banxico|bundesbank)\b/i;
const ENERGY_TOPIC_RE = /\b(?:energ(?:y|ies|i)|oil|oilfields?|crude|brent|wti|opec\+?|barrels?|bpd|petro\w*|ethanol|gas|natural gas|f?lng|lpg|henry hub|ttf|jkm|gasoline|diesel|fuels?|jet fuel|refiner(?:y|ies)|pipelines?|drilling|rigs?|shale|fracking|offshore|upstream|downstream|flaring|tankers?|hormuz|suez|bab el-mandeb|nord stream|druzhba|turkstream|power of siberia|power|electricity|grids?|blackouts?|utilit(?:y|ies)|nuclear|uranium|reactors?|iaea|coal|solar|wind|renewables?|hydrogen|batter(?:y|ies)|emissions|carbon|climate|mining|mines?|miners?|minerals?|metals?|copper|nickel|iron ore|lithium|cobalt|rare[- ]earths?|electric vehicles?|evs?|aramco|exxon\w*|chevron|conocophillips|equinor|gazprom|rosneft|enbridge|suncor|eia|iea)\b/i;
const COMMODITY_TOPIC_RE = /\b(?:commodit(?:y|ies)|metals?|mining|miners?|mines?|smelt\w*|ore|iron ore|steel|gold|silver|platinum|palladium|bullion|copper|alumin(?:um|ium)|zinc|nickel|tin|lithium|cobalt|spodumene|rare[- ]earths?|critical minerals|minerals|uranium|nuclear|rhodium|lme|comex|futures|oil|crude|brent|wti|opec\+?|barrels?|bpd|exxon\w*|gas|lng|lpg|henry hub|ttf|jkm|coal|\w*fuels?|diesel|ulsd|gasoline|petro\w*|chemicals?|sulfur|cement|refiner(?:y|ies)|pipelines?|energy|platts|wheat|corn|soybeans?|grains?|sugar|coffee|cocoa|cotton|cattle|livestock|fertili[sz]ers?|potash|palm oil|hormuz|shipping|freight|tankers?)\b/i;
const CRYPTO_TOPIC_RE = /\b(?:crypto\w*|bitcoin|btc|ether(?:eum)?|eth|blockchains?|stablecoins?|tokens?|tokeni[sz]\w*|defi|decentrali[sz]ed finance|dex(?:es)?|(?:re)?staking|mainnet|testnet|layer[- ]?2|rollups?|validators?|nfts?|non-fungible|web3|onchain|on-chain|altcoins?|memecoins?|coins?|binance|coinbase|kraken|okx|bybit|tether|usdt|usdc|circle|solana|xrp|ripple|dogecoin|cardano|uniswap|aave|chainlink|grayscale|saylor|satoshi|wallets?|digital assets?|cbdcs?|hashrate|halving|airdrops?|dao|prediction markets?|polymarket|kalshi)\b/i;
const PRECIOUS_METALS_TOPIC_RE = /\b(?:gold|silver|platinum|palladium|rhodium|precious metals?|bullion|xau\w*|xag\w*|xpt\w*|xpd\w*|lbma|comex|gld|slv|ounces?|oz|jewel(?:le)?ry)\b/i;

// A funding headline names a financing instrument and an event or amount.
// "Raised" alone also matches dividends, guidance, charity drives and
// people raised somewhere; "venture capital" alone matches guides.
const FUNDING_SUBJECT_RE = /\b(?:fund(?:ing|raise)|financing|round|series [a-h]\b|(?:pre-)?seed|angel|venture|vc|backers?|backed|valuation|ipos?|s-1|safes?|\d[\d,.]*\s*(?:m|mn|mln|million|b|bn|billion)\s+raise)\b/i;
const FUNDING_EVENT_RE = /\b(?:rais(?:es|ed|ing)|secures?|secured|lands?|landed|closes?|closed|bags?|nabs?|snags?|expands?|extends?|leads?|led|co-leads?|joins?|backs?|adds?|seeks?|eyes|launch(?:es)?|launched|announces?|ipos?|s-1|filings?)\b|(?:[$€£¥₹]|\b(?:us\$|usd|eur|gbp|rs\.?|inr)\s?)\d|\b\d[\d,.]*\s*(?:k|m|mn|mln|million|b|bn|billion|cr|crore)\b/i;
const FUNDING_RAISE_AMOUNT_RE = /\b(?:rais(?:e|es|ed|ing)|secures?|secured|closes?|closed|lands?|landed|bags?|nabs?)\s+(?:(?:a|an|over|nearly|about|almost|more than|up to)\s+)?(?:[$€£¥₹]|(?:us\$|usd|eur|gbp|rs\.?|inr)\s?)?\d[\d,.]*\s*(?:m|mn|mln|million|b|bn|billion|cr|crore)\b/i;
const FUNDING_CHARITY_RE = /\b(?:donors?|donations?|donat(?:e|es|ed|ing)|charit(?:y|ies|able)|shelter|fundraiser|scholarships?|bail|gofundme)\b/i;
const FUNDING_STAGE_RE = /\b(?:series [a-h]|pre-seed|ipos?|s-1|valuation)\b/i;
const FUNDING_GUIDE_RE = /\b(?:guides?|explained|explainer|lessons|how to|need to know|tips|to watch|in review|preferreds?)\b/i;
// Tom's Hardware also publishes crime, policy and software stories, and its
// whole feed lands in the hardware panel.
const HARDWARE_TOPIC_RE = /\b(?:hardware|cpus?|gpus?|graphics(?: cards?)?|video cards?|processors?|chips?|chipsets?|chipmakers?|semiconductors?|silicon|wafers?|fabs?|foundry|tsmc|intel|amd|nvidia|qualcomm|micron|sk hynix|samsung|apple silicon|m\d|radeon|geforce|rtx|ryzen|core ultra|xeon|epyc|threadripper|memory|ram|dram|ddr\d|hbm|ssds?|hdds?|nvme|storage|hard drives?|motherboards?|pcs?|desktops?|laptops?|macbooks?|imacs?|mac mini|chromebooks?|tablets?|ipads?|monitors?|displays?|oled|keyboards?|mice|mouse|peripherals?|routers?|wi-fi|ethernet|raspberry pi|arduino|3d print(?:ers?|ing)|tool changers?|coolers?|cooling|psus?|power supply|consoles?|ps5|xbox|switch 2|handhelds?|steam deck|benchmarks?|overclock\w*|servers?|datacenters?|data centers?|supercomputers?|quantum computers?)\b/i;

// The regional panels assign stories by feed, so a wire's site: search
// ("Reuters — Jordan", "AP — Montenegro") and a keyword search bring in the
// wire's world desk: a Hezbollah story reached the Latin America panel through
// Reuters LatAm (#11898). Their headlines must name a country of the panel's
// region or one of the region's places, institutions and leaders. A search of a
// regional publisher's own site is editorial, like a direct feed: La Hora's
// headlines rarely name Guatemala. The US panel stays ungated: its one wire
// search asks for US stories, and those rarely name the country.
const REGION_GATED_SITE_HOSTS: ReadonlySet<string> = new Set(['reuters.com', 'apnews.com', 'bbc.com', 'theguardian.com', 'aljazeera.com']);

type RegionGateSpec = {
  /** Display regions of scripts/shared/iso2-to-region.json. */
  regions: readonly string[];
  /** Countries and territories the panel covers outside those regions. */
  extraCountries: readonly string[];
  /** Matched on normalizeMentionText output: lowercase, no diacritics, punctuation as spaces. */
  places: RegExp;
  /** Matched as written, diacritics stripped, so "Petro" is not "PetroChina" or "petrol".
   *  A name that starts lowercase also lists its sentence-initial form. */
  leaders: RegExp;
};

const placeTerms = (terms: string) => new RegExp(`(?:^|[^a-z0-9])(?:${terms})(?=$|[^a-z0-9])`);
const leaderTerms = (terms: string) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${terms})(?![\\p{L}\\p{N}])`, 'u');

// Wire searches return US stories about Georgia even when the query names a
// different country. For the Europe panel, require evidence of the country.
const GEORGIA_COUNTRY_CONTEXT = countryMentionTerms('GE').coTerms?.map(term => placeTerms(escapeRegExp(term))) ?? [];

const REGION_GATES: Readonly<Record<string, RegionGateSpec>> = {
  latam: {
    regions: ['latam'],
    // Mexico is filed under North America; French, Dutch and British territories are missing.
    extraCountries: ['MX', 'GF', 'GP', 'MQ', 'BQ', 'AI', 'MS', 'FK'],
    // "Amazon" alone is also the company. countryMentionTerms has no "Dominican":
    // it cannot tell Dominica from the Dominican Republic, and both are here.
    places: placeTerms('latin america(?:ns?)?|latinoamerica|south america(?:ns?)?|central america(?:ns?)?|caribbean|mercosu[rl]|celac|caricom|amazon (?:rainforest|basin|river|region|forest|fires|wildfires|tribes?|deforestation)|in the amazon|amazonia|amazonas|amazonian|andes|andean|patagonia|ancient maya|maya (?:sites?|ruins?|tombs?|cooking|culture)|mayan|argentines|dominicans?|falklands|malvinas|darien gap|fidel castro|raul castro|hugo chavez|havana|caracas|bogota|medellin|buenos aires|sao paulo|rio de janeiro|brasilia|lima|quito|guayaquil|la paz|asuncion|montevideo|port au prince|santo domingo|tegucigalpa|managua|san salvador|bridgetown|port of spain|paramaribo|monterrey|guadalajara|tijuana|ciudad juarez|cancun|acapulco|sinaloa|culiacan|michoacan|jalisco|chihuahua|tamaulipas|sonora|oaxaca|chiapas|veracruz|petrobras|pemex|pdvsa|ecopetrol|ypf|codelco|embraer|banxico|copom|i?bovespa|tren de aragua|cjng|ms 13|barrio 18|farc|conmebol'),
    leaders: leaderTerms('Lula|Bolsonaro|Sheinbaum|Lopez Obrador|AMLO|Milei|Maduro|Chavismo|Chavistas?|Petro|Bukele|Boric|Noboa|Diaz[- ]Canel|Arevalo'),
  },
  africa: {
    regions: ['sub-saharan-africa'],
    // North Africa is filed under the Middle East and North Africa; the islands under no region.
    extraCountries: ['DZ', 'EG', 'LY', 'MA', 'TN', 'EH', 'RE', 'YT', 'SH'],
    // "Al-Sahel" can refer to the Kuwaiti football club.
    places: placeTerms('africa|africans?|(?<!new )guineans?|afrika|afirka|congo|congolese|rdc|ebola|bundibugyo|niger delta|springboks|africa cup|cup of nations|dangote|sandton|kony|sub saharan|(?<!al )sahel|sahara|saharan|horn of africa|great lakes region|darfur|kordofan|el fasher|tigray|amhara|oromia|kivu|goma|ituri|m23|rapid support forces|wagner group|africa corps|al shabaab|boko haram|iswap|jnim|ecowas|african union|sadc|lake chad|zanzibar|somaliland|puntland|lagos|abuja|kano|nairobi|mombasa|addis ababa|johannesburg|cape town|pretoria|durban|soweto|kinshasa|khartoum|port sudan|omdurman|juba|mogadishu|accra|dakar|bamako|timbuktu|ouagadougou|niamey|n ?djamena|luanda|harare|lusaka|kampala|kigali|bujumbura|dodoma|dar es salaam|maputo|lilongwe|windhoek|gaborone|antananarivo|freetown|monrovia|conakry|bissau|banjul|abidjan|yamoussoukro|lome|cotonou|porto novo|yaounde|douala|libreville|malabo|bangui|brazzaville|asmara|djibouti|nouakchott|anc'),
    leaders: leaderTerms('Ramaphosa|Zuma|Malema|Tinubu|Ruto|Odinga|Museveni|Bobi Wine|Kagame|Tshisekedi|Kabila|Abiy|Traore|Goita|Tiani|Burhan|Dagalo|Hemedti|Mnangagwa|Hichilema|Lourenco|Faye|Sonko|Ouattara|Mahama|Deby|Touadera|Biya|Hassan Sheikh|Afwerki|Suluhu|Samia|Daniel Chapo|Boko|Tebboune'),
  },
  middleeast: {
    regions: ['mena'],
    extraCountries: [],
    places: placeTerms('middle east(?:ern)?|mideast|persian gulf|arabian gulf|gulf(?! coast| of (?:mexico|america|alaska|guinea|thailand|california|finland|bothnia|riga|maine|st lawrence|saint lawrence|tonkin|carpentaria|panama|honduras|venezuela|trieste|naples|corinth|biscay))|gcc|arab(?:s|ian|ia)?|levant|gaza|gazans?|bethlehem|giza|luxor|west bank|jerusalem|tel aviv|haifa|golan|rafah|khan younis|hamas|hezbollah|houthis?|idf|irgc|opec|red sea|strait of hormuz|hormuz|kurds|kurdish|kurdistan|isis|islamic state|riyadh|jeddah|neom|dubai|abu dhabi|doha|tehran|isfahan|natanz|fordow|baghdad|basra|mosul|erbil|damascus|aleppo|idlib|beirut|amman|cairo|suez|sinai|tripoli|benghazi|algiers|tunis|rabat|casablanca|sanaa|aden|hodeidah|muscat|manama|kuwait city|mecca|medina|hajj|aramco|adnoc'),
    leaders: leaderTerms('Gaddafi|Arafat|Ahmadinejad|Netanyahu|Khamenei|Pezeshkian|Araghchi|MBS|Mohammed bin Salman|[Bb]in Zayed|King Abdullah|Erdogan|Sisi|Assad|Sharaa|Abbas|Haftar|Dbeibah|Tebboune|Sudani|Aoun|Salam|Nasrallah|Qassem|Sinwar'),
  },
  asia: {
    regions: ['east-asia', 'south-asia'],
    // Central Asia is filed under Europe and Central Asia.
    extraCountries: ['KZ', 'KG', 'TJ', 'TM', 'UZ'],
    places: placeTerms('asia|asian?s?|koreans?|asia pacific|indo pacific|pacific islands?|pacific island(?:ers?|nations?)|pacific nations?|pacific leaders|south pacific|melanesia|micronesia|polynesia|asean|apec|south china sea|east china sea|taiwan strait|himalaya(?:n|s)?|kashmir|ladakh|tibet(?:an)?|xinjiang|uyghurs?|beijing|shanghai|shenzhen|guangzhou|wuhan|tokyo|osaka|okinawa|seoul|pyongyang|taipei|delhi|new delhi|mumbai|kolkata|chennai|bengaluru|bangalore|manipur|bangkok|manila|jakarta|bali|papua|hanoi|ho chi minh city|kuala lumpur|sabah|sarawak|yangon|rangoon|naypyitaw|rakhine|dhaka|kathmandu|colombo|islamabad|kabul|karachi|lahore|balochistan|khyber|ulaanbaatar|vientiane|phnom penh|dili|port moresby|bougainville|suva|apia|nuku ?alofa|honiara|majuro|funafuti|tarawa|pohnpei|chuuk|yap|kosrae|port vila|koror|sydney|melbourne|canberra|brisbane|bondi|auckland|phuket|taliban|rohingya|pla|ccp|yen|yuan|rupee|rbi|boj|tsmc|sk hynix|diwali|nikkei|sensex|nifty|kospi'),
    leaders: leaderTerms('Xi|Xi Jinping|Li Qiang|Modi|Jaishankar|Kim Jong Un|Kim Yo Jong|Ishiba|Takaichi|Kishida|Lee Jae[- ]?[Mm]yung|Yoon|Lai Ching-te|Ferdinand Marcos|Bongbong Marcos|Duterte|Prabowo|Anwar|Min Aung Hlaing|Hun Manet|Hun Sen|Albanese|Luxon|Shehbaz|Sharif|Imran Khan|Munir|Yunus|Hasina|Dissanayake|Sharma Oli|KP Oli|Tokayev|Mirziyoyev'),
  },
  europe: {
    regions: ['europe'],
    // Turkey is filed under the Middle East and North Africa.
    extraCountries: ['TR'],
    places: placeTerms('europe|europeans?|england|english|scotland|scottish|(?<!new south )wales|welsh|northern ireland|north macedonian|macedonian|st peter s|sistine|eiffel|valencia|seville|tenerife|canary islands|marseille|lyon|piraeus|eu|european union|european commission|european parliament|eurozone|euro zone|ecb|nato|brussels|strasbourg|kremlin|balkans?|baltics?|nordics?|scandinavia(?:n|ns)?|schengen|caucasus|pope|popes|papal|conclave|crimea|donbas|donetsk|luhansk|kharkiv|kyiv|kiev|odesa|odessa|zaporizhzhia|kherson|moscow|st petersburg|kaliningrad|london|paris|berlin|munich|frankfurt|rome|milan|madrid|barcelona|catalonia|lisbon|athens|warsaw|prague|budapest|vienna|bucharest|sofia|belgrade|zagreb|copenhagen|stockholm|oslo|helsinki|reykjavik|tallinn|riga|vilnius|dublin|amsterdam|the hague|minsk|chisinau|transnistria|tbilisi|yerevan|baku|nagorno karabakh|podgorica|skopje|tirana|sarajevo|pristina|valletta|nicosia|andorra la vella|vaduz|bundestag|bundesbank|dax|ftse|cac 40|euro'),
    leaders: leaderTerms('Putin|Zelensky|Zelenskiy|Zelenskyy|Macron|Merz|Scholz|Starmer|Farage|Meloni|Pedro Sanchez|Tusk|Nawrocki|Orban|Fico|Vucic|[Vv]on der Leyen|Lagarde|Kallas|Antonio Costa|Rutte|Lukashenko|Erdogan|Frederiksen|Montenegro|Mitsotakis|Le Pen|Bardella|Pope Leo'),
  },
};

type CompiledRegion = { terms: ReturnType<typeof countryMentionTerms>[]; names: RegExp; demonyms: RegExp };

// mentionsCountry compiles its patterns on every call, and most headlines these
// searches return name no country of the region. Any name or demonym it can
// match is in one of the two prefilters (its exclusions only remove matches),
// so a headline neither matches is rejected without the loop. Built on first
// use: countryMentionTerms costs a few milliseconds per region.
function compileRegion(spec: RegionGateSpec): CompiledRegion {
  const codes = [
    ...Object.entries(COUNTRY_REGIONS as Record<string, string>).filter(([, region]) => spec.regions.includes(region)).map(([code]) => code),
    ...spec.extraCountries,
  ];
  const terms = codes.map(code => countryMentionTerms(code));
  const alternation = (values: string[]) => values.map(escapeRegExp).join('|');
  return {
    terms,
    names: new RegExp(`(?:^|[^a-z0-9])(?:${alternation(terms.flatMap(t => t.names))})(?=$|[^a-z0-9])`),
    demonyms: new RegExp(`(?:^|[^A-Za-z0-9])(?:${alternation(terms.flatMap(t => t.demonyms))})(?=$|[^A-Za-z0-9])`),
  };
}

function namesRegion(spec: RegionGateSpec): (headline: string) => boolean {
  let compiled: CompiledRegion | undefined;
  return (headline) => {
    const normalized = normalizeMentionText(headline);
    if (spec.places.test(normalized)) return true;
    if (spec.leaders.test(headline.normalize('NFKD').replace(/\p{Diacritic}/gu, ''))) return true;
    compiled ??= compileRegion(spec);
    if (!compiled.names.test(normalized) && !compiled.demonyms.test(headline)) return false;
    return compiled.terms.some(terms =>
      (terms.code !== 'GE' || GEORGIA_COUNTRY_CONTEXT.some(pattern => pattern.test(normalized)))
      && mentionsCountry(headline, terms));
  };
}

function searchSiteHosts(feedUrl: string): string[] {
  const query = new URL(feedUrl).searchParams.get('q') ?? '';
  return [...query.matchAll(/(?:^|[\s(])site:(\S+)/gi)]
    .map(match => match[1]!.toLowerCase().replace(/^www\./, '').split('/')[0]!);
}

// A keyword search for a regional publisher's own name returns that publisher,
// like a search of its site: Thai PBS headlines rarely name Thailand.
const REGIONAL_PUBLISHER_NAME_QUERY_RE = /^thai pbs\b/i;

function isRegionGatedSearch(feedUrl: string): boolean {
  if (!isGoogleNewsSearch(feedUrl)) return false;
  const hosts = searchSiteHosts(feedUrl);
  if (hosts.length === 0) return !REGIONAL_PUBLISHER_NAME_QUERY_RE.test(new URL(feedUrl).searchParams.get('q') ?? '');
  return hosts.every(host => REGION_GATED_SITE_HOSTS.has(host));
}

type CategoryGate = { eligible: (headline: string) => boolean; appliesTo?: (feedUrl: string) => boolean };
const searchTopicGate = (topic: RegExp): CategoryGate => ({ eligible: (headline) => topic.test(headline), appliesTo: isGoogleNewsSearch });

const CATEGORY_ELIGIBILITY: Readonly<Record<string, CategoryGate>> = {
  policy: { eligible: (title) => POLICY_ACTION_RE.test(title) || (DIGITAL_SUBJECT_RE.test(title) && !CONSUMER_OFFER_RE.test(title)) },
  centralbanks: searchTopicGate(CENTRAL_BANK_TOPIC_RE),
  energy: searchTopicGate(ENERGY_TOPIC_RE),
  'commodity-news': searchTopicGate(COMMODITY_TOPIC_RE),
  crypto: searchTopicGate(CRYPTO_TOPIC_RE),
  'gold-silver': searchTopicGate(PRECIOUS_METALS_TOPIC_RE),
  funding: {
    eligible: (headline) => !FUNDING_GUIDE_RE.test(headline)
      && (!FUNDING_CHARITY_RE.test(headline) || FUNDING_STAGE_RE.test(headline))
      && ((FUNDING_SUBJECT_RE.test(headline) && FUNDING_EVENT_RE.test(headline))
        || FUNDING_RAISE_AMOUNT_RE.test(headline)),
    appliesTo: isGoogleNewsSearch,
  },
  ...Object.fromEntries(Object.entries(REGION_GATES).map(([category, spec]) => [category, { eligible: namesRegion(spec), appliesTo: isRegionGatedSearch }])),
  hardware: {
    eligible: (headline) => HARDWARE_TOPIC_RE.test(headline),
    appliesTo: (feedUrl) => feedPublisherHost(feedUrl) === 'tomshardware.com',
  },
};

function isCategoryEligible(category: string, title: string, originPublisher = ''): boolean {
  return CATEGORY_ELIGIBILITY[category]?.eligible(headlineWithoutAttribution(title, originPublisher)) ?? true;
}

function isGoogleNewsSearch(feedUrl: string): boolean {
  try {
    const parsed = new URL(feedUrl);
    return parsed.hostname === 'news.google.com' && parsed.pathname.startsWith('/rss/search');
  } catch {
    return false;
  }
}

// Applied while parsing, before the per-feed cap, so a rejected headline
// neither takes a feed slot nor reaches the cached rows list-source-items reads.
// Parsing is shared by every category that lists the URL, so a headline stays
// when any of them accepts it, and a URL that also feeds an ungated category
// is not gated at all.
const FEED_ELIGIBILITY_CATEGORIES: ReadonlyMap<string, readonly string[]> = (() => {
  const byUrl = new Map<string, Set<string> | null>();
  for (const byCategory of Object.values(VARIANT_FEEDS)) {
    for (const [category, feeds] of Object.entries(byCategory)) {
      const gate = CATEGORY_ELIGIBILITY[category];
      for (const feed of feeds) {
        const prior = byUrl.get(feed.url);
        if (!gate || (gate.appliesTo && !gate.appliesTo(feed.url))) byUrl.set(feed.url, null);
        else if (prior !== null) byUrl.set(feed.url, (prior ?? new Set()).add(category));
      }
    }
  }
  return new Map([...byUrl].flatMap(([url, categories]) => (categories ? [[url, [...categories]] as const] : [])));
})();

// Bump this when regional rules change so cached rows are checked under the
// new rules before they can be served or renewed with a 304.
const REGIONAL_ELIGIBILITY_VERSION = 1;

function regionalEligibilityVersion(feedUrl: string): number | undefined {
  if (FEED_ELIGIBILITY_CATEGORIES.get(feedUrl)?.some(category => Object.prototype.hasOwnProperty.call(REGION_GATES, category))) {
    return REGIONAL_ELIGIBILITY_VERSION;
  }
  return undefined;
}

const FEED_CAP_LEDGER_TOP = 20;

// #10976: the feeds that lost the most items to ITEMS_PER_FEED, so a missed
// story can be traced to the feed whose cap dropped it.
function topFeedCapDrops(drops: Map<string, number>): Record<string, number> {
  return Object.fromEntries([...drops].sort((a, b) => b[1] - a[1]).slice(0, FEED_CAP_LEDGER_TOP));
}
const FEED_TIMEOUT_MS = 8_000;
// Vercel Edge functions have a 25s initial-response ceiling. The digest
// must fail closed to the warmed in-isolate fallback before the platform does.
const VERCEL_INITIAL_RESPONSE_LIMIT_MS = 25_000;
const DIGEST_RESPONSE_TIMEOUT_MS = 14_000;
const POST_FETCH_HEADROOM_MS = 15_000;
const RESPONSE_GUARD_BAND_MS = 3_000;
const RESPONSE_DEADLINE_MS = VERCEL_INITIAL_RESPONSE_LIMIT_MS - RESPONSE_GUARD_BAND_MS;
const OVERALL_DEADLINE_MS = VERCEL_INITIAL_RESPONSE_LIMIT_MS - POST_FETCH_HEADROOM_MS;
// Cap the initial MGET feed-cache prefetch well below OVERALL_DEADLINE_MS (10s)
// so a Redis stall leaves >= 7s for runFeedAttemptBatches to consume any hits
// that landed and fall back to live RSS fetches.
const DIGEST_PREFETCH_TIMEOUT_MS = 3_000;
// The MGET feed-cache prefetch (#11715) is off unless DIGEST_FEED_PREFETCH=1.
// From its first deploy on 2026-12-12, Vercel workers died during full-variant
// builds and kept refusing news, military and natural-events requests. With it
// off, each feed reads its own cache key, as it did before that deploy.
function digestFeedPrefetchEnabled(): boolean {
  return process.env.DIGEST_FEED_PREFETCH === '1';
}
// Require at least 1s of remaining feed-collection budget before granting an
// isolate build slot so a queued request never starts with zero feed budget
// (which would abort every feed attempt and misrecord slot starvation as
// 'empty-rebuild') or outlive cachedFetchJsonWithMeta's enclosing timeout.
const MIN_QUEUED_FEED_BUDGET_MS = 1_000;
const BATCH_CONCURRENCY = 20;
const MAX_REDIS_PIPELINE_COMMANDS = 1000;
const STORY_BATCH_SIZE = 80; // bounds per-story work; command chunks enforce the hard cap
// #4925 item 1: canonical adoption reads two commands per member hash
// (alias GET + track HMGET), so the hash budget is half the command budget.
const ADOPTION_BATCH_SIZE = 400;
// Keep adoption inside the cold digest response budget, with the same guard
// band reserved for final assembly and cache writes.
const ADOPTION_DEADLINE_MS = DIGEST_RESPONSE_TIMEOUT_MS - RESPONSE_GUARD_BAND_MS;
// #7084: latest wall-clock point at which the best-effort snapshot publish may
// still start. Derivation: 25s platform ceiling - 3s guard band - the
// publish's own worst case (one 5s EVAL pipeline timeout).
const PUBLISH_DEADLINE_CUTOFF_MS =
  VERCEL_INITIAL_RESPONSE_LIMIT_MS - RESPONSE_GUARD_BAND_MS - 5_000;

async function settleBeforeDeadline<T>(
  promise: Promise<T>,
  deadlineAt: number,
  fallback: T,
): Promise<T> {
  const remainingMs = deadlineAt - Date.now();
  // Past the deadline nothing is waited on, but a promise that already
  // fulfilled still answers: its reaction runs before the resolved fallback's.
  // A rejection answers with the fallback, as an expired deadline always did.
  if (remainingMs <= 0) return Promise.race([promise, Promise.resolve(fallback)]).catch(() => fallback);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), remainingMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function finishSuccessfulDigestAttempt(
  variant: string,
  lang: string,
  slot: ReturnType<typeof beginDigestAttempt>,
): null {
  completeDigestAttempt(variant, lang, slot);
  // Publication remains inside the shared in-flight promise. Clear the build
  // identity before that phase starts so an outer response timeout cannot
  // relabel a completed build as `build-error` and overwrite its canonical
  // publication with a negative sentinel.
  return null;
}

type DigestFeedEntry = { attemptId: string; category: string; feed: ServerFeed };

/**
 * #7084: apply the revocation set to a whole digest body at SERVE time.
 * Shared by every path that can return bytes — fresh build, digest cache hit,
 * durable snapshot, warm-isolate replay — so an operator's SADD takes effect
 * on the next request rather than on the next rebuild. Returns the original
 * object untouched when nothing was suppressed, so the common path stays free.
 */
export function suppressRevoked(
  data: ListFeedDigestResponse,
  revoked: ReadonlySet<string>,
): { data: ListFeedDigestResponse; dropped: number } {
  if (revoked.size === 0) return { data, dropped: 0 };
  const categories: Record<string, { items: ProtoNewsItem[] }> = {};
  let dropped = 0;
  for (const [category, bucket] of Object.entries(data.categories ?? {})) {
    const { kept, dropped: n } = filterRevokedUrls(
      (bucket?.items ?? []) as Array<{ link?: string }>,
      revoked,
    );
    dropped += n;
    categories[category] = { items: kept as ProtoNewsItem[] };
  }
  if (dropped === 0) return { data, dropped: 0 };
  const next = { ...data, categories } as ListFeedDigestResponse;
  // Counts must describe the body actually served, per the DigestCoverage
  // contract ("Items served in this response, after every gate").
  if (next.coverage) {
    const items = Object.values(categories).flatMap((b) => b.items);
    next.coverage = {
      ...next.coverage,
      itemsServed: items.length,
      publisherCount: new Set(items.map((i) => publisherFamilyFor(i?.publisherName || i?.source || ''))).size,
    };
  }
  return { data: next, dropped };
}

/**
 * #7084: durable last-good serving, tried before the warm-isolate cache on the
 * degraded paths. Returns a stale-marked response when Redis is readable and
 * the accepted snapshot is inside the six-hour contract, else null so the
 * caller falls through to the isolate tier and finally the explicit
 * unavailable response.
 */
async function serveLastGood(
  variant: string,
  lang: string,
  reason: StaleReason,
  attemptedAt: string,
  // Shared with the isolate tier so a degraded request pays for ONE
  // revocation read, not one per tier — two serial pipeline reads were part
  // of how the worst-case degraded path blew through the 25s Edge budget.
  revokedPromise: Promise<RevocationRead> = readRevokedUrlSet(),
  snapshotPromise: Promise<LastGoodRead<ListFeedDigestResponse>> = readAcceptedSnapshot(variant, lang),
): Promise<ListFeedDigestResponse | null> {
  const stored = await snapshotPromise;
  if (!stored.readable) {
    console.warn(`[digest-serving] tier=durable result=redis-unreadable variant=${variant} lang=${lang}`);
    return null;
  }
  const snapshot = stored.snapshot;

  // Everything below runs over a body deserialized from Redis. A malformed
  // shape must fail THIS tier, never the request — a throw escaping here
  // reaches the handler's catch, whose own degraded path re-throws on the
  // same body, and the second throw escapes as a 500 with every fallback
  // still unserved.
  try {
    const now = Date.now();

    const revoked = await revokedPromise;
    if (!revoked.readable) {
      // Fail CLOSED on replay: revocation is a content-suppression control,
      // and no path may serve unfiltered content when operator suppressions
      // cannot be checked.
      // `tier=` lines are hand-offs, not outcomes: only the tier that actually
      // returns a body emits `outcome=`. Counting `outcome=` occurrences used
      // to double-count isolate-fallback and record one request as two
      // different outcomes.
      console.warn(
        `[digest-serving] tier=durable result=revocations-unreadable variant=${variant} lang=${lang}`,
      );
      captureSilentError(new Error('revocation set unreadable on durable serving path'), {
        tags: { surface: 'news', component: 'digest-lastgood', stage: 'revocation-read', variant, lang },
        fingerprint: ['digest-lastgood', 'revocations-unreadable-durable'],
      });
      return null;
    }

    // Revoke BEFORE the servability gate: a snapshot whose every item has
    // been revoked is not servable content, and classifying the unfiltered
    // body would let it through with counts describing items nobody receives.
    const suppressed = snapshot ? suppressRevoked(snapshot.data, revoked.urls) : null;

    const verdict = classifyStaleSnapshot(
      snapshot && suppressed ? { acceptedAt: snapshot.acceptedAt, data: suppressed.data } : null,
      now,
    );
    if (!verdict.serve) {
      console.log(`[digest-serving] tier=durable result=${verdict.outcome} reason=${reason} variant=${variant} lang=${lang}`);
      return null;
    }

    console.log(
      `[digest-serving] outcome=stale reason=${reason} age_s=${verdict.ageSeconds} ` +
        `variant=${variant} lang=${lang} revoked_urls=${revoked.urls.size} ` +
        `revoked_dropped=${suppressed!.dropped}`,
    );
    // attemptedAt names the FAILED attempt, not the content.
    return markFallbackCoverageStale(suppressed!.data, attemptedAt, {
      ageSeconds: verdict.ageSeconds,
      reason,
    });
  } catch (err) {
    console.warn(`[digest-serving] tier=durable result=snapshot-malformed variant=${variant} lang=${lang}`);
    captureSilentError(err, {
      tags: { surface: 'news', component: 'digest-lastgood', stage: 'serve-classify', variant, lang },
      fingerprint: ['digest-lastgood', 'serve-classify-threw'],
    });
    return null;
  }
}

/**
 * Stamp a replayed body with the coverage that describes how it is being
 * served. Every replay tier goes through here — the durable snapshot (#7084)
 * and the warm in-isolate cache — so no tier can go out wearing the state its
 * original build stamped on it, and the stale fields have exactly one
 * implementation.
 *
 * `staleAgeSeconds`/`staleReason` are 0/'' for the isolate tier, which knows
 * only that the content is old, not how old relative to an acceptance.
 */
function markFallbackCoverageStale(
  fallback: ListFeedDigestResponse,
  attemptedAt: string,
  stale: { ageSeconds: number; reason: string } = { ageSeconds: 0, reason: '' },
): ListFeedDigestResponse {
  const coverage = fallback.coverage;
  if (coverage) {
    return {
      ...fallback,
      coverage: {
        ...coverage,
        // Snapshots accepted before the considered counts existed lack them;
        // the schema promises served counts there, not omitted fields.
        itemsConsidered: coverage.itemsConsidered ?? coverage.itemsServed,
        publishersConsidered: coverage.publishersConsidered ?? coverage.publisherCount,
        state: 'stale',
        attemptedAt,
        servedStale: true,
        staleAgeSeconds: stale.ageSeconds,
        staleReason: stale.reason,
      },
    };
  }

  // Redis can still contain a digest written before the coverage field was
  // introduced. Keep that retained content useful, but do not describe it as
  // current. Only content-derived counts can be reconstructed here.
  // `bucket?.` / `item?.` guards throughout: this body was read back from
  // Redis, and a malformed bucket must degrade the counts, not throw out of
  // the last serving tier standing.
  const categoryEntries = Object.entries(fallback.categories ?? {});
  const items = categoryEntries.flatMap(([, bucket]) => bucket?.items ?? []);
  const categoryStates = Object.fromEntries(
    categoryEntries.map(([category, bucket]) => [category, (bucket?.items?.length ?? 0) > 0 ? 'ok' : 'missing']),
  );
  return {
    ...fallback,
    coverage: {
      state: 'stale',
      attemptedAt,
      itemsServed: items.length,
      publisherCount: new Set(items.map(item => publisherFamilyFor(item?.publisherName || item?.source || ''))).size,
      // No record of the ranked pool survives in pre-coverage content.
      itemsConsidered: items.length,
      publishersConsidered: new Set(items.map(item => publisherFamilyFor(item?.publisherName || item?.source || ''))).size,
      feedTotal: 0,
      feedCompleted: 0,
      categoryTotal: Object.keys(categoryStates).length,
      categoryCompleted: Object.values(categoryStates).filter(state => state === 'ok').length,
      categoryStates,
      droppedFeedCap: 0,
      droppedUndated: 0,
      droppedFreshness: 0,
      droppedCategoryCap: 0,
      servedStale: true,
      staleAgeSeconds: stale.ageSeconds,
      staleReason: stale.reason,
    },
  };
}

const LEVEL_TO_PROTO: Record<ThreatLevel, ProtoThreatLevel> = {
  critical: 'THREAT_LEVEL_CRITICAL',
  high: 'THREAT_LEVEL_HIGH',
  medium: 'THREAT_LEVEL_MEDIUM',
  low: 'THREAT_LEVEL_LOW',
  info: 'THREAT_LEVEL_UNSPECIFIED',
};

/** Numeric severity values for importanceScore computation (0–100). */
const SEVERITY_SCORES: Record<ThreatLevel, number> = {
  critical: 100,
  high: 75,
  medium: 50,
  low: 25,
  info: 0,
};

/**
 * Ordinal rank of each threat level, used by the LLM classify-cache
 * upgrade cap (U4). Cap = +2 tiers above the keyword classification.
 *
 * Rationale: keyword=info (no-match fallback at confidence 0.3) jumping
 * straight to high/critical is the static-institutional-page contamination
 * path; capping at info+2=medium blocks it. Cap behavior by keyword:
 *   info(0)+2=medium    — blocks info→{high,critical} (the contamination class)
 *   low(1)+2=high       — preserves low→{medium,high}; caps low→critical at high
 *   medium(2)+2=critical — preserves medium→{high,critical} (e.g. "Markets crash" → critical)
 *   high(3)+2=critical  — passes through (existing 0.9-confidence guard at
 *                         enrichWithAiCache also skips cache for keyword=critical)
 *
 * The keyword=low → LLM=critical case (capped at high) is the bounded
 * loss; logged on every cap-fire so operators can audit if any are real.
 * See R4 in the plan.
 */
const LEVEL_RANK: Record<ThreatLevel, number> = {
  info: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};
const RANK_TO_LEVEL: ThreatLevel[] = ['info', 'low', 'medium', 'high', 'critical'];

/**
 * Cap an LLM-classified level to at most +2 tiers above the keyword level.
 * Returns the original `llmLevel` when within the cap, otherwise the
 * level at rank `keywordRank + 2`. Falls back to the keyword level when
 * the LLM level is unrecognized (defensive).
 */
function capLlmUpgrade(keywordLevel: ThreatLevel, llmLevel: string): ThreatLevel {
  const keywordRank = LEVEL_RANK[keywordLevel];
  const rawLlmRank = LEVEL_RANK[llmLevel as ThreatLevel];
  if (rawLlmRank == null) return keywordLevel;
  const cappedRank = Math.min(rawLlmRank, keywordRank + 2);
  return RANK_TO_LEVEL[cappedRank] ?? keywordLevel;
}

/**
 * Importance score component weights (must sum to 1.0).
 * Severity dominates because threat level is the primary signal.
 * Corroboration (independent sources) strongly validates an event.
 * Source tier boosts confidence. Recency is a minor tiebreaker.
 */
const SCORE_WEIGHTS = {
  severity: 0.55,
  sourceTier: 0.2,
  corroboration: 0.15,
  recency: 0.1,
} as const;

const DIPLOMACY_KEYWORDS: readonly string[] = diplomacyKeywordsData.diplomacyKeywords;
const FLASHPOINT_SCORING_KEYWORDS: readonly string[] = diplomacyKeywordsData.flashpointKeywords;
// JSON imports type each pair as `string[]` (length not statically tracked).
// The runtime shape is `[string, string]` — enforced by
// tests/diplomacy-keywords-parity.test.mjs against the canonical JSON.
const DIPLOMACY_FLASHPOINT_PAIRS: ReadonlyArray<readonly [string, string]> =
  diplomacyKeywordsData.diplomacyFlashpointPairs as unknown as ReadonlyArray<readonly [string, string]>;

// #4922a: compiled once — the company-name alternation regex is the
// expensive part of ticker extraction.
const TICKER_DICTIONARY = buildTickerDictionary(stocksData.symbols);

const DIPLOMACY_FLASHPOINT_BOOST = 18;
const ENTITY_CORROBORATION_SCORE_PER_SOURCE = 4;
const ENTITY_CORROBORATION_WINDOW_MS = 24 * 60 * 60 * 1000;
const DIPLOMACY_SEVERITY_PROMOTION_MIN_TIER12_SOURCES = 3;


export interface ParsedItem {
  source: string;
  // Originating publisher from the RSS <source> element ('' when absent).
  // Google News feeds — which back 154 of the 366 server digest labels —
  // stamp it per item, naming the outlet that actually wrote the story.
  // Corroboration counting may prefer this over `source` only when the parser
  // marks the feed as an explicitly configured trusted aggregator (#6430).
  // Internal to the digest build; `source` stays what the UI credits, links,
  // and tiers.
  originPublisher: string;
  originPublisherTrusted: boolean;
  title: string;
  link: string;
  // #8398: true when `link` passed the ingest publisher gate in parseRssXml.
  // Stamped there and nowhere else, so it always describes this item's own
  // link. Optional: a feed row cached before the stamp shipped has none, and
  // the relay then falls back to its family table.
  linkVerified?: boolean;
  // Host of a link the ingest publisher gate blanked (#8990). Internal: lets
  // the evidence writer drop a stored link on a host the gate now rejects.
  blankedLinkHost?: string;
  publishedAt: number;
  isAlert: boolean;
  level: ThreatLevel;
  category: string;
  confidence: number;
  classSource: 'keyword' | 'keyword-historical-downgrade' | 'llm';
  importanceScore: number;
  credibilityScore: number;
  corroborationCount: number;
  entityCorroborationCount: number;
  titleHash?: string;
  lang: string;
  // Cleaned RSS/Atom article description: HTML-stripped, entity-decoded,
  // whitespace-normalised, clipped to MAX_DESCRIPTION_LEN. Empty string when
  // absent, too short, or indistinguishable from the headline. Grounding input
  // for brief / whyMatters / SummarizeArticle LLMs.
  description: string;
  // Non-event brief classification (classifyOpinion over title + link +
  // description). Persisted on the legacy `isOpinion` story:track:v1 field
  // so buildDigest can exclude op-ed/column and historical-explainer content
  // — the brief is event-driven intelligence, not an editorial or look-back
  // feed. See
  // docs/plans/2026-05-14-001-…-plan.md (F3). story:track rows feed more
  // than the brief, so this STAMPS rather than drops — only buildDigest
  // filters on it.
  isOpinion: boolean;
  // Feel-good / lifestyle classification (classifyFeelGood over title +
  // link + description). Sibling stamp to isOpinion — same persistence,
  // same buildDigest read-path filter. The brief is event-driven; a
  // vintage-warplane veterans' reunion in a 9,800-person town is not an
  // event. See docs/plans/2026-05-17-001-fix-feelgood-lifestyle-filter-plan.md
  // (Veterans-warplanes anchor case, May 17 0802 brief).
  isFeelGood: boolean;
  // Ephemeral live-programming classification. "WATCH LIVE: ..." and
  // live briefing/hearing previews are not durable event stories for a
  // delayed digest/brief, even when conflict vocabulary makes them score high.
  // Stamped here and re-classified by buildDigest for pre-stamp residue.
  isEphemeralLiveCoverage: boolean;
  // #4922a: stock tickers extracted at parse time from title + description
  // (cashtags + shared/stocks.json company names). Uppercase, deduped,
  // ≤8 (proto NewsItem.tickers max_items=8). Optional so items rehydrated
  // from pre-rollout cache rows stay valid; toProtoItem defaults to [].
  tickers?: string[];
}

type CredibilitySourceItem = Pick<ParsedItem, 'source' | 'originPublisher'> & {
  originPublisherTrusted?: boolean;
};

function resolveCredibilitySourceName(item: CredibilitySourceItem): string {
  const originPublisher = item.originPublisherTrusted === true
    && typeof item.originPublisher === 'string'
    ? item.originPublisher.trim()
    : '';
  const source = typeof item.source === 'string' ? item.source.trim() : '';
  const rawName = originPublisher || source;
  const family = publisherFamilyFor(rawName);
  const familyEntry = PUBLISHER_FAMILIES[family];
  // A name with a tier is read in the tier table's spelling, so tier and risk
  // lookups by exact key see "Times of India" for "The Times of India".
  const candidates = [
    rawName,
    familyEntry?.publisher,
    ...(familyEntry?.labels ?? []),
  ].filter((candidate): candidate is string =>
    typeof candidate === 'string' && candidate.length > 0)
    .map(candidate => declaredSourceTierKey(candidate) ?? candidate);

  // Prefer one identity reviewed by both registries so tier and risk describe
  // the same publisher; then degrade toward whichever curated signal exists.
  return candidates.find(candidate =>
    hasReviewedPropagandaRisk(candidate) && declaredSourceTier(candidate) !== null)
    ?? candidates.find(hasReviewedPropagandaRisk)
    ?? candidates.find(candidate => declaredSourceTier(candidate) !== null)
    ?? rawName;
}

// A story-track row is allowed to anchor a future cluster only after the
// current mention carries a server-known trust signal. Unknown/legacy rows
// fail closed; their firstSeen timestamp alone is never enough to seize a
// canonical identity.
const MAX_TRUSTED_ANCHOR_SOURCE_TIER = 2;

function isAnchorEligible(item: Pick<ParsedItem, 'source' | 'originPublisher' | 'corroborationCount'>): boolean {
  // `source` is the server-configured feed label. Do not use the RSS
  // `<source>`/originPublisher field for this gate: that field is upstream
  // content and therefore cannot elevate an otherwise unknown feed.
  return getSourceTier(item.source) <= MAX_TRUSTED_ANCHOR_SOURCE_TIER
    || (Number.isFinite(item.corroborationCount)
      && item.corroborationCount >= MIN_CORROBORATING_PUBLISHERS);
}

// Story identity calculates corroboration for the complete semantic cluster.
// Use that value while selecting a safe batch default instead of the parsed
// item's initial exact-title count, which is normally one before identity is
// applied back to every member.
function isIdentityAnchorEligible(
  item: Pick<ParsedItem, 'source' | 'originPublisher'>,
  corroborationCount: number,
): boolean {
  return isAnchorEligible({
    source: item.source,
    originPublisher: item.originPublisher,
    corroborationCount,
  });
}

function compareAnchorCandidates(a: ParsedItem, b: ParsedItem): number {
  const aTrusted = getSourceTier(a.source) <= MAX_TRUSTED_ANCHOR_SOURCE_TIER;
  const bTrusted = getSourceTier(b.source) <= MAX_TRUSTED_ANCHOR_SOURCE_TIER;
  if (aTrusted !== bTrusted) return aTrusted ? -1 : 1;
  if (a.publishedAt !== b.publishedAt) return a.publishedAt - b.publishedAt;
  if (a.title < b.title) return -1;
  if (a.title > b.title) return 1;
  return 0;
}

export function computeItemCredibilityScore(
  item: CredibilitySourceItem,
  independentCorroborationCount: number,
): number {
  const sourceName = resolveCredibilitySourceName(item);
  return computeCredibilityScore({
    sourceTier: getSourceTier(sourceName),
    propagandaRisk: getSourcePropagandaRisk(sourceName).risk,
    independentCorroborationCount,
  });
}

const MAX_DESCRIPTION_LEN = 400;
const MIN_DESCRIPTION_LEN = 40;

const DESCRIPTION_TAG_PRIORITY = {
  rss: ['description', 'content:encoded'] as const,
  atom: ['summary', 'content'] as const,
};

interface ImportanceScoreContext {
  title?: string;
  classSource?: ParsedItem['classSource'] | string;
  entityCorroborationCount?: number;
}

function normalizeScoringText(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

// Word-start containment in normalized text. Mirrors
// shared/brief-filter.js:containsKeywordToken — prevents 'pact' inside
// 'impact' (false positive) while still matching 'iran' inside
// 'iranian' (demonym preserved). PR #3909 review (P2).
function containsKeywordToken(text: string, kw: string): boolean {
  if (!kw) return false;
  const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|\\s)${escaped}`).test(text);
}

function hasAnySignal(text: string, keywords: readonly string[]): boolean {
  return keywords.some((kw) => containsKeywordToken(text, kw));
}

function hasDiplomacyFlashpointSignal(title: string | undefined): boolean {
  if (!title) return false;
  const text = normalizeScoringText(title);
  if (
    DIPLOMACY_FLASHPOINT_PAIRS.some(([entity, action]) =>
      containsKeywordToken(text, entity) && containsKeywordToken(text, action),
    )
  ) {
    return true;
  }
  return hasAnySignal(text, DIPLOMACY_KEYWORDS) && hasAnySignal(text, FLASHPOINT_SCORING_KEYWORDS);
}

function promoteDiplomacySeverity(
  level: ThreatLevel,
  title: string | undefined,
  tier12SourceCount: number,
): ThreatLevel {
  if (level === 'critical' || level === 'high') return level;
  if (!title || hasHistoricalMarker(title)) return level;
  const finite = Number.isFinite(tier12SourceCount) ? Number(tier12SourceCount) : 0;
  if (
    finite >= DIPLOMACY_SEVERITY_PROMOTION_MIN_TIER12_SOURCES &&
    hasDiplomacyFlashpointSignal(title)
  ) {
    return 'high';
  }
  return level;
}

function diplomacyFlashpointBoost(title: string | undefined): number {
  return hasDiplomacyFlashpointSignal(title) ? DIPLOMACY_FLASHPOINT_BOOST : 0;
}

function entityCorroborationScore(count: number | undefined): number {
  const finite = Number.isFinite(count) ? Number(count) : 0;
  return Math.min(Math.max(finite, 0), 5) * ENTITY_CORROBORATION_SCORE_PER_SOURCE;
}

const LOCAL_OPT_IN_SOURCES = createLocalOptInSourceSet(
  SOURCE_TIERS,
  countryNewsOptIns as readonly string[],
  publisherFamilyFor,
);

export function computeImportanceScore(
  level: ThreatLevel,
  source: string,
  corroborationCount: number,
  publishedAt: number,
  context: ImportanceScoreContext = {},
): number {
  const tier = effectiveImportanceTier(getSourceTier(source), source, corroborationCount, LOCAL_OPT_IN_SOURCES);
  const tierScore = tier === 1 ? 100 : tier === 2 ? 75 : tier === 3 ? 50 : 25;
  const corroborationScore = Math.min(corroborationCount, 5) * 20;
  const ageMs = Math.max(0, Date.now() - publishedAt);
  const recencyScore = Math.max(0, 1 - ageMs / (24 * 60 * 60 * 1000)) * 100;
  const base = Math.round(
    SEVERITY_SCORES[level] * SCORE_WEIGHTS.severity +
    tierScore * SCORE_WEIGHTS.sourceTier +
    corroborationScore * SCORE_WEIGHTS.corroboration +
    recencyScore * SCORE_WEIGHTS.recency,
  );
  const total = Math.round(
    base +
    diplomacyFlashpointBoost(context.title) +
    entityCorroborationScore(context.entityCorroborationCount),
  );
  return capUncorroboratedLocalOptInScore(total, source, corroborationCount, LOCAL_OPT_IN_SOURCES);
}

function createTimeoutLinkedController(parentSignal: AbortSignal): {
  controller: AbortController;
  cleanup: () => void;
  timedOut: () => boolean;
} {
  const controller = new AbortController();
  // #7083: distinguish the per-feed timeout from the parent (global digest
  // deadline) abort so the attempt classifier can name the real cause.
  let perFeedTimeoutFired = false;
  const timeout = setTimeout(() => {
    perFeedTimeoutFired = true;
    controller.abort();
  }, FEED_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  // An abort event that already fired never reaches a listener added now.
  if (parentSignal.aborted) controller.abort();
  else parentSignal.addEventListener('abort', onAbort, { once: true });

  return {
    controller,
    cleanup: () => {
      clearTimeout(timeout);
      parentSignal.removeEventListener('abort', onAbort);
    },
    timedOut: () => perFeedTimeoutFired,
  };
}

/**
 * Sniff a response body to decide whether it looks like RSS/Atom/RDF.
 *
 * Some upstreams (Cloudflare-protected sites, captcha gateways, login walls)
 * return HTTP 200 with an HTML interstitial body when the requesting IP is
 * challenged — Vercel egress IPs are common targets. Without sniffing, the
 * caller forwards the HTML to parseRssXml, which finds zero `<item>` tags
 * and returns an empty ParseResult. That empty result then sits in Redis
 * cache for the full feed TTL (1h), pinning the panel to "No news available"
 * for an hour even after upstream recovers. Sniffing rejects these bodies
 * up front so the relay-fallback path fires and the cache stays clean.
 *
 * Heuristic:
 *   - Reject `<!DOCTYPE html>` / `<html ...>` (HTML wall pages)
 *   - Accept `<rss ...>` (RSS 2.0)
 *   - Accept `<feed ...>` (Atom 1.0)
 *   - Accept `<rdf:RDF ...>` (RSS 1.0 / Dublin Core RDF — Nature News,
 *     Asahi Shimbun, Slashdot, and other long-running feeds still emit
 *     this dialect; parseRssXml handles their `<item>` blocks fine)
 *   - Reject everything else as ambiguous (defensive — a feed without
 *     any of these signatures in the first 2KB is implausible)
 *
 * Exported for direct unit testing.
 */
export function looksLikeRssXml(text: string): boolean {
  const head = text.slice(0, 2048).toLowerCase();
  if (/<!doctype\s+html|<html[\s>]/.test(head)) return false;
  return isNewsSitemap(head) || /<rss[\s>]|<feed[\s>]|<rdf:rdf[\s>]/.test(head);
}

function isNewsSitemap(head: string): boolean {
  return /<urlset\b[^<>]*\sxmlns:news=["']http:\/\/www\.google\.com\/schemas\/sitemap-news\/0\.9["']/.test(head);
}

/** HTTP validators from a direct 200, replayed as a conditional GET on refresh. */
export interface FeedValidators {
  etag?: string;
  lastModified?: string;
}

interface RssTextResult {
  text: string | null;
  failure: FeedFetchAttempt['failure'];
  /** True only for a 304 to a conditional request: the cached parse is still current. */
  notModified?: boolean;
  validators?: FeedValidators;
}

function responseValidators(resp: Response): FeedValidators | undefined {
  const etag = resp.headers.get('etag') ?? undefined;
  const lastModified = resp.headers.get('last-modified') ?? undefined;
  return etag || lastModified ? { etag, lastModified } : undefined;
}

/** Mirrors `RSS_MAX_BODY_BYTES` in scripts/ais-relay.cjs (the relay leg's cap). */
const RSS_MAX_BODY_BYTES = 5 * 1024 * 1024;

/**
 * Decode a feed body in the charset it declares: the Content-Type charset,
 * else the XML prolog's encoding, else UTF-8. Folha de S.Paulo serves
 * ISO-8859-1 with a bare `text/xml`, so a fixed UTF-8 decode garbled every
 * accented title. An unknown label falls back to UTF-8.
 */
export function decodeFeedBody(bytes: Uint8Array, contentType: string | null): string {
  // A byte-order mark wins over any declaration, as in browsers. UTF-16 has
  // no ASCII prolog to sniff, so the BOM is the only way to find it.
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 'utf-8'
    : bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
      : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be'
        : null;
  if (bom) return new TextDecoder(bom).decode(bytes);
  let label = /charset\s*=\s*["']?([\w.:-]+)/i.exec(contentType ?? '')?.[1];
  if (!label) {
    // The prolog is ASCII in every encoding a feed declares, so a Latin-1
    // read of the first bytes finds it without knowing the charset yet.
    const head = new TextDecoder('latin1').decode(bytes.subarray(0, 256));
    label = /^\s*<\?xml[^>]*\bencoding\s*=\s*["']([\w.:-]+)["']/i.exec(head)?.[1];
  }
  if (label) {
    try {
      return new TextDecoder(label).decode(bytes);
    } catch {
      // Unknown label: fall through to UTF-8.
    }
  }
  return new TextDecoder().decode(bytes);
}

function cancelResponseBody(resp: Response): void {
  void resp.body?.cancel?.().catch(() => {});
}

function feedHostnameForLog(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return 'invalid-url';
  }
}

async function fetchRssText(
  url: string,
  signal: AbortSignal,
  validators?: FeedValidators,
): Promise<RssTextResult> {
  const { controller, cleanup, timedOut } = createTimeoutLinkedController(signal);

  try {
    const headers: Record<string, string> = {
      'User-Agent': CHROME_UA,
      'Accept': 'application/rss+xml, application/xml, text/xml, */*',
      'Accept-Language': 'en-US,en;q=0.9',
    };
    if (validators?.etag) headers['If-None-Match'] = validators.etag;
    if (validators?.lastModified) headers['If-Modified-Since'] = validators.lastModified;
    const resp = await fetch(url, { headers, signal: controller.signal });
    if (resp.status === 304 && validators) {
      cancelResponseBody(resp);
      return { text: null, failure: null, notModified: true };
    }
    if (!resp.ok) {
      cancelResponseBody(resp);
      return { text: null, failure: 'direct-error' };
    }
    // Same 5 MiB ceiling the relay leg enforces; an oversized body throws
    // here and falls through to the relay like any other direct failure.
    const text = decodeFeedBody(
      await readBoundedResponseBody(resp, RSS_MAX_BODY_BYTES),
      resp.headers.get('content-type'),
    );
    // Defensive: upstream may return HTTP 200 with an HTML interstitial
    // (Cloudflare bot challenge, captcha page). Reject up front so the
    // caller's relay fallback fires instead of caching an empty parse.
    if (!looksLikeRssXml(text)) return { text: null, failure: 'direct-error' };
    return { text, failure: null, validators: responseValidators(resp) };
  } catch {
    return {
      text: null,
      failure: timedOut() ? 'per-feed-timeout' : signal.aborted ? 'deadline-abort' : 'direct-error',
    };
  } finally {
    cleanup();
  }
}

interface RelayTextResult {
  text: string | null;
  attempted: boolean;
  status: number | null;
  failure: FeedFetchAttempt['failure'];
  bodyShape: 'rss' | 'html-or-empty' | 'no-relay' | 'fetch-error';
}

/** The Railway relay leg: a different IP for feeds that block Vercel. */
async function fetchViaRelay(url: string, signal: AbortSignal): Promise<RelayTextResult> {
  const relayBase = getRelayBaseUrl();
  if (!relayBase) return { text: null, attempted: false, status: null, failure: null, bodyShape: 'no-relay' };
  const relayUrl = `${relayBase}/rss?url=${encodeURIComponent(url)}`;
  const { controller, cleanup, timedOut } = createTimeoutLinkedController(signal);
  let status: number | null = null;
  try {
    const resp = await fetch(relayUrl, {
      headers: getRelayHeaders({ Accept: RSS_ACCEPT }),
      signal: controller.signal,
    });
    status = resp.status;
    if (!resp.ok) {
      cancelResponseBody(resp);
      return { text: null, attempted: true, status, failure: null, bodyShape: 'fetch-error' };
    }
    const relayText = await resp.text();
    // Relay can also return CF-challenge HTML if the relay's IP is
    // challenged — apply the same sniff to keep the cache clean.
    return looksLikeRssXml(relayText)
      ? { text: relayText, attempted: true, status, failure: null, bodyShape: 'rss' }
      : { text: null, attempted: true, status, failure: null, bodyShape: 'html-or-empty' };
  } catch {
    return {
      text: null,
      attempted: true,
      status,
      failure: timedOut() ? 'per-feed-timeout' : signal.aborted ? 'deadline-abort' : 'relay-error',
      bodyShape: 'fetch-error',
    };
  } finally {
    cleanup();
  }
}

/**
 * Parser output: items that survived all parse-time gates plus per-feed
 * stats so the caller can classify feed health (e.g. silent zeroing from
 * an unrecognized date dialect — see U2 in
 * docs/plans/2026-04-26-001-fix-brief-static-page-contamination-plan.md).
 */
export type AlertOverflowItem = Pick<
  ParsedItem,
  'source' | 'title' | 'link' | 'linkVerified' | 'publishedAt' | 'originPublisher' | 'originPublisherTrusted' | 'lang'
>;

export interface ParseResult {
  items: ParsedItem[];
  // Lightweight entries after the dashboard cap, for full-variant country snapshots.
  countryItems?: Pick<ParsedItem, 'source' | 'title' | 'link' | 'publishedAt' | 'originPublisher' | 'originPublisherTrusted'>[];
  // Fresh (<= ALERT_POOL_WINDOW_MS) beyond-cap English entries retained for
  // the alert pool (#11492) without adding extra Redis reads on digest builds.
  alertOverflowItems?: AlertOverflowItem[];
  parsedTotal: number;     // titled blocks attempted within the dashboard cap
  droppedUndated: number;  // dashboard entries with empty/unparseable/future dates
  droppedFeedCap?: number; // #4920: items beyond ITEMS_PER_FEED, previously uncounted
  // #7083: how the fetch leg of this attempt actually ended. Absent on
  // cache entries written before the field existed.
  attempt?: FeedFetchAttempt;
  // When upstream last confirmed this parse (a 200 or a 304). Absent on
  // entries written before background refresh; those simply age out.
  fetchedAt?: number;
  // When the feed body was last parsed in full. A 304 renews fetchedAt but not
  // this, so the parse-time date gates still rerun at least hourly.
  parsedAt?: number;
  validators?: FeedValidators;
  regionalEligibilityVersion?: number;
  // On a cached failure only: when a build next retries the feed, after its
  // response (#12439). Absent on failures cached before retries existed.
  retryAt?: number;
}

// Cache TTLs: a successful parse (parsedTotal > 0) caches for an hour to
// match the existing aggressive-caching behaviour. A zero-from-zero result
// (no `<item>` tags found at all) caches for only 5 minutes — without this
// split, a single upstream-CF-challenge or transient outage would pin the
// panel to "No news available" for the full hour. 5min keeps load on
// upstream bounded while still recovering quickly when upstream heals.
const CACHE_TTL_HEALTHY_S = 3600;
const CACHE_TTL_EMPTY_S = 300;
// A feed whose direct and relay fetches both failed is cached as failed for
// half an hour and retried after a response from about five minutes on
// (#12439). Builds serve the failure until the retry replaces it, so no build
// waits on a feed already known to be failing. With a plain five-minute TTL,
// the ~30 failures one build stored expired together, and the next build
// fetched them all inside its own deadline. The jitter keeps their retries
// apart. A retry that fails again re-stores the failure, so it does not lapse
// while builds keep reading it.
const CACHE_TTL_FAILED_S = 1800;
const FAILED_FEED_RETRY_AFTER_MS = 5 * 60_000;
const FAILED_FEED_RETRY_JITTER_MS = 75_000;

function nextFailedFeedRetryAt(now: number): number {
  return now + FAILED_FEED_RETRY_AFTER_MS + Math.floor(Math.random() * FAILED_FEED_RETRY_JITTER_MS);
}

/** A cached fetch failure whose retry time has come. Never a feed that answered with no items. */
export function isFailedFeedDue(cached: ParseResult, now: number): boolean {
  return typeof cached.attempt?.failure === 'string'
    && (typeof cached.retryAt !== 'number' || now >= cached.retryAt);
}

/** A background retry of one cached failure: the retryAt of the entry it read. */
interface FailedFeedRetry {
  readRetryAt: number | undefined;
}
// A 304 renews the feed entry without reparsing, but only within an hour of
// the last full parse, so a feed entry outlives its parse by at most two
// hours. The country pool, written only by a full parse, must last as long.
const CACHE_TTL_COUNTRY_S = CACHE_TTL_HEALTHY_S * 2;

type BackgroundRunOptions = {
  deadlineAt?: number;
  registerWaitUntil?: boolean;
  minBudgetMs?: number;
};

type BackgroundStarter = (options?: BackgroundRunOptions) => Promise<unknown> | void;

type FeedCacheIoBudget = {
  readDeadlineAt?: number;
  writeDeadlineAt?: number;
  cancelSignal?: AbortSignal;
  suppressBackgroundSchedule?: boolean;
  afterBuild?: (start: BackgroundStarter, key?: string) => boolean | void;
};

type RefreshHold = {
  add: (start: BackgroundStarter, key?: string) => boolean;
  buildStarted: () => void;
  buildOver: () => void;
  handlerOver: () => Promise<void> | null;
};

function createRefreshHold(
  deadlineMs = BACKGROUND_WORK_DEADLINE_MS,
  releaseGraceMs = BACKGROUND_ABORT_GRACE_MS,
): RefreshHold {
  let held: BackgroundStarter[] = [];
  const seenKeys = new Set<string>();
  const tasks: Promise<unknown>[] = [];
  let buildsRunning = 0;
  let handlerDone = false;
  let released = false;
  let expired = false;
  let deadlineAt: number | undefined;
  let resolveReleased: (() => void) | undefined;
  let onWorkOrBuildDone: (() => void) | undefined;
  let releaseGraceTimer: ReturnType<typeof setTimeout> | undefined;
  let settledPromise: Promise<void> | null | undefined;

  const notifyWorkOrBuildDone = (): void => {
    const notify = onWorkOrBuildDone;
    onWorkOrBuildDone = undefined;
    notify?.();
  };

  const clearReleaseGraceTimer = (): void => {
    if (releaseGraceTimer !== undefined) {
      clearTimeout(releaseGraceTimer);
      releaseGraceTimer = undefined;
    }
  };

  const stopTracking = (): void => {
    expired = true;
    clearReleaseGraceTimer();
    const resolve = resolveReleased;
    resolveReleased = undefined;
    resolve?.();
    notifyWorkOrBuildDone();
  };

  const launch = (start: BackgroundStarter): void => {
    const result = start(deadlineAt !== undefined ? { deadlineAt, registerWaitUntil: false } : undefined);
    if (result && typeof (result as Promise<unknown>).then === 'function') {
      tasks.push(result as Promise<unknown>);
      notifyWorkOrBuildDone();
    }
  };

  const release = (): void => {
    clearReleaseGraceTimer();
    released = true;
    const starts = held;
    held = [];
    if (deadlineAt === undefined || Date.now() < deadlineAt) {
      for (const start of starts) launch(start);
    }
    const resolve = resolveReleased;
    resolveReleased = undefined;
    resolve?.();
  };

  const releaseIfOver = (): void => {
    if (!handlerDone || (!released && buildsRunning > 0)) return;
    release();
  };

  const awaitTrackedTasks = async (releasePromise?: Promise<void>): Promise<void> => {
    if (releasePromise) await releasePromise;
    let cursor = 0;
    while (!expired) {
      while (cursor < tasks.length && !expired) {
        const batch = tasks.slice(cursor);
        cursor = tasks.length;
        await Promise.allSettled(batch);
      }
      if (buildsRunning === 0 || expired) break;
      await new Promise<void>((resolve) => {
        const prev = onWorkOrBuildDone;
        onWorkOrBuildDone = () => {
          prev?.();
          resolve();
        };
      });
    }
  };

  return {
    add: (start, key) => {
      if (key !== undefined) {
        if (seenKeys.has(key)) return false;
        seenKeys.add(key);
      }
      held.push(start);
      releaseIfOver();
      return true;
    },
    buildStarted: () => { buildsRunning += 1; },
    buildOver: () => {
      buildsRunning -= 1;
      releaseIfOver();
      if (buildsRunning === 0) notifyWorkOrBuildDone();
    },
    handlerOver: () => {
      if (settledPromise !== undefined) return settledPromise;
      handlerDone = true;
      const effectiveDeadlineAt = Date.now() + deadlineMs;
      deadlineAt = effectiveDeadlineAt;
      if (buildsRunning === 0 && held.length === 0) {
        released = true;
        settledPromise = null;
        return null;
      }
      if (buildsRunning === 0) {
        releaseIfOver();
        if (tasks.length === 0) {
          settledPromise = null;
          return null;
        }
        settledPromise = settleBeforeDeadline(
          awaitTrackedTasks(),
          effectiveDeadlineAt,
          undefined,
        ).finally(stopTracking);
        return settledPromise;
      }
      const releasePromise = new Promise<void>((resolve) => {
        resolveReleased = resolve;
      });
      // If a foreground feed ignores AbortSignal after the handler already
      // timed out and returned, do not let it starve held probes and retries
      // for the entire background deadline window (#12439). Keep tracking late
      // additions until the build closes or effectiveDeadlineAt expires.
      const graceMs = Math.min(releaseGraceMs, deadlineMs);
      releaseGraceTimer = setTimeout(() => {
        releaseGraceTimer = undefined;
        release();
      }, graceMs);
      settledPromise = settleBeforeDeadline(
        awaitTrackedTasks(releasePromise),
        effectiveDeadlineAt,
        undefined,
      ).finally(stopTracking);
      return settledPromise;
    },
  };
}

/**
 * Stores a parse: digest rows under the feed key, the full variant's
 * retained country rows under their own key (see rssFeedCountryCacheKey).
 * Both keys go in one MULTI/EXEC: two separate writes from concurrent parses
 * could interleave into a feed entry and a pool from different parses, and
 * readers would then drop the pool. Returns `{ entry, written }` where `entry`
 * is the feed entry as stored and `written` is true when Redis confirmed it.
 */
async function writeFeedParseWithStatus(
  feed: ServerFeed,
  variant: string,
  result: ParseResult,
  ttlSeconds: number,
  cacheIo?: FeedCacheIoBudget,
): Promise<{ entry: ParseResult; written: boolean }> {
  const feedKey = rssFeedCacheKey(variant, feed.url);
  const eligibilityVersion = regionalEligibilityVersion(feed.url);
  if (eligibilityVersion !== undefined) result.regionalEligibilityVersion = eligibilityVersion;
  // The desktop sidecar cache is an in-process map, so the split saves no
  // bandwidth there. Two keys would also let its LRU evict a pool while the
  // feed entry stays. Keep the country rows inline (readers accept both forms).
  if (process.env.LOCAL_API_MODE === 'tauri-sidecar') {
    if (cacheIo?.cancelSignal?.aborted) return { entry: result, written: false };
    const written = await setCachedJson(feedKey, result, ttlSeconds);
    return { entry: result, written };
  }
  const { countryItems, ...entry } = result;
  const io = redisIoOptions(cacheIo?.writeDeadlineAt, cacheIo?.cancelSignal);
  if (io === null) return { entry, written: false };
  if (!countryItems || countryItems.length === 0 || typeof entry.parsedAt !== 'number') {
    const written = cacheIo
      ? await setCachedJson(feedKey, entry, ttlSeconds, false, io)
      : await setCachedJson(feedKey, entry, ttlSeconds);
    return { entry, written };
  }
  const pool = { parsedAt: entry.parsedAt, items: countryItems };
  const countryKey = rssFeedCountryCacheKey(variant, feed.url);
  const commands = [
    ['SET', countryKey, JSON.stringify(pool), 'EX', CACHE_TTL_COUNTRY_S],
    ['SET', feedKey, JSON.stringify(entry), 'EX', ttlSeconds],
  ];
  const results = cacheIo
    ? await runRedisTransaction(commands, false, io?.timeoutMs, io?.signal)
    : await runRedisTransaction(commands);
  const written = results.length === commands.length && !results.some(item => item?.error);
  if (!written) {
    // Nothing is cached, so the next build fetches the feed again.
    console.warn(`[feed-cache] parse write unconfirmed variant=${variant} feed=${feed.name}`);
  }
  return { entry, written };
}

async function writeFeedParse(
  feed: ServerFeed,
  variant: string,
  result: ParseResult,
  ttlSeconds: number,
  cacheIo?: FeedCacheIoBudget,
): Promise<ParseResult> {
  return (await writeFeedParseWithStatus(feed, variant, result, ttlSeconds, cacheIo)).entry;
}

/**
 * Fetch one feed and parse it: direct, then the relay when direct is blocked,
 * with a Cloudflare-challenge body sniff and a strict date gate.
 *
 * Exported since #7526 so the country-coverage RPC uses this transport instead
 * of standing up a second RSS fetcher. Its cache key already carries the whole
 * feed URL, so a per-country query is keyed per country for free. Note that
 * `item.level` / `item.category` are stamped by the DIGEST classifier
 * (`./_classifier`); a caller that must agree with the browser re-labels the
 * title with shared/threat-keyword-classifier instead of reading those fields.
 */
export async function fetchAndParseRss(
  feed: ServerFeed,
  variant: string,
  signal: AbortSignal,
  prefetchedCache?: BatchJsonReadResult,
  cacheIo?: FeedCacheIoBudget,
  retry?: FailedFeedRetry,
): Promise<ParseResult> {
  // Cache key is rss:feed:v11 from rssFeedCacheKey in _rss-cache.ts. Digest readers must call that helper so they share one prefix.
  const cacheKey = rssFeedCacheKey(variant, feed.url);

  try {
    // Read the cache on every call. When buildDigest already pre-fetched all
    // feed keys in one chunked MGET batch (prefetchedCache), reuse every
    // confirmed result (hit OR confirmed miss) and only fall back to an
    // individual GET for keys whose chunk failed. A cached zero-item parse is
    // the throttle: a fetch failure is cached for CACHE_TTL_FAILED_S and
    // retried only after a response, so no request waits on upstream for it.
    let cached: ParseResult | null = null;
    if (retry) {
      // A retry is for a failure a build already read: go straight to upstream.
    } else if (prefetchedCache?.confirmed.has(cacheKey)) {
      cached = (prefetchedCache.values.get(cacheKey) ?? null) as ParseResult | null;
    } else if (signal.aborted || cacheIo?.cancelSignal?.aborted) {
      return {
        items: [],
        parsedTotal: 0,
        droppedUndated: 0,
        attempt: { source: 'direct', failure: 'deadline-abort', negativeCache: false },
      };
    } else if (cacheIo) {
      const readTimeoutMs = cacheIo.readDeadlineAt !== undefined
        ? redisTimeoutForDeadline(cacheIo.readDeadlineAt)
        : undefined;
      if (cacheIo.readDeadlineAt === undefined || readTimeoutMs !== undefined) {
        cached = (await getCachedJson(cacheKey, false, {
          ...(readTimeoutMs !== undefined ? { timeoutMs: readTimeoutMs } : {}),
          signal,
        })) as ParseResult | null;
      }
    } else {
      cached = (await getCachedJson(cacheKey)) as ParseResult | null;
    }
    if (cached && (cached.items.length === 0 || cached.regionalEligibilityVersion === regionalEligibilityVersion(feed.url))) {
      if (cached.parsedTotal === 0 && cached.items.length === 0) {
        // Only a cached prior fetch failure is negative. A valid RSS body
        // can also contain no entries; preserve that successful empty result
        // so cache hits keep the normal `empty` verdict.
        if (isFailedFeedDue(cached, Date.now())) {
          const readRetryAt = cached.retryAt;
          dispatchBackgroundFeedTask(
            'retry',
            variant,
            feed.url,
            (options) => scheduleFailedFeedRetry(feed, variant, readRetryAt, options),
            cacheIo,
          );
        }
        return { ...cached, attempt: cachedAttemptFrom(cached.attempt) };
      }
      // Serve the cached parse now; confirm it with upstream after the
      // request, so the next build sees new items without this one waiting.
      // The refresh gets its own copy: the build labels these items in place
      // for its edition (#12282), and a 304 renewal writes the items back.
      if (!cacheIo?.suppressBackgroundSchedule
        && isDueForRefresh(cached, Date.now())
        && !inFlightBackgroundTasks.has(backgroundTaskKey('refresh', variant, feed.url))) {
        const copy = structuredClone(cached);
        dispatchBackgroundFeedTask(
          'refresh',
          variant,
          feed.url,
          (options) => scheduleFeedRefresh(feed, variant, copy, options),
          cacheIo,
        );
      }
      return cached;
    }

    // Try direct fetch first
    const direct = await fetchRssText(feed.url, signal);
    let text = direct.text;
    const failure: FeedFetchAttempt['failure'] = direct.failure;
    let source: 'direct' | 'relay' | 'both-failed' = text ? 'direct' : 'both-failed';
    let relayStatus: number | null = null;
    let relayFailure: FeedFetchAttempt['failure'] = null;
    let relayAttempted = false;
    let relayBodyShape: 'rss' | 'html-or-empty' | 'no-relay' | 'fetch-error' = 'no-relay';

    // Fallback: route through Railway relay (different IP, avoids Vercel blocks).
    // Not once the digest deadline has passed: nothing would wait for it.
    if (!text && !signal.aborted) {
      const relay = await fetchViaRelay(feed.url, signal);
      relayAttempted = relay.attempted;
      relayBodyShape = relay.bodyShape;
      relayStatus = relay.status;
      relayFailure = relay.failure;
      if (relay.text) {
        text = relay.text;
        source = 'relay';
      }
    }

    // Per-feed observability: surfaces which path won the fetch in Vercel
    // function logs. Critical when panels show 0 items — without this
    // breadcrumb you can't tell apart "direct blocked + relay env unset"
    // from "direct blocked + relay 403/429" from "relay returned HTML".
    // Filter logs by `[feed-fetch]` to triage. Volume: one line per cache
    // miss or failure retry per feed.
    if (source !== 'direct') {
      console.log(`[feed-fetch] variant=${variant} category=? host=${feedHostnameForLog(feed.url)} source=${source} relay_status=${relayStatus ?? 'n/a'} relay_shape=${relayBodyShape} feed=${feed.name}`);
    }

    if (!text) {
      // Both direct and relay failed. Cache empty short so we retry sooner
      // than the healthy-result TTL. The attempt verdict distinguishes the
      // global deadline abort (#7083) so a deadline-starved build is not
      // later reported as an upstream failure.
      const attempt: FeedFetchAttempt = {
        source: relayAttempted ? 'relay' : 'direct',
        failure: resolveTerminalFetchFailure({
          directFailure: failure,
          relayFailure,
          relayAttempted,
          deadlineAborted: signal.aborted,
        }),
        negativeCache: false,
      };
      const empty: ParseResult = { items: [], parsedTotal: 0, droppedUndated: 0, attempt };
      const failedEntry: ParseResult = { ...empty, retryAt: nextFailedFeedRetryAt(Date.now()) };
      // Our own deadline says nothing about the feed: caching it would make
      // the next builds serve an empty row instead of fetching.
      // Absent-only: a probe waits up to 16 s, and another build may have
      // stored a healthy parse of this feed meanwhile. A retry instead
      // re-stores the failure it read, fenced the same way.
      if (retry) {
        await replaceFailedFeedEntry(cacheKey, failedEntry, retry.readRetryAt, CACHE_TTL_FAILED_S, cacheIo);
      } else if (attempt.failure !== 'deadline-abort') {
        if (cacheIo) {
          if (!cacheIo.cancelSignal?.aborted) {
            const writeTimeoutMs = cacheIo.writeDeadlineAt !== undefined
              ? redisTimeoutForDeadline(cacheIo.writeDeadlineAt)
              : undefined;
            if (cacheIo.writeDeadlineAt === undefined || writeTimeoutMs !== undefined) {
              await setCachedJsonIfAbsent(cacheKey, failedEntry, CACHE_TTL_FAILED_S, false, undefined, {
                ...(writeTimeoutMs !== undefined ? { timeoutMs: writeTimeoutMs } : {}),
                ...(cacheIo.cancelSignal ? { signal: cacheIo.cancelSignal } : {}),
              });
            }
          }
        } else {
          await setCachedJsonIfAbsent(cacheKey, failedEntry, CACHE_TTL_FAILED_S);
        }
      } else {
        dispatchBackgroundFeedTask(
          'probe',
          variant,
          feed.url,
          (options) => scheduleFeedProbe(feed, variant, options),
          cacheIo,
        );
      }
      return empty;
    }

    // parseRssXml returns null on hard parse failure (malformed XML even
    // after surviving the body-shape sniff). Treat that the same as a
    // network failure: cache empty short so we retry sooner.
    const parsed = parseRssXml(text, feed, variant);
    const result: ParseResult = parsed ?? { items: [], parsedTotal: 0, droppedUndated: 0 };
    // text is non-null here, so the fetch source can only be 'direct' or
    // 'relay' — narrow explicitly, the variable's type still carries
    // 'both-failed' for the log line above.
    result.attempt = {
      source: source === 'relay' ? 'relay' : 'direct',
      failure: null,
      negativeCache: false,
    };
    result.fetchedAt = Date.now();
    result.parsedAt = result.fetchedAt;
    // Relay responses carry the relay's validators, not the publisher's.
    if (source === 'direct' && direct.validators) result.validators = direct.validators;
    // Long cache only for healthy parses; short cache for zero-from-zero so
    // transient upstream issues don't sticky-fail for an hour.
    const ttl = result.parsedTotal > 0 ? CACHE_TTL_HEALTHY_S : CACHE_TTL_EMPTY_S;
    if (retry && result.items.length === 0) {
      // A retry can outlive the failure it read, and another build may have
      // stored a healthy parse since: an answer with no items replaces only
      // that failure. One with items is as current as any parse stored since.
      const { countryItems: _countryItems, ...entry } = result;
      await replaceFailedFeedEntry(cacheKey, entry, retry.readRetryAt, ttl, cacheIo);
      return entry;
    }
    return await writeFeedParse(feed, variant, result, ttl, cacheIo);
  } catch {
    return {
      items: [],
      parsedTotal: 0,
      droppedUndated: 0,
      attempt: { source: 'direct', failure: 'direct-error', negativeCache: false },
    };
  }
}

// A healthy parse stays servable for CACHE_TTL_HEALTHY_S, but once it is this
// old the next request that reads it also asks upstream, once it is over, for
// anything newer. A conditional GET makes the common "nothing new" answer a
// bodiless 304.
export const FEED_REFRESH_AFTER_MS = 5 * 60_000;
// One refresher per feed across concurrent builds and isolates.
const FEED_REFRESH_LOCK_S = 120;
// Bounds a build's background fan-out; the rest wait for a free slot.
const FEED_REFRESH_CONCURRENCY = 20;
// Hard post-response wall-clock ceiling for background feed tasks (#12439).
// Vercel's Fluid Compute timeout is 300 s; every ctx.waitUntil promise must
// settle well below it even if refreshQueue backs up across overlapping builds
// or an upstream stream ignores AbortSignal.
const BACKGROUND_WORK_DEADLINE_MS = 60_000;
// Covers worst-case Redis lock (5 s) + optional probe cache read (1.5 s) +
// direct (8 s) + relay (8 s) + cache write (5 s) = 27.5 s, while fitting two
// full waves (30 s each with abort grace) inside the 60 s background ceiling.
const BACKGROUND_TASK_TIMEOUT_MS = FEED_TIMEOUT_MS * 2 + REDIS_PIPELINE_TIMEOUT_MS * 2 + 2_000;
const MIN_PROBE_RETRY_BUDGET_MS = BACKGROUND_TASK_TIMEOUT_MS;
const MIN_REFRESH_BUDGET_MS = FEED_TIMEOUT_MS * 2 + REDIS_PIPELINE_TIMEOUT_MS * 2;
const BACKGROUND_ABORT_GRACE_MS = 2_000;

export type FeedRefreshOutcome = 'locked' | 'not-modified' | 'updated' | 'failed';

function redisIoOptions(
  deadlineAt?: number,
  signal?: AbortSignal,
): { timeoutMs?: number; signal?: AbortSignal } | undefined | null {
  if (signal?.aborted) return null;
  const timeoutMs = deadlineAt !== undefined ? redisTimeoutForDeadline(deadlineAt) : undefined;
  if (deadlineAt !== undefined && timeoutMs === undefined) return null;
  if (timeoutMs === undefined && !signal) return undefined;
  return {
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(signal ? { signal } : {}),
  };
}

/**
 * Re-dates the entry a refresh read, only while Redis still holds that parse
 * (shared/rss-feed-renew-script.mjs). If the entry expired during the request
 * and a foreground fetch stored a newer parse and country pool, a blind
 * rewrite would restore the older entry and orphan the newer pool. An entry
 * from before the split still carries its pool inline and is renewed as it is.
 */
async function renewFeedEntry(
  cacheKey: string,
  renewed: ParseResult,
  options?: { signal?: AbortSignal; deadlineAt?: number },
): Promise<boolean> {
  const io = redisIoOptions(options?.deadlineAt, options?.signal);
  if (io === null) return false;
  const parsedAt = renewed.parsedAt;
  if (typeof parsedAt !== 'number') {
    return await setCachedJson(cacheKey, renewed, CACHE_TTL_HEALTHY_S, false, io);
  }
  // The conditional request starts inside the hour but its 304 can land
  // later; never keep the entry past the pool its parse wrote. The expiry is
  // absolute, so a write that reaches Redis late cannot extend it.
  const now = Date.now();
  const expiresAtMs = Math.min(now + CACHE_TTL_HEALTHY_S * 1000, parsedAt + CACHE_TTL_COUNTRY_S * 1000);
  const ttlSeconds = Math.floor((expiresAtMs - now) / 1000);
  if (ttlSeconds <= 0) return true;
  if (process.env.LOCAL_API_MODE === 'tauri-sidecar') {
    // The sidecar cache is synchronous, so this compare and set cannot interleave.
    const { sidecarCacheGet, sidecarCacheSet } = await import('../../../_shared/sidecar-cache');
    const current = sidecarCacheGet(cacheKey) as { parsedAt?: unknown } | null;
    if (current?.parsedAt === parsedAt) sidecarCacheSet(cacheKey, renewed, ttlSeconds);
    return true;
  }
  const results = await runRedisPipeline(
    [[
      'EVAL', RSS_FEED_RENEW_SCRIPT, 1, cacheKey,
      String(parsedAt), JSON.stringify(renewed), String(expiresAtMs),
    ]],
    false,
    io?.timeoutMs,
    io?.signal,
  );
  // A confirmed Lua result of 0 means the original parse expired or changed
  // meanwhile (valid no-op); an empty/error pipeline means transport failure.
  return results.length === 1 && results[0]?.error === undefined;
}

export function isDueForRefresh(cached: ParseResult, now: number): boolean {
  return cached.parsedTotal > 0
    && typeof cached.fetchedAt === 'number'
    && now - cached.fetchedAt >= FEED_REFRESH_AFTER_MS;
}

/**
 * Re-confirms one cached feed parse with upstream. Never replaces a healthy
 * parse with a failure or an empty body: those leave the entry to serve until
 * it expires, when the foreground fetch path takes over as before.
 */
export async function refreshFeedCache(
  feed: ServerFeed,
  variant: string,
  cached: ParseResult,
  signal: AbortSignal = AbortSignal.timeout(FEED_TIMEOUT_MS * 2),
  deadlineAt?: number,
): Promise<FeedRefreshOutcome> {
  const lockIo = redisIoOptions(deadlineAt, signal);
  if (lockIo === null) return 'failed';
  const cacheKey = rssFeedCacheKey(variant, feed.url);
  const locked = await setCachedJsonIfAbsent(
    `rss:feed-refresh-lock:v1:${variant}:${feed.url}`,
    1,
    FEED_REFRESH_LOCK_S,
    false,
    undefined,
    lockIo,
  );
  if (signal.aborted) return 'failed';
  if (!locked) return 'locked';

  // parseRssXml drops items dated too far ahead or behind *now*. An unchanged
  // body can still change which items pass, so reparse it at least hourly, as
  // the plain one-hour TTL used to.
  const lastFullParse = cached.parsedAt ?? cached.fetchedAt ?? 0;
  const conditional = Date.now() - lastFullParse < CACHE_TTL_HEALTHY_S * 1000
    && cached.regionalEligibilityVersion === regionalEligibilityVersion(feed.url);
  const direct = await fetchRssText(feed.url, signal, conditional ? cached.validators : undefined);
  if (direct.notModified) {
    if (!conditional || signal.aborted) return 'failed';
    const renewed = await renewFeedEntry(cacheKey, { ...cached, fetchedAt: Date.now() }, { signal, deadlineAt });
    return renewed ? 'not-modified' : 'failed';
  }
  let text = direct.text;
  let source: 'direct' | 'relay' = 'direct';
  if (!text && !signal.aborted) {
    const relay = await fetchViaRelay(feed.url, signal);
    if (!relay.text) return 'failed';
    text = relay.text;
    source = 'relay';
  }
  if (!text || signal.aborted) return 'failed';
  const parsed = parseRssXml(text, feed, variant);
  // parsedTotal counts titled entries before the date gates, so it can be
  // positive with nothing usable. Only a parse with items replaces a healthy one.
  if (!parsed || parsed.items.length === 0) return 'failed';
  const now = Date.now();
  const result: ParseResult = {
    ...parsed,
    attempt: { source, failure: null, negativeCache: false },
    fetchedAt: now,
    parsedAt: now,
  };
  if (source === 'direct' && direct.validators) result.validators = direct.validators;
  const { written } = await writeFeedParseWithStatus(feed, variant, result, CACHE_TTL_HEALTHY_S, {
    cancelSignal: signal,
    ...(deadlineAt !== undefined ? { writeDeadlineAt: deadlineAt } : {}),
  });
  return written ? 'updated' : 'failed';
}

let refreshesRunning = 0;
let hungTasksRunning = 0;
const refreshQueue: Array<() => void> = [];
const inFlightBackgroundTasks = new Set<string>();

// What each request started in the background, for the [digest-attempts]
// line: production logs could not show whether a slow build was one that
// launched many refreshes (#12439). Work started with no request scope is not
// counted: it could not be told apart from another request's.
type BackgroundTaskKind = 'refresh' | 'retry' | 'probe';
type BackgroundTaskCounts = Record<BackgroundTaskKind, number>;
const backgroundTasksByRequest = new WeakMap<object, BackgroundTaskCounts>();

function backgroundTaskKey(kind: BackgroundTaskKind, variant: string, feedUrl: string): string {
  return `${kind}:${variant}:${feedUrl}`;
}

function backgroundTaskCounts(): BackgroundTaskCounts | null {
  const request = getUsageScope();
  if (!request) return null;
  let counts = backgroundTasksByRequest.get(request);
  if (!counts) {
    counts = { refresh: 0, retry: 0, probe: 0 };
    backgroundTasksByRequest.set(request, counts);
  }
  return counts;
}

interface RefreshSlotMeta {
  kind: BackgroundTaskKind;
  variant: string;
  feedName: string;
  feedUrl: string;
}

interface RefreshSlotOptions {
  deadlineAt?: number;
  taskTimeoutMs?: number;
  abortGraceMs?: number;
  minBudgetMs?: number;
  meta?: RefreshSlotMeta;
}

async function withRefreshSlot<T>(
  task: (signal: AbortSignal, taskDeadlineAt: number) => Promise<T>,
  options?: RefreshSlotOptions,
): Promise<T | undefined> {
  const enqueuedAt = Date.now();
  const deadlineAt = options?.deadlineAt ?? (enqueuedAt + BACKGROUND_WORK_DEADLINE_MS);
  const taskTimeoutMs = options?.taskTimeoutMs ?? BACKGROUND_TASK_TIMEOUT_MS;
  const abortGraceMs = options?.abortGraceMs ?? BACKGROUND_ABORT_GRACE_MS;
  const minBudgetMs = options?.minBudgetMs ?? 1;

  if (refreshesRunning >= FEED_REFRESH_CONCURRENCY) {
    const waitBudgetMs = deadlineAt - minBudgetMs - Date.now();
    if (waitBudgetMs <= 0) return undefined;
    const acquired = await new Promise<boolean>((resolve) => {
      let settled = false;
      const waiter = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(waitTimer);
        resolve(true);
      };
      const waitTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const idx = refreshQueue.indexOf(waiter);
        if (idx >= 0) refreshQueue.splice(idx, 1);
        resolve(false);
      }, waitBudgetMs);
      refreshQueue.push(waiter);
    });
    if (!acquired) return undefined;
  } else {
    if (deadlineAt - Date.now() < minBudgetMs) return undefined;
    refreshesRunning += 1;
  }

  let slotReleased = false;
  const releaseSlot = (): void => {
    if (slotReleased) return;
    slotReleased = true;
    const next = refreshQueue.shift();
    if (next) {
      next();
    } else {
      refreshesRunning -= 1;
    }
  };

  const runStartedAt = Date.now();
  const remainingMs = Math.min(taskTimeoutMs, deadlineAt - runStartedAt);
  if (remainingMs < minBudgetMs) {
    releaseSlot();
    return undefined;
  }

  const taskDeadlineAt = runStartedAt + remainingMs;
  const controller = new AbortController();
  const abortTimer = setTimeout(() => {
    controller.abort(new Error('background feed task timeout'));
  }, remainingMs);

  let settled = false;
  let hardTimer: ReturnType<typeof setTimeout> | undefined;
  let taskPromise: Promise<T>;
  try {
    taskPromise = Promise.resolve(task(controller.signal, taskDeadlineAt));
  } catch (err) {
    clearTimeout(abortTimer);
    releaseSlot();
    throw err;
  }

  return await new Promise<T | undefined>((resolve, reject) => {
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(abortTimer);
      if (hardTimer !== undefined) clearTimeout(hardTimer);
      releaseSlot();
      fn();
    };

    hardTimer = setTimeout(() => {
      hungTasksRunning += 1;
      void taskPromise.then(
        () => { hungTasksRunning = Math.max(0, hungTasksRunning - 1); },
        () => { hungTasksRunning = Math.max(0, hungTasksRunning - 1); },
      );
      const meta = options?.meta;
      const host = meta ? feedHostnameForLog(meta.feedUrl) : 'unknown';
      console.warn(
        `[feed-background] hung-task kind=${meta?.kind ?? 'unknown'} variant=${meta?.variant ?? '?'} ` +
        `host=${host} feed=${meta?.feedName ?? '?'} wait_ms=${runStartedAt - enqueuedAt} ` +
        `run_ms=${Date.now() - runStartedAt} running=${refreshesRunning} queued=${refreshQueue.length} hung=${hungTasksRunning}`,
      );
      finish(() => resolve(undefined));
    }, remainingMs + abortGraceMs);

    taskPromise.then(
      (value) => finish(() => resolve(value)),
      (err) => finish(() => reject(err)),
    );
  });
}

function noteBackgroundTask(kind: BackgroundTaskKind): void {
  const counts = backgroundTaskCounts();
  if (counts) counts[kind] += 1;
}

function dispatchBackgroundFeedTask(
  kind: BackgroundTaskKind,
  variant: string,
  feedUrl: string,
  start: BackgroundStarter,
  cacheIo?: FeedCacheIoBudget,
): void {
  if (cacheIo?.suppressBackgroundSchedule) return;
  const key = backgroundTaskKey(kind, variant, feedUrl);
  if (inFlightBackgroundTasks.has(key)) return;
  if (cacheIo?.afterBuild) {
    if (cacheIo.afterBuild(start, key) !== false) noteBackgroundTask(kind);
    return;
  }
  noteBackgroundTask(kind);
  void start();
}

// One probe per feed across concurrent builds; a probe takes at most 16 s.
const FEED_PROBE_LOCK_S = 30;
const feedProbes = new Set<Promise<unknown>>();

function runBackgroundFeedTask<T>(
  kind: BackgroundTaskKind,
  feed: ServerFeed,
  variant: string,
  task: (signal: AbortSignal, taskDeadlineAt: number) => Promise<T>,
  options?: BackgroundRunOptions,
): Promise<T | undefined> {
  const key = backgroundTaskKey(kind, variant, feed.url);
  if (inFlightBackgroundTasks.has(key)) return Promise.resolve(undefined);
  inFlightBackgroundTasks.add(key);

  const promise = withRefreshSlot(task, {
    deadlineAt: options?.deadlineAt,
    minBudgetMs: options?.minBudgetMs,
    meta: { kind, variant, feedName: feed.name, feedUrl: feed.url },
  })
    .catch(() => undefined)
    .finally(() => {
      inFlightBackgroundTasks.delete(key);
      feedProbes.delete(promise);
    });

  feedProbes.add(promise);
  if (options?.registerWaitUntil !== false) {
    const ctx = getUsageScope()?.ctx;
    if (ctx) ctx.waitUntil(promise);
  }
  return promise;
}

function scheduleBoundedFeedFetch(
  kind: 'probe' | 'retry',
  lockPrefix: string,
  lockTtlSeconds: number,
  feed: ServerFeed,
  variant: string,
  options?: BackgroundRunOptions,
  retry?: FailedFeedRetry,
): Promise<void> {
  return runBackgroundFeedTask(
    kind,
    feed,
    variant,
    async (signal, taskDeadlineAt) => {
      const lockIo = redisIoOptions(taskDeadlineAt, signal);
      if (lockIo === null) return;
      const locked = await setCachedJsonIfAbsent(
        `${lockPrefix}${variant}:${feed.url}`,
        1,
        lockTtlSeconds,
        false,
        undefined,
        lockIo,
      );
      if (!locked || signal.aborted) return;
      await fetchAndParseRss(
        feed,
        variant,
        signal,
        undefined,
        {
          readDeadlineAt: taskDeadlineAt,
          writeDeadlineAt: taskDeadlineAt,
          cancelSignal: signal,
          suppressBackgroundSchedule: true,
        },
        retry,
      );
    },
    {
      ...options,
      minBudgetMs: options?.minBudgetMs ?? MIN_PROBE_RETRY_BUDGET_MS,
    },
  ).then(() => undefined);
}

function scheduleFeedProbe(
  feed: ServerFeed,
  variant: string,
  options?: BackgroundRunOptions,
): Promise<void> {
  return scheduleBoundedFeedFetch('probe', 'rss:feed-probe-lock:v1:', FEED_PROBE_LOCK_S, feed, variant, options);
}

function scheduleFailedFeedRetry(
  feed: ServerFeed,
  variant: string,
  readRetryAt: number | undefined,
  options?: BackgroundRunOptions,
): Promise<void> {
  return scheduleBoundedFeedFetch(
    'retry',
    'rss:feed-retry-lock:v1:',
    FAILED_FEED_RETRY_AFTER_MS / 1000,
    feed,
    variant,
    options,
    { readRetryAt },
  );
}

/**
 * Stores what a retry found, only while Redis still holds the failure the
 * retry read (shared/rss-feed-renew-script.mjs).
 */
async function replaceFailedFeedEntry(
  cacheKey: string,
  entry: ParseResult,
  readRetryAt: number | undefined,
  ttlSeconds: number,
  cacheIo?: FeedCacheIoBudget,
): Promise<void> {
  if (cacheIo?.cancelSignal?.aborted) return;
  if (process.env.LOCAL_API_MODE === 'tauri-sidecar') {
    // The sidecar cache is synchronous, so this compare and set cannot interleave.
    const { sidecarCacheGet, sidecarCacheSet } = await import('../../../_shared/sidecar-cache');
    const current = sidecarCacheGet(cacheKey) as ParseResult | null;
    if (current && typeof current.attempt?.failure === 'string' && current.retryAt === readRetryAt) {
      sidecarCacheSet(cacheKey, entry, ttlSeconds);
    }
    return;
  }
  const io = redisIoOptions(cacheIo?.writeDeadlineAt, cacheIo?.cancelSignal);
  if (io === null) return;
  await runRedisPipeline(
    [[
      'EVAL', RSS_FEED_FAILURE_RENEW_SCRIPT, 1, cacheKey,
      readRetryAt === undefined ? '' : String(readRetryAt), JSON.stringify(entry), String(ttlSeconds),
    ]],
    false,
    io?.timeoutMs,
    io?.signal,
  );
}

function scheduleFeedRefresh(
  feed: ServerFeed,
  variant: string,
  cached: ParseResult,
  options?: BackgroundRunOptions,
): Promise<FeedRefreshOutcome> {
  return runBackgroundFeedTask(
    'refresh',
    feed,
    variant,
    (signal, taskDeadlineAt) => refreshFeedCache(feed, variant, cached, signal, taskDeadlineAt),
    {
      ...options,
      minBudgetMs: options?.minBudgetMs ?? MIN_REFRESH_BUDGET_MS,
    },
  ).then((outcome) => outcome ?? 'failed');
}

// Date-tag priority lists. RSS feeds typically carry <pubDate>; Atom carries
// <published>/<updated>; ArXiv (and other Dublin Core dialects) carry <dc:date>
// or <dc:Date.Issued>; some hybrid feeds emit RSS-shaped items with Atom-style
// date tags. First non-empty hit wins.
const DATE_TAG_PRIORITY = {
  rss: ['pubDate', 'dc:date', 'dc:Date.Issued', 'published'] as const,
  atom: ['published', 'updated', 'dc:date', 'dc:Date.Issued'] as const,
};

// RSS <source> is upstream-provided text. Only these server-configured
// aggregator endpoints are allowed to vouch for it as publisher provenance;
// ordinary feeds remain anchored to their configured `feed.name` label.
const TRUSTED_ORIGIN_AGGREGATOR_HOSTS = new Set(['news.google.com']);

function isTrustedOriginAggregator(feedUrl: string): boolean {
  try {
    const parsed = new URL(feedUrl);
    return TRUSTED_ORIGIN_AGGREGATOR_HOSTS.has(parsed.hostname)
      || (parsed.hostname === 'moxie.foxbusiness.com'
        && parsed.pathname.startsWith('/google-publisher/'));
  } catch {
    return false;
  }
}

function extractFirstDateTag(block: string, isAtom: boolean, lower = asciiLower(block)): string {
  const tags = isAtom ? DATE_TAG_PRIORITY.atom : DATE_TAG_PRIORITY.rss;
  for (const tag of tags) {
    const value = extractTag(block, tag, lower);
    if (value) return value;
  }
  return '';
}

/** Epoch ms of a feed date that parses and is not beyond future tolerance, clamped to now. */
function usableFeedDateMs(raw: string): number | null {
  if (!raw) return null;
  const ms = new Date(normalizeFeedDateZone(raw)).getTime();
  const now = Date.now();
  if (Number.isNaN(ms) || ms > now + FUTURE_DATE_TOLERANCE_MS) return null;
  return Math.min(ms, now);
}

/**
 * The date of a snapshot feed's channel, read from the markup before its first
 * item, so an item's own date is never mistaken for it.
 */
function channelDateMs(xml: string, xmlLower: string, isAtom: boolean): number | null {
  const opener = isAtom ? '<entry' : '<item';
  let end = xmlLower.indexOf(opener);
  while (end !== -1 && !/[\s>]/.test(xmlLower[end + opener.length] ?? '')) {
    end = xmlLower.indexOf(opener, end + 1);
  }
  const head = end === -1 ? xml : xml.slice(0, end);
  const tags = isAtom ? ['updated', 'published'] : ['pubDate', 'lastBuildDate', 'dc:date'];
  const headLower = asciiLower(head);
  for (const tag of tags) {
    const value = extractTag(head, tag, headLower);
    if (value) return usableFeedDateMs(value);
  }
  return null;
}

function feedItemLink(block: string, lower: string, sitemap: boolean, isAtom: boolean): string {
  if (isAtom) return block.match(/<link[^<>]+href=["']([^"']+)["']/)?.[1] ?? '';
  return extractTag(block, sitemap ? 'loc' : 'link', lower);
}

/** True when a link's path has one of the segments, compared whole (`video`, not `videos-of-the-week`). */
function hasExcludedPathSegment(link: string, segments: ReadonlySet<string>): boolean {
  let path: string;
  try {
    path = new URL(link).pathname;
  } catch {
    return false;
  }
  return path.split('/').some(segment => segments.has(segment));
}

function parseRssXml(xml: string, feed: ServerFeed, variant: string): ParseResult | null {
  const items: ParsedItem[] = [];
  const countryItems: NonNullable<ParseResult['countryItems']> = [];
  const alertOverflowItems: AlertOverflowItem[] = [];
  const retainCountryItems = variant === 'full';
  let parsedTotal = 0;
  let droppedUndated = 0;

  const xmlLower = asciiLower(xml);
  const sitemap = isNewsSitemap(xmlLower.slice(0, 2048));
  let matches = scanTagBlocks(xml, xmlLower, sitemap ? 'url' : 'item');
  const isAtom = !sitemap && matches.length === 0;
  if (isAtom) matches = scanTagBlocks(xml, xmlLower, 'entry');
  const excluded = feed.excludePathSegments?.length ? new Set(feed.excludePathSegments) : null;
  {
    // Rank every feed once by publication date, before the per-feed cap, so
    // a fresh item cannot sit below the cap in a relevance-ordered Google News
    // search, an editorial-order feed (NYT World) or a sitemap ordered by last
    // modification (#10978). Undated items keep feed order after dated ones.
    // Excluded paths, suffix-only titles, quote and section pages and
    // headlines the feed's category rejects drop out first so they never take a slot.
    const eligibilityCategories = FEED_ELIGIBILITY_CATEGORIES.get(feed.url);
    const ranked = matches.flatMap((block, index) => {
      const lower = asciiLower(block);
      if (sitemap && !extractTag(block, 'loc', lower)) return [];
      const title = extractTitleTag(block, sitemap ? 'news:title' : 'title', lower);
      const originPublisher = feedItemOriginPublisher(block, lower, sitemap, isAtom);
      if (!hasHeadlineText(title, originPublisher)) return [];
      if (isReferencePageTitle(title, originPublisher)) return [];
      if (eligibilityCategories && !eligibilityCategories.some(category => isCategoryEligible(category, title, originPublisher))) return [];
      if (excluded && hasExcludedPathSegment(feedItemLink(block, lower, sitemap, isAtom), excluded)) return [];
      const raw = sitemap ? extractTag(block, 'news:publication_date', lower) : extractFirstDateTag(block, isAtom, lower);
      return [{ block, index, publishedAt: usableFeedDateMs(raw) ?? -Infinity }];
    });
    ranked.sort((a, b) => (a.publishedAt === b.publishedAt ? a.index - b.index : b.publishedAt > a.publishedAt ? 1 : -1));
    matches = ranked.map(row => row.block);
  }
  const originPublisherTrusted = !isAtom && isTrustedOriginAggregator(feed.url);
  const snapshotDateMs = feed.channelDated ? channelDateMs(xml, xmlLower, isAtom) : null;
  const retainAlertOverflow = feedHeadlineLanguage(feed) === 'en'
    && (originPublisherTrusted || declaredSourceTier(feed.name) !== 4);
  const alertWindowCutoff = Date.now() - ALERT_POOL_WINDOW_MS;

  // #4920 coverage ledger: items beyond the per-feed cap were previously
  // dropped with no counter anywhere — fully invisible.
  const droppedFeedCap = Math.max(0, matches.length - ITEMS_PER_FEED);

  const parseLimit = retainCountryItems || retainAlertOverflow ? COUNTRY_ITEMS_PER_FEED : ITEMS_PER_FEED;
  // One log line per feed for gated pool links: a deep pool can drop dozens.
  const poolLinkDrops = new Map<string, number>();
  for (const [index, block] of matches.slice(0, parseLimit).entries()) {
    const blockLower = asciiLower(block);
    const forDigest = index < ITEMS_PER_FEED;

    const title = extractTitleTag(block, sitemap ? 'news:title' : 'title', blockLower);
    if (!title) continue;

    if (forDigest) parsedTotal++;

    let link: string;
    let blankedLinkHost = '';
    if (isAtom) {
      // `[^<>]+`, not `[^>]+`: an opener's scan stops at the next tag, so a
      // run of unterminated `<link` openers no longer rescans to the end.
      const hrefMatch = block.match(/<link[^<>]+href=["']([^"']+)["']/);
      link = hrefMatch?.[1] ?? '';
    } else {
      link = extractTag(block, sitemap ? 'loc' : 'link', blockLower);
    }
    // A publisher click counter carries the article URL after a `*`
    // (redir.folha.com.br/.../*https://www1.folha.uol.com.br/...). Keep the
    // article URL; the publisher-link gate below still checks its host.
    link = link.replace(/^https?:\/\/[^/?#*]+\/[^*?#]*\*(?=https?:\/\/)/i, '');
    // Strip non-HTTP links (javascript:, data:, etc.) before any downstream use.
    if (!/^https?:\/\//i.test(link)) link = '';

    // #8398: ingest-side publisher-link gate — an item whose link leaves its
    // own publisher's domain is the suspicious case. The expected set is
    // composed below (after the origin publisher is known); the check itself
    // runs per branch so a rejected link never reaches the item builders.
    // `link` is NOT cleared here: clearing would conflate "rejected" with
    // "absent" for the counters below. Each branch drops-or-blanks.

    // Strict date gate (R2): walk the dialect-specific tag priority list and
    // require at least one non-empty, parseable, non-future timestamp. Items
    // that fail the gate are dropped — never silently stamped with Date.now()
    // (which is the bug that let static institutional pages reach the brief).
    // A channel-dated snapshot feed's undated item takes the channel's date,
    // which passes the same gate.
    const pubDateStr = sitemap ? extractTag(block, 'news:publication_date', blockLower)
      : extractFirstDateTag(block, isAtom, blockLower);
    const publishedAt = pubDateStr ? usableFeedDateMs(pubDateStr) : snapshotDateMs;
    if (publishedAt === null) {
      if (forDigest) droppedUndated++;
      continue;
    }

    const extractedOriginPublisher = feedItemOriginPublisher(block, blockLower, sitemap, isAtom);
    // Ordinary feeds cannot vouch for RSS <source>. The country reader already
    // ignores untrusted origin metadata, so keep those late headlines and store
    // an empty publisher. Trusted aggregators still have the 200-character
    // identity bound.
    const originPublisher = originPublisherTrusted ? extractedOriginPublisher : '';
    if (!forDigest) {
      const wantAlertOverflow = retainAlertOverflow
        && alertOverflowItems.length < ALERT_OVERFLOW_MAX_PER_FEED
        && publishedAt >= alertWindowCutoff;
      if (!retainCountryItems && !wantAlertOverflow) {
        // Matches are sorted newest-first, so once a non-channel-dated feed
        // ages past ALERT_POOL_WINDOW_MS (or fills its overflow cap) nothing
        // later in the feed can qualify.
        if (!feed.channelDated || alertOverflowItems.length >= ALERT_OVERFLOW_MAX_PER_FEED) break;
        continue;
      }

      // #8398: beyond-cap branch (country pool + alert overflow). parseRssXml
      // is feed-scoped (it knows `feed`), so the ingest gate runs here — the
      // per-category assembly below is item-scoped and no longer knows which
      // feed an item came from (it only carries `source`, the feed label). A
      // rejected link drops the item so no hostile link reaches either pool.
      if (
        link &&
        !isItemLinkAllowed(
          link,
          { source: feed.name, originPublisher, originPublisherTrusted },
          feed,
        )
      ) {
        const host = linkHostnameForLog(link);
        poolLinkDrops.set(host, (poolLinkDrops.get(host) ?? 0) + 1);
        continue;
      }
      if (title.length <= 1000 && link.length <= 2048 && originPublisher.length <= 200) {
        if (retainCountryItems) {
          countryItems.push({
            source: feed.name, title, link, publishedAt,
            originPublisher, originPublisherTrusted,
          });
        }
        if (wantAlertOverflow) {
          const itemCredSource = resolveCredibilitySourceName({
            source: feed.name,
            originPublisher,
            originPublisherTrusted,
          });
          if (declaredSourceTier(itemCredSource) !== 4) {
            const description = extractDescription(block, isAtom, title, blockLower);
            if (
              !classifyOpinion({ title, link, description, publishedAt })
              && !classifyFeelGood({ title, link, description })
              && !classifyEphemeralLiveCoverage({ title, link, description })
              && !isNonEventAlertHeadline(title, link, originPublisher || feed.name)
            ) {
              alertOverflowItems.push({
                source: feed.name,
                title,
                link,
                linkVerified: link !== '' && !isLinkAggregatorFeed(feed),
                publishedAt,
                originPublisher,
                originPublisherTrusted,
                lang: feed.lang ?? 'en',
              });
            }
          }
        }
        continue;
      }
      continue;
    }

    const threat = classifyByKeyword(title, variant);
    const isAlert = threat.level === 'critical' || threat.level === 'high';
    const description = extractDescription(block, isAtom, title, blockLower);

    // #8398: digest branch — same ingest gate as the country-pool branch
    // above (this is the last feed-scoped point before items lose their feed;
    // see the comment there for why the gate cannot run later). The link is
    // blanked rather than the item dropped: the title still carries
    // corroboration/brief signal while no hostile link can be persisted to
    // story:track or fanned out by the relay.
    if (
      link &&
      !isItemLinkAllowed(
        link,
        { source: feed.name, originPublisher: extractedOriginPublisher, originPublisherTrusted },
        feed,
      )
    ) {
      console.warn(
        `[digest] publisher-link-gate blank feed="${feed.name}" variant=${variant} ` +
          `host="${linkHostnameForLog(link)}"`,
      );
      blankedLinkHost = forecastEvidenceLinkHost(link);
      link = '';
    }

    items.push({
      source: feed.name,
      originPublisher: extractedOriginPublisher,
      originPublisherTrusted,
      title,
      link,
      // Any link still set here passed the gate above.
      linkVerified: link !== '' && !isLinkAggregatorFeed(feed),
      ...(blankedLinkHost ? { blankedLinkHost } : {}),
      publishedAt,
      isAlert,
      level: threat.level,
      category: threat.category,
      confidence: threat.confidence,
      classSource: threat.source,
      importanceScore: 0,
      credibilityScore: 0,
      corroborationCount: 1,
      entityCorroborationCount: 0,
      lang: feed.lang ?? 'en',
      description,
      isOpinion: classifyOpinion({ title, link, description, publishedAt }),
      isFeelGood: classifyFeelGood({ title, link, description }),
      isEphemeralLiveCoverage: classifyEphemeralLiveCoverage({ title, link, description }),
      tickers: extractTickers(`${title} ${description}`, TICKER_DICTIONARY),
    });
  }

  // Per-feed structured WARN when every parsed item was dropped for missing
  // dates. Distinguishable from a genuinely empty feed (parsedTotal === 0)
  // by the keyword `FEED_HEALTH_WARNING all-undated` — log aggregation can
  // grep for it. Defers a Redis-backed health-key wiring to a follow-up;
  // see the linked plan.
  if (parsedTotal > 0 && items.length === 0 && droppedUndated > 0) {
    console.warn(
      `[digest] FEED_HEALTH_WARNING all-undated feed="${feed.name}" ` +
        `variant=${variant} parsed=${parsedTotal} dropped=${droppedUndated}`,
    );
  } else if (droppedUndated > 0) {
    console.warn(
      `[digest] partial-undated feed="${feed.name}" variant=${variant} ` +
        `parsed=${parsedTotal} dropped=${droppedUndated} kept=${items.length}`,
    );
  }

  if (poolLinkDrops.size > 0) {
    const byHost = [...poolLinkDrops].sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
    console.warn(
      `[digest] publisher-link-gate drop feed="${feed.name}" variant=${variant} ` +
        `hosts="${byHost.map(([host, n]) => `${host}:${n}`).join(',')}" ` +
        `count=${byHost.reduce((sum, [, n]) => sum + n, 0)}`,
    );
  }

  // Keep dashboard health counters even when its dated items are empty.
  // Later country entries can survive an untitled first-five window; retain
  // them while preserving the digest's empty-result counters and short TTL.
  if (parsedTotal === 0 && countryItems.length === 0 && alertOverflowItems.length === 0) return null;
  return {
    items, parsedTotal, droppedUndated,
    ...(parsedTotal > 0 ? { droppedFeedCap } : {}),
    ...(retainCountryItems ? { countryItems } : {}),
    ...(alertOverflowItems.length > 0 ? { alertOverflowItems } : {}),
  };
}

/**
 * Raw-body extractor for HTML-carrying tags (description, content:encoded,
 * summary, content). Non-greedy `[\s\S]*?` captures the full tag body including
 * nested markup; the CDATA end is anchored to the closing tag so internal `]]>`
 * sequences followed by more content do not truncate the match prematurely.
 * Returns the raw content without entity decoding — caller strips HTML and
 * decodes entities via `decodeXmlEntities`.
 */
function extractRawTagBody(xml: string, tag: string, lower = asciiLower(xml)): string {
  const cdata = matchCdataTag(xml, lower, tag);
  if (cdata !== null) return cdata;
  return matchTagBody(xml, lower, tag) ?? '';
}

/**
 * `s.replace(re, replacement)` for a global regex whose every match ends with
 * `terminator`. Each failed match attempt scans to the end of the string, so a
 * long unterminated tail (`<<<<…`, `<![CDATA[…` with no `]]>`) made the replace
 * quadratic. No match can end past the last terminator, so only the prefix
 * through it is handed to the regex, where each attempt stops at the next
 * terminator; the tail is appended unchanged. Same result as the plain replace.
 */
function replaceBeforeLast(s: string, terminator: string, re: RegExp, replacement: string): string {
  const end = s.lastIndexOf(terminator);
  if (end < 0) return s;
  const cut = end + terminator.length;
  return s.slice(0, cut).replace(re, replacement) + s.slice(cut);
}

const NBSP_ENTITY_RE = /&(?:nbsp|#0*160|#x0*a0);/gi;

function normalizeForDescriptionEquality(s: string): string {
  return s.replace(NBSP_ENTITY_RE, ' ').toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * Extract + clean the article description/summary for an RSS `<item>` or Atom
 * `<entry>` block. Picks the LONGEST non-empty candidate across the dialect's
 * tag priority list after HTML-strip + entity-decode + whitespace-normalise.
 * Returns '' when the best candidate is empty, shorter than
 * MIN_DESCRIPTION_LEN, or normalises-equal to the headline — in those cases
 * downstream consumers must fall back to the cleaned headline (R6).
 */
function extractDescription(
  block: string,
  isAtom: boolean,
  title: string,
  lower = asciiLower(block),
): string {
  const tags = isAtom ? DESCRIPTION_TAG_PRIORITY.atom : DESCRIPTION_TAG_PRIORITY.rss;

  let best = '';
  for (const tag of tags) {
    const raw = extractRawTagBody(block, tag, lower);
    if (!raw) continue;
    // Some publisher feeds place entity-encoded thumbnail markup before a
    // literal CDATA summary in one tag body (Times of India is one example).
    // Unwrap complete embedded CDATA sections before entity decoding and HTML
    // stripping; otherwise `<...>` removal consumes the wrapper and its text.
    const unwrapped = replaceBeforeLast(raw, ']]>', /<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
    const cleaned = replaceBeforeLast(decodeXmlEntities(unwrapped), '>', /<[^>]+>/g, ' ')
      .replace(NBSP_ENTITY_RE, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (cleaned.length > best.length) best = cleaned;
  }

  if (best.length === 0) return '';
  if (best.length < MIN_DESCRIPTION_LEN) return '';
  if (normalizeForDescriptionEquality(best) === normalizeForDescriptionEquality(title)) return '';

  return best.slice(0, MAX_DESCRIPTION_LEN);
}

// RSS 2.0 <source url="...">Name</source> — the originating publisher,
// emitted per item by Google News. Atom's <source> is a metadata
// CONTAINER (nested elements, no text of its own), so only the RSS
// dialect is read; extractTag's [^<]* body would not match a container
// anyway, but skipping Atom keeps that an invariant rather than a
// regex accident.
function feedItemOriginPublisher(block: string, lower: string, sitemap: boolean, isAtom: boolean): string {
  return isAtom || sitemap ? '' : extractTag(block, 'source', lower);
}

function headlineWithoutAttribution(title: string, originPublisher: string): string {
  const text = stripAttributionSuffix(title);
  if (!originPublisher || !text.endsWith(originPublisher)) return text;
  const head = text.slice(0, -originPublisher.length).trimEnd();
  return /[-\u2013\u2014|]$/.test(head) ? head.slice(0, -1) : text;
}

/** False for a title that is only an attribution suffix, such as Google News' " - Department of Justice (.gov)". */
function hasHeadlineText(title: string, originPublisher: string): boolean {
  return /[\p{L}\p{N}]/u.test(headlineWithoutAttribution(title, originPublisher));
}

// Search feeds (Google News site: queries) also return a publisher's quote,
// chart, tag and section pages under a fresh date. Their titles follow fixed
// templates, so match those templates and leave articles that merely mention
// a price or an index alone.
const REFERENCE_PAGE_TITLE_PATTERNS: readonly RegExp[] = [
  /\bStock Quote \(/, // AMD Stock Price | Advanced Micro Devices Inc. Stock Quote (U.S.: Nasdaq)
  /^\S+ \| [^|]+ Overview$/, // DJIA | Dow Jones Industrial Average Overview
  /^Check out .+ stock price \([^()]+\) in real time$/i,
  /\([^()]+\) (?:Seasonal returns chart|performance history|options chain|risk|Historical Data|Stock Price, News, Quote & History)(?: -|$)/i,
  /^TAG: /,
  /: (?:Fund )?Performance$/, // PitchBook fund profiles
  /^[A-Z-]+ News$/, // Kitco sections: COMMODITIES News
  /^CNBC (?:\w+ )?Video News Clips on /, // CNBC Asia Video News Clips on the Stock Market
  /\bNews, Opinion & Analysis$/i,
  /^Price of \w+ per (?:Pound|Ounce)$/i,
  /^(?:Live \w+ Prices|\w+ Spot Prices|\w+ Price Today) \| [^|]+ \| [^|]+$/, // Kitco: Live Gold Prices | Gold News And Analysis | Mining News
];

const REFERENCE_PAGE_TITLES = new Set([
  'about dow jones newswires',
  'my fan picks',
  'research center',
  's&p dow jones indices',
  'videos',
  'video news',
]);

/** True for a quote, chart, tag or section page that a search feed lists as an item. */
function isReferencePageTitle(title: string, originPublisher: string): boolean {
  // Google News can repeat the source suffix: "Research Center - PitchBook - PitchBook".
  const headline = headlineWithoutAttribution(headlineWithoutAttribution(title, originPublisher).trimEnd(), originPublisher).trim();
  if (REFERENCE_PAGE_TITLES.has(headline.toLowerCase())) return true;
  return REFERENCE_PAGE_TITLE_PATTERNS.some(pattern => pattern.test(headline));
}

// Headlines are displayed as text, and some publishers (The Korea Herald) put
// HTML-escaped text inside CDATA: "Sudan&apos;s capital". Left encoded, it took
// a different story key from the plain wording, and an alert already sent went
// out again on 2026-11-23. A bare `&` is not an entity and stays as it is.
// scripts/lib/alert-reference-capture.mjs (#11492) reads feed tags through it,
// so the recorder shares these linear scanners instead of a regex copy.
export function extractTitleTag(xml: string, tag: string, lower = asciiLower(xml)): string {
  const cdata = matchCdataTag(xml, lower, tag);
  if (cdata !== null) return decodeXmlEntities(cdata.trim());
  return extractTag(xml, tag, lower);
}

function extractTag(xml: string, tag: string, lower = asciiLower(xml)): string {
  const cdata = matchCdataTag(xml, lower, tag);
  if (cdata !== null) return cdata.trim();

  const text = matchTagText(xml, lower, tag);
  return text !== null ? decodeXmlEntities(text.trim()) : '';
}

// ── Linear tag scanners ─────────────────────────────────────────────────────
// Feed bodies are publisher-controlled and parsed synchronously on the edge
// isolate. The lazy/`[^>]*` tag regexes these replace backtrack quadratically
// on unterminated markup (a 1 MB run of `<title` took ~2 min), so each scanner
// below reproduces one regex's first match with indexOf walks that never
// revisit a character more than a constant number of times. Tag names are
// matched literally and ASCII-case-insensitively, like the `/i` regexes did.
// `lower` must be `asciiLower(xml)`: index-aligned with `xml`, so a match
// found in `lower` is sliced from `xml` with the original case.

const JS_WHITESPACE = /\s/;

/** Lowercase A-Z only. Index-preserving, unlike toLowerCase (`İ` grows to 2 units). */
function asciiLower(s: string): string {
  return s.replace(/[A-Z]+/g, (run) => run.toLowerCase());
}

function isJsWhitespace(c: string | undefined): boolean {
  return c !== undefined && JS_WHITESPACE.test(c);
}

/**
 * For each `<tag` opener in order, yields the index of the first `>` after
 * it: where `<tag[^>]*>` ends for that opener. The `>` lookup is reused while
 * it still lies past the opener, so a run of openers before one `>` costs
 * O(n) in total.
 */
function* tagOpeners(lower: string, tag: string): Generator<number> {
  const open = `<${tag.toLowerCase()}`;
  let pos = 0;
  let gt = -1;
  for (;;) {
    const o = lower.indexOf(open, pos);
    if (o < 0) return;
    if (gt < o + open.length) gt = lower.indexOf('>', o + open.length);
    if (gt < 0) return; // no `>` after this opener, so none after a later one
    yield gt;
    pos = o + 1;
  }
}

/** Every `/<tag[\s>]([\s\S]*?)<\/tag>/gi` capture, in order (item/entry split). */
function scanTagBlocks(xml: string, lower: string, tag: string): string[] {
  const open = `<${tag}`;
  const close = `</${tag}>`;
  const blocks: string[] = [];
  let pos = 0;
  for (;;) {
    const o = lower.indexOf(open, pos);
    if (o < 0) break;
    const next = lower[o + open.length];
    if (next !== '>' && !isJsWhitespace(next)) {
      pos = o + 1;
      continue;
    }
    const bodyStart = o + open.length + 1;
    const c = lower.indexOf(close, bodyStart);
    if (c < 0) break; // no close after this opener, so none after a later one
    blocks.push(xml.slice(bodyStart, c));
    pos = c + close.length;
  }
  return blocks;
}

/** First `<tag[^>]*>\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*<\/tag>` capture (`/i`), or null. */
function matchCdataTag(xml: string, lower: string, tag: string): string | null {
  const close = `</${tag.toLowerCase()}>`;
  let lastGt = -1;
  let bodyStart = -1;
  for (const gt of tagOpeners(lower, tag)) {
    if (gt !== lastGt) {
      // Openers sharing one `>` share the same verdict.
      lastGt = gt;
      let j = gt + 1;
      while (isJsWhitespace(lower[j])) j++;
      bodyStart = lower.startsWith('<![cdata[', j) ? j + 9 : -1;
    }
    if (bodyStart < 0) continue;
    // The first CDATA opener decides: a later opener's body starts later, so
    // it cannot reach a terminator this one did not.
    let k = lower.indexOf(']]>', bodyStart);
    while (k >= 0) {
      let j = k + 3;
      while (isJsWhitespace(lower[j])) j++;
      if (lower.startsWith(close, j)) return xml.slice(bodyStart, k);
      k = lower.indexOf(']]>', k + 1);
    }
    return null;
  }
  return null;
}

/** First `<tag[^>]*>([^<]*)<\/tag>` capture (`/i`), or null. */
function matchTagText(xml: string, lower: string, tag: string): string | null {
  const close = `</${tag.toLowerCase()}>`;
  let lastGt = -1;
  let lt = -1;
  for (const gt of tagOpeners(lower, tag)) {
    if (gt !== lastGt) {
      lastGt = gt;
      lt = lower.indexOf('<', gt + 1);
    }
    if (lt < 0) return null; // no `<` left for any later opener either
    if (lower.startsWith(close, lt)) return xml.slice(gt + 1, lt);
  }
  return null;
}

/** First `<tag[^>]*>([\s\S]*?)<\/tag>` capture (`/i`), or null. */
function matchTagBody(xml: string, lower: string, tag: string): string | null {
  for (const gt of tagOpeners(lower, tag)) {
    // The first opener decides: a later one's body starts no earlier.
    const c = lower.indexOf(`</${tag.toLowerCase()}>`, gt + 1);
    return c < 0 ? null : xml.slice(gt + 1, c);
  }
  return null;
}

/**
 * `String.fromCodePoint` throws `RangeError` on anything outside the Unicode
 * range, which would turn one malformed numeric reference into a failed feed
 * parse. Drop those instead. `fromCharCode` is not usable here: it truncates to
 * 16 bits, so `&#128512;` decoded to U+F600 (a private-use glyph) rather than 😀.
 */
function decodeNumericReference(codePoint: number): string {
  return Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
    ? String.fromCodePoint(codePoint)
    : '';
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (_, n) => decodeNumericReference(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, n) => decodeNumericReference(parseInt(n, 16)))
    // `&amp;` MUST be decoded last. Decoding it first turns the escaped
    // ampersand of `&amp;lt;` into a live `&`, which the very next replace then
    // consumes as `&lt;` — one pass decoding twice.
    .replace(/&amp;/g, '&');
}

/**
 * Validates a raw `getCachedJsonBatch` hit at the trust boundary before any
 * field reaches a typed `ParsedItem`. `level`/`category` on `ParsedItem` are
 * declared `string`/`ThreatLevel`-derived, but the cache is Redis-backed JSON
 * — an unrelated payload shape (stale schema, another feature's cache
 * collision, hand-edited Redis value) parses fine as JSON while carrying a
 * non-string, missing, or object/array `level`/`category`. Returns null
 * unless BOTH fields are actually strings, so callers never need a
 * downstream `typeof` guard before assigning onto `item.category`.
 */
function parseClassifyCacheHit(raw: unknown): { level: string; category: string } | null {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { level, category } = raw as Record<string, unknown>;
  if (typeof level !== 'string' || typeof category !== 'string') return null;
  return { level, category };
}

async function enrichWithAiCache(
  items: ParsedItem[],
  lang = 'en',
  opts?: { deadlineAt?: number; signal?: AbortSignal },
): Promise<void> {
  if (opts?.signal?.aborted) return;
  if (opts?.deadlineAt !== undefined && redisTimeoutForDeadline(opts.deadlineAt) === undefined) {
    return;
  }
  // Apply the LLM cache to BOTH 'keyword' and 'keyword-historical-downgrade'
  // sources. The historical-downgrade path forced an info level based on a
  // headline-shape heuristic; the LLM cache (when warmed) is a stronger
  // signal and should be allowed to either confirm or override.
  const candidates = items.filter(
    i => i.classSource === 'keyword' || i.classSource === 'keyword-historical-downgrade',
  );
  if (candidates.length === 0) return;

  // Use the canonical buildClassifyCacheKey from intelligence/v1/_shared
  // so the cache prefix (currently classify:sebuf:v6:) lives in exactly
  // one place — bumping it again only requires touching _shared.ts and
  // the relay's independent .cjs helper. See U4 of the plan.
  // Titles are independent — hash them concurrently instead of N sequential
  // WebCrypto hops on this hot fast-tier surface.
  const keyed = await Promise.all(
    candidates.map((item) => buildClassifyCacheKey(item.title).then((key) => ({ key, item }))),
  );
  if (opts?.signal?.aborted) return;
  const keyMap = new Map<string, ParsedItem[]>();
  for (const { key, item } of keyed) {
    const existing = keyMap.get(key) ?? [];
    existing.push(item);
    keyMap.set(key, existing);
  }

  // #12282: the relay labels a local-language edition's own headlines from its
  // label pool under a language-scoped key, read only by that edition. The
  // shared label, when the English pass wrote one, is read first and wins.
  const scopedKeyMap = new Map<string, ParsedItem[]>();
  if (lang !== 'en') {
    for (const { key, item } of keyed) {
      if (!isHeadlineInLanguage(item, lang)) continue;
      const scopedKey = labelPoolClassifyKey(key, lang);
      scopedKeyMap.set(scopedKey, [...(scopedKeyMap.get(scopedKey) ?? []), item]);
    }
  }

  let batchOptions: BatchJsonReadOptions | undefined;
  if (opts?.deadlineAt !== undefined || opts?.signal !== undefined) {
    let timeoutMs: number | undefined;
    if (opts.deadlineAt !== undefined) {
      timeoutMs = redisTimeoutForDeadline(opts.deadlineAt);
      if (timeoutMs === undefined) return;
    }
    batchOptions = {
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    };
  }

  const cached = batchOptions
    ? await getCachedJsonBatch([...keyMap.keys(), ...scopedKeyMap.keys()], false, batchOptions)
    : await getCachedJsonBatch([...keyMap.keys(), ...scopedKeyMap.keys()]);
  if (opts?.signal?.aborted) return;

  for (const [key, relatedItems] of [...keyMap, ...scopedKeyMap]) {
    const hit = parseClassifyCacheHit(cached.get(key));
    // `hit.level === '_skip'` is currently unreachable and kept only as
    // defence-in-depth: both relay skip-writes emit `{ level: '_skip',
    // timestamp }` with no `category` (scripts/ais-relay.cjs:3892, :3968),
    // so the shape check above already rejects them and `!hit` catches them
    // here. It stays because it is the correct guard the moment any writer
    // starts pairing the sentinel with a category — do not read it as the
    // operative skip check today. Locked by the `_skip` cases in
    // tests/news-classify-cache-hit-validation.test.mts.
    if (!hit || hit.level === '_skip' || !hit.level || !hit.category) continue;
    // Shape is the parser's job; the value policy is ours. A level or category
    // outside the classify enum never reaches item.category, which the
    // dashboard renders as a badge.
    if (!isValidClassifyHit(hit)) continue;

    // An edition-scoped label ranks the headline in its own edition but never
    // raises an alert: only the English pass's shared label can.
    const fromPool = scopedKeyMap.has(key);
    for (const item of relatedItems) {
      // Labelled from the shared key above; its scoped label is not read.
      if (item.classSource === 'llm') continue;
      // L3 defense-in-depth runs FIRST, BEFORE capLlmUpgrade. If the
      // title carries a historical-retrospective marker, force info
      // regardless of what the LLM cache claimed — retrospective content
      // should never ship at any non-info level.
      //
      // Why before the cap (P1 fix on PR #3429 round 3): when keyword=info
      // and hit=critical, capLlmUpgrade returns medium (info+2=medium).
      // A post-cap check on `cappedLevel === 'critical' || === 'high'`
      // would miss this — `medium` doesn't match — so the brief 2026-04-
      // 26-1302 Chernobyl-style title would have shipped at MEDIUM (which
      // still passes 'all' sensitivity briefs). Running the marker check
      // on the original hit and forcing info — not on cappedLevel — closes
      // that gap.
      //
      // Why force info unconditionally (not just critical/high): retro-
      // spective markers should suppress the LLM verdict at every non-info
      // level, including medium and low. A medium-level retrospective would
      // still ship in 'all'-sensitivity briefs; the goal of this guard is
      // "retrospective content NEVER ships, regardless of LLM verdict."
      if (hasHistoricalMarker(item.title)) {
        console.warn(
          `[classify] LLM hit forced to info by historical marker: ` +
            `keyword=${item.level} llm=${hit.level} title="${item.title.slice(0, 60)}"`,
        );
        item.level = 'info';
        item.category = hit.category;
        item.confidence = 0.9;
        item.classSource = 'llm';
        item.isAlert = false;
        continue;
      }

      // Skip the LLM cache for high-confidence keyword=critical matches
      // (confidence 0.9). Without this skip, capLlmUpgrade is a Math.min
      // — a stale or wrong LLM cache entry saying 'info' would silently
      // demote a genuine current critical event to info via min(critical,
      // info) = info, with no remaining safeguard.
      //
      // The retrospective case the prior PR #3424 wanted to handle here
      // is already handled UPSTREAM: a keyword=critical title with a
      // historical marker becomes classSource='keyword-historical-
      // downgrade' (confidence 0.85, level=info) inside classifyByKeyword
      // BEFORE reaching this function, so the L3 marker check above
      // catches it via the historical-downgrade source. Items reaching
      // here at confidence 0.9 are by construction items where the
      // keyword classifier saw a critical match AND saw no marker —
      // the safer default for those is to trust the keyword verdict.
      //
      // The L3 marker check above intentionally runs BEFORE this skip so
      // that keyword=info (confidence 0.3, no-match) titles with a
      // marker — the brief 2026-04-26-1302 "Science history: melts
      // down…" shape — still get forced to info via the cache hit.
      // Belt-and-suspenders for substring-keyword-miss contamination.
      //
      // P1 fix on PR #3429 round 4 (Greptile review on commit 96d3c12d7).
      if (0.9 <= item.confidence) continue;

      //
      // Cap the LLM upgrade at +2 tiers above the keyword classification
      // so a poisoned cache entry (e.g., "About Section 508" → high) can't
      // promote an info-keyword item past medium (info+2=medium). Legitimate
      // medium→critical upgrades (medium+2=critical) remain reachable.
      // capLlmUpgrade is a Math.min so downgrades pass through freely.
      // See LEVEL_RANK doc + R4 for the full per-keyword cap table.
      const cappedLevel = capLlmUpgrade(item.level, hit.level);
      if (cappedLevel !== hit.level) {
        console.warn(
          `[classify] LLM upgrade capped: keyword=${item.level} ` +
            `llm=${hit.level} applied=${cappedLevel} title="${item.title.slice(0, 60)}"`,
        );
      }
      item.level = cappedLevel;
      item.category = hit.category;
      item.confidence = 0.9;
      item.classSource = 'llm';
      const alertLevel = cappedLevel === 'critical' || cappedLevel === 'high';
      item.isAlert = fromPool ? item.isAlert && alertLevel : alertLevel;
    }
  }
}

// ── Story persistence tracking ────────────────────────────────────────────────

const NORMALIZED_TITLE_SCAN = 2_000;

function normalizeTitle(title: string): string {
  const stripped = stripAttributionSuffix(title.toLowerCase(), { allowPipe: false });
  const bounded = stripped.length > NORMALIZED_TITLE_SCAN
    ? stripped.slice(0, NORMALIZED_TITLE_SCAN)
    : stripped;
  return bounded
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

function entityKeysForTitle(title: string): string[] {
  const text = normalizeScoringText(title);
  const keys: string[] = [];
  for (const [entity, action] of DIPLOMACY_FLASHPOINT_PAIRS) {
    if (containsKeywordToken(text, entity) && containsKeywordToken(text, action)) keys.push(`${entity}:${action}`);
  }
  if (
    keys.length === 0 &&
    hasAnySignal(text, DIPLOMACY_KEYWORDS) &&
    hasAnySignal(text, FLASHPOINT_SCORING_KEYWORDS)
  ) {
    keys.push('generic:diplomacy-flashpoint');
  }
  return keys;
}

interface EntityCorroborationSignal {
  sourceCount: number;
  tier12SourceCount: number;
}

function computeEntityCorroborationSignals(
  items: ParsedItem[],
  nowMs = Date.now(),
): Map<string, EntityCorroborationSignal> {
  const buckets = new Map<string, { items: ParsedItem[]; sources: Set<string>; tier12Sources: Set<string> }>();
  const familyFor = wireAwareFamilyFor(items);
  for (const item of items) {
    if (!item.titleHash) continue;
    if (!Number.isFinite(item.publishedAt) || nowMs - item.publishedAt > ENTITY_CORROBORATION_WINDOW_MS) continue;
    for (const key of entityKeysForTitle(item.title)) {
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = { items: [], sources: new Set(), tier12Sources: new Set() };
        buckets.set(key, bucket);
      }
      bucket.items.push(item);
      // #6428: bucket by publisher FAMILY. Keyed on the raw feed label, one
      // newsroom's editions ("Reuters World" + "Reuters US") reached the
      // >= 2 gate below on their own and manufactured an entity-corroboration
      // signal that feeds importanceScore and the diplomacy severity
      // promotion. The tier is a property of the LABEL, so a family joins
      // tier12Sources when any of its labels is tier 1-2.
      // #6430: a trusted aggregator's originating publisher (RSS <source>)
      // outranks the feed label — a wire syndicated through a keyword feed
      // corroborates as the wire, not as the query it arrived through, and so
      // does an outlet running the wire's headline.
      const family = familyFor(item);
      if (family) {
        bucket.sources.add(family);
        if (getSourceTier(item.source) <= 2) bucket.tier12Sources.add(family);
      }
    }
  }

  const signals = new Map<string, EntityCorroborationSignal>();
  for (const bucket of buckets.values()) {
    if (bucket.sources.size < MIN_CORROBORATING_PUBLISHERS) continue;
    for (const item of bucket.items) {
      const previous = signals.get(item.titleHash!);
      signals.set(item.titleHash!, {
        sourceCount: Math.max(previous?.sourceCount ?? 0, bucket.sources.size),
        tier12SourceCount: Math.max(previous?.tier12SourceCount ?? 0, bucket.tier12Sources.size),
      });
    }
  }
  return signals;
}

function computeEntityCorroborationCounts(
  items: ParsedItem[],
  nowMs = Date.now(),
): Map<string, number> {
  const signals = computeEntityCorroborationSignals(items, nowMs);
  return new Map([...signals].map(([hash, signal]) => [hash, signal.sourceCount]));
}

interface StoryTrack {
  firstSeen: number;
  lastSeen: number;
  mentionCount: number;
  sourceCount: number;
  /** Last recorded corroboration label (#9093), `state|publishers`; absent on rows from before it. */
  label?: string;
}

/**
 * Derive the wire lifecycle phase for a story appearing in THIS build cycle.
 *
 * FADING is deliberately not derivable here. #7081 ran a bounded study against
 * frozen production evidence (tests/fixtures/story-phase-fading-study.json,
 * replayed by scripts/study-story-phase-fading.mjs) and recorded a no-go for
 * the previously documented `currentScore < 0.5 * peakScore` rule. Three
 * findings, each reproducible from that fixture:
 *
 *   1. The rule was unreachable. It read `peakScore` from the story:track hash,
 *      but the peak is written to the story:peak:v1 ZSet and that hash field has
 *      no writer — the field was absent on 14,000/14,000 sampled rows, so the
 *      branch could never be taken. The old comment here blamed "HSETNX
 *      placeholders" for both scores; that was wrong about currentScore, which
 *      is written on every cycle and was positive on all 14,000 rows.
 *
 *   2. Repaired to read the real peak, the ratio measures article age, not
 *      traction. importanceScore weights severity at 0.55 and recency at 0.10,
 *      so the score's dynamic range at fixed severity is min/max = 0.63
 *      (critical), 0.57 (high), 0.49 (medium), 0.37 (low), 0.18 (info). A
 *      critical or high story therefore cannot reach half its peak without a
 *      severity downgrade, while an info story crosses it on the recency term
 *      alone once its article passes 24h (18 -> 8). Measured on the same rows:
 *      673 firings, 670 of them info/low, and 0 of 679 critical/high rows.
 *
 *   3. Fading is not observable at this call site at all. derivePhase only runs
 *      for stories present in the current cycle, and it is handed a track whose
 *      lastSeen is `now` — a story that stopped being covered is absent from the
 *      cycle and never reaches this function. Silence, the one signal that does
 *      identify a fading story, is only visible where the non-serving population
 *      is in scope: scripts/seed-digest-notifications.mjs calls
 *      deriveNotificationStoryPhase() from shared/story-phase.js, which
 *      applies the same core mention-count/age rules documented here and
 *      additionally treats >24h of silence as fading.
 *
 * The STORY_PHASE_FADING wire value is retained for compatibility and is still
 * handled by consumers (the client alert gate suppresses it), but this handler
 * does not emit it. Do not reintroduce a score-ratio branch here without new
 * evidence that clears the acceptance bar recorded in the study.
 *
 * `nowMs` is injectable so the phase boundaries are testable without a live clock.
 */
function derivePhase(track: StoryTrack, nowMs: number = Date.now()): ProtoStoryPhase {
  const phase = deriveCoreStoryPhase(track, nowMs);
  if (phase === 'breaking') return 'STORY_PHASE_BREAKING';
  if (phase === 'developing') return 'STORY_PHASE_DEVELOPING';
  return 'STORY_PHASE_SUSTAINED';
}

/**
 * Batch-read existing story:track hashes from Redis for a list of title hashes.
 * Returns a Map<titleHash, StoryTrack>. Missing entries are absent from the map.
 *
 * `unread`, when given, receives every hash whose row could not be read (no
 * time left, a failed pipeline, or a per-command error). Absent from the map
 * then means "unknown", not "new story" (#9093 label history must not treat
 * an unread row as a first sighting and overwrite its label).
 */
async function readStoryTracks(
  titleHashes: string[],
  deadlineAt = Number.POSITIVE_INFINITY,
  unread?: Set<string>,
): Promise<Map<string, StoryTrack>> {
  if (titleHashes.length === 0) return new Map();
  // currentScore and peakScore are deliberately NOT read here. derivePhase is
  // the only consumer this handler ever had for them, and it no longer uses a
  // score at all (#7081 no-go — see derivePhase). peakScore in particular never
  // existed as a hash field: the peak lives in the story:peak:v1 ZSet, so the
  // HMGET slot returned null on every sampled production row. Dropping both
  // trims two fields from every per-story HMGET in the batch. The WRITE side is
  // unchanged — buildStoryTrackHsetFields still persists currentScore, which
  // scripts/seed-digest-notifications.mjs reads.
  const fields = ['firstSeen', 'lastSeen', 'mentionCount', 'sourceCount', STORY_LABEL_FIELD];
  const commands = titleHashes.map(h => [
    'HMGET', STORY_TRACK_KEY(h), ...fields,
  ]);
  const timeoutMs = redisTimeoutForDeadline(deadlineAt);
  if (timeoutMs === undefined) {
    for (const hash of titleHashes) unread?.add(hash);
    return new Map();
  }
  const results = await runRedisPipeline(commands, false, timeoutMs);
  const map = new Map<string, StoryTrack>();
  for (let i = 0; i < titleHashes.length; i++) {
    if (results.length !== titleHashes.length || results[i]?.error) {
      unread?.add(titleHashes[i]!);
      continue;
    }
    const vals = results[i]?.result as string[] | null;
    if (!vals || !vals[0]) continue; // firstSeen missing → new story
    map.set(titleHashes[i]!, {
      firstSeen:    Number(vals[0]),
      lastSeen:     Number(vals[1] ?? 0),
      mentionCount: Number(vals[2] ?? 0),
      sourceCount:  Number(vals[3] ?? 0),
      ...(typeof vals[4] === 'string' && vals[4] !== '' ? { label: vals[4] } : {}),
    });
  }
  return map;
}

function parseRedisTimestamp(value: unknown): number | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  if (typeof value === 'string' && value.trim().length === 0) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function chunkRedisCommands(
  commands: Array<Array<string | number>>,
  maxCommands: number = MAX_REDIS_PIPELINE_COMMANDS,
): Array<Array<Array<string | number>>> {
  if (!Number.isInteger(maxCommands) || maxCommands < 1) {
    throw new RangeError('maxCommands must be a positive integer');
  }
  const chunks: Array<Array<Array<string | number>>> = [];
  for (let offset = 0; offset < commands.length; offset += maxCommands) {
    chunks.push(commands.slice(offset, offset + maxCommands));
  }
  return chunks;
}

/**
 * Convert an absolute digest deadline into a Redis request timeout. A caller
 * must not start a request after its deadline, but a short positive remainder
 * is still useful because same-region Upstash reads normally complete far
 * below the shared five-second fallback timeout.
 */
function redisTimeoutForDeadline(deadlineAt: number): number | undefined {
  const remainingMs = deadlineAt - Date.now();
  if (remainingMs <= 0) return undefined;
  return Math.min(REDIS_PIPELINE_TIMEOUT_MS, Math.max(1, Math.ceil(remainingMs)));
}

/**
 * Return firstSeen only for a track that is safe to use as a canonical anchor.
 * Missing/legacy metadata, malformed timestamps, stale rows, and explicit
 * ineligibility all fail closed.
 */
function parseFreshEligibleTrackFirstSeen(
  row: unknown,
  freshnessCutoff: number,
): number | undefined {
  if (!Array.isArray(row) || row.length < 3 || row[2] !== '1') return undefined;
  const firstSeen = parseRedisTimestamp(row[0]);
  const lastSeen = parseRedisTimestamp(row[1]);
  if (firstSeen === undefined || lastSeen === undefined || lastSeen < freshnessCutoff) {
    return undefined;
  }
  return firstSeen;
}

interface AdoptionState {
  aliasTargetByHash: Map<string, string>;
  trackFirstSeenByHash: Map<string, number>;
  incompleteHashes: Set<string>;
}

function isCompleteRedisResult(result: unknown): result is { result: unknown } {
  if (!result || typeof result !== 'object') return false;
  const record = result as Record<string, unknown>;
  return Object.prototype.hasOwnProperty.call(record, 'result')
    && !Object.prototype.hasOwnProperty.call(record, 'error');
}

/**
 * Read the alias and track state for one adoption pass.
 *
 * Each bounded chunk starts with one MULTI/EXEC call so the alias and
 * three-field member-track read for every hash come from the same Redis
 * snapshot. Distinct non-self alias targets are then read in a second bounded
 * MULTI/EXEC call, because their keys are not known until the aliases return.
 * The reader has one absolute deadline shared by all chunks. Each Redis call
 * is tightened to the remaining budget, so a short positive remainder can
 * still serve a normal fast response without letting a slow call outlive the
 * digest. A timeout, incomplete response, command error, or deadline skip
 * leaves the affected source hashes marked incomplete; callers must use their
 * batch-derived canonical for any affected cluster.
 */
async function readAdoptionState(
  memberHashes: string[],
  freshnessCutoff: number,
  deadlineAt = Date.now() + ADOPTION_DEADLINE_MS,
): Promise<AdoptionState> {
  const aliasTargetByHash = new Map<string, string>();
  const trackFirstSeenByHash = new Map<string, number>();
  const incompleteHashes = new Set(memberHashes);

  for (let offset = 0; offset < memberHashes.length; offset += ADOPTION_BATCH_SIZE) {
    const chunk = memberHashes.slice(offset, offset + ADOPTION_BATCH_SIZE);
    const timeoutMs = redisTimeoutForDeadline(deadlineAt);
    if (timeoutMs === undefined) {
      console.warn(
        `[digest] story adoption deadline reached; skipped ${memberHashes.length - offset} member hash(es)`,
      );
      break;
    }

    const adoptionResults = await runRedisTransaction([
      ['MGET', ...chunk.map((h) => STORY_ALIAS_KEY(h))],
      ...chunk.map((h) => ['HMGET', STORY_TRACK_KEY(h), 'firstSeen', 'lastSeen', 'anchorEligible']),
    ], false, timeoutMs);

    // A response that crossed the deadline is not a usable snapshot. Do this
    // check before applying either map so no half-read can influence adoption.
    if (Date.now() > deadlineAt) {
      console.warn(
        `[digest] story adoption chunk crossed deadline; skipped ${chunk.length} member hash(es)`,
      );
      break;
    }

    const expectedLength = chunk.length + 1;
    const complete = Array.isArray(adoptionResults)
      && adoptionResults.length === expectedLength
      && adoptionResults.every(isCompleteRedisResult);
    if (!complete) {
      console.warn(
        `[digest] story adoption chunk incomplete; expected ${expectedLength} Redis result(s), got ${Array.isArray(adoptionResults) ? adoptionResults.length : 'non-array'}`,
      );
      // A failed chunk is a Redis-health signal, not a per-key miss. Stop
      // here so later chunks cannot extend the cold-path work while the
      // adoption result is already unconfirmed.
      break;
    }

    // A successful Redis response can still contain an unexpected command
    // shape. Treat that as an unconfirmed chunk, not as a cache miss that is
    // safe to combine with other members in the same cluster.
    const aliasValues = adoptionResults[0]!.result;
    const tracks = adoptionResults.slice(1);
    const validShapes = Array.isArray(aliasValues)
      && aliasValues.length === chunk.length
      && aliasValues.every((value) => value === null || typeof value === 'string')
      && tracks.every(({ result }) => Array.isArray(result) && result.length >= 3);
    if (!validShapes) {
      console.warn('[digest] story adoption chunk returned invalid Redis value shapes');
      break;
    }

    // Only a complete, error-free chunk is eligible for adoption. A normal
    // HMGET miss is [null, null, null] and contributes no live track. The
    // exact string '1' is required for eligibility; missing/legacy metadata
    // never becomes trusted merely because firstSeen is old.
    const trackRowByHash = new Map<string, unknown[]>();
    for (let i = 0; i < chunk.length; i++) {
      const row = tracks[i]!.result;
      trackRowByHash.set(chunk[i]!, row as unknown[]);
    }

    const nonSelfAliasByHash = new Map<string, string>();
    for (let i = 0; i < chunk.length; i++) {
      const target = aliasValues[i];
      const row = trackRowByHash.get(chunk[i]!)!;
      // Self-aliases are useful only when their own track is fresh and
      // explicitly eligible. Non-self aliases are held until the target's own
      // track has been read and validated below.
      // This matters when the canonical member dropped out of the batch — its
      // persisted track is the only evidence that the alias is trustworthy.
      if (
        typeof target === 'string'
        && target.length > 0
      ) {
        if (
          target === chunk[i]
          && parseFreshEligibleTrackFirstSeen(row, freshnessCutoff) !== undefined
        ) {
          aliasTargetByHash.set(chunk[i]!, target);
        } else if (target !== chunk[i]) {
          nonSelfAliasByHash.set(chunk[i]!, target);
        }
      }
    }

    const targetHashes = [...new Set(nonSelfAliasByHash.values())]
      .filter((target) => !trackRowByHash.has(target));
    const unreadableTargetHashes = new Set<string>();
    if (targetHashes.length > 0) {
      const targetTimeoutMs = redisTimeoutForDeadline(deadlineAt);
      if (targetTimeoutMs === undefined) {
        console.warn(
          `[digest] story adoption target deadline reached; skipped ${targetHashes.length} track read(s)`,
        );
        for (const target of targetHashes) unreadableTargetHashes.add(target);
      } else {
        const targetResults = await runRedisTransaction(
          targetHashes.map((target) => [
            'HMGET', STORY_TRACK_KEY(target), 'firstSeen', 'lastSeen', 'anchorEligible',
          ]),
          false,
          targetTimeoutMs,
        );

        // A response that crossed the deadline is not a usable target
        // snapshot. Treat every target as unreadable so no alias can influence
        // adoption from a half-read result.
        if (Date.now() > deadlineAt) {
          console.warn(
            `[digest] story adoption target chunk crossed deadline; skipped ${targetHashes.length} track read(s)`,
          );
          for (const target of targetHashes) unreadableTargetHashes.add(target);
        } else {
          const targetComplete = Array.isArray(targetResults)
            && targetResults.length === targetHashes.length
            && targetResults.every(isCompleteRedisResult);
          if (!targetComplete) {
            console.warn(
              `[digest] story adoption target read incomplete; expected ${targetHashes.length} Redis result(s), got ${Array.isArray(targetResults) ? targetResults.length : 'non-array'}`,
            );
            for (const target of targetHashes) unreadableTargetHashes.add(target);
          } else {
            for (let i = 0; i < targetHashes.length; i++) {
              const row = targetResults[i]!.result;
              if (!Array.isArray(row) || row.length < 3) {
                unreadableTargetHashes.add(targetHashes[i]!);
                continue;
              }
              trackRowByHash.set(targetHashes[i]!, row);
            }
          }
        }
      }
    }

    // A target row is trusted only when it carries its own fresh, eligible
    // anchor metadata. A readable but stale/ineligible/legacy row rejects the
    // alias; an unreadable row marks the source incomplete so its whole
    // cluster falls back to the batch-derived canonical.
    for (const [memberHash, target] of nonSelfAliasByHash) {
      if (unreadableTargetHashes.has(target)) {
        continue;
      }
      if (parseFreshEligibleTrackFirstSeen(trackRowByHash.get(target), freshnessCutoff) !== undefined) {
        aliasTargetByHash.set(memberHash, target);
      }
    }

    for (let i = 0; i < chunk.length; i++) {
      const firstSeen = parseFreshEligibleTrackFirstSeen(
        trackRowByHash.get(chunk[i]!),
        freshnessCutoff,
      );
      if (firstSeen !== undefined) trackFirstSeenByHash.set(chunk[i]!, firstSeen);
    }

    const affectedByUnreadableTarget = new Set<string>();
    for (const [memberHash, target] of nonSelfAliasByHash) {
      if (unreadableTargetHashes.has(target)) affectedByUnreadableTarget.add(memberHash);
    }
    for (const hash of chunk) {
      if (!affectedByUnreadableTarget.has(hash)) incompleteHashes.delete(hash);
    }
    if (unreadableTargetHashes.size > 0) {
      // A transport/incomplete/deadline failure is a Redis-health signal, not
      // a per-key miss. Stop here so later chunks cannot extend the cold-path
      // work while adoption is already unconfirmed.
      break;
    }
  }

  return { aliasTargetByHash, trackFirstSeenByHash, incompleteHashes };
}

function resolveItemOrigin(item: CredibilitySourceItem): {
  originPublisher: string;
  publisherName: string;
  credibilitySource: string;
} {
  const publisherName = item.originPublisherTrusted === true && typeof item.originPublisher === 'string'
    ? item.originPublisher.trim()
    : '';
  const credibilitySource = resolveCredibilitySourceName(item);
  // The tier table's spelling: the relay's tier lookup is exact-key.
  const originPublisher = publisherName ? declaredSourceTierKey(credibilitySource) ?? '' : '';
  return { originPublisher, publisherName, credibilitySource };
}

export function toProtoItem(item: ParsedItem, storyMeta?: ProtoStoryMeta): ProtoNewsItem {
  const { originPublisher: origin, publisherName, credibilitySource } = resolveItemOrigin(item);
  return {
    source: item.source,
    // Only a publisher with a curated tier: the aggregator's text alone is not an identity.
    originPublisher: origin,
    publisherName,
    credibilityUnassessed: !hasReviewedPropagandaRisk(credibilitySource) && declaredSourceTier(credibilitySource) === null,
    title: item.title,
    link: item.link,
    publishedAt: item.publishedAt,
    isAlert: item.isAlert,
    importanceScore: item.importanceScore,
    credibilityScore: item.credibilityScore,
    corroborationCount: item.corroborationCount ?? 0,
    storyMeta,
    threat: {
      level: LEVEL_TO_PROTO[item.level],
      category: item.category,
      confidence: item.confidence,
      source: item.classSource,
    },
    locationName: '',
    snippet: item.description ?? '',
    tickers: item.tickers ?? [],
    // Only the parser's own stamp counts: a non-empty link without it (a row
    // cached before the stamp shipped) is served as unverified.
    linkVerified: item.linkVerified === true && item.link !== '',
  };
}

const DIGEST_CATEGORY_PATTERN = /^[A-Za-z][A-Za-z0-9-]{0,39}$/;

/**
 * One category of a served digest (`?category=`), for a caller that paints a
 * single panel before it can afford the whole body: the dashboard's first
 * panel asks for ~5 KB in place of ~72 KB.
 *
 * Applied to the response only. The request runs the same pipeline as an
 * unfiltered one, so the digest cache, the last-good snapshot and story
 * tracking are always written from the whole digest, never from a slice.
 * `coverage` keeps the whole digest's state and feed counts, and counts the
 * items and publishers of the response actually returned, as its contract
 * says; `feedStatuses` is per feed, not per category, and is left out.
 */
export function sliceDigestCategory(digest: ListFeedDigestResponse, category: string): ListFeedDigestResponse {
  const bucket = Object.prototype.hasOwnProperty.call(digest.categories, category) ? digest.categories[category] : undefined;
  const items = bucket?.items ?? [];
  return {
    ...digest,
    categories: bucket ? { [category]: bucket } : {},
    feedStatuses: {},
    ...(digest.coverage ? {
      coverage: {
        ...digest.coverage,
        itemsServed: items.length,
        // The served item's publisherName is the trusted origin publisher of an
        // aggregator feed, which is what the whole digest counts by.
        publisherCount: new Set(items.map((i) => publisherFamilyFor(i?.publisherName || i?.source || ''))).size,
      },
    } : {}),
  };
}

export async function listFeedDigest(
  ctx: ServerContext,
  req: ListFeedDigestRequest,
): Promise<ListFeedDigestResponse> {
  const category = req.category ?? '';
  if (category !== '' && (typeof category !== 'string' || !DIGEST_CATEGORY_PATTERN.test(category))) {
    throw new ValidationError([{ field: 'category', description: 'must be a digest category name' }]);
  }
  const refreshHold = createRefreshHold();
  try {
    const digest = await listWholeFeedDigest(ctx, req, refreshHold);
    return category ? sliceDigestCategory(digest, category) : digest;
  } finally {
    const backgroundWork = refreshHold.handlerOver();
    if (backgroundWork) {
      const usageCtx = getUsageScope()?.ctx;
      if (usageCtx) usageCtx.waitUntil(backgroundWork);
    }
  }
}

async function listWholeFeedDigest(
  ctx: ServerContext,
  req: ListFeedDigestRequest,
  refreshHold: RefreshHold,
): Promise<ListFeedDigestResponse> {
  const variant = VALID_VARIANTS.has(req.variant) ? req.variant : 'full';
  const lang = req.lang === undefined || req.lang === '' ? 'en' : req.lang;
  if (typeof lang !== 'string' || !DIGEST_LANGUAGES.has(lang)) {
    throw new ValidationError([{ field: 'lang', description: 'must be a lowercase two-letter language code' }]);
  }

  const digestCacheKey = `news:digest:v1:${variant}:${lang}`;
  const fallbackKey = `${variant}:${lang}`;
  const requestStart = Date.now();
  const attemptedAt = new Date(requestStart).toISOString();
  const responseDeadlineAt = requestStart + RESPONSE_DEADLINE_MS;
  // Wall-clock budget for optional tail work. The build alone can consume
  // ~19s worst case (14s fetcher timeout + a 5s sentinel write inside the
  // cache wrapper); every awaited Redis op after it must fit inside the 25s
  // Edge response ceiling minus a guard band.
  // ONE revocation read per request, started at t=0 so its worst case
  // overlaps the build instead of stacking after it. Shared by the fresh
  // serve path and both replay tiers.
  const revokedPromise = readRevokedUrlSet();

  // #7085: an empty response still carries an explicit `unavailable`
  // coverage block so clients can distinguish "nothing served" from
  // "digest temporarily absent".
  const empty = (at: string, reason: string): ListFeedDigestResponse => ({
    categories: {},
    feedStatuses: {},
    generatedAt: new Date().toISOString(),
    coverage: {
      state: 'unavailable',
      attemptedAt: at,
      itemsServed: 0,
      publisherCount: 0,
      itemsConsidered: 0,
      publishersConsidered: 0,
      feedTotal: 0,
      feedCompleted: 0,
      categoryTotal: 0,
      categoryCompleted: 0,
      categoryStates: {},
      droppedFeedCap: 0,
      droppedUndated: 0,
      droppedFreshness: 0,
      droppedCategoryCap: 0,
      servedStale: false,
      staleAgeSeconds: 0,
      staleReason: reason,
    },
  });

  /**
   * #7084: the last serving tier — the warm in-isolate cache, reached when the
   * durable snapshot was unreadable, absent, or expired. Bounded by the same
   * six-hour contract as the durable tier: the `ts` recorded at write time was
   * previously never read, so this tier could replay content of unbounded age.
   */
  const serveIsolateFallback = (
    targetLang: string,
    reason: StaleReason,
    at: string,
    revoked: RevocationRead,
  ): ListFeedDigestResponse | null => {
    const key = `${variant}:${targetLang}`;
    const entry = fallbackDigestCache.get(key);
    if (!entry) return null;
    // A serve-time hit is the strongest possible signal this key is in use, so
    // it must refresh recency — otherwise the tier evicts the very entry it
    // exists to keep warm. Safe before the gates below: a key that later proves
    // unservable is deleted outright by those branches.
    touchIsolateEntry(key);
    if (!revoked.readable) {
      // Same fail-closed rule as the durable tier: replayed content must not
      // go out unfiltered when the suppression set could not be read.
      console.warn(
        `[digest-serving] outcome=unavailable reason=revocations-unreadable variant=${variant} lang=${targetLang} tier=isolate`,
      );
      captureSilentError(new Error('revocation set unreadable on isolate serving path'), {
        tags: { surface: 'news', component: 'digest-lastgood', stage: 'revocation-read', variant, lang: targetLang },
        fingerprint: ['digest-lastgood', 'revocations-unreadable-isolate'],
      });
      return empty(at, reason);
    }
    // The body below was cached in-process, but it originated from a build or
    // a Redis read — degrade this tier on a malformed shape, never the request.
    try {
      // Suppress BEFORE the servability gate, mirroring the durable tier: a
      // fully-revoked body is not servable content, and classifying the
      // unfiltered body would serve it as a valid (empty) stale response.
      const { data, dropped } = suppressRevoked(entry.data, revoked.urls);
      // Same window policy as the durable tier — one implementation, so the
      // two replay tiers cannot drift apart on what "six hours" means.
      const verdict = classifyStaleSnapshot({ acceptedAt: entry.ts, data }, Date.now());
      if (!verdict.serve) {
        fallbackDigestCache.delete(key);
        console.log(
          `[digest-serving] tier=isolate result=${verdict.outcome} reason=${reason} variant=${variant} ` +
            `lang=${targetLang} age_s=${verdict.ageSeconds}`,
        );
        return null;
      }
      const ageSeconds = verdict.ageSeconds;
      console.log(
        `[digest-serving] outcome=isolate-fallback reason=${reason} age_s=${ageSeconds} ` +
          `variant=${variant} lang=${targetLang} revoked_urls=${revoked.urls.size} revoked_dropped=${dropped}`,
      );
      return markFallbackCoverageStale(data, at, { ageSeconds, reason });
    } catch (err) {
      fallbackDigestCache.delete(key);
      console.warn(`[digest-serving] tier=isolate result=isolate-malformed variant=${variant} lang=${targetLang}`);
      captureSilentError(err, {
        tags: { surface: 'news', component: 'digest-lastgood', stage: 'isolate-serve', variant, lang: targetLang },
        fingerprint: ['digest-lastgood', 'isolate-serve-threw'],
      });
      return null;
    }
  };

  /** Durable snapshot first, warm isolate second, English fallback for non-English third, unavailable last. */
  const serveDegraded = async (
    fallbackReason: StaleReason,
    knownAttempt: FailedDigestAttempt | null,
    preferRecentAttempt = true,
  ): Promise<ListFeedDigestResponse> => {
    if (Date.now() >= responseDeadlineAt) {
      return empty(knownAttempt?.at ?? attemptedAt, knownAttempt?.reason ?? fallbackReason);
    }
    // Start the large body read only after degradation is known. It overlaps
    // attempt recovery and the already-running revocation read without adding
    // ~126KB of Redis I/O to every healthy/cache-hit request.
    const degradedSnapshotPromise = readAcceptedSnapshot<ListFeedDigestResponse>(variant, lang);
    const fallbackAttempt = Object.freeze({ at: attemptedAt, reason: fallbackReason });
    const attempt = knownAttempt ?? await settleBeforeDeadline(
      recoverFailedAttempt(variant, lang, fallbackAttempt, preferRecentAttempt),
      responseDeadlineAt,
      fallbackAttempt,
    );
    const unavailable = empty(attempt.at, attempt.reason);
    const stale = await settleBeforeDeadline(
      serveLastGood(
        variant,
        lang,
        attempt.reason,
        attempt.at,
        revokedPromise,
        degradedSnapshotPromise,
      ),
      responseDeadlineAt,
      null,
    );
    if (stale) return stale;
    const revoked = await settleBeforeDeadline(
      revokedPromise,
      responseDeadlineAt,
      { urls: new Set<string>(), readable: false },
    );
    const isolate = serveIsolateFallback(lang, attempt.reason, attempt.at, revoked);
    if (isolate) return isolate;
    if (lang !== DEFAULT_DIGEST_LANG && revoked.readable) {
      let englishFallback: ListFeedDigestResponse | null = null;
      if (Date.now() < responseDeadlineAt) {
        englishFallback = await settleBeforeDeadline(
          serveLastGood(
            variant,
            DEFAULT_DIGEST_LANG,
            attempt.reason,
            attempt.at,
            Promise.resolve(revoked),
          ),
          responseDeadlineAt,
          null,
        );
      }
      englishFallback ??= serveIsolateFallback(DEFAULT_DIGEST_LANG, attempt.reason, attempt.at, revoked);
      if (englishFallback) {
        setResponseHeader(ctx.request, 'X-Digest-Fallback-Lang', DEFAULT_DIGEST_LANG);
        return englishFallback;
      }
    }
    console.log(`[digest-serving] outcome=unavailable reason=${attempt.reason} variant=${variant} lang=${lang}`);
    return unavailable;
  };

  let leaderSlot: ReturnType<typeof beginDigestAttempt> | null = null;
  let leaderFailure: FailedDigestAttempt | null = null;
  let leaderCancelController: AbortController | null = null;
  const failUnsettledLeaderBuild = (reason: string): void => {
    if (!leaderSlot || leaderFailure) return;
    leaderCancelController?.abort(new Error(reason));
    leaderFailure = publishFailedAttempt(variant, lang, digestCacheKey, leaderSlot, 'build-error', 30);
    completeDigestAttempt(variant, lang, leaderSlot);
  };

  try {
    // cachedFetchJsonWithMeta reports whether the fetcher actually ran, which
    // the plain wrapper hides. Publishing on a cache hit would mean a full
    // read+write of the ~126KB snapshot on EVERY request, awaited before the
    // response, and would re-stamp acceptance for content that had not changed.
    const cachedResult = await settleBeforeDeadline(
      cachedFetchJsonWithMeta<ListFeedDigestResponse>(
        digestCacheKey,
        900,
        async (fetcherSignal?: AbortSignal) => {
          const fetcherStartedAt = Date.now();
          // Enclosing caller timeout: whichever comes first between
          // cachedFetchJsonWithMeta's DIGEST_RESPONSE_TIMEOUT_MS and the outer
          // settleBeforeDeadline(responseDeadlineAt). Anchor buildDigest's
          // stage clock to that ceiling so slot wait time is deducted from
          // feed, adoption, enrichment, tracking, and ledger deadlines instead
          // of restarting a fresh budget after queuing.
          const callerDeadlineAt = Math.min(
            fetcherStartedAt + DIGEST_RESPONSE_TIMEOUT_MS,
            responseDeadlineAt,
          );
          const effectiveDigestStartedAt = callerDeadlineAt - DIGEST_RESPONSE_TIMEOUT_MS;
          const feedDeadlineAt = effectiveDigestStartedAt + OVERALL_DEADLINE_MS;
          const slotDeadlineAt = feedDeadlineAt - MIN_QUEUED_FEED_BUDGET_MS;

          const cancelController = new AbortController();
          leaderCancelController = cancelController;
          const onFetcherAbort = () => cancelController.abort(fetcherSignal?.reason);
          if (fetcherSignal) {
            if (fetcherSignal.aborted) cancelController.abort(fetcherSignal.reason);
            else fetcherSignal.addEventListener('abort', onFetcherAbort, { once: true });
          }

          leaderSlot = beginDigestAttempt(variant, lang, attemptedAt);
          try {
            const result = await withIsolateDigestBuildSlot(
              slotDeadlineAt,
              async () => {
                const revoked = await settleBeforeDeadline(
                  revokedPromise,
                  feedDeadlineAt,
                  { urls: new Set<string>(), readable: false },
                );
                if (Date.now() >= slotDeadlineAt) {
                  throw new Error('digest feed budget exhausted during revocation read');
                }
                return await buildDigest(
                  variant,
                  lang,
                  revoked.urls,
                  effectiveDigestStartedAt,
                  cancelController.signal,
                  refreshHold,
                );
              },
              cancelController.signal,
            );
            const totalItems = Object.values(result.categories).reduce((sum, b) => sum + b.items.length, 0);
            if (totalItems > 0) {
              leaderSlot = finishSuccessfulDigestAttempt(variant, lang, leaderSlot);
              return result;
            }
            leaderFailure = publishFailedAttempt(
              variant,
              lang,
              digestCacheKey,
              leaderSlot,
              'empty-rebuild',
              120,
            );
            completeDigestAttempt(variant, lang, leaderSlot);
            return null;
          } catch (err) {
            if (leaderSlot) {
              leaderFailure = publishFailedAttempt(
                variant,
                lang,
                digestCacheKey,
                leaderSlot,
                'build-error',
                30,
              );
              completeDigestAttempt(variant, lang, leaderSlot);
            }
            throw err;
          } finally {
            fetcherSignal?.removeEventListener('abort', onFetcherAbort);
          }
        },
        120,
        {
          timeoutMs: DIGEST_RESPONSE_TIMEOUT_MS,
          // The fetcher publishes attempt + sentinel atomically. Letting the
          // generic wrapper write its own sentinel first would detach identity.
          cacheFailures: false,
          cachePositiveResult: false,
          onPositiveResult: async (result) => {
            if (Date.now() - requestStart <= PUBLISH_DEADLINE_CUTOFF_MS) {
              const publication = await settleBeforeDeadline(
                publishAcceptedSnapshot(variant, lang, result, digestCacheKey, digestGateProfile(variant)),
                responseDeadlineAt,
                'unavailable',
              );
              if (publication === 'unavailable') deferDigestAttempt(digestCacheKey, 30);
              if (publication === 'accepted') await publishAcceptedLabelCounts(result, responseDeadlineAt);
            } else {
              deferDigestAttempt(digestCacheKey, 30);
              console.warn(
                `[digest-lastgood] publish skipped (over deadline budget) variant=${variant} lang=${lang} ` +
                  `elapsed_ms=${Date.now() - requestStart}`,
              );
            }
          },
          shouldFetch: () => shouldStartDigestAttempt(digestCacheKey),
        },
      ),
      responseDeadlineAt,
      { data: null, source: 'skipped', leader: false },
    );
    const { data: fresh, source } = cachedResult;

    if (fresh === null) {
      markNoCacheResponse(ctx.request);
      failUnsettledLeaderBuild('digest response deadline exceeded');
      return await serveDegraded('empty-rebuild', leaderFailure, source !== 'cache');
    }

    // LRU eviction: the legitimate variant x lang key space (135) exceeds the
    // cap, so ordinary multi-locale traffic must not wipe the warm high-traffic
    // keys (e.g. full:en) that degraded serving relies on when Redis is unreadable.
    // Map preserves insertion order, so the first key is the least-recently-used;
    // re-inserting the touched key refreshes its recency (touchIsolateEntry does
    // the same on a serve-time hit, so a key being read every request cannot be
    // evicted as "old" just because it is not due for a rebuild).
    if (!fallbackDigestCache.has(fallbackKey) && fallbackDigestCache.size >= ISOLATE_FALLBACK_MAX_KEYS) {
      evictOldestIsolateEntry();
    } else {
      fallbackDigestCache.delete(fallbackKey);
    }
    // Anchor the isolate entry to the CONTENT clock, exactly like acceptedAt:
    // stamping Date.now() re-aged unchanged content on every cache hit, so a
    // steadily-hit digest never expired from this tier and a later replay
    // reported an age measured from the last request rather than the build.
    const contentTs = Date.parse(fresh.generatedAt ?? '');
    fallbackDigestCache.set(fallbackKey, {
      data: fresh,
      ts: Number.isFinite(contentTs) ? contentTs : Date.now(),
    });
    // Revocation is a SERVE-time gate. Applying it only inside buildDigest
    // would let a cache hit replay the pre-revocation body for up to 900s.
    // The read has been in flight since t=0, so this await is essentially
    // free by the time a build has run.
    const revoked = await settleBeforeDeadline(
      revokedPromise,
      responseDeadlineAt,
      { urls: new Set<string>(), readable: false },
    );
    if (!revoked.readable) {
      console.warn(
        `[digest-serving] outcome=unavailable reason=revocations-unreadable variant=${variant} lang=${lang} tier=fresh`,
      );
      captureSilentError(new Error('revocation set unreadable on fresh serving path'), {
        tags: { surface: 'news', component: 'digest-lastgood', stage: 'revocation-read', variant, lang },
        fingerprint: ['digest-lastgood', 'revocations-unreadable-fresh'],
      });
      markNoCacheResponse(ctx.request);
      return empty(fresh.coverage?.attemptedAt || attemptedAt, '');
    }
    // #7084: while ANY revocation is live, stop feeding shared caches. This
    // endpoint is the gateway's `slow` tier (s-maxage=1800, CDN-Cache-Control
    // s-maxage=3600), so without this an operator's SADD left the revoked item
    // being served from the CDN for up to an hour from the very endpoint the
    // runbook calls clean. This does not evict copies already stored — the
    // runbook in _lastgood.ts still requires a purge for those — it stops new
    // ones accumulating for as long as the suppression is in force.
    if (revoked.urls.size > 0) markNoCacheResponse(ctx.request);
    const { data: served, dropped } = suppressRevoked(fresh, revoked.urls);
    if (dropped > 0) {
      console.log(`[digest-serving] outcome=fresh variant=${variant} lang=${lang} revoked_dropped=${dropped}`);
    }
    return served;
  } catch {
    markNoCacheResponse(ctx.request);
    // A cache-layer timeout rejects outside the fetcher. Name it from the
    // leader's request-start clock without waiting for telemetry; followers
    // recover the same in-isolate identity.
    failUnsettledLeaderBuild('digest cache-layer timeout');
    return await serveDegraded('build-error', leaderFailure);
  }
}

// Up to five commands per key, so 200 keys stay under Upstash's 1,000-command cap.
const PUBLISHER_COVERAGE_BATCH_KEYS = 200;

// Each exact headline owns one sorted set, shared by every edition. GT keeps a slower build from
// moving a family's last observation backwards; retries replace the same member.
//
// Only served headlines get a key: the relay alerts on the digest response, so
// a headline below every category cap can never be an alert title. Families
// are still collected from every accepted item that shares a served headline.
// The reader counts only the last 24 hours by score and EXPIRE retires an idle
// key, so stale members need no separate trim.
async function recordPublisherCoverage(
  items: readonly ParsedItem[],
  servedItems: readonly ParsedItem[],
  observedAt: number,
  deadlineAt: number,
): Promise<void> {
  const carriers = new Map<string, ParsedItem[]>();
  for (const item of servedItems) {
    const key = newsPublisherCoverageKey(item.title);
    if (key && !carriers.has(key)) carriers.set(key, []);
  }
  for (const item of items) carriers.get(newsPublisherCoverageKey(item.title))?.push(item);
  // The relay scores on this history (#10977), so families that carried one
  // copy count once, as in the build's own corroborationCount (#9095), and a
  // wire reprint counts as the wire. Each merged group is written under one
  // member that does not depend on item order. Reprints are found over every
  // accepted item: "<headline> - AFP" and the bare headline have two keys.
  // A reprint's own family is removed, since a build that had not seen the
  // wire wrote it, and members carry no title for a reader to fold. An edition
  // build without the wire copy writes it back, so the removed families are
  // also recorded on the headline's reprints key, and readers drop them (#11434).
  // Every build that carries the wire there keeps the record alive, including
  // one that does not carry the reprint.
  const familyFor = wireAwareFamilyFor(items);
  const groups = new Map<string, { families: Set<string>; superseded: Set<string>; carriesWire: boolean }>();
  for (const [key, sharing] of carriers) {
    const { groups: sameCopy } = detectSyndication(sharing, familyFor);
    const memberOf = new Map<string, string>();
    for (const { families } of sameCopy) {
      const member = families.find((family) => !family.startsWith('label:')) ?? families[0]!;
      for (const family of families) memberOf.set(family, member);
    }
    const families = new Set<string>();
    const superseded = new Set<string>();
    let carriesWire = false;
    for (const item of sharing) {
      const family = familyFor(item);
      if (family) families.add(memberOf.get(family) ?? family);
      if (WIRE_FAMILIES.includes(family)) carriesWire = true;
      const own = publisherFamilyForItem(item);
      if (own && own !== family) superseded.add(own);
    }
    for (const family of families) superseded.delete(family);
    groups.set(key, { families, superseded, carriesWire });
  }
  const entries = [...groups].filter(([, { families }]) => families.size > 0);
  for (let start = 0; start < entries.length; start += PUBLISHER_COVERAGE_BATCH_KEYS) {
    const timeout = redisTimeoutForDeadline(deadlineAt);
    if (!timeout) {
      console.warn(`[digest] publisher coverage write cut short: ${entries.length - start} of ${entries.length} headlines unwritten`);
      return;
    }
    const commands = entries.slice(start, start + PUBLISHER_COVERAGE_BATCH_KEYS).flatMap(([key, { families, superseded, carriesWire }]) => {
      const reprints = carriesWire ? newsPublisherReprintsKey(key) : '';
      return [
        ['ZADD', key, 'GT', ...[...families].flatMap(family => [observedAt, family])],
        ...(superseded.size ? [['ZREM', key, ...superseded]] : []),
        ['EXPIRE', key, 86_400],
        ...(reprints && superseded.size ? [['ZADD', reprints, 'GT', ...[...superseded].flatMap(family => [observedAt, family])]] : []),
        ...(reprints ? [['EXPIRE', reprints, 86_400]] : []),
      ];
    });
    const rows = await runRedisTransaction(commands, false, timeout);
    if (!redisPipelineConfirmed(rows, commands.length)) {
      console.warn('[digest] publisher coverage write unavailable');
      return;
    }
  }
}

export const ALERT_POOL_MAX_ITEMS = 300;

let headlineLanguages: Map<string, Set<string>> | undefined;
/** Feed name to the languages its headlines come in (a name can have a feed per edition). */
function headlineLanguagesBySource(): Map<string, Set<string>> {
  if (!headlineLanguages) {
    headlineLanguages = new Map();
    const feeds = [...Object.values(VARIANT_FEEDS).flatMap(byCategory => Object.values(byCategory).flat()), ...INTEL_SOURCES];
    for (const feed of feeds) {
      const languages = headlineLanguages.get(feed.name) ?? new Set<string>();
      headlineLanguages.set(feed.name, languages.add(feedHeadlineLanguage(feed)));
    }
  }
  return headlineLanguages;
}
function isHeadlineInLanguage(item: Pick<ParsedItem, 'source' | 'lang'>, lang: string): boolean {
  return headlineLanguagesBySource().get(item.source)?.has(lang) ?? item.lang === lang;
}

/**
 * #12282: the relay labels only the English digest and its alert pool, so a
 * local outlet's headline in its own edition (NOS in Dutch) kept its English
 * keyword verdict, info at confidence 0.3, and never cleared the category cap.
 * A non-English build lists its unlabelled in-language headlines here, best
 * tier first, for the relay to label under a key only this edition reads
 * (labelPoolClassifyKey), so the English edition is unchanged and these labels
 * never alert. A label lands on the next build.
 */
export const LABEL_POOL_MAX_ITEMS = 200;
// A medium label on a tier-2 outlet stops clearing a typical cap about 11 h after publication.
export const LABEL_POOL_WINDOW_MS = 12 * 60 * 60 * 1000;
// A pool is rewritten on every build; the relay ignores one older than this.
export const LABEL_POOL_TTL_SECONDS = 1800;

export function labelPoolKey(variant: string, lang: string): string {
  return `news:label-pool:v1:${variant}:${lang}`;
}

export function labelPoolClassifyKey(classifyKey: string, lang: string): string {
  return `${classifyKey}:lang:${lang}`;
}

export function labelPoolItems(servable: readonly ParsedItem[], now: number, lang: string) {
  if (lang === 'en') return [];
  const seen = new Set<string>();
  return servable
    // enrichWithAiCache keeps the keyword verdict at confidence 0.9 and above,
    // so a label for one would never be read.
    .filter(item => item.classSource !== 'llm' && item.confidence < 0.9 && item.publishedAt >= now - LABEL_POOL_WINDOW_MS && isHeadlineInLanguage(item, lang))
    .sort((a, b) => getSourceTier(a.source) - getSourceTier(b.source) || b.publishedAt - a.publishedAt)
    .filter(item => !seen.has(item.title) && seen.add(item.title))
    .slice(0, LABEL_POOL_MAX_ITEMS)
    .map(item => ({ title: item.title, source: item.source, publishedAt: item.publishedAt }));
}

async function recordLabelPool(servable: readonly ParsedItem[], variant: string, lang: string, now: number, deadlineAt: number): Promise<void> {
  const timeout = redisTimeoutForDeadline(deadlineAt);
  if (!timeout) return;
  const items = labelPoolItems(servable, now, lang);
  await runRedisTransaction([['SET', labelPoolKey(variant, lang), JSON.stringify({ generatedAt: now, items }), 'EX', LABEL_POOL_TTL_SECONDS]], false, timeout);
}

const ALERT_POOL_WINDOW_MS = 6 * 60 * 60 * 1000;
// Matches RELAY_RECENCY_MS in scripts/ais-relay.cjs: items inside the relay's
// 15-minute recency gate always rank ahead of older items when allocating the
// bounded pool slots under RELAY_GATES_READY=1.
const ALERT_POOL_FRESH_WINDOW_MS = 15 * 60 * 1000;
const ALERT_POOL_EXPLICIT_TIER4_PRIORITY = 5;

/**
 * Pool slot priority (lower wins) within each freshness band: effective Tier 1
 * wires (including wire country desks such as `Reuters — Myanmar (Burma)`) come
 * first, then global Tier 2 / corroborated stories, then Tier 3 and
 * uncorroborated local opt-in papers, then unlisted sources, and finally
 * explicit Tier 4 sources (which the relay drops under RELAY_GATES_READY).
 * Keeps a 3-hour-old Tier-1 wire story inside the 6 h window from being evicted
 * past ALERT_POOL_MAX_ITEMS by older low-tier or local-opt-in noise (#11492),
 * while keeping items inside the relay's 15-minute recency gate ahead of older
 * items.
 */
function alertPoolPriority(credibilitySource: string, scoringSource: string, corroborationCount: number): number {
  const declared = declaredSourceTier(credibilitySource);
  if (declared === 4) return ALERT_POOL_EXPLICIT_TIER4_PRIORITY;
  return effectiveImportanceTier(
    declared ?? 4,
    scoringSource,
    corroborationCount,
    LOCAL_OPT_IN_SOURCES,
  );
}

type AlertPoolCandidate = Pick<
  ParsedItem,
  'source' | 'title' | 'link' | 'publishedAt' | 'originPublisher' | 'lang'
> & {
  originPublisherTrusted?: boolean;
  linkVerified?: boolean;
  corroborationCount?: number;
  isOpinion?: boolean;
  isFeelGood?: boolean;
  isEphemeralLiveCoverage?: boolean;
};

/**
 * #10978 / #11492: the relay classifies only the served digest plus this pool,
 * so both the category cap and ITEMS_PER_FEED previously decided what could
 * alert. Write the highest-priority fresh items kept off the dashboard — both
 * category-capped `servable` rows and beyond-cap `overflow` wire rows — (6 h,
 * the relay's recency gate) for the relay to classify too. The classify cache
 * keeps each title to one model call a day. Only headlines in the digest
 * language: the build also fetches local-language outlets, and the pool once
 * filled with those and alerted each story in every language.
 */
export function alertPoolItems(
  servable: readonly ParsedItem[],
  served: readonly ParsedItem[],
  now: number,
  lang: string,
  overflow: readonly AlertOverflowItem[] = [],
) {
  const inLanguage = (item: Pick<AlertPoolCandidate, 'source' | 'lang'>) => isHeadlineInLanguage(item, lang);
  // A served copy the relay will not alert leaves its title free for a copy it will.
  const taken = new Set(served.filter(inLanguage).map(item => item.title));
  const freshCutoff = now - ALERT_POOL_FRESH_WINDOW_MS;

  // Deduplicate exact titles before ranking distinct titles for pool slots:
  // keep the newest non-explicit-Tier-4 copy so a fresher duplicate preserves
  // headroom through the relay's 15-minute publication-time recency gate, while
  // carrying the best effective tier and corroboration count seen for that
  // title into slot priority and output.
  const byTitle = new Map<string, {
    item: AlertPoolCandidate;
    originPublisher?: string;
    publisherName?: string;
    corroborationCount: number;
    priority: number;
    slotPriority: number;
  }>();

  const consider = (item: AlertPoolCandidate) => {
    if (
      taken.has(item.title)
      || !inLanguage(item)
      || item.publishedAt < now - ALERT_POOL_WINDOW_MS
      || item.isOpinion
      || item.isFeelGood
      || item.isEphemeralLiveCoverage
      || isNonEventAlertHeadline(item.title, item.link, item.originPublisher || item.source)
    ) {
      return;
    }
    const { originPublisher, publisherName, credibilitySource } = resolveItemOrigin(item);
    // When a direct feed label (e.g. `BBC Africa`, `Reuters Asia`) is not an
    // exact key in SOURCE_TIERS but resolves to a curated publisher family tier,
    // pass that tier key to the relay as `originPublisher` while keeping the
    // feed label as `publisherName` so alerts score on the family tier and still
    // display the feed name.
    const familyTierKey = !originPublisher && !Object.prototype.hasOwnProperty.call(SOURCE_TIERS, item.source)
      ? declaredSourceTierKey(credibilitySource) ?? ''
      : '';
    const relayOriginPublisher = originPublisher || familyTierKey;
    const relayPublisherName = originPublisher ? publisherName : familyTierKey ? item.source : '';
    const corroborationCount = item.corroborationCount ?? 1;
    const priority = alertPoolPriority(credibilitySource, relayOriginPublisher || item.source, corroborationCount);
    const existing = byTitle.get(item.title);
    if (!existing) {
      byTitle.set(item.title, {
        item,
        originPublisher: relayOriginPublisher,
        publisherName: relayPublisherName,
        corroborationCount,
        priority,
        slotPriority: priority,
      });
      return;
    }
    const slotPriority = Math.min(existing.slotPriority, priority);
    const mergedCorroboration = Math.max(existing.corroborationCount, corroborationCount);
    const existingTier4 = existing.priority === ALERT_POOL_EXPLICIT_TIER4_PRIORITY;
    const candidateTier4 = priority === ALERT_POOL_EXPLICIT_TIER4_PRIORITY;
    const candidateWins = (existingTier4 !== candidateTier4 && !candidateTier4)
      || (existingTier4 === candidateTier4 && (
        item.publishedAt > existing.item.publishedAt
        || (item.publishedAt === existing.item.publishedAt && priority < existing.priority)
      ));
    if (candidateWins) {
      byTitle.set(item.title, {
        item,
        originPublisher: relayOriginPublisher,
        publisherName: relayPublisherName,
        corroborationCount: mergedCorroboration,
        priority,
        slotPriority,
      });
    } else {
      if (slotPriority < existing.slotPriority) existing.slotPriority = slotPriority;
      if (mergedCorroboration > existing.corroborationCount) existing.corroborationCount = mergedCorroboration;
    }
  };

  for (const item of servable) consider(item);
  for (const item of overflow) consider(item);

  return [...byTitle.values()]
    .sort((a, b) => {
      const freshDiff = (a.item.publishedAt >= freshCutoff ? 0 : 1) - (b.item.publishedAt >= freshCutoff ? 0 : 1);
      return freshDiff || a.slotPriority - b.slotPriority || b.item.publishedAt - a.item.publishedAt;
    })
    .slice(0, ALERT_POOL_MAX_ITEMS)
    .map(({ item, originPublisher, publisherName, corroborationCount }) => ({
      title: item.title,
      source: item.source,
      // The relay scores a topic feed's item on this publisher, as for served items (#10977),
      // and labels the alert with the name the aggregator gave it.
      ...(originPublisher ? { originPublisher, publisherName } : {}),
      link: item.link,
      ...(item.linkVerified === true ? { linkVerified: true } : {}),
      publishedAt: item.publishedAt,
      corroborationCount,
    }));
}

async function recordAlertPool(
  servable: readonly ParsedItem[],
  served: readonly ParsedItem[],
  variant: string,
  lang: string,
  now: number,
  deadlineAt: number,
  overflow: readonly AlertOverflowItem[] = [],
): Promise<void> {
  const timeout = redisTimeoutForDeadline(deadlineAt);
  if (!timeout) return;
  const items = alertPoolItems(servable, served, now, lang, overflow);
  // v2: language-filtered. A relay still reading v1 loses the pool within its
  // 30 minute TTL, and the first v2 read is recorded as backlog, so the
  // refilled pool cannot alert hours-old headlines whichever side deploys first.
  await runRedisTransaction([['SET', `news:alert-pool:v2:${variant}`, JSON.stringify({ generatedAt: now, items }), 'EX', 1800]], false, timeout);
}

function redisPipelineConfirmed(
  results: Array<{ result?: unknown; error?: string }>,
  expectedCommands: number,
): boolean {
  return results.length === expectedCommands && results.every(result => !result?.error);
}

/**
 * Member pruning bounds every accumulator at ACCUMULATOR_RETENTION_MS, the
 * widest live reader's lookback (inventory on that constant). A scope is pruned
 * only when this cycle's tracking writes and the key-TTL refresh were confirmed.
 *
 * `full:en` additionally waits for FORECAST_EVIDENCE_CUTOVER_ENABLED, the
 * operator's switch for the one-time drop from ~183 days to 8. It no longer
 * waits for a backfill-certified coverage marker: that marker protected the
 * resolver's accumulator fallback, which #8995 deleted. Judging reads only the
 * evidence archive, which this prune never touches, so archive write and
 * coverage outcomes say nothing about whether the accumulator tail is still
 * needed (#7082, owner decision 2026-10-08).
 */
function shouldPruneAccumulator(options: {
  evidenceEligible: boolean;
  cutoverEnabled: boolean;
  trackingWritesConfirmed: boolean;
  accumulatorTtlConfirmed: boolean;
}): boolean {
  if (!options.trackingWritesConfirmed || !options.accumulatorTtlConfirmed) return false;
  return !options.evidenceEligible || options.cutoverEnabled;
}

/**
 * Build the HSET field list for a story:track:v1 row.
 *
 * Description is written UNCONDITIONALLY (empty string when the current
 * mention has no body). Rationale: story:track rows are collapsed by
 * normalized-title hash, so multiple wire reports of the same event share a
 * row. If we only wrote description when non-empty, an earlier mention's
 * body would persist on subsequent body-less mentions for up to STORY_TTL
 * (7 days), and consumers would unknowingly ground LLMs on "some mention's
 * body" rather than "this mention's body" — violating the grounding
 * contract advertised to brief / whyMatters / SummarizeArticle. Writing
 * empty is the authoritative signal that the current mention has no body;
 * consumers then fall back to the cleaned headline (R6) honestly, and the
 * next mention with a body re-populates the field naturally.
 *
 * #8398: log-safe host of a rejected link. Never logs the full URL — a
 * hostile link may carry a phishing path/query worth no free print.
 */
function linkHostnameForLog(link: string): string {
  return linkHostname(link) || 'unparseable';
}

/**
 * #8398: expected publisher hosts for a parsed feed item's link.
 *
 * A story link must resolve to the publisher the item claims. The expected
 * set is unioned from three server-known signals so one missing registry
 * cannot wedge a whole publisher:
 *   1. the configured feed URL's own host (`feedPublisherHost`) — the
 *      publisher domain as registered for this feed;
 *   2. the curated family table (`PUBLISHER_FAMILY_DOMAINS` behind
 *      `publisherFamilyForDomain`-style lookup) via `PUBLISHER_FAMILIES` —
 *      covers the edition/CDN split where the article host differs from the
 *      feed host (e.g. `amp.` editions);
 *   3. the trusted-aggregator origin publisher (RSS `<source>`, only when the
 *      parser marked this feed trusted) — a wire syndicated through Google
 *      News is still the wire's article, not the aggregator's;
 *   4. the feed's catalog `linkHosts`, for a feed that lists another site's
 *      pages.
 *
 * The RSS `<source>` element on an UNTRUSTED feed is upstream text and never
 * enters the set (same rule as `publisherFamilyForItem`): a hostile feed
 * cannot self-attest an arbitrary publisher domain. Returns an empty array
 * when no server-known signal exists — `isPublisherLink` then fails closed
 * and the item's link is dropped at ingest.
 */
function expectedPublisherHostsForItem(
  item: Pick<ParsedItem, 'source' | 'originPublisher' | 'originPublisherTrusted'>,
  feed: Pick<ServerFeed, 'url' | 'linkHosts'>,
): string[] {
  const hosts = new Set<string>();
  const feedHost = feedPublisherHost(feed?.url);
  if (feedHost) hosts.add(feedHost);
  for (const host of feed?.linkHosts ?? []) hosts.add(host);
  const sourceFamily = publisherFamilyFor(item?.source ?? '');
  const familyDomains = PUBLISHER_FAMILY_DOMAIN_TABLE[sourceFamily];
  if (Array.isArray(familyDomains)) for (const domain of familyDomains) hosts.add(domain);
  // Trusted-aggregator origin: map the origin NAME to its family the same
  // way corroboration does, then add that family's domains.
  if (item?.originPublisherTrusted === true) {
    const originFamily = publisherFamilyFor(item?.originPublisher ?? '');
    const originDomains = PUBLISHER_FAMILY_DOMAIN_TABLE[originFamily];
    if (Array.isArray(originDomains)) for (const domain of originDomains) hosts.add(domain);
  }
  return [...hosts];
}

// Curated link aggregators: each item links to the submitted article on any
// site, so only the URL shape is checked, never the publisher.
// Their links are not publisher-verified, so they never get `linkVerified`
// and the alert relay re-gates them.
const LINK_AGGREGATOR_FEED_HOSTS = new Set(['news.ycombinator.com', 'hnrss.org', 'lobste.rs']);

function isLinkAggregatorFeed(feed: Pick<ServerFeed, 'url'>): boolean {
  return LINK_AGGREGATOR_FEED_HOSTS.has(feedPublisherHost(feed?.url));
}

// Persistence no longer has the feed object. Recover its host from the
// server-owned registry, never from upstream item metadata. Build once so
// each story lookup stays independent of the number of configured feeds.
const registeredFeedHostsBySource = new Map<string, Set<string>>();
for (const categories of Object.values(VARIANT_FEEDS)) {
  for (const feeds of Object.values(categories)) {
    for (const feed of feeds) {
      const host = feedPublisherHost(feed.url);
      if (!host) continue;
      const hosts = registeredFeedHostsBySource.get(feed.name) ?? new Set<string>();
      hosts.add(host);
      for (const linkHost of feed.linkHosts ?? []) hosts.add(linkHost);
      registeredFeedHostsBySource.set(feed.name, hosts);
    }
  }
}

/**
 * #8398: ingest-side publisher-link gate.
 *
 * Defense in depth behind the parse-time gate in `parseRssXml`: that gate
 * covers items parsed from a feed, but `buildStoryTrackHsetFields` is also
 * reachable with reconstructed items (tests, backfills, residue replays).
 * Persisting happens here, so the check happens here too — a stored
 * hostile link is harder to contain than a rejected one, and the relay
 * fans stored rows out to every matching user.
 *
 * Recheck against the configured feed hosts, curated family domains, and
 * trusted-aggregator origin publisher. Unknown sources without a curated
 * publisher still fail closed. Item-supplied feed URLs cannot extend the
 * expected host set.
 */
function publisherGatedLink(
  item: Pick<ParsedItem, 'link' | 'source' | 'originPublisher' | 'originPublisherTrusted'>,
): string {
  const link = typeof item.link === 'string' ? item.link : '';
  if (!link) return '';
  const hosts = new Set(expectedPublisherHostsForItem(item, { url: '' }));
  for (const host of registeredFeedHostsBySource.get(item.source) ?? []) hosts.add(host);
  return isPublisherLink(link, hosts) ? link : '';
}

function storyTrackLinkForPersist(
  item: Pick<ParsedItem, 'link' | 'source' | 'originPublisher' | 'originPublisherTrusted'>,
): string {
  const link = typeof item.link === 'string' ? item.link : '';
  if (!link) return '';
  const gated = publisherGatedLink(item);
  if (gated) return gated;
  console.warn(
    `[digest] publisher-link-gate persist-blank source="${item?.source ?? ''}" ` +
      `host="${linkHostnameForLog(link)}"`,
  );
  return '';
}

function isItemLinkAllowed(
  link: string,
  item: Pick<ParsedItem, 'source' | 'originPublisher' | 'originPublisherTrusted'>,
  feed: Pick<ServerFeed, 'url' | 'linkHosts'>,
): boolean {
  if (isLinkAggregatorFeed(feed)) return linkHostname(link) !== '';
  return isPublisherLink(link, expectedPublisherHostsForItem(item, feed));
}

function buildStoryTrackHsetFields(
  item: ParsedItem,
  nowStr: string,
  score: number,
  anchorEligible = isAnchorEligible(item),
): Array<string | number> {
  return [
    'lastSeen', nowStr,
    'currentScore', score,
    // Canonical adoption may use firstSeen only when this server-derived
    // eligibility stamp is present. Legacy rows without it fail closed.
    'anchorEligible', anchorEligible ? '1' : '0',
    'title', item.title,
    // #8398: never persist a link that fails the publisher gate (see
    // storyTrackLinkForPersist above — fail-closed, blank on rejection).
    'link', storyTrackLinkForPersist(item),
    'severity', item.level,
    'lang', item.lang,
    'description', item.description ?? '',
    // Source publishedAt (the article's actual publication time as parsed
    // from the RSS pubDate or Dublin Core fallback). Persisted so READ-time
    // consumers — buildDigest's freshness floor and the U6 audit's
    // age-mode — can drop residual stale entries that pre-date an
    // ingest-side gate tightening. See:
    //   skill: ingest-gate-tightening-leaves-residue-in-read-path.
    // Defensive cast: write '' when publishedAt isn't a finite number so
    // the field never holds the literal "undefined"/"NaN" string. Read-side
    // parseInt('') yields NaN → falls through the missing-field branch
    // (treats as legacy row) instead of being mis-classified as a stale
    // row with a bogus timestamp.
    'publishedAt', Number.isFinite(item.publishedAt) ? String(item.publishedAt) : '',
    // Entity-level cross-title corroboration count. Distinct from exact
    // normalized-title sourceCount: this captures related flashpoint +
    // diplomacy reports that do not collapse into the same story hash.
    // The digest composer uses it as a narrow lead/card coherence signal.
    'entityCorroborationCount', Number.isFinite(item.entityCorroborationCount)
      ? String(item.entityCorroborationCount)
      : '0',
    // Non-event brief flag (classifyOpinion). '1' = op-ed/column or
    // historical explainer, '0' = hard news. The legacy `isOpinion` field
    // name remains for cache compatibility; buildDigest excludes '1' rows
    // from the brief pool. Written unconditionally for the same
    // shared-row reason as `description` above: story:track rows are
    // collapsed by normalised-title hash, so a stale '1' from an earlier
    // mention must be overwritten by the current mention's verdict.
    // Pre-stamp rows (ingested before this shipped) have no field at
    // all; buildDigest re-classifies those from title/link/description.
    'isOpinion', item.isOpinion ? '1' : '0',
    // Feel-good / lifestyle flag (classifyFeelGood). Sibling to
    // isOpinion — same write semantics, same buildDigest read-path
    // exclusion. Pre-stamp rows are re-classified by buildDigest from
    // title/link/description (residue catch).
    'isFeelGood', item.isFeelGood ? '1' : '0',
    // Ephemeral live-programming flag (classifyEphemeralLiveCoverage).
    // Same write semantics as the opinion/feel-good stamps: overwrite on
    // every mention so a collapsed story row reflects the current headline
    // verdict; buildDigest re-classifies pre-stamp rows for the TTL window.
    'isEphemeralLiveCoverage', item.isEphemeralLiveCoverage ? '1' : '0',
    // Event category (classifyByKeyword EventCategory enum, possibly
    // overridden by enrichWithAiCache). Persisted so the brief's
    // threads card + magazine story-page + public-thread fallback
    // can display a meaningful per-story tag instead of defaulting
    // to 'General' for every story. Defensive empty-string write on
    // missing/non-string: shared/brief-filter.js:384's
    // `asTrimmedString(raw.category) || 'General'` fallback converts
    // empty back to 'General' for graceful degradation. See plan
    // docs/plans/2026-05-17-002-fix-persist-story-track-category-plan.md.
    'category', typeof item.category === 'string' ? item.category : '',
  ];
}

function groupByTitleHash(items: readonly ParsedItem[]): Map<string, ParsedItem[]> {
  const byHash = new Map<string, ParsedItem[]>();
  for (const item of items) {
    const hash = item.titleHash;
    if (!hash) continue;
    const members = byHash.get(hash);
    if (members) members.push(item);
    else byHash.set(hash, [item]);
  }
  return byHash;
}

/**
 * #9093: this cycle's corroboration label for every served story, and the
 * changes from the label each story's track row recorded last cycle. A label
 * reads the story's whole servable cluster, because the category cap can drop a
 * member whose publisher the cluster-wide count includes. The stored source
 * roster is then capped by labelChangeFor; the publisher count is never capped.
 */
function storyLabelChanges(
  served: readonly ParsedItem[],
  servable: readonly ParsedItem[],
  tracks: ReadonlyMap<string, StoryTrack>,
  now: number,
  unread: ReadonlySet<string> = new Set(),
): { labelByHash: Map<string, string>; labelChanges: LabelChange[]; labelCounts: LabelCounts } {
  const clusterByHash = groupByTitleHash(servable);
  const labelByHash = new Map<string, string>();
  const labelChanges: LabelChange[] = [];
  const states: StoryLabel['state'][] = [];
  for (const [hash, members] of groupByTitleHash(served)) {
    const label = storyLabel(clusterByHash.get(hash) ?? members);
    // Counts describe today's labels, whether or not the track row was read.
    states.push(label.state);
    // An unread track row is unknown, not new: leave its label untouched so
    // the next cycle compares against the real previous label.
    if (unread.has(hash)) continue;
    labelByHash.set(hash, encodeStoryLabel(label));
    const lead = members.reduce((best, item) => (item.importanceScore > best.importanceScore ? item : best));
    const change = labelChangeFor(hash, tracks.get(hash)?.label, label, {
      at: now,
      title: lead.title,
      link: storyTrackLinkForPersist(lead),
      credibilityScore: lead.credibilityScore,
    });
    if (change) labelChanges.push(change);
  }
  return { labelByHash, labelChanges, labelCounts: countLabels(states, now) };
}

/**
 * #9213: the verdict every served story carries this cycle, encoded for its
 * track row. Read like storyLabelChanges, over the story's whole servable
 * cluster, but for every variant and all four states: alert and digest text
 * show it, and an untracked tier4-only story still needs saying so.
 */
function storyCorroborationByHash(
  served: readonly ParsedItem[],
  servable: readonly ParsedItem[],
): Map<string, string> {
  const clusterByHash = groupByTitleHash(servable);
  const byHash = new Map<string, string>();
  for (const [hash, members] of groupByTitleHash(served)) {
    byHash.set(hash, encodeStoryCorroboration(storyLabel(clusterByHash.get(hash) ?? members)));
  }
  return byHash;
}

/**
 * Record the items this build served in the headline history that Cmd+K
 * searches (see _headline-history.ts). Every served item is recorded, not one
 * representative per story: the alert relay titles an alert from the served
 * item, so each wording has to be findable. Links pass the same persist-time
 * publisher gate as story:track; an item whose link the gate blanks is not
 * indexed, because a result nobody can open is not a result.
 *
 * Returns whether Redis confirmed the write. Never throws: a failed history
 * write must not fail the digest build. It is reported, though: nothing else
 * watches this index, so an unconfirmed or skipped write is the only sign
 * that search is falling behind the dashboard.
 */
async function recordServedHeadlines(
  items: readonly ParsedItem[],
  variant: string,
  lang: string,
  deadlineAt = Number.POSITIVE_INFINITY,
): Promise<boolean> {
  if (items.length === 0) return true;
  const timeoutMs = redisTimeoutForDeadline(deadlineAt);
  if (timeoutMs === undefined) {
    console.warn(`[digest] headline history skipped for ${variant}:${lang}: no time left before the digest deadline`);
    return false;
  }
  try {
    const confirmed = await writeHeadlineHistory(
      items.map((item) => ({
        title: item.title,
        source: item.source,
        link: publisherGatedLink(item),
        publishedAt: item.publishedAt,
      })),
      variant,
      lang,
      Date.now(),
      timeoutMs,
    );
    if (!confirmed) console.warn(`[digest] headline history write not confirmed for ${variant}:${lang}`);
    return confirmed;
  } catch (err) {
    // Redis failures come back as an unconfirmed write above; a throw here is
    // a defect in this path, so it is reported, not only logged.
    console.warn(`[digest] headline history write failed for ${variant}:${lang}:`, err);
    captureSilentError(err, {
      tags: { surface: 'news', component: 'headline-history', stage: 'write', variant, lang },
      fingerprint: ['headline-history', 'write-threw'],
    });
    return false;
  }
}

async function writeStoryTracking(
  items: ParsedItem[],
  variant: string,
  lang: string,
  hashes: string[],
  memberHashesByFinal?: Map<string, Set<string>>,
  deadlineAt = Number.POSITIVE_INFINITY,
  clusterAnchorEligibleByHash?: ReadonlyMap<string, boolean>,
  // #9093: this cycle's corroboration label per story, persisted on the track
  // row so the next cycle can tell whether it changed. Absent → not written.
  labelByHash?: ReadonlyMap<string, string>,
  // #9213: this cycle's verdict per story for this variant, read by digest text.
  corroborationByHash?: ReadonlyMap<string, string>,
): Promise<void> {
  if (items.length === 0) return;
  if (redisTimeoutForDeadline(deadlineAt) === undefined) {
    console.warn('[digest] story tracking deadline reached before writes');
    return;
  }
  const now = Date.now();
  const accKey = DIGEST_ACCUMULATOR_KEY(variant, lang);
  // The archive/coverage keys are written raw (see the pipeline call below), so
  // getKeyPrefix() does NOT isolate them per deployment the way the accumulator
  // ZADD on the adjacent line is isolated. Preview and dev deployments share
  // this Upstash instance, and the archive and marker they would rewrite are
  // what forecast judging reads — so production is the only deployment allowed
  // to publish evidence at all.
  const productionDeployment = (process.env.VERCEL_ENV ?? 'production') === 'production';
  const evidenceEligible = isEligibleForecastEvidence(variant, lang) && productionDeployment;
  const cutoverEnabled = process.env.FORECAST_EVIDENCE_CUTOVER_ENABLED === '1';
  const coverageRead = evidenceEligible
    ? await readCachedJson(FORECAST_EVIDENCE_COVERAGE_KEY, true)
    : { status: 'miss' as const };
  const coverageReadConfirmed = !evidenceEligible || coverageRead.status !== 'error';
  const coverageBefore = evidenceEligible && coverageRead.status === 'hit'
    ? parseForecastEvidenceCoverage(coverageRead.value)
    : null;
  // #7082 evidence archive publication counters (operator visibility).
  let evidenceAttempted = 0;
  let evidenceDropped = 0;
  let trackingWritesConfirmed = true;
  let evidenceWritesConfirmed = coverageReadConfirmed;

  const runPipelineBeforeDeadline = async (
    commands: Array<Array<string | number>>,
    raw = false,
  ) => {
    const timeoutMs = redisTimeoutForDeadline(deadlineAt);
    if (timeoutMs === undefined) return [];
    return runRedisPipeline(commands, raw, timeoutMs);
  };

  // #4919/#4924: with fuzzy story identity, N same-cycle wording variants
  // share one titleHash. Mutable per-story writes (mentionCount HINCRBY,
  // HSET representative fields) must run ONCE per unique hash per cycle —
  // per-item they would inflate mentionCount by N per cycle (a 6-variant
  // story would skip DEVELOPING straight to SUSTAINED, since the read
  // path treats mentionCount as +1/cycle) and let whichever member
  // iterated last overwrite the representative fields nondeterministically.
  // Representative = highest importanceScore, tie-break newest publishedAt
  // then title — deterministic for a given batch. Per-MEMBER writes that
  // are set-shaped stay per item: SADD source (distinct-source set is the
  // point of corroboration) and ZADD peak GT (max is idempotent).
  const representativeByHash = new Map<string, ParsedItem>();
  const displayedAnchorEligibleByHash = new Map<string, boolean>();
  for (let i = 0; i < items.length; i++) {
    const hash = hashes[i]!;
    const item = items[i]!;
    if (isAnchorEligible(item)) displayedAnchorEligibleByHash.set(hash, true);
    const current = representativeByHash.get(hash);
    if (
      !current
      || item.importanceScore > current.importanceScore
      || (item.importanceScore === current.importanceScore && item.publishedAt > current.publishedAt)
      || (item.importanceScore === current.importanceScore && item.publishedAt === current.publishedAt
        && item.title < current.title)
    ) {
      representativeByHash.set(hash, item);
    }
  }

  const writtenHashes = new Set<string>();
  const aliasMembersByFinal = new Map<string, Set<string>>();
  let trackingStopped = false;
  for (let batchStart = 0; batchStart < items.length; batchStart += STORY_BATCH_SIZE) {
    const batch = items.slice(batchStart, batchStart + STORY_BATCH_SIZE);
    const commands: Array<Array<string | number>> = [];
    const evidenceBatchCommands: Array<Array<string | number>> = [];
    const accZaddMembers: Array<string | number> = [];
    const batchPeakByHash = new Map<string, number>();
    const batchSourcesByHash = new Map<string, Set<string>>();
    const nowStr = String(now);
    const ttl = STORY_TTL;

    for (let i = 0; i < batch.length; i++) {
      const item = batch[i]!;
      const hash = hashes[batchStart + i]!;
      const trackKey = STORY_TRACK_KEY(hash);
      const score = item.importanceScore;

      const prevPeak = batchPeakByHash.get(hash);
      if (prevPeak === undefined || score > prevPeak) batchPeakByHash.set(hash, score);
      let sourceSet = batchSourcesByHash.get(hash);
      if (!sourceSet) {
        sourceSet = new Set<string>();
        batchSourcesByHash.set(hash, sourceSet);
      }
      sourceSet.add(item.source);

      if (!writtenHashes.has(hash)) {
        writtenHashes.add(hash);
        const representative = representativeByHash.get(hash) ?? item;
        const hsetFieldsWithEligibility = buildStoryTrackHsetFields(
          representative,
          nowStr,
          representative.importanceScore,
          clusterAnchorEligibleByHash?.get(hash)
            ?? displayedAnchorEligibleByHash.get(hash)
            ?? false,
        );
        const anchorFieldAt = hsetFieldsWithEligibility.indexOf('anchorEligible');
        const anchorEligible = anchorFieldAt >= 0
          && hsetFieldsWithEligibility[anchorFieldAt + 1] === '1';
        const label = labelByHash?.get(hash);
        const corroboration = corroborationByHash?.get(hash);
        const baseFields = anchorFieldAt >= 0
          ? [
            ...hsetFieldsWithEligibility.slice(0, anchorFieldAt),
            ...hsetFieldsWithEligibility.slice(anchorFieldAt + 2),
          ]
          : hsetFieldsWithEligibility;
        // Eligibility is monotonic: an eligible mention upgrades the stamp on
        // the existing HSET (saving one command), while an ineligible mention
        // uses HSETNX so it can initialize 0 without erasing a prior 1.
        const hsetFields = [
          ...baseFields,
          ...(anchorEligible ? ['anchorEligible', '1'] : []),
          ...(label ? [STORY_LABEL_FIELD, label] : []),
          ...(corroboration ? [STORY_CORROBORATION_FIELD(variant, lang), corroboration] : []),
        ];
        commands.push(
          ['HINCRBY', trackKey, 'mentionCount', '1'],
          ['HSET', trackKey, ...hsetFields],
          ...(anchorEligible ? [] : [['HSETNX', trackKey, 'anchorEligible', '0']]),
          ['HSETNX', trackKey, 'firstSeen', nowStr],
          ['EXPIRE', trackKey, ttl],
        );
        accZaddMembers.push(nowStr, hash);
        // #7082 dual publication: forecast judging needs this story for up
        // to 14 days, beyond the accumulator's retention contract. The
        // evidence archive member is self-contained (title/link/description
        // ride on the member; no story:track dependency) and only the
        // full/English scope that judging actually reads is archived.
        // #8398: the evidence link rides the same persist-time gate as
        // story:track — the member is a second stored copy of the link, so
        // it must not carry a hostile URL the track row blanks.
        if (evidenceEligible) {
          const evidenceLink = storyTrackLinkForPersist(representative);
          const evidenceMember = buildForecastEvidenceMember(
            {
              hash,
              title: representative.title,
              link: evidenceLink,
              description: representative.description,
              publishedAt: representative.publishedAt,
            },
            now,
          );
          if (evidenceMember) {
            // The ZSet member is the stable story hash. Mutable lastSeen and
            // representative fields live in a self-contained, independently
            // retained record key, so refreshing one story cannot create a
            // second index member or crowd unique evidence out of the cap.
            // A blanked link never replaces a stored link for the same story (#8990).
            evidenceBatchCommands.push(buildForecastEvidenceRecordWrite(
              forecastEvidenceRecordKey(hash), evidenceMember, evidenceLink, FORECAST_EVIDENCE_TTL_S, now,
              evidenceLink ? '' : (representative.blankedLinkHost || forecastEvidenceLinkHost(representative.link)),
            ));
            evidenceBatchCommands.push(['ZADD', FORECAST_EVIDENCE_KEY, nowStr, hash]);
            evidenceAttempted += 1;
          } else {
            // Counted, but NOT folded into evidenceWritesConfirmed: nothing was
            // attempted against Redis, so this says nothing about whether the
            // writes that did happen were confirmed. evidenceDropped gates the
            // coverage advance on its own below.
            evidenceDropped += 1;
          }
        }
        // Alias rows publish canonical continuity. Keep each final-hash group
        // separate from the mutable tracking pipeline so it can be committed
        // atomically only after all base tracking writes are confirmed.
        const aliasMembers = memberHashesByFinal?.get(hash);
        if (aliasMembers?.size) aliasMembersByFinal.set(hash, new Set(aliasMembers));
      }
    }

    if (accZaddMembers.length > 0) {
      commands.push(['ZADD', accKey, ...accZaddMembers]);
    }
    for (const [hash, maxScore] of batchPeakByHash) {
      const sourcesKey = STORY_SOURCES_KEY(hash);
      const peakKey = STORY_PEAK_KEY(hash);
      const sources = [...(batchSourcesByHash.get(hash) ?? [])];
      commands.push(
        ['ZADD', peakKey, 'GT', maxScore, 'peak'],
        ['SADD', sourcesKey, ...sources],
        // #4924 review P2 (TTL ordering): EXPIRE must follow the SADD/ZADD
        // that CREATE these keys — EXPIRE on a missing key is a no-op, so
        // the pre-block ordering left brand-new story:sources/story:peak
        // keys persistent forever. Emitted once per unique hash per batch
        // after the creating writes so no future reorder can reopen the leak.
        ['EXPIRE', sourcesKey, ttl],
        ['EXPIRE', peakKey, ttl],
      );
    }

    // Tracking and evidence touch disjoint keyspaces and neither reads the
    // other's result, so evidence stays in flight while tracking chunks are
    // sent in order. Each request receives the digest's remaining budget;
    // after any failed or expired chunk we stop rather than starting more
    // writes that can outlive the cold response.
    //
    // Archive keys are deliberately raw: the Railway resolver and backfill
    // operate outside a Vercel deployment prefix and must read this same
    // durable evidence namespace.
    // Keep each record's lastSeen and its index score in the same transaction.
    // Concurrent pipelines can otherwise leave a mixed pair and block recovery.
    const evidenceTimeoutMs = redisTimeoutForDeadline(deadlineAt);
    const evidencePromise = evidenceEligible && evidenceTimeoutMs !== undefined
      ? runRedisTransaction(evidenceBatchCommands, true, evidenceTimeoutMs)
      : Promise.resolve([]);
    if (evidenceEligible && evidenceTimeoutMs === undefined) evidenceWritesConfirmed = false;
    for (const trackingChunk of chunkRedisCommands(commands)) {
      const trackingTimeoutMs = redisTimeoutForDeadline(deadlineAt);
      if (trackingTimeoutMs === undefined) {
        console.warn('[digest] story tracking deadline reached; skipped remaining writes');
        trackingWritesConfirmed = false;
        trackingStopped = true;
        break;
      }
      const trackingResults = await runRedisPipeline(trackingChunk, false, trackingTimeoutMs);
      if (!redisPipelineConfirmed(trackingResults, trackingChunk.length)) {
        trackingWritesConfirmed = false;
        trackingStopped = true;
        break;
      }
    }
    const evidenceResults = await evidencePromise;
    if (evidenceEligible) {
      if (!redisPipelineConfirmed(evidenceResults, evidenceBatchCommands.length)) {
        evidenceWritesConfirmed = false;
      }
    }
    if (trackingStopped) break;
  }

  // Alias rows decide whether a later, differently-worded batch can retain a
  // live canonical. They must never be sliced at an arbitrary pipeline
  // boundary: publish each complete canonical group atomically only after all
  // base tracking writes have confirmed. A short, shared publication lease
  // keeps separate Edge isolates and digest scopes from racing. Each Lua call
  // checks its token inside Redis, which fences an older request that was
  // delayed until after the lease expired. A group above the Redis command
  // limit is deliberately deferred; preserving its prior aliases is safer
  // than exposing a partial new cohort.
  if (trackingWritesConfirmed && aliasMembersByFinal.size > 0) {
    const aliasTimeoutMs = redisTimeoutForDeadline(deadlineAt);
    if (aliasTimeoutMs === undefined) {
      console.warn('[digest] story alias deadline reached; skipped alias publication');
      trackingWritesConfirmed = false;
    } else {
      // Keep the lease no longer than the request timeout. If an abort races
      // with a late Redis execution, its orphaned lease can then block later
      // publishers for at most the existing five-second Redis bound. A lease
      // that expires during a long publication is safe: the fenced script
      // rejects every remaining call before it writes aliases.
      const aliasLeaseMs = aliasTimeoutMs;
      const aliasLockToken = crypto.randomUUID();
      const aliasLockResults = await runRedisPipeline([[
        'SET',
        STORY_ALIAS_PUBLICATION_LOCK_KEY,
        aliasLockToken,
        'NX',
        'PX',
        aliasLeaseMs,
      ]], false, aliasTimeoutMs);
      const aliasLockAcquired = aliasLockResults.length === 1
        && aliasLockResults[0]?.result === 'OK';
      if (!aliasLockAcquired) {
        console.warn('[digest] story alias publication lease unavailable; preserved live aliases');
      } else {
        const aliasScriptCommands: Array<Array<string | number>> = [];
        for (const [hash, memberHashes] of aliasMembersByFinal) {
          if (memberHashes.size > MAX_REDIS_PIPELINE_COMMANDS) {
            console.warn(
              `[digest] deferred ${memberHashes.size} story aliases for ${hash.slice(0, 12)}; group exceeds Redis transaction limit`,
            );
            trackingWritesConfirmed = false;
            break;
          }
          const aliasKeys = [...memberHashes].map(STORY_ALIAS_KEY);
          aliasScriptCommands.push([
            'EVAL',
            STORY_ALIAS_PUBLISH_SCRIPT,
            String(aliasKeys.length + 1),
            STORY_ALIAS_PUBLICATION_LOCK_KEY,
            ...aliasKeys,
            aliasLockToken,
            hash,
            String(STORY_TTL),
          ]);
        }
        if (trackingWritesConfirmed) {
          // One EVAL is one bounded pipeline command even when the script writes
          // a full alias group. Batch the independent, fenced group scripts so
          // a high-cardinality digest cannot spend one network round-trip per
          // story; each EVAL remains atomic on Redis.
          for (const aliasScriptChunk of chunkRedisCommands(aliasScriptCommands)) {
            const groupTimeoutMs = redisTimeoutForDeadline(deadlineAt);
            if (groupTimeoutMs === undefined) {
              console.warn('[digest] story alias deadline reached; skipped remaining alias groups');
              trackingWritesConfirmed = false;
              break;
            }
            const aliasResults = await runRedisPipeline(aliasScriptChunk, false, groupTimeoutMs);
            if (
              aliasResults.length !== aliasScriptChunk.length
              || aliasResults.some((result) => result?.result !== 1)
            ) {
              console.warn('[digest] story alias publication was not confirmed; stopped remaining groups');
              trackingWritesConfirmed = false;
              break;
            }
          }
        }
      }
    }
  }

  if (redisTimeoutForDeadline(deadlineAt) === undefined) {
    console.warn('[digest] story tracking deadline reached before maintenance writes');
    return;
  }

  // Refresh accumulator TTL once per build. The TTL is abandoned-key cleanup
  // only: member retention is the explicit prune below (#7082) — millions of
  // expired members previously lived here forever because the TTL never
  // removed them.
  const accumulatorTtlCommands: Array<Array<string | number>> = [['EXPIRE', accKey, DIGEST_ACCUMULATOR_TTL]];
  const accumulatorTtlResults = await runPipelineBeforeDeadline(accumulatorTtlCommands);
  const accumulatorTtlConfirmed = redisPipelineConfirmed(accumulatorTtlResults, accumulatorTtlCommands.length);
  let coverageAdvanced = false;
  let coverageAfter = coverageBefore;
  if (evidenceEligible && coverageBefore) {
    const canAdvance = trackingWritesConfirmed && evidenceWritesConfirmed && evidenceDropped === 0;
    // Even when this cycle cannot advance the window, re-SET the marker so its
    // EX is refreshed. Otherwise a condition that recurs for 15 days (a feed
    // that keeps emitting one unbuildable item, say) lets the marker EXPIRE,
    // coverageBefore becomes null forever, and the only way back is another
    // backfill run — a self-inflicted outage on top of a recoverable blip.
    const advanced = advanceForecastEvidenceCoverage(coverageBefore, now);
    coverageAfter = canAdvance && advanced ? advanced : coverageBefore;
    const coverageCommands: Array<Array<string | number>> = [[
      'SET',
      FORECAST_EVIDENCE_COVERAGE_KEY,
      JSON.stringify(coverageAfter),
      'EX',
      FORECAST_EVIDENCE_TTL_S,
    ]];
    const coverageResults = await runPipelineBeforeDeadline(coverageCommands, true);
    coverageAdvanced = canAdvance && redisPipelineConfirmed(coverageResults, coverageCommands.length);
  }

  const pruneAllowed = shouldPruneAccumulator({
    evidenceEligible,
    cutoverEnabled,
    trackingWritesConfirmed,
    accumulatorTtlConfirmed,
  });
  let pruneConfirmed = true;
  if (pruneAllowed) {
    const prune = accumulatorPruneBounds(now);
    const pruneCommands: Array<Array<string | number>> = [['ZREMRANGEBYSCORE', accKey, prune.min, prune.max]];
    const pruneResults = await runPipelineBeforeDeadline(pruneCommands);
    // A silently-failing prune is how an unbounded key stays unbounded while
    // the operator log reports a healthy cutover.
    pruneConfirmed = redisPipelineConfirmed(pruneResults, pruneCommands.length);
  }
  const archiveMaintenanceCommands: Array<Array<string | number>> = [];
  if (evidenceEligible) {
    // Rolling archive retention + TTL (contract + guard band).
    const evidencePrune = evidencePruneBounds(now);
    archiveMaintenanceCommands.push(['ZREMRANGEBYSCORE', FORECAST_EVIDENCE_KEY, evidencePrune.min, evidencePrune.max]);
    archiveMaintenanceCommands.push(['EXPIRE', FORECAST_EVIDENCE_KEY, FORECAST_EVIDENCE_TTL_S]);
  }
  const archiveMaintenanceResults = await runPipelineBeforeDeadline(archiveMaintenanceCommands, true);
  const maintenanceConfirmed = redisPipelineConfirmed(archiveMaintenanceResults, archiveMaintenanceCommands.length);
  if (evidenceEligible) {
    // `published` counts what the confirmed pipeline actually wrote. Drops are
    // reported separately — folding them in here reported published=0 for a
    // cycle where every attempted member landed.
    const published = evidenceWritesConfirmed ? evidenceAttempted : 0;
    const message =
      `[forecast-evidence] attempted=${evidenceAttempted} published=${published} dropped=${evidenceDropped} ` +
      `coverage_read_confirmed=${coverageReadConfirmed} tracking_writes_confirmed=${trackingWritesConfirmed} ` +
      `writes_confirmed=${evidenceWritesConfirmed} coverage_advanced=${coverageAdvanced} ` +
      `accumulator_ttl_confirmed=${accumulatorTtlConfirmed} maintenance_confirmed=${maintenanceConfirmed} ` +
      `accumulator_pruned=${pruneAllowed} accumulator_prune_confirmed=${pruneConfirmed} ` +
      `cutover_enabled=${cutoverEnabled} ` +
      `key=${FORECAST_EVIDENCE_KEY} ttl_s=${FORECAST_EVIDENCE_TTL_S}`;
    if (evidenceWritesConfirmed && coverageAdvanced && maintenanceConfirmed && pruneConfirmed) console.info(message);
    else console.warn(message);
  } else if (!pruneConfirmed) {
    console.warn(`[forecast-evidence] accumulator prune unconfirmed key=${accKey}`);
  }
}

/**
 * Fetches each full-variant feed's depthUrl so its cache entry stays warm for
 * claim search. It runs beside the feed batches rather than in a batch slot,
 * so a slow depth fetch never holds back a digest feed; the build's deadline
 * signal bounds it, and a failure is ignored. Its items never reach the digest.
 */
async function warmDepthFeeds(
  entries: DigestFeedEntry[],
  variant: string,
  signal: AbortSignal,
  prefetchedCache?: BatchJsonReadResult,
  cacheIo?: FeedCacheIoBudget,
): Promise<void> {
  if (variant !== 'full' || signal.aborted || cacheIo?.cancelSignal?.aborted) return;
  const seenDepthUrls = new Set<string>();
  const depthFeeds: ServerFeed[] = [];
  for (const { feed } of entries) {
    if (!feed.depthUrl || seenDepthUrls.has(feed.depthUrl)) continue;
    seenDepthUrls.add(feed.depthUrl);
    depthFeeds.push({ name: feed.name, url: feed.depthUrl, ...(feed.lang ? { lang: feed.lang } : {}) });
  }
  await Promise.allSettled(depthFeeds.map((depthFeed) => fetchAndParseRss(depthFeed, variant, signal, prefetchedCache, cacheIo)));
}

function buildDigestFeedBatches(variant: string, lang: string): {
  allEntries: DigestFeedEntry[];
  batches: DigestFeedEntry[][];
} {
  const feedsByCategory = VARIANT_FEEDS[variant] ?? {};
  const allEntries: DigestFeedEntry[] = [];

  for (const [category, feeds] of Object.entries(feedsByCategory)) {
    const filtered = feeds.filter(f => isServerFeedReachableForLanguage(f, lang));
    for (const feed of filtered) {
      allEntries.push({ attemptId: `${category}:${allEntries.length}`, category, feed });
    }
  }

  if (variant === 'full') {
    const filteredIntel = INTEL_SOURCES.filter(f => isServerFeedReachableForLanguage(f, lang));
    for (const feed of filteredIntel) {
      allEntries.push({ attemptId: `intel:${allEntries.length}`, category: 'intel', feed });
    }
  }

  // #7083: category-fair scheduling, with the deadline-priority promise
  // kept absolute: feeds with deadlinePriority > 0 start first in a cold
  // build (the China coverage trio is market-hours critical), and the rest
  // interleave so the next wave contains the head of every eligible
  // category — a slow category can no longer push all later categories
  // behind the global deadline.
  const priorityOrdered = orderServerFeedEntries(allEntries);
  const priorityHead = priorityOrdered.filter((entry) => (entry.feed.deadlinePriority ?? 0) > 0);
  // A category the priority head already starts takes its interleave turn
  // last, so the first wave spends its slots on categories with no feed in
  // flight yet (the China trio is all asia).
  const headCategories = new Set(priorityHead.map((entry) => entry.category));
  const rest = priorityOrdered.filter((entry) => (entry.feed.deadlinePriority ?? 0) <= 0);
  const orderedEntries = [
    ...priorityHead,
    ...interleaveByCategory([
      ...rest.filter((entry) => !headCategories.has(entry.category)),
      ...rest.filter((entry) => headCategories.has(entry.category)),
    ]),
  ];
  const batches: DigestFeedEntry[][] = [];
  for (let i = 0; i < orderedEntries.length; i += BATCH_CONCURRENCY) {
    batches.push(orderedEntries.slice(i, i + BATCH_CONCURRENCY));
  }
  return { allEntries, batches };
}

function yieldToIoLoop(): Promise<void> {
  // Edge lacks setImmediate. A resolved promise only yields to microtasks.
  return typeof globalThis.setImmediate === 'function'
    ? new Promise<void>((resolve) => globalThis.setImmediate(resolve))
    : new Promise<void>((resolve) => setTimeout(resolve, 0));
}

// Under Vercel Fluid Compute, multiple concurrent cache-miss digest builds
// (for example, relay warm cells overlapping across editions or languages)
// share one Node worker process. Cap concurrent active builds per isolate so
// a multi-language cache-miss burst cannot multiply ~1,000-feed working sets
// without bound, and serialize synchronous CPU stages across active builds
// with a libuv I/O yield before each slice so loopback HTTP/health sockets
// never starve.
const MAX_CONCURRENT_ISOLATE_DIGEST_BUILDS = 4;
let activeIsolateDigestBuilds = 0;
const isolateDigestBuildWaiters: Array<() => void> = [];
let digestCpuQueue: Promise<void> = Promise.resolve();

async function withIsolateDigestBuildSlot<T>(
  deadlineAt: number,
  work: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const toAbortError = (sig: AbortSignal): Error =>
    sig.reason instanceof Error
      ? sig.reason
      : new Error('digest isolate build slot cancelled');
  if (signal?.aborted) {
    throw toAbortError(signal);
  }
  if (activeIsolateDigestBuilds >= MAX_CONCURRENT_ISOLATE_DIGEST_BUILDS) {
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) {
      throw new Error('digest isolate build slot deadline exceeded');
    }
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      const waiter = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        const idx = isolateDigestBuildWaiters.indexOf(waiter);
        if (idx >= 0) isolateDigestBuildWaiters.splice(idx, 1);
        reject(toAbortError(signal!));
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        const idx = isolateDigestBuildWaiters.indexOf(waiter);
        if (idx >= 0) isolateDigestBuildWaiters.splice(idx, 1);
        reject(new Error('digest isolate build slot deadline exceeded'));
      }, remainingMs);
      if (signal) {
        if (signal.aborted) {
          settled = true;
          clearTimeout(timer);
          reject(toAbortError(signal));
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      isolateDigestBuildWaiters.push(waiter);
    });
  } else {
    activeIsolateDigestBuilds += 1;
  }
  try {
    if (signal?.aborted) {
      throw toAbortError(signal);
    }
    if (Date.now() >= deadlineAt) {
      throw new Error('digest isolate build slot deadline exceeded');
    }
    return await work();
  } finally {
    const next = isolateDigestBuildWaiters.shift();
    if (next) {
      next();
    } else {
      activeIsolateDigestBuilds -= 1;
    }
  }
}

async function runDigestCpuStage<T>(work: () => T | Promise<T>): Promise<T> {
  const prev = digestCpuQueue;
  let release!: () => void;
  digestCpuQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prev;
  await yieldToIoLoop();
  try {
    return await work();
  } finally {
    release();
  }
}

async function buildDigest(
  variant: string,
  lang: string,
  // #7084: the operator suppression set, threaded in so a revoked item is
  // dropped BEFORE the per-category cap rather than after it. Filtering only
  // at serve time left a hole: the revoked item had already taken a cap slot,
  // so the category shipped 19 items and the 21st-ranked one was never
  // promoted, while droppedCategoryCap still counted the item it displaced.
  revokedUrls: ReadonlySet<string> = new Set(),
  digestStartedAt = Date.now(),
  cancelSignal?: AbortSignal,
  refreshHold?: RefreshHold,
): Promise<ListFeedDigestResponse> {
  const feedStatuses: Record<string, string> = {};
  // #4920 coverage ledger: count every silent drop gate so "how much did
  // we NOT show" is a queryable number instead of a feeling.
  const ledgerDrops = { perFeedCap: 0, undated: 0, freshnessFloor: 0, perCategoryCap: 0 };
  const feedCapDrops = new Map<string, number>();
  const categories: Record<string, CategoryBucket> = {};
  const buildEnteredAt = Date.now();
  const callerDeadlineAt = digestStartedAt + DIGEST_RESPONSE_TIMEOUT_MS;
  const feedDeadlineAt = digestStartedAt + OVERALL_DEADLINE_MS;
  const toCancelError = (): Error =>
    cancelSignal?.reason instanceof Error
      ? cancelSignal.reason
      : new Error('digest build cancelled by caller');
  const throwIfBuildCancelled = (): void => {
    if (cancelSignal?.aborted) throw toCancelError();
    if (Date.now() >= callerDeadlineAt) {
      throw new Error('digest build caller deadline exceeded');
    }
  };
  const awaitUnlessCancelled = <T>(promise: Promise<T>): Promise<T> => {
    if (!cancelSignal) return promise;
    if (cancelSignal.aborted) return Promise.reject(toCancelError());
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(toCancelError());
      cancelSignal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (val) => {
          cancelSignal.removeEventListener('abort', onAbort);
          resolve(val);
        },
        (err) => {
          cancelSignal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  };
  throwIfBuildCancelled();

  const deadlineController = new AbortController();
  const remainingFeedBudgetMs = Math.max(0, feedDeadlineAt - buildEnteredAt);
  const deadlineTimeout = remainingFeedBudgetMs > 0
    ? setTimeout(() => deadlineController.abort(), remainingFeedBudgetMs)
    : undefined;
  if (remainingFeedBudgetMs <= 0) deadlineController.abort();
  const onCallerCancel = () => deadlineController.abort(cancelSignal?.reason);
  if (cancelSignal) {
    if (cancelSignal.aborted) deadlineController.abort(cancelSignal.reason);
    else cancelSignal.addEventListener('abort', onCallerCancel, { once: true });
  }

  refreshHold?.buildStarted();
  try {
    const { allEntries, batches } = buildDigestFeedBatches(variant, lang);
    // With DIGEST_FEED_PREFETCH=1, pre-fetch every unique feed cache entry
    // (main + depthUrl) in one chunked MGET round-trip instead of N individual
    // HTTP GETs in fetchAndParseRss.
    const uniqueFeedKeys = [...new Set([
      ...allEntries.map(({ feed }) => rssFeedCacheKey(variant, feed.url)),
      ...(variant === 'full'
        ? allEntries.flatMap(({ feed }) => (feed.depthUrl ? [rssFeedCacheKey(variant, feed.depthUrl)] : []))
        : []),
    ])];
    // Reserve time to process successful chunks and retry failed chunks.
    const prefetchTimeoutMs = digestFeedPrefetchEnabled()
      ? Math.min(DIGEST_PREFETCH_TIMEOUT_MS, feedDeadlineAt - Date.now() - MIN_QUEUED_FEED_BUDGET_MS)
      : 0;
    const prefetched = prefetchTimeoutMs > 0
      ? await getCachedJsonBatchWithStatus(uniqueFeedKeys, false, {
          timeoutMs: prefetchTimeoutMs,
          signal: deadlineController.signal,
        })
      : { values: new Map<string, unknown>(), confirmed: new Set<string>() };
    throwIfBuildCancelled();
    if (deadlineController.signal.aborted) {
      throw new Error('digest feed deadline exhausted during prefetch');
    }
    const feedCacheIoBudget: FeedCacheIoBudget = {
      readDeadlineAt: feedDeadlineAt,
      writeDeadlineAt: callerDeadlineAt,
      cancelSignal,
      ...(refreshHold ? { afterBuild: refreshHold.add } : {}),
    };
    const inFlightByFeedKey = new Map<string, Promise<ParseResult>>();
    const fetchFeedOnce = (feed: ServerFeed): Promise<ParseResult> => {
      // Key coalescing by cache key AND parse-shaping feed metadata so two
      // distinct catalog entries sharing a URL (e.g. different display names
      // or path filters) never stamp one entry's source name onto the other.
      const dedupKey = `${rssFeedCacheKey(variant, feed.url)}\0${feed.name}\0${feed.lang ?? ''}\0${feed.channelDated ? '1' : '0'}\0${feed.excludePathSegments?.join(',') ?? ''}`;
      let pending = inFlightByFeedKey.get(dedupKey);
      if (!pending) {
        pending = fetchAndParseRss(feed, variant, deadlineController.signal, prefetched, feedCacheIoBudget);
        inFlightByFeedKey.set(dedupKey, pending);
      }
      return pending;
    };

    const depthWarming = warmDepthFeeds(allEntries, variant, deadlineController.signal, prefetched, feedCacheIoBudget);

    const results = new Map<string, ParsedItem[]>();
    const buildStart = Date.now();
    const queueWaitMs = Math.max(0, buildEnteredAt - digestStartedAt);
    const prefetchMs = buildStart - buildEnteredAt;
    const attempts = await runFeedAttemptBatches(
      allEntries,
      batches,
      deadlineController.signal,
      async (entry) => {
        const { category, feed } = entry;
        const result = await fetchFeedOnce(feed);
        const outcome = classifyFeedAttempt(true, result.attempt ?? {
          source: 'cache', failure: null, negativeCache: false,
        }, {
          parsedTotal: result.parsedTotal,
          keptItems: result.items.length,
          droppedUndated: result.droppedUndated,
        });

        // Public feed status keeps the historical four-value contract
        // (docs/methodology + the proto comment): completed feeds carry
        // 'all-undated'/'empty'/'partial-undated', feeds that never
        // completed carry 'timeout'. The fine-grained attempt outcome
        // stays in telemetry, keyed by the unique inventory attempt ID.
        if (result.parsedTotal > 0 && result.items.length === 0 && result.droppedUndated > 0) {
          feedStatuses[feed.name] = 'all-undated';
        } else if (result.items.length === 0) {
          feedStatuses[feed.name] = 'empty';
        } else if (result.droppedUndated > 0) {
          feedStatuses[feed.name] = 'partial-undated';
        }

        return {
          outcome,
          value: {
            category,
            feedName: feed.name,
            items: result.items,
            alertOverflowItems: result.alertOverflowItems ?? [],
            droppedUndated: result.droppedUndated,
            droppedFeedCap: result.droppedFeedCap ?? 0,
          },
        };
      },
    );

    await depthWarming;
    // Release the upfront MGET feed map and per-feed parse promises once every
    // feed attempt and depth warm has settled so ~1,000 ParseResult entries do
    // not stay pinned across clustering, adoption, AI enrichment, and tracking.
    prefetched.values.clear();
    prefetched.confirmed.clear();
    inFlightByFeedKey.clear();
    throwIfBuildCancelled();

    const allAlertOverflow: AlertOverflowItem[] = [];
    for (const { value } of attempts.fulfilled) {
      const { category, feedName, items, alertOverflowItems, droppedUndated, droppedFeedCap } = value;
      const existing = results.get(category) ?? [];
      existing.push(...items);
      results.set(category, existing);
      if (alertOverflowItems.length > 0) allAlertOverflow.push(...alertOverflowItems);
      ledgerDrops.undated += droppedUndated;
      ledgerDrops.perFeedCap += droppedFeedCap;
      if (droppedFeedCap > 0) feedCapDrops.set(feedName, (feedCapDrops.get(feedName) ?? 0) + droppedFeedCap);
    }

    const deadlineAborted = deadlineController.signal.aborted;
    for (const entry of allEntries) {
      if (!attempts.startedAttemptIds.has(entry.attemptId)) {
        // #7083: this feed's batch never ran. The public map keeps the
        // coarse 'timeout' contract; the precise 'not-started' verdict
        // (scheduling starvation, not an upstream failure) lives in
        // the helper's attempt-outcome map and telemetry line.
        feedStatuses[entry.feed.name] = 'timeout';
      }
    }

    // #7083 operator telemetry: one structured line per build with the
    // outcome histogram, per-category coverage, and the timings needed to
    // see which stage consumes the deadline. No host names or exceptions
    // here — details stay in the [feed-fetch] lines.
    {
      const totalElapsedMs = attempts.finalCompletionMs !== null
        ? queueWaitMs + prefetchMs + attempts.finalCompletionMs
        : Date.now() - digestStartedAt;
      const { byOutcome, byCategory, headroomMs } = summarizeFeedAttempts(
        attempts.attemptCategories,
        attempts.attemptOutcomes,
        OVERALL_DEADLINE_MS,
        totalElapsedMs,
      );
      console.info(
        `[digest-attempts] variant=${variant} lang=${lang} feeds=${allEntries.length} ` +
        `deadline_aborted=${deadlineAborted} prefetch_ms=${prefetchMs} first_start_ms=${attempts.firstStartMs ?? 'n/a'} ` +
        `first_completion_ms=${attempts.firstCompletionMs ?? 'n/a'} final_completion_ms=${attempts.finalCompletionMs ?? 'n/a'} ` +
        `headroom_ms=${headroomMs} background=${JSON.stringify(backgroundTaskCounts() ?? 'n/a')} ` +
        `refresh_running=${refreshesRunning} refresh_queued=${refreshQueue.length} ` +
        `by_outcome=${JSON.stringify(byOutcome)} by_category=${JSON.stringify(byCategory)}`,
      );
    }

    // U3 — hard freshness floor. Drop items older than NEWS_MAX_AGE_HOURS
    // (default 96h) BEFORE corroboration counting so a stale duplicate of a
    // fresh story can't inflate the cluster's source count. Runs after parse
    // (where U2 already dropped undated items) so every item here carries a
    // real publishedAt. See R3.
    const maxAgeMs = resolveMaxAgeMs();
    const freshnessCutoff = Date.now() - maxAgeMs;
    let droppedStaleTotal = 0;
    for (const [category, items] of results) {
      const fresh = items.filter((it) => it.publishedAt >= freshnessCutoff);
      droppedStaleTotal += items.length - fresh.length;
      results.set(category, fresh);
    }
    ledgerDrops.freshnessFloor = droppedStaleTotal;
    if (droppedStaleTotal > 0) {
      console.warn(
        `[digest] freshness floor dropped ${droppedStaleTotal} stale items ` +
          `(max age: ${maxAgeMs / (60 * 60 * 1000)}h)`,
      );
    }

    // Flatten ALL items before any truncation so cross-category corroboration is counted.
    const allItems = [...results.values()].flat();

    // #4919: fuzzy story identity. Items are clustered by the shared
    // story-identity similarity (edit-tolerant: suffixes, truncations,
    // qualifier swaps, reorders, morphology) and every cluster member
    // shares one canonical titleHash + a cluster-wide corroboration
    // count. The previous exact sha256(normalizeTitle) identity forked a
    // story on ANY wording edit, so corroboration only counted verbatim
    // wire syndication — deflating importanceScore's corroboration
    // signal and the BREAKING/DEVELOPING phase tracker. Singleton
    // clusters hash exactly as before, so story:track keys for
    // uncorroborated stories are unchanged.
    const identityByItem = await runDigestCpuStage(
      async () => {
        throwIfBuildCancelled();
        return await assignStoryIdentity(allItems, normalizeTitle, sha256Hex);
      },
    );
    throwIfBuildCancelled();

    // #4924 review P1: adopt a LIVE canonical before assigning hashes.
    // Alias rows (memberHash -> canonicalHash, story-track TTL) written by
    // previous cycles let a cluster keep its story identity when the
    // member that anchored the canonical drops out of the batch.
    //
    // #4925 item 1: the alias vote is most-common-wins, and how many member
    // hashes point at a canonical is something a determined feed can move —
    // publish several wordings, they alias to your canonical, out-vote the
    // genuine story and absorb its track (phase re-fires, counts reset).
    // story:track.firstSeen cannot be moved that way: the digest HSETNXs it
    // at first observation, so it is server-side state, unlike publishedAt,
    // which decides the batch-derived default and is publisher-controlled.
    // Read it alongside the alias row and prefer the oldest live track.
    // A failed or skipped chunk degrades affected clusters to batch-derived
    // canonicals (pre-adoption behavior).
    const allMemberHashes = new Set<string>();
    // If no eligible persisted track can be adopted, a current trusted or
    // independently corroborated member may still provide the batch default.
    // Prefer a trusted-tier member over a merely corroborated one, then use
    // the same deterministic publication-time ordering as identity clustering.
    const eligibleAnchorByCluster = new Map<string, ParsedItem>();
    for (const identity of identityByItem.values()) {
      for (const h of identity.memberTitleHashes ?? []) allMemberHashes.add(h);
    }
    for (const [item, identity] of identityByItem) {
      if (!isIdentityAnchorEligible(item, identity.corroborationCount)) continue;
      const current = eligibleAnchorByCluster.get(identity.titleHash);
      if (!current || compareAnchorCandidates(item, current) < 0) {
        eligibleAnchorByCluster.set(identity.titleHash, item);
      }
    }
    const eligibleDefaultHashByCluster = new Map<string, string>();
    await Promise.all([...eligibleAnchorByCluster].map(async ([clusterHash, item]) => {
      const normalized = normalizeTitle(item.title);
      if (normalized) eligibleDefaultHashByCluster.set(clusterHash, await sha256Hex(normalized));
    }));
    const aliasTargetByHash = new Map<string, string>();
    const trackFirstSeenByHash = new Map<string, number>();
    const memberHashes = [...allMemberHashes];
    // Chunked because this read now carries two commands per member hash, and
    // a full batch runs to four figures of hashes — the alias read was already
    // unchunked at one command each, which STORY_BATCH_SIZE's own comment says
    // is the wrong side of Upstash's 1000-command cap. readAdoptionState keeps
    // both reads for a hash in one atomic MULTI/EXEC call, validates the whole
    // response before applying either map, and enforces one digest deadline.
    const adoptionState = await awaitUnlessCancelled(readAdoptionState(
      memberHashes,
      freshnessCutoff,
      digestStartedAt + ADOPTION_DEADLINE_MS,
    ));
    throwIfBuildCancelled();
    const { aliasTargetByHash: adoptionAliases, trackFirstSeenByHash: adoptionTracks } = adoptionState;
    for (const [hash, target] of adoptionAliases) aliasTargetByHash.set(hash, target);
    for (const [hash, firstSeen] of adoptionTracks) trackFirstSeenByHash.set(hash, firstSeen);

    // Do not overwrite a live alias cohort when this build could not confirm
    // all of the cluster's prior state. The batch default is safe only for
    // serving this response; persisting it would erase continuity evidence
    // and let a transient Redis failure re-fork the next cycle.
    const incompleteIdentityHashes = new Set<string>();
    await Promise.all(allItems.map(async (item) => {
      const identity = identityByItem.get(item);
      if (identity) {
        const clusterReadIncomplete = (identity.memberTitleHashes ?? [])
          .some((hash) => adoptionState.incompleteHashes.has(hash));
        if (clusterReadIncomplete) incompleteIdentityHashes.add(identity.titleHash);
        const batchDefaultHash = eligibleDefaultHashByCluster.get(identity.titleHash) ?? identity.titleHash;
        item.titleHash = clusterReadIncomplete
          ? batchDefaultHash
          : adoptExistingCanonical(
            identity.memberTitleHashes,
            batchDefaultHash,
            aliasTargetByHash,
            trackFirstSeenByHash,
          );
        item.corroborationCount = identity.corroborationCount;
      } else {
        // Defensive: assignStoryIdentity covers every input by
        // construction; degrade to the pre-#4919 exact identity if not —
        // and say so, or a future coverage-invariant break is invisible.
        console.warn(
          `[digest] story-identity coverage miss — exact-hash fallback for "${item.title.slice(0, 60)}"`,
        );
        item.titleHash = await sha256Hex(normalizeTitle(item.title));
        item.corroborationCount = 1;
      }
    }));

    // Category capping happens after identity. A trusted/corroborated member
    // can therefore be absent from allSliced while a lower-tier cluster member
    // is retained. Preserve the full cluster's eligibility on the canonical
    // track instead of deriving it only from the displayed representative.
    const clusterAnchorEligibleByFinalHash = new Map<string, boolean>();
    for (const item of allItems) {
      if (item.titleHash && isAnchorEligible(item)) {
        clusterAnchorEligibleByFinalHash.set(item.titleHash, true);
      }
    }

    // Final(post-adoption) hash -> member exact-title hashes, consumed by
    // writeStoryTracking to persist next cycle's alias rows.
    const memberHashesByFinal = new Map<string, Set<string>>();
    for (const item of allItems) {
      const identity = identityByItem.get(item);
      if (!identity || !item.titleHash || incompleteIdentityHashes.has(identity.titleHash)) continue;
      let set = memberHashesByFinal.get(item.titleHash);
      if (!set) { set = new Set(); memberHashesByFinal.set(item.titleHash, set); }
      for (const h of identity.memberTitleHashes ?? []) set.add(h);
    }

    // Enrich ALL items with the AI classification cache BEFORE scoring so that
    // importanceScore uses the final (post-LLM) threat level, and truncation
    // discards items based on their true score.
    await enrichWithAiCache(allItems, lang, {
      deadlineAt: digestStartedAt + ADOPTION_DEADLINE_MS,
      signal: cancelSignal,
    });
    throwIfBuildCancelled();

    const {
      diplomacySignalCount,
      entityCorroborationHitCount,
      diplomacySeverityPromotionCount,
      llmScoredCount,
      keywordFallbackScoredCount,
    } = await runDigestCpuStage(() => {
      throwIfBuildCancelled();
      const entityCorroborationSignals = computeEntityCorroborationSignals(allItems);
      let diplomacySignals = 0;
      let entityCorroborationHits = 0;
      let diplomacySeverityPromotions = 0;
      let llmScored = 0;
      let keywordFallbackScored = 0;

      // Compute importance score using final (post-enrichment) threat levels.
      for (const item of allItems) {
        const entitySignal = entityCorroborationSignals.get(item.titleHash!);
        item.entityCorroborationCount = entitySignal?.sourceCount ?? 0;
        const promotedLevel = promoteDiplomacySeverity(
          item.level,
          item.title,
          entitySignal?.tier12SourceCount ?? 0,
        );
        if (promotedLevel !== item.level) {
          item.level = promotedLevel;
          item.isAlert = true;
          diplomacySeverityPromotions++;
        }
        const scoringCorroboration = Math.max(item.corroborationCount, item.entityCorroborationCount);
        item.importanceScore = computeImportanceScore(
          item.level,
          item.source,
          scoringCorroboration,
          item.publishedAt,
          {
            title: item.title,
            classSource: item.classSource,
            entityCorroborationCount: item.entityCorroborationCount,
          },
        );
        item.credibilityScore = computeItemCredibilityScore(item, scoringCorroboration);
        if (hasDiplomacyFlashpointSignal(item.title)) diplomacySignals++;
        if (item.entityCorroborationCount > 0) entityCorroborationHits++;
        if (item.classSource === 'llm') llmScored++;
        else keywordFallbackScored++;
      }

      return {
        diplomacySignalCount: diplomacySignals,
        entityCorroborationHitCount: entityCorroborationHits,
        diplomacySeverityPromotionCount: diplomacySeverityPromotions,
        llmScoredCount: llmScored,
        keywordFallbackScoredCount: keywordFallbackScored,
      };
    });
    throwIfBuildCancelled();

    if (diplomacySignalCount > 0 || entityCorroborationHitCount > 0) {
      console.log(
        `[digest] importance signals llm=${llmScoredCount} ` +
          `keywordFallback=${keywordFallbackScoredCount} ` +
          `diplomacy=${diplomacySignalCount} ` +
          `entityCorroboration=${entityCorroborationHitCount} ` +
          `diplomacySeverityPromotions=${diplomacySeverityPromotionCount}`,
      );
    }

    // Sort by importanceScore desc, then pubDate desc; then truncate per category.
    const slicedByCategory = new Map<string, ParsedItem[]>();
    const servableItems: ParsedItem[] = [];
    for (const [category, items] of results) {
      items.sort((a, b) =>
        b.importanceScore - a.importanceScore || b.publishedAt - a.publishedAt,
      );
      // Suppress BEFORE the cap so a revoked item never occupies a slot and
      // the next-ranked item is promoted into it.
      const servable = revokedUrls.size === 0
        ? items
        : items.filter((item) => typeof item.link !== 'string' || !revokedUrls.has(item.link));
      servableItems.push(...servable);
      ledgerDrops.perCategoryCap += Math.max(0, servable.length - MAX_ITEMS_PER_CATEGORY);
      slicedByCategory.set(category, servable.slice(0, MAX_ITEMS_PER_CATEGORY));
    }

    const allSliced = [...slicedByCategory.values()].flat();
    // titleHash was already set on each item during the corroboration pass above.
    const titleHashes = allSliced.map(i => i.titleHash!);
    // Leave the response guard intact for final assembly and cache writes.
    // All optional Redis work after feed fetches shares this absolute boundary.
    const storyTrackingDeadlineAt = digestStartedAt + ADOPTION_DEADLINE_MS;

    const now = Date.now();
    // Served headlines only, with families from accepted sightings below the
    // category cap. Runs alongside story tracking within the same deadline.
    const publisherCoverageWrite = recordPublisherCoverage(servableItems, allSliced, buildStart, storyTrackingDeadlineAt)
      .catch((err: unknown) => console.warn('[digest] publisher coverage unavailable:', err));
    const servableOverflow = revokedUrls.size === 0
      ? allAlertOverflow
      : allAlertOverflow.filter((item) => typeof item.link !== 'string' || !revokedUrls.has(item.link));
    const poolWrite = (lang === 'en'
      ? recordAlertPool(servableItems, allSliced, variant, lang, now, storyTrackingDeadlineAt, servableOverflow)
      : recordLabelPool(servableItems, variant, lang, now, storyTrackingDeadlineAt))
      .catch((err: unknown) => console.warn('[digest] alert or label pool unavailable:', err));

    // Read existing story tracking BEFORE writing so we know the previous cycle's
    // mentionCount. We merge read state + this cycle's increment in memory to
    // produce accurate, current StoryMeta without a second Redis round-trip.
    const uniqueHashes = [...new Set(titleHashes)];
    const unreadTracks = new Set<string>();
    const storyTracks = await awaitUnlessCancelled(
      readStoryTracks(uniqueHashes, storyTrackingDeadlineAt, unreadTracks)
        .catch(() => {
          for (const hash of uniqueHashes) unreadTracks.add(hash);
          return new Map<string, StoryTrack>();
        }),
    );
    throwIfBuildCancelled();

    // #9093 label history. Only full/en records it: the story:track row is
    // shared by every variant, and a variant that keeps fewer of a story's
    // feeds would flip the label back and forth.
    const { labelByHash, labelChanges, labelCounts } = variant === 'full' && lang === 'en'
      ? storyLabelChanges(allSliced, servableItems, storyTracks, now, unreadTracks)
      : { labelByHash: undefined, labelChanges: [], labelCounts: undefined };
    // #9213: every variant persists the verdict it served, for digest text.
    const corroborationByHash = storyCorroborationByHash(allSliced, servableItems);

    // Headline history for Cmd+K. Runs alongside the tracking writes below
    // (disjoint keys) under the same deadline, and is settled before the
    // response is assembled so the isolate cannot be frozen mid-write.
    const headlineHistoryWrite = recordServedHeadlines(allSliced, variant, lang, storyTrackingDeadlineAt);

    // Record changes before persisting the new labels: a story whose entry
    // was not written keeps its previous label, so the change is detected
    // again next cycle instead of being lost.
    if (labelByHash && labelChanges.length > 0) {
      const historyDeadlineAt = storyTrackingDeadlineAt - REDIS_PIPELINE_TIMEOUT_MS;
      const recorded = historyDeadlineAt <= Date.now()
        ? new Set<string>()
        : await recordLabelChanges(labelChanges, historyDeadlineAt).catch((err: unknown) => {
          console.warn('[digest] label history write failed:', err);
          return new Set<string>();
        });
      keepUnrecordedLabels(labelByHash, labelChanges, recorded);
    }

    // Write story tracking. Errors never fail the digest build.
    await writeStoryTracking(
      allSliced,
      variant,
      lang,
      titleHashes,
      memberHashesByFinal,
      storyTrackingDeadlineAt,
      clusterAnchorEligibleByFinalHash,
      labelByHash,
      corroborationByHash,
    ).catch((err: unknown) =>
      console.warn('[digest] story tracking write failed:', err),
    );

    for (const [category, sliced] of slicedByCategory) {
      categories[category] = {
        items: sliced.map((item) => {
          const hash = item.titleHash!;
          // #4919: cluster-wide source count assigned by assignStoryIdentity.
          const sourceCount = item.corroborationCount ?? 1;
          const stale = storyTracks.get(hash);
          // Merge stale state + this cycle's HINCRBY to get the current mentionCount.
          // New stories (stale = undefined) start at mentionCount=1 this cycle.
          const mentionCount = stale ? stale.mentionCount + 1 : 1;
          const firstSeen = stale?.firstSeen ?? now;
          const merged: StoryTrack = {
            firstSeen,
            lastSeen: now,
            mentionCount,
            sourceCount,
          };
          const storyMeta: ProtoStoryMeta = {
            firstSeen,
            mentionCount,
            sourceCount,
            phase: derivePhase(merged, now),
          };
          return toProtoItem(item, storyMeta);
        }),
      };
    }

    await awaitUnlessCancelled(Promise.all([headlineHistoryWrite, publisherCoverageWrite, poolWrite]));
    throwIfBuildCancelled();

    // #4920: publish the coverage ledger — every gate's drop count plus
    // what survived — as a side key. Best-effort: ledger failures never
    // fail the digest. Read by ops tooling and the completeness reports;
    // deliberately NOT part of the proto response (no schema change).
    const distinctSources = new Set(allItems.map((item) => item.source)).size;
    const ledger = {
      v: 1,
      generatedAt: Date.now(),
      variant,
      lang,
      itemsIngested: allItems.length,
      itemsServed: allSliced.length,
      distinctSources,
      drops: { ...ledgerDrops },
      perFeedCapTop: topFeedCapDrops(feedCapDrops),
    };
    // Key-cardinality clamp: variant/lang are request-supplied — only write
    // ledgers for known variants and well-formed 2-letter langs so a caller
    // spraying arbitrary values cannot inflate the keyspace.
    if (VARIANT_FEEDS[variant] && DIGEST_LANGUAGES.has(lang)) {
      // #4927 review P2: awaited — a fire-and-forget write can be killed
      // when the response finishes before the side write lands.
      await awaitUnlessCancelled(writeCoverageLedger(
        `news:coverage-ledger:v1:${variant}:${lang}`,
        ledger,
        callerDeadlineAt - LEDGER_WRITE_GUARD_MS,
      ));
    }
    throwIfBuildCancelled();

    // #7085 coverage block: one compact summary of the content served and
    // the latest build attempt. Content identity (generatedAt) and attempt
    // identity (attemptedAt) are separate on purpose — they diverge the day
    // durable last-good serving lands (#7084). Counts only: no raw errors,
    // feed URLs, hostnames, or per-host timings leave the server.
    // This describes the BUILD; a replay is stamped by markFallbackCoverageStale.
    const coverage = buildDigestCoverage({
      entries: allEntries,
      attemptOutcomes: attempts.attemptOutcomes,
      itemsServed: allSliced.length,
      publisherSources: allSliced.map((item) => publisherFamilyForItem(item)),
      consideredPublisherSources: servableItems.map((item) => publisherFamilyForItem(item)),
      deadlineAborted: deadlineController.signal.aborted,
      drops: { ...ledgerDrops },
      buildStartMs: buildStart,
    });

    const response: ListFeedDigestResponse = {
      categories,
      feedStatuses,
      generatedAt: new Date().toISOString(),
      coverage,
    };
    if (labelCounts) rememberLabelCounts(response, labelCounts);
    return response;
  } finally {
    if (deadlineTimeout !== undefined) clearTimeout(deadlineTimeout);
    cancelSignal?.removeEventListener('abort', onCallerCancel);
    // Also after a build that threw: the feeds it read are due either way.
    refreshHold?.buildOver();
  }
}

// #9093: today's stories by label, for /trust, keyed by the build they describe.
// They are written only after the acceptance gate takes that build.
const pendingLabelCounts = new WeakMap<ListFeedDigestResponse, LabelCounts>();

function rememberLabelCounts(response: ListFeedDigestResponse, counts: LabelCounts): void {
  // An empty build is never accepted, so it must not replace the served counts.
  if (counts.stories > 0) pendingLabelCounts.set(response, counts);
}

/**
 * Write the counts of a build the gate accepted. A rejected or unpublished
 * build leaves /trust describing the digest that is still served.
 */
// The ledger write runs after the story-tracking, history and coverage writes
// join, which may hold until the 11 s tracking deadline. Its own Redis timeout
// is 5 s, so unbounded it could carry the build past the 14 s response timeout
// and lose a finished digest. Stop waiting this long before that timeout.
const LEDGER_WRITE_GUARD_MS = 1_000;

/** Best-effort ledger write that never waits past `deadlineAt`. */
async function writeCoverageLedger(key: string, ledger: unknown, deadlineAt: number): Promise<void> {
  const write = setCachedJson(key, ledger, 7200).catch((err: unknown) => {
    console.warn('[digest] coverage-ledger write failed:', err);
    return false;
  });
  const settled = await settleBeforeDeadline(write.then(() => true), deadlineAt, false);
  if (!settled) console.warn('[digest] coverage-ledger write abandoned at the response deadline');
}

async function publishAcceptedLabelCounts(response: ListFeedDigestResponse, deadlineAt: number): Promise<void> {
  const counts = pendingLabelCounts.get(response);
  if (!counts) return;
  pendingLabelCounts.delete(response);
  const timeoutMs = redisTimeoutForDeadline(deadlineAt);
  if (timeoutMs === undefined) return;
  await runRedisPipeline([labelCountsCommand(counts)], false, timeoutMs)
    .catch((err: unknown) => console.warn('[digest] label counts write failed:', err));
}

/** Internal exports for unit tests only — do not import in production code. */
export const __testing__ = {
  settleFeedProbes: async (): Promise<void> => {
    while (feedProbes.size > 0) await Promise.all(feedProbes);
  },
  createRefreshHold,
  backgroundTaskCounts: (): BackgroundTaskCounts | null => {
    const counts = backgroundTaskCounts();
    return counts ? { ...counts } : null;
  },
  topFeedCapDrops,
  recordPublisherCoverage,
  recordLabelPool,
  writeCoverageLedger,
  storyCorroborationByHash,
  // #7084 serving path. Exported so the wiring can be EXECUTED in tests rather
  // than asserted against this file's own source text — a grep for
  // `serveLastGood(...)` passes whether or not the function behaves.
  publishAcceptedSnapshot,
  rememberLabelCounts,
  serveLastGood,
  readRevokedUrlSet,
  suppressRevoked,
  fallbackDigestCache,
  evictOldestIsolateEntry,
  touchIsolateEntry,
  markFallbackCoverageStale,
  settleBeforeDeadline,
  finishSuccessfulDigestAttempt,
  lastGoodStoreTesting,
  beginDigestAttempt,
  completeDigestAttempt,
  publishFailedAttempt,
  recoverFailedAttempt,
  shouldStartDigestAttempt,
  buildDigestFeedBatches,
  warmDepthFeeds,
  parseRssXml,
  isTrustedOriginAggregator,
  decodeXmlEntities,
  extractDescription,
  extractRawTagBody,
  extractFirstDateTag,
  asciiLower,
  scanTagBlocks,
  matchCdataTag,
  matchTagText,
  matchTagBody,
  replaceBeforeLast,
  buildStoryTrackHsetFields,
  storyTrackLinkForPersist,
  isItemLinkAllowed,
  expectedPublisherHostsForItem,
  isAnchorEligible,
  isIdentityAnchorEligible,
  isCategoryEligible,
  computeImportanceScore,
  computeCredibilityScore,
  computeItemCredibilityScore,
  hasDiplomacyFlashpointSignal,
  promoteDiplomacySeverity,
  computeEntityCorroborationSignals,
  computeEntityCorroborationCounts,
  derivePhase,
  readStoryTracks,
  readAdoptionState,
  redisTimeoutForDeadline,
  chunkRedisCommands,
  resolveMaxAgeMs,
  capLlmUpgrade,
  parseClassifyCacheHit,
  enrichWithAiCache,
  VERCEL_INITIAL_RESPONSE_LIMIT_MS,
  DIGEST_RESPONSE_TIMEOUT_MS,
  POST_FETCH_HEADROOM_MS,
  RESPONSE_GUARD_BAND_MS,
  RESPONSE_DEADLINE_MS,
  OVERALL_DEADLINE_MS,
  DIGEST_PREFETCH_TIMEOUT_MS,
  MIN_QUEUED_FEED_BUDGET_MS,
  MAX_CONCURRENT_ISOLATE_DIGEST_BUILDS,
  queuedDigestBuildCount: () => isolateDigestBuildWaiters.length,
  withIsolateDigestBuildSlot,
  runDigestCpuStage,
  buildDigest,
  ADOPTION_BATCH_SIZE,
  ADOPTION_DEADLINE_MS,
  BATCH_CONCURRENCY,
  redisPipelineConfirmed,
  shouldPruneAccumulator,
  writeStoryTracking,
  recordServedHeadlines,
  storyLabelChanges,
  MAX_REDIS_PIPELINE_COMMANDS,
  MAX_DESCRIPTION_LEN,
  MIN_DESCRIPTION_LEN,
  FUTURE_DATE_TOLERANCE_MS,
  normalizeTitle,
  ITEMS_PER_FEED,
  COUNTRY_ITEMS_PER_FEED,
  ALERT_OVERFLOW_MAX_PER_FEED,
  hasHeadlineText,
  isReferencePageTitle,
};
