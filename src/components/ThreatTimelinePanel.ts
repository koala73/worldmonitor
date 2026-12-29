import { max } from 'd3-array';
import { scaleBand, scaleLinear } from 'd3-scale';
import { stack } from 'd3-shape';
import { Panel } from './Panel';
import { fetchServerInsights, getServerInsights, type ServerInsights } from '@/services/insights-loader';
import { setTrustedHtml, trustedHtml } from '@/utils/dom-utils';
import { escapeHtml, sanitizeUrl, unsafeRawHtml } from '@/utils/sanitize';
import type { ClusteredEvent } from '@/types';
import {
  THREAT_LEVELS,
  THREAT_LEVEL_COLORS,
  THREAT_LEVEL_LABELS,
  buildThreatTimelineState,
  buildThreatTimelineStateFromHistory,
  countHighSeverityDays,
  describeThreatTimelineTrend,
  normalizeClusterStories,
  normalizeServerInsightStories,
  type ThreatTimelineDay,
  type ThreatTimelineGroup,
  type ThreatTimelineItem,
  type ThreatTimelineState,
  type TimelineThreatLevel,
} from './threat-timeline-utils';

// Info is the classifier's no-threat default, not a severity: it moves with
// news volume rather than threat, and at ~45% of stories it flattened the
// levels that matter. The chart and legend show threat levels only.
const CHART_LEVELS = THREAT_LEVELS.filter(level => level !== 'info');
const STACK_LEVELS = [...CHART_LEVELS].reverse() as TimelineThreatLevel[];
const CHART_MIN_WIDTH = 240;
const CHART_DEFAULT_WIDTH = 360;
const CHART_HEIGHT = 150;
const CHART_MAX_BAR_WIDTH = 44;
const CHART_WRAP_HORIZONTAL_INSET = 12;
const CONTENT_TO_CHART_INSET = 30;

interface StackRow {
  key: string;
  label: string;
  critical: number;
  high: number;
  medium: number;
  low: number;
  info: number;
}

export class ThreatTimelinePanel extends Panel {
  private lastClusters: ClusteredEvent[] = [];
  private lastChartDays: ThreatTimelineDay[] | null = null;
  private lastChartWidth = 0;
  private chartResize: ResizeObserver | null = null;

  constructor() {
    super({
      id: 'threat-timeline',
      title: 'Threat Timeline',
      showCount: false,
      infoTooltip: 'Stories per day by threat level (critical to low) over the last seven days, each counted once on the day it first appeared. Unclassified (info) stories are not charted. The list shows the current top stories.',
    });

    if (typeof ResizeObserver !== 'undefined') {
      this.chartResize = new ResizeObserver(() => this.refitChart());
      this.chartResize.observe(this.content);
    }

    this.renderEmpty('Waiting for intelligence insight data.');
  }

  public override destroy(): void {
    this.chartResize?.disconnect();
    this.chartResize = null;
    super.destroy();
  }

  public async refresh(fallbackClusters?: ClusteredEvent[]): Promise<void> {
    if (fallbackClusters) {
      this.lastClusters = fallbackClusters;
    }

    try {
      const serverInsights = getServerInsights() ?? await fetchServerInsights();
      if (serverInsights) {
        this.updateFromServerInsights(serverInsights);
        return;
      }
    } catch (err) {
      console.warn('[ThreatTimeline] insight refresh failed, falling back to clusters:', err);
    }

    this.updateFromClusters(this.lastClusters, 'degraded', 'Server insight snapshot unavailable');
  }

  public updateFromServerInsights(insights: ServerInsights): void {
    const items = normalizeServerInsightStories(insights);
    const options = {
      status: insights.status,
      statusMessage: insights.status === 'degraded' ? 'Server insight snapshot degraded' : '',
    };
    // Payloads seeded before the history existed fall back to binning the
    // top stories, which only ever fills the current day.
    const state = buildThreatTimelineStateFromHistory(insights.threatTimeline, items, options)
      ?? buildThreatTimelineState(items, options);
    this.renderState(state, 'Insights snapshot');
  }

  public updateFromClusters(
    clusters: ClusteredEvent[],
    status: 'ok' | 'degraded' = 'ok',
    statusMessage = '',
  ): void {
    this.lastClusters = clusters;
    const items = normalizeClusterStories(clusters);
    const state = buildThreatTimelineState(items, { status, statusMessage });
    this.renderState(state, status === 'ok' ? 'Live clusters' : 'Cluster fallback');
  }

  private renderState(state: ThreatTimelineState, sourceLabel: string): void {
    this.setCount(state.items.length);
    if (!state.hasData) {
      const message = state.status === 'degraded'
        ? 'No recent threat metadata available from the intelligence snapshot.'
        : 'No recent threat metadata in the last 7 days.';
      this.renderEmpty(message, state.degradedReasons);
      return;
    }

    const highSeverityCount = state.totals.critical + state.totals.high;
    const highSeverityDays = countHighSeverityDays(state);
    const trend = describeThreatTimelineTrend(state.days);
    const total = state.items.length;
    const chartWidth = this.measureChartWidth();
    this.lastChartDays = state.days;
    this.lastChartWidth = chartWidth;
    const chart = this.renderChart(state.days, chartWidth);
    const groups = this.renderGroups(state.groups);
    const degradation = state.degradedReasons.length > 0
      ? `<div class="threat-timeline-note">${escapeHtml(state.degradedReasons.join(' | '))}</div>`
      : '';

    this.setDataBadge(state.status === 'ok' ? 'live' : 'cached', state.status === 'ok' ? sourceLabel : 'degraded');
    this.setSafeContent(unsafeRawHtml(`
      <div class="threat-timeline-panel">
        <div class="threat-timeline-summary">
          <div class="threat-timeline-stat panel-stat">
            <span class="threat-timeline-stat-value panel-stat-value">${highSeverityCount}</span>
            <span class="threat-timeline-stat-label panel-stat-label">Critical / high</span>
          </div>
          <div class="threat-timeline-stat panel-stat">
            <span class="threat-timeline-stat-value panel-stat-value">${highSeverityDays}</span>
            <span class="threat-timeline-stat-label panel-stat-label">Active days</span>
          </div>
          <div class="threat-timeline-trend ${trend.className}">
            <span class="threat-timeline-trend-label">${escapeHtml(trend.label)}</span>
            <span class="threat-timeline-trend-copy">${escapeHtml(trend.copy)}</span>
          </div>
        </div>
        ${chart}
        <div class="threat-timeline-legend">${CHART_LEVELS.map(level => `
          <span class="threat-timeline-legend-item">
            <span class="threat-timeline-swatch" style="background:${THREAT_LEVEL_COLORS[level]}"></span>
            ${THREAT_LEVEL_LABELS[level]} <strong>${state.totals[level]}</strong>
          </span>
        `).join('')}</div>
        ${state.historyStoryCount !== undefined ? '<div class="threat-timeline-groups-title">Top stories now</div>' : ''}
        <div class="threat-timeline-groups" aria-label="Current top stories grouped by threat level">
          ${groups}
        </div>
        <div class="threat-timeline-footer">${escapeHtml(this.footerCopy(state, total, sourceLabel))}</div>
        ${degradation}
      </div>
      ${this.renderStyles()}
    `, 'legacy Panel.setContent() migration'), () => {
      // A resize during Panel's 150ms commit debounce can update lastChartWidth ahead of
      // the queued HTML; restore the committed width before refitting to the live wrap.
      this.lastChartWidth = chartWidth;
      this.refitChart();
    });
  }

  private footerCopy(state: ThreatTimelineState, total: number, sourceLabel: string): string {
    const items = `${total} top stor${total === 1 ? 'y' : 'ies'} from ${sourceLabel}`;
    if (state.historyStoryCount === undefined) return items;
    const stories = state.historyStoryCount;
    return `${stories} threat stor${stories === 1 ? 'y' : 'ies'} over 7 days · ${items}`;
  }

  private renderEmpty(message: string, reasons: string[] = []): void {
    this.lastChartDays = null;
    this.lastChartWidth = 0;
    this.setCount(0);
    this.setDataBadge('unavailable');
    const reasonHtml = reasons.length > 0
      ? `<div class="threat-timeline-note">${escapeHtml(reasons.join(' | '))}</div>`
      : '';
    this.setSafeContent(unsafeRawHtml(`
      <div class="threat-timeline-panel">
        <div class="threat-timeline-empty">
          <div class="threat-timeline-empty-title">${escapeHtml(message)}</div>
          <div class="threat-timeline-empty-copy">The panel will populate when intelligence insights include timestamped threat levels.</div>
        </div>
        ${reasonHtml}
      </div>
      ${this.renderStyles()}
    `, 'legacy Panel.setContent() migration'));
  }

  private measureChartWidth(): number {
    const wrap = this.content.querySelector<HTMLElement>('.threat-timeline-chart-wrap');
    const wrapWidth = wrap ? wrap.clientWidth - CHART_WRAP_HORIZONTAL_INSET : 0;
    if (wrapWidth > 0) return Math.max(CHART_MIN_WIDTH, Math.round(wrapWidth));
    const contentWidth = this.content.clientWidth - CONTENT_TO_CHART_INSET;
    if (contentWidth > 0) return Math.max(CHART_MIN_WIDTH, Math.round(contentWidth));
    return CHART_DEFAULT_WIDTH;
  }

  private refitChart(): void {
    if (!this.lastChartDays) return;
    const wrap = this.content.querySelector<HTMLElement>('.threat-timeline-chart-wrap');
    if (!wrap) return;
    const wrapWidth = wrap.clientWidth - CHART_WRAP_HORIZONTAL_INSET;
    if (wrapWidth <= 0) return;
    const nextWidth = Math.max(CHART_MIN_WIDTH, Math.round(wrapWidth));
    if (Math.abs(nextWidth - this.lastChartWidth) < 2) return;
    this.lastChartWidth = nextWidth;
    setTrustedHtml(
      wrap,
      trustedHtml(this.renderChartSvg(this.lastChartDays, nextWidth), 'threat-timeline SVG chart markup (escaped labels)'),
    );
  }

  private renderChart(days: ThreatTimelineDay[], chartWidth: number): string {
    return `
      <div class="threat-timeline-chart-wrap">
        ${this.renderChartSvg(days, chartWidth)}
      </div>
    `;
  }

  private renderChartSvg(days: ThreatTimelineDay[], chartWidth: number): string {
    // Size the viewBox to the drawn container width so bars span the panel and 9px labels render at 1:1.
    const width = Math.max(CHART_MIN_WIDTH, Math.round(chartWidth));
    const height = CHART_HEIGHT;
    const margin = { top: 12, right: 10, bottom: 28, left: 10 };
    const rows: StackRow[] = days.map(day => ({
      key: day.key,
      label: day.label,
      critical: day.counts.critical,
      high: day.counts.high,
      medium: day.counts.medium,
      low: day.counts.low,
      info: day.counts.info,
    }));
    const maxTotal = Math.max(1, max(days, day => CHART_LEVELS.reduce((sum, level) => sum + day.counts[level], 0)) ?? 1);
    const x = scaleBand<string>()
      .domain(days.map(day => day.key))
      .range([margin.left, width - margin.right])
      .padding(0.24);
    const barWidth = Math.min(x.bandwidth(), CHART_MAX_BAR_WIDTH);
    const barOffset = (x.bandwidth() - barWidth) / 2;
    const y = scaleLinear()
      .domain([0, maxTotal])
      .nice()
      .range([height - margin.bottom, margin.top]);
    const layers = stack<StackRow, TimelineThreatLevel>()
      .keys(STACK_LEVELS)(rows);
    const gridY = y(maxTotal);

    const bars = layers.map(layer => {
      const level = layer.key as TimelineThreatLevel;
      return layer.map((segment, index) => {
        const day = days[index];
        if (!day) return '';
        const xPos = x(day.key);
        if (xPos === undefined) return '';
        const yTop = y(segment[1]);
        const yBottom = y(segment[0]);
        const barHeight = Math.max(0, yBottom - yTop);
        if (barHeight <= 0) return '';
        const partialAttrs = day.partial ? ' opacity="0.45"' : '';
        const partialNote = day.partial ? ' (partial day)' : '';
        return `<rect x="${(xPos + barOffset).toFixed(1)}" y="${yTop.toFixed(1)}" width="${barWidth.toFixed(1)}" height="${barHeight.toFixed(1)}" style="fill:${THREAT_LEVEL_COLORS[level]}"${partialAttrs}>
          <title>${escapeHtml(day.label)} ${THREAT_LEVEL_LABELS[level]}: ${day.counts[level]}${partialNote}</title>
        </rect>`;
      }).join('');
    }).join('');

    const labels = days.map(day => {
      const xPos = x(day.key);
      if (xPos === undefined) return '';
      const centerX = (xPos + x.bandwidth() / 2).toFixed(1);
      const [month = '', dayNumber = ''] = day.label.split(' ');
      return `<text x="${centerX}" y="${height - 16}" text-anchor="middle">
        <tspan x="${centerX}" dy="0">${escapeHtml(month)}</tspan>
        <tspan x="${centerX}" dy="10">${escapeHtml(dayNumber)}</tspan>
      </text>`;
    }).join('');

    return `<svg class="threat-timeline-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="Seven-day threat level distribution">
      <line x1="${margin.left}" x2="${width - margin.right}" y1="${gridY.toFixed(1)}" y2="${gridY.toFixed(1)}" class="threat-timeline-grid" />
      <line x1="${margin.left}" x2="${width - margin.right}" y1="${(height - margin.bottom).toFixed(1)}" y2="${(height - margin.bottom).toFixed(1)}" class="threat-timeline-axis" />
      ${bars}
      <g class="threat-timeline-labels">${labels}</g>
    </svg>`;
  }

  private renderGroups(groups: ThreatTimelineGroup[]): string {
    if (groups.length === 0) {
      return '<div class="threat-timeline-empty-inline">No grouped alerts in the current window.</div>';
    }
    return groups.map(group => `
      <section class="threat-timeline-group threat-${group.level}">
        <div class="threat-timeline-group-header">
          <span class="threat-timeline-group-name">${escapeHtml(group.label)}</span>
          <span class="threat-timeline-group-count">${group.count}</span>
        </div>
        ${group.items.map(item => this.renderItem(item)).join('')}
      </section>
    `).join('');
  }

  private renderItem(item: ThreatTimelineItem): string {
    const titleCodePoints = Array.from(item.title);
    const title = escapeHtml(titleCodePoints.length > 94 ? `${titleCodePoints.slice(0, 91).join('')}...` : item.title);
    const href = sanitizeUrl(item.sourceUrl);
    const titleHtml = href
      ? `<a href="${href}" target="_blank" rel="noopener" class="threat-timeline-item-title">${title}</a>`
      : `<span class="threat-timeline-item-title">${title}</span>`;
    const source = escapeHtml(item.provenance || item.source || 'News Digest');
    const age = this.formatAge(item.timestampMs);
    const sourceCount = item.sourceCount > 1 ? `<span class="threat-timeline-source-count">${item.sourceCount} sources</span>` : '';
    return `
      <article class="threat-timeline-item">
        ${titleHtml}
        <div class="threat-timeline-item-meta">
          <span class="threat-timeline-source">${source}</span>
          ${sourceCount}
          <span>${escapeHtml(age)}</span>
        </div>
      </article>
    `;
  }

  private formatAge(timestampMs: number): string {
    const diffMs = Math.max(0, Date.now() - timestampMs);
    const minutes = Math.floor(diffMs / (60 * 1000));
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    return `${days}d ago`;
  }

  private renderStyles(): string {
    return `
      <style>
        .threat-timeline-panel { display: grid; gap: 10px; }
        .threat-timeline-summary { display: grid; grid-template-columns: 76px 76px 1fr; gap: 8px; align-items: stretch; }
        .threat-timeline-trend { border: 1px solid var(--border); background: var(--overlay-subtle); border-radius: var(--radius-sm); padding: 8px; min-width: 0; }
        .threat-timeline-trend-copy, .threat-timeline-footer, .threat-timeline-note { display: block; color: var(--text-secondary); margin-top: 4px; }
        .threat-timeline-trend-copy { font-size: calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1)); }
        .threat-timeline-footer, .threat-timeline-note { font-size: calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1)); }
        .threat-timeline-groups-title { font-size: calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1)); font-weight: var(--fw-strong); letter-spacing: var(--tracking-caps); text-transform: uppercase; color: var(--text-secondary); }
        .threat-timeline-trend { border: 0; border-left: 2px solid var(--accent); }
        .threat-timeline-trend.worsening { border-left-color: var(--threat-critical); }
        .threat-timeline-trend.easing { border-left-color: var(--semantic-low); }
        .threat-timeline-trend-label { display: block; color: var(--text-primary); font-size: calc(var(--fs-md) * var(--wm-panel-effective-scale, 1)); font-weight: var(--fw-strong); }
        .threat-timeline-chart-wrap { border: 1px solid var(--border-color); border-radius: var(--radius-sm); background: var(--overlay-subtle); padding: 6px; }
        .threat-timeline-chart { width: 100%; height: 150px; display: block; overflow: visible; }
        .threat-timeline-grid { stroke: var(--border-color); stroke-dasharray: 3 3; opacity: 0.7; }
        .threat-timeline-axis { stroke: var(--border-color); }
        .threat-timeline-labels text { fill: var(--text-secondary); font-size: calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1)); }
        .threat-timeline-legend { display: flex; flex-wrap: wrap; gap: 6px; }
        .threat-timeline-legend-item { display: inline-flex; align-items: center; gap: 4px; font-size: calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1)); color: var(--text-secondary); }
        .threat-timeline-swatch { width: 8px; height: 8px; border-radius: 50%; }
        .threat-timeline-groups { display: grid; gap: 8px; }
        .threat-timeline-group { border: 1px solid var(--border-color); border-radius: var(--radius-sm); overflow: hidden; background: var(--overlay-subtle); }
        .threat-timeline-group-header { display: flex; align-items: center; justify-content: space-between; padding: 7px 9px; border-bottom: 1px solid var(--border-color); }
        .threat-timeline-group-name { font-size: calc(var(--fs-md) * var(--wm-panel-effective-scale, 1)); font-weight: var(--fw-strong); color: var(--text-primary); text-transform: uppercase; letter-spacing: 0; }
        .threat-timeline-group-count { font-size: calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1)); color: var(--text-secondary); }
        .threat-timeline-item { padding: 8px 9px; display: grid; gap: 4px; }
        .threat-timeline-item + .threat-timeline-item { border-top: 1px solid var(--border-color); }
        .threat-timeline-item-title { color: var(--text-primary); font-size: calc(var(--fs-body) * var(--wm-panel-effective-scale, 1)); line-height: 1.35; text-decoration: none; }
        a.threat-timeline-item-title:hover { color: var(--accent); }
        .threat-timeline-item-meta { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; color: var(--text-secondary); font-size: calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1)); }
        .threat-timeline-source, .threat-timeline-source-count { border: 1px solid var(--border-color); border-radius: var(--radius-sm); padding: 1px 6px; color: var(--text-secondary); }
        .threat-critical .threat-timeline-group-header { border-left: 2px solid var(--threat-critical); }
        .threat-high .threat-timeline-group-header { border-left: 2px solid var(--threat-high); }
        .threat-medium .threat-timeline-group-header { border-left: 2px solid var(--threat-medium); }
        .threat-low .threat-timeline-group-header { border-left: 2px solid var(--semantic-low); }
        .threat-info .threat-timeline-group-header { border-left: 2px solid var(--text-muted); }
        .threat-timeline-empty, .threat-timeline-empty-inline { border: 1px dashed var(--border-color); border-radius: var(--radius-sm); padding: 14px; color: var(--text-secondary); background: var(--bg-secondary); }
        .threat-timeline-empty-title { color: var(--text-primary); font-size: calc(var(--fs-body) * var(--wm-panel-effective-scale, 1)); font-weight: var(--fw-strong); }
        .threat-timeline-empty-copy { margin-top: 5px; font-size: calc(var(--fs-body) * var(--wm-panel-effective-scale, 1)); line-height: 1.4; color: var(--text-secondary); }
        @media (max-width: 520px) {
          .threat-timeline-summary { grid-template-columns: 1fr 1fr; }
          .threat-timeline-trend { grid-column: 1 / -1; }
        }
      </style>
    `;
  }
}
