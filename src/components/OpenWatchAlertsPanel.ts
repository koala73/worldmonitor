import { Panel } from './Panel';
import { t } from '@/services/i18n';
import { joinSafeHtml, safeHtml, safeUrlAttr, type SafeHtml } from '@/utils/sanitize';
import { loadFromStorage, saveToStorage } from '@/utils';
import { STORAGE_KEYS } from '@/config';
import { fetchEarthquakes } from '@/services/earthquakes';
import { fetchCrypto } from '@/services/market';
import { getEcbFxRatesData } from '@/services/economic';
import { fetchServiceStatuses } from '@/services/infrastructure';
import { buildOpenWatchSignalInput } from '@/services/openwatch-signal-adapter';
import {
  evaluateOpenWatchSignals,
  mergeOpenWatchSignalEvents,
  normalizeOpenWatchRules,
  normalizeOpenWatchSignalDetails,
  type OpenWatchSignalDetail,
  type OpenWatchSignalEvent,
  type OpenWatchSignalInput,
  type OpenWatchSignalRuleId,
  type OpenWatchSignalRules,
  type OpenWatchSignalSeverity,
} from '@/services/openwatch-signals';
import type { NewsItem } from '@/types';

/**
 * OpenWatch alerts panel.
 *
 * Evaluates the local threshold rules in `openwatch-signals.ts` over five
 * existing feeds and keeps the resulting events in this browser. There is no
 * backend: the panel adds no endpoint, seed, or proto, and it must not create
 * the impression that alerts sync between devices.
 *
 * The evaluator is fed by `openwatch-signal-adapter.ts` so this file holds only
 * panel behaviour: fetching, persistence, and rendering.
 */

/** Persisted events, matching `mergeOpenWatchSignalEvents`' default cap. */
const MAX_EVENTS = 300;
/** Rendered rows. The rest stay persisted and become visible as older ones age out. */
const MAX_RENDERED_EVENTS = 50;

const SEVERITIES: readonly OpenWatchSignalSeverity[] = ['critical', 'high', 'info'];
const RULE_IDS: readonly OpenWatchSignalRuleId[] = ['earthquake', 'crypto', 'fx', 'service', 'news'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSeverity(value: unknown): value is OpenWatchSignalSeverity {
  return value === 'critical' || value === 'high' || value === 'info';
}

function isRuleId(value: unknown): value is OpenWatchSignalRuleId {
  return RULE_IDS.includes(value as OpenWatchSignalRuleId);
}

/**
 * Read persisted events, dropping anything that is not a complete event.
 *
 * Storage is user-editable and survives version changes, so a half-written or
 * hand-edited array must not throw on load and blank the panel. The rules and
 * severities are validated against the current unions: an event from a rule
 * that no longer exists would render a label this build cannot translate.
 */
function loadStoredEvents(): OpenWatchSignalEvent[] {
  const stored = loadFromStorage<unknown>(STORAGE_KEYS.openWatchEvents, null);
  if (!Array.isArray(stored)) return [];

  const events: OpenWatchSignalEvent[] = [];
  for (const entry of stored) {
    if (!isRecord(entry)) continue;
    const key = entry.key;
    const ruleId = entry.ruleId;
    const severity = entry.severity;
    const source = entry.source;
    const text = entry.text;
    const timestamp = entry.timestamp;
    if (typeof key !== 'string' || key.length === 0) continue;
    if (!isRuleId(ruleId) || !isSeverity(severity)) continue;
    if (typeof source !== 'string' || typeof text !== 'string') continue;
    if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) continue;

    const url = typeof entry.url === 'string' && entry.url.trim().length > 0
      ? entry.url.trim()
      : undefined;
    const details = normalizeOpenWatchSignalDetails(entry.details);

    events.push({
      key,
      ruleId,
      severity,
      source,
      text,
      timestamp,
      ...(url ? { url } : {}),
      ...(details.length > 0 ? { details } : {}),
      read: entry.read === true,
    });
    if (events.length >= MAX_EVENTS) break;
  }
  return events;
}

function loadStoredRules(): OpenWatchSignalRules {
  return normalizeOpenWatchRules(loadFromStorage<unknown>(STORAGE_KEYS.openWatchRules, null));
}

function formatEventTime(timestamp: number): string {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return '';
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export class OpenWatchAlertsPanel extends Panel {
  private readonly getNews: () => NewsItem[];
  private rules: OpenWatchSignalRules;
  private events: OpenWatchSignalEvent[];
  /** Last adapted snapshot, so a settings change re-evaluates without refetching. */
  private lastInput: OpenWatchSignalInput | null = null;
  private inFlight = false;
  private _hasData = false;
  /** `<details>` open state, kept across re-renders so a rule edit does not collapse the form. */
  private rulesOpen = false;
  /** Event keys whose detail row is expanded; re-renders replace the DOM. */
  private readonly openEventDetails = new Set<string>();

  constructor(getNews: () => NewsItem[]) {
    super({
      id: 'openwatch-alerts',
      title: t('panels.openwatchAlerts'),
      className: 'openwatch-alerts-panel',
    });

    this.getNews = getNews;
    this.rules = loadStoredRules();
    this.events = loadStoredEvents();

    this.content.addEventListener('click', (event) => this.handleClick(event));
    this.content.addEventListener('change', (event) => this.handleChange(event));
    // `toggle` does not bubble, so listen in the capture phase. Recording the
    // state here keeps both the rules form and an expanded event row open when
    // a rule change re-renders the body.
    this.content.addEventListener('toggle', (event) => {
      const target = event.target;
      if (!(target instanceof HTMLDetailsElement)) return;
      if (target.classList.contains('openwatch-rules')) {
        this.rulesOpen = target.open;
        return;
      }
      const eventKey = target.dataset.eventKey;
      if (!target.classList.contains('openwatch-event-details') || !eventKey) return;
      // Re-renders recreate every row, so the open rows live here, keyed by the
      // event's stable dedupe key rather than by DOM position.
      if (target.open) this.openEventDetails.add(eventKey);
      else this.openEventDetails.delete(eventKey);
    }, true);

    // Persisted events are real data: show them immediately instead of a
    // loading radar, and let the fetch merge on top of them.
    if (this.events.length > 0) {
      this._hasData = true;
      this.render();
    }
  }

  /**
   * Fetch every feed at once and merge the resulting signals.
   *
   * `Promise.allSettled` is the point: a dead crypto feed must not hide an
   * earthquake, and a rejected request is simply absent from the snapshot.
   * Only when nothing usable came back does the panel report a failure — and
   * never over content it already rendered.
   */
  public async fetchData(): Promise<void> {
    if (this.inFlight) return;
    this.inFlight = true;
    try {
      const [earthquakes, crypto, fx, services] = await Promise.allSettled([
        fetchEarthquakes(),
        fetchCrypto(),
        getEcbFxRatesData(),
        fetchServiceStatuses(),
      ]);
      if (!this.element?.isConnected) return;

      const earthquakeRows = earthquakes.status === 'fulfilled' ? earthquakes.value : [];
      const cryptoRows = crypto.status === 'fulfilled' ? crypto.value : [];
      const fxRows = fx.status === 'fulfilled' ? fx.value.rates : [];
      const serviceRows = services.status === 'fulfilled' ? services.value.services : [];
      const newsRows = this.newsItems();

      const results = [earthquakes, crypto, fx, services];
      const hasAnyRows = earthquakeRows.length > 0
        || cryptoRows.length > 0
        || fxRows.length > 0
        || serviceRows.length > 0
        || newsRows.length > 0;
      const someSourceFailed = results.some((result) => result.status === 'rejected');

      if (!hasAnyRows && someSourceFailed) {
        // Every source that answered returned nothing and at least one did not
        // answer at all. That is an outage, not an empty feed.
        if (!this._hasData) {
          this.showError(t('components.openwatchAlerts.loadError'), () => void this.fetchData());
        }
        return;
      }

      this.lastInput = buildOpenWatchSignalInput({
        earthquakes: earthquakeRows,
        crypto: cryptoRows,
        fx: fxRows,
        services: serviceRows,
        news: newsRows,
      });
      this.evaluateAndRender();
      this._hasData = true;
    } catch (err) {
      if (this.isAbortError(err)) return;
      if (!this.element?.isConnected) return;
      if (!this._hasData) {
        this.showError(t('components.openwatchAlerts.loadError'), () => void this.fetchData());
      }
    } finally {
      this.inFlight = false;
    }
  }

  private newsItems(): readonly NewsItem[] {
    try {
      const items = this.getNews();
      return Array.isArray(items) ? items : [];
    } catch {
      return [];
    }
  }

  /** Re-run the rules over the retained snapshot and persist the merged list. */
  private evaluateAndRender(): void {
    const evaluated = evaluateOpenWatchSignals(this.lastInput ?? {}, this.rules);
    this.events = mergeOpenWatchSignalEvents(this.events, evaluated, MAX_EVENTS);
    saveToStorage(STORAGE_KEYS.openWatchEvents, this.events);
    this.render();
  }

  private render(): void {
    this.setSafeContent(this.renderBody());
  }

  private handleClick(event: Event): void {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (!target.closest('[data-action="mark-all-read"]')) return;
    if (this.events.every((entry) => entry.read)) return;

    this.events = this.events.map((entry) => (entry.read ? entry : { ...entry, read: true }));
    saveToStorage(STORAGE_KEYS.openWatchEvents, this.events);
    this.setSafeContentImmediate(this.renderBody());
  }

  private handleChange(event: Event): void {
    const target = event.target;
    if (!(target instanceof HTMLInputElement)) return;

    const ruleId = target.dataset.rule;
    if (isRuleId(ruleId)) {
      this.applyRules({ ...this.rules, ...this.toggleFor(ruleId, target.checked) });
      return;
    }

    const thresholdRule = target.dataset.ruleThreshold;
    const value = Number.parseFloat(target.value);
    // normalizeOpenWatchRules() rejects non-positive and non-finite values,
    // but an invalid input would still be persisted as the default. Leave the
    // stored rule untouched so the field snaps back on the next render.
    const validThreshold = Number.isFinite(value) && value > 0;
    if (thresholdRule === 'earthquake') {
      if (!validThreshold) return;
      this.applyRules({ ...this.rules, earthquake: { ...this.rules.earthquake, minMagnitude: value } });
      return;
    }
    if (thresholdRule === 'crypto') {
      if (!validThreshold) return;
      this.applyRules({ ...this.rules, crypto: { ...this.rules.crypto, minPercent: value } });
      return;
    }
    if (thresholdRule === 'fx') {
      if (!validThreshold) return;
      this.applyRules({ ...this.rules, fx: { ...this.rules.fx, minPercent: value } });
      return;
    }

    if (target.dataset.ruleKeywords === 'news') {
      this.applyRules({ ...this.rules, news: { ...this.rules.news, keywords: target.value } });
    }
  }

  private toggleFor(
    ruleId: OpenWatchSignalRuleId,
    enabled: boolean,
  ): Partial<OpenWatchSignalRules> {
    switch (ruleId) {
      case 'earthquake':
        return { earthquake: { ...this.rules.earthquake, enabled } };
      case 'crypto':
        return { crypto: { ...this.rules.crypto, enabled } };
      case 'fx':
        return { fx: { ...this.rules.fx, enabled } };
      case 'service':
        return { service: { ...this.rules.service, enabled } };
      case 'news':
        return { news: { ...this.rules.news, enabled } };
    }
  }

  /**
   * Persist and apply a rule change, then re-evaluate the retained snapshot.
   *
   * A threshold change must be visible in the event list immediately: waiting
   * for the next five-minute tick would make the control look broken.
   */
  private applyRules(next: unknown): void {
    this.rules = normalizeOpenWatchRules(next);
    saveToStorage(STORAGE_KEYS.openWatchRules, this.rules);
    const evaluated = evaluateOpenWatchSignals(this.lastInput ?? {}, this.rules);
    this.events = mergeOpenWatchSignalEvents(this.events, evaluated, MAX_EVENTS);
    saveToStorage(STORAGE_KEYS.openWatchEvents, this.events);
    this.setSafeContentImmediate(this.renderBody());
  }

  private renderBody(): SafeHtml {
    return safeHtml`<div class="openwatch">${this.renderSummary()}${this.renderRules()}${this.renderEvents()}</div>`;
  }

  private renderSummary(): SafeHtml {
    const unread = this.events.filter((entry) => !entry.read);
    if (this.events.length === 0) return safeHtml``;

    const counts: Record<OpenWatchSignalSeverity, number> = { critical: 0, high: 0, info: 0 };
    for (const entry of unread) counts[entry.severity] += 1;

    const chips = SEVERITIES.map((severity) => safeHtml`<span class="openwatch-chip openwatch-severity-${severity}">${t(`components.openwatchAlerts.severity.${severity}`)} ${counts[severity]}</span>`);
    const markAllRead = unread.length > 0
      ? safeHtml`<button type="button" class="openwatch-action" data-action="mark-all-read" aria-label="${t('components.openwatchAlerts.markAllRead')}">${t('components.openwatchAlerts.markAllRead')}</button>`
      : safeHtml``;

    return safeHtml`<div class="openwatch-summary">
      ${joinSafeHtml(chips)}
      <span class="openwatch-unread">${t('components.openwatchAlerts.unreadCount', { unread: unread.length })}</span>
      ${markAllRead}
    </div>`;
  }

  private renderRules(): SafeHtml {
    const open = this.rulesOpen ? safeHtml` open` : safeHtml``;
    return safeHtml`<details class="openwatch-rules"${open}>
      <summary>${t('components.openwatchAlerts.rules')}</summary>
      ${this.renderRuleRow('earthquake', this.rules.earthquake.enabled, t('components.openwatchAlerts.earthquake'), safeHtml`
        <label class="openwatch-rule-field">
          <span>${t('components.openwatchAlerts.minMagnitude')}</span>
          <input type="number" min="0" step="0.1" inputmode="decimal" data-rule-threshold="earthquake" value="${this.rules.earthquake.minMagnitude}" aria-label="${`${t('components.openwatchAlerts.earthquake')} — ${t('components.openwatchAlerts.minMagnitude')}`}">
        </label>`)}
      ${this.renderRuleRow('crypto', this.rules.crypto.enabled, t('components.openwatchAlerts.crypto'), safeHtml`
        <label class="openwatch-rule-field">
          <span>${t('components.openwatchAlerts.minPercent')}</span>
          <input type="number" min="0" step="0.1" inputmode="decimal" data-rule-threshold="crypto" value="${this.rules.crypto.minPercent}" aria-label="${`${t('components.openwatchAlerts.crypto')} — ${t('components.openwatchAlerts.minPercent')}`}">
        </label>`)}
      ${this.renderRuleRow('fx', this.rules.fx.enabled, t('components.openwatchAlerts.fx'), safeHtml`
        <label class="openwatch-rule-field">
          <span>${t('components.openwatchAlerts.minPercent')}</span>
          <input type="number" min="0" step="0.1" inputmode="decimal" data-rule-threshold="fx" value="${this.rules.fx.minPercent}" aria-label="${`${t('components.openwatchAlerts.fx')} — ${t('components.openwatchAlerts.minPercent')}`}">
        </label>`)}
      ${this.renderRuleRow('service', this.rules.service.enabled, t('components.openwatchAlerts.service'), safeHtml``)}
      ${this.renderRuleRow('news', this.rules.news.enabled, t('components.openwatchAlerts.news'), safeHtml`
        <label class="openwatch-rule-field">
          <span>${t('components.openwatchAlerts.keywords')}</span>
          <input type="text" data-rule-keywords="news" value="${this.rules.news.keywords.join(', ')}" placeholder="${t('components.openwatchAlerts.keywordsPlaceholder')}" aria-label="${t('components.openwatchAlerts.keywords')}">
        </label>`)}
    </details>`;
  }

  private renderRuleRow(
    ruleId: OpenWatchSignalRuleId,
    enabled: boolean,
    label: string,
    field: SafeHtml,
  ): SafeHtml {
    const checked = enabled ? safeHtml` checked` : safeHtml``;
    return safeHtml`<div class="openwatch-rule">
      <label class="openwatch-rule-toggle">
        <input type="checkbox" data-rule="${ruleId}"${checked} aria-label="${label}">
        <span>${label}</span>
      </label>
      ${field}
    </div>`;
  }

  private renderEvents(): SafeHtml {
    if (this.events.length === 0) {
      return safeHtml`<div class="openwatch-empty">${t('components.openwatchAlerts.empty')}</div>`;
    }

    // Unread first, newest first inside each group. The list is capped AFTER
    // sorting so an unread alert is never pushed out by read history.
    const ordered = [...this.events].sort((left, right) => {
      if (left.read !== right.read) return left.read ? 1 : -1;
      if (left.timestamp !== right.timestamp) return right.timestamp - left.timestamp;
      return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
    });

    const rows = ordered
      .slice(0, MAX_RENDERED_EVENTS)
      .map((entry) => this.renderEvent(entry));

    return safeHtml`<ul class="openwatch-events">${joinSafeHtml(rows)}</ul>`;
  }

  private renderEvent(entry: OpenWatchSignalEvent): SafeHtml {
    const severityLabel = t(`components.openwatchAlerts.severity.${entry.severity}`);
    const when = formatEventTime(entry.timestamp);
    const readLabel = entry.read
      ? t('components.openwatchAlerts.readLabel')
      : t('components.openwatchAlerts.unreadLabel');
    const label = [severityLabel, entry.text, entry.source, when, readLabel]
      .filter((part) => part.length > 0)
      .join('. ');

    const safeUrl = entry.url ? safeUrlAttr(entry.url) : null;
    const text = safeUrl && safeUrl.toString().length > 0
      ? safeHtml`<a class="openwatch-event-text" href="${safeUrl}" target="_blank" rel="noopener noreferrer">${entry.text}</a>`
      : safeHtml`<span class="openwatch-event-text">${entry.text}</span>`;

    const rowClass = [
      'openwatch-event',
      `openwatch-severity-${entry.severity}`,
      entry.read ? 'openwatch-event-read' : 'openwatch-event-unread',
    ].join(' ');

    const details = entry.details && entry.details.length > 0
      ? this.renderEventDetails(entry)
      : safeHtml``;

    return safeHtml`<li class="${rowClass}" aria-label="${label}">
      <span class="openwatch-dot" aria-hidden="true"></span>
      <span class="openwatch-event-severity">${severityLabel}</span>
      ${text}
      <span class="openwatch-event-meta">${entry.source}${when.length > 0 ? ` · ${when}` : ''}</span>
      ${details}
    </li>`;
  }

  /**
   * Native `<details>` row for the feed fields the event was built from.
   *
   * The `open` attribute comes from `openEventDetails`, because `setSafeContent`
   * rebuilds the list on every rule change and the browser's own open state
   * dies with the replaced node. Values are feed text and are escaped by
   * `safeHtml`; only the labels are translated.
   */
  private renderEventDetails(entry: OpenWatchSignalEvent): SafeHtml {
    const open = this.openEventDetails.has(entry.key) ? safeHtml` open` : safeHtml``;
    const rows = (entry.details ?? []).map((detail: OpenWatchSignalDetail) => safeHtml`<div class="openwatch-detail">
      <dt>${t(`components.openwatchAlerts.detailLabels.${detail.key}`)}</dt>
      <dd>${detail.value}</dd>
    </div>`);

    return safeHtml`<details class="openwatch-event-details" data-event-key="${entry.key}"${open}>
      <summary>${t('components.openwatchAlerts.details')}</summary>
      <dl class="openwatch-details">${joinSafeHtml(rows)}</dl>
    </details>`;
  }
}
