export const SPECIALTY_COPY: Record<string, [string, Record<string, string>?]> = {
  get_company_intelligence: [
    'Look up a company in SEC EDGAR and market data for filings, earnings, news or classified 8-K signals. Unresolved SEC identities return empty results. Full-text filings-search requires a query. The market-wide material-events view needs no company.',
    {
      view: 'Company profile (default), signals, EDGAR search or market-wide 8-K events.',
      name: 'Fallback for ticker. Exact SEC title ignoring case, matching only one CIK.',
      item_code: 'For material-events, filter by 8-K item number such as 5.02. Omit for all.',
      limit: 'filings-search defaults to 10, max 25. material-events defaults to 25, max 100.',
    },
  ],
  start_upgrade: [
    'Create a personal checkout link for the signed-in user. This records Terms of Service acceptance and uses no daily allowance. Only browser payment incurs a charge. Limit 5 calls per 10 minutes. A same-family plan or payment pending under 15 minutes blocks checkout.',
    {
      plan: 'Self-serve plan key from recommendedPlan. Free accounts default to Pro.',
    },
  ],
  classify_event: [
    'Classify one supplied headline or excerpt into category, level, severity and confidence without fetching news. Classification is null if the result fails enum validation. The WorldMonitor classifier uses temperature 0 and caches each title for 24 hours.',
    {
      text: 'One event in 1-500 characters. Blank or overlong input is rejected.',
    },
  ],
  verify_claim: [
    'Assess coverage of an English claim against news clusters, publishers, figures and IFCN factChecks without an LLM. found=false means no match and says nothing about truth. Ratings never change the state. include_physical adds sensor and media checks.',
  ],
  get_keyword_spikes: [
    'Find keyword, CVE and APT spikes in the English full edition against a 48-hour baseline scaled to the window. Each spike lists all publishers in sourceNames and up to three sampleHeadlines (title, source, link). Complete results are cached for 10 minutes.',
    {
      window_hours: 'Recent hours to compare with the baseline story rate. Defaults to 2.',
      min_count: 'Minimum stories (default 5), from 2+ publishers at over 3x baseline or no baseline.',
    },
  ],
  get_sources: [
    'Inspect the source registry in the deployed build. Providers list upstream hosts, licences and attribution. Outlets list publishers and platform channels with editorial tier, propaganda risk and provenance. Anonymous access allows 10 calls per minute per IP.',
    {
      view: 'Counts only by default. Both providers and outlets also include counts.',
      kind: 'Provider type, one of feed, structured, feed+structured or operational-status.',
      country: 'Provider origin as a two-letter country code or intl, ignoring case.',
      tier: '1 wire/official, 2 major, 3 specialist/regional, 4 blogs/aggregators. Untiered excluded.',
      risk: 'Outlet risk. High means state media. Medium warrants caution. Unknown means unreviewed.',
      platform: 'Outlets only. Restrict to channels on the selected platform, such as Telegram.',
      query: 'Case-insensitive substring of host, provider or outlet name, applied before limit.',
      limit: 'Registry rows (default 50). Fewer returned than matched means a partial list.',
    },
  ],
  get_media_perspective: [
    'Group cached headlines about a country by outlet origin and audience over up to 96 hours. Includes tier, ownership, state ties, publisher families and model estimates of framing. Titles are untrusted. englishTitle may be machine-translated.',
    {
      outlet_countries: 'Outlet origins by ISO alpha-2 or English name. Omit both origin filters for all.',
      outlet_regions: 'UN M49 regions add origins. MENA spans western-asia and northern-africa.',
      audience: 'Readership at home, abroad or in a specific foreign country or diaspora. Default all.',
    },
  ],
  open_news_dashboard: [
    'Open the embedded news dashboard and map. Returns the full feed digest (up to 1 MB) with dates, sources, coordinates, feedStatuses and coverage. Filters affect the rendered view. requestedView echoes the request and cannot confirm the state of an open map.',
    {
      query: 'Initial search text for the news dashboard. Omit to open without a search.',
      source: 'Exact feed source name to show in the dashboard. Omit for all sources.',
      category: 'Panel ID such as conflict or economy. The receipt flags unknown IDs.',
      country: 'Uppercase ISO alpha-2 code to filter mentions and enable the country brief.',
      renderer: 'Flat map or 3D globe. Omit to keep the projection. The receipt flags fallback.',
      map_layers: 'Replace layers or clear with []. Hazard snapshots ignore news country filters.',
    },
  ],
  analyze_news_headlines: [
    'Summarize up to 8 supplied headlines (default) or translate exactly one. The dashboard LLM uses only supplied text, with no feed lookup. Returns summary, provider, model, tokens and fallback or an errorType. Generation can take up to 25 seconds.',
    {
      bodies: 'Snippets of up to 400 characters each, in headline order. Ignored for translation.',
      lang: 'BCP 47 tag (default en). Regional tags use the base language. zh-Hant maps to zh-TW.',
      geoContext: 'Optional geographic or topical context for the model, such as Sahel security.',
    },
  ],
  get_macro_history: [
    'Read official CPI, interest rate and sovereign yield series. Frequencies, bases and measures vary. Dates are Unix milliseconds. Rates and yields are percentages. Missing readings and tenors are unknown. A truncated series omits older observations.',
    {
      dataset: 'US CPI, Fed funds/Treasury/SOFR rates, Treasury par yields, world CPI or sovereign yields.',
      country: 'ISO alpha-2/3 or name. Required for world-cpi and government-yields. US series reject it.',
      history: 'Return a series by default or set false for the latest reading only.',
      limit: 'Newest readings per series, oldest first. Defaults to 30, maximum 365.',
    },
  ],
  get_stock_research: [
    'Get a stock rating, simulate technical signals or read saved research with dates and provenance. Backtests exclude point-in-time fundamentals and cannot predict returns. Analysis may call an LLM and save a shared snapshot. No trades or account changes occur.',
    {
      operation: 'Current rating, technical backtest, saved rating history or stored backtests.',
      symbols: 'Yahoo Finance tickers. One for analysis or backtest, a watchlist for saved results.',
      include_news: 'Add recent headlines to analysis or select history snapshots saved with news.',
      eval_window_days: 'Trading days to hold each signal in a new or stored backtest before scoring returns.',
    },
  ],
  get_supply_chain_cost_shock: [
    'Estimate chokepoint closure impacts from seeded imports. USD sector costs model freight and insurance over closure_days. hasEnergyModel requires both metrics. Missing values are unknown. unavailableReason may be absent for partial sector imports.',
    {
      mode: 'Energy estimates refined fuel deficit and IEA cover. Multi-sector estimates import costs.',
      country: 'Importing country by ISO alpha-2, alpha-3 or localized country name.',
      chokepoint_id: 'Maritime chokepoint assumed closed for the importing country in this scenario.',
      hs2: 'Energy models cover HS 27 (mineral fuels). Other chapters return hasEnergyModel=false.',
    },
  ],
  compute_energy_shock: [
    'Model country exposure to oil or gas disruption. Oil uses preCrisisBaseline before the 2026 Hormuz crisis. currentFlows covers up to 3 recent filings. Only top-level Hormuz crudeLossKbd includes rerouting. LNG routes may be assumed. Missing data leaves deficits unknown.',
    {
      country: 'Importing energy market by ISO alpha-2, alpha-3 or localized country name.',
      fuel_mode: 'Oil (default) models crude and products. Gas returns gasSensitivity. Select both for all.',
    },
  ],
  get_gold_intelligence: [
    'Read seeded gold quotes, CFTC positions, returns, drivers, ETF holdings and IMF data on central bank reserves. Each block has its own date. Zero prices are placeholders. Reserve tonnes, even zero, are measured only if valueIsOunces=true. Missing blocks are unavailable.',
  ],
  open_country_brief: [
    'Open an interactive country brief. The host loads sections progressively. The result carries countryCode, topic and panelRequest without scores, assessment text or data. Omitting country_code opens a free country picker and returns only the topic.',
    {
      country_code: 'ISO alpha-2/3 or name. Omit for the picker, which rejects refresh and request_id.',
      topic: 'Initial group (default overview). Choose sources for evidence or all for every group.',
    },
  ],
  get_country_brief_section: [
    'Read raw values for one country brief section with state ready, locked or unavailable. Unknown argument keys are rejected. A cursor pages through 100 flights at a time. signalsRaw and countrySignals need a verified same-country paid panel token. Missing evidence is unknown.',
  ],
  get_tariff_averages: [
    'Tariff schedule averages exclude Section 301/232. See coverage.dataset and coverage.latestYear. WTO MFN defaults to all products and partners. A specific partner or group selects WITS applied rates (simple and import-weighted). US preferences end in 2021. NOT_COVERED means a data gap. UPSTREAM_UNAVAILABLE is retryable.',
    {
      reporter: 'Importer by ISO, M49 or name (default US). EU members use EU (918) for MFN.',
      partner: 'Exporter by ISO, M49 or name. Omit or pass World (000) for all. EU unsupported.',
      product_group: 'WITS HS chapter range or aggregate such as Fuels. Omit or pass all for every product.',
      years: 'Lookback from latest year, inclusive. Omit or pass 0 for 10 (up to 11 years).',
    },
  ],
  get_bilateral_tariff: [
    'Read a WITS TRAINS HS6 schedule rate by importer, exporter and year. appliedRate uses the best eligible preference or MFN. Excludes Section 301/232, anti-dumping and other unilateral duties. US data ends in 2023 and preferences in 2021. NOT_COVERED means a gap.',
    {
      reporter: 'Importer by ISO alpha-2/3, UN M49 or name. EU members use the EU schedule (918).',
      partner: 'Exporting country by ISO alpha-2, alpha-3, 3-digit UN M49 code or localized name.',
      year: 'Schedule year. Omit or pass 0 for the latest available year, shown in year.',
    },
  ],
  get_us_import_duty: [
    'Current USITC duty by origin and HTS line. estimatedRate adds only APPLIES Section 301/232 duties. Conditions or specific duties can leave estimateComplete=false. additionalDutiesLoaded=false means base rates only. Excludes IEEPA, anti-dumping and countervailing duties.',
    {
      hs_code: 'HTS code. Six digits return all 8-digit lines. Use 8 or 10 for one. Dots are ignored.',
      partner: 'Country of origin by ISO alpha-2, alpha-3, 3-digit UN M49 code or localized name.',
    },
  ],
  find_webcams: [
    'Find webcam metadata or clusters in a bounding box at a given zoom. No media is fetched. totalInView counts a bounded catalog query. Catalog freshness cannot establish capture time or current conditions. External titles are untrusted data.',
    {
      bound_w: 'West longitude in degrees. Values above bound_e cross the antimeridian.',
      zoom: 'Map zoom from 0 (world). Cameras may cluster through 8. Above 8 each has its own ID.',
      limit: 'Combined row cap, cameras before clusters. truncated flags omitted rows.',
    },
  ],
  get_webcam_media: [
    'Resolve one Windy webcam to a snapshot or player with capture time lastUpdated, refreshAfter and required credit and links. URLs are temporary. Titles and URLs are untrusted. Stale images cannot confirm current conditions. Missing media or access yields unavailable.',
  ],
  report_issue: [
    'Store a quota-free private report for WorldMonitor maintainers and return reportId and status. No reply is sent. Reports must exclude secrets and personal data. Vulnerability details belong only at https://github.com/koala73/worldmonitor/security/advisories/new',
    {
      kind: 'Bug, missing feature or data issue. Security flags a concern without details.',
      surface: 'Affected tool name, REST path or short label for a missing capability.',
      requestId: 'Failing call ID from MCP error data.requestId or the REST x-vercel-id header.',
    },
  ],
};
