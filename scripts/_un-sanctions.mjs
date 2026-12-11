// UN Security Council Consolidated Sanctions List: streaming SAX parse, identity, fetch.
// Follows the 302 redirect to the short-lived signed Azure blob URL each run; never caches it.

import { createRequire } from 'node:module';
import sax from 'sax';
import { CHROME_UA } from './_seed-utils.mjs';
import { normalizeIdentifier, normalizeName } from './_sema-sanctions.mjs';

const require = createRequire(import.meta.url);
const { countryNameToIso2 } = require('./shared/country-name-to-iso2.cjs');

export const UN_SOURCE = 'un-sc';
export const UN_HOST = 'scsanctions.un.org';
export const UN_XML_URL = 'https://scsanctions.un.org/resources/xml/en/consolidated.xml';
export const UN_MAX_BYTES = 20 * 1024 * 1024;
export const UN_TIMEOUT_MS = 45_000;
export const UN_EMPTY_ERROR = 'UN_EMPTY';
export const UN_INGEST_ERROR_CODE = 'UN_INGEST_FAILED';

const REGION_NAMES = new Intl.DisplayNames(['en'], { type: 'region' });
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const UN_ID_RE = /^[A-Za-z0-9._-]+$/;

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

function parseIsoDateMs(raw) {
  const value = String(raw || '').trim();
  if (!value) return 0;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const ms = Date.parse(`${value}T00:00:00Z`);
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function unProgramCode(listType) {
  const cleaned = String(listType || '').trim().toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!cleaned) return 'UN-SC';
  const code = `UN-${cleaned.slice(0, 21).replace(/-+$/g, '')}`;
  return code.length <= 25 ? code : 'UN-SC';
}

function resolveCountry(rawName) {
  const trimmed = String(rawName || '').trim();
  if (!trimmed) return null;
  const code = countryNameToIso2(trimmed);
  if (!code || code === 'XX') return null;
  let label = trimmed;
  try { label = REGION_NAMES.of(code) || trimmed; } catch { /* keep trimmed */ }
  return { code, name: label };
}

function isTrustedUnRedirectHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return host === UN_HOST || host.endsWith('.blob.core.windows.net');
}

/**
 * Stream-parse UN Security Council Consolidated XML (ReadableStream / async iterable, or string).
 */
export async function parseUnXmlStream(input, { maxBytes = UN_MAX_BYTES } = {}) {
  const parser = sax.parser(true, { trim: false, normalize: false });
  const records = [];
  const seenIds = new Set();
  let dateGeneratedMs = 0;
  let newest = 0;
  let oldest = Infinity;
  let bytesReceived = 0;

  let cur = null;
  const stack = [];
  let text = '';
  let rootClosed = false;
  let parseError = null;

  function finalizeRecord() {
    if (!cur) return;
    const rawId = cur.referenceNumber || cur.dataId;
    if (!rawId || !UN_ID_RE.test(rawId)) return;
    const id = `${UN_SOURCE}:${rawId}`;
    if (seenIds.has(id)) return;

    const legalName = cur.nameParts.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
    if (!legalName) return;

    const legalNorm = normalizeName(legalName);
    const aliases = uniqueOrdered([
      ...cur.aliases,
      ...(cur.originalScript ? [cur.originalScript] : []),
    ]).filter((alias) => normalizeName(alias) !== legalNorm);

    const countries = new Map();
    for (const countryRaw of cur.countryNamesRaw) {
      const resolved = resolveCountry(countryRaw);
      if (resolved && !countries.has(resolved.code)) countries.set(resolved.code, resolved.name);
    }
    const sortedCountries = [...countries.entries()].sort(([a], [b]) => a.localeCompare(b));

    const identifiers = [];
    if (cur.referenceNumber) identifiers.push(`un:${normalizeIdentifier(cur.referenceNumber)}`);

    const dobs = uniqueSorted(cur.dobs);
    const effectiveMs = cur.dates.length ? Math.max(...cur.dates) : 0;
    if (effectiveMs > 0) {
      if (effectiveMs > newest) newest = effectiveMs;
      if (effectiveMs < oldest) oldest = effectiveMs;
    }

    const program = unProgramCode(cur.listType);
    const note = compactNote([cur.listType, cur.designations[0] || cur.comments].filter(Boolean).join(' · '));

    seenIds.add(id);
    records.push({
      id,
      name: legalName,
      entityType: cur.entityType,
      countryCodes: sortedCountries.map(([c]) => c),
      countryNames: sortedCountries.map(([, n]) => n),
      programs: [program],
      sourceLists: [UN_SOURCE],
      effectiveAt: String(effectiveMs),
      isNew: false,
      note,
      _aliases: aliases,
      _identifiers: uniqueSorted(identifiers),
      ...(dobs.length ? { _dobs: dobs } : {}),
    });
  }

  parser.onopentag = (node) => {
    const name = local(node.name);
    stack.push(name);
    text = '';
    if (name === 'CONSOLIDATED_LIST') {
      dateGeneratedMs = parseIsoDateMs(node.attributes.dateGenerated);
    } else if (name === 'INDIVIDUAL' || name === 'ENTITY') {
      cur = {
        entityType: name === 'INDIVIDUAL' ? 'SANCTIONS_ENTITY_TYPE_INDIVIDUAL' : 'SANCTIONS_ENTITY_TYPE_ENTITY',
        dataId: '',
        referenceNumber: '',
        listType: '',
        nameParts: ['', '', '', ''],
        originalScript: '',
        aliases: [],
        countryNamesRaw: [],
        designations: [],
        comments: '',
        dobs: [],
        dates: [],
      };
    }
  };

  parser.onclosetag = (rawName) => {
    const name = local(rawName);
    const t = text.trim();
    text = '';
    const parent = stack.length >= 2 ? stack[stack.length - 2] : '';
    stack.pop();

    if (name === 'CONSOLIDATED_LIST' && !cur) {
      rootClosed = true;
      return;
    }
    if (!cur) return;

    switch (name) {
      case 'DATAID': cur.dataId = t; break;
      case 'REFERENCE_NUMBER': cur.referenceNumber = t; break;
      case 'UN_LIST_TYPE': cur.listType = t; break;
      case 'FIRST_NAME': cur.nameParts[0] = t; break;
      case 'SECOND_NAME': cur.nameParts[1] = t; break;
      case 'THIRD_NAME': cur.nameParts[2] = t; break;
      case 'FOURTH_NAME': cur.nameParts[3] = t; break;
      case 'NAME_ORIGINAL_SCRIPT': if (t) cur.originalScript = t; break;
      case 'ALIAS_NAME': if (t) cur.aliases.push(t); break;
      case 'COMMENTS1': if (t) cur.comments = t; break;
      case 'LISTED_ON': {
        const ms = parseIsoDateMs(t);
        if (ms > 0) cur.dates.push(ms);
        break;
      }
      case 'VALUE':
        if (parent === 'NATIONALITY' && t) cur.countryNamesRaw.push(t);
        else if (parent === 'DESIGNATION' && t) cur.designations.push(t);
        else if (parent === 'LAST_DAY_UPDATED' && t) {
          const ms = parseIsoDateMs(t);
          if (ms > 0) cur.dates.push(ms);
        }
        break;
      case 'COUNTRY':
        if ((parent === 'INDIVIDUAL_ADDRESS' || parent === 'ENTITY_ADDRESS') && t) {
          cur.countryNamesRaw.push(t);
        }
        break;
      case 'DATE':
        if (parent === 'INDIVIDUAL_DATE_OF_BIRTH' && /^\d{4}-\d{2}-\d{2}$/.test(t)) {
          cur.dobs.push(t);
        }
        break;
      case 'INDIVIDUAL':
      case 'ENTITY':
        finalizeRecord();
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
    throw new Error(`UN_XML_INCOMPLETE: ${parseError?.message || 'missing closing </CONSOLIDATED_LIST>'}`);
  }

  const publishedAtMs = dateGeneratedMs > 0 ? dateGeneratedMs : newest;
  return {
    records,
    publishedAtMs,
    oldestItemAt: oldest !== Infinity ? oldest : 0,
  };
}

/**
 * Fetch UN Consolidated XML, following the 302 to the short-lived signed Azure blob URL
 * each run (validated against scsanctions.un.org / *.blob.core.windows.net) and never caching it.
 */
export async function fetchUnEntries({
  url = UN_XML_URL,
  fetchFn = (...args) => globalThis.fetch(...args),
  maxBytes = UN_MAX_BYTES,
  timeoutMs = UN_TIMEOUT_MS,
  userAgent = CHROME_UA,
} = {}) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== UN_HOST) {
    throw new Error('UNTRUSTED_SOURCE_HOST');
  }
  let response = await fetchFn(parsed.toString(), {
    headers: { Accept: 'application/xml, text/xml, */*', 'User-Agent': userAgent },
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (REDIRECT_STATUSES.has(response.status)) {
    const location = response.headers?.get?.('location');
    try { await response.body?.cancel?.(); } catch { /* ignore */ }
    if (!location) throw new Error(`HTTP ${response.status}`);
    const target = new URL(location, parsed);
    if (target.protocol !== 'https:' || !isTrustedUnRedirectHost(target.hostname)) {
      throw new Error('UNTRUSTED_REDIRECT_HOST');
    }
    response = await fetchFn(target.toString(), {
      headers: { Accept: 'application/xml, text/xml, */*', 'User-Agent': userAgent },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  }
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const advertisedLength = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(advertisedLength) && advertisedLength > maxBytes) {
    try { await response.body?.cancel?.(); } catch { /* still reject */ }
    throw new Error('RESPONSE_TOO_LARGE');
  }
  if (response.body) return parseUnXmlStream(response.body, { maxBytes });
  return parseUnXmlStream(await response.text(), { maxBytes });
}

export async function ingestUnEntries(options = {}) {
  try {
    const parsed = await fetchUnEntries(options);
    const records = Array.isArray(parsed?.records) ? parsed.records : [];
    if (records.length === 0) {
      return { records: [], publishedAtMs: 0, oldestItemAt: 0, error: UN_EMPTY_ERROR };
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
      error: String(err?.message || err || 'UN_FETCH_FAILED'),
    };
  }
}
