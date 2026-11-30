import type { MapLayers, PanelConfig } from '@/types';
import {
  ALL_PANELS,
  DEFAULT_MAP_LAYERS,
  DEFAULT_PANELS,
  VARIANT_DEFAULTS,
  getEffectivePanelConfig,
} from '@/config/panels';
import { SITE_VARIANT } from '@/config/variant';
import { CURATED_COUNTRIES } from '@/config/countries';
import { isLayerExecutable, sanitizeLayersForVariant } from '@/config/map-layer-definitions';
import type { RendererKind, MapVariant } from '@/config/map-layer-definitions';
import { isStockResearchPath } from '@/features/stock-research/stock-research-route';
import { ORBITAL_SHARE_KEY } from '@/utils/urlState';
import {
  MISSION_PRESET_STORAGE_KEY,
  type MissionPresetId,
  parseMissionPresetId,
} from '../../shared/mission-domain';

export { MISSION_PRESET_STORAGE_KEY, type MissionPresetId } from '../../shared/mission-domain';
export const MISSION_PRESET_DISMISSED_KEY = 'worldmonitor-mission-preset-dismissed-v1';

export type MissionMapView = 'global' | 'america' | 'mena' | 'eu' | 'asia' | 'latam' | 'africa' | 'oceania';
export type MissionTimeRange = '1h' | '6h' | '24h' | '48h' | '7d' | 'all';

export interface MissionPreset {
  id: MissionPresetId;
  label: string;
  shortLabel: string;
  description: string;
  icon: string;
  view: MissionMapView;
  zoom?: number;
  timeRange: MissionTimeRange;
  panels: string[];
  layers: Array<keyof MapLayers>;
  /** When set, the preset is offered and applicable only on these variants. */
  variants?: string[];
  /** Explicit layouts for variants where the base mission has no coherent native intersection. */
  variantOverrides?: Partial<Record<string, Pick<MissionPreset, 'panels' | 'layers'>>>;
  /**
   * After the preset is applied by the user, open the focus editor so they
   * choose the countries (and dates) it is about (#10453). Skipped for plans
   * that cannot set a focus, and when an agent applies the preset.
   */
  asksForCountries?: boolean;
  /**
   * The preset is only for plans that may set a focus (Pro Business, API
   * Business, Enterprise). Without the entitlement it is not applied and the
   * focus gate is shown instead.
   */
  requiresFocus?: boolean;
}

export interface AppliedMissionPreset {
  preset: MissionPreset;
  panelSettings: Record<string, PanelConfig>;
  panelOrder: string[];
  mapLayers: MapLayers;
}

export interface ResetMissionPresetState {
  panelSettings: Record<string, PanelConfig>;
  panelOrder: string[];
  mapLayers: MapLayers;
}

export interface MissionPickerItem {
  preset: MissionPreset;
  displayLabel: string;
  displayDescription: string;
  primary: boolean;
}

export interface MissionPickerGroups {
  primary: MissionPickerItem[];
  secondary: MissionPickerItem[];
}

export interface MissionCountryJumpOption {
  code: string;
  name: string;
}

const IGNORABLE_MISSION_PROMPT_PARAMS = new Set([
  'ref',
  'wm_referral',
  'lang',
  'fbclid',
  'gclid',
  'msclkid',
  'twclid',
  'ttclid',
  'dclid',
  'wbraid',
  'gbraid',
  'mc_cid',
  'mc_eid',
]);

const PRIMARY_INTENT_PRESENTATION: ReadonlyArray<{
  id: MissionPresetId;
  displayLabel: string;
  displayDescription: string;
}> = [
  {
    id: 'osint-newsroom',
    displayLabel: 'Breaking World News',
    displayDescription: 'Live headlines, regional feeds, webcams, and world events.',
  },
  {
    id: 'macro-market-watch',
    displayLabel: 'Markets & Macro',
    displayDescription: 'Equities, commodities, macro signals, and market breadth.',
  },
  {
    id: 'crisis-desk',
    displayLabel: 'Crisis & Security',
    displayDescription: 'Active conflicts, military posture, instability, and alerts.',
  },
  {
    id: 'country-watcher',
    displayLabel: 'Track a Country',
    displayDescription: 'Instability, sanctions, advisories, and risk in one view.',
  },
];

const FEATURED_COUNTRY_JUMP_CODES = ['US', 'UA', 'IR', 'IL', 'CN', 'TW'] as const;

export const MISSION_PRESETS: readonly MissionPreset[] = [
  {
    id: 'crisis-desk',
    label: 'Crisis Desk',
    shortLabel: 'Crisis',
    description: 'Conflict, posture, instability, and live intelligence.',
    icon: '!',
    view: 'mena',
    zoom: 3.6,
    timeRange: '24h',
    panels: [
      'map',
      'live-news',
      'insights',
      'strategic-posture',
      'cii',
      'strategic-risk',
      'gdelt-intel',
      'cascade',
      'military-correlation',
      'escalation-correlation',
      'ucdp-events',
      'security-advisories',
      'airline-intel',
    ],
    layers: [
      'conflicts',
      'hotspots',
      'military',
      'bases',
      'iranAttacks',
      'ucdpEvents',
      'protests',
      'sanctions',
      'outages',
      'weather',
      'natural',
      'ciiChoropleth',
    ],
  },
  {
    id: 'supply-chain-risk',
    label: 'Supply-Chain Risk',
    shortLabel: 'Supply',
    description: 'Routes, chokepoints, country risk, and commodities.',
    icon: 'S',
    view: 'global',
    zoom: 2.3,
    timeRange: '7d',
    panels: [
      'map',
      'supply-chain',
      'chokepoint-strip',
      'hormuz-tracker',
      'cascade',
      'strategic-risk',
      'cii',
      'commodities',
      'energy-complex',
      'markets',
      'consumer-prices',
    ],
    layers: [
      'tradeRoutes',
      'waterways',
      'ais',
      'cables',
      'pipelines',
      'commodityHubs',
      'commodityPorts',
      'minerals',
      'economic',
      'sanctions',
      'weather',
      'natural',
      'resilienceScore',
    ],
  },
  {
    id: 'energy-security',
    label: 'Energy Security',
    shortLabel: 'Energy',
    description: 'Pipelines, storage, tankers, outages, and disruption logs.',
    icon: 'E',
    view: 'mena',
    zoom: 3.2,
    timeRange: '7d',
    panels: [
      'map',
      'energy-complex',
      'oil-inventories',
      'energy-crisis',
      'pipeline-status',
      'storage-facility-map',
      'fuel-shortages',
      'energy-disruptions',
      'energy-risk-overview',
      'hormuz-tracker',
      'chokepoint-strip',
      'supply-chain',
    ],
    layers: [
      'pipelines',
      'storageFacilities',
      'fuelShortages',
      'liveTankers',
      'ais',
      'tradeRoutes',
      'waterways',
      'commodityPorts',
      'commodityHubs',
      'sanctions',
      'fires',
      'weather',
      'outages',
      'natural',
    ],
  },
  {
    id: 'osint-newsroom',
    label: 'News Seeker',
    shortLabel: 'News',
    description: 'Breaking news, source context, webcams, advisories, and social signal.',
    icon: 'N',
    view: 'global',
    zoom: 2.1,
    timeRange: '24h',
    panels: [
      'map',
      'live-news',
      'gdelt-intel',
      'intel',
      'politics',
      'middleeast',
      'europe',
      'africa',
      'latam',
      'asia',
      'us',
      'social-velocity',
      'live-webcams',
      'security-advisories',
    ],
    layers: [
      'hotspots',
      'conflicts',
      'protests',
      'ucdpEvents',
      'displacement',
      'outages',
      'cyberThreats',
      'webcams',
      'weather',
      'natural',
      'fires',
    ],
  },
  {
    id: 'macro-market-watch',
    label: 'Stock Geek',
    shortLabel: 'Stocks',
    description: 'Stocks, market breadth, earnings, macro signals, and event context.',
    icon: '$',
    view: 'america',
    zoom: 3,
    timeRange: '7d',
    panels: [
      'map',
      'markets',
      'heatmap',
      'market-breadth',
      'earnings-calendar',
      'macro-signals',
      'fear-greed',
      'economic',
      'liquidity-shifts',
      'positioning-247',
      'commodities',
      'energy-complex',
      'consumer-prices',
      'gold-intelligence',
      'etf-flows',
      'stablecoins',
      'crypto',
      'finance',
      'economic-calendar',
    ],
    layers: [
      'stockExchanges',
      'financialCenters',
      'centralBanks',
      'commodityHubs',
      'gulfInvestments',
      'economic',
      'tradeRoutes',
      'pipelines',
      'waterways',
      'sanctions',
      'outages',
      'weather',
      'natural',
    ],
  },
  {
    id: 'tech-ai-watch',
    label: 'Tech / AI Watcher',
    shortLabel: 'Tech',
    description: 'AI labs, startups, chips, cloud, cyber, and regulation signals.',
    icon: 'T',
    view: 'global',
    zoom: 2.4,
    timeRange: '7d',
    panels: [
      'map',
      'live-news',
      'insights',
      'ai',
      'tech',
      'startups',
      'security',
      'policy',
      'hardware',
      'cloud',
      'github',
      'tech-readiness',
      'funding',
      'unicorns',
      'accelerators',
      'events',
      'markets',
      'internet-disruptions',
      'service-status',
      'monitors',
    ],
    layers: [
      'datacenters',
      'startupHubs',
      'techHQs',
      'techEvents',
      'cloudRegions',
      'cables',
      'outages',
      'cyberThreats',
      'natural',
    ],
  },
  {
    id: 'good-news-explorer',
    label: 'Good News Explorer',
    shortLabel: 'Good',
    description: 'Progress, breakthroughs, conservation wins, and clean-energy momentum.',
    icon: '+',
    view: 'global',
    zoom: 2.2,
    timeRange: '7d',
    panels: [
      'map',
      'positive-feed',
      'progress',
      'counters',
      'spotlight',
      'breakthroughs',
      'digest',
      'species',
      'renewable',
    ],
    layers: [
      'positiveEvents',
      'kindness',
      'happiness',
      'speciesRecovery',
      'renewableInstallations',
    ],
  },
  {
    id: 'nq-day-trader',
    label: 'NQ Day Trader',
    shortLabel: 'NQ',
    description: 'E-mini Nasdaq-100 context, catalysts, and curated NQ news.',
    icon: 'N',
    view: 'america',
    zoom: 3.4,
    timeRange: '24h',
    variants: ['finance'],
    panels: [
      'map',
      'nq-pulse',
      'nq-catalysts',
      'nq-news',
      'live-news',
      'heatmap',
      'economic',
      'fear-greed',
      'fsi',
      'yield-curve',
      'markets',
    ],
    layers: [
      'stockExchanges',
      'financialCenters',
      'centralBanks',
      'economic',
      'outages',
    ],
  },
  {
    id: 'country-watcher',
    label: 'Country Watcher',
    shortLabel: 'Watch',
    description: 'Track the countries you care about — instability, sanctions, displacement, and risk in one view.',
    icon: '◉',
    view: 'global',
    zoom: 2.2,
    timeRange: '48h',
    panels: [
      'map',
      'live-news',
      'cii',
      'strategic-risk',
      'sanctions-pressure',
      'security-advisories',
      'gdelt-intel',
      'displacement',
      'population-exposure',
      'economic',
    ],
    layers: [
      'conflicts',
      'hotspots',
      'protests',
      'sanctions',
      'ucdpEvents',
      'ciiChoropleth',
      'outages',
      'natural',
    ],
    variantOverrides: {
      happy: {
        panels: ['map', 'positive-feed', 'progress', 'spotlight', 'species', 'renewable'],
        layers: ['positiveEvents', 'happiness', 'speciesRecovery', 'renewableInstallations'],
      },
    },
    asksForCountries: true,
  },
  {
    id: 'protective-travel',
    label: 'Protective Travel',
    shortLabel: 'Travel',
    description: 'Security, health, aviation and connectivity signals for a trip. Choose the countries and dates.',
    icon: '✈',
    view: 'global',
    zoom: 2.2,
    timeRange: '24h',
    variants: ['full'],
    // Unrest, weather and natural hazards have no panel of their own; they are
    // map layers (protests, weather, natural), so they come in through `layers`.
    panels: [
      'map',
      'live-news',
      'security-advisories',
      'airline-intel',
      'disease-outbreaks',
      'internet-disruptions',
      'live-webcams',
      'cii',
      'monitors',
    ],
    layers: [
      'protests',
      'weather',
      'natural',
      'flights',
      'outages',
      'hotspots',
    ],
    asksForCountries: true,
    requiresFocus: true,
  },
];

const DYNAMIC_PANEL_PREFIXES = ['cw-', 'mcp-'];
const MIN_PRESET_PANEL_MATCHES = 2;
const missionPresetListeners = new Set<(preset: MissionPreset | null) => void>();
let storageDeniedMissionState: MissionPresetId | null | undefined;

export const isDynamicPanel = (key: string): boolean =>
  key === 'runtime-config' || DYNAMIC_PANEL_PREFIXES.some((prefix) => key.startsWith(prefix));

const getVariantDefaultPanels = (variant: string): string[] =>
  VARIANT_DEFAULTS[variant] ?? VARIANT_DEFAULTS.full ?? [];

const hasAnyActiveLayer = (layers: MapLayers): boolean =>
  Object.values(layers).some(Boolean);

const withMapPanel = (panels: string[]): string[] => {
  const ordered = ['map', ...panels.filter((key) => key !== 'map')];
  return Array.from(new Set(ordered));
};

export function getMissionPreset(id: string | null | undefined): MissionPreset | null {
  if (!id) return null;
  return MISSION_PRESETS.find((preset) => preset.id === id) ?? null;
}

export function resolveMissionPresetForVariant(
  preset: MissionPreset,
  variant: string,
): Pick<MissionPreset, 'panels' | 'layers'> {
  return preset.variantOverrides?.[variant] ?? preset;
}

export function isMissionPresetAvailableForVariant(
  preset: MissionPreset,
  variant: string,
): boolean {
  if (!preset.variants || preset.variants.length === 0) return true;
  return preset.variants.includes(variant);
}

export function getMissionPresetsForVariant(variant: string = SITE_VARIANT): readonly MissionPreset[] {
  return MISSION_PRESETS.filter((preset) => isMissionPresetAvailableForVariant(preset, variant));
}

/**
 * Returns true when the arrival URL carries no deep-link parameters, pathname,
 * or share fragment. Campaign, referral, ad-click, and locale params (`utm_*`,
 * `ref`, `wm_referral`, `lang`, `fbclid`, `gclid`, etc.) are ignored so
 * arriving from email or search links still shows the first-visit prompt, while
 * explicit deep links (`c`, `country`, `chokepoint`, `settings`, `q`,
 * `lat`/`lon`, `embed`, `wm_checkout`, `billing`, `checkoutProduct`, `view`,
 * `zoom`, `layers`, `/stocks/...`, `#orbital=...`, etc.) suppress auto-opening.
 */
export function isMissionPromptUrlEligible(
  search: string,
  options?: { pathname?: string; hash?: string },
): boolean {
  if (options?.pathname && isStockResearchPath(options.pathname)) {
    return false;
  }
  if (options?.hash && options.hash.includes(`${ORBITAL_SHARE_KEY}=`)) {
    return false;
  }
  const trimmed = search.trim();
  if (!trimmed || trimmed === '?') return true;
  const params = new URLSearchParams(trimmed);
  for (const key of params.keys()) {
    const normalized = key.trim().toLowerCase();
    if (!normalized) continue;
    if (normalized.startsWith('utm_') || IGNORABLE_MISSION_PROMPT_PARAMS.has(normalized)) {
      continue;
    }
    return false;
  }
  return true;
}

export function getMissionPickerGroups(options: {
  variant?: string;
  includeFocusLocked?: boolean;
} = {}): MissionPickerGroups {
  const variant = options.variant ?? SITE_VARIANT;
  const includeFocusLocked = options.includeFocusLocked ?? false;
  const available = getMissionPresetsForVariant(variant).filter(
    (preset) => includeFocusLocked || !preset.requiresFocus,
  );
  const byId = new Map(available.map((preset) => [preset.id, preset]));
  const primary: MissionPickerItem[] = [];
  const primaryIds = new Set<MissionPresetId>();

  for (const spec of PRIMARY_INTENT_PRESENTATION) {
    const preset = byId.get(spec.id);
    if (!preset) continue;
    primaryIds.add(preset.id);
    primary.push({
      preset,
      displayLabel: spec.displayLabel,
      displayDescription: spec.displayDescription,
      primary: true,
    });
  }

  const secondary: MissionPickerItem[] = available
    .filter((preset) => !primaryIds.has(preset.id))
    .map((preset) => ({
      preset,
      displayLabel: preset.label,
      displayDescription: preset.description,
      primary: false,
    }));

  return { primary, secondary };
}

export function getMissionCountryJumpOptions(): {
  featured: MissionCountryJumpOption[];
  all: MissionCountryJumpOption[];
} {
  const featured: MissionCountryJumpOption[] = [];
  for (const code of FEATURED_COUNTRY_JUMP_CODES) {
    const config = CURATED_COUNTRIES[code];
    if (config) featured.push({ code, name: config.name });
  }
  const all: MissionCountryJumpOption[] = Object.entries(CURATED_COUNTRIES)
    .map(([code, config]) => ({ code, name: config.name }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { featured, all };
}

export function loadStoredMissionPreset(variant: string = SITE_VARIANT): MissionPreset | null {
  if (storageDeniedMissionState !== undefined) {
    const preset = storageDeniedMissionState ? getMissionPreset(storageDeniedMissionState) : null;
    return preset && isMissionPresetAvailableForVariant(preset, variant) ? preset : null;
  }
  try {
    const preset = getMissionPreset(parseMissionPresetId(localStorage.getItem(MISSION_PRESET_STORAGE_KEY)));
    if (!preset || !isMissionPresetAvailableForVariant(preset, variant)) return null;
    return preset;
  } catch {
    return null;
  }
}

export function saveMissionPreset(id: MissionPresetId): void {
  try {
    localStorage.setItem(MISSION_PRESET_STORAGE_KEY, id);
    localStorage.setItem(MISSION_PRESET_DISMISSED_KEY, '1');
    storageDeniedMissionState = undefined;
  } catch {
    storageDeniedMissionState = id;
  }
  notifyMissionPresetListeners(getMissionPreset(id));
}

export function clearMissionPreset(): void {
  try {
    localStorage.removeItem(MISSION_PRESET_STORAGE_KEY);
    localStorage.setItem(MISSION_PRESET_DISMISSED_KEY, '1');
    storageDeniedMissionState = undefined;
  } catch {
    storageDeniedMissionState = null;
  }
  notifyMissionPresetListeners(null);
}

function notifyMissionPresetListeners(preset: MissionPreset | null): void {
  for (const listener of missionPresetListeners) {
    try {
      listener(preset);
    } catch {
      // A consumer cannot interrupt mission application or another consumer.
    }
  }
}

export function onMissionPresetChange(
  listener: (preset: MissionPreset | null) => void,
): () => void {
  missionPresetListeners.add(listener);
  return () => missionPresetListeners.delete(listener);
}

export function isMissionPresetPromptDismissed(): boolean {
  try {
    return localStorage.getItem(MISSION_PRESET_DISMISSED_KEY) === '1';
  } catch {
    return true;
  }
}

export function dismissMissionPresetPrompt(): void {
  try {
    localStorage.setItem(MISSION_PRESET_DISMISSED_KEY, '1');
  } catch {
    // Ignore storage failures.
  }
}

export function applyMissionPresetToState(
  presetId: MissionPresetId,
  currentPanelSettings: Record<string, PanelConfig>,
  defaultLayers: MapLayers = DEFAULT_MAP_LAYERS,
  variant: string = SITE_VARIANT,
): AppliedMissionPreset {
  const preset = getMissionPreset(presetId);
  if (!preset) throw new Error(`Unknown mission preset: ${presetId}`);
  if (!isMissionPresetAvailableForVariant(preset, variant)) {
    throw new Error(`Mission preset ${presetId} is not available on this variant`);
  }

  const resolvedPreset = resolveMissionPresetForVariant(preset, variant);
  const variantPanels = getVariantDefaultPanels(variant);
  const variantPanelSet = new Set(variantPanels);
  const matchingPresetPanels = resolvedPreset.panels.filter((key) => key !== 'map' && variantPanelSet.has(key));
  const useVariantDefaultPanels = matchingPresetPanels.length < MIN_PRESET_PANEL_MATCHES;
  const selectedPanels = useVariantDefaultPanels
    ? withMapPanel(variantPanels)
    : resolvedPreset.panels.filter((key) => key === 'map' || variantPanelSet.has(key));
  const selectedPanelSet = new Set(selectedPanels);
  const nextPanelSettings: Record<string, PanelConfig> = {};
  const allKeys = new Set([
    ...Object.keys(DEFAULT_PANELS),
    ...Object.keys(ALL_PANELS),
    ...Object.keys(currentPanelSettings),
    ...selectedPanels,
  ]);

  for (const key of allKeys) {
    const current = currentPanelSettings[key];
    const resolved = ALL_PANELS[key] ? getEffectivePanelConfig(key, variant) : current;
    if (!resolved) continue;

    if (isDynamicPanel(key)) {
      nextPanelSettings[key] = { ...resolved };
      continue;
    }

    const isKnownPanel = key === 'map' || !!ALL_PANELS[key] || !!current;
    if (!isKnownPanel) continue;

    const shouldEnable = selectedPanelSet.has(key);
    let enabled = shouldEnable;
    if (key === 'map') {
      enabled = true;
    } else if (useVariantDefaultPanels) {
      enabled = shouldEnable && resolved.enabled !== false;
    }

    nextPanelSettings[key] = {
      ...resolved,
      enabled,
    };
  }

  const candidateLayers: MapLayers = { ...defaultLayers };
  for (const key of Object.keys(candidateLayers) as Array<keyof MapLayers>) {
    candidateLayers[key] = false;
  }
  for (const key of resolvedPreset.layers) {
    candidateLayers[key] = true;
  }

  let mapLayers = sanitizeLayersForVariant(candidateLayers, variant as MapVariant);
  if (!hasAnyActiveLayer(mapLayers)) {
    mapLayers = sanitizeLayersForVariant({ ...defaultLayers }, variant as MapVariant);
  }

  return {
    preset,
    panelSettings: nextPanelSettings,
    panelOrder: selectedPanels.filter((key) => key !== 'map'),
    mapLayers,
  };
}

export function resetMissionPresetState(
  currentPanelSettings: Record<string, PanelConfig>,
  defaultLayers: MapLayers = DEFAULT_MAP_LAYERS,
  variant: string = SITE_VARIANT,
): ResetMissionPresetState {
  const variantPanels = VARIANT_DEFAULTS[variant] ?? VARIANT_DEFAULTS.full ?? [];
  const variantPanelSet = new Set(variantPanels);
  const nextPanelSettings: Record<string, PanelConfig> = {};
  const allKeys = new Set([
    ...Object.keys(DEFAULT_PANELS),
    ...Object.keys(ALL_PANELS),
    ...Object.keys(currentPanelSettings),
  ]);

  for (const key of allKeys) {
    const current = currentPanelSettings[key];
    const resolved = ALL_PANELS[key] ? getEffectivePanelConfig(key, variant) : current;
    if (!resolved) continue;
    if (isDynamicPanel(key)) {
      nextPanelSettings[key] = { ...resolved };
      continue;
    }
    nextPanelSettings[key] = {
      ...resolved,
      enabled: key === 'map' || (variantPanelSet.has(key) && resolved.enabled !== false),
    };
  }

  return {
    panelSettings: nextPanelSettings,
    panelOrder: variantPanels.filter((key) => key !== 'map'),
    mapLayers: sanitizeLayersForVariant({ ...defaultLayers }, variant as MapVariant),
  };
}

export function filterMissionLayersForRenderer(
  layers: MapLayers,
  kind: RendererKind,
  fallbackLayers: MapLayers = DEFAULT_MAP_LAYERS,
): MapLayers {
  const filter = (candidateLayers: MapLayers): MapLayers => {
    const next = { ...candidateLayers };
    for (const key of Object.keys(next) as Array<keyof MapLayers>) {
      if (next[key] && !isLayerExecutable(key, kind)) {
        next[key] = false;
      }
    }
    return next;
  };

  const next = filter(layers);
  return hasAnyActiveLayer(next) ? next : filter(fallbackLayers);
}
