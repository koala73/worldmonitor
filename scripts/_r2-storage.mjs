#!/usr/bin/env node

import { createHash, createHmac } from 'node:crypto';

// Minimal command wrappers used only when a unit test injects a fake SDK-style
// client via __setS3ClientForTests(). Production S3 traffic uses signed fetch().
class PutObjectCommand {
  constructor(input) { this.input = input; }
}
class GetObjectCommand {
  constructor(input) { this.input = input; }
}

// ── S3-mode timeout guards (issue #4786) ─────────────────────────────────
// Bound both the HTTP round-trip and body reads with AbortSignal.timeout AND
// withSettleTimeout so a stalled socket or never-settling stream rejects
// cleanly instead of draining the event loop (Node exit 13).
const R2_S3_TIMEOUT_MS = 30_000;
const R2_USER_AGENT = 'worldmonitor-r2/1.0';
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

let _s3TimeoutMs = R2_S3_TIMEOUT_MS;   // overridable in tests
let _s3ClientOverride = null;          // test hook: inject a fake S3 client
let _s3FetchOverride = null;           // test hook: inject a fake S3 fetch

function __setS3ClientForTests(client) { _s3ClientOverride = client; }
function __setS3FetchForTests(fn) { _s3FetchOverride = fn; }
function __setR2S3TimeoutForTests(ms) { _s3TimeoutMs = ms == null ? R2_S3_TIMEOUT_MS : ms; }

// Guarantees the returned promise settles: rejects if `promise` has not
// settled within `ms`. clearTimeout in finally so a fast-settling call
// leaves no pending timer holding the event loop open.
function withSettleTimeout(promise, ms, label) {
  let timer;
  const guard = new Promise((_, reject) => {
    // "timed out" keeps isRetryableR2Error treating a transient stall as
    // retryable, mirroring the api-mode AbortSignal.timeout failures.
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms (S3 op did not settle)`)), ms);
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

const R2_STORAGE_PROFILES = Object.freeze({
  default: Object.freeze({
    accountId: ['CLOUDFLARE_R2_ACCOUNT_ID'],
    endpoint: ['CLOUDFLARE_R2_ENDPOINT'],
    accessKeyId: ['CLOUDFLARE_R2_ACCESS_KEY_ID'],
    secretAccessKey: ['CLOUDFLARE_R2_SECRET_ACCESS_KEY'],
    apiToken: ['CLOUDFLARE_R2_TOKEN', 'CLOUDFLARE_API_TOKEN'],
    apiBaseUrl: ['CLOUDFLARE_API_BASE_URL'],
    region: ['CLOUDFLARE_R2_REGION'],
    forcePathStyle: ['CLOUDFLARE_R2_FORCE_PATH_STYLE'],
    defaultPrefix: 'seed-data/forecast-traces',
  }),
});

function getEnvValue(env, keys) {
  for (const key of keys) {
    if (env[key]) return env[key];
  }
  return '';
}

function parseBoolean(value, fallback) {
  if (value == null || value === '') return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function summarizeError(err) {
  return err?.message || String(err);
}

function isRetryableApiStatus(status) {
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

function isRetryableR2Error(err, depth = 0) {
  if (depth > 4) return false;
  if ([
    'ECONNRESET',
    'ECONNREFUSED',
    'EPIPE',
    'ETIMEDOUT',
    'ENETUNREACH',
    'EAI_AGAIN',
    'UND_ERR_SOCKET',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_BODY_TIMEOUT',
    'UND_ERR_ABORTED',
  ].includes(err?.code)) return true;
  const status = err?.status;
  if (typeof status === 'number') return isRetryableApiStatus(status);

  const message = summarizeError(err).toLowerCase();
  if (
    message.includes('timed out') ||
    message.includes('timeout') ||
    message.includes('econnreset') ||
    message.includes('socket hang up') ||
    message.includes('other side closed') ||
    message.includes('temporarily unavailable') ||
    message.includes('internalerror') ||
    message.includes('service unavailable') ||
    message.includes('throttl')
  ) {
    return true;
  }

  const httpStatus = err?.$metadata?.httpStatusCode;
  if (typeof httpStatus === 'number') return isRetryableApiStatus(httpStatus);
  return err?.cause ? isRetryableR2Error(err.cause, depth + 1) : false;
}

async function withR2Retry(operation, context = {}) {
  const maxAttempts = 3;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await operation();
    } catch (err) {
      const retryable = isRetryableR2Error(err);
      const lastAttempt = attempt === maxAttempts;
      if (!retryable || lastAttempt) throw err;

      console.warn(`  [R2] Retry ${attempt}/${maxAttempts - 1} for ${context.op || 'operation'} key=${context.key || ''}: ${summarizeError(err)}`);
      const ceiling = Math.min(5_000, 500 * 2 ** (attempt - 1));
      await sleep(Math.round(ceiling * (0.5 + Math.random() * 0.5)));
    }
  }
}

function resolveR2StorageConfig(env = process.env, options = {}) {
  const profileName = options.profile || 'default';
  const profile = R2_STORAGE_PROFILES[profileName];
  if (!profile) throw new TypeError(`Unknown R2 storage profile: ${profileName}`);

  const isDefaultProfile = profileName === 'default';
  const accountId = getEnvValue(env, profile.accountId);
  const bucketKeys = profile.bucket
    || [options.bucketEnv || 'CLOUDFLARE_R2_TRACE_BUCKET', 'CLOUDFLARE_R2_BUCKET'];
  const bucket = getEnvValue(env, bucketKeys);
  const accessKeyId = getEnvValue(env, profile.accessKeyId);
  const secretAccessKey = getEnvValue(env, profile.secretAccessKey);
  const apiToken = getEnvValue(env, profile.apiToken);
  const endpoint = getEnvValue(env, profile.endpoint) || (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : '');
  const apiBaseUrl = getEnvValue(env, profile.apiBaseUrl) || 'https://api.cloudflare.com/client/v4';
  const region = getEnvValue(env, profile.region) || 'auto';
  const prefixKeys = isDefaultProfile ? [options.prefixEnv || 'CLOUDFLARE_R2_TRACE_PREFIX'] : [];
  const basePrefix = (getEnvValue(env, prefixKeys) || profile.defaultPrefix)
    .replace(/^\/+|\/+$/g, '');
  const forcePathStyle = parseBoolean(getEnvValue(env, profile.forcePathStyle), true);

  if (!bucket || !accountId) {
    console.log(`  [R2] Config: accountId=${accountId ? 'set' : 'MISSING'}, bucket=${bucket ? 'set' : 'MISSING'}`);
    return null;
  }

  if (endpoint && accessKeyId && secretAccessKey) {
    return {
      mode: 's3',
      accountId,
      bucket,
      endpoint,
      region,
      credentials: { accessKeyId, secretAccessKey },
      forcePathStyle,
      basePrefix,
    };
  }

  if (apiToken) {
    return {
      mode: 'api',
      accountId,
      bucket,
      apiToken,
      apiBaseUrl,
      basePrefix,
    };
  }

  return null;
}

function awsUriEncode(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeS3Key(key) {
  return String(key).split('/').map(awsUriEncode).join('/');
}

function hmacSha256(key, data) {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

function signS3Request(config, {
  method,
  key = '',
  query = {},
  headers = {},
  body = '',
  now = new Date(),
}) {
  const base = new URL(config.endpoint);
  const basePath = base.pathname.replace(/\/+$/, '');
  const forcePathStyle = config.forcePathStyle !== false;
  const host = forcePathStyle ? base.host : `${config.bucket}.${base.host}`;
  const encodedKey = key ? encodeS3Key(key) : '';
  const canonicalUri = forcePathStyle
    ? `${basePath}/${awsUriEncode(config.bucket)}${encodedKey ? `/${encodedKey}` : ''}`
    : `${basePath}/${encodedKey}`;

  const queryPairs = Object.entries(query)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([k, v]) => [awsUriEncode(k), awsUriEncode(String(v))])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const canonicalQueryString = queryPairs.map(([k, v]) => `${k}=${v}`).join('&');

  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const region = config.region || 'auto';
  const payloadHash = body ? sha256Hex(body) : EMPTY_SHA256;

  const signedHeaderMap = new Map();
  signedHeaderMap.set('host', host);
  signedHeaderMap.set('x-amz-content-sha256', payloadHash);
  signedHeaderMap.set('x-amz-date', amzDate);
  if (config.credentials?.sessionToken) {
    signedHeaderMap.set('x-amz-security-token', String(config.credentials.sessionToken));
  }
  for (const [rawName, rawValue] of Object.entries(headers)) {
    if (rawValue === undefined || rawValue === null) continue;
    signedHeaderMap.set(rawName.toLowerCase(), String(rawValue).trim().replace(/\s+/g, ' '));
  }

  const sortedNames = [...signedHeaderMap.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const canonicalHeaders = sortedNames.map((name) => `${name}:${signedHeaderMap.get(name)}\n`).join('');
  const signedHeaders = sortedNames.join(';');

  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${config.credentials.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, 's3');
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  const requestHeaders = {
    'User-Agent': R2_USER_AGENT,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    Authorization: `AWS4-HMAC-SHA256 Credential=${config.credentials.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
  if (config.credentials?.sessionToken) {
    requestHeaders['x-amz-security-token'] = String(config.credentials.sessionToken);
  }
  for (const [rawName, rawValue] of Object.entries(headers)) {
    if (rawValue === undefined || rawValue === null) continue;
    requestHeaders[rawName] = String(rawValue);
  }

  const url = `${base.protocol}//${host}${canonicalUri}${canonicalQueryString ? `?${canonicalQueryString}` : ''}`;
  return { url, headers: requestHeaders };
}

// The request and the body read each get the full timeout, as the SDK's send()
// and transformToString() did. One AbortSignal.timeout on the fetch would
// span both, because aborting the signal also cancels the body stream.
async function s3Fetch(config, request, label) {
  const { url, headers } = signS3Request(config, request);
  const fetchFn = _s3FetchOverride ?? ((...args) => globalThis.fetch(...args));
  const controller = new AbortController();
  const startDeadline = () => {
    const timer = setTimeout(
      () => controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
      _s3TimeoutMs,
    );
    timer.unref?.();
    return timer;
  };
  const requestTimer = startDeadline();
  const response = await withSettleTimeout(
    fetchFn(url, {
      method: request.method,
      headers,
      ...(request.body !== undefined ? { body: request.body } : {}),
      signal: controller.signal,
    }),
    _s3TimeoutMs,
    label,
  ).finally(() => clearTimeout(requestTimer));
  // Callers bound the body read with withSettleTimeout; this deadline also
  // cancels the stream when that read stalls.
  startDeadline();
  return response;
}

const XML_ENTITIES = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
});

function decodeXmlEntities(text) {
  return text.replace(/&(?:(amp|lt|gt|quot|apos)|#x([0-9a-fA-F]+)|#(\d+));/g, (match, named, hex, dec) => {
    if (named) return XML_ENTITIES[named];
    const cp = hex ? parseInt(hex, 16) : parseInt(dec, 10);
    return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
  });
}

function parseListObjectsV2Xml(xml) {
  const envelopeMatch = /<ListBucketResult\b[^>]*>([\s\S]*)<\/ListBucketResult>/i.exec(xml);
  if (!envelopeMatch) {
    throw new Error('R2 S3 list returned malformed ListBucketResult XML');
  }
  const body = envelopeMatch[1];
  const truncatedMatch = /<IsTruncated>\s*(true|false)\s*<\/IsTruncated>/i.exec(body);
  if (!truncatedMatch) {
    throw new Error('R2 S3 list response missing valid <IsTruncated> flag');
  }
  const isTruncated = truncatedMatch[1].toLowerCase() === 'true';
  const tokenMatch = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/i.exec(body);
  const nextContinuationToken = tokenMatch ? decodeXmlEntities(tokenMatch[1]) : undefined;
  if (isTruncated && !nextContinuationToken) {
    throw new Error('R2 S3 list response truncated without <NextContinuationToken>');
  }
  const commonPrefixes = [];
  for (const match of body.matchAll(/<CommonPrefixes>\s*<Prefix>([\s\S]*?)<\/Prefix>\s*<\/CommonPrefixes>/g)) {
    commonPrefixes.push(decodeXmlEntities(match[1]));
  }
  // A block the pattern cannot read would otherwise vanish from the listing.
  const blockCount = body.match(/<CommonPrefixes\b/g)?.length ?? 0;
  if (blockCount !== commonPrefixes.length) {
    throw new Error(`R2 S3 list response has ${blockCount} <CommonPrefixes> blocks but ${commonPrefixes.length} parse`);
  }
  return {
    commonPrefixes,
    isTruncated,
    nextContinuationToken,
  };
}

// The exact bytes putR2JsonObject writes. A reader that parses an object and
// serializes it again gets the same bytes, so a recorded digest can be checked.
function serializeR2JsonBody(payload) {
  return `${JSON.stringify(payload, null, 2)}\n`;
}

function sha256Hex(body) {
  return createHash('sha256').update(body, 'utf8').digest('hex');
}

async function putR2JsonObject(config, key, payload, metadata = {}) {
  return putR2JsonBody(config, key, serializeR2JsonBody(payload), metadata);
}

// Writes an already-serialized JSON body, for a caller that records the
// digest before the write. Returns the digest of the bytes written.
async function putR2JsonBody(config, key, body, metadata = {}) {
  const sha256 = sha256Hex(body);

  if (config.mode === 'api') {
    return withR2Retry(async () => {
      const encodedKey = key.split('/').map(part => encodeURIComponent(part)).join('/');
      const resp = await fetch(`${config.apiBaseUrl}/accounts/${config.accountId}/r2/buckets/${config.bucket}/objects/${encodedKey}`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${config.apiToken}`,
          'Content-Type': 'application/json; charset=utf-8',
          'User-Agent': R2_USER_AGENT,
        },
        body,
        signal: AbortSignal.timeout(30_000),
      });
      if (!resp.ok) {
        const text = await resp.text().catch(() => '');
        const error = new Error(`Cloudflare R2 API upload failed: HTTP ${resp.status} — ${text.slice(0, 200)}`);
        error.status = resp.status;
        throw error;
      }
      return { bucket: config.bucket, key, bytes: Buffer.byteLength(body, 'utf8'), sha256 };
    }, {
      op: 'put',
      key,
    });
  }

  return withR2Retry(async () => {
    if (_s3ClientOverride) {
      await withSettleTimeout(
        _s3ClientOverride.send(new PutObjectCommand({
          Bucket: config.bucket,
          Key: key,
          Body: body,
          ContentType: 'application/json; charset=utf-8',
          CacheControl: 'no-store',
          Metadata: metadata,
        }), { abortSignal: AbortSignal.timeout(_s3TimeoutMs) }),
        _s3TimeoutMs,
        `R2 s3 put ${key}`,
      );
      return { bucket: config.bucket, key, bytes: Buffer.byteLength(body, 'utf8'), sha256 };
    }

    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    };
    for (const [metaKey, metaValue] of Object.entries(metadata || {})) {
      if (metaValue !== undefined && metaValue !== null) {
        headers[`x-amz-meta-${String(metaKey).toLowerCase()}`] = String(metaValue);
      }
    }

    const resp = await s3Fetch(config, { method: 'PUT', key, headers, body }, `R2 s3 put ${key}`);
    if (!resp.ok) {
      const text = await withSettleTimeout(resp.text().catch(() => ''), _s3TimeoutMs, `R2 s3 put ${key} error body`);
      const error = new Error(`R2 S3 upload failed: HTTP ${resp.status} — ${text.slice(0, 200)}`);
      error.status = resp.status;
      error.$metadata = { httpStatusCode: resp.status };
      throw error;
    }
    await resp.body?.cancel?.().catch?.(() => {});
    return { bucket: config.bucket, key, bytes: Buffer.byteLength(body, 'utf8'), sha256 };
  }, {
    op: 'put',
    key,
  });
}

async function getR2JsonObject(config, key) {
  if (config.mode === 'api') {
    return withR2Retry(async () => {
      const encodedKey = key.split('/').map(part => encodeURIComponent(part)).join('/');
      const resp = await fetch(`${config.apiBaseUrl}/accounts/${config.accountId}/r2/buckets/${config.bucket}/objects/${encodedKey}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${config.apiToken}`,
          'User-Agent': R2_USER_AGENT,
        },
        signal: AbortSignal.timeout(30_000),
      });
      if (resp.status === 404) return null;
      if (!resp.ok) {
        const text = await resp.text().catch(() => '');
        const error = new Error(`Cloudflare R2 API download failed: HTTP ${resp.status} — ${text.slice(0, 200)}`);
        error.status = resp.status;
        throw error;
      }
      return resp.json();
    }, {
      op: 'get',
      key,
    });
  }

  return withR2Retry(async () => {
    if (_s3ClientOverride) {
      try {
        const response = await withSettleTimeout(
          _s3ClientOverride.send(new GetObjectCommand({
            Bucket: config.bucket,
            Key: key,
          }), { abortSignal: AbortSignal.timeout(_s3TimeoutMs) }),
          _s3TimeoutMs,
          `R2 s3 get ${key} send`,
        );
        const body = response.Body
          ? await withSettleTimeout(response.Body.transformToString(), _s3TimeoutMs, `R2 s3 get ${key} body`)
          : null;
        if (!body) return null;
        return JSON.parse(body);
      } catch (err) {
        if (err?.$metadata?.httpStatusCode === 404 || err?.name === 'NoSuchKey') return null;
        throw err;
      }
    }

    const resp = await s3Fetch(config, { method: 'GET', key }, `R2 s3 get ${key} send`);
    if (resp.status === 404) {
      await resp.body?.cancel?.().catch?.(() => {});
      return null;
    }
    if (!resp.ok) {
      const text = await withSettleTimeout(resp.text().catch(() => ''), _s3TimeoutMs, `R2 s3 get ${key} error body`);
      const error = new Error(`R2 S3 download failed: HTTP ${resp.status} — ${text.slice(0, 200)}`);
      error.status = resp.status;
      error.$metadata = { httpStatusCode: resp.status };
      throw error;
    }
    const body = await withSettleTimeout(resp.text(), _s3TimeoutMs, `R2 s3 get ${key} body`);
    if (!body) return null;
    return JSON.parse(body);
  }, {
    op: 'get',
    key,
  });
}

async function listR2CommonPrefixes(config, prefix, delimiter = '/') {
  if (config.mode !== 's3') {
    throw new Error('listing R2 common prefixes requires S3 credentials');
  }
  const prefixes = [];
  let continuationToken;
  do {
    const page = await withR2Retry(async () => {
      const resp = await s3Fetch(
        config,
        {
          method: 'GET',
          query: {
            'list-type': '2',
            prefix,
            delimiter,
            ...(continuationToken ? { 'continuation-token': continuationToken } : {}),
          },
        },
        `R2 s3 list ${prefix}`,
      );
      const text = await withSettleTimeout(resp.text(), _s3TimeoutMs, `R2 s3 list ${prefix} body`);
      if (!resp.ok) {
        const error = new Error(`R2 S3 list failed: HTTP ${resp.status} — ${text.slice(0, 200)}`);
        error.status = resp.status;
        error.$metadata = { httpStatusCode: resp.status };
        throw error;
      }
      return parseListObjectsV2Xml(text);
    }, {
      op: 'list',
      key: prefix,
    });
    prefixes.push(...page.commonPrefixes);
    continuationToken = page.isTruncated ? page.nextContinuationToken : undefined;
  } while (continuationToken);
  return prefixes;
}

export {
  resolveR2StorageConfig,
  getR2JsonObject,
  putR2JsonObject,
  putR2JsonBody,
  listR2CommonPrefixes,
  signS3Request,
  serializeR2JsonBody,
  sha256Hex,
  withSettleTimeout,
  __setS3ClientForTests,
  __setS3FetchForTests,
  __setR2S3TimeoutForTests,
};
