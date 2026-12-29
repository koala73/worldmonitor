'use strict';

/**
 * Same string as RSS_BROWSER_UA in api/_rss-fetch-headers.js, which this file
 * cannot require: the relay image does not ship api/. Some edges refuse older
 * Chrome versions, so the relay's own Chrome 120 string failed feeds all day
 * that the validator read (2026-12-21).
 */
const RSS_BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

/**
 * Extra request headers for RSS hosts whose edge refuses or stalls the
 * default header set. The news digest, the relay (`scripts/ais-relay.cjs`) and
 * the feed validator (`scripts/validate-rss-feeds.mjs`) all apply this table, so
 * the validator fetches a feed the way production does (#12339).
 *
 * Smartraveller's Akamai edge stalls a request that claims to be Chrome
 * without Chrome's Sec-Fetch-Mode header (read ETIMEDOUT from Railway since
 * 2026-12-04); with `Sec-Fetch-Mode: cors` it answers 200 in under a second.
 * cyber.gov.au's Akamai edge stalls this request with no Sec-Fetch headers or
 * with Sec-Fetch-Mode alone (10 s timeouts from a Mac, 3 of 3, 2026-12-11) and
 * answers 200 in under 0.1 s with the Mode/Dest/Site trio a browser sends.
 * BleepingComputer's Cloudflare edge serves a 403 challenge to the Chrome UA
 * from a Node client and the feed to an honest one (Mac, 2026-12-11).
 * newsroom.co.nz, newsday.co.zw and theindependent.co.zw answer every Chrome UA
 * tried with a 403 JavaScript challenge and an honest one with the feed (Mac,
 * 3 of 3 each way, 2026-12-21).
 * Business Wire, Japan Today, Mining Technology, Rzeczpospolita, EIA, CoinDesk
 * and the Telegraph refused the Chrome UA from GitHub's runners (403, 429 or
 * 402) and served the feed to an honest one, in 2 of 2 Feed Validation runs
 * against a same-hour Chrome control (2026-12-22, #12825). GlobeNewswire went
 * the other way, so it is not listed.
 * unravellinggeopolitics.com answers the Chrome UA with a 403 "Checking your
 * browser" challenge and an honest one with the feed (Mac, 3 of 3 each way,
 * 2026-12-29, #13119).
 *
 * Add a host only with an observed failure and the measurement that fixed it.
 */
const HONEST_UA = Object.freeze({ 'User-Agent': 'WorldMonitor/1.0 (+https://www.worldmonitor.app)' });
const RSS_HOST_EXTRA_HEADERS = new Map([
  ['www.smartraveller.gov.au', Object.freeze({ 'Sec-Fetch-Mode': 'cors' })],
  ['www.cyber.gov.au', Object.freeze({ 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty', 'Sec-Fetch-Site': 'cross-site' })],
  ['www.bleepingcomputer.com', HONEST_UA],
  ['newsroom.co.nz', HONEST_UA],
  ['newsday.co.zw', HONEST_UA],
  ['theindependent.co.zw', HONEST_UA],
  ['feed.businesswire.com', HONEST_UA],
  ['japantoday.com', HONEST_UA],
  ['www.mining-technology.com', HONEST_UA],
  ['www.rp.pl', HONEST_UA],
  ['www.eia.gov', HONEST_UA],
  ['www.coindesk.com', HONEST_UA],
  ['www.telegraph.co.uk', HONEST_UA],
  ['unravellinggeopolitics.com', HONEST_UA],
]);

/** Headers to spread over the defaults for `hostname`; empty for other hosts. */
function rssHostExtraHeaders(hostname) {
  return RSS_HOST_EXTRA_HEADERS.get(hostname) || {};
}

module.exports = { RSS_BROWSER_UA, RSS_HOST_EXTRA_HEADERS, rssHostExtraHeaders };
