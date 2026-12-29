import { Panel } from './Panel';
import { t } from '@/services/i18n';
import type { ConvergenceCard, CorrelationDomain } from '@/services/correlation-engine';
import { h, replaceChildren } from '@/utils/dom-utils';
import {
  publishLocalCorrelationCards,
  subscribeCorrelationSnapshot,
  type CorrelationSnapshotState,
} from '@/services/correlation-snapshots';
import { describeFreshness } from '@/services/persistent-cache';
import { hasPremiumAccess } from '@/services/panel-gating';
import type { ResolvedScope } from '@/services/tab-focus';
import { PanelScopeFilter, focusedEmptyNode, scopeTagNode, type ScopeRow } from './panel-scope-filter';
import { semanticText } from '@/utils/theme-colors';

// Score-badge tones, as the badge primitive draws them: tone text (the light
// theme's -text variant, which clears 4.5:1), a --tint fill and a --tint-line border.
// Dark critical text is lifted toward white: plain #ff4444 is 4.45:1 on the tinted
// badge over the card's --overlay-subtle fill.
const scoreBadgeTone = (tone: string, darkText = `var(--${tone})`): string =>
  `color:var(--${tone}-text, ${darkText});background:color-mix(in srgb, var(--${tone}) var(--tint), transparent);border:1px solid color-mix(in srgb, var(--${tone}) var(--tint-line), transparent);`;
const SCORE_STYLES = {
  critical: scoreBadgeTone('semantic-critical', 'color-mix(in srgb, var(--semantic-critical) 80%, white)'),
  high: scoreBadgeTone('semantic-high'),
  medium: scoreBadgeTone('semantic-elevated'),
  low: 'color:var(--text-dim);background:transparent;border:1px solid var(--border);',
};

const TREND_ICONS: Record<string, { symbol: string; color: string }> = {
  escalating: { symbol: '\u2191', color: 'var(--semantic-critical)' },
  stable: { symbol: '\u2192', color: 'var(--text-dim)' },
  'de-escalating': { symbol: '\u2193', color: 'var(--semantic-normal)' },
};

const SIGNAL_TYPE_KEYS: Record<string, string> = {
  military_flight: 'militaryFlight',
  military_vessel: 'militaryVessel',
  ais_gap: 'aisGap',
  conflict_event: 'conflictEvent',
  escalation_outage: 'escalationOutage',
  news_severity: 'newsSeverity',
  sanctions_news: 'sanctionsNews',
  market_move: 'marketMove',
  commodity_spike: 'commoditySpike',
  earthquake: 'earthquake',
  infra_outage: 'infraOutage',
};

function signalTypeLabel(type: string): string {
  return t(`components.correlation.signalTypes.${SIGNAL_TYPE_KEYS[type] ?? 'other'}`);
}

export class CorrelationPanel extends Panel {
  private domain: CorrelationDomain;
  private expandedCard: string | null = null;
  private onMapNavigate?: (lat: number, lon: number) => void;
  private boundUpdateHandler: EventListener;
  private snapshotState: CorrelationSnapshotState = { status: 'loading', snapshot: null, offline: false };
  private stopSnapshots?: () => void;
  private correlationDestroyed = false;
  private assessmentHandler?: (cards: ConvergenceCard[]) => void;
  private assessedCards?: ConvergenceCard[];
  private renderedCards?: ConvergenceCard[];
  private renderedOrigin?: 'seed' | 'local';
  // Dashboard focus (#10453): every card carries the ISO codes of its countries.
  protected readonly scopeFilter: PanelScopeFilter;

  constructor(id: string, title: string, domain: CorrelationDomain, infoTooltip?: string) {
    super({ id, title, showCount: true, infoTooltip });
    this.domain = domain;
    this.scopeFilter = new PanelScopeFilter({ content: this.content, onChange: () => this.render() });

    this.requestRender();
    this.observeNearViewport(() => {
      if (this.correlationDestroyed) return;
      this.stopSnapshots = subscribeCorrelationSnapshot(this.domain, state => {
        const newData = state.snapshot !== null && state.snapshot !== this.snapshotState.snapshot;
        this.snapshotState = state;
        this.requestAssessments();
        this.requestRender(false, newData);
      });
    }, 400);

    this.boundUpdateHandler = ((e: CustomEvent) => {
      if (e.detail?.assessmentUpdate && e.detail?.domains?.includes(this.domain)) {
        this.requestRender();
      }
    }) as EventListener;
    document.addEventListener('wm:correlation-updated', this.boundUpdateHandler);
  }

  override destroy(): void {
    this.correlationDestroyed = true;
    this.assessmentHandler?.([]);
    this.stopSnapshots?.();
    document.removeEventListener('wm:correlation-updated', this.boundUpdateHandler);
    super.destroy();
  }

  public override applyScope(scope: ResolvedScope | null): void {
    // A redraw must not erase a load failure, including one that arrives
    // after this redraw is queued and before its frame.
    if (this.scopeFilter.setScope(scope) && !this.showingLoadFailure) this.requestRender(true, false);
  }

  public override showLoading(message?: string): void {
    this.scopeFilter?.hideStrip();
    super.showLoading(message);
  }

  public override showError(message?: string, onRetry?: () => void, autoRetrySeconds?: number): void {
    this.queuedRecoversFromFailure = false;
    this.scopeFilter.hideStrip();
    super.showError(message, onRetry, autoRetrySeconds);
  }

  setMapNavigateHandler(handler: (lat: number, lon: number) => void): void {
    this.onMapNavigate = handler;
  }

  setAssessmentHandler(handler: (cards: ConvergenceCard[]) => void): void {
    this.assessmentHandler = handler;
    this.assessedCards = undefined;
    this.requestAssessments();
    this.requestRender();
  }

  private requestAssessments(): void {
    const cards = this.snapshotState.snapshot?.cards;
    if (!this.assessmentHandler || cards === this.assessedCards) return;
    this.assessedCards = cards;
    this.assessmentHandler(cards ?? []);
  }

  protected navigateToMap(lat: number, lon: number): void {
    this.onMapNavigate?.(lat, lon);
  }

  protected renderSupplement(): HTMLElement | null {
    return null;
  }

  private pendingRender = false;
  private forceRender = false;
  private queuedRecoversFromFailure = false;
  /** Schedule a safe redraw for subclasses that install deferred panel data. */
  protected requestRender(force = true, recoversFromFailure = false): void {
    this.forceRender ||= force;
    this.queuedRecoversFromFailure ||= recoversFromFailure;
    if (this.correlationDestroyed || this.pendingRender) return;
    this.pendingRender = true;
    requestAnimationFrame(() => {
      this.pendingRender = false;
      if (this.correlationDestroyed) return;
      const force = this.forceRender;
      const recovers = this.queuedRecoversFromFailure;
      this.forceRender = false;
      this.queuedRecoversFromFailure = false;
      // Only data may replace a load failure; a focus redraw may not.
      if (!recovers && this.showingLoadFailure) return;
      this.render(force);
    });
  }

  updateCards(cards: ConvergenceCard[]): void {
    if (!this.correlationDestroyed) publishLocalCorrelationCards(this.domain, cards);
  }

  private render(force = true): void {
    if (this.correlationDestroyed) return;
    const cards = this.snapshotState.snapshot?.cards ?? [];
    const view = this.scopeFilter.view(cards, (card) => card.countries);
    this.setCount(view.rows.length);
    if (this.countEl) this.countEl.hidden = this.snapshotState.snapshot === null;
    const { snapshot, status, offline } = this.snapshotState;
    const notice = h('div', {
      className: 'correlation-status',
      role: 'status',
      style: 'padding:8px;opacity:0.7;font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));line-height:1.5;',
    }, snapshot
      ? t(`components.correlation.${offline ? 'savedOffline' : status === 'updating' ? 'saved' : 'updated'}`, {
        time: describeFreshness(snapshot.computedAt),
      })
      : t(`components.correlation.${offline ? 'offline' : status === 'loading' ? 'loading' : 'waiting'}`),
    ...(snapshot?.origin === 'local' ? [h('div', {}, t('components.correlation.localSignals'))] : []));

    const emptyText = t(`components.correlation.${status === 'updating' ? 'emptySaved' : 'empty'}`);
    const previousNotice = this.content.querySelector('.correlation-status');
    if (!force && !this.isLocked && previousNotice
      && this.renderedCards === snapshot?.cards && this.renderedOrigin === snapshot?.origin) {
      // Updating age/connectivity must not replace focused controls or reset scrolling.
      previousNotice.replaceChildren(...notice.childNodes);
      const empty = this.content.querySelector('.correlation-empty');
      if (empty) empty.textContent = emptyText;
      return;
    }
    this.renderedCards = snapshot?.cards;
    this.renderedOrigin = snapshot?.origin;
    const supplement = this.renderSupplement();

    if (!snapshot || cards.length === 0) this.scopeFilter.hideStrip();
    else this.scopeFilter.renderStrip(view);

    if (!snapshot) {
      this.setContentNodes(...(supplement ? [supplement] : []), notice);
      return;
    }

    if (cards.length === 0) {
      const empty = h('div', {
        className: 'correlation-empty',
        style: 'padding:12px;text-align:center;opacity:0.5;font-size:calc(var(--fs-body) * var(--wm-panel-effective-scale, 1));',
      }, emptyText);
      // #6557: a settled empty state is authoritative content.
      this.setContentNodes(...(supplement ? [supplement] : []), notice, empty);
      return;
    }

    if (view.emptyByFocus) {
      this.setContentNodes(
        ...(supplement ? [supplement] : []),
        notice,
        focusedEmptyNode(t('focus.filter.emptyCorrelation')),
      );
      return;
    }

    const cardEls = view.rows.map(row => this.buildCard(row.item, row));
    // #6557: success render with data — route through the sanctioned helper.
    this.setContentNodes(
      ...(supplement ? [supplement] : []),
      notice,
      h('div', { className: 'correlation-cards' }, ...cardEls),
    );
  }

  private buildCard(card: ConvergenceCard, row?: ScopeRow<ConvergenceCard>): HTMLElement {
    const scoreStyle = card.score >= 70 ? SCORE_STYLES.critical
      : card.score >= 50 ? SCORE_STYLES.high
      : card.score >= 30 ? SCORE_STYLES.medium
      : SCORE_STYLES.low;

    const trend = TREND_ICONS[card.trend] ?? TREND_ICONS.stable!;
    const isExpanded = this.expandedCard === card.id;

    const header = h('div', {
      className: 'correlation-card-header',
      style: 'display:flex;align-items:center;gap:6px;cursor:pointer;padding:8px;',
    },
      h('span', {
        style: `display:inline-block;min-width:28px;text-align:center;padding:2px 6px;border-radius:var(--radius-sm);font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));font-weight:var(--fw-numeral);${scoreStyle}`,
      }, String(card.score)),
      h('span', {
        style: 'flex:1;font-size:calc(var(--fs-body) * var(--wm-panel-effective-scale, 1));line-height:1.3;',
      }, card.title),
      scopeTagNode(row),
      h('span', {
        style: 'font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));opacity:0.6;white-space:nowrap;',
      }, t('components.correlation.signals', { count: card.signals.length })),
      h('span', {
        style: `font-size:calc(var(--fs-md) * var(--wm-panel-effective-scale, 1));color:${semanticText(trend.color)};`,
      }, trend.symbol),
    );

    const detailEl = h('div', {
      className: 'correlation-card-detail',
      style: `display:${isExpanded ? 'block' : 'none'};padding:0 8px 8px;font-size:calc(var(--fs-body) * var(--wm-panel-effective-scale, 1));border-top:1px solid var(--border-subtle);`,
    });

    if (isExpanded) {
      this.populateDetail(detailEl, card);
    }

    header.addEventListener('click', () => {
      this.expandedCard = this.expandedCard === card.id ? null : card.id;
      this.render();
    });

    return h('div', {
      className: 'correlation-card',
      style: 'border:1px solid var(--border);border-radius:var(--radius-sm);margin-bottom:4px;background:var(--overlay-subtle);',
    }, header, detailEl);
  }

  private populateDetail(el: HTMLElement, card: ConvergenceCard): void {
    const signalList = card.signals.slice(0, 10).map(s =>
      h('div', { style: 'padding:2px 0;display:flex;gap:6px;align-items:baseline;' },
        h('span', {
          style: 'font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));padding:1px 4px;border-radius:var(--radius-sm);background:var(--overlay-medium);white-space:nowrap;',
        }, signalTypeLabel(s.type)),
        h('span', { style: 'opacity:0.8;' }, s.label),
      ),
    );

    const children: HTMLElement[] = [
      h('div', { style: 'padding:6px 0;' }, ...signalList),
    ];

    if (card.assessment && hasPremiumAccess()) {
      children.push(h('div', {
        style: 'padding:6px 8px;margin:4px 0;border-radius:var(--radius-sm);background:var(--overlay-subtle);border-left:2px solid var(--semantic-info);font-size:calc(var(--fs-body) * var(--wm-panel-effective-scale, 1));line-height:1.4;',
      }, card.assessment));
    } else if (card.score >= 60 && this.assessmentHandler && hasPremiumAccess()) {
      children.push(h('div', {
        style: 'padding:4px;font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));opacity:0.4;font-style:italic;',
      }, t('components.correlation.analyzing')));
    }

    if (card.location) {
      const mapBtn = h('button', {
        style: 'margin-top:4px;padding:3px 8px;font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));border:1px solid var(--border-strong);border-radius:var(--radius-sm);background:transparent;color:inherit;cursor:pointer;',
      }, t('components.correlation.viewOnMap'));
      mapBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.navigateToMap(card.location!.lat, card.location!.lon);
      });
      children.push(mapBtn);
    }

    replaceChildren(el, ...children);
  }
}
