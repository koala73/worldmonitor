# EU Public Safety Coverage Audit and Frozen Seven-Day Benchmark (#12531)

Parent epic: #12530.

All evidence in this document is reproducible from sanitized synthetic fixtures with zero customer identifiers, credentials, or private logs. Re-run the full audit and benchmark locally with:

```bash
node --import tsx scripts/eu-public-safety-audit.mjs
```

## 1. Reproduction of Sparse EU Security Results

### Reconstruction Status

- **Reconstruction type:** Synthetic.
- **Original case reproduced:** No (`originalCaseReproduced: false`). The original API integration request parameters, plan tier, filters, and missed stories are unavailable.
- **Synthetic integration profile:** `API Starter` (assumed), polling every 300 seconds, `lang=en`, target region `EU-27`, UTC window `2026-12-07T00:00:00Z` to `2026-12-14T00:00:00Z` (reference replay clock `2026-12-13T12:00:00Z`), strict client map pin rules (`requireCoordinates=true`, `eu27Only=true`, `excludeUnverifiedConfidence=true`).
- **Private follow-up template (if customer examples become available):** Request 2 to 3 expected incident examples containing only public article URL or official notice link, incident city and country, approximate UTC occurrence time, endpoint path called, and query parameters used. Do not collect API keys, account IDs, or raw private logs.

### Stage-by-Stage Replay Counts

The digest replay supplies a cached response. Its raw count and cap losses are synthetic inputs. Only the downstream results are measured in this replay.

Replayed directly against the actual server handlers in `server/worldmonitor/news/v1/list-feed-digest.ts`, `server/worldmonitor/news/v1/list-country-headlines.ts`, `server/worldmonitor/unrest/v1/list-unrest-events.ts`, `server/worldmonitor/intelligence/v1/get-intel-timeline.ts`, and `server/worldmonitor/intelligence/v1/search-intel-history.ts` using `tests/fixtures/eu-public-safety-benchmark/replay-fixtures.json`.

| Scenario | Endpoint | Read status | Raw rows | Unique stories | Usable coords | Displayed pins | Miss classes |
| --- | --- | --- | ---: | ---: | ---: | ---: | --- |
| `digest-europe-zero-pins` | `GET /api/news/v1/list-feed-digest` | `ok` | 28 | 3 | 0 | 0 | `no_coordinates`, `per_feed_or_category_cap` |
| `digest-stale-snapshot` | `GET /api/news/v1/list-feed-digest` | `stale` | 3 | 1 | 0 | 0 | `no_coordinates` |
| `digest-revocation-read-failure` | `GET /api/news/v1/list-feed-digest` | `failed_or_unavailable` | 3 | 0 | 0 | 0 | `fetch_or_cache_failure` |
| `country-headlines-eu-city-miss-and-cap` | `GET /api/news/v1/list-country-headlines` | `ok` | 8 | 6 | 0 | 0 | `no_coordinates`, `per_feed_or_category_cap`, `country_mention_miss` |
| `country-headlines-unavailable-read` | `GET /api/news/v1/list-country-headlines` | `failed_or_unavailable` | 0 | 0 | 0 | 0 | `fetch_or_cache_failure` |
| `country-headlines-valid-empty` | `GET /api/news/v1/list-country-headlines` | `valid_empty` | 0 | 0 | 0 | 0 | none |
| `unrest-eu-positive-control` | `GET /api/unrest/v1/list-unrest-events` | `ok` | 2 | 1 | 1 | 1 | none |
| `unrest-eu-gdelt-downgrade-and-window-zero` | `GET /api/unrest/v1/list-unrest-events` | `ok` | 2 | 1 | 1 | 0 | `request_window_exclusion`, `gdelt_unverified_downgrade`, `client_confidence_filter` |
| `unrest-seed-unavailable` | `GET /api/unrest/v1/list-unrest-events` | `failed_or_unavailable` | 0 | 0 | 0 | 0 | `fetch_or_cache_failure` |
| `unrest-valid-empty` | `GET /api/unrest/v1/list-unrest-events` | `valid_empty` | 0 | 0 | 0 | 0 | none |
| `intel-timeline-eu-no-coords` | `GET /api/intelligence/v1/get-intel-timeline` | `ok` | 2 | 2 | 0 | 0 | `no_coordinates` |
| `intel-timeline-outage` | `GET /api/intelligence/v1/get-intel-timeline` | `failed_or_unavailable` | 0 | 0 | 0 | 0 | `fetch_or_cache_failure` |
| `intel-timeline-valid-empty` | `GET /api/intelligence/v1/get-intel-timeline` | `valid_empty` | 0 | 0 | 0 | 0 | none |
| `intel-timeline-region-over-limit` | `GET /api/intelligence/v1/get-intel-timeline` | `failed_or_unavailable` | 0 | 0 | 0 | 0 | `region_country_limit` |
| `intel-search-eu-no-coords` | `POST /api/intelligence/v1/search-intel-history` | `ok` | 1 | 1 | 0 | 0 | `no_coordinates` |
| `intel-search-embedding-failure` | `POST /api/intelligence/v1/search-intel-history` | `failed_or_unavailable` | 0 | 0 | 0 | 0 | `fetch_or_cache_failure` |

### Miss Classification and Handler Cross-Check

| Stage | Miss class | Verified handler evidence |
| --- | --- | --- |
| Geolocation | `no_coordinates` | `toProtoItem` in `server/worldmonitor/news/v1/list-feed-digest.ts` sets `locationName: ''` and omits `location`. `CountryHeadline` and `IntelHistoryRecord` carry no coordinates. Only `listUnrestEvents` returns `location.latitude` and `location.longitude`. |
| Ranking and caps | `per_feed_or_category_cap` | `listFeedDigest` enforces `ITEMS_PER_FEED = 5` and `MAX_ITEMS_PER_CATEGORY = 20`. `listCountryHeadlines` enforces `HEADLINE_LIMIT = 5` per country. |
| Country matching | `country_mention_miss` | `listCountryHeadlines` matches headlines only via `mentionsCountry(item.title, terms)` on English-reachable feeds (`isServerFeedReachableForLanguage(feed, 'en')`). City-only local headlines such as Bordeaux metro evacuations are omitted when the country name is absent from the title. |
| Request filter and retention | `request_window_exclusion`, `retention_window_expired` | `listUnrestEvents` drops seeded events earlier than the request `start` timestamp (`request_window_exclusion`). Separately, the `worldmonitor.app` GDELT unrest producer retains roughly the last 2 hours (`RECENT_GKG_WINDOW_MS`), and digest headlines expire after 96 hours (`resolveMaxAgeMs`) plus up to 6 hours of stale replay (`retention_window_expired`). |
| Classification and client filter | `gdelt_unverified_downgrade`, `client_confidence_filter` | `decodeUnrestSeed` in `server/worldmonitor/unrest/v1/list-unrest-events.ts` forces GDELT rows to `CONFIDENCE_LEVEL_LOW`, `UNREST_EVENT_TYPE_UNSPECIFIED`, and `SEVERITY_LEVEL_UNSPECIFIED`. Any map client filtering out low-confidence rows displays zero GDELT pins. |
| Regional scope | `region_country_limit` | `getIntelTimeline` rejects `region=europe` with `ValidationError` because `MAX_REGION_COUNTRIES = 25` is below the European macro-region size and cannot cover all 27 EU members in a single `region` call. |
| Storage and cache | `fetch_or_cache_failure` | Distinct from valid empty responses: `listFeedDigest` returns `coverage.state = 'unavailable'` or `coverage.servedStale = true`; `listCountryHeadlines` returns `state = 'unavailable'`; `listUnrestEvents` returns HTTP 503 via `readRequiredSeed`; history routes return `upstreamUnavailable: true`. |

### Discrepancy Found in `docs/incident-feed.mdx`

`docs/incident-feed.mdx` line 67 states that REST digest items include "`location` and `locationName` when a place was extracted". In the actual handler (`server/worldmonitor/news/v1/list-feed-digest.ts`, `toProtoItem`), `location` is not emitted and `locationName` is hardcoded to `''`. Map integrations relying on `list-feed-digest` for pin coordinates receive zero usable coordinates.

### Usable Current Integration Path and Limitations

1. **Map pins (geolocated):** Poll `GET /api/unrest/v1/list-unrest-events` per country (or globally, filtered client-side to EU-27) at least every 60 minutes, store events in your own database deduplicated by `id`, and render GDELT rows explicitly as unverified media signals (`CONFIDENCE_LEVEL_LOW`) rather than confirmed pins. Treat HTTP 503 as a failed read, not a quiet period.
2. **Country headlines (non-geolocated context):** Poll `GET /api/news/v1/list-country-headlines` with EU-27 `country_codes` for up to 5 English-feed headlines per country, requiring `state === 'complete'` before treating empty country buckets as quiet. Retry partial or unavailable reads and mark unresolved windows incomplete.
3. **Historical backfill (non-geolocated):** For complete backfill, page `GET /api/intelligence/v1/get-intel-timeline` per country with `cursor`, checking `upstreamUnavailable === false` and continuing while `nextCursor` is non-empty. If calling with a UN M49 sub-region (at most 25 countries, where `nextCursor` is always empty), check `upstreamUnavailable` first. If true, retry or mark the window incomplete even if some records arrived. For a healthy response with `partial === true`, narrow the time range. If truncation persists, use per-country cursors.
4. **Current limitations:** No single endpoint currently delivers verified, geolocated, local-language EU public safety incidents with stable lifecycle state or >2h geolocated unrest retention on `worldmonitor.app`. Those gaps are owned by #12533, #12535, and #12538.

## 2. Frozen Seven-Day EU-27 Public Safety Coverage Benchmark

Machine-readable specification: `tests/fixtures/eu-public-safety-benchmark/benchmark-spec.json`.

### Frozen Window and EU-27 Membership

- **Window:** 7 consecutive complete UTC days from `2026-12-07T00:00:00.000Z` to `2026-12-14T00:00:00.000Z` (168 hours).
- **Wave 0 (France pilot):** `FR`.
- **Wave 1 (6 members):** `DE`, `IT`, `ES`, `NL`, `BE`, `PL`.
- **Wave 2 (10 members):** `AT`, `CZ`, `DK`, `FI`, `GR`, `HU`, `IE`, `PT`, `RO`, `SE`.
- **Wave 3 (10 members):** `BG`, `CY`, `EE`, `HR`, `LT`, `LU`, `LV`, `MT`, `SI`, `SK`.

### Public-Impact Rubric

- **Included categories:** `transport_closure`, `evacuation`, `infrastructure_interruption`, `major_public_disturbance`, `official_safety_notice`.
- **Excluded classes (negative examples):** `commentary_opinion`, `routine_crime_no_wider_impact`, `sports_entertainment_traffic`, `scheduled_maintenance_no_disruption`, `retrospective_or_historical`.

### Reproducible Matching Rules and Splits

- **Synthetic evaluator verification fixtures:** `tests/fixtures/eu-public-safety-benchmark/reference-events.json` (`split: "dev"`, 24 records: 21 eligible across EU-27 with 15 in `FR`, plus 3 negative examples and 1 missing publication timestamp) and `tests/fixtures/eu-public-safety-benchmark/holdout-events.json` (`split: "holdout"`, 5 disjoint records across `FR`, `BE`, `PL` including negative example). These synthetic fixtures verify the frozen schema, matching rules, duplicate/locality/delay math, and hard failure gates offline in CI without external scraping or customer logs. **Outstanding acceptance criterion for #12531.** Collect and freeze independently sourced, dated local or official notices and a disjoint holdout before pilot evaluation (#12543). The synthetic fixtures cannot establish live coverage. The synthetic France holdout has only two eligible events, below the minimum of 15.
- **Matching rules:** Frozen 7-day window enforcement (`[startUtc, endUtc)` on reference `occurredAt`/`publishedAt` and candidate `servedAt`/`occurredAt`), exact ISO2 country match, category match, time delta within 24 hours (when timestamps exist, falling back from candidate `occurredAt` to `publishedAt` to `servedAt`), and either haversine coordinate distance within 50 km or Unicode-safe normalized locality-name match (preserving Latin, Greek, and Cyrillic letters). For equal distances, prefer the closest occurrence time, using publication time when occurrence time is missing. Unresolved ties require adjudication. Recall matches only observable references when intervals are known. Precision uses the full window. Adjudicated links (`adjudicatedRefId`) still enforce eligibility, country, category, and time-window rules.
- **Locality accuracy:** Evaluated across all matched records whose reference event has usable coordinates, counting only mapped records with usable coordinates within a 25 km haversine tolerance as accurate.
- **Duplicate rate:** Extra served records matching an already-matched reference event divided by total matched served records (captures multilingual duplicates such as French and English reports of the same incident).
- **Unknowns never scored as zero:** Unobserved windows, zero-denominator rates, and missing timestamps return `null` rates and `null` delay quantiles and are reported in `separateReporting`. When service precedes reference publication, `reversedTimestampCount` records the pair separately. Exclude it from delay quantiles, count both timestamps as present, and include reversed pairs with missing timestamps in the hard-failure invalid-timestamp share limit (`> 20%`).

### Baseline Synthetic Fixture Results (Dev Split)

| Country | Wave | Observation | Recall | Precision | Duplicate rate | Locality accuracy | Median / p95 delay | Verdict |
| --- | ---: | --- | --- | --- | --- | --- | --- | --- |
| `FR` | 0 | `observed` (168h) | 11/15 (73.3%) | 12/14 (85.7%) | 1/12 (8.3%) | 10/12 (83.3%) | 25m / 45m | `fail` (`holdout_evaluation_required`) |
| `DE` | 1 | `observed` (168h) | 2/3 (66.7%) | 3/3 (100.0%) | 1/3 (33.3%) | 3/3 (100.0%) | 18m / 38m | `thin_sample` |
| `IT` | 1 | `observed` (168h) | 1/1 (100.0%) | 1/1 (100.0%) | 0/1 (0.0%) | 1/1 (100.0%) | n/a / n/a | `fail` (`missing_timestamp_share_exceeds_limit`) |
| `ES` | 1 | `observed` (168h) | 0/1 (0.0%) | n/a | n/a | n/a | n/a / n/a | `thin_sample` |
| `NL` | 1 | `observed` (168h) | 1/1 (100.0%) | 1/1 (100.0%) | 0/1 (0.0%) | 1/1 (100.0%) | 25m / 25m | `thin_sample` |
| `BE` | 1 | `observed` (168h) | n/a | n/a | n/a | n/a | n/a / n/a | `thin_sample` |
| `PL` | 1 | `partial_unobserved` (144h) | n/a | n/a | n/a | n/a | n/a / n/a | `inconclusive_unobserved` |
| `MT`, `CY`, other 18 EU-27 | 2 to 3 | `unobserved` (0h) | n/a | n/a | n/a | n/a | n/a / n/a | `inconclusive_unobserved` |

Separate reporting counts on the baseline fixture: `unobservedWindows = 21` (`PL` partial + 20 unobserved countries), `thinSamples = 6` (`DE`, `IT`, `ES`, `NL`, `BE`, `PL`), `missingTimestamps` (`referenceMissing = 1` in `FR`, `candidateMissing = 2` across `FR` and `IT`).

### Frozen Pilot and Wave Thresholds and Hard Failure Rules

| Metric or rule | France pilot (Wave 0) | Subsequent waves (Waves 1 to 3) |
| --- | --- | --- |
| Minimum eligible sample size | 15 events / 7 days | Wave 1 and 2: 10 events; Wave 3: 5 events (below -> `thin_sample`) |
| Recall | >= 0.70 | >= 0.65 |
| Precision | >= 0.80 | >= 0.75 |
| Duplicate rate | <= 0.15 | <= 0.15 |
| Locality accuracy (<= 25 km) | >= 0.80 | >= 0.80 |
| Publication-to-API delay (median / p95) | <= 30 min / <= 120 min | <= 30 min / <= 120 min |
| Hard fail: unobserved window share | > 10% (> 16.8h) -> `inconclusive_unobserved` | > 10% (> 16.8h) -> `inconclusive_unobserved` |
| Hard fail: missing or reversed timestamp share | > 20% of matched records -> `fail` | > 20% of matched records -> `fail` |
| Hard fail: unverified promoted as confirmed | Any GDELT/unverified row served as confirmed pin -> `fail` | Same |
| Hard fail: stale or failed read confusion | Any stale/failed read indistinguishable from valid empty -> `fail` | Same |
| Hard fail: holdout contamination | A dev pass requires a passing holdout report for the same country, wave and window with disjoint reference IDs. A boolean or split label alone cannot satisfy this gate. | Same |
