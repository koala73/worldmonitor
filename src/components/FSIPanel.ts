import type { GetEuFsiResponse } from '@/generated/client/worldmonitor/economic/v1/service_client';
import { Panel } from './Panel';
import { createLazyClient, getRpcBaseUrl, rpcFetch } from '@/services/rpc-client';
import { EconomicServiceClient, MarketServiceClient } from '@/services/generated-rpc-clients';
import { t } from '@/services/i18n';
import { escapeHtml, unsafeRawHtml } from '@/utils/sanitize';
import { getHydratedData } from '@/services/bootstrap';
import { CISS_STALE_THRESHOLD_MS } from '@/shared/ciss-staleness';
import { semanticText } from '@/utils/theme-colors';

const getMarketClient = createLazyClient(() => new MarketServiceClient(getRpcBaseUrl(), { fetch: rpcFetch }));
const getEconomicClient = createLazyClient(() => new EconomicServiceClient(getRpcBaseUrl(), { fetch: rpcFetch }));

function fsiLabelColor(label: string): string {
  if (label === 'Low Stress') return 'var(--semantic-normal)';
  if (label === 'Moderate Stress') return 'var(--semantic-elevated)';
  if (label === 'Elevated Stress') return 'var(--semantic-high)';
  return 'var(--semantic-critical)';
}

function fsiInterpretation(label: string): string {
  if (label === 'Low Stress') return t('components.fsi.interpretation.low');
  if (label === 'Moderate Stress') return t('components.fsi.interpretation.moderate');
  if (label === 'Elevated Stress') return t('components.fsi.interpretation.elevated');
  return t('components.fsi.interpretation.severe');
}

function fsiLabelDisplay(label: string): string {
  if (label === 'Low Stress') return t('components.fsi.labels.lowStress');
  if (label === 'Moderate Stress') return t('components.fsi.labels.moderateStress');
  if (label === 'Elevated Stress') return t('components.fsi.labels.elevatedStress');
  if (label === 'Severe Stress' || label === 'High Stress') return t('components.fsi.labels.severeStress');
  return label;
}

export { fsiLabelDisplay };

function cissLabelDisplay(label: string): string {
  if (label === 'Low') return t('components.fsi.cissLabels.low');
  if (label === 'Moderate') return t('components.fsi.cissLabels.moderate');
  if (label === 'Elevated') return t('components.fsi.cissLabels.elevated');
  if (label === 'High') return t('components.fsi.cissLabels.high');
  return label;
}

function cissLabelColor(label: string): string {
  if (label === 'Low') return 'var(--semantic-positive-text, var(--semantic-positive))';
  if (label === 'Moderate') return 'var(--semantic-elevated-text, var(--semantic-elevated))';
  if (label === 'Elevated') return 'var(--semantic-high-text, var(--semantic-high))';
  return 'var(--semantic-critical-text, var(--semantic-critical))';
}

// CISS staleness guard — uses the shared CISS content-age budget. When ECB
// stops publishing (as the legacy SS_CI series did for ~12 months, issue
// #3845) the panel flags the value rather than present a frozen number as
// current. Unparseable dates return false (no false-positive flag). The
// render path prefers the server-computed `stale` flag and only falls back
// to this for the hydrated-bootstrap path.
function cissIsStale(latestDate: string): boolean {
  const ts = Date.parse(latestDate);
  if (!Number.isFinite(ts)) return false;
  return Date.now() - ts > CISS_STALE_THRESHOLD_MS;
}

function metricCard(label: string, value: string): string {
  return `<div style="background:var(--overlay-light);border-radius:6px;padding:8px 10px;border:1px solid var(--overlay-medium)">
    <div style="font-size:calc(9px * var(--wm-panel-effective-scale, 1));color:var(--text-dim);text-transform:uppercase;letter-spacing:var(--tracking-caps);margin-bottom:4px">${escapeHtml(label)}</div>
    <div style="font-size:calc(16px * var(--wm-panel-effective-scale, 1));font-weight:600;color:var(--text)">${escapeHtml(value)}</div>
  </div>`;
}

export class FSIPanel extends Panel {
  private _hasData = false;

  constructor() {
    super({ id: 'fsi', title: t('components.fsi.title'), showCount: false, infoTooltip: t('components.fsi.infoTooltip') });
  }

  public async fetchData(): Promise<boolean> {
    this.showLoading();
    try {
      const hydrated = getHydratedData('fearGreedIndex') as Record<string, unknown> | undefined;
      let fsiValue = 0;
      let fsiLabel = '';
      let hygPrice = 0;
      let tltPrice = 0;
      let vix = 0;
      let hySpread = 0;
      let fsiAsOf: number | null = null;

      if (hydrated && !hydrated.unavailable) {
        const hdr = (hydrated.headerMetrics ?? {}) as Record<string, Record<string, unknown> | null>;
        fsiValue = Number(hdr?.fsi?.value ?? 0);
        fsiLabel = String(hdr?.fsi?.label ?? '');
        hygPrice = Number(hdr?.fsi?.hygPrice ?? 0);
        tltPrice = Number(hdr?.fsi?.tltPrice ?? 0);
        if (!Number.isFinite(hygPrice)) hygPrice = 0;
        if (!Number.isFinite(tltPrice)) tltPrice = 0;
        fsiAsOf = Number(hdr?.fsi?.asOf) || null;
        vix = Number(hdr?.vix?.value ?? 0);
        hySpread = Number(hdr?.hySpread?.value ?? 0);
      }

      if (fsiValue <= 0) {
        const client = getMarketClient();
        const resp = await client.getFearGreedIndex({});
        if (!resp.unavailable && resp.fsiValue > 0) {
          fsiValue = resp.fsiValue;
          fsiLabel = resp.fsiLabel;
          hygPrice = resp.hygPrice;
          tltPrice = resp.tltPrice;
          vix = resp.vix;
          hySpread = resp.hySpread;
          fsiAsOf = resp.fsiAsOf || null;
        }
      }

      if (fsiValue <= 0) {
        if (!this._hasData) this.showError(t('components.fsi.errors.unavailable'), () => void this.fetchData());
        return false;
      }

      // Fetch EU CISS — check hydrated bootstrap first, then RPC fallback
      let euFsi: GetEuFsiResponse | null = null;
      try {
        const hydratedEuFsi = getHydratedData('euFsi') as GetEuFsiResponse | undefined;
        if (hydratedEuFsi && !hydratedEuFsi.unavailable && Number.isFinite(hydratedEuFsi.latestValue)) {
          euFsi = hydratedEuFsi;
        } else {
          const econClient = getEconomicClient();
          const euResp = await econClient.getEuFsi({});
          if (!euResp.unavailable && Number.isFinite(euResp.latestValue)) euFsi = euResp;
        }
      } catch {
        // CISS unavailable — render without it
      }

      this._hasData = true;
      this.render({ fsiValue, fsiLabel, hygPrice, tltPrice, vix, hySpread, fsiAsOf }, euFsi);
      return true;
    } catch (e) {
      if (!this._hasData) this.showError(e instanceof Error ? e.message : t('components.fsi.errors.failedToLoad'), () => void this.fetchData());
      return false;
    }
  }

  private render(
    resp: { fsiValue: number; fsiLabel: string; hygPrice: number; tltPrice: number; vix: number; hySpread: number; fsiAsOf: number | null },
    euFsi: GetEuFsiResponse | null,
  ): void {
    const { fsiValue, fsiLabel, hygPrice, tltPrice, vix, hySpread, fsiAsOf } = resp;
    const labelColor = fsiLabelColor(fsiLabel);
    const fillPct = Math.min(Math.max((fsiValue / 2.5) * 100, 0), 100);
    const interpretation = fsiInterpretation(fsiLabel);

    // Prefer the server-computed `stale` flag (get-eu-fsi.ts applies the
    // canonical budget); fall back to client-side derivation for the hydrated-
    // bootstrap path, which reads the canonical key directly and so carries no
    // `stale` field.
    const cissStale = euFsi ? (euFsi.stale || cissIsStale(euFsi.latestDate)) : false;
    const cissSection = euFsi
      ? `<div style="margin-top:12px;padding-top:12px;border-top:1px solid var(--overlay-medium)">
          <div style="font-size:calc(10px * var(--wm-panel-effective-scale, 1));color:var(--text-dim);text-transform:uppercase;letter-spacing:var(--tracking-caps);margin-bottom:8px">${escapeHtml(t('components.fsi.cissTitle'))}</div>
          <div style="display:flex;align-items:center;gap:12px;margin-bottom:8px">
            <div style="font-size:calc(28px * var(--wm-panel-effective-scale, 1));font-weight:700;color:${semanticText(cissLabelColor(euFsi.label))};line-height:1">${euFsi.latestValue.toFixed(4)}</div>
            <div>
              <div style="font-size:calc(12px * var(--wm-panel-effective-scale, 1));font-weight:600;color:${semanticText(cissLabelColor(euFsi.label))}">${escapeHtml(cissLabelDisplay(euFsi.label))}</div>
              <div style="font-size:calc(10px * var(--wm-panel-effective-scale, 1));color:${semanticText(cissStale ? 'var(--semantic-high)' : 'var(--text-dim)')}">${escapeHtml(euFsi.latestDate ? new Date(euFsi.latestDate).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '')}</div>
            </div>
          </div>
          ${cissStale ? `<div style="font-size:calc(9px * var(--wm-panel-effective-scale, 1));color:var(--semantic-high-text, var(--semantic-high));background:color-mix(in srgb, var(--semantic-high) var(--tint), transparent);border-radius:4px;padding:4px 6px;margin-bottom:8px">⚠ ${escapeHtml(t('components.fsi.cissStale'))}</div>` : ''}
          <div style="background:var(--overlay-medium);border-radius:4px;height:6px;overflow:hidden">
            <div style="height:100%;width:${(euFsi.latestValue * 100).toFixed(1)}%;background:linear-gradient(90deg,var(--semantic-normal),var(--semantic-elevated),var(--semantic-critical));border-radius:4px"></div>
          </div>
          <div style="display:flex;justify-content:space-between;font-size:calc(9px * var(--wm-panel-effective-scale, 1));color:var(--text-dim);margin-top:3px">
            <span>${escapeHtml(t('components.fsi.scale.noStress'))}</span><span>${escapeHtml(t('components.fsi.scale.extremeStress'))}</span>
          </div>
        </div>`
      : '';

    const html = `<div style="padding:12px 0">
      <div style="text-align:center;margin-bottom:16px">
        <div style="font-size:calc(11px * var(--wm-panel-effective-scale, 1));color:var(--text-dim);margin-bottom:4px">${escapeHtml(t('components.fsi.usFsiValue'))}</div>
        <div style="font-size:calc(36px * var(--wm-panel-effective-scale, 1));font-weight:700;color:${semanticText(labelColor)};line-height:1">${fsiValue.toFixed(4)}</div>
        <div style="font-size:calc(13px * var(--wm-panel-effective-scale, 1));font-weight:600;color:${semanticText(labelColor)};margin-top:4px">${escapeHtml(fsiLabelDisplay(fsiLabel))}</div>
        ${fsiAsOf ? `<div class="fsi-us-as-of" style="font-size:calc(10px * var(--wm-panel-effective-scale, 1));color:var(--text-dim);margin-top:4px">${escapeHtml(t('components.fsi.asOf', { date: new Date(fsiAsOf).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' }) }))}</div>` : ''}
      </div>
      <div style="margin:0 0 12px">
        <div style="display:flex;justify-content:space-between;font-size:calc(9px * var(--wm-panel-effective-scale, 1));color:var(--text-dim);margin-bottom:3px">
          <span>${escapeHtml(t('components.fsi.scale.highStress'))}</span><span>${escapeHtml(t('components.fsi.scale.lowStress'))}</span>
        </div>
        <div style="background:var(--overlay-medium);border-radius:4px;height:8px;overflow:hidden">
          <div style="height:100%;width:${fillPct.toFixed(1)}%;background:linear-gradient(90deg,var(--semantic-critical),var(--semantic-elevated),var(--semantic-normal));border-radius:4px"></div>
        </div>
      </div>
      <div style="display:grid;grid-template-columns:repeat(2,1fr);gap:8px;margin-bottom:12px">
        ${metricCard(t('components.fsi.metrics.vix'), vix > 0 ? vix.toFixed(2) : t('components.fsi.notAvailable'))}
        ${metricCard(t('components.fsi.metrics.hySpread'), hySpread > 0 ? hySpread.toFixed(2) + '%' : t('components.fsi.notAvailable'))}
        ${metricCard(t('components.fsi.metrics.hygPrice'), hygPrice > 0 ? '$' + hygPrice.toFixed(2) : t('components.fsi.notAvailable'))}
        ${metricCard(t('components.fsi.metrics.tltPrice'), tltPrice > 0 ? '$' + tltPrice.toFixed(2) : t('components.fsi.notAvailable'))}
      </div>
      <div style="font-size:calc(11px * var(--wm-panel-effective-scale, 1));color:var(--text-dim);background:var(--overlay-subtle);border-radius:6px;padding:8px 10px;border-left:3px solid ${labelColor}">
        ${escapeHtml(interpretation)}
      </div>
      ${cissSection}
    </div>`;

    this.setSafeContent(unsafeRawHtml(html, 'legacy Panel.setContent() migration'));
  }
}
