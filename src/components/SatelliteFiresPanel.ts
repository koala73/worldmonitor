import { Panel } from './Panel';
import type { FireSummary } from '@/services/wildfires';
import { getLocale, t } from '@/services/i18n';
import { formatDecimal } from '@/utils';
import { unsafeRawHtml } from '@/utils/sanitize';

export class SatelliteFiresPanel extends Panel {
  private summary: FireSummary = { regions: [], agencyReports: [], sources: [], shownCount: 0 };
  private totalCount = 0;
  private lastUpdated: Date | null = null;

  constructor() {
    super({
      id: 'satellite-fires',
      title: t('panels.satelliteFires'),
      showCount: true,
      trackActivity: true,
      infoTooltip: t('components.satelliteFires.infoTooltip'),
    });
    this.showLoading(t('common.scanningThermalData'));
  }

  public update(summary: FireSummary, totalCount: number): void {
    const prevCount = this.totalCount;
    this.summary = summary;
    this.totalCount = totalCount;
    this.lastUpdated = new Date();
    this.setCount(totalCount);

    if (prevCount > 0 && totalCount > prevCount) {
      this.setNewBadge(totalCount - prevCount);
    }

    this.render();
  }

  private render(): void {
    const { regions, agencyReports, sources, shownCount } = this.summary;
    if (regions.length === 0 && agencyReports.length === 0) {
      this.setSafeContent(unsafeRawHtml(`<div class="panel-empty">${t('common.noDataAvailable')}</div>`, 'legacy Panel.setContent() migration'));
      return;
    }

    const rows = regions.map(s => {
      const highClass = s.highIntensityCount > 0 ? ' fires-high' : '';
      const explosionBadge = s.possibleExplosionCount > 0
        ? `<span class="fires-explosion-badge" title="${t('components.satelliteFires.explosionTooltip')}">${s.possibleExplosionCount}</span>`
        : '';
      return `<tr class="fire-row${highClass}">
        <td class="fire-region">${escapeHtml(s.region)}${explosionBadge}</td>
        <td class="fire-count">${s.fireCount.toLocaleString(getLocale())}</td>
        <td class="fire-hi">${s.highIntensityCount.toLocaleString(getLocale())}</td>
        <td class="fire-frp">${formatFireHeat(s.totalFrp)}</td>
      </tr>`;
    }).join('');

    const totalFires = regions.reduce((sum, s) => sum + s.fireCount, 0);
    const totalFrp = regions.reduce((sum, s) => sum + s.totalFrp, 0);
    const totalHigh = regions.reduce((sum, s) => sum + s.highIntensityCount, 0);
    const totalExplosions = regions.reduce((sum, s) => sum + s.possibleExplosionCount, 0);
    const agencyRows = agencyReports.map(a => `<tr class="fire-row">
        <td class="fire-region">${escapeHtml(a.region)}</td>
        <td class="fire-count">${a.fireCount.toLocaleString(getLocale())}</td>
        <td class="fire-reported">${agencyDateRange(a.oldestDatedAt, a.newestDatedAt)}</td>
      </tr>`).join('');
    const ago = this.lastUpdated ? timeSince(this.lastUpdated) : t('components.satelliteFires.never');

    this.setSafeContent(unsafeRawHtml(`
      <div class="fires-panel-content">
        ${regions.length > 0 ? `<div class="table-scroll" role="group" tabindex="0" aria-labelledby="${this.panelId}Title">
          <table class="wm-table fires-table">
            <thead>
              <tr>
                <th scope="col">${t('components.satelliteFires.region')}</th>
                <th scope="col">${t('components.satelliteFires.fires')}</th>
                <th scope="col">${t('components.satelliteFires.high')}</th>
                <th scope="col" title="Fire radiative power measures heat released by the fire, in megawatts.">Fire heat (MW)</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
            <tfoot>
              <tr class="fire-totals">
                <td>${t('components.satelliteFires.total')}</td>
                <td>${totalFires.toLocaleString(getLocale())}</td>
                <td>${totalHigh.toLocaleString(getLocale())}</td>
                <td>${formatFireHeat(totalFrp)}</td>
              </tr>
            </tfoot>
          </table>
        </div>` : ''}
        ${agencyRows ? `<div class="table-scroll" role="group" tabindex="0" aria-label="${t('components.satelliteFires.agencyReports')}">
          <table class="wm-table fires-table fires-agency-table">
            <caption>${t('components.satelliteFires.agencyReports')}</caption>
            <thead>
              <tr>
                <th scope="col">${t('components.satelliteFires.region')}</th>
                <th scope="col">${t('components.satelliteFires.fires')}</th>
                <th scope="col">${t('components.satelliteFires.agencyDates')}</th>
              </tr>
            </thead>
            <tbody>${agencyRows}</tbody>
          </table>
        </div>` : ''}
        ${this.totalCount > shownCount ? `<div class="fires-shown-of-total">${t('components.satelliteFires.shownOfTotal', { shown: shownCount.toLocaleString(getLocale()), total: this.totalCount.toLocaleString(getLocale()) })}</div>` : ''}
        ${totalExplosions > 0 ? `<div class="fires-explosion-alert">${t('components.satelliteFires.possibleExplosions', { count: String(totalExplosions) })}</div>` : ''}
        <div class="fires-footer">
          <span class="fires-source">${escapeHtml(sources.join(' · '))}</span>
          <span class="fires-updated">${ago}</span>
        </div>
      </div>
    `, 'legacy Panel.setContent() migration'));
  }
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function formatFireHeat(megawatts: number): string {
  return megawatts >= 1000 ? `${formatDecimal(megawatts / 1000, 1)}k` : formatDecimal(megawatts, 0);
}

function agencyDateRange(oldest: number, newest: number): string {
  if (!oldest) return '';
  const sameYear = new Date(oldest).getUTCFullYear() === new Date(newest).getUTCFullYear();
  const format = (ms: number) => new Date(ms).toLocaleDateString(getLocale(), {
    month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }), timeZone: 'UTC',
  });
  const from = format(oldest);
  const to = format(newest);
  return from === to ? from : `${from} – ${to}`;
}

function timeSince(date: Date): string {
  const secs = Math.floor((Date.now() - date.getTime()) / 1000);
  if (secs < 60) return t('components.satelliteFires.time.justNow');
  const mins = Math.floor(secs / 60);
  if (mins < 60) return t('components.satelliteFires.time.minutesAgo', { count: String(mins) });
  const hrs = Math.floor(mins / 60);
  return t('components.satelliteFires.time.hoursAgo', { count: String(hrs) });
}
