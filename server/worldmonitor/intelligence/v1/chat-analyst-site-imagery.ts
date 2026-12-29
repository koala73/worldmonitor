/**
 * The analyst's watched-site imagery section: for the country in focus, or the watched
 * countries the question names, each site's latest archive image with its date and the
 * next imaging pass. Same keys, currency rule and projection as the Orbital REST RPC.
 * The question is matched in memory only; it is never logged or sent anywhere.
 *
 * The section loads only for a question about imagery, or one that names a watched site
 * (#12020). A country question ("What's happening in Taiwan?") is neither: every country
 * has sites, and listing their image dates padded country, displacement and alert-setup
 * answers. The credit line stays out of the model-visible text; the panel shows it.
 */
import { countryDisplayName, countryMentionTerms, mentionsCountry } from '../../../../shared/country-mention.js';
import { ORBITAL_COUNTRY_KEY_PREFIX, ORBITAL_SITES_KEY } from '../../../_shared/cache-keys';
import { getCachedJson } from '../../../_shared/redis';
import { toCountryEvidence } from '../../orbital/v1/get-country-imagery-evidence';
import { countrySiteImagery, imageryCredits, type CountrySiteImagery, type SiteImagery } from '../../orbital/v1/site-imagery';

export const MAX_IMAGERY_COUNTRIES = 2;
export const MAX_IMAGERY_SITES = 8;

// Scene ids and sensor names come from third-party archives: only id characters reach the prompt.
const token = (value: string) => value.replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 96);
const label = (value: string) => value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 120);
const day = (iso: string) => iso.slice(0, 10);
const minute = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

/** The focus country first, then watched countries the question names, at most two. */
export function imageryCountries(index: unknown, focus: string | null, query: string): string[] {
  const registry = index && typeof index === 'object' && Array.isArray((index as { registryCountries?: unknown }).registryCountries)
    ? ((index as { registryCountries: unknown[] }).registryCountries).filter((code): code is string => typeof code === 'string')
    : [];
  const codes = focus ? [focus] : [];
  for (const code of registry) {
    if (codes.length >= MAX_IMAGERY_COUNTRIES) break;
    // A typed question names the country on purpose, often in lowercase, so
    // weak names ("jordan", "turkey") need no headline proof here.
    if (!codes.includes(code) && query && mentionsCountry(query, { ...countryMentionTerms(code), weakNames: [] })) codes.push(code);
  }
  return codes.slice(0, MAX_IMAGERY_COUNTRIES);
}

function siteLine(site: SiteImagery): string {
  const image = site.latestImage
    ? `latest image ${day(site.latestImage.datetime)} (${token(site.latestImage.profileId)}, scene ${token(site.latestImage.itemId)})`
    : 'no archive image on record';
  const pass = site.nextPass
    ? `next imaging pass ${minute(site.nextPass.time)} (${token(site.nextPass.profileId)})`
    : 'no upcoming imaging pass on record';
  return `- ${label(site.name)}: ${image}; ${pass}`;
}

/** Lowercase words with diacritics folded ("Ōi" reads as "oi"), possessives and apostrophes dropped. */
function words(text: string): string[] {
  return text
    .normalize('NFKD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/['’‘`]s\b/g, '')
    .replace(/['’‘`]/g, '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

// A question asks about imagery when it uses one of these words. Not "image" or
// "picture" alone: "the risk picture" and "the country's image abroad" ask for none.
const IMAGERY_WORDS = new Set([
  'imagery', 'imaged', 'imaging', 'satellite', 'satellites', 'sentinel', 'landsat', 'overhead',
  'imagerie', 'satellitaire', 'satellitaires', 'satelital', 'satelitales', 'satelite', 'satelites',
]);
// Arabic attaches articles and prefixes, so these match inside a word.
const IMAGERY_FRAGMENTS = ['أقمار', 'قمر صناعي', 'القمر الصناعي'];

/** Whether the question asks about satellite imagery or overhead verification. */
export function asksAboutImagery(question: string): boolean {
  return words(question).some((word) => IMAGERY_WORDS.has(word))
    || IMAGERY_FRAGMENTS.some((fragment) => question.includes(fragment));
}

// Words a site name shares with many sites, so none of them names one site.
const GENERIC_SITE_WORDS = new Set([
  'activities', 'air', 'airbase', 'airfield', 'airport', 'and', 'base', 'bay', 'camp', 'center', 'centre', 'city',
  'civil', 'complex', 'conflict', 'corps', 'crisis', 'dam', 'demonstration', 'destroyed', 'east', 'enrichment',
  'facility', 'field', 'fleet', 'fuel', 'harbor', 'harbour', 'headquarters', 'island', 'lake', 'main', 'marine',
  'military', 'naval', 'north', 'nuclear', 'of', 'plant', 'port', 'power', 'radar', 'refinery', 'reprocessing',
  'research', 'reservoir', 'river', 'sea', 'site', 'south', 'spent', 'station', 'storage', 'strait', 'terminal',
  'the', 'theater', 'theatre', 'unnamed', 'uranium', 'valley', 'victory', 'war', 'west', 'zone',
]);

/** A site's own words: its name less generic words and its country's name. */
function ownWords(siteName: string, countryCode: string): string[] {
  const terms = countryMentionTerms(countryCode);
  // The display name's words too: "korea" alone mentions neither Korea, yet "KOREA STRAIT" is South Korea's.
  const countryWords = new Set(words(countryDisplayName(countryCode)));
  const country = { ...terms, weakNames: [] };
  // Demonyms match only capitalized ("Armenian Nuclear Power Plant").
  return words(siteName).filter((word) => !GENERIC_SITE_WORDS.has(word) && !countryWords.has(word)
    && !mentionsCountry(word, country) && !mentionsCountry(word[0]!.toUpperCase() + word.slice(1), country));
}

/**
 * Whether the question names this site: all of its own words, in order ("Kadena",
 * "Tel Aviv", "Fukushima Daiichi"), with only generic words between them, a lone
 * word needing five letters or more. Its own
 * words leave out generic ones and its country's name, so "TAIWAN STRAIT" and "Sudan
 * Civil War" are named by no country question, and "Dead" Sea or "Fuji" by no
 * ordinary sentence. Every word must match because site names carry ordinary words
 * ("Joint Intelligence Training Center") that a question uses for other things.
 * `loose` also accepts any own word of five letters or more; it only orders a list.
 */
export function namesSite(siteName: string, countryCode: string, question: string, loose = false): boolean {
  const asked = words(question);
  const own = ownWords(siteName, countryCode);
  if (asked.length === 0 || own.length === 0) return false;
  // Generic words may sit between them: "Cape of Good Hope" is "cape good hope".
  const askedOwn = asked.filter((word) => !GENERIC_SITE_WORDS.has(word));
  const strict = !(own.length === 1 && own[0]!.length < 5) && ` ${askedOwn.join(' ')} `.includes(` ${own.join(' ')} `);
  // Loose still puts a strictly named site first ("Ling Ao" has no five-letter word).
  if (loose) return strict || own.some((word) => word.length >= 5 && asked.includes(word));
  return strict;
}

export interface SiteImageryBlock {
  /** The section text the model reads; it carries no credit line. */
  text: string;
  /** The credits the listed sites owe, for the panel to show under the answer. */
  credits: string[];
  sites: SiteImagery[];
}

/**
 * The section for one country. A question about imagery lists the sites it names first,
 * then the rest by newest image; otherwise only the sites it names, or nothing.
 */
export function formatSiteImagery(imagery: CountrySiteImagery, question: string, imageryAsked = true): SiteImageryBlock | null {
  if (imagery.stale || imagery.sites.length === 0) return null;
  const named = (site: SiteImagery) => namesSite(site.name, imagery.countryCode, question, imageryAsked);
  const listed = imageryAsked
    ? [...imagery.sites.filter(named), ...imagery.sites.filter((site) => !named(site))]
    : imagery.sites.filter(named);
  const sites = listed.slice(0, MAX_IMAGERY_SITES);
  if (sites.length === 0) return null;
  const country = countryDisplayName(imagery.countryCode) || imagery.countryCode;
  return {
    text: [
      `Watched-Site Imagery — ${country} (evaluated ${day(new Date(imagery.asOf).toISOString())}, ${sites.length} of ${imagery.siteCount} sites)`,
      ...sites.map(siteLine),
    ].join('\n'),
    credits: imageryCredits(sites),
    sites,
  };
}

export async function buildWatchedSiteImagery(
  focus: string | null,
  question: string,
  nowMs: number = Date.now(),
): Promise<SiteImageryBlock | undefined> {
  const index = await getCachedJson(ORBITAL_SITES_KEY, true);
  const codes = imageryCountries(index, focus, question);
  if (codes.length === 0) return undefined;
  const imageryAsked = asksAboutImagery(question);
  const rollups = await Promise.all(codes.map((code) => getCachedJson(`${ORBITAL_COUNTRY_KEY_PREFIX}${code}`, true)));
  const blocks = codes
    .map((code, i) => formatSiteImagery(countrySiteImagery(toCountryEvidence(code, index, rollups[i], nowMs), nowMs), question, imageryAsked))
    .filter((block): block is SiteImageryBlock => block !== null);
  if (blocks.length === 0) return undefined;
  const sites = blocks.flatMap((block) => block.sites);
  return { text: blocks.map((block) => block.text).join('\n\n'), credits: imageryCredits(sites), sites };
}
