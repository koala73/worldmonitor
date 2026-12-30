# Search Console daily history

Updated 2026-12-29 by `scripts/seo-gsc-collect.mjs`. The rows live in `search.json`; this file is generated from it.

- Dates are Pacific Time, as Search Console reports them.
- A date with no row was not reported: no data, or not yet final. It is not a zero.
- Search covers AI Overviews and AI Mode together; Google does not split them.
- Google reports no position and no query for this scope, so there is no brand split.
- Measured from 2026-05-18, the first date Google reports; earlier days are not measured, not zero.
- These clicks and impressions are a subset of the web totals, not an addition to them.
- Discover cannot be totalled by property, so its daily rows count a search once per page shown.

## Series

| Series | First date | Last date | Days stored | Last refresh |
|---|---|---|---:|---|
| web | 2026-03-01 | 2026-12-27 | 302 | 2025-08-29 to 2026-12-28, 302 rows |
| webNonBrand | 2026-03-01 | 2026-12-27 | 302 | 2025-08-29 to 2026-12-28, 302 rows |
| webGenerativeAi | 2026-05-18 | 2026-12-27 | 224 | 2026-05-18 to 2026-12-28, 224 rows |
| discoverGenerativeAi | 2026-05-18 | 2026-12-27 | 224 | 2026-05-18 to 2026-12-28, 224 rows |

## By month

Sums of the stored days; Days is how many dates Google reported, so a month in progress or at the edge of retention is partial.

| Month | Days | Web impressions | Web clicks | Non-brand impressions | Non-brand clicks | AI impressions | AI clicks | AI share of web impressions | Discover AI impressions |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 2026-03 | 31 | 2192132 | 1442775 | 99989 | 36294 | n/a | n/a | n/a | n/a |
| 2026-04 | 30 | 561992 | 235906 | 124208 | 11755 | n/a | n/a | n/a | n/a |
| 2026-05 | 31 | 441246 | 166961 | 134625 | 9975 | 5897 | 746 | 3.3% | 0 |
| 2026-06 | 30 | 908510 | 127769 | 318938 | 6938 | 22918 | 1958 | 2.5% | 0 |
| 2026-07 | 31 | 369682 | 97645 | 146430 | 7442 | 50898 | 3303 | 13.8% | 0 |
| 2026-08 | 31 | 396317 | 148665 | 117038 | 7714 | 56067 | 4171 | 14.1% | 0 |
| 2026-09 | 30 | 341806 | 93852 | 134607 | 7937 | 75010 | 6724 | 21.9% | 0 |
| 2026-10 | 31 | 374722 | 65619 | 194923 | 7304 | 104682 | 6633 | 27.9% | 0 |
| 2026-11 | 30 | 843058 | 71285 | 514261 | 11082 | 187640 | 7727 | 22.3% | 0 |
| 2026-12 | 27 | 1029665 | 66089 | 612657 | 22069 | 262078 | 8313 | 25.5% | 0 |

AI columns before 2026-05 read n/a because Google did not measure them, not because they were zero. The AI share divides AI by web impressions over the same days: 2026-05-18 through 2026-12-27, the days both series have final data for.

## Pages shown in AI features, by month

### 2026-05 (2026-05-18 to 2026-05-31)

54 pages, 7108 impressions and 758 clicks summed over page rows.

| Page | Family | AI impressions | AI clicks |
|---|---|---:|---:|
| https://www.worldmonitor.app/ | homepage | 5162 | 682 |
| https://www.worldmonitor.app/docs/documentation | documentation | 368 | 16 |
| https://www.worldmonitor.app/pro | pricing | 236 | 15 |
| https://www.worldmonitor.app/blog/posts/osint-for-everyone-open-source-intelligence-democratized/ | blog | 158 | 8 |
| https://finance.worldmonitor.app/ | homepage | 147 | 11 |
| https://www.worldmonitor.app/blog/posts/what-is-worldmonitor-real-time-global-intelligence/ | blog | 138 | 2 |
| https://tech.worldmonitor.app/ | homepage | 125 | 5 |
| https://www.worldmonitor.app/blog/posts/build-on-worldmonitor-developer-api-open-source/ | blog | 98 | 5 |
| https://www.worldmonitor.app/blog/posts/track-global-conflicts-in-real-time/ | blog | 82 | 1 |
| https://www.worldmonitor.app/blog/ | blog | 78 | 0 |

### 2026-06 (2026-06-01 to 2026-06-30)

112 pages, 28421 impressions and 1995 clicks summed over page rows.

| Page | Family | AI impressions | AI clicks |
|---|---|---:|---:|
| https://www.worldmonitor.app/ | homepage | 20137 | 1644 |
| https://www.worldmonitor.app/docs/documentation | documentation | 1397 | 32 |
| https://www.worldmonitor.app/dashboard | dashboard | 1113 | 97 |
| https://www.worldmonitor.app/blog/posts/what-is-worldmonitor-real-time-global-intelligence/ | blog | 695 | 8 |
| https://www.worldmonitor.app/pro | pricing | 680 | 18 |
| https://www.worldmonitor.app/blog/posts/osint-for-everyone-open-source-intelligence-democratized/ | blog | 518 | 26 |
| https://www.worldmonitor.app/docs/getting-started | documentation | 302 | 16 |
| https://finance.worldmonitor.app/ | homepage | 275 | 7 |
| https://www.worldmonitor.app/blog/posts/track-global-conflicts-in-real-time/ | blog | 272 | 11 |
| https://www.worldmonitor.app/blog/posts/build-on-worldmonitor-developer-api-open-source/ | blog | 267 | 10 |

### 2026-07 (2026-07-01 to 2026-07-31)

243 pages, 58820 impressions and 3346 clicks summed over page rows.

| Page | Family | AI impressions | AI clicks |
|---|---|---:|---:|
| https://www.worldmonitor.app/ | homepage | 44978 | 2733 |
| https://www.worldmonitor.app/dashboard | dashboard | 4085 | 258 |
| https://www.worldmonitor.app/blog/posts/what-is-worldmonitor-real-time-global-intelligence/ | blog | 1183 | 15 |
| https://www.worldmonitor.app/blog/posts/osint-for-everyone-open-source-intelligence-democratized/ | blog | 1132 | 49 |
| https://www.worldmonitor.app/pro | pricing | 690 | 34 |
| https://www.worldmonitor.app/blog/posts/track-global-conflicts-in-real-time/ | blog | 670 | 22 |
| https://www.worldmonitor.app/docs/documentation | documentation | 598 | 10 |
| https://www.worldmonitor.app/docs/getting-started | documentation | 539 | 6 |
| https://www.worldmonitor.app/blog/ | blog | 367 | 6 |
| https://www.worldmonitor.app/blog/posts/live-webcams-from-geopolitical-hotspots/ | blog | 318 | 10 |

### 2026-08 (2026-08-01 to 2026-08-31)

385 pages, 64202 impressions and 4210 clicks summed over page rows.

| Page | Family | AI impressions | AI clicks |
|---|---|---:|---:|
| https://www.worldmonitor.app/ | homepage | 48882 | 3541 |
| https://www.worldmonitor.app/blog/posts/osint-for-everyone-open-source-intelligence-democratized/ | blog | 2068 | 102 |
| https://www.worldmonitor.app/blog/posts/what-is-worldmonitor-real-time-global-intelligence/ | blog | 1248 | 8 |
| https://www.worldmonitor.app/pro | pricing | 963 | 31 |
| https://www.worldmonitor.app/dashboard | dashboard | 943 | 63 |
| https://www.worldmonitor.app/blog/posts/track-global-conflicts-in-real-time/ | blog | 917 | 29 |
| https://www.worldmonitor.app/blog/posts/live-webcams-from-geopolitical-hotspots/ | blog | 540 | 22 |
| https://www.worldmonitor.app/docs/documentation | documentation | 529 | 14 |
| https://www.worldmonitor.app/blog/ | blog | 476 | 1 |
| https://www.worldmonitor.app/docs/getting-started | documentation | 457 | 9 |

### 2026-09 (2026-09-01 to 2026-09-30)

463 pages, 84915 impressions and 6774 clicks summed over page rows.

| Page | Family | AI impressions | AI clicks |
|---|---|---:|---:|
| https://www.worldmonitor.app/ | homepage | 61514 | 5259 |
| https://www.worldmonitor.app/blog/posts/osint-for-everyone-open-source-intelligence-democratized/ | blog | 3974 | 411 |
| https://www.worldmonitor.app/dashboard | dashboard | 2645 | 242 |
| https://www.worldmonitor.app/docs/about | documentation | 1010 | 73 |
| https://www.worldmonitor.app/blog/posts/track-global-conflicts-in-real-time/ | blog | 783 | 47 |
| https://worldmonitor.app/ | homepage | 728 | 142 |
| https://www.worldmonitor.app/docs/documentation | documentation | 666 | 8 |
| https://www.worldmonitor.app/blog/posts/what-is-worldmonitor-real-time-global-intelligence/ | blog | 658 | 10 |
| https://www.worldmonitor.app/blog/glossary/pentagon-pizza-index/ | blog | 525 | 3 |
| https://www.worldmonitor.app/blog/posts/satellite-imagery-orbital-surveillance/ | blog | 519 | 50 |

### 2026-10 (2026-10-01 to 2026-10-31)

459 pages, 118092 impressions and 6686 clicks summed over page rows.

| Page | Family | AI impressions | AI clicks |
|---|---|---:|---:|
| https://www.worldmonitor.app/ | homepage | 81516 | 5146 |
| https://www.worldmonitor.app/dashboard | dashboard | 4777 | 268 |
| https://www.worldmonitor.app/blog/glossary/pentagon-pizza-index/ | blog | 3789 | 71 |
| https://www.worldmonitor.app/blog/posts/osint-for-everyone-open-source-intelligence-democratized/ | blog | 3049 | 200 |
| https://www.worldmonitor.app/docs/documentation | documentation | 1547 | 8 |
| https://worldmonitor.app/ | homepage | 1421 | 240 |
| https://www.worldmonitor.app/blog/ | blog | 1253 | 7 |
| https://www.worldmonitor.app/blog/posts/best-global-conflict-trackers-2026/ | blog | 1038 | 34 |
| https://www.worldmonitor.app/blog/posts/what-is-worldmonitor-real-time-global-intelligence/ | blog | 1034 | 2 |
| https://www.worldmonitor.app/chokepoints/kerch-strait/ | chokepoints | 971 | 2 |

### 2026-11 (2026-11-01 to 2026-11-30)

525 pages, 199997 impressions and 7792 clicks summed over page rows.

| Page | Family | AI impressions | AI clicks |
|---|---|---:|---:|
| https://www.worldmonitor.app/ | homepage | 55471 | 4028 |
| https://www.worldmonitor.app/tools/fear-and-greed-index/ | tools | 30581 | 212 |
| https://www.worldmonitor.app/crises/ | crises | 26132 | 313 |
| https://www.worldmonitor.app/tools/internet-outages/ | tools | 16207 | 509 |
| https://www.worldmonitor.app/blog/glossary/pentagon-pizza-index/ | blog | 14253 | 332 |
| https://www.worldmonitor.app/dashboard | dashboard | 4872 | 450 |
| https://www.worldmonitor.app/tools/national-debt-clock/ | tools | 2914 | 62 |
| https://www.worldmonitor.app/blog/ | blog | 2460 | 7 |
| https://www.worldmonitor.app/blog/posts/osint-for-everyone-open-source-intelligence-democratized/ | blog | 2374 | 237 |
| https://www.worldmonitor.app/crises/myanmar-civil-war/ | crises | 2259 | 14 |
