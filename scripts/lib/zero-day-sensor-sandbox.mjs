import https from 'node:https';
import { createRequire } from 'node:module';
import Papa from 'papaparse';
import { XMLParser } from 'fast-xml-parser';
import {
  SENSOR_MAX_BYTES_LIMIT,
  SENSOR_SHADOW_PROMOTE_POLLS,
  SENSOR_TIMEOUT_MAX_MS,
  validateDeclarativeSensorSpec,
  validateHttpsPublicUrl,
} from '../shared/investigation-domain-core.js';

const require = createRequire(import.meta.url);
const {
  SSRF_BLOCKED_ERROR_CODE,
  blockedNotificationWebhookUrlReason,
  createGuardedLookup,
} = require('./notification-webhook-ssrf.cjs');

export const MAX_SENSOR_BYTES = SENSOR_MAX_BYTES_LIMIT;
export const SENSOR_FETCH_TIMEOUT_MS = SENSOR_TIMEOUT_MAX_MS;
export { SENSOR_SHADOW_PROMOTE_POLLS };

const MAX_REDIRECTS = 3;
export const MAX_EXTRACTED_METRIC_NAME_CHARS = 256;
export const MAX_EXTRACTED_UNIT_CHARS = 64;
export const MAX_EXTRACTED_SCALAR_CHARS = 64;
export const MAX_EXTRACTED_RECORD_URL_CHARS = 2048;
const ISO2_RE = /^[A-Z]{2}$/;
const UNSAFE_PATH_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CAPTCHA_HTML_RE = /(just a moment\.\.\.|cf-turnstile|g-recaptcha|hcaptcha|captcha-delivery|attention required!)/i;
const HTML_DOC_RE = /<(?:!doctype|html)\b/i;

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  allowBooleanAttributes: true,
  processEntities: false,
  trimValues: true,
});

function validatePublicHttpsUrl(rawUrl) {
  const base = validateHttpsPublicUrl(rawUrl);
  if (!base.ok) {
    return {
      ok: false,
      error: base.error.includes('URL could not be parsed') || base.error.includes('non-empty')
        ? 'invalid_url'
        : 'ssrf_blocked',
    };
  }
  if (blockedNotificationWebhookUrlReason(base.url.toString())) {
    return { ok: false, error: 'ssrf_blocked' };
  }
  return { ok: true, url: base.url };
}

/**
 * Validate a declarative sensor spec including SSRF literal host/port guards.
 */
export function validateSensorSpec(spec) {
  const domainCheck = validateDeclarativeSensorSpec(spec);
  if (!domainCheck.ok) {
    return domainCheck;
  }
  const ssrfCheck = validatePublicHttpsUrl(domainCheck.spec.sourceUrl);
  if (!ssrfCheck.ok) {
    return { ok: false, error: ssrfCheck.error };
  }
  return domainCheck;
}

const LITERAL_PREFIX = 'literal:';
const COMPACT_ISO_TS_RE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/;

function resolvePath(root, dotPath) {
  const rawPath = String(dotPath ?? '').trim();
  const normalized = rawPath === '$' ? '' : rawPath.replace(/^(?:\$\.|\$(?=\[))/, '');
  if (!normalized) return root;
  const segments = normalized
    .replace(/\[\*\]/g, '')
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .filter(Boolean);
  let cur = root;
  for (const seg of segments) {
    if (UNSAFE_PATH_KEYS.has(seg)) return undefined;
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = Object.hasOwn(cur, seg) ? cur[seg] : undefined;
  }
  return cur;
}

function resolveLabelOrPath(row, selector) {
  if (typeof selector === 'string' && selector.startsWith(LITERAL_PREFIX)) {
    const literalValue = selector.slice(LITERAL_PREFIX.length).trim();
    return literalValue || undefined;
  }
  return resolvePath(row, selector);
}

function parseObservedAtMs(rawTs) {
  if (typeof rawTs === 'number') {
    if (!Number.isFinite(rawTs)) return NaN;
    // Normalize Unix epoch seconds from feeds like Mempool/NOAA/Open-Meteo into epoch ms.
    return rawTs >= 1_000_000_000 && rawTs < 10_000_000_000 ? rawTs * 1000 : rawTs;
  }
  if (typeof rawTs !== 'string' || rawTs.length > MAX_EXTRACTED_SCALAR_CHARS) {
    return NaN;
  }
  const direct = Date.parse(rawTs);
  if (Number.isFinite(direct)) return direct;
  const compactMatch = rawTs.trim().match(COMPACT_ISO_TS_RE);
  if (!compactMatch) return NaN;
  const yr = Number(compactMatch[1]);
  const mo = Number(compactMatch[2]);
  const dy = Number(compactMatch[3]);
  const hr = Number(compactMatch[4]);
  const mn = Number(compactMatch[5]);
  const sc = Number(compactMatch[6]);
  const dt = new Date(Date.UTC(yr, mo - 1, dy, hr, mn, sc));
  if (
    dt.getUTCFullYear() !== yr
    || dt.getUTCMonth() !== mo - 1
    || dt.getUTCDate() !== dy
    || dt.getUTCHours() !== hr
    || dt.getUTCMinutes() !== mn
    || dt.getUTCSeconds() !== sc
  ) {
    return NaN;
  }
  return dt.getTime();
}

function sanitizeRecordUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) return null;
  const check = validatePublicHttpsUrl(rawUrl.trim());
  return check.ok ? check.url.toString() : null;
}

function requestOnce({ url, remainingMs, maxBytes, lookup, requestImpl }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let aborted = false;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn(value);
    };

    const failRequest = (err) => {
      aborted = true;
      req.destroy(err);
      settle(reject, err);
    };

    const req = requestImpl(
      {
        protocol: 'https:',
        hostname: url.hostname,
        port: 443,
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers: {
          'User-Agent': 'WorldMonitor-ZeroDaySensor/1.0 (+https://www.worldmonitor.app)',
          Accept: 'application/json, text/csv, application/rss+xml, application/xml, text/xml;q=0.9',
        },
        lookup,
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        const isRedirect = statusCode >= 300 && statusCode < 400 && res.headers?.location;
        if (isRedirect) {
          if (typeof res.resume === 'function') res.resume();
          settle(resolve, {
            statusCode,
            headers: res.headers ?? {},
            body: '',
          });
          return;
        }

        const chunks = [];
        let totalBytes = 0;
        res.on('error', (err) => settle(reject, err));
        res.on('data', (chunk) => {
          if (aborted) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.length;
          if (totalBytes > maxBytes) {
            const limitErr = new Error('Sensor response exceeded byte cap');
            limitErr.code = 'ERR_PAYLOAD_TOO_LARGE';
            failRequest(limitErr);
            return;
          }
          chunks.push(buf);
        });
        res.on('end', () => {
          if (aborted) return;
          settle(resolve, {
            statusCode,
            headers: res.headers ?? {},
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );

    const timer = setTimeout(() => {
      const timeoutErr = new Error('Sensor fetch timed out');
      timeoutErr.code = 'ERR_FETCH_TIMEOUT';
      failRequest(timeoutErr);
    }, Math.max(1, remainingMs));

    req.on('error', (err) => settle(reject, err));
    req.end();
  });
}

async function fetchWithValidatedRedirects(initialUrl, spec, options) {
  const timeoutBudgetMs = Math.min(spec.timeoutMs, SENSOR_FETCH_TIMEOUT_MS);
  const deadlineAt = Date.now() + timeoutBudgetMs;
  const maxBytes = Math.min(spec.maxBytes, MAX_SENSOR_BYTES);
  const requestImpl = options.requestImpl ?? https.request;
  const lookup = createGuardedLookup(options.resolveHostnameRecords);

  let currentUrl = initialUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) {
      const timeoutErr = new Error('Sensor fetch timed out');
      timeoutErr.code = 'ERR_FETCH_TIMEOUT';
      throw timeoutErr;
    }
    const resp = await requestOnce({
      url: currentUrl,
      remainingMs,
      maxBytes,
      lookup,
      requestImpl,
    });
    if (resp.statusCode >= 300 && resp.statusCode < 400 && resp.headers?.location) {
      let nextCandidate;
      try {
        nextCandidate = new URL(String(resp.headers.location), currentUrl).toString();
      } catch {
        const redirectErr = new Error('Invalid redirect location');
        redirectErr.code = SSRF_BLOCKED_ERROR_CODE;
        throw redirectErr;
      }
      const nextCheck = validatePublicHttpsUrl(nextCandidate);
      if (!nextCheck.ok) {
        const ssrfErr = new Error('Redirect target failed SSRF checks');
        ssrfErr.code = SSRF_BLOCKED_ERROR_CODE;
        throw ssrfErr;
      }
      currentUrl = nextCheck.url;
      continue;
    }
    return resp;
  }
  const err = new Error('Too many redirects');
  err.code = 'ERR_TOO_MANY_REDIRECTS';
  throw err;
}

function parseRawRows(spec, body) {
  if (spec.format === 'json') {
    const parsed = JSON.parse(body);
    const rows = resolvePath(parsed, spec.extractor.rowsPath);
    return Array.isArray(rows) ? rows : [];
  }
  if (spec.format === 'csv') {
    const parsed = Papa.parse(body, { header: true, skipEmptyLines: true });
    if (parsed.errors?.length > 0 && parsed.data.length === 0) {
      throw new Error('CSV parse error');
    }
    return Array.isArray(parsed.data) ? parsed.data : [];
  }
  const parsed = xmlParser.parse(body);
  const rows = resolvePath(parsed, spec.extractor.rowsPath);
  if (Array.isArray(rows)) return rows;
  return rows && typeof rows === 'object' ? [rows] : [];
}

function classifyFailureError(err) {
  const code = err?.code;
  if (code === SSRF_BLOCKED_ERROR_CODE) {
    return { errorCode: 'ssrf_blocked', quarantineImmediate: true };
  }
  if (code === 'ERR_PAYLOAD_TOO_LARGE') {
    return { errorCode: 'payload_too_large', quarantineImmediate: false };
  }
  if (code === 'ERR_FETCH_TIMEOUT') {
    return { errorCode: 'fetch_timeout', quarantineImmediate: false };
  }
  return { errorCode: 'fetch_failed', quarantineImmediate: false };
}

function isCaptchaOrWafResponse(statusCode, body) {
  if (statusCode === 403 || statusCode === 429) return true;
  if (!HTML_DOC_RE.test(body)) return false;
  return CAPTCHA_HTML_RE.test(body);
}

/**
 * Poll a declarative zero-day sensor inside strict network, size, and schema bounds.
 */
export async function pollDeclarativeSensor(spec, options = {}) {
  const checked = validateSensorSpec(spec);
  if (!checked.ok) {
    return {
      ok: false,
      errorCode: checked.error === 'ssrf_blocked' ? 'ssrf_blocked' : 'invalid_spec',
      quarantineImmediate: checked.error === 'ssrf_blocked',
      observations: [],
      signalTriggered: false,
    };
  }

  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const minDeltaRatio = Number.isFinite(options.minDeltaRatio) ? options.minDeltaRatio : 0.25;
  const maxContentAgeMs = checked.spec.freshness.maxContentAgeMin * 60_000;

  let response;
  try {
    response = await fetchWithValidatedRedirects(new URL(checked.spec.sourceUrl), checked.spec, options);
  } catch (err) {
    return {
      ok: false,
      ...classifyFailureError(err),
      observations: [],
      signalTriggered: false,
    };
  }

  if (isCaptchaOrWafResponse(response.statusCode, response.body)) {
    return {
      ok: false,
      errorCode: 'captcha_or_waf',
      quarantineImmediate: true,
      observations: [],
      signalTriggered: false,
    };
  }

  if (response.statusCode < 200 || response.statusCode >= 300) {
    return {
      ok: false,
      errorCode: `http_${response.statusCode}`,
      quarantineImmediate: false,
      observations: [],
      signalTriggered: false,
    };
  }

  let rawRows;
  try {
    rawRows = parseRawRows(checked.spec, response.body);
  } catch {
    return {
      ok: false,
      errorCode: 'schema_drift',
      quarantineImmediate: false,
      observations: [],
      signalTriggered: false,
    };
  }

  const compareStringsExact = (a, b) => (a === b ? 0 : (a < b ? -1 : 1));
  const { fields } = checked.spec.extractor;
  const observations = [];
  for (const row of rawRows) {
    if (!row || typeof row !== 'object') continue;
    const rawTs = resolvePath(row, fields.observedAt);
    const observedAt = parseObservedAtMs(rawTs);
    if (!Number.isFinite(observedAt) || nowMs - observedAt > maxContentAgeMs || observedAt > nowMs + 5 * 60_000) {
      continue;
    }

    const rawMetricName = resolveLabelOrPath(row, fields.metricName);
    if (typeof rawMetricName !== 'string' && (typeof rawMetricName !== 'number' || !Number.isFinite(rawMetricName))) {
      continue;
    }
    const metricName = String(rawMetricName).trim();
    if (!metricName || metricName.length > MAX_EXTRACTED_METRIC_NAME_CHARS) {
      continue;
    }
    const rawMetricVal = resolvePath(row, fields.metricValue);
    if (
      typeof rawMetricVal !== 'number'
      && (typeof rawMetricVal !== 'string' || rawMetricVal.length > MAX_EXTRACTED_SCALAR_CHARS || rawMetricVal.trim() === '')
    ) {
      continue;
    }
    const metricValue = typeof rawMetricVal === 'number' ? rawMetricVal : Number(rawMetricVal);
    if (!Number.isFinite(metricValue)) continue;

    const rawUnit = resolveLabelOrPath(row, fields.unit);
    if (
      rawUnit !== undefined
      && rawUnit !== null
      && typeof rawUnit !== 'string'
      && (typeof rawUnit !== 'number' || !Number.isFinite(rawUnit))
    ) {
      continue;
    }
    const unit = rawUnit === undefined || rawUnit === null ? 'unit' : (String(rawUnit).trim() || 'unit');
    if (unit.length > MAX_EXTRACTED_UNIT_CHARS) continue;

    let countryIso2 = checked.spec.attribution.regionFallback ?? '';
    if (checked.spec.attribution.countryIso2Field) {
      const rawCountryVal = resolvePath(row, checked.spec.attribution.countryIso2Field);
      if (rawCountryVal !== undefined && rawCountryVal !== null) {
        if (typeof rawCountryVal !== 'string' || rawCountryVal.length > MAX_EXTRACTED_SCALAR_CHARS) continue;
        const normalizedCountry = rawCountryVal.trim().toUpperCase();
        if (ISO2_RE.test(normalizedCountry)) {
          countryIso2 = normalizedCountry;
        }
      }
    }

    let rawRecordUrl = null;
    if (fields.recordUrl) {
      if (/^https?:\/\//i.test(fields.recordUrl)) {
        rawRecordUrl = fields.recordUrl;
      } else {
        const resolvedUrl = resolvePath(row, fields.recordUrl);
        if (resolvedUrl !== undefined && resolvedUrl !== null) {
          if (typeof resolvedUrl !== 'string') continue;
          rawRecordUrl = resolvedUrl;
        }
      }
    }
    const recordUrl = rawRecordUrl && rawRecordUrl.length <= MAX_EXTRACTED_RECORD_URL_CHARS
      ? sanitizeRecordUrl(rawRecordUrl)
      : null;

    observations.push({
      observedAt,
      metricName,
      metricValue,
      unit,
      countryIso2,
      recordUrl,
    });
  }

  if (observations.length === 0) {
    return {
      ok: false,
      errorCode: 'schema_drift',
      quarantineImmediate: false,
      observations: [],
      signalTriggered: false,
    };
  }

  observations.sort((a, b) => (
    b.observedAt - a.observedAt
    || b.metricValue - a.metricValue
    || compareStringsExact(a.metricName, b.metricName)
    || compareStringsExact(a.unit, b.unit)
    || compareStringsExact(a.countryIso2, b.countryIso2)
  ));
  const boundedObservations = observations.slice(0, 100);
  const latest = boundedObservations[0];
  const latestMatchingRows = [];
  const comparableBaseline = [];
  for (const row of boundedObservations) {
    const sameSeries = (
      row.metricName === latest.metricName
      && row.unit === latest.unit
      && row.countryIso2 === latest.countryIso2
    );
    if (!sameSeries) continue;
    if (row.observedAt === latest.observedAt) {
      latestMatchingRows.push(row);
    } else if (row.observedAt < latest.observedAt) {
      comparableBaseline.push(row);
    }
  }

  let deltaRatio = 0;
  let signalTriggered = false;
  let reason = 'insufficient_baseline';

  if (comparableBaseline.length > 0) {
    let latestSum = 0;
    for (const row of latestMatchingRows) {
      latestSum += row.metricValue;
    }
    const latestValue = latestSum / latestMatchingRows.length;
    let baselineSum = 0;
    for (const row of comparableBaseline) {
      baselineSum += row.metricValue;
    }
    const baseline = baselineSum / comparableBaseline.length;
    deltaRatio = baseline === 0
      ? (latestValue === 0 ? 0 : 1)
      : Math.abs(latestValue - baseline) / Math.abs(baseline);
    signalTriggered = deltaRatio >= minDeltaRatio;
    reason = signalTriggered ? 'anomaly_detected' : 'low_delta';
  }

  return {
    ok: true,
    errorCode: '',
    quarantineImmediate: false,
    observations: boundedObservations,
    signalTriggered,
    deltaRatio,
    reason,
  };
}
