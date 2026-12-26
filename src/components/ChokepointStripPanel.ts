import { Panel } from './Panel';
import { t } from '@/services/i18n';
import { joinSafeHtml, safeHtml, unsafeRawHtml, type SafeHtml } from '@/utils/sanitize';
import { fetchChokepointStatus, refreshChokepointStatusAfterHydration } from '@/services/supply-chain';
import { chokepointCoverageWarning, observedChokepointStatus } from '@/services/supply-chain/chokepoint-coverage';
import { chokepointStatusColor } from '@/services/supply-chain/chokepoint-status-color';
import { attributionFooterHtml, ATTRIBUTION_FOOTER_CSS } from '@/utils/attribution-footer';
import { aisCreditsForSources } from '../../shared/ais-source-notices';
import type { GetChokepointStatusResponse, ChokepointInfo } from '@/generated/client/worldmonitor/supply_chain/v1/service_client';
import { closestEventTarget } from '@/utils/event-element';

// Ordering for the atlas strip: highest-volume chokepoints first.
// Matches scripts/seed-chokepoint-baselines.mjs ordering.
const STRIP_ORDER = [
  'hormuz_strait',
  'malacca_strait',
  'suez',
  'bab_el_mandeb',
  'bosphorus',
  'dover_strait',
  'panama',
];

function shortName(id: string): string {
  switch (id) {
    case 'hormuz_strait': return t('components.chokepointStrip.shortName.hormuzStrait');
    case 'malacca_strait': return t('components.chokepointStrip.shortName.malaccaStrait');
    case 'suez': return t('components.chokepointStrip.shortName.suez');
    case 'bab_el_mandeb': return t('components.chokepointStrip.shortName.babElMandeb');
    case 'bosphorus': return t('components.chokepointStrip.shortName.bosphorus');
    case 'dover_strait': return t('components.chokepointStrip.shortName.doverStrait');
    case 'panama': return t('components.chokepointStrip.shortName.panama');
    // Empty string lets the call site's `|| cp.name` fallback fire so any
    // future chokepoint added to the API but not yet in this switch
    // displays its server-supplied name instead of its raw machine ID.
    default: return '';
  }
}


function formatFlow(cp: ChokepointInfo): string {
  const est = cp.flowEstimate;
  const lm = cp.liveMonitor;
  const liveTotal = lm ? (Number.isFinite(lm.oil7d) ? lm.oil7d : 0) + (Number.isFinite(lm.bypass7d) ? lm.bypass7d : 0) : 0;
  if (!est || typeof est.currentMbd !== 'number' || typeof est.baselineMbd !== 'number') {
    if (cp.id === 'hormuz_strait' && liveTotal > 0) {
      return t('components.chokepointStrip.flow.mbd', { value: liveTotal.toFixed(1) });
    }
    return '—';
  }
  const pct = est.baselineMbd > 0 ? Math.round((est.currentMbd / est.baselineMbd) * 100) : null;
  if (pct == null) return t('components.chokepointStrip.flow.mbd', { value: est.currentMbd.toFixed(1) });
  const baseLabel = t('components.chokepointStrip.flow.pctOfBaseline', { pct });
  if (cp.id === 'hormuz_strait' && lm && Number.isFinite(lm.bypass7d) && lm.bypass7d > 0) {
    return `${baseLabel} (+${lm.bypass7d.toFixed(1)} mb/d bypass)`;
  }
  return baseLabel;
}

export class ChokepointStripPanel extends Panel {
  private data: GetChokepointStatusResponse | null = null;
  private focusedChipId: string | null = null;

  constructor() {
    super({
      id: 'chokepoint-strip',
      title: t('components.chokepointStrip.title'),
      infoTooltip: t('components.chokepointStrip.infoTooltip'),
    });
    // A re-render replaces the chips, which drops a keyboard user's focus to <body>.
    // Remember the focused chip so render() can put focus back on its replacement.
    this.content.addEventListener('focusin', (e) => {
      this.focusedChipId = closestEventTarget<HTMLButtonElement>(e.target, 'button.cp-chip[data-cp]')?.dataset.cp ?? null;
    });
    this.content.addEventListener('focusout', (e) => {
      const next = e.relatedTarget as Node | null;
      if (next && this.content.contains(next)) return;
      const left = e.target as Node;
      // An engine that fires focusout while removing the chip must not forget it: only a chip
      // still in the document lost focus because the reader moved on.
      queueMicrotask(() => {
        if (left.isConnected) this.focusedChipId = null;
      });
    });
    this.content.addEventListener('click', (e) => {
      const chip = closestEventTarget<HTMLButtonElement>(e.target, 'button.cp-chip[data-cp]');
      const chokepointId = chip?.dataset.cp;
      if (!chokepointId) return;
      window.dispatchEvent(new CustomEvent('wm:open-supply-chain-chokepoint', {
        detail: { chokepointId },
      }));
    });
  }

  public async fetchData(): Promise<void> {
    let initial: GetChokepointStatusResponse;
    try {
      initial = await fetchChokepointStatus();
    } catch (err) {
      if (this.isAbortError(err)) return;
      if (!this.element?.isConnected) return;
      this.showError(t('components.chokepointStrip.errors.unavailable'), () => void this.fetchData());
      return;
    }

    if (!this.element?.isConnected) return;
    this.data = initial;
    this.render();

    try {
      const refreshed = await refreshChokepointStatusAfterHydration(initial);
      if (!refreshed?.chokepoints.length || !this.element?.isConnected) return;
      this.data = refreshed;
      this.render();
    } catch (err) {
      if (this.isAbortError(err) || !this.element?.isConnected) return;
      // Keep the already-rendered hydration result when background recovery fails.
      console.warn('[ChokepointStripPanel] Hydration refresh failed:', err);
    }
  }

  private render(): void {
    if (!this.data?.chokepoints?.length) {
      this.showError(t('components.chokepointStrip.errors.noData'), () => void this.fetchData());
      return;
    }

    const byId = new Map(this.data.chokepoints.map(cp => [cp.id, cp]));
    const ordered = STRIP_ORDER
      .map(id => byId.get(id))
      .filter((cp): cp is ChokepointInfo => !!cp);

    const chips = joinSafeHtml(ordered.map(cp => {
      const status = observedChokepointStatus(cp);
      const color = chokepointStatusColor(status);
      const short = shortName(cp.id) || cp.name;
      const flow = formatFlow(cp);
      const statusLabel = status || t('components.chokepointStrip.unknown');
      const hasWarnings = cp.navigationalWarningsAvailable === true && cp.activeWarnings > 0;
      const warnings = hasWarnings
        ? safeHtml`<span class="cp-chip-warn">${cp.activeWarnings}</span>`
        : safeHtml``;
      const warningsAria = hasWarnings ? `, ${cp.activeWarnings} ${t('components.supplyChain.warnings')}` : '';
      const labelName = cp.name.toLowerCase().includes(short.toLowerCase())
        ? cp.name
        : `${short} (${cp.name})`;
      const ariaLabel = `${labelName}, ${statusLabel}, ${flow}${warningsAria}`;
      return safeHtml`
        <button type="button" class="cp-chip" data-cp="${cp.id}" data-focus-key="cp-chip:${cp.id}" aria-label="${ariaLabel}" title="${cp.name} - ${statusLabel}">
          <span class="cp-chip-dot" style="background:${color}" aria-hidden="true"></span>
          <span class="cp-chip-body">
            <span class="cp-chip-name">${short}${warnings}</span>
            <span class="cp-chip-flow">${flow}</span>
          </span>
        </button>`;
    }));
    const coverageText = chokepointCoverageWarning(this.data);
    const coverageWarning = coverageText
      ? safeHtml`<div class="cp-strip-warning">${coverageText}</div>`
      : safeHtml``;

    const nAis = ordered.reduce(
      (sum, cp) => sum + (cp.aisSnapshotAvailable === true ? cp.aisDisruptions : 0),
      0,
    );
    const footer: SafeHtml = unsafeRawHtml(attributionFooterHtml({
      sourceType: 'ais',
      method: t('components.chokepointStrip.attribution.method'),
      sampleSize: nAis || undefined,
      sampleLabel: t('components.chokepointStrip.attribution.sampleLabel'),
      updatedAt: this.data.fetchedAt,
      creditName: t('components.chokepointStrip.attribution.creditName'),
      // The AIS disruption counts above come from these feeds.
      extraCreditParts: aisCreditsForSources(this.data.aisSources).map((credit) => credit.short),
    }), 'attributionFooterHtml escapes fields and returns shared footer markup');

    this.setSafeContent(safeHtml`
      ${coverageWarning}
      <div class="cp-strip-wrap">
        <div class="cp-strip">${chips}</div>
        ${footer}
      </div>
      ${unsafeRawHtml(ATTRIBUTION_FOOTER_CSS, 'static attribution footer CSS constant')}
      <style>
        .cp-strip-warning { margin: 0 0 6px; color: var(--semantic-elevated-text, var(--semantic-elevated)); font-size: calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1)); }
        .cp-strip-wrap { padding: 4px 0; }
        .cp-strip { display: flex; flex-wrap: wrap; gap: 8px; }
        .cp-chip {
          display: flex; align-items: center; gap: 6px;
          padding: 6px 10px;
          background: var(--overlay-light);
          border: 1px solid var(--overlay-medium);
          border-radius: var(--radius-sm);
          min-width: 120px;
          font: inherit;
          font-size: calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));
          color: inherit;
          text-align: left;
          cursor: pointer;
          transition: background 0.15s, border-color 0.15s;
        }
        .cp-chip:hover {
          background: var(--overlay-medium);
          border-color: var(--border-strong, var(--text-dim));
        }
        .cp-chip:focus-visible {
          outline: 2px solid var(--accent, var(--semantic-info));
          outline-offset: 2px;
        }
        .cp-chip-dot { width: 8px; height: 8px; border-radius: 50%; flex: 0 0 8px; }
        .cp-chip-body { display: flex; flex-direction: column; line-height: 1.2; }
        .cp-chip-name { font-weight: var(--fw-strong); color: var(--text); display: flex; align-items: center; gap: 4px; }
        .cp-chip-warn { background:color-mix(in srgb, var(--semantic-critical) var(--tint), transparent);color:var(--semantic-critical-text, color-mix(in srgb, var(--semantic-critical) 80%, white));border:1px solid color-mix(in srgb, var(--semantic-critical) var(--tint-line), transparent);border-radius:var(--radius-sm);padding:0 5px;font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));font-weight:var(--fw-strong); }
        .cp-chip-flow { color: var(--text-dim); font-size: calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1)); }
      </style>
    `, () => this.restoreChipFocus());
  }

  private restoreChipFocus(): void {
    const id = this.focusedChipId;
    if (!id) return;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    for (const chip of this.content.querySelectorAll<HTMLButtonElement>('button.cp-chip[data-cp]')) {
      if (chip.dataset.cp === id) {
        chip.focus({ preventScroll: true });
        return;
      }
    }
  }
}
