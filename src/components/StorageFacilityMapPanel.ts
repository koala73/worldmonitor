import { CountrySectionError } from '@/services/country-brief-error';
import { ORBITAL_WATCH_ENABLED } from '@/config/orbital-watch-flag';
import { storageFacilityImageryTarget } from '@/services/orbital/energy-imagery';
import { Panel } from './Panel';
import { syncDrawerImageryRows, type DrawerImageryMount } from './map-popup-imagery';
import { escapeHtml, sanitizeUrl, unsafeRawHtml } from '@/utils/sanitize';
import { iso2ToCountryName } from '@/utils/country-codes';
import { createLazyClient, getRpcBaseUrl, rpcFetch } from '@/services/rpc-client';
import { attributionFooterHtml, ATTRIBUTION_FOOTER_CSS } from '@/utils/attribution-footer';

import type {
  ListStorageFacilitiesResponse,
  StorageFacilityEntry,
  GetStorageFacilityDetailResponse,
  EnergyDisruptionEntry,
} from '@/generated/client/worldmonitor/supply_chain/v1/service_client';
import { formatEventWindow, formatCapacityOffline } from '@/shared/disruption-timeline';
import {
  deriveStoragePublicBadge,
  isStorageEvidenceStale,
  normalizeCropHalfSizeKm,
  STORAGE_EVIDENCE_STALENESS_DAYS,
} from '@/shared/storage-evidence';
import {
  ensureStorageFacilityRegistryHydrated,
  getCachedStorageFacilityRegistry,
  setCachedStorageFacilityRegistry,
  type RawStorageFacilityRegistry,
} from '@/shared/storage-facility-registry-store';
import { SupplyChainServiceClient } from '@/services/generated-rpc-clients';
import { bindActivationKeys } from '@/utils/activation';

const getSupplyChainClient = createLazyClient(() => new SupplyChainServiceClient(getRpcBaseUrl(), {
  fetch: rpcFetch,
}));

// .wm-badge tone per public badge.
const BADGE_TONE: Record<string, string> = {
  operational: 'positive',
  reduced:     'caution',
  offline:     'critical',
  disputed:    'neutral',
};

// Short glyph per facility type. Used in the table and drawer header so
// the eye can sort by category without reading the full type name.
const TYPE_GLYPH: Record<string, string> = {
  ugs:             '🟢', // gas storage
  spr:             '🛢️', // crude SPR
  lng_export:      '🚢', // export terminal
  lng_import:      '⚓', // import terminal
  crude_tank_farm: '🟡', // commercial crude hub
};

const TYPE_LABEL: Record<string, string> = {
  ugs:             'UGS',
  spr:             'SPR',
  lng_export:      'LNG export',
  lng_import:      'LNG import',
  crude_tank_farm: 'Crude hub',
};

function badgeLabel(badge: string): string {
  return badge.charAt(0).toUpperCase() + badge.slice(1);
}

function badgeChip(badge: string | undefined): string {
  const safe = badge && BADGE_TONE[badge] ? badge : 'disputed';
  return `<span class="wm-badge wm-badge--${BADGE_TONE[safe]} sf-badge">${escapeHtml(badgeLabel(safe))}</span>`;
}

interface EvidenceAge { date: string; staleNote: string | null }

function evidenceAge(f: StorageFacilityEntry): EvidenceAge {
  const iso = f.evidence?.lastEvidenceUpdate;
  const t = iso ? Date.parse(iso) : Number.NaN;
  const dated = !Number.isNaN(t);
  const stale = isStorageEvidenceStale(iso);
  return {
    date: dated ? new Date(t).toISOString().slice(0, 10) : 'date unknown',
    staleNote: !stale ? null : dated
      ? `older than ${STORAGE_EVIDENCE_STALENESS_DAYS} days, status may have changed`
      : 'evidence date unknown, status may have changed',
  };
}

function evidenceAgeLine(f: StorageFacilityEntry): string {
  const { date, staleNote } = evidenceAge(f);
  return staleNote
    ? `<div class="sf-sub sf-ev-age sf-ev-stale" title="Stale: ${escapeHtml(staleNote)}">Evidence <span class="sf-val">${escapeHtml(date)}</span> · stale</div>`
    : `<div class="sf-sub sf-ev-age">Evidence <span class="sf-val">${escapeHtml(date)}</span></div>`;
}

function capacityLabel(f: StorageFacilityEntry): string {
  if (f.facilityType === 'ugs' && typeof f.capacityTwh === 'number' && f.capacityTwh > 0) {
    return `${f.capacityTwh.toFixed(1)} TWh`;
  }
  if ((f.facilityType === 'lng_export' || f.facilityType === 'lng_import')
      && typeof f.capacityMtpa === 'number' && f.capacityMtpa > 0) {
    return `${f.capacityMtpa.toFixed(1)} Mtpa`;
  }
  if ((f.facilityType === 'spr' || f.facilityType === 'crude_tank_farm')
      && typeof f.capacityMb === 'number' && f.capacityMb > 0) {
    return `${f.capacityMb.toLocaleString()} Mb`;
  }
  return '—';
}

// Project one raw bootstrap entry into the wire-format StorageFacilityEntry
// the renderer expects. Mirrors projectStorageFacility() in the server
// handler so pre- and post-RPC renders produce identical badges.
function projectRawFacility(raw: unknown): StorageFacilityEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' ? r.id : '';
  if (!id) return null;

  const str = (v: unknown, d = ''): string => (typeof v === 'string' ? v : d);
  const num = (v: unknown, d = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : d);
  const bool = (v: unknown, d = false): boolean => (typeof v === 'boolean' ? v : d);

  const latLon = (v: unknown): { lat: number; lon: number } => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      return { lat: num(o.lat), lon: num(o.lon) };
    }
    return { lat: 0, lon: 0 };
  };

  const evRaw = r.evidence as Record<string, unknown> | undefined;
  const operatorStatement =
    evRaw && typeof evRaw.operatorStatement === 'object' && evRaw.operatorStatement
      ? {
          text: str((evRaw.operatorStatement as Record<string, unknown>).text),
          url: str((evRaw.operatorStatement as Record<string, unknown>).url),
          date: str((evRaw.operatorStatement as Record<string, unknown>).date),
        }
      : undefined;
  const sanctionRefs = Array.isArray(evRaw?.sanctionRefs)
    ? (evRaw.sanctionRefs as unknown[]).map(s => {
        const o = (s ?? {}) as Record<string, unknown>;
        return { authority: str(o.authority), listId: str(o.listId), date: str(o.date), url: str(o.url) };
      })
    : [];

  const ev = evRaw
    ? {
        physicalState: str(evRaw.physicalState, 'unknown'),
        physicalStateSource: str(evRaw.physicalStateSource, 'operator'),
        operatorStatement,
        commercialState: str(evRaw.commercialState, 'unknown'),
        sanctionRefs,
        fillDisclosed: bool(evRaw.fillDisclosed),
        fillSource: str(evRaw.fillSource),
        lastEvidenceUpdate: str(evRaw.lastEvidenceUpdate),
        classifierVersion: str(evRaw.classifierVersion, 'v1'),
        classifierConfidence: num(evRaw.classifierConfidence, 0),
      }
    : undefined;

  const publicBadge = deriveStoragePublicBadge(ev);
  const cropHalfSizeKm = normalizeCropHalfSizeKm(r.cropHalfSizeKm);

  return {
    id,
    name: str(r.name),
    operator: str(r.operator),
    facilityType: str(r.facilityType),
    country: str(r.country),
    location: latLon(r.location),
    capacityTwh: num(r.capacityTwh),
    capacityMb: num(r.capacityMb),
    capacityMtpa: num(r.capacityMtpa),
    workingCapacityUnit: str(r.workingCapacityUnit),
    inService: num(r.inService),
    evidence: ev,
    publicBadge,
    ...(cropHalfSizeKm !== undefined ? { cropHalfSizeKm } : {}),
  };
}

function buildBootstrapResponse(
  registry: RawStorageFacilityRegistry | undefined,
): ListStorageFacilitiesResponse | null {
  if (!registry?.facilities) return null;
  const facilities: StorageFacilityEntry[] = [];
  for (const raw of Object.values(registry.facilities)) {
    const projected = projectRawFacility(raw);
    if (projected) facilities.push(projected);
  }
  if (facilities.length === 0) return null;
  return {
    facilities,
    fetchedAt: registry.updatedAt ?? '',
    classifierVersion: registry.classifierVersion ?? 'v1',
    upstreamUnavailable: false,
  };
}

export class StorageFacilityMapPanel extends Panel {
  private data: ListStorageFacilitiesResponse | null = null;
  private selectedId: string | null = null;
  private detail: GetStorageFacilityDetailResponse | null = null;
  private detailLoading = false;
  private detailError: string | null = null;
  private detailEvents: EnergyDisruptionEntry[] | null | undefined = undefined;
  private imageryMount: DrawerImageryMount | null = null;
  private usedHydrationPaint = false;
  // Claim contract with DeckGLMap: preventDefault() on the cancelable
  // 'energy:open-storage-facility-detail' event means "the atlas owns this
  // click, skip the map popup". Claim only when the user can see the atlas;
  // a closed, collapsed, filtered-out or fullscreen-covered panel leaves the
  // event unclaimed so the map shows its own facility summary instead.
  private claimStorageClick = (ev: Event): void => {
    const id = (ev as CustomEvent<{ facilityId?: string }>).detail?.facilityId;
    if (!id || !this.isVisibleToUser()) return;
    ev.preventDefault();
    void this.loadDetail(id);
  };

  constructor(private readonly detailSource?: Pick<ReturnType<typeof getSupplyChainClient>, 'getStorageFacilityDetail' | 'listEnergyDisruptions'>) {
    super({
      id: 'storage-facility-map',
      title: 'Strategic Storage Atlas',
      infoTooltip:
        'Curated registry of strategic storage assets — underground gas storage, strategic ' +
        'petroleum reserves, LNG terminals, crude tank farms. Public badge is derived from ' +
        'evidence (operator statements, sanction refs, commercial state, physical signals) — ' +
        'see /docs/methodology/storage for the classifier spec.',
    });
    if (!this.detailSource && typeof window !== 'undefined') {
      window.addEventListener('energy:open-storage-facility-detail', this.claimStorageClick);
    }
    this.content.addEventListener('click', this.handleContentClick);
    bindActivationKeys(this.content, '.sf-row');
  }

  private handleContentClick = (e: Event): void => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    if (target.closest('.sf-drawer-close')) {
      this.closeDetail();
      return;
    }
    const row = target.closest<HTMLTableRowElement>('tr.sf-row');
    if (!row || !this.content.contains(row)) return;
    const id = row.dataset.facilityId;
    if (id) void this.loadDetail(id);
  };

  public destroy(): void {
    this.imageryMount?.dispose();
    this.imageryMount = null;
    if (!this.detailSource && typeof window !== 'undefined') {
      window.removeEventListener('energy:open-storage-facility-detail', this.claimStorageClick);
    }
    super.destroy?.();
  }

  public async fetchData(): Promise<void> {
    try {
      // Shared store: rolling-deploy leftover first, then one on-demand
      // fetch. A response that arrives before this panel is inserted still
      // lands in the store and is replayed via runWhenConnected.
      // First paint skips RPC. Later fetchData ticks (24h scheduler) ask
      // the store for a CDN-shielded refresh.
      let { registry } = getCachedStorageFacilityRegistry();
      if (!registry) {
        const hydratedRegistry = await ensureStorageFacilityRegistryHydrated({
          refresh: this.usedHydrationPaint,
        });
        registry = hydratedRegistry.registry;
      } else if (this.usedHydrationPaint) {
        const hydratedRegistry = await ensureStorageFacilityRegistryHydrated({ refresh: true });
        registry = hydratedRegistry.registry;
      }
      const hydrated = buildBootstrapResponse(registry);
      if (hydrated) {
        const apply = (): void => {
          if (this.signal.aborted) return;
          this.data = hydrated;
          this.render();
        };
        if (!this.element?.isConnected) {
          this.runWhenConnected(apply);
          this.usedHydrationPaint = true;
          return;
        }
        apply();
        this.usedHydrationPaint = true;
        return;
      }

      const live = await getSupplyChainClient().listStorageFacilities({ facilityType: '' });
      if (live.facilities?.length && !live.upstreamUnavailable) {
        const facilitiesRecord: Record<string, StorageFacilityEntry> =
          Object.fromEntries(live.facilities.map(f => [f.id, f]));
        setCachedStorageFacilityRegistry({
          facilities: facilitiesRecord,
          classifierVersion: live.classifierVersion,
          updatedAt: live.fetchedAt,
        });
        this.usedHydrationPaint = true;
      }
      const applyLive = (): void => {
        if (this.signal.aborted) return;
        if (live.upstreamUnavailable || !live.facilities?.length) {
          this.imageryMount?.dispose();
          this.imageryMount = null;
          this.showError('Storage registry unavailable', () => void this.fetchData());
          return;
        }
        this.data = live;
        this.render();
      };
      if (!this.element?.isConnected) {
        this.runWhenConnected(applyLive);
        return;
      }
      applyLive();
    } catch (err) {
      if (this.isAbortError(err)) return;
      const applyError = (): void => {
        if (this.signal.aborted) return;
        this.imageryMount?.dispose();
        this.imageryMount = null;
        this.showError('Storage registry error', () => void this.fetchData());
      };
      if (!this.element?.isConnected) {
        this.runWhenConnected(applyError);
        return;
      }
      applyError();
    }
  }

  public async presentDetail(data: ListStorageFacilitiesResponse, id: string): Promise<void> {
    this.data = data;
    await this.loadDetail(id);
  }

  public async presentCountryDetail(countryCode: string, id: string): Promise<void> {
    const { registry } = getCachedStorageFacilityRegistry();
    const data = buildBootstrapResponse(registry);
    const facilities = data?.facilities.filter(facility => facility.country === countryCode) ?? [];
    if (!data || !facilities.some(facility => facility.id === id)) throw new Error('Storage facility is not in this country.');
    await this.presentDetail({ ...data, facilities }, id);
  }

  private async loadDetail(facilityId: string): Promise<void> {
    this.selectedId = facilityId;
    this.detailLoading = true;
    this.detailError = null;
    this.detailEvents = undefined;
    this.content.scrollTop = 0;
    this.render();
    try {
      const timeline = (this.detailSource ?? getSupplyChainClient()).listEnergyDisruptions({ assetId: facilityId, assetType: 'storage', ongoingOnly: false }).catch(() => undefined);
      const d = await (this.detailSource ?? getSupplyChainClient()).getStorageFacilityDetail({ facilityId });
      if (this.signal.aborted || !this.element?.isConnected || this.selectedId !== facilityId) return;
      this.detail = d;
      this.detailLoading = false;
      this.render();
      void timeline.then(events => {
        if (this.signal.aborted || !this.element?.isConnected || this.selectedId !== facilityId) return;
        this.detailEvents = events && !events.upstreamUnavailable ? events.events : null;
        this.render();
      });
    } catch (error) {
      if (this.signal.aborted || !this.element?.isConnected) return;
      // Mirror the stale-response guard on the failure path: if the user
      // has clicked a different facility while this request was in flight,
      // the newer request owns detailLoading / detail state.
      if (this.selectedId !== facilityId) return;
      this.detailLoading = false;
      this.detail = null;
      this.detailError = error instanceof CountrySectionError ? error.message : null;
      this.render();
    }
  }

  private closeDetail(): void {
    this.imageryMount?.dispose();
    this.imageryMount = null;
    this.selectedId = null;
    this.detail = null;
    this.detailEvents = undefined;
    this.render();
  }

  private syncImageryRow(): void {
    if (this.signal.aborted) {
      this.imageryMount?.dispose();
      this.imageryMount = null;
      return;
    }
    const f = !this.detailLoading ? this.detail?.facility : null;
    const target = ORBITAL_WATCH_ENABLED && f ? storageFacilityImageryTarget(f) : null;
    const slot = this.content.querySelector<HTMLElement>('[data-orbital-imagery-slot]');
    const key = f && target
      ? `${f.id}:${target.point.lat}:${target.point.lon}:${target.kind === 'point' ? (target.cropHalfSizeKm ?? '') : ''}`
      : null;
    this.imageryMount = syncDrawerImageryRows(
      this.imageryMount,
      slot,
      key,
      target ? [{ target }] : [],
    );
  }

  private renderDisruptionTimeline(): string {
    if (this.detailEvents === undefined) return this.detailLoading ? '' : '<div class="sf-evidence"><div class="sf-sub">Loading disruption timeline…</div></div>';
    if (this.detailEvents === null) return '<div class="sf-evidence"><div class="sf-sub">Disruption timeline unavailable. Asset details remain visible.</div></div>';
    if (this.detailEvents.length === 0) {
      return `<div class="sf-evidence">
        <div class="sf-sub" style="margin-bottom:6px">Disruption timeline</div>
        <div class="sf-ev-item sf-sub">No disruption events on file for this asset.</div>
      </div>`;
    }
    const items = this.detailEvents.map(ev => {
      const window = escapeHtml(formatEventWindow(ev.startAt, ev.endAt));
      const cap = formatCapacityOffline(ev.capacityOfflineBcmYr, ev.capacityOfflineMbd);
      const capLine = cap ? ` · ${escapeHtml(cap)} offline` : '';
      const causes = (ev.causeChain && ev.causeChain.length > 0)
        ? ` · ${escapeHtml(ev.causeChain.join(' → '))}`
        : '';
      return `<div class="sf-ev-item">
        <strong>${escapeHtml(ev.eventType || 'event')}</strong> · ${window}${capLine}${causes}
        <div class="sf-sub" style="margin-top:2px">${escapeHtml(ev.shortDescription || '')}</div>
      </div>`;
    }).join('');
    return `<div class="sf-evidence">
      <div class="sf-sub" style="margin-bottom:6px">Disruption timeline (${this.detailEvents.length})</div>
      ${items}
    </div>`;
  }

  private render(): void {
    if (!this.data) return;

    const rows = [...this.data.facilities]
      // Non-operational first (what an atlas reader cares about), then by
      // facility type + name for a stable tie-breaker.
      .sort((a, b) => {
        const aOp = a.publicBadge === 'operational' ? 1 : 0;
        const bOp = b.publicBadge === 'operational' ? 1 : 0;
        if (aOp !== bOp) return aOp - bOp;
        if (a.facilityType !== b.facilityType) return a.facilityType.localeCompare(b.facilityType);
        return a.name.localeCompare(b.name);
      })
      .map(f => this.renderRow(f))
      .join('');

    const attribution = attributionFooterHtml({
      sourceType: 'classifier',
      method: 'evidence → badge (deterministic)',
      sampleSize: this.data.facilities.length,
      sampleLabel: 'facilities',
      updatedAt: this.data.fetchedAt,
      classifierVersion: this.data.classifierVersion,
      creditName: 'Global Energy Monitor (CC-BY 4.0) / GIE AGSI+ / EIA',
      creditUrl: 'https://globalenergymonitor.org/',
      extraCredits: [{ name: '© OpenStreetMap contributors', url: 'https://www.openstreetmap.org/copyright' }],
    });

    const drawer = this.selectedId ? this.renderDrawer() : '';

    const html = unsafeRawHtml(`
      <div class="sf-wrap">
        <div class="table-scroll" role="group" tabindex="${this.selectedId ? '-1' : '0'}" aria-labelledby="${this.panelId}Title">
          <table class="wm-table sf-table" role="table">
            <thead role="rowgroup">
              <tr role="row">
                <th scope="col" role="columnheader">Facility</th>
                <th scope="col" role="columnheader">Country · Type</th>
                <th scope="col" role="columnheader">Capacity</th>
                <th scope="col" role="columnheader">Status</th>
              </tr>
            </thead>
            <tbody role="rowgroup">${rows}</tbody>
          </table>
        </div>
        ${attribution}
        ${drawer}
      </div>
      ${ATTRIBUTION_FOOTER_CSS}
      <style>
        .sf-wrap { position: relative; font-size: calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1)); container: sf-wrap / inline-size; }
        .sf-table tr.sf-row { cursor: pointer; }
        .sf-table tr.sf-row:hover td { background: var(--overlay-subtle); }
        .sf-name { font-weight: var(--fw-strong); color: var(--text); overflow-wrap: break-word; }
        .sf-table .sf-val { white-space: nowrap; }
        .sf-sub  { font-size: calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1)); color: var(--text-dim); text-transform: uppercase; letter-spacing: var(--tracking-caps); overflow-wrap: anywhere; }
        /* Four columns cannot fit a narrow column without splitting values, so each
           row stacks: the name takes the full width, the values share one line below.
           The breakpoint is in em of the scaled wrap text (31em is 341px at 100%), so
           a larger font-size setting stacks the rows in a wider column too. */
        @container sf-wrap (max-width: 31em) {
          .sf-table, .sf-table tbody { display: block; }
          .sf-table thead { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0; }
          .sf-table tr.sf-row { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; padding: 6px; border-bottom: 1px solid var(--border-subtle); }
          .sf-table tr.sf-row td { padding: 0; border: 0; }
          .sf-table tr.sf-row td:first-child { flex: 1 0 100%; }
          .sf-table tr.sf-row td:last-child { margin-left: auto; }
          .sf-table tr.sf-row:hover { background: var(--overlay-subtle); }
          .sf-table tr.sf-row:hover td { background: none; }
        }
        .sf-drawer { position: absolute; inset: 0; background: var(--panel-bg); padding: 12px; overflow-y: auto; border: 1px solid var(--overlay-medium); border-radius: var(--radius-sm); }
        .sf-drawer-close { position: absolute; top: 8px; right: 10px; background: transparent; border: 0; color: var(--text-dim); cursor: pointer; font-size: calc(var(--fs-lg) * var(--wm-panel-effective-scale, 1)); }
        .sf-drawer h3 { margin: 0 0 6px 0; font-size: calc(var(--fs-md) * var(--wm-panel-effective-scale, 1)); color: var(--text); }
        .sf-drawer .sf-kv { display: grid; grid-template-columns: 120px 1fr; gap: 4px 10px; font-size: calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1)); margin-bottom: 10px; }
        .sf-drawer .sf-kv-key { color: var(--text-dim); text-transform: uppercase; letter-spacing: var(--tracking-caps); font-size: calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1)); padding-top: 2px; }
        .sf-ev-age { margin-top: 2px; }
        .sf-ev-age .sf-val { white-space: nowrap; }
        .sf-ev-stale { color: var(--text-dim); font-style: italic; }
        .sf-evidence { margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--overlay-light); }
        .sf-ev-item { font-size: calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1)); color: var(--text); margin-bottom: 6px; }
        .sf-ev-item a { color: var(--semantic-low-text, var(--semantic-info)); text-decoration: none; }
        .sf-ev-item a:hover { text-decoration: underline; }
      </style>
    `, 'legacy Panel.setContent() migration');
    const afterUpdate = () => this.syncImageryRow();
    if (this.detailSource) this.setSafeContentImmediate(html, afterUpdate);
    else this.setSafeContent(html, afterUpdate);
  }

  private renderRow(f: StorageFacilityEntry): string {
    const glyph = TYPE_GLYPH[f.facilityType] ?? '🔹';
    const typeLabel = TYPE_LABEL[f.facilityType] ?? f.facilityType;
    return `
      <tr class="sf-row" role="row" data-facility-id="${escapeHtml(f.id)}" tabindex="${this.selectedId ? '-1' : '0'}">
        <td role="cell">
          <div class="sf-name">${glyph} ${escapeHtml(f.name)}</div>
          <div class="sf-sub">${escapeHtml(f.operator || '')}</div>
        </td>
        <td role="cell"><span class="sf-val">${escapeHtml(f.country)}</span> · <span class="sf-val">${escapeHtml(typeLabel)}</span></td>
        <td role="cell" class="sf-val">${escapeHtml(capacityLabel(f))}</td>
        <td role="cell">${badgeChip(f.publicBadge)}${evidenceAgeLine(f)}</td>
      </tr>`;
  }

  private renderDrawer(): string {
    if (this.detailLoading) {
      return `<div class="sf-drawer"><button class="sf-drawer-close" aria-label="Close">✕</button>Loading…</div>`;
    }
    const f = this.detail?.facility;
    if (!f) {
      return `<div class="sf-drawer"><button class="sf-drawer-close" aria-label="Close">✕</button>${escapeHtml(this.detailError ?? 'Facility detail unavailable.')}</div>`;
    }

    const ev = f.evidence;
    // sanitizeUrl drops disallowed schemes (javascript:, data:, etc.) and
    // returns '' for invalid URLs; we suppress the <a> when sanitize rejects.
    const sanctionItems = (ev?.sanctionRefs ?? []).map(s => {
      const safeUrl = sanitizeUrl(s.url || '');
      const linkLabel = escapeHtml(s.date || 'source');
      const dateLink = safeUrl
        ? `<a href="${safeUrl}" target="_blank" rel="noopener">${linkLabel}</a>`
        : linkLabel;
      return `
      <div class="sf-ev-item">
        <strong>${escapeHtml(s.authority)}</strong> ${escapeHtml(s.listId || '')} ·
        ${dateLink}
      </div>`;
    }).join('');
    const operatorStatement = ev?.operatorStatement?.text
      ? (() => {
          const safeUrl = sanitizeUrl(ev.operatorStatement?.url || '');
          const dateLink = safeUrl
            ? `· <a href="${safeUrl}" target="_blank" rel="noopener">${escapeHtml(ev.operatorStatement?.date || 'source')}</a>`
            : '';
          return `<div class="sf-ev-item"><strong>Operator:</strong> ${escapeHtml(ev.operatorStatement.text)}
           ${dateLink}
         </div>`;
        })()
      : '';

    const fillLine = ev?.fillDisclosed
      ? `<div class="sf-ev-item"><strong>Fill levels:</strong> disclosed via ${escapeHtml(ev.fillSource || '—')}</div>`
      : `<div class="sf-ev-item"><strong>Fill levels:</strong> not publicly disclosed</div>`;

    const typeLabel = TYPE_LABEL[f.facilityType] ?? f.facilityType;
    const age = evidenceAge(f);
    const imagerySlot = ORBITAL_WATCH_ENABLED && storageFacilityImageryTarget(f)
      ? '<div data-orbital-imagery-slot></div>'
      : '';

    return `
      <div class="sf-drawer">
        <button class="sf-drawer-close" aria-label="Close">✕</button>
        <h3>${escapeHtml(f.name)} ${badgeChip(f.publicBadge)}</h3>
        <div class="sf-kv">
          <div class="sf-kv-key">Operator</div>   <div>${escapeHtml(f.operator)}</div>
          <div class="sf-kv-key">Type</div>       <div>${escapeHtml(typeLabel)}</div>
          <div class="sf-kv-key">Country</div>    <div>${escapeHtml(iso2ToCountryName(f.country))}</div>
          <div class="sf-kv-key">Capacity</div>   <div>${escapeHtml(capacityLabel(f))}</div>
          <div class="sf-kv-key">Location</div>   <div>${(f.location?.lat ?? 0).toFixed(3)}°, ${(f.location?.lon ?? 0).toFixed(3)}°</div>
          <div class="sf-kv-key">In service</div> <div>${f.inService > 0 ? escapeHtml(String(f.inService)) : '—'}</div>
        </div>
        ${imagerySlot}
        <div class="sf-evidence">
          <div class="sf-sub" style="margin-bottom:6px">Evidence</div>
          <div class="sf-ev-item">
            <strong>Physical state:</strong> ${escapeHtml(ev?.physicalState || 'unknown')}
            (source: ${escapeHtml(ev?.physicalStateSource || 'unknown')})
          </div>
          <div class="sf-ev-item${age.staleNote ? ' sf-ev-stale' : ''}"><strong>Evidence as of:</strong> ${escapeHtml(age.date)}${age.staleNote ? ` · stale (${escapeHtml(age.staleNote)})` : ''}</div>
          <div class="sf-ev-item"><strong>Commercial:</strong> ${escapeHtml(ev?.commercialState || 'unknown')}</div>
          ${fillLine}
          ${operatorStatement}
          ${sanctionItems}
          ${ev?.classifierVersion ? `<div class="sf-ev-item sf-sub">Classifier ${escapeHtml(ev.classifierVersion)} · confidence ${Math.round((ev.classifierConfidence ?? 0) * 100)}%</div>` : ''}
        </div>
        ${this.renderDisruptionTimeline()}
      </div>`;
  }
}
