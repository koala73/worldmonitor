import { getRecentSignals, type CorrelationSignal } from '@/services/correlation';
import { safeStorageGet, safeStorageRemove, safeStorageSet } from '@/utils/safe-storage';
import type { UnifiedAlert } from '@/services/cross-module-integration';
import { getAlertSettings, updateAlertSettings } from '@/services/breaking-news-alerts';
import { t } from '@/services/i18n';
import { getSignalContext } from '@/utils/analysis-constants';
import { escapeHtml } from '@/utils/sanitize';
import { trackFindingClicked } from '@/services/analytics';
import { setTrustedHtml, trustedHtml } from '@/utils/dom-utils';
import { createFocusTrap, type FocusTrap } from '@/utils/focus-trap';
import { bindActivationKeys } from '@/utils/activation';
import { declareOverlay } from '@/utils/open-modal';
import { getEventElement } from '@/utils/event-element';


const LOW_COUNT_THRESHOLD = 3;
const MAX_VISIBLE_FINDINGS = 10;
const SORT_TIME_TOLERANCE_MS = 60000;
const REFRESH_INTERVAL_MS = 180000;
const ALERT_HOURS = 6;
const STORAGE_KEY = 'worldmonitor-intel-findings';
const POPUP_STORAGE_KEY = 'wm-alert-popup-enabled';

type FindingSource = 'signal' | 'alert';
type GetRecentAlerts = typeof import('@/services/cross-module-integration').getRecentAlerts;

let getRecentAlertsPromise: Promise<GetRecentAlerts> | null = null;

function loadGetRecentAlerts(): Promise<GetRecentAlerts> {
  getRecentAlertsPromise ??= import('@/services/cross-module-integration')
    .then(module => module.getRecentAlerts)
    .catch((err) => {
      getRecentAlertsPromise = null;
      throw err;
    });
  return getRecentAlertsPromise;
}

interface UnifiedFinding {
  id: string;
  source: FindingSource;
  type: string;
  title: string;
  description: string;
  confidence: number;
  priority: 'critical' | 'high' | 'medium' | 'low';
  timestamp: Date;
  original: CorrelationSignal | UnifiedAlert;
}

export class IntelligenceFindingsBadge {
  private badge: HTMLElement;
  private dropdown: HTMLElement;
  private isOpen = false;
  private refreshInterval: ReturnType<typeof setInterval> | null = null;
  private lastFindingCount = 0;
  private onSignalClick: ((signal: CorrelationSignal) => void) | null = null;
  private onAlertClick: ((alert: UnifiedAlert) => void) | null = null;
  private findings: UnifiedFinding[] = [];
  private boundCloseDropdown = () => this.closeDropdown();
  private pendingUpdateFrame = 0;
  private boundUpdate = () => {
    if (this.pendingUpdateFrame) return;
    this.pendingUpdateFrame = requestAnimationFrame(() => {
      this.pendingUpdateFrame = 0;
      void this.update();
    });
  };
  private audio: HTMLAudioElement | null = null;
  private audioEnabled = true;
  private enabled: boolean;
  private popupEnabled: boolean;
  /** The last breaking-alerts change could not be stored; say so under the switch. */
  private breakingAlertsSaveFailed = false;
  private contextMenu: HTMLElement | null = null;
  private contextMenuDismissListener: (() => void) | null = null;
  private findingsModalOverlay: HTMLElement | null = null;
  private findingsModalEscListener: ((e: KeyboardEvent) => void) | null = null;
  private findingsModalTrap: FocusTrap | null = null;
  private updateEpoch = 0;
  private destroyed = false;

  constructor() {
    this.enabled = IntelligenceFindingsBadge.getStoredEnabledState();
    this.popupEnabled = safeStorageGet(POPUP_STORAGE_KEY) === '1';

    this.badge = document.createElement('button');
    this.badge.className = 'intel-findings-badge';
    this.badge.title = t('components.intelligenceFindings.badgeTitle');
    setTrustedHtml(this.badge, trustedHtml('<span class="findings-icon">🎯</span><span class="findings-count">0</span>', "legacy direct innerHTML migration"));

    this.dropdown = document.createElement('div');
    this.dropdown.className = 'intel-findings-dropdown';

    this.badge.addEventListener('click', (e) => {
      e.stopPropagation();
      this.toggleDropdown();
    });

    this.badge.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.showContextMenu(e.clientX, e.clientY);
    });

    // Event delegation for finding items, toggle, and "more" link
    bindActivationKeys(this.dropdown, '.finding-item');
    this.dropdown.addEventListener('click', (e) => {
      const target = getEventElement(e.target);
      if (!target) return;

      const toggleAttr = target.closest('[data-toggle]')?.getAttribute('data-toggle');
      if (toggleAttr === 'popup') {
        e.stopPropagation();
        this.popupEnabled = !this.popupEnabled;
        if (this.popupEnabled) {
          safeStorageSet(POPUP_STORAGE_KEY, '1');
        } else {
          safeStorageRemove(POPUP_STORAGE_KEY);
        }
        this.renderDropdown();
        return;
      }
      if (toggleAttr === 'breaking-alerts') {
        e.stopPropagation();
        // Flip what the reader saw. Re-reading storage here can disagree with the
        // rendered switch (a failed read rendered the default, then storage
        // recovered), and a click meant as "off" would turn alerts on.
        const shownOn = target.closest('[data-toggle]')?.querySelector('.popup-toggle-switch')?.classList.contains('on')
          ?? getAlertSettings().enabled;
        // A rejected write leaves the switch where it was; tell the reader why.
        this.breakingAlertsSaveFailed = !updateAlertSettings({ enabled: !shownOn });
        this.renderDropdown();
        return;
      }

      // Handle "more findings" click - show all in modal
      if (target.closest('.findings-more')) {
        e.stopPropagation();
        this.showAllFindings();
        this.closeDropdown();
        return;
      }

      // Handle individual finding click
      const item = target.closest('.finding-item');
      if (!item) return;
      e.stopPropagation();
      const id = item.getAttribute('data-finding-id');
      const finding = this.findings.find(f => f.id === id);
      if (!finding) return;

      trackFindingClicked(finding.id, finding.source, finding.type, finding.priority);
      if (finding.source === 'signal' && this.onSignalClick) {
        this.onSignalClick(finding.original as CorrelationSignal);
      } else if (finding.source === 'alert' && this.onAlertClick) {
        this.onAlertClick(finding.original as UnifiedAlert);
      }
      this.closeDropdown();
    });

    if (this.enabled) {
      document.addEventListener('click', this.boundCloseDropdown);
      this.mount();
      this.initAudio();
      void this.update();
      this.startRefresh();
    }
  }

  private initAudio(): void {
    this.audio = new Audio('data:audio/wav;base64,UklGRnoGAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQoGAACBhYqFbF1fdJivrJBhNjVgodDbq2EcBj+a2teleQYjfKapmWswEjCJvuPQfSoXZZ+3qqBJESSP0unGaxMJVYiytrFeLhR6p8znrFUXRW+bs7V3Qx1hn8Xjp1cYPnegprhkMCFmoLi1k0sZTYGlqqlUIA==');
    this.audio.volume = 0.3;
  }

  private playSound(): void {
    if (this.audioEnabled && this.audio) {
      this.audio.currentTime = 0;
      this.audio.play()?.catch(() => {});
    }
  }

  public setOnSignalClick(handler: (signal: CorrelationSignal) => void): void {
    this.onSignalClick = handler;
  }

  public setOnAlertClick(handler: (alert: UnifiedAlert) => void): void {
    this.onAlertClick = handler;
  }

  public static getStoredEnabledState(): boolean {
    return safeStorageGet(STORAGE_KEY) !== 'hidden';
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public isPopupEnabled(): boolean {
    return this.popupEnabled;
  }

  public setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return;
    this.enabled = enabled;

    if (enabled) {
      safeStorageRemove(STORAGE_KEY);
      document.addEventListener('click', this.boundCloseDropdown);
      this.mount();
      this.initAudio();
      void this.update();
      this.startRefresh();
    } else {
      this.updateEpoch++;
      safeStorageSet(STORAGE_KEY, 'hidden');
      document.removeEventListener('click', this.boundCloseDropdown);
      document.removeEventListener('wm:intelligence-updated', this.boundUpdate);
      if (this.refreshInterval) {
        clearInterval(this.refreshInterval);
        this.refreshInterval = null;
      }
      this.closeDropdown();
      this.dismissContextMenu();
      this.badge.remove();
    }
  }

  private showContextMenu(x: number, y: number): void {
    this.dismissContextMenu();

    const menu = document.createElement('div');
    menu.className = 'intel-findings-context-menu';
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
    setTrustedHtml(menu, trustedHtml(`<div class="context-menu-item">${t('components.intelligenceFindings.hideFindings')}</div>`, "legacy direct innerHTML migration"));

    menu.querySelector('.context-menu-item')!.addEventListener('click', (e) => {
      e.stopPropagation();
      this.setEnabled(false);
      this.dismissContextMenu();
    });

    const dismiss = () => this.dismissContextMenu();
    this.contextMenuDismissListener = dismiss;
    document.addEventListener('click', dismiss, { once: true });

    this.contextMenu = menu;
    document.body.appendChild(menu);
  }

  private dismissContextMenu(): void {
    if (this.contextMenuDismissListener) {
      document.removeEventListener('click', this.contextMenuDismissListener);
      this.contextMenuDismissListener = null;
    }
    if (this.contextMenu) {
      this.contextMenu.remove();
      this.contextMenu = null;
    }
  }

  private mount(): void {
    const headerRight = document.querySelector('.header-right');
    if (headerRight) {
      this.badge.appendChild(this.dropdown);
      headerRight.insertBefore(this.badge, headerRight.firstChild);
    }
  }

  private startRefresh(): void {
    document.addEventListener('wm:intelligence-updated', this.boundUpdate);
    this.refreshInterval = setInterval(() => {
      if (document.visibilityState === 'visible') this.boundUpdate();
    }, REFRESH_INTERVAL_MS);
  }

  public async update(): Promise<void> {
    const epoch = ++this.updateEpoch;
    const findings = await this.mergeFindings();
    if (this.destroyed || !this.enabled || epoch !== this.updateEpoch) return;

    this.findings = findings;
    const count = this.findings.length;

    const countEl = this.badge.querySelector('.findings-count');
    if (countEl) {
      countEl.textContent = String(count);
    }

    // Pulse animation and sound when new findings arrive
    if (count > this.lastFindingCount && this.lastFindingCount > 0) {
      this.badge.classList.add('pulse');
      setTimeout(() => this.badge.classList.remove('pulse'), 1000);
      if (this.popupEnabled) this.playSound();
    }
    this.lastFindingCount = count;

    // Update badge status based on priority
    const hasCritical = this.findings.some(f => f.priority === 'critical');
    const hasHigh = this.findings.some(f => f.priority === 'high');

    this.badge.classList.remove('status-none', 'status-low', 'status-high');
    if (count === 0) {
      this.badge.classList.add('status-none');
      this.badge.title = t('components.intelligenceFindings.none');
    } else if (hasCritical || hasHigh) {
      this.badge.classList.add('status-high');
      this.badge.title = t('components.intelligenceFindings.reviewRecommended', { count });
    } else if (count <= LOW_COUNT_THRESHOLD) {
      this.badge.classList.add('status-low');
      this.badge.title = t('components.intelligenceFindings.count', { count });
    } else {
      this.badge.classList.add('status-high');
      this.badge.title = t('components.intelligenceFindings.reviewRecommended', { count });
    }

    this.renderDropdown();
  }

  private async mergeFindings(): Promise<UnifiedFinding[]> {
    const signals = getRecentSignals();
    let alerts: UnifiedAlert[] = [];
    try {
      const getRecentAlerts = await loadGetRecentAlerts();
      alerts = getRecentAlerts(ALERT_HOURS);
    } catch (error) {
      console.warn('[IntelligenceGapBadge] Alert findings unavailable:', error);
    }

    const signalFindings: UnifiedFinding[] = signals.map(s => ({
      id: `signal-${s.id}`,
      source: 'signal' as FindingSource,
      type: s.type,
      title: s.title,
      description: s.description,
      confidence: s.confidence,
      priority: s.confidence >= 0.7 ? 'high' as const : s.confidence >= 0.5 ? 'medium' as const : 'low' as const,
      timestamp: s.timestamp,
      original: s,
    }));

    const alertFindings: UnifiedFinding[] = alerts.map(a => ({
      id: `alert-${a.id}`,
      source: 'alert' as FindingSource,
      type: a.type,
      title: a.title,
      description: a.summary,
      confidence: this.priorityToConfidence(a.priority),
      priority: a.priority,
      timestamp: a.timestamp,
      original: a,
    }));

    // Merge and sort by timestamp (newest first), then by priority
    return [...signalFindings, ...alertFindings].sort((a, b) => {
      const timeDiff = b.timestamp.getTime() - a.timestamp.getTime();
      if (Math.abs(timeDiff) < SORT_TIME_TOLERANCE_MS) {
        return this.priorityScore(b.priority) - this.priorityScore(a.priority);
      }
      return timeDiff;
    });
  }

  private priorityToConfidence(priority: string): number {
    const map: Record<string, number> = { critical: 0.95, high: 0.8, medium: 0.6, low: 0.4 };
    return map[priority] ?? 0.5;
  }

  private priorityScore(priority: string): number {
    const map: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1 };
    return map[priority] ?? 0;
  }

  private renderPopupToggle(): string {
    const label = t('components.intelligenceFindings.popupAlerts');
    const checked = this.popupEnabled;
    const breakingSettings = getAlertSettings();
    const breakingLabel = t('components.intelligenceFindings.breakingAlerts');
    return `<div class="popup-toggle-row" data-toggle="popup">
        <span class="popup-toggle-label">🔔 ${escapeHtml(label)}</span>
        <span class="popup-toggle-switch${checked ? ' on' : ''}"><span class="popup-toggle-knob"></span></span>
      </div>
      <div class="popup-toggle-row" data-toggle="breaking-alerts">
        <span class="popup-toggle-label">🚨 ${escapeHtml(breakingLabel)}</span>
        <span class="popup-toggle-switch${breakingSettings.enabled ? ' on' : ''}"><span class="popup-toggle-knob"></span></span>
      </div>${this.breakingAlertsSaveFailed
        ? `<div class="popup-toggle-error" role="alert" data-breaking-alerts-save-error>${escapeHtml(t('components.intelligenceFindings.breakingAlertsNotSaved'))}</div>`
        : ''}`;
  }

  private renderDropdown(): void {
    const toggleHtml = this.renderPopupToggle();

    if (this.findings.length === 0) {
      setTrustedHtml(this.dropdown, trustedHtml(`
        <div class="findings-header">
          <span class="header-title">${t('components.intelligenceFindings.title')}</span>
          <span class="findings-badge none">${t('components.intelligenceFindings.monitoring')}</span>
        </div>
        ${toggleHtml}
        <div class="findings-content">
          <div class="findings-empty">
            <span class="empty-icon">📡</span>
            <span class="empty-text">${t('components.intelligenceFindings.scanning')}</span>
          </div>
        </div>
      `, "legacy direct innerHTML migration"));
      return;
    }

    const criticalCount = this.findings.filter(f => f.priority === 'critical').length;
    const highCount = this.findings.filter(f => f.priority === 'high').length;

    let statusClass = 'moderate';
    let statusText = t('components.intelligenceFindings.detected', { count: String(this.findings.length) });
    if (criticalCount > 0) {
      statusClass = 'critical';
      statusText = t('components.intelligenceFindings.critical', { count: String(criticalCount) });
    } else if (highCount > 0) {
      statusClass = 'high';
      statusText = t('components.intelligenceFindings.highPriority', { count: String(highCount) });
    }

    const findingsHtml = this.findings.slice(0, MAX_VISIBLE_FINDINGS).map(finding => {
      const timeAgo = this.formatTimeAgo(finding.timestamp);
      const icon = this.getTypeIcon(finding.type);
      const priorityClass = finding.priority;
      const insight = this.getInsight(finding);

      return `
        <div class="finding-item ${priorityClass}" data-finding-id="${escapeHtml(finding.id)}" role="button" tabindex="0">
          <div class="finding-header">
            <span class="finding-type">${icon} ${escapeHtml(finding.title)}</span>
            <span class="finding-confidence ${priorityClass}">${t(`components.intelligenceFindings.priority.${finding.priority}`)}</span>
          </div>
          <div class="finding-description">${escapeHtml(finding.description)}</div>
          <div class="finding-meta">
            <span class="finding-insight">${escapeHtml(insight)}</span>
            <span class="finding-time">${timeAgo}</span>
          </div>
        </div>
      `;
    }).join('');

    const moreCount = this.findings.length - MAX_VISIBLE_FINDINGS;
    setTrustedHtml(this.dropdown, trustedHtml(`
      <div class="findings-header">
        <span class="header-title">${t('components.intelligenceFindings.title')}</span>
        <span class="findings-badge ${statusClass}">${statusText}</span>
      </div>
      ${toggleHtml}
      <div class="findings-content">
        <div class="findings-list">
          ${findingsHtml}
        </div>
        ${moreCount > 0 ? `<div class="findings-more">${t('components.intelligenceFindings.more', { count: String(moreCount) })}</div>` : ''}
      </div>
    `, "legacy direct innerHTML migration"));
  }

  private getInsight(finding: UnifiedFinding): string {
    if (finding.source === 'signal') {
      const context = getSignalContext((finding.original as CorrelationSignal).type);
      return (context.actionableInsight ?? '').split('.')[0] || '';
    }
    // For alerts, provide actionable insight based on type and severity
    const alert = finding.original as UnifiedAlert;
    if (alert.type === 'cii_spike') {
      const cii = alert.components.ciiChange;
      if (cii && cii.change >= 30) return t('components.intelligenceFindings.insights.criticalDestabilization');
      if (cii && cii.change >= 20) return t('components.intelligenceFindings.insights.significantShift');
      return t('components.intelligenceFindings.insights.developingSituation');
    }
    if (alert.type === 'convergence') return t('components.intelligenceFindings.insights.convergence');
    if (alert.type === 'cascade') return t('components.intelligenceFindings.insights.cascade');
    if (alert.type === 'radiation') return 'Elevated radiation readings warrant validation against recent baseline and nearby industrial or environmental activity';
    return t('components.intelligenceFindings.insights.review');
  }

  private getTypeIcon(type: string): string {
    const icons: Record<string, string> = {
      // Correlation signals
      breaking_surge: '🔥',
      silent_divergence: '🔇',
      flow_price_divergence: '📊',
      explained_market_move: '💡',
      prediction_leads_news: '🔮',
      geo_convergence: '🌍',
      hotspot_escalation: '⚠️',
      news_leads_markets: '📰',
      velocity_spike: '📈',
      keyword_spike: '📊',
      convergence: '🔀',
      triangulation: '🔺',
      flow_drop: '⬇️',
      sector_cascade: '🌊',
      // Unified alerts
      cii_spike: '🔴',
      cascade: '⚡',
      radiation: '☢️',
      composite: '🔗',
    };
    return icons[type] || '📌';
  }

  private formatTimeAgo(date: Date): string {
    const ms = Date.now() - date.getTime();
    if (ms < 60000) return t('components.intelligenceFindings.time.justNow');
    if (ms < 3600000) return t('components.intelligenceFindings.time.minutesAgo', { count: String(Math.floor(ms / 60000)) });
    if (ms < 86400000) return t('components.intelligenceFindings.time.hoursAgo', { count: String(Math.floor(ms / 3600000)) });
    return t('components.intelligenceFindings.time.daysAgo', { count: String(Math.floor(ms / 86400000)) });
  }

  private toggleDropdown(): void {
    if (this.isOpen) {
      this.closeDropdown();
      return;
    }
    this.isOpen = true;
    this.dropdown.classList.add('open');
    this.badge.classList.add('active');
    document.addEventListener('keydown', this.dropdownEscListener);
    void this.update();
  }

  private closeDropdown(): void {
    this.isOpen = false;
    this.dropdown.classList.remove('open');
    this.badge.classList.remove('active');
    document.removeEventListener('keydown', this.dropdownEscListener);
  }

  private readonly dropdownEscListener = (e: KeyboardEvent): void => {
    // Another control (Search) already closed itself and placed focus.
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    e.preventDefault();
    this.closeDropdown();
    this.badge.focus();
  };

  private showAllFindings(): void {
    // Create modal overlay
    const overlay = document.createElement('div');
    overlay.className = 'findings-modal-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    // Read-only findings list; a reload rebuilds it from the same data.
    declareOverlay(overlay, { reload: 'safe' });
    overlay.setAttribute('aria-label', t('components.intelligenceFindings.all', { count: String(this.findings.length) }));

    const findingsHtml = this.findings.map(finding => {
      const timeAgo = this.formatTimeAgo(finding.timestamp);
      const icon = this.getTypeIcon(finding.type);
      const insight = this.getInsight(finding);

      return `
        <div class="findings-modal-item ${finding.priority}" data-finding-id="${escapeHtml(finding.id)}" role="button" tabindex="0">
          <div class="findings-modal-item-header">
            <span class="findings-modal-item-type">${icon} ${escapeHtml(finding.title)}</span>
            <span class="findings-modal-item-priority ${finding.priority}">${t(`components.intelligenceFindings.priority.${finding.priority}`)}</span>
          </div>
          <div class="findings-modal-item-desc">${escapeHtml(finding.description)}</div>
          <div class="findings-modal-item-meta">
            <span class="findings-modal-item-insight">${escapeHtml(insight)}</span>
            <span class="findings-modal-item-time">${timeAgo}</span>
          </div>
        </div>
      `;
    }).join('');

    setTrustedHtml(overlay, trustedHtml(`
      <div class="findings-modal">
        <div class="findings-modal-header">
          <span class="findings-modal-title">🎯 ${t('components.intelligenceFindings.all', { count: String(this.findings.length) })}</span>
          <button class="findings-modal-close" aria-label="Close">×</button>
        </div>
        <div class="findings-modal-content">
          ${findingsHtml}
        </div>
      </div>
    `, "legacy direct innerHTML migration"));

    // Replace any modal already open so we never leak more than one overlay
    // or its document-level Esc listener.
    this.dismissFindingsModal();
    const closeOverlay = () => this.dismissFindingsModal();
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeOverlay();
    };
    overlay.querySelector('.findings-modal-close')?.addEventListener('click', closeOverlay);
    overlay.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).classList.contains('findings-modal-overlay')) {
        closeOverlay();
      }
    });
    document.addEventListener('keydown', onEsc);
    this.findingsModalOverlay = overlay;
    this.findingsModalEscListener = onEsc;

    // Handle clicking individual items
    overlay.querySelectorAll('.findings-modal-item').forEach(item => {
      item.addEventListener('keydown', (e) => {
        const key = (e as KeyboardEvent).key;
        if (key !== 'Enter' && key !== ' ') return;
        e.preventDefault();
        (item as HTMLElement).click();
      });
      item.addEventListener('click', () => {
        const id = item.getAttribute('data-finding-id');
        const finding = this.findings.find(f => f.id === id);
        if (!finding) return;

        trackFindingClicked(finding.id, finding.source, finding.type, finding.priority);
        if (finding.source === 'signal' && this.onSignalClick) {
          this.onSignalClick(finding.original as CorrelationSignal);
          closeOverlay();
        } else if (finding.source === 'alert' && this.onAlertClick) {
          this.onAlertClick(finding.original as UnifiedAlert);
          closeOverlay();
        }
      });
    });

    document.body.appendChild(overlay);
    this.findingsModalTrap = createFocusTrap(overlay, {
      onEscape: () => this.dismissFindingsModal(),
    });
    this.findingsModalTrap.activate();
  }

  private dismissFindingsModal(): void {
    if (this.findingsModalEscListener) {
      document.removeEventListener('keydown', this.findingsModalEscListener);
      this.findingsModalEscListener = null;
    }
    this.findingsModalTrap?.deactivate();
    this.findingsModalTrap = null;
    if (this.findingsModalOverlay) {
      this.findingsModalOverlay.remove();
      this.findingsModalOverlay = null;
    }
  }

  public destroy(): void {
    this.destroyed = true;
    this.updateEpoch++;
    if (this.refreshInterval) {
      clearInterval(this.refreshInterval);
    }
    if (this.pendingUpdateFrame) {
      cancelAnimationFrame(this.pendingUpdateFrame);
    }
    this.dismissContextMenu();
    this.dismissFindingsModal();
    this.closeDropdown();
    document.removeEventListener('wm:intelligence-updated', this.boundUpdate);
    document.removeEventListener('click', this.boundCloseDropdown);
    this.badge.remove();
  }
}

// Re-export with old name for backwards compatibility
export { IntelligenceFindingsBadge as IntelligenceGapBadge };
