// Pure HTML builders for RegionalIntelligenceBoard. Kept dependency-free
// (only escapeHtml from sanitize) so it can be imported by node:test runners
// without pulling in Vite-only services like @/services/i18n.
//
// The Panel class in RegionalIntelligenceBoard.ts is a thin wrapper that
// calls these builders and inserts the result via Panel.setContent().

import { escapeHtml } from '@/utils/sanitize';
import type {
  RegionalSnapshot,
  BalanceVector,
  ActorState,
  ScenarioSet,
  TransmissionPath,
  Trigger,
  NarrativeSection,
  RegionalNarrative,
  RegimeTransition,
  RegionalBrief,
} from '@/generated/client/worldmonitor/intelligence/v1/service_client';
import { semanticText } from '@/utils/theme-colors';

/** Non-global regions available in the dropdown. Matches shared/geography.js REGIONS. */
export const BOARD_REGIONS: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'mena', label: 'Middle East & North Africa' },
  { id: 'east-asia', label: 'East Asia & Pacific' },
  { id: 'europe', label: 'Europe & Central Asia' },
  { id: 'north-america', label: 'North America' },
  { id: 'south-asia', label: 'South Asia' },
  { id: 'latam', label: 'Latin America & Caribbean' },
  { id: 'sub-saharan-africa', label: 'Sub-Saharan Africa' },
];

export const DEFAULT_REGION_ID = 'mena';

// ────────────────────────────────────────────────────────────────────────────
// Request-sequence arbitrator (race condition fix for PR #2963 review)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Request-sequence arbitrator. The panel's loadCurrent() claims a monotonic
 * sequence before awaiting its RPC; when the response comes back it passes
 * (mySequence, latestSequence) to this helper and only renders when it wins.
 *
 * A rapid dropdown switch therefore goes: seq=1 claims → seq=2 claims →
 * seq=1 returns, stale (1 !== 2), discarded → seq=2 returns, fresh, renders.
 * Without this check the earlier in-flight response could overwrite the
 * newer region's render.
 *
 * Pure — exported only so it can be unit tested in isolation from the
 * Panel class (which can't be imported by node:test due to import.meta.glob
 * in @/services/i18n).
 */
export function isLatestSequence(mySequence: number, latestSequence: number): boolean {
  return mySequence === latestSequence;
}

// ────────────────────────────────────────────────────────────────────────────
// Top-level
// ────────────────────────────────────────────────────────────────────────────

/** Build the complete board HTML from a hydrated snapshot. Pure. */
export function buildBoardHtml(snapshot: RegionalSnapshot): string {
  return [
    buildNarrativeHtml(snapshot.narrative),
    buildRegimeBlock(snapshot),
    buildBalanceBlock(snapshot.balance),
    buildActorsBlock(snapshot.actors),
    buildScenariosBlock(snapshot.scenarioSets),
    buildTransmissionBlock(snapshot.transmissionPaths),
    buildWatchlistBlock(snapshot.triggers?.active ?? [], snapshot.narrative?.watchItems ?? []),
    buildMetaFooter(snapshot),
  ].join('');
}

// ────────────────────────────────────────────────────────────────────────────
// Section wrappers
// ────────────────────────────────────────────────────────────────────────────

function section(title: string, bodyHtml: string, extraStyle = ''): string {
  return `
    <div class="rib-section" style="margin-bottom:12px;padding:10px 12px;border:1px solid var(--border);border-radius:var(--radius-sm);background:var(--overlay-subtle);${extraStyle}">
      <div class="rib-section-title" style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));letter-spacing:var(--tracking-caps);text-transform:uppercase;color:var(--text-dim);margin-bottom:8px">${escapeHtml(title)}</div>
      ${bodyHtml}
    </div>
  `;
}

// ────────────────────────────────────────────────────────────────────────────
// Narrative
// ────────────────────────────────────────────────────────────────────────────

function narrativeSectionHtml(label: string, sec: NarrativeSection | undefined): string {
  const text = (sec?.text ?? '').trim();
  if (!text) return '';
  const evidence = (sec?.evidenceIds ?? []).filter((id) => id.length > 0);
  const evidencePill = evidence.length > 0
    ? `<span style="font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);margin-left:6px">[${escapeHtml(evidence.slice(0, 4).join(', '))}]</span>`
    : '';
  return `
    <div class="rib-narrative-row" style="margin-bottom:8px">
      <div style="font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));letter-spacing:var(--tracking-caps);text-transform:uppercase;color:var(--text-dim);margin-bottom:2px">${escapeHtml(label)}${evidencePill}</div>
      <div style="font-size:calc(var(--fs-body) * var(--wm-panel-effective-scale, 1));line-height:1.5">${escapeHtml(text)}</div>
    </div>
  `;
}

export function buildNarrativeHtml(narrative: RegionalNarrative | undefined): string {
  if (!narrative) return '';
  const rows = [
    narrativeSectionHtml('Situation', narrative.situation),
    narrativeSectionHtml('Balance Assessment', narrative.balanceAssessment),
    narrativeSectionHtml('Outlook — 24h', narrative.outlook24h),
    narrativeSectionHtml('Outlook — 7d', narrative.outlook7d),
    narrativeSectionHtml('Outlook — 30d', narrative.outlook30d),
  ].join('');
  if (!rows) return '';
  return section('Narrative', rows);
}

// ────────────────────────────────────────────────────────────────────────────
// Regime
// ────────────────────────────────────────────────────────────────────────────

export function buildRegimeBlock(snapshot: RegionalSnapshot): string {
  const regime = snapshot.regime;
  const label = regime?.label ?? 'unknown';
  const previous = regime?.previousLabel ?? '';
  const driver = regime?.transitionDriver ?? '';
  const changed = previous && previous !== label;
  const previousLine = changed
    ? `<div style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);margin-top:2px">Was: ${escapeHtml(previous)}${driver ? ` · ${escapeHtml(driver)}` : ''}</div>`
    : '';
  const body = `
    <div class="rib-regime-label" style="font-size:calc(var(--fs-md) * var(--wm-panel-effective-scale, 1));font-weight:var(--fw-strong);text-transform:capitalize">${escapeHtml(label.replace(/_/g, ' '))}</div>
    ${previousLine}
  `;
  return section('Regime', body);
}

// ────────────────────────────────────────────────────────────────────────────
// Balance
// ────────────────────────────────────────────────────────────────────────────

/**
 * Render a single axis row with label, value text, and horizontal bar.
 * Values are already in [0, 1] for axes; net_balance is in [-1, 1] and
 * is rendered separately with a centered zero point.
 */
function axisRow(label: string, value: number, color: string): string {
  const pct = Math.max(0, Math.min(1, value)) * 100;
  return `
    <div style="display:grid;grid-template-columns:110px 40px 1fr;gap:8px;align-items:center;margin-bottom:4px">
      <div style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">${escapeHtml(label)}</div>
      <div style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));font-variant-numeric:tabular-nums">${value.toFixed(2)}</div>
      <div style="height:6px;background:var(--overlay-light);border-radius:0;overflow:hidden">
        <div style="height:100%;width:${pct.toFixed(1)}%;background:${color}"></div>
      </div>
    </div>
  `;
}

export function buildBalanceBlock(balance: BalanceVector | undefined): string {
  if (!balance) {
    return section('Balance Vector', '<div style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">Unavailable</div>');
  }
  const pressures = [
    axisRow('Coercive', balance.coercivePressure, 'var(--semantic-critical)'),
    axisRow('Fragility', balance.domesticFragility, 'var(--semantic-critical)'),
    axisRow('Capital', balance.capitalStress, 'var(--semantic-critical)'),
    axisRow('Energy Vuln', balance.energyVulnerability, 'var(--semantic-critical)'),
  ].join('');
  const buffers = [
    axisRow('Alliance', balance.allianceCohesion, 'var(--accent)'),
    axisRow('Maritime', balance.maritimeAccess, 'var(--accent)'),
    axisRow('Energy Lev', balance.energyLeverage, 'var(--accent)'),
  ].join('');

  const net = balance.netBalance;
  const netPct = Math.max(-1, Math.min(1, net));
  const netFill = Math.abs(netPct) * 50;
  const netSide = netPct >= 0 ? 'right' : 'left';
  const netColor = netPct >= 0 ? 'var(--accent)' : 'var(--semantic-critical)';
  const netBar = `
    <div style="display:grid;grid-template-columns:110px 40px 1fr;gap:8px;align-items:center;margin-top:6px;padding-top:6px;border-top:1px dashed var(--border)">
      <div style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);font-weight:var(--fw-strong)">Net Balance</div>
      <div style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));font-variant-numeric:tabular-nums;font-weight:var(--fw-strong)">${net.toFixed(2)}</div>
      <div style="position:relative;height:6px;background:var(--overlay-light);border-radius:0;overflow:hidden">
        <div style="position:absolute;left:50%;top:0;bottom:0;width:1px;background:var(--border-strong)"></div>
        <div style="position:absolute;${netSide}:50%;top:0;bottom:0;width:${netFill.toFixed(1)}%;background:${netColor}"></div>
      </div>
    </div>
  `;

  // Each half needs its 110px label and 40px value tracks plus a visible
  // bar, so the halves stack in a narrow sidebar column.
  const body = `
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,200px),1fr));gap:12px">
      <div>
        <div style="font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);text-transform:uppercase;margin-bottom:4px">Pressures</div>
        ${pressures}
      </div>
      <div>
        <div style="font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);text-transform:uppercase;margin-bottom:4px">Buffers</div>
        ${buffers}
      </div>
    </div>
    ${netBar}
  `;
  return section('Balance Vector', body);
}

// ────────────────────────────────────────────────────────────────────────────
// Actors
// ────────────────────────────────────────────────────────────────────────────

export function buildActorsBlock(actors: ActorState[]): string {
  if (!actors || actors.length === 0) {
    return section('Actors', '<div style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">No actor data</div>');
  }
  const sorted = [...actors].sort((a, b) => (b.leverageScore ?? 0) - (a.leverageScore ?? 0)).slice(0, 5);
  const rows = sorted.map((a) => {
    const deltaText = a.delta > 0 ? `+${a.delta.toFixed(2)}` : a.delta.toFixed(2);
    const deltaColor = a.delta > 0 ? 'var(--semantic-critical)' : a.delta < 0 ? 'var(--accent)' : 'var(--text-dim)';
    const domains = (a.leverageDomains ?? []).slice(0, 3).join(', ');
    return `
      <div style="display:grid;grid-template-columns:1fr auto auto;gap:8px;align-items:center;padding:4px 0;border-bottom:1px dashed var(--border-subtle)">
        <div>
          <div style="font-size:calc(var(--fs-md) * var(--wm-panel-effective-scale, 1));font-weight:var(--fw-strong)">${escapeHtml(a.name || a.actorId)}</div>
          <div style="font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);text-transform:capitalize">${escapeHtml(a.role || 'actor')}${domains ? ` · ${escapeHtml(domains)}` : ''}</div>
        </div>
        <div style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));font-variant-numeric:tabular-nums">${(a.leverageScore ?? 0).toFixed(2)}</div>
        <div style="font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:${semanticText(deltaColor)};font-variant-numeric:tabular-nums;min-width:38px;text-align:right">${escapeHtml(deltaText)}</div>
      </div>
    `;
  }).join('');
  return section('Actors', rows);
}

// ────────────────────────────────────────────────────────────────────────────
// Scenarios
// ────────────────────────────────────────────────────────────────────────────

export function buildScenariosBlock(scenarioSets: ScenarioSet[]): string {
  if (!scenarioSets || scenarioSets.length === 0) {
    return section('Scenarios', '<div style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">No scenario data</div>');
  }
  // Sort by canonical horizon order.
  const order: Record<string, number> = { '24h': 0, '7d': 1, '30d': 2 };
  const sorted = [...scenarioSets].sort((a, b) => (order[a.horizon] ?? 99) - (order[b.horizon] ?? 99));
  const laneColor: Record<string, string> = {
    base: 'var(--text-dim)',
    escalation: 'var(--semantic-critical)',
    containment: 'var(--accent)',
    fragmentation: 'var(--semantic-elevated)',
  };
  const cols = sorted.map((set) => {
    const lanes = [...(set.lanes ?? [])].sort((a, b) => b.probability - a.probability);
    const lanesHtml = lanes.map((l) => {
      const pct = Math.round((l.probability ?? 0) * 100);
      const color = laneColor[l.name] ?? 'var(--text-dim)';
      return `
        <div style="margin-bottom:3px">
          <div style="display:flex;justify-content:space-between;gap:6px;font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));text-transform:capitalize">
            <span>${escapeHtml(l.name)}</span>
            <span style="font-variant-numeric:tabular-nums">${pct}%</span>
          </div>
          <div style="height:4px;background:var(--overlay-light);border-radius:0;overflow:hidden">
            <div style="height:100%;width:${pct}%;background:${color}"></div>
          </div>
        </div>
      `;
    }).join('');
    return `
      <div>
        <div style="font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);text-transform:uppercase;margin-bottom:6px">${escapeHtml(set.horizon)}</div>
        ${lanesHtml}
      </div>
    `;
  }).join('');
  // A horizon column must fit "fragmentation" and its percentage; narrower
  // than that, the horizons wrap instead of running past the panel.
  const body = `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,calc(120px * var(--wm-panel-effective-scale, 1))),1fr));gap:12px">${cols}</div>`;
  return section('Scenarios', body);
}

// ────────────────────────────────────────────────────────────────────────────
// Transmission paths
// ────────────────────────────────────────────────────────────────────────────

// Text colour for the severity label.
function severityColor(severity: string): string {
  switch ((severity ?? '').toLowerCase()) {
    case 'critical': return 'var(--semantic-critical)';
    case 'high': return 'var(--semantic-critical)';
    case 'medium': return 'var(--semantic-elevated)';
    case 'low': return 'var(--text-dim)';
    default: return 'var(--text-dim)';
  }
}

export function buildTransmissionBlock(paths: TransmissionPath[]): string {
  if (!paths || paths.length === 0) {
    return section('Transmission Paths', '<div style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">No active transmissions</div>');
  }
  const sorted = [...paths]
    .sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0))
    .slice(0, 5);
  const rows = sorted.map((p) => {
    const color = severityColor(p.severity);
    const corridor = p.corridorId ? ` via ${escapeHtml(p.corridorId)}` : '';
    const conf = Math.round((p.confidence ?? 0) * 100);
    const latency = p.latencyHours > 0 ? ` · ${p.latencyHours}h` : '';
    return `
      <div style="padding:4px 0;border-bottom:1px dashed var(--border-subtle);display:grid;grid-template-columns:1fr auto;gap:8px;align-items:center">
        <div>
          <div style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));font-weight:var(--fw-strong)">${escapeHtml(p.mechanism || 'mechanism')}${corridor}</div>
          <div style="font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">${escapeHtml(p.start || '')} → ${escapeHtml(p.end || '')}${latency}</div>
        </div>
        <div style="font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));font-variant-numeric:tabular-nums;color:${semanticText(color)};text-transform:uppercase">${escapeHtml(p.severity || 'unspec')} · ${conf}%</div>
      </div>
    `;
  }).join('');
  return section('Transmission Paths', rows);
}

// ────────────────────────────────────────────────────────────────────────────
// Watchlist
// ────────────────────────────────────────────────────────────────────────────

export function buildWatchlistBlock(activeTriggers: Trigger[], watchItems: NarrativeSection[]): string {
  const triggerRows = (activeTriggers ?? []).map((t) => `
    <div style="padding:3px 0;font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1))">
      <span style="color:var(--semantic-critical-text, var(--semantic-critical));font-weight:var(--fw-strong)">●</span>
      ${escapeHtml(t.id)}${t.description ? ` — <span style="color:var(--text-dim)">${escapeHtml(t.description)}</span>` : ''}
    </div>
  `).join('');

  const watchRows = (watchItems ?? []).filter((w) => (w.text ?? '').trim().length > 0).map((w) => `
    <div style="padding:3px 0;font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1))">
      <span style="color:var(--text-dim)">▸</span>
      ${escapeHtml(w.text)}
    </div>
  `).join('');

  if (!triggerRows && !watchRows) {
    return section('Watchlist', '<div style="font-size:calc(var(--fs-body) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">No active triggers or watch items</div>');
  }

  const parts: string[] = [];
  if (triggerRows) {
    parts.push(`<div style="margin-bottom:6px"><div style="font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);text-transform:uppercase;margin-bottom:2px">Active Triggers</div>${triggerRows}</div>`);
  }
  if (watchRows) {
    parts.push(`<div><div style="font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);text-transform:uppercase;margin-bottom:2px">Watch Items</div>${watchRows}</div>`);
  }
  return section('Watchlist', parts.join(''));
}

// ────────────────────────────────────────────────────────────────────────────
// Meta footer
// ────────────────────────────────────────────────────────────────────────────

export function buildMetaFooter(snapshot: RegionalSnapshot): string {
  const meta = snapshot.meta;
  if (!meta) return '';
  const confidence = Math.round((meta.snapshotConfidence ?? 0) * 100);
  const generated = snapshot.generatedAt
    ? `${new Date(snapshot.generatedAt).toISOString().replace('T', ' ').slice(0, 16)}Z`
    : '—';
  const narrativeSrc = meta.narrativeProvider
    ? `${escapeHtml(meta.narrativeProvider)}/${escapeHtml(meta.narrativeModel || 'unknown')}`
    : 'no narrative';
  return `
    <div style="display:flex;flex-wrap:wrap;gap:12px;padding:6px 2px 0;font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">
      <span>generated ${escapeHtml(generated)}</span>
      <span>confidence ${confidence}%</span>
      <span>scoring v${escapeHtml(meta.scoringVersion || '')}</span>
      <span>geo v${escapeHtml(meta.geographyVersion || '')}</span>
      <span>narrative: ${narrativeSrc}</span>
    </div>
  `;
}

// ────────────────────────────────────────────────────────────────────────────
// Regime drift timeline (Phase 3 PR3)
// ────────────────────────────────────────────────────────────────────────────

function formatDate(ms: number): string {
  if (!ms) return '—';
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + 'Z';
}

export function buildRegimeHistoryBlock(transitions: RegimeTransition[]): string {
  if (!transitions || transitions.length === 0) {
    return section('Regime History', '<div style="font-size:calc(var(--fs-body) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">No regime transitions recorded yet</div>');
  }
  const rows = transitions.slice(0, 20).map((t) => {
    const from = t.previousLabel ? escapeHtml(t.previousLabel.replace(/_/g, ' ')) : 'none';
    const to = escapeHtml((t.label ?? '').replace(/_/g, ' '));
    const driver = t.transitionDriver ? ` · ${escapeHtml(t.transitionDriver)}` : '';
    const date = formatDate(t.transitionedAt);
    return `
      <div style="display:grid;grid-template-columns:auto minmax(0,1fr);gap:8px;padding:3px 0;border-bottom:1px dashed var(--border-subtle)">
        <div style="font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);font-variant-numeric:tabular-nums;white-space:nowrap">${escapeHtml(date)}</div>
        <div style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));overflow-wrap:anywhere"><span style="color:var(--text-dim)">${from}</span> → <span style="font-weight:var(--fw-strong);text-transform:capitalize">${to}</span>${driver}</div>
      </div>
    `;
  }).join('');
  return section('Regime History', rows);
}

// ────────────────────────────────────────────────────────────────────────────
// Weekly brief (Phase 3 PR3)
// ────────────────────────────────────────────────────────────────────────────

export function buildWeeklyBriefBlock(brief: RegionalBrief | undefined): string {
  if (!brief || !brief.situationRecap) {
    return section('Weekly Brief', '<div style="font-size:calc(var(--fs-body) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">No weekly brief available yet</div>');
  }

  const periodStart = brief.periodStart ? (new Date(brief.periodStart).toISOString().split('T')[0] ?? '?') : '?';
  const periodEnd = brief.periodEnd ? (new Date(brief.periodEnd).toISOString().split('T')[0] ?? '?') : '?';
  const provider = brief.provider ? `${escapeHtml(brief.provider)}/${escapeHtml(brief.model || '?')}` : '';

  const developmentItems = (brief.keyDevelopments ?? [])
    .filter((d) => d.length > 0)
    .slice(0, 5)
    .map((d) => `<div style="padding:2px 0;font-size:calc(var(--fs-body) * var(--wm-panel-effective-scale, 1))"><span style="color:var(--text-dim)">▸</span> ${escapeHtml(d)}</div>`)
    .join('');

  const body = `
    <div style="font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);margin-bottom:6px">${escapeHtml(periodStart)} — ${escapeHtml(periodEnd)}${provider ? ` · ${provider}` : ''}</div>
    ${brief.situationRecap ? `<div style="font-size:calc(var(--fs-body) * var(--wm-panel-effective-scale, 1));line-height:1.5;margin-bottom:8px">${escapeHtml(brief.situationRecap)}</div>` : ''}
    ${brief.regimeTrajectory ? `
      <div style="margin-bottom:6px">
        <div style="font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);text-transform:uppercase;margin-bottom:2px">Regime Trajectory</div>
        <div style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));line-height:1.4">${escapeHtml(brief.regimeTrajectory)}</div>
      </div>
    ` : ''}
    ${developmentItems ? `
      <div style="margin-bottom:6px">
        <div style="font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);text-transform:uppercase;margin-bottom:2px">Key Developments</div>
        ${developmentItems}
      </div>
    ` : ''}
    ${brief.riskOutlook ? `
      <div>
        <div style="font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);text-transform:uppercase;margin-bottom:2px">Risk Outlook</div>
        <div style="font-size:calc(var(--fs-body) * var(--wm-panel-effective-scale, 1));line-height:1.4">${escapeHtml(brief.riskOutlook)}</div>
      </div>
    ` : ''}
  `;
  return section('Weekly Brief', body);
}
