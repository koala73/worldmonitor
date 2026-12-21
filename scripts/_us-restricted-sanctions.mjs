// US restricted-party lists that are not in the Consolidated Screening List:
// DoD Section 1260H Chinese military companies (with their named subsidiaries),
// FAR Section 889 covered telecom companies, the FCC Covered List and the DHS
// UFLPA Entity List. None of them is in the CSL, so most of their names returned
// no screening result.
//
// Each list is read from the agency's own publication:
//   US-1260H  Federal Register notices (searched on federalregister.gov, read on govinfo.gov)
//   US-889    FAR 52.204-25 on the eCFR
//   US-FCC    the FCC Covered List page
//   US-UFLPA  the DHS UFLPA Entity List page, or the full list in the newest
//             Federal Register notice when that page fails
// The lists fail independently. A blocked page, a changed layout or an entry that
// does not parse cleanly fails its list, so the last good rows are kept instead
// of publishing a short or damaged list.
//
// Like the CSL, these rows feed screening and the change feed only, never
// pressure scores or country counts. Tests import this module, not the seeder.
//
// The name parsing (splitTop to parseEntry) and the row IDs are ported from build.py in
// us-restricted-parties, the feed these lists came from before. IDs must not
// change, or the change feed reports every row as removed and added.
//   MIT License, Copyright (c) 2026 Matthew Busel
//   Permission is hereby granted, free of charge, to any person obtaining a copy
//   of this software and associated documentation files (the "Software"), to deal
//   in the Software without restriction, including without limitation the rights
//   to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
//   copies of the Software, and to permit persons to whom the Software is
//   furnished to do so, subject to the following conditions: The above copyright
//   notice and this permission notice shall be included in all copies or
//   substantial portions of the Software.
//   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
//   IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
//   FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
//   AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
//   LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
//   OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
//   SOFTWARE.

import { withSourceRequestDiagnostics } from './lib/source-request-diagnostics.mjs';
import { CHROME_UA } from './_seed-utils.mjs';
import { normalizeName, readResponseLimited } from './_sema-sanctions.mjs';
import { calendarIsoDate } from './_calendar-date.mjs';
import { decodeHtmlEntities } from './_html-entities.mjs';

const FR_SEARCH_URL = 'https://www.federalregister.gov/api/v1/documents.json';
const GOVINFO_URL = 'https://www.govinfo.gov/content/pkg/';
const ECFR_URL = 'https://www.ecfr.gov/api/versioner/v1/';
const FAR_889_URL = 'https://www.ecfr.gov/current/title-48/section-52.204-25';
export const FCC_COVERED_LIST_URL = 'https://www.fcc.gov/supplychain/coveredlist';
export const DHS_UFLPA_URL = 'https://www.dhs.gov/uflpa-entity-list';

// The largest page is under 150 KB today.
export const URP_MAX_BYTES = 4 * 1024 * 1024;
// Runs alongside SEMA (45s), so it adds nothing to the fetch phase.
export const URP_TIMEOUT_MS = 30_000;
const URP_MIN_BUDGET_MS = 5_000;
const URP_HOSTS = new Set([FR_SEARCH_URL, GOVINFO_URL, ECFR_URL, FCC_COVERED_LIST_URL, DHS_UFLPA_URL].map(url => new URL(url).hostname));
const URP_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const URP_MAX_REDIRECTS = 3;
const NOTICE_MAX = 200;
const ALIAS_MAX = 10;
// Fewer rows than this means part of the page was missed. In December 2026 the
// lists held 185, 14 and 190 rows; agencies remove a few names at a time.
const MIN_ROWS = { 'US-1260H': 150, 'US-FCC': 10, 'US-UFLPA': 150 };

// Prefix of each source's row IDs.
const URP_ID_PREFIX = {
  'US-1260H': 'us_dod_1260h',
  'US-889': 'us_far_889',
  'US-FCC': 'us_fcc_covered',
  'US-UFLPA': 'us_dhs_uflpa',
};
export const URP_SOURCES = Object.keys(URP_ID_PREFIX);
export const URP_ROW_ID = /^[a-z0-9_]{1,32}-[a-z0-9-]{1,160}$/;

class UrpError extends Error {}
const fail = (code, detail = '') => { throw new UrpError(detail ? `${code}: ${detail}` : code); };

// ---------------------------------------------------------------- text

const clean = value => decodeHtmlEntities(value).normalize('NFKC')
  .replace(/’/g, "'").replace(/[“”]/g, '"')
  .replace(/\s+/g, ' ').trim()
  .replace(/\s+([,.;)])/g, '$1').replace(/\(\s+/g, '(');
const stripTags = html => clean(html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' '));
const slug = value => value.normalize('NFKD').replace(/[^\x00-\x7f]/g, '').toLowerCase()
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
const normKey = value => value.toLowerCase().replace(/[^a-z0-9]/g, '');
// "Novogene Co., Ltd." and "Novogene Company Limited" are the same company.
const legalKey = value => normKey(value.toLowerCase()
  .replace(/\bcompany\b/g, 'co').replace(/\blimited\b/g, 'ltd')
  .replace(/\bcorporation\b/g, 'corp').replace(/\bincorporated\b/g, 'inc'));
const parenDepth = value => value.split('(').length - value.split(')').length;

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
/** Every "March 5, 2026" in the text, as ISO days. */
const usDates = value => [...value.matchAll(/([A-Z][a-z]+)\.?\s+(\d{1,2}),\s+(\d{4})/g)].map(([, month, day, year]) =>
  calendarIsoDate(`${year}-${String(MONTHS.indexOf(month.toLowerCase()) + 1).padStart(2, '0')}-${day.padStart(2, '0')}`)).filter(Boolean);
const dayMs = day => (calendarIsoDate(day) ? Date.parse(`${day}T00:00:00Z`) : 0);

// ---------------------------------------------------------------- names

const LEGAL_TAIL = /^(?:Ltd\.?|Limited|Inc\.?|LLC|L\.L\.C\.|Corp\.?|Co\.?|PLC|S\.A\.|GmbH|Pty\.? Ltd\.?|Co\.,? Ltd\.?|Company Limited|L\.P\.)(?:\s*\(.*\))?\)?$/i;
// "(Group)" or "(Shanshan)" at the end is part of the name, not an alias.
const NAME_WORDS = new Set(['limited', 'group', 'holdings', 'shanshan', 'baotou', 'shenzhen', 'beijing', 'usa', 'americas', 'bvi', 'tianjin', 'dalian']);
const ALIAS_LEAD = /^(?:(?:and|including)\s+(?:\w+\s+)?aliase?s?:|also known as|formerly known as|formerly|a\.?k\.?a\.?|f\/k\/a|d\/b\/a)\s*/i;

/** Split on a separator, only outside parentheses. `separator` must be sticky. */
function splitTop(value, separator) {
  const parts = [];
  let depth = 0;
  let current = '';
  for (let i = 0; i < value.length;) {
    if (value[i] === '(') depth += 1;
    else if (value[i] === ')') depth = Math.max(0, depth - 1);
    if (depth === 0) {
      separator.lastIndex = i;
      const match = separator.exec(value);
      if (match) {
        parts.push(current);
        current = '';
        i += match[0].length;
        continue;
      }
    }
    current += value[i];
    i += 1;
  }
  return [...parts, current].map(part => part.trim()).filter(Boolean);
}

/** 'A Co., Ltd., B Inc., and C LLC' -> ['A Co., Ltd.', 'B Inc.', 'C LLC'] */
function splitNames(value) {
  const names = [];
  for (const part of splitTop(value, /,\s+and\s+|;\s+and\s+|;\s+|,\s+|(?<=\.)\.\s+(?=[A-Z])/y)) {
    const name = part.replace(/^and\s+/, '').trim();
    if (names.length && (LEGAL_TAIL.test(name) || /^[a-z]/.test(name) || ['Americas', 'America', 'USA'].includes(name))) {
      names[names.length - 1] += `, ${name}`;
    } else if (name) names.push(name);
  }
  return names;
}

/** 'A (B) (C)' -> ['A', ['B', 'C']] */
function trailingGroups(value) {
  const groups = [];
  let rest = value;
  while (rest.endsWith(')')) {
    let depth = 0;
    let open = rest.length - 1;
    for (; open >= 0; open -= 1) {
      if (rest[open] === ')') depth += 1;
      else if (rest[open] === '(' && (depth -= 1) === 0) break;
    }
    if (open <= 0) break;
    const inner = rest.slice(open + 1, -1).trim();
    if (NAME_WORDS.has(inner.toLowerCase())) break;
    groups.unshift(inner);
    rest = rest.slice(0, open).trimEnd();
  }
  return [rest, groups];
}

function splitAliasNames(value) {
  return splitTop(value, /;\s+and\s+|;\s+|(?:(?<=Ltd)|(?<=Inc)|(?<=Co)|(?<=LLC)|(?<=Corp)|(?<=Limited))\.?\s+and\s+(?=[A-Z])/y)
    .map(part => part.replace(/^and\s+/, '').trim().replace(/;+$/, '').trim()).filter(Boolean)
    .map(part => (/\b(?:Ltd|Inc|Co|Corp)$/.test(part) ? `${part}.` : part));
}

const aliasList = inner => inner
  .split(/;?\s*\band\s+(?=(?:also|formerly) known as)|;\s*(?=(?:also|formerly) known as)/)
  .map(piece => piece.trim().replace(ALIAS_LEAD, '').trim()).filter(Boolean).flatMap(splitAliasNames);

/**
 * One listed entity as the agency prints it. Handles the forms in the 1260H
 * notices and the UFLPA Entity List:
 *   'Aviation Industry Corporation of China, Ltd. (AVIC) (and AVIC subsidiaries: A, B Co., Ltd., and C)'
 *   'Hetian Haolin Hair Accessories Co. Ltd. (and two aliases: X; and Y)'
 *   'Hoshine Silicon Industry (Shanshan) Co., Ltd (including one alias: Z) and subsidiaries'
 */
function parseEntry(value) {
  const text = clean(value).replace(/\)\.$/, ')');
  if (parenDepth(text) !== 0) fail('URP_ENTRY_INVALID', text.slice(0, 80));
  let rest = text.replace(/,?\s+and\s+(?:its\s+)?(?:subsidiaries|subordinate and affiliated entities)\s*$/i, '').trimEnd();
  let subsidiaries = [];
  const lead = /\s*\(and\s+[^():]*?subsidiar(?:y|ies):\s*/.exec(rest);
  if (lead) {
    subsidiaries = splitNames(rest.slice(lead.index + lead[0].length).replace(/\)$/, ''));
    rest = rest.slice(0, lead.index).trimEnd();
  }
  const [name, groups] = trailingGroups(rest);
  const primary = name.replace(/,+$/, '').trim();
  // A name cut in two by a changed line format starts mid-phrase or is only a suffix.
  if (!normKey(primary) || /^[a-z](?![A-Z])/.test(primary) || LEGAL_TAIL.test(primary) || /&[a-z][a-z0-9]*;|[<>\ufffd]/i.test(text)) {
    fail('URP_ENTRY_INVALID', text.slice(0, 80));
  }
  const seen = new Set([normKey(primary)]);
  const aliases = groups.flatMap(group => (ALIAS_LEAD.test(group) ? aliasList(group) : [group])).filter(alias => {
    const key = normKey(alias);
    return key && !seen.has(key) && seen.add(key);
  });
  return { primary, aliases, subsidiaries };
}

// ---------------------------------------------------------------- rows

/** One list's rows, keyed by name, so a company named twice is one row with the earliest date. */
class EntityList {
  constructor(source) {
    this.source = source;
    this.rows = new Map();
  }

  addName(primary, aliases, origin) {
    const key = normKey(primary);
    const row = this.rows.get(key);
    if (row) {
      const known = new Set([row.name, ...row.aliases].map(normKey));
      row.aliases.push(...aliases.filter(alias => !known.has(normKey(alias))));
      if (origin.listedOn < row.listedOn) row.listedOn = origin.listedOn;
      return;
    }
    const id = `${URP_ID_PREFIX[this.source]}-${slug(primary)}`;
    if (!URP_ROW_ID.test(id)) fail('URP_ENTRY_INVALID', primary.slice(0, 80));
    this.rows.set(key, { ...origin, id: `${this.source}:${id}`, name: primary, aliases: [...aliases] });
  }

  add(text, origin) {
    const { primary, aliases, subsidiaries } = parseEntry(text);
    this.addName(primary, aliases, origin);
    for (const subsidiary of subsidiaries) {
      const parsed = parseEntry(subsidiary);
      this.addName(parsed.primary, parsed.aliases, origin);
    }
  }

  /** Remove only the names the agency gives. One that matches no row is an error, not a no-op. */
  remove(text) {
    const { primary, subsidiaries } = parseEntry(text);
    for (const name of [primary, ...subsidiaries.map(subsidiary => parseEntry(subsidiary).primary)]) {
      const matches = this.rows.has(normKey(name)) ? [normKey(name)]
        : [...this.rows].filter(([, row]) => legalKey(row.name) === legalKey(name)).map(([key]) => key);
      if (!matches.length) fail('URP_REMOVAL_UNMATCHED', name.slice(0, 80));
      for (const key of matches) this.rows.delete(key);
    }
  }

  records() {
    const records = new Map();
    for (const row of this.rows.values()) if (!records.has(row.id)) records.set(row.id, urpRecord(row, this.source));
    if (records.size < (MIN_ROWS[this.source] ?? 1)) fail('URP_LIST_TOO_SHORT', `${records.size} rows`);
    return [...records.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  }
}

function urpRecord(row, source) {
  const own = normalizeName(row.name);
  const aliases = [];
  for (const alias of row.aliases) {
    const normalized = normalizeName(alias);
    if (normalized && normalized !== own && !aliases.some(a => normalizeName(a) === normalized)) aliases.push(alias);
    if (aliases.length === ALIAS_MAX) break;
  }
  return {
    id: row.id,
    name: row.name,
    entityType: 'SANCTIONS_ENTITY_TYPE_ENTITY',
    countryCodes: [],
    countryNames: [],
    programs: [],
    sourceLists: [source],
    effectiveAt: String(dayMs(row.listedOn)),
    _aliases: aliases,
    _identifiers: [],
    _notice: row.notice.slice(0, NOTICE_MAX),
    _url: row.url,
  };
}

// ---------------------------------------------------------------- Federal Register notices

/**
 * Notice text as one string per printed line, wrapped lines joined. GPO ends a
 * wrapped line with a space or a hyphen; a page break drops that space, so text
 * after one also joins an open parenthesis or an unfinished sentence.
 */
function noticeLines(html) {
  const body = /<pre>([\s\S]*?)<\/pre>/.exec(html)?.[1];
  if (!body?.includes('[FR Doc. ')) fail('URP_NOTICE_UNREADABLE');
  const lines = [];
  let current = '';
  let afterPage = false;
  const flush = () => {
    const text = current.replace('<bullet>', '').trim();
    if (text) {
      const last = lines.at(-1);
      if (afterPage && last && (parenDepth(last.text) > 0 || (last.bullet && !last.text.endsWith('.')) || /^(?:[a-z]|1260H\()/.test(text))) {
        last.text += ` ${text}`;
      } else lines.push({ text, bullet: current.includes('<bullet>'), indented: current.startsWith('    '), afterPage });
      afterPage = false;
    }
    current = '';
  };
  // Tags go first: decoding first would turn escaped text into tags.
  for (const line of decodeHtmlEntities(body.replace(/<(?!bullet>)[^>]+>/g, '')).split('\n')) {
    if (/^\s*\[\[Page \d+\]\]\s*$/.test(line)) {
      flush();
      afterPage = true;
    } else if (!line.trim()) flush();
    else {
      if (line.trimStart().startsWith('<bullet>')) flush();
      current += line;
      if (!/[ -]$/.test(line)) flush();
    }
  }
  flush();
  return lines;
}

/**
 * The names a 1260H notice adds and removes. Each block opens with "... the
 * following entities ...:" and ends at the closing text. Anything inside a block
 * that is neither a name nor a bulleted reason fails the notice.
 */
export function parse1260hNotice(html) {
  const changes = { add: [], remove: [] };
  let block = null;
  let ended = false;
  let previous = null;
  for (const line of noticeLines(html)) {
    const text = clean(line.text);
    if (/following (?:previously listed )?entit(?:y|ies)\b/.test(text) && text.endsWith(':')) {
      block = /delist|remov/.test(text) ? changes.remove : changes.add;
      ended = false;
      previous = null;
      continue;
    }
    if (!block || ended) continue;
    if (/^(?:The (?:list of )?entit|Reconsideration|Dated:|Any correspondence)/.test(text)) {
      ended = true;
      continue;
    }
    if (line.bullet) {
      previous = 'bullet';
      continue;
    }
    // Ruled lines and footnotes.
    if (/^-{5,}$/.test(text) || /^\\\d+\\/.test(text)) continue;
    // Two names in a row across a page break, in a notice that gives a reason
    // under each name, may be one name cut in two.
    const split = line.afterPage && previous === 'name' && html.includes('<bullet>') && block === changes.add;
    const outside = text.replace(/\([^)]*\)/g, '');
    if (split || /\b(?:is|are|was|were|because|has|have)\b/.test(outside)) fail('URP_NOTICE_UNRECOGNIZED', text.slice(0, 80));
    const names = splitNames(text);
    // Removal notices have run names together on one line; a wrong split there
    // matches no row and fails. A wrong split of an added name would be published.
    if (names.length > 1 && block === changes.add) fail('URP_NOTICE_UNRECOGNIZED', text.slice(0, 80));
    block.push(...names);
    previous = 'name';
  }
  if (!block || !ended || !(changes.add.length + changes.remove.length)) fail('URP_NOTICE_UNRECOGNIZED');
  return changes;
}

/** The whole list, printed as an appendix to each DHS notice that changes it. */
function parseUflpaNotice(html) {
  const lines = noticeLines(html);
  const start = lines.findIndex(({ text }) => /^UFLPA Entity List [A-Z][a-z]+ \d{1,2}, \d{4}$/.test(text));
  const end = lines.findIndex(({ text }) => text.startsWith('[FR Doc. '));
  if (start < 0 || end < start) fail('URP_NOTICE_UNRECOGNIZED');
  return lines.slice(start + 1, end).filter(({ text, indented }) => !indented && !text.startsWith('UFLPA Section')).map(({ text }) => text);
}

function searchUrl(term, agency) {
  const url = new URL(FR_SEARCH_URL);
  for (const [key, value] of [['conditions[term]', term], ['conditions[agencies][]', agency], ['conditions[type][]', 'NOTICE'],
    ['per_page', '100'], ['order', 'newest'], ...['document_number', 'title', 'publication_date', 'html_url'].map(field => ['fields[]', field])]) {
    url.searchParams.append(key, value);
  }
  return url.href;
}

/** Notices whose title matches, newest first. */
async function searchNotices(get, term, agency, title) {
  const body = JSON.parse(await get(searchUrl(term, agency), 'application/json'));
  // More results than one page would hide a notice.
  if (!Array.isArray(body?.results) || body.count !== body.results.length) fail('URP_SEARCH_INCOMPLETE');
  const notices = body.results.filter(notice => title.test(notice?.title ?? ''));
  for (const { document_number: doc, publication_date: date, html_url: url } of notices) {
    if (!/^\d{4}-\d{4,6}$/.test(doc) || !calendarIsoDate(date) || !String(url).startsWith('https://www.federalregister.gov/documents/')) {
      fail('URP_SEARCH_INVALID', String(doc).slice(0, 40));
    }
  }
  if (!notices.length) fail('URP_SEARCH_EMPTY');
  return notices.sort((a, b) => b.publication_date.localeCompare(a.publication_date) || b.document_number.localeCompare(a.document_number));
}

// federalregister.gov answers automated readers of the notice text with a CAPTCHA
// page and HTTP 200, so the text is read from GovInfo.
const noticeHtml = (get, notice) => get(`${GOVINFO_URL}FR-${notice.publication_date}/html/${notice.document_number}.htm`);
const noticeOrigin = notice => ({ listedOn: notice.publication_date, notice: `FR Doc ${notice.document_number}`, url: notice.html_url });

// ---------------------------------------------------------------- lists

/** The newest full 1260H list, then every later notice applied in order. */
async function fetch1260h(get) {
  const notices = await searchNotices(get, '"Chinese military companies" 1260H', 'defense-department', /Chinese Military Compan/i);
  const base = notices.findIndex(({ title }) => /Notice of Availability of Designation/i.test(title));
  if (base < 0) fail('URP_SEARCH_EMPTY');
  const current = notices.slice(0, base + 1);
  const parsed = await Promise.all(current.map(async notice => {
    try {
      return { notice, ...parse1260hNotice(await noticeHtml(get, notice)) };
    } catch (error) {
      throw new UrpError(`${error.message} (FR Doc ${notice.document_number})`);
    }
  }));
  const list = new EntityList('US-1260H');
  const [full, ...later] = parsed.reverse();
  // The names this notice removes are already absent from the list it prints.
  for (const name of full.add) list.add(name, noticeOrigin(full.notice));
  // DoD has published a removal and a new designation of one company on the same
  // day, numbered in the wrong order. The removal applies first.
  for (const day of new Set(later.map(({ notice }) => notice.publication_date))) {
    const sameDay = later.filter(({ notice }) => notice.publication_date === day);
    for (const { remove } of sameDay) for (const name of remove) list.remove(name);
    for (const { notice, add } of sameDay) for (const name of add) list.add(name, noticeOrigin(notice));
  }
  return { records: list.records(), publishedOn: [current[0].publication_date] };
}

// FAR 52.204-25 implements the statute, which names these five companies.
const FAR_889_NAMES = ['Huawei Technologies Company', 'ZTE Corporation', 'Hytera Communications Corporation',
  'Hangzhou Hikvision Digital Technology Company', 'Dahua Technology Company'];

async function fetch889(get) {
  const title = JSON.parse(await get(`${ECFR_URL}titles.json`, 'application/json'))?.titles?.find(({ number }) => number === 48);
  const asOf = calendarIsoDate(title?.up_to_date_as_of);
  if (!asOf) fail('URP_LAYOUT_CHANGED', 'eCFR titles');
  const text = stripTags(await get(`${ECFR_URL}full/${asOf}/title-48.xml?part=52&section=52.204-25`, 'application/xml'));
  const named = [...text.matchAll(/equipment produced by ([^()]+) \(or any subsidiary or affiliate of such entities\)/g)]
    .flatMap(match => match[1].split(/,\s+(?:or\s+)?|\s+or\s+/));
  if (named.slice().sort().join('|') !== FAR_889_NAMES.slice().sort().join('|')) fail('URP_LAYOUT_CHANGED', 'FAR 52.204-25');
  const list = new EntityList('US-889');
  for (const name of FAR_889_NAMES) list.add(name, { listedOn: '2019-08-13', notice: `48 CFR 52.204-25 (eCFR as of ${asOf})`, url: FAR_889_URL });
  return { records: list.records(), publishedOn: [asOf] };
}

/** The two-column rows of a table: [first cell HTML, date cell text]. Header rows have no <td>. */
function tableRows(html) {
  const rows = (html.match(/<tr[\s\S]*?<\/tr>/g) ?? []).map(row => row.match(/<td[\s\S]*?<\/td>/g)).filter(Boolean);
  if (rows.some(cells => cells.length < 2)) fail('URP_LAYOUT_CHANGED', 'table row');
  return rows.map(cells => {
    const dates = usDates(stripTags(cells.at(-1)));
    if (!dates.length) fail('URP_LAYOUT_CHANGED', stripTags(cells[0]).slice(0, 80));
    return { text: stripTags(cells[0]), dates };
  });
}

const FCC_NAME = /(?:produced|provided|supplied)(?:,\s*directly or indirectly,)?\s+by\s+(.+?)(?:\s*,(?!\s*(?:Inc|Ltd|LLC|Corp)\b)|\s+subject to|\s+or any of its|\s+to the extent|\s+including|\s*\.?$)/;
// Rows that cover a type of equipment and name no company.
const FCC_CATEGORY = /^(?:Foreign-produced\b|Routers\b.*\bproduced in a foreign country\b|Uncrewed aircraft systems\b.*\bproduced in a foreign country\b)/;

async function fetchFcc(get) {
  const html = await get(FCC_COVERED_LIST_URL);
  // Later tables on the page are conditional approvals, not listings.
  const table = /<table[\s\S]*?<\/table>/.exec(html)?.[0];
  if (!table || !/Date of Inclusion on Covered List/.test(stripTags(table))) fail('URP_LAYOUT_CHANGED', 'FCC table');
  const list = new EntityList('US-FCC');
  const publishedOn = [];
  for (const { text, dates } of tableRows(table)) {
    publishedOn.push(...dates);
    if (FCC_CATEGORY.test(text)) continue;
    const name = FCC_NAME.exec(text)?.[1].trim().replace(/\.+$/, '').trim();
    if (!name) fail('URP_LAYOUT_CHANGED', text.slice(0, 80));
    for (const part of name.split(/\s+and its wholly-owned subsidiary\s+/)) list.add(part, { listedOn: dates[0], notice: text, url: FCC_COVERED_LIST_URL });
  }
  return { records: list.records(), publishedOn };
}

async function fetchUflpaPage(get) {
  const html = await get(DHS_UFLPA_URL);
  if (!html.trimEnd().endsWith('</html>')) fail('URP_LAYOUT_CHANGED', 'DHS page');
  const list = new EntityList('US-UFLPA');
  const publishedOn = [];
  for (const { text, dates } of tableRows(html)) {
    publishedOn.push(...dates);
    list.add(text, { listedOn: dates[0], notice: 'DHS UFLPA Entity List', url: DHS_UFLPA_URL });
  }
  return { records: list.records(), publishedOn };
}

/** The notice has no date per company: keep the dates already held, and leave the rest unset. */
async function fetchUflpaNotice(get, heldRecords) {
  const [notice] = await searchNotices(get, '"UFLPA Entity List"', 'homeland-security-department', /Uyghur Forced Labor Prevention Act Entity List/i);
  const list = new EntityList('US-UFLPA');
  for (const name of parseUflpaNotice(await noticeHtml(get, notice))) list.add(name, { ...noticeOrigin(notice), listedOn: '' });
  const held = new Map(heldRecords.map(({ id, effectiveAt }) => [id, effectiveAt]));
  return {
    records: list.records().map(record => ({ ...record, effectiveAt: held.get(record.id) ?? '0' })),
    publishedOn: [notice.publication_date],
  };
}

async function fetchUflpa(get, heldRecords) {
  try {
    return await fetchUflpaPage(get);
  } catch (error) {
    console.warn(`  US-UFLPA: DHS page failed (${errorText(error)}), reading the Federal Register notice`);
    return fetchUflpaNotice(get, heldRecords);
  }
}

const URP_FETCHERS = { 'US-1260H': fetch1260h, 'US-889': fetch889, 'US-FCC': fetchFcc, 'US-UFLPA': fetchUflpa };

// ---------------------------------------------------------------- requests

/** Milliseconds the downloads may take before `deadlineAt`, or 0 when too little is left. */
export function urpFetchBudget(deadlineAt, nowMs, timeoutMs = URP_TIMEOUT_MS) {
  const budget = Math.min(timeoutMs, deadlineAt - nowMs);
  return budget >= URP_MIN_BUDGET_MS ? budget : 0;
}

async function download(fetchFn, url, { accept, signal, maxBytes, observe }) {
  let target = new URL(url);
  for (let hop = 0; ; hop += 1) {
    if (target.protocol !== 'https:' || !URP_HOSTS.has(target.hostname)) fail('URP_UNEXPECTED_HOST');
    const response = await fetchFn(target.href, { headers: { Accept: accept, 'User-Agent': CHROME_UA }, redirect: 'manual', signal });
    observe(response);
    if (response.ok) return (await readResponseLimited(response, maxBytes)).text;
    await response.body?.cancel();
    if (!URP_REDIRECT_STATUSES.has(response.status)) fail(`HTTP ${response.status}`, target.hostname);
    const location = response.headers.get('Location');
    if (!location || hop === URP_MAX_REDIRECTS) fail('URP_INVALID_REDIRECT');
    target = new URL(location, target);
  }
}

function errorText(error) {
  const code = error?.cause?.code;
  const cause = typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? ` (cause: ${code})` : '';
  return String(error?.message || 'URP_FETCH_FAILED').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, 200) + cause;
}

/**
 * Fetch the four lists without throwing. Each list has its own `error`; the
 * top-level `error` is set only when there is no time to fetch any of them.
 * `heldUflpaRecords` are the last stored UFLPA rows, for their listing dates.
 */
export async function ingestUsRestrictedEntries({
  fetchFn = globalThis.fetch,
  now = Date.now(),
  maxBytes = URP_MAX_BYTES,
  timeoutMs = URP_TIMEOUT_MS,
  deadlineAt = Infinity,
  heldUflpaRecords = [],
} = {}) {
  const budget = urpFetchBudget(deadlineAt, Date.now(), timeoutMs);
  if (!budget) return { lists: {}, error: 'URP_FETCH_DEADLINE' };
  const signal = AbortSignal.timeout(budget);
  const lists = await Promise.all(URP_SOURCES.map(async source => {
    const get = (url, accept = 'text/html') => withSourceRequestDiagnostics({ source: 'us-restricted-parties', stage: source },
      observe => download(fetchFn, url, { accept, signal, maxBytes, observe }));
    try {
      const { records, publishedOn } = await URP_FETCHERS[source](get, heldUflpaRecords);
      const publishedAt = Math.max(0, ...publishedOn.map(dayMs).filter(ms => ms <= now));
      return [source, { records, publishedAt, error: null }];
    } catch (error) {
      return [source, { records: [], publishedAt: 0, error: signal.aborted ? 'URP_FETCH_DEADLINE' : errorText(error) }];
    }
  }));
  return { lists: Object.fromEntries(lists), error: null };
}
