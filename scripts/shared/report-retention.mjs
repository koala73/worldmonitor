import { EU_PUBLIC_SAFETY_SOURCES } from './eu-public-safety-sources.js';

export const DAY_BYTES = 4 * 1024 * 1024;
export const SOURCE_BYTES = Math.floor(DAY_BYTES / EU_PUBLIC_SAFETY_SOURCES.length);

const TIMEZONE_ABBREV_OFFSETS = Object.freeze({
  CET: '+0100',
  CEST: '+0200',
  WET: '+0000',
  WEST: '+0100',
  EET: '+0200',
  EEST: '+0300',
});

const NAMED_ENTITIES = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  rsquo: '\u2019',
  lsquo: '\u2018',
  rdquo: '\u201D',
  ldquo: '\u201C',
  laquo: '\u00AB',
  raquo: '\u00BB',
  ndash: '\u2013',
  mdash: '\u2014',
  hellip: '\u2026',
  euro: '\u20AC',
  eacute: '\u00E9',
  egrave: '\u00E8',
  ecirc: '\u00EA',
  euml: '\u00EB',
  agrave: '\u00E0',
  acirc: '\u00E2',
  ccedil: '\u00E7',
  ocirc: '\u00F4',
  ucirc: '\u00FB',
  ugrave: '\u00F9',
  icirc: '\u00EE',
  iuml: '\u00EF',
  oelig: '\u0153',
  aelig: '\u00E6',
  Eacute: '\u00C9',
  Egrave: '\u00C8',
  Ecirc: '\u00CA',
  Euml: '\u00CB',
  Agrave: '\u00C0',
  Acirc: '\u00C2',
  Ccedil: '\u00C7',
  Ocirc: '\u00D4',
  Ucirc: '\u00DB',
  Ugrave: '\u00D9',
  Icirc: '\u00CE',
  Iuml: '\u00CF',
  OElig: '\u0152',
  AElig: '\u00C6',
});

const HTML_ENTITY_RE = /&(?:#[xX]([0-9a-fA-F]+)|#(\d+)|([a-zA-Z][a-zA-Z0-9]*));/g;

function decodeNumericEntity(cp) {
  return Number.isInteger(cp) && cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)
    ? String.fromCodePoint(cp)
    : null;
}

export function decodeHtmlEntities(str) {
  return String(str ?? '').replace(HTML_ENTITY_RE, (match, hex, dec, name) => {
    if (hex !== undefined || dec !== undefined) {
      const cp = hex !== undefined ? Number.parseInt(hex, 16) : Number.parseInt(dec, 10);
      return decodeNumericEntity(cp) ?? match;
    }
    if (Object.hasOwn(NAMED_ENTITIES, name)) {
      return NAMED_ENTITIES[name];
    }
    return match;
  });
}

// Limit decoding and Unicode reordering work before the final display cap.
// Preserve a CDATA wrapper when the input window ends inside its contents.
export function boundedReportText(raw, maxChars) {
  const limit = maxChars * 4;
  if (raw.length <= limit) return raw;
  const prefix = raw.slice(0, limit);
  return prefix.lastIndexOf('<![CDATA[') > prefix.lastIndexOf(']]>') ? prefix + ']]>' : prefix;
}

export function normalizeReportZone(value) {
  return value.replace(/\b(CET|CEST|WET|WEST|EET|EEST)\b/g, zone => TIMEZONE_ABBREV_OFFSETS[zone]);
}

function asciiLower(s) {
  return s.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));
}

function isTagBoundaryChar(ch) {
  return ch === '>' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '/';
}

function extractAttrValue(tagText, attrName) {
  const lower = asciiLower(tagText);
  const token = asciiLower(attrName);
  let cursor = 0;
  while (cursor < lower.length) {
    const idx = lower.indexOf(token, cursor);
    if (idx < 0) return '';
    if (idx > 0 && !/\s/.test(lower[idx - 1] ?? '')) {
      cursor = idx + token.length;
      continue;
    }
    cursor = idx + token.length;
    while (/[ \t\r\n]/.test(lower[cursor] ?? '')) cursor++;
    if (lower[cursor] !== '=') continue;
    cursor++;
    while (/[ \t\r\n]/.test(lower[cursor] ?? '')) cursor++;
    const quoteIdx = cursor;
    const quote = tagText[quoteIdx];
    if (quote !== '"' && quote !== "'") {
      cursor = quoteIdx;
      continue;
    }
    const endQuote = tagText.indexOf(quote, quoteIdx + 1);
    if (endQuote < 0) return '';
    return tagText.slice(quoteIdx + 1, endQuote).trim();
  }
  return '';
}

export function extractAtomLink(block) {
  const lower = asciiLower(block);
  let fallback = '';
  let cursor = 0;
  while (cursor < lower.length) {
    const start = lower.indexOf('<link', cursor);
    if (start < 0) break;
    const afterName = start + 5;
    if (!isTagBoundaryChar(lower[afterName])) {
      cursor = afterName;
      continue;
    }
    const end = lower.indexOf('>', afterName);
    if (end < 0) break;
    const tagText = block.slice(start, end + 1);
    const href = extractAttrValue(tagText, 'href');
    if (href) {
      const rel = extractAttrValue(tagText, 'rel').toLowerCase();
      if (rel === 'alternate') return href;
      if (!fallback) fallback = href;
    }
    cursor = end + 1;
  }
  return fallback;
}

// Keep omissions separate from the full report budget and from scheduled health.
// No URL, headline or excerpt is retained for a rejected report.
export function budgetOmissionEntry(record, expiresAt) {
  const { reportId, sourceId, sourcePublishedAt, revision, language, geographicScope } = record;
  return [reportId, JSON.stringify({ sourceId, sourcePublishedAt, revision, language, geographicScope, expiresAt }), expiresAt];
}

// Bound the response inside Redis before transferring any values. The scheduled
// purge reads all sources once. Digest capture needs only its own report IDs.
const READ_REPORTS = `
local key, prefix = KEYS[1], ARGV[1]
if redis.call('HLEN', key) > 8192 then return redis.error_reply('too many reports') end
local rows, bytes = {}, 0
local limit = prefix == '' and ${DAY_BYTES} or ${SOURCE_BYTES}
for _, field in ipairs(redis.call('HKEYS', key)) do
  if string.sub(field, 1, #prefix) == prefix then
    bytes = bytes + #field + redis.call('HSTRLEN', key, field)
    if bytes > limit then return redis.error_reply('report bucket too large') end
    table.insert(rows, field)
    table.insert(rows, redis.call('HGET', key, field))
  end
end
return rows`;

export function readReportsCommand(key, prefix = '') {
  return ['EVAL', READ_REPORTS, 1, key, prefix];
}

// Check the source share atomically with the write, including concurrent
// captures. Probe field expiry before HSET can clear an existing deadline.
// A hash-wide TTL cannot safely represent two different publication times.
const WRITE_REPORTS = `
local key = KEYS[1]
local prefix = string.match(ARGV[1], '^[^:]+:')
if not prefix or #ARGV % 3 ~= 0 then return redis.error_reply('invalid reports') end
local count = redis.call('HLEN', key)
if count > 8192 then return redis.error_reply('too many reports') end
local bytes, total = 0, 0
for _, field in ipairs(redis.call('HKEYS', key)) do
  local size = #field + redis.call('HSTRLEN', key, field)
  total = total + size
  if string.sub(field, 1, #prefix) == prefix then bytes = bytes + size end
end
local other = total - bytes
for i = 1, #ARGV, 3 do
  local field = ARGV[i]
  if string.sub(field, 1, #prefix) ~= prefix then return redis.error_reply('mixed sources') end
  bytes = bytes + #ARGV[i+1] - redis.call('HSTRLEN', key, field)
  if redis.call('HEXISTS', key, field) == 0 then bytes = bytes + #field; count = count + 1 end
end
if count > 8192 or bytes > ${SOURCE_BYTES} or other + bytes > ${DAY_BYTES} then return redis.error_reply('report source budget exceeded') end
redis.call('HPEXPIREAT', key, ARGV[3], 'FIELDS', 1, '')
for i = 1, #ARGV, 3 do
  local field, value, deadline = ARGV[i], ARGV[i+1], ARGV[i+2]
  redis.call('HSET', key, field, value)
  local result = redis.pcall('HPEXPIREAT', key, deadline, 'FIELDS', 1, field)
  if result.err or (result[1] ~= 1 and result[1] ~= 2) then
    redis.call('HDEL', key, field)
    return redis.error_reply('report field expiry failed')
  end
end
return 1`;

export function writeReportsCommand(key, entries) {
  return ['EVAL', WRITE_REPORTS, 1, key, ...entries.flat()];
}

// A successful check closes the observed outage, but does not prove backfill.
export function ingestionGaps(previous, now, failed) {
  const cutoff = now - 7 * 86_400_000;
  const gaps = (Array.isArray(previous?.gaps) ? previous.gaps : [])
    .filter(g => Number.isFinite(g?.from) && Number.isFinite(g.to) && g.to > cutoff)
    .map(g => ({ from: Math.max(g.from, cutoff), to: g.to }));
  if (previous?.consecutiveFailures > 0 && gaps.length) {
    gaps.at(-1).to = now;
  } else if (failed || previous?.consecutiveFailures > 0) {
    gaps.push({ from: Math.max(cutoff, previous?.lastRunAt ?? now), to: now });
  }
  return gaps;
}
