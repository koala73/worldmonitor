import { Panel } from './Panel';
import { getLocale, t } from '@/services/i18n';
import { getPanelDisplayName } from '@/services/panel-display-name';
import type {
  CountrySanctionsPressure,
  FlagRegistrySanctionsPressure,
  ProgramSanctionsPressure,
  SanctionsAuthority,
  SanctionsEntry,
  SanctionsPressureResult,
} from '@/services/sanctions-pressure';
import { SANCTIONS_AUTHORITIES, authoritiesForSourceLists } from '../../shared/sanctions-attribution';
import { escapeHtml, unsafeRawHtml } from '@/utils/sanitize';
import { closestEventTarget } from '@/utils/event-element';

/** Summary card tones, as .panel-stat tone modifiers. */
const SUMMARY_TONES = { highlight: 'caution' } as const;

export class SanctionsPressurePanel extends Panel {
  private data: SanctionsPressureResult | null = null;
  private selectedAuthority: SanctionsAuthority | 'ALL' = 'ALL';

  constructor() {
    super({
      id: 'sanctions-pressure',
      title: getPanelDisplayName('sanctions-pressure', 'Sanctions Pressure'),
      showCount: true,
      trackActivity: true,
      infoTooltip: t('components.sanctionsPressure.infoTooltip'),
    });
    this.showLoading(t('components.sanctionsPressure.loading'));
    this.content?.addEventListener?.('click', (event) => {
      const target = closestEventTarget<HTMLElement>(event.target, '[data-sanctions-authority]');
      if (!target) return;
      const value = target.dataset.sanctionsAuthority;
      if (value === 'ALL' || (SANCTIONS_AUTHORITIES as readonly string[]).includes(value ?? '')) {
        this.selectedAuthority = value as SanctionsAuthority | 'ALL';
        this.render();
        this.content?.querySelector?.<HTMLElement>(`[data-sanctions-authority="${this.selectedAuthority}"]`)?.focus?.();
      }
    });
  }

  public setData(data: SanctionsPressureResult): void {
    this.data = data;
    this.setCount(data.totalCount);
    this.render();
  }

  private render(): void {
    if (!this.data || this.data.totalCount === 0) {
      this.setSafeContent(unsafeRawHtml(`<div class="economic-empty">${escapeHtml(t('components.sanctionsPressure.unavailable'))}</div>`, 'legacy Panel.setContent() migration'));
      return;
    }

    const data = this.data;

    const summaryHtml = `
      <div class="sanctions-summary">
        ${this.renderSummaryCard(t('components.sanctionsPressure.summary.new'), data.newEntryCount, data.newEntryCount > 0 ? 'highlight' : '')}
        ${this.renderSummaryCard(
          t('components.sanctionsPressure.summary.sema'),
          data.semaError ? `${data.semaCount} · ${data.semaError}` : data.semaCount,
          data.semaError ? 'highlight' : '',
        )}
        ${this.renderSummaryCard(t('components.sanctionsPressure.summary.vessels'), data.vesselCount)}
        ${this.renderSummaryCard(t('components.sanctionsPressure.summary.aircraft'), data.aircraftCount)}
      </div>
    `;

    const countriesHtml = data.countries.length > 0
      ? data.countries.slice(0, 8).map((country) => this.renderCountryRow(country)).join('')
      : `<div class="economic-empty">${escapeHtml(t('components.sanctionsPressure.empty.countries'))}</div>`;

    const flagRegistriesHtml = data.flagRegistries.length > 0
      ? `<div class="sanctions-section">
          <div class="sanctions-section-title">${escapeHtml(t('components.sanctionsPressure.sections.flagRegistries'))}</div>
          <div class="sanctions-list">${data.flagRegistries.slice(0, 6).map((registry) => this.renderFlagRegistryRow(registry)).join('')}</div>
        </div>`
      : '';

    const targetsHtml = data.regulationTargets?.length
      ? `<div class="sanctions-section">
          <div class="sanctions-section-title">${escapeHtml(t('components.sanctionsPressure.sections.regulationTargets'))}</div>
          <div class="sanctions-row-meta">${escapeHtml(t('components.sanctionsPressure.targetExplanation'))}</div>
          <div class="sanctions-list">${data.regulationTargets.slice(0, 6).map(target => this.renderCountryRow(target)).join('')}</div>
        </div>`
      : '';

    const unattributed = data.unattributed;
    const unattributedHtml = unattributed && unattributed.entryCount > 0
      ? `<div class="sanctions-row">
          <div class="sanctions-row-main">
            <div class="sanctions-row-title">${escapeHtml(t('components.sanctionsPressure.fallbacks.unattributed'))}</div>
            <div class="sanctions-row-meta">${escapeHtml(t('components.sanctionsPressure.designations', { count: unattributed.entryCount }))}</div>
          </div>
          <div class="sanctions-row-flags">${this.renderAssetCounts(unattributed)}</div>
        </div>`
      : '';

    const filteredEntries = this.selectedAuthority === 'ALL'
      ? data.entries
      : data.entries.filter((entry) => {
        const authorities = entry.authorities?.length ? entry.authorities : authoritiesForSourceLists(entry.sourceLists);
        return authorities.includes(this.selectedAuthority as SanctionsAuthority);
      });

    const authorityFilterHtml = `
      <div class="sanctions-authority-filters" role="group" aria-label="${escapeHtml(t('components.sanctionsPressure.sections.entries'))}">
        ${(['ALL', ...SANCTIONS_AUTHORITIES] as const).map((auth) => {
          const active = this.selectedAuthority === auth;
          const label = auth === 'ALL' ? t('common.all') : auth;
          return `<button type="button" class="sanctions-authority-btn${active ? ' active' : ''}" data-sanctions-authority="${escapeHtml(auth)}" aria-pressed="${active ? 'true' : 'false'}">${escapeHtml(label)}</button>`;
        }).join('')}
      </div>
    `;

    const entriesHtml = filteredEntries.length > 0
      ? filteredEntries.slice(0, 10).map((entry) => this.renderEntryRow(entry)).join('')
      : `<div class="economic-empty">${escapeHtml(t('components.sanctionsPressure.empty.entries'))}</div>`;

    const programsHtml = data.programs.length > 0
      ? data.programs.slice(0, 6).map((program) => this.renderProgramRow(program)).join('')
      : `<div class="economic-empty">${escapeHtml(t('components.sanctionsPressure.empty.programs'))}</div>`;

    const footer = [
      t('components.sanctionsPressure.footer.updated', { time: data.fetchedAt.toLocaleTimeString(getLocale(), { hour: '2-digit', minute: '2-digit' }) }),
      data.datasetDate ? t('components.sanctionsPressure.footer.dataset', { date: data.datasetDate.toISOString().slice(0, 10) }) : '',
      t('components.sanctionsPressure.footer.source'),
    ].filter(Boolean).join(' · ');

    this.setSafeContent(unsafeRawHtml(`
      <div class="sanctions-panel-content">
        ${summaryHtml}
        ${unattributedHtml}
        <div class="sanctions-sections">
          <div class="sanctions-section">
            <div class="sanctions-section-title">${escapeHtml(t('components.sanctionsPressure.sections.countries'))}</div>
            <div class="sanctions-list">${countriesHtml}</div>
          </div>
          ${flagRegistriesHtml}
          ${targetsHtml}
          <div class="sanctions-section">
            <div class="sanctions-section-title">${escapeHtml(t('components.sanctionsPressure.sections.entries'))}</div>
            ${authorityFilterHtml}
            <div class="sanctions-list">${entriesHtml}</div>
          </div>
          <div class="sanctions-section">
            <div class="sanctions-section-title">${escapeHtml(t('components.sanctionsPressure.sections.programs'))}</div>
            <div class="sanctions-list">${programsHtml}</div>
          </div>
        </div>
        <div class="economic-footer">${escapeHtml(footer)}</div>
      </div>
    `, 'legacy Panel.setContent() migration'));
  }

  private renderSummaryCard(label: string, value: string | number, tone: '' | keyof typeof SUMMARY_TONES = ''): string {
    return `
      <div class="sanctions-summary-card panel-stat${tone ? ` panel-stat--${SUMMARY_TONES[tone]}` : ''}">
        <span class="sanctions-summary-label panel-stat-label">${escapeHtml(label)}</span>
        <span class="sanctions-summary-value panel-stat-value">${escapeHtml(String(value))}</span>
      </div>
    `;
  }

  private renderCountryRow(country: CountrySanctionsPressure): string {
    const newFlag = country.newEntryCount > 0
      ? `<span class="sanctions-pill sanctions-pill-new">${escapeHtml(t('components.sanctionsPressure.pills.newCount', { count: country.newEntryCount }))}</span>`
      : '';

    return `
      <div class="sanctions-row">
        <div class="sanctions-row-main">
          <div class="sanctions-row-title">${escapeHtml(country.countryName)}</div>
          <div class="sanctions-row-meta">${escapeHtml(country.countryCode)} · ${escapeHtml(t('components.sanctionsPressure.designations', { count: country.entryCount }))}</div>
        </div>
        <div class="sanctions-row-flags">${newFlag}${this.renderAssetCounts(country)}</div>
      </div>
    `;
  }

  private renderFlagRegistryRow(registry: FlagRegistrySanctionsPressure): string {
    const newCount = registry.newVesselCount + registry.newAircraftCount;
    const newFlag = newCount > 0
      ? `<span class="sanctions-pill sanctions-pill-new">${escapeHtml(t('components.sanctionsPressure.pills.newCount', { count: newCount }))}</span>`
      : '';
    return `
      <div class="sanctions-row">
        <div class="sanctions-row-main">
          <div class="sanctions-row-title">${escapeHtml(registry.countryName)}</div>
          <div class="sanctions-row-meta">${escapeHtml(registry.countryCode)}</div>
        </div>
        <div class="sanctions-row-flags">${newFlag}${this.renderAssetCounts(registry)}</div>
      </div>
    `;
  }

  private renderAssetCounts({ vesselCount, aircraftCount }: Pick<CountrySanctionsPressure, 'vesselCount' | 'aircraftCount'>): string {
    const vessels = vesselCount > 0 ? `<span class="sanctions-pill">🚢 ${vesselCount}</span>` : '';
    const aircraft = aircraftCount > 0 ? `<span class="sanctions-pill">✈ ${aircraftCount}</span>` : '';
    return vessels + aircraft;
  }

  private renderProgramRow(program: ProgramSanctionsPressure): string {
    return `
      <div class="sanctions-row">
        <div class="sanctions-row-main">
          <div class="sanctions-row-title">${escapeHtml(program.program)}</div>
          <div class="sanctions-row-meta">${escapeHtml(t('components.sanctionsPressure.designations', { count: program.entryCount }))}</div>
        </div>
        <div class="sanctions-row-flags">
          ${program.newEntryCount > 0 ? `<span class="sanctions-pill sanctions-pill-new">${escapeHtml(t('components.sanctionsPressure.pills.newCount', { count: program.newEntryCount }))}</span>` : ''}
        </div>
      </div>
    `;
  }

  private renderEntryRow(entry: SanctionsEntry): string {
    const jurisdiction = entry.countryNames[0] || entry.countryCodes[0] || entry.note.split(' · ')[0] || t('components.sanctionsPressure.fallbacks.unattributed');
    const program = entry.programs[0] || t('components.sanctionsPressure.fallbacks.program');
    const note = entry.note ? `<div class="sanctions-entry-note">${escapeHtml(entry.note)}</div>` : '';
    const effective = entry.effectiveAt ? entry.effectiveAt.toISOString().slice(0, 10) : t('components.sanctionsPressure.fallbacks.undated');
    const authorities = (entry.authorities?.length ? entry.authorities : authoritiesForSourceLists(entry.sourceLists))
      .map((auth) => `<span class="sanctions-pill sanctions-pill-authority">${escapeHtml(auth)}</span>`)
      .join('');
    const sources = (entry.sourceLists || []).map((source) => (
      `<span class="sanctions-pill">${escapeHtml(source)}</span>`
    )).join('');

    return `
      <div class="sanctions-entry">
        <div class="sanctions-entry-top">
          <span class="sanctions-entry-name">${escapeHtml(entry.name)}</span>
          <span class="sanctions-pill sanctions-pill-type">${escapeHtml(entry.entityType)}</span>
          ${entry.isNew ? `<span class="sanctions-pill sanctions-pill-new">${escapeHtml(t('components.sanctionsPressure.pills.new'))}</span>` : ''}
          ${authorities}
          ${sources}
        </div>
        <div class="sanctions-entry-meta">${escapeHtml(jurisdiction)} · ${escapeHtml(program)} · ${escapeHtml(effective)}</div>
        ${note}
      </div>
    `;
  }
}
