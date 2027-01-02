import { loadFromStorage, saveToStorage } from '@/utils';
import { clearPanelColSpanEntry, clearPanelSpanEntry } from '@/utils/panel-storage';

const STORAGE_KEY = 'wm-mcp-panels';
const MAX_PANELS = 10;
export const MIN_MCP_REFRESH_INTERVAL_MS = 60_000;

/** Keep persisted MCP specs and their runtime timers within the supported cadence. */
export function normalizeMcpRefreshIntervalMs(value: unknown): number {
  const interval = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(interval)) return MIN_MCP_REFRESH_INTERVAL_MS;
  return Math.max(MIN_MCP_REFRESH_INTERVAL_MS, Math.floor(interval));
}

export interface McpPreset {
  name: string;
  icon: string;
  description: string;
  serverUrl: string;
  authNote?: string;
  /** Header template for simple API key mode. E.g. "Authorization: Bearer {key}" or "X-Goog-Api-Key: {key}".
   *  When present, the modal shows a single "API KEY" input instead of a raw header field. */
  apiKeyHeader?: string;
  defaultTool?: string;
  defaultArgs?: Record<string, unknown>;
  defaultTitle?: string;
}

/** Quick Connect catalog. Presets only prefill the connect form — /api/mcp-proxy
 *  keeps no host allowlist, so a preset grants no reach a user could not get by
 *  typing the URL. Adding one is therefore a curation decision, not a capability
 *  change.
 *
 *  Every `serverUrl` host here is discovered by scripts/source-attribution.mjs
 *  and must have a curated row in shared/source-attribution-manifest.json, or
 *  `npm run sources:check` and `test:data` go red. After adding a preset, run
 *  `npm run sources:generate`; for a named provider identity, add the host to
 *  PROVIDER_OVERRIDES and bump PROVIDER_IDENTITY_REVIEW. */
export const MCP_PRESETS: McpPreset[] = [
  {
    name: 'Exa Search',
    icon: '🔍',
    description: 'Real-time web search with clean, LLM-ready content from top results',
    serverUrl: 'https://mcp.exa.ai/mcp',
    authNote: 'Requires Authorization: Bearer <EXA_API_KEY> (free tier at exa.ai)',
    apiKeyHeader: 'Authorization: Bearer {key}',
    defaultTool: 'web_search_exa',
    defaultArgs: { query: 'latest geopolitical developments Middle East', numResults: 5 },
    defaultTitle: 'Web Intelligence',
  },
  {
    name: 'Tavily Search',
    icon: '🕵️',
    description: 'AI-optimized web search with source citations and real-time answers',
    serverUrl: 'https://mcp.tavily.com/mcp/',
    authNote: 'Requires Authorization: Bearer <TAVILY_API_KEY> (free tier at tavily.com)',
    apiKeyHeader: 'Authorization: Bearer {key}',
    defaultTool: 'tavily_search',
    defaultArgs: { query: 'breaking news today', search_depth: 'advanced', max_results: 5 },
    defaultTitle: 'Tavily Search',
  },
  {
    name: 'Parallel Search',
    icon: '🧭',
    description: 'Free web search and URL fetching with no account or API key required',
    serverUrl: 'https://search.parallel.ai/mcp',
    defaultTool: 'web_search',
    defaultArgs: {
      objective: 'Find the latest major geopolitical developments',
      search_queries: ['latest geopolitical developments'],
    },
    defaultTitle: 'Parallel Search',
  },
  {
    name: 'Perigon News',
    icon: '📰',
    description: 'Real-time global news search with journalist, company, and topic filters',
    serverUrl: 'https://mcp.perigon.io/v1/mcp',
    authNote: 'Requires Authorization: Bearer <PERIGON_API_KEY> (from perigon.io)',
    apiKeyHeader: 'Authorization: Bearer {key}',
    defaultTool: 'search_articles',
    defaultArgs: { q: 'conflict OR crisis', sortBy: 'date', size: 10 },
    defaultTitle: 'News Feed',
  },
  {
    name: 'Robtex',
    icon: '🛡️',
    description: 'Free DNS intelligence, IP reputation, BGP routing, and network threat data',
    serverUrl: 'https://mcp.robtex.com/mcp',
    defaultTool: 'ip_reputation',
    defaultArgs: { ip: '8.8.8.8' },
    defaultTitle: 'Network Intel',
  },
  {
    name: 'Pyth Price Feeds',
    icon: '📡',
    description: 'Free real-time price feeds for crypto, equities, and FX from Pyth Network',
    serverUrl: 'https://mcp.pyth.network/mcp',
    defaultTool: 'get_latest_price',
    defaultArgs: { symbol: 'Crypto.BTC/USD' },
    defaultTitle: 'Pyth Prices',
  },
  {
    name: 'LunarCrush',
    icon: '🌙',
    description: 'Crypto and stock social sentiment — mentions, engagement, and influencer signals',
    serverUrl: 'https://lunarcrush.ai/mcp',
    authNote: 'Requires Authorization: Bearer <LUNARCRUSH_API_KEY> (from lunarcrush.com)',
    apiKeyHeader: 'Authorization: Bearer {key}',
    defaultTool: 'Cryptocurrencies',
    defaultArgs: { sector: '', sort: 'social_dominance', limit: 20 },
    defaultTitle: 'Crypto Sentiment',
  },
  {
    name: 'Open-Meteo',
    icon: '🌦️',
    description: 'Historical weather and forecasts via a community server — free for non-commercial use',
    // Community-hosted MCP endpoint; weather data by Open-Meteo (CC BY 4.0).
    serverUrl: 'https://open-meteo.caseyjhand.com/mcp',
    defaultTool: 'openmeteo_get_historical',
    defaultArgs: {
      latitude: 33.8938,
      longitude: 35.5018,
      start_date: '2026-03-19',
      end_date: '2026-03-19',
      daily_variables: ['temperature_2m_max', 'temperature_2m_min', 'precipitation_sum'],
      temperature_unit: 'celsius',
      wind_speed_unit: 'kmh',
      precipitation_unit: 'mm',
      timezone: 'auto',
    },
    defaultTitle: 'Historical Weather',
  },
  {
    name: 'Alpha Vantage',
    icon: '📉',
    description: 'Stocks, forex, crypto, and commodities — real-time and historical market data',
    serverUrl: 'https://mcp.alphavantage.co/mcp',
    authNote: 'Requires Authorization: Bearer <ALPHA_VANTAGE_API_KEY> (free at alphavantage.co)',
    apiKeyHeader: 'Authorization: Bearer {key}',
    defaultTool: 'get_quote',
    defaultArgs: { symbol: 'SPY' },
    defaultTitle: 'Market Data',
  },
  {
    name: 'Octagon AI',
    icon: '🔭',
    description: 'Cited investment research across SEC filings, earnings calls, financials, market data and news',
    serverUrl: 'https://mcp.octagonai.co/public-markets/mcp',
    authNote: 'Requires Authorization: Bearer <OCTAGON_API_KEY> (secret key from octagonai.co, free Starter plan)',
    apiKeyHeader: 'Authorization: Bearer {key}',
    defaultTool: 'octagon-agent',
    defaultArgs: { prompt: 'Top three market-moving company headlines today, each with source and time.' },
    defaultTitle: 'Octagon Research',
  },
  {
    name: 'Octagon Prediction Markets',
    icon: '🎯',
    description: 'Kalshi and Polymarket odds with model probabilities, evidence grades and price history',
    serverUrl: 'https://mcp.octagonai.co/prediction-markets/mcp',
    authNote: 'Requires Authorization: Bearer <OCTAGON_API_KEY> (secret key from octagonai.co, free Starter plan)',
    apiKeyHeader: 'Authorization: Bearer {key}',
    defaultTool: 'octagon-prediction-markets-agent',
    defaultArgs: { prompt: 'Fed decision markets: current probabilities', cache: true },
    defaultTitle: 'Prediction Markets',
  },
  {
    name: 'Octagon Podcasts',
    icon: '🎙️',
    description: 'What investors and strategists said on finance podcasts, cited to the episode',
    serverUrl: 'https://mcp.octagonai.co/podcasts/mcp',
    authNote: 'Requires Authorization: Bearer <OCTAGON_API_KEY> (secret key from octagonai.co, free Starter plan)',
    apiKeyHeader: 'Authorization: Bearer {key}',
    defaultTool: 'octagon-podcasts-agent',
    defaultArgs: { prompt: 'Which companies were discussed most on finance podcasts this week?' },
    defaultTitle: 'Podcast Signals',
  },
  {
    name: 'GitHub',
    icon: '🐙',
    description: 'Your repos, issues, PRs, pull requests, and code reviews',
    serverUrl: 'https://api.githubcopilot.com/mcp/',
    authNote: 'Requires Authorization: Bearer <GITHUB_TOKEN>',
    apiKeyHeader: 'Authorization: Bearer {key}',
    defaultTool: 'list_issues',
    defaultArgs: { owner: 'your-org', repo: 'your-repo', state: 'open', per_page: 20 },
    defaultTitle: 'GitHub Issues',
  },
  {
    name: 'Slack',
    icon: '💬',
    description: 'Your team channels, messages, and workspace activity',
    serverUrl: 'https://mcp.slack.com/mcp',
    authNote: 'Requires Authorization: Bearer <SLACK_BOT_TOKEN> (xoxb-...)',
    apiKeyHeader: 'Authorization: Bearer {key}',
    defaultTool: 'slack_get_channel_history',
    defaultArgs: { channel_name: 'general', limit: 20 },
    defaultTitle: 'Slack Feed',
  },
  {
    name: 'Cloudflare Radar',
    icon: '🌐',
    description: 'Live internet traffic, outages, BGP anomalies, and attack trends',
    serverUrl: 'https://radar.mcp.cloudflare.com/mcp',
    authNote: 'Requires Authorization: Bearer <CF_API_TOKEN> (from Cloudflare dashboard)',
    apiKeyHeader: 'Authorization: Bearer {key}',
    defaultTool: 'get_traffic_anomalies',
    defaultArgs: { limit: 10, dateRange: '7d' },
    defaultTitle: 'Internet Radar',
  },
  {
    name: 'Google Maps',
    icon: '🗺️',
    description: 'Location search, place details, directions, and geocoding',
    serverUrl: 'https://mapstools.googleapis.com/mcp',
    authNote: 'Requires X-Goog-Api-Key: <GOOGLE_MAPS_API_KEY>',
    apiKeyHeader: 'X-Goog-Api-Key: {key}',
    defaultTool: 'maps_search_places',
    defaultArgs: { query: 'airports near Beirut', radius: 100000 },
    defaultTitle: 'Maps',
  },
  {
    name: 'PostgreSQL',
    icon: '🗄️',
    description: 'Query any PostgreSQL database you own or have access to',
    serverUrl: 'https://your-pg-mcp-server.example.com/mcp',
    authNote: 'Self-hosted — replace URL with your own PostgreSQL MCP server',
    defaultTool: 'query',
    defaultArgs: { sql: 'SELECT * FROM events ORDER BY created_at DESC LIMIT 20' },
    defaultTitle: 'My Database',
  },
  {
    name: 'Browser Fetch',
    icon: '📄',
    description: 'Fetch and read any public URL as plain text or markdown via Cloudflare Browser Rendering',
    serverUrl: 'https://browser.mcp.cloudflare.com/mcp',
    authNote: 'Requires Authorization: Bearer <CF_API_TOKEN> (from Cloudflare dashboard)',
    apiKeyHeader: 'Authorization: Bearer {key}',
    defaultTool: 'fetch',
    defaultArgs: { url: 'https://example.com', maxLength: 5000 },
    defaultTitle: 'Web Fetch',
  },
  {
    name: 'Linear',
    icon: '📋',
    description: 'Your issues, projects, cycles, and team roadmap',
    serverUrl: 'https://mcp.linear.app/mcp',
    authNote: 'Requires Authorization: Bearer <LINEAR_API_KEY>',
    apiKeyHeader: 'Authorization: Bearer {key}',
    defaultTool: 'list_issues',
    defaultArgs: { filter: { state: { type: { eq: 'started' } } }, first: 20 },
    defaultTitle: 'Linear Issues',
  },
  {
    name: 'Sentry',
    icon: '🐛',
    description: 'Live error rates, recent exceptions, and release health',
    serverUrl: 'https://mcp.sentry.dev/mcp',
    authNote: 'Requires Authorization: Bearer <SENTRY_AUTH_TOKEN>',
    apiKeyHeader: 'Authorization: Bearer {key}',
    defaultTool: 'get_issues',
    defaultArgs: { organization_slug: 'your-org', project_slug: 'your-project', limit: 20 },
    defaultTitle: 'Sentry Errors',
  },
  {
    name: 'Datadog',
    icon: '📈',
    description: 'Metrics, monitors, dashboards, and infrastructure alerts',
    serverUrl: 'https://mcp.datadoghq.com/api/unstable/mcp-server/mcp',
    authNote: 'Requires DD-API-KEY: <KEY> and DD-APPLICATION-KEY: <KEY> headers (from Datadog → Organization Settings → API Keys)',
    defaultTool: 'get_active_monitors',
    defaultArgs: { tags: [], count: 20 },
    defaultTitle: 'Datadog Monitors',
  },
  {
    name: 'Stripe',
    icon: '💳',
    description: 'Revenue, charges, subscriptions, and payment activity',
    serverUrl: 'https://mcp.stripe.com/',
    authNote: 'Requires Authorization: Bearer <STRIPE_SECRET_KEY>',
    apiKeyHeader: 'Authorization: Bearer {key}',
    defaultTool: 'retrieve_balance',
    defaultArgs: {},
    defaultTitle: 'Stripe Balance',
  },
  {
    name: 'Notion',
    icon: '📝',
    description: 'Search and query your Notion databases, pages, and notes',
    serverUrl: 'https://mcp.notion.com/mcp',
    authNote: 'Requires Authorization: Bearer <NOTION_INTEGRATION_TOKEN>',
    apiKeyHeader: 'Authorization: Bearer {key}',
    defaultTool: 'search',
    defaultArgs: { query: '', filter: { value: 'database', property: 'object' }, page_size: 20 },
    defaultTitle: 'Notion',
  },
  {
    name: 'Airtable',
    icon: '🏗️',
    description: 'Query records from any Airtable base you own',
    serverUrl: 'https://mcp.airtable.com/mcp',
    authNote: 'Requires Authorization: Bearer <AIRTABLE_PERSONAL_ACCESS_TOKEN>',
    apiKeyHeader: 'Authorization: Bearer {key}',
    defaultTool: 'list_records',
    defaultArgs: { baseId: 'appXXXXXXXXXXXXXX', tableId: 'tblXXXXXXXXXXXXXX', maxRecords: 20 },
    defaultTitle: 'Airtable Records',
  },
  {
    name: 'Data Commons',
    icon: '🌍',
    description: 'Google\'s open knowledge graph — global stats on health, economy, demographics, and more',
    serverUrl: 'https://api.datacommons.org/mcp',
    authNote: 'Requires x-api-key: <API_KEY> (free at console.cloud.google.com)',
    apiKeyHeader: 'x-api-key: {key}',
    defaultTool: 'search_indicators',
    defaultArgs: { query: 'GDP per capita' },
    defaultTitle: 'Data Commons',
  },
];

export interface McpToolDef {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpPanelSpec {
  id: string;
  title: string;
  serverUrl: string;
  customHeaders: Record<string, string>;
  toolName: string;
  toolArgs: Record<string, unknown>;
  refreshIntervalMs: number;
  createdAt: number;
  updatedAt: number;
}

export function loadMcpPanels(): McpPanelSpec[] {
  return loadFromStorage<McpPanelSpec[]>(STORAGE_KEY, []);
}

/** Returns false when the browser refused the write. */
export function saveMcpPanel(spec: McpPanelSpec): boolean {
  const existing = loadMcpPanels().filter(p => p.id !== spec.id);
  const normalizedSpec = {
    ...spec,
    refreshIntervalMs: normalizeMcpRefreshIntervalMs(spec.refreshIntervalMs),
  };
  const updated = [...existing, normalizedSpec].slice(-MAX_PANELS);
  return saveToStorage(STORAGE_KEY, updated);
}

/** Returns false when the browser refused the write, so it comes back on the next load. */
export function deleteMcpPanel(id: string): boolean {
  const updated = loadMcpPanels().filter(p => p.id !== id);
  const saved = saveToStorage(STORAGE_KEY, updated);
  clearPanelSpanEntry(id);
  clearPanelColSpanEntry(id);
  return saved;
}

export function getMcpPanel(id: string): McpPanelSpec | null {
  return loadMcpPanels().find(p => p.id === id) ?? null;
}
