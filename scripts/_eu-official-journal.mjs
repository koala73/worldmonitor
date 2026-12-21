// New EU asset-freeze listings, read from the laws that make them (#12666).
//
// The EU's consolidated sanctions file (FSF, see _eu-sanctions.mjs) has needed
// an authorised EU Login since 2026-12-17. The regulations that add names to it
// stay public: the Publications Office serves each one with no login. This
// module reads the "added" tables of those regulations and returns the names the
// file lacks. It is needed while the file downloads too: on 2026-12-21 the file
// came back as its 2026-12-16 edition, without 402 names the laws list.
//
// It only adds names. Entries of the file that a law replaces or deletes stay as
// the file has them; a deletion applies only to names this module added itself.
// A law whose annex it cannot fully read contributes nothing.

import sax from 'sax';
import { CHROME_UA } from './_seed-utils.mjs';
import { normalizeName, readResponseLimited } from './_sema-sanctions.mjs';
import { EU_SOURCE } from './_eu-sanctions.mjs';
import { resolveCountry } from './_uk-sanctions.mjs';

const EU_OJ_HOST = 'publications.europa.eu';
const SPARQL_URL = 'https://publications.europa.eu/webapi/rdf/sparql';
const ACT_URL = 'https://publications.europa.eu/resource/celex/';
export const EU_OJ_TIMEOUT_MS = 60_000;
// Raise when the parser changes, so laws read by the old one are read again.
export const EU_OJ_VERSION = 1;
export const EU_OJ_ROW_ID = /^oj-3\d{4}R\d{4}-\d{1,2}-\d{1,5}[a-z]?$/;
const CELEX_RE = /^3\d{4}R\d{4}$/;
const MAX_ACT_BYTES = 16 * 1024 * 1024;
const MAX_INDEX_BYTES = 2 * 1024 * 1024;
const MAX_ACTS = 200;
const FETCH_CONCURRENCY = 4;
const REQUEST_TIMEOUT_MS = 30_000;
// The consolidated file can miss listings for months: its 2026-12-16 edition
// lacked names listed on 2026-07-13 that were still in force.
const LOOKBACK_MS = 180 * 86400000;

// Base regulation → the programme code the consolidated file uses for it.
const PROGRAMS = {
  '269/2014': 'UKR', '2024/2642': 'RUSDA', '2024/1485': 'RUS', '765/2006': 'BLR',
  '267/2012': 'IRN', '359/2011': 'IRN', '36/2012': 'SYR', '881/2002': 'TAQA', '2016/1686': 'EUAQ',
  '2017/1509': 'PRK', '2020/1998': 'HR', '753/2011': 'AFG', '401/2013': 'MMR',
  '1183/2005': 'COD', '1210/2003': 'IRQ', '2017/2063': 'VEN', '2016/44': 'LBY',
  '2580/2001': 'TERR', '2018/1542': 'CHEM', '2023/888': 'MDA', '101/2011': 'TUN',
  '2019/796': 'CYB', '2023/2147': 'SDNZ', '2019/1716': 'NIC', '356/2010': 'SOM',
  '2024/386': 'HAM', '224/2014': 'CAF', '2015/735': 'SSD', '2024/287': 'GTM',
  '747/2014': 'SDN', '2022/2309': 'HTI', '1284/2009': 'GIN', '1352/2014': 'YEM',
  '2017/1770': 'MLI',
};
// Trade restrictions: these name companies but freeze no assets.
const TRADE_ONLY_BASES = new Set(['833/2014']);

const clean = value => String(value || '').replace(/[\s\u00a0]+/g, ' ').trim();
// The annex text is itself quoted: a first cell can open with ‘ and a last one end with ’; or ’.
const unquote = value => clean(value).replace(/^[‘'“"]+|[’'”"]+[;.,]*$/g, '').trim();

function parseDayMs(raw) {
  const match = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(raw);
  if (!match) return 0;
  const [day, month, year] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return year >= 1850 && date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? date.getTime() : 0;
}

/**
 * The regulation a sanctions act changes, e.g. "269/2014", from its title. The act's
 * own "Implementing Regulation" is capitalised, so this is case-sensitive.
 */
export function euBaseRegulation(title) {
  const match = /\b(?:implementing|amending|correcting)\b.*?\bRegulation\s+\((?:EU|EC|EU, Euratom)\)\s+(?:No\s+)?(\d{1,4}\/\d{1,4})\b/
    .exec(clean(title));
  return match ? match[1] : '';
}

function parseTree(xhtml) {
  const root = { tag: '', children: [] };
  const stack = [root];
  const parser = sax.parser(true);
  parser.onopentag = ({ name }) => {
    const node = { tag: name.toLowerCase(), children: [] };
    stack.at(-1).children.push(node);
    stack.push(node);
  };
  parser.onclosetag = () => { stack.pop(); };
  parser.ontext = parser.oncdata = text => { stack.at(-1).children.push(text); };
  parser.onerror = err => { throw err; };
  parser.write(xhtml).close();
  return root;
}

function textOf(node) {
  if (typeof node === 'string') return node;
  return node.tag === 'br' ? ' ' : node.children.map(textOf).join('');
}

function paragraphsOf(cell) {
  const found = [];
  const walk = node => {
    if (typeof node === 'string') return;
    if (node.tag === 'p') found.push(clean(textOf(node)));
    else node.children.forEach(walk);
  };
  walk(cell);
  const filled = found.filter(Boolean);
  return filled.length ? filled : [clean(textOf(cell))].filter(Boolean);
}

function rowsOf(table) {
  const rows = [];
  const walk = node => {
    for (const child of node.children) {
      if (typeof child === 'string' || child.tag === 'table') continue;
      if (child.tag === 'tr') rows.push(child.children.filter(cell => cell.tag === 'td' || cell.tag === 'th'));
      else walk(child);
    }
  };
  walk(table);
  return rows;
}

/** Column positions of an asset-freeze listing table, or null for any other table. */
function listingColumns(headerCells) {
  const columns = { names: [], identity: -1, reasons: -1, date: -1 };
  headerCells.map(cell => clean(textOf(cell))).forEach((header, index) => {
    if (/^(?:names?\b|alias)/i.test(header)) columns.names.push(index);
    else if (/^identifying information/i.test(header)) columns.identity = index;
    else if (/\b(?:reasons|grounds)\b/i.test(header)) columns.reasons = index;
    else if (/^date of (?:listing|designation)/i.test(header)) columns.date = index;
  });
  return columns.names.length && columns.reasons >= 0 && columns.date >= 0 ? columns : null;
}

/**
 * Whether a table without the usual headings still looks like a listing: two of
 * its four headings, or a numbered row with a date. A trade table gives names and
 * dates under known headings, with no reasons.
 */
function looksLikeListing(rows) {
  const headers = rows[0].map(cell => clean(textOf(cell)));
  const has = pattern => headers.some(header => pattern.test(header));
  const known = [/^(?:names?|alias(?:es)?)$/i, /^identifying information$/i, /\b(?:reasons|grounds)\b/i, /^date of (?:listing|designation)$/i];
  const trade = has(known[0]) && has(known[3]) && !has(known[2])
    && headers.every(header => /^(?:|no\.?|number)$/i.test(header) || known.some(pattern => pattern.test(header)));
  if (trade) return false;
  return known.filter(has).length >= 2 || rows.some(cells => {
    const texts = cells.map(cell => unquote(textOf(cell)));
    return /^\d{1,5}[a-z]?\.?$/i.test(texts[0] ?? '') && texts.slice(1).some(parseDayMs);
  });
}

// What the text before a table says to do with its rows. Any other sentence that
// introduces something ends the previous instruction, so a table under wording
// this does not know is never read as additions.
function instructionOf(text) {
  const verb = [...text.matchAll(/\b(?:is|are)\s+(?:hereby\s+)?(added|inserted|replaced|deleted|removed)\b/gi)].at(-1)?.[1].toLowerCase();
  if (/^(?:Article \d+|This Regulation shall\b.*|ELI:.*)$/.test(text)) return 'unknown';
  if (verb) return { inserted: 'added', removed: 'deleted' }[verb] ?? verb;
  return /(?:amended as follows|read as follows|as follows|the following)\s*:$/i.test(text) ? 'unknown' : null;
}

/** Entry numbers a sentence deletes, as in "entries 1, 3 and 43 are deleted". */
function deletedNumbers(text) {
  return [...text.matchAll(/\bentr(?:y|ies)\b([^;:]*?)\b(?:is|are)\s+(?:hereby\s+)?(?:deleted|removed)\b/gi)]
    .flatMap(match => {
      // Reading only the ends of "entries 1 to 3" would leave entry 2 listed for good.
      if (/\d[a-z]?\s*(?:to|through|[-–—])\s*\d/i.test(match[1])) throw new Error('EU_OJ_ENTRY_RANGE');
      return match[1].match(/(?<![\d/.])\d{1,5}[a-z]?(?![\d/.])/gi) ?? [];
    }).map(number => number.toLowerCase());
}

function sectionTypeOf(text) {
  const person = /\bpersons?\b/i.test(text.replace(/\blegal persons?\b/gi, ''));
  const entity = /\b(?:legal persons?|entit(?:y|ies)|bodies)\b/i.test(text);
  return person === entity ? null : person ? 'person' : 'entity';
}

const ALIAS_LABEL = String.raw`a\.?\s?k\.?\s?a\.?|f\.?\s?k\.?\s?a\.?|also known as|formerly(?: known as)?|alias(?:es|\(es\))?|local name|transliteration`;
const LANGUAGE = 'Russian|Ukrainian|Belarusian|Arabic|Persian|Farsi|Chinese|Turkish|Japanese|Korean|Khmer|Burmese(?:/Myanmar)?';
const LANGUAGE_SUFFIX_RE = new RegExp(String.raw`\s*\((?:${LANGUAGE})\)\s*$`, 'i');
const NAME_LABEL_RE = new RegExp(String.raw`^\(?\s*(?:(?:${ALIAS_LABEL})(?=[\s:]|$)\s*:?|(?:in\s+)?[A-Z][a-z]+(?:\s+spelling)?\s*:)\s*`, 'i');
const INLINE_ALIAS_RE = new RegExp(String.raw`\s*[(,;]?\s*(?:\b(?:${ALIAS_LABEL})(?:\s*:|\s)|\b(?:${LANGUAGE})\s*:)`, 'i');

function trimName(value) {
  let name = clean(value).replace(LANGUAGE_SUFFIX_RE, '').replace(/^[;,\s]+|[;,\s]+$/g, '');
  // "(Russian: Иван)" arrives as "Иван)": drop a bracket whose partner was the label's.
  if (name.endsWith(')') && !name.includes('(')) name = name.slice(0, -1).trim();
  if (name.startsWith('(') && !name.includes(')')) name = name.slice(1).trim();
  if (/^\([^()]*\)$/.test(name)) name = name.slice(1, -1).trim();
  return name;
}

function splitNames(paragraph) {
  const inline = INLINE_ALIAS_RE.exec(paragraph);
  const parts = inline && inline.index > 0
    ? [paragraph.slice(0, inline.index), paragraph.slice(inline.index).replace(/^[\s(,;]+/, '')] : [paragraph];
  return parts.flatMap(part => part.replace(/\s+Address:.*$/, '').replace(NAME_LABEL_RE, '').split(/\s*;\s*/)).map(trimName).filter(name => name.length > 1);
}

/** "Label: value" lines, with "D.O.B" read as "dob"; a line with no label continues the one above it. */
function labelledLines(paragraphs) {
  const lines = [];
  for (const paragraph of paragraphs) {
    const match = /^([A-Za-z][A-Za-z .,()/&-]{1,60}?)\s*:\s*(.*)$/.exec(paragraph);
    if (match && !/^https?$/i.test(match[1])) lines.push({ label: match[1].toLowerCase().replaceAll('.', '').trim(), values: [match[2]] });
    else if (lines.length) lines.at(-1).values.push(paragraph);
  }
  return lines;
}

function identityFields(paragraphs) {
  const fields = { aliases: [], countries: [], dobs: [], identifiers: [], person: false, entity: false };
  let russian = false;
  const numbers = [];
  for (const { label, values } of labelledLines(paragraphs)) {
    const value = clean(values.join(' '));
    // Everything after an "Associated ..." label can describe someone else.
    if (/^associated\b/.test(label)) break;
    if (/^(?:gender|dob|date of birth|nationality|nationalities)$/.test(label)) fields.person = true;
    if (/^(?:type of entity|(?:date|place|country) of registration|princip(?:al|le) place of business)$/.test(label)) fields.entity = true;
    if (/^(?:aka|alias(?:es|\(es\))?|local name)$/.test(label)) {
      fields.aliases.push(...values.flatMap(splitNames));
    } else if (/^(?:dob|date of birth)$/.test(label)) {
      const ms = parseDayMs(value);
      if (ms) fields.dobs.push(new Date(ms).toISOString().slice(0, 10));
    } else if (/^(?:nationality|nationalities)$/.test(label)) {
      fields.countries.push(...value.split(/\s*(?:[/;,]|\band\b)\s*/).map(resolveCountry).filter(Boolean));
    } else if (/^(?:country|place) of registration$/.test(label) || /^princip(?:al|le) place of business$/.test(label)) {
      const country = resolveCountry(value) || resolveCountry(value.split(',').at(-1));
      if (country) fields.countries.push(country);
    } else if (/\b(?:inn|tin)\b|^(?:individual |national )?tax(?:payer)?\b.*\b(?:number|id)\b/.test(label)) {
      numbers.push(...(value.match(/(?<![\d-])(?:\d{12}|\d{10})(?![\d-])/g) ?? []).map(digits => `taxid:RU:${digits}`));
      if (/\binn\b/.test(label)) russian = true;
    } else if (/\bogrn(?:ip)?\b|^(?:main state )?registration numbers?$/.test(label)) {
      numbers.push(...(value.match(/(?<![\d-])(?:\d{15}|\d{13})(?![\d-])/g) ?? []).map(digits => `regnum:RU:${digits}`));
      if (/\bogrn/.test(label)) russian = true;
    } else if (/^imo(?:[ -](?:registration )?number)?$/.test(label) && /^\d{7}$/.test(value)) {
      fields.identifiers.push(`imo:${value}`);
    }
  }
  // These number formats are Russian; another country's number of the same length is not.
  if (russian || fields.countries.some(country => country.code === 'RU')) fields.identifiers.push(...numbers);
  return fields;
}

function parseRow({ cells, columns, celex, tableNumber, program, sectionType }) {
  const texts = cells.map(paragraphsOf);
  const number = /^(\d{1,5}[a-z]?)\.?$/i.exec(unquote((texts[0] ?? []).join(' ')))?.[1];
  const listedMs = parseDayMs(unquote((texts[columns.date] ?? []).join(' ')));
  const names = columns.names.flatMap(index => texts[index].flatMap(splitNames));
  if (!number || !listedMs || !names.length) throw new Error(`EU_OJ_ROW_UNREADABLE ${number || '?'}`);
  const fields = identityFields(columns.identity >= 0 ? texts[columns.identity] : []);
  const type = fields.person !== fields.entity ? (fields.person ? 'person' : 'entity') : sectionType;
  const legalName = normalizeName(names[0]);
  const countries = [...new Map(fields.countries.map(country => [country.code, country.name])).entries()]
    .sort(([a], [b]) => a.localeCompare(b));
  const reasons = clean(texts[columns.reasons].join(' '));
  return {
    id: `${EU_SOURCE}:oj-${celex}-${tableNumber}-${number.toLowerCase()}`,
    name: names[0],
    entityType: type === 'person' ? 'SANCTIONS_ENTITY_TYPE_INDIVIDUAL'
      : type === 'entity' ? 'SANCTIONS_ENTITY_TYPE_ENTITY' : 'SANCTIONS_ENTITY_TYPE_UNSPECIFIED',
    countryCodes: countries.map(([code]) => code),
    countryNames: countries.map(([, name]) => name),
    programs: [program],
    sourceLists: [EU_SOURCE],
    effectiveAt: String(listedMs),
    isNew: false,
    note: reasons.length > 240 ? `${reasons.slice(0, 237)}...` : reasons,
    _aliases: [...new Set([...names.slice(1), ...fields.aliases])].filter(alias => normalizeName(alias) !== legalName),
    _identifiers: [...new Set(fields.identifiers)],
    ...(fields.dobs.length ? { _dobs: [...new Set(fields.dobs)] } : {}),
  };
}

/**
 * The list a paragraph points at, as "annex|heading". Entry numbers start again
 * in each annex, and under each numbered or lettered heading of an annex.
 */
function listOf(text, current) {
  const annex = /\bAnnex(?:\s+([IVXL]+[a-z]?))?\s+to\b/.exec(text);
  const heading = /\bheading\s+[‘'“"]\s*\(?([IVX]+|[A-Z])[.)]\s/i.exec(text)?.[1];
  if (!annex && !heading) return current;
  return `${annex ? annex[1] ?? 'only' : current.split('|')[0]}|${heading ?? ''}`;
}

/**
 * Names one regulation adds to an asset-freeze list, and the entries it
 * deletes. `tables` counts the listing tables found. Throws when an "added"
 * table cannot be read in full: part of a list would look like all of it.
 * `lists` gives the list each record was added to, by record ID.
 */
export function parseEuOfficialJournalAct(xhtml, { celex, title }) {
  if (!CELEX_RE.test(celex)) throw new Error('EU_OJ_INVALID_CELEX');
  const base = euBaseRegulation(title);
  const program = Object.hasOwn(PROGRAMS, base) ? `EU-${PROGRAMS[base]}` : 'EU-FSF';
  const records = [];
  const deletions = [];
  let tables = 0;
  let instruction = 'unknown';
  let sectionType = null;
  let list = '|';
  const lists = {};
  const walk = node => {
    if (typeof node === 'string') return;
    if (node.tag === 'table') {
      const allRows = rowsOf(node);
      const [header = [], ...rows] = allRows;
      const columns = listingColumns(header);
      if (columns) {
        tables += 1;
        if (instruction === 'unknown') throw new Error('EU_OJ_INSTRUCTION_UNKNOWN');
        if (instruction === 'added') {
          for (const cells of rows) {
            if (cells.length !== header.length) throw new Error('EU_OJ_TABLE_SHAPE');
            const record = parseRow({ cells, columns, celex, tableNumber: tables, program, sectionType });
            records.push(record);
            lists[record.id] = `${base}|${list}`;
          }
        }
        if (instruction !== 'deleted') return;
      } else if (instruction === 'added' && allRows.length && looksLikeListing(allRows)) {
        throw new Error('EU_OJ_TABLE_UNCLEAR');
      }
    }
    if (node.tag === 'p') {
      const text = clean(textOf(node));
      const next = instructionOf(text);
      if (instruction !== 'deleted' || next) list = listOf(text, list);
      if (next) { instruction = next; sectionType = null; }
      // Headings are short; a recital that mentions persons is not one.
      if (next || text.length <= 120) sectionType = sectionTypeOf(text) ?? sectionType;
      if (next === 'deleted') deletions.push({ list: `${base}|${list}`, type: sectionType, numbers: deletedNumbers(text), names: [] });
      // Deleted entries are often listed below the instruction, as "‘336." and a name.
      else if (instruction === 'deleted') {
        const number = /^[‘'“"]?(\d{1,5}[a-z]?)\.$/i.exec(text)?.[1];
        // "Test Bank (TB)" and "Test Bank a.k.a. TB" both name Test Bank.
        const names = splitNames(unquote(text.slice(0, 200))).flatMap(name => [name, name.replace(/\s*\([^()]*\)$/, '')])
          .map(normalizeName).filter(name => /[a-z]{3}/.test(name));
        if (number) deletions.at(-1).numbers.push(number.toLowerCase());
        else deletions.at(-1).names.push(...new Set(names));
      }
      return;
    }
    node.children.forEach(walk);
  };
  walk(parseTree(xhtml));
  if (new Set(records.map(record => record.id)).size !== records.length) throw new Error('EU_OJ_DUPLICATE_ENTRY');
  return { records, deletions, tables, program, lists };
}

function euRequestUrl(url) {
  const parsed = new URL(url);
  // The resolver redirects https requests to its own http address.
  if (parsed.protocol === 'http:') parsed.protocol = 'https:';
  if (parsed.protocol !== 'https:' || parsed.hostname !== EU_OJ_HOST || parsed.port) throw new Error('UNTRUSTED_SOURCE_HOST');
  return parsed.toString();
}

async function fetchText(url, { fetchFn, headers, maxBytes, deadlineAt }) {
  let target = euRequestUrl(url);
  for (let hop = 0; hop < 4; hop += 1) {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) throw new Error('EU_OJ_BUDGET_EXHAUSTED');
    const response = await fetchFn(target, {
      headers: { 'User-Agent': CHROME_UA, ...headers },
      redirect: 'manual',
      signal: AbortSignal.timeout(Math.min(REQUEST_TIMEOUT_MS, remaining)),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel?.();
      if (!location) throw new Error(`HTTP ${response.status}`);
      target = euRequestUrl(new URL(location, target));
      continue;
    }
    if (response.status !== 200) {
      await response.body?.cancel?.();
      throw new Error(`HTTP ${response.status}`);
    }
    return (await readResponseLimited(response, maxBytes)).text;
  }
  throw new Error('EU_OJ_TOO_MANY_REDIRECTS');
}

function actsQuery(sinceMs) {
  const since = new Date(sinceMs).toISOString().slice(0, 10);
  return `PREFIX cdm: <http://publications.europa.eu/ontology/cdm#>
PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>
SELECT DISTINCT ?celex ?date ?title WHERE {
  ?work cdm:resource_legal_id_celex ?celex ; cdm:work_date_document ?date .
  ?expression cdm:expression_belongs_to_work ?work ;
    cdm:expression_uses_language <http://publications.europa.eu/resource/authority/language/ENG> ;
    cdm:expression_title ?title .
  FILTER(?date >= "${since}"^^xsd:date)
  FILTER(STRSTARTS(STR(?celex), "3"))
  FILTER(CONTAINS(STR(?celex), "R"))
  FILTER(CONTAINS(LCASE(STR(?title)), "restrictive measures") || CONTAINS(LCASE(STR(?title)), "terroris"))
} ORDER BY ?date ?celex LIMIT ${MAX_ACTS + 1}`;
}

/** Sanctions regulations dated on or after `sinceMs`, oldest first. */
async function listEuSanctionsActs({ sinceMs, fetchFn, deadlineAt }) {
  const url = `${SPARQL_URL}?query=${encodeURIComponent(actsQuery(sinceMs))}`;
  const body = JSON.parse(await fetchText(url, {
    fetchFn, deadlineAt, maxBytes: MAX_INDEX_BYTES, headers: { Accept: 'application/sparql-results+json' },
  }));
  const bindings = body?.results?.bindings;
  if (!Array.isArray(bindings)) throw new Error('EU_OJ_INDEX_INVALID');
  if (bindings.length > MAX_ACTS) throw new Error('EU_OJ_INDEX_TOO_LARGE');
  const acts = new Map();
  for (const { celex, title } of bindings) {
    if (!CELEX_RE.test(celex?.value ?? '') || !title?.value || acts.has(celex.value)) continue;
    if (!TRADE_ONLY_BASES.has(euBaseRegulation(title.value))) acts.set(celex.value, { celex: celex.value, title: clean(title.value) });
  }
  return [...acts.values()];
}

const sharesValue = (a = [], b = []) => a.some(value => b.includes(value));
// Numbers of one kind, such as two tax IDs, that differ name two different parties.
const sameKind = (a, b) => a.slice(0, a.lastIndexOf(':')) === b.slice(0, b.lastIndexOf(':'));

// The consolidated file sometimes keeps a registration number as a tax number.
const numberKey = id => id.replace(/^(?:taxid|regnum):/, '');

/** Full names in comparable form. Other scripts keep their own letters. */
function nameKeys(entry) {
  return new Set([entry.name, ...(entry._aliases ?? [])].map(name => {
    const other = /[^\p{Script=Latin}\P{L}]/u.test(name);
    return other ? clean(name).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim() : normalizeName(name);
  }).filter(key => key.length > 2));
}

function indexListings(entries) {
  const byProgram = new Map();
  for (const entry of entries) {
    const listing = { entry, names: nameKeys(entry) };
    for (const program of entry.programs) {
      if (!byProgram.has(program)) byProgram.set(program, { names: new Map(), identifiers: new Map() });
      const index = byProgram.get(program);
      for (const name of listing.names) index.names.set(name, [...(index.names.get(name) ?? []), entry]);
      for (const id of entry._identifiers ?? []) index.identifiers.set(numberKey(id), entry);
    }
  }
  return byProgram;
}

/** The entry of `index` that is this listing, under the same programme. */
function findListing(index, record) {
  const differs = (a = [], b = []) => a.length && b.length && !sharesValue(a, b);
  for (const program of record.programs) {
    const known = index.get(program);
    const numbered = known && record._identifiers?.map(numberKey).find(key => known.identifiers.has(key));
    if (numbered) return known.identifiers.get(numbered);
    for (const name of known ? nameKeys(record) : []) {
      const found = (known.names.get(name) ?? []).find(entry => {
        if ((record._identifiers ?? []).some(id => (entry._identifiers ?? []).some(other => sameKind(id, other)))) return false;
        if (typeOf(record) && typeOf(entry) && typeOf(record) !== typeOf(entry)) return false;
        // One name listed twice on one day is one listing, even where a birth date was mistyped.
        if (entry.effectiveAt === record.effectiveAt) return true;
        // An older namesake is someone else until an identifier says otherwise.
        return Number(entry.effectiveAt) > Number(record.effectiveAt) && !differs(record._dobs, entry._dobs);
      });
      if (found) return found;
    }
  }
  return null;
}

/** For each of `records` that `known` already carries: its ID, and the ID it has there. */
export function listingsAlreadyIn(records, known) {
  const index = indexListings(known);
  return new Map(records.map(record => [record.id, findListing(index, record)?.id]).filter(([, id]) => id));
}

const numberOf = record => record.id.slice(record.id.lastIndexOf('-') + 1);
const celexOf = record => record.id.split('-')[2];

const typeOf = record => ({ SANCTIONS_ENTITY_TYPE_INDIVIDUAL: 'person', SANCTIONS_ENTITY_TYPE_ENTITY: 'entity' })[record.entityType];

const headingOf = list => (list ?? '').split('|')[2] ?? '';

/** Whether a deletion is from a later law and the same regulation and annex. */
function reaches(deletion, record, list) {
  const [base, annex] = (list ?? '').split('|');
  const [deletedBase, deletedAnnex] = deletion.list.split('|');
  return Boolean(base && annex) && deletion.celex > celexOf(record) && deletedBase === base && deletedAnnex === annex;
}

/**
 * Whether a later law took this name off the list it was added to. A number is
 * trusted only with the same regulation, annex, heading and section. A name needs
 * the same regulation and annex, and the heading, section and number too when the
 * law gives them. A doubtful deletion leaves the name listed.
 */
function isDeleted(record, deletion, list) {
  const name = normalizeName(record.name);
  const type = typeOf(record);
  const heading = headingOf(deletion.list);
  if (!reaches(deletion, record, list) || (heading && heading !== headingOf(list)) || (deletion.type && deletion.type !== type)) return false;
  const numbered = deletion.numbers.includes(numberOf(record));
  return (name && deletion.names.includes(name) && (numbered || !deletion.numbers.length))
    || (numbered && deletion.list === list && type && deletion.type === type);
}

/** The deletion without the names it leaves unclear: more than one listing has that name, and the number if one is given. */
function withoutUnclearNames(deletion, records, lists, heldRecords) {
  const fits = (given, own) => !given || !own || given === own;
  const possible = record => fits(deletion.type, typeOf(record)) && fits(headingOf(deletion.list), headingOf(lists[record.id]));
  const names = deletion.names.filter(name => {
    const added = records.filter(record => normalizeName(record.name) === name && reaches(deletion, record, lists[record.id]) && possible(record)
      && (!deletion.numbers.length || deletion.numbers.includes(numberOf(record))));
    if (added.length !== 1) return !added.length;
    if (deletion.numbers.length) return true;
    return !heldRecords.some(record => normalizeName(record.name) === name && possible(record)
      && record.programs.some(program => added[0].programs.includes(program)));
  });
  return names.length === deletion.names.length ? deletion : { ...deletion, names };
}

/**
 * Applies deletions in the order of their laws, so the result does not depend on
 * which run read which law. One that follows an unread law of its regulation
 * waits, because that law may list a namesake. Unclear names are left out of the stored deletions:
 * they stay unclear after a later law removes one of the listings.
 */
function applyDeletions(records, deletions, lists, heldRecords, unread) {
  const waits = ({ celex, list }) => unread.some(act => act.celex < celex && euBaseRegulation(act.title) === list.split('|')[0]);
  let current = records;
  const settled = [...deletions].sort((a, b) => a.celex.localeCompare(b.celex)).map(stored => {
    if (waits(stored)) return stored;
    const deletion = withoutUnclearNames(stored, current, lists, heldRecords);
    current = current.filter(record => !isDeleted(record, deletion, lists[record.id]));
    return deletion;
  });
  return { current: current.sort((a, b) => a.id.localeCompare(b.id)), deletions: settled };
}

function usableSupplement(value) {
  return value?.version === EU_OJ_VERSION && ['acts', 'records', 'deletions'].every(field => Array.isArray(value[field])) && value.lists
    ? value : { version: EU_OJ_VERSION, acts: [], records: [], deletions: [], lists: {} };
}

/**
 * Listings that recent laws make and the consolidated file in use does not carry.
 * A name it added earlier is dropped once that file carries it. `previous` is the
 * last run's result: laws are never edited once published, so each is read once,
 * and again only if the file goes back to an older edition, which can lack names
 * that were dropped because the newer one had them.
 * Never throws; on failure the rest of the previous result stands.
 */
export async function ingestEuOfficialJournal({
  heldRecords, publishedAt, previous = null,
  timeoutMs = EU_OJ_TIMEOUT_MS, fetchFn = (...args) => globalThis.fetch(...args),
}) {
  const stored = usableSupplement(previous);
  const nowHeld = listingsAlreadyIn(stored.records, heldRecords);
  const lacking = stored.records.filter(({ id }) => !nowHeld.has(id));
  const known = { ...stored, records: lacking, lists: Object.fromEntries(lacking.map(({ id }) => [id, stored.lists[id]])) };
  const acts = new Set(known.acts);
  const olderFile = publishedAt < known.fileDate;
  let records = [...known.records];
  let deletions = [...known.deletions];
  const lists = { ...known.lists };
  const unread = [];
  const deadlineAt = Date.now() + timeoutMs;

  const readAct = async act => {
    const xhtml = await fetchText(`${ACT_URL}${act.celex}`, {
      fetchFn, deadlineAt, maxBytes: MAX_ACT_BYTES,
      headers: { Accept: 'application/xhtml+xml', 'Accept-Language': 'eng' },
    });
    const parsed = parseEuOfficialJournalAct(xhtml, act);
    const held = listingsAlreadyIn(parsed.records, heldRecords);
    const missing = parsed.records.filter(record => !held.has(record.id));
    records = records.filter(record => celexOf(record) !== act.celex).concat(missing);
    for (const { id } of missing) lists[id] = parsed.lists[id];
    deletions = deletions.filter(({ celex }) => celex !== act.celex)
      .concat(parsed.deletions.filter(({ numbers, names }) => numbers.length || names.length)
        .map(deletion => ({ celex: act.celex, ...deletion })));
    acts.add(act.celex);
    if (parsed.records.length) {
      console.log(`  EU Official Journal ${act.celex} (${parsed.program}): ${parsed.records.length} listed, ${missing.length} not in the official file`);
    }
  };

  try {
    // Newest first: if time runs out, the next run picks up the older laws.
    const queue = (await listEuSanctionsActs({ sinceMs: publishedAt - LOOKBACK_MS, fetchFn, deadlineAt }))
      .filter(act => olderFile || !acts.has(act.celex)).reverse();
    await Promise.all(Array.from({ length: FETCH_CONCURRENCY }, async () => {
      for (let act = queue.shift(); act; act = queue.shift()) {
        try {
          await readAct(act);
        } catch (err) {
          // Not marked as read, so the next run tries it again.
          acts.delete(act.celex);
          unread.push({ ...act, reason: err?.message || err });
        }
      }
    }));
  } catch (err) {
    // Without the index, which laws are unread is unknown: the previous result stands.
    // The newest edition compared stays on record, so the next run still sees an older one.
    const fileDate = Math.max(publishedAt, known.fileDate ?? publishedAt);
    return { supplement: { ...known, fileDate }, error: String(err?.message || err || 'EU_OJ_FAILED') };
  }
  if (unread.length) {
    console.warn(`  EU Official Journal laws not read: ${unread.map(({ celex, reason }) => `${celex} ${reason}`).sort().join('; ')}`);
  }
  const { current, deletions: settled } = applyDeletions(records, deletions, lists, heldRecords, unread);
  const currentLists = Object.fromEntries(current.map(({ id }) => [id, lists[id]]));
  return { supplement: { version: EU_OJ_VERSION, fileDate: publishedAt, acts: [...acts].sort(), records: current, deletions: settled, lists: currentLists }, error: unread.length ? 'EU_OJ_ACTS_UNREAD' : null };
}
