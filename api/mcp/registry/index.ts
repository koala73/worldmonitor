import { loadToolAliases } from '../alias';
import { applyGroup, GROUPED_NAMES } from './_operation-groups';
import { applyListingCopy } from './_list-copy';
import { stripBillingCopy } from '../chatgpt-copy';
import { TOOL_DESCRIPTION_MAX_BYTES } from '../constants';
import { CHATGPT_HIDDEN_TOOLS, CLAUDE_DIRECTORY_HIDDEN_TOOLS } from '../host-policy';
import { JMESPATH_SCHEMA } from '../jmespath';
import { RESPONSE_MODE_SCHEMA, SPOKEN_LANGUAGE_SCHEMA } from '../spoken';
import { advertisedOutputSchema } from '../structured-content';
import type { McpAccessClass, PublicToolShape, ToolDef } from '../types';
import { compressDescription, utf8ByteLength } from '../utils';
import { CACHE_TOOLS, RETIRED_CACHE_TOOLS } from './cache-tools';
import { NLP_TOOLS } from './nlp-tools';
import { orbitalSiteImageryTools } from './_orbital-site-imagery';
import { RETIRED_RPC_TOOLS, RPC_TOOLS } from './rpc-tools';
import { COUNTRY_VIEW_TOOLS } from './country-view';
import { NEWS_DASHBOARD_TOOLS } from './news-dashboard';
import { SOURCE_TOOLS } from './source-tools';
import { MACRO_TOOLS } from './macro-tools';
import { STOCK_TOOLS } from './stock-tools';
import { COST_SHOCK_TOOLS } from './cost-shock-tools';
import { PUBLIC_DOMAIN_TOOLS } from './public-domain-tools';
import { TARIFF_TOOLS } from './tariff-tools';
import { WEBCAM_TOOLS } from './webcam-tools';

// `openai/toolInvocation` status labels for every tool that renders a ui://
// view. Keyed by tool name; tests/mcp-view-metadata.test.mjs fails if a tool
// with a UI resource has no entry here.
const TOOL_INVOCATION_LABELS: Record<string, { invoking: string; invoked: string }> = {
  get_market_data: { invoking: 'Loading market data…', invoked: 'Loaded market data' },
  get_conflict_events: { invoking: 'Loading conflict events…', invoked: 'Loaded conflict events' },
  get_news_intelligence: { invoking: 'Loading news intelligence…', invoked: 'Loaded news intelligence' },
  get_natural_disasters: { invoking: 'Loading natural disasters…', invoked: 'Loaded natural disasters' },
  get_prediction_markets: { invoking: 'Loading prediction markets…', invoked: 'Loaded prediction markets' },
  get_chokepoint_status: { invoking: 'Loading chokepoint status…', invoked: 'Loaded chokepoint status' },
  get_forecast_predictions: { invoking: 'Loading forecasts…', invoked: 'Loaded forecasts' },
  get_world_brief: { invoking: 'Loading the world brief…', invoked: 'Loaded the world brief' },
  get_country_brief: { invoking: 'Loading the country brief…', invoked: 'Loaded the country brief' },
  get_country_risk: { invoking: 'Loading country risk…', invoked: 'Loaded country risk' },
  open_news_dashboard: { invoking: 'Opening the news dashboard…', invoked: 'Opened the news dashboard' },
  open_country_brief: { invoking: 'Opening the country brief…', invoked: 'Opened the country brief' },
};
import { FEEDBACK_TOOLS } from './feedback-tools';
import { INVESTIGATIONS_TOOLS } from './_investigations-tools';
import { TRAVEL_RISK_TOOLS } from './travel-risk-tool';

// Merged tool registry — cache tools first (no `_execute`), then RPC tools
// (with `_execute`), then the NLP utilities. Order is observable: `tools/list`
// emits tools in this same order, and `describe_tool({tool_name: 'nonexistent'})`
// returns the available-list sorted before responding. NLP_TOOLS is appended
// last so extracting it from rpc-tools.ts left every other tool's position
// unchanged. SOURCE_TOOLS is appended after it for the same reason.
export const TOOL_REGISTRY: ToolDef[] = [...CACHE_TOOLS, ...RPC_TOOLS, ...NLP_TOOLS, ...SOURCE_TOOLS, ...NEWS_DASHBOARD_TOOLS, ...MACRO_TOOLS, ...STOCK_TOOLS, ...COST_SHOCK_TOOLS, ...PUBLIC_DOMAIN_TOOLS, ...COUNTRY_VIEW_TOOLS, ...TARIFF_TOOLS, ...WEBCAM_TOOLS, ...FEEDBACK_TOOLS, ...TRAVEL_RISK_TOOLS, ...orbitalSiteImageryTools(), ...INVESTIGATIONS_TOOLS];
export const RETIRED_TOOLS: ToolDef[] = [...RETIRED_RPC_TOOLS, ...RETIRED_CACHE_TOOLS];
// The execution registry also contains compatibility names for operations
// now advertised through a selector on another tool.
export const LISTED_TOOL_REGISTRY = TOOL_REGISTRY.filter(tool => !GROUPED_NAMES.has(tool.name));

export const FREE_TIER_TOOL_NAMES: ReadonlySet<string> = new Set(
  TOOL_REGISTRY.filter((tool) => tool._freeTier === true).map((tool) => tool.name),
);

/** Tools whose pre-check must read a current `travelRiskAssessment` flag (#10451). */
export const TRAVEL_RISK_TOOL_NAMES: ReadonlySet<string> = new Set(
  TOOL_REGISTRY.filter((tool) => tool._planFeature === 'travelRiskAssessment').map((tool) => tool.name),
);

/**
 * Account tools stay authenticated but never spend an allowance or quota slot:
 * the metadata reads, and `start_upgrade` (#9144), which an agent most needs
 * exactly when the allowance is spent.
 */
export function isQuotaExemptMetadataTool(tool: ToolDef): boolean {
  return tool.name === 'describe_tool' || tool.name === 'get_mcp_allowance' || tool.name === 'start_upgrade';
}

/**
 * What one `tools/call` COSTS, in REST-request units.
 *
 * Whether that cost is charged is `reserveQuota`'s call: only an `api`
 * allowance pays the weight, because only there is an MCP call meant to be
 * comparable to a REST request. A dedicated MCP allowance charges one unit per
 * call regardless of what this returns.
 *
 * A cache tool answers from the Upstash bootstrap cache and costs what a REST
 * request costs, so it charges 1. A tool with `_execute` fetches downstream
 * through the gateway, which `server/gateway.ts` deliberately exempts from the
 * per-account meter for internal-MCP callers — so the edge has to charge that
 * work here or it goes unbilled entirely.
 *
 * Most execution tools make one downstream call. Per-tool overrides cover
 * the maximum fan-out of country briefs (two) and airspace (four when split
 * at the dateline). The weight is fixed before execution, including when a
 * request selects fewer sources or needs only one longitude interval.
 */
export function toolWeight(tool: ToolDef): number {
  if (tool._weight !== undefined) return tool._weight;
  return tool._execute === undefined ? 1 : 2;
}

/** Single access classifier used by tools/list, describe_tool, and resources. */
export function toolAccess(tool: ToolDef): McpAccessClass {
  if (tool._subscriptionOnly) return 'subscription';
  if (tool._freeTier === true) return 'free';
  // Local metadata escape hatch: authenticated free accounts may call it and
  // dispatch exempts it from both the allowance and Pro daily quota.
  if (isQuotaExemptMetadataTool(tool)) return 'free-account';
  return tool._execute === undefined ? 'free-account' : 'subscription';
}

export const TOOL_ALIASES = loadToolAliases(TOOL_REGISTRY, RETIRED_TOOLS, toolAccess);

// Public shape for tools/list — strips internal _-prefixed fields, adds MCP
// annotations, and injects the universal `summary` flag (issue #3678) into
// every cache tool's advertised schema. Cache tools are uniformly summarisable;
// RPC/_execute tools have bespoke response shapes and aren't covered.
export const SUMMARY_SCHEMA = {
  type: 'boolean',
  description: 'Return counts and 3-item samples instead of full lists.',
} as const;

// Collision guard — fail fast at module load if a future PR hand-declares
// `jmespath` (or `summary` on a cache tool) on a tool's inputSchema. The
// universal injection below would silently overwrite the hand-declared
// version; failing loud forces the author to resolve the duplication.
for (const tool of TOOL_REGISTRY) {
  const props = tool.inputSchema.properties;
  if (props && 'jmespath' in props) {
    throw new Error(`api/mcp/registry/index.ts: tool "${tool.name}" declares its own 'jmespath' property — collides with universal JMESPATH_SCHEMA injection. Remove the per-tool declaration.`);
  }
  if (tool._execute === undefined && props && 'summary' in props) {
    throw new Error(`api/mcp/registry/index.ts: cache tool "${tool.name}" declares its own 'summary' property — collides with universal SUMMARY_SCHEMA injection. Remove the per-tool declaration.`);
  }
  if (props && 'response_mode' in props) {
    throw new Error(`api/mcp/registry/index.ts: tool "${tool.name}" declares its own 'response_mode' property — collides with the RESPONSE_MODE_SCHEMA injection for tools with a _spoken narrator. Remove the per-tool declaration.`);
  }
  if (props && 'spoken_language' in props) {
    throw new Error(`api/mcp/registry/index.ts: tool "${tool.name}" declares its own 'spoken_language' property — collides with the SPOKEN_LANGUAGE_SCHEMA injection for tools with a _spoken narrator. Remove the per-tool declaration.`);
  }
}

// Shared public-shape builder (v1.5.0). SINGLE source of truth for what
// `tools/list` and `describe_tool` emit. Both surfaces go through this
// helper so they can never drift.
//
// Always recursively deep-clones property schemas AND the injected
// SUMMARY_SCHEMA / JMESPATH_SCHEMA consts via `structuredClone`. Without
// this, mutating any returned property (including nested `enum` / `items.enum`
// arrays, e.g. `get_market_data.asset_class.items.enum`) would corrupt
// the registry or the module-level schema consts. Codex Round 2 explicitly
// flagged shallow `{ ...prop }` as insufficient for these shapes.
//
// `_*`-prefixed internal fields (_apiPaths, _cacheKeys,
// _freshnessChecks, _coverageKeys, _postFilter, _execute)
// are NEVER enumerated — the function only constructs a fresh object with
// the public-shape fields (name, description, inputSchema, annotations).
//
// tools/list uses authored short copy. describe_tool keeps the original
// field help, full per-operation contracts and structured result schemas.
export function buildPublicTool(
  tool: ToolDef,
  opts: { compressDescriptions: boolean },
): PublicToolShape {
  const isCacheTool = tool._execute === undefined;

  // Recursively clone each property schema. Handles both direct `enum: [...]`
  // arrays and nested `items.enum: [...]` arrays — both shapes appear in
  // TOOL_REGISTRY (e.g. get_market_data's `asset_class.items.enum` and
  // `get_news_intelligence.topic.enum`). `structuredClone` is a Web Platform
  // global on Vercel edge + Node 18+ (no polyfill needed).
  const clonedProperties: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(tool.inputSchema.properties)) {
    clonedProperties[key] = structuredClone(value);
  }

  // Inject the universal schemas as CLONES, not bare references, so that
  // mutating `result.inputSchema.properties.jmespath.description` doesn't
  // corrupt the module-level JMESPATH_SCHEMA const.
  if (isCacheTool) {
    clonedProperties.summary = structuredClone(SUMMARY_SCHEMA);
  }
  // Universal, except tools that opt out via `_noJmespath` (currently only
  // `start_upgrade`, where projecting away checkoutUrl would waste a checkout
  // admission). A licence-bearing tool declares `_attribution` instead, and the
  // dispatcher re-attaches its sources to every projection
  // (shared/attribution-rider.ts).
  if (!tool._noJmespath) {
    clonedProperties.jmespath = structuredClone(JMESPATH_SCHEMA);
  }
  // Spoken mode (#9722) is advertised only where a narrator exists; the
  // validator rejects it elsewhere rather than silently returning the full
  // payload to a voice agent that asked for sentences.
  if (tool._spoken) {
    clonedProperties.response_mode = structuredClone(RESPONSE_MODE_SCHEMA);
    clonedProperties.spoken_language = structuredClone(SPOKEN_LANGUAGE_SCHEMA);
  }

  // tools/list (compressDescriptions) swaps in the compact form of a schema
  // too large or deep for the list budgets and drops its oneOf branches.
  const compactInput = opts.compressDescriptions && tool._listInputProperties !== undefined;
  if (compactInput) {
    for (const [key, value] of Object.entries(tool._listInputProperties ?? {})) {
      clonedProperties[key] = structuredClone(value);
    }
  }

  const description = opts.compressDescriptions
    ? compressDescription(tool.description, TOOL_DESCRIPTION_MAX_BYTES)
    : tool.description;

  const publicTool: PublicToolShape = {
    name: tool.name,
    title: tool.title,
    description,
    inputSchema: {
      type: tool.inputSchema.type,
      properties: clonedProperties,
      required: [...tool.inputSchema.required],
      ...(tool.inputSchema.oneOf && !compactInput ? { oneOf: structuredClone(tool.inputSchema.oneOf) } : {}),
      ...(tool.inputSchema.additionalProperties === false ? { additionalProperties: false as const } : {}),
    },
    // Deep-clone for the same reason as inputSchema.properties — mutating the
    // returned object must not corrupt the module-level outputSchema literal.
    // Advertised as `anyOf [documented shape, projection / soft-envelope
    // shapes]` so the `structuredContent` every call returns validates in a
    // strict client whatever the response kind (api/mcp/structured-content.ts).
    // describe_tool only. tools/list leaves it out: the output schemas were
    // 515 KB of a 775 KB list and nested up to 20 levels, past what the Claude
    // Connectors Directory accepts (constants.ts TOOL_LIST_MAX_BYTES). The spec
    // allows `structuredContent` without an advertised schema.
    ...(opts.compressDescriptions ? {} : {
      outputSchema: advertisedOutputSchema(structuredClone(tool.outputSchema), {
        permitDeprecation: TOOL_ALIASES.targetNames().has(tool.name),
        permitSpoken: tool._spoken !== undefined,
      }),
    }),
    // Per-tool annotations declared on each registry entry (v1.7.0).
    // Deep-cloned so a mutating client can't poison the registry literal —
    // matches the inputSchema.properties + outputSchema treatment above.
    // The spec's annotations.title repeats the top-level title: some hosts,
    // including the Claude Connectors Directory, read only this one.
    annotations: { title: tool.title, ...structuredClone(tool.annotations) },
    _meta: {
      'worldmonitor/access': toolAccess(tool),
      'worldmonitor/weight': toolWeight(tool),
    },
  };

  // MCP Apps (`io.modelcontextprotocol/ui`) — translate the tool's internal
  // `_uiResourceUri` into the spec-reserved public `_meta`. Emit BOTH the
  // nested `ui.resourceUri` (current form) and the flat `ui/resourceUri`
  // (deprecated legacy alias) so hosts on either revision resolve the shell.
  // Only tools with an interactive UI surface carry the UI-specific fields;
  // every tool carries the agent-facing access marker initialized above.
  if (tool._uiResourceUri) {
    publicTool._meta.ui = { resourceUri: tool._uiResourceUri };
    publicTool._meta['ui/resourceUri'] = tool._uiResourceUri;
    const invocation = TOOL_INVOCATION_LABELS[tool.name];
    if (invocation) {
      // ChatGPT reads the two flat keys (OpenAI Apps reference, tool descriptor
      // _meta, <= 64 chars each); the nested object is what the MCP platform
      // scanner checks. Both carry the same strings.
      publicTool._meta['openai/toolInvocation/invoking'] = invocation.invoking;
      publicTool._meta['openai/toolInvocation/invoked'] = invocation.invoked;
      publicTool._meta['openai/toolInvocation'] = { ...invocation };
    }
    if (tool._openaiEntrypoints) {
      publicTool._meta['openai/ui'] = { entrypoints: structuredClone(tool._openaiEntrypoints) };
    }
    if (tool._antigravityEntrypoints) {
      publicTool._meta['com.google.antigravity/ui'] = { entrypoints: structuredClone(tool._antigravityEntrypoints) };
    }
  }

  applyGroup(publicTool, TOOL_REGISTRY, opts.compressDescriptions);
  if (opts.compressDescriptions) applyListingCopy(publicTool);
  return publicTool;
}

export const TOOL_LIST_RESPONSE = LISTED_TOOL_REGISTRY.map((tool) => buildPublicTool(tool, { compressDescriptions: true }));

// What a ChatGPT request lists (see ../host-policy.ts): every tool except the
// hidden ones, with copy that states plan facts without promoting or pricing a
// plan. Descriptions and schema text lose their API-plan weight, allocation and
// subscription wording (../chatgpt-copy.ts), and the call-weight metadata,
// which only prices API-plan calls, is dropped.
const INFORM_ONLY_SCHEMA_DESCRIPTIONS: Readonly<Record<string, string>> = {
  locked: 'Present only for a signed-in free account: datasets withheld from `data` because the current plan does not include them. Their absence means locked, not empty.',
};

// Walks the whole schema, so a field nested under anyOf/oneOf branches is
// rewritten too. `upgradeUrl` is removed from every properties map.
function rewriteSchemaDescriptions(node: unknown): void {
  if (Array.isArray(node)) {
    for (const value of node) rewriteSchemaDescriptions(value);
    return;
  }
  if (!node || typeof node !== 'object') return;
  const record = node as Record<string, unknown>;
  const properties = record.properties as Record<string, { description?: unknown }> | undefined;
  if (properties && typeof properties === 'object') {
    delete properties.upgradeUrl;
    delete properties.upgradeOffer;
    for (const [field, description] of Object.entries(INFORM_ONLY_SCHEMA_DESCRIPTIONS)) {
      const property = properties[field];
      if (property && typeof property === 'object' && typeof property.description === 'string') property.description = description;
    }
  }
  if (Array.isArray(record.required)) {
    record.required = record.required.filter((field) => field !== 'upgradeUrl' && field !== 'upgradeOffer');
  }
  if (typeof record.description === 'string') {
    const description = stripBillingCopy(record.description);
    if (description) record.description = description;
    else delete record.description;
  }
  for (const [key, value] of Object.entries(record)) {
    if (key !== 'description') rewriteSchemaDescriptions(value);
  }
}

export function informOnlyPublicTool(tool: PublicToolShape): PublicToolShape {
  const copy = structuredClone(tool);
  copy.description = stripBillingCopy(copy.description, { keepLead: true });
  rewriteSchemaDescriptions(copy.inputSchema);
  if (copy.outputSchema !== undefined) rewriteSchemaDescriptions(copy.outputSchema);
  if (copy._meta) delete (copy._meta as Record<string, unknown>)['worldmonitor/weight'];
  return copy;
}

const INFORM_ONLY_TOOLS = TOOL_LIST_RESPONSE.map(informOnlyPublicTool);
export const CLAUDE_DIRECTORY_TOOL_LIST_RESPONSE = INFORM_ONLY_TOOLS.filter((tool) => !CLAUDE_DIRECTORY_HIDDEN_TOOLS.has(tool.name));
export const CHATGPT_TOOL_LIST_RESPONSE = INFORM_ONLY_TOOLS.filter((tool) => !CHATGPT_HIDDEN_TOOLS.has(tool.name));

// Tools-list payload is static at module load — precompute its wire size so
// the per-session `mcp.tools_list_emitted` telemetry line doesn't re-stringify
// ~5 KB on every initialize.
export const TOOL_LIST_BYTES = utf8ByteLength(JSON.stringify(TOOL_LIST_RESPONSE));
