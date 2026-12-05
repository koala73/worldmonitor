---
title: "A relay feed stall looked like a Railway IP block but was a missing request header"
module: ais-relay RSS proxy
date: 2026-12-05
category: integration-issues
problem_type: integration_issue
component: background_job
severity: high
symptoms:
  - "Every seed-security-advisories run from 2026-12-04 logged `Australia DFAT Smartraveller: HTTP 403` and `Travel registers with no levelled country: AU` (seed-meta errorCode ADVISORY_REGISTER_MISSING_AU)"
  - "proxy.worldmonitor.app/rss for the Smartraveller feed answered 403 with an Akamai block page, `cf-cache-status: STALE` and `age` near 10 hours"
  - "Node fetch from a laptop returned 200, so the failure read as Akamai blocking Railway's egress addresses"
  - "The travel risk assessment's Smartraveller rows showed unavailable"
root_cause: wrong_api
resolution_type: code_fix
related_components: [infrastructure, testing_framework]
tags: [ais-relay, rss, akamai, smartraveller, request-headers, sec-fetch-mode, cloudflare, stale-cache, railway-ssh, advisories]
---

# A relay feed stall looked like a Railway IP block but was a missing request header

## Problem

The Australian Smartraveller register disappeared from the travel advisory index. The seeder reads it through the relay (`scripts/ais-relay.cjs`, `/rss`), and the relay reported HTTP 403. A laptop probe with Node `fetch` got 200, so the first diagnosis was that Akamai blocks Railway's network addresses. That diagnosis was wrong and would have led to a proxy fallback that also failed (the Decodo exits timed out on this host).

## Root cause

Two faults were stacked.

1. **Akamai stalls this header set.** The relay fetches feeds with Node `https.get` and its own headers: a Chrome/120 User-Agent, an RSS `Accept`, `Accept-Language` and `Accept-Encoding: gzip`. Smartraveller's Akamai edge holds that request open without an answer (`read ETIMEDOUT`). The same request with `Sec-Fetch-Mode: cors` added answers 200 in under half a second. The address is not the cause: the laptop and the Railway container behave the same way. Measured from inside the `ais-relay` container on 2026-12-05:

   | Headers sent with `https.get` | Result |
   |---|---|
   | The relay's set | timeout, 3 of 3 |
   | The relay's set plus `Sec-Fetch-Mode: cors` | 200, 262,219 bytes, 3 of 3 |
   | Chrome UA plus `Sec-Fetch-Mode: cors`, no `Accept-Language` | timeout |
   | `User-Agent: node` | 200 |

   Node `fetch` (undici) sends `sec-fetch-mode: cors` by default, which is why the laptop `fetch` probe passed. It changed two things at once, the client and the headers, so it could not tell an address block from a header block.

2. **Cloudflare replayed an old error.** After the timeouts the relay put the feed in backoff and answered 503 (`{"error":"Feed in backoff"}`). Cloudflare, in front of `proxy.worldmonitor.app`, kept serving an Akamai 403 page it had cached about 10.5 hours earlier (`cf-cache-status: STALE`). The 403 the seeder logged came from that cache, not from Akamai at the time of the run.

## Solution

PR #11851 adds `RSS_HOST_EXTRA_HEADERS` to `scripts/ais-relay.cjs`. It sends `Sec-Fetch-Mode: cors` to `www.smartraveller.gov.au` only, so the other feeds keep their headers:

```js
const RSS_HOST_EXTRA_HEADERS = new Map([
  ['www.smartraveller.gov.au', { 'Sec-Fetch-Mode': 'cors' }],
]);
// in the upstream request headers:
...RSS_HOST_EXTRA_HEADERS.get(new URL(url).hostname),
```

`tests/ais-relay-rss-ssrf-e2e.test.mjs` drives the real relay against an upstream that stalls without the header. The test failed before the change and passes after it.

After the deploy, the relay origin returned 200 with 180 items, Cloudflare replaced its stale 403 with a 200, and the 19:03 UTC seed run published the Australian levels with no missing-register warning.

## How to diagnose a relay feed failure

1. **Read the relay origin, not Cloudflare.** Run `railway ssh --service ais-relay -- sh -c 'curl -s -D - "http://localhost:$PORT/rss?url=<encoded feed URL>"'`. A 503 `Feed in backoff` here, while the public URL shows a 403 with `cf-cache-status: STALE`, means Cloudflare is replaying an old answer.
2. **Reproduce with the relay's own client.** Write a small `https.get` script that tries several header sets, base64 it into `/tmp` in the container, and run it with `node`. Change one header at a time. A Node `fetch` probe is not a control for `https.get`, because undici adds headers of its own.
3. **Compare the container with the laptop** using the same script. If both fail the same way, the network address is not the cause, and a proxy fallback will not help.

## Prevention

Before calling an upstream "blocked from Railway", run the relay's exact request (same client, same headers) from both the container and a laptop. Akamai's rules are not consistent (a Firefox UA passed without `Sec-Fetch-Mode` or `Accept-Language`), so pin the header set that works with a test, as #11851 does, rather than reasoning about which header should matter.
