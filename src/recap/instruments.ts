import { ARCHETYPES } from './archetypes';
import { buildCopeCard, buildQuestionCard, orderedQuestions, ordinal } from './country-questions';
import { appendChildren, clearNode, el, formatInt, svgEl } from './dom';
import { buildExplorerHash, buildExplorerUrl, buildWorldMonitorLiveUrl } from './links';
import type { EvidenceCardKind, ShareCardFormat } from './share-card-renderer';
import type { ChronicleEvent, CountryTopEvent, CountryWindow2026, Recap2026Core } from './types';
import type { WorldStage } from './world-stage';

export interface InstrumentContext {
  core: Recap2026Core;
  stage: WorldStage;
  selectedWindowCode: string;
  onUserInteract: () => void;
  onSelectWindow: (code: string) => void;
  onExportCard: (format: ShareCardFormat, kind: EvidenceCardKind) => Promise<{ method: 'share' | 'download' | 'cancelled' }>;
  onExportStoryPack: () => Promise<{ method: 'share' | 'download' | 'cancelled' }>;
  onOpenInspect: () => void;
  /** Every verified story of the year, loaded on demand; null when the file could not be fetched. */
  loadChronicle: () => Promise<ChronicleEvent[] | null>;
}

/** A list longer than this gets a month heading above each month's events. */
const CHRONICLE_MONTH_HEADERS_FROM = 12;
/** A list longer than this scrolls inside its own box instead of stretching the page; up to eight rows show in full. */
const CHRONICLE_SCROLL_FROM = 8;

const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH_FULL = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

function isolateInteractive<T extends HTMLElement>(node: T, onInteract: () => void): T {
  node.dataset.interactive = 'true';
  node.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    onInteract();
  });
  node.addEventListener('click', (e) => {
    e.stopPropagation();
    onInteract();
  });
  node.addEventListener('focusin', () => onInteract());
  return node;
}

export function renderInstrument(beatIndex: number, ctx: InstrumentContext): HTMLElement {
  switch (beatIndex) {
    case 0:
      return buildBeat01YearPulse(ctx);
    case 1:
      return buildBeat02Chokepoints(ctx);
    case 2:
      return buildBeat03Decoy(ctx);
    case 3:
      return buildBeat04Hazards(ctx);
    case 4:
      return buildBeat05HumanCost(ctx);
    case 5:
      return buildBeat06Blindspot(ctx);
    case 6:
      return buildBeat07FearAndEuphoria(ctx);
    case 7:
      return buildBeat08Lift(ctx);
    default:
      return buildBeat09CountryPoster(ctx);
  }
}

/* ==========================================================================
   BEAT 01: Interactive Month-by-Month 2026 Wave + Real Headlines Per Month!
   ========================================================================== */
function buildBeat01YearPulse(ctx: InstrumentContext): HTMLElement {
  const { beat01 } = ctx.core;
  const wrap = isolateInteractive(el('div', { className: 'visual-panel' }), ctx.onUserInteract);

  // Monthly event totals for visual pulse bars
  const monthCounts = MONTH_SHORT.map((_, m) =>
    beat01.topics.reduce((sum, t) => sum + (t.monthly[m] ?? 0), 0),
  );
  const maxMonth = Math.max(1, ...monthCounts);

  let activeMonth = 2; // March (Hormuz shock) default; user taps any month Jan–Dec
  const monthHeader = el('div', { className: 'month-headline-meta' });
  const headlineList = el('div', { className: 'month-headlines', 'data-testid': 'month-headlines' });
  const barBtns: HTMLButtonElement[] = [];

  const renderMonth = (m: number) => {
    activeMonth = m;
    barBtns.forEach((b, idx) => {
      b.classList.toggle('active', idx === m);
      b.setAttribute('aria-pressed', idx === m ? 'true' : 'false');
    });

    const mPrefix = beat01.months[m] ?? '2026-03';
    const mArticles = beat01.dailyHeadlines
      .filter(([d]) => d.startsWith(mPrefix))
      .reduce((acc, [, c]) => acc + c, 0);

    clearNode(monthHeader);
    monthHeader.append(
      el('strong', { className: 'month-title' }, `${MONTH_FULL[m]} 2026`),
      el('span', { className: 'mono-pill' }, `${monthCounts[m]} verified moments · ${(mArticles / 1_000_000).toFixed(1)}M headlines`),
    );

    clearNode(headlineList);
    const items = beat01.monthHighlights[m] ?? [];
    for (const item of items) {
      headlineList.appendChild(
        el('div', { className: 'headline-card' },
          el('div', { className: 'headline-card-top' },
            el('span', { className: 'topic-tag' }, item.tag),
            el('span', { className: 'mono-dim' }, item.date.slice(5)),
          ),
          el('p', { className: 'headline-card-text' }, item.headline),
          item.toll ? el('span', { className: 'headline-toll' }, item.toll) : null,
        ),
      );
    }
  };

  const barsStrip = el('div', { className: 'month-bars-strip', role: 'group', 'aria-label': 'Select a month in 2026' });
  MONTH_SHORT.forEach((label, mIdx) => {
    const pct = Math.max(18, Math.round(((monthCounts[mIdx] ?? 0) / maxMonth) * 100));
    const btn = el('button', {
      type: 'button',
      className: `month-bar-btn${mIdx === activeMonth ? ' active' : ''}`,
      'data-month-idx': String(mIdx),
      'aria-label': `${MONTH_FULL[mIdx]} 2026`,
      'aria-pressed': mIdx === activeMonth ? 'true' : 'false',
    },
      el('div', { className: 'month-bar-col' },
        el('div', { className: 'month-bar-fill', style: `height:${pct}%` }),
      ),
      el('span', { className: 'month-bar-lbl' }, label[0] ?? label),
    ) as HTMLButtonElement;
    btn.addEventListener('click', () => renderMonth(mIdx));
    barBtns.push(btn);
    barsStrip.appendChild(btn);
  });

  renderMonth(activeMonth);

  wrap.append(
    el('div', { className: 'panel-kicker' },
      el('span', { className: 'kicker-dot signal' }),
      el('span', null, 'TAP ANY MONTH TO REPLAY 2026 HEADLINES'),
    ),
    barsStrip,
    monthHeader,
    headlineList,
  );
  return wrap;
}

/* ==========================================================================
   BEAT 02: The Strait That Stopped (Visual Shipping Drop + Oil Spike)
   ========================================================================== */
function buildBeat02Chokepoints(ctx: InstrumentContext): HTMLElement {
  const { beat02 } = ctx.core;
  const wrap = isolateInteractive(el('div', { className: 'visual-panel' }), ctx.onUserInteract);

  let mode: 'hormuz' | 'blacksea' | 'redsea' = 'hormuz';
  const statStrip = el('div', { className: 'big-stat-row' });
  const chartBox = el('div', { className: 'chart-frame' });

  const renderMode = () => {
    ctx.stage.setChokepointMode(mode);
    clearNode(statStrip);
    clearNode(chartBox);

    if (mode === 'hormuz') {
      statStrip.append(
        el('div', { className: 'stat-tile' },
          el('span', { className: 'stat-kicker' }, 'DAILY SHIPS (FEB → MAR)'),
          el('strong', { className: 'stat-num critical' }, '78 → 3'),
        ),
        el('div', { className: 'stat-tile' },
          el('span', { className: 'stat-kicker' }, 'OIL PRICE PEAK (APR 7)'),
          el('strong', { className: 'stat-num elevated' }, `$${Math.round(beat02.hormuzSummary.brentPeak)}`),
        ),
      );
      chartBox.appendChild(buildDualAxisHormuzSvg(beat02.hormuzDaily));
    } else if (mode === 'blacksea') {
      statStrip.append(
        el('div', { className: 'stat-tile' },
          el('span', { className: 'stat-kicker' }, 'BOSPORUS SHIPS'),
          el('strong', { className: 'stat-num elevated' }, '−44%'),
        ),
        el('div', { className: 'stat-tile' },
          el('span', { className: 'stat-kicker' }, 'KERCH STRAIT'),
          el('strong', { className: 'stat-num critical' }, '17 → 0/day'),
        ),
      );
      chartBox.appendChild(buildTwoSeriesSvg(
        beat02.blackSea.bosporusDaily,
        beat02.blackSea.kerchDaily,
        'Bosporus ships/day',
        'Kerch Strait ships/day',
        '#eab308',
        '#ef4444',
        115,
      ));
    } else {
      statStrip.append(
        el('div', { className: 'stat-tile' },
          el('span', { className: 'stat-kicker' }, 'BAB EL-MANDEB'),
          el('strong', { className: 'stat-num elevated' }, '37 → 26/day'),
        ),
        el('div', { className: 'stat-tile' },
          el('span', { className: 'stat-kicker' }, 'SUEZ CANAL ACTUALLY ROSE'),
          el('strong', { className: 'stat-num signal' }, '39 → 45/day ↑'),
        ),
      );
      chartBox.appendChild(buildTwoSeriesSvg(
        beat02.redSea.suezDaily,
        beat02.redSea.babDaily,
        'Suez Canal (rose in 2026)',
        'Bab el-Mandeb (dropped)',
        '#44ff88',
        '#f97316',
        65,
      ));
    }
  };

  const tabDefs: Array<{ id: 'hormuz' | 'blacksea' | 'redsea'; label: string }> = [
    { id: 'hormuz', label: 'Hormuz −96%' },
    { id: 'blacksea', label: 'Black Sea −44%' },
    { id: 'redsea', label: 'Red Sea & Suez ↑' },
  ];
  const tabs = el('div', { className: 'pill-tabs', role: 'tablist' });
  const btns: HTMLButtonElement[] = [];
  const selectTab = (nextIdx: number, focusTab = false) => {
    const td = tabDefs[nextIdx];
    if (!td) return;
    mode = td.id;
    btns.forEach((x, idx) => {
      const active = tabDefs[idx]?.id === mode;
      x.classList.toggle('active', active);
      x.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    if (focusTab) btns[nextIdx]?.focus();
    renderMode();
  };
  tabDefs.forEach((td, i) => {
    const b = el('button', {
      type: 'button',
      role: 'tab',
      className: `pill-tab${td.id === mode ? ' active' : ''}`,
      'aria-selected': td.id === mode ? 'true' : 'false',
    }, td.label) as HTMLButtonElement;
    b.addEventListener('click', () => selectTab(i));
    b.addEventListener('keydown', (e) => {
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        e.stopPropagation();
        selectTab((i + 1) % tabDefs.length, true);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        e.stopPropagation();
        selectTab((i - 1 + tabDefs.length) % tabDefs.length, true);
      } else if (e.key === 'Home') {
        e.preventDefault();
        e.stopPropagation();
        selectTab(0, true);
      } else if (e.key === 'End') {
        e.preventDefault();
        e.stopPropagation();
        selectTab(tabDefs.length - 1, true);
      }
    });
    btns.push(b);
    tabs.appendChild(b);
  });

  renderMode();
  wrap.append(tabs, statStrip, chartBox);
  return wrap;
}

const CHART_MONTH_TICKS: ReadonlyArray<{ label: string; prefix: string }> = [
  { label: 'Jan', prefix: '2026-01' },
  { label: 'Mar', prefix: '2026-03' },
  { label: 'May', prefix: '2026-05' },
  { label: 'Jul', prefix: '2026-07' },
  { label: 'Sep', prefix: '2026-09' },
  { label: 'Nov', prefix: '2026-11' },
];

function appendAlignedMonthTicks(
  svg: SVGSVGElement,
  dates: readonly string[],
  padL: number,
  plotW: number,
  h: number,
): void {
  const denom = Math.max(1, dates.length - 1);
  for (const tick of CHART_MONTH_TICKS) {
    const idx = dates.findIndex((d) => d >= `${tick.prefix}-01`);
    if (idx < 0) continue;
    const x = padL + (idx / denom) * plotW;
    svg.appendChild(svgEl('text', { x: x.toFixed(1), y: h - 4, fill: '#8b9591', 'font-size': 9.5, 'font-family': 'var(--font-mono)' }, tick.label));
  }
}

function buildDualAxisHormuzSvg(rows: Array<[string, number | null, number | null]>): SVGSVGElement {
  const w = 540;
  const h = 152;
  const padL = 32;
  const padR = 38;
  const padT = 18;
  const padB = 20;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  const svg = svgEl('svg', {
    viewBox: `0 0 ${w} ${h}`,
    class: 'inst-svg',
    role: 'img',
    'aria-label': 'Strait of Hormuz daily ships vs Brent oil price in 2026',
  });

  for (let i = 0; i <= 2; i++) {
    const y = padT + (plotH * i) / 2;
    svg.appendChild(svgEl('line', { x1: padL, x2: w - padR, y1: y, y2: y, stroke: 'rgba(255,255,255,0.07)', 'stroke-width': 1 }));
  }

  const xFor = (i: number) => padL + (i / Math.max(1, rows.length - 1)) * plotW;
  const yTransit = (v: number) => padT + plotH - (Math.min(110, v) / 110) * plotH;
  const yBrent = (v: number) => padT + plotH - ((Math.max(55, Math.min(145, v)) - 55) / 90) * plotH;

  let tPath = '';
  let areaPath = '';
  let started = false;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!r || r[1] === null) continue;
    const x = xFor(i).toFixed(1);
    const y = yTransit(r[1]).toFixed(1);
    if (!started) {
      tPath = `M${x},${y}`;
      areaPath = `M${x},${padT + plotH} L${x},${y}`;
      started = true;
    } else {
      tPath += ` L${x},${y}`;
      areaPath += ` L${x},${y}`;
    }
  }
  if (started) {
    areaPath += ` L${xFor(rows.length - 1).toFixed(1)},${padT + plotH} Z`;
    svg.appendChild(svgEl('path', { d: areaPath, fill: 'rgba(239, 68, 68, 0.2)' }));
    svg.appendChild(svgEl('path', { d: tPath, fill: 'none', stroke: '#ef4444', 'stroke-width': 2.2 }));
  }

  let bPath = '';
  let bPen = false;
  let peakPt: [number, number] | null = null;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!r || r[2] === null) continue;
    const x = xFor(i);
    const y = yBrent(r[2]);
    bPath += `${bPen ? ' L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`;
    bPen = true;
    if (r[0] === '2026-04-07') peakPt = [x, y];
  }
  if (bPath) {
    svg.appendChild(svgEl('path', { d: bPath, fill: 'none', stroke: '#eab308', 'stroke-width': 2.2 }));
  }
  if (peakPt) {
    svg.appendChild(svgEl('circle', { cx: peakPt[0], cy: peakPt[1], r: 4, fill: '#eab308' }));
    svg.appendChild(svgEl('text', { x: peakPt[0] + 7, y: peakPt[1] + 4, fill: '#eab308', 'font-size': 10, 'font-family': 'var(--font-mono)', 'font-weight': '700' }, '$138/bbl'));
  }

  svg.appendChild(svgEl('text', { x: padL, y: 11, fill: '#ef4444', 'font-size': 9.5, 'font-family': 'var(--font-mono)' }, '■ Daily ships'));
  svg.appendChild(svgEl('text', { x: w - padR, y: 11, fill: '#eab308', 'font-size': 9.5, 'text-anchor': 'end', 'font-family': 'var(--font-mono)' }, '■ Oil price'));
  appendAlignedMonthTicks(svg, rows.map((r) => r[0]), padL, plotW, h);
  return svg;
}

function buildTwoSeriesSvg(
  s1: Array<[string, number | null]>,
  s2: Array<[string, number | null]>,
  label1: string,
  label2: string,
  color1: string,
  color2: string,
  yMax: number,
): SVGSVGElement {
  const w = 540;
  const h = 152;
  const padL = 28;
  const padR = 12;
  const padT = 18;
  const padB = 20;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const svg = svgEl('svg', { viewBox: `0 0 ${w} ${h}`, class: 'inst-svg' });

  const toPath = (rows: Array<[string, number | null]>) => {
    let d = '';
    let open = false;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (!r || r[1] === null) continue;
      const x = padL + (i / Math.max(1, rows.length - 1)) * plotW;
      const y = padT + plotH - (Math.min(yMax, r[1]) / yMax) * plotH;
      d += `${open ? ' L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`;
      open = true;
    }
    return d;
  };

  svg.appendChild(svgEl('path', { d: toPath(s1), fill: 'none', stroke: color1, 'stroke-width': 2.2 }));
  svg.appendChild(svgEl('path', { d: toPath(s2), fill: 'none', stroke: color2, 'stroke-width': 2.2 }));
  svg.appendChild(svgEl('text', { x: padL, y: 11, fill: color1, 'font-size': 9.5, 'font-family': 'var(--font-mono)' }, `■ ${label1}`));
  svg.appendChild(svgEl('text', { x: w - padR, y: 11, fill: color2, 'font-size': 9.5, 'text-anchor': 'end', 'font-family': 'var(--font-mono)' }, `■ ${label2}`));
  const axisDates = (s1.length >= s2.length ? s1 : s2).map((r) => r[0]);
  appendAlignedMonthTicks(svg, axisDates, padL, plotW, h);
  return svg;
}

/* ==========================================================================
   BEAT 03: Headlines vs. Reality Scrubber (Apr 14–21)
   ========================================================================== */
function buildBeat03Decoy(ctx: InstrumentContext): HTMLElement {
  const days = ctx.core.beat03.window;
  const wrap = isolateInteractive(el('div', { className: 'visual-panel' }), ctx.onUserInteract);

  let activeIdx = 3; // Start on Apr 17 ("Declared Open")
  const wireBanner = el('div', { className: 'decoy-wire' });
  const barsRow = el('div', { className: 'decoy-bars' });
  const barBtns: HTMLButtonElement[] = [];

  const renderState = () => {
    const d = days[activeIdx];
    if (!d) return;
    clearNode(wireBanner);
    const isCollapsed = d.date === '2026-04-19' || d.date === '2026-04-20';
    const isPeak = d.date === '2026-04-18';
    const isOpenClaim = d.date === '2026-04-17';

    wireBanner.className = `decoy-wire ${isCollapsed ? 'state-collapsed' : isPeak ? 'state-peak' : isOpenClaim ? 'state-claim' : ''}`;
    wireBanner.append(
      el('div', { className: 'decoy-wire-top' },
        el('span', { className: 'decoy-tag' }, d.tag || d.label.toUpperCase()),
        el('strong', { className: 'decoy-count' }, `${d.transits} ships`),
      ),
      el('p', { className: 'decoy-headline' }, d.headline || `${d.label}: ${d.transits} ships observed.`),
    );

    barBtns.forEach((btn, i) => {
      btn.classList.toggle('active', i === activeIdx);
      btn.setAttribute('aria-pressed', i === activeIdx ? 'true' : 'false');
    });
  };

  const slider = el('input', {
    type: 'range',
    min: 0,
    max: days.length - 1,
    value: activeIdx,
    className: 'inst-slider',
    'aria-label': 'Slide April 14 to April 21 ship crossings',
  }) as HTMLInputElement;
  slider.addEventListener('input', () => {
    ctx.onUserInteract();
    activeIdx = Number(slider.value);
    renderState();
  });

  days.forEach((item, i) => {
    const pct = Math.max(9, Math.round((item.transits / 22) * 100));
    const barCol = el('button', {
      type: 'button',
      className: `decoy-bar-btn${i === activeIdx ? ' active' : ''}`,
      'aria-pressed': i === activeIdx ? 'true' : 'false',
      'data-decoy-date': item.date,
    },
      el('span', { className: 'decoy-bar-val' }, String(item.transits)),
      el('div', { className: 'decoy-bar-track' },
        el('div', {
          className: `decoy-bar-fill ${item.date === '2026-04-18' ? 'peak' : item.date === '2026-04-19' ? 'drop' : item.date === '2026-04-17' ? 'claim' : ''}`,
          style: `height:${pct}%`,
        }),
      ),
      el('span', { className: 'decoy-bar-lbl' }, item.label.replace('Apr ', 'Apr\u00A0')),
    ) as HTMLButtonElement;
    barCol.addEventListener('click', () => {
      activeIdx = i;
      slider.value = String(i);
      renderState();
    });
    barBtns.push(barCol);
    barsRow.appendChild(barCol);
  });

  renderState();

  wrap.append(
    el('div', { className: 'panel-kicker' },
      el('span', { className: 'kicker-dot critical' }),
      el('span', null, 'SLIDE APR 17 → APR 19 TO CATCH THE REVERSAL'),
    ),
    wireBanner,
    barsRow,
    el('div', { className: 'scrubber-bar' },
      el('span', { className: 'mono-dim' }, 'APR 14'),
      slider,
      el('span', { className: 'mono-dim' }, 'APR 21'),
    ),
  );
  return wrap;
}

/* ==========================================================================
   BEAT 04: When Earth Pushed Back (4 Visual Disaster Cards + Warmest Aug)
   ========================================================================== */
function buildBeat04Hazards(ctx: InstrumentContext): HTMLElement {
  const { beat04 } = ctx.core;
  const wrap = isolateInteractive(el('div', { className: 'visual-panel' }), ctx.onUserInteract);

  let selectedId = beat04.anchors[0]?.id ?? '415';
  const grid = el('div', { className: 'poster-grid-2' });
  const cardBtns: HTMLButtonElement[] = [];

  const selectAnchor = (id: string) => {
    selectedId = id;
    const a = beat04.anchors.find((x) => x.id === id);
    if (a) ctx.stage.setActiveAnchor(a.id, a.lat, a.lon);
    cardBtns.forEach((b, i) => {
      const active = beat04.anchors[i]?.id === id;
      b.classList.toggle('active', active);
      b.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  };

  for (const a of beat04.anchors) {
    const btn = el('button', {
      type: 'button',
      className: `poster-stat-card${a.id === selectedId ? ' active' : ''}`,
      'aria-pressed': a.id === selectedId ? 'true' : 'false',
    },
      el('span', { className: `poster-card-kicker kind-${a.kind}` }, a.label),
      el('strong', { className: 'poster-card-num' }, a.toll),
      el('span', { className: 'poster-card-sub' }, a.detail),
    ) as HTMLButtonElement;
    btn.addEventListener('click', () => selectAnchor(a.id));
    cardBtns.push(btn);
    grid.appendChild(btn);
  }

  // Warmest-August visual heat stripe
  const stripe = el('div', { className: 'thermal-stripe' });
  beat04.era5AnomalyMonthly.forEach((ano, idx) => {
    const alpha = Math.max(0.22, Math.min(1, ano / 1.0));
    stripe.appendChild(
      el('div', {
        className: 'thermal-cell',
        style: `background: rgba(239, 68, 68, ${alpha.toFixed(2)})`,
        title: `${MONTH_FULL[idx]} 2026: +${ano.toFixed(2)}°C above 1991–2020 average`,
      }),
    );
  });

  ctx.stage.setHazardDay(364);
  selectAnchor(selectedId);

  wrap.append(
    el('div', { className: 'panel-kicker' },
      el('span', { className: 'kicker-dot sober' }),
      el('span', null, 'TAP ANY DISASTER TO FLY THE MAP THERE'),
    ),
    grid,
    el('div', { className: 'heat-footer' },
      el('div', { className: 'heat-footer-top' },
        el('strong', null, 'August tied for Earth’s warmest month on record'),
        el('span', { className: 'mono-dim' }, 'Jan → Dec heat wave'),
      ),
      stripe,
    ),
  );
  return wrap;
}

/* ==========================================================================
   BEAT 05: The Human Cost (Plain-English Conflicts & Displaced)
   ========================================================================== */
function buildBeat05HumanCost(ctx: InstrumentContext): HTMLElement {
  const { beat05 } = ctx.core;
  const wrap = isolateInteractive(el('div', { className: 'visual-panel' }), ctx.onUserInteract);

  let tab: 'conflicts' | 'displaced' = 'conflicts';
  const body = el('div', { className: 'cost-body' });

  const renderTab = () => {
    clearNode(body);
    if (tab === 'conflicts') {
      const top = beat05.topCountries.slice(0, 6);
      const maxD = top[0]?.bestDeaths || 1;
      const list = el('div', { className: 'visual-bars' });
      for (const c of top) {
        const pct = Math.max(6, Math.round((c.bestDeaths / maxD) * 100));
        const row = el('button', { type: 'button', className: 'vbar-btn' },
          el('div', { className: 'vbar-head' },
            el('strong', null, c.name),
            el('span', { className: 'mono-val critical' }, `${formatInt(c.bestDeaths)} lives`),
          ),
          el('div', { className: 'vbar-track' },
            el('div', { className: 'vbar-fill critical', style: `width:${pct}%` }),
          ),
        );
        row.addEventListener('click', () => {
          if (c.lat !== null && c.lon !== null) {
            ctx.stage.setCamera({ lon: c.lon, lat: c.lat, zoom: 2.5 });
          }
        });
        list.appendChild(row);
      }
      body.append(
        list,
        el('p', { className: 'quiet-note' }, 'Tap a country to focus the map · Recorded Jan–Nov 2026 (Gaza & West Bank grouped under Israel in source data).'),
      );
    } else {
      const maxV = beat05.unhcr[0]?.value || 1;
      const list = el('div', { className: 'visual-bars' });
      for (const u of beat05.unhcr.slice(0, 4)) {
        const pct = Math.max(8, Math.round((u.value / maxV) * 100));
        list.appendChild(
          el('div', { className: 'vbar-static' },
            el('div', { className: 'vbar-head' },
              el('strong', null, u.label),
              el('span', { className: 'mono-val elevated' }, `${(u.value / 1_000_000).toFixed(1)}M`),
            ),
            el('div', { className: 'vbar-track' },
              el('div', { className: 'vbar-fill elevated', style: `width:${pct}%` }),
            ),
          ),
        );
      }
      body.append(
        list,
        el('p', { className: 'quiet-note' }, 'UN midyear snapshot (June 30, 2026). Groups are distinct and shown separately, not added together.'),
      );
    }
  };

  const bConf = el('button', { type: 'button', className: 'pill-tab active', 'aria-pressed': 'true' }, 'Armed Conflicts') as HTMLButtonElement;
  const bDisp = el('button', { type: 'button', className: 'pill-tab', 'aria-pressed': 'false' }, 'People Displaced') as HTMLButtonElement;
  bConf.addEventListener('click', () => {
    tab = 'conflicts';
    bConf.classList.add('active');
    bConf.setAttribute('aria-pressed', 'true');
    bDisp.classList.remove('active');
    bDisp.setAttribute('aria-pressed', 'false');
    renderTab();
  });
  bDisp.addEventListener('click', () => {
    tab = 'displaced';
    bDisp.classList.add('active');
    bDisp.setAttribute('aria-pressed', 'true');
    bConf.classList.remove('active');
    bConf.setAttribute('aria-pressed', 'false');
    renderTab();
  });

  renderTab();
  wrap.append(el('div', { className: 'pill-tabs' }, bConf, bDisp), body);
  return wrap;
}

/* ==========================================================================
   BEAT 06: What You Watched (1-Tap Viral Quiz → 1,227 vs ~25 Poster)
   ========================================================================== */
function buildBeat06Blindspot(ctx: InstrumentContext): HTMLElement {
  const { beat06 } = ctx.core;
  const wrap = isolateInteractive(el('div', { className: 'visual-panel' }), ctx.onUserInteract);

  let picked: 'over' | 'under' | null = null;
  const area = el('div', { className: 'blindspot-area', 'aria-live': 'polite' });

  const renderTrap = () => {
    clearNode(area);
    const { over, under } = beat06.heroPair;

    if (!picked) {
      const cardA = el('button', { type: 'button', className: 'quiz-poster', 'data-trap-choice': 'under' },
        el('span', { className: 'quiz-badge' }, 'STORY A'),
        el('strong', { className: 'quiz-title' }, under.title),
        el('span', { className: 'quiz-sub' }, 'September 2026 · UN hunger warning'),
      );
      const cardB = el('button', { type: 'button', className: 'quiz-poster', 'data-trap-choice': 'over' },
        el('span', { className: 'quiz-badge' }, 'STORY B'),
        el('strong', { className: 'quiz-title' }, over.title),
        el('span', { className: 'quiz-sub' }, 'April 2026 · Exchange of statements'),
      );
      cardA.addEventListener('click', () => { picked = 'under'; renderTrap(); });
      cardB.addEventListener('click', () => { picked = 'over'; renderTrap(); });

      area.append(
        el('div', { className: 'panel-kicker' },
          el('span', { className: 'kicker-dot elevated' }),
          el('span', null, 'TAP TO GUESS WHICH GOT MORE NEWS COVERAGE'),
        ),
        el('div', { className: 'quiz-grid' }, cardA, cardB),
      );
    } else {
      const verdict = picked === 'over'
        ? 'You predicted the news machine. Look at the actual gap:'
        : 'You would hope so. Here is what 36.8 million headlines actually showed:';

      const bars = el('div', { className: 'ratio-bars' },
        el('div', { className: 'ratio-item' },
          el('div', { className: 'vbar-head' },
            el('strong', null, over.title),
            el('strong', { className: 'mono-val elevated' }, '1,227 sites'),
          ),
          el('span', { className: 'mono-dim' }, 'Distinct news sites tracked in April 2026'),
        ),
        el('div', { className: 'ratio-item' },
          el('div', { className: 'vbar-head' },
            el('strong', null, under.title),
            el('strong', { className: 'mono-val critical' }, '~25 headlines'),
          ),
          el('span', { className: 'mono-dim' }, 'English headlines in the 7-day archive window (different unit from sites)'),
        ),
      );

      const extras = el('div', { className: 'blindspot-extras' });
      for (const sc of beat06.secondaryContrasts) {
        extras.appendChild(
          el('div', { className: 'blindspot-mini' },
            el('span', null, `${sc.overLabel} (${sc.overValue})`),
            el('span', { className: 'mono-dim' }, 'vs.'),
            el('strong', { className: 'critical' }, `${sc.underLabel}: ${sc.underValue}`),
          ),
        );
      }

      const verdictEl = el('p', { className: 'trap-verdict', tabIndex: -1 }, verdict);
      area.append(verdictEl, bars, extras);
      verdictEl.focus();
    }
  };

  renderTrap();
  wrap.appendChild(area);
  return wrap;
}

/* ==========================================================================
   BEAT 07: Fear & Euphoria (Plain English: Gold & Markets / AI Boom / Cloud Hits)
   ========================================================================== */
function buildBeat07FearAndEuphoria(ctx: InstrumentContext): HTMLElement {
  const { beat07 } = ctx.core;
  const wrap = isolateInteractive(el('div', { className: 'visual-panel' }), ctx.onUserInteract);

  let tab: 'markets' | 'ai' | 'wires' = 'markets';
  const body = el('div', { className: 'vault-body' });

  const renderTab = () => {
    clearNode(body);
    if (tab === 'markets') {
      body.append(
        el('div', { className: 'big-stat-row' },
          el('div', { className: 'stat-tile' },
            el('span', { className: 'stat-kicker' }, 'GOLD CROSSED (JAN 26)'),
            el('strong', { className: 'stat-num elevated' }, '$5,000+'),
          ),
          el('div', { className: 'stat-tile' },
            el('span', { className: 'stat-kicker' }, 'S&P 500 SHOCK (NOV 5)'),
            el('strong', { className: 'stat-num critical' }, '−4.4%'),
          ),
        ),
        buildSp500Svg(beat07.sp500Daily),
        el('p', { className: 'quiet-note' }, 'S&P 500 ranged 6,344 → 7,819 while central banks hiked rates. Gold $5,000 milestone from news records.'),
      );
    } else if (tab === 'ai') {
      const deals = [
        { label: 'OpenAI private round (Feb)', val: 110, txt: '$110B' },
        { label: 'Anthropic record IPO (Nov)', val: 81.3, txt: '$81.3B' },
        { label: 'SpaceX Nasdaq IPO (Jun)', val: 75, txt: '$75.0B' },
        { label: 'SK Hynix US listing (Jul)', val: 26.5, txt: '$26.5B' },
      ];
      const list = el('div', { className: 'visual-bars' });
      for (const d of deals) {
        list.appendChild(
          el('div', { className: 'vbar-static' },
            el('div', { className: 'vbar-head' },
              el('strong', null, d.label),
              el('strong', { className: 'mono-val orbital' }, d.txt),
            ),
            el('div', { className: 'vbar-track' },
              el('div', { className: 'vbar-fill orbital', style: `width:${Math.round((d.val / 110) * 100)}%` }),
            ),
          ),
        );
      }
      body.appendChild(list);
    } else {
      const ledger = el('div', { className: 'month-headlines' });
      for (const item of beat07.infraLedger.slice(0, 4)) {
        ledger.appendChild(
          el('div', { className: 'headline-card' },
            el('div', { className: 'headline-card-top' },
              el('span', { className: 'topic-tag elevated' }, item.tag),
              el('span', { className: 'mono-dim' }, item.date.slice(5)),
            ),
            el('p', { className: 'headline-card-text' }, item.headline),
          ),
        );
      }
      body.appendChild(ledger);
    }
  };

  const tabDefs: Array<{ id: 'markets' | 'ai' | 'wires'; label: string }> = [
    { id: 'markets', label: 'Gold & Markets' },
    { id: 'ai', label: 'AI Boom ($81B)' },
    { id: 'wires', label: 'Cloud & Cyber Hits' },
  ];
  const tabs = el('div', { className: 'pill-tabs' });
  const btns: HTMLButtonElement[] = [];
  for (const td of tabDefs) {
    const b = el('button', {
      type: 'button',
      className: `pill-tab${td.id === tab ? ' active' : ''}`,
      'aria-pressed': td.id === tab ? 'true' : 'false',
    }, td.label) as HTMLButtonElement;
    b.addEventListener('click', () => {
      tab = td.id;
      btns.forEach((x, i) => {
        const active = tabDefs[i]?.id === tab;
        x.classList.toggle('active', active);
        x.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
      renderTab();
    });
    btns.push(b);
    tabs.appendChild(b);
  }

  renderTab();
  wrap.append(tabs, body);
  return wrap;
}

function buildSp500Svg(rows: Array<[string, number]>): SVGSVGElement {
  const w = 540;
  const h = 126;
  const padL = 34;
  const padR = 12;
  const padT = 14;
  const padB = 20;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const minV = 6200;
  const maxV = 7950;
  const svg = svgEl('svg', { viewBox: `0 0 ${w} ${h}`, class: 'inst-svg' });

  let path = '';
  let nov5Pt: [number, number] | null = null;
  for (let i = 0; i < rows.length; i++) {
    const entry = rows[i];
    if (!entry) continue;
    const [d, v] = entry;
    const x = padL + (i / Math.max(1, rows.length - 1)) * plotW;
    const y = padT + plotH - ((v - minV) / (maxV - minV)) * plotH;
    path += `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
    if (d === '2026-11-05') nov5Pt = [x, y];
  }
  svg.appendChild(svgEl('path', { d: path, fill: 'none', stroke: '#eab308', 'stroke-width': 2.2 }));
  if (nov5Pt) {
    svg.appendChild(svgEl('circle', { cx: nov5Pt[0], cy: nov5Pt[1], r: 4.5, fill: '#ef4444' }));
    svg.appendChild(svgEl('text', { x: nov5Pt[0] - 8, y: nov5Pt[1] + 14, fill: '#ef4444', 'font-size': 10, 'text-anchor': 'end', 'font-family': 'var(--font-mono)', 'font-weight': '700' }, 'Nov 5 −4.4%'));
  }
  appendAlignedMonthTicks(svg, rows.map((r) => r[0]), padL, plotW, h);
  return svg;
}

/* ==========================================================================
   BEAT 08: The Lift (Artemis II Orbital Trajectory)
   ========================================================================== */
function buildBeat08Lift(ctx: InstrumentContext): HTMLElement {
  const { artemis } = ctx.core.beat08;
  const wrap = isolateInteractive(el('div', { className: 'visual-panel orbital-panel' }), ctx.onUserInteract);

  let activeStep = 0;
  const detailBox = el('div', { className: 'orbital-card-detail' });
  const stepBtns: HTMLButtonElement[] = [];

  const renderStep = (syncProgress = true) => {
    const ms = artemis.milestones[activeStep] ?? artemis.milestones[0];
    if (!ms) return;
    if (syncProgress) {
      ctx.stage.setArtemisProgress(Math.max(0.08, ms.t));
    }
    clearNode(detailBox);
    detailBox.append(
      el('strong', { className: 'orbital-step-title' }, ms.label),
      el('p', { className: 'orbital-step-copy' }, ms.detail),
    );
    stepBtns.forEach((b, i) => {
      const active = i === activeStep;
      b.classList.toggle('active', active);
      b.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  };

  const tabs = el('div', { className: 'pill-tabs' });
  artemis.milestones.forEach((ms, i) => {
    const b = el('button', {
      type: 'button',
      className: `pill-tab${i === activeStep ? ' active' : ''}`,
      'aria-pressed': i === activeStep ? 'true' : 'false',
    }, ms.label) as HTMLButtonElement;
    b.addEventListener('click', () => {
      activeStep = i;
      slider.value = String(Math.round(ms.t * 100));
      renderStep(true);
    });
    stepBtns.push(b);
    tabs.appendChild(b);
  });

  const slider = el('input', {
    type: 'range',
    min: 8,
    max: 98,
    value: Math.round((artemis.milestones[0]?.t ?? 0.2) * 100),
    className: 'inst-slider',
    'aria-label': 'Slide 2026 space milestones from Artemis II to Starship recovery',
  }) as HTMLInputElement;
  slider.addEventListener('input', () => {
    ctx.onUserInteract();
    const t = Number(slider.value) / 100;
    ctx.stage.setArtemisProgress(t);
    let nearest = 0;
    let best = 9;
    artemis.milestones.forEach((m, i) => {
      const diff = Math.abs(m.t - t);
      if (diff < best) {
        best = diff;
        nearest = i;
      }
    });
    activeStep = nearest;
    renderStep(false);
  });

  renderStep(true);
  wrap.append(
    tabs,
    detailBox,
    el('div', { className: 'scrubber-bar' },
      el('span', { className: 'mono-dim' }, 'APR · MOON'),
      slider,
      el('span', { className: 'mono-dim' }, 'DEC · ORBIT'),
    ),
  );
  return wrap;
}

/* ==========================================================================
   BEAT 09: Your Country's 2026 — WorldMonitor Intelligence Dossier!
   ========================================================================== */
function formatShortDate(iso: string): string {
  const parts = iso.split('-');
  const m = Number(parts[1] ?? 1) - 1;
  const d = Number(parts[2] ?? 1);
  return `${MONTH_SHORT[m] ?? 'Jan'} ${d}`;
}

function buildBeat09CountryPoster(ctx: InstrumentContext): HTMLElement {
  const { windows } = ctx.core;
  const wrap = isolateInteractive(el('div', { className: 'country-edition country-poster' }), ctx.onUserInteract);

  const win: CountryWindow2026 = windows[ctx.selectedWindowCode] ?? windows['GLOBAL']!;
  ctx.stage.setActiveWindow(win);
  const arch = ARCHETYPES[win.archetypeId];
  wrap.style.setProperty('--poster-accent', arch.accent);
  wrap.style.setProperty('--poster-glow', arch.glow);

  // Data-driven quick picks: World + top 10 countries by verified 2026 event count (plus active country if outside top 10)
  const topByEvents = Object.values(windows)
    .filter((w) => w.code !== 'GLOBAL' && w.events2026.total > 0)
    .sort((a, b) => (b.events2026.total - a.events2026.total) || ((a.attentionRank ?? 999) - (b.attentionRank ?? 999)))
    .slice(0, 10)
    .map((w) => w.code);
  const quickCodes = ['GLOBAL', ...topByEvents];
  if (win.code !== 'GLOBAL' && !quickCodes.includes(win.code)) {
    quickCodes.splice(1, 0, win.code);
  }
  const chipsLabel = el(
    'span',
    { className: 'mono-dim country-chips-label' },
    `MOST VERIFIED EVENTS IN 2026 · OR PICK ANY OF ${Object.keys(windows).length - 1} COUNTRIES`,
  );
  const chips = el('div', { className: 'country-chips' });
  for (const code of quickCodes) {
    const item = windows[code];
    if (!item) continue;
    const short = code === 'GLOBAL'
      ? 'World'
      : item.name
        .replace('United Arab Emirates', 'UAE')
        .replace('United Kingdom', 'UK')
        .replace('United States', 'USA');
    const b = el('button', {
      type: 'button',
      className: `pill-tab${code === win.code ? ' active' : ''}`,
      'data-window-code': code,
    }, short);
    b.addEventListener('click', () => ctx.onSelectWindow(code));
    chips.appendChild(b);
  }

  const select = el('select', {
    className: 'country-select',
    'aria-label': 'Pick any country',
  }) as HTMLSelectElement;
  const sorted = Object.values(windows).sort((a, b) => {
    if (a.code === 'GLOBAL') return -1;
    if (b.code === 'GLOBAL') return 1;
    return a.name.localeCompare(b.name);
  });
  for (const item of sorted) {
    select.appendChild(el('option', { value: item.code, selected: item.code === win.code }, item.name));
  }
  select.addEventListener('change', () => ctx.onSelectWindow(select.value));

  const editionMetaBits = [
    win.code === 'GLOBAL' ? 'WORLD EDITION' : win.region.toUpperCase(),
    win.attentionRank ? `#${win.attentionRank} IN WORLD NEWS` : null,
    win.events2026.total > 0 ? `${win.events2026.total} VERIFIED ${win.events2026.total === 1 ? 'EVENT' : 'EVENTS'}` : null,
  ].filter(Boolean).join('  ·  ');

  const posterHead = el('header', { className: 'poster-identity' },
    el('div', { className: 'poster-meta-line' }, editionMetaBits),
    el('h2', { className: 'poster-country-name', 'data-testid': 'country-poster-name' }, win.name),
    el('div', { className: `poster-headline${win.headlineIsStory ? ' is-story' : ''}`, 'data-testid': 'country-headline' }, win.headline),
    // A story headline is the country's own top story: it is printed once, not repeated underneath.
    win.definingMoment && !win.headlineIsStory ? el('p', { className: 'poster-defining' }, win.definingMoment) : null,
  );

  // Interactive month highlight syncing Chronicle stories <-> 12-Month Coverage Waveform
  const waveCols: HTMLElement[] = [];
  const chronicleRows: HTMLElement[] = [];
  let lockedMonth: number | null = null;
  // A long list is read by scrolling: a tap jumps to a month and the chart follows the scroll,
  // so nothing is pinned and no row is dimmed. A short list keeps its tap-to-pin highlight.
  let longList = false;
  let followScroll = (): void => {};

  const applyMonthHighlight = (monthNum: number | null) => {
    if (longList && monthNum === null) {
      followScroll();
      return;
    }
    waveCols.forEach((col, idx) => {
      col.classList.toggle('linked', monthNum !== null && idx + 1 === monthNum);
    });
    chronicleRows.forEach((row) => {
      const m = Number(row.dataset.storyMonth || '0');
      row.classList.toggle('linked', !longList && monthNum !== null && m === monthNum);
      row.classList.toggle('dimmed', !longList && monthNum !== null && m !== monthNum);
    });
  };

  // 2026 Chronicle: the country's own verified events in Jan->Dec order. The five in core.json paint first;
  // a country with more gets its full year from the lazily loaded list, in a box that scrolls inside the page.
  const totalStories = win.events2026.total;
  const definingId = win.topEvents[0]?.id ?? '';
  const storyMonths = new Set<number>();
  let syncWaveStories = (): void => {};
  let chronicleSection: HTMLElement | null = null;
  let chronicleScroller: HTMLElement | null = null;
  const monthAnchors = new Map<number, HTMLElement>();

  /** Scroll the list (never the page) so the month's first story sits at the top of the box. */
  const scrollChronicleToMonth = (monthNum: number) => {
    const target = monthAnchors.get(monthNum);
    if (!chronicleScroller || !target) return;
    const top = chronicleScroller.scrollTop
      + target.getBoundingClientRect().top - chronicleScroller.getBoundingClientRect().top;
    chronicleScroller.scrollTo({ top, behavior: 'smooth' });
  };

  if (win.topEvents.length > 0) {
    const timeline = el('ol', { className: 'chronicle-list' });
    const countEl = el('span', { className: 'chronicle-count' });
    const subEl = el('span', { className: 'chronicle-sub' });
    const scroller = el('div', { className: 'chronicle-scroll' }, timeline);
    chronicleScroller = scroller;

    const fillTimeline = (events: CountryTopEvent[]) => {
      const activeEl = document.activeElement instanceof HTMLElement && timeline.contains(document.activeElement)
        ? document.activeElement
        : null;
      const focusedStoryId = activeEl?.dataset.storyId ?? null;
      const ordered = [...events].sort((a, b) => a.date.localeCompare(b.date));
      const isFullYear = ordered.length > CHRONICLE_MONTH_HEADERS_FROM;
      clearNode(timeline);
      chronicleRows.length = 0;
      monthAnchors.clear();
      storyMonths.clear();
      const perMonth = new Map<number, number>();
      for (const ev of ordered) perMonth.set(ev.month, (perMonth.get(ev.month) ?? 0) + 1);

      let restoreFocusBtn: HTMLElement | null = null;
      for (const ev of ordered) {
        if (!storyMonths.has(ev.month) && isFullYear) {
          const n = perMonth.get(ev.month) ?? 0;
          timeline.appendChild(el('li', { className: 'chronicle-month', 'data-month': String(ev.month) },
            el('span', null, (MONTH_FULL[ev.month - 1] ?? '').toUpperCase()),
            el('span', { className: 'chronicle-month-count' }, `${n} ${n === 1 ? 'EVENT' : 'EVENTS'}`),
          ));
        }
        const row = buildChronicleRow(ev);
        if (focusedStoryId && ev.id === focusedStoryId) restoreFocusBtn = row;
        const li = el('li', { className: 'chronicle-li' }, row);
        if (!storyMonths.has(ev.month)) {
          monthAnchors.set(ev.month, isFullYear ? (timeline.lastElementChild as HTMLElement) : li);
          storyMonths.add(ev.month);
        }
        chronicleRows.push(row);
        timeline.appendChild(li);
      }

      const shown = ordered.length;
      countEl.textContent = shown >= totalStories
        ? `${shown} VERIFIED ${shown === 1 ? 'EVENT' : 'EVENTS'}`
        : `${shown} OF ${totalStories} VERIFIED EVENTS`;
      longList = shown > CHRONICLE_SCROLL_FROM;
      if (longList) lockedMonth = null;
      scroller.classList.toggle('is-long', longList);
      subEl.textContent = longList
        ? 'Scroll through the year, or tap a month in the coverage chart to jump to it'
        : 'Tap a moment to highlight its month in coverage';
      syncWaveStories();
      applyMonthHighlight(lockedMonth);
      restoreFocusBtn?.focus();
    };

    const buildChronicleRow = (ev: CountryTopEvent): HTMLElement => {
      const isDefining = ev.id === definingId;
      const itemBtn = el('button', {
        type: 'button',
        className: `chronicle-item${isDefining ? ' is-defining' : ''}`,
        'data-story-id': ev.id,
        'data-story-month': String(ev.month),
      },
        el('span', { className: 'chronicle-node', 'aria-hidden': 'true' }),
        el('div', { className: 'chronicle-content' },
          el('div', { className: 'chronicle-meta' },
            el('span', { className: 'chronicle-date' }, formatShortDate(ev.date)),
            el('span', { className: 'chronicle-tag' }, ev.tag),
            ev.toll
              ? el(
                'span',
                { className: 'chronicle-toll' },
                `${ev.toll.split(';')[0]!.trim()}${ev.tollAsOf ? ` (as of ${formatShortDate(ev.tollAsOf)})` : ''}`,
              )
              : null,
            ev.source ? el('span', { className: 'chronicle-source' }, ev.source) : null,
          ),
          el('p', { className: 'chronicle-headline' }, ev.headline),
        ),
      );
      itemBtn.addEventListener('mouseenter', () => {
        if (lockedMonth === null) applyMonthHighlight(ev.month);
      });
      itemBtn.addEventListener('mouseleave', () => {
        if (lockedMonth === null) applyMonthHighlight(null);
      });
      itemBtn.addEventListener('click', () => {
        if (longList) {
          applyMonthHighlight(ev.month);
          return;
        }
        lockedMonth = lockedMonth === ev.month ? null : ev.month;
        applyMonthHighlight(lockedMonth);
      });
      return itemBtn;
    };

    // In a long list the coverage chart lights the month at the top of the box and follows the scroll.
    followScroll = () => {
      if (!longList) return;
      const edge = scroller.getBoundingClientRect().top + 34;
      const current = chronicleRows.find((row) => row.getBoundingClientRect().bottom > edge);
      const m = Number(current?.dataset.storyMonth || '0');
      waveCols.forEach((col, idx) => col.classList.toggle('linked', idx + 1 === m));
    };
    let spyFrame = 0;
    scroller.addEventListener('scroll', () => {
      if (!longList || spyFrame) return;
      spyFrame = requestAnimationFrame(() => {
        spyFrame = 0;
        followScroll();
      });
    }, { passive: true });

    chronicleSection = el('section', { className: 'chronicle-panel', 'data-testid': 'country-chronicle' },
      el('div', { className: 'chronicle-head' },
        el('div', { className: 'chronicle-head-left' },
          el('h3', { className: 'q-title' }, '2026 CHRONICLE'),
          subEl,
        ),
        countEl,
      ),
      scroller,
    );

    fillTimeline(win.topEvents);
    if (totalStories > win.topEvents.length) {
      void ctx.loadChronicle().then((all) => {
        if (!all) return;
        const own = win.code === 'GLOBAL' ? all : all.filter((ev: ChronicleEvent) => ev.country === win.code);
        if (own.length > win.topEvents.length) fillTimeline(own);
      });
    }
  }

  // Dual Intelligence Grid: 12-Month Global Attention Waveform + 2026 Geopolitical Orbit (Co-Mentions)
  const intelGrid = el('div', { className: 'dossier-intel-grid' });

  const monthly = win.monthlyMentions.length === 12 ? win.monthlyMentions : Array(12).fill(0);
  const maxM = Math.max(...monthly, 1);
  let peakIdx = 0;
  for (let i = 1; i < 12; i++) {
    if ((monthly[i] ?? 0) > (monthly[peakIdx] ?? 0)) peakIdx = i;
  }
  const waveBars = el('div', { className: 'attention-bars' });
  monthly.forEach((val, idx) => {
    const pct = Math.max(8, Math.round((val / maxM) * 100));
    const isPeak = idx === peakIdx && val > 0;
    // Every month is a button when the country has stories; months without one are switched off below.
    const colEl = el(
      totalStories > 0 ? 'button' : 'div',
      {
        type: totalStories > 0 ? 'button' : undefined,
        className: `att-col${isPeak ? ' peak' : ''}`,
        title: `${MONTH_FULL[idx]}: ${formatInt(val)} mentions`,
      },
      el('div', { className: 'att-bar-wrap' },
        el('div', { className: 'att-bar', style: `height:${pct}%` }),
      ),
      el('span', { className: 'att-lbl' }, (MONTH_SHORT[idx] ?? 'J').slice(0, 1)),
    );
    if (totalStories > 0) {
      colEl.addEventListener('click', () => {
        const mNum = idx + 1;
        if (!storyMonths.has(mNum)) return;
        if (longList) {
          scrollChronicleToMonth(mNum);
          return;
        }
        lockedMonth = lockedMonth === mNum ? null : mNum;
        applyMonthHighlight(lockedMonth);
      });
    }
    waveCols.push(colEl);
    waveBars.appendChild(colEl);
  });
  syncWaveStories = () => {
    waveCols.forEach((col, idx) => {
      const has = storyMonths.has(idx + 1);
      col.classList.toggle('has-story', has);
      if (col instanceof HTMLButtonElement) col.disabled = !has;
    });
  };
  syncWaveStories();

  const peakBadge = win.surgeRatio >= 1.5
    ? `${(MONTH_SHORT[peakIdx] ?? 'MAR').toUpperCase()}: ${win.surgeRatio.toFixed(1)}× A TYPICAL MONTH`
    : `PEAK: ${(MONTH_SHORT[peakIdx] ?? 'MAR').toUpperCase()}`;

  const peakDayText = win.peakDay
    ? `Loudest day: ${formatShortDate(win.peakDay.date)} · ${formatInt(win.peakDay.articles)} articles across ${formatInt(win.peakDay.outlets)} outlets`
    : 'Counted across 36.8 million 2026 headlines';

  const waveCard = el('div', { className: 'dossier-subcard', 'data-testid': 'country-attention-wave' },
    el('div', { className: 'dossier-subhead' },
      el('span', { className: 'ch-label' }, 'NEWS COVERAGE BY MONTH'),
      el('span', { className: 'dossier-surge-tag' }, peakBadge),
    ),
    waveBars,
    el('div', { className: 'dossier-subfoot' }, peakDayText),
  );

  // Panel 2: 2026 Geopolitical Orbit (Clickable Co-Mentioned Nations!)
  const orbitRows = el('div', { className: 'orbit-list' });
  const maxCo = win.coMentions[0]?.pct || 1;
  for (const co of win.coMentions.slice(0, 4)) {
    const canJump = Boolean(windows[co.code]);
    const barW = Math.max(12, Math.round((co.pct / maxCo) * 100));
    const rowEl = el(canJump ? 'button' : 'div', {
      type: canJump ? 'button' : undefined,
      className: `orbit-row${canJump ? ' clickable' : ''}`,
      title: canJump ? `Open ${co.name}` : undefined,
    },
      el('div', { className: 'orbit-row-head' },
        el('span', { className: 'orbit-name' }, co.name),
        el('span', { className: 'orbit-pct' }, `${co.pct}%`),
      ),
      el('div', { className: 'orbit-track' },
        el('div', { className: 'orbit-fill', style: `width:${barW}%` }),
      ),
    );
    if (canJump) {
      rowEl.addEventListener('click', () => ctx.onSelectWindow(co.code));
    }
    orbitRows.appendChild(rowEl);
  }

  const orbitCard = el('div', { className: 'dossier-subcard', 'data-testid': 'country-orbit' },
    el('div', { className: 'dossier-subhead' },
      el('span', { className: 'ch-label' }, 'NAMED ALONGSIDE'),
      el('span', { className: 'mono-dim' }, 'SAME HEADLINES'),
    ),
    orbitRows,
    el('div', { className: 'dossier-subfoot' }, 'Share of its 2026 headlines naming each country · tap to jump'),
  );

  intelGrid.append(waveCard, orbitCard);

  // Up to four full-year questions, each answered with one verified figure; the lead goes first.
  const questionList = el('div', { className: 'q-list', 'data-testid': 'country-questions' });
  const ordered = orderedQuestions(win);
  const paired = ordered.filter((q) => !(q.id === win.lead && win.leadStandsOut));
  for (const q of ordered) {
    const isLead = q.id === win.lead && win.leadStandsOut;
    const card = buildQuestionCard(q, ctx.core.lenses, isLead, null);
    if (paired.length % 2 === 1 && q === paired[paired.length - 1]) card.classList.add('q-wide');
    questionList.appendChild(card);
  }
  if (win.questions.length === 0) {
    questionList.appendChild(
      el('p', { className: 'q-empty' }, `No country-level figures were recorded for ${win.name} in 2026.`),
    );
  }

  const copeCard = buildCopeCard(win, ctx.core.lenses);
  const resilienceLine = !copeCard && win.resilience
    ? el('p', { className: 'q-note' }, `Resilience: ranked ${ordinal(win.resilience.rank)} of ${win.resilience.of} countries on ${win.resilience.asOf}.`)
    : null;

  // Share buttons (9:16 Story Dossier + 16:9 Social Dossier + 4-Card Pack)
  const shareStatus = el('span', { className: 'share-status', role: 'status', 'aria-live': 'polite' });
  const makeShareBtn = (
    label: string,
    testId: string,
    fn: () => Promise<{ method: 'share' | 'download' | 'cancelled' }>,
  ) => {
    const btn = el('button', { type: 'button', className: 'btn-share', 'data-testid': testId }, label) as HTMLButtonElement;
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      shareStatus.textContent = 'Making the image…';
      try {
        const res = await fn();
        shareStatus.textContent = res.method === 'cancelled'
          ? ''
          : res.method === 'share'
            ? 'Image shared.'
            : 'Image saved.';
      } catch {
        shareStatus.textContent = 'Could not make the image. Try again.';
      } finally {
        btn.disabled = false;
      }
    });
    return btn;
  };

  const liveUrl = win.code.length === 2
    ? buildWorldMonitorLiveUrl('/dashboard', { country: win.code, layers: 'conflicts,natural,waterways,climate' }, '09')
    : buildWorldMonitorLiveUrl('/dashboard', { view: 'global', layers: 'conflicts,natural,waterways,climate' }, '09');

  const explorerHref = buildExplorerUrl(
    win.explorerCountry
      ? buildExplorerHash({ tab: 'Timeline', month: 0, country: win.explorerCountry })
      : buildExplorerHash({ tab: 'Overview', month: 0 }),
  );

  const actionDock = el('div', { className: 'edition-actions' },
    el('div', { className: 'share-actions' },
      makeShareBtn('Save 9:16 card', 'export-9x16', () => ctx.onExportCard('9:16', 'receipt')),
      makeShareBtn('Save 16:9 card', 'export-16x9', () => ctx.onExportCard('16:9', 'receipt')),
      makeShareBtn('Save 4-card pack', 'export-pack', () => ctx.onExportStoryPack()),
    ),
    el('div', { className: 'window-ctas' },
      el('a', {
        href: liveUrl,
        target: '_blank',
        rel: 'noopener noreferrer',
        className: 'btn-primary-live',
      }, `Track ${win.code === 'GLOBAL' ? 'the world' : win.name} live →`),
      explorerHref
        ? el('a', {
            href: explorerHref,
            target: '_blank',
            rel: 'noopener noreferrer',
            className: 'btn-explorer-launch',
            'data-explorer-link': 'true',
          }, 'Explore full 2026 archive →')
        : null,
    ),
    shareStatus,
  );

  const leftCol = el('div', { className: 'edition-col-left' },
    posterHead,
    questionList,
    actionDock,
  );

  const rightCol = el('div', { className: 'edition-col-right' },
    chronicleSection,
    win.totalMentions > 0 ? intelGrid : null,
    copeCard,
    resilienceLine,
  );

  const switcher = el('div', { className: 'edition-switcher' },
    el('div', { className: 'country-picker-top' },
      el('span', { className: 'kicker-text' }, 'EDITION'),
      select,
    ),
    el('div', { className: 'edition-chips-bar' }, chipsLabel, chips),
  );

  appendChildren(wrap, [
    switcher,
    el('div', { className: 'edition-spread' }, leftCol, rightCol),
  ]);
  return wrap;
}
