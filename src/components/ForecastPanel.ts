import { Panel } from './Panel';
import { escapeHtml, fetchForecastScorecard } from '@/services/forecast';
import type { Forecast } from '@/services/forecast';
import { t } from '@/services/i18n';
import { getForecastMacroRegion } from '../../shared/forecast-macro-regions.js';
import { unsafeRawHtml } from '@/utils/sanitize';
import { setTrustedHtml, trustedHtml } from '@/utils/dom-utils';
import { mergeCachedCaseFiles, needsCaseFileRefetch, shouldFetchCaseFile } from './forecast-case-files';
import { accuracyAuditOverride, type ForecastAccuracyAudit } from '../../shared/forecast-accuracy-audit';
import { panelAccuracyAudit, projectFamilyHistory, projectForecastRecord, projectReliability, renderForecastRecord, renderReliabilityBadge, renderResolutionChips, type FamilyHistory, type ForecastRecord, type ReliabilityTable } from './forecast-record';
import { bindActivationKeys } from '@/utils/activation';
import { semanticText } from '@/utils/theme-colors';
import { getEventElement } from '@/utils/event-element';

const DOMAINS = ['all', 'conflict', 'market', 'supply_chain', 'political', 'military', 'cyber', 'infrastructure'] as const;
const PANEL_MIN_PROBABILITY = 0.1;
// Scored-horizon labels in display order (#7075).
const HORIZON_LABELS = { h24: '24h', d7: '7d', d30: '30d' } as const;

interface ForecastSourceState {
  generatedAt: number;
  degraded: boolean;
  stale: boolean;
  error: string;
}

// Macro region pill values. Each non-empty id matches an entry in the
// ForecastMacroRegionId union emitted by getForecastMacroRegion() (see
// shared/forecast-macro-regions.js). Filtering is entirely client-side:
// this.forecasts stays the full unfiltered set, and the render pipeline
// applies the active macro region on every render so the filter survives
// refresh-time updateForecasts() calls. The '' (empty) id means
// "All Regions" — no filter applied. Forecasts whose region does not
// classify (unknown or 'global') only appear under "All Regions".
const FORECAST_REGIONS = [
  { id: '', label: 'All Regions' },
  { id: 'mena', label: 'MENA' },
  { id: 'east-asia', label: 'East Asia' },
  { id: 'europe', label: 'Europe' },
  { id: 'south-asia', label: 'South Asia' },
  { id: 'sub-saharan-africa', label: 'Africa' },
  { id: 'latam', label: 'LatAm' },
  { id: 'north-america', label: 'N. America' },
] as const;

const DOMAIN_LABELS: Record<string, string> = {
  all: 'All',
  conflict: 'Conflict',
  market: 'Market',
  supply_chain: 'Supply Chain',
  political: 'Political',
  military: 'Military',
  cyber: 'Cyber',
  infrastructure: 'Infra',
};

const DOMAIN_COLORS: Record<string, string> = {
  conflict:       'var(--semantic-critical)',
  market:         'var(--semantic-elevated)',
  supply_chain:   'var(--semantic-info)',
  political:      '#bc8cff',
  military:       'var(--semantic-critical)',
  cyber:          '#bc8cff',
  infrastructure: 'var(--semantic-normal)',
};

// Derived from stateKind — maps to a domain color bucket for the theater card accent
const STATE_KIND_DOMAIN: Record<string, string> = {
  supply_chain_disruption: 'supply_chain',
  freight_disruption:      'supply_chain',
  energy_disruption:       'market',
  energy_price_shock:      'market',
  military_posture:        'military',
  conflict_escalation:     'conflict',
};

// --- Types for simulation theater data -------------------------------------
const PATH_ID_LABELS: Record<string, string> = {
  escalation:     'Escalation',
  containment:    'Containment',
  market_cascade: 'Market Cascade',
};

interface SimulationPath {
  pathId: string;
  label: string;
  summary: string;
  confidence: number;
  keyActors: string[];
}

interface SimulationTheater {
  theaterId: string;
  theaterLabel: string;
  stateKind: string;
  topPaths: SimulationPath[];
  dominantReactions: string[];
  stabilizers: string[];
  invalidators: string[];
}

function parseTheaters(json: string): SimulationTheater[] {
  try {
    const arr = JSON.parse(json);
    if (!Array.isArray(arr)) return [];
    return arr.filter(
      (v): v is SimulationTheater =>
        v && typeof v === 'object' && typeof v.theaterId === 'string' && typeof v.theaterLabel === 'string',
    );
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------

let _styleInjected = false;
function injectStyles(): void {
  if (_styleInjected) return;
  _styleInjected = true;
  const style = document.createElement('style');
  style.textContent = `
    .fc-panel { font-size: calc(var(--fs-body) * var(--wm-panel-effective-scale, 1)); }
    .fc-filters { display: flex; flex-wrap: wrap; gap: 4px; padding: 6px 8px; border-bottom: 1px solid var(--border-color); }

    /* ── NEXUS: theater grid ─────────────────────────────────────────────── */
    .fc-nexus { padding: 8px 0; }
    .fc-theater-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(160px, 1fr)); gap: 8px; margin-bottom: 10px; }
    .fc-theater-card {
      background: var(--panel-bg);
      border: 1px solid var(--border-color);
      border-radius: var(--radius-sm);
      padding: 18px 16px;
      cursor: pointer;
      transition: all 0.2s;
      position: relative;
      overflow: hidden;
    }
    .fc-theater-card::before {
      content: '';
      position: absolute;
      top: 0; left: 0; right: 0;
      height: 2px;
      background: var(--fc-theater-color, var(--semantic-info));
    }
    .fc-theater-card:hover { border-color: var(--border-strong); transform: translateY(-1px); }
    .fc-theater-card.fc-theater-selected { border-color: var(--semantic-info); background: color-mix(in srgb, var(--semantic-info) var(--tint-weak), transparent); }
    .fc-theater-top { display: flex; align-items: flex-start; justify-content: space-between; margin-bottom: 10px; }
    .fc-theater-name { font-size: calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1)); font-weight: var(--fw-strong); line-height: 1.3; color: var(--text-primary); flex: 1; padding-right: 8px; }
    .fc-gauge-wrap { position: relative; width: 38px; height: 38px; flex-shrink: 0; }
    .fc-gauge-svg { width: 38px; height: 38px; transform: rotate(-90deg); }
    .fc-gauge-bg { fill: none; stroke: var(--border-color); stroke-width: 4; }
    .fc-gauge-fill { fill: none; stroke-width: 4; stroke-linecap: round; }
    .fc-gauge-label { position: absolute; top: 50%; left: 50%; transform: translate(-50%,-50%); font-size: calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1)); font-weight: var(--fw-numeral); }
    .fc-theater-path { font-size: calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1)); color: var(--text-secondary); line-height: 1.4; margin-top: 4px; display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
    .fc-path-type { font-size: calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1)); padding: 1px 4px; border-radius: var(--radius-sm); font-weight: var(--fw-strong); letter-spacing: 0.03em; opacity: 0.75; white-space: nowrap; }
    .fc-path-type-escalation    { background: color-mix(in srgb, var(--semantic-critical) var(--tint), transparent); color: var(--semantic-critical-text, var(--semantic-critical)); border: 1px solid color-mix(in srgb, var(--semantic-critical) var(--tint-line), transparent); }
    .fc-path-type-containment   { background: color-mix(in srgb, var(--semantic-normal) var(--tint), transparent); color: var(--semantic-positive-text, var(--semantic-positive)); border: 1px solid color-mix(in srgb, var(--semantic-normal) var(--tint-line), transparent); }
    .fc-path-type-market_cascade { background: color-mix(in srgb, var(--semantic-elevated) var(--tint), transparent); color: var(--semantic-elevated-text, var(--semantic-elevated)); border: 1px solid color-mix(in srgb, var(--semantic-elevated) var(--tint-line), transparent); }
    .fc-cat-tag {
      font-size: calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1)); padding: 1px 5px; border-radius: var(--radius-sm); white-space: nowrap;
      flex-shrink: 0; font-weight: var(--fw-strong); display: inline-block;
    }

    /* ── NEXUS: expanded theater detail ─────────────────────────────────── */
    .fc-theater-detail {
      background: var(--panel-bg);
      border: 1px solid var(--border-color);
      border-radius: var(--radius-sm);
      margin-bottom: 10px;
      overflow: hidden;
    }
    .fc-theater-detail-hdr { padding: 10px 12px; border-bottom: 1px solid var(--border-color); display: flex; align-items: center; gap: 8px; }
    .fc-theater-detail-name { font-size: calc(var(--fs-md) * var(--wm-panel-effective-scale, 1)); font-weight: var(--fw-strong); color: var(--text-primary); }
    .fc-theater-paths { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; padding: 10px 12px; }
    @media (max-width: 480px) { .fc-theater-paths { grid-template-columns: 1fr; } }
    .fc-path-card { background: var(--overlay-subtle); border: 1px solid var(--border-color); border-radius: var(--radius-sm); padding: 9px 10px; }
    .fc-path-label { font-size: calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1)); font-weight: var(--fw-strong); color: var(--text-primary); margin-bottom: 2px; }
    .fc-path-conf { font-size: calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1)); color: var(--text-secondary); margin-bottom: 5px; }
    .fc-path-bar { height: 2px; border-radius: 0; margin: 4px 0; }
    .fc-path-summary { font-size: calc(var(--fs-body) * var(--wm-panel-effective-scale, 1)); color: var(--text-secondary); line-height: 1.5; }
    .fc-path-actors { display: flex; flex-wrap: wrap; gap: 3px; margin-top: 5px; }
    .fc-actor-chip { font-size: calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1)); padding: 1px 5px; border: 1px solid var(--border-color); border-radius: var(--radius-sm); color: var(--text-secondary); background: var(--overlay-subtle); }
    .fc-theater-footer { padding: 8px 12px; border-top: 1px solid var(--border-color); display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 8px; }
    .fc-theater-footer-section { }
    .fc-footer-title { font-size: calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1)); color: var(--text-secondary); text-transform: uppercase; letter-spacing: var(--tracking-caps); margin-bottom: 5px; }
    .fc-footer-item { font-size: calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1)); color: var(--text-secondary); padding: 2px 0; line-height: 1.4; }
    .fc-footer-item::before { content: '›'; margin-right: 4px; }
    .fc-stab-item::before { color: var(--semantic-positive-text, var(--semantic-positive)); }
    .fc-inval-item::before { color: var(--semantic-critical-text, var(--semantic-critical)); }
    .fc-react-item::before { color: var(--semantic-low-text, var(--semantic-info)); }

    /* ── Section label ───────────────────────────────────────────────────── */
    .fc-section-label { font-size: calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1)); text-transform: uppercase; letter-spacing: var(--tracking-caps); color: var(--text-secondary); padding: 6px 8px 4px; }

    /* ── Forecast probability table ──────────────────────────────────────── */
    .fc-prob-table { border: 1px solid var(--border-color); border-radius: var(--radius-sm); overflow: hidden; margin: 0 8px 8px; }
    .fc-prob-hdr { display: grid; grid-template-columns: 1fr 80px 100px 60px; padding: 8px 14px; border-bottom: 1px solid var(--border-color); }
    .fc-prob-hdr span { font-size: calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1)); color: var(--text-secondary); text-transform: uppercase; letter-spacing: var(--tracking-caps); }
    .fc-prob-item { border-bottom: 1px solid var(--border-color); }
    .fc-prob-item:focus-visible { outline: 2px solid var(--text); outline-offset: -2px; }
    .fc-prob-item:last-child { border-bottom: none; }
    .fc-prob-row { display: grid; grid-template-columns: 1fr 80px 100px 60px; align-items: center; padding: 9px 14px; cursor: pointer; transition: background 0.1s; }
    .fc-prob-item:hover .fc-prob-row { background: var(--overlay-subtle); }
    .fc-prob-label { min-width: 0; container-type: inline-size; font-size: calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1)); color: var(--text-secondary); line-height: 1.4; }
    .fc-bar-wrap { display: flex; align-items: center; gap: 8px; }
    .fc-prob-bar-track { flex: 1; height: 4px; background: var(--border-color); border-radius: 0; overflow: hidden; min-width: 40px; }
    .fc-prob-bar-fill { height: 100%; border-radius: 0; }
    .fc-prob-pct { font-size: calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1)); font-weight: var(--fw-numeral); min-width: 30px; text-align: right; }
    .fc-trend-text { font-size: calc(var(--fs-body) * var(--wm-panel-effective-scale, 1)); }
    .fc-domain-tag { font-size: calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1)); padding: 2px 6px; border-radius: var(--radius-sm); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    /* The four-column row needs 278px of fixed width beside the label, and the card meta goes single-line at 160px (see the 159px query below). Below 440px of table width the row stacks: title block on top, data on one wrapping line beneath (#8984). */
    .fc-prob-table { container: fc-table / inline-size; }
    @container fc-table (max-width: 439px) {
      .fc-prob-hdr span:not(:first-child) { display: none; }
      .fc-prob-row { display: flex; flex-wrap: wrap; gap: 6px 10px; }
      .fc-prob-label { flex: 1 0 100%; }
      .fc-label-inner { flex-wrap: wrap; }
      .fc-sim-chip { max-width: 100%; overflow: hidden; }
      .fc-bar-wrap { flex: 1 1 80px; min-width: 0; }
      .fc-prob-bar-track { min-width: 0; }
      .fc-trend-text { white-space: nowrap; }
      .fc-domain-tag { min-width: 0; max-width: 100%; }
    }
    @container fc-table (max-width: 199px) {
      .fc-prob-hdr, .fc-prob-row { padding-left: 8px; padding-right: 8px; }
    }

    /* ── Detail toggle (hidden by default; shown on item hover) ──────────── */
    .fc-hidden { display: none; }
    .fc-toggle-row { display: none; flex-wrap: wrap; gap: 8px; padding: 0 14px 8px; }
    .fc-prob-item:hover .fc-toggle-row,
    .fc-prob-item:focus-within .fc-toggle-row { display: flex; }
    .fc-toggle:focus-visible { outline: 2px solid var(--text); outline-offset: 1px; }
    .fc-toggle { cursor: pointer; color: var(--text-secondary); font-size: calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1)); }
    .fc-toggle:hover { color: var(--text-primary); }
    .fc-detail { padding: 8px 14px 4px; border-top: 1px solid var(--border-color); }
    .fc-detail-grid { display: grid; gap: 8px; }
    .fc-section { display: grid; gap: 4px; }
    .fc-section-title { color: var(--text-secondary); font-size: calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1)); text-transform: uppercase; letter-spacing: var(--tracking-caps); }
    .fc-section-copy { font-size: calc(var(--fs-body) * var(--wm-panel-effective-scale, 1)); color: var(--text-primary); line-height: 1.45; }
    .fc-list-block { display: grid; gap: 4px; }
    .fc-list-item { font-size: calc(var(--fs-body) * var(--wm-panel-effective-scale, 1)); color: var(--text-secondary); line-height: 1.4; }
    .fc-list-item::before { content: ''; display: inline-block; width: 6px; height: 1px; background: var(--text-secondary); margin-right: 6px; vertical-align: middle; }
    .fc-chip-row { display: flex; flex-wrap: wrap; gap: 6px; }
    .fc-chip { border: 1px solid var(--border-color); border-radius: var(--radius-sm); padding: 2px 8px; font-size: calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1)); color: var(--text-secondary); background: var(--overlay-subtle); }
    .fc-perspectives { margin-top: 2px; }
    .fc-perspective { font-size: calc(var(--fs-body) * var(--wm-panel-effective-scale, 1)); color: var(--text-secondary); padding: 2px 0; line-height: 1.4; }
    .fc-perspective strong { color: var(--text-primary); font-weight: var(--fw-strong); }
    .fc-scenario { font-style: italic; }
    .fc-signals { padding: 8px 14px 4px; border-top: 1px solid var(--border-color); }
    .fc-signals-title { color: var(--text-secondary); font-size: calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1)); text-transform: uppercase; letter-spacing: var(--tracking-caps); margin-bottom: 4px; }
    .fc-signal { color: var(--text-secondary); font-size: calc(var(--fs-body) * var(--wm-panel-effective-scale, 1)); padding: 3px 0 3px 12px; line-height: 1.45; position: relative; margin-top: 2px; }
    .fc-signal::before { content: ''; position: absolute; left: 0; top: 9px; display: inline-block; width: 6px; height: 1px; background: var(--text-secondary); }
    .fc-empty { padding: 20px; text-align: center; color: var(--text-secondary); }
    .fc-source-notice { margin: 6px 8px 0; padding: 6px 8px; border: 1px solid color-mix(in srgb, var(--semantic-elevated) var(--tint-line), transparent); border-radius: var(--radius-sm); color: var(--semantic-elevated-text, var(--semantic-elevated)); background: color-mix(in srgb, var(--semantic-elevated) var(--tint-weak), transparent); font-size: calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1)); line-height: 1.35; }

    /* ── Simulation confidence sub-bar (Option D) ────────────────────────── */
    /* Thin colored underbar below the forecast title. Width encodes sim       */
    /* path confidence. At rest: barely visible. On row hover: full opacity   */
    /* + text label reveals below the bar. Zero extra columns needed.         */
    .fc-sim-bar-wrap { margin-top: 4px; }
    .fc-sim-bar { height: 2px; border-radius: 0; opacity: 0.45; transition: opacity 0.15s; }
    .fc-prob-item:hover .fc-sim-bar { opacity: 0.9; }
    .fc-sim-label { font-size: calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1)); display: none; margin-top: 2px; line-height: 1.2; }
    .fc-prob-item:hover .fc-sim-label { display: block; }

    /* ── Simulation verdict chip ─────────────────────────────────────────── */
    .fc-sim-chip { display: inline-flex; align-items: center; gap: 3px; padding: 1px 6px; border-radius: var(--radius-sm); font-size: calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1)); font-weight: var(--fw-strong); letter-spacing: 0.03em; white-space: nowrap; flex-shrink: 0; line-height: 1.6; }
    .fc-sim-chip::before { content: ''; display: inline-block; width: 4px; height: 4px; border-radius: 50%; flex-shrink: 0; }
    .fc-sim-chip--backed   { background: color-mix(in srgb, var(--semantic-normal) var(--tint), transparent);  color: var(--semantic-positive-text, var(--semantic-positive)); border: 1px solid color-mix(in srgb, var(--semantic-normal) var(--tint-line), transparent); }
    .fc-sim-chip--backed::before   { background: var(--semantic-normal); }
    .fc-sim-chip--flagged  { background: color-mix(in srgb, var(--semantic-elevated) var(--tint), transparent); color: var(--semantic-elevated-text, var(--semantic-elevated)); border: 1px solid color-mix(in srgb, var(--semantic-elevated) var(--tint-line), transparent); }
    .fc-sim-chip--flagged::before  { background: var(--semantic-elevated); }
    .fc-sim-chip--skeptical { background: color-mix(in srgb, var(--semantic-critical) var(--tint), transparent); color: var(--semantic-critical-text, var(--semantic-critical)); border: 1px solid color-mix(in srgb, var(--semantic-critical) var(--tint-line), transparent); }
    .fc-sim-chip--skeptical::before { background: var(--semantic-critical); }
    .fc-label-inner { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
    .fc-forecast-title { font-size: calc(var(--fs-body) * var(--wm-panel-effective-scale, 1)); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

    /* ── Track record strip (#7074) ──────────────────────────────────────── */
    .fc-record { display: flex; flex-wrap: wrap; align-items: baseline; gap: 3px 10px; margin: 6px 0 0; padding: 5px 8px; border: 1px solid var(--border-color); border-radius: var(--radius-sm); font-size: calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1)); line-height: 1.4; color: var(--text-secondary); }
    .fc-record-label { font-size: calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1)); text-transform: uppercase; letter-spacing: var(--tracking-caps); white-space: nowrap; }
    .fc-record-label[title] { cursor: help; }
    .fc-record-item { color: var(--text-primary); white-space: nowrap; text-decoration: underline dotted; text-underline-offset: 2px; cursor: help; }
    .fc-record-stale { color: var(--semantic-elevated-text, var(--semantic-elevated)); border: 1px solid color-mix(in srgb, var(--semantic-elevated) var(--tint-line), transparent); border-radius: var(--radius-sm); padding: 0 5px; font-size: calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1)); text-transform: uppercase; letter-spacing: var(--tracking-caps); white-space: nowrap; }
    .fc-record-stale[title] { cursor: help; }
    .fc-reliability, .fc-reliability-placeholder { display: block; margin-top: 2px; font-size: calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1)); color: var(--text-secondary); text-decoration: underline dotted; text-underline-offset: 2px; }
    .fc-reliability { width: fit-content; max-width: 100%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .fc-reliability-placeholder { visibility: hidden; }
    .fc-card-meta { display: flex; align-items: baseline; column-gap: 6px; min-width: 0; contain: inline-size; }
    .fc-card-meta .fc-reliability { flex: 1 1 5em; min-width: 0; max-width: max-content; }
    .fc-res-slot { display: contents; }
    .fc-res-chip, .fc-res-history, .fc-res-gap { flex: 0 1 auto; min-width: 0; overflow: hidden; margin-top: 2px; font-size: calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1)); white-space: nowrap; }
    .fc-res-gap { display: none; visibility: hidden; }
    .fc-res-chip { box-sizing: border-box; text-overflow: ellipsis; padding: 0 5px; border-radius: var(--radius-sm); box-shadow: inset 0 0 0 1px var(--border-color); color: var(--text-primary); }
    .fc-res-void { flex: 0 1 auto; min-width: 0; }
    .fc-res-void > summary { display: flex; align-items: baseline; column-gap: 6px; min-width: 0; list-style: none; cursor: pointer; }
    .fc-res-void > summary::-webkit-details-marker { display: none; }
    .fc-res-void > summary .fc-res-chip { text-decoration: underline dotted; text-underline-offset: 2px; }
    .fc-card-meta:has(.fc-res-void[open]) { flex-wrap: wrap; }
    .fc-res-void[open] { flex-basis: 100%; }
    /* Narrow cards stack a fixed set of line boxes (badge, then chip and history), so loading, history and no history share one height. */
    @container (max-width: 159px) {
      .fc-card-meta { flex-direction: column; align-items: flex-start; }
      .fc-card-meta .fc-reliability, .fc-card-meta .fc-reliability-placeholder { order: -1; flex: none; max-width: 100%; }
      .fc-res-slot { display: flex; align-items: baseline; column-gap: 6px; min-width: 0; max-width: 100%; }
      .fc-res-gap { display: block; }
      .fc-res-void[open] { flex-basis: auto; }
    }
    @container (max-width: 109px) {
      .fc-res-slot, .fc-res-void > summary { flex-direction: column; align-items: flex-start; }
      .fc-res-slot > *, .fc-res-void > summary > * { max-width: 100%; }
    }
    .fc-res-reasons { margin: 2px 0 0; font-size: calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1)); color: var(--text-secondary); white-space: normal; }
    .fc-res-chip[data-outcome="YES"], .fc-res-mark[data-outcome="YES"] { color: var(--semantic-positive-text, var(--semantic-positive)); }
    .fc-res-chip[data-outcome="NO"], .fc-res-mark[data-outcome="NO"] { color: var(--semantic-critical-text, var(--semantic-critical)); }
    .fc-res-chip[data-outcome="VOID"], .fc-res-mark[data-outcome="VOID"] { color: var(--text-secondary); }
    .fc-res-slot[data-unverified] .fc-res-chip, .fc-res-slot[data-unverified] .fc-res-mark { color: var(--text-secondary); }
    .fc-res-history { display: inline-flex; gap: 2px; letter-spacing: 0.02em; }
    .fc-sr-only { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0; }
    .fc-horizons { margin-top: 2px; font-size: calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1)); color: var(--text-secondary); }
    .fc-horizons > summary { cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; list-style: none; text-decoration: underline dotted; text-underline-offset: 2px; }
    .fc-horizons > summary::-webkit-details-marker { display: none; }
    .fc-horizons-hint { margin: 2px 0 0; font-size: calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1)); white-space: normal; line-height: 1.4; }
    .fc-reliability:hover { color: var(--semantic-low-text, var(--semantic-info)); }
    .fc-record-link { margin-left: auto; color: var(--semantic-low-text, var(--semantic-info)); text-decoration: none; white-space: nowrap; }
    .fc-record-link:hover, .fc-record-link:focus-visible { text-decoration: underline; }
  `;
  document.head.appendChild(style);
}

export class ForecastPanel extends Panel {
  // Full unfiltered set from the server. The region + domain filters are
  // applied on every render() — never mutate this by filtering, or refresh
  // updates from data-loader will wipe the filter state.
  private forecasts: Forecast[] = [];
  /** De-dupe guard for the dossier fetch. Cleared when a refresh brings a forecast we've never fetched. */
  private caseFilesPromise: Promise<void> | null = null;
  /**
   * Dossiers already fetched, by forecast id. Survives refresh ticks: the bootstrap
   * feed carries the LIST only, so without this cache a refresh would drop the dossier
   * the user just opened and re-render the pane empty (#5300).
   */
  private caseFilesById = new Map<string, NonNullable<Forecast['caseFile']>>();
  /**
   * Every forecast id a completed fetch covered — including those that legitimately have
   * no dossier. Tracked separately from `caseFilesById` so a dossier-less forecast counts
   * as resolved: keying the refetch decision off a missing `caseFile` alone would refetch
   * the whole feed on every click of such a pane.
   */
  private caseFilesFetchedIds = new Set<string>();
  /** True once a fetch has completed successfully — so a refresh never cancels an in-flight one. */
  private caseFilesSettled = false;
  private sourceState: ForecastSourceState = { generatedAt: 0, degraded: false, stale: false, error: '' };
  /** Track-record strip state (#7074). Refreshed on every updateForecasts() tick. */
  private record: ForecastRecord = { kind: 'loading' };
  private recordPromise: Promise<void> | null = null;
  /** Per-domain card badges (#5092), from the same scorecard response as the strip. */
  private reliability: ReliabilityTable | null = null;

  /** The accuracy audit for the last scorecard (#8990); before one answers, only a manual override is known. */
  private audit: ForecastAccuracyAudit | null = accuracyAuditOverride();
  /** Per-card resolution chips (#5092): each family's earlier resolved windows. */
  private familyHistory: FamilyHistory | null = null;
  /** Forecast ids whose VOID disclosure the reader left open; re-renders restore them. */
  private readonly openDisclosures = new Set<string>();
  private activeDomain: string = 'all';
  private selectedRegion: string = '';
  private theaters: SimulationTheater[] = [];
  private expandedTheaterId: string | null = null;

  constructor() {
    super({ id: 'forecast', title: 'AI Forecasts', showCount: true, infoTooltip: t('components.forecast.infoTooltip') });
    injectStyles();
    bindActivationKeys(this.content, '[data-fc-toggle]');
    // `toggle` does not bubble, so listen in the capture phase.
    this.content.addEventListener('toggle', (e) => {
      const details = getEventElement(e.target);
      if (!details) return;
      if (!(details instanceof HTMLDetailsElement) || !details.classList.contains('fc-res-void')) return;
      const forecastId = details.closest<HTMLElement>('[data-fc-forecast]')?.dataset.fcForecast;
      if (!forecastId) return;
      if (details.open) this.openDisclosures.add(forecastId);
      else this.openDisclosures.delete(forecastId);
    }, true);

    this.content.addEventListener('click', (e) => {
      const target = getEventElement(e.target);
      if (!target) return;
      if (target.closest('a.fc-reliability, .fc-res-void, .fc-horizons')) return;

      const filterBtn = target.closest('[data-fc-domain]') as HTMLElement | null;
      if (filterBtn) {
        this.activeDomain = filterBtn.dataset.fcDomain || 'all';
        this.render();
        return;
      }

      const regionBtn = target.closest('[data-fc-region]') as HTMLElement | null;
      if (regionBtn) {
        const nextRegion = regionBtn.dataset.fcRegion ?? '';
        if (nextRegion === this.selectedRegion) return;
        this.selectedRegion = nextRegion;
        // Client-side filter only — no RPC fires. The next render() pulls
        // from the full this.forecasts set and applies the macro region
        // filter in getVisibleForecasts().
        this.setCount(this.getVisibleForecasts().length);
        this.render();
        this.reportFilterChoice(this.selectedRegion);
        return;
      }

      const theaterBtn = target.closest('[data-fc-theater]') as HTMLElement | null;
      if (theaterBtn) {
        const tid = theaterBtn.dataset.fcTheater || null;
        this.expandedTheaterId = this.expandedTheaterId === tid ? null : tid;
        this.render();
        return;
      }

      const toggle = target.closest('[data-fc-toggle]') as HTMLElement | null;
      if (toggle) {
        const item = toggle.closest('.fc-prob-item');
        const panelId = toggle.dataset.fcToggle;
        const detail = panelId ? item?.querySelector(`[data-fc-panel="${panelId}"]`) as HTMLElement | null : null;
        if (detail) {
          detail.classList.toggle('fc-hidden');
          toggle.setAttribute('aria-expanded', String(!detail.classList.contains('fc-hidden')));
        }
        // The bootstrap payload carries the LIST, not the dossiers — 78% of the old
        // key was caseFile prose nobody expands (#5300). Fetch them the first time
        // someone actually opens one; the feed is CDN-shielded, so this is cheap.
        const forecastId = panelId?.startsWith('detail-') ? panelId.slice('detail-'.length) : '';
        const forecast = forecastId ? this.forecasts.find((f) => f.id === forecastId) : undefined;
        if (detail && shouldFetchCaseFile(forecast, !detail.classList.contains('fc-hidden'), !detail.innerHTML.trim())) {
          void this.loadCaseFiles();
        }
        return;
      }

      // Touch/click on the prob row itself: show the toggle row so Analysis is reachable on touch devices
      const probRow = target.closest('.fc-prob-row') as HTMLElement | null;
      if (probRow) {
        const item = probRow.closest('.fc-prob-item') as HTMLElement | null;
        const toggleRow = item?.querySelector('.fc-toggle-row') as HTMLElement | null;
        if (toggleRow) toggleRow.style.display = toggleRow.style.display === 'flex' ? '' : 'flex';
        return;
      }
    });
  }

  /**
   * Fetch the evidence dossiers on first expand (#5300).
   *
   * The bootstrap payload is the dashboard LIST: `caseFile` was 78% of the old key —
   * ~19,000 words of prose that were shipped to every visitor, downloaded on every
   * page load, and parsed into hidden DOM during the LCP window, for content almost
   * nobody opens. The full feed still carries them, and it is now CDN-shielded, so
   * pulling it once when a user actually clicks "Analysis" is cheap.
   *
   * Failure is non-fatal: the detail pane just stays empty, exactly as it would if
   * the seeder had produced no case file.
   */
  private async loadCaseFiles(): Promise<void> {
    if (this.caseFilesPromise) return this.caseFilesPromise;

    this.caseFilesPromise = (async () => {
      try {
        const { fetchForecastFeed } = await import('@/services/forecast');
        const feed = await fetchForecastFeed();
        for (const f of feed.forecasts) {
          this.caseFilesFetchedIds.add(f.id);
          if (f.caseFile) this.caseFilesById.set(f.id, f.caseFile);
        }
        this.caseFilesSettled = true;
        this.forecasts = this.forecasts.map((f) => {
          const caseFile = this.caseFilesById.get(f.id);
          return !f.caseFile && caseFile ? { ...f, caseFile } : f;
        });

        // Patch the panes in place rather than calling render(). A full re-render
        // rebuilds every detail div with its default `fc-hidden` class and would
        // slam shut the pane the user just opened.
        for (const f of this.forecasts) {
          if (!f.caseFile) continue;
          const pane = this.element.querySelector(
            `[data-fc-panel="detail-${CSS.escape(f.id)}"]`,
          ) as HTMLElement | null;
          if (pane && !pane.innerHTML.trim()) {
            // renderDetailBody() escapes every interpolated value (escapeHtml/renderList),
            // exactly as it does on the eager path this replaces.
            setTrustedHtml(pane, trustedHtml(this.renderDetailBody(f), 'ForecastPanel case-file detail; same escaped markup as the eager render path (#5300)'));
          }
        }
      } catch {
        // Leave the pane empty and allow a later retry.
        this.caseFilesPromise = null;
      }
    })();

    return this.caseFilesPromise;
  }

  updateForecasts(forecasts: Forecast[], sourceState?: Partial<ForecastSourceState>): void {
    // Refresh ticks re-hydrate from the bootstrap feed, which carries the LIST without
    // the dossiers (#5300). Re-merge anything already fetched, or the dossier the user
    // has open would vanish on the next tick and re-render as an empty pane.
    this.forecasts = mergeCachedCaseFiles(forecasts, this.caseFilesById);
    // A refreshed list can introduce a forecast no completed fetch covered — drop the
    // de-dupe latch so the next expand re-fetches it.
    if (needsCaseFileRefetch(this.forecasts, this.caseFilesFetchedIds, this.caseFilesSettled)) {
      this.caseFilesPromise = null;
      this.caseFilesSettled = false;
    }
    this.sourceState = {
      generatedAt: sourceState?.generatedAt ?? this.sourceState.generatedAt,
      degraded: sourceState?.degraded === true,
      stale: sourceState?.stale === true,
      error: sourceState?.error || '',
    };
    const visible = this.getVisibleForecasts();
    this.setCount(visible.length);
    // Badge reflects fetch success (this.forecasts.length), not the filtered
    // result. A user who picks a region with zero matches should still see
    // the feed as "live" — the empty-state copy inside the panel communicates
    // the filter miss. Tying the badge to the filter caused the panel to
    // flip to "unavailable" on any empty region pill.
    this.setDataBadge(this.forecasts.length > 0 && !this.sourceState.degraded ? 'live' : 'unavailable');
    this.loadRecord();
    this.render();
  }

  /**
   * Fetch the scorecard behind the track-record strip (#7074). One request in
   * flight at a time; a failure shows the strip as unavailable rather than
   * keeping numbers the backend can no longer vouch for.
   */
  private loadRecord(): void {
    if (this.recordPromise) return;
    this.recordPromise = fetchForecastScorecard(this.signal)
      .then(
        (resp) => {
          // The audit first (#8990): a projection that throws must not leave scores showing without it.
          this.audit = panelAccuracyAudit(resp);
          try {
            this.record = projectForecastRecord(resp);
            this.reliability = projectReliability(resp);
            this.familyHistory = projectFamilyHistory(resp);
          } catch {
            this.record = { kind: 'unavailable' };
            this.reliability = null;
            this.familyHistory = null;
          }
        },
        (err: unknown) => {
          if (this.isAbortError(err)) return;
          this.record = { kind: 'unavailable' };
          this.reliability = null;
          this.familyHistory = null;
          this.audit = panelAccuracyAudit(null);
        },
      )
      .then(() => {
        if (this.signal.aborted) return;
        // Patch the strip in place: render() rebuilds the table and would close
        // any Analysis or Signals pane the user opened. No slot yet means the
        // content has not committed, so nothing can be open and render() is safe.
        const slot = this.content.querySelector<HTMLElement>('[data-fc-record-slot]');
        if (!slot) {
          this.render();
          return;
        }
        // renderForecastRecord() escapes every interpolated value.
        setTrustedHtml(slot, trustedHtml(renderForecastRecord(this.record, this.audit), 'ForecastPanel track-record strip; escaped markup from renderForecastRecord (#7074)'));
        for (const badgeSlot of this.content.querySelectorAll<HTMLElement>('[data-fc-reliability]')) {
          const domain = badgeSlot.dataset.fcReliability ?? '';
          badgeSlot.classList.remove('fc-reliability-pending');
          // Both renderers escape every interpolated value.
          setTrustedHtml(badgeSlot, trustedHtml(this.cardMeta(badgeSlot.dataset.fcForecast ?? '', domain), 'ForecastPanel resolution chips and reliability badge; escaped markup (#5092)'));
        }
      })
      .finally(() => {
        this.recordPromise = null;
      });
  }

  private cardMeta(forecastId: string, domain: string): string {
    return `${renderResolutionChips(this.familyHistory, forecastId, this.openDisclosures.has(forecastId), this.audit)}${renderReliabilityBadge(this.reliability, domain, DOMAIN_LABELS[domain] || domain, this.audit)}`;
  }

  updateSimulation(theaterSummariesJson: string): void {
    this.theaters = parseTheaters(theaterSummariesJson);
    // Only re-render if forecasts are already loaded — prevents a flash of "No forecasts available"
    // when the simulation RPC resolves before the forecast RPC. updateForecasts will trigger
    // the combined render when it arrives.
    if (this.forecasts.length > 0) this.render();
  }

  // The region pill is a tab-level choice (#10453 phase 2): the analyst's
  // region reaches a teammate who opens the shared dashboard.
  public override getFilterChoice(): string | null {
    return this.selectedRegion || null;
  }

  public override setFilterChoice(value: string | null): void {
    const next = value ?? '';
    if (next === this.selectedRegion || !FORECAST_REGIONS.some((r) => r.id === next)) return;
    this.selectedRegion = next;
    this.setCount(this.getVisibleForecasts().length);
    this.render();
  }

  // Returns forecasts that pass the probability AND region filters. Domain
  // filter is applied later in render() so the count reflects the prob+region
  // view (matching what the user sees with 'All' domains selected). Keep this
  // pure and idempotent — it reads from this.forecasts + this.selectedRegion
  // and must survive arbitrary refresh-time updateForecasts() calls.
  private getVisibleForecasts(): Forecast[] {
    const probFiltered = this.forecasts.filter(
      f => (f.probability || 0) >= PANEL_MIN_PROBABILITY,
    );
    if (!this.selectedRegion) return probFiltered;
    return probFiltered.filter(
      f => getForecastMacroRegion(f.region) === this.selectedRegion,
    );
  }

  private render(): void {
    const visibleForecasts = this.getVisibleForecasts();
    const filtersHtml = DOMAINS.map(d =>
      `<button class="panel-filter fc-filter${d === this.activeDomain ? ' fc-active' : ''}" data-fc-domain="${d}">${DOMAIN_LABELS[d]}</button>`
    ).join('');
    const regionsHtml = FORECAST_REGIONS.map(r =>
      `<button class="panel-filter fc-filter${r.id === this.selectedRegion ? ' fc-active' : ''}" data-fc-region="${escapeHtml(r.id)}">${escapeHtml(r.label)}</button>`
    ).join('');

    if (visibleForecasts.length === 0) {
      // Differentiate fetch-miss (this.forecasts.length === 0) from
      // filter-miss (this.forecasts has rows but none match the current
      // region/probability filter). The badge already reflects fetch success
      // independently; this copy just helps the user understand why the
      // list is empty so they can adjust the pill without thinking the feed
      // is broken.
      const hasAnyForecasts = this.forecasts.length > 0;
      const emptyCopy = hasAnyForecasts
        ? 'No forecasts match the current filter'
        : this.sourceState.degraded
          ? 'Forecast backend unavailable'
          : this.sourceState.error
            ? 'Forecast request failed'
            : 'No forecasts available';
      const sourceHtml = this.renderSourceNotice();
      this.setSafeContent(unsafeRawHtml(`
        <div class="fc-panel">
          <div class="fc-filters">${filtersHtml}</div>
          <div class="fc-filters">${regionsHtml}</div>
          ${sourceHtml}
          <div data-fc-record-slot>${renderForecastRecord(this.record, this.audit)}</div>
          <div class="fc-empty">${escapeHtml(emptyCopy)}</div>
        </div>
      `, 'legacy Panel.setContent() migration'));
      return;
    }

    const filtered = this.activeDomain === 'all'
      ? visibleForecasts
      : visibleForecasts.filter(f => f.domain === this.activeDomain);

    const nexusHtml = this.theaters.length > 0
      ? `<div class="fc-nexus">${this.renderNexus()}</div><div class="fc-section-label">Probability Bets</div>`
      : '';
    const tableHtml = this.renderProbTable(filtered);
    const sourceHtml = this.renderSourceNotice();

    this.setSafeContent(unsafeRawHtml(`
      <div class="fc-panel">
        <div class="fc-filters">${filtersHtml}</div>
        <div class="fc-filters">${regionsHtml}</div>
        ${sourceHtml}
        <div data-fc-record-slot>${renderForecastRecord(this.record, this.audit)}</div>
        ${nexusHtml}
        ${tableHtml}
      </div>
    `, 'legacy Panel.setContent() migration'));
  }

  private renderSourceNotice(): string {
    if (!this.sourceState.degraded && !this.sourceState.stale && !this.sourceState.error) return '';
    const errorDetail = this.sourceState.degraded ? '' : this.sourceState.error.replace(/_/g, ' ');
    const parts = [
      this.sourceState.degraded ? 'Forecast source degraded' : '',
      this.sourceState.stale ? 'stale cache' : '',
      errorDetail,
    ].filter(Boolean);
    return `<div class="fc-source-notice">${escapeHtml(parts.join(' · '))}</div>`;
  }

  // ── NEXUS theater grid + expandable detail ──────────────────────────────

  private renderNexus(): string {
    const cards = this.theaters.map(t => this.renderTheaterCard(t)).join('');
    const detail = this.expandedTheaterId
      ? this.renderTheaterDetail(this.theaters.find(t => t.theaterId === this.expandedTheaterId) ?? null)
      : '';
    return `
      <div class="fc-section-label" style="padding-top:4px">Active Theaters</div>
      <div class="fc-theater-grid">${cards}</div>
      ${detail}
    `;
  }

  private renderTheaterCard(t: SimulationTheater): string {
    const domain = STATE_KIND_DOMAIN[t.stateKind] || 'supply_chain';
    const color = DOMAIN_COLORS[domain] || 'var(--semantic-info)';
    const catLabel = DOMAIN_LABELS[domain] || domain;
    const dominantPath = t.topPaths[0];
    const conf = dominantPath?.confidence ?? 0;
    const confPct = Math.round(conf * 100);
    const confColor = conf >= 0.65 ? 'var(--semantic-positive)' : conf >= 0.45 ? 'var(--semantic-elevated)' : 'var(--semantic-critical)';
    const isSelected = this.expandedTheaterId === t.theaterId;

    // SVG gauge: circumference for r=15 is 94.25; stroke-dashoffset = circ * (1 - conf)
    const r = 15;
    const circ = 2 * Math.PI * r;
    const offset = circ * (1 - conf);

    return `
      <div class="fc-theater-card${isSelected ? ' fc-theater-selected' : ''}"
           style="--fc-theater-color:${color}"
           data-fc-theater="${escapeHtml(t.theaterId)}">
        <div class="fc-theater-top">
          <div class="fc-theater-name">${escapeHtml(t.theaterLabel)}</div>
          <div class="fc-gauge-wrap">
            <svg class="fc-gauge-svg" viewBox="0 0 34 34">
              <circle class="fc-gauge-bg" cx="17" cy="17" r="${r}"/>
              <circle class="fc-gauge-fill" cx="17" cy="17" r="${r}"
                style="stroke:${confColor}"
                stroke-dasharray="${circ.toFixed(1)}"
                stroke-dashoffset="${offset.toFixed(1)}"/>
            </svg>
            <span class="fc-gauge-label" style="color:${semanticText(confColor)}">${conf > 0 ? confPct + '%' : '—'}</span>
          </div>
        </div>
        <span class="fc-cat-tag" style="background:color-mix(in srgb, ${color} var(--tint), transparent);color:${semanticText(color)};border:1px solid color-mix(in srgb, ${color} var(--tint-line), transparent)">${escapeHtml(catLabel)}</span>
        ${dominantPath ? `<div class="fc-theater-path">${dominantPath.pathId ? `<span class="fc-path-type fc-path-type-${escapeHtml(dominantPath.pathId)}">${escapeHtml(PATH_ID_LABELS[dominantPath.pathId] ?? dominantPath.pathId)}</span>` : ''}${escapeHtml(dominantPath.label)}</div>` : ''}
      </div>
    `;
  }

  private renderTheaterDetail(t: SimulationTheater | null): string {
    if (!t) return '';
    const domain = STATE_KIND_DOMAIN[t.stateKind] || 'supply_chain';
    const color = DOMAIN_COLORS[domain] || 'var(--semantic-info)';
    const catLabel = DOMAIN_LABELS[domain] || domain;

    const pathsHtml = t.topPaths.map(p => {
      const pctColor = p.confidence >= 0.65 ? 'var(--semantic-positive)' : p.confidence >= 0.45 ? 'var(--semantic-elevated)' : 'var(--semantic-critical)';
      const actors = p.keyActors.map(a => `<span class="fc-actor-chip">${escapeHtml(a)}</span>`).join('');
      const typeTag = p.pathId ? `<span class="fc-path-type fc-path-type-${escapeHtml(p.pathId)}">${escapeHtml(PATH_ID_LABELS[p.pathId] ?? p.pathId)}</span>` : '';
      const confText = p.confidence > 0 ? `${Math.round(p.confidence * 100)}% confidence` : '—';
      return `
        <div class="fc-path-card">
          <div class="fc-path-label">${typeTag}${escapeHtml(p.label)}</div>
          <div class="fc-path-conf">${confText}</div>
          <div class="fc-path-bar" style="background:${pctColor};width:${Math.round(p.confidence * 100)}%"></div>
          <div class="fc-path-summary">${escapeHtml(p.summary)}</div>
          ${actors ? `<div class="fc-path-actors">${actors}</div>` : ''}
        </div>
      `;
    }).join('');

    const reactions = t.dominantReactions.map(r =>
      `<div class="fc-footer-item fc-react-item">${escapeHtml(r)}</div>`
    ).join('');
    const stabilizers = t.stabilizers.map(s =>
      `<div class="fc-footer-item fc-stab-item">${escapeHtml(s)}</div>`
    ).join('');
    const invalidators = t.invalidators.map(s =>
      `<div class="fc-footer-item fc-inval-item">${escapeHtml(s)}</div>`
    ).join('');

    return `
      <div class="fc-theater-detail">
        <div class="fc-theater-detail-hdr">
          <span class="fc-theater-detail-name">${escapeHtml(t.theaterLabel)}</span>
          <span class="fc-cat-tag" style="background:color-mix(in srgb, ${color} var(--tint), transparent);color:${semanticText(color)};border:1px solid color-mix(in srgb, ${color} var(--tint-line), transparent)">${escapeHtml(catLabel)}</span>
        </div>
        <div class="fc-theater-paths">${pathsHtml}</div>
        ${reactions || stabilizers || invalidators ? `
          <div class="fc-theater-footer">
            <div class="fc-theater-footer-section">
              <div class="fc-footer-title">Reactions</div>
              ${reactions || '<div class="fc-footer-item" style="opacity:0.4">—</div>'}
            </div>
            <div class="fc-theater-footer-section">
              <div class="fc-footer-title">Stabilizers</div>
              ${stabilizers || '<div class="fc-footer-item" style="opacity:0.4">—</div>'}
            </div>
            <div class="fc-theater-footer-section">
              <div class="fc-footer-title">Invalidators</div>
              ${invalidators || '<div class="fc-footer-item" style="opacity:0.4">—</div>'}
            </div>
          </div>
        ` : ''}
      </div>
    `;
  }

  // ── Probability table (replaces the old 2-col card grid) ────────────────

  private renderProbTable(forecasts: Forecast[]): string {
    if (forecasts.length === 0) {
      return '<div class="fc-empty">No forecasts for this filter</div>';
    }
    const header = `<div class="fc-prob-hdr">
      <span>Forecast</span><span>Probability</span><span>Trend</span><span>Domain</span>
    </div>`;
    const rows = forecasts.map(f => this.renderProbRow(f)).join('');
    return `<div class="fc-prob-table">${header}${rows}</div>`;
  }

  private renderProbRow(f: Forecast): string {
    const pct      = Math.round((f.probability || 0) * 100);
    const domain   = f.domain || 'conflict';
    const catColor = DOMAIN_COLORS[domain] || 'var(--text-dim)';
    const catLabel = DOMAIN_LABELS[domain] || domain;
    // An overridden audit needs no scorecard data (#8990); any other badge waits for the request.
    const badgePending = this.record.kind === 'loading' && !this.audit;
    const probColor = pct >= 60 ? 'var(--semantic-positive)' : pct >= 40 ? 'var(--semantic-elevated)' : 'var(--semantic-critical)';
    const trendText  = f.trend === 'rising' ? '↑ rising' : f.trend === 'falling' ? '↓ falling' : '→ stable';
    const trendColor = f.trend === 'rising' ? 'var(--semantic-positive-text, var(--semantic-positive))' : f.trend === 'falling' ? 'var(--semantic-critical-text, var(--semantic-critical))' : 'var(--text-dim)';

    const sigs = f.signals || [];
    const signalsHtml = sigs.length > 0
      ? sigs.map(s =>
          `<div class="fc-signal">${escapeHtml(s.value.replace(/^[\s\u2013\u2014-]+/, ''))}</div>`
        ).join('')
      : '';

    const simBarHtml = this.renderSimBar(f);
    const simChipHtml = this.renderSimChip(f);
    const demoted = f.demotedBySimulation ?? false;

    return `
      <div class="fc-prob-item" tabindex="0">
        <div class="fc-prob-row"${demoted ? ' style="opacity:0.5"' : ''}>
          <div class="fc-prob-label"
               style="border-left:2px solid color-mix(in srgb, ${catColor} var(--tint-line), transparent);padding-left:6px">
            <div class="fc-label-inner">
              <span class="fc-forecast-title">${escapeHtml(f.title)}</span>
              ${simChipHtml}
            </div>
            ${simBarHtml}
            ${this.renderScoredHorizons(f)}
            <div class="fc-card-meta${badgePending ? ' fc-reliability-pending' : ''}" data-fc-reliability="${escapeHtml(domain)}" data-fc-forecast="${escapeHtml(f.id)}">${badgePending ? `${renderResolutionChips(null, f.id, false, this.audit)}<span class="fc-reliability-placeholder" aria-hidden="true">&nbsp;</span>` : this.cardMeta(f.id, domain)}</div>
          </div>
          <div class="fc-bar-wrap">
            <div class="fc-prob-bar-track">
              <div class="fc-prob-bar-fill" style="background:${probColor};width:${pct}%"></div>
            </div>
            <span class="fc-prob-pct" style="color:${semanticText(probColor)}">${pct}%</span>
          </div>
          <span class="fc-trend-text" style="color:${semanticText(trendColor)}">${trendText}</span>
          <span class="fc-domain-tag"
                style="background:color-mix(in srgb, ${catColor} var(--tint), transparent);color:${semanticText(catColor)};border:1px solid color-mix(in srgb, ${catColor} var(--tint-line), transparent)">
            ${escapeHtml(catLabel)}
          </span>
        </div>
        <div class="fc-toggle-row">
          <span class="fc-toggle" data-fc-toggle="detail-${escapeHtml(f.id)}" role="button" tabindex="0" aria-expanded="false">Analysis</span>
          ${sigs.length > 0 ? `<span class="fc-toggle" data-fc-toggle="signals-${escapeHtml(f.id)}" role="button" tabindex="0" aria-expanded="false">Signals (${sigs.length})</span>` : ''}
        </div>
        <div class="fc-detail fc-hidden" data-fc-panel="detail-${escapeHtml(f.id)}">${f.caseFile ? this.renderDetailBody(f) : ''}</div>
        ${signalsHtml ? `<div class="fc-signals fc-hidden" data-fc-panel="signals-${escapeHtml(f.id)}">${signalsHtml}</div>` : ''}
      </div>
    `;
  }

  /**
   * Names the horizons the resolver grades (#7075). No projection value is
   * shown: the ledger grades the value first published for each window, and
   * the payload carries the current projection, which can differ.
   */
  private renderScoredHorizons(f: Forecast): string {
    const scored = new Set(f.scoredHorizons ?? []);
    const names = (Object.keys(HORIZON_LABELS) as (keyof typeof HORIZON_LABELS)[])
      .filter((h) => scored.has(h))
      .map((h) => HORIZON_LABELS[h]);
    if (!names.length) return '';
    const text = t('components.forecast.horizons.label', { list: names.join(', ') });
    // A native disclosure, so the grading note opens on tap and from the keyboard.
    return `<details class="fc-horizons"><summary>${escapeHtml(text)}</summary><p class="fc-horizons-hint">${escapeHtml(t('components.forecast.horizons.hint'))}</p></details>`;
  }

  // ── Simulation confidence sub-bar ───────────────────────────────────────

  private renderSimBar(f: Forecast): string {
    const adj = f.simulationAdjustment ?? 0;
    if (adj === 0) return '';

    const conf = f.simPathConfidence ?? 1.0;
    const demoted = f.demotedBySimulation ?? false;
    const adjPct = Math.round(Math.abs(adj) * 100);

    let barColor: string;
    let labelText: string;

    if (demoted) {
      barColor = 'var(--semantic-critical)';
      labelText = `AI flag: dropped · −${adjPct}%`;
    } else if (adj > 0) {
      barColor = conf >= 0.70 ? 'var(--semantic-positive)' : 'var(--semantic-elevated)';
      labelText = conf < 0.70 ? `AI signal (moderate) · +${adjPct}%` : `AI signal · +${adjPct}%`;
    } else {
      barColor = 'var(--semantic-high)';
      labelText = `AI caution · −${adjPct}%`;
    }

    // Width encodes sim-path confidence for positive adjustments (at least 20% so bar is visible).
    // Negative adjustments use 100% width — structural signal, not confidence-dependent.
    const barWidthPct = adj > 0 ? Math.round(Math.max(20, conf * 100)) : 100;

    return `<div class="fc-sim-bar-wrap">
      <div class="fc-sim-bar" style="width:${barWidthPct}%;background:${barColor}"></div>
      <span class="fc-sim-label" style="color:${semanticText(barColor)}">${escapeHtml(labelText)}</span>
    </div>`;
  }

  // ── Simulation verdict chip ──────────────────────────────────────────────

  private renderSimChip(f: Forecast): string {
    const adj = f.simulationAdjustment ?? 0;
    const demoted = f.demotedBySimulation ?? false;
    if (demoted) {
      return `<span class="fc-sim-chip fc-sim-chip--skeptical">AI skeptical</span>`;
    }
    if (adj === 0) return '';
    if (adj > 0) {
      return `<span class="fc-sim-chip fc-sim-chip--backed">AI backed</span>`;
    }
    return `<span class="fc-sim-chip fc-sim-chip--flagged">AI flagged</span>`;
  }

  // ── Detail sections (shared by rows) ────────────────────────────────────

  private renderDetailBody(f: Forecast): string {
    const caseFile = f.caseFile;
    const sections: string[] = [];

    if (f.scenario) {
      sections.push(`
        <div class="fc-section">
          <div class="fc-section-title">Executive View</div>
          <div class="fc-section-copy fc-scenario">${escapeHtml(f.scenario)}</div>
        </div>
      `);
    }
    if (caseFile?.baseCase) {
      sections.push(`
        <div class="fc-section">
          <div class="fc-section-title">Base Case</div>
          <div class="fc-section-copy">${escapeHtml(caseFile.baseCase)}</div>
        </div>
      `);
    }
    if (caseFile?.changeSummary || caseFile?.changeItems?.length) {
      sections.push(`
        <div class="fc-section">
          <div class="fc-section-title">What Changed</div>
          ${caseFile?.changeSummary ? `<div class="fc-section-copy">${escapeHtml(caseFile.changeSummary)}</div>` : ''}
          ${caseFile?.changeItems?.length ? this.renderList(caseFile.changeItems) : ''}
        </div>
      `);
    }
    if (caseFile?.worldState?.summary || caseFile?.worldState?.activePressures?.length) {
      sections.push(`
        <div class="fc-section">
          <div class="fc-section-title">World State</div>
          ${caseFile?.worldState?.summary ? `<div class="fc-section-copy">${escapeHtml(caseFile.worldState.summary)}</div>` : ''}
          ${caseFile?.worldState?.activePressures?.length ? `<div class="fc-section-copy"><strong>Pressures:</strong></div>${this.renderList(caseFile.worldState.activePressures)}` : ''}
          ${caseFile?.worldState?.stabilizers?.length ? `<div class="fc-section-copy"><strong>Stabilizers:</strong></div>${this.renderList(caseFile.worldState.stabilizers)}` : ''}
          ${caseFile?.worldState?.keyUnknowns?.length ? `<div class="fc-section-copy"><strong>Key unknowns:</strong></div>${this.renderList(caseFile.worldState.keyUnknowns)}` : ''}
        </div>
      `);
    }
    if (caseFile?.escalatoryCase || caseFile?.contrarianCase) {
      sections.push(`
        <div class="fc-section">
          <div class="fc-section-title">Alternative Paths</div>
          ${caseFile?.escalatoryCase ? `<div class="fc-section-copy"><strong>Escalatory:</strong> ${escapeHtml(caseFile.escalatoryCase)}</div>` : ''}
          ${caseFile?.contrarianCase ? `<div class="fc-section-copy"><strong>Contrarian:</strong> ${escapeHtml(caseFile.contrarianCase)}</div>` : ''}
        </div>
      `);
    }
    if (caseFile?.branches?.length) {
      sections.push(`
        <div class="fc-section">
          <div class="fc-section-title">Simulated Branches</div>
          ${this.renderBranches(caseFile.branches)}
        </div>
      `);
    }
    if (caseFile?.supportingEvidence?.length) {
      sections.push(`
        <div class="fc-section">
          <div class="fc-section-title">Supporting Evidence</div>
          ${this.renderEvidence(caseFile.supportingEvidence)}
        </div>
      `);
    }
    if (caseFile?.counterEvidence?.length) {
      sections.push(`
        <div class="fc-section">
          <div class="fc-section-title">Counter Evidence</div>
          ${this.renderEvidence(caseFile.counterEvidence)}
        </div>
      `);
    }
    if (caseFile?.triggers?.length) {
      sections.push(`
        <div class="fc-section">
          <div class="fc-section-title">Signals To Watch</div>
          ${this.renderList(caseFile.triggers)}
        </div>
      `);
    }
    if (caseFile?.actors?.length) {
      sections.push(`
        <div class="fc-section">
          <div class="fc-section-title">Actors</div>
          ${this.renderActors(caseFile.actors)}
        </div>
      `);
    } else if (caseFile?.actorLenses?.length) {
      sections.push(`
        <div class="fc-section">
          <div class="fc-section-title">Actor Lenses</div>
          ${this.renderList(caseFile.actorLenses)}
        </div>
      `);
    }
    if (f.perspectives?.strategic) {
      sections.push(`
        <div class="fc-section">
          <div class="fc-section-title">Perspectives</div>
          <div class="fc-perspectives">
            <div class="fc-perspective"><strong>Strategic:</strong> ${escapeHtml(f.perspectives.strategic)}</div>
            <div class="fc-perspective"><strong>Regional:</strong> ${escapeHtml(f.perspectives.regional || '')}</div>
            <div class="fc-perspective"><strong>Contrarian:</strong> ${escapeHtml(f.perspectives.contrarian || '')}</div>
          </div>
        </div>
      `);
    }

    const chips = [
      f.calibration?.marketTitle ? `Market: ${f.calibration.marketTitle} (${Math.round((f.calibration.marketPrice || 0) * 100)}%)` : '',
      typeof f.priorProbability === 'number' ? `Prior: ${Math.round(f.priorProbability * 100)}%` : '',
      f.cascades?.length ? `Cascades: ${f.cascades.length}` : '',
    ].filter(Boolean);
    if (chips.length > 0) {
      sections.push(`<div class="fc-section"><div class="fc-section-title">Context</div><div class="fc-chip-row">${chips.map(c => `<span class="fc-chip">${escapeHtml(c)}</span>`).join('')}</div></div>`);
    }

    return `<div class="fc-detail-grid">${sections.join('')}</div>`;
  }

  private renderList(items: string[] | undefined): string {
    if (!items || items.length === 0) return '';
    return `<div class="fc-list-block">${items.map(item => `<div class="fc-list-item">${escapeHtml(item)}</div>`).join('')}</div>`;
  }

  private renderEvidence(items: Array<{ summary?: string; weight?: number }> | undefined): string {
    if (!items || items.length === 0) return '';
    return `<div class="fc-list-block">${items.map(item => {
      const suffix = typeof item.weight === 'number' ? ` (${Math.round(item.weight * 100)}%)` : '';
      return `<div class="fc-list-item">${escapeHtml(`${item.summary || ''}${suffix}`.trim())}</div>`;
    }).join('')}</div>`;
  }

  private renderActors(items: Array<{
    name?: string;
    category?: string;
    role?: string;
    objectives?: string[];
    constraints?: string[];
    likelyActions?: string[];
    influenceScore?: number;
  }> | undefined): string {
    if (!items || items.length === 0) return '';
    return `<div class="fc-list-block">${items.map(actor => {
      const chips = [
        actor.category ? actor.category : '',
        typeof actor.influenceScore === 'number' ? `Influence ${Math.round(actor.influenceScore * 100)}%` : '',
      ].filter(Boolean).map(chip => `<span class="fc-chip">${escapeHtml(chip)}</span>`).join('');
      return `
        <div class="fc-section-copy">
          <strong>${escapeHtml(actor.name || 'Actor')}</strong>
          ${chips ? `<div class="fc-chip-row" style="margin-top:4px;">${chips}</div>` : ''}
          ${actor.role ? `<div class="fc-list-item">${escapeHtml(actor.role)}</div>` : ''}
          ${actor.objectives?.[0] ? `<div class="fc-list-item"><strong>Objective:</strong> ${escapeHtml(actor.objectives[0])}</div>` : ''}
          ${actor.constraints?.[0] ? `<div class="fc-list-item"><strong>Constraint:</strong> ${escapeHtml(actor.constraints[0])}</div>` : ''}
          ${actor.likelyActions?.[0] ? `<div class="fc-list-item"><strong>Likely action:</strong> ${escapeHtml(actor.likelyActions[0])}</div>` : ''}
        </div>
      `;
    }).join('')}</div>`;
  }

  private renderBranches(items: Array<{
    kind?: string;
    title?: string;
    summary?: string;
    outcome?: string;
    projectedProbability?: number;
    rounds?: Array<{ round?: number; focus?: string; developments?: string[]; actorMoves?: string[] }>;
  }> | undefined): string {
    if (!items || items.length === 0) return '';
    return `<div class="fc-list-block">${items.map(branch => {
      const projected = typeof branch.projectedProbability === 'number'
        ? `<span class="fc-chip">Projected ${Math.round(branch.projectedProbability * 100)}%</span>`
        : '';
      const rounds = (branch.rounds || []).slice(0, 3).map(round => {
        const copy = [(round.developments || []).slice(0, 2).join(' '), (round.actorMoves || []).slice(0, 1).join(' ')].filter(Boolean).join(' ');
        return `<div class="fc-list-item"><strong>R${round.round || 0}:</strong> ${escapeHtml(copy || round.focus || '')}</div>`;
      }).join('');
      return `
        <div class="fc-section-copy">
          <strong>${escapeHtml(branch.title || branch.kind || 'Branch')}</strong>
          <div class="fc-chip-row" style="margin-top:4px;">${projected}</div>
          ${branch.summary ? `<div class="fc-list-item">${escapeHtml(branch.summary)}</div>` : ''}
          ${branch.outcome ? `<div class="fc-list-item"><strong>Outcome:</strong> ${escapeHtml(branch.outcome)}</div>` : ''}
          ${rounds}
        </div>
      `;
    }).join('')}</div>`;
  }
}
