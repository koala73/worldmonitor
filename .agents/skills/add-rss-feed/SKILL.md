---
name: add-rss-feed
description: Add or change a WorldMonitor news/RSS feed — catalog entry, RSS proxy allowlist mirrors, source tier, propaganda-risk review, and attribution. Use when adding a feed URL, a publisher, a Telegram channel, or a domain that the RSS proxy must fetch.
metadata:
  internal: true
---

# Add an RSS feed

Source: [CONTRIBUTING.md#adding-rss-feeds](../../../CONTRIBUTING.md#adding-rss-feeds) and [#source-attribution-ledger](../../../CONTRIBUTING.md#source-attribution-ledger).

## Editorial checks first

1. The feed is reliable and actively maintained.
2. Assign a source tier (1-4) by editorial reliability. RSS tiers live in `scripts/shared/source-tiers.json`, the only copy (repo-root code and Railway both read it). `server/_shared/source-tiers.ts` only merges that JSON with the Telegram and X overlays.
3. Flag state affiliation or propaganda risk in `SOURCE_PROPAGANDA_RISK` (`shared/source-provenance.ts`).
4. Pick the category (geopolitics, defense, energy, tech, ...).

## Wire it

1. Add the feed to `scripts/shared/news-catalog.json`, the single source of truth. Browser and server catalogs are derived views (`shared/news-catalog.ts`); do not hand-edit them in `src/config/feeds.ts`. Copy the `placements` shape of a neighbouring feed in the same category.
2. The RSS proxy refuses hosts outside its allowlist (SSRF guard). Add every new feed host to both copies with identical content:
   - `scripts/shared/rss-allowed-domains.json` (source of truth)
   - `api/_rss-allowed-domains.js` (literal array; Edge cannot import JSON)
   - `shared/rss-allowed-domains.cjs` and `scripts/shared/rss-allowed-domains.cjs` re-export the JSON and normally need no edit.
3. A new outbound host needs a `shared/source-attribution-manifest.json` row: `npm run sources:check`, then `npm run sources:generate`.
4. If the publisher links articles on a different host than the feed host (delivery hosts such as feedburner), check `tests/news-publisher-delivery-hosts.test.mts` for the publisher-family requirement.
5. Give each new feed label an outlet profile in `scripts/shared/outlet-profile.json` (`tests/outlet-profile-completeness.test.mts`). Origin countries are keyed by publisher or host, not label: `resolveSourceOrigin` in `scripts/source-origin.mjs` infers many hosts (`www.cyber.gov.au` resolves to AU with no row). Check the resolved origin and add a host or publisher override in `scripts/source-origin.mjs` when it throws `Source provider needs a catalog origin country` or infers the wrong country (for example, an international publisher on a ccTLD that should resolve to `null`).
6. When two or more labels come from one publisher (two feeds from one agency, a wire's regional editions), map them to one family in `scripts/shared/publisher-families.js`. Unmapped labels count as independent sources and inflate corroboration. If that family is mirrored in `scripts/lib/publisher-link-relay-gate.cjs`, add the new label to `PUBLISHER_LINK_LABELS` (and any new domain to `PUBLISHER_LINK_DOMAINS`) there too so watchlist alerts keep article links.
7. Run `npm run generate`, then `node scripts/generate-source-provenance-declarations.mjs`, in that order. The provenance generator reads the browser catalog that `npm run generate` writes, and `npm run generate` does not run the provenance generator. `tests/source-provenance.test.mts` fails on a stale `shared/source-provenance-declarations.ts`.
8. Add the feed to the inventory table in `docs/data-sources/news-and-feed-aggregation.mdx`.
9. If the feed's edge refuses the relay's default request (a 403 challenge, a reset, or a hang), add a per-host row to `RSS_HOST_EXTRA_HEADERS` in `scripts/ais-relay.cjs` and a case to `tests/ais-relay-rss-ssrf-e2e.test.mjs`. Akamai government sites such as `www.cyber.gov.au` need browser `Sec-Fetch-*` headers; Cloudflare may challenge the Chrome User-Agent from Node and accept an honest one. The digest fetches directly first and falls back to the relay. A direct request that is still hanging at the digest deadline skips the relay leg; that build gets no items for the feed and schedules a background probe through the relay, so the feed can first appear one build late.

## Telegram channels

A Telegram channel is one record in `data/telegram-channels.json`. Copy a neighbouring record, then run `npm run generate` and commit what it rewrote. It rejects a record with a missing field.

- `tier` is the poll priority. `trust.tier` is the public editorial tier.
- Set `repeatsOtherOutlets` to true for a channel that only repeats headlines from other outlets. It then never counts as the second source for a strike.
- `outlet` is the outlet profile. Leave it out when `scripts/shared/outlet-profile.json` already profiles that name for an RSS feed or X account.

Verify with `node scripts/run-data-tests.mjs tests/telegram-trust-registry.test.mjs tests/outlet-profile-completeness.test.mts`.

## Verify

- `node scripts/run-data-tests.mjs tests/feed-catalog-drift.test.mts tests/edge-functions.test.mjs` (allowlist coverage and mirror parity), then `npm run test:related`.
- `npm run generate` if derived files are stale.
- To check only a new feed live, call the exported `fetchFeed` and verify the body has feed entries (an HTTP 200 HTML challenge page or plain sitemap is not a feed): `node -e "import('./scripts/validate-rss-feeds.mjs').then(m => m.fetchFeed('<feed-url>')).then(x => { const s = String(x); const isNews = /<urlset\b[^<>]*\sxmlns:news=[\"']http:\/\/www\.google\.com\/schemas\/sitemap-news\/0\.9[\"']/i.test(s); const n = (s.match(isNews ? /<url\b/gi : /<(?:item|entry)\b/gi) || []).length; if (!n) throw new Error('no feed entries'); console.log('ok', n, 'entries'); })"`. `npm run test:feeds` fetches the whole catalog. PR CI never runs either on purpose (contributor-controlled URLs would be an SSRF surface). Neither sends the relay's per-host headers yet (#12339), so a host with an `RSS_HOST_EXTRA_HEADERS` row fails there; prove it through the relay instead. A local relay runs with `RELAY_BIND_HOST=127.0.0.1 RELAY_SHARED_SECRET=<random-secret> RELAY_TEST_MODE=true PORT=3917 node scripts/ais-relay.cjs` from your branch (the new host must already be in `scripts/shared/rss-allowed-domains.json`). Once `/health` answers, request `curl -H 'x-relay-key: <same secret>' "http://127.0.0.1:3917/rss?url=<url-encoded feed URL>"` and count the `<item>` (RSS), `<entry>` (Atom), or news-sitemap `<url>` elements (for sitemaps, confirm `<urlset>` declares `xmlns:news="http://www.google.com/schemas/sitemap-news/0.9"`). Stop only the process you started.
- A panel showing "No news available" with HTTP 403 "Domain not allowed" in the console means a missing allowlist entry.
