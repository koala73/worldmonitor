// Preloaded into a spawned relay by tests/ais-relay-credentialed-cache-headers-e2e.test.mjs.
// Answers the AviationStack request locally so the relay's /aviationstack route
// returns 200 without real network or a real key.
'use strict';

const https = require('node:https');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

const originalGet = https.get;
https.get = function get(...args) {
  const [url, , callback] = args;
  const target = typeof url === 'string' ? new URL(url) : null;
  if (target?.hostname !== 'api.aviationstack.com') return originalGet.apply(this, args);
  console.log('AVIATIONSTACK_UPSTREAM_CALL');
  const request = new EventEmitter();
  request.destroy = () => {};
  request.end = () => {};
  const response = new PassThrough();
  response.statusCode = 200;
  response.headers = { 'content-type': 'application/json' };
  process.nextTick(() => {
    callback(response);
    response.end('{"data":[]}');
  });
  return request;
};
