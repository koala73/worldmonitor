'use strict';

/**
 * Extra request headers for RSS hosts whose edge refuses or stalls the
 * default header set. The relay (`scripts/ais-relay.cjs`) and the feed
 * validator (`scripts/validate-rss-feeds.mjs`) both apply this table, so the
 * validator fetches a feed the way production does (#12339).
 *
 * Smartraveller's Akamai edge stalls a request that claims to be Chrome
 * without Chrome's Sec-Fetch-Mode header (read ETIMEDOUT from Railway since
 * 2026-12-04); with `Sec-Fetch-Mode: cors` it answers 200 in under a second.
 * cyber.gov.au's Akamai edge stalls this request with no Sec-Fetch headers or
 * with Sec-Fetch-Mode alone (10 s timeouts from a Mac, 3 of 3, 2026-12-11) and
 * answers 200 in under 0.1 s with the Mode/Dest/Site trio a browser sends.
 * BleepingComputer's Cloudflare edge serves a 403 challenge to the Chrome UA
 * from a Node client and the feed to an honest one (Mac, 2026-12-11).
 *
 * Add a host only with an observed failure and the measurement that fixed it.
 */
const RSS_HOST_EXTRA_HEADERS = new Map([
  ['www.smartraveller.gov.au', Object.freeze({ 'Sec-Fetch-Mode': 'cors' })],
  ['www.cyber.gov.au', Object.freeze({ 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty', 'Sec-Fetch-Site': 'cross-site' })],
  ['www.bleepingcomputer.com', Object.freeze({ 'User-Agent': 'WorldMonitor/1.0 (+https://www.worldmonitor.app)' })],
]);

/** Headers to spread over the defaults for `hostname`; empty for other hosts. */
function rssHostExtraHeaders(hostname) {
  return RSS_HOST_EXTRA_HEADERS.get(hostname) || {};
}

module.exports = { RSS_HOST_EXTRA_HEADERS, rssHostExtraHeaders };
