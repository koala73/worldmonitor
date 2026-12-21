// UK Sanctions List (FCDO): streaming SAX parse, identity, fetch.
// Streams the ~22 MB XML chunk-by-chunk so peak memory stays proportional to parsed entries.

import { createRequire } from 'node:module';
import sax from 'sax';
import { CHROME_UA } from './_seed-utils.mjs';
import { normalizeIdentifier, normalizeName } from './_sema-sanctions.mjs';

const require = createRequire(import.meta.url);
const { countryNameToIso2 } = require('./shared/country-name-to-iso2.cjs');

export const UK_SOURCE = 'uk-fcdo';
export const UK_HOST = 'sanctionslist.fcdo.gov.uk';
export const UK_XML_URL = 'https://sanctionslist.fcdo.gov.uk/docs/UK-Sanctions-List.xml';
export const UK_MAX_BYTES = 80 * 1024 * 1024;
export const UK_TIMEOUT_MS = 90_000;
export const UK_EMPTY_ERROR = 'UK_EMPTY';
export const UK_INGEST_ERROR_CODE = 'UK_INGEST_FAILED';

const REGION_NAMES = new Intl.DisplayNames(['en'], { type: 'region' });
const UK_ID_RE = /^[A-Za-z0-9._-]+$/;
const UK_DEMONYM_TO_ISO2 = {
  afghan: 'AF', american: 'US', armenian: 'AM', azerbaijani: 'AZ',
  belarusian: 'BY', belarussian: 'BY', bosnian: 'BA', british: 'GB',
  burmese: 'MM', myanmar: 'MM', cambodian: 'KH', canadian: 'CA',
  'central african': 'CF', chinese: 'CN', congolese: 'CD', cuban: 'CU',
  cypriot: 'CY', egyptian: 'EG', emirati: 'AE', eritrean: 'ER',
  ethiopian: 'ET', french: 'FR', georgian: 'GE', german: 'DE',
  guinean: 'GN', haitian: 'HT', indian: 'IN', iranian: 'IR',
  iraqi: 'IQ', israeli: 'IL', italian: 'IT', kazakh: 'KZ',
  kazakhstani: 'KZ', kenyan: 'KE', kyrgyz: 'KG', lebanese: 'LB',
  libyan: 'LY', malian: 'ML', moldovan: 'MD', montenegrin: 'ME',
  nicaraguan: 'NI', nigerian: 'NG', 'north korean': 'KP', pakistani: 'PK',
  palestinian: 'PS', qatari: 'QA', russian: 'RU', rwandan: 'RW',
  saudi: 'SA', 'saudi arabian': 'SA', serbian: 'RS', somali: 'SO',
  'south sudanese': 'SS', sudanese: 'SD', swiss: 'CH', syrian: 'SY',
  tajik: 'TJ', turkish: 'TR', turkmen: 'TM', ugandan: 'UG',
  ukrainian: 'UA', uzbek: 'UZ', venezuelan: 'VE', yemeni: 'YE',
  zimbabwean: 'ZW',
};

function local(name) {
  const colon = name.indexOf(':');
  return colon === -1 ? name : name.slice(colon + 1);
}

function uniqueOrdered(values) {
  return [...new Set(values.filter(Boolean).map((v) => String(v).trim()).filter(Boolean))];
}

function uniqueSorted(values) {
  return uniqueOrdered(values).sort((a, b) => a.localeCompare(b));
}

function compactNote(value) {
  const note = String(value || '').replace(/\s+/g, ' ').trim();
  if (!note) return '';
  return note.length > 240 ? `${note.slice(0, 237)}...` : note;
}

/** Parse UK DD/MM/YYYY (or ISO YYYY-MM-DD) dates strictly without month rollover. */
export function parseUkDateMs(raw) {
  const value = String(raw || '').trim();
  if (!value) return 0;
  let y, m, d;
  const dmy = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value);
  if (dmy) {
    d = Number(dmy[1]);
    m = Number(dmy[2]);
    y = Number(dmy[3]);
  } else {
    const ymd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (!ymd) return 0;
    y = Number(ymd[1]);
    m = Number(ymd[2]);
    d = Number(ymd[3]);
  }
  const ms = Date.UTC(y, m - 1, d);
  const date = new Date(ms);
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? ms : 0;
}

function normalizeUkDob(raw) {
  const ms = parseUkDateMs(raw);
  if (!ms) return '';
  return new Date(ms).toISOString().slice(0, 10);
}

function ukProgramCode(regimeName) {
  const raw = String(regimeName || '').trim();
  if (!raw) return 'UK-FCDO';
  const stripped = raw
    .replace(/^the\s+/i, '')
    .replace(/\s*\(sanctions\).*$/i, '')
    .replace(/\s*\(eu exit\).*$/i, '')
    .replace(/\s*regulations\s+\d{4}.*$/i, '')
    .trim();
  const slug = stripped
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 21)
    .replace(/-+$/g, '');
  return slug ? `UK-${slug}` : 'UK-FCDO';
}

export function resolveCountry(rawName) {
  const trimmed = String(rawName || '').trim();
  if (!trimmed) return null;
  const demonymCode = UK_DEMONYM_TO_ISO2[trimmed.toLowerCase()];
  const code = demonymCode || countryNameToIso2(trimmed);
  if (!code || code === 'XX') return null;
  let label = trimmed;
  try { label = REGION_NAMES.of(code) || trimmed; } catch { /* keep trimmed */ }
  return { code, name: label };
}

/**
 * Stream-parse UK FCDO Sanctions List XML (ReadableStream / async iterable of Uint8Array, or string).
 */
export async function parseUkXmlStream(input, { maxBytes = UK_MAX_BYTES } = {}) {
  const parser = sax.parser(true, { trim: false, normalize: false });
  const records = [];
  const seenIds = new Set();
  let dateGeneratedMs = 0;
  let newest = 0;
  let oldest = Infinity;
  let bytesReceived = 0;

  let cur = null;
  let curName = null;
  let text = '';
  let rootClosed = false;
  let parseError = null;

  function finalizeDesignation() {
    if (!cur || !cur.uniqueId || !UK_ID_RE.test(cur.uniqueId)) return;
    const id = `${UK_SOURCE}:${cur.uniqueId}`;
    if (seenIds.has(id)) return;

    const primaryEntry = cur.names.find((n) => /^primary\s+name$/i.test(n.type) && n.full)
      || cur.names.find((n) => n.full);
    const legalName = primaryEntry?.full || cur.nonLatinNames[0] || '';
    if (!legalName) return;

    const legalNorm = normalizeName(legalName);
    const aliases = uniqueOrdered([
      ...cur.names.map((n) => n.full),
      ...cur.nonLatinNames,
    ]).filter((alias) => normalizeName(alias) !== legalNorm);

    let entityType = 'SANCTIONS_ENTITY_TYPE_ENTITY';
    const rawType = cur.entityTypeRaw.toLowerCase();
    if (rawType === 'individual') entityType = 'SANCTIONS_ENTITY_TYPE_INDIVIDUAL';
    else if (rawType === 'ship') entityType = 'SANCTIONS_ENTITY_TYPE_VESSEL';

    const countries = new Map();
    if (entityType !== 'SANCTIONS_ENTITY_TYPE_VESSEL') {
      for (const countryRaw of cur.countryNamesRaw) {
        const resolved = resolveCountry(countryRaw);
        if (resolved && !countries.has(resolved.code)) countries.set(resolved.code, resolved.name);
      }
    }
    const sortedCountries = [...countries.entries()].sort(([a], [b]) => a.localeCompare(b));

    let flag = null;
    if (entityType === 'SANCTIONS_ENTITY_TYPE_VESSEL' && cur.flagsRaw.length > 0) {
      const resolvedFlags = cur.flagsRaw.map(resolveCountry).filter(Boolean);
      if (resolvedFlags.length > 0 && resolvedFlags.every((f) => f.code === resolvedFlags[0].code)) {
        flag = resolvedFlags[0];
      }
    }

    const singleCountry = sortedCountries.length === 1 ? sortedCountries[0][0] : '';
    const identifiers = uniqueSorted([
      `uk:${normalizeIdentifier(cur.uniqueId)}`,
      ...(cur.unRef ? [`un:${normalizeIdentifier(cur.unRef)}`] : []),
      ...cur.imos.map((digits) => `imo:${digits}`),
      ...(singleCountry ? cur.regNumbers.map((reg) => `regnum:${singleCountry}:${reg}`) : []),
    ]);

    const dobs = uniqueSorted(cur.dobs);
    const effectiveMs = cur.dates.length ? Math.max(...cur.dates) : 0;
    if (effectiveMs > 0) {
      if (effectiveMs > newest) newest = effectiveMs;
      if (effectiveMs < oldest) oldest = effectiveMs;
    }

    const program = ukProgramCode(cur.regimeName);
    const note = compactNote([cur.regimeName, cur.sanctionsImposed].filter(Boolean).join(' · '));

    seenIds.add(id);
    records.push({
      id,
      name: legalName,
      entityType,
      countryCodes: sortedCountries.map(([c]) => c),
      countryNames: sortedCountries.map(([, n]) => n),
      programs: [program],
      sourceLists: [UK_SOURCE],
      effectiveAt: String(effectiveMs),
      isNew: false,
      note,
      ...(flag ? { _flagCode: flag.code, _flagName: flag.name } : {}),
      _aliases: aliases,
      _identifiers: identifiers,
      ...(dobs.length ? { _dobs: dobs } : {}),
    });
  }

  parser.onopentag = (node) => {
    const name = local(node.name);
    text = '';
    if (name === 'Designation') {
      cur = {
        uniqueId: '',
        unRef: '',
        entityTypeRaw: '',
        regimeName: '',
        sanctionsImposed: '',
        names: [],
        nonLatinNames: [],
        countryNamesRaw: [],
        flagsRaw: [],
        imos: [],
        regNumbers: [],
        dobs: [],
        dates: [],
      };
    } else if (cur && name === 'Name') {
      curName = { parts: ['', '', '', '', '', ''], type: '' };
    }
  };

  parser.onclosetag = (rawName) => {
    const name = local(rawName);
    const t = text.trim();
    text = '';

    if (name === 'Designations' && !cur) {
      rootClosed = true;
      return;
    }
    if (name === 'DateGenerated' && !cur) {
      dateGeneratedMs = parseUkDateMs(t);
      return;
    }
    if (!cur) return;

    switch (name) {
      case 'UniqueID': cur.uniqueId = t; break;
      case 'UNReferenceNumber': if (t) cur.unRef = t; break;
      case 'IndividualEntityShip': cur.entityTypeRaw = t; break;
      case 'RegimeName': cur.regimeName = t; break;
      case 'SanctionsImposed': cur.sanctionsImposed = t.replace(/\|/g, ', '); break;
      case 'DateDesignated':
      case 'LastUpdated': {
        const ms = parseUkDateMs(t);
        if (ms > 0) cur.dates.push(ms);
        break;
      }
      case 'Name1': if (curName) curName.parts[0] = t; break;
      case 'Name2': if (curName) curName.parts[1] = t; break;
      case 'Name3': if (curName) curName.parts[2] = t; break;
      case 'Name4': if (curName) curName.parts[3] = t; break;
      case 'Name5': if (curName) curName.parts[4] = t; break;
      case 'Name6': if (curName) curName.parts[5] = t; break;
      case 'NameType': if (curName) curName.type = t; break;
      case 'Name':
        if (curName) {
          const full = curName.parts.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
          if (full) cur.names.push({ full, type: curName.type });
          curName = null;
        }
        break;
      case 'NameNonLatinScript':
        if (t) cur.nonLatinNames.push(t);
        break;
      case 'AddressCountry':
      case 'Nationality':
        if (t) cur.countryNamesRaw.push(t);
        break;
      case 'CurrentBelievedFlagOfShip':
        if (t) cur.flagsRaw.push(t);
        break;
      case 'IMONumber': {
        const digits = t.replace(/\D/g, '');
        if (digits.length >= 7 && digits.length <= 8) cur.imos.push(digits);
        break;
      }
      case 'BusinessRegistrationNumber': {
        const norm = normalizeIdentifier(t);
        if (norm.length >= 5) cur.regNumbers.push(norm);
        break;
      }
      case 'DOB': {
        const dob = normalizeUkDob(t);
        if (dob) cur.dobs.push(dob);
        break;
      }
      case 'Designation':
        finalizeDesignation();
        cur = null;
        break;
    }
  };

  parser.ontext = (chunk) => { text += chunk; };
  parser.oncdata = (chunk) => { text += chunk; };
  parser.onerror = (err) => {
    if (!parseError) parseError = err;
    parser.resume();
  };

  if (typeof input === 'string') {
    const size = Buffer.byteLength(input, 'utf8');
    if (size > maxBytes) throw new Error('RESPONSE_TOO_LARGE');
    parser.write(input);
    parser.close();
  } else {
    const decoder = new TextDecoder('utf-8');
    for await (const chunk of input) {
      bytesReceived += chunk.byteLength;
      if (bytesReceived > maxBytes) throw new Error('RESPONSE_TOO_LARGE');
      parser.write(decoder.decode(chunk, { stream: true }));
    }
    const tail = decoder.decode();
    if (tail) parser.write(tail);
    parser.close();
  }

  if (parseError || !rootClosed) {
    throw new Error(`UK_XML_INCOMPLETE: ${parseError?.message || 'missing closing </Designations>'}`);
  }

  const publishedAtMs = dateGeneratedMs > 0 ? dateGeneratedMs : newest;
  return {
    records,
    publishedAtMs,
    oldestItemAt: oldest !== Infinity ? oldest : 0,
  };
}

export async function fetchUkEntries({
  url = UK_XML_URL,
  fetchFn = (...args) => globalThis.fetch(...args),
  maxBytes = UK_MAX_BYTES,
  timeoutMs = UK_TIMEOUT_MS,
  userAgent = CHROME_UA,
} = {}) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== UK_HOST) {
    throw new Error('UNTRUSTED_SOURCE_HOST');
  }
  const response = await fetchFn(parsed.toString(), {
    headers: { Accept: 'application/xml, text/xml, */*', 'User-Agent': userAgent },
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const advertisedLength = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(advertisedLength) && advertisedLength > maxBytes) {
    try { await response.body?.cancel?.(); } catch { /* still reject */ }
    throw new Error('RESPONSE_TOO_LARGE');
  }
  if (response.body) return parseUkXmlStream(response.body, { maxBytes });
  return parseUkXmlStream(await response.text(), { maxBytes });
}

export async function ingestUkEntries(options = {}) {
  try {
    const parsed = await fetchUkEntries(options);
    const records = Array.isArray(parsed?.records) ? parsed.records : [];
    if (records.length === 0) {
      return { records: [], publishedAtMs: 0, oldestItemAt: 0, error: UK_EMPTY_ERROR };
    }
    return {
      records,
      publishedAtMs: parsed.publishedAtMs || 0,
      oldestItemAt: parsed.oldestItemAt || 0,
      error: null,
    };
  } catch (err) {
    return {
      records: [],
      publishedAtMs: 0,
      oldestItemAt: 0,
      error: String(err?.message || err || 'UK_FETCH_FAILED'),
    };
  }
}
