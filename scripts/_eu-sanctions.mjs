// EU Consolidated Financial Sanctions List (FSF): streaming SAX parse, identity, fetch.
// Streams the ~26 MB XML chunk-by-chunk so peak memory stays proportional to parsed entries.

import sax from 'sax';
import { CHROME_UA } from './_seed-utils.mjs';
import { normalizeIdentifier, normalizeName } from './_sema-sanctions.mjs';

export const EU_SOURCE = 'eu-fsf';
export const EU_HOST = 'webgate.ec.europa.eu';
export const EU_XML_URL = 'https://webgate.ec.europa.eu/fsd/fsf/public/files/xmlFullSanctionsList_1_1/content?token=dG9rZW4tMjAxNw';
export const EU_MAX_BYTES = 80 * 1024 * 1024;
export const EU_TIMEOUT_MS = 90_000;
export const EU_EMPTY_ERROR = 'EU_EMPTY';
export const EU_INGEST_ERROR_CODE = 'EU_INGEST_FAILED';

const REGION_NAMES = new Intl.DisplayNames(['en'], { type: 'region' });
const ISO2_RE = /^[A-Z]{2}$/;
const PROGRAM_TOKEN_RE = /^[A-Z0-9][A-Z0-9-]{0,20}$/;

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

function euProgramCode(raw) {
  const cleaned = String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!cleaned) return 'EU-FSF';
  const code = `EU-${cleaned}`;
  return PROGRAM_TOKEN_RE.test(cleaned) && code.length <= 25 ? code : 'EU-FSF';
}

function countryName(code, fallback) {
  try {
    return REGION_NAMES.of(code) || fallback || code;
  } catch {
    return fallback || code;
  }
}

function normalizeDob(attrs) {
  const direct = String(attrs.birthdate || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(direct)) return direct;
  const y = Number(attrs.year);
  const m = Number(attrs.monthOfYear);
  const d = Number(attrs.dayOfMonth);
  if (Number.isInteger(y) && y >= 1850 && y <= 2100 && Number.isInteger(m) && m >= 1 && m <= 12 && Number.isInteger(d) && d >= 1 && d <= 31) {
    return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }
  return '';
}

function euIdentificationToIdentifier(typeCode, rawNumber, issuerCountryIso2) {
  const code = String(typeCode || '').trim().toLowerCase();
  const raw = String(rawNumber || '').trim();
  if (!raw) return '';
  if (code === 'imo' || /^IMO\b/i.test(raw)) {
    const digits = raw.replace(/\D/g, '');
    if (digits.length >= 7 && digits.length <= 8) return `imo:${digits}`;
    return '';
  }
  const norm = normalizeIdentifier(raw);
  if (norm.length < 5) return '';
  if (code === 'swiftbic') return `swiftbic:${norm}`;
  if (code === 'euvat') return `euvat:${norm}`;
  const cc = String(issuerCountryIso2 || '').trim().toUpperCase();
  if (!ISO2_RE.test(cc) || cc === 'XX' || cc === '00') return '';
  if (code === 'regnumber') return `regnum:${cc}:${norm}`;
  if (code === 'taxid') return `taxid:${cc}:${norm}`;
  return '';
}

/**
 * Stream-parse EU FSF XML (ReadableStream / async iterable of Uint8Array, or string).
 */
export async function parseEuXmlStream(input, { maxBytes = EU_MAX_BYTES } = {}) {
  const parser = sax.parser(true, { trim: false, normalize: false });
  const records = [];
  const seenIds = new Set();
  let generationDateMs = 0;
  let newest = 0;
  let oldest = Infinity;
  let bytesReceived = 0;

  let cur = null;
  let inEntityRemark = false;
  let depth = 0;
  let text = '';
  let rootClosed = false;
  let parseError = null;

  function finalizeEntity() {
    if (!cur || !cur.logicalId) return;
    const id = `${EU_SOURCE}:${cur.logicalId}`;
    if (seenIds.has(id)) return;

    const preferredAlias = cur.aliases.find((a) => a.strong && (a.lang === '' || a.lang === 'EN') && a.name)
      || cur.aliases.find((a) => a.strong && a.name)
      || cur.aliases.find((a) => a.name);
    const legalName = preferredAlias?.name || '';
    if (!legalName) return;

    const legalNorm = normalizeName(legalName);
    const aliases = uniqueOrdered(cur.aliases.map((a) => a.name))
      .filter((alias) => normalizeName(alias) !== legalNorm);

    const sortedCountries = [...cur.countries.entries()].sort(([a], [b]) => a.localeCompare(b));
    const programs = uniqueSorted(cur.programs.length ? cur.programs : ['EU-FSF']);
    const effectiveMs = cur.dates.length ? Math.max(...cur.dates) : 0;
    if (effectiveMs > 0) {
      if (effectiveMs > newest) newest = effectiveMs;
      if (effectiveMs < oldest) oldest = effectiveMs;
    }

    const identifiers = uniqueSorted([
      `eu:${cur.logicalId}`,
      ...(cur.euRef ? [`euref:${normalizeIdentifier(cur.euRef)}`] : []),
      ...(cur.unId ? [`un:${normalizeIdentifier(cur.unId)}`] : []),
      ...cur.identifiers,
    ]);

    const dobs = uniqueSorted(cur.dobs);
    const note = compactNote(cur.remarks[0] || cur.regTitles[0] || '');

    seenIds.add(id);
    records.push({
      id,
      name: legalName,
      entityType: cur.entityType,
      countryCodes: sortedCountries.map(([c]) => c),
      countryNames: sortedCountries.map(([, n]) => n),
      programs,
      sourceLists: [EU_SOURCE],
      effectiveAt: String(effectiveMs),
      isNew: false,
      note,
      _aliases: aliases,
      _identifiers: identifiers,
      ...(dobs.length ? { _dobs: dobs } : {}),
    });
  }

  parser.onopentag = (node) => {
    const name = local(node.name);
    const attrs = node.attributes;
    depth += 1;
    text = '';

    if (name === 'export') {
      generationDateMs = parseIsoDateMs(attrs.generationDate);
      return;
    }
    if (name === 'sanctionEntity') {
      const logicalId = String(attrs.logicalId || '').trim();
      cur = {
        logicalId: /^[1-9]\d*$/.test(logicalId) ? logicalId : '',
        euRef: String(attrs.euReferenceNumber || '').trim(),
        unId: String(attrs.unitedNationId || '').trim(),
        entityType: 'SANCTIONS_ENTITY_TYPE_ENTITY',
        aliases: [],
        countries: new Map(),
        programs: [],
        dates: [],
        identifiers: [],
        dobs: [],
        remarks: [],
        regTitles: [],
      };
      const desigMs = parseIsoDateMs(attrs.designationDate);
      if (desigMs > 0) cur.dates.push(desigMs);
      return;
    }
    if (!cur) return;

    switch (name) {
      case 'subjectType': {
        const code = String(attrs.code || '').toLowerCase();
        const cls = String(attrs.classificationCode || '').toUpperCase();
        if (code === 'person' || cls === 'P') cur.entityType = 'SANCTIONS_ENTITY_TYPE_INDIVIDUAL';
        else cur.entityType = 'SANCTIONS_ENTITY_TYPE_ENTITY';
        break;
      }
      case 'nameAlias': {
        const whole = String(attrs.wholeName || '').replace(/\s+/g, ' ').trim();
        const parts = [attrs.firstName, attrs.middleName, attrs.lastName]
          .map((p) => String(p || '').trim()).filter(Boolean).join(' ');
        const aliasName = whole || parts;
        if (aliasName) {
          cur.aliases.push({
            name: aliasName,
            strong: attrs.strong === 'true',
            lang: String(attrs.nameLanguage || '').trim().toUpperCase(),
          });
        }
        break;
      }
      case 'regulation': {
        if (attrs.programme) cur.programs.push(euProgramCode(attrs.programme));
        if (attrs.numberTitle) cur.regTitles.push(String(attrs.numberTitle).trim());
        const pubMs = parseIsoDateMs(attrs.publicationDate);
        const effMs = parseIsoDateMs(attrs.entryIntoForceDate);
        if (pubMs > 0) cur.dates.push(pubMs);
        if (effMs > 0) cur.dates.push(effMs);
        break;
      }
      case 'citizenship':
      case 'address': {
        const code = String(attrs.countryIso2Code || '').trim().toUpperCase();
        if (ISO2_RE.test(code) && code !== 'XX' && code !== '00' && !cur.countries.has(code)) {
          cur.countries.set(code, countryName(code, String(attrs.countryDescription || '').trim()));
        }
        break;
      }
      case 'identification': {
        const mapped = euIdentificationToIdentifier(attrs.identificationTypeCode, attrs.number, attrs.countryIso2Code);
        if (mapped) cur.identifiers.push(mapped);
        break;
      }
      case 'birthdate': {
        const dob = normalizeDob(attrs);
        if (dob) cur.dobs.push(dob);
        break;
      }
      case 'remark':
        if (depth === 3) inEntityRemark = true;
        break;
    }
  };

  parser.onclosetag = (rawName) => {
    const name = local(rawName);
    const t = text.trim();
    text = '';
    if (name === 'remark' && inEntityRemark) {
      if (cur && t) cur.remarks.push(t);
      inEntityRemark = false;
    } else if (name === 'sanctionEntity') {
      finalizeEntity();
      cur = null;
    } else if (name === 'export' && depth === 1) {
      rootClosed = true;
    }
    depth -= 1;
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
    throw new Error(`EU_XML_INCOMPLETE: ${parseError?.message || 'missing closing </export>'}`);
  }

  const publishedAtMs = generationDateMs > 0 ? generationDateMs : newest;
  return {
    records,
    publishedAtMs,
    oldestItemAt: oldest !== Infinity ? oldest : 0,
  };
}

export async function fetchEuEntries({
  url = EU_XML_URL,
  fetchFn = (...args) => globalThis.fetch(...args),
  maxBytes = EU_MAX_BYTES,
  timeoutMs = EU_TIMEOUT_MS,
  userAgent = CHROME_UA,
} = {}) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== EU_HOST) {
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
  if (response.body) return parseEuXmlStream(response.body, { maxBytes });
  return parseEuXmlStream(await response.text(), { maxBytes });
}

export async function ingestEuEntries(options = {}) {
  try {
    const parsed = await fetchEuEntries(options);
    const records = Array.isArray(parsed?.records) ? parsed.records : [];
    if (records.length === 0) {
      return { records: [], publishedAtMs: 0, oldestItemAt: 0, error: EU_EMPTY_ERROR };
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
      error: String(err?.message || err || 'EU_FETCH_FAILED'),
    };
  }
}
