import { Panel } from './Panel';
import { joinSafeHtml, safeHtml, type SafeHtml } from '@/utils/sanitize';
import { getLocale, t } from '@/services/i18n';
import type { UkraineAlert, UkraineAlertsResponse } from '@/services/ukraine-alerts';

export class UkraineSirensPanel extends Panel {
  private available = false;
  private unavailableReason = '';
  private alerts: UkraineAlert[] = [];
  private source = '';
  private feedTimestampMs = 0;
  private totalMonitoredOblasts = 24;
  private onDestroyCallback: (() => void) | null = null;
  private onShowCallback: (() => void) | null = null;
  private onHideCallback: (() => void) | null = null;
  private onFetchCallback: (() => Promise<void>) | null = null;
  private isVisible = true;

  constructor() {
    super({
      id: 'ukraine-sirens',
      title: t('panels.ukraineSirens'),
      showCount: true,
      trackActivity: true,
      infoTooltip: t('components.ukraineSirens.infoTooltip'),
    });
    this.showLoading(t('components.ukraineSirens.checking'));
  }

  public setData(data: UkraineAlertsResponse): void {
    const prevCount = this.alerts.length;
    this.available = Boolean(data.available);
    this.unavailableReason = data.unavailableReason || '';
    this.alerts = this.available && Array.isArray(data.alerts) ? data.alerts : [];
    this.source = data.source || '';
    this.feedTimestampMs = data.feedTimestampMs || 0;
    this.totalMonitoredOblasts = data.totalMonitoredOblasts || 24;

    this.setCount(this.available ? this.alerts.length : 0);

    if (!this.available) {
      this.clearNewBadge();
    } else if (prevCount === 0 && this.alerts.length > 0) {
      this.setNewBadge(this.alerts.length);
    }

    this.render();
  }

  public setLifecycleHandlers(handlers: {
    onFetch?: () => Promise<void>;
    onShow?: () => void;
    onHide?: () => void;
    onDestroy?: () => void;
  }): void {
    this.onFetchCallback = handlers.onFetch ?? null;
    this.onShowCallback = handlers.onShow ?? null;
    this.onHideCallback = handlers.onHide ?? null;
    this.onDestroyCallback = handlers.onDestroy ?? null;
  }

  public async fetchData(): Promise<boolean> {
    if (this.onFetchCallback) {
      await this.onFetchCallback();
      return this.available;
    }
    return this.available;
  }

  public override show(): void {
    super.show();
    if (!this.isVisible) {
      this.isVisible = true;
      this.onShowCallback?.();
    }
  }

  public override hide(): void {
    super.hide();
    if (this.isVisible) {
      this.isVisible = false;
      this.onHideCallback?.();
    }
  }

  public override destroy(): void {
    this.onDestroyCallback?.();
    this.onDestroyCallback = null;
    this.onShowCallback = null;
    this.onHideCallback = null;
    this.onFetchCallback = null;
    super.destroy();
  }

  private formatAlertDuration(changedAtMs: number): string {
    if (!Number.isFinite(changedAtMs) || changedAtMs <= 0) return '';
    const diff = Math.max(0, Date.now() - changedAtMs);
    if (diff < 60_000) return t('components.ukraineSirens.justNow');
    const mins = Math.floor(diff / 60_000);
    if (mins < 60) return `${mins}m`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}h`;
    return `${Math.floor(hours / 24)}d`;
  }

  private formatUnavailableDetail(): string {
    switch (this.unavailableReason) {
      case 'feed_stale':
        return t('components.ukraineSirens.reasonStale');
      case 'upstream_frozen':
        return t('components.ukraineSirens.reasonFrozen');
      default:
        return t('components.ukraineSirens.reasonOffline');
    }
  }

  private renderFooter(): SafeHtml {
    if (!this.feedTimestampMs && !this.source) return safeHtml``;
    const updated = this.feedTimestampMs > 0
      ? new Date(this.feedTimestampMs).toLocaleTimeString(getLocale(), { hour: '2-digit', minute: '2-digit', second: '2-digit' })
      : '';
    const parts = [this.source ? `Ubilling (${this.source})` : 'Ubilling', updated ? `Feed ${updated}` : ''].filter(Boolean);
    return safeHtml`<div class="ukraine-sirens-footer">${parts.join(' · ')}</div>`;
  }

  private render(): void {
    // A dead, stale, or frozen feed must NEVER read as all-clear.
    if (!this.available) {
      this.setSafeContent(safeHtml`
        <div class="oref-panel-content">
          <div class="oref-status oref-unavailable" role="status">
            <span class="oref-status-icon">&#x26A0;&#xFE0F;</span>
            <span>${t('components.ukraineSirens.unavailable')}</span>
          </div>
          <div class="ukraine-unavailable-detail">${this.formatUnavailableDetail()}</div>
          ${this.renderFooter()}
        </div>
      `);
      return;
    }

    if (this.alerts.length === 0) {
      this.setSafeContent(safeHtml`
        <div class="oref-panel-content">
          <div class="oref-status oref-ok">
            <span class="oref-status-icon">&#x2705;</span>
            <span>${t('components.ukraineSirens.noAlerts', { total: String(this.totalMonitoredOblasts) })}</span>
          </div>
          ${this.renderFooter()}
        </div>
      `);
      return;
    }

    const alertRows = joinSafeHtml(this.alerts.map((alert) => {
      const duration = this.formatAlertDuration(alert.changedAtMs);
      const heldBadge = alert.held
        ? safeHtml`<span class="ukraine-held-badge">${t('components.ukraineSirens.clearing')}</span>`
        : safeHtml``;
      return safeHtml`<div class="oref-alert-row${alert.held ? ' ukraine-alert-held' : ''}">
        <div class="oref-alert-header">
          <span class="oref-alert-title">${alert.name}${heldBadge}</span>
          <span class="oref-alert-time">${duration}</span>
        </div>
        ${alert.nameUk && alert.nameUk !== alert.name ? safeHtml`<div class="oref-alert-areas">${alert.nameUk}</div>` : safeHtml``}
      </div>`;
    }));

    this.setSafeContent(safeHtml`
      <div class="oref-panel-content">
        <div class="oref-status oref-danger">
          <span class="oref-pulse"></span>
          <span>${t('components.ukraineSirens.activeSirens', { count: String(this.alerts.length), total: String(this.totalMonitoredOblasts) })}</span>
        </div>
        <div class="oref-list">${alertRows}</div>
        ${this.renderFooter()}
      </div>
    `);
  }
}
