import { CountrySectionError } from '@/services/country-brief-error';
import { Panel } from './Panel';
import { escapeHtml, sanitizeUrl, unsafeRawHtml } from '@/utils/sanitize';
import { iso2ToCountryName, toIso2 } from '@/utils/country-codes';
import { createLazyClient, getRpcBaseUrl, rpcFetch } from '@/services/rpc-client';
import { attributionFooterHtml, ATTRIBUTION_FOOTER_CSS } from '@/utils/attribution-footer';

import type {
  ListFuelShortagesResponse,
  FuelShortageEntry,
  GetFuelShortageDetailResponse,
} from '@/generated/client/worldmonitor/supply_chain/v1/service_client';
import {
  deriveShortageEvidenceQuality,
  countEvidenceSources,
  isShortageReconfirmed,
  newestShortageConfirmation,
  SHORTAGE_RECONFIRM_DAYS,
  type EvidenceQuality,
} from '@/shared/shortage-evidence';
import {
  getCachedFuelShortageRegistry,
  setCachedFuelShortageRegistry,
  type RawFuelShortageRegistry,
} from '@/shared/fuel-shortage-registry-store';
import { SupplyChainServiceClient } from '@/services/generated-rpc-clients';
import { bindActivationKeys } from '@/utils/activation';
import { t } from '@/services/i18n';
import type { ResolvedScope } from '@/services/tab-focus';
import { PanelScopeFilter, focusedEmptyHtml, scopeTagHtml, type ScopeRow } from './panel-scope-filter';
import { getEventElement } from '@/utils/event-element';

const getSupplyChainClient = createLazyClient(() => new SupplyChainServiceClient(getRpcBaseUrl(), {
  fetch: rpcFetch,
}));

// .wm-badge tone per severity.
const SEVERITY_TONE: Record<string, string> = {
  confirmed: 'critical',
  watch:     'caution',
};

// Single unicode glyph per product. Used in the table row so readers can
// scan by product type without the column having to widen.
const PRODUCT_GLYPH: Record<string, string> = {
  petrol:      '⛽',
  diesel:      '🛢️',
  jet:         '✈️',
  heating_oil: '🔥',
};

const PRODUCT_LABEL: Record<string, string> = {
  petrol:      'Petrol',
  diesel:      'Diesel',
  jet:         'Jet fuel',
  heating_oil: 'Heating oil',
};

const CAUSE_LABEL: Record<string, string> = {
  upstream_refinery: 'Upstream refinery',
  logistics:         'Logistics',
  policy:            'Policy',
  chokepoint:        'Chokepoint',
  sanction:          'Sanctions',
  war:               'War',
  import_cut:        'Import cut',
};

const IMPACT_LABEL: Record<string, string> = {
  stations_closed:   'Stations closed',
  rationing:         'Rationing',
  flights_cancelled: 'Flights cancelled',
  import_cut:        'Import cut',
  price_spike:       'Price spike',
};

function enumLabel(labels: Record<string, string>, key: string): string {
  if (labels[key]) return labels[key];
  const words = key.replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const DAY_MS = 24 * 60 * 60 * 1000;

const QUALITY_DOT: Record<EvidenceQuality, string> = {
  strong:   '●●●',
  moderate: '●●○',
  thin:     '●○○',
};

// .wm-badge tone per source type; press and other sources are neutral.
const SOURCE_TYPE_TONE: Record<string, string> = {
  regulator: 'info',
  operator:  'positive',
};

function formatAsOfDate(raw: string | undefined): string | null {
  if (!raw) return null;
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString().slice(0, 10);
}

function severityChip(severity: string): string {
  const tone = SEVERITY_TONE[severity] ?? 'neutral';
  const label = severity.charAt(0).toUpperCase() + severity.slice(1);
  return `<span class="wm-badge wm-badge--${tone} fs-badge">${escapeHtml(label)}</span>`;
}

function projectRawShortage(raw: unknown): FuelShortageEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' ? r.id : '';
  if (!id) return null;

  const str = (v: unknown, d = ''): string => (typeof v === 'string' ? v : d);
  const num = (v: unknown, d = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : d);

  const ev = (r.evidence ?? null) as Record<string, unknown> | null;
  const evidenceSources = Array.isArray(ev?.evidenceSources)
    ? (ev.evidenceSources as unknown[]).map(s => {
        const o = (s ?? {}) as Record<string, unknown>;
        return {
          authority: str(o.authority),
          title: str(o.title),
          url: str(o.url),
          date: str(o.date),
          sourceType: str(o.sourceType),
        };
      })
    : [];

  const evidence = ev
    ? {
        evidenceSources,
        firstRegulatorConfirmation: str(ev.firstRegulatorConfirmation),
        classifierVersion: str(ev.classifierVersion, 'v1'),
        classifierConfidence: num(ev.classifierConfidence, 0),
        lastEvidenceUpdate: str(ev.lastEvidenceUpdate),
      }
    : undefined;

  return {
    id,
    country: str(r.country),
    product: str(r.product),
    severity: str(r.severity, 'watch'),
    firstSeen: str(r.firstSeen),
    lastConfirmed: str(r.lastConfirmed),
    // `resolvedAt: null` in seed → empty string in proto. Handle both.
    resolvedAt: typeof r.resolvedAt === 'string' ? r.resolvedAt : '',
    impactTypes: Array.isArray(r.impactTypes)
      ? (r.impactTypes as unknown[]).map(t => str(t)).filter(s => s.length > 0)
      : [],
    causeChain: Array.isArray(r.causeChain)
      ? (r.causeChain as unknown[]).map(t => str(t)).filter(s => s.length > 0)
      : [],
    shortDescription: str(r.shortDescription),
    evidence,
  };
}

function buildBootstrapResponse(
  registry: RawFuelShortageRegistry | undefined,
): ListFuelShortagesResponse | null {
  if (!registry?.shortages) return null;
  const shortages: FuelShortageEntry[] = [];
  for (const raw of Object.values(registry.shortages)) {
    const projected = projectRawShortage(raw);
    if (projected) shortages.push(projected);
  }
  return {
    shortages,
    fetchedAt: newestShortageConfirmation(shortages) || registry.updatedAt || '',
    classifierVersion: registry.classifierVersion ?? 'v1',
    upstreamUnavailable: false,
  };
}

export class FuelShortagePanel extends Panel {
  private data: ListFuelShortagesResponse | null = null;
  private selectedId: string | null = null;
  private detail: GetFuelShortageDetailResponse | null = null;
  private detailLoading = false;
  private detailError: string | null = null;
  // Dashboard focus (#10453): each entry carries the ISO code of its country.
  private readonly scopeFilter: PanelScopeFilter;
  /** A refresh is in flight: the loading indicator must stay until data lands. */
  private refreshing = false;
  private openDetailHandler = (ev: Event): void => {
    const id = (ev as CustomEvent<{ shortageId?: string }>).detail?.shortageId;
    if (!id || !this.element?.isConnected) return;
    void this.loadDetail(id);
  };

  constructor(private readonly detailSource?: Pick<ReturnType<typeof getSupplyChainClient>, 'getFuelShortageDetail'>) {
    super({
      id: 'fuel-shortages',
      title: 'Global Fuel Shortage Registry',
      infoTooltip:
        'Global fuel-shortage alert registry (petrol, diesel, jet, heating oil). Severity ' +
        '(confirmed / watch) is hand-curated against a documented evidence contract, with ' +
        '7-day demotion and 14-day expiry applied by the daily seeder — see ' +
        '/docs/methodology/shortages for the methodology.',
    });
    this.scopeFilter = new PanelScopeFilter({ content: this.content, onChange: () => this.render() });
    if (typeof window !== 'undefined') {
      window.addEventListener('energy:open-fuel-shortage-detail', this.openDetailHandler);
    }
    this.content.addEventListener('click', this.handleContentClick);
    bindActivationKeys(this.content, '.fs-row');
  }

  private handleContentClick = (e: Event): void => {
    const target = getEventElement(e.target);
    if (!target) return;
    if (target.closest('.fs-drawer-close')) {
      this.closeDetail();
      return;
    }
    const row = target.closest<HTMLTableRowElement>('tr.fs-row');
    if (!row || !this.content.contains(row)) return;
    const id = row.dataset.shortageId;
    if (id) void this.loadDetail(id);
  };

  public destroy(): void {
    if (typeof window !== 'undefined') {
      window.removeEventListener('energy:open-fuel-shortage-detail', this.openDetailHandler);
    }
    super.destroy?.();
  }

  public override applyScope(scope: ResolvedScope | null): void {
    if (!this.scopeFilter.setScope(scope)) return;
    // The next successful load draws with the new focus; redrawing now would
    // erase a load failure or the loading state.
    if (this.data && !this.showingLoadFailure && !this.refreshing) this.render();
  }

  public override showLoading(message?: string): void {
    this.refreshing = true;
    this.scopeFilter?.hideStrip();
    super.showLoading(message);
  }

  public override showError(message?: string, onRetry?: () => void, autoRetrySeconds?: number): void {
    this.refreshing = false;
    this.scopeFilter.hideStrip();
    super.showError(message, onRetry, autoRetrySeconds);
  }

  public async fetchData(): Promise<void> {
    try {
      const { registry } = getCachedFuelShortageRegistry();
      const hydrated = buildBootstrapResponse(registry);
      if (hydrated) {
        this.data = hydrated;
        this.render();
        void getSupplyChainClient().listFuelShortages({ country: '', product: '', severity: '' }).then(live => {
          if (!this.element?.isConnected || live?.upstreamUnavailable || !Array.isArray(live?.shortages)) return;
          this.data = live;
          this.render();
          const shortagesRecord: Record<string, FuelShortageEntry> =
            Object.fromEntries(live.shortages.map(s => [s.id, s]));
          setCachedFuelShortageRegistry({
            shortages: shortagesRecord,
            classifierVersion: live.classifierVersion,
            updatedAt: live.fetchedAt,
          });
        }).catch(() => {});
        return;
      }

      const live = await getSupplyChainClient().listFuelShortages({ country: '', product: '', severity: '' });
      if (!this.element?.isConnected) return;
      if (live.upstreamUnavailable || !Array.isArray(live.shortages)) {
        this.showError('Fuel shortage registry unavailable', () => void this.fetchData());
        return;
      }
      this.data = live;
      this.render();
      const shortagesRecord: Record<string, FuelShortageEntry> =
        Object.fromEntries(live.shortages.map(s => [s.id, s]));
      setCachedFuelShortageRegistry({
        shortages: shortagesRecord,
        classifierVersion: live.classifierVersion,
        updatedAt: live.fetchedAt,
      });
    } catch (err) {
      if (this.isAbortError(err)) return;
      if (!this.element?.isConnected) return;
      this.showError('Fuel shortage registry error', () => void this.fetchData());
    }
  }

  public async presentDetail(data: ListFuelShortagesResponse, id: string): Promise<void> {
    this.data = data;
    await this.loadDetail(id);
  }

  private async loadDetail(shortageId: string): Promise<void> {
    this.selectedId = shortageId;
    this.detailLoading = true;
    this.detailError = null;
    this.render();
    try {
      const d = await (this.detailSource ?? getSupplyChainClient()).getFuelShortageDetail({ shortageId });
      if (!this.element?.isConnected || this.selectedId !== shortageId) return;
      this.detail = d;
      this.detailLoading = false;
      this.render();
    } catch (error) {
      if (!this.element?.isConnected) return;
      if (this.selectedId !== shortageId) return;
      this.detailLoading = false;
      this.detail = null;
      this.detailError = error instanceof CountrySectionError ? error.message : null;
      this.render();
    }
  }

  private closeDetail(): void {
    this.selectedId = null;
    this.detail = null;
    this.render();
  }

  private render(): void {
    if (!this.data) return;
    this.refreshing = false;

    // The focus narrows first (chosen countries, then neighbours); the
    // summary counts the focused set.
    const view = this.scopeFilter.view(this.data.shortages, (s) => toIso2(s.country));
    if (this.data.shortages.length === 0) this.scopeFilter.hideStrip();
    else this.scopeFilter.renderStrip(view);
    const scoped = view.rows.map((row) => row.item);

    // Sort confirmed before watch; within each tier, strongest evidence first,
    // then most recently confirmed. Readers scan high-impact + high-trust rows
    // first — the classifier's confidence ordering is the tie-breaker. Under a
    // focus, chosen countries come before neighbours.
    const rows = [...view.rows]
      .sort((rowA, rowB) => {
        if (rowA.rank !== rowB.rank) return rowA.rank - rowB.rank;
        const a = rowA.item;
        const b = rowB.item;
        const aStale = isShortageReconfirmed(a.lastConfirmed) ? 0 : 1;
        const bStale = isShortageReconfirmed(b.lastConfirmed) ? 0 : 1;
        if (aStale !== bStale) return aStale - bStale;
        const aConf = a.severity === 'confirmed' ? 0 : 1;
        const bConf = b.severity === 'confirmed' ? 0 : 1;
        if (aConf !== bConf) return aConf - bConf;
        const aQ = deriveShortageEvidenceQuality(a.evidence);
        const bQ = deriveShortageEvidenceQuality(b.evidence);
        const qualityRank: Record<EvidenceQuality, number> = { strong: 0, moderate: 1, thin: 2 };
        if (qualityRank[aQ] !== qualityRank[bQ]) return qualityRank[aQ] - qualityRank[bQ];
        return b.lastConfirmed.localeCompare(a.lastConfirmed);
      })
      .map(row => this.renderRow(row.item, row))
      .join('');

    const confirmed = scoped.filter(s => s.severity === 'confirmed').length;
    const watch = scoped.filter(s => s.severity === 'watch').length;
    const stale = scoped.filter(s => !isShortageReconfirmed(s.lastConfirmed)).length;
    const summary = `${confirmed} confirmed · ${watch} watch`
      + (stale ? ` · ${stale} not reconfirmed in ${SHORTAGE_RECONFIRM_DAYS} days` : '');

    const attribution = attributionFooterHtml({
      sourceType: 'curated',
      method: 'not checked by code',
      sampleSize: this.data.shortages.length,
      sampleLabel: 'shortages',
      updatedAt: this.data.fetchedAt,
      creditName: 'Regulator advisories + IEA + major wire',
      creditUrl: '/docs/methodology/shortages',
    });

    const asOfDate = formatAsOfDate(this.data.fetchedAt);
    const emptyMessage = asOfDate
      ? `No confirmed shortages as of ${asOfDate}`
      : 'No confirmed shortages';

    const body = view.emptyByFocus
      ? focusedEmptyHtml(t('focus.filter.emptyFuelShortages'))
      : this.data.shortages.length === 0
        ? `<div class="panel-empty fs-empty" role="status">${escapeHtml(emptyMessage)}</div>`
        : `<div class="table-scroll" role="group" tabindex="${this.selectedId ? '-1' : '0'}" aria-labelledby="${this.panelId}Title">
          <table class="wm-table fs-table" role="table">
            <thead role="rowgroup">
              <tr role="row">
                <th scope="col" role="columnheader">Country · Product</th>
                <th scope="col" role="columnheader">Last confirmed</th>
                <th scope="col" role="columnheader">Evidence</th>
                <th scope="col" role="columnheader">Severity</th>
              </tr>
            </thead>
            <tbody role="rowgroup">${rows}</tbody>
          </table>
        </div>`;

    const drawer = this.selectedId ? this.renderDrawer() : '';

    const html = unsafeRawHtml(`
      <div class="fs-wrap">
        <div class="fs-summary">${escapeHtml(summary)}</div>
        ${body}
        ${attribution}
        ${drawer}
      </div>
      ${ATTRIBUTION_FOOTER_CSS}
      <style>
        .fs-wrap { position: relative; font-size: calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1)); container: fs-wrap / inline-size; }
        .fs-summary { font-size: calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1)); color: var(--text-dim); text-transform: uppercase; letter-spacing: var(--tracking-caps); margin: 4px 0 6px 0; }
        .fs-table tr.fs-row { cursor: pointer; }
        .fs-table tr.fs-row:hover td { background: var(--overlay-subtle); }
        .fs-name { font-weight: var(--fw-strong); color: var(--text); overflow-wrap: break-word; }
        .fs-table .fs-val { white-space: nowrap; }
        .fs-sub  { font-size: calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1)); color: var(--text-dim); text-transform: uppercase; letter-spacing: var(--tracking-caps); overflow-wrap: anywhere; }
        /* Four columns cannot fit a narrow column without splitting values, so each
           row stacks: the name takes the full width, the values share one line below.
           The breakpoint is in em of the scaled wrap text (31em is 341px at 100%), so
           a larger font-size setting stacks the rows in a wider column too. */
        @container fs-wrap (max-width: 31em) {
          .fs-table, .fs-table tbody { display: block; }
          .fs-table thead { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0; }
          .fs-table tr.fs-row { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; padding: 6px; border-bottom: 1px solid var(--border-subtle); }
          .fs-table tr.fs-row td { padding: 0; border: 0; }
          .fs-table tr.fs-row td:first-child { flex: 1 0 100%; }
          .fs-table tr.fs-row td:last-child { margin-left: auto; }
          .fs-table tr.fs-row:hover { background: var(--overlay-subtle); }
          .fs-table tr.fs-row:hover td { background: none; }
          .fs-table .fs-val[data-label]::before { content: attr(data-label) ' '; color: var(--text-dim); }
        }
        .fs-stale { color: var(--text-dim); font-style: italic; white-space: normal; }
        .fs-stale > span { white-space: nowrap; }
        .fs-quality { font-family: monospace; font-size: calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1)); color: var(--text-dim); }
        .fs-drawer { position: absolute; inset: 0; background: var(--panel-bg); padding: 12px; overflow-y: auto; border: 1px solid var(--overlay-medium); border-radius: var(--radius-sm); }
        .fs-drawer-close { position: absolute; top: 8px; right: 10px; background: transparent; border: 0; color: var(--text-dim); cursor: pointer; font-size: calc(var(--fs-lg) * var(--wm-panel-effective-scale, 1)); }
        .fs-drawer h3 { margin: 0 0 6px 0; font-size: calc(var(--fs-md) * var(--wm-panel-effective-scale, 1)); color: var(--text); }
        .fs-drawer .fs-kv { display: grid; grid-template-columns: 120px 1fr; gap: 4px 10px; font-size: calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1)); margin-bottom: 10px; }
        .fs-drawer .fs-kv-key { color: var(--text-dim); text-transform: uppercase; letter-spacing: var(--tracking-caps); font-size: calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1)); padding-top: 2px; }
        .fs-source-list { margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--overlay-light); }
        .fs-src-item { font-size: calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1)); color: var(--text); margin-bottom: 6px; }
        .fs-src-item a { color: var(--semantic-low-text, var(--semantic-info)); text-decoration: none; }
        .fs-src-item a:hover { text-decoration: underline; }
        .fs-src-type { margin-right: 4px; }
      </style>
    `, 'legacy Panel.setContent() migration');
    if (this.detailSource) this.setSafeContentImmediate(html);
    else this.setSafeContent(html);
  }

  private renderRow(s: FuelShortageEntry, row?: ScopeRow<FuelShortageEntry>): string {
    const glyph = PRODUCT_GLYPH[s.product] ?? '•';
    const quality = deriveShortageEvidenceQuality(s.evidence);
    const reconfirmed = isShortageReconfirmed(s.lastConfirmed);
    const ageDays = Math.floor((Date.now() - Date.parse(s.lastConfirmed)) / DAY_MS);
    const confirmedCell = reconfirmed || !Number.isFinite(ageDays)
      ? escapeHtml(s.lastConfirmed.slice(0, 10) || '—')
      : `<span class="fs-stale" title="Not reconfirmed in ${SHORTAGE_RECONFIRM_DAYS} days"><span>${escapeHtml(s.lastConfirmed.slice(0, 10))}</span> <span>· ${ageDays}d ago</span></span>`;
    return `
      <tr class="fs-row" role="row" data-shortage-id="${escapeHtml(s.id)}" tabindex="${this.selectedId ? '-1' : '0'}">
        <td role="cell">
          <div class="fs-name">${glyph} ${escapeHtml(s.country)} · ${escapeHtml(enumLabel(PRODUCT_LABEL, s.product))} ${scopeTagHtml(row)}</div>
          <div class="fs-sub">${escapeHtml(s.causeChain.map(c => enumLabel(CAUSE_LABEL, c)).join(' · ') || '—')}</div>
        </td>
        <td role="cell" class="fs-val" data-label="Last confirmed">${confirmedCell}</td>
        <td role="cell"><span class="fs-quality" title="Evidence quality: ${escapeHtml(quality)}">${QUALITY_DOT[quality]}</span></td>
        <td role="cell">${severityChip(s.severity)}</td>
      </tr>`;
  }

  private renderDrawer(): string {
    if (this.detailLoading) {
      return `<div class="fs-drawer"><button class="fs-drawer-close" aria-label="Close">✕</button>Loading…</div>`;
    }
    const s = this.detail?.shortage;
    if (!s) {
      return `<div class="fs-drawer"><button class="fs-drawer-close" aria-label="Close">✕</button>${escapeHtml(this.detailError ?? 'Shortage detail unavailable.')}</div>`;
    }

    const ev = s.evidence;
    const counts = countEvidenceSources(ev?.evidenceSources);
    const quality = deriveShortageEvidenceQuality(ev);
    const sources = (ev?.evidenceSources ?? []).map(src => {
      const safeUrl = sanitizeUrl(src.url || '');
      const linkText = escapeHtml(src.title || src.authority || 'source');
      const link = safeUrl
        ? `<a href="${safeUrl}" target="_blank" rel="noopener">${linkText}</a>`
        : linkText;
      const typeClass = `wm-badge--${SOURCE_TYPE_TONE[src.sourceType ?? ''] ?? 'neutral'}`;
      return `
      <div class="fs-src-item">
        <span class="wm-badge fs-src-type ${typeClass}">${escapeHtml(src.sourceType || 'other')}</span>
        <strong>${escapeHtml(src.authority || '')}</strong> · ${link} · ${escapeHtml(src.date.slice(0, 10))}
      </div>`;
    }).join('');

    return `
      <div class="fs-drawer">
        <button class="fs-drawer-close" aria-label="Close">✕</button>
        <h3>${escapeHtml(iso2ToCountryName(s.country))} · ${escapeHtml(enumLabel(PRODUCT_LABEL, s.product))} ${severityChip(s.severity)}</h3>
        <div class="fs-kv">
          <div class="fs-kv-key">Description</div>  <div>${escapeHtml(s.shortDescription)}</div>
          <div class="fs-kv-key">First seen</div>   <div>${escapeHtml(s.firstSeen.slice(0, 10))}</div>
          <div class="fs-kv-key">Last confirmed</div><div>${escapeHtml(s.lastConfirmed.slice(0, 10))}</div>
          <div class="fs-kv-key">Resolved</div>     <div>${s.resolvedAt ? escapeHtml(s.resolvedAt.slice(0, 10)) : isShortageReconfirmed(s.lastConfirmed) ? 'Active' : `Not marked resolved; not reconfirmed in ${SHORTAGE_RECONFIRM_DAYS} days`}</div>
          <div class="fs-kv-key">Impact</div>       <div>${escapeHtml(s.impactTypes.map(i => enumLabel(IMPACT_LABEL, i)).join(', ') || '—')}</div>
          <div class="fs-kv-key">Cause chain</div>  <div>${escapeHtml(s.causeChain.map(c => enumLabel(CAUSE_LABEL, c)).join(' → ') || '—')}</div>
          <div class="fs-kv-key">Evidence</div>     <div>${counts.authoritative} regulator/operator · ${counts.press} press · quality: ${escapeHtml(quality)}</div>
          ${ev?.classifierVersion ? `<div class="fs-kv-key">Classifier</div><div>${escapeHtml(ev.classifierVersion)} · confidence ${Math.round((ev.classifierConfidence ?? 0) * 100)}%</div>` : ''}
        </div>
        <div class="fs-source-list">
          <div class="fs-sub" style="margin-bottom:6px">Evidence sources (${(ev?.evidenceSources ?? []).length})</div>
          ${sources || '<div class="fs-src-item">No sources on file.</div>'}
        </div>
      </div>`;
  }
}
