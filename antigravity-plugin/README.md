# WorldMonitor for Antigravity

WorldMonitor is a real-time global intelligence platform. It tracks armed conflict, military activity, shipping, energy, trade, markets, cyber threats, natural hazards and public health worldwide, from official, scientific, market and news sources. This plugin connects your Antigravity agent to the full WorldMonitor tool catalog, which your agent reads, cross-checks, models and maps. The tools report when each reading was observed and flag stale or missing data, and the skills tell your agent to pass that on.

## What your agent can do

| Area | What the tools cover | Ask, for example |
|---|---|---|
| **News and verification** | AI-classified threat news and GDELT signals, an hourly cited world brief, topic clusters, keyword and CVE spikes, how many independent outlets report a claim, and how a country's own press covers it compared with foreign media | "Is the report of a ceasefire in Gaza corroborated by more than one outlet?" |
| **Country risk** | Composite Instability Index with components and daily history, travel advisories, sanctions screening (OFAC, Canada SEMA, US export-control lists), resilience scores, AI country assessments, IMF macro indicators and draft travel risk assessments | "Why did Pakistan's instability score rise this month?" |
| **Conflict and military** | UCDP and unrest events with coordinates and fatalities, theater posture (Iran, Taiwan, Baltic, Korea and others), military flight surges, live aircraft over a country, hotspot escalation scores and seismic events near nuclear test sites | "Is there unusual military air activity around Taiwan today?" |
| **Shipping and supply chains** | Chokepoint transit counts every 10 minutes, AIS traffic and disruptions by country, freight rates and the NY Fed supply-chain pressure index, chokepoint dependencies, import vulnerabilities and the cost of a chokepoint closure | "What would a Bab el-Mandeb closure cost India in energy imports?" |
| **Energy, minerals and food** | Oil and gas stocks, gas storage, electricity prices, oil export series, energy shock scenarios, who mines and refines each mineral, major mine sites, cereal stocks-to-use and gold positioning | "Who refines most of the world's cobalt, and how concentrated is it?" |
| **Markets and the economy** | Equities, commodities, crypto and Gulf markets, prediction markets, stock research and backtests, SEC filings, FRED series, CPI, rate and yield histories, capital flows and tariffs down to a single product line | "What US duty applies to Vietnamese solar panels today?" |
| **Hazards, climate and health** | Earthquakes, wildfires, climate anomalies, reservoir levels from satellite lidar, cyclone and marine bulletins, disease outbreaks, air quality, radiation readings and rough population-exposure estimates | "Which disease outbreaks are active in East Africa right now?" |
| **Cyber and the internet** | Indicators of compromise from public threat feeds, national and regional internet outages, and traffic anomalies | "Which countries have internet outages right now, and why?" |
| **Analysis and forecasting** | A daily cross-domain alert digest, signal convergence and focal points, infrastructure cascade simulation, published forecasts with an accuracy scorecard, historical precedents and living investigations that set a thesis against its null hypothesis | "What has tripped an alert threshold today across all domains?" |
| **Imagery and places** | Imaging-satellite passes over any point, archive imagery of watched sites, industrial activity from satellite NO2, public webcams and live flight searches | "Which imaging satellites passed over this port in the last week?" |

The six skills below cover the most common questions with tested step-by-step instructions. For everything else, ask in plain language and the agent picks the tools.

## What it bundles

**MCP servers** (`mcp_config.json`, Streamable HTTP):

- `worldmonitor`: `https://worldmonitor.app/mcp`, the live data tools and interactive MCP Apps (`io.modelcontextprotocol/ui`). Sign in with your WorldMonitor account through OAuth.
- `worldmonitor-docs`: `https://www.worldmonitor.app/docs/mcp`, public documentation search. No sign-in.

**Interactive MCP Apps (Antigravity App):**

- **Side panel and full-page views** (`aux_pane` and `global`): `open_news_dashboard` opens the live news digest and interactive 2D map / 3D globe; `open_country_brief` opens the multi-section country deep dive (resilience, security, economy, energy, trade and raw signal evidence).
- **Inline chat cards**: `get_world_brief`, `get_country_risk`, `get_country_brief`, `get_market_data`, `get_chokepoint_status`, `get_news_intelligence`, `get_conflict_events`, `get_natural_disasters`, `get_prediction_markets` and `get_forecast_predictions` render interactive cards directly in the conversation.

**Skills:**

| Skill | Use it to ask |
|---|---|
| `world-brief` | "What are the main global developments today?" |
| `country-briefing` | "Give me a risk briefing on Japan." |
| `conflict-pulse` | "What is the latest fighting in Sudan?" |
| `chokepoint-check` | "Is shipping through Hormuz disrupted right now?" |
| `hazard-watch` | "Any major earthquakes in the last week?" |
| `market-snapshot` | "How are markets moving this morning?" |

## Install

From the Marketplace, once listed:

```
agy plugin install worldmonitor@antigravity-plugins-partners
```

From GitHub:

```
agy plugin install https://github.com/koala73/worldmonitor-antigravity
```

Then sign in: open `/plugin`, expand worldmonitor under Installed, and choose Sign in. Antigravity runs WorldMonitor's OAuth flow in your browser.

## Account and access

A free account can use the cached-data tools within a small daily allowance. The AI-written world brief, country assessments and country risk scores need a WorldMonitor subscription. When a tool is not available on your account, the skills say which part could not load and answer with what did. Plans and limits: https://www.worldmonitor.app/docs/mcp-overview

## What the plugin runs and sends

- No hooks, scripts, local servers or executables. The plugin contains only `plugin.json`, `mcp_config.json`, this README, the license, the logo and the skill files.
- Antigravity sends tool calls, with the arguments shown in each skill (country codes, chokepoint names, coordinates, filters), to `https://worldmonitor.app/mcp` over HTTPS.
- Sign-in uses WorldMonitor's OAuth flow. The plugin never asks for, stores or reads an API key or any other credential from your machine.
- Nearly every tool only reads. Three investigation actions write to your WorldMonitor account, and only when you ask: pinning, following and voting. They need the `mcp:write` scope. `report_issue` sends a bug or data report to the WorldMonitor maintainers when you ask; it needs no sign-in or `mcp:write` scope and changes nothing on your account. The plugin does not trade, publish, send messages or change account settings.

## Limits of the data

Sources can be partial, delayed or temporarily unavailable, and the tools report stale or missing data explicitly. Conflict datasets lag events by hours to days. Market quotes cover a curated symbol list. None of the output is investment, travel or security advice.

## Links

- Setup guide: https://www.worldmonitor.app/docs/gemini-antigravity
- Privacy: https://www.worldmonitor.app/docs/privacy
- Terms: https://www.worldmonitor.app/docs/terms
- Support: support@worldmonitor.app

## License

MIT. See [LICENSE](LICENSE). The license covers the files in this plugin. The WorldMonitor service and its source code, at https://github.com/koala73/worldmonitor, are licensed separately under AGPL-3.0-only. The license does not grant rights to use the WorldMonitor name or logo except to identify this plugin.
