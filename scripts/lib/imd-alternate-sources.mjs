/**
 * Other official copies of IMD marine bulletins, read only for pages that
 * failed on mausam.imd.gov.in:
 *
 * - coastal: the PDF each regional office uploads to IMD's cyclone site,
 *   rsmcnewdelhi.imd.gov.in. Bhubaneswar and Chennai use their own layouts;
 *   the other offices upload a print of the mausam page.
 * - sea area: IMD's GMDSS high-seas bulletin (FQIN01 DEMS), relayed by the
 *   US National Weather Service.
 */

import { CHROME_UA } from '../_seed-utils.mjs';
import {
  IMD_HIGH_SEAS_URL, IMD_MAX_BYTES, IMD_MAX_CONTENT_AGE_MIN, IMD_PAGE_DELAY_MS, IMD_PRODUCTS, IMD_TIMEOUT_MS,
  KERALA_COASTAL_AREAS, decodeEntities, extractImdPdfText, fail, isFutureDated, isNilText,
  pageFailureReason, parseImdPrintedBulletinText, readBoundedBytes,
} from './imd-cyclone-marine.mjs';

const RSMC_BASE = 'https://rsmcnewdelhi.imd.gov.in/';
export const IMD_RSMC_COASTAL_INDEX_URL = `${RSMC_BASE}coastal-weather-bulletin.php`;
/** Stop starting requests after this long, so a slow site cannot use up the run. */
export const IMD_ALTERNATE_BUDGET_MS = 90_000;
const HOUR_MS = 60 * 60 * 1000;
const MAX_TEXT_CHARS = 4_000;
const MAX_PDF_PAGES = 3;
/** Odisha's cyclone PDFs reach 758 KB, above the limit for the mausam pages. */
const MAX_PDF_BYTES = 3 * 1024 * 1024;

// A print whose synoptic row is blank is still a complete bulletin, as on the mausam page.
const printed = (office, areaNames) => ({
  parse: (text) => parsePrintedCoastalText(text, { office, areaNames, allowEmptySynoptic: true }),
});

/** `stations` are the marker names on IMD's coastal bulletin map; each links that office's latest PDF. */
const COASTAL_ALTERNATES = Object.freeze({
  'west-bengal-andaman-nicobar': { stations: ['westBengal'], ...printed(/\bACWC KOLKATA\s*\//, ['Andaman area', 'West Bengal coast']) },
  'kerala-karnataka-lakshadweep': { stations: ['southKerala'], ...printed(/\bCWC THIRUVANANTHAPURAM\s*\//, KERALA_COASTAL_AREAS) },
  gujarat: { stations: ['southGuj'], ...printed(/\bCWC AHMEDABAD\s*\//, ['North Gujrath coast', 'South Gujrath coast']) },
  'maharashtra-goa': { stations: ['northMaha'], ...printed(/\bACWC MUMBAI\s*\//, ['North Maharashtra coast', 'South Maharashtra and Goa coast']) },
  odisha: { stations: ['southOrissa'], parse: parseOdishaCoastalText },
  'tamil-nadu': { stations: ['northTamil', 'southTamil'], parse: parseTamilNaduCoastalText },
  'andhra-pradesh': { stations: ['northAndhra'], ...printed(/\bCWC VISAKHAPAT[A-Z]*(?: PORT)?\s*\//, ['North Andhra coast', 'South Andhra coast']) },
});

function clean(value) {
  return value.replace(/_{3,}/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Long cyclone narratives are cut, not rejected: a storm must not hide the bulletin. */
function clip(value) {
  const text = clean(value);
  return text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS - 1)}…` : text;
}

function utcMs(year, month, day, hour, minute = 0) {
  const ms = Date.UTC(year, month - 1, day, hour, minute);
  const check = new Date(ms);
  if (check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day || hour > 23 || minute > 59) fail('BULLETIN_VALIDITY_INCONSISTENT');
  return ms;
}

function validity(validFrom, validUntil) {
  const validityHours = (validUntil - validFrom) / HOUR_MS;
  if (!(validityHours >= 1 && validityHours <= 48)) fail('BULLETIN_VALIDITY_INCONSISTENT');
  return { validFrom, validUntil, validityHours };
}

/** The mausam print: drop browser headers and footers, then restore the row and time forms the page parser expects. */
function parsePrintedCoastalText(text, spec) {
  const lines = text.split(/\r?\n/).map((line) => line.trim())
    .filter((line) => line && !/mausam\.imd\.gov\.in/i.test(line));
  const issue = lines.findIndex((line) => /^Time of Issue\b/i.test(line));
  if (issue < 0) fail('BULLETIN_ISSUE_TIME_MISSING');
  const [issueLine] = lines.splice(issue, 1);
  const body = lines.join('\n').replace(/^Storm Surge\/Tidal\s*\n\s*Warning\b/gm, 'Storm Surge/Tidal Warning');
  return parseImdPrintedBulletinText(`${body}\n${issueLine.replace(/\b(\d{2})(\d{2})(?=\s*IST\b)/, '$1:$2')}`, spec);
}

/** Split `LABEL: value` text into fields. Text before the first label must be blank. */
function labelledFields(text, labels, separator) {
  const names = Object.keys(labels).join('|');
  const parts = text.split(new RegExp(`(?:^|\\n)\\s*(${names})\\s*${separator}`));
  if (clean(parts[0])) fail('BULLETIN_AREA_INCOMPLETE');
  const fields = {};
  for (let index = 1; index < parts.length; index += 2) {
    const key = labels[parts[index]];
    if (fields[key] != null) fail('BULLETIN_AREA_INCOMPLETE');
    fields[key] = clip(parts[index + 1]);
  }
  for (const key of ['wind', 'weather', 'visibility', 'seaCondition', 'portSignal']) {
    if (!fields[key]) fail('BULLETIN_AREA_INCOMPLETE');
  }
  return fields;
}

const ODISHA_LABELS = Object.freeze({
  WIND: 'wind', WEATHER: 'weather', VISIBILITY: 'visibility', 'SEA CONDITION': 'seaCondition', 'PORT WARNING': 'portSignal',
});

export function parseOdishaCoastalText(raw) {
  const text = raw.replace(/\r/g, '').replace(/[ \t]+/g, ' ');
  if (!/COASTAL WEATHER BULLETIN/.test(text)) fail('BULLETIN_TITLE_MISSING');
  if (!/\bMC BHUBANESWAR\b/.test(text)) fail('BULLETIN_OFFICE_MISSING');
  const window = text.match(/VALIDITY\s*:\s*(\d{2})(\d{2}) UTC OF (\d{2})\.(\d{2})\.(\d{4})\s+TO\s+(\d{2})(\d{2}) UTC OF (\d{2})\.(\d{2})\.(\d{4})/);
  if (!window) fail('BULLETIN_VALIDITY_MISSING');
  const [fromHour, fromMinute, fromDay, fromMonth, fromYear, toHour, toMinute, toDay, toMonth, toYear] = window.slice(1).map(Number);
  const issue = text.match(/\bDATE\s*-\s*(\d{2})\.(\d{2})\.(\d{4})\s+TIME OF ISSUE\s*-\s*(\d{2})(\d{2})\s*IST\b/);
  if (!issue) fail('BULLETIN_ISSUE_TIME_MISSING');
  const [day, month, year, hour, minute] = issue.slice(1).map(Number);
  const body = text.match(/SYNOPTIC SYSTEM\s*:\s*-?([\s\S]*?)\n\s*NORTH ODISHA COAST\s*:-?([\s\S]*?)\n\s*SOUTH ODISHA COAST\s*:-?([\s\S]*?)\n\s*DUTY OFFICER\b/);
  if (!body) fail('BULLETIN_AREAS_MISSING');
  const synopticSituation = clip(body[1]);
  if (!synopticSituation) fail('BULLETIN_SYNOPTIC_MISSING');
  return {
    issuedBy: 'CWC BHUBANESWAR',
    issuedAt: utcMs(year, month, day, hour, minute) - 5.5 * HOUR_MS,
    ...validity(utcMs(fromYear, fromMonth, fromDay, fromHour, fromMinute), utcMs(toYear, toMonth, toDay, toHour, toMinute)),
    stormWarning: '',
    synopticSituation,
    // This office prints no storm-surge row, so that field stays empty rather than NIL.
    areas: [
      { name: 'North Odisha coast', ...labelledFields(body[2], ODISHA_LABELS, '-?\\s*:-?') },
      { name: 'South Odisha coast', ...labelledFields(body[3], ODISHA_LABELS, '-?\\s*:-?') },
    ],
  };
}

const TAMIL_NADU_LABELS = Object.freeze({
  WIND: 'wind', WEATHER: 'weather', VISIBILITY: 'visibility', 'SEA CONDITION': 'seaCondition', 'PORT SIGNAL': 'portSignal',
  'OCEAN CURRENT/SWELL SURGE ALERT': 'stormSurgeWarning',
});

function parseTamilNaduCoast(raw, coast) {
  // Page numbers are printed on their own lines.
  const text = raw.replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/^ ?\d{1,2} ?$/gm, '');
  if (!/COASTAL WEATHER BULLETIN/.test(text)) fail('BULLETIN_TITLE_MISSING');
  if (!/AREA CYCLONE WARNING CENTRE CHENNAI/.test(text)) fail('BULLETIN_OFFICE_MISSING');
  const issue = text.match(/\bDATE ?: ?(\d{2})-(\d{2})-(\d{4})\s+TIME OF ISSUE ?: ?(\d{2})(\d{2}) ?UTC\b/);
  if (!issue) fail('BULLETIN_ISSUE_TIME_MISSING');
  const [day, month, year, hour, minute] = issue.slice(1).map(Number);
  const synoptic = clip(text.match(/SYNOPTIC SYSTEM ?:([\s\S]*?)\n ?(?:_{5,}|B1 ?:)/)?.[1] || '');
  if (!synoptic) fail('BULLETIN_SYNOPTIC_MISSING');
  // Storm issues put several coasts, or a sea-area section, in one PDF: read only the wanted coast.
  const dayTime = String.raw`(\d{2})(?: [A-Z]{3})?\/(\d{2})(\d{2}) UTC`;
  const window = text.match(new RegExp(
    String.raw`BULLETIN[^\n]*? FOR ${coast} TAMIL NADU COAST VALID\s+FOR\s+12\s+HRS\s+FROM\s+${dayTime}\s+TO\s+${dayTime} ?:([\s\S]*?)\n ?(?:Duty Officer\b|B1 ?:|FROM ?:|SEA AREA BULLETIN\b)`,
  ));
  if (!window) fail('BULLETIN_VALIDITY_MISSING');
  const [fromDay, fromHour, fromMinute, toDay, toHour, toMinute] = window.slice(1, 7).map(Number);
  // The window prints only a day of the month; a day before the issue day is in the next month.
  const at = (dayOfMonth, h, m) => (dayOfMonth >= day
    ? utcMs(year, month, dayOfMonth, h, m)
    : utcMs(month === 12 ? year + 1 : year, month === 12 ? 1 : month + 1, dayOfMonth, h, m));
  const period = validity(at(fromDay, fromHour, fromMinute), at(toDay, toHour, toMinute));
  if (period.validityHours !== 12) fail('BULLETIN_VALIDITY_INCONSISTENT');
  const fields = labelledFields(window[7], TAMIL_NADU_LABELS, ':');
  if (!fields.stormSurgeWarning) fail('BULLETIN_AREA_INCOMPLETE');
  return {
    issuedBy: 'ACWC CHENNAI',
    issuedAt: utcMs(year, month, day, hour, minute),
    ...period,
    synoptic,
    area: { name: `${coast === 'NORTH' ? 'North' : 'South'} Tamilnadu coast`, ...fields },
  };
}

/** Chennai uploads one PDF per coast; both must cover the same validity window. */
export function parseTamilNaduCoastalText(northText, southText) {
  const north = parseTamilNaduCoast(northText, 'NORTH');
  const south = parseTamilNaduCoast(southText, 'SOUTH');
  if (north.validFrom !== south.validFrom || north.validUntil !== south.validUntil) fail('BULLETIN_VALIDITY_INCONSISTENT');
  const { synoptic, area, ...bulletin } = north;
  return {
    ...bulletin,
    // Issue times are typed by hand and can differ by some minutes. Publish the earlier one, and
    // keep the later one so that `rejection` can check it too.
    issuedAt: Math.min(north.issuedAt, south.issuedAt),
    latestIssuedAt: Math.max(north.issuedAt, south.issuedAt),
    stormWarning: '',
    synopticSituation: isNilText(synoptic) ? south.synoptic : synoptic,
    areas: [area, south.area],
  };
}

/** Latest PDF per map station. Links that are not an uploaded coastal bulletin are ignored. */
export function parseRsmcCoastalIndex(html) {
  const links = new Map();
  const markers = [...html.matchAll(/class="indicatorsFM tdottip (\w+)"/g)];
  markers.forEach((marker, index) => {
    const block = html.slice(marker.index, markers[index + 1]?.index ?? html.length);
    const link = block.match(/href="(uploads\/archive\/49\/49_\w+\.pdf)"/);
    if (link && !links.has(marker[1])) links.set(marker[1], RSMC_BASE + link[1]);
  });
  return links;
}

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const UTC_OF = String.raw`(\d{2}) UTC OF (\d{1,2}) ?(?:ST|ND|RD|TH) ([A-Z]{3})[A-Z]*\.? (\d{4})`;
const HIGH_SEAS_FIELDS = Object.freeze({
  'WIND DIRECTION AND SPEED': 'wind', 'WAVE HEIGHT': 'waveHeight', WEATHER: 'weather', VISIBILITY: 'visibility',
});
const HIGH_SEAS_AREAS = Object.freeze({
  'high-seas-arabian-sea': Object.freeze([
    Object.freeze({ code: 'A1', name: 'Arabian Sea, equator to 10°N' }),
    Object.freeze({ code: 'A2', name: 'Arabian Sea, north of 10°N' }),
  ]),
  'high-seas-bay-of-bengal': Object.freeze([
    Object.freeze({ code: 'A3', name: 'Bay of Bengal, equator to 10°N' }),
    Object.freeze({ code: 'A4', name: 'Bay of Bengal, north of 10°N' }),
  ]),
});

function utcOf([hour, day, month, year]) {
  const index = MONTHS.indexOf(month);
  if (index < 0) fail('BULLETIN_VALIDITY_MISSING');
  return utcMs(Number(year), index + 1, Number(day), Number(hour));
}

/** Parse the GMDSS bulletin into its header and one forecast per area and period. */
export function parseImdHighSeasText(raw) {
  const text = clean(decodeEntities(raw.replace(/&AMP;/g, '&amp;')
    .replace(/\\U([0-9A-F]{4})/g, (_, code) => String.fromCharCode(Number.parseInt(code, 16))))
    // The relay wraps at 69 characters, including inside hyphenated words.
    .replace(/([A-Z])-\r?\n(?=[A-Z])/g, '$1-'));
  const heading = text.match(/^FQIN01 DEMS (\d{2})(\d{2})(\d{2})\b/);
  if (!heading || !/HIGH SEA FORECAST FOR MET\. AREA VIII \(N\)/.test(text)) fail('BULLETIN_TITLE_MISSING');
  if (!/ISSUED BY: INDIA METEOROLOGICAL DEPARTMENT/.test(text)) fail('BULLETIN_OFFICE_MISSING');
  const parts = text.match(/PART-I STORM WARNING ?:?(.*?)PART-II SYNOPTIC WEATHER SYSTEM[^:]*:(.*?)PART-III AREA FORECAST ?:(.*)$/);
  if (!parts) fail('BULLETIN_STORM_WARNING_MISSING');
  const stormWarning = clip(parts[1]);
  const synopticSituation = clip(parts[2]);
  if (!stormWarning) fail('BULLETIN_STORM_WARNING_MISSING');
  if (!synopticSituation) fail('BULLETIN_SYNOPTIC_MISSING');

  const headers = [...parts[3].matchAll(new RegExp(`(?:ARB|BOB) (A[1-4]) ?- ?FORECAST VALID FROM ${UTC_OF}\\.? ?TO ${UTC_OF}\\.?`, 'g'))];
  const forecasts = headers.map((header, index) => {
    const body = parts[3].slice(header.index + header[0].length, headers[index + 1]?.index)
      .replace(/ (?:(?:ARB|BOB):? ?A[1-4] ?[:-]|ADVISORY ?:|NEXT FORECAST ).*$/, '');
    const segments = body.split(/(?:^| )[IV]+\) ?(WIND DIRECTION AND SPEED|WAVE HEIGHT|WEATHER|VISIBILITY) ?:/);
    const fields = {};
    for (let at = 1; at < segments.length; at += 2) fields[HIGH_SEAS_FIELDS[segments[at]]] = clip(segments[at + 1]);
    if (Object.values(HIGH_SEAS_FIELDS).some((field) => !fields[field])) fail('BULLETIN_AREA_INCOMPLETE');
    return { code: header[1], ...validity(utcOf(header.slice(2, 6)), utcOf(header.slice(6, 10))), ...fields };
  });
  for (const code of ['A1', 'A2', 'A3', 'A4']) {
    if (!forecasts.some((forecast) => forecast.code === code)) fail('BULLETIN_AREAS_MISSING');
  }

  const issue = text.match(/DATE\/TIME OF ISSUE: (\d{2})-(\d{2})-(\d{4})\/(\d{2})(\d{2}) UTC/);
  const first = new Date(Math.min(...forecasts.map((forecast) => forecast.validFrom)));
  // Some issues print no issue time. The WMO heading then gives it as day, hour and minute.
  const issuedAt = issue
    ? utcMs(Number(issue[3]), Number(issue[2]), Number(issue[1]), Number(issue[4]), Number(issue[5]))
    : utcMs(first.getUTCFullYear(), first.getUTCMonth() + 1, Number(heading[1]), Number(heading[2]), Number(heading[3]));
  if (Math.abs(issuedAt - first) > 24 * HOUR_MS) fail('BULLETIN_ISSUE_TIME_MISSING');
  return { issuedAt, stormWarning, synopticSituation, forecasts };
}

/** The bulletin for one sea at `now`: the period in force, or the next one if none has started. */
export function highSeasPageBulletin(parsed, pageKey, now) {
  const areas = HIGH_SEAS_AREAS[pageKey];
  const current = areas.map(({ code, name }) => {
    const periods = parsed.forecasts.filter((forecast) => forecast.code === code).sort((a, b) => a.validFrom - b.validFrom);
    return { name, period: periods.find((period) => period.validUntil > now) || periods.at(-1) };
  });
  const { validFrom, validUntil, validityHours } = current[0].period;
  if (current.some(({ period }) => period.validFrom !== validFrom || period.validUntil !== validUntil)) fail('BULLETIN_VALIDITY_INCONSISTENT');
  const namesArabian = /\bARABIAN SEA\b|\bLAKSHADWEEP\b/.test(parsed.stormWarning);
  const namesBay = /\bBAY\b|\bANDAMAN\b/.test(parsed.stormWarning);
  const named = pageKey === 'high-seas-arabian-sea' ? namesArabian : namesBay;
  return {
    issuedBy: 'IMD NEW DELHI',
    issuedAt: parsed.issuedAt,
    validFrom, validUntil, validityHours,
    stormWarning: parsed.stormWarning,
    // One warning line covers both seas. It applies to the seas it names, or to both when it names neither.
    stormWarningApplies: named || !(namesArabian || namesBay),
    synopticSituation: parsed.synopticSituation,
    areas: current.map(({ name, period }) => ({
      name, wind: period.wind, weather: period.weather, visibility: period.visibility,
      seaCondition: `Wave height ${period.waveHeight}`,
    })),
  };
}

function newestSavedIssue(previous, pageKey, now) {
  const rows = [...(previous?.seaBulletins || []), ...(previous?.coastalBulletins || [])];
  return Math.max(0, ...rows.filter((row) => row?.page === pageKey && row.expiresAt > now).map((row) => row.issuedAt));
}

/** Why a parsed alternate cannot be used, or null. */
function rejection(bulletin, previous, pageKey, now) {
  if (bulletin.validUntil <= now) return 'BULLETIN_EXPIRED';
  if (isFutureDated({ ...bulletin, issuedAt: bulletin.latestIssuedAt ?? bulletin.issuedAt }, now)) return 'BULLETIN_FUTURE_DATED';
  // Records past this age are dropped, so accepting the page would report it `ok` with nothing on it.
  if (bulletin.issuedAt < now - IMD_MAX_CONTENT_AGE_MIN * 60_000) return 'BULLETIN_TOO_OLD';
  if (bulletin.issuedAt < newestSavedIssue(previous, pageKey, now)) return 'BULLETIN_OLDER_THAN_SAVED';
  return null;
}

/**
 * Return `pageResults` with failed pages replaced where IMD publishes a current
 * copy elsewhere. A page with no usable copy keeps its failure and records why.
 */
export async function recoverImdPages({
  pageResults, previous = null, fetchFn = globalThis.fetch, userAgent = CHROME_UA, now = Date.now(),
  delayMs = IMD_PAGE_DELAY_MS, sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
  budgetMs = IMD_ALTERNATE_BUDGET_MS, clock = Date.now,
}) {
  const failed = (productId) => (IMD_PRODUCTS[productId].pages || [])
    .filter((page) => pageResults[productId]?.[page.key]?.status === 'failed');
  const coastal = failed('coastalBulletin');
  // Saved sea-area records that are still valid are more detailed than the high-seas areas.
  const sea = failed('seaBulletin').filter((page) => newestSavedIssue(previous, page.key, now) === 0);
  const results = { ...pageResults };
  const deadline = clock() + budgetMs;

  async function get(url, accept, contentType, maxBytes = IMD_MAX_BYTES) {
    if (clock() >= deadline) fail('ALTERNATE_TIME_LIMIT');
    await sleep(delayMs);
    if (clock() >= deadline) fail('ALTERNATE_TIME_LIMIT');
    const response = await fetchFn(url, {
      headers: { Accept: accept, 'User-Agent': userAgent }, redirect: 'error', signal: AbortSignal.timeout(IMD_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    if (!contentType.test(response.headers.get('content-type') || '')) fail('BULLETIN_CONTENT_TYPE');
    return readBoundedBytes(response, maxBytes);
  }

  if (sea.length > 0) {
    results.highSeasBulletin = {};
    let parsed;
    let reason;
    try {
      parsed = parseImdHighSeasText((await get(IMD_HIGH_SEAS_URL, 'text/plain', /^text\/plain\b/i)).toString('utf8'));
    } catch (err) {
      reason = pageFailureReason(err);
    }
    for (const page of IMD_PRODUCTS.highSeasBulletin.standbyPages) {
      if (!sea.some(({ key }) => key === page.seaPage)) continue;
      let result = { status: 'failed', reason };
      if (parsed) {
        try {
          const bulletin = highSeasPageBulletin(parsed, page.key, now);
          const rejected = rejection(bulletin, previous, page.key, now);
          result = rejected ? { status: 'failed', reason: rejected } : { status: 'parsed', bulletin };
        } catch (err) {
          result = { status: 'failed', reason: pageFailureReason(err) };
        }
      }
      results.highSeasBulletin[page.key] = result;
    }
  }

  if (coastal.length > 0) {
    results.coastalBulletin = { ...pageResults.coastalBulletin };
    let links;
    let indexFailure;
    try {
      links = parseRsmcCoastalIndex((await get(IMD_RSMC_COASTAL_INDEX_URL, 'text/html', /^text\/html\b/i)).toString('utf8'));
    } catch (err) {
      indexFailure = pageFailureReason(err);
    }
    for (const page of coastal) {
      const primary = pageResults.coastalBulletin[page.key];
      const { stations, parse } = COASTAL_ALTERNATES[page.key];
      try {
        if (indexFailure) fail(indexFailure);
        const urls = stations.map((station) => links.get(station) || fail('ALTERNATE_LINK_MISSING'));
        const texts = [];
        for (const url of urls) {
          const bytes = await get(url, 'application/pdf', /^application\/pdf\b/i, MAX_PDF_BYTES);
          const text = await extractImdPdfText(bytes, { maxPages: MAX_PDF_PAGES });
          if (text.length > 64_000) fail('BULLETIN_RESPONSE_TOO_LARGE');
          texts.push(text);
        }
        const bulletin = parse(...texts);
        const rejected = rejection(bulletin, previous, page.key, now);
        if (rejected) fail(rejected);
        results.coastalBulletin[page.key] = {
          status: 'parsed', bulletin, fallbackUsed: true, primaryFailure: primary.reason,
          ...(bulletin.synopticSituation ? {} : { synopticOmitted: true }),
          sourceUrl: urls.length === 1 ? urls[0] : IMD_RSMC_COASTAL_INDEX_URL,
        };
      } catch (err) {
        results.coastalBulletin[page.key] = { ...primary, fallbackFailure: pageFailureReason(err) };
      }
    }
  }
  return results;
}
