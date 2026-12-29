// Preloaded into a spawned relay by tests/ais-relay-credentialed-cache-headers-e2e.test.mjs.
// Answers the AviationStack request locally so the relay's /aviationstack route
// returns 200 without real network or a real key.
//
// A flight_iata starting with STALE drives the stale fallbacks: the first
// upstream call succeeds and then moves the relay clock past the cache TTL, the
// second fails with a network error, the third times out.
'use strict';

const https = require('node:https');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

const realNow = Date.now;
let clockOffsetMs = 0;
Date.now = () => realNow() + clockOffsetMs;

const staleCalls = new Map();
const originalGet = https.get;
https.get = function get(...args) {
  const [url, , callback] = args;
  const target = typeof url === 'string' ? new URL(url) : null;
  if (target?.hostname !== 'api.aviationstack.com') return originalGet.apply(this, args);
  console.log('AVIATIONSTACK_UPSTREAM_CALL');
  const request = new EventEmitter();
  request.destroy = () => {};
  request.end = () => {};

  const flight = target.searchParams.get('flight_iata') || '';
  const call = flight.startsWith('STALE') ? (staleCalls.get(flight) || 0) + 1 : 0;
  if (call) staleCalls.set(flight, call);
  if (call === 2) {
    process.nextTick(() => request.emit('error', new Error('simulated upstream failure')));
    return request;
  }
  if (call === 3) {
    process.nextTick(() => request.emit('timeout'));
    return request;
  }

  const response = new PassThrough();
  response.statusCode = 200;
  response.headers = { 'content-type': 'application/json' };
  process.nextTick(() => {
    callback(response);
    response.end('{"data":[]}');
    // Expire the entry the relay just cached.
    if (call === 1) setImmediate(() => { clockOffsetMs += 10 * 60_000; });
  });
  return request;
};
