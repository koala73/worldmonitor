# Changelog

All notable changes to World Monitor are documented here.

## [Unreleased]

### Fixed

- **Google Flights fares show again** (#13346). Since Google began withholding results from the relay's data-center address, every route returned no flights, in the Cmd+K Flights tab, the `search_flights` MCP tool and the CLI. A single route search now retries through the relay's configured residential proxy when Google withholds the page. The date search does not (it reads 31 pages): when every date is withheld it reports the provider as unavailable instead of listing no dates, and otherwise returns the dates it could read as partial results. Users without Pro who get no fares are now sent to Google Flights instead of seeing "provider temporarily unavailable".
- **Net insider selling reads `-$1.2M`, not `$-1.2M`**: the Insider Activity section of a stock report put the minus sign after the dollar sign whenever sales exceeded purchases.
- **Dates without a time no longer read a day early in the Americas**: a defense patent, the EU CISS reading in the Financial Stress panel and a tech event in search each carry a plain calendar day. The dashboard read it as midnight UTC and formatted it in the viewer's time zone, so west of UTC November 25 read "Nov 24". They now show the day the source states.
- **Live Event Pulse now prioritizes named locations in news headlines** (#13207). Reports of drone and missile strikes on Kyiv now light up Kyiv on the map. Military terms and publisher credits alone no longer trigger a flash.
- **Hotspot levels and scores no longer rise on a topic word alone** (#13207). Stories about US airstrikes on Cuba were raising the Pakistan–Afghanistan border, and any oil story raised Houston. Words such as "airstrike", "border", "oil" and "AI" now count only beside a keyword that belongs to the hotspot. The escalation scores in MCP and WM Analyst use the same rule and match whole words, so "Ukraine" no longer counts toward London ("uk").
- **Desktop and local-dev RSS proxies now send the per-host request headers** (#13133): feeds whose edges refuse the default Chrome User-Agent (BleepingComputer, Telegraph, CoinDesk, EIA, and the other hosts in the shared table) were answering 403 or stalling on the desktop digest-outage fallback and in `npm run dev`. Both proxies now apply `RSS_HOST_EXTRA_HEADERS`, and the desktop sidecar uses the shared Chrome 134 User-Agent.
- **Critical and High tags no longer vanish on light story pages of the brief magazine** (#13051): the tag's fill used `currentColor`, which the same rule had set to the page's paper colour, so its text, fill and border all matched the page and the tag showed as blank space. It is now filled with the page's ink colour. Dark story pages are unchanged.
- **Stock analysis shows analyst consensus, price targets, and fundamentals again** (#13015): Yahoo `quoteSummary` now authenticates with the same cookie-and-crumb method used by sector valuations. Failures are logged, and sustained empty analyst responses raise a warning. Composite ratings will begin incorporating fundamentals again once Yahoo analyst data returns.
- AI digest and per-event preference context now include selected market catalog tickers, with custom tickers first at the existing 20-ticker limit.

## [2.11.12] - 2026-12-27

### Added

- **`worldmonitor login`: the CLI signs in with your World Monitor account** (#12673, npm `worldmonitor` 0.2.3). `worldmonitor login` opens World Monitor sign-in in your browser over OAuth, the same way MCP clients such as Claude connect, and data commands then use that account. A free account covers the free-account tools, such as `markets`, `conflicts` and `news`, within the free daily allowance, so trying the CLI no longer needs a paid API key. The sign-in is saved to `~/.config/worldmonitor/credentials.json`, readable only by your user on macOS and Linux, renewed on its own, and sent only to the MCP endpoint you signed in to. `worldmonitor logout` revokes it. An API key still takes precedence. `--no-open` and `--port` let you sign in on a remote machine through `ssh -L`.
- **New price feed: Japan weekly retail fuel prices** (#12569): the fuel price panel adds a Japan row with national regular gasoline and diesel in US$/L, converted from the Agency for Natural Resources and Energy (ANRE) weekly service-station survey. The feed also stores high-octane and the prefecture and bureau averages in JPY per litre, and kerosene store and delivery prices in JPY per 18 litres, which the panel does not show. The survey is published under the Public Data License 1.0.
- **New price feed: Thailand Bangkok retail fuel prices** (#12061): the fuel price panel adds a Thailand row with the Gasohol 95 E10 and diesel prices in US$/L, converted from Bangkok retail reference prices in the Energy Policy and Planning Office (EPPO) daily price-structure workbook. The feed also stores the workbook's Gasohol 91, E20, E85, premium gasoline and B20 prices in THB per litre and the LPG price in THB per kilogram, which the panel does not show.
- **AI Data Centers map layer: Epoch AI Frontier campuses, every campus a circle sized by power** (free for everyone): the layer adds the AI campuses from Epoch AI's Frontier Data Centers dataset, and every campus now draws as a purple circle whose area follows its facility power on one shared scale, so the gigawatt campuses draw largest at every zoom instead of as same-size squares and count bubbles. A campus with no reported power is sized from its GPU count. The 3D globe draws the same circles; the SVG map draws them for campuses with at least 10,000 GPUs or H100 equivalents.
- **Cyber Incidents map layer** (#12333): marks each country where an organization was reported attacked in the last 7 days, with the victim, the attack type (data breach, ransomware, DDoS, intrusion), the dates and links to the source headlines. A seeder reads the victim from cyber headlines in the news digest every 30 minutes. A report that names no organization appears as one country-level marker. The layer is off by default and is drawn on the 2D WebGL map and the 3D globe.
- **Data Centers map layer: about 11,600 more data centers** (free for everyone): the AI Data Centers layer is now Data Centers. On the WebGL map it also draws about 11,600 more data centers, as circles on the same power scale as the AI campuses (IT power for these sites), so the gigawatt AI campuses still draw largest. They come from OpenStreetMap volunteers' map (ODbL, © OpenStreetMap contributors) merged with the PNNL Global Data Center Environmental Footprint dataset, whose locations and IT power are from 451 Research by S&P Global (CC BY 4.0, reprinted with permission of S&P Global). A popup shows the name and operator when mapped, IT power when the dataset has it, a link to the OpenStreetMap object, and the credit for each source. Coverage is uneven by country. The 660 KB data file loads in the background once the layer is on. The SVG map and 3D globe draw the AI campuses only.

### Changed

- **MCP server 1.64.0 removes the `start_upgrade` tool.** A refusal that a paid plan would answer now links the pricing page, which the user opens in a browser to pay, and a direct `start_upgrade` call returns `Unknown tool`. Refusals keep the `recommendedPlan` and `upgradeUrl` fields; `checkoutTool` is gone.
- **MCP discovery now groups seven operations under six existing tools.** Earlier names and arguments still work. Use `describe_tool` for complete field descriptions, operation-specific limits and output schemas.
- **The energy shock scenario is now a PRO feature**: `GET /api/intelligence/v1/compute-energy-shock` and the Shock Scenario widget in the country Energy section require a PRO plan. The scenario is the model the PRO country cost shock reports from, and it was readable without a plan. Calls without PRO access return `401` or `403`.

### Security

- **Desktop dependency updates** (#13065, #13070). The Linux app now uses GLib 0.22.11, which fixes RUSTSEC-2024-0429. The desktop lockfile also drops the unused `zbus` dependency and three unmaintained crates.
- **The Linux desktop app runs web content in WebKit's bubblewrap sandbox** (#12229). The AppImage and other Linux builds never enabled it, so a WebKit exploit ran with the user's full access. The app now turns it on when bubblewrap can create the namespaces it needs, and otherwise runs as before and records why in `desktop.log`. Setting `WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=1` keeps it off.
- **`worldmonitor web` no longer runs a dev server from a folder it finds by searching the current directory** (npm `worldmonitor` 0.2.3). The installed CLI walked up from the working directory and ran `npm run dev` in any folder whose `package.json` was named `world-monitor` next to a `vite.config.ts`, with the user's full environment, including `WORLDMONITOR_API_KEY`. It now starts a dev server only for the checkout the CLI itself runs from (`node cli/bin/worldmonitor.mjs web`) and opens the hosted dashboard everywhere else.

### Fixed

- **News panels retry once within a minute after two failed digest loads with no saved copy** (#13032): a cold visit whose digest request failed twice left the panels in an error state until the next 10-minute news refresh. The loader now schedules one jittered retry 30 to 60 seconds later, or sooner when the browser comes back online, and that single probe is allowed through the 5-minute digest breaker. A failed probe waits for the normal refresh. A saved or retained copy still skips this recovery.
- **Scheduled digests are no longer skipped when a run crosses the hour**: the digest job checked each user's hour as it reached them, so a run that started at 13:34 stopped sending to its 13:00 users at 14:00, and they got no digest that day. It now uses the hour the run started in.
- **News items dated slightly ahead no longer say "in 2,700 seconds"**: the server keeps stories whose feed clock runs up to an hour ahead, and `formatTime` counted the seconds until then. They now read "now".
- **Relative timestamps no longer say "60 minutes ago" or "24 hours ago"**: `formatTime` chose the unit before rounding, so an item from 59.5 minutes ago read "60 minutes ago" and one from 23.5 hours ago "24 hours ago". It now rounds first and moves to the next unit, so they read "1 hour ago" and "yesterday". The news coverage tooltip in the footer had the same fault and no longer says "from 60 min ago".
- **Airport closure alerts are no longer lost or repeated** (#12806): a NOTAM closure whose alert could not be queued was saved as already sent, and new closures past the first three in one run never alerted. A failed alert is now retried on the next run, closures past the third alert on later runs, and a closure that already alerted does not alert again while it stays open, even if its source fails to answer in between. One that ends and soon returns alerts again after a quiet period of 4 to 6 hours if it is still open. Aviation disruption alerts follow the same rules.
- **Saudi Civil Defense early warnings now produce alerts** (#12762): the relay's shared prompt labelled the National Early Warning Platform's fixed early-warning posts `info` in almost every pass, so the producer published nothing. The producer now recognises the early-warning and all-clear templates by their full fixed sentence (Arabic or English, only the place name varies): the warning publishes as `high` without calling the model, the all-clear is dropped, and free-text posts still go through the classifier.
- **The CLI tells you to pass an API key when a data command is refused** (#12672, npm `worldmonitor` 0.2.3). A keyless `worldmonitor markets` printed the MCP server's refusal, which said to sign in with OAuth and that a free account works. The CLI could not sign in with OAuth, so that advice could not be followed. The CLI now prints a short message that names the tool and how to sign in with `worldmonitor login` or pass a key, and lists the commands that work without one (`worldmonitor tools`, `worldmonitor call get_sources`). A rejected key prints the server's reason and lists where to check the key.
- **REST country parameter accepts both spellings** (#12657): the API names the country query parameter `countryCode` on the Resilience and Scorecard services and `country_code` on the others. A request using the other spelling got a 400 on camelCase routes and, worse, a 200 with an empty result on snake_case routes such as `get-country-port-activity`. The gateway now copies whichever spelling the caller sends to the other name, so every GET endpoint accepts either; when both are sent, each route reads its documented one.
- Following a country during signup now schedules free weekly updates to your verified email address. You can unsubscribe from the emails and keep your followed countries.
- New accounts see the first-day screen again, to follow a country or a beat. It no longer offers the daily brief trial, which opens 48 hours after signup. Choose **Continue with free account** to skip it.

## [2.11.11] - 2026-12-07

### Added

- **Cross-Modal Physical Verification methodology and MCP `verify_claim` physical mode docs** (#11761, #11762, #11763, #11764, #11766, #11767, #11814): documents `POST /api/news/v1/verify-claim-physical` (`15` req/`60 s` per client) and `verify_claim` (`include_physical: true` with optional `lat`, `lon`, `claimed_at_ms`, `media_urls`) across orbital STAC passes, NASA FIRMS thermal detections, UKMTO/NGA maritime warnings, aviation NOTAM/delay feeds, Cloudflare Radar country outages, and USGS/NRCan `M4.5+` seismology; explains read-only live canonical URL sighting lookups (`media:sighting:v1:url:<sha256>`, exact URL/hash sighting attachment, no remote HTTP fetches) versus input-supplied perceptual `dHash` (`<= 6` Hamming distance) grouping and `>= 24 h` recycle detection in `media-provenance` / replay, plus fail-closed `0.75` pinning calibrated on the synthetic `18`/`12` uploader-disjoint fixture set (`tests/fixtures/physical-verify/uploader-holdout.json`), the three-way Read Outcome invariant, `VerdictTrace` audits, `/verify` and breaking-alert badges (`src/services/physical-verdict-badge.ts`), and `scripts/replay-physical-verdicts.mjs`. [Methodology](https://www.worldmonitor.app/docs/methodology/physical-verification).

### Fixed

- **Desktop WM Analyst no longer fails with Error 404** (#12079): the desktop app streams Analyst and Widget Builder answers from the cloud instead of timing out after 3 seconds, and reports a timeout as 504 instead of 404.

## [2.11.10] - 2026-12-05

### Added

- **Media perspective panel** (#11538, #11534): compares how outlets cover one story and one country, and labels each headline's framing toward the subject country.
- **Live Strait of Hormuz monitor** (#11726, #11727, #11728, #11729, #11799): AIS metrics for the Hormuz and Bab el-Mandeb chokepoints, a Gulf of Oman ship-to-ship and Fujairah bypass map layer with click popups, `GetHormuzMonitor` and an MCP read, and bypass context in Energy Shock.
- **Investigations War Room** (#11599, #11611): pin, tripwire and vote actions, transient deep links, a Discovery Drops composer and tripwire alerts, with MCP, WebMCP and Analyst parity.
- **Analyst acts on the dashboard with risk-tiered actions and inline Undo** (#11628, #11553): replaces the opt-in dashboard toggle, and adds a persistent floating HUD and an in-place window.
- **Self-serve account data download and a product analytics opt-out** (#11777): both in Settings, with a Data requests section in the privacy policy.
- **Pro as a one-time 30-day pass** (#11785), so buyers in China can pay with WeChat Pay.
- **Dashboard tabs sync across devices** (#11403).
- **Server-generated intelligence findings on every alert channel** (#11690, #11702), including military surge and foreign presence findings.
- **Region-scoped intel timeline** (#11498), including UN M49 sub-regions and African regions.
- **Tech Monitor worldwide sweep** (#11781, #11773, #11804): hubs, labs, unicorns, cloud regions, AI regulation and AI research labs, with fuller coverage of Africa.
- **Physical sensor corroboration on /verify** (#11790, #11796): a corroboration matrix, a confidence-gated map pin and physical badges on the breaking banner.
- **New price feeds**: Saudi Arabia GASTAT monthly average food prices (#11598) and Peru Osinergmin distributor fuel prices (#11596).
- **7-day Pro digest trial for new free accounts** (#11597).
- **OAuth token revocation (RFC 7009)** (#11590) and Claude Enterprise Managed Auth for the MCP server (#11674).
- **Self-host build switches** for analytics, live media and map overrides (#11478).

### Changed

- **A shorter default first-visit dashboard** (#11588), and the mission picker opens as a first-visit prompt on desktop, mobile and campaign arrivals (#11552).
- **Headline translation is a Pro feature** (#11446). Climate News cards offer on-demand translation (#11086).
- **Webhooks enforce per-plan subscription and daily delivery caps** (#11801).
- **63 feeds read from the publishers' own RSS feeds and news sitemaps instead of Google News** (#11522, #11525).

### Fixed

- **Desktop builds install the bundled Node.js runtime through CI** instead of a repository download script (#11760).
- **Map tooltips, popups, chrome and basemap labels follow the reader's language** (#11730, #11724), and Turkish number and diacritic fixes (#11733, #11459).
- **Fewer false critical alerts** from idioms, multi-day recaps, running totals, live-blog headers and ongoing-conflict features (#11486, #11740, #11437, #11471, #11723), and alerts work on Safari before 16.4 (#11774).
- **Sign-in loads more reliably and names the likely blocker when it cannot** (#11782, #11813).
- **The dashboard no longer jumps while it loads** (#11716).
- **Xinhua's feed is no longer empty** (#11788).

## [2.11.9] - 2026-11-26

### Added

- **AppImage delta updates** (#5757, #11416): Linux AppImages embed `gh-releases-zsync` update information for the latest GitHub release, and each release publishes a `.zsync` next to each AppImage. AppImageUpdate, AppImageLauncher and similar tools can update World Monitor in place and download only the changed blocks. The desktop app's own updater is unchanged: it notifies and links the installer (#11408).

- **Travel risk assessment drafts through MCP** (#10451, MCP server 1.53.0, 104 tools): `prepare_travel_risk_assessment` drafts a travel risk assessment for 1 to 6 countries in travel order, with optional cities and dates, as Markdown and structured blocks in 9 sections (summary and rating, government advice, security, natural hazards, health, getting in and out, communications, empty analyst headings, and sources with capture time). Every finding names its source and date, and a source that cannot be read is marked unavailable with the reason instead of failing the draft. The new `travelRiskAssessment` plan flag limits it to Pro Business, API Business and Enterprise; other plans get `-32002` with `data.planFeature` before validation or metering. Trip details are kept out of logs, telemetry and cache keys. The `tools/list` description budget moves from 68 KiB to 70 KiB. Recipe `prepare-travel-risk-assessment`; [guide](https://www.worldmonitor.app/docs/travel-risk-assessment). In-app export is a later phase.

- **Strategic Water Levels: reservoir and lake levels from satellite lidar** (#10492, #10498, #10503, #10528; MCP `get_reservoir_levels` in #10526, MCP server 1.52.0, 103 tools): a daily seeder reads NASA ICESat-2 ATL13 water-surface heights through SlideRule Earth for 50 reservoirs and lakes that matter for hydropower, irrigation, shipping and transboundary water disputes, with ATL06 for Darbandikhan and Gibe III, which ATL13 covers poorly, and a backfill from October 2018. `GET /api/climate/v1/list-reservoir-levels` returns each one's latest level in metres above the EGM2008 geoid, the change since the previous pass and over 30, 90 and 365 days, the seasonal anomaly, the recorded range and a status such as `record_low` or `falling_fast`. The Strategic Water Levels panel, on by default in the Energy variant, sorts records and fast moves first and filters to All, Needs attention or Transboundary; the opt-in Water Levels map layer colours one dot per reservoir by status. MCP `get_reservoir_levels` filters by `country` (riparian countries included), `status` and `id`, adds 36 months of passes with `include_series`, and is included in the signed-in free allowance. Levels are not storage volumes, and NASA publishes each pass 50 to 70 days after it is measured. Against the Lake Mead gauge, 156 matched overpasses agree with an RMSE of 0.052 m after removing a 0.046 m datum offset. [Methodology](https://www.worldmonitor.app/docs/data-sources#strategic-water-levels).

### Changed

- **Disease alert level `v2`** (part of #11273): a headline that dates its outbreak to an earlier year than its publication ("Canada's 2025 measles outbreak offers a cautionary tale") stays WATCH instead of ALERT. The Disease Outbreaks payload now carries `alertLevelMethodologyVersion: "v2"`. [Methodology](https://www.worldmonitor.app/docs/methodology/disease-alert-level).

### Security

- **Self-hosted RSS proxy is no longer an open proxy**: in Docker mode (`LOCAL_API_MODE=docker`), the sidecar's `/api/rss-proxy` now enforces the hosted proxy's feed allowlist (`api/_rss-allowed-domain-match.js`) and default ports, and limits each client IP (`X-Real-IP`) to 300 requests a minute. In every mode it stops reading a feed past 5 MiB and runs at most 12 feed fetches at once, with up to 48 more waiting at most 10 seconds each; past that it answers 503. In Docker mode one client (an IPv4 address or IPv6 /64) may hold at most 6 of those fetches, and a fetch stops when its viewer disconnects. Before, nginx's injected local token let any caller who could reach the published port fetch any public host and port through the install and buffer unbounded responses in memory.

## [2.11.8] - 2026-11-04

### Added

- **Pro panels on self-hosted dashboards with your own desktop key** (#10137): a Pro or Pro Business subscriber enters their own desktop key in a self-hosted dashboard's Settings. The install checks it with `GET /api/desktop-key/status` and forwards that browser's Pro requests to World Monitor with the key, metered against the owner's desktop allowance (7,500 a day, 120 a minute). Each user enters their own key; no operator key unlocks every visitor. Operators turn the relay off with `WORLDMONITOR_SELFHOST_RELAY=off`. Tester keys now grant Pro only after the server accepts them, and a reload restores them from `GET /api/wm-session`.

- **Native (non-Docker) self-host installs** (#10124): `SRH_BIND_HOST` and `RELAY_BIND_HOST` bind the Redis REST proxy and the relay to one interface; the military-bases seeder's Lua scripts are in the proxy allowlist; `fetch-osm-bases.mjs` sends a User-Agent, which Overpass requires. `SELF_HOSTING.md` documents installing where the `@bufbuild/buf` install script refuses to run.

## [2.11.7] - 2026-11-01

### Added

- **Arabic spoken answers on MCP** (#9722): the seven tools with `response_mode: "spoken"` also accept `spoken_language: "ar"` and answer in Modern Standard Arabic. The Arabic wording comes from the same template data path as the English, so it speaks the same numbers, caveats and freshness, with identical `citations`, `stale` and `asOf`. Countries, chokepoints, risk levels, dimensions and categories are named in Arabic, numbers stay in Western digits, and data titles keep their published language. The envelope gains `language`. `spoken_language` is rejected with `-32602` without the spoken mode. Tool count unchanged.

- **Agents can report problems through MCP** (#8721, MCP server 1.48.0, 100 tools): the credential-free tool `report_issue` stores a bug, missing-capability, data-quality or security report for the maintainers, through the same validation, redaction, retry handling and fail-closed limits as `POST /api/feedback/v1/submit-report`. A Pro or API account whose entitlement check passes reports under its own budget of 30 per day; every other caller reports anonymously at 5 per hour per IP. Identity comes from the request, never the arguments. Arguments over 24 KB are refused before any feedback limit or storage call, and a security report points to the private advisory form. The published MCP Registry description now reads "on conflict" instead of "across conflict" so the tool count fits its 100-character limit.

- **Spoken response mode on seven analytical MCP tools** (#9722): `get_country_risk`, `get_world_brief`, `get_chokepoint_status`, `get_forecast_predictions`, `get_prediction_markets`, `get_media_perspective` and `get_resilience_indicators` accept `response_mode: "spoken"` and answer with 2-3 plain-language sentences for text-to-speech plus a `citations` array (source, title, URL, `asOf`, `stale`) instead of the full payload. Sentences are templated from the tool's structured fields (`api/mcp/spoken-narrators.ts`), never model-written, so every number spoken is in the data and the same data always reads the same way; stale snapshots, last-known-good briefs, old risk readings, partial media reads and failed upstream reads change the wording. The mode is advertised in each tool's `inputSchema` and as a `{spoken, citations}` branch of its `outputSchema`; other tools and unknown modes are rejected with `-32602`, `jmespath` projects the envelope, and `summary` cannot be combined with it. Tool count unchanged.

- **Webcam discovery and recent media through MCP** (#5704, MCP server 1.47.0, 99 tools): `find_webcams` reads the existing seeded viewport catalog; `get_webcam_media` resolves one selected camera through WebcamService with at most one Windy request. Results separate catalog freshness, capture time and URL resolution time, retain Windy attribution, and report unavailable media without a generic server error. Windy v3 player URLs now come from `player.<timespan>` and detail links from `urls.detail`. Media is recent visual context without guaranteed live conditions.

- **Sentinel-5P NO2 activity by country and cluster** (#9722, MCP server 1.46.0, 97 tools): `GET /api/economic/v1/get-no2-activity` serves the global NO2 activity dataset that `seed-no2-activity` publishes, validated through the shared contract at the Redis boundary and filtered by `country_code` (the country plus its clusters), `region_id` and `kind`. Each region carries the current 56-day window and its valid days, the baseline years, `changePercent`, `direction` and an `exclusion` from the closed vocabulary; `baseline_backfill_pending` is a first-class state while prior years are still being fetched. The response states `generatedAt`, `stale` (72 h, matching `/api/health`), the `methodVersion` that pins the method constants, and the Copernicus credit line. `unavailableReason` separates `NOT_COVERED` (a filter that names no registered region) from seed, contract and cache faults. The MCP tool `get_no2_activity` proxies the route at subscription access, weight 2, and takes country names and alpha-3 codes. The `tools/list` description budget moves from 64 KiB to 68 KiB.

- **Industrial activity (NO2) map layer and country brief line** (#9722): an opt-in deck.gl layer colors the 167 countries and 32 industrial clusters of the Sentinel-5P NO2 dataset by direction (strengthening, weakening, unchanged), with baseline-pending and excluded regions as their own states, a legend carrying the Copernicus credit, and a hover card with the change, window, valid days and exclusion. The country brief gains an Industrial Activity (NO2) section with the same states. Both read `GET /api/economic/v1/get-no2-activity`; the layer reads it only while on, never at bootstrap.

### Changed

- **Per-country subsea cable exposure in MCP** (#9722): `simulate_infrastructure_cascade` takes `countries` (up to 10) and returns `data.exposure` with each country's landing cables, distinct landing stations, the chokepoints those cables cross and the share each carries, and cables the cable-health monitor flags `FAULT` or `DEGRADED`. The MCP cable adapter now keeps route geometry, and a cable that lands inside the Red Sea and also on the Indian Ocean or Mediterranean side counts as crossing Bab el-Mandeb or Suez. Before this, `cut_cables_through` for `chokepoint:bab_el_mandeb` or `chokepoint:suez` reported that no cable crossed. No new tool.

- **Five-factor country scorecard REST routes are free** (#9742): `GET /api/scorecard/v1/get-five-factor-scorecard`, `get-bloc-scorecard` and `list-five-factor-scorecards` now return 200 for anonymous and free-account callers — removed from `ENDPOINT_ENTITLEMENTS` (`server/_shared/entitlement-check.ts`) and `PREMIUM_RPC_PATHS` (`src/shared/premium-paths.ts`), and from the widget agent's Pro-only exclusion list (`scripts/_widget-data-policy.cjs`), which now advertises the three routes to the anonymous widget session. The Country Deep Dive panel's five-factor scorecard section no longer shows a Pro lock or resubscribes on auth/entitlement changes; it always loads. The MCP tools `get_five_factor_scorecard` and `list_five_factor_scorecards` are unchanged and still require a WorldMonitor subscription — MCP tool calls authenticate separately from the REST API, and every other MCP data tool besides `get_sources` requires credentials by design (`tests/mcp-free-tier-subset.test.mjs`). Every other derived-analytics dataset in the [Pro Intelligence Suite](docs/pro-intelligence-suite.mdx) stays Pro-gated.

### Security

- **CLI escapes server text before printing it** (npm `worldmonitor` 0.2.2, #9743, #9753): `worldmonitor list` escapes control and bidirectional-override characters in route methods, paths and summaries, and the TUI live view strips control sequences from channel names and labels before writing the mpv banner to raw stdout. A cached live video id must be a bare 11-character YouTube id before it reaches a URL, label or the terminal. The TUI live catalog also gains LiveNOW from FOX (#9691).

## [2.11.6] - 2026-10-25

No changelog entries were recorded for this release.

## [2.11.5] - 2026-10-25

No changelog entries were recorded for this release.

## [2.11.4] - 2026-10-24

### Security

- **SDKs and CLI no longer send the API key to a redirect target** (npm `worldmonitor` 0.2.1, `worldmonitor-sdk` 0.1.2, gem `worldmonitor` 0.1.2, Go `sdk/go` v0.1.2). Go's `net/http`, Python's `urllib` and Node's `fetch` follow redirects and forward custom headers, so a 3xx from a configured endpoint passed `X-WorldMonitor-Key` (or the TUI's session token) to whatever host the `Location` named. Go (MCP and REST), Python (REST) and the CLI/TUI (MCP and REST) now refuse redirects and return the 3xx as an API error, as the Rust crate already did; Ruby's `Net::HTTP` never followed them. `worldmonitor list` still follows the spec URL's apex-to-www redirect but keeps the key only while the redirect stays on the original origin. The TUI also trims trailing slashes from its base URL without a backtracking regex. These releases also ship the Go, Python and Ruby changes since 0.1.1: keyless `get_sources` docs and the Ruby linear trailing-slash trim.

## [2.11.3] - 2026-10-23

### Changed

- **Fire detections summary key for the risk-scores and temporal-anomaly rebuilds** (#9509): `seed-fire-detections` now also publishes `wildfire:fires-summary:v1` (per Tier-1-country fire intensity rows, the pre-cap detection total and the FIRMS observation clock, with `seed-meta:wildfire:fires-summary`) beside the 2-5 MB canonical `wildfire:fires:v1`. The CII build and the temporal-anomalies rebuild read the summary (154 KB for 5,716 detections on 2026-10-21) instead of the canonical key, whose GET measured 1.3-2.1 s from a laptop against the 1.5 s Redis deadline; a timed-out read rejected the whole risk-scores build and failed the temporal content clock closed. The CII fire boost formula is unchanged; it now counts every detection of the fetch instead of the first 10,000 rows of the capped canonical array. While the summary is absent the readers recompute it from the canonical key. The `wildfiresSummary` health probe is softened until the seeder's first publish writes `seed-activated:wildfire:fires-summary`.

- **IOM DTM regions in MCP** (#9014): `get_displacement_data` takes `view: "regions"` and returns the latest survey round of each IOM Displacement Tracking Matrix operation in `dtmRegions`, with IDPs by cause, first-level region and region-to-region route, and IOM DTM attribution. It reads only the DTM snapshot and is stale after 48 hours or when the newest round is over 90 days old, matching `/api/health`. No new tool (#9357).

- **Internal displacement surges in cross-source signals** (#9014): IDMC Internal Displacement Updates now emit `CROSS_SOURCE_SIGNAL_TYPE_DISPLACEMENT_SURGE` for up to five countries whose last 30 days reach 5,000 people and three times their monthly average of the previous five months. `detectedAt` is the latest displacement date, because IDMC publishes a median of three weeks late. The CII formula is unchanged.

- **CII formula `v14`: hosting-location cyber data and a country's own military activity no longer score, worldwide** (2026-10-21). The cyber boost (up to 12) is removed: every cyber feed it read (AbuseIPDB, Feodo Tracker, URLhaus, C2Intel, OTX) places the abusive IP, C2 server or malware URL where it is hosted, not the country under attack, so it scored datacenter countries (Oct 20: US 129 rows, China 172, UK 40, against Ukraine 2 and none for Israel, Saudi Arabia or Yemen), and AbuseIPDB's 500 CRITICAL rows vanished whenever its blacklist call failed (cause not logged; the daily request cap is one possibility), moving the UK, France, Germany and the US by up to 12 points overnight. Security now counts only foreign military flights and vessels located in the country, at the v13 weight; own flights followed the operator anywhere in the world, so routine RAF and French training sorties kept the UK, France, Germany and the US at Security 95-100. The cyber seeder also keeps its last good 24h AbuseIPDB list when the blacklist call fails instead of publishing none, so the cyber panel and map stop flapping. `riskScores` health coverage now needs the conflict and news families (`minRecordCount` 2). On Oct 21 live inputs: UK 33 -> 20, France 43 -> 28, Germany 34 -> 20, US 33 -> 21; Saudi Arabia, Yemen, Israel and Syria unchanged; Ukraine, Russia and Iran lose only their hosting-location cyber points and at most two own-military points. `combinedScore` values fall for countries that hosted flagged infrastructure or flew their own aircraft; the risk-score cache key family moves to `risk:scores:sebuf:v14` and emitted `methodology_version` is now `v14`.

- **Cross-border movements and CII formula `v13`**: add separately dated UK daily arrivals and CBP monthly encounters beside UNHCR ODP reports, with source health, country/route API filters, an opt-in MCP movement view, and distinct death markers. Fresh source-confirmed arrival surges add five CII points once per explicitly named country. Stock, encounters, deaths, and stale reports do not trigger this boost. `combinedScore` can rise by five points. The risk-score cache key family moves to `risk:scores:sebuf:v13` and emitted `methodology_version` moves to `v13`. Additional route sources remain blocked by permission or access, so global coverage acceptance is incomplete.

- **CII formula `v12`: a country under attack keeps rising, and recovers once the strikes stop, worldwide** (2026-10-19).
  v11 counted strikes only through a 72h term inside Conflict, which carries 18%
  of the composite, so Saudi Arabia scored 54 on Oct 19 under repeated missile
  and drone strikes. Each country now carries a daily strike intensity: the
  larger of confirmed strikes from the Middle East strike feed (critical 4, high
  2, elevated 1, moderate 0.5; the relay keeps a 30-day per-country tally in
  `conflict:strike-pressure:v1`) and, worldwide while ACLED is dark, GDELT
  coverage of air, drone, missile and artillery strikes aimed at the country as
  a share of its coverage (a fourth counter in `gdelt:bulk:country-events:v1`;
  days stored before it are rebuilt from the archive). Strike pressure decays
  that with a three-day half-life and enters the composite as a floor (40 at
  pressure 5, rising 8 per doubling, to 70) and a boost of up to 10. The 72h
  strikeBoost leaves Conflict. Replayed on Oct 19: Saudi Arabia 53 -> 63, Yemen
  85 -> 89, Iran 71 -> 73, Russia 76 -> 79, Ukraine 70 -> 71, Israel 56 -> 57;
  calm countries are unchanged on every replayed date, and a country returns to
  its v11 level 10-14 days after its last strike. `combinedScore` values move up
  for struck countries and down slightly where only the old 72h term had
  counted; the risk-score cache key family moved to `risk:scores:sebuf:v12` and
  emitted `methodology_version` is now `v12`, so clients should re-baseline.

## [2.11.2] - 2026-10-20

No changelog entries were recorded for this release.

## [2.11.1] - 2026-10-19

### Changed

- **CII formula `v11`: a sustained crisis scores, and geo events follow real borders, worldwide** (2026-10-19).
  v10 scored GDELT conflict and protest coverage only against each country's own
  28-day median, so a month-long campaign raised its own norm and read as calm
  (Saudi Arabia's Conflict term was 0 on Oct 19). Each GDELT term is now the
  larger of that escalation and a sustained level, the conflict- or
  protest-coded share of the country's articles over the last seven complete
  days, which is 0 at the noise floor every country carries (14% conflict, 2%
  protest) and needs at least 200 articles. The shared GDELT cap rises from 50
  to 70. Replayed to Oct 19: Yemen Conflict 68, Saudi Arabia 41, Israel 25; the
  US, GB and China stay at 0. Separately, fires, GPS jamming, earthquakes,
  climate anomalies, strikes and military flights and vessels are now placed by
  point-in-polygon against Natural Earth 1:50m borders instead of overlapping
  bounding boxes, which had put Jizan in Yemen, Bahrain in Saudi Arabia, Kuwait
  City in Iraq and Baltic GPS jamming in Russia and had dropped Hawaii and
  Alaska. Strike events carry their `countryCode`. `combinedScore` values move
  both ways; the risk-score cache key family moved to `risk:scores:sebuf:v11`
  and emitted `methodology_version` is now `v11`, so clients should re-baseline.

- **CII formula `v10`: GDELT escalation stands in for ACLED in Conflict and Unrest** (2026-10-19).
  Without ACLED access the ACLED event terms were 0 for every country, so the
  October 2026 Riyadh strikes and France's nationwide riots never reached the
  index. While the ACLED API returns no events, Conflict and Unrest each add a
  term of up to 50 points scored from GDELT material-conflict and protest
  coverage against each country's own 28-day median, so heavily covered
  countries such as the US and GB do not score on ordinary news days. New
  standalone health dataset `gdeltCountryEvents` (`gdelt:bulk:country-events:v1`).
  `combinedScore` values rise for countries in an escalation; the risk-score
  cache key family moved to `risk:scores:sebuf:v10` and emitted
  `methodology_version` is now `v10`, so clients should re-baseline.

- **CII formula `v9`: news counts for every country a headline names** (2026-10-19).
  Top stories in `news:insights:v1` now carry `countryCodes`, and the CII
  information component credits each tracked country in it instead of only the
  first country named, so "Iran-backed Houthis warn of long conflict after Riyadh
  airport attack" now counts for Saudi Arabia and Yemen as well as Iran. The relay
  threat summary credits every named country when no attack target is found.
  `get_news_intelligence` returns `countryCodes` and its `country` filter matches
  any of them. The risk-score cache key family moved to `risk:scores:sebuf:v9`
  and emitted `methodology_version` is now `v9`, so clients should re-baseline.

## [2.11.0] - 2026-10-16

### Changed

- **Forecast `projections` no longer returned** (2026-10-07; #8967).
  `GET /api/forecast/v1/get-forecasts`, the `forecast:predictions:v2` payload, and
  the `get_forecast_predictions` and `get_forecast_case` MCP tools no longer
  return `projections` (`h24`, `d7`, `d30`) on a forecast. The values were
  unscored editorial curves, not probabilities, and four of five domains broke
  the probability law (a 30-day value below the 24-hour value for the same
  event). `Forecast.projections` (field 17) stays in the v1 proto and OpenAPI as
  deprecated and is no longer populated, effective immediately by the
  2026-10-07 decision, with no deprecation window. **Migration:** read
  `probability` with `timeHorizon`; no per-horizon value replaces it. Horizon
  scoring (#7075) is unchanged: the seeder still computes the values and keeps
  them in its internal history, where the outcome ledger grades each
  point-in-time horizon contract.

- **YouTube channel live detection is retired** (#8167; #5503). It scraped
  youtube.com channel pages through a residential proxy, which #5503 flagged as
  a YouTube Terms of Service violation. On
  `GET /api/aviation/v1/get-youtube-live-stream-info`, a channel-only query now
  returns error `channel_live_detection_retired` without contacting YouTube;
  `isLive` is always `false` and `hlsUrl` is always empty. The `channel` query
  field and the `isLive` and `hlsUrl` response fields are deprecated and kept
  for v1 wire compatibility; the operation itself is not deprecated.
  `GET /api/youtube/live?channel=` now returns HTTP 410 with
  `{"error":"channel_live_detection_retired"}`, cacheable for one day;
  `?videoId=` still returns the video's oEmbed title and channel name.
  **Migration:** pass `video_id` (`videoId` on `/api/youtube/live`) to name a
  video. There is no replacement for channel live detection; Live News and Live
  Webcams play verified streams listed in `src/config/live-video-sources.ts`.

### Security

- **`GET /api/telegram-feed` now requires a dashboard session credential and is no longer publicly cacheable** (#7039). The route served Telegram post bodies to any Origin-less caller (`curl` / server-to-server) and advertised `public, s-maxage=120`, the same hole #6654 closed on `/api/x-feed`. It now runs `validateApiKey` (not `forceKey` — the anonymous `wms_` session is the intended credential) and returns `private, max-age=30` with `Vary` on the credential headers. The route is additionally rate-limited to 60 requests/min/IP, so a freely-minted `wms_` token cannot drive unbounded bulk extraction; the panel falls back to its last good payload instead of blanking when a refresh fails, replacing the `stale-if-error` buffer the public cache used to provide.

## [2.10.0] - 2026-08-13

Versions 2.6.5 to 2.8.0 were never tagged, so the work they shipped is listed here under 2.10.0, the first tagged release that contains it.

### Added

- **Pro Business tier ($49.99/month · $499/year, #5604)** — a commercial-license plan between Pro and the API plans, covering client work, internal tools and reporting. Dashboard data export (CSV, JSON, and a new PDF report) is now an entitlement of the plans that carry data export — Pro Business, both API plans, and Enterprise — instead of being open to every visitor; the export control stays visible and explains what unlocks it. Dashboard tabs are capped when a tab is created (3 Free / 10 Pro / 25 Pro Business) and existing tabs are never pruned. MCP + SDK daily quotas are now plan-driven (50/day on Pro, 250/day on Pro Business). `/pro` moves to a five-plan grid with a personal/commercial axis and an Enterprise band. Pro and Pro Business are separate products, so a Pro subscriber upgrades by cancelling in the billing portal and starting the Pro Business checkout — the app walks through both steps.

- **Global inflation (all countries)** — the Consumer Prices panel gains a **World** tab surfacing IMF WEO official annual CPI inflation for every reporting economy (~195 countries), sorted highest-first, leading with year-over-year period-average inflation and an end-of-period secondary column, plus a country filter and severity colour bands. Reuses the already-hydrated `imfMacro` bootstrap bundle (no new network). Discoverable via CMD+K — typing "inflation", "global inflation", or "inflation by country" lands directly on the tab through the new `panel:consumer-prices@world` deep-link command.

- **Unified OpenAPI bundle** — `docs/api/worldmonitor.openapi.yaml` is now emitted alongside per-service specs, merging every WorldMonitor RPC into a single OpenAPI 3.1 document (190 operations). Powered by sebuf v0.11.1's origin-level bundle support ([SebastienMelki/sebuf#158](https://github.com/SebastienMelki/sebuf/issues/158)). Bumps `SEBUF_VERSION` in the Makefile from v0.7.0 to v0.11.1 — rerun `make install-plugins` after pulling.

- **Route Explorer**: standalone full-screen modal (CMD+K) for planning shipments between any two countries. Includes Current/Alternatives/Land/Impact tabs, keyboard-first navigation, URL state sharing, strategic-product trade data, dependency flags, and free-tier blur with public route highlight (#2980, #2982, #2994, #2996, #2997, #2998)

- US Treasury customs revenue in Trade Policy panel with monthly data, FYTD year-over-year comparison, and revenue spike highlighting (#1663)

- Security advisories gold standard migration: Railway cron seed fetches 24 government RSS feeds hourly, Vercel reads Redis only (#1637)

- CMD+K full panel coverage: all 55 panels now searchable (was 31), including AI forecasts, correlation panels, webcams, displacement, security advisories (#1656)

- Chokepoint transit intelligence with 3 free data sources: IMF PortWatch (vessel transit counts), CorridorRisk (risk intelligence), AISStream (24h crossing counter) (#1560)

- 13 monitored chokepoints (was 6): added Cape of Good Hope, Gibraltar, Bosporus Strait (absorbs Dardanelles), Korea, Dover, Kerch, Lombok (#1560, #1572)

- Expandable chokepoint cards with TradingView lightweight-charts 180-day time-series (tanker vs cargo) (#1560)

- Real-time transit counting with enter+dwell+exit crossing detection, 30min cooldown (#1560)

- PortWatch, CorridorRisk, and transit seed loops on Railway relay (#1560)

- R2 trace storage for forecast debugging with Cloudflare API upload (#1655)

### Changed

- **Corporate intelligence is live; `get-company-enrichment` and
  `list-company-signals` are no longer deprecated** (#5695). Both
  `/api/intelligence/v1/get-company-enrichment` and
  `/api/intelligence/v1/list-company-signals` previously returned an empty stub
  (disabled in #3777 because the old domain-slug attribution heuristic
  fabricated company intelligence — issues #3754/#3755). They now aggregate real
  data behind authoritative SEC ticker→CIK resolution: EDGAR identity and recent
  filings, Finnhub market profile and earnings surprises, and recent news
  mentions. A company that does not resolve in the SEC registry returns an empty
  envelope with `sources: []` rather than a guess. Verified lookup keys are
  `ticker` and `name` — a `name` resolves solely when it identifies exactly one
  filer. The legacy `domain` request field remains deprecated for v1 wire
  compatibility and returns the same empty, non-attributing stub as before.
  Legacy response fields `github`, `techStack`, `hackerNewsMentions`, and
  `company.founded` likewise remain deprecated and empty.
  **Added:** `market`, `earningsSurprises`, `newsMentions`, `company.cik`,
  `company.ticker`, filing `url`/`items` on enrichment; `cik` on signals (empty
  CIK distinguishes "no such company" from "resolved but quiet"); a `ticker`
  query param on both. Two new endpoints ship alongside:
  `/api/intelligence/v1/search-sec-filings` (EDGAR full-text search) and
  `/api/intelligence/v1/list-material-events` (market-wide 8-K material-event
  stream). All four are exposed through the new `get_company_intelligence` MCP
  tool. Earnings surprises remain enrichment facts; they are not emitted as
  time-ordered signals because Finnhub's `period` is a fiscal period end, not an
  authoritative report timestamp.

- **CII formula `v8`** — fixed dead UCDP conflict-floor attribution. The server
  scorer read non-existent `intensity_level` / `type_of_violence` fields from the
  cached `conflict:ucdp-events:v1` feed (whose rows actually carry `violenceType`,
  `deathsBest`, and `dateStart`), so UCDP never applied its war (floor 70) / minor
  (floor 50) score floor and never counted toward `/api/health.riskScores`
  realtime signal coverage. UCDP is now classified per country over a 2-year
  trailing window (war when total deaths > 1000 or event count > 100; minor when
  event count > 10), matching the frontend `deriveUcdpClassifications` heuristic.
  The health coverage metric's conflict family is now satisfied by EITHER the
  ACLED API path OR UCDP, so a thin/empty ACLED window no longer flips health to
  `COVERAGE_PARTIAL` while UCDP is healthy. `combinedScore` values rise for active
  UCDP conflict countries (e.g. UA/PK/MX gain a war floor); the risk-score cache
  key family moved to `risk:scores:sebuf:v8` and emitted `methodology_version` is
  now `v8`, so clients should re-baseline.

- **CII formula `v7`** — score attribution now changes for the second
  gap-closure batch. Coordinate attribution resolves three-way bbox overlaps
  before pairwise border rules, so Punggye-ri maps to KP instead of CN and
  Lublin maps to PL instead of UA; the seed mirror uses the same resolver.
  Targeted probes also cover Lhasa, Gaziantep, Kermanshah, Quetta/Islamabad,
  Dammam, Tabuk, Ruili, Belogorsk, north Hokkaido, and Amman. Climate anomaly
  boosts now cover the producer-emitted `Europe`, `East Asia`, and
  `Latin America` zones, restoring KP/KR/JP/PL/DE/FR/GB/VE coverage, and future
  unknown zones can fall back through anomaly coordinates when available.
  `combinedScore` values may shift for affected records, the risk-score cache
  key family moved to `risk:scores:sebuf:v7`, and emitted
  `methodology_version` is now `v7`; clients should re-baseline. Remaining
  coordinate attribution is still a rectangular approximation, not full
  point-in-polygon border geometry.

- **CII formula `v6`** — score attribution now changes as one batch for country
  text, coordinate, and climate anomaly inputs. The seed and server country
  resolvers now agree on token/phrase matching, Rio Grande US/MX border
  segments, the western Korean DMZ, RU/UA, IN/PK, CN/RU, and RU/JP bbox
  overlaps; `north korean` maps to KP and `taiwanese` maps to TW while bare
  `korean` remains ambiguous. Climate anomalies now feed the emitted producer
  zones (`Ukraine`, `California`, `Amazon`, `Taiwan Strait`, `Caribbean`, etc.)
  into CII and translate enum severities into the numeric climate boost scale.
  `combinedScore` values may shift for affected records, the risk-score cache
  key family moved to `risk:scores:sebuf:v6`, and emitted
  `methodology_version` is now `v6`; clients should re-baseline.

- **CII formula `v5`** — `dynamicScore` is now a signed movement delta in the
  range `-100..100`, derived from a valid CII snapshot from approximately 24
  hours earlier. Positive values mean rising risk, negative values mean falling
  risk, and `0` means stable or no valid prior snapshot. The browser fallback
  trend deadband now matches the server rule (`> 1` / `< -1`, an effective
  two-point threshold for whole-point scores). `combinedScore` coefficients are
  unchanged, the risk-score cache key family moved to `risk:scores:sebuf:v5`,
  and emitted `methodology_version` is now `v5`; clients that previously treated
  `dynamicScore` as a non-negative live score should re-baseline.

- **CII methodology `v4`** — country attribution and source inputs were tightened
  for the Composite Instability Index. Text attribution now uses token
  exact-match / phrase matching, known bounding-box overlaps route through
  explicit heuristics, the earthquake seed uses the USGS 4.5-week
  (`4.5_week`) feed, and sanctions scoring reads the full country-count map.
  Client impact: `combinedScore` values may shift for affected countries, the
  risk-score cache key family moved to `risk:scores:sebuf:v4`, and emitted
  `methodology_version` is now `v4`.

- **CII formula `v3`** — conflict event activity now uses log-scaled calibration before the final component cap, preserving distance between moderate and extreme event volumes. The browser CII path now matches the server displacement log-ramp instead of the old `+4/+8` tiers, and browser news-alert pressure is no longer amplified by per-country `eventMultiplier`. Public `combinedScore` values may shift and `methodology_version` is bumped `v2` → `v3`; clients pinned on it should re-baseline. See `docs/methodology/cii-risk-scores.mdx` (#2457, methodology portions of #3726).

- **CII weights source of truth (#3789, foundation for #2457)** — `baselineRisk` and `eventMultiplier` now come from one shared coefficient table used by both server-side risk scoring and frontend client-side CII rendering. The previous 7-country frontend/server drift was resolved to the published server/API values for AF, EG, IQ, JP, KR, LB and QA. Server/API values were unchanged by this refactor — the v3 `methodology_version` bump above is from the calibration changes, not this source-of-truth move.

- **CII formula `v2`** — the Composite Instability Index `Security` component now scores military flights, military vessels and aviation disruptions in addition to GPS jamming (previously GPS-jamming-only — issue #3738). The composite blend gains `newsUrgencyBoost`, `earthquakeBoost`, `sanctionsBoost` and an AIS-disruption boost; `cyberBoost`/`fireBoost` are now severity-weighted. Public `combinedScore` values shift accordingly and `methodology_version` is bumped `v1` → `v2` — clients pinned on it should re-baseline. See `docs/methodology/cii-risk-scores.mdx` (#3864).

- **Sebuf API migration (#3207)** — scenario + supply-chain endpoints migrated to the typed sebuf contract. RPC URLs now derive from method names; the five renamed v1 URLs remain live as thin aliases so existing integrations keep working:
  - `/api/scenario/v1/run` → `/api/scenario/v1/run-scenario`
  - `/api/scenario/v1/status` → `/api/scenario/v1/get-scenario-status`
  - `/api/scenario/v1/templates` → `/api/scenario/v1/list-scenario-templates`
  - `/api/supply-chain/v1/country-products` → `/api/supply-chain/v1/get-country-products`
  - `/api/supply-chain/v1/multi-sector-cost-shock` → `/api/supply-chain/v1/get-multi-sector-cost-shock`

  Aliases will retire at the next v1→v2 break ([#3282](https://github.com/koala73/worldmonitor/issues/3282)).

- `POST /api/scenario/v1/run-scenario` now returns `200 OK` instead of the pre-migration `202 Accepted` on successful enqueue. sebuf's HTTP annotations don't support per-RPC status codes. Branch on response body `status === "pending"` instead of `response.status === 202`. `statusUrl` is preserved.

### Fixed

- Trade Policy panel WTO gate changed from panel-wide to per-tab, so Revenue tab works on desktop without WTO API key (#1663)

- Conflict-intel seed succeeds without ACLED credentials by accepting empty events when humanitarian/PizzINT data is available (#1651)

- Seed-forecasts crash from top-level @aws-sdk/client-s3 import resolved with lazy dynamic import (#1654)

- Bootstrap desktop timeouts restored (5s/8s) while keeping aggressive web timeouts (1.2s/1.8s) (#1653)

- Service worker navigation reverted to NetworkOnly to prevent stale HTML caching on deploy (#1653)

- Railway seed watch paths fixed for 5 services (seed-insights, seed-unrest-events, seed-prediction-markets, seed-infra, seed-gpsjam)

- PortWatch ArcGIS URL, field names, and chokepoint name mappings (#1572)

### Security

- CDN-Cache-Control header now only set for trusted origins (worldmonitor.app, Vercel previews, Tauri); no-origin server-side requests always reach the edge function so `validateApiKey` can run, closing a potential cache-bypass path for external scrapers

- **Shipping v2 webhook tenant isolation (#3242)** — `POST /api/v2/shipping/webhooks` (register) and `GET /api/v2/shipping/webhooks` (list) now enforce `validateApiKey(req, { forceKey: true })`, matching the sibling `[subscriberId]{,/[action]}` routes and the documented contract in `docs/api-shipping-v2.mdx`. Without this gate, a Clerk-authenticated pro user with no API key would fall through `callerFingerprint()` to the shared `'anon'` bucket and see/overwrite webhooks owned by other `'anon'`-bucket tenants.

## [2.6.1] - 2026-03-11

### Highlights

- **Blog Platform** — Astro-powered blog at /blog with 16 SEO-optimized posts, OG images, and site footer (#1401, #1405, #1409)
- **Country Intelligence** — country facts section with right-click context menu (#1400)
- **Satellite Imagery Overhaul** — globe-native rendering, outline-only polygons, CSP fixes (#1381, #1385, #1376)

### Added

- Astro blog at /blog with 16 SEO posts and build integration (#1401, #1403)
- Blog redesign to match /pro page design system (#1405)
- Blog SEO, OG images, favicon fix, and site footer (#1409)
- Country facts section and right-click context menu for intel panel (#1400)
- Satellite imagery panel enabled in orbital surveillance layer (#1375)
- Globe-native satellite imagery, removed sidebar panel (#1381)
- Layer search filter with synonym support (#1369)
- Close buttons on panels and Add Panel block (#1354)
- Enterprise contact form endpoint (#1365)
- Commodity and happy variants shown on all header versions (#1407)

### Fixed

- NOTAM closures merged into Aviation layer (#1408)
- Intel deep dive layout reordered, duplicate headlines removed (#1404)
- Satellite imagery outline-only polygons to eliminate alpha stacking blue tint (#1385)
- Enterprise form hardened with mandatory fields and lead qualification (#1382)
- Country intel silently dismisses when geocode cannot identify a country (#1383)
- Globe hit targets enlarged for small marker types (#1378)
- Imagery panel hidden for existing users and viewport refetch deadlock (#1377)
- CSP violations for satellite preview images (#1376)
- Safari TypeError filtering and Sentry noise patterns (#1380)
- Swedish locale 'avbruten' TypeError variant filtered (#1402)
- Satellite imagery STAC backend fix, merged into Orbital Surveillance (#1364)
- Aviation "Computed" source replaced with specific labels, reduced cache TTLs (#1374)
- Close button and hover-pause on all marker tooltips (#1371)
- Invalid 'satelliteImagery' removed from LAYER_SYNONYMS (#1370)
- Risk scores seeding gap and seed-meta key mismatch (#1366)
- Consistent LIVE header pattern across news and webcams panels (#1367)
- Globe null guards in path accessor callbacks (#1372)
- Node_modules guard in pre-push hook, pinned Node 22 (#1368)
- Typecheck CI workflow: removed paths-ignore, added push trigger (#1373)
- Theme toggle removed from header (#1407)

## [2.6.0] - 2026-03-09

### Highlights

- **Orbital Surveillance** — real-time satellite tracking layer with TLE propagation (#1278)
- **Premium Finance Suite** — stock analysis tools for Pro tier (#1268)
- **Self-hosted Basemap** — migrated from CARTO to PMTiles on Cloudflare R2 (#1064)
- **GPS Jamming v2** — migrated from gpsjam.org to Wingbits API with H3 hexagons (#1240)
- **Military Flights Overhaul** — centralized via Redis seed + edge handler with OpenSky/Wingbits fallbacks (#1263, #1274, #1275, #1276)
- **Pro Waitlist & Landing Page** — referral system, Turnstile CAPTCHA, 21-language localization (#1140, #1187)
- **Server-side AI Classification** — batch headline classification moves from client to server (#1195)
- **Commodity Variant** — new app variant focused on commodities with relevant panels & layers (#1040, #1100)
- **Health Check System** — comprehensive health endpoint with auto seed-meta freshness tracking (#1091, #1127, #1128)

### Added

- Orbital surveillance layer with real-time satellite tracking via satellite.js (#1278, #1281)
- Premium finance stock analysis suite for Pro tier (#1268)
- GPS jamming migration to Wingbits API with H3 hex grid (#1240)
- Commodity app variant with dedicated panels and map layers (#1040, #1100)
- Pro waitlist landing page with referral system and Turnstile CAPTCHA (#1140)
- Pro landing page localization — 21 languages (#1187)
- Pro page repositioning toward markets, macro & geopolitics (#1261)
- Referral invite banner when visiting via `?ref=` link (#1232)
- Server-side batch AI classification for news headlines (#1195)
- Self-hosted PMTiles basemap on Cloudflare R2, replacing CARTO (#1064)
- Per-provider map theme selector (#1101)
- Globe visual preset setting (Earth / Cosmos) with texture selection (#1090, #1076)
- Comprehensive health check endpoint for UptimeRobot (#1091)
- Auto seed-meta freshness tracking for all RPC handlers (#1127)
- Submarine cables expanded to 86 via TeleGeography API (#1224)
- Pak-Afghan conflict zone and country boundary override system (#1150)
- Sudan and Myanmar conflict zone polygon improvements (#1216)
- Iran events: 28 new location coords, 48h TTL (#1251)
- Tech HQs in Ireland data (#1244)
- BIS data seed job (#1131)
- CoinPaprika fallback for crypto/stablecoin data (#1092)
- Rudaw TV live stream and RSS feed (#1117)
- Dubai and Riyadh added to default airport watchlist (#1144)
- Cmd+K: 16 missing layer toggles (#1289), "See all commands" link with category list (#1270)
- UTM attribution tags on all outbound links (#1233)
- Performance warning dialog replaces hard layer limit (#1088)
- Unified error/retry UX with muted styling and countdown (#1115)
- Settings reorganized into collapsible groups (#1110)
- Reset Layout button with tooltip (#1267, #1250)
- Markdown lint in pre-push hook (#1166)

### Changed

- Military flights centralized via Redis seed + edge handler pattern (#1263)
- Military flights seed with OpenSky anonymous fallback + Wingbits fallback (#1274, #1275)
- Theater posture computed directly in relay instead of pinging Vercel RPC (#1259)
- Countries GeoJSON served from R2 CDN (#1164)
- Consolidated duplicated market data lists into shared JSON configs (#1212)
- Eliminate all frontend external API calls — enforce gold standard pattern (#1217)
- WB indicators seeded on Railway, never called from frontend (#1159, #1157)
- Temporal baseline for news + fires moved to server-side (#1194)
- Panel creation guarded by variant config (#1221)
- Panel tab styles unified to underline pattern across all panels (#1106, #1182, #1190, #1192)
- Reduce default map layers (#1141)
- Share dialog dismissals persist across subdomains via cookies (#1286)
- Country-wide conflict zones use actual country geometry (#1245)
- Aviation seed interval reduced to 1h (#1258)
- Replace curl with native Node.js HTTP CONNECT tunnel in seeds (#1287)
- Seed scripts use `_seed-utils.mjs` shared configs from `scripts/shared/` (#1231, #1234)

### Fixed

- **Rate Limiting**: prioritize `cf-connecting-ip` over `x-real-ip` for correct per-user rate limiting behind CF proxy (#1241)
- **Security**: harden cache keys against injection and hash collision (#1103), per-endpoint rate limits for summarize endpoints (#1161)
- **Map**: prevent ghost layers rendering without a toggle (#1264), DeckGL layer toggles getting stuck (#1248), auto-fallback to OpenFreeMap on basemap failure (#1109), CORS fallback for Carto basemap (#1142), use CORS-enabled R2 URL for PMTiles in Tauri (#1119), CII Instability layer disabled in 3D mode (#1292)
- **Layout**: reconcile ultrawide zones when map is hidden (#1246), keep settings button visible on scaled desktop widths (#1249), exit fullscreen before switching variants (#1253), apply map-hidden layout class on initial load (#1087), preserve panel column position across refresh (#1170, #1108, #1112)
- **Panels**: event delegation to survive setContent debounce (#1203), guard RPC response array access with optional chaining (#1174), clear stuck error headers and sanitize error messages (#1175), lazy panel race conditions + server feed gaps (#1113), Tech Readiness panel loading on full variant (#1208), Strategic Risk panel button listeners (#1214), World Clock green home row (#1202), Airline Intelligence CSS grid layouts (#1197)
- **Pro/Turnstile**: explicit rendering to fix widget race condition (#1189), invisible widget support (#1215), CSP allow Turnstile (#1155), handle `already_registered` state (#1183), reset on enterprise form error (#1222), registration feedback and referral code gen (#1229, #1228), no-cache header for /pro (#1179), correct API endpoint path (#1177), www redirect loop fix (#1198, #1201)
- **SEO**: comprehensive improvements for /pro and main pages (#1271)
- **Railway**: remove custom railpack.json install step causing ENOENT builds (#1296, #1290, #1288)
- **Aviation**: correct cancellation rate calculation and add 12 airports (#1209), unify NOTAM status logic (#1225)
- **Sentry**: triage 26 issues, fix 3 bugs, add 29 noise filters (#1173, #1098)
- **Health**: treat missing seed-meta as stale (#1128), resolve BIS credit and theater posture warnings (#1124), add WB seed loop (#1239), UCDP auth handling (#1252)
- **Country Brief**: formatting, duplication, and news cap fixes (#1219), prevent modal stuck on geocode failure (#1134)
- **Economic**: guard BIS and spending data against undefined (#1162, #1169)
- **Webcams**: detect blocked YouTube embeds on web (#1107), use iframe load event fallback (#1123), MTV Lebanon as live stream (#1122)
- **Desktop**: recover stranded routing fixes and unified error UX (#1160), DRY debounce, error handling, retry cap (#1084), debounce cache writes, batch secret push, lazy panels (#1077)
- **PWA**: bump SW nuke key to v2 for CF-cached 404s (#1081), one-time SW nuke on first visit (#1079)
- **Performance**: only show layer warning when adding layers, not removing (#1265), reduce unnecessary Vercel edge invocations (#1176)
- **i18n**: sync all 20 locales to en.json — zero drift (#1104), correct indentation for geocode error keys (#1147)
- **Insights**: graceful exit, LKG fallback, swap to Gemini 2.5 Flash (#1153, #1154)
- **Seeds**: prevent API quota burn and respect rate limits (#1167), gracefully skip write when validation fails (#1089), seed-meta tracking for all bootstrap keys (#1163, #1138)

## [2.5.25] - 2026-03-04

### Changed

- **Supply Chain v2** — bump chokepoints & minerals cache keys to v2; add `aisDisruptions` field to `ChokepointInfo` (proto, OpenAPI, generated types, handler, UI panel); rename Malacca Strait → Strait of Malacca; reduce chokepoint Redis TTL from 15 min to 5 min; expand description to always show warning + AIS disruption counts; remove Nickel & Copper from critical minerals data (focus on export-controlled minerals); slice top producers to 3; use full FRED series names for shipping indices; add `daily` cache tier (86400s) and move minerals route to it; align client-side circuit breaker TTLs with server TTLs; fix upstream-unavailable banner to only show when no data is present; register supply-chain routes in Vite dev server plugin
- **Cache migration**: old `supply_chain:chokepoints:v1` and `supply_chain:minerals:v1` Redis keys are no longer read by any consumer — they will expire via TTL with no action required

## [2.5.24] - 2026-03-03

### Highlights

- **UCDP conflict data** — integrated Uppsala Conflict Data Program for historical & ongoing armed conflict tracking (#760)
- **Country brief sharing** — maximize mode, shareable URLs, native browser share button, expanded sections (#743, #854)
- **Unified Vercel deployment** — consolidated 4 separate deployments into 1 via runtime variant detection (#756)
- **CDN performance overhaul** — POST→GET conversion, per-domain edge functions, tiered bootstrap for ~46% egress reduction (#753, #795, #838)
- **Security hardening** — CSP script hashes replace unsafe-inline, crypto.randomUUID() for IDs, XSS-safe i18n, Finnhub token header (#781, #844, #861, #744)
- **i18n expansion** — French support with Live TV channels, hardcoded English strings replaced with translation keys (#794, #851, #839)

### Added

- UCDP (Uppsala Conflict Data Program) integration for armed conflict tracking (#760)
- Iran & Strait of Hormuz conflict zones, upgraded Ukraine polygon (#731)
- 100 Iran war events seeded with expanded geocoder (#792)
- Country brief maximize mode, shareable URLs, expanded sections & i18n (#743)
- Native browser share button for country briefs (#854)
- French i18n support with French Live TV channels (#851)
- Geo-restricted live channel support, restored WELT (#765)
- Manage Channels UX — toggle from grid + show all channels (#745)
- Command palette: disambiguate Map vs Panel commands, split country into map/brief (#736)
- Command palette: rotating contextual tips replace static empty state (#737)
- Download App button for web users with dropdown (#734, #735)
- Reset layout button to restore default panel sizes and order (#801)
- System status moved into settings (#735)
- Vercel cron to pre-warm AviationStack cache (#776)
- Runtime variant detection — consolidate 4 Vercel deployments into 1 (#756)
- CJS syntax check in pre-push hook (#769)

### Fixed

- **Security**: XSS — wrap `t()` calls in `escapeHtml()` (#861), use `crypto.randomUUID()` instead of `Math.random()` for ID generation (#844), move Finnhub API key from query string to `X-Finnhub-Token` header (#744)
- **i18n**: replace hardcoded English strings with translation keys (#839), i18n improvements (#794)
- **Market**: parse comma-separated query params and align Railway cache keys (#856), Railway market data cron + complete missing tech feed categories (#850), Yahoo relay fallback + RSS digest relay for blocked feeds (#835), tech UNAVAILABLE feeds + Yahoo batch early-exit + sector heatmap gate (#810)
- **Aviation**: move AviationStack fetching to Railway relay, reduce to 40 airports (#858)
- **UI**: cancel pending debounced calls on component destroy (#848), guard async operations against stale DOM references (#843)
- **Sentry**: guard stale DOM refs, audio.play() compat, add 16 noise filters (#855)
- **Relay**: exponential backoff for failing RSS feeds (#853), deduplicate UCDP constants crashing Railway container (#766)
- **API**: remove `[domain]` catch-all that intercepted all RPC routes (#753 regression) (#785), pageSize bounds validation on research handlers (#819), return 405 for wrong HTTP method (#757), pagination cursor for cyber threats (#754)
- **Conflict**: bump Iran events cache-bust to v7 (#724)
- **OREF**: prevent LLM translation cache from poisoning Hebrew→English pipeline (#733), strip translation labels from World Brief input (#768)
- **Military**: harden USNI fleet report ship name regex (#805)
- **Sidecar**: add required params to ACLED API key validation probe (#804)
- **Macro**: replace hardcoded BTC mining thresholds with Mayer Multiple (#750)
- **Cyber**: reduce GeoIP per-IP timeout from 3s to 1.5s (#748)
- **CSP**: restore unsafe-inline for Vercel bot-challenge pages (#788), add missing script hash and finance variant (#798)
- **Runtime**: route all /api/* calls through CDN edge instead of direct Vercel (#780)
- **Desktop**: detect Linux node target from host arch (#742), harden Windows installer update path + map resize (#739), close update toast after clicking download (#738), only open valid http(s) links externally (#723)
- **Webcams**: replace dead Tel Aviv live stream (#732), replace stale Jerusalem feed (#849)
- Story header uses full domain WORLDMONITOR.APP (#799)
- Open variant nav links in same window instead of new tab (#721)
- Suppress map renders during resize drag (#728)
- Append deduction panel to DOM after async import resolves (#764)
- Deduplicate stale-while-revalidate background fetches in CircuitBreaker (#793)
- CORS fallback, rate-limit bump, RSS proxy allowlist (#814)
- Unavailable stream error messages updated (#759)

### Performance

- Tier slow/fast bootstrap data for ~46% CDN egress reduction (#838)
- Convert POST RPCs to GET for CDN caching (#795)
- Split monolithic edge function into per-domain functions (#753)
- Increase CDN cache TTLs + add stale-if-error across edge functions (#777)
- Bump CDN cache TTLs for oref-alerts and youtube/live (#791)
- Skip wasted direct fetch for Vercel-blocked domains in RSS proxy (#815)

### Security

- Replace CSP unsafe-inline with script hashes and add trust signals (#781)
- Expand Permissions-Policy and tighten CSP connect-src (#779)

### Changed

- Extend support for larger screens (#740)
- Green download button + retire sliding popup (#747)
- Extract shared relay helper into `_relay.js` (#782)
- Consolidate `SummarizeArticleResponse` status fields (#813)
- Consolidate `declare const process` into shared `env.d.ts` (#752)
- Deduplicate `clampInt` into `server/_shared/constants`
- Add error logging for network errors in error mapper (#746)
- Redis error logging + reduced timeouts for edge functions (#749)

---

## [2.5.21] - 2026-03-01

### Highlights

- **Iran Attacks map layer** — conflict events with severity badges, related event popups, and CII integration (#511, #527, #547, #549)
- **Telegram Intel panel** — 27 curated OSINT channels via MTProto relay (#550)
- **OREF Israel Sirens** — real-time alerts with Hebrew→English translation and 24h history bootstrap (#545, #556, #582)
- **GPS/GNSS jamming layer** — detection overlay with CII integration (#570)
- **Day/night terminator** — solar terminator overlay on map (#529)
- **Breaking news alert banner** — audio alerts for critical/high RSS items with cooldown bypass (#508, #516, #533)
- **AviationStack integration** — global airport delays for 128 airports with NOTAM closure detection (#552, #581, #583)
- **Strategic risk score** — theater posture + breaking news wired into scoring algorithm (#584)

### Added

- Iran Attacks map layer with conflict event popups, severity badges, and priority rendering (#511, #527, #549)
- Telegram Intel panel with curated OSINT channel list (#550, #600)
- OREF Israel Sirens panel with Hebrew-to-English translation (#545, #556)
- OREF 24h history bootstrap on relay startup (#582)
- GPS/GNSS jamming detection map layer + CII integration (#570)
- Day/night solar terminator overlay (#529)
- Breaking news active alert banner with audio for critical/high items (#508)
- AviationStack integration for non-US airports + NOTAM closure detection (#552, #581, #583)
- RT (Russia Today) HLS livestream + RSS feeds (#585, #586)
- Iran webcams tab with 4 feeds (#569, #572, #601)
- CBC News optional live channel (#502)
- Strategic risk score wired to theater posture + breaking news (#584)
- CII scoring: security advisories, Iran strikes, OREF sirens, GPS jamming (#547, #559, #570, #579)
- Country brief + CII signal coverage expansion (#611)
- Server-side military bases with 125K+ entries + rate limiting (#496)
- AVIATIONSTACK_API key in desktop settings (#553)
- Iran events seed script and latest data (#575)

### Fixed

- **Aviation**: stale IndexedDB cache invalidation + reduced CDN TTL (#607), broken lock replaced with direct cache + cancellation tiers (#591), query all airports instead of rotating batch (#557), NOTAM routing through Railway relay (#599), always show all monitored airports (#603)
- **Telegram**: AUTH_KEY_DUPLICATED fixes — latch to stop retry spam (#543), 60s startup delay (#587), graceful shutdown + poll guard (#562), ESM import path fixes (#537, #542), missing relay auth headers (#590)
- **Relay**: Polymarket OOM prevention — circuit breaker + concurrency limiter (#519), request deduplication (#513), queue backpressure + response slicing (#593), cache stampede fix (#592), kill switch (#523); smart quotes crash (#563); graceful shutdown (#562, #565); curl for OREF (#546, #567, #571); maxBuffer ENOBUFS (#609); rsshub.app blocked (#526); ERR_HTTP_HEADERS_SENT guard (#509); Telegram memory cleanup (#531)
- **Live news**: 7 stale YouTube fallback IDs replaced (#535, #538), broken Europe channel handles (#541), eNCA handle + VTC NOW removal + CTI News (#604), RT HLS recovery (#610), YouTube proxy auth alignment (#554, #555), residential proxy + gzip for detection (#551)
- **Breaking news**: critical alerts bypass cooldown (#516), keyword gaps filled (#517, #521), fake pubDate filter (#517), SESSION_START gate removed (#533)
- **Threat classifier**: military/conflict keyword gaps + news-to-conflict bridge (#514), Groq 429 stagger (#520)
- **Geo**: tokenization-based matching to prevent false positives (#503), 60+ missing locations in hub index (#528)
- **Iran**: CDN cache-bust pipeline v4 (#524, #532, #544), read-only handler (#518), Gulf misattribution via bbox disambiguation (#532)
- **CII**: Gulf country strike misattribution (#564), compound escalation for military action (#548)
- **Bootstrap**: 401/429 rate limiting fix (#512), hydration cache + polling hardening (#504)
- **Sentry**: guard YT player methods + GM/InvalidState noise (#602), Android OEM WebView bridge injection (#510), setView invalid preset (#580), beforeSend null-filename leak (#561)
- Rate limiting raised to 300 req/min sliding window (#515)
- Vercel preview origin regex generalized + bases cache key (#506)
- Cross-env for Windows-compatible npm scripts (#499)
- Download banner repositioned to bottom-right (#536)
- Stale/expired Polymarket markets filtered (#507)
- Cyber GeoIP centroid fallback jitter made deterministic (#498)
- Cache-control headers hardened for polymarket and rss-proxy (#613)

### Performance

- Server-side military base fetches: debounce + static edge cache tier (#497)
- RSS: refresh interval raised to 10min, cache TTL to 20min (#612)
- Polymarket cache TTL raised to 10 minutes (#568)

### Changed

- Stripped 61 debug console.log calls from 20 service files (#501)
- Bumped version to 2.5.21 (#605)

---

## [2.5.20] - 2026-02-27

### Added

- **Edge caching**: Complete Cloudflare edge cache tier coverage with degraded-response policy (#484)
- **Edge caching**: Cloudflare edge caching for proxy.worldmonitor.app (#478) and api.worldmonitor.app (#471)
- **Edge caching**: Tiered edge Cache-Control aligned to upstream TTLs (#474)
- **API migration**: Convert 52 API endpoints from POST to GET for edge caching (#468)
- **Gateway**: Configurable VITE_WS_API_URL + harden POST-to-GET shim (#480)
- **Cache**: Negative-result caching for cachedFetchJson (#466)
- **Security advisories**: New panel with government travel alerts (#460)
- **Settings**: Redesign settings window with VS Code-style sidebar layout (#461)

### Fixed

- **Commodities panel**: Was showing stocks instead of commodities — circuit breaker SWR returned stale data from a different call when cacheTtlMs=0 (#483)
- **Analytics**: Use greedy regex in PostHog ingest rewrites (#481)
- **Sentry**: Add noise filters for 4 unresolved issues (#479)
- **Gateway**: Convert stale POST requests to GET for backwards compat (#477)
- **Desktop**: Enable click-to-play YouTube embeds + CISA feed fixes (#476)
- **Tech variant**: Use rss() for CISA feed, drop build from pre-push hook (#475)
- **Security advisories**: Route feeds through RSS proxy to avoid CORS blocks (#473)
- **API routing**: Move 5 path-param endpoints to query params for Vercel routing (#472)
- **Beta**: Eagerly load T5-small model when beta mode is enabled
- **Scripts**: Handle escaped apostrophes in feed name regex (#455)
- **Wingbits**: Add 5-minute backoff on /v1/flights failures (#459)
- **Ollama**: Strip thinking tokens, raise max_tokens, fix panel summary cache (#456)
- **RSS/HLS**: RSS feed repairs, HLS native playback, summarization cache fix (#452)

### Performance

- **AIS proxy**: Increase AIS snapshot edge TTL from 2s to 10s (#482)

---

## [2.5.10] - 2026-02-26

### Fixed

- **Yahoo Finance rate-limit UX**: Show "rate limited — retrying shortly" instead of generic "Failed to load" on Markets, ETF, Commodities, and Sector panels when Yahoo returns 429 (#407)
- **Sequential Yahoo calls**: Replace `Promise.all` with staggered batching in commodity quotes, ETF flows, and macro signals to prevent 429 rate limiting (#406)
- **Sector heatmap Yahoo fallback**: Sector data now loads via Yahoo Finance when `FINNHUB_API_KEY` is missing (#406)
- **Finnhub-to-Yahoo fallback**: Market quotes route Finnhub symbols through Yahoo when API key is not configured (#407)
- **ETF early-exit on rate limit**: Skip retry loop and show rate-limit message immediately instead of waiting 60s (#407)
- **Sidecar auth resilience**: 401-retry with token refresh for stale sidecar tokens after restart; `diagFetch` auth helper for settings window diagnostics (#407)
- **Verbose toggle persistence**: Write verbose state to writable data directory instead of read-only app bundle on macOS (#407)
- **AI summary verbosity**: Tighten prompts to 2 sentences / 60 words max with `max_tokens` reduced from 150 to 100 (#404)
- **Settings modal title**: Rename from "PANELS" to "SETTINGS" across all 17 locales (#403)
- **Sentry noise filters**: CSS.escape() for news ID selectors, player.destroy guard, 11 new ignoreErrors patterns, blob: URL extension frame filter (#402)

---

## [2.5.6] - 2026-02-23

### Added

- **Greek (Ελληνικά) locale** — full translation of all 1,397 i18n keys (#256)
- **Nigeria RSS feeds** — 5 new sources: Premium Times, Vanguard, Channels TV, Daily Trust, ThisDay Live
- **Greek locale feeds** — Naftemporiki, in.gr, iefimerida.gr for Greek-language news coverage
- **Brasil Paralelo source** — Brazilian news with RSS feed and source tier (#260)

### Performance

- **AIS relay optimization** — backpressure queue with configurable watermarks, spatial indexing for chokepoint detection (O(chokepoints) vs O(chokepoints × vessels)), pre-serialized + pre-gzipped snapshot cache eliminating per-request JSON.stringify + gzip CPU (#266)

### Fixed

- **Vietnam flag country code** — corrected flag emoji in language selector (#245)
- **Sentry noise filters** — added patterns for SW FetchEvent, PostHog ingest; enabled SW POST method for PostHog analytics (#246)
- **Service Worker same-origin routing** — restricted SW route patterns to same-origin only, preventing cross-origin fetch interception (#247, #251)
- **Social preview bot allowlisting** — whitelisted Twitterbot, facebookexternalhit, and other crawlers on OG image assets (#251)
- **Windows CORS for Tauri** — allow `http://` origin from `tauri.localhost` for Windows desktop builds (#262)
- **Linux AppImage GLib crash** — fix GLib symbol mismatch on newer distros by bundling compatible libraries (#263)

---

## [2.5.2] - 2026-02-21

### Fixed

- **QuotaExceededError handling** — detect storage quota exhaustion and stop further writes to localStorage/IndexedDB instead of silently failing; shared `markStorageQuotaExceeded()` flag across persistent-cache and utility storage
- **deck.gl null.getProjection crash** — wrap `setProps()` calls in try/catch to survive map mid-teardown races in debounced/RAF callbacks
- **MapLibre "Style is not done loading"** — guard `setFilter()` in mousemove/mouseout handlers during theme switches
- **YouTube invalid video ID** — validate video ID format (`/^[\w-]{10,12}$/`) before passing to IFrame Player constructor
- **Vercel build skip on empty SHA** — guard `ignoreCommand` against unset `VERCEL_GIT_PREVIOUS_SHA` (first deploy, force deploy) which caused `git diff` to fail and cancel builds
- **Sentry noise filters** — added 7 patterns: iOS readonly property, SW FetchEvent, toLowerCase/trim/indexOf injections, QuotaExceededError

---

## [2.5.1] - 2026-02-20

### Performance

- **Batch FRED API requests** — frontend now sends a single request with comma-separated series IDs instead of 7 parallel edge function invocations, eliminating Vercel 25s timeouts
- **Parallel UCDP page fetches** — replaced sequential loop with Promise.all for up to 12 pages, cutting fetch time from ~96s worst-case to ~8s
- **Bot protection middleware** — blocks known social-media crawlers from hitting API routes, reducing unnecessary edge function invocations
- **Extended API cache TTLs** — country-intel 12h→24h, GDELT 2h→4h, nuclear 12h→24h; Vercel ignoreCommand skips non-code deploys

### Fixed

- **Partial UCDP cache poisoning** — failed page fetches no longer silently produce incomplete results cached for 6h; partial results get 10-min TTL in both Redis and memory, with `partial: true` flag propagated to CDN cache headers
- **FRED upstream error masking** — single-series failures now return 502 instead of empty 200; batch mode surfaces per-series errors and returns 502 when all fail
- **Sentry `Load failed` filter** — widened regex from `^TypeError: Load failed$` to `^TypeError: Load failed( \(.*\))?$` to catch host-suffixed variants (e.g., gamma-api.polymarket.com)
- **Tooltip XSS hardening** — replaced `rawHtml()` with `safeHtml()` allowlist sanitizer for panel info tooltips
- **UCDP country endpoint** — added missing HTTP method guards (OPTIONS/GET)
- **Middleware exact path matching** — social preview bot allowlist uses `Set.has()` instead of `startsWith()` prefix matching

### Changed

- FRED batch API supports up to 15 comma-separated series IDs with deduplication
- Missing FRED API key returns 200 with `X-Data-Status: skipped-no-api-key` header instead of silent empty response
- LAYER_TO_SOURCE config extracted from duplicate inline mappings into shared constant

---

## [2.5.0] - 2026-02-20

### Highlights

**Local LLM Support (Ollama / LM Studio)** — Run AI summarization entirely on your own hardware with zero cloud dependency. The desktop app auto-discovers models from any OpenAI-compatible local inference server (Ollama, LM Studio, llama.cpp, vLLM) and populates a selection dropdown. A 4-tier fallback chain ensures summaries always generate: Local LLM → Groq → OpenRouter → browser-side T5. Combined with the Tauri desktop app, this enables fully air-gapped intelligence analysis where no data leaves your machine.

### Added

- **Ollama / LM Studio integration** — local AI summarization via OpenAI-compatible `/v1/chat/completions` endpoint with automatic model discovery, embedding model filtering, and fallback to manual text input
- **4-tier summarization fallback chain** — Ollama (local) → Groq (cloud) → OpenRouter (cloud) → Transformers.js T5 (browser), each with 5-second timeout before silently advancing to the next
- **Shared summarization handler factory** — all three API tiers use identical logic for headline deduplication (Jaccard >0.6), variant-aware prompting, language-aware output, and Redis caching (`summary:v3:{mode}:{variant}:{lang}:{hash}`)
- **Settings window with 3 tabs** — dedicated **LLMs** tab (Ollama endpoint/model, Groq, OpenRouter), **API Keys** tab (12+ data source credentials), and **Debug & Logs** tab (traffic log, verbose mode, log file access). Each tab runs an independent verification pipeline
- **Consolidated keychain vault** — all desktop secrets stored as a single JSON blob in one OS keychain entry (`secrets-vault`), reducing macOS Keychain authorization prompts from 20+ to exactly 1 on app startup. One-time auto-migration from individual entries with cleanup
- **Cross-window secret synchronization** — saving credentials in the Settings window immediately syncs to the main dashboard via `localStorage` broadcast, with no app restart needed
- **API key verification pipeline** — each credential is validated against its provider's actual API endpoint. Network errors (timeouts, DNS failures) soft-pass to prevent transient failures from blocking key storage; only explicit 401/403 marks a key invalid
- **Plaintext URL inputs** — endpoint URLs (Ollama API, relay URLs, model names) display as readable text instead of masked password dots in Settings
- **5 new defense/intel RSS feeds** — Military Times, Task & Purpose, USNI News, Oryx OSINT, UK Ministry of Defence
- **Koeberg nuclear power plant** — added to the nuclear facilities map layer (the only commercial reactor in Africa, Cape Town, South Africa)
- **Privacy & Offline Architecture** documentation — README now details the three privacy levels: full cloud, desktop with cloud APIs, and air-gapped local with Ollama
- **AI Summarization Chain** documentation — README includes provider fallback flow diagram and detailed explanation of headline deduplication, variant-aware prompting, and cross-user cache deduplication

### Changed

- AI fallback chain now starts with Ollama (local) before cloud providers
- Feature toggles increased from 14 to 15 (added AI/Ollama)
- Desktop architecture uses consolidated vault instead of per-key keychain entries
- README expanded with ~85 lines of new content covering local LLM support, privacy architecture, summarization chain internals, and desktop readiness framework

### Fixed

- URL and model fields in Settings display as plaintext instead of masked password dots
- OpenAI-compatible endpoint flow hardened for Ollama/LM Studio response format differences (thinking tokens, missing `choices` array edge cases)
- Sentry null guard for `getProjection()` crash with 6 additional noise filters
- PathLayer cache cleared on layer toggle-off to prevent stale WebGL buffer rendering

---

## [2.4.1] - 2026-02-19

### Fixed

- **Map PathLayer cache**: Clear PathLayer on toggle-off to prevent stale WebGL buffers
- **Sentry noise**: Null guard for `getProjection()` crash and 6 additional noise filters
- **Markdown docs**: Resolve lint errors in documentation files

---

## [2.4.0] - 2026-02-19

### Added

- **Live Webcams Panel**: 2x2 grid of live YouTube webcam feeds from global hotspots with region filters (Middle East, Europe, Asia-Pacific, Americas), grid/single view toggle, idle detection, and full i18n support (#111)
- **Linux download**: added `.AppImage` option to download banner

### Changed

- **Mobile detection**: use viewport width only for mobile detection; touch-capable notebooks (e.g. ROG Flow X13) now get desktop layout (#113)
- **Webcam feeds**: curated Tel Aviv, Mecca, LA, Miami; replaced dead Tokyo feed; diverse ALL grid with Jerusalem, Tehran, Kyiv, Washington

### Fixed

- **Le Monde RSS**: English feed URL updated (`/en/rss/full.xml` → `/en/rss/une.xml`) to fix 404
- **Workbox precache**: added `html` to `globPatterns` so `navigateFallback` works for offline PWA
- **Panel ordering**: one-time migration ensures Live Webcams follows Live News for existing users
- **Mobile popups**: improved sheet/touch/controls layout (#109)
- **Intelligence alerts**: disabled on mobile to reduce noise (#110)
- **RSS proxy**: added 8 missing domains to allowlist
- **HTML tags**: repaired malformed tags in panel template literals
- **ML worker**: wrapped `unloadModel()` in try/catch to prevent unhandled timeout rejections
- **YouTube player**: optional chaining on `playVideo?.()` / `pauseVideo?.()` for initialization race
- **Panel drag**: guarded `.closest()` on non-Element event targets
- **Beta mode**: resolved race condition and timeout failures
- **Sentry noise**: added filters for Firefox `too much recursion`, maplibre `_layers`/`id`/`type` null crashes

## [2.3.9] - 2026-02-18

### Added

- **Full internationalization (14 locales)**: English, French, German, Spanish, Italian, Polish, Portuguese, Dutch, Swedish, Russian, Arabic, Chinese Simplified, Japanese — each with 1100+ translated keys
- **RTL support**: Arabic locale with `dir="rtl"`, dedicated RTL CSS overrides, regional language code normalization (e.g. `ar-SA` correctly triggers RTL)
- **Language switcher**: in-app locale picker with flag icons, persists to localStorage
- **i18n infrastructure**: i18next with browser language detection and English fallback
- **Community discussion widget**: floating pill linking to GitHub Discussions with delayed appearance and permanent dismiss
- **Linux AppImage**: added `ubuntu-22.04` to CI build matrix with webkit2gtk/appindicator dependencies
- **NHK World and Nikkei Asia**: added RSS feeds for Japan news coverage
- **Intelligence Findings badge toggle**: option to disable the findings badge in the UI

### Changed

- **Zero hardcoded English**: all UI text routed through `t()` — panels, modals, tooltips, popups, map legends, alert templates, signal descriptions
- **Trending proper-noun detection**: improved mid-sentence capitalization heuristic with all-caps fallback when ML classifier is unavailable
- **Stopword suppression**: added missing English stopwords to trending keyword filter

### Fixed

- **Dead UTC clock**: removed `#timeDisplay` element that permanently displayed `--:--:-- UTC`
- **Community widget duplicates**: added DOM idempotency guard preventing duplicate widgets on repeated news refresh cycles
- **Settings help text**: suppressed raw i18n key paths rendering when translation is missing
- **Intelligence Findings badge**: fixed toggle state and listener lifecycle
- **Context menu styles**: restored intel-findings context menu styles
- **CSS theme variables**: defined missing `--panel-bg` and `--panel-border` variables

## [2.3.8] - 2026-02-17

### Added

- **Finance variant**: Added a dedicated market-first variant (`finance.worldmonitor.app`) with finance/trading-focused feeds, panels, and map defaults
- **Finance desktop profile**: Added finance-specific desktop config and build profile for Tauri packaging

### Changed

- **Variant feed loading**: `loadNews` now enumerates categories dynamically and stages category fetches with bounded concurrency across variants
- **Feed resilience**: Replaced direct MarketWatch RSS usage in finance/full/tech paths with Google News-backed fallback queries
- **Classification pressure controls**: Tightened AI classification budgets for tech/full and tuned per-feed caps to reduce startup burst pressure
- **Timeline behavior**: Wired timeline filtering consistently across map and news panels
- **AI summarization defaults**: Switched OpenRouter summarization to auto-routed free-tier model selection

### Fixed

- **Finance panel parity**: Kept data-rich panels while adding news panels for finance instead of removing core data surfaces
- **Desktop finance map parity**: Finance variant now runs first-class Deck.GL map/layer behavior on desktop runtime
- **Polymarket fallback**: Added one-time direct connectivity probe and memoized fallback to prevent repeated `ERR_CONNECTION_RESET` storms
- **FRED fallback behavior**: Missing `FRED_API_KEY` now returns graceful empty payloads instead of repeated hard 500s
- **Preview CSP tooling**: Allowed `https://vercel.live` script in CSP so Vercel preview feedback injection is not blocked
- **Trending quality**: Suppressed noisy generic finance terms in keyword spike detection
- **Mobile UX**: Hidden desktop download prompt on mobile devices

## [2.3.7] - 2026-02-16

### Added

- **Full light mode theme**: Complete light/dark theme system with CSS custom properties, ThemeManager module, FOUC prevention, and `getCSSColor()` utility for theme-aware inline styles
- **Theme-aware maps and charts**: Deck.GL basemap, overlay layers, and CountryTimeline charts respond to theme changes in real time
- **Dark/light mode header toggle**: Sun/moon icon in the header bar for quick theme switching, replacing the duplicate UTC clock
- **Desktop update checker**: Architecture-aware download links for macOS (ARM/Intel) and Windows
- **Node.js bundled in Tauri installer**: Sidecar no longer requires system Node.js
- **Markdown linting**: Added markdownlint config and CI workflow

### Changed

- **Panels modal**: Reverted from "Settings" back to "Panels" — removed redundant Appearance section now that header has theme toggle
- **Default panels**: Enabled UCDP Conflict Events, UNHCR Displacement, Climate Anomalies, and Population Exposure panels by default

### Fixed

- **CORS for Tauri desktop**: Fixed CORS issues for desktop app requests
- **Markets panel**: Keep Yahoo-backed data visible when Finnhub API key is skipped
- **Windows UNC paths**: Preserve extended-length path prefix when sanitizing sidecar script path
- **Light mode readability**: Darkened neon semantic colors and overlay backgrounds for light mode contrast

## [2.3.6] - 2026-02-16

### Fixed

- **Windows console window**: Hide the `node.exe` console window that appeared alongside the desktop app on Windows

## [2.3.5] - 2026-02-16

### Changed

- **Panel error messages**: Differentiated error messages per panel so users see context-specific guidance instead of generic failures
- **Desktop config auto-hide**: Desktop configuration panel automatically hides on web deployments where it is not relevant

## [2.3.4] - 2026-02-16

### Fixed

- **Windows sidecar crash**: Strip `\\?\` UNC extended-length prefix from paths before passing to Node.js — Tauri `resource_dir()` on Windows returns UNC-prefixed paths that cause `EISDIR: lstat 'C:'` in Node.js module resolution
- **Windows sidecar CWD**: Set explicit `current_dir` on the Node.js Command to prevent bare drive-letter working directory issues from NSIS shortcut launcher
- **Sidecar package scope**: Add `package.json` with `"type": "module"` to sidecar directory, preventing Node.js from walking up the entire directory tree during ESM scope resolution

## [2.3.3] - 2026-02-16

### Fixed

- **Keychain persistence**: Enable `apple-native` (macOS) and `windows-native` (Windows) features for the `keyring` crate — v3 ships with no default platform backends, so API keys were stored in-memory only and lost on restart
- **Settings key verification**: Soft-pass network errors during API key verification so transient sidecar failures don't block saving
- **Resilient keychain reads**: Use `Promise.allSettled` in `loadDesktopSecrets` so a single key failure doesn't discard all loaded secrets
- **Settings window capabilities**: Add `"settings"` to Tauri capabilities window list for core plugin permissions
- **Input preservation**: Capture unsaved input values before DOM re-render in settings panel

## [2.3.0] - 2026-02-15

### Security

- **CORS hardening**: Tighten Vercel preview deployment regex to block origin spoofing (`worldmonitorEVIL.vercel.app`)
- **Sidecar auth bypass**: Move `/api/local-env-update` behind `LOCAL_API_TOKEN` auth check
- **Env key allowlist**: Restrict sidecar env mutations to 18 known secret keys (matching `SUPPORTED_SECRET_KEYS`)
- **postMessage validation**: Add `origin` and `source` checks on incoming messages in LiveNewsPanel
- **postMessage targetOrigin**: Replace wildcard `'*'` with specific embed origin
- **CORS enforcement**: Add `isDisallowedOrigin()` check to 25+ API endpoints that were missing it
- **Custom CORS migration**: Migrate `gdelt-geo` and `eia` from custom CORS to shared `_cors.js` module
- **New CORS coverage**: Add CORS headers + origin check to `firms-fires`, `stock-index`, `youtube/live`
- **YouTube embed origins**: Tighten `ALLOWED_ORIGINS` regex in `youtube/embed.js`
- **CSP hardening**: Remove `'unsafe-inline'` from `script-src` in both `index.html` and `tauri.conf.json`
- **iframe sandbox**: Add `sandbox="allow-scripts allow-same-origin allow-presentation"` to YouTube embed iframe
- **Meta tag validation**: Validate URL query params with regex allowlist in `parseStoryParams()`

### Fixed

- **Service worker stale assets**: Add `skipWaiting`, `clientsClaim`, and `cleanupOutdatedCaches` to workbox config — fixes `NS_ERROR_CORRUPTED_CONTENT` / MIME type errors when users have a cached SW serving old HTML after redeployment

## [2.2.6] - 2026-02-14

### Fixed

- Filter trending noise and fix sidecar auth
- Restore tech variant panels
- Remove Market Radar and Economic Data panels from tech variant

### Docs

- Add developer X/Twitter link to Support section
- Add cyber threat API keys to `.env.example`

## [2.2.5] - 2026-02-13

### Security

- Migrate all Vercel edge functions to CORS allowlist
- Restrict Railway relay CORS to allowed origins only

### Fixed

- Hide desktop config panel on web
- Route World Bank & Polymarket via Railway relay

## [2.2.3] - 2026-02-12

### Added

- Cyber threat intelligence map layer (Feodo Tracker, URLhaus, C2IntelFeeds, OTX, AbuseIPDB)
- Trending keyword spike detection with end-to-end flow
- Download desktop app slide-in banner for web visitors
- Country briefs in Cmd+K search

### Changed

- Redesign 4 panels with table layouts and scoped styles
- Redesign population exposure panel and reorder UCDP columns
- Dramatically increase cyber threat map density

### Fixed

- Resolve z-index conflict between pinned map and panels grid
- Cap geo enrichment at 12s timeout, prevent duplicate download banners
- Replace ipwho.is/ipapi.co with ipinfo.io/freeipapi.com for geo enrichment
- Harden trending spike processing and optimize hot paths
- Improve cyber threat tooltip/popup UX and dot visibility

## [2.2.2] - 2026-02-10

### Added

- Full-page Country Brief Page replacing modal overlay
- Download redirect API for platform-specific installers

### Fixed

- Normalize country name from GeoJSON to canonical TIER1 name
- Tighten headline relevance, add Top News section, compact markets
- Hide desktop config panel on web, fix irrelevant prediction markets
- Tone down climate anomalies heatmap to stop obscuring other layers
- macOS: hide window on close instead of quitting

### Performance

- Reduce idle CPU from pulse animation loop
- Harden regression guardrails in CI, cache, and map clustering

## [2.2.1] - 2026-02-08

### Fixed

- Consolidate variant naming and fix PWA tile caching
- Windows settings window: async command, no menu bar, no white flash
- Constrain layers menu height in DeckGLMap
- Allow Cloudflare Insights script in CSP
- macOS build failures when Apple signing secrets are missing

## [2.2.0] - 2026-02-07

Initial v2.2 release with multi-variant support (World + Tech), desktop app (Tauri), and comprehensive geopolitical intelligence features.
