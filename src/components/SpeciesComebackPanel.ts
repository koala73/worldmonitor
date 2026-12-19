/**
 * SpeciesComebackPanel -- renders species conservation success story cards
 * with photos, D3 sparklines showing population recovery trends, IUCN
 * category badges, and source citations.
 *
 * Extends Panel base class. Sparklines use warm green area fills with
 * smooth monotone curves matching the ProgressChartsPanel pattern.
 */

import { Panel } from './Panel';
import { extent, max } from 'd3-array';
import { scaleLinear } from 'd3-scale';
import { select } from 'd3-selection';
import { area as d3Area, curveMonotoneX, line as d3Line } from 'd3-shape';
import type { SpeciesRecovery } from '@/services/conservation-data';
import { getCSSColor } from '@/utils';
import { replaceChildren } from '@/utils/dom-utils';
import { t, getLocale } from '@/services/i18n';

const SPARKLINE_MARGIN = { top: 4, right: 8, bottom: 16, left: 8 };
const SPARKLINE_HEIGHT = 50;
const SPARKLINE_MIN_WIDTH = 200;
const SPARKLINE_DEFAULT_WIDTH = 280;

let _numFmtLocale = '';
let _numFmt: Intl.NumberFormat = new Intl.NumberFormat('en-US');

function getNumberFormat(): Intl.NumberFormat {
  const locale = getLocale();
  if (locale !== _numFmtLocale) {
    _numFmtLocale = locale;
    _numFmt = new Intl.NumberFormat(locale);
  }
  return _numFmt;
}

/** SVG placeholder for broken images -- nature leaf icon on soft green bg */
const FALLBACK_IMAGE_SVG = 'data:image/svg+xml,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300" fill="#6B8F5E">' +
  '<rect width="400" height="300" fill="#f0f4ed"/>' +
  '<text x="200" y="160" text-anchor="middle" font-size="64">&#x1F33F;</text>' +
  '</svg>',
);

export class SpeciesComebackPanel extends Panel {
  private sparklines: Array<{
    container: HTMLDivElement;
    data: Array<{ year: number; value: number }>;
    width: number;
  }> = [];
  private chartResize: ResizeObserver | null = null;

  constructor() {
    super({ id: 'species', title: 'Conservation Wins', trackActivity: false, infoTooltip: t('components.conservationWins.infoTooltip') });
    if (typeof ResizeObserver !== 'undefined') {
      this.chartResize = new ResizeObserver(() => this.refitSparklines());
      this.chartResize.observe(this.content);
    }
  }

  /**
   * Set species data and render all cards.
   */
  public setData(species: SpeciesRecovery[]): void {
    // Clear existing content
    this.sparklines = [];
    replaceChildren(this.content);

    // Empty state
    if (species.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'species-empty';
      empty.textContent = 'No conservation data available';
      this.content.appendChild(empty);
      return;
    }

    // Card grid container
    const grid = document.createElement('div');
    grid.className = 'species-grid';

    for (const entry of species) {
      const card = this.createCard(entry);
      grid.appendChild(card);
    }

    this.content.appendChild(grid);
  }

  /**
   * Create a single species card element.
   */
  private createCard(entry: SpeciesRecovery): HTMLElement {
    const card = document.createElement('div');
    card.className = 'species-card';

    // 1. Photo section
    card.appendChild(this.createPhotoSection(entry));

    // 2. Info section
    card.appendChild(this.createInfoSection(entry));

    // 3. Sparkline section
    const sparklineDiv = document.createElement('div');
    sparklineDiv.className = 'species-sparkline';
    card.appendChild(sparklineDiv);

    // Render sparkline after card is in DOM (needs measurable width)
    // Use a microtask so the card is attached before we draw
    const target = { container: sparklineDiv, data: entry.populationData, width: 0 };
    this.sparklines.push(target);
    queueMicrotask(() => {
      if (!sparklineDiv.isConnected) return;
      const color = getCSSColor('--green') || '#6B8F5E';
      const measured = this.measureSparklineWidth(sparklineDiv);
      target.width = measured;
      this.renderSparkline(sparklineDiv, entry.populationData, color, measured);
    });

    // 4. Summary section
    card.appendChild(this.createSummarySection(entry));

    return card;
  }

  /**
   * Create the photo section with lazy loading and error fallback.
   */
  private createPhotoSection(entry: SpeciesRecovery): HTMLElement {
    const photoDiv = document.createElement('div');
    photoDiv.className = 'species-photo';

    const img = document.createElement('img');
    img.src = entry.photoUrl;
    img.alt = entry.commonName;
    img.loading = 'lazy';
    img.onerror = () => {
      img.onerror = null; // prevent infinite loop
      img.src = FALLBACK_IMAGE_SVG;
    };

    photoDiv.appendChild(img);
    return photoDiv;
  }

  /**
   * Create the info section with name, badges, and region.
   */
  private createInfoSection(entry: SpeciesRecovery): HTMLElement {
    const infoDiv = document.createElement('div');
    infoDiv.className = 'species-info';

    const name = document.createElement('h4');
    name.className = 'species-name';
    name.textContent = entry.commonName;
    infoDiv.appendChild(name);

    const scientific = document.createElement('span');
    scientific.className = 'species-scientific';
    scientific.style.fontStyle = 'italic';
    scientific.textContent = entry.scientificName;
    infoDiv.appendChild(scientific);

    // Badges
    const badgesDiv = document.createElement('div');
    badgesDiv.className = 'species-badges';

    const recoveryBadge = document.createElement('span');
    recoveryBadge.className = `species-badge badge-${entry.recoveryStatus}`;
    recoveryBadge.textContent = entry.recoveryStatus.charAt(0).toUpperCase() + entry.recoveryStatus.slice(1);
    badgesDiv.appendChild(recoveryBadge);

    const iucnBadge = document.createElement('span');
    iucnBadge.className = 'species-badge badge-iucn';
    iucnBadge.textContent = entry.iucnCategory;
    badgesDiv.appendChild(iucnBadge);

    infoDiv.appendChild(badgesDiv);

    const region = document.createElement('span');
    region.className = 'species-region';
    region.textContent = entry.region;
    infoDiv.appendChild(region);

    return infoDiv;
  }

  /**
   * Create the summary section with narrative and source citation.
   */
  private createSummarySection(entry: SpeciesRecovery): HTMLElement {
    const summaryDiv = document.createElement('div');
    summaryDiv.className = 'species-summary';

    const text = document.createElement('p');
    text.textContent = entry.summaryText;
    summaryDiv.appendChild(text);

    const cite = document.createElement('cite');
    cite.className = 'species-source';
    cite.textContent = entry.source;
    summaryDiv.appendChild(cite);

    return summaryDiv;
  }

  private measureInnerWidth(container: HTMLDivElement): number {
    const rectWidth = container.getBoundingClientRect().width;
    if (rectWidth <= 0) return 0;
    const style = typeof getComputedStyle === 'function' ? getComputedStyle(container) : null;
    const horizontalInset = style
      ? (parseFloat(style.paddingLeft) || 0)
        + (parseFloat(style.paddingRight) || 0)
        + (parseFloat(style.borderLeftWidth) || 0)
        + (parseFloat(style.borderRightWidth) || 0)
      : 0;
    return Math.floor(rectWidth - horizontalInset);
  }

  private measureSparklineWidth(container: HTMLDivElement): number {
    const measured = this.measureInnerWidth(container);
    if (measured > 0) return Math.max(SPARKLINE_MIN_WIDTH, measured);
    return SPARKLINE_DEFAULT_WIDTH;
  }

  private refitSparklines(): void {
    if (this.sparklines.length === 0) return;
    const color = getCSSColor('--green') || '#6B8F5E';
    for (const target of this.sparklines) {
      if (!target.container.isConnected) continue;
      const measured = this.measureInnerWidth(target.container);
      if (measured <= 0) continue;
      const nextWidth = Math.max(SPARKLINE_MIN_WIDTH, measured);
      if (Math.abs(nextWidth - target.width) < 2) continue;
      target.width = nextWidth;
      this.renderSparkline(target.container, target.data, color, nextWidth);
    }
  }

  /**
   * Render a D3 area + line sparkline showing population recovery trend.
   * Sizes its viewBox to the measured container width so it fills the card
   * without letterboxing while keeping labels at 1:1 scale.
   */
  private renderSparkline(
    container: HTMLDivElement,
    data: Array<{ year: number; value: number }>,
    color: string,
    viewBoxWidth = SPARKLINE_DEFAULT_WIDTH,
  ): void {
    if (data.length < 2) return;

    replaceChildren(container);

    const width = viewBoxWidth - SPARKLINE_MARGIN.left - SPARKLINE_MARGIN.right;
    const height = SPARKLINE_HEIGHT;
    const totalHeight = height + SPARKLINE_MARGIN.top + SPARKLINE_MARGIN.bottom;

    const svg = select(container)
      .append('svg')
      .attr('width', '100%')
      .attr('height', totalHeight)
      .attr('viewBox', `0 0 ${viewBoxWidth} ${totalHeight}`)
      .attr('preserveAspectRatio', 'xMidYMid meet')
      .style('display', 'block');

    const g = svg.append('g')
      .attr('transform', `translate(${SPARKLINE_MARGIN.left},${SPARKLINE_MARGIN.top})`);

    // Scales
    const xExtent = extent(data, d => d.year) as [number, number];
    const yMax = max(data, d => d.value) as number;
    const yPadding = yMax * 0.1;

    const x = scaleLinear()
      .domain(xExtent)
      .range([0, width]);

    const y = scaleLinear()
      .domain([0, yMax + yPadding])
      .range([height, 0]);

    // Area generator with smooth curve
    const area = d3Area<{ year: number; value: number }>()
      .x(d => x(d.year))
      .y0(height)
      .y1(d => y(d.value))
      .curve(curveMonotoneX);

    // Line generator for top edge
    const line = d3Line<{ year: number; value: number }>()
      .x(d => x(d.year))
      .y(d => y(d.value))
      .curve(curveMonotoneX);

    // Filled area
    g.append('path')
      .datum(data)
      .attr('d', area)
      .attr('fill', color)
      .attr('opacity', 0.2);

    // Stroke line
    g.append('path')
      .datum(data)
      .attr('d', line)
      .attr('fill', 'none')
      .attr('stroke', color)
      .attr('stroke-width', 1.5);

    // Start label (first data point)
    const first = data[0]!;
    g.append('text')
      .attr('x', x(first.year))
      .attr('y', height + SPARKLINE_MARGIN.bottom - 2)
      .attr('text-anchor', 'start')
      .style('font-size', 'calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1))')
      .attr('fill', 'var(--text-dim, #999)')
      .text(`${first.year}: ${getNumberFormat().format(first.value)}`);

    // End label (last data point)
    const last = data[data.length - 1]!;
    g.append('text')
      .attr('x', x(last.year))
      .attr('y', height + SPARKLINE_MARGIN.bottom - 2)
      .attr('text-anchor', 'end')
      .style('font-size', 'calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1))')
      .attr('fill', 'var(--text-dim, #999)')
      .text(`${last.year}: ${getNumberFormat().format(last.value)}`);
  }

  /**
   * Clean up and call parent destroy.
   */
  public destroy(): void {
    this.chartResize?.disconnect();
    this.chartResize = null;
    this.sparklines = [];
    super.destroy();
  }
}
