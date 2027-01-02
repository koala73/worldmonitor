import { geoMercator, geoNaturalEarth1, geoPath, type GeoPermissibleObjects } from 'd3-geo';
import { ARCHETYPES } from './archetypes';
import { copeSentence, orderedQuestions, QUESTION_TITLES, stripPosition } from './country-questions';
import type { CountryQuestion, CountryWindow2026, LensStrip, Wrapped2026Core, WrappedLenses } from './types';

export type ShareCardFormat = '9:16' | '16:9';
export type EvidenceCardKind = 'receipt' | 'decoy' | 'blindspot' | 'artemis';

const FONT_SANS = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
const FONT_MONO = '"SF Mono", Monaco, "Cascadia Code", ui-monospace, monospace';
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const ATLAS_NAME_ALIASES: Record<string, string[]> = {
  'United States': ['United States of America', 'United States'],
  'DR Congo': ['Dem. Rep. Congo', 'Democratic Republic of the Congo'],
  'Republic of the Congo': ['Congo', 'Republic of the Congo'],
  'South Sudan': ['S. Sudan', 'South Sudan'],
  'Central African Republic': ['Central African Rep.', 'Central African Republic'],
  'Bosnia and Herzegovina': ['Bosnia and Herz.', 'Bosnia and Herzegovina'],
  'Dominican Republic': ['Dominican Rep.', 'Dominican Republic'],
  'Czech Republic': ['Czechia', 'Czech Republic'],
  'Ivory Coast': ["Côte d'Ivoire", 'Ivory Coast'],
  'Eswatini': ['eSwatini', 'Eswatini', 'Swaziland'],
  'Republic of Serbia': ['Serbia', 'Republic of Serbia'],
  'North Macedonia': ['Macedonia', 'North Macedonia'],
  'Equatorial Guinea': ['Eq. Guinea', 'Equatorial Guinea'],
  'East Timor': ['Timor-Leste', 'East Timor'],
  'Western Sahara': ['W. Sahara', 'Western Sahara'],
};

function formatDateShort(iso: string): string {
  const parts = iso.split('-');
  const m = Number(parts[1] ?? 1) - 1;
  const d = Number(parts[2] ?? 1);
  return `${MONTHS_SHORT[m] ?? 'Jan'} ${d}`;
}

function findCountryFeature(landGeo: GeoPermissibleObjects | null, name: string): GeoPermissibleObjects | null {
  if (!landGeo || typeof landGeo !== 'object' || !('features' in landGeo)) return null;
  const feats = (landGeo as { features?: Array<{ properties?: { name?: string } }> }).features;
  if (!Array.isArray(feats)) return null;
  const targets = new Set((ATLAS_NAME_ALIASES[name] ?? [name]).map((s) => s.toLowerCase()));
  for (const f of feats) {
    const fn = f.properties?.name?.toLowerCase();
    if (fn && targets.has(fn)) return f as unknown as GeoPermissibleObjects;
  }
  return null;
}

function wrapLines(ctx: CanvasRenderingContext2D, text: string, maxWidth: number, maxLines: number): string[] {
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate;
    } else {
      if (current) lines.push(current);
      if (lines.length >= maxLines) return lines;
      current = word;
    }
  }
  if (current && lines.length < maxLines) lines.push(current);
  return lines;
}

function drawPosterBackdrop(ctx: CanvasRenderingContext2D, w: number, h: number, accent: string, glow: string): void {
  ctx.fillStyle = '#060908';
  ctx.fillRect(0, 0, w, h);

  // Subtle ambient radial poster glow (tasteful WorldMonitor dark, not neon slop)
  const rad = ctx.createRadialGradient(w * 0.78, h * 0.18, 20, w * 0.72, h * 0.25, Math.max(w, h) * 0.72);
  rad.addColorStop(0, glow);
  rad.addColorStop(1, 'rgba(6, 9, 8, 0)');
  ctx.fillStyle = rad;
  ctx.fillRect(0, 0, w, h);

  // Hairline grid
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.035)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = 56; x < w; x += 56) {
    ctx.moveTo(x, 0);
    ctx.lineTo(x, h);
  }
  for (let y = 56; y < h; y += 56) {
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
  }
  ctx.stroke();

  // Signature WorldMonitor left edge stripe
  ctx.fillStyle = accent;
  ctx.fillRect(0, 0, 12, h);
}

function buildSensorHudLine(win: CountryWindow2026): string {
  const s = win.sensors;
  const parts: string[] = [];
  if (s.conflicts >= 15) parts.push(`${s.conflicts.toLocaleString('en-US')} RECORDED ATTACKS`);
  if (s.wildfires > 0) parts.push(`${s.wildfires.toLocaleString('en-US')} WILDFIRES`);
  if (s.quakesM5 > 0) parts.push(`${s.quakesM5} QUAKES OF M5 OR MORE`);
  const hydro = s.floods + s.storms;
  if (hydro > 0) parts.push(`${hydro} FLOODS/STORMS`);
  if (s.volcanoes > 0) parts.push(`${s.volcanoes} ${s.volcanoes === 1 ? 'VOLCANO' : 'VOLCANOES'}`);
  if (s.conflicts >= 15 && win.hotspots.length > 0 && win.code !== 'GLOBAL') {
    parts.push(`MOST: ${win.hotspots.slice(0, 3).map((h) => h.name.toUpperCase()).join(', ')}`);
  } else if (win.chokepoint.direct) {
    parts.push(win.chokepoint.name.toUpperCase());
  }
  return parts.length > 0
    ? parts.join('  ·  ')
    : `${win.region.toUpperCase()}  ·  ${win.centroid[1].toFixed(1)}°N ${win.centroid[0].toFixed(1)}°E`;
}

function drawCountryTacticalMap(
  ctx: CanvasRenderingContext2D,
  landGeo: GeoPermissibleObjects | null,
  core: Wrapped2026Core,
  win: CountryWindow2026,
  x: number,
  y: number,
  w: number,
  h: number,
  accent: string,
  isStory: boolean,
): void {
  const hudH = isStory ? 40 : 28;
  ctx.save();
  ctx.fillStyle = '#020b09';
  ctx.fillRect(x, y, w, h);

  // Subtle radar crosshair grid inside map viewport
  ctx.strokeStyle = 'rgba(45, 138, 110, 0.14)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  const step = isStory ? 48 : 36;
  for (let gx = x + step; gx < x + w; gx += step) {
    ctx.moveTo(gx, y);
    ctx.lineTo(gx, y + h - hudH);
  }
  for (let gy = y + step; gy < y + h - hudH; gy += step) {
    ctx.moveTo(x, gy);
    ctx.lineTo(x + w, gy);
  }
  ctx.stroke();

  ctx.beginPath();
  ctx.rect(x, y, w, h - hudH);
  ctx.clip();

  if (landGeo) {
    const isGlobal = win.code === 'GLOBAL';
    let proj: ReturnType<typeof geoNaturalEarth1> | ReturnType<typeof geoMercator>;
    if (isGlobal) {
      proj = geoNaturalEarth1().fitExtent([[x + 12, y + 10], [x + w - 12, y + h - hudH - 10]], landGeo);
    } else {
      const [bx0, by0, bx1, by1] = win.bbox;
      const padLon = Math.max(1.2, (bx1 - bx0) * 0.28);
      const padLat = Math.max(0.9, (by1 - by0) * 0.28);
      const x0 = Math.max(-179, bx0 - padLon);
      const x1 = Math.min(179, bx1 + padLon);
      const y0 = Math.max(-72, by0 - padLat);
      const y1 = Math.min(76, by1 + padLat);
      // Use MultiPoint so d3-geo spherical polygon winding never inverts to the whole globe!
      const bboxFeature: GeoPermissibleObjects = {
        type: 'MultiPoint',
        coordinates: [
          [x0, y0],
          [x1, y0],
          [x1, y1],
          [x0, y1],
          [(x0 + x1) / 2, (y0 + y1) / 2],
        ],
      };
      proj = geoMercator().fitExtent([[x + 16, y + 14], [x + w - 16, y + h - hudH - 14]], bboxFeature);
    }

    const path = geoPath(proj, ctx);
    ctx.beginPath();
    path(landGeo);
    ctx.fillStyle = '#092018';
    ctx.fill();
    ctx.strokeStyle = '#1c6b53';
    ctx.lineWidth = isStory ? 1.2 : 0.9;
    ctx.stroke();

    // Highlight exact selected country polygon when zooming in
    if (!isGlobal) {
      const countryFeat = findCountryFeature(landGeo, win.name);
      if (countryFeat) {
        ctx.beginPath();
        path(countryFeat);
        ctx.fillStyle = accent;
        ctx.globalAlpha = 0.16;
        ctx.fill();
        ctx.globalAlpha = 0.85;
        ctx.strokeStyle = accent;
        ctx.lineWidth = isStory ? 2.4 : 1.7;
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
    }

    // Plot REAL 2026 inside-border telemetry pins!
    const pinScale = isStory ? 1.35 : 0.95;
    for (const [lon, lat, kind] of win.pins) {
      const pt = proj([lon, lat]);
      if (!pt) continue;
      if (kind === 'c') {
        ctx.beginPath();
        ctx.arc(pt[0], pt[1], 10 * pinScale, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(239, 68, 68, 0.24)';
        ctx.fill();
        ctx.beginPath();
        ctx.arc(pt[0], pt[1], 4.2 * pinScale, 0, Math.PI * 2);
        ctx.fillStyle = '#ef4444';
        ctx.fill();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 0.9;
        ctx.stroke();
      } else if (kind === 'w') {
        ctx.beginPath();
        ctx.arc(pt[0], pt[1], 3.8 * pinScale, 0, Math.PI * 2);
        ctx.fillStyle = '#f97316';
        ctx.fill();
      } else if (kind === 'f') {
        ctx.beginPath();
        ctx.arc(pt[0], pt[1], 4.6 * pinScale, 0, Math.PI * 2);
        ctx.fillStyle = '#eab308';
        ctx.fill();
      } else {
        ctx.beginPath();
        ctx.arc(pt[0], pt[1], 6.5 * pinScale, 0, Math.PI * 2);
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 1.6;
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(pt[0], pt[1], 2.8 * pinScale, 0, Math.PI * 2);
        ctx.fillStyle = '#38bdf8';
        ctx.fill();
      }
    }

    // Plot direct bordering chokepoint marker when applicable
    if (win.chokepoint.direct && !isGlobal) {
      const cp = core.beat02.chokepoints.find((c) => c.name === win.chokepoint.name);
      if (cp) {
        const cpPt = proj([cp.lon, cp.lat]);
        if (cpPt && cpPt[0] > x + 10 && cpPt[0] < x + w - 10 && cpPt[1] > y + 10 && cpPt[1] < y + h - hudH - 10) {
          ctx.beginPath();
          ctx.arc(cpPt[0], cpPt[1], 8 * pinScale, 0, Math.PI * 2);
          ctx.strokeStyle = '#44ff88';
          ctx.lineWidth = 1.8;
          ctx.stroke();
          ctx.beginPath();
          ctx.arc(cpPt[0], cpPt[1], 3.6 * pinScale, 0, Math.PI * 2);
          ctx.fillStyle = '#44ff88';
          ctx.fill();
        }
      }
    }

    // If no pins exist (sparse/peaceful country), show clean centroid crosshair beacon
    if (win.pins.length === 0) {
      const pt = proj(win.centroid);
      if (pt) {
        ctx.beginPath();
        ctx.arc(pt[0], pt[1], isStory ? 22 : 15, 0, Math.PI * 2);
        ctx.strokeStyle = accent;
        ctx.globalAlpha = 0.4;
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.globalAlpha = 1;
        ctx.beginPath();
        ctx.arc(pt[0], pt[1], isStory ? 6 : 4.5, 0, Math.PI * 2);
        ctx.fillStyle = accent;
        ctx.fill();
      }
    }
  }
  ctx.restore();

  // Tactical HUD bar at bottom of map
  ctx.fillStyle = 'rgba(4, 14, 11, 0.92)';
  ctx.fillRect(x, y + h - hudH, w, hudH);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.1)';
  ctx.lineWidth = 1.2;
  ctx.strokeRect(x, y, w, h);
  ctx.beginPath();
  ctx.moveTo(x, y + h - hudH);
  ctx.lineTo(x + w, y + h - hudH);
  ctx.stroke();

  // Live dot + sensor summary
  ctx.fillStyle = accent;
  ctx.beginPath();
  ctx.arc(x + (isStory ? 18 : 13), y + h - hudH / 2, isStory ? 5 : 3.5, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = '#d7e2dd';
  const hudText = buildSensorHudLine(win);
  drawFittedSingleLine(
    ctx,
    hudText,
    x + (isStory ? 34 : 24),
    y + h - hudH / 2 + (isStory ? 6 : 4),
    w - (isStory ? 48 : 34),
    700,
    isStory ? 16 : 11,
    isStory ? 12 : 9,
    FONT_MONO,
  );
}

function drawAttentionWaveformBox(
  ctx: CanvasRenderingContext2D,
  win: CountryWindow2026,
  x: number,
  y: number,
  w: number,
  h: number,
  accent: string,
  isStory: boolean,
): void {
  ctx.fillStyle = '#0d1311';
  ctx.fillRect(x, y, w, h);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.09)';
  ctx.lineWidth = 1.2;
  ctx.strokeRect(x, y, w, h);

  const monthly = win.monthlyMentions.length === 12 ? win.monthlyMentions : Array(12).fill(0);
  const maxM = Math.max(...monthly, 1);
  let peakIdx = 0;
  for (let i = 1; i < 12; i++) {
    if ((monthly[i] ?? 0) > (monthly[peakIdx] ?? 0)) peakIdx = i;
  }

  const px = isStory ? 20 : 14;
  ctx.fillStyle = '#8b9591';
  ctx.font = `700 ${isStory ? 16 : 11}px ${FONT_MONO}`;
  ctx.fillText('NEWS COVERAGE BY MONTH', x + px, y + (isStory ? 32 : 21));

  const surgeLbl = win.surgeRatio >= 1.5
    ? `${(MONTHS_SHORT[peakIdx] ?? 'MAR').toUpperCase()}: ${win.surgeRatio.toFixed(1)}× USUAL`
    : `PEAK: ${(MONTHS_SHORT[peakIdx] ?? 'MAR').toUpperCase()}`;
  ctx.fillStyle = accent;
  ctx.textAlign = 'right';
  ctx.fillText(surgeLbl, x + w - px, y + (isStory ? 32 : 21));
  ctx.textAlign = 'left';

  const chartTop = y + (isStory ? 50 : 32);
  const chartBottom = y + h - (isStory ? 56 : 36);
  const chartH = Math.max(24, chartBottom - chartTop);
  const barAreaW = w - px * 2;
  const gap = isStory ? 7 : 5;
  const barW = (barAreaW - gap * 11) / 12;

  for (let i = 0; i < 12; i++) {
    const val = monthly[i] ?? 0;
    const bh = Math.max(4, Math.round((val / maxM) * chartH));
    const bx = x + px + i * (barW + gap);
    const by = chartBottom - bh;
    const isPeak = i === peakIdx && val > 0;
    ctx.fillStyle = isPeak ? accent : 'rgba(68, 255, 136, 0.36)';
    ctx.fillRect(bx, by, barW, bh);

    ctx.fillStyle = isPeak ? '#ffffff' : '#7a8782';
    ctx.font = `${isPeak ? 800 : 600} ${isStory ? 13 : 9.5}px ${FONT_MONO}`;
    ctx.textAlign = 'center';
    ctx.fillText((MONTHS_SHORT[i] ?? 'J').slice(0, 1), bx + barW / 2, chartBottom + (isStory ? 18 : 13));
  }
  ctx.textAlign = 'left';

  const footText = win.peakDay
    ? `Loudest day: ${formatDateShort(win.peakDay.date)} · ${win.peakDay.articles.toLocaleString('en-US')} articles · ${win.peakDay.outlets.toLocaleString('en-US')} outlets`
    : 'Measured across 36.8M archived 2026 headlines';
  ctx.fillStyle = '#aeb9b4';
  drawFittedSingleLine(
    ctx,
    footText,
    x + px,
    y + h - (isStory ? 14 : 9),
    w - px * 2,
    600,
    isStory ? 14 : 10.5,
    isStory ? 11 : 8.5,
    FONT_MONO,
  );
}

function drawGeopoliticalOrbitBox(
  ctx: CanvasRenderingContext2D,
  win: CountryWindow2026,
  x: number,
  y: number,
  w: number,
  h: number,
  accent: string,
  isStory: boolean,
): void {
  ctx.fillStyle = '#0d1311';
  ctx.fillRect(x, y, w, h);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.09)';
  ctx.lineWidth = 1.2;
  ctx.strokeRect(x, y, w, h);

  const px = isStory ? 20 : 14;
  ctx.fillStyle = '#8b9591';
  ctx.font = `700 ${isStory ? 16 : 11}px ${FONT_MONO}`;
  ctx.fillText('NAMED ALONGSIDE', x + px, y + (isStory ? 32 : 21));

  ctx.textAlign = 'right';
  ctx.fillText('SAME HEADLINES', x + w - px, y + (isStory ? 32 : 21));
  ctx.textAlign = 'left';

  const items = win.coMentions.slice(0, 4);
  const maxPct = items[0]?.pct || 1;

  if (isStory) {
    let cy = y + 68;
    for (const co of items) {
      ctx.fillStyle = '#eef4f1';
      ctx.font = `700 20px ${FONT_SANS}`;
      ctx.fillText(co.name, x + px, cy);

      ctx.fillStyle = accent;
      ctx.font = `800 19px ${FONT_MONO}`;
      ctx.textAlign = 'right';
      ctx.fillText(`${co.pct}%`, x + w - px, cy);
      ctx.textAlign = 'left';

      const trackW = w - px * 2;
      ctx.fillStyle = 'rgba(255, 255, 255, 0.08)';
      ctx.fillRect(x + px, cy + 10, trackW, 8);
      ctx.fillStyle = accent;
      ctx.fillRect(x + px, cy + 10, Math.max(12, Math.round((co.pct / maxPct) * trackW)), 8);
      cy += 44;
    }
    ctx.fillStyle = '#8b9591';
    drawFittedSingleLine(ctx, 'Share of its headlines naming each country', x + px, y + h - 14, w - px * 2, 600, 14, 11, FONT_MONO);
  } else {
    // 2x2 grid in 16:9 widescreen box
    const colGap = 18;
    const colW = (w - px * 2 - colGap) / 2;
    items.forEach((co, idx) => {
      const col = idx % 2;
      const row = Math.floor(idx / 2);
      const cx = x + px + col * (colW + colGap);
      const cy = y + 52 + row * 44;

      ctx.fillStyle = '#eef4f1';
      drawFittedSingleLine(ctx, co.name, cx, cy, colW - 44, 700, 15, 12, FONT_SANS);

      ctx.fillStyle = accent;
      ctx.font = `800 14px ${FONT_MONO}`;
      ctx.textAlign = 'right';
      ctx.fillText(`${co.pct}%`, cx + colW, cy);
      ctx.textAlign = 'left';

      ctx.fillStyle = 'rgba(255, 255, 255, 0.08)';
      ctx.fillRect(cx, cy + 8, colW, 6);
      ctx.fillStyle = accent;
      ctx.fillRect(cx, cy + 8, Math.max(10, Math.round((co.pct / maxPct) * colW)), 6);
    });
    ctx.fillStyle = '#8b9591';
    drawFittedSingleLine(
      ctx,
      'Top nations co-mentioned across 36.8M archived 2026 headlines',
      x + px,
      y + h - 10,
      w - px * 2,
      600,
      10.5,
      9,
      FONT_MONO,
    );
  }
}

export function renderShareCardCanvas(opts: {
  format: ShareCardFormat;
  kind: EvidenceCardKind;
  core: Wrapped2026Core;
  windowData: CountryWindow2026;
  landGeo: GeoPermissibleObjects | null;
}): HTMLCanvasElement {
  const { format, kind, core, windowData, landGeo } = opts;
  const isStory = format === '9:16';
  const w = isStory ? 1080 : 1200;
  const h = isStory ? 1920 : 675;

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Unable to create share card Canvas2D');

  const arch = ARCHETYPES[windowData.archetypeId];
  const accent = kind === 'decoy'
    ? '#ef4444'
    : kind === 'blindspot'
      ? '#eab308'
      : kind === 'artemis'
        ? '#3b82f6'
        : arch.accent;
  const glow = kind === 'decoy'
    ? 'rgba(239, 68, 68, 0.22)'
    : kind === 'blindspot'
      ? 'rgba(234, 179, 8, 0.22)'
      : kind === 'artemis'
        ? 'rgba(59, 130, 246, 0.24)'
        : arch.glow;

  drawPosterBackdrop(ctx, w, h, accent, glow);

  const pad = isStory ? 60 : 44;

  // Header
  ctx.fillStyle = '#44ff88';
  ctx.font = `700 ${isStory ? 22 : 15}px ${FONT_MONO}`;
  ctx.fillText('WORLDMONITOR · EARTH WRAPPED 2026', pad, isStory ? 78 : 44);

  ctx.fillStyle = accent;
  ctx.textAlign = 'right';
  const rightHeader = kind === 'receipt'
    ? 'ONE COUNTRY, ONE YEAR'
    : '2026 IN REVIEW';
  ctx.fillText(rightHeader, w - pad, isStory ? 78 : 44);
  ctx.textAlign = 'left';

  ctx.strokeStyle = 'rgba(255, 255, 255, 0.1)';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(pad, isStory ? 104 : 60);
  ctx.lineTo(w - pad, isStory ? 104 : 60);
  ctx.stroke();

  if (kind === 'receipt') {
    drawCountryPoster(ctx, w, h, pad, isStory, core, windowData, arch, landGeo);
  } else if (kind === 'decoy') {
    drawDecoyPoster(ctx, w, h, pad, isStory, core);
  } else if (kind === 'blindspot') {
    drawBlindspotPoster(ctx, w, h, pad, isStory, core);
  } else {
    drawArtemisPoster(ctx, w, h, pad, isStory);
  }

  // Clean non-overlapping footer
  const footNote = kind === 'receipt'
    ? 'Conflict deaths Jan–Nov · ship calls to 27 Dec · oil to Oct · ranking dated 1 Jan 2027'
    : '36.8M headlines · 32,495 geolocated sensors · Conflicts Jan–Nov · UN midyear snapshot';
  const footY = h - (isStory ? 48 : 28);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.1)';
  ctx.beginPath();
  ctx.moveTo(pad, footY - (isStory ? 60 : 24));
  ctx.lineTo(w - pad, footY - (isStory ? 60 : 24));
  ctx.stroke();

  if (isStory) {
    ctx.fillStyle = '#8b9591';
    ctx.font = `500 16px ${FONT_MONO}`;
    ctx.fillText(footNote, pad, footY - 26);
    ctx.fillStyle = '#44ff88';
    ctx.font = `700 22px ${FONT_MONO}`;
    ctx.fillText('www.worldmonitor.app/wrapped-2026', pad, footY + 10);
  } else {
    ctx.fillStyle = '#8b9591';
    ctx.font = `500 12px ${FONT_MONO}`;
    ctx.fillText(footNote, pad, footY);
    ctx.fillStyle = '#44ff88';
    ctx.font = `700 13.5px ${FONT_MONO}`;
    ctx.textAlign = 'right';
    ctx.fillText('www.worldmonitor.app/wrapped-2026', w - pad, footY);
    ctx.textAlign = 'left';
  }

  return canvas;
}

/** Draws text wrapped to `maxLines`, shrinking the type until all of it fits. Returns the y below the last line. */
function drawFittedParagraph(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  maxWidth: number,
  maxLines: number,
  weight: number,
  maxSize: number,
  minSize: number,
  family: string,
): number {
  let size = maxSize;
  let lines: string[] = [];
  for (; size >= minSize; size -= 1) {
    ctx.font = `${weight} ${size}px ${family}`;
    lines = wrapLines(ctx, text, maxWidth, 99);
    if (lines.length <= maxLines) break;
  }
  size = Math.max(size, minSize);
  ctx.font = `${weight} ${size}px ${family}`;
  const lineH = Math.round(size * 1.28);
  let cy = y + size;
  for (const line of lines) {
    ctx.fillText(line, x, cy, maxWidth);
    cy += lineH;
  }
  return cy - size + Math.round(size * 0.3);
}

function drawLensStrip(
  ctx: CanvasRenderingContext2D,
  strip: LensStrip,
  value: number,
  x: number,
  y: number,
  w: number,
  tickH: number,
  accent: string,
  fontSize: number,
): number {
  ctx.save();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
  ctx.lineWidth = Math.max(1, tickH / 18);
  for (const v of strip.values) {
    const px = x + stripPosition(strip, v) * w;
    ctx.beginPath();
    ctx.moveTo(px, y + tickH * 0.25);
    ctx.lineTo(px, y + tickH * 0.8);
    ctx.stroke();
  }
  const mine = x + stripPosition(strip, value) * w;
  ctx.strokeStyle = accent;
  ctx.lineWidth = Math.max(3, tickH / 5);
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(mine, y);
  ctx.lineTo(mine, y + tickH);
  ctx.stroke();
  ctx.fillStyle = '#8b9591';
  ctx.font = `500 ${fontSize}px ${FONT_MONO}`;
  ctx.fillText(strip.lo, x, y + tickH + fontSize + 4);
  ctx.textAlign = 'right';
  ctx.fillText(strip.hi, x + w, y + tickH + fontSize + 4);
  ctx.restore();
  return y + tickH + fontSize + 10;
}

/** The lead question: its figure set largest, with the all-countries strip. Returns the y below it. */
function drawLeadQuestion(
  ctx: CanvasRenderingContext2D,
  q: CountryQuestion,
  lenses: WrappedLenses,
  x: number,
  y: number,
  w: number,
  accent: string,
  k: number,
  maxLines: number,
  standsOut: boolean,
): number {
  const inner = w - 48 * k;
  const tx = x + 24 * k;
  const startY = y;
  let cy = y + 22 * k;

  ctx.fillStyle = '#9aa5a0';
  ctx.font = `700 ${Math.round(19 * k)}px ${FONT_MONO}`;
  ctx.fillText(QUESTION_TITLES[q.id].toUpperCase(), tx, cy + 18 * k);
  cy += 34 * k;

  // An ordinary figure is set smaller and in white, so it does not read as the year's headline.
  ctx.fillStyle = standsOut ? accent : '#ffffff';
  const bigSize = Math.round((standsOut ? 118 : 70) * k);
  drawFittedSingleLine(ctx, q.big, tx, cy + bigSize * 0.86, inner, 800, bigSize, Math.round(60 * k), FONT_SANS);
  cy += bigSize * 0.98;

  ctx.fillStyle = '#ffffff';
  cy = drawFittedParagraph(ctx, q.label, tx, cy, inner, 2, 600, Math.round(29 * k), Math.round(20 * k), FONT_SANS) + 8 * k;

  if (q.big2 && q.label2) {
    ctx.fillStyle = '#ffffff';
    ctx.font = `800 ${Math.round(46 * k)}px ${FONT_SANS}`;
    const bw = ctx.measureText(q.big2).width;
    ctx.fillText(q.big2, tx, cy + 44 * k);
    ctx.fillStyle = '#c2cbc7';
    drawFittedParagraph(ctx, q.label2, tx + bw + 16 * k, cy + 6 * k, inner - bw - 16 * k, 2, 500, Math.round(22 * k), Math.round(15 * k), FONT_SANS);
    cy += 64 * k;
  }

  const strip = q.strip ? lenses.strips[q.strip] : undefined;
  if (strip && q.value !== undefined) {
    cy = drawLensStrip(ctx, strip, q.value, tx, cy + 6 * k, inner, 44 * k, accent, Math.round(16 * k)) + 6 * k;
  }
  if (q.rank) {
    ctx.fillStyle = '#ffffff';
    drawFittedSingleLine(ctx, q.rank, tx, cy + 24 * k, inner, 700, Math.round(25 * k), Math.round(16 * k), FONT_SANS);
    cy += 38 * k;
  }
  ctx.fillStyle = '#d5ddd9';
  for (const line of q.lines.slice(0, maxLines)) {
    cy = drawFittedParagraph(ctx, line, tx, cy, inner, 2, 500, Math.round(23 * k), Math.round(17 * k), FONT_SANS) + 4 * k;
  }
  if (q.note) {
    ctx.fillStyle = '#9aa5a0';
    cy = drawFittedParagraph(ctx, q.note, tx, cy + 2 * k, inner, 2, 500, Math.round(21 * k), Math.round(15 * k), FONT_SANS) + 4 * k;
  }
  cy += 14 * k;

  ctx.strokeStyle = accent;
  ctx.lineWidth = 2;
  ctx.strokeRect(x, startY, w, cy - startY);
  ctx.fillStyle = accent;
  ctx.fillRect(x, startY, 6 * k, cy - startY);
  return cy;
}

/** A smaller card for each of the other questions. */
function drawCompactQuestion(
  ctx: CanvasRenderingContext2D,
  q: CountryQuestion,
  x: number,
  y: number,
  w: number,
  h: number,
  k: number,
): void {
  ctx.fillStyle = '#0d1311';
  ctx.fillRect(x, y, w, h);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.1)';
  ctx.lineWidth = 1.5;
  ctx.strokeRect(x, y, w, h);
  const tx = x + 20 * k;
  const inner = w - 40 * k;

  ctx.fillStyle = '#9aa5a0';
  drawFittedSingleLine(ctx, QUESTION_TITLES[q.id].toUpperCase(), tx, y + 34 * k, inner, 700, Math.round(16 * k), Math.round(11 * k), FONT_MONO);
  ctx.fillStyle = '#ffffff';
  drawFittedSingleLine(ctx, q.big, tx, y + 96 * k, inner, 800, Math.round(58 * k), Math.round(34 * k), FONT_SANS);
  ctx.fillStyle = '#c2cbc7';
  const labelBottom = drawFittedParagraph(ctx, q.label, tx, y + 108 * k, inner, 3, 500, Math.round(20 * k), Math.round(14 * k), FONT_SANS);
  // The second line is drawn only when it fits whole inside the card.
  const extra = q.rank ?? q.lines[0];
  const extraMin = Math.round(13 * k);
  const room = y + h - 12 * k - (labelBottom + 4 * k);
  const extraLines = Math.min(2, Math.floor(room / (extraMin * 1.28)));
  if (extra && extraLines >= 1) {
    ctx.font = `600 ${extraMin}px ${FONT_SANS}`;
    if (wrapLines(ctx, extra, inner, 99).length <= extraLines) {
      const extraMax = Math.max(extraMin, Math.min(Math.round(18 * k), Math.floor(room / (extraLines * 1.28))));
      ctx.fillStyle = '#eef3f0';
      drawFittedParagraph(ctx, extra, tx, labelBottom + 4 * k, inner, extraLines, 600, extraMax, extraMin, FONT_SANS);
    }
  }
}

function drawCopeScatter(
  ctx: CanvasRenderingContext2D,
  win: CountryWindow2026,
  lenses: WrappedLenses,
  x: number,
  y: number,
  w: number,
  h: number,
  accent: string,
  k: number,
): void {
  const cope = win.cope;
  if (!cope) return;
  ctx.fillStyle = '#0d1311';
  ctx.fillRect(x, y, w, h);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.1)';
  ctx.lineWidth = 1.5;
  ctx.strokeRect(x, y, w, h);

  const tx = x + 20 * k;
  ctx.fillStyle = '#9aa5a0';
  ctx.font = `700 ${Math.round(16 * k)}px ${FONT_MONO}`;
  ctx.fillText('BUILT TO COPE, AND THE YEAR IT GOT', tx, y + 32 * k);

  const textH = 74 * k;
  const px0 = x + 64 * k;
  const px1 = x + w - 24 * k;
  const py0 = y + 50 * k;
  const py1 = y + h - textH - 34 * k;
  const { points, of } = lenses.scatter;
  const growths = points.map((p) => p[2]);
  const gLo = Math.min(...growths);
  const gHi = Math.max(...growths);
  const sx = (rank: number) => px0 + ((rank - 1) / Math.max(of - 1, 1)) * (px1 - px0);
  const sy = (g: number) => py0 + (1 - (g - gLo) / (gHi - gLo || 1)) * (py1 - py0);

  ctx.strokeStyle = 'rgba(255, 255, 255, 0.3)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(px0, sy(0));
  ctx.lineTo(px1, sy(0));
  ctx.stroke();
  ctx.fillStyle = '#8b9591';
  ctx.font = `500 ${Math.round(14 * k)}px ${FONT_MONO}`;
  ctx.textAlign = 'right';
  ctx.fillText('0%', px0 - 8 * k, sy(0) + 5 * k);
  ctx.fillText(`+${Math.round(gHi)}`, px0 - 8 * k, sy(gHi) + 12 * k);
  ctx.fillText(`−${Math.round(Math.abs(gLo))}`, px0 - 8 * k, sy(gLo));
  ctx.fillText('ranked weaker →', px1, py1 + 24 * k);
  ctx.textAlign = 'left';
  ctx.fillText('← ranked sturdier', px0, py1 + 24 * k);

  ctx.fillStyle = 'rgba(255, 255, 255, 0.36)';
  for (const [code, rank, growth] of points) {
    if (code === win.code) continue;
    ctx.beginPath();
    ctx.arc(sx(rank), sy(growth), 3.2 * k, 0, Math.PI * 2);
    ctx.fill();
  }
  const cx = sx(cope.rank);
  const cy = sy(cope.growthPct);
  ctx.fillStyle = accent;
  ctx.beginPath();
  ctx.arc(cx, cy, 10 * k, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#ffffff';
  ctx.font = `800 ${Math.round(19 * k)}px ${FONT_SANS}`;
  const labelRight = cx < x + w * 0.62;
  ctx.textAlign = labelRight ? 'left' : 'right';
  ctx.fillText(win.name, labelRight ? cx + 16 * k : cx - 16 * k, cy + (cy < py0 + 24 * k ? 22 * k : -12 * k));
  ctx.textAlign = 'left';

  ctx.fillStyle = '#eef3f0';
  const sentence = `${copeSentence(win)}${cope.verdict ? ` ${cope.verdict}` : ''} Ranking taken ${lenses.scatter.resilienceAsOf}.`;
  drawFittedParagraph(ctx, sentence, tx, y + h - textH, w - 40 * k, 2, 500, Math.round(20 * k), Math.round(13 * k), FONT_SANS);
}

function drawCountryPoster(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  pad: number,
  isStory: boolean,
  core: Wrapped2026Core,
  win: CountryWindow2026,
  arch: (typeof ARCHETYPES)[keyof typeof ARCHETYPES],
  landGeo: GeoPermissibleObjects | null,
): void {
  const innerW = w - pad * 2;
  const questions = orderedQuestions(win);
  const lead = questions[0];
  const others = questions.slice(1);
  // The scatter goes on the image only for countries far from the pack.
  const showScatter = Boolean(win.cope?.outlier);

  if (isStory) {
    const bottom = h - 124;
    ctx.fillStyle = '#ffffff';
    drawFittedSingleLine(ctx, win.name.toUpperCase(), pad, 186, innerW, 800, 66, 40, FONT_SANS);
    ctx.fillStyle = arch.accent;
    drawFittedSingleLine(ctx, win.headline, pad, 232, innerW, 800, 32, 22, FONT_SANS);

    const gap = 18;
    const rows = Math.ceil(Math.min(others.length, showScatter ? 2 : 4) / 2);
    const cardH = 230;
    const scatterH = showScatter ? 400 : 0;
    let waveH = !showScatter && win.totalMentions > 0 ? 270 : 0;
    // Measure the text blocks off-screen so the map can take whatever is left.
    const probe = document.createElement('canvas').getContext('2d');
    const momentH = win.definingMoment && probe
      ? drawFittedParagraph(probe, win.definingMoment, 0, 0, innerW, 3, 600, 25, 17, FONT_SANS)
      : 0;
    const leadH = lead && probe ? drawLeadQuestion(probe, lead, core.lenses, 0, 0, innerW, arch.accent, 1, 2, win.leadStandsOut) : 0;
    const mapY = 256;
    const withoutWave = leadH + rows * (cardH + gap) + (scatterH ? scatterH + gap : 0) + (momentH ? momentH + gap : 0);
    // The coverage boxes are dropped when they would squeeze the map below its minimum; the map takes the room.
    if (waveH && bottom - mapY - gap - withoutWave - (waveH + gap) < 220) waveH = 0;
    const fixed = withoutWave + (waveH ? waveH + gap : 0);
    const mapH = Math.max(220, Math.min(860, bottom - mapY - gap - fixed));
    drawCountryTacticalMap(ctx, landGeo, core, win, pad, mapY, innerW, mapH, arch.accent, true);
    let cy = mapY + mapH + gap;

    if (win.definingMoment) {
      ctx.fillStyle = '#e8eeeb';
      drawFittedParagraph(ctx, win.definingMoment, pad, cy, innerW, 3, 600, 25, 17, FONT_SANS);
      cy += momentH + gap;
    }
    if (lead) cy = drawLeadQuestion(ctx, lead, core.lenses, pad, cy, innerW, arch.accent, 1, 2, win.leadStandsOut) + gap;

    const shown = others.slice(0, rows * 2);
    const colW = (innerW - gap) / 2;
    shown.forEach((q, i) => {
      const alone = shown.length % 2 === 1 && i === shown.length - 1;
      drawCompactQuestion(ctx, q, pad + (i % 2) * (colW + gap), cy + Math.floor(i / 2) * (cardH + gap), alone ? innerW : colW, cardH, 1);
    });
    cy += rows * (cardH + gap);

    if (showScatter) {
      drawCopeScatter(ctx, win, core.lenses, pad, cy, innerW, Math.min(scatterH, bottom - cy), arch.accent, 1);
    } else if (waveH && bottom - cy >= 262) {
      const boxH = Math.min(290, bottom - cy);
      drawAttentionWaveformBox(ctx, win, pad, cy, colW, boxH, arch.accent, true);
      drawGeopoliticalOrbitBox(ctx, win, pad + colW + gap, cy, colW, boxH, arch.accent, true);
    }
    return;
  }

  const k = 0.6;
  const leftW = 470;
  const rightX = pad + leftW + 24;
  const rightW = w - rightX - pad;
  const bottom = h - 64;

  ctx.fillStyle = '#ffffff';
  drawFittedSingleLine(ctx, win.name.toUpperCase(), pad, 112, leftW, 800, 44, 26, FONT_SANS);
  ctx.fillStyle = arch.accent;
  drawFittedSingleLine(ctx, win.headline, pad, 142, leftW, 800, 21, 15, FONT_SANS);

  let leftY = 158;
  if (win.definingMoment) {
    ctx.fillStyle = '#e8eeeb';
    leftY = drawFittedParagraph(ctx, win.definingMoment, pad, leftY, leftW, 3, 600, 15.5, 11, FONT_SANS) + 8;
  }
  const compactH = 138;
  const leftCards = showScatter ? others.slice(0, 2) : [];
  const mapH = bottom - leftY - (leftCards.length > 0 ? compactH + 12 : 0);
  drawCountryTacticalMap(ctx, landGeo, core, win, pad, leftY, leftW, mapH, arch.accent, false);
  leftCards.forEach((q, i) => {
    const cw = (leftW - 12 * (leftCards.length - 1)) / leftCards.length;
    drawCompactQuestion(ctx, q, pad + i * (cw + 12), bottom - compactH, cw, compactH, k);
  });

  let ry = 78;
  if (lead) {
    ry = drawLeadQuestion(ctx, lead, core.lenses, rightX, ry, rightW, arch.accent, k, 1, win.leadStandsOut) + 12;
  } else {
    ctx.fillStyle = '#0d1311';
    ctx.fillRect(rightX, ry, rightW, bottom - ry);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.1)';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(rightX, ry, rightW, bottom - ry);
    ctx.fillStyle = '#c2cbc7';
    drawFittedParagraph(
      ctx,
      `No country-level figures were recorded for ${win.name} in 2026.`,
      rightX + 24,
      ry + 36,
      rightW - 48,
      3,
      600,
      20,
      14,
      FONT_SANS,
    );
    return;
  }
  const remaining = bottom - ry;
  if (showScatter && remaining >= 150) {
    drawCopeScatter(ctx, win, core.lenses, rightX, ry, rightW, remaining, arch.accent, k);
  } else if (remaining >= 110) {
    const shown = others.slice(0, 3);
    const cw = shown.length > 0 ? (rightW - 12 * (shown.length - 1)) / shown.length : rightW;
    shown.forEach((q, i) => drawCompactQuestion(ctx, q, rightX + i * (cw + 12), ry, cw, Math.min(remaining, 190), k));
  }
}

function drawFittedSingleLine(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  maxWidth: number,
  weight: number,
  maxSize: number,
  minSize: number,
  family: string,
): void {
  let size = maxSize;
  ctx.font = `${weight} ${size}px ${family}`;
  while (size > minSize && ctx.measureText(text).width > maxWidth) {
    size -= 1;
    ctx.font = `${weight} ${size}px ${family}`;
  }
  ctx.fillText(text, x, y, maxWidth);
}

function drawDecoyPoster(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  pad: number,
  isStory: boolean,
  core: Wrapped2026Core,
): void {
  ctx.fillStyle = '#ef4444';
  ctx.font = `700 ${isStory ? 24 : 16}px ${FONT_MONO}`;
  ctx.fillText('HEADLINES VS. REALITY · APRIL 2026', pad, isStory ? 185 : 118);

  ctx.fillStyle = '#ffffff';
  ctx.font = `800 ${isStory ? 58 : 40}px ${FONT_SANS}`;
  const lines = wrapLines(
    ctx,
    'Headlines declared Hormuz open. Ship traffic jumped to 20—then fell straight back to 2.',
    w - pad * 2,
    4,
  );
  let y = isStory ? 275 : 172;
  for (const line of lines) {
    ctx.fillText(line, pad, y);
    y += isStory ? 70 : 48;
  }

  const chartX = pad;
  const chartY = y + (isStory ? 85 : 30);
  const chartW = w - pad * 2;
  const chartH = isStory ? 780 : h - chartY - 110;
  ctx.fillStyle = '#110a0a';
  ctx.fillRect(chartX, chartY, chartW, chartH);
  ctx.strokeStyle = '#381c1c';
  ctx.strokeRect(chartX, chartY, chartW, chartH);

  const days = core.beat03.window;
  const barSlot = (chartW - 64) / days.length;
  for (let i = 0; i < days.length; i++) {
    const d = days[i];
    if (!d) continue;
    const bx = chartX + 32 + i * barSlot + barSlot * 0.14;
    const bw = barSlot * 0.72;
    const bh = (d.transits / 22) * (chartH - 130);
    const by = chartY + chartH - 64 - bh;
    ctx.fillStyle = d.date === '2026-04-18'
      ? '#eab308'
      : d.date === '2026-04-19'
        ? '#ef4444'
        : d.date === '2026-04-17'
          ? '#3b82f6'
          : '#3f3f46';
    ctx.fillRect(bx, by, bw, bh);

    ctx.fillStyle = '#ffffff';
    ctx.font = `700 ${isStory ? 30 : 20}px ${FONT_MONO}`;
    ctx.textAlign = 'center';
    ctx.fillText(String(d.transits), bx + bw / 2, by - 12);

    ctx.fillStyle = '#a1a1aa';
    ctx.font = `600 ${isStory ? 20 : 14}px ${FONT_MONO}`;
    ctx.fillText(d.label, bx + bw / 2, chartY + chartH - 26);
  }
  ctx.textAlign = 'left';
}

function drawBlindspotPoster(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  pad: number,
  isStory: boolean,
  core: Wrapped2026Core,
): void {
  const pair = core.beat06.heroPair;
  ctx.fillStyle = '#eab308';
  ctx.font = `700 ${isStory ? 24 : 16}px ${FONT_MONO}`;
  ctx.fillText('WHAT YOU WATCHED · 2026 ATTENTION GAP', pad, isStory ? 185 : 118);

  ctx.fillStyle = '#ffffff';
  ctx.font = `800 ${isStory ? 56 : 38}px ${FONT_SANS}`;
  const lines = wrapLines(
    ctx,
    '1,227 news sites covered a war of words—while ~25 headlines covered 5.4 million facing hunger.',
    w - pad * 2,
    4,
  );
  let y = isStory ? 275 : 172;
  for (const line of lines) {
    ctx.fillText(line, pad, y);
    y += isStory ? 68 : 46;
  }

  const cardW = w - pad * 2;
  const cardH = isStory ? 132 : 76;
  const topY = y + (isStory ? 96 : 28);

  ctx.fillStyle = '#ffffff';
  ctx.font = `700 ${isStory ? 32 : 21}px ${FONT_SANS}`;
  ctx.fillText(pair.over.title, pad, topY);
  ctx.fillStyle = 'rgba(234, 179, 8, 0.14)';
  ctx.fillRect(pad, topY + 18, cardW, cardH);
  ctx.fillStyle = '#eab308';
  ctx.fillRect(pad, topY + 18, 10, cardH);
  ctx.fillStyle = '#fde047';
  ctx.font = `800 ${isStory ? 44 : 26}px ${FONT_MONO}`;
  ctx.fillText('1,227 DISTINCT NEWS SITES', pad + 32, topY + 18 + (isStory ? 74 : 46));
  ctx.fillStyle = '#cbd5e1';
  ctx.font = `500 ${isStory ? 22 : 14}px ${FONT_SANS}`;
  ctx.fillText('April 2026 archive count (distinct sites)', pad + 32, topY + 18 + (isStory ? 110 : 66));

  const lowY = topY + cardH + (isStory ? 90 : 54);
  ctx.fillStyle = '#ffffff';
  ctx.font = `700 ${isStory ? 32 : 21}px ${FONT_SANS}`;
  ctx.fillText(pair.under.title, pad, lowY);
  ctx.fillStyle = 'rgba(239, 68, 68, 0.14)';
  ctx.fillRect(pad, lowY + 18, cardW, cardH);
  ctx.fillStyle = '#ef4444';
  ctx.fillRect(pad, lowY + 18, 10, cardH);
  ctx.fillStyle = '#f87171';
  ctx.font = `800 ${isStory ? 40 : 25}px ${FONT_MONO}`;
  ctx.fillText('~25 ENGLISH HEADLINES (7 DAYS)', pad + 32, lowY + 18 + (isStory ? 74 : 46));
  ctx.fillStyle = '#cbd5e1';
  ctx.font = `500 ${isStory ? 22 : 14}px ${FONT_SANS}`;
  ctx.fillText('September 2026 archive window (headline count, shown separately from sites)', pad + 32, lowY + 18 + (isStory ? 110 : 66));

  const noteY = Math.min(h - (isStory ? 148 : 84), lowY + 18 + cardH + (isStory ? 56 : 32));
  ctx.fillStyle = '#9aa5a0';
  ctx.font = `500 ${isStory ? 22 : 14}px ${FONT_SANS}`;
  ctx.fillText('Measured across 36.8 million archived 2026 English headlines', pad, noteY);
}

function drawArtemisPoster(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  pad: number,
  isStory: boolean,
): void {
  ctx.fillStyle = '#3b82f6';
  ctx.font = `700 ${isStory ? 24 : 16}px ${FONT_MONO}`;
  ctx.fillText('THE LIFT · APRIL 2026', pad, isStory ? 185 : 118);

  ctx.fillStyle = '#ffffff';
  ctx.font = `800 ${isStory ? 60 : 42}px ${FONT_SANS}`;
  const lines = wrapLines(
    ctx,
    'Still, you left my gravity—and from Artemis II, looked back at a blue sphere with no borders.',
    w - pad * 2,
    4,
  );
  let y = isStory ? 285 : 176;
  for (const line of lines) {
    ctx.fillText(line, pad, y);
    y += isStory ? 72 : 50;
  }

  const gx = pad;
  const gy = y + (isStory ? 95 : 30);
  const gw = w - pad * 2;
  const gh = isStory ? 700 : h - gy - 110;
  ctx.fillStyle = '#061121';
  ctx.fillRect(gx, gy, gw, gh);
  ctx.strokeStyle = '#1e3a5f';
  ctx.strokeRect(gx, gy, gw, gh);

  ctx.strokeStyle = '#44ff88';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.moveTo(gx + 60, gy + gh - 50);
  ctx.quadraticCurveTo(gx + gw * 0.45, gy + 40, gx + gw - 90, gy + 90);
  ctx.stroke();

  ctx.fillStyle = '#cbd5e1';
  ctx.beginPath();
  ctx.arc(gx + gw - 90, gy + 90, 24, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = '#44ff88';
  ctx.font = `700 ${isStory ? 24 : 17}px ${FONT_MONO}`;
  ctx.fillText('APRIL 2026 · ARTEMIS II LUNAR FLYBY · 4 ASTRONAUTS', gx + 36, gy + gh - 24);
}

async function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG encode failed'))), 'image/png');
  });
}

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function isShareAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && 'name' in err && (err as { name?: unknown }).name === 'AbortError');
}

export async function exportShareCardPng(opts: {
  format: ShareCardFormat;
  kind: EvidenceCardKind;
  core: Wrapped2026Core;
  windowData: CountryWindow2026;
  landGeo: GeoPermissibleObjects | null;
  preferNativeShare?: boolean;
}): Promise<{ method: 'share' | 'download' | 'cancelled'; filename: string }> {
  const canvas = renderShareCardCanvas(opts);
  const blob = await canvasToPngBlob(canvas);
  const slug = opts.windowData.code.toLowerCase();
  const suffix = opts.format === '9:16' ? 'story-9x16' : 'card-16x9';
  const filename = `worldmonitor-earth-wrapped-2026-${opts.kind}-${slug}-${suffix}.png`;

  if (opts.preferNativeShare && typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
    const file = new File([blob], filename, { type: 'image/png' });
    if (typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({
          title: `WorldMonitor: Earth Wrapped 2026 — ${opts.windowData.name}`,
          text: 'My 2026 Country Card from WorldMonitor: Earth Wrapped 2026',
          files: [file],
        });
        return { method: 'share', filename };
      } catch (err) {
        if (isShareAbortError(err)) {
          return { method: 'cancelled', filename };
        }
        // Fall back to direct PNG download on non-cancellation share errors
      }
    }
  }

  triggerDownload(blob, filename);
  return { method: 'download', filename };
}

export async function exportStoryPackPng(opts: {
  core: Wrapped2026Core;
  windowData: CountryWindow2026;
  landGeo: GeoPermissibleObjects | null;
  preferNativeShare?: boolean;
}): Promise<{ method: 'share' | 'download' | 'cancelled'; filenames: string[] }> {
  const kinds: EvidenceCardKind[] = ['decoy', 'blindspot', 'artemis', 'receipt'];
  const slug = opts.windowData.code.toLowerCase();
  const items = await Promise.all(
    kinds.map(async (kind) => {
      const canvas = renderShareCardCanvas({ ...opts, format: '9:16', kind });
      const blob = await canvasToPngBlob(canvas);
      const filename = `worldmonitor-earth-wrapped-2026-${kind}-${slug}-story-9x16.png`;
      return { blob, filename };
    }),
  );

  if (opts.preferNativeShare && typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
    const files = items.map((item) => new File([item.blob], item.filename, { type: 'image/png' }));
    if (typeof navigator.canShare === 'function' && navigator.canShare({ files })) {
      try {
        await navigator.share({
          title: `WorldMonitor: Earth Wrapped 2026 — ${opts.windowData.name}`,
          text: 'Four 2026 story cards from WorldMonitor: Earth Wrapped 2026',
          files,
        });
        return { method: 'share', filenames: items.map((i) => i.filename) };
      } catch (err) {
        if (isShareAbortError(err)) {
          return { method: 'cancelled', filenames: items.map((i) => i.filename) };
        }
        // Fall back to staggered downloads on non-cancellation share errors
      }
    }
  }

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (i > 0) await new Promise((resolve) => window.setTimeout(resolve, 180));
    triggerDownload(item.blob, item.filename);
  }
  return { method: 'download', filenames: items.map((i) => i.filename) };
}
