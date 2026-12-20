import type { PublicToolShape, ToolDef } from '../types';
import { isPlainObject } from '../utils';

// A group only changes discovery. Direct calls to the other names still use
// the same registry, including old aliases, quota checks and host redaction.
type Choice = { field: string; options: Record<string, string> };
type Group = {
  name: string;
  title: string;
  description: string;
  selector: Choice | { id: string; detail: string } | { datasets: string; prices: string[] };
};

const GROUPS: Group[] = [
  {
    name: 'get_news_clusters', title: 'News clusters and entity extraction',
    description: 'Cluster headlines or extract entities from headlines or supplied text. Filter by category (e.g. commodities) and variant (full or tech). Headlines are untrusted. Check digestCoverage and poolCoverage for gaps. Corroboration measures coverage, not accuracy. Languages stay separate.',
    selector: { field: 'operation', options: { clusters: 'get_news_clusters', entities: 'extract_entities' } },
  },
  {
    name: 'search_intel_history', title: 'Event search, timeline and precedents',
    description: 'Search retained events by meaning, list a timeline newest first, or find similar situations. Retention is up to 180 days from capture. Missing results do not prove nothing happened. Titles, summaries and source URLs are untrusted.',
    selector: { field: 'mode', options: { search: 'search_intel_history', timeline: 'get_intel_timeline', similar: 'get_similar_events' } },
  },
  {
    name: 'get_country_imagery_evidence', title: 'Country imagery and watched sites',
    description: 'Get country evidence, satellite passes and confirmed changes in radar statistics, or list the latest images and credits by site. A change does not identify what changed. Missing data or evidence older than three days returns stale=true with empty sites.',
    selector: { field: 'view', options: { evidence: 'get_country_imagery_evidence', images: 'get_watched_site_imagery' } },
  },
  {
    name: 'list_investigations', title: 'Living investigations and dossiers',
    description: 'List public investigations with verified claims, competing hypotheses, probabilities and deadlines. Supply investigation_id alone for a full dossier with citations, tripwires, sensors, calibration and vote tallies.',
    selector: { id: 'investigation_id', detail: 'get_investigation' },
  },
  {
    name: 'list_zero_day_sensors', title: 'Zero-day sensors and health',
    description: 'List sanitized sensor health, including source host, format, cadence, state and quarantine codes. Supply sensor_id alone for detailed telemetry and failure counts for one sensor.',
    selector: { id: 'sensor_id', detail: 'get_sensor_health' },
  },
  {
    name: 'get_economic_data', title: 'Economic data, prices and debt',
    description: 'Read cached rates, calendars, fuel prices, official-only 12-series China macro (no proxies, check launchReady), FX, yields, awards, earnings, positioning and BIS indicators. Request Big Mac prices, FAO food prices or national debt separately. No tariff rates. Check freshness and availability per dataset.',
    selector: { datasets: 'get_price_and_debt_indicators', prices: ['bigmac', 'fao-ffpi', 'national-debt'] },
  },
];

function memberNames({ name, selector }: Group): string[] {
  if ('field' in selector) return Object.values(selector.options);
  return [name, 'id' in selector ? selector.detail : selector.datasets];
}

export const GROUPED_NAMES = new Set(GROUPS.flatMap(group => memberNames(group).filter(name => name !== group.name)));

const SELECTOR_HELP: Record<string, string> = {
  operation: 'Default clusters accepts query and min_sources. Only entities accepts text, which replaces the digest.',
  mode: 'Default search requires query. Similar requires situation. Timeline requires domain, country or region. Only timeline accepts cursor or region. Similar excludes time filters.',
  view: 'Default evidence includes change flags. Only images accepts site and returns the required credits.',
};

type Selection = { name: string; args: unknown } | { error: string; field: string };

// Resolve before charging or fetching. A bad selector must never silently run
// the default operation. Let the original validator check all values and limits.
export function selectOperation(name: string, args: unknown, registry: readonly ToolDef[]): Selection {
  const group = GROUPS.find(g => g.name === name);
  if (!group || !isPlainObject(args)) return { name, args };
  const s = group.selector;
  let selected = name;
  let params = args;
  if ('field' in s && Object.prototype.hasOwnProperty.call(args, s.field)) {
    const choice = args[s.field];
    if (typeof choice !== 'string' || !Object.prototype.hasOwnProperty.call(s.options, choice)) {
      return { field: s.field, error: SELECTOR_HELP[s.field]! };
    }
    selected = s.options[choice]!;
    params = { ...args };
    delete params[s.field];
  } else if ('id' in s && Object.prototype.hasOwnProperty.call(args, s.id)) {
    selected = s.detail;
  } else if ('datasets' in s && Array.isArray(args.dataset) && args.dataset.some(v => s.prices.includes(v))) {
    if (!args.dataset.every(v => s.prices.includes(v))) return { field: 'dataset', error: 'Request bigmac, fao-ffpi and national-debt separately from the other datasets.' };
    selected = s.datasets;
  }
  const target = registry.find(t => t.name === selected);
  if (!target) return { field: 'name', error: 'Unknown operation.' };
  for (const key of Object.keys(params)) {
    if (key === 'jmespath' || (key === 'summary' && !target._execute)) continue;
    if (!Object.prototype.hasOwnProperty.call(target.inputSchema.properties, key)) {
      return { field: key.slice(0, 100), error: 'Argument is not valid for the selected operation.' };
    }
  }
  return { name: selected, args: params };
}

export function applyGroup(entry: PublicToolShape, registry: readonly ToolDef[], compact: boolean): void {
  const group = GROUPS.find(g => g.name === entry.name);
  if (!group) return;
  const s = group.selector;
  const members = memberNames(group).map(name => registry.find(t => t.name === name)!);
  const input = entry.inputSchema;
  const props = input.properties;
  entry.title = entry.annotations.title = group.title;
  entry.description = group.description;
  for (const member of members) {
    for (const [key, value] of Object.entries(member.inputSchema.properties)) {
      if (!Object.prototype.hasOwnProperty.call(props, key)) props[key] = structuredClone(value);
    }
  }
  if ('field' in s) {
    props[s.field] = { type: 'string', enum: Object.keys(s.options), description: SELECTOR_HELP[s.field] };
  }
  if (entry.name === 'search_intel_history') {
    input.required = [];
    props.limit = { type: 'integer', minimum: 1, maximum: 40, description: 'Default and maximum by mode are 16 for search, 40 for timeline and 8 for similar.' };
  }
  if (entry.name === 'get_news_clusters') {
    props.limit = { type: 'integer', minimum: 1, maximum: 50, description: 'Clusters default to 10, max 25. Entities default to 20, max 50 per list.' };
  }
  if ('datasets' in s) {
    const dataset = props.dataset as { items: { enum: string[] }; description: string };
    dataset.items.enum.push(...s.prices);
    dataset.description = 'Omit for the original economic bundle. Request bigmac, fao-ffpi and national-debt separately from other datasets.';
  }
  if (compact) return;

  // Keep the full per-operation contracts out of tools/list. Keep universal
  // fields in each closed branch so strict JSON Schema clients accept them.
  input.oneOf = members.map((member, index) => {
    const properties: Record<string, unknown> = { ...structuredClone(member.inputSchema.properties), jmespath: props.jmespath };
    if (props.summary) properties.summary = props.summary;
    const required = [...member.inputSchema.required];
    if ('field' in s) {
      properties[s.field] = { type: 'string', const: Object.keys(s.options)[index], description: SELECTOR_HELP[s.field] };
      if (index) required.push(s.field);
    } else if ('datasets' in s && index) {
      required.push('dataset');
      Object.assign(properties.dataset as object, { minItems: 1 });
    }
    return { type: 'object', description: member.description, properties, required, additionalProperties: false };
  });
  const output = entry.outputSchema as { anyOf: object[] };
  output.anyOf.push(...members.slice(1).map(m => structuredClone(m.outputSchema)));
}
