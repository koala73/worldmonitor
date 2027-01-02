'use strict';

// Deterministic upstreams for ais-relay-ingestion.test.cjs. This file is only
// loaded through NODE_OPTIONS by that test; production relay processes never
// load it.
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const https = require('node:https');
// Node 24 loads the shared TypeScript module directly (type stripping), so the
// emergency codes have one source of truth across TS, ESM and CommonJS.
const { EMERGENCY_CODES } = require('../shared/aircraft-emergencies.ts');

const googleStatuses = (process.env.RELAY_TEST_GOOGLE_STATUS_SEQUENCE || '429')
  .split(',')
  .map((value) => Number(value.trim()))
  .filter(Number.isFinite);
// Raw Google Flights results-page bodies consumed per response; exhausted -> ''.
const googleBodies = process.env.RELAY_TEST_GOOGLE_BODY_SEQUENCE
  ? JSON.parse(process.env.RELAY_TEST_GOOGLE_BODY_SEQUENCE)
  : [];
// OpenSky upstream statuses consumed per request; exhausted -> 429 (throttled,
// the production condition under test). A 200 serves one military-callsign
// state inside iran-theater bounds.
const openskyStatuses = (process.env.RELAY_TEST_OPENSKY_STATUS_SEQUENCE || '')
  .split(',')
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isFinite(value) && value > 0);
const openskyRetryAfterSeconds = Number(process.env.RELAY_TEST_OPENSKY_RETRY_AFTER_SECONDS || 0);
const openskyRemainingCredits = Number(process.env.RELAY_TEST_OPENSKY_REMAINING_CREDITS || 0);
const openskyResponseDelayMs = Number(process.env.RELAY_TEST_OPENSKY_RESPONSE_DELAY_MS || 0);
const openskyMalformedEncoding = process.env.RELAY_TEST_OPENSKY_MALFORMED_ENCODING === '1';
// Air-traffic lanes. RELAY_TEST_OPENSKY_STATES_FILE is a JSON array with one
// entry per 200 response: an array of /states/all rows, or null for a body whose
// states is null. The last entry repeats once the list is exhausted, and the
// status sequence then defaults to 200 instead of 429.
const openskySnapshots = process.env.RELAY_TEST_OPENSKY_STATES_FILE
  ? JSON.parse(fs.readFileSync(process.env.RELAY_TEST_OPENSKY_STATES_FILE, 'utf8'))
  : null;
// One entry per OpenSky data request: 1 never answers and fires the request's
// timeout, 0 answers normally. Exhausted -> 0.
const openskyTimeouts = (process.env.RELAY_TEST_OPENSKY_TIMEOUT_SEQUENCE || '')
  .split(',')
  .map((value) => value.trim())
  .filter(Boolean);
// The fixture clock starts at RELAY_TEST_CLOCK_START_MS and runs RATE times
// faster than real time, so 1-second test ticks land in separate 5-minute bins.
if (process.env.RELAY_TEST_CLOCK_START_MS) {
  const realNow = Date.now.bind(Date);
  const realStart = realNow();
  const fixtureStart = Number(process.env.RELAY_TEST_CLOCK_START_MS);
  const rate = Number(process.env.RELAY_TEST_CLOCK_RATE) || 1;
  Date.now = () => fixtureStart + Math.floor((realNow() - realStart) * rate);
}
const wingbitsEchoAreas = process.env.RELAY_TEST_WINGBITS_ECHO_AREAS === '1';
const wingbitsGhostRows = process.env.RELAY_TEST_WINGBITS_GHOST_ROWS === '1';
// adsb.lol modes consumed per request: 'error' -> 503 (falls through to
// Wingbits), 'empty' -> 200 with zero aircraft (authoritative quiet skies —
// stops the fallback chain), 'flight' -> 200 with one military aircraft in
// iran-theater bounds. Exhausted -> 'error'.
// Air-traffic Wingbits lanes. Every area of a traffic request (aliases 'us-'
// and 'eu-') returns all flights in RELAY_TEST_WINGBITS_TRAFFIC_FILE, each
// reported `ageMs` (default 1000) before the response. Statuses come from the
// sequence, then 200. 'short' answers one area fewer than asked; 'dup' repeats
// the first area in place of the last.
const wingbitsTrafficFlights = process.env.RELAY_TEST_WINGBITS_TRAFFIC_FILE
  ? JSON.parse(fs.readFileSync(process.env.RELAY_TEST_WINGBITS_TRAFFIC_FILE, 'utf8'))
  : null;
const wingbitsTrafficStatuses = (process.env.RELAY_TEST_WINGBITS_TRAFFIC_STATUS_SEQUENCE || '')
  .split(',')
  .map((value) => value.trim())
  .filter(Boolean);
// Real milliseconds before the first traffic response is answered.
let wingbitsTrafficFirstDelayMs = Number(process.env.RELAY_TEST_WINGBITS_TRAFFIC_FIRST_DELAY_MS || 0);
// Real milliseconds before the first traffic body finishes, after its headers.
let wingbitsTrafficFirstBodyDelayMs = Number(process.env.RELAY_TEST_WINGBITS_TRAFFIC_FIRST_BODY_DELAY_MS || 0);
const adsbModes = (process.env.RELAY_TEST_ADSB_MODE_SEQUENCE || '')
  .split(',')
  .map((value) => value.trim())
  .filter(Boolean);
// OpenSky /states/all row: [icao24, callsign, country, t_pos, t_contact, lon, lat, alt, onGround, velocity, heading]
const OPENSKY_MIL_STATE = ['ae9999', 'RCH999  ', '', 0, 0, 45, 30, 10000, false, 400, 90];
const emergencyCodes = process.env.RELAY_TEST_EMERGENCY_ROWS === '1' ? [...EMERGENCY_CODES] : [];
const rssCalls = new Map();

function nextValue(values, fallback) {
  return values.length > 0 ? values.shift() : fallback;
}

function targetUrl(input) {
  if (typeof input === 'string') return new URL(input);
  if (input?.href) return new URL(input.href);
  const protocol = input?.protocol || 'https:';
  const hostname = input?.hostname || input?.host || 'localhost';
  const port = input?.port ? `:${input.port}` : '';
  const path = input?.path || '/';
  return new URL(`${protocol}//${hostname}${port}${path}`);
}

function response(statusCode, body, headers, callback) {
  const result = new EventEmitter();
  result.statusCode = statusCode;
  result.headers = headers;
  process.nextTick(() => {
    callback(result);
    process.nextTick(() => {
      if (body) result.emit('data', Buffer.from(body));
      result.emit('end');
    });
  });
}

function request({ callback, statusCode, body = '', headers = {}, error = null, timeout = false, delayMs = 0 }) {
  const req = new EventEmitter();
  req.write = () => {};
  req.end = () => {};
  req.setTimeout = () => req;
  req.destroy = () => req;
  const emitResponse = () => {
    if (timeout) {
      req.emit('timeout');
      return;
    }
    if (error) {
      const err = new Error(error);
      err.code = 'ECONNRESET';
      req.emit('error', err);
      return;
    }
    response(statusCode, body, headers, callback);
  };
  if (delayMs > 0) setTimeout(emitResponse, delayMs);
  else process.nextTick(emitResponse);
  return req;
}

// Proxied Google Flights pages, one per proxyFetch call: { status, body?, location? }.
if (process.env.RELAY_TEST_GOOGLE_PROXY_SEQUENCE) {
  const proxyResponses = JSON.parse(process.env.RELAY_TEST_GOOGLE_PROXY_SEQUENCE);
  const proxyUtils = require('./_proxy-utils.cjs');
  // One JSON line per call, so a test can count them and read the connection type.
  const proxyLog = process.env.RELAY_TEST_GOOGLE_PROXY_LOG;
  proxyUtils.proxyFetch = async (url, proxyConfig) => {
    if (!String(url).includes('/travel/flights/search')) throw new Error('unexpected proxied URL in test');
    if (proxyLog) fs.appendFileSync(proxyLog, `${JSON.stringify({ tls: proxyConfig?.tls })}\n`);
    const next = proxyResponses.shift() || { status: 502, body: '' };
    const buffer = Buffer.from(next.body || '', 'utf8');
    return {
      ok: next.status >= 200 && next.status < 300,
      status: next.status,
      headers: next.location ? { location: next.location } : {},
      buffer,
    };
  };
}

const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  const target = String(url);
  if (target.includes('/travel/flights/search')) {
    const status = nextValue(googleStatuses, 200);
    const body = nextValue(googleBodies, '');
    return {
      status,
      ok: status >= 200 && status < 300,
      text: async () => body,
    };
  }
  if (target.includes('api.adsb.lol')) {
    const mode = nextValue(adsbModes, 'error');
    if (mode === 'empty') {
      return { status: 200, ok: true, statusText: 'OK', text: async () => '', json: async () => ({ ac: [] }) };
    }
    if (mode === 'malformed') {
      return { status: 200, ok: true, statusText: 'OK', text: async () => '', json: async () => ({}) };
    }
    if (mode === 'flight') {
      return {
        status: 200,
        ok: true,
        statusText: 'OK',
        text: async () => '',
        json: async () => ({ ac: [{ hex: 'ae8888', flight: 'RCH888', lat: 30, lon: 45, alt_baro: 10000, track: 90, gs: 400 },
          ...emergencyCodes.map((squawk, index) => ({ hex: `ae000${index}`, flight: `RCH${squawk}`, squawk, lat: 30, lon: 45, alt_baro: 10000 }))] }),
      };
    }
    // Theater-posture fallback chain: adsb.lol is down, forcing Wingbits.
    return { status: 503, ok: false, statusText: 'Service Unavailable', text: async () => '', json: async () => ({}) };
  }
  if (target.includes('customer-api.wingbits.com')) {
    const requested = JSON.parse(String(options?.body || '[]'));
    if (wingbitsTrafficFlights && requested.some((area) => /^(us|eu)-/.test(area.alias))) {
      if (wingbitsTrafficFirstDelayMs > 0) {
        const delayMs = wingbitsTrafficFirstDelayMs;
        wingbitsTrafficFirstDelayMs = 0;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      const mode = nextValue(wingbitsTrafficStatuses, '200');
      const status = mode === 'short' || mode === 'dup' ? 200 : Number(mode);
      const now = Date.now();
      const flights = wingbitsTrafficFlights.map(({ ageMs = 1000, ...f }) => ({ ...f, ra: new Date(now - ageMs).toISOString() }));
      const answered = mode === 'short' ? requested.slice(1)
        : mode === 'dup' ? [...requested.slice(0, -1), requested[0]]
          : requested;
      const areas = answered.map((area) => ({ alias: area.alias, data: flights }));
      const bodyDelayMs = wingbitsTrafficFirstBodyDelayMs;
      wingbitsTrafficFirstBodyDelayMs = 0;
      const json = async () => {
        if (bodyDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, bodyDelayMs));
        return areas;
      };
      return { status: mode === 'dup' ? 200 : status, ok: mode === 'dup' || status === 200, statusText: '', text: async () => '', json };
    }
    if (wingbitsEchoAreas) {
      const areas = JSON.parse(String(options?.body || '[]'));
      return {
        status: 200,
        ok: true,
        statusText: 'OK',
        text: async () => '',
        json: async () => areas.map((area, index) => ({
          alias: area.alias,
          data: [{ h: `tile${index}`, f: `TILE${index}`, la: area.la, lo: area.lo, ab: 30000 }],
        })),
      };
    }
    if (wingbitsGhostRows) {
      return {
        status: 200,
        ok: true,
        statusText: 'OK',
        text: async () => '',
        json: async () => ([{
          alias: 'iran-theater',
          data: [
            { h: 'ae0001', f: 'RCH001', ab: 30000 },
            { h: 'ae0002', f: 'RCH002', la: 0, lo: 0, ab: 30000 },
          ],
        }]),
      };
    }
    // One military-callsign flight inside iran-theater bounds.
    return {
      status: 200,
      ok: true,
      statusText: 'OK',
      text: async () => '',
      json: async () => ([{
        alias: 'iran-theater',
        data: [{ h: 'ae1234', f: 'RCH123', la: 30, lo: 45, ab: 30000, th: 90, gs: 400 },
          ...emergencyCodes.map((sq, index) => ({ h: `ae000${index}`, f: `RCH${sq}`, sq, la: 30, lo: 45, ab: 30000 }))],
      }]),
    };
  }
  if (typeof originalFetch === 'function') return originalFetch(url, options);
  throw new Error(`Unexpected test fetch: ${url}`);
};

const originalRequest = https.request;
https.request = function patchedRequest(...args) {
  const [input, options, callback] = args;
  const cb = typeof options === 'function' ? options : callback;
  const parsed = targetUrl(input);
  if (parsed.hostname === 'auth.opensky-network.org') {
    return request({
      callback: cb,
      statusCode: 200,
      body: JSON.stringify({ access_token: 'test-opensky-token', expires_in: 3600 }),
      headers: { 'content-type': 'application/json' },
    });
  }
  return originalRequest.apply(this, args);
};

const originalGet = https.get;
https.get = function patchedGet(...args) {
  const [input, options, callback] = args;
  const cb = typeof options === 'function' ? options : callback;
  const parsed = targetUrl(input);
  if (parsed.hostname === 'opensky-network.org') {
    if (nextValue(openskyTimeouts, '0') === '1') return request({ callback: cb, timeout: true });
    const status = nextValue(openskyStatuses, openskySnapshots ? 200 : 429);
    const headers = {
      'content-type': 'application/json',
      'x-rate-limit-remaining': String(openskyRemainingCredits),
    };
    if (status === 429 && openskyRetryAfterSeconds > 0) {
      headers['x-rate-limit-retry-after-seconds'] = String(openskyRetryAfterSeconds);
    }
    if (status === 429 && openskyMalformedEncoding) headers['content-encoding'] = 'gzip';
    return request({
      callback: cb,
      statusCode: status,
      body: openskySnapshots && status === 200 ? JSON.stringify({
        states: openskySnapshots.length > 1 ? openskySnapshots.shift() : openskySnapshots[0],
        time: Math.floor(Date.now() / 1000),
      }) : JSON.stringify({ states: status === 200 ? [OPENSKY_MIL_STATE, ...emergencyCodes.map((squawk, index) => {
        const row = Array.from({ length: 15 }, (_, i) => OPENSKY_MIL_STATE[i] ?? null);
        row[0] = `ae000${index}`;
        row[1] = `RCH${squawk}`;
        row[14] = squawk;
        return row;
      })] : [], time: Date.now() }),
      headers,
      delayMs: openskyResponseDelayMs,
    });
  }
  if (parsed.hostname === 'feeds.bbci.co.uk') {
    const key = parsed.searchParams.get('test') || parsed.pathname;
    const callNumber = (rssCalls.get(key) || 0) + 1;
    rssCalls.set(key, callNumber);
    let mode = 'error';
    if ((key === 'stale' || key === 'forbidden' || key === 'server-error' || key === 'timeout' || key === 'dedup' || key === 'dedup-timeout') && callNumber === 1) {
      mode = 'success';
    } else if (key === 'forbidden') {
      mode = 'forbidden';
    } else if (key === 'server-error') {
      mode = 'server-error';
    } else if (key === 'timeout') {
      mode = 'timeout';
    } else if (key === 'dedup') {
      mode = 'forbidden';
    } else if (key === 'dedup-timeout') {
      mode = 'timeout';
    }
    if (mode === 'error') return request({ callback: cb, error: 'RSS upstream reset' });
    if (mode === 'timeout') return request({ callback: cb, timeout: true, delayMs: key === 'dedup-timeout' ? 25 : 0 });
    if (mode === 'server-error') {
      return request({
        callback: cb,
        statusCode: 503,
        body: 'Service unavailable',
        headers: { 'content-type': 'text/html' },
      });
    }
    if (mode === 'forbidden') {
      return request({
        callback: cb,
        statusCode: 403,
        body: 'Forbidden',
        headers: { 'content-type': 'text/html' },
        delayMs: key === 'dedup' ? 25 : 0,
      });
    }
    return request({
      callback: cb,
      statusCode: 200,
      body: '<rss><channel><title>test</title></channel></rss>',
      headers: { 'content-type': 'application/rss+xml' },
    });
  }
  return originalGet.apply(this, args);
};
