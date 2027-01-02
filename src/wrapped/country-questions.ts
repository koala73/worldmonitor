import { el, svgEl } from './dom';
import type {
  CountryQuestion,
  CountryQuestionId,
  CountryWindow2026,
  LensStrip,
  QuestionSpark,
  WrappedLenses,
} from './types';

export const QUESTION_TITLES: Record<CountryQuestionId, string> = {
  hit: 'What hit it?',
  economy: 'What happened to its economy?',
  depend: 'What does it depend on?',
  unstable: 'How unstable did it get?',
  noticed: 'Who noticed?',
};

/** The lead question first, the rest in their fixed order. */
export function orderedQuestions(win: CountryWindow2026): CountryQuestion[] {
  const lead = win.questions.find((q) => q.id === win.lead);
  return lead ? [lead, ...win.questions.filter((q) => q !== lead)] : win.questions;
}

/** Where a value sits along its strip, 0 (left) to 1 (right). */
export function stripPosition(strip: LensStrip, value: number): number {
  const lo = strip.values[0] ?? 0;
  const hi = strip.values[strip.values.length - 1] ?? 1;
  if (hi === lo) return 0.5;
  const t = strip.scale === 'log'
    ? (Math.log(Math.max(value, lo)) - Math.log(lo)) / (Math.log(hi) - Math.log(lo))
    : (value - lo) / (hi - lo);
  return Math.min(1, Math.max(0, t));
}

export function ordinal(n: number): string {
  const rem100 = n % 100;
  if (rem100 >= 11 && rem100 <= 13) return `${n}th`;
  const suffix = ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th';
  return `${n}${suffix}`;
}

export function copeSentence(win: CountryWindow2026): string {
  const c = win.cope;
  if (!c) return '';
  const moved = c.growthPct < 0 ? `shrank ${Math.abs(c.growthPct).toFixed(1)}%` : `grew ${c.growthPct.toFixed(1)}%`;
  return `Ranked ${ordinal(c.rank)} of ${c.of} for resilience. IMF estimate for 2026: economy ${moved}.`;
}

function buildStrip(strip: LensStrip, value: number): HTMLElement {
  const w = 300;
  const svg = svgEl('svg', { viewBox: `0 0 ${w} 20`, class: 'q-strip', preserveAspectRatio: 'none', 'aria-hidden': 'true' });
  const x = (v: number) => 4 + stripPosition(strip, v) * (w - 8);
  for (const v of strip.values) {
    svg.appendChild(svgEl('line', { x1: x(v), x2: x(v), y1: 5, y2: 15, stroke: 'rgba(255,255,255,0.3)', 'stroke-width': 1, 'vector-effect': 'non-scaling-stroke' }));
  }
  const mine = x(value);
  svg.appendChild(svgEl('line', { x1: mine, x2: mine, y1: 1, y2: 19, stroke: 'var(--poster-accent, #44ff88)', 'stroke-width': 4, 'stroke-linecap': 'round', 'vector-effect': 'non-scaling-stroke' }));
  return el('div', { className: 'q-strip-box' },
    svg,
    el('div', { className: 'q-strip-ends' }, el('span', null, strip.lo), el('span', null, strip.hi)),
  );
}

function linePath(series: Array<number | null>, lo: number, hi: number, w: number, h: number, padY: number, slots = series.length): string {
  const span = hi - lo || 1;
  const denom = Math.max(slots - 1, 1);
  const parts: string[] = [];
  let started = false;
  for (let i = 0; i < series.length; i++) {
    const v = series[i];
    if (v === null || v === undefined || !Number.isFinite(v)) {
      started = false;
      continue;
    }
    const px = slots > 1 ? (i / denom) * w : w / 2;
    const py = padY + (1 - (v - lo) / span) * (h - padY * 2);
    parts.push(`${started ? 'L' : 'M'}${px.toFixed(1)},${py.toFixed(1)}`);
    started = true;
  }
  return parts.join(' ');
}

function buildSpark(spark: QuestionSpark): HTMLElement {
  const w = 300;
  const h = 52;
  const rawAll = spark.b ? [...spark.a, ...spark.b] : spark.a;
  const all = rawAll.filter((v): v is number => v !== null && Number.isFinite(v));
  const lo = spark.fixed ? spark.fixed[0] : Math.min(0, ...all);
  const hi = spark.fixed ? spark.fixed[1] : Math.max(...all, 1);
  const slots = Math.max(spark.a.length, spark.b?.length ?? 0);
  const svg = svgEl('svg', { viewBox: `0 0 ${w} ${h}`, class: 'q-spark', preserveAspectRatio: 'none', role: 'img', 'aria-label': spark.caption });
  if (spark.b) {
    svg.appendChild(svgEl('path', { d: linePath(spark.b, lo, hi, w, h, 4, slots), fill: 'none', stroke: 'rgba(255,255,255,0.42)', 'stroke-width': 1.6, 'stroke-dasharray': '4 3', 'vector-effect': 'non-scaling-stroke' }));
  }
  svg.appendChild(svgEl('path', { d: linePath(spark.a, lo, hi, w, h, 4, slots), fill: 'none', stroke: 'var(--poster-accent, #44ff88)', 'stroke-width': 2.2, 'vector-effect': 'non-scaling-stroke' }));
  return el('div', { className: 'q-spark-wrap' },
    el('div', { className: 'q-spark-legend' },
      el('span', null, spark.caption),
      el('span', null,
        el('span', { className: 'q-key q-key-a' }, spark.aLabel),
        spark.bLabel ? el('span', { className: 'q-key q-key-b' }, spark.bLabel) : null,
      ),
    ),
    svg,
  );
}

export function buildQuestionCard(q: CountryQuestion, lenses: WrappedLenses, isLead: boolean, extra?: HTMLElement | null): HTMLElement {
  const strip = q.strip ? lenses.strips[q.strip] : undefined;
  const figures = el('div', { className: 'q-figures' },
    el('div', { className: 'q-figure' },
      el('strong', { className: 'q-big' }, q.big),
      el('span', { className: 'q-label' }, q.label),
    ),
    q.big2 && q.label2
      ? el('div', { className: 'q-figure q-figure-second' },
          el('strong', { className: 'q-big' }, q.big2),
          el('span', { className: 'q-label' }, q.label2),
        )
      : null,
  );

  return el('section', { className: `q-card${isLead ? ' q-lead' : ''}`, 'data-question': q.id },
    el('h3', { className: 'q-title' }, QUESTION_TITLES[q.id]),
    figures,
    strip && q.value !== undefined
      ? el('div', { className: 'q-strip-wrap' },
          buildStrip(strip, q.value),
          q.rank ? el('span', { className: 'q-rank' }, q.rank) : null,
        )
      : (q.rank ? el('span', { className: 'q-rank' }, q.rank) : null),
    q.spark ? buildSpark(q.spark) : null,
    q.lines.length > 0
      ? el('ul', { className: 'q-lines' }, ...q.lines.map((line) => el('li', null, line)))
      : null,
    q.note ? el('p', { className: 'q-note' }, q.note) : null,
    extra ?? null,
  );
}

export function buildCopeCard(win: CountryWindow2026, lenses: WrappedLenses): HTMLElement | null {
  const cope = win.cope;
  if (!cope) return null;
  const { points, of } = lenses.scatter;
  const w = 320;
  const h = 170;
  const padL = 30;
  const padR = 8;
  const padT = 8;
  const padB = 20;
  const growths = points.map((p) => p[2]);
  const gLo = Math.min(...growths);
  const gHi = Math.max(...growths);
  const x = (rank: number) => padL + ((rank - 1) / Math.max(of - 1, 1)) * (w - padL - padR);
  const y = (g: number) => padT + (1 - (g - gLo) / (gHi - gLo || 1)) * (h - padT - padB);

  const svg = svgEl('svg', { viewBox: `0 0 ${w} ${h}`, class: 'cope-svg', role: 'img', 'aria-label': copeSentence(win) });
  svg.appendChild(svgEl('line', { x1: padL, x2: w - padR, y1: y(0), y2: y(0), stroke: 'rgba(255,255,255,0.28)', 'stroke-width': 1 }));
  svg.appendChild(svgEl('text', { x: padL - 4, y: y(0) + 3, class: 'cope-axis', 'text-anchor': 'end' }, '0%'));
  svg.appendChild(svgEl('text', { x: padL - 4, y: y(gHi) + 6, class: 'cope-axis', 'text-anchor': 'end' }, `+${Math.round(gHi)}`));
  svg.appendChild(svgEl('text', { x: padL - 4, y: y(gLo), class: 'cope-axis', 'text-anchor': 'end' }, `−${Math.round(Math.abs(gLo))}`));
  for (const [code, rank, growth] of points) {
    if (code === win.code) continue;
    svg.appendChild(svgEl('circle', { cx: x(rank), cy: y(growth), r: 2, fill: 'rgba(255,255,255,0.34)' }));
  }
  const cx = x(cope.rank);
  const cy = y(cope.growthPct);
  svg.appendChild(svgEl('circle', { cx, cy, r: 5.5, fill: 'var(--poster-accent, #44ff88)', stroke: '#060908', 'stroke-width': 1.5 }));
  const labelRight = cx < w * 0.62;
  svg.appendChild(svgEl('text', {
    x: labelRight ? cx + 9 : cx - 9,
    y: cy + (cy < 24 ? 12 : -7),
    class: 'cope-me',
    'text-anchor': labelRight ? 'start' : 'end',
  }, win.name));
  svg.appendChild(svgEl('text', { x: padL, y: h - 5, class: 'cope-axis' }, '← ranked sturdier'));
  svg.appendChild(svgEl('text', { x: w - padR, y: h - 5, class: 'cope-axis', 'text-anchor': 'end' }, 'ranked weaker →'));

  return el('section', { className: 'q-card cope-card', 'data-testid': 'country-cope' },
    el('h3', { className: 'q-title' }, 'Built to cope, and the year it got'),
    svg,
    el('p', { className: 'cope-text' }, copeSentence(win), cope.verdict ? ` ${cope.verdict}` : ''),
    el('p', { className: 'q-note' },
      `Each dot is a country. Across: WorldMonitor resilience ranking on ${lenses.scatter.resilienceAsOf}. Up: the IMF's October estimate of 2026 growth. The ranking was taken after the year ended; it is not a forecast.`),
  );
}
