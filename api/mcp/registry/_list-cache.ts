export const CACHE_COPY: Record<string, [string, Record<string, string>?]> = {
  get_country_history: ['', {
    days: 'UTC days including today. Defaults to 7, capped at the account history depth.',
  }],
  get_market_data: [
    '',
    {
      symbols: 'Curated tickers or metal aliases only, ignoring case. Omit for the full snapshot.',
      asset_class: 'Select commodity for premiums, etf for flows or sentiment for Fear & Greed. Omit for all.',
      limit: 'Maximum quotes, sectors or flows per class. Defaults to 30. Zero removes the cap.',
    },
  ],
  get_conflict_events: [
    'Cached UCDP, Iran tracker and unrest events with dates, locations, deaths and country risk scores. UCDP fetches expire after 7 hours, event content after 90 days and unrest after 2 hours. geo_filter counts records missing coordinates or dates.',
    {
      country: 'Country name for events or ISO alpha-2 code for risk scores. Case is ignored.',
      min_fatalities: 'Minimum UCDP deathsBest or unrest fatalities per event. Risk scores are unaffected.',
      bbox: 'Box in degrees. Cannot combine with radius_km. sw_lon > ne_lon crosses the antimeridian.',
      lat: 'Center latitude in degrees, north positive. Requires lon and radius_km.',
      lon: 'Center longitude in degrees, east positive. Requires lat and radius_km.',
      since_days: 'Keep events within this many days of now. Omit for no date filter.',
    },
  ],
  get_aviation_status: [
    'Airport delays and closures at about 85 hubs from AviationStack, FAA ASWS, FAA NMS and ICAO NOTAMs. Includes normal airports by default. Set limit to 0 for all airports. Updated every 30 min, stale after 90 min. No fares, schedules or flight tracks.',
    {
      disrupted_only: 'Exclude normal airports and keep only those with delays or closures.',
      country: 'Match part of the registry country name, such as USA or UK, ignoring case.',
    },
  ],
  get_news_intelligence: [
    '',
    {
      topic: 'Limit GDELT topics only. Stories, other signals and advisories are unaffected.',
      country: 'ISO alpha-2, alpha-3 or name for story headlines and advisories. Unknown inputs fail.',
      query: 'Match text in headline, primary source or first 6 member headlines, ignoring case.',
      min_importance: 'Minimum effectiveImportanceScore. Even a floor of 0 excludes unscored stories.',
      limit: 'Cap each list after filtering. Defaults to 30. Zero removes the list cap.',
      stories_cursor: 'Pass insights.storyScope.nextCursor with unchanged filters until the cursor is empty.',
    },
  ],
  get_natural_disasters: [
    'USGS, NRCan and EMSC earthquakes at M4.5+, NASA FIRMS wildfires and other hazards. Coverage can be incomplete. geo_filter counts missing dates or coordinates. transportCoverage reports reduced storm or regional detail in large results. A smaller projection can retain it.',
    {
      dataset: 'Select earthquakes, wildfires or other hazards such as storms. Omit for all.',
      min_magnitude: 'Minimum in event units (knots for cyclones). Excludes missing values. No effect on fires.',
      bbox: 'Box in degrees. Cannot combine with radius_km. sw_lon > ne_lon crosses the antimeridian.',
      lat: 'Center latitude in degrees, north positive. Requires lon and radius_km.',
      lon: 'Center longitude in degrees, east positive. Requires lat and radius_km.',
      since_days: 'Keep events within this many days of now. Omit for no date filter.',
    },
  ],
  get_military_posture: [
    'Cached military posture by theater, including Iran, Taiwan, the Baltic and Korea. Each level reflects flight counts and capped vessel counts against theater thresholds. Includes operation flags. Stale after 2 hours. No individual tracks.',
    {
      posture_level: 'Match normal, elevated or critical exactly, ignoring letter case.',
    },
  ],
  get_cyber_threats: [
    'Cached IP, domain and URL indicators from Feodo Tracker, URLhaus, C2Intel, OTX and AbuseIPDB. Includes severity, country when known, malware family, tags and first and last sightings. Stale after 4 hours. No vulnerability catalog or attribution.',
    {
      threat_type: 'Match part of the type, such as c2, malware, phishing or malicious_url, ignoring case.',
      min_severity: 'Minimum severity from low to critical. Excludes missing and unrecognized values.',
      country: 'ISO alpha-2, alpha-3 or name. Unknown inputs fail. Excludes rows without a country.',
    },
  ],
  get_country_macro: [
    'Latest IMF WEO macro, growth, labor and external indicators by country, plus Eurostat house prices, quarterly debt and industrial production. WEO withdrew exportsUsd, importsUsd and tradeBalanceUsd in April 2026. They are null. Freshness covers selected datasets.',
    {
      countries: 'ISO alpha-2, alpha-3, names, EA20 or EU27_2020. Eurostat keys Greece as EL.',
      limit: 'Cap each country map only when countries is omitted. Default 30, zero for all.',
    },
  ],
  get_prediction_markets: [
    '',
    {
      category: 'Omit for all buckets. Finance includes untagged non-geopolitical contracts.',
      source: 'Select a venue. Kalshi lacks classifier tags, so source=kalshi with category=tech returns no records.',
      min_liquidity: 'Minimum order book depth in USD before limit. Positive values exclude missing depth.',
    },
  ],
  get_sanctions_data: [
    'Screen OFAC, EU FSF, UK FCDO, UN SC, Canada SEMA, US CSL and US restricted lists (1260H, 889, FCC, UFLPA). Includes designation history. Country pressure excludes CSL and restricted lists. Updated every 6 hours, stale after 12. Screening leads only. No legal advice.',
    {
      country: 'ISO alpha-2, alpha-3 or name. Omit to include entries without a country code.',
      entity_type: 'Match part of the type, ignoring case. US CSL entries have type unspecified.',
      screen: 'Fuzzy name or alias, or exact IMO number. Incompatible with changes_since_days.',
      min_score: 'Minimum screen score. 100 means an exact match. Ignored without screen.',
      changes_since_days: 'Return designations and removals over 1-90 days in place of entities. Gaps stay visible.',
      changes_cursor: 'Pass changes.nextCursor with the same filters. Restart if history changed.',
      limit: 'Default 30. Zero removes the cap except for history pages of up to 100 events.',
    },
  ],
  get_cross_border_arrivals: [
    'UNHCR Operational Data Portal arrivals, returns, stocks and source dates by situation, with unavailable IDs. Situations overlap, so totals cannot be added. Stocks differ from monthly arrivals. Stale after 2 days. No filters. Projections retain sources.',
  ],
  get_displacement_data: [
    'UNHCR stocks may cover a prior year. One person can have multiple border encounters. IDMC 30-day totals lag about 3 weeks. IOM DTM shows the latest round per operation. Sources overlap, so totals cannot be added. Annual data goes stale after 60 hours, IDMC and DTM after 48.',
    {
      view: 'UNHCR annual by default, movements for borders, events for IDMC or regions for IOM DTM.',
      route: 'Movements only. Match the returned route exactly after trimming outer spaces.',
      countries: 'ISO codes or names match either end of flows. Unknown two-letter codes may match nothing.',
      limit: 'Cap each list at 30 by default. Zero removes the cap except for IDMC (100 events).',
    },
  ],
  get_health_signals: ['', {
    signal_type: 'Select disease outbreaks or air-quality stations (PM2.5). Omit for both.',
    country: 'ISO alpha-2, alpha-3 or country name for outbreaks and stations. Unknown inputs fail.',
    min_aqi: 'Minimum US EPA AQI (0-500) from PM2.5. Excludes missing AQI. Outbreaks are unaffected.',
  }],
  get_energy_intelligence: [
    'EIA stocks, Ember power prices and mix, GIE gas storage, fuel shortages, disruptions, crisis policies, fossil power and World Bank renewable shares. Freshness varies by dataset. _countries lists coverage only. Null indicates missing data.',
    {
      dataset: 'Omit for all. EU history uses TWh (eu-gas-storage), US history uses bcf (nat-gas-storage).',
      country: 'ISO code or name for power mix, storage, shortages, disruptions and fossil share.',
      limit: 'Cap each list at 30 by default. Histories keep newest points. Zero keeps all.',
    },
  ],
  get_oil_trade_series: [
    'Compare 24 months for 24 oil exporters. EIA STEO supply estimates, JODI exports, lagged Comtrade mirror imports and the PortWatch AIS loading index stay separate. Mirror comparisons use basis.reporters. AIS undercounts. Missing months are null. Stale after 14 days.',
    {
      country: 'ISO codes or English names add monthly rows. Omit for comparisons across all exporters.',
      window_months: 'Compare N complete months with the prior N and a year earlier. N defaults to 6.',
    },
  ],
  get_climate_data: [
    'Temperature and precipitation anomalies against 30-year WMO normals, disaster and weather alerts, NOAA Mauna Loa CO2, OpenAQ/WAQI PM2.5, NSIDC/NOAA sea ice, ocean heat and climate news. Freshness varies by source. Anomalies and news also have content age limits.',
    {
      dataset: 'Omit for all. Select ocean-ice for sea level and heat or alerts for weather warnings.',
      country: 'ISO alpha-2, alpha-3 or country name for disasters and air-quality stations only.',
      limit: 'Limit each anomaly, disaster, station, news or alert list. Default 30, zero for all.',
    },
  ],
  get_reservoir_levels: [
    'NASA ICESat-2 levels in meters above EGM2008 for 50 lakes and reservoirs, with changes and seasonal anomalies. No storage volumes. Passes lag 50-70 days. no_recent_data means no qualifying pass in 150 days. Stale flags a seed over 3 days old or incomplete coverage.',
    {
      country: 'ISO alpha-2, alpha-3 or name matching the reservoir country or any riparian country.',
      status: 'Fast changes exceed seasonal swings over 90 days. Record highs and lows use the last pass.',
      include_series: 'Include date and levelM for 36 months up to the latest pass. Defaults to false.',
    },
  ],
  get_imd_cyclone_marine: [
    'IMD sea and coastal bulletins for India with warnings, winds, sea state and validity. Stale after 45 min. A degraded coverageState can include older reports. Empty lists under degraded or unavailable coverage give no all-clear. transportCoverage identifies trimmed lists.',
    {
      dataset: 'Select marine for bulletins. Disabled cyclone data and unparsed port PDFs yield no rows.',
    },
  ],
  get_infrastructure_status: [
    'Cloudflare Radar outages, traffic anomalies and global DDoS data, plus IODA reachability against a 28-day median. IODA readings over 6 hours old are unknown. Traffic end 0 means ongoing and totalCount is global. Empty DDoS lists can mean missing target rankings.',
    {
      dataset: 'Select outages, traffic, ddos or connectivity (IODA watchlist). Omit for all.',
      country: 'ISO alpha-2, alpha-3 or localized name. Invalid for ddos alone. DDoS stays global.',
      severity: 'Outages only. Match part of total, major or partial, ignoring case.',
      limit: 'Per-list cap. Default 30 except connectivity, which defaults to all. Zero keeps all.',
    },
  ],
  get_supply_chain_data: ['', {
    dataset: 'Select one or more supply chain datasets. Omit for all six datasets.',
    commodity: 'COMTRADE flows only. Match an exact HS code or part of a commodity description.',
    reporter: 'COMTRADE flows only. Match the numeric reporter code or part of its name, ignoring case.',
  }],
  get_capital_flows: [
    'IMF balance of payments flows and Forbes-Warnock states, BIS bank deposits and loans, and IMF portfolio and direct investment positions. Sources lag 1-3 quarters or about 2 years for FDI. Pair legs distinguish not_itemized and not_published from reported values.',
    {
      country: 'ISO alpha-2, alpha-3 or English names for full views. Omit for a ranking.',
      counterpart: 'With country, add a partner by ISO code or name for bank and investment data both ways.',
      sort: 'Without country, rank rows with this metric. Defaults to outflow_z.',
    },
  ],
  get_chokepoint_status: [
    'Cached vessel transits every 10 minutes across 13 maritime chokepoints, including Hormuz, Suez and Malacca. Includes rolling summaries, oil and gas flows, baselines, a port country index and the registry. Transit data goes stale after 30 minutes.',
    {
      chokepoint: 'Match part of a chokepoint name, ignoring case. ref and _countries stay unfiltered.',
      limit: 'Cap baselines and _countries only. Default 30, zero for all. Keyed maps have no cap.',
    },
  ],
  get_positive_events: [
    'Places mentioned in at least 3 positive GDELT bulk reports, with coordinates, report count, keyword category and latest report time. Results group mentions by location and omit individual headlines, article text and URLs. Stale after 1 hour.',
    {
      category: 'Filter by theme. Reports without a keyword match fall under humanity-kindness.',
    },
  ],
  get_radiation_data: [
    'Gamma dose rates from US EPA RadNet and nearby Safecast sensors, plus Safecast in Japan. Includes station, unit, time, freshness and severity. Stale after 45 minutes. Elevated readings or spikes warrant review and do not confirm a nuclear incident.',
    {
      country: 'Match part of the station country or territory name, ignoring case.',
    },
  ],
  get_research_signals: [
    'Recent and upcoming tech conferences, earnings, IPOs and other events from curated feeds including Techmeme and dev.events. Each entry includes type, source, dates and link. Stale after 8 hours. The calendar excludes papers, patents and funding data.',
  ],
  get_forecast_predictions: [
    'Published AI forecasts with IDs, scenarios, probabilities and changes over 24 hours and 7 days. Outcomes remain uncertain. Stale after 90 min. API results include cases. Paid panels show hasCaseFile, reliability and recent familyOutcomes, with a signed panelRequest.',
    {
      domain: 'Exact domain, ignoring case, such as conflict, market or supply_chain.',
      region: 'Match part of the forecast region or theater name, ignoring case.',
      limit: 'Defaults to 30 forecasts. API accepts 0 for all. Paid panels accept 1-30.',
      include_history: 'Add up to 120 points over 30 days and cap forecasts at 10. Paid panels ignore this.',
    },
  ],
  get_forecast_case: [
    'Read one published case by forecast ID and exact list generation. A newer list returns generation_changed. An absent ID returns missing. Oversized cases are unavailable. Dedicated plans require a signed panel_request from an open forecasts panel. API calls omit it.',
    {
      generated_at: 'Exact predictions.generatedAt string from the list containing this forecast ID.',
    },
  ],
  get_forecast_scorecard: [
    'Past forecast accuracy, calibration, Brier and log scores, familyOutcomes and resolution receipts. Scores marked underAudit remain unverified. The horizonGrades field shows grades, not odds. The archive covers resolved forecasts only. Stale after 36 hours.',
    {
      view: 'Default summary shows accuracy and hit rates. Archive lists newest resolutions first.',
      domain: 'Archive only. Match the exact domain, such as conflict or market, ignoring case.',
      outcome: 'Archive only. YES means it happened, NO means it did not, VOID includes voidReason.',
      forecast_id: 'Archive only. Exact forecastId selects one family and adds probability trajectories.',
      before: 'Exclusive resolvedAt time in milliseconds or nextBefore from the prior page.',
      limit: 'Archive page size, default 25. Short pages can still have a nextBefore cursor.',
    },
  ],
  get_social_velocity: [
    'Top 30 posts from r/worldnews and r/geopolitics by velocityScore, based on score, upvote ratio and recency. Unverified submissions measure Reddit attention only. Includes links and comment counts. No history. Updated about every 3 hours, stale after 9 hours.',
    {
      subreddit: 'worldnews or geopolitics without r/, ignoring case. Omit for both.',
      limit: 'Maximum posts by descending velocityScore. Default 30, zero for all in the snapshot.',
    },
  ],
  get_temporal_anomalies: [
    'Compare current counts for news, satellite fires and other streams against 90-day Welford baselines by weekday and month. Returns observed and expected counts, z-score, multiplier and severity. An empty, fresh result without filters means activity is within normal bounds.',
    {
      type: 'Stream such as news or satellite_fires. trackedTypes lists available baselines.',
      region: 'Exact region label, ignoring case. Only global has a baseline today.',
      min_severity: 'Minimum z-score by band is 1.5 for medium, 2 for high and 3 for critical.',
    },
  ],
  get_test_site_seismicity: [
    'USGS earthquakes within 100 km of monitored nuclear test sites, with a 0-100 concern score and per-site counts and maxima. Scores cannot confirm a test. A fresh, empty unfiltered result means no nearby events in the current feed window.',
    {
      min_concern: 'Minimum concernScore band. Low is 0-24, moderate 25-49, elevated 50-74 and critical 75+.',
    },
  ],
  get_point_satellite_passes: [
    'Satellite passes over a point rounded to 0.01 degrees for the past 7 days and next 72 hours. Includes Sentinel and Landsat image links. Military passes show capability only. A partial archiveStatus means a source failed. The stale flag marks old or missing orbits.',
    {
      limit: 'Passes per tier, nearest now first. Default 50, reduced to fit the response budget.',
    },
  ],
};
