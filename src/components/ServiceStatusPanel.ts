
import { Panel } from './Panel';
import { t } from '@/services/i18n';
import {
  fetchServiceStatuses,
  type ServiceStatusResult as ServiceStatus,
} from '@/services/infrastructure';
import { h, replaceChildren } from '@/utils/dom-utils';

type CategoryFilter = 'all' | 'cloud' | 'dev' | 'comm' | 'ai' | 'saas';

function getCategoryLabel(category: CategoryFilter): string {
  const labels: Record<CategoryFilter, string> = {
    all: t('components.serviceStatus.categories.all'),
    cloud: t('components.serviceStatus.categories.cloud'),
    dev: t('components.serviceStatus.categories.dev'),
    comm: t('components.serviceStatus.categories.comm'),
    ai: t('components.serviceStatus.categories.ai'),
    saas: t('components.serviceStatus.categories.saas'),
  };
  return labels[category];
}

export class ServiceStatusPanel extends Panel {
  private services: ServiceStatus[] = [];
  private loading = true;
  private error: string | null = null;
  private filter: CategoryFilter = 'all';
  constructor() {
    super({ id: 'service-status', title: t('panels.serviceStatus'), showCount: false, infoTooltip: t('components.serviceStatus.infoTooltip') });
  }

  private lastServicesJson = '';

  public async fetchStatus(signal?: AbortSignal): Promise<boolean> {
    if (this.signal.aborted || signal?.aborted) return false;
    let requestSignal: AbortSignal = this.signal;
    let cleanupSignals: (() => void) | undefined;
    if (signal) {
      const panelSignal = this.signal;
      const runController = new AbortController();
      const onPanelAbort = (): void => runController.abort(panelSignal.reason);
      const onCallerAbort = (): void => runController.abort(signal.reason);
      panelSignal.addEventListener('abort', onPanelAbort, { once: true });
      signal.addEventListener('abort', onCallerAbort, { once: true });
      requestSignal = runController.signal;
      cleanupSignals = () => {
        panelSignal.removeEventListener('abort', onPanelAbort);
        signal.removeEventListener('abort', onCallerAbort);
      };
    }
    let keptLastGood = false;
    let aborted = false;
    try {
      const data = await fetchServiceStatuses(requestSignal);
      if (requestSignal.aborted || !this.element?.isConnected) {
        aborted = true;
        return false;
      }
      if (!data.success || data.services.length === 0) {
        if (this.services.length > 0) {
          keptLastGood = true;
          return false;
        }
        throw new Error('Failed to load status');
      }

      if (data.cached) this.setDataBadge('cached');
      else this.clearDataBadge();
      const fingerprint = data.services.map(s => `${s.name}:${s.status}`).join(',');
      const changed = fingerprint !== this.lastServicesJson;
      this.lastServicesJson = fingerprint;
      this.services = data.services;
      this.error = null;
      return changed;
    } catch (err) {
      if (requestSignal.aborted || this.isAbortError(err)) {
        aborted = true;
        return false;
      }
      if (!this.element?.isConnected) return false;
      this.error = t('common.failedToLoad');
      console.error('[ServiceStatus] Fetch error:', err);
      return true;
    } finally {
      cleanupSignals?.();
      if (!aborted) {
        this.loading = false;
        if (this.element?.isConnected && !keptLastGood) {
          this.render();
        }
      }
    }
  }

  private setFilter(filter: CategoryFilter): void {
    this.filter = filter;
    this.render();
  }

  private getFilteredServices(): ServiceStatus[] {
    if (this.filter === 'all') return this.services;
    return this.services.filter(s => s.category === this.filter);
  }

  protected render(): void {
    if (this.loading) {
      replaceChildren(this.content,
        h('div', { className: 'service-status-loading' },
          h('div', { className: 'loading-spinner' }),
          h('span', null, t('components.serviceStatus.checkingServices')),
        ),
      );
      return;
    }

    if (this.error) {
      this.showError(this.error, () => { this.loading = true; this.render(); void this.fetchStatus(); });
      return;
    }

    const filtered = this.getFilteredServices();
    const issues = filtered.filter(s => s.status !== 'operational');

    this.setContentNodes(
      this.buildSummary(filtered),
      this.buildFilters(),
      h('div', { className: 'service-status-list' },
        ...this.buildServiceItems(filtered),
      ),
      filtered.length === 0 ? h('div', { className: 'panel-empty' }, t('common.noDataAvailable')) : false,
      filtered.length > 0 && issues.length === 0 ? h('div', { className: 'all-operational' }, t('components.serviceStatus.allOperational')) : false,
    );
  }

  private buildSummary(services: ServiceStatus[]): HTMLElement {
    const operational = services.filter(s => s.status === 'operational').length;
    const degraded = services.filter(s => s.status === 'degraded').length;
    const outage = services.filter(s => s.status === 'outage').length;

    return h('div', { className: 'service-status-summary' },
      h('div', { className: 'summary-item panel-stat operational' },
        h('span', { className: 'summary-count panel-stat-value' }, String(operational)),
        h('span', { className: 'summary-label panel-stat-label' }, t('components.serviceStatus.ok')),
      ),
      h('div', { className: 'summary-item panel-stat degraded' },
        h('span', { className: 'summary-count panel-stat-value' }, String(degraded)),
        h('span', { className: 'summary-label panel-stat-label' }, t('components.serviceStatus.degraded')),
      ),
      h('div', { className: 'summary-item panel-stat outage' },
        h('span', { className: 'summary-count panel-stat-value' }, String(outage)),
        h('span', { className: 'summary-label panel-stat-label' }, t('components.serviceStatus.outage')),
      ),
    );
  }


  private buildFilters(): HTMLElement {
    const categories: CategoryFilter[] = ['all', 'cloud', 'dev', 'comm', 'ai', 'saas'];
    return h('div', { className: 'panel-filters service-status-filters' },
      ...categories.map(key =>
        h('button', {
          className: `panel-filter status-filter-btn ${this.filter === key ? 'active' : ''}`,
          dataset: { filter: key },
          onClick: () => this.setFilter(key),
        }, getCategoryLabel(key)),
      ),
    );
  }

  private buildServiceItems(services: ServiceStatus[]): HTMLElement[] {
    return services.map(service =>
      h('div', { className: `service-status-item ${service.status}` },
        h('span', { className: 'status-icon' }, this.getStatusIcon(service.status)),
        h('span', { className: 'status-name' }, service.name),
        h('span', { className: `status-badge ${service.status}` }, service.status.toUpperCase()),
      ),
    );
  }

  private getStatusIcon(status: string): string {
    switch (status) {
      case 'operational': return '●';
      case 'degraded': return '◐';
      case 'outage': return '○';
      default: return '?';
    }
  }

}
