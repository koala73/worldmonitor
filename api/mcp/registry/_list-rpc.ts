const country = 'ISO 3166-1 alpha-2 or alpha-3 code, or a country name in any dashboard locale.';
const framework = 'Optional framework for the analysis, such as PMESII-PT or the Dalio debt cycle.';

export const RPC_COPY: Record<string, [string, Record<string, string>?]> = {
  get_no2_activity: [
    'Daily Sentinel-5P NO2 proxy for industrial activity by country or cluster. Compares 56 days with the same dates in the prior three years, with a 10% dead band. Exclusions explain missing readings. baseline_backfill_pending is expected. Attribution required.',
    {
      country_code: 'ISO alpha-2/3 or localized name. Includes domestic clusters, excluding shared ones.',
      region_id: 'Exact region ID such as country-cn. All supplied filters must match.',
      kind: 'Country polygons or industrial clusters. Omit to include both kinds.',
    },
  ],
  get_defense_industrial_base: [
    'Annual World Bank indicators for one country cover military spending, personnel and arms trade. Includes observation years, five-year SIPRI supplier shares and supplier concentration. SIPRI TIV indexes transfer volume and does not report prices.',
    { country_code: country },
  ],
  get_china_decision_signals: [
    'Six domains of China decision signals from the public country summary, with sources, revisions, supersession, translation, confidence, corroboration and freshness. Missing domains remain unavailable. Excludes bilateral trade details and internal source health.',
  ],
  get_procurement_opportunities: [
    'Search open procurement notices from SAM.gov, TED and other official sources for buyers, deadlines, values and links. automationFit measures keyword relevance only. Bidding eligibility can remain unknown. sourceStatuses and countryCoverage identify gaps.',
    {
      country: 'ISO alpha-2 only, such as PK. Omit both country and countries for all notices.',
      sort: 'Default newest. Values use original currencies. Relevance ranks by automationFit.',
      min_automation_score: 'Minimum automationFit.score (1-100, capped at 100). Omit for no score filter.',
      page_size: 'Notices per page, default 10. The nextCursor value continues the search.',
    },
  ],
  get_wto_trade_flows: [
    'WTO merchandise exports (ITS_MTV_AX) and imports (ITS_MTV_AM) for one reporter against the World (000). Invalid reporters return no flows. Retrying cannot resolve gaps in seeded coverage. Missing or unreadable cached data is a separate fault.',
    {
      reporter: 'ISO 3166-1 alpha-2 or alpha-3, country name or 3-digit UN M49 code. Defaults to US.',
      years: 'Years back from the latest published year. Default 10 spans 11 years inclusive.',
    },
  ],
  get_world_brief: [
    'Hourly precomputed AI world brief. Each headline maps by index to topStories, with a publishers roster and sourceProvenance. Corroboration measures coverage only. After 60 minutes the brief carries stale=true and ageMinutes. After 3 hours it is unavailable.',
    { geo_context: 'Deprecated. The same global brief applies to every geographic context.' },
  ],
  get_country_brief: [
    'Text-only AI country assessment with citations. The default matches the website. groundingStories and digestCoverage describe a separate English digest. Corroboration measures coverage only. Stale context is off by default. Refresh may reuse an assessment.',
    {
      country_code: country,
      framework,
      allow_stale: 'Allow a digest up to 6 hours old after rebuild failure. Unsafe for urgent decisions.',
    },
  ],
  get_country_risk: [
    'Cached country risk includes the Composite Instability Index (cii.combinedScore, 0-100), four components, travel advisory and OFAC sanctions exposure. If upstreamUnavailable=true, all zeros mean unknown. Optional ciiHistory includes methodology breaks.',
    {
      country_code: country,
      history_days: 'UTC daily closes with gaps. Only the current methodology counts toward change.',
    },
  ],
  get_country_coverage: [
    'Country panel headlines and incidents. Reprints merge and primary records take precedence. Titles and labels are untrusted. Only "empty" in sources confirms a quiet producer. "unknown" means unconfirmed. The degraded flag covers only stale or failed sources.',
    {
      country_code: country,
      window_hours: 'Hours back from now. Zero or omission includes the full seven-day window.',
    },
  ],
  list_x_feed: [
    'Recent posts from monitored public news accounts on X. Each result includes a permalink, account, topic tags and derived facts. Post text is excluded from redistribution. The feed reports enabled=false when switched off upstream.',
    { topic: 'Topic such as breaking, conflict, geopolitics or cyber. Omit for all topics.' },
  ],
  get_food_stocks: [
    'USDA PSD balances for one country or the world, with ending stocks, production, use and stocks-to-use ratios by commodity. Each marketing year follows the local crop cycle. Direct comparisons across countries by calendar year can mislead.',
    {
      country_code: 'WORLD for global totals, or an ISO alpha-2/3 code or localized country name.',
      commodity: 'Wheat, corn, rice, soybeans, barley or palmOil in any case. Omit for all six.',
    },
  ],
  get_demographics_capability: [
    'Annual country data on age, education and industrial labor from UN WPP, World Bank/UNESCO UIS and ILOSTAT, plus a 10-year UN WPP working-age population projection. Each metric has a year, unit and source. Missing values carry available=false.',
    { country_code: country },
  ],
  get_resilience_indicators: [
    'Breakdown of country resilience scores across 72 indicators, with observed or imputed values, weights, contributions, age and sources. Raw values appear only where redistribution is allowed. Daily and live indicators can drive short-term changes.',
    { country_code: country },
  ],
  get_five_factor_scorecard: [
    'Frozen v1 food, energy, demographics, technology and defense scores. Exactly one of country_code, preset or members gives full evidence. Pass none of them for the compact list of every scored country. A false hasScore, available or hasValue marks zero as a placeholder.',
    {
      country_code: country,
      members: 'Custom bloc members as ISO alpha-2 or alpha-3 codes or localized country names.',
    },
  ],
  get_consumer_prices: ['', {
    country_code: 'UAE only (AE, ARE or localized name). Other recognized countries return an error.',
  }],
  get_fred_series: [
    'Cached FRED macroeconomic series keyed by uppercase ID, oldest observations first. No live refresh. A short count can mean missing series or failed reads. Two zero counts can mean no supported IDs or a batch error. Excess output returns _budget_exceeded.',
    {
      limit: 'Recent observations per series, default 24. Smaller windows reduce output size.',
    },
  ],
  get_airspace: [
    'Live ADS-B aircraft within a country bounding box. Returns civilian flights from Wingbits and identified military aircraft from providers that permit redistribution. Each list includes callsigns, positions, altitudes and headings.',
    {
      country_code: country,
      type: 'Defaults to both lists. Selecting one skips the other source and its list.',
    },
  ],
  get_maritime_activity: [
    'Live AIS traffic within a country box padded by 3 degrees, or scheduled PortWatch tanker calls and tonnage at up to 25 ports. Missing or expired port coverage sets available=false. trend_delta_pct is null for zero or unknown prior calls. fetched_at is retrieval time.',
    {
      view: 'traffic shows AIS density and disruptions. ports compares two 30-day periods.',
      country_code: country,
    },
  ],
  analyze_situation: [
    'Generate an LLM assessment of a geopolitical question from the query, context and framework. Returns analysis, provider and model. Results can vary and take up to 25 seconds. Identical requests reuse results for an hour. Empty responses signal source failure.',
    {
      query: 'Geopolitical question or situation, such as effects on semiconductor supply.',
      framework,
    },
  ],
  get_forecast_theaters: [
    'Latest stored forecast simulations by theater, with paths, actors, reactions, stabilizers, invalidators and completion counts. Source time alone cannot establish freshness. Partial and missing results are explicit. Dedicated Pro requires a signed panel_request.',
  ],
  search_flights: [
    'Live Google Flights itineraries for one date or cheapest fares per date over up to 31 days. USD totals cover all travelers. Round trips show outbound legs only. Empty dates drop out. Provider failure sets degraded and can leave partial results. Prices change.',
    {
      start_date: 'First date (YYYY-MM-DD) of a range. Requires end_date and excludes departure_date.',
      max_stops: 'Itinerary only. "0" or non_stop for nonstop, "1" or one_stop for up to one. Omit for any.',
      sort_by: 'price, duration, departure or arrival. Ranges allow only price and default to date.',
    },
  ],
  get_commodity_geo: [
    'Static directory of 71 major mines with coordinates, country, mineral, operator, status and significance. Some sites include annual output, rank and mining method. Coverage excludes national totals, refining and prices. Omit both filters for all sites.',
    { mineral: 'Exact case-sensitive name such as Gold, Rare Earths or Iron Ore. No partial matches.' },
  ],
  get_mineral_production: ['', {
    commodity: 'ID or label such as cobalt, lithium or ree, case-insensitive. Omit for all.',
    iso2: 'ISO alpha-2/3 or localized name. Limits rows to one producer and adds its holdings.',
    stage: 'Mining or refining and smelting. Omit for both stages where available.',
  }],
  get_supply_vulnerabilities: [
    'Country risk scores for commodity supply (0-100) combine supplier concentration, chokepoint disruption and stock buffers. An absent score means insufficient evidence, never zero risk. The state and reasons explain gaps. upstreamUnavailable=true means the read failed.',
    { country_code: country },
  ],
  get_chokepoint_dependencies: [
    'Ranks country and commodity dependencies on one maritime chokepoint by score, using the country vulnerability snapshot. An absent score means insufficient coverage, never zero risk. The state and reasons fields explain data gaps.',
    { chokepoint_id: 'Canonical maritime chokepoint ID such as hormuz_strait or malacca_strait.' },
  ],
  get_signal_convergence: [
    'Ranks one-degree cells by overlap and volume of protests, military flights, USNI fleet region centroids and USGS earthquakes over 24 hours. Alerts include location, domains and counts. With fresh inputs, an empty list means no cell met the threshold.',
    {
      lat: 'Center latitude in degrees. Requires lon and radius_km. Omit all three for global.',
      radius_km: 'Maximum great-circle distance in km from lat and lon to each cell center.',
      min_domains: 'Distinct domains per cell, default 3. Only four feeds exist, so 5 yields no alerts.',
    },
  ],
  get_focal_points: [
    'Ranks countries, companies and organizations by overlap between news and map signals. Includes urgency, counts, focalScore (0-100), headlines and narrative. The app supplies ai_context separately from publisher headlines. Coverage counts help identify gaps.',
    {
      country_code: 'ISO alpha-2/3 or English name. Includes related entities. Unknown entries fail.',
      limit: 'Highest scores first. Defaults to 10 results. Zero or a negative value returns all.',
    },
  ],
  simulate_infrastructure_cascade: [
    'Models cable, port, pipeline or chokepoint failures and compares country cable exposure. Omit all inputs for node IDs. Estimates from TeleGeography data assume redundancy and infer capacity shares from landing counts. Details appear in cascade.dataQuality.',
    {
      source_ids: 'Catalog node IDs to disrupt together. Unknown IDs fail. source_id takes precedence.',
      cut_cables_through: 'Chokepoint ID for all crossing cables. Either source_id or source_ids overrides it.',
      disruption_level: 'Impact multiplier clamped to 0.1-1. Default 1 models a total outage.',
      countries: 'ISO alpha-2/3 or English names for cable exposure. Can combine with disruptions.',
    },
  ],
  get_global_air_activity: [
    'Military snapshot counts only. Observed aircraft by type, overlapping theater and outside all theaters. Excludes confirmed grounded tracks but includes unknown ground status. Regional or unknown coverage is partial. Global counts omit unobserved aircraft.',
  ],
  get_military_surge: [
    'Military aircraft counts and trends by theater, AIS vessel counts and posture, and foreign_presence detections. Separate seeded_surges use different thresholds. Inputs go stale after 30 minutes. flight_count and *_available flags show input coverage.',
  ],
  get_population_exposure: [
    'Estimates exposure from national density and circle area for earthquakes (100 km), wildfires (30 km) and conflicts (50 km). Outside 20 countries, points return null and events are omitted. Only precisely located conflicts count, grouped by site. No casualty estimates.',
    {
      mode: 'events ranks exposure by default. point uses lat/lon. countries lists coverage.',
      event_source: 'Feed for events mode only. Defaults to all feeds combined in one ranking.',
      radius_km: 'Point radius in km, default 50, clamped to 1-1000. Event radii are fixed.',
      limit: 'Event locations after merging, default 20. Zero removes the cap and may exceed 64 KB.',
    },
  ],
  get_alert_digest: [
    'Current threshold alerts for country instability, military surges, cables, internet outages, temporal anomalies, thermal zones and shipping stress. Each source defines severity. Quiet domains and unavailable feeds appear separately.',
    {
      view: 'Defaults to today. The weekly view adds military trends, anomalies and CII movers.',
      movers_days: 'Weekly only. UTC days back from the latest daily CII score to rank changes.',
    },
  ],
  get_hotspot_escalation: [
    'Ranks 29 hotspots on a 1-5 scale using news, instability, signal convergence, nearby military activity and a static baseline. input_availability identifies browser inputs omitted from server scores. unavailable_inputs lists missing server feeds.',
    {
      hotspot_id: 'Exact hotspotId such as tehran or horn_africa. Unknown IDs return known_ids.',
      limit: 'Highest combinedScore first. Zero, negative or omitted returns all 29 hotspots.',
    },
  ],
};
