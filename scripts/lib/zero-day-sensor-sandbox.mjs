import https from 'node:https';
import { createRequire } from 'node:module';
import Papa from 'papaparse';
import { XMLParser } from 'fast-xml-parser';

const require = createRequire(import.meta.url);
const {
  SSRF_BLOCKED_ERROR_CODE,
  blockedNotificationWebhookUrlReason,
  createGuardedLookup,
} = require('./notification-webhook-ssrf.cjs');

export const MAX_SENSOR_BYTES = 1_048_576;
export const SENSOR_FETCH_TIMEOUT_MS = 8_000;
export const SENSOR_SHADOW_PROMOTE_POLLS = 3;

const MAX_REDIRECTS = 3;
const SENSOR_ID_RE = /^[a-z0-9][a-z0-9-]{2,47}$/;
const ISO2_RE = /^[A-Z]{2}$/;
const FORMATS = new Set(['json', 'csv', 'rss']);
const UNSAFE_PATH_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CAPTCHA_HTML_RE = /(just a moment\.\.\.|cf-turnstile|cloudflare|g-recaptcha|hcaptcha|captcha-delivery|attention required!)/i;

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  allowBooleanAttributes: true,
  trimValues: true,
});

function validatePublicHttpsUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 2048) {
    return { ok: false, error: 'invalid_url' };
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: 'invalid_url' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'ssrf_blocked' };
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, error: 'ssrf_blocked' };
  }
  if (parsed.port !== '' && parsed.port !== '443') {
    return { ok: false, error: 'ssrf_blocked' };
  }
  if (blockedNotificationWebhookUrlReason(parsed.toString())) {
    return { ok: false, error: 'ssrf_blocked' };
  }
  return { ok: true, url: parsed };
}

function isNonEmptySelector(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 128;
}

function isBoundedInt(value, min, max) {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

/**
 * Validate a declarative sensor spec before dry-run polling or persistence.
 */
export function validateSensorSpec(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    return { ok: false, error: 'spec must be an object' };
  }
  if (typeof spec.sensorId !== 'string' || !SENSOR_ID_RE.test(spec.sensorId)) {
    return { ok: false, error: 'invalid sensorId' };
  }
  const urlCheck = validatePublicHttpsUrl(spec.sourceUrl);
  if (!urlCheck.ok) {
    return { ok: false, error: urlCheck.error };
  }
  if (typeof spec.format !== 'string' || !FORMATS.has(spec.format)) {
    return { ok: false, error: 'invalid format' };
  }
  if (!isBoundedInt(spec.pollIntervalMin, 15, 360)) {
    return { ok: false, error: 'pollIntervalMin out of bounds' };
  }
  if (!isBoundedInt(spec.timeoutMs, 1000, SENSOR_FETCH_TIMEOUT_MS)) {
    return { ok: false, error: 'timeoutMs out of bounds' };
  }
  if (!isBoundedInt(spec.maxBytes, 1024, MAX_SENSOR_BYTES)) {
    return { ok: false, error: 'maxBytes out of bounds' };
  }
  if (!spec.attribution || typeof spec.attribution !== 'object') {
    return { ok: false, error: 'attribution required' };
  }
  if (spec.attribution.countryIso2Field !== null && !isNonEmptySelector(spec.attribution.countryIso2Field)) {
    return { ok: false, error: 'invalid countryIso2Field' };
  }
  if (
    spec.attribution.regionFallback !== null &&
    (typeof spec.attribution.regionFallback !== 'string' || !ISO2_RE.test(spec.attribution.regionFallback))
  ) {
    return { ok: false, error: 'invalid regionFallback' };
  }
  if (!spec.extractor || typeof spec.extractor !== 'object' || !isNonEmptySelector(spec.extractor.rowsPath)) {
    return { ok: false, error: 'extractor.rowsPath required' };
  }
  const fields = spec.extractor.fields;
  if (
    !fields ||
    typeof fields !== 'object' ||
    !isNonEmptySelector(fields.observedAt) ||
    !isNonEmptySelector(fields.metricName) ||
    !isNonEmptySelector(fields.metricValue) ||
    !isNonEmptySelector(fields.unit)
  ) {
    return { ok: false, error: 'extractor.fields incomplete' };
  }
  if (fields.recordUrl !== null && fields.recordUrl !== undefined && !isNonEmptySelector(fields.recordUrl)) {
    return { ok: false, error: 'invalid recordUrl selector' };
  }
  if (!spec.freshness || !isBoundedInt(spec.freshness.maxContentAgeMin, 15, 43_200)) {
    return { ok: false, error: 'maxContentAgeMin out of bounds' };
  }
  return { ok: true, spec };
}

function resolvePath(root, dotPath) {
  if (!dotPath || dotPath === '$') return root;
  const segments = String(dotPath).split('.').filter(Boolean);
  let cur = root;
  for (const seg of segments) {
    if (UNSAFE_PATH_KEYS.has(seg)) return undefined;
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = Object.hasOwn(cur, seg) ? cur[seg] : undefined;
  }
  return cur;
}

function sanitizeRecordUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) return null;
  const check = validatePublicHttpsUrl(rawUrl.trim());
  return check.ok ? check.url.toString() : null;
}

function requestOnce({ url, timeoutMs, maxBytes, lookup, requestImpl }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn(value);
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
        const chunks = [];
        let totalBytes = 0;
        res.on('error', (err) => settle(reject, err));
        res.on('data', (chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.length;
          if (totalBytes > maxBytes) {
            const limitErr = new Error('Sensor response exceeded byte cap');
            limitErr.code = 'ERR_PAYLOAD_TOO_LARGE';
            req.destroy(limitErr);
            return;
          }
          chunks.push(buf);
        });
        res.on('end', () => {
          settle(resolve, {
            statusCode: res.statusCode ?? 0,
            headers: res.headers ?? {},
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );

    const timer = setTimeout(() => {
      const timeoutErr = new Error('Sensor fetch timed out');
      timeoutErr.code = 'ERR_FETCH_TIMEOUT';
      req.destroy(timeoutErr);
    }, timeoutMs);

    req.on('error', (err) => settle(reject, err));
    req.setTimeout(timeoutMs, () => {
      const timeoutErr = new Error('Sensor fetch timed out');
      timeoutErr.code = 'ERR_FETCH_TIMEOUT';
      req.destroy(timeoutErr);
    });
    req.end();
  });
}

async function fetchWithValidatedRedirects(initialUrl, spec, options) {
  const timeoutMs = Math.min(spec.timeoutMs, SENSOR_FETCH_TIMEOUT_MS);
  const maxBytes = Math.min(spec.maxBytes, MAX_SENSOR_BYTES);
  const requestImpl = options.requestImpl ?? https.request;
  const lookup = createGuardedLookup(options.resolveHostnameRecords);

  let currentUrl = initialUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const resp = await requestOnce({
      url: currentUrl,
      timeoutMs,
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
  const maxContentAgeMs = spec.freshness.maxContentAgeMin * 60_000;

  let response;
  try {
    response = await fetchWithValidatedRedirects(new URL(spec.sourceUrl), spec, options);
  } catch (err) {
    return {
      ok: false,
      ...classifyFailureError(err),
      observations: [],
      signalTriggered: false,
    };
  }

  if (response.statusCode === 403 || response.statusCode === 429 || CAPTCHA_HTML_RE.test(response.body)) {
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
    rawRows = parseRawRows(spec, response.body);
  } catch {
    return {
      ok: false,
      errorCode: 'schema_drift',
      quarantineImmediate: false,
      observations: [],
      signalTriggered: false,
    };
  }

  const { fields } = spec.extractor;
  const observations = [];
  for (const row of rawRows.slice(0, 100)) {
    if (!row || typeof row !== 'object') continue;
    const rawTs = resolvePath(row, fields.observedAt);
    const observedAt = typeof rawTs === 'number'
      ? rawTs
      : Date.parse(String(rawTs ?? ''));
    if (!Number.isFinite(observedAt) || nowMs - observedAt > maxContentAgeMs || observedAt > nowMs + 5 * 60_000) {
      continue;
    }

    const metricName = String(resolvePath(row, fields.metricName) ?? '').trim();
    const rawMetricVal = resolvePath(row, fields.metricValue);
    const metricValue = typeof rawMetricVal === 'number' ? rawMetricVal : Number(rawMetricVal);
    if (!metricName || !Number.isFinite(metricValue)) continue;

    const unit = String(resolvePath(row, fields.unit) ?? '').trim() || 'unit';
    const rawCountry = spec.attribution.countryIso2Field
      ? String(resolvePath(row, spec.attribution.countryIso2Field) ?? '').trim().toUpperCase()
      : '';
    const countryIso2 = ISO2_RE.test(rawCountry)
      ? rawCountry
      : (spec.attribution.regionFallback ?? '');
    const recordUrl = fields.recordUrl ? sanitizeRecordUrl(resolvePath(row, fields.recordUrl)) : null;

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

  let deltaRatio = 1;
  if (observations.length >= 2) {
    const latest = observations[0].metricValue;
    const baselineSlice = observations.slice(1);
    const baseline = baselineSlice.reduce((s, item) => s + item.metricValue, 0) / baselineSlice.length;
    deltaRatio = baseline === 0
      ? (latest === 0 ? 0 : 1)
      : Math.abs(latest - baseline) / Math.abs(baseline);
  }

  const signalTriggered = deltaRatio >= minDeltaRatio;
  return {
    ok: true,
    errorCode: '',
    quarantineImmediate: false,
    observations,
    signalTriggered,
    deltaRatio,
    reason: signalTriggered ? 'anomaly_detected' : 'low_delta',
  };
}
