import { geoGraticule10, geoMercator, geoNaturalEarth1, geoPath, type GeoPermissibleObjects } from 'd3-geo';
import { ARCHETYPES } from './archetypes';
import { copeSentence, orderedQuestions, QUESTION_TITLES, stripPosition } from './country-questions';
import type {
  CountryQuestion,
  CountryQuestionId,
  CountryWindow2026,
  LensStrip,
  QuestionSpark,
  Wrapped2026Core,
  WrappedLenses,
} from './types';

export type ShareCardFormat = '9:16' | '16:9';
export type EvidenceCardKind =
  | 'pulse'
  | 'hormuz'
  | 'decoy'
  | 'hazards'
  | 'conflicts'
  | 'blindspot'
  | 'markets'
  | 'artemis'
  | 'receipt';

const FONT_DISPLAY = '"WM Playfair Display", "Playfair Display", Georgia, "Times New Roman", serif';
const FONT_SERIF = '"WM Source Serif 4", "Source Serif 4", Georgia, "Times New Roman", serif';
const FONT_SANS = '-apple-system, BlinkMacSystemFont, "SF Pro Display", "Segoe UI", system-ui, sans-serif';
const FONT_MONO = '"WM IBM Plex Mono", "IBM Plex Mono", "SF Mono", Monaco, ui-monospace, monospace';
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const QUESTION_ACCENTS: Record<CountryQuestionId, string> = {
  hit: '#fb7185',
  economy: '#fbbf24',
  depend: '#38bdf8',
  noticed: '#44ff88',
};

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

interface BriefFontDef {
  family: string;
  file: string;
  weight: string;
  style: string;
  unicodeRange: string;
}

const LATIN_RANGE = 'U+0-FF, U+131, U+152-153, U+2BB-2BC, U+2C6, U+2DA, U+2DC, U+304, U+308, U+329, U+2000-201F, U+2021-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD';
const LATIN_EXT_RANGE = 'U+100-130, U+132-151, U+154-2BA, U+2BD-2C5, U+2C7-2CC, U+2CE-2D7, U+2DD-2FF, U+329, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C4, U+2113, U+2C60-2C7F, U+A720-A7FF';

const CARD_FONT_DEFS: BriefFontDef[] = [
  { family: 'WM Playfair Display', file: 'playfair-display-normal900-latin.fa4966af92.woff2', weight: '900', style: 'normal', unicodeRange: LATIN_RANGE },
  { family: 'WM Playfair Display', file: 'playfair-display-normal900-latin-ext.f2d30bb96a.woff2', weight: '900', style: 'normal', unicodeRange: LATIN_EXT_RANGE },
  { family: 'WM Source Serif 4', file: 'source-serif-4-normal400-latin.596146e51e.woff2', weight: '400', style: 'normal', unicodeRange: LATIN_RANGE },
  { family: 'WM Source Serif 4', file: 'source-serif-4-normal400-latin-ext.24e0373ae6.woff2', weight: '400', style: 'normal', unicodeRange: LATIN_EXT_RANGE },
  { family: 'WM Source Serif 4', file: 'source-serif-4-italic400-latin.910a74bdbc.woff2', weight: '400', style: 'italic', unicodeRange: LATIN_RANGE },
  { family: 'WM Source Serif 4', file: 'source-serif-4-italic400-latin-ext.28708d4f8e.woff2', weight: '400', style: 'italic', unicodeRange: LATIN_EXT_RANGE },
  { family: 'WM IBM Plex Mono', file: 'ibm-plex-mono-normal400-latin.313d90a4f2.woff2', weight: '400', style: 'normal', unicodeRange: LATIN_RANGE },
  { family: 'WM IBM Plex Mono', file: 'ibm-plex-mono-normal400-latin-ext.555ff0cc92.woff2', weight: '400', style: 'normal', unicodeRange: LATIN_EXT_RANGE },
  { family: 'WM IBM Plex Mono', file: 'ibm-plex-mono-normal500-latin.0af59a1e1c.woff2', weight: '500', style: 'normal', unicodeRange: LATIN_RANGE },
  { family: 'WM IBM Plex Mono', file: 'ibm-plex-mono-normal500-latin-ext.a961babde5.woff2', weight: '500', style: 'normal', unicodeRange: LATIN_EXT_RANGE },
  { family: 'WM IBM Plex Mono', file: 'ibm-plex-mono-normal600-latin.b087f625e2.woff2', weight: '600', style: 'normal', unicodeRange: LATIN_RANGE },
  { family: 'WM IBM Plex Mono', file: 'ibm-plex-mono-normal600-latin-ext.444525d5de.woff2', weight: '600', style: 'normal', unicodeRange: LATIN_EXT_RANGE },
];

let fontsLoadPromise: Promise<void> | null = null;
let cachedNoiseCanvas: HTMLCanvasElement | null = null;

/** Lazily loads the repo's self-hosted Playfair Display, Source Serif 4, and IBM Plex Mono fonts for Canvas2D. */
export function ensureCardFontsLoaded(): Promise<void> {
  if (fontsLoadPromise) return fontsLoadPromise;
  if (typeof FontFace === 'undefined' || typeof document === 'undefined' || !document.fonts) {
    return Promise.resolve();
  }
  fontsLoadPromise = Promise.all(
    CARD_FONT_DEFS.map(async (def) => {
      try {
        const face = new FontFace(def.family, `url("/assets/brief-fonts/${def.file}") format("woff2")`, {
          weight: def.weight,
          style: def.style,
          unicodeRange: def.unicodeRange,
        });
        const loaded = await face.load();
        document.fonts.add(loaded);
      } catch {
        // Fall back gracefully to system fonts if offline or blocked
      }
    }),
  ).then(() => document.fonts.ready.then(() => undefined)).catch(() => undefined);
  return fontsLoadPromise;
}

function fmtInt(n: number): string {
  return n.toLocaleString('en-US');
}

function formatDateShort(iso: string): string {
  const parts = iso.split('-');
  const m = Number(parts[1] ?? 1) - 1;
  const d = Number(parts[2] ?? 1);
  return `${MONTHS_SHORT[m] ?? 'Jan'} ${d}`;
}

function formatCoords(lon: number, lat: number): string {
  const ns = lat >= 0 ? 'N' : 'S';
  const ew = lon >= 0 ? 'E' : 'W';
  return `${Math.abs(lat).toFixed(1)}°${ns}  ${Math.abs(lon).toFixed(1)}°${ew}`;
}

function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace('#', '');
  const full = clean.length === 3
    ? clean.split('').map((c) => c + c).join('')
    : clean;
  const n = Number.parseInt(full, 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/** Slight luminance lift for crisp editorial legibility on obsidian. */
function liftAccent(hex: string): string {
  const map: Record<string, string> = {
    '#ff8800': '#ffa336',
    '#ef4444': '#f87171',
    '#f43f5e': '#fb7185',
    '#eab308': '#facc15',
    '#f97316': '#fb923c',
    '#44ff88': '#52ff94',
    '#3b82f6': '#60a5fa',
  };
  return map[hex.toLowerCase()] ?? hex;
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

function roundedRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const cr = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + cr, y);
  ctx.lineTo(x + w - cr, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + cr);
  ctx.lineTo(x + w, y + h - cr);
  ctx.quadraticCurveTo(x + w, y + h, x + w - cr, y + h);
  ctx.lineTo(x + cr, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - cr);
  ctx.lineTo(x, y + cr);
  ctx.quadraticCurveTo(x, y, x + cr, y);
  ctx.closePath();
}

function getNoiseCanvas(): HTMLCanvasElement | null {
  if (cachedNoiseCanvas) return cachedNoiseCanvas;
  if (typeof document === 'undefined') return null;
  const size = 128;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const g = c.getContext('2d');
  if (!g) return null;
  const img = g.createImageData(size, size);
  let seed = 0x2026a51f;
  for (let i = 0; i < img.data.length; i += 4) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const v = seed >>> 24;
    img.data[i] = v;
    img.data[i + 1] = v;
    img.data[i + 2] = v;
    img.data[i + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  cachedNoiseCanvas = c;
  return c;
}

function drawGlassPanel(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  opts?: {
    accent?: string;
    highlight?: boolean;
    fillTop?: string;
    fillBottom?: string;
    shadow?: boolean;
  },
): void {
  const accent = opts?.accent;
  const highlight = opts?.highlight ?? false;

  ctx.save();
  if (opts?.shadow !== false) {
    ctx.shadowColor = 'rgba(0, 0, 0, 0.48)';
    ctx.shadowBlur = highlight ? 28 : 18;
    ctx.shadowOffsetY = highlight ? 10 : 6;
  }
  roundedRectPath(ctx, x, y, w, h, r);
  const grad = ctx.createLinearGradient(x, y, x, y + h);
  grad.addColorStop(0, opts?.fillTop ?? (highlight ? 'rgba(19, 28, 24, 0.94)' : 'rgba(16, 23, 20, 0.9)'));
  grad.addColorStop(1, opts?.fillBottom ?? 'rgba(8, 13, 11, 0.96)');
  ctx.fillStyle = grad;
  ctx.fill();
  ctx.restore();

  // Optional corner radial accent wash clipped inside the card
  if (accent && highlight) {
    ctx.save();
    roundedRectPath(ctx, x, y, w, h, r);
    ctx.clip();
    const wash = ctx.createRadialGradient(x + w * 0.14, y + h * 0.12, 8, x + w * 0.2, y + h * 0.25, Math.max(w, h) * 0.85);
    wash.addColorStop(0, hexToRgba(accent, 0.16));
    wash.addColorStop(0.55, hexToRgba(accent, 0.04));
    wash.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = wash;
    ctx.fillRect(x, y, w, h);
    ctx.restore();
  }

  // Machined outer hairline
  ctx.save();
  roundedRectPath(ctx, x + 0.5, y + 0.5, w - 1, h - 1, r);
  ctx.strokeStyle = highlight && accent ? hexToRgba(accent, 0.42) : 'rgba(255, 255, 255, 0.095)';
  ctx.lineWidth = highlight ? 1.25 : 1;
  ctx.stroke();

  // Top specular rim-light edge
  const rim = ctx.createLinearGradient(x + r, y, x + w - r, y);
  rim.addColorStop(0, 'rgba(255, 255, 255, 0)');
  rim.addColorStop(0.22, highlight && accent ? hexToRgba(accent, 0.72) : 'rgba(255, 255, 255, 0.2)');
  rim.addColorStop(0.78, highlight && accent ? hexToRgba(accent, 0.28) : 'rgba(255, 255, 255, 0.14)');
  rim.addColorStop(1, 'rgba(255, 255, 255, 0)');
  ctx.strokeStyle = rim;
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.moveTo(x + r, y + 1);
  ctx.lineTo(x + w - r, y + 1);
  ctx.stroke();
  ctx.restore();
}

function measureTrackedText(ctx: CanvasRenderingContext2D, text: string, tracking: number): number {
  if (!text) return 0;
  if (tracking <= 0) return ctx.measureText(text).width;
  return ctx.measureText(text).width + Math.max(0, text.length - 1) * tracking;
}

function drawTrackedText(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  tracking: number,
  align: 'left' | 'right' | 'center' = 'left',
): void {
  if (!text) return;
  if (tracking <= 0.1) {
    ctx.save();
    ctx.textAlign = align;
    ctx.fillText(text, x, y);
    ctx.restore();
    return;
  }
  const totalW = measureTrackedText(ctx, text, tracking);
  let cursor = align === 'right' ? x - totalW : align === 'center' ? x - totalW / 2 : x;
  ctx.save();
  ctx.textAlign = 'left';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    ctx.fillText(ch, cursor, y);
    cursor += ctx.measureText(ch).width + tracking;
  }
  ctx.restore();
}

function drawPillBadge(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  opts: {
    fontSize: number;
    accent: string;
    align?: 'left' | 'right';
    dot?: boolean;
    fill?: string;
    border?: string;
    textColor?: string;
    tracking?: number;
  },
): { x: number; y: number; w: number; h: number } {
  const tracking = opts.tracking ?? opts.fontSize * 0.12;
  ctx.save();
  ctx.font = `600 ${opts.fontSize}px ${FONT_MONO}`;
  const tw = measureTrackedText(ctx, text, tracking);
  const padX = Math.round(opts.fontSize * 0.95);
  const dotSpace = opts.dot ? Math.round(opts.fontSize * 0.95) : 0;
  const h = Math.round(opts.fontSize * 2.05);
  const w = Math.ceil(tw + padX * 2 + dotSpace);
  const px = opts.align === 'right' ? x - w : x;
  const py = y - h / 2;

  roundedRectPath(ctx, px, py, w, h, h / 2);
  ctx.fillStyle = opts.fill ?? hexToRgba(opts.accent, 0.12);
  ctx.fill();
  ctx.strokeStyle = opts.border ?? hexToRgba(opts.accent, 0.34);
  ctx.lineWidth = 1;
  ctx.stroke();

  if (opts.dot) {
    const dx = px + padX + opts.fontSize * 0.22;
    const dy = y;
    ctx.beginPath();
    ctx.arc(dx, dy, opts.fontSize * 0.42, 0, Math.PI * 2);
    ctx.fillStyle = hexToRgba(opts.accent, 0.28);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(dx, dy, opts.fontSize * 0.22, 0, Math.PI * 2);
    ctx.fillStyle = opts.accent;
    ctx.fill();
  }

  ctx.fillStyle = opts.textColor ?? liftAccent(opts.accent);
  drawTrackedText(ctx, text, px + padX + dotSpace, y + opts.fontSize * 0.34, tracking, 'left');
  ctx.restore();
  return { x: px, y: py, w, h };
}

function wrapLines(ctx: CanvasRenderingContext2D, text: string, maxWidth: number, maxLines: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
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

/** Draws text wrapped to `maxLines`, shrinking the type until all of it fits without horizontal squeezing. */
function drawFittedParagraph(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  maxWidth: number,
  maxLines: number,
  weight: number | string,
  maxSize: number,
  minSize: number,
  family: string,
  lineHeightMult = 1.32,
  style: '' | 'italic' = '',
): number {
  const prefix = style ? `${style} ${weight}` : `${weight}`;
  let size = maxSize;
  let lines: string[] = [];
  for (; size >= minSize; size -= 1) {
    ctx.font = `${prefix} ${size}px ${family}`;
    lines = wrapLines(ctx, text, maxWidth, 99);
    const widest = lines.reduce((m, l) => Math.max(m, ctx.measureText(l).width), 0);
    if (lines.length <= maxLines && widest <= maxWidth + 0.5) break;
  }
  size = Math.max(size, minSize);
  ctx.font = `${prefix} ${size}px ${family}`;
  lines = wrapLines(ctx, text, maxWidth, maxLines);
  const lineH = Math.round(size * lineHeightMult);
  let cy = y + size;
  for (const line of lines) {
    ctx.fillText(line, x, cy);
    cy += lineH;
  }
  return cy - size + Math.round(size * 0.28);
}

/** Fits a single line strictly within maxWidth without ever squeezing glyphs horizontally. */
function drawFittedSingleLine(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  maxWidth: number,
  weight: number | string,
  maxSize: number,
  minSize: number,
  family: string,
  opts?: { style?: '' | 'italic'; align?: 'left' | 'right' | 'center'; tracking?: number },
): number {
  const prefix = opts?.style ? `${opts.style} ${weight}` : `${weight}`;
  const tracking = opts?.tracking ?? 0;
  let size = maxSize;
  ctx.font = `${prefix} ${size}px ${family}`;
  while (size > minSize && measureTrackedText(ctx, text, tracking) > maxWidth) {
    size -= 0.5;
    ctx.font = `${prefix} ${size}px ${family}`;
  }
  if (tracking > 0.1) {
    drawTrackedText(ctx, text, x, y, tracking, opts?.align ?? 'left');
  } else {
    ctx.save();
    ctx.textAlign = opts?.align ?? 'left';
    ctx.fillText(text, x, y);
    ctx.restore();
  }
  return size;
}

function drawPosterBackdrop(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  accent: string,
  isStory: boolean,
  cosmic = false,
): void {
  // Deep layered obsidian (or cosmic indigo for Artemis)
  const bg = ctx.createLinearGradient(0, 0, 0, h);
  if (cosmic) {
    bg.addColorStop(0, '#040813');
    bg.addColorStop(0.52, '#060d1d');
    bg.addColorStop(1, '#03060d');
  } else {
    bg.addColorStop(0, '#060a09');
    bg.addColorStop(0.48, '#080e0c');
    bg.addColorStop(1, '#040706');
  }
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  // Primary asymmetric atmospheric light bloom
  const bloom1 = ctx.createRadialGradient(
    w * (isStory ? 0.86 : 0.78),
    h * (isStory ? 0.12 : 0.14),
    12,
    w * (isStory ? 0.8 : 0.75),
    h * (isStory ? 0.16 : 0.2),
    Math.max(w, h) * 0.76,
  );
  bloom1.addColorStop(0, hexToRgba(accent, cosmic ? 0.2 : 0.15));
  bloom1.addColorStop(0.42, hexToRgba(accent, 0.045));
  bloom1.addColorStop(1, 'rgba(6, 10, 9, 0)');
  ctx.fillStyle = bloom1;
  ctx.fillRect(0, 0, w, h);

  // Secondary subtle teal-emerald cartographic underglow
  const bloom2 = ctx.createRadialGradient(
    w * (isStory ? 0.18 : 0.22),
    h * (isStory ? 0.42 : 0.72),
    10,
    w * (isStory ? 0.22 : 0.24),
    h * (isStory ? 0.45 : 0.7),
    Math.max(w, h) * 0.52,
  );
  bloom2.addColorStop(0, cosmic ? 'rgba(56, 189, 248, 0.09)' : 'rgba(45, 168, 128, 0.08)');
  bloom2.addColorStop(1, 'rgba(6, 10, 9, 0)');
  ctx.fillStyle = bloom2;
  ctx.fillRect(0, 0, w, h);

  // Ultra-fine cartographic hairline grid + Leica crosshair intersections
  const gridStep = isStory ? 72 : 56;
  ctx.save();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.022)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = gridStep; x < w; x += gridStep) {
    ctx.moveTo(x + 0.5, 0);
    ctx.lineTo(x + 0.5, h);
  }
  for (let y = gridStep; y < h; y += gridStep) {
    ctx.moveTo(0, y + 0.5);
    ctx.lineTo(w, y + 0.5);
  }
  ctx.stroke();

  // Subtle '+' registration ticks at every 3rd grid intersection
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.065)';
  ctx.beginPath();
  const crossStep = gridStep * 3;
  const arm = isStory ? 5 : 3.5;
  for (let x = crossStep; x < w; x += crossStep) {
    for (let y = crossStep; y < h; y += crossStep) {
      ctx.moveTo(x - arm, y + 0.5);
      ctx.lineTo(x + arm, y + 0.5);
      ctx.moveTo(x + 0.5, y - arm);
      ctx.lineTo(x + 0.5, y + arm);
    }
  }
  ctx.stroke();
  ctx.restore();

  // Fine monochrome print-poster grain (eliminates 8-bit banding)
  const noise = getNoiseCanvas();
  if (noise) {
    const pat = ctx.createPattern(noise, 'repeat');
    if (pat) {
      ctx.save();
      ctx.globalAlpha = 0.024;
      ctx.fillStyle = pat;
      ctx.fillRect(0, 0, w, h);
      ctx.restore();
    }
  }

  // Luminous top architectural accent edge bar (replaces the old chunky side stripe)
  const topBarH = isStory ? 4 : 3;
  const barGrad = ctx.createLinearGradient(0, 0, w, 0);
  barGrad.addColorStop(0, hexToRgba(accent, 0.15));
  barGrad.addColorStop(0.18, accent);
  barGrad.addColorStop(0.62, liftAccent(accent));
  barGrad.addColorStop(1, hexToRgba(accent, 0.08));
  ctx.fillStyle = barGrad;
  ctx.fillRect(0, 0, w, topBarH);

  // Subtle inset perimeter frame + precision corner L-brackets
  const inset = isStory ? 24 : 14;
  ctx.save();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.055)';
  ctx.lineWidth = 1;
  roundedRectPath(ctx, inset + 0.5, inset + 0.5, w - inset * 2 - 1, h - inset * 2 - 1, isStory ? 18 : 12);
  ctx.stroke();

  const brk = isStory ? 18 : 12;
  ctx.strokeStyle = hexToRgba(accent, 0.52);
  ctx.lineWidth = isStory ? 1.8 : 1.3;
  ctx.beginPath();
  // Top-left
  ctx.moveTo(inset, inset + brk);
  ctx.lineTo(inset, inset);
  ctx.lineTo(inset + brk, inset);
  // Top-right
  ctx.moveTo(w - inset - brk, inset);
  ctx.lineTo(w - inset, inset);
  ctx.lineTo(w - inset, inset + brk);
  // Bottom-left
  ctx.moveTo(inset, h - inset - brk);
  ctx.lineTo(inset, h - inset);
  ctx.lineTo(inset + brk, h - inset);
  // Bottom-right
  ctx.moveTo(w - inset - brk, h - inset);
  ctx.lineTo(w - inset, h - inset);
  ctx.lineTo(w - inset, h - inset - brk);
  ctx.stroke();
  ctx.restore();
}

/** The map caption's items, most important first, so the caller can drop from the end until the line fits. */
export function buildSensorHudParts(win: CountryWindow2026): string[] {
  const s = win.sensors;
  const parts: string[] = [];
  if (s.conflicts >= 15) parts.push(`${fmtInt(s.conflicts)} RECORDED ATTACKS`);
  if (s.wildfires > 0) parts.push(`${fmtInt(s.wildfires)} ${s.wildfires === 1 ? 'WILDFIRE' : 'WILDFIRES'}`);
  if (s.quakesM5 > 0) parts.push(`${fmtInt(s.quakesM5)} ${s.quakesM5 === 1 ? 'QUAKE' : 'QUAKES'} OF M5 OR MORE`);
  const hydro = s.floods + s.storms;
  if (hydro === 1) parts.push(s.floods === 1 ? '1 FLOOD' : '1 STORM');
  else if (hydro > 1) parts.push(`${fmtInt(hydro)} FLOODS/STORMS`);
  if (s.volcanoes > 0) parts.push(`${fmtInt(s.volcanoes)} ${s.volcanoes === 1 ? 'VOLCANO' : 'VOLCANOES'}`);
  if (s.conflicts >= 15 && win.hotspots.length > 0 && win.code !== 'GLOBAL') {
    parts.push(`MOST: ${win.hotspots.slice(0, 3).map((h) => h.name.toUpperCase()).join(', ')}`);
  } else if (win.chokepoint.direct) {
    parts.push(win.chokepoint.name.toUpperCase());
  }
  return parts.length > 0
    ? parts
    : [`${win.region.toUpperCase()}  ·  ${formatCoords(win.centroid[0], win.centroid[1])}`];
}

function sensorPartColor(part: string, fallback: string): string {
  if (/ATTACK/.test(part)) return '#fb7185';
  if (/WILDFIRE/.test(part)) return '#fb923c';
  if (/QUAKE/.test(part)) return '#38bdf8';
  if (/FLOOD|STORM/.test(part)) return '#facc15';
  if (/VOLCANO/.test(part)) return '#f97316';
  if (/STRAIT|CANAL|BOSPORUS|BAB|KERCH|MALACCA|PANAMA|DOVER|GIBRALTAR/.test(part)) return '#44ff88';
  return fallback;
}

function drawGlobalTelemetryOnMap(
  ctx: CanvasRenderingContext2D,
  proj: ReturnType<typeof geoNaturalEarth1>,
  core: Wrapped2026Core,
  isStory: boolean,
): void {
  const s = isStory ? 1.2 : 0.88;

  // 1. Subtle 2026 natural hazard telemetry (quakes, wildfires, floods/storms)
  const pts = core.beat04.packedPoints;
  for (let i = 0; i < pts.length; i += 4) {
    const lat = (pts[i] ?? 0) / 10;
    const lon = (pts[i + 1] ?? 0) / 10;
    const code = pts[i + 3] ?? 0;
    const p = proj([lon, lat]);
    if (!p) continue;
    if (code < 100) {
      const mag = code / 10;
      if (mag >= 7.0) {
        ctx.fillStyle = 'rgba(56, 189, 248, 0.25)';
        ctx.beginPath();
        ctx.arc(p[0], p[1], 6.5 * s, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#38bdf8';
        ctx.beginPath();
        ctx.arc(p[0], p[1], 2.4 * s, 0, Math.PI * 2);
        ctx.fill();
      } else if (mag >= 5.8) {
        ctx.fillStyle = 'rgba(56, 189, 248, 0.42)';
        ctx.fillRect(p[0] - 1, p[1] - 1, 2 * s, 2 * s);
      }
    } else if (code === 200) {
      ctx.fillStyle = 'rgba(251, 146, 60, 0.24)';
      ctx.fillRect(p[0] - 0.8, p[1] - 0.8, 1.6 * s, 1.6 * s);
    }
  }

  // 2. Verified 2026 conflict cells (soft luminous thermal blooms, no chunky flat blobs)
  const cells = core.beat05.packedCells;
  for (let i = 0; i < cells.length; i += 4) {
    const lat = cells[i] ?? 0;
    const lon = cells[i + 1] ?? 0;
    const cnt = cells[i + 2] ?? 1;
    const deaths = cells[i + 3] ?? 0;
    const p = proj([lon, lat]);
    if (!p) continue;
    const weight = Math.log10(Math.max(1, deaths + cnt * 2));
    const r = Math.max(2.6, Math.min(12.5, weight * 2.4)) * s;
    const colorRgb = deaths >= 500
      ? '244, 63, 94'
      : deaths >= 50
        ? '251, 113, 133'
        : '251, 191, 36';
    const peakAlpha = deaths >= 500 ? 0.56 : deaths >= 50 ? 0.36 : 0.22;
    const g = ctx.createRadialGradient(p[0], p[1], 0, p[0], p[1], r);
    g.addColorStop(0, `rgba(${colorRgb}, ${peakAlpha})`);
    g.addColorStop(0.45, `rgba(${colorRgb}, ${peakAlpha * 0.42})`);
    g.addColorStop(1, `rgba(${colorRgb}, 0)`);
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(p[0], p[1], r, 0, Math.PI * 2);
    ctx.fill();

    if (deaths >= 200) {
      ctx.fillStyle = 'rgba(255, 228, 232, 0.72)';
      ctx.beginPath();
      ctx.arc(p[0], p[1], 1.25 * s, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // 3. Major disrupted maritime chokepoints (Hormuz, Kerch, Bosporus) as luminous diamond reticles
  for (const cp of core.beat02.chokepoints) {
    if (cp.dropPct > -25) continue;
    const p = proj([cp.lon, cp.lat]);
    if (!p) continue;
    const r = 6 * s;
    ctx.save();
    ctx.fillStyle = 'rgba(68, 255, 136, 0.2)';
    ctx.beginPath();
    ctx.arc(p[0], p[1], r * 1.9, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#44ff88';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(p[0], p[1] - r);
    ctx.lineTo(p[0] + r, p[1]);
    ctx.lineTo(p[0], p[1] + r);
    ctx.lineTo(p[0] - r, p[1]);
    ctx.closePath();
    ctx.stroke();
    ctx.fillStyle = '#44ff88';
    ctx.beginPath();
    ctx.arc(p[0], p[1], 2.2 * s, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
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
  const radius = isStory ? 20 : 14;
  const hudH = isStory ? 46 : 32;
  const mapH = h - hudH;
  const isGlobal = win.code === 'GLOBAL';

  // Outer drop shadow + clipped map container
  ctx.save();
  ctx.shadowColor = 'rgba(0, 0, 0, 0.5)';
  ctx.shadowBlur = isStory ? 24 : 16;
  ctx.shadowOffsetY = isStory ? 10 : 6;
  roundedRectPath(ctx, x, y, w, h, radius);
  ctx.fillStyle = '#030c0a';
  ctx.fill();
  ctx.restore();

  ctx.save();
  roundedRectPath(ctx, x, y, w, h, radius);
  ctx.clip();

  // Deep bathymetric vignette ocean fill
  const ocean = ctx.createRadialGradient(
    x + w * 0.5,
    y + mapH * 0.48,
    10,
    x + w * 0.5,
    y + mapH * 0.5,
    Math.max(w, mapH) * 0.72,
  );
  ocean.addColorStop(0, '#071b16');
  ocean.addColorStop(0.62, '#04100d');
  ocean.addColorStop(1, '#020806');
  ctx.fillStyle = ocean;
  ctx.fillRect(x, y, w, h);

  // Clip strictly to the map canvas above HUD bar
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, mapH);
  ctx.clip();

  if (landGeo) {
    let proj: ReturnType<typeof geoNaturalEarth1> | ReturnType<typeof geoMercator>;
    if (isGlobal) {
      proj = geoNaturalEarth1().fitExtent([[x + 18, y + 14], [x + w - 18, y + mapH - 12]], landGeo);
    } else {
      const [bx0, by0, bx1, by1] = win.bbox;
      const padLon = Math.max(1.4, (bx1 - bx0) * 0.3);
      const padLat = Math.max(1.0, (by1 - by0) * 0.3);
      const x0 = Math.max(-179, bx0 - padLon);
      const x1 = Math.min(179, bx1 + padLon);
      const y0 = Math.max(-72, by0 - padLat);
      const y1 = Math.min(76, by1 + padLat);
      // Use MultiPoint so d3-geo spherical polygon winding never inverts to the whole globe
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
      proj = geoMercator().fitExtent([[x + 22, y + 18], [x + w - 22, y + mapH - 16]], bboxFeature);
    }

    const path = geoPath(proj, ctx);

    // Authentic curved/projected latitude-longitude graticule
    ctx.beginPath();
    path(geoGraticule10());
    ctx.strokeStyle = 'rgba(72, 196, 152, 0.08)';
    ctx.lineWidth = isStory ? 1 : 0.75;
    ctx.stroke();

    // All landmasses
    ctx.beginPath();
    path(landGeo);
    ctx.fillStyle = '#0d221b';
    ctx.fill();
    ctx.strokeStyle = 'rgba(70, 168, 134, 0.36)';
    ctx.lineWidth = isStory ? 1.1 : 0.85;
    ctx.stroke();

    if (isGlobal) {
      drawGlobalTelemetryOnMap(ctx, proj as ReturnType<typeof geoNaturalEarth1>, core, isStory);
    } else {
      // Highlight exact country polygon with soft bloom + subtle diagonal hatch + crisp contour
      const countryFeat = findCountryFeature(landGeo, win.name);
      if (countryFeat) {
        // Outer atmospheric bloom
        ctx.save();
        ctx.beginPath();
        path(countryFeat);
        ctx.strokeStyle = hexToRgba(accent, 0.22);
        ctx.lineWidth = isStory ? 9 : 6;
        ctx.lineJoin = 'round';
        ctx.stroke();

        // Tinted interior fill
        ctx.fillStyle = hexToRgba(accent, 0.14);
        ctx.fill();

        // Subtle architectural diagonal hatching clipped inside country silhouette
        ctx.clip();
        ctx.strokeStyle = hexToRgba(accent, 0.11);
        ctx.lineWidth = 1;
        const hatchStep = isStory ? 12 : 9;
        ctx.beginPath();
        for (let hx = x - mapH; hx < x + w + mapH; hx += hatchStep) {
          ctx.moveTo(hx, y);
          ctx.lineTo(hx + mapH, y + mapH);
        }
        ctx.stroke();
        ctx.restore();

        // Crisp illuminated border
        ctx.save();
        ctx.beginPath();
        path(countryFeat);
        ctx.strokeStyle = liftAccent(accent);
        ctx.lineWidth = isStory ? 2.4 : 1.7;
        ctx.lineJoin = 'round';
        ctx.stroke();
        ctx.restore();
      }

      // Real 2026 inside-border telemetry pins
      const pinScale = isStory ? 1.3 : 0.94;
      for (const [lon, lat, kind] of win.pins) {
        const pt = proj([lon, lat]);
        if (!pt) continue;
        if (kind === 'c') {
          const glow = ctx.createRadialGradient(pt[0], pt[1], 1, pt[0], pt[1], 13 * pinScale);
          glow.addColorStop(0, 'rgba(244, 63, 94, 0.48)');
          glow.addColorStop(1, 'rgba(244, 63, 94, 0)');
          ctx.fillStyle = glow;
          ctx.beginPath();
          ctx.arc(pt[0], pt[1], 13 * pinScale, 0, Math.PI * 2);
          ctx.fill();

          ctx.beginPath();
          ctx.arc(pt[0], pt[1], 3.8 * pinScale, 0, Math.PI * 2);
          ctx.fillStyle = '#fb7185';
          ctx.fill();
          ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
          ctx.lineWidth = 0.85;
          ctx.stroke();
        } else if (kind === 'w') {
          ctx.beginPath();
          ctx.arc(pt[0], pt[1], 7 * pinScale, 0, Math.PI * 2);
          ctx.fillStyle = 'rgba(251, 146, 60, 0.22)';
          ctx.fill();
          ctx.beginPath();
          ctx.arc(pt[0], pt[1], 3.3 * pinScale, 0, Math.PI * 2);
          ctx.fillStyle = '#fb923c';
          ctx.fill();
        } else if (kind === 'f') {
          ctx.beginPath();
          ctx.arc(pt[0], pt[1], 8 * pinScale, 0, Math.PI * 2);
          ctx.fillStyle = 'rgba(250, 204, 21, 0.22)';
          ctx.fill();
          ctx.beginPath();
          ctx.arc(pt[0], pt[1], 3.8 * pinScale, 0, Math.PI * 2);
          ctx.fillStyle = '#facc15';
          ctx.fill();
        } else {
          ctx.beginPath();
          ctx.arc(pt[0], pt[1], 7 * pinScale, 0, Math.PI * 2);
          ctx.strokeStyle = 'rgba(56, 189, 248, 0.72)';
          ctx.lineWidth = 1.4;
          ctx.stroke();
          ctx.beginPath();
          ctx.arc(pt[0], pt[1], 2.7 * pinScale, 0, Math.PI * 2);
          ctx.fillStyle = '#38bdf8';
          ctx.fill();
        }
      }

      // Direct bordering chokepoint reticle
      if (win.chokepoint.direct) {
        const cp = core.beat02.chokepoints.find((c) => c.name === win.chokepoint.name);
        if (cp) {
          const cpPt = proj([cp.lon, cp.lat]);
          if (cpPt && cpPt[0] > x + 12 && cpPt[0] < x + w - 12 && cpPt[1] > y + 12 && cpPt[1] < y + mapH - 12) {
            const dr = 8.5 * pinScale;
            ctx.save();
            ctx.fillStyle = 'rgba(68, 255, 136, 0.22)';
            ctx.beginPath();
            ctx.arc(cpPt[0], cpPt[1], dr * 1.6, 0, Math.PI * 2);
            ctx.fill();
            ctx.strokeStyle = '#44ff88';
            ctx.lineWidth = 1.6;
            ctx.beginPath();
            ctx.moveTo(cpPt[0], cpPt[1] - dr);
            ctx.lineTo(cpPt[0] + dr, cpPt[1]);
            ctx.lineTo(cpPt[0], cpPt[1] + dr);
            ctx.lineTo(cpPt[0] - dr, cpPt[1]);
            ctx.closePath();
            ctx.stroke();
            ctx.fillStyle = '#44ff88';
            ctx.beginPath();
            ctx.arc(cpPt[0], cpPt[1], 3 * pinScale, 0, Math.PI * 2);
            ctx.fill();
            ctx.restore();
          }
        }
      }

      // Sparse/peaceful country: architectural reticle crosshair on centroid
      if (win.pins.length === 0) {
        const pt = proj(win.centroid);
        if (pt) {
          const rr = isStory ? 22 : 15;
          ctx.save();
          ctx.strokeStyle = hexToRgba(accent, 0.42);
          ctx.lineWidth = 1.4;
          ctx.beginPath();
          ctx.arc(pt[0], pt[1], rr, 0, Math.PI * 2);
          ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(pt[0] - rr - 6, pt[1]);
          ctx.lineTo(pt[0] - rr + 4, pt[1]);
          ctx.moveTo(pt[0] + rr - 4, pt[1]);
          ctx.lineTo(pt[0] + rr + 6, pt[1]);
          ctx.moveTo(pt[0], pt[1] - rr - 6);
          ctx.lineTo(pt[0], pt[1] - rr + 4);
          ctx.moveTo(pt[0], pt[1] + rr - 4);
          ctx.lineTo(pt[0], pt[1] + rr + 6);
          ctx.stroke();
          ctx.fillStyle = liftAccent(accent);
          ctx.beginPath();
          ctx.arc(pt[0], pt[1], isStory ? 4.8 : 3.6, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        }
      }
    }
  }

  // Subtle top-right coordinate stamp pill inside map
  const stampText = isGlobal
    ? 'GLOBAL SENSORS · 2026'
    : formatCoords(win.centroid[0], win.centroid[1]);
  const stampSize = isStory ? 12.5 : 9.5;
  drawPillBadge(ctx, stampText, x + w - (isStory ? 16 : 11), y + (isStory ? 24 : 18), {
    fontSize: stampSize,
    accent: isGlobal ? '#44ff88' : accent,
    align: 'right',
    fill: 'rgba(3, 12, 10, 0.78)',
    border: 'rgba(255, 255, 255, 0.12)',
    textColor: '#a7bdb4',
    tracking: stampSize * 0.1,
  });

  ctx.restore(); // end map viewport clip

  // Frosted tactical HUD bar along bottom of map
  ctx.fillStyle = 'rgba(4, 12, 10, 0.9)';
  ctx.fillRect(x, y + mapH, w, hudH);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(x, y + mapH + 0.5);
  ctx.lineTo(x + w, y + mapH + 0.5);
  ctx.stroke();

  // Render HUD items with individual semantic dots; drop trailing items so nothing ever squeezes
  const hudParts = buildSensorHudParts(win);
  const padL = isStory ? 20 : 14;
  const padR = isStory ? 20 : 14;
  const availW = w - padL - padR;
  const maxHudFont = isStory ? 14 : 10;
  const minHudFont = isStory ? 11.5 : 8.5;
  const dotDia = isStory ? 7 : 5;
  const dotGap = isStory ? 8 : 6;
  const sepGap = isStory ? 18 : 13;

  const measureParts = (parts: string[], fontSize: number): number => {
    ctx.font = `600 ${fontSize}px ${FONT_MONO}`;
    const tr = fontSize * 0.06;
    let total = 0;
    parts.forEach((p, idx) => {
      if (idx > 0) total += sepGap;
      total += dotDia + dotGap + measureTrackedText(ctx, p, tr);
    });
    return total;
  };

  while (hudParts.length > 1 && measureParts(hudParts, minHudFont) > availW) {
    hudParts.pop();
  }
  let hudSize = maxHudFont;
  while (hudSize > minHudFont && measureParts(hudParts, hudSize) > availW) {
    hudSize -= 0.5;
  }

  ctx.font = `600 ${hudSize}px ${FONT_MONO}`;
  const tr = hudSize * 0.06;
  let hx = x + padL;
  const hy = y + mapH + hudH / 2;
  hudParts.forEach((part, idx) => {
    if (idx > 0) {
      ctx.fillStyle = 'rgba(255, 255, 255, 0.22)';
      ctx.fillRect(hx + sepGap / 2 - 0.5, hy - hudSize * 0.42, 1, hudSize * 0.84);
      hx += sepGap;
    }
    const dotColor = sensorPartColor(part, liftAccent(accent));
    ctx.fillStyle = dotColor;
    ctx.beginPath();
    ctx.arc(hx + dotDia / 2, hy, dotDia / 2, 0, Math.PI * 2);
    ctx.fill();
    hx += dotDia + dotGap;
    ctx.fillStyle = '#d3e1db';
    drawTrackedText(ctx, part, hx, hy + hudSize * 0.34, tr, 'left');
    hx += measureTrackedText(ctx, part, tr);
  });

  ctx.restore(); // end rounded map clip

  // Outer bezel hairline + top specular edge
  ctx.save();
  roundedRectPath(ctx, x + 0.5, y + 0.5, w - 1, h - 1, radius);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.11)';
  ctx.lineWidth = 1;
  ctx.stroke();

  const rim = ctx.createLinearGradient(x + radius, y, x + w - radius, y);
  rim.addColorStop(0, 'rgba(255, 255, 255, 0)');
  rim.addColorStop(0.3, 'rgba(130, 224, 186, 0.26)');
  rim.addColorStop(0.7, 'rgba(255, 255, 255, 0.14)');
  rim.addColorStop(1, 'rgba(255, 255, 255, 0)');
  ctx.strokeStyle = rim;
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.moveTo(x + radius, y + 1);
  ctx.lineTo(x + w - radius, y + 1);
  ctx.stroke();
  ctx.restore();
}

/** Dual-series glowing monthly sparkline (2025 dashed reference vs 2026 solid area curve). */
function drawLeadSparkline(
  ctx: CanvasRenderingContext2D,
  spark: QuestionSpark,
  x: number,
  y: number,
  w: number,
  h: number,
  accent: string,
  k: number,
): void {
  const rawAll = spark.b ? [...spark.a, ...spark.b] : spark.a;
  const vals = rawAll.filter((v): v is number => v !== null && Number.isFinite(v));
  if (vals.length < 2) return;
  const lo = spark.fixed ? spark.fixed[0] : Math.min(0, ...vals);
  const hi = spark.fixed ? spark.fixed[1] : Math.max(...vals, 1);
  const span = hi - lo || 1;
  const slots = Math.max(spark.a.length, spark.b?.length ?? 0);
  const denom = Math.max(slots - 1, 1);

  const legendH = 22 * k;
  const axisH = 18 * k;
  const plotX = x + 6 * k;
  const plotW = w - 12 * k;
  const plotY = y + legendH + 4 * k;
  const plotH = Math.max(24 * k, h - legendH - axisH - 8 * k);
  const px = (i: number) => plotX + (i / denom) * plotW;
  const py = (v: number) => plotY + (1 - (v - lo) / span) * plotH;

  ctx.save();
  // Subtle recessed dark well behind sparkline
  roundedRectPath(ctx, x, y, w, h, 10 * k);
  ctx.fillStyle = 'rgba(2, 8, 6, 0.56)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.06)';
  ctx.lineWidth = 1;
  ctx.stroke();

  // Legend top row
  const fSize = Math.round(11.5 * k);
  ctx.font = `600 ${fSize}px ${FONT_MONO}`;
  ctx.fillStyle = '#8fa39b';
  drawFittedSingleLine(ctx, spark.caption.toUpperCase(), x + 10 * k, y + 15 * k, w * 0.58, 600, fSize, Math.round(9 * k), FONT_MONO);

  // Right legend chips (2026 / 2025)
  let rx = x + w - 10 * k;
  if (spark.bLabel) {
    ctx.font = `600 ${fSize}px ${FONT_MONO}`;
    const bw = ctx.measureText(spark.bLabel).width;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.45)';
    ctx.textAlign = 'right';
    ctx.fillText(spark.bLabel, rx, y + 15 * k);
    rx -= bw + 12 * k;
  }
  ctx.fillStyle = liftAccent(accent);
  ctx.textAlign = 'right';
  ctx.fillText(spark.aLabel, rx, y + 15 * k);
  ctx.textAlign = 'left';

  // Horizontal mid & bottom hairlines
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.07)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(plotX, plotY + plotH);
  ctx.lineTo(plotX + plotW, plotY + plotH);
  ctx.moveTo(plotX, plotY + plotH * 0.5);
  ctx.lineTo(plotX + plotW, plotY + plotH * 0.5);
  ctx.stroke();

  // 2025 dashed reference curve
  if (spark.b) {
    ctx.save();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.32)';
    ctx.lineWidth = Math.max(1.2, 1.8 * k);
    ctx.setLineDash([4 * k, 3 * k]);
    ctx.beginPath();
    let started = false;
    spark.b.forEach((v, i) => {
      if (v === null || !Number.isFinite(v)) {
        started = false;
        return;
      }
      if (!started) ctx.moveTo(px(i), py(v));
      else ctx.lineTo(px(i), py(v));
      started = true;
    });
    ctx.stroke();
    ctx.restore();
  }

  // 2026 area gradient + glowing curve
  const ptsA: Array<[number, number]> = [];
  spark.a.forEach((v, i) => {
    if (v !== null && Number.isFinite(v)) ptsA.push([px(i), py(v)]);
  });
  if (ptsA.length >= 2) {
    const areaGrad = ctx.createLinearGradient(0, plotY, 0, plotY + plotH);
    areaGrad.addColorStop(0, hexToRgba(accent, 0.34));
    areaGrad.addColorStop(1, hexToRgba(accent, 0.0));
    ctx.beginPath();
    ctx.moveTo(ptsA[0]![0], plotY + plotH);
    for (const [cx, cy] of ptsA) ctx.lineTo(cx, cy);
    ctx.lineTo(ptsA[ptsA.length - 1]![0], plotY + plotH);
    ctx.closePath();
    ctx.fillStyle = areaGrad;
    ctx.fill();

    ctx.strokeStyle = liftAccent(accent);
    ctx.lineWidth = Math.max(2, 2.8 * k);
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.beginPath();
    ptsA.forEach(([cx, cy], idx) => {
      if (idx === 0) ctx.moveTo(cx, cy);
      else ctx.lineTo(cx, cy);
    });
    ctx.stroke();

    // Glowing terminal anchor dot
    const last = ptsA[ptsA.length - 1]!;
    ctx.fillStyle = hexToRgba(accent, 0.32);
    ctx.beginPath();
    ctx.arc(last[0], last[1], 6.5 * k, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(last[0], last[1], 2.6 * k, 0, Math.PI * 2);
    ctx.fill();
  }

  // Jan / Jun / Dec micro ticks
  const axisFont = Math.round(10.5 * k);
  ctx.fillStyle = '#73857e';
  ctx.font = `500 ${axisFont}px ${FONT_MONO}`;
  ctx.fillText('JAN', plotX, y + h - 5 * k);
  ctx.textAlign = 'center';
  ctx.fillText('JUN', plotX + plotW * 0.46, y + h - 5 * k);
  ctx.textAlign = 'right';
  ctx.fillText('DEC', plotX + plotW, y + h - 5 * k);
  ctx.restore();
}

/** Architectural distribution rug-plot showing where this country sits across all tracked nations. */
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
  const trackY = y + tickH * 0.22;
  const trackH = tickH * 0.56;

  // Recessed capsule trough
  roundedRectPath(ctx, x, trackY, w, trackH, trackH / 2);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.045)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
  ctx.lineWidth = 1;
  ctx.stroke();

  // Distribution ticks for all countries
  const inset = 6;
  const spanW = Math.max(20, w - inset * 2);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
  ctx.lineWidth = Math.max(1, tickH / 26);
  for (const v of strip.values) {
    const px = x + inset + stripPosition(strip, v) * spanW;
    ctx.beginPath();
    ctx.moveTo(px, trackY + 3);
    ctx.lineTo(px, trackY + trackH - 3);
    ctx.stroke();
  }

  // Glowing marker for this country
  const mine = x + inset + stripPosition(strip, value) * spanW;
  const halo = ctx.createRadialGradient(mine, y + tickH / 2, 1, mine, y + tickH / 2, tickH * 0.85);
  halo.addColorStop(0, hexToRgba(accent, 0.48));
  halo.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = halo;
  ctx.beginPath();
  ctx.arc(mine, y + tickH / 2, tickH * 0.85, 0, Math.PI * 2);
  ctx.fill();

  const barW = Math.max(4, tickH * 0.14);
  roundedRectPath(ctx, mine - barW / 2, y + 1, barW, tickH - 2, barW / 2);
  ctx.fillStyle = liftAccent(accent);
  ctx.fill();

  // Tiny crisp white core stripe inside marker
  ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
  ctx.fillRect(mine - 0.7, y + 4, 1.4, tickH - 8);

  // Range end labels
  ctx.fillStyle = '#84968e';
  ctx.font = `500 ${fontSize}px ${FONT_MONO}`;
  const tr = fontSize * 0.06;
  drawTrackedText(ctx, strip.lo.toUpperCase(), x, y + tickH + fontSize + 5, tr, 'left');
  drawTrackedText(ctx, strip.hi.toUpperCase(), x + w, y + tickH + fontSize + 5, tr, 'right');
  ctx.restore();
  return y + tickH + fontSize + 12;
}

/** The lead intelligence card: monumental hero numeral + optional sparkline + distribution strip. */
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
  measureOnly = false,
): number {
  const padX = Math.round(28 * k);
  const padTop = Math.round(24 * k);
  const inner = w - padX * 2;
  const tx = x + padX;
  const startY = y;

  const hasSpark = Boolean(q.spark && w >= 480 * k);
  const leftSplitW = hasSpark ? Math.round(inner * 0.56) : inner;

  // First pass: measure exact bottom height so the glass panel wraps it with zero wasted void
  let cy = y + padTop;
  const eyebrowSize = Math.round(14.5 * k);
  cy += eyebrowSize + Math.round(16 * k);

  const bigSize = Math.round((standsOut ? (hasSpark ? 104 : 114) : 68) * k);
  const bigBottom = cy + Math.round(bigSize * 0.94);

  // Measure label height
  const probe = measureOnly ? ctx : (document.createElement('canvas').getContext('2d') ?? ctx);
  const labelMax = Math.round(25 * k);
  const labelMin = Math.round(17 * k);
  const labelBottom = drawFittedParagraph(probe, q.label, 0, bigBottom + 4 * k, leftSplitW, 2, 500, labelMax, labelMin, FONT_SANS, 1.3);
  const sparkH = hasSpark ? Math.max(Math.round(132 * k), labelBottom - cy) : 0;
  cy = hasSpark ? Math.max(labelBottom, cy + sparkH) + Math.round(14 * k) : labelBottom + Math.round(12 * k);

  if (q.big2 && q.label2) {
    cy += Math.round(58 * k);
  }
  const strip = q.strip ? lenses.strips[q.strip] : undefined;
  if (strip && q.value !== undefined) {
    cy += Math.round(36 * k) + Math.round(13 * k) + 18;
  }
  if (q.rank) {
    cy += Math.round(34 * k);
  }
  for (const line of q.lines.slice(0, maxLines)) {
    cy = drawFittedParagraph(probe, line, 0, cy, inner - 14 * k, 2, 400, Math.round(20.5 * k), Math.round(15 * k), FONT_SANS, 1.34) + Math.round(6 * k);
  }
  if (q.note) {
    cy = drawFittedParagraph(probe, q.note, 0, cy + 4 * k, inner, 2, 400, Math.round(17.5 * k), Math.round(13 * k), FONT_SERIF, 1.32, 'italic') + Math.round(4 * k);
  }
  const totalH = Math.round(cy - startY + 18 * k);
  if (measureOnly) return startY + totalH;

  // Draw machined glass hero container
  // Tonal restraint: never paint mass casualty totals ("hit") in cheerful neon emerald; use dignified crimson-coral + crisp ivory.
  const isSomberHit = q.id === 'hit' && accent.toLowerCase() === '#44ff88';
  const cardAccent = isSomberHit ? '#fb7185' : accent;
  drawGlassPanel(ctx, x, startY, w, totalH, Math.round(18 * k), {
    accent: cardAccent,
    highlight: standsOut,
  });

  // Refined vertical inset accent pill bar
  const barX = x + Math.round(10 * k);
  const barY = startY + Math.round(20 * k);
  const barH = Math.max(24, totalH - Math.round(40 * k));
  roundedRectPath(ctx, barX, barY, Math.max(3, Math.round(4 * k)), barH, 3);
  ctx.fillStyle = standsOut ? liftAccent(cardAccent) : 'rgba(255, 255, 255, 0.25)';
  ctx.fill();

  // Render content cleanly
  let ry = startY + padTop;

  // Eyebrow with semantic glowing dot
  const qColor = standsOut ? liftAccent(cardAccent) : QUESTION_ACCENTS[q.id];
  ctx.fillStyle = hexToRgba(qColor, 0.3);
  ctx.beginPath();
  ctx.arc(tx + 5 * k, ry + eyebrowSize * 0.48, 7 * k, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = qColor;
  ctx.beginPath();
  ctx.arc(tx + 5 * k, ry + eyebrowSize * 0.48, 3.2 * k, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = '#9db2a9';
  ctx.font = `600 ${eyebrowSize}px ${FONT_MONO}`;
  drawTrackedText(ctx, QUESTION_TITLES[q.id].toUpperCase(), tx + 18 * k, ry + eyebrowSize * 0.84, eyebrowSize * 0.11, 'left');

  if (standsOut) {
    drawPillBadge(ctx, 'LEAD SIGNAL', x + w - padX, ry + eyebrowSize * 0.5, {
      fontSize: Math.round(11 * k),
      accent: cardAccent,
      align: 'right',
    });
  }
  ry += eyebrowSize + Math.round(16 * k);

  // Monumental numeral (with subtle vertical luminance gradient)
  const heroTop = ry;
  ctx.save();
  const numGrad = ctx.createLinearGradient(tx, heroTop, tx, heroTop + bigSize);
  if (isSomberHit) {
    numGrad.addColorStop(0, '#ffffff');
    numGrad.addColorStop(0.75, '#f1f5f3');
    numGrad.addColorStop(1, '#fda4af');
  } else if (standsOut) {
    numGrad.addColorStop(0, '#ffffff');
    numGrad.addColorStop(0.28, liftAccent(cardAccent));
    numGrad.addColorStop(1, cardAccent);
  } else {
    numGrad.addColorStop(0, '#ffffff');
    numGrad.addColorStop(1, '#c8d6d0');
  }
  ctx.fillStyle = numGrad;
  drawFittedSingleLine(ctx, q.big, tx, heroTop + Math.round(bigSize * 0.84), leftSplitW, 800, bigSize, Math.round(48 * k), FONT_SANS);
  ctx.restore();

  // Primary unit label
  ctx.fillStyle = '#e7efeb';
  const actualLabelBottom = drawFittedParagraph(ctx, q.label, tx, heroTop + Math.round(bigSize * 0.94) + 4 * k, leftSplitW, 2, 500, labelMax, labelMin, FONT_SANS, 1.3);

  // Inline glowing 2026 vs 2025 sparkline on the right half when present!
  if (hasSpark && q.spark) {
    const spX = tx + leftSplitW + Math.round(20 * k);
    const spW = inner - leftSplitW - Math.round(20 * k);
    drawLeadSparkline(ctx, q.spark, spX, heroTop + 4 * k, spW, sparkH, accent, k);
    ry = Math.max(actualLabelBottom, heroTop + sparkH) + Math.round(14 * k);
  } else {
    ry = actualLabelBottom + Math.round(12 * k);
  }

  // Optional secondary figure (e.g., self-supply pair)
  if (q.big2 && q.label2) {
    ctx.fillStyle = '#ffffff';
    ctx.font = `800 ${Math.round(42 * k)}px ${FONT_SANS}`;
    const bw = ctx.measureText(q.big2).width;
    ctx.fillText(q.big2, tx, ry + 38 * k);
    ctx.fillStyle = '#b9c9c2';
    drawFittedParagraph(ctx, q.label2, tx + bw + 14 * k, ry + 6 * k, inner - bw - 14 * k, 2, 500, Math.round(19 * k), Math.round(14 * k), FONT_SANS, 1.28);
    ry += Math.round(58 * k);
  }

  // Distribution rug-plot
  if (strip && q.value !== undefined) {
    ry = drawLensStrip(ctx, strip, q.value, tx, ry + 4 * k, inner, Math.round(36 * k), accent, Math.round(13 * k)) + Math.round(6 * k);
  }

  // Bold rank verdict
  if (q.rank) {
    ctx.fillStyle = '#ffffff';
    drawFittedSingleLine(ctx, q.rank, tx, ry + Math.round(22 * k), inner, 700, Math.round(22 * k), Math.round(15 * k), FONT_SANS);
    ry += Math.round(34 * k);
  }

  // Evidence detail lines with delicate accent markers
  for (const line of q.lines.slice(0, maxLines)) {
    ctx.fillStyle = hexToRgba(qColor, 0.75);
    ctx.beginPath();
    ctx.arc(tx + 4 * k, ry + Math.round(11 * k), Math.max(2, 2.5 * k), 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#cddad4';
    ry = drawFittedParagraph(ctx, line, tx + 14 * k, ry, inner - 14 * k, 2, 400, Math.round(20.5 * k), Math.round(15 * k), FONT_SANS, 1.34) + Math.round(6 * k);
  }

  // Editorial italic caveat note
  if (q.note) {
    ctx.fillStyle = '#8fa39b';
    drawFittedParagraph(ctx, q.note, tx, ry + 4 * k, inner, 2, 400, Math.round(17.5 * k), Math.round(13 * k), FONT_SERIF, 1.32, 'italic');
  }

  return startY + totalH;
}

/** Machined glass bento tile for secondary questions. Wide single-row cards embed a mini waveform or sparkline on the right. */
function drawCompactQuestion(
  ctx: CanvasRenderingContext2D,
  q: CountryQuestion,
  x: number,
  y: number,
  w: number,
  h: number,
  k: number,
  opts?: { win?: CountryWindow2026; accent?: string },
): void {
  const qColor = QUESTION_ACCENTS[q.id];
  drawGlassPanel(ctx, x, y, w, h, Math.round(14 * k));

  const padX = Math.round(22 * k);
  const tx = x + padX;
  const fullInner = w - padX * 2;
  const showInlineWave = Boolean(w >= 720 * k && q.id === 'noticed' && opts?.win && opts.win.totalMentions > 0);
  const showInlineSpark = Boolean(!showInlineWave && w >= 720 * k && q.spark);
  const inner = showInlineWave || showInlineSpark ? Math.round(fullInner * 0.5) : fullInner;

  // Semantic dot + tracked mono eyebrow
  const eyeSize = Math.round(12.5 * k);
  const eyeY = y + Math.round(28 * k);
  ctx.fillStyle = qColor;
  ctx.beginPath();
  ctx.arc(tx + 3.5 * k, eyeY - eyeSize * 0.32, Math.max(2.5, 3.2 * k), 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = '#92a69d';
  drawFittedSingleLine(
    ctx,
    QUESTION_TITLES[q.id].toUpperCase(),
    tx + 12 * k,
    eyeY,
    inner - 12 * k,
    600,
    eyeSize,
    Math.round(9.5 * k),
    FONT_MONO,
    { tracking: eyeSize * 0.08 },
  );

  // Subtle short accent rule under eyebrow
  ctx.fillStyle = hexToRgba(qColor, 0.55);
  ctx.fillRect(tx, eyeY + Math.round(8 * k), Math.round(28 * k), Math.max(1.5, 2 * k));

  // Crisp sculpted numeral
  const bigSize = Math.round(52 * k);
  const bigY = eyeY + Math.round(18 * k) + Math.round(bigSize * 0.88);
  ctx.fillStyle = '#f8fbf9';
  drawFittedSingleLine(ctx, q.big, tx, bigY, inner, 800, bigSize, Math.round(30 * k), FONT_SANS);

  // Description label
  ctx.fillStyle = '#b9c9c2';
  const labelBottom = drawFittedParagraph(
    ctx,
    q.label,
    tx,
    bigY + Math.round(8 * k),
    inner,
    3,
    400,
    Math.round(18.5 * k),
    Math.round(13 * k),
    FONT_SANS,
    1.3,
  );

  // Bottom-anchored extra context (second figure, rank, or key line) when it fits whole
  const extra = q.big2 && q.label2 ? `${q.big2} ${q.label2}` : (q.rank ?? q.lines[0]);
  const extraMin = Math.round(12 * k);
  const room = y + h - Math.round(14 * k) - (labelBottom + Math.round(6 * k));
  const extraLines = Math.min(2, Math.floor(room / (extraMin * 1.32)));
  if (extra && extraLines >= 1) {
    ctx.font = `600 ${extraMin}px ${FONT_SANS}`;
    const wrapped = wrapLines(ctx, extra, inner, 99);
    const widest = wrapped.reduce((m, l) => Math.max(m, ctx.measureText(l).width), 0);
    if (wrapped.length <= extraLines && widest <= inner + 0.5) {
      const extraMax = Math.max(extraMin, Math.min(Math.round(16.5 * k), Math.floor(room / (extraLines * 1.32))));
      ctx.fillStyle = '#e6f0eb';
      drawFittedParagraph(ctx, extra, tx, labelBottom + Math.round(6 * k), inner, extraLines, 600, extraMax, extraMin, FONT_SANS, 1.3);
    }
  }

  // Right-half inline visualization for full-width lone bento cards on 9:16
  if (showInlineWave && opts?.win) {
    const win = opts.win;
    const vx = tx + inner + Math.round(28 * k);
    const vw = fullInner - inner - Math.round(28 * k);
    const vy = y + Math.round(22 * k);
    const vh = h - Math.round(44 * k);
    const monthly = win.monthlyMentions.length === 12 ? win.monthlyMentions : Array(12).fill(0);
    const maxM = Math.max(...monthly, 1);
    let peakIdx = 0;
    for (let i = 1; i < 12; i++) {
      if ((monthly[i] ?? 0) > (monthly[peakIdx] ?? 0)) peakIdx = i;
    }

    roundedRectPath(ctx, vx, vy, vw, vh, 12 * k);
    ctx.fillStyle = 'rgba(2, 8, 6, 0.52)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.06)';
    ctx.lineWidth = 1;
    ctx.stroke();

    const p = Math.round(14 * k);
    ctx.fillStyle = '#8fa39b';
    ctx.font = `600 ${Math.round(11.5 * k)}px ${FONT_MONO}`;
    drawTrackedText(ctx, 'MONTHLY COVERAGE', vx + p, vy + Math.round(22 * k), 0.9, 'left');
    ctx.fillStyle = liftAccent(opts.accent ?? qColor);
    drawTrackedText(ctx, `PEAK · ${(MONTHS_SHORT[peakIdx] ?? 'MAR').toUpperCase()}`, vx + vw - p, vy + Math.round(22 * k), 0.9, 'right');

    const chartTop = vy + Math.round(36 * k);
    const chartBottom = vy + vh - Math.round(26 * k);
    const chartH = Math.max(24, chartBottom - chartTop);
    const barGap = 6 * k;
    const barW = (vw - p * 2 - barGap * 11) / 12;
    const peakAccent = opts.accent ?? qColor;
    for (let i = 0; i < 12; i++) {
      const val = monthly[i] ?? 0;
      const bh = Math.max(4, Math.round((val / maxM) * chartH));
      const bx = vx + p + i * (barW + barGap);
      const by = chartBottom - bh;
      const isPeak = i === peakIdx && val > 0;
      const bg = ctx.createLinearGradient(0, by, 0, chartBottom);
      if (isPeak) {
        bg.addColorStop(0, liftAccent(peakAccent));
        bg.addColorStop(1, hexToRgba(peakAccent, 0.4));
      } else {
        bg.addColorStop(0, 'rgba(82, 232, 160, 0.44)');
        bg.addColorStop(1, 'rgba(45, 138, 110, 0.14)');
      }
      roundedRectPath(ctx, bx, by, barW, bh, Math.min(barW / 2, 4 * k));
      ctx.fillStyle = bg;
      ctx.fill();

      ctx.fillStyle = isPeak ? '#ffffff' : '#73857e';
      ctx.font = `${isPeak ? 600 : 500} ${Math.round(10.5 * k)}px ${FONT_MONO}`;
      ctx.textAlign = 'center';
      ctx.fillText((MONTHS_SHORT[i] ?? 'J').slice(0, 1), bx + barW / 2, chartBottom + Math.round(16 * k));
    }
    ctx.textAlign = 'left';
  } else if (showInlineSpark && q.spark) {
    const vx = tx + inner + Math.round(28 * k);
    const vw = fullInner - inner - Math.round(28 * k);
    drawLeadSparkline(ctx, q.spark, vx, y + Math.round(22 * k), vw, h - Math.round(44 * k), opts?.accent ?? qColor, k);
  }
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
  const k = isStory ? 1 : 0.7;
  drawGlassPanel(ctx, x, y, w, h, Math.round(16 * k));

  const monthly = win.monthlyMentions.length === 12 ? win.monthlyMentions : Array(12).fill(0);
  const maxM = Math.max(...monthly, 1);
  let peakIdx = 0;
  for (let i = 1; i < 12; i++) {
    if ((monthly[i] ?? 0) > (monthly[peakIdx] ?? 0)) peakIdx = i;
  }

  const px = Math.round(22 * k);
  const headY = y + Math.round(28 * k);
  const headFont = Math.round(13 * k);
  ctx.fillStyle = '#92a69d';
  ctx.font = `600 ${headFont}px ${FONT_MONO}`;
  drawTrackedText(ctx, 'NEWS COVERAGE BY MONTH', px + x, headY, headFont * 0.08, 'left');

  const surgeLbl = win.surgeRatio >= 1.5
    ? `${(MONTHS_SHORT[peakIdx] ?? 'MAR').toUpperCase()} · ${win.surgeRatio.toFixed(1)}×`
    : `PEAK · ${(MONTHS_SHORT[peakIdx] ?? 'MAR').toUpperCase()}`;
  drawPillBadge(ctx, surgeLbl, x + w - px, headY - headFont * 0.3, {
    fontSize: Math.round(11 * k),
    accent,
    align: 'right',
  });

  const chartTop = y + Math.round(52 * k);
  const footSpace = isStory ? 56 : 36;
  const chartBottom = y + h - footSpace;
  const chartH = Math.max(24, chartBottom - chartTop);
  const barAreaW = w - px * 2;
  const gap = isStory ? 8 : 5;
  const barW = (barAreaW - gap * 11) / 12;

  // Baseline hairline
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.09)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(x + px, chartBottom + 0.5);
  ctx.lineTo(x + w - px, chartBottom + 0.5);
  ctx.stroke();

  for (let i = 0; i < 12; i++) {
    const val = monthly[i] ?? 0;
    const bh = Math.max(4, Math.round((val / maxM) * chartH));
    const bx = x + px + i * (barW + gap);
    const by = chartBottom - bh;
    const isPeak = i === peakIdx && val > 0;

    if (isPeak) {
      const glow = ctx.createRadialGradient(bx + barW / 2, by + bh * 0.3, 2, bx + barW / 2, by + bh * 0.5, barW * 2.2);
      glow.addColorStop(0, hexToRgba(accent, 0.35));
      glow.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = glow;
      ctx.fillRect(bx - barW, by - 12, barW * 3, bh + 16);
    }

    const barGrad = ctx.createLinearGradient(0, by, 0, chartBottom);
    if (isPeak) {
      barGrad.addColorStop(0, liftAccent(accent));
      barGrad.addColorStop(1, hexToRgba(accent, 0.45));
    } else {
      barGrad.addColorStop(0, 'rgba(82, 232, 160, 0.48)');
      barGrad.addColorStop(1, 'rgba(45, 138, 110, 0.14)');
    }
    roundedRectPath(ctx, bx, by, barW, bh, Math.min(barW / 2, isStory ? 5 : 3.5));
    ctx.fillStyle = barGrad;
    ctx.fill();

    ctx.fillStyle = isPeak ? '#ffffff' : '#73857e';
    ctx.font = `${isPeak ? 600 : 500} ${isStory ? 12.5 : 9}px ${FONT_MONO}`;
    ctx.textAlign = 'center';
    ctx.fillText((MONTHS_SHORT[i] ?? 'J').slice(0, 1), bx + barW / 2, chartBottom + (isStory ? 18 : 13));
  }
  ctx.textAlign = 'left';

  const footText = win.peakDay
    ? `Loudest day: ${formatDateShort(win.peakDay.date)} · ${fmtInt(win.peakDay.articles)} articles · ${fmtInt(win.peakDay.outlets)} outlets`
    : 'Measured across 36.8M archived 2026 headlines';
  ctx.fillStyle = '#9db2a9';
  drawFittedSingleLine(
    ctx,
    footText,
    x + px,
    y + h - (isStory ? 14 : 9),
    w - px * 2,
    500,
    isStory ? 13 : 9.5,
    isStory ? 10 : 8,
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
  const k = isStory ? 1 : 0.7;
  drawGlassPanel(ctx, x, y, w, h, Math.round(16 * k));

  const px = Math.round(22 * k);
  const headY = y + Math.round(28 * k);
  const headFont = Math.round(13 * k);
  ctx.fillStyle = '#92a69d';
  ctx.font = `600 ${headFont}px ${FONT_MONO}`;
  drawTrackedText(ctx, 'NAMED ALONGSIDE', x + px, headY, headFont * 0.08, 'left');
  drawTrackedText(ctx, 'CO-MENTIONS', x + w - px, headY, headFont * 0.08, 'right');

  const items = win.coMentions.slice(0, 4);
  const maxPct = items[0]?.pct || 1;
  const trackW = w - px * 2;

  if (isStory) {
    const startY = y + 66;
    const step = Math.min(46, Math.floor((h - 94) / Math.max(items.length, 1)));
    items.forEach((co, idx) => {
      const cy = startY + idx * step;
      ctx.fillStyle = '#eef5f2';
      drawFittedSingleLine(ctx, co.name, x + px, cy, trackW - 64, 600, 18.5, 14, FONT_SANS);

      ctx.fillStyle = liftAccent(accent);
      ctx.font = `600 17px ${FONT_MONO}`;
      ctx.textAlign = 'right';
      ctx.fillText(`${co.pct}%`, x + w - px, cy);
      ctx.textAlign = 'left';

      roundedRectPath(ctx, x + px, cy + 10, trackW, 7, 3.5);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.065)';
      ctx.fill();

      const fw = Math.max(12, Math.round((co.pct / maxPct) * trackW));
      const fillG = ctx.createLinearGradient(x + px, 0, x + px + fw, 0);
      fillG.addColorStop(0, hexToRgba(accent, 0.45));
      fillG.addColorStop(1, liftAccent(accent));
      roundedRectPath(ctx, x + px, cy + 10, fw, 7, 3.5);
      ctx.fillStyle = fillG;
      ctx.fill();
    });
    ctx.fillStyle = '#84968e';
    drawFittedSingleLine(ctx, 'Share of its headlines naming each country', x + px, y + h - 14, trackW, 500, 12.5, 10, FONT_MONO);
  } else if (h < 108) {
    // Sleek single-row 4-column horizontal orbit strip for tight 16:9 baseline lock
    const colGap = 14;
    const colW = (trackW - colGap * Math.max(items.length - 1, 0)) / Math.max(items.length, 1);
    items.forEach((co, idx) => {
      const cx = x + px + idx * (colW + colGap);
      const cy = y + 52;
      ctx.fillStyle = '#eef5f2';
      drawFittedSingleLine(ctx, co.name, cx, cy, colW - 34, 600, 12.5, 9.5, FONT_SANS);
      ctx.fillStyle = liftAccent(accent);
      ctx.font = `600 11.5px ${FONT_MONO}`;
      ctx.textAlign = 'right';
      ctx.fillText(`${co.pct}%`, cx + colW, cy);
      ctx.textAlign = 'left';
      roundedRectPath(ctx, cx, cy + 7, colW, 4.5, 2.25);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.07)';
      ctx.fill();
      const fw = Math.max(8, Math.round((co.pct / maxPct) * colW));
      roundedRectPath(ctx, cx, cy + 7, fw, 4.5, 2.25);
      ctx.fillStyle = liftAccent(accent);
      ctx.fill();
    });
  } else {
    const colGap = 16;
    const colW = (trackW - colGap) / 2;
    items.forEach((co, idx) => {
      const col = idx % 2;
      const row = Math.floor(idx / 2);
      const cx = x + px + col * (colW + colGap);
      const cy = y + 48 + row * 38;
      ctx.fillStyle = '#eef5f2';
      drawFittedSingleLine(ctx, co.name, cx, cy, colW - 40, 600, 13.5, 10.5, FONT_SANS);

      ctx.fillStyle = liftAccent(accent);
      ctx.font = `600 12.5px ${FONT_MONO}`;
      ctx.textAlign = 'right';
      ctx.fillText(`${co.pct}%`, cx + colW, cy);
      ctx.textAlign = 'left';

      roundedRectPath(ctx, cx, cy + 7, colW, 5, 2.5);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.07)';
      ctx.fill();
      const fw = Math.max(10, Math.round((co.pct / maxPct) * colW));
      roundedRectPath(ctx, cx, cy + 7, fw, 5, 2.5);
      ctx.fillStyle = liftAccent(accent);
      ctx.fill();
    });
  }
}

/** Compact full-width 16:9 bottom strip combining 12-month waveform + top co-mentions so there is never dead void. */
function drawWideIntelStrip(
  ctx: CanvasRenderingContext2D,
  win: CountryWindow2026,
  x: number,
  y: number,
  w: number,
  h: number,
  accent: string,
): void {
  if (win.totalMentions <= 0) return;
  const gap = 14;
  const leftW = Math.round(w * 0.52);
  const rightW = w - leftW - gap;
  drawAttentionWaveformBox(ctx, win, x, y, leftW, h, accent, false);
  drawGeopoliticalOrbitBox(ctx, win, x + leftW + gap, y, rightW, h, accent, false);
}

/** Quadrant scatter plot: Built to Cope (Resilience rank vs 2026 IMF growth estimate). */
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
  drawGlassPanel(ctx, x, y, w, h, Math.round(16 * k));

  const padX = Math.round(22 * k);
  const tx = x + padX;
  const eyeFont = Math.round(13.5 * k);
  ctx.fillStyle = '#92a69d';
  ctx.font = `600 ${eyeFont}px ${FONT_MONO}`;
  drawTrackedText(ctx, 'BUILT TO COPE, AND THE YEAR IT GOT', tx, y + Math.round(28 * k), eyeFont * 0.08, 'left');

  const textH = Math.round(64 * k);
  const px0 = x + Math.round(58 * k);
  const px1 = x + w - padX;
  const py0 = y + Math.round(46 * k);
  const py1 = y + h - textH - Math.round(28 * k);
  const { points, of } = lenses.scatter;
  const growths = points.map((p) => p[2]);
  const gLo = Math.min(...growths);
  const gHi = Math.max(...growths);
  const sx = (rank: number) => px0 + ((rank - 1) / Math.max(of - 1, 1)) * (px1 - px0);
  const sy = (g: number) => py0 + (1 - (g - gLo) / (gHi - gLo || 1)) * (py1 - py0);

  // Subtle quadrant wash for negative growth zone
  const zeroY = sy(0);
  ctx.fillStyle = 'rgba(244, 63, 94, 0.05)';
  ctx.fillRect(px0, zeroY, px1 - px0, py1 - zeroY);

  // Subtle plot frame & dashed 0% baseline
  ctx.save();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.1)';
  ctx.lineWidth = 1;
  ctx.strokeRect(px0, py0, px1 - px0, py1 - py0);

  ctx.strokeStyle = 'rgba(255, 255, 255, 0.34)';
  ctx.setLineDash([4 * k, 4 * k]);
  ctx.beginPath();
  ctx.moveTo(px0, zeroY);
  ctx.lineTo(px1, zeroY);
  ctx.stroke();
  ctx.restore();

  const axisFont = Math.round(12 * k);
  ctx.fillStyle = '#7f938b';
  ctx.font = `500 ${axisFont}px ${FONT_MONO}`;
  ctx.textAlign = 'right';
  ctx.fillText('0%', px0 - 8 * k, zeroY + 4 * k);
  ctx.fillText(`+${Math.round(gHi)}%`, px0 - 8 * k, py0 + 10 * k);
  ctx.fillText(`−${Math.round(Math.abs(gLo))}%`, px0 - 8 * k, py1);
  ctx.fillText('RANKED WEAKER →', px1, py1 + 19 * k);
  ctx.textAlign = 'left';
  ctx.fillText('← RANKED STURDIER', px0, py1 + 19 * k);

  // All 167 countries as soft starfield dots
  ctx.fillStyle = 'rgba(210, 228, 220, 0.3)';
  for (const [code, rank, growth] of points) {
    if (code === win.code) continue;
    ctx.beginPath();
    ctx.arc(sx(rank), sy(growth), Math.max(2, 2.8 * k), 0, Math.PI * 2);
    ctx.fill();
  }

  // Highlighted country beacon with concentric glow + pill callout
  const cx = sx(cope.rank);
  const cy = sy(cope.growthPct);
  const glow = ctx.createRadialGradient(cx, cy, 2, cx, cy, 22 * k);
  glow.addColorStop(0, hexToRgba(accent, 0.55));
  glow.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = glow;
  ctx.beginPath();
  ctx.arc(cx, cy, 22 * k, 0, Math.PI * 2);
  ctx.fill();

  ctx.strokeStyle = liftAccent(accent);
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.arc(cx, cy, 11 * k, 0, Math.PI * 2);
  ctx.stroke();

  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.arc(cx, cy, 5 * k, 0, Math.PI * 2);
  ctx.fill();

  const labelRight = cx < x + w * 0.58;
  const pillY = cy < py0 + 26 * k ? cy + 20 * k : cy > py1 - 24 * k ? cy - 20 * k : cy;
  drawPillBadge(ctx, win.name.toUpperCase(), labelRight ? cx + 16 * k : cx - 16 * k, pillY, {
    fontSize: Math.round(12.5 * k),
    accent,
    align: labelRight ? 'left' : 'right',
    fill: 'rgba(6, 12, 10, 0.92)',
    border: hexToRgba(accent, 0.65),
    textColor: '#ffffff',
    tracking: 0.8 * k,
  });

  ctx.fillStyle = '#d4e2dc';
  const sentence = `${copeSentence(win)}${cope.verdict ? ` ${cope.verdict}` : ''} Ranking taken ${lenses.scatter.resilienceAsOf}.`;
  drawFittedParagraph(ctx, sentence, tx, y + h - textH + 2 * k, w - padX * 2, 2, 400, Math.round(18 * k), Math.round(12.5 * k), FONT_SANS, 1.32);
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
  const showScatter = Boolean(win.cope?.outlier);
  const accent = arch.accent;
  const accentText = liftAccent(accent);
  const isGlobal = win.code === 'GLOBAL';

  const kicker = isGlobal
    ? `GLOBAL EDITION  ·  ${core.meta.verifiedEvents} VERIFIED EVENTS  ·  168 COUNTRIES`
    : [
        win.region.toUpperCase(),
        win.attentionRank ? `#${win.attentionRank} IN WORLD NEWS` : null,
        win.events2026.total > 0 ? `${win.events2026.total} VERIFIED ${win.events2026.total === 1 ? 'EVENT' : 'EVENTS'}` : null,
      ].filter(Boolean).join('  ·  ');

  if (isStory) {
    const bottom = h - 126;
    let cy = 148;

    // Region / rank micro eyebrow
    ctx.fillStyle = '#8fa39b';
    drawFittedSingleLine(ctx, kicker, pad, cy, innerW, 600, 14.5, 11, FONT_MONO, { tracking: 1.5 });
    cy += 14;

    // Monumental Playfair Display Country Title (editorial title case!)
    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
    ctx.shadowBlur = 18;
    ctx.shadowOffsetY = 6;
    ctx.fillStyle = '#f8fbf9';
    const titleSize = drawFittedSingleLine(ctx, win.name, pad, cy + 76, innerW, 900, 82, 46, FONT_DISPLAY);
    ctx.restore();
    cy += Math.round(titleSize * 1.06) + 8;

    // Editorial Headline (Source Serif 4 Italic for punchy verdicts; clean serif with left rule for story headlines)
    if (win.headlineIsStory) {
      const probe = document.createElement('canvas').getContext('2d') ?? ctx;
      const headH = drawFittedParagraph(probe, win.headline, 0, 0, innerW - 22, 3, 400, 31, 21, FONT_SERIF, 1.3);
      roundedRectPath(ctx, pad, cy + 5, 4, Math.max(24, headH - 6), 2);
      ctx.fillStyle = accentText;
      ctx.fill();
      ctx.fillStyle = '#e8f2ee';
      cy = drawFittedParagraph(ctx, win.headline, pad + 20, cy, innerW - 22, 3, 400, 31, 21, FONT_SERIF, 1.3) + 14;
    } else {
      ctx.fillStyle = accentText;
      cy = drawFittedParagraph(ctx, win.headline, pad, cy, innerW, 2, 400, 35, 23, FONT_SERIF, 1.24, 'italic') + 14;
    }

    const moment = win.headlineIsStory ? '' : win.definingMoment;
    const gap = 20;
    const rows = Math.ceil(Math.min(others.length, showScatter ? 2 : 4) / 2);
    const cardH = 224;
    const scatterH = showScatter ? 388 : 0;
    let waveH = !showScatter && win.totalMentions > 0 ? 268 : 0;

    // Measure text blocks accurately off-screen so the cartographic plate takes the exact remaining space
    const probe = document.createElement('canvas').getContext('2d');
    const momentH = moment && probe
      ? drawFittedParagraph(probe, moment, 0, 0, innerW - 22, 3, 400, 23, 16, FONT_SERIF, 1.34)
      : 0;
    const leadH = lead && probe
      ? drawLeadQuestion(probe, lead, core.lenses, 0, 0, innerW, accent, 1, 2, win.leadStandsOut, true)
      : 0;
    const withoutWave = leadH + rows * (cardH + gap) + (scatterH ? scatterH + gap : 0) + (momentH ? momentH + gap : 0);
    if (waveH && bottom - cy - gap - withoutWave - (waveH + gap) < 230) waveH = 0;
    const fixed = withoutWave + (waveH ? waveH + gap : 0);
    const mapH = Math.max(230, Math.min(820, bottom - cy - gap - fixed));

    drawCountryTacticalMap(ctx, landGeo, core, win, pad, cy, innerW, mapH, accent, true);
    cy += mapH + gap;

    // Defining moment pull-quote with delicate accent quote rule
    if (moment) {
      roundedRectPath(ctx, pad, cy + 4, 3.5, Math.max(24, momentH - 4), 2);
      ctx.fillStyle = hexToRgba(accent, 0.72);
      ctx.fill();
      ctx.fillStyle = '#dde8e3';
      drawFittedParagraph(ctx, moment, pad + 20, cy, innerW - 22, 3, 400, 23, 16, FONT_SERIF, 1.34);
      cy += momentH + gap;
    }

    if (lead) {
      cy = drawLeadQuestion(ctx, lead, core.lenses, pad, cy, innerW, accent, 1, 2, win.leadStandsOut) + gap;
    }

    const shown = others.slice(0, rows * 2);
    const colW = (innerW - gap) / 2;
    shown.forEach((q, i) => {
      const alone = shown.length % 2 === 1 && i === shown.length - 1;
      drawCompactQuestion(
        ctx,
        q,
        pad + (i % 2) * (colW + gap),
        cy + Math.floor(i / 2) * (cardH + gap),
        alone ? innerW : colW,
        cardH,
        1,
        alone ? { win, accent } : undefined,
      );
    });
    cy += rows * (cardH + gap);

    if (showScatter) {
      drawCopeScatter(ctx, win, core.lenses, pad, cy, innerW, Math.min(scatterH, bottom - cy), accent, 1);
    } else if (waveH && bottom - cy >= 248) {
      const boxH = Math.min(284, bottom - cy);
      drawAttentionWaveformBox(ctx, win, pad, cy, colW, boxH, accent, true);
      drawGeopoliticalOrbitBox(ctx, win, pad + colW + gap, cy, colW, boxH, accent, true);
    }
    return;
  }

  // === 16:9 WIDESCREEN EDITORIAL SPREAD (1200 × 675) ===
  const k = 0.62;
  const leftW = 472;
  const gapX = 24;
  const rightX = pad + leftW + gapX;
  const rightW = w - rightX - pad;
  const bottom = h - 62;

  // Left Column: Editorial Identity + Defining Quote + Cartographic Plate
  let ly = 88;
  ctx.fillStyle = '#8fa39b';
  drawFittedSingleLine(ctx, kicker, pad, ly, leftW, 600, 10.5, 8.5, FONT_MONO, { tracking: 1.1 });
  ly += 8;

  ctx.save();
  ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
  ctx.shadowBlur = 12;
  ctx.shadowOffsetY = 4;
  ctx.fillStyle = '#f8fbf9';
  const titleSize = drawFittedSingleLine(ctx, win.name, pad, ly + 46, leftW, 900, 50, 28, FONT_DISPLAY);
  ctx.restore();
  ly += Math.round(titleSize * 1.06) + 4;

  if (win.headlineIsStory) {
    const probe = document.createElement('canvas').getContext('2d') ?? ctx;
    const hh = drawFittedParagraph(probe, win.headline, 0, 0, leftW - 14, 3, 400, 19.5, 13.5, FONT_SERIF, 1.28);
    roundedRectPath(ctx, pad, ly + 4, 3, Math.max(18, hh - 6), 1.5);
    ctx.fillStyle = accentText;
    ctx.fill();
    ctx.fillStyle = '#e8f2ee';
    ly = drawFittedParagraph(ctx, win.headline, pad + 13, ly, leftW - 14, 3, 400, 19.5, 13.5, FONT_SERIF, 1.28) + 10;
  } else {
    ctx.fillStyle = accentText;
    ly = drawFittedParagraph(ctx, win.headline, pad, ly, leftW, 2, 400, 21.5, 15, FONT_SERIF, 1.24, 'italic') + 8;
  }

  if (win.definingMoment && !win.headlineIsStory) {
    const probe = document.createElement('canvas').getContext('2d') ?? ctx;
    const mh = drawFittedParagraph(probe, win.definingMoment, 0, 0, leftW - 13, 3, 400, 14.5, 11, FONT_SERIF, 1.32);
    roundedRectPath(ctx, pad, ly + 3, 2.5, Math.max(16, mh - 4), 1.5);
    ctx.fillStyle = hexToRgba(accent, 0.65);
    ctx.fill();
    ctx.fillStyle = '#d4e2dc';
    ly = drawFittedParagraph(ctx, win.definingMoment, pad + 12, ly, leftW - 13, 3, 400, 14.5, 11, FONT_SERIF, 1.32) + 10;
  }

  const compactLeftH = 142;
  const leftCards = showScatter ? others.slice(0, 2) : [];
  const mapH = Math.max(180, bottom - ly - (leftCards.length > 0 ? compactLeftH + 12 : 0));
  drawCountryTacticalMap(ctx, landGeo, core, win, pad, ly, leftW, mapH, accent, false);
  leftCards.forEach((q, i) => {
    const cw = (leftW - 12 * (leftCards.length - 1)) / leftCards.length;
    drawCompactQuestion(ctx, q, pad + i * (cw + 12), bottom - compactLeftH, cw, compactLeftH, k);
  });

  // Right Column: Lead Hero Card + Secondary Bento + Adaptive Intelligence Strip (Zero Dead Void!)
  let ry = 76;
  if (lead) {
    ry = drawLeadQuestion(ctx, lead, core.lenses, rightX, ry, rightW, accent, k, 1, win.leadStandsOut) + 14;
  } else {
    drawGlassPanel(ctx, rightX, ry, rightW, bottom - ry, 14);
    ctx.fillStyle = '#c2cbc7';
    drawFittedParagraph(
      ctx,
      `No country-level figures were recorded for ${win.name} in 2026.`,
      rightX + 24,
      ry + 36,
      rightW - 48,
      3,
      500,
      20,
      14,
      FONT_SANS,
    );
    return;
  }

  const remaining = bottom - ry;
  if (showScatter && remaining >= 150) {
    drawCopeScatter(ctx, win, core.lenses, rightX, ry, rightW, remaining, accent, k);
  } else if (remaining >= 110) {
    const shown = others.slice(0, 3);
    if (shown.length === 1 && win.totalMentions > 0) {
      // Pair single secondary card with 12-month attention waveform, plus single-row orbit strip if room allows — exact baseline lock!
      const canFitOrbit = win.coMentions.length > 0 && remaining >= 256;
      const cardRowH = canFitOrbit ? remaining - 96 : remaining;
      const halfW = (rightW - 14) / 2;
      drawCompactQuestion(ctx, shown[0]!, rightX, ry, halfW, cardRowH, k);
      drawAttentionWaveformBox(ctx, win, rightX + halfW + 14, ry, halfW, cardRowH, accent, false);
      if (canFitOrbit) {
        const orbitY = ry + cardRowH + 12;
        drawGeopoliticalOrbitBox(ctx, win, rightX, orbitY, rightW, bottom - orbitY, accent, false);
      }
    } else if (shown.length > 0) {
      const canFitStrip = win.totalMentions > 0 && remaining >= 292;
      const cardRowH = canFitStrip ? Math.min(168, remaining - 134) : remaining;
      const cw = (rightW - 12 * (shown.length - 1)) / shown.length;
      shown.forEach((q, i) => drawCompactQuestion(ctx, q, rightX + i * (cw + 12), ry, cw, cardRowH, k));
      if (canFitStrip) {
        const stripY = ry + cardRowH + 12;
        drawWideIntelStrip(ctx, win, rightX, stripY, rightW, bottom - stripY, accent);
      }
    } else if (win.totalMentions > 0 && remaining >= 120) {
      drawWideIntelStrip(ctx, win, rightX, ry, rightW, remaining, accent);
    }
  }
}

/** Evidence Card 1: The April 17–19 Strait of Hormuz Decoy (Transits + Brent overlay). */
function drawDecoyPoster(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  pad: number,
  isStory: boolean,
  core: Wrapped2026Core,
): void {
  const accent = '#ef4444';
  const innerW = w - pad * 2;
  let y = isStory ? 156 : 96;

  drawPillBadge(ctx, 'HEADLINES VS. TELEMETRY · APRIL 2026', pad, y, {
    fontSize: isStory ? 14 : 10.5,
    accent,
    dot: true,
  });
  y += isStory ? 34 : 20;

  ctx.fillStyle = '#f8fbf9';
  y = drawFittedParagraph(
    ctx,
    'Headlines declared Hormuz open.',
    pad,
    y,
    innerW,
    2,
    900,
    isStory ? 66 : 42,
    isStory ? 44 : 28,
    FONT_DISPLAY,
    1.12,
  ) + (isStory ? 8 : 4);

  ctx.fillStyle = '#fb7185';
  y = drawFittedParagraph(
    ctx,
    'Ship traffic jumped to 20 — then fell straight back to 2.',
    pad,
    y,
    innerW,
    2,
    400,
    isStory ? 34 : 21,
    isStory ? 22 : 15,
    FONT_SERIF,
    1.25,
    'italic',
  ) + (isStory ? 36 : 16);

  const kpiH = isStory ? 156 : 86;
  const chartBottomLimit = h - (isStory ? 136 + kpiH + 22 : 70 + kpiH + 14);
  const chartH = Math.max(isStory ? 540 : 210, chartBottomLimit - y);

  drawGlassPanel(ctx, pad, y, innerW, chartH, isStory ? 20 : 14, { accent, highlight: true });

  const days = core.beat03.window;
  const cPadX = isStory ? 38 : 28;
  const cPadTop = isStory ? 72 : 42;
  const cPadBot = isStory ? 72 : 42;
  const plotX = pad + cPadX;
  const plotW = innerW - cPadX * 2;
  const plotY = y + cPadTop;
  const plotH = chartH - cPadTop - cPadBot;

  // Chart header legend
  ctx.fillStyle = '#92a69d';
  ctx.font = `600 ${isStory ? 14 : 10}px ${FONT_MONO}`;
  drawTrackedText(ctx, 'DAILY SHIP TRANSITS · STRAIT OF HORMUZ', plotX, y + (isStory ? 36 : 23), 1.1, 'left');
  ctx.fillStyle = '#fbbf24';
  drawTrackedText(ctx, '— BRENT CRUDE ($/BBL)', plotX + plotW, y + (isStory ? 36 : 23), 1.0, 'right');

  // Subtle horizontal reference grid
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.07)';
  ctx.lineWidth = 1;
  for (const tick of [0, 10, 20]) {
    const ty = plotY + plotH - (tick / 24) * plotH;
    ctx.beginPath();
    ctx.moveTo(plotX, ty);
    ctx.lineTo(plotX + plotW, ty);
    ctx.stroke();
  }

  const slot = plotW / Math.max(days.length, 1);
  const brents = days.map((d) => d.brent).filter((v): v is number => v !== null && Number.isFinite(v));
  const bLo = brents.length ? Math.min(...brents) - 6 : 80;
  const bHi = brents.length ? Math.max(...brents) + 6 : 140;

  // Bars + annotations
  days.forEach((d, i) => {
    const cx = plotX + i * slot + slot / 2;
    const bw = Math.min(slot * 0.64, isStory ? 96 : 64);
    const bx = cx - bw / 2;
    const bh = Math.max(8, (d.transits / 24) * plotH);
    const by = plotY + plotH - bh;

    const isApr17 = d.date === '2026-04-17';
    const isApr18 = d.date === '2026-04-18';
    const isApr19 = d.date === '2026-04-19';

    if (isApr17) {
      ctx.save();
      ctx.strokeStyle = 'rgba(96, 165, 250, 0.55)';
      ctx.setLineDash([4, 4]);
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(cx, plotY + (isStory ? 28 : 18));
      ctx.lineTo(cx, plotY + plotH);
      ctx.stroke();
      ctx.restore();
      const pillWApprox = isStory ? 132 : 94;
      drawPillBadge(ctx, '"OPEN" CLAIM', cx - pillWApprox / 2, plotY + (isStory ? 12 : 8), {
        fontSize: isStory ? 11.5 : 8.5,
        accent: '#3b82f6',
        align: 'left',
        fill: 'rgba(8, 18, 34, 0.92)',
      });
    }

    const barGrad = ctx.createLinearGradient(0, by, 0, plotY + plotH);
    if (isApr18) {
      barGrad.addColorStop(0, '#facc15');
      barGrad.addColorStop(1, 'rgba(234, 179, 8, 0.35)');
    } else if (isApr19) {
      barGrad.addColorStop(0, '#fb7185');
      barGrad.addColorStop(1, 'rgba(239, 68, 68, 0.45)');
    } else if (isApr17) {
      barGrad.addColorStop(0, '#60a5fa');
      barGrad.addColorStop(1, 'rgba(59, 130, 246, 0.3)');
    } else {
      barGrad.addColorStop(0, 'rgba(148, 163, 184, 0.42)');
      barGrad.addColorStop(1, 'rgba(148, 163, 184, 0.14)');
    }
    roundedRectPath(ctx, bx, by, bw, bh, isStory ? 8 : 5);
    ctx.fillStyle = barGrad;
    ctx.fill();

    // Value above bar
    ctx.fillStyle = isApr18 ? '#fde047' : isApr19 ? '#fda4af' : '#e6efeb';
    ctx.font = `700 ${isStory ? 28 : 18}px ${FONT_MONO}`;
    ctx.textAlign = 'center';
    ctx.fillText(String(d.transits), cx, by - (isStory ? 14 : 9));

    // Date label below bar
    ctx.fillStyle = isApr18 || isApr19 ? '#ffffff' : '#80938b';
    ctx.font = `${isApr18 || isApr19 ? 600 : 500} ${isStory ? 16 : 11}px ${FONT_MONO}`;
    ctx.fillText(d.label.toUpperCase(), cx, plotY + plotH + (isStory ? 30 : 20));
  });
  ctx.textAlign = 'left';

  // Overlaid Brent crude price curve with crisp price callouts on key anchors
  const brentPts: Array<[number, number, number, string]> = [];
  days.forEach((d, i) => {
    if (d.brent !== null && Number.isFinite(d.brent)) {
      const cx = plotX + i * slot + slot / 2;
      const py = plotY + plotH * 0.14 + (1 - (d.brent - bLo) / (bHi - bLo || 1)) * (plotH * 0.44);
      brentPts.push([cx, py, d.brent, d.date]);
    }
  });
  if (brentPts.length >= 2) {
    ctx.save();
    ctx.strokeStyle = 'rgba(251, 191, 36, 0.85)';
    ctx.lineWidth = isStory ? 2.6 : 1.9;
    ctx.beginPath();
    brentPts.forEach(([cx, cy], idx) => {
      if (idx === 0) ctx.moveTo(cx, cy);
      else ctx.lineTo(cx, cy);
    });
    ctx.stroke();
    ctx.font = `600 ${isStory ? 14 : 10}px ${FONT_MONO}`;
    brentPts.forEach(([cx, cy, val, date], idx) => {
      ctx.fillStyle = '#fbbf24';
      ctx.beginPath();
      ctx.arc(cx, cy, isStory ? 4.8 : 3.4, 0, Math.PI * 2);
      ctx.fill();
      if (idx === 0 || date === '2026-04-17' || idx === brentPts.length - 1) {
        ctx.fillStyle = '#fde68a';
        const isDip = date === '2026-04-17';
        ctx.textAlign = idx === 0 || isDip ? 'left' : 'right';
        const lx = isDip ? cx + (isStory ? 12 : 8) : cx;
        const ly = isDip ? cy - (isStory ? 10 : 7) : cy - (isStory ? 14 : 9);
        ctx.fillText(`$${val.toFixed(0)}`, lx, ly);
      }
    });
    ctx.restore();
  }

  // Bottom 3 takeaway KPI pills
  const kpiY = y + chartH + (isStory ? 22 : 14);
  const kpiGap = isStory ? 18 : 12;
  const kw = (innerW - kpiGap * 2) / 3;
  const kpis: Array<{ label: string; value: string; sub: string; color: string }> = [
    { label: 'FEB BASELINE', value: '78.3/day', sub: 'Normal Hormuz flow', color: '#44ff88' },
    { label: 'APR 18 PEAK', value: '20 ships', sub: 'Brief opening surge', color: '#facc15' },
    { label: 'APR 19 COLLAPSE', value: '2 ships', sub: 'Back to near-closure', color: '#fb7185' },
  ];
  kpis.forEach((item, idx) => {
    const kx = pad + idx * (kw + kpiGap);
    drawGlassPanel(ctx, kx, kpiY, kw, kpiH, isStory ? 14 : 10);
    const kp = isStory ? 20 : 14;
    ctx.fillStyle = '#8fa39b';
    ctx.font = `600 ${isStory ? 12 : 9}px ${FONT_MONO}`;
    drawTrackedText(ctx, item.label, kx + kp, kpiY + (isStory ? 32 : 20), 0.9, 'left');
    ctx.fillStyle = item.color;
    drawFittedSingleLine(ctx, item.value, kx + kp, kpiY + (isStory ? 92 : 54), kw - kp * 2, 800, isStory ? 44 : 26, isStory ? 26 : 18, FONT_SANS);
    ctx.fillStyle = '#b9c9c2';
    drawFittedSingleLine(ctx, item.sub, kx + kp, kpiY + kpiH - (isStory ? 20 : 11), kw - kp * 2, 400, isStory ? 17 : 11, isStory ? 12 : 9, FONT_SANS);
  });
}

/** Evidence Card 2: The 2026 Attention Gap (1,227 sites vs ~25 headlines). */
function drawBlindspotPoster(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  pad: number,
  isStory: boolean,
  core: Wrapped2026Core,
): void {
  const pair = core.beat06.heroPair;
  const innerW = w - pad * 2;
  let y = isStory ? 156 : 96;

  drawPillBadge(ctx, 'WHAT YOU WATCHED · 2026 ATTENTION GAP', pad, y, {
    fontSize: isStory ? 14 : 10.5,
    accent: '#eab308',
    dot: true,
  });
  y += isStory ? 34 : 20;

  ctx.fillStyle = '#f8fbf9';
  y = drawFittedParagraph(
    ctx,
    'The loudest stories were not the heaviest.',
    pad,
    y,
    innerW,
    2,
    900,
    isStory ? 64 : 40,
    isStory ? 42 : 28,
    FONT_DISPLAY,
    1.14,
  ) + (isStory ? 10 : 4);

  ctx.fillStyle = '#d4e2dc';
  y = drawFittedParagraph(
    ctx,
    'Measured across 36.8 million archived 2026 English headlines — shown in separate units.',
    pad,
    y,
    innerW,
    2,
    400,
    isStory ? 25 : 16,
    isStory ? 18 : 12,
    FONT_SERIF,
    1.3,
    'italic',
  ) + (isStory ? 44 : 18);

  const drawContrastCard = (
    cx: number,
    cy: number,
    cw: number,
    ch: number,
    accent: string,
    eyebrow: string,
    bigNum: string,
    unit: string,
    title: string,
    rationale: string,
    meta: string,
    litCells: number,
  ): void => {
    drawGlassPanel(ctx, cx, cy, cw, ch, isStory ? 20 : 14, { accent, highlight: true });
    const px = isStory ? 34 : 24;
    const tx = cx + px;
    const tw = cw - px * 2;

    ctx.fillStyle = liftAccent(accent);
    ctx.font = `600 ${isStory ? 13 : 9.5}px ${FONT_MONO}`;
    drawTrackedText(ctx, eyebrow, tx, cy + (isStory ? 36 : 24), 1.1, 'left');

    ctx.fillStyle = '#ffffff';
    const titleBottom = drawFittedParagraph(ctx, title, tx, cy + (isStory ? 48 : 30), tw, 2, 700, isStory ? 29 : 19, isStory ? 20 : 13, FONT_SANS, 1.24);

    // Big sculpted figure + unit
    const numSize = isStory ? 92 : 56;
    const numY = titleBottom + Math.round(numSize * 0.96);
    ctx.fillStyle = liftAccent(accent);
    drawFittedSingleLine(ctx, bigNum, tx, numY, tw * 0.56, 800, numSize, isStory ? 54 : 36, FONT_SANS);

    ctx.font = `800 ${numSize}px ${FONT_SANS}`;
    const numW = Math.min(tw * 0.56, ctx.measureText(bigNum).width);
    ctx.fillStyle = '#e7efeb';
    drawFittedParagraph(ctx, unit, tx + numW + (isStory ? 20 : 14), numY - (isStory ? 58 : 36), tw - numW - (isStory ? 24 : 16), 2, 600, isStory ? 23 : 15, isStory ? 16 : 11, FONT_SANS, 1.24);

    // Concise verified rationale in editorial italic serif
    ctx.fillStyle = '#b9c9c2';
    const ratBottom = drawFittedParagraph(ctx, rationale, tx, numY + (isStory ? 12 : 8), tw, 2, 400, isStory ? 20 : 13.5, isStory ? 14 : 10.5, FONT_SERIF, 1.3, 'italic');

    // 100-cell (25×4) precision visual mass dot-matrix filling the lower band cleanly
    const cols = 25;
    const rows = 4;
    const metaY = cy + ch - (isStory ? 22 : 14);
    const gridTop = ratBottom + (isStory ? 18 : 12);
    const gridBot = metaY - (isStory ? 24 : 16);
    const gridH = Math.max(isStory ? 64 : 36, Math.min(isStory ? 104 : 62, gridBot - gridTop));
    const cGap = isStory ? 7 : 4.5;
    const rGap = isStory ? 7 : 4.5;
    const cellW = (tw - cGap * (cols - 1)) / cols;
    const cellH = (gridH - rGap * (rows - 1)) / rows;
    const startGridY = gridBot - gridH;
    let idx = 0;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const lit = idx < litCells;
        const bx = tx + c * (cellW + cGap);
        const by = startGridY + r * (cellH + rGap);
        roundedRectPath(ctx, bx, by, cellW, cellH, isStory ? 3.5 : 2);
        ctx.fillStyle = lit ? liftAccent(accent) : 'rgba(255, 255, 255, 0.065)';
        ctx.fill();
        idx++;
      }
    }

    ctx.fillStyle = '#8fa39b';
    drawFittedSingleLine(ctx, meta, tx, metaY, tw, 500, isStory ? 13 : 9.5, isStory ? 10.5 : 8, FONT_MONO);
  };

  if (isStory) {
    const ledgerH = 224;
    const ledgerGap = 24;
    const availH = h - 130 - ledgerH - ledgerGap - y;
    const cardH = Math.max(360, Math.floor((availH - 48) / 2));
    drawContrastCard(
      pad,
      y,
      innerW,
      cardH,
      '#eab308',
      'VIRAL ATTENTION · APRIL 2026',
      '1,227',
      'distinct news sites covering the story',
      pair.over.title,
      pair.over.rationale,
      'ARCHIVE COUNT: DISTINCT PUBLISHERS · 100 OF 100 REFERENCE CELLS',
      100,
    );

    const midY = y + cardH + 24;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)';
    ctx.beginPath();
    ctx.moveTo(pad, midY);
    ctx.lineTo(pad + innerW, midY);
    ctx.stroke();
    drawPillBadge(ctx, 'VERSUS', pad + innerW / 2 + 44, midY, {
      fontSize: 12,
      accent: '#94a3b8',
      align: 'right',
      fill: '#080e0c',
      border: 'rgba(255, 255, 255, 0.16)',
      textColor: '#cbd5e1',
    });

    drawContrastCard(
      pad,
      y + cardH + 48,
      innerW,
      cardH,
      '#ef4444',
      'HUMANITARIAN BLINDSPOT · SEPTEMBER 2026',
      '~25',
      'English headlines across 7 days',
      pair.under.title,
      pair.under.rationale,
      'ARCHIVE COUNT: 7-DAY ENGLISH HEADLINES (SEPARATE UNIT) · 2 OF 100 CELLS',
      2,
    );

    // Bottom secondary attention-gap ledger
    const ly = y + cardH * 2 + 48 + ledgerGap;
    drawGlassPanel(ctx, pad, ly, innerW, ledgerH, 18);
    const lpx = pad + 30;
    ctx.fillStyle = '#92a69d';
    ctx.font = `600 13px ${FONT_MONO}`;
    drawTrackedText(ctx, 'OTHER 2026 ATTENTION GAPS', lpx, ly + 36, 1.2, 'left');
    core.beat06.secondaryContrasts.slice(0, 2).forEach((sc, i) => {
      const rowY = ly + 78 + i * 74;
      if (i > 0) {
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
        ctx.beginPath();
        ctx.moveTo(lpx, rowY - 26);
        ctx.lineTo(pad + innerW - 30, rowY - 26);
        ctx.stroke();
      }
      const half = (innerW - 88) / 2;
      ctx.fillStyle = '#facc15';
      drawFittedSingleLine(ctx, sc.overLabel, lpx, rowY, half, 600, 19, 14, FONT_SANS);
      ctx.fillStyle = '#92a69d';
      drawFittedSingleLine(ctx, sc.overValue, lpx, rowY + 24, half, 500, 14.5, 11, FONT_MONO);

      const rx = lpx + half + 28;
      ctx.fillStyle = '#fb7185';
      drawFittedSingleLine(ctx, sc.underLabel, rx, rowY, half, 600, 19, 14, FONT_SANS);
      ctx.fillStyle = '#d4e2dc';
      drawFittedSingleLine(ctx, sc.underValue, rx, rowY + 24, half, 500, 14.5, 11, FONT_MONO);
    });
  } else {
    const gap = 20;
    const colW = (innerW - gap) / 2;
    const cardH = Math.max(210, h - 76 - y);
    drawContrastCard(
      pad,
      y,
      colW,
      cardH,
      '#eab308',
      'VIRAL ATTENTION · APRIL 2026',
      '1,227',
      'distinct news sites',
      pair.over.title,
      pair.over.rationale,
      'DISTINCT PUBLISHERS · 100 / 100 SCALE',
      100,
    );
    drawContrastCard(
      pad + colW + gap,
      y,
      colW,
      cardH,
      '#ef4444',
      'HUMANITARIAN BLINDSPOT · SEP 2026',
      '~25',
      'English headlines (7d)',
      pair.under.title,
      pair.under.rationale,
      '7-DAY HEADLINE COUNT (SEPARATE UNIT) · 2 / 100 SCALE',
      2,
    );
  }
}

/** Evidence Card 3: Beyond Gravity — Artemis II Lunar Flyby & Starship Orbit/Recovery. */
function drawArtemisPoster(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  pad: number,
  isStory: boolean,
): void {
  const accent = '#3b82f6';
  const innerW = w - pad * 2;
  let y = isStory ? 156 : 96;

  drawPillBadge(ctx, 'BEYOND GRAVITY · 2026 SPACE MILESTONES', pad, y, {
    fontSize: isStory ? 14 : 10.5,
    accent,
    dot: true,
  });
  y += isStory ? 34 : 20;

  ctx.fillStyle = '#f8fbf9';
  y = drawFittedParagraph(
    ctx,
    'Still, you left my gravity.',
    pad,
    y,
    innerW,
    2,
    900,
    isStory ? 68 : 42,
    isStory ? 44 : 28,
    FONT_DISPLAY,
    1.12,
  ) + (isStory ? 10 : 4);

  ctx.fillStyle = '#93c5fd';
  y = drawFittedParagraph(
    ctx,
    'Four astronauts circled the Moon, and Starship reached orbit and recovered both stages.',
    pad,
    y,
    innerW,
    2,
    400,
    isStory ? 31 : 19,
    isStory ? 21 : 14,
    FONT_SERIF,
    1.28,
    'italic',
  ) + (isStory ? 36 : 16);

  const footCardsH = isStory ? 152 : 84;
  const plateH = Math.max(isStory ? 580 : 210, h - (isStory ? 136 : 70) - footCardsH - (isStory ? 22 : 14) - y);
  const radius = isStory ? 20 : 14;

  // Deep-space orbital trajectory plate
  drawGlassPanel(ctx, pad, y, innerW, plateH, radius, {
    accent,
    highlight: true,
    fillTop: '#061124',
    fillBottom: '#020711',
  });

  ctx.save();
  roundedRectPath(ctx, pad, y, innerW, plateH, radius);
  ctx.clip();

  // Deterministic starfield
  let seed = 0x19722026;
  const starCount = isStory ? 140 : 90;
  for (let i = 0; i < starCount; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const sx = pad + ((seed >>> 16) / 65536) * innerW;
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const sy = y + ((seed >>> 16) / 65536) * plateH;
    const sr = (i % 7 === 0 ? 1.8 : 1.0) * (isStory ? 1.1 : 0.85);
    ctx.fillStyle = `rgba(219, 234, 254, ${0.18 + (i % 5) * 0.14})`;
    ctx.beginPath();
    ctx.arc(sx, sy, sr, 0, Math.PI * 2);
    ctx.fill();
  }

  // Earth atmospheric horizon arc in lower-left corner
  const earthX = pad + innerW * 0.08;
  const earthY = y + plateH + (isStory ? 110 : 72);
  const earthR = isStory ? 220 : 138;
  const atmo = ctx.createRadialGradient(earthX, earthY, earthR * 0.72, earthX, earthY, earthR * 1.48);
  atmo.addColorStop(0, 'rgba(68, 255, 136, 0.36)');
  atmo.addColorStop(0.45, 'rgba(59, 130, 246, 0.24)');
  atmo.addColorStop(1, 'rgba(2, 7, 17, 0)');
  ctx.fillStyle = atmo;
  ctx.beginPath();
  ctx.arc(earthX, earthY, earthR * 1.48, 0, Math.PI * 2);
  ctx.fill();

  const earthFill = ctx.createRadialGradient(earthX + earthR * 0.25, earthY - earthR * 0.45, 10, earthX, earthY, earthR);
  earthFill.addColorStop(0, '#1d4ed8');
  earthFill.addColorStop(0.6, '#0c234a');
  earthFill.addColorStop(1, '#040c1a');
  ctx.fillStyle = earthFill;
  ctx.beginPath();
  ctx.arc(earthX, earthY, earthR, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = 'rgba(125, 211, 252, 0.65)';
  ctx.lineWidth = isStory ? 2.5 : 1.8;
  ctx.stroke();

  // Lunar orbital reference ring
  const moonX = pad + innerW * 0.8;
  const moonY = y + plateH * 0.29;
  const moonR = isStory ? 54 : 32;
  ctx.strokeStyle = 'rgba(147, 197, 253, 0.16)';
  ctx.setLineDash([4, 6]);
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.arc(moonX, moonY, moonR * 1.9, 0, Math.PI * 2);
  ctx.stroke();
  ctx.setLineDash([]);

  // Outbound Trans-Lunar Injection glowing trajectory arc
  const startPt: [number, number] = [earthX + earthR * 0.46, earthY - earthR * 0.82];
  const loopFar: [number, number] = [moonX + moonR * 1.52, moonY - moonR * 0.55];

  ctx.save();
  ctx.strokeStyle = 'rgba(68, 255, 136, 0.22)';
  ctx.lineWidth = isStory ? 12 : 8;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(startPt[0], startPt[1]);
  ctx.bezierCurveTo(
    pad + innerW * 0.24,
    y + plateH * 0.18,
    moonX - moonR * 0.5,
    moonY - moonR * 1.9,
    loopFar[0],
    loopFar[1],
  );
  ctx.stroke();

  const arcGrad = ctx.createLinearGradient(startPt[0], startPt[1], loopFar[0], loopFar[1]);
  arcGrad.addColorStop(0, '#44ff88');
  arcGrad.addColorStop(0.55, '#38bdf8');
  arcGrad.addColorStop(1, '#93c5fd');
  ctx.strokeStyle = arcGrad;
  ctx.lineWidth = isStory ? 3.2 : 2.2;
  ctx.beginPath();
  ctx.moveTo(startPt[0], startPt[1]);
  ctx.bezierCurveTo(
    pad + innerW * 0.24,
    y + plateH * 0.18,
    moonX - moonR * 0.5,
    moonY - moonR * 1.9,
    loopFar[0],
    loopFar[1],
  );
  ctx.stroke();

  // Free-return dashed trajectory back to Earth
  ctx.strokeStyle = 'rgba(147, 197, 253, 0.58)';
  ctx.setLineDash([6, 6]);
  ctx.lineWidth = isStory ? 2 : 1.4;
  ctx.beginPath();
  ctx.moveTo(loopFar[0], loopFar[1]);
  ctx.bezierCurveTo(
    moonX + moonR * 1.2,
    moonY + moonR * 1.85,
    pad + innerW * 0.56,
    y + plateH * 0.72,
    startPt[0] + (isStory ? 38 : 24),
    startPt[1] + (isStory ? 22 : 14),
  );
  ctx.stroke();
  ctx.restore();

  // Shaded Moon sphere with sunlit crescent rim & subtle craters
  const moonHalo = ctx.createRadialGradient(moonX, moonY, moonR * 0.6, moonX, moonY, moonR * 2.1);
  moonHalo.addColorStop(0, 'rgba(203, 213, 225, 0.22)');
  moonHalo.addColorStop(1, 'rgba(2, 7, 17, 0)');
  ctx.fillStyle = moonHalo;
  ctx.beginPath();
  ctx.arc(moonX, moonY, moonR * 2.1, 0, Math.PI * 2);
  ctx.fill();

  const moonGrad = ctx.createRadialGradient(moonX - moonR * 0.35, moonY - moonR * 0.35, moonR * 0.1, moonX, moonY, moonR);
  moonGrad.addColorStop(0, '#f1f5f9');
  moonGrad.addColorStop(0.55, '#94a3b8');
  moonGrad.addColorStop(1, '#1e293b');
  ctx.fillStyle = moonGrad;
  ctx.beginPath();
  ctx.arc(moonX, moonY, moonR, 0, Math.PI * 2);
  ctx.fill();

  // Subtle lunar maria/craters
  ctx.fillStyle = 'rgba(30, 41, 59, 0.24)';
  for (const [ox, oy, cr] of [[-0.28, -0.1, 0.22], [0.16, 0.22, 0.18], [-0.08, 0.34, 0.14], [0.24, -0.24, 0.12]] as const) {
    ctx.beginPath();
    ctx.arc(moonX + moonR * ox, moonY + moonR * oy, moonR * cr, 0, Math.PI * 2);
    ctx.fill();
  }

  // Subtle flight-dynamics telemetry stamp in top-left of deep-space plate
  const stampFont = isStory ? 11.5 : 9;
  ctx.fillStyle = 'rgba(147, 197, 253, 0.52)';
  ctx.font = `500 ${stampFont}px ${FONT_MONO}`;
  drawTrackedText(ctx, 'FLIGHT PROFILE  ·  CISLUNAR FREE-RETURN TRAJECTORY', pad + (isStory ? 28 : 18), y + (isStory ? 34 : 22), 1.1, 'left');

  // Waypoint callouts (cleanly clear of trajectory curves)
  const wpFont = isStory ? 12.5 : 9.5;
  drawPillBadge(
    ctx,
    'LUNAR FLYBY · 4 CREW · APR 2026',
    isStory ? pad + innerW - 28 : moonX - moonR * 1.1,
    isStory ? moonY + moonR * 2.25 : moonY + moonR * 1.48,
    {
      fontSize: wpFont,
      accent: '#44ff88',
      align: 'right',
      dot: true,
      fill: 'rgba(4, 14, 24, 0.9)',
    },
  );
  drawPillBadge(ctx, 'EARTH DEPARTURE · APR 1', startPt[0] + (isStory ? 16 : 12), startPt[1] - (isStory ? 14 : 10), {
    fontSize: wpFont,
    accent: '#3b82f6',
    align: 'left',
    dot: true,
    fill: 'rgba(4, 14, 24, 0.9)',
  });

  ctx.restore();

  // Bottom 2 milestone telemetry cards
  const cardY = y + plateH + (isStory ? 22 : 14);
  const gap = isStory ? 18 : 14;
  const cw = (innerW - gap) / 2;
  const items: Array<{ eyebrow: string; title: string; detail: string; color: string }> = [
    {
      eyebrow: 'ARTEMIS II · APRIL 2026',
      title: '4 Astronauts Circled the Moon',
      detail: 'First crewed lunar flyby in over 50 years',
      color: '#44ff88',
    },
    {
      eyebrow: 'STARSHIP · SEP–DEC 2026',
      title: 'Orbit & Full Dual Recovery',
      detail: 'Reached orbital flight and recovered both stages',
      color: '#60a5fa',
    },
  ];
  items.forEach((item, idx) => {
    const cx = pad + idx * (cw + gap);
    drawGlassPanel(ctx, cx, cardY, cw, footCardsH, isStory ? 14 : 10);
    const kp = isStory ? 24 : 16;
    ctx.fillStyle = item.color;
    ctx.font = `600 ${isStory ? 12.5 : 9}px ${FONT_MONO}`;
    drawTrackedText(ctx, item.eyebrow, cx + kp, cardY + (isStory ? 34 : 21), 0.9, 'left');
    ctx.fillStyle = '#f8fbf9';
    drawFittedSingleLine(ctx, item.title, cx + kp, cardY + (isStory ? 84 : 49), cw - kp * 2, 700, isStory ? 28 : 17, isStory ? 18 : 12, FONT_SANS);
    ctx.fillStyle = '#9db2a9';
    drawFittedSingleLine(ctx, item.detail, cx + kp, cardY + footCardsH - (isStory ? 22 : 12), cw - kp * 2, 400, isStory ? 17 : 11.5, isStory ? 12 : 9, FONT_SANS);
  });
}

/** Draws month tick labels aligned to the exact first plotted sample of each month (never evenly spaced 0..11). */
function drawAlignedMonthAxis(
  ctx: CanvasRenderingContext2D,
  dates: readonly string[],
  plotX: number,
  plotW: number,
  y: number,
  isStory: boolean,
): void {
  const denom = Math.max(dates.length - 1, 1);
  ctx.save();
  ctx.fillStyle = '#73857e';
  ctx.font = `500 ${isStory ? 12.5 : 9}px ${FONT_MONO}`;
  let lastRight = -Infinity;
  const minGap = isStory ? 14 : 10;
  for (let m = 1; m <= 12; m++) {
    if (!isStory && m % 2 === 0 && m !== 12) continue;
    const prefix = `-${String(m).padStart(2, '0')}-`;
    const idx = dates.findIndex((d) => d.includes(prefix));
    if (idx < 0) continue;
    const label = (MONTHS_SHORT[m - 1] ?? '').toUpperCase();
    const lw = ctx.measureText(label).width;
    const rawX = plotX + (idx / denom) * plotW;
    const align: CanvasTextAlign = idx === 0 ? 'left' : rawX + lw / 2 > plotX + plotW ? 'right' : 'center';
    const x = align === 'right' ? Math.min(rawX, plotX + plotW) : rawX;
    const leftEdge = align === 'left' ? x : align === 'right' ? x - lw : x - lw / 2;
    if (leftEdge < lastRight + minGap) continue;
    ctx.textAlign = align;
    ctx.fillText(label, x, y);
    lastRight = leftEdge + lw;
  }
  ctx.restore();
}

/** Beat 01 Poster: 2026 In One Pulse (365-day headline curve + top topics breakdown). */
function drawPulsePoster(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  pad: number,
  isStory: boolean,
  core: Wrapped2026Core,
): void {
  const accent = '#44ff88';
  const innerW = w - pad * 2;
  let y = isStory ? 156 : 94;

  drawPillBadge(ctx, '01 · 2026 IN ONE PULSE', pad, y, {
    fontSize: isStory ? 14 : 10.5,
    accent,
    dot: true,
  });
  y += isStory ? 34 : 20;

  ctx.fillStyle = '#f8fbf9';
  y = drawFittedParagraph(
    ctx,
    'I kept score while you scrolled.',
    pad,
    y,
    innerW,
    2,
    900,
    isStory ? 66 : 42,
    isStory ? 44 : 28,
    FONT_DISPLAY,
    1.12,
  ) + (isStory ? 8 : 4);

  ctx.fillStyle = '#52ff94';
  y = drawFittedParagraph(
    ctx,
    '36.8 million headlines distilled into the 674 verified moments that shook the world.',
    pad,
    y,
    innerW,
    2,
    400,
    isStory ? 30 : 19,
    isStory ? 20 : 14,
    FONT_SERIF,
    1.26,
    'italic',
  ) + (isStory ? 32 : 16);

  const kpiH = isStory ? 154 : 84;
  const gap = isStory ? 22 : 14;
  const bodyBottom = h - (isStory ? 132 : 68) - kpiH - gap;
  const bodyH = Math.max(isStory ? 600 : 210, bodyBottom - y);

  // Helper: daily headline pulse curve panel
  const drawDailyPulsePanel = (px: number, py: number, pw: number, ph: number): void => {
    drawGlassPanel(ctx, px, py, pw, ph, isStory ? 18 : 14, { accent, highlight: true });
    const ix = px + (isStory ? 28 : 20);
    const iw = pw - (isStory ? 56 : 40);
    ctx.fillStyle = '#92a69d';
    ctx.font = `600 ${isStory ? 13.5 : 9.5}px ${FONT_MONO}`;
    drawTrackedText(ctx, '365-DAY GLOBAL HEADLINE PULSE', ix, py + (isStory ? 34 : 23), 1.0, 'left');

    const peak = core.beat01.peakNewsDay;
    drawPillBadge(ctx, `PEAK · ${formatDateShort(peak.date).toUpperCase()} (${fmtInt(peak.articles)})`, px + pw - (isStory ? 28 : 20), py + (isStory ? 30 : 20), {
      fontSize: isStory ? 11.5 : 8.5,
      accent,
      align: 'right',
    });

    const daily = core.beat01.dailyHeadlines;
    const vals = daily.map((d) => d[1]);
    const maxV = Math.max(...vals, 1);
    const plotTop = py + (isStory ? 64 : 42);
    const plotBot = py + ph - (isStory ? 44 : 28);
    const plotH = Math.max(40, plotBot - plotTop);

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.07)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(ix, plotBot + 0.5);
    ctx.lineTo(ix + iw, plotBot + 0.5);
    ctx.moveTo(ix, plotTop + plotH * 0.5);
    ctx.lineTo(ix + iw, plotTop + plotH * 0.5);
    ctx.stroke();

    if (daily.length >= 2) {
      const pts: Array<[number, number, string, number]> = daily.map(([date, v], idx) => [
        ix + (idx / (daily.length - 1)) * iw,
        plotBot - (v / maxV) * (plotH - 6),
        date,
        v,
      ]);

      const areaG = ctx.createLinearGradient(0, plotTop, 0, plotBot);
      areaG.addColorStop(0, 'rgba(68, 255, 136, 0.36)');
      areaG.addColorStop(0.7, 'rgba(45, 138, 110, 0.1)');
      areaG.addColorStop(1, 'rgba(45, 138, 110, 0)');
      ctx.beginPath();
      ctx.moveTo(pts[0]![0], plotBot);
      for (const [cx, cy] of pts) ctx.lineTo(cx, cy);
      ctx.lineTo(pts[pts.length - 1]![0], plotBot);
      ctx.closePath();
      ctx.fillStyle = areaG;
      ctx.fill();

      ctx.strokeStyle = '#52ff94';
      ctx.lineWidth = isStory ? 2.4 : 1.7;
      ctx.beginPath();
      pts.forEach(([cx, cy], idx) => {
        if (idx === 0) ctx.moveTo(cx, cy);
        else ctx.lineTo(cx, cy);
      });
      ctx.stroke();

      const peakPt = pts.find((p) => p[2] === peak.date) ?? pts[0]!;
      const glow = ctx.createRadialGradient(peakPt[0], peakPt[1], 1, peakPt[0], peakPt[1], isStory ? 18 : 12);
      glow.addColorStop(0, 'rgba(68, 255, 136, 0.6)');
      glow.addColorStop(1, 'rgba(68, 255, 136, 0)');
      ctx.fillStyle = glow;
      ctx.beginPath();
      ctx.arc(peakPt[0], peakPt[1], isStory ? 18 : 12, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(peakPt[0], peakPt[1], isStory ? 4 : 2.8, 0, Math.PI * 2);
      ctx.fill();
    }

    drawAlignedMonthAxis(ctx, daily.map((d) => d[0]), ix, iw, plotBot + (isStory ? 24 : 16), isStory);
  };

  // Helper: Top 6 verified topics panel
  const drawTopicsPanel = (px: number, py: number, pw: number, ph: number): void => {
    drawGlassPanel(ctx, px, py, pw, ph, isStory ? 18 : 14);
    const ix = px + (isStory ? 28 : 20);
    const iw = pw - (isStory ? 56 : 40);
    ctx.fillStyle = '#92a69d';
    ctx.font = `600 ${isStory ? 13.5 : 9.5}px ${FONT_MONO}`;
    drawTrackedText(ctx, 'TOP 2026 DOMAINS', ix, py + (isStory ? 34 : 23), 1.0, 'left');
    drawTrackedText(ctx, 'VERIFIED EVENTS', px + pw - (isStory ? 28 : 20), py + (isStory ? 34 : 23), 1.0, 'right');

    const topics = core.beat01.topics.slice(0, 6);
    const maxT = topics[0]?.total || 1;
    const startY = py + (isStory ? 74 : 48);
    const rowStep = (ph - (isStory ? 96 : 60)) / Math.max(topics.length, 1);
    const topicColors = ['#fb7185', '#fb923c', '#facc15', '#38bdf8', '#c084fc', '#44ff88'];
    topics.forEach((t, idx) => {
      const ry = startY + idx * rowStep;
      const col = topicColors[idx % topicColors.length]!;
      ctx.fillStyle = '#eef5f2';
      drawFittedSingleLine(ctx, t.name, ix, ry, iw - (isStory ? 76 : 46), 600, isStory ? 20 : 13, isStory ? 14 : 10, FONT_SANS);
      ctx.fillStyle = col;
      ctx.font = `600 ${isStory ? 18 : 12}px ${FONT_MONO}`;
      ctx.textAlign = 'right';
      ctx.fillText(String(t.total), ix + iw, ry);
      ctx.textAlign = 'left';

      const barH = isStory ? 8 : 5;
      roundedRectPath(ctx, ix, ry + (isStory ? 10 : 6), iw, barH, barH / 2);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.065)';
      ctx.fill();
      const fw = Math.max(12, Math.round((t.total / maxT) * iw));
      roundedRectPath(ctx, ix, ry + (isStory ? 10 : 6), fw, barH, barH / 2);
      ctx.fillStyle = col;
      ctx.fill();
    });
  };

  if (isStory) {
    const pulseH = Math.round(bodyH * 0.48);
    const topicsH = bodyH - pulseH - gap;
    drawDailyPulsePanel(pad, y, innerW, pulseH);
    drawTopicsPanel(pad, y + pulseH + gap, innerW, topicsH);
  } else {
    const leftW = Math.round(innerW * 0.56);
    const rightW = innerW - leftW - 18;
    drawDailyPulsePanel(pad, y, leftW, bodyH);
    drawTopicsPanel(pad + leftW + 18, y, rightW, bodyH);
  }

  // Bottom 3 KPI pills
  const kpiY = y + bodyH + gap;
  const kpiGap = isStory ? 18 : 12;
  const kw = (innerW - kpiGap * 2) / 3;
  const kpis = [
    { label: 'ARCHIVED HEADLINES', value: '36.8M', sub: `${fmtInt(core.meta.publishers)} global news sites`, color: '#52ff94' },
    { label: 'VERIFIED EVENTS', value: fmtInt(core.meta.verifiedEvents), sub: `${core.meta.majorEvents} major · ${core.meta.contextEvents} context`, color: '#f8fbf9' },
    { label: 'STRUCTURED RECORDS', value: fmtInt(core.meta.structuredRecords), sub: `${fmtInt(core.meta.geocodedRecords)} geolocated shocks`, color: '#38bdf8' },
  ];
  kpis.forEach((item, idx) => {
    const kx = pad + idx * (kw + kpiGap);
    drawGlassPanel(ctx, kx, kpiY, kw, kpiH, isStory ? 14 : 10);
    const kp = isStory ? 20 : 14;
    ctx.fillStyle = '#8fa39b';
    ctx.font = `600 ${isStory ? 12 : 9}px ${FONT_MONO}`;
    drawTrackedText(ctx, item.label, kx + kp, kpiY + (isStory ? 32 : 20), 0.9, 'left');
    ctx.fillStyle = item.color;
    drawFittedSingleLine(ctx, item.value, kx + kp, kpiY + (isStory ? 92 : 54), kw - kp * 2, 800, isStory ? 44 : 26, isStory ? 26 : 18, FONT_SANS);
    ctx.fillStyle = '#b9c9c2';
    drawFittedSingleLine(ctx, item.sub, kx + kp, kpiY + kpiH - (isStory ? 20 : 11), kw - kp * 2, 400, isStory ? 16.5 : 11, isStory ? 12 : 9, FONT_SANS);
  });
}

/** Beat 02 Poster: The Strait That Stopped (Full-year Hormuz transits + Brent crude dual curve). */
function drawHormuzPoster(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  pad: number,
  isStory: boolean,
  core: Wrapped2026Core,
): void {
  const accent = '#ef4444';
  const innerW = w - pad * 2;
  const hs = core.beat02.hormuzSummary;
  const bs = core.beat02.blackSea;
  const rs = core.beat02.redSea;
  let y = isStory ? 156 : 94;

  drawPillBadge(ctx, '02 · THE STRAIT THAT STOPPED', pad, y, {
    fontSize: isStory ? 14 : 10.5,
    accent,
    dot: true,
  });
  y += isStory ? 34 : 20;

  ctx.fillStyle = '#f8fbf9';
  y = drawFittedParagraph(
    ctx,
    'My narrowest oil route fell 95.9%.',
    pad,
    y,
    innerW,
    2,
    900,
    isStory ? 66 : 42,
    isStory ? 44 : 28,
    FONT_DISPLAY,
    1.12,
  ) + (isStory ? 8 : 4);

  ctx.fillStyle = '#fb7185';
  y = drawFittedParagraph(
    ctx,
    `Hormuz daily ships plunged ${hs.febMean.toFixed(0)} → ${hs.marMean.toFixed(0)}/day while Brent spiked to $${hs.brentPeak.toFixed(2)}/bbl.`,
    pad,
    y,
    innerW,
    2,
    400,
    isStory ? 30 : 19,
    isStory ? 20 : 14,
    FONT_SERIF,
    1.26,
    'italic',
  ) + (isStory ? 32 : 16);

  const kpiH = isStory ? 162 : 86;
  const gap = isStory ? 22 : 14;
  const chartH = Math.max(isStory ? 560 : 210, h - (isStory ? 132 : 68) - kpiH - gap - y);
  drawGlassPanel(ctx, pad, y, innerW, chartH, isStory ? 20 : 14, { accent, highlight: true });

  const cPadX = isStory ? 36 : 26;
  const plotX = pad + cPadX;
  const plotW = innerW - cPadX * 2;
  const plotTop = y + (isStory ? 72 : 44);
  const plotBot = y + chartH - (isStory ? 52 : 32);
  const plotH = Math.max(80, plotBot - plotTop);

  ctx.fillStyle = '#92a69d';
  ctx.font = `600 ${isStory ? 13.5 : 9.5}px ${FONT_MONO}`;
  drawTrackedText(ctx, 'HORMUZ DAILY SHIPS (AREA) · 2026', plotX, y + (isStory ? 36 : 23), 1.0, 'left');
  ctx.fillStyle = '#fbbf24';
  drawTrackedText(ctx, '— BRENT CRUDE ($/BBL)', plotX + plotW, y + (isStory ? 36 : 23), 1.0, 'right');

  // Subtle horizontal grid
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.07)';
  ctx.lineWidth = 1;
  for (const frac of [0, 0.33, 0.66, 1]) {
    const gy = plotTop + frac * plotH;
    ctx.beginPath();
    ctx.moveTo(plotX, gy);
    ctx.lineTo(plotX + plotW, gy);
    ctx.stroke();
  }

  const rows = core.beat02.hormuzDaily;
  const n = Math.max(rows.length - 1, 1);
  const shipVals = rows.map((r) => r[1]).filter((v): v is number => v !== null);
  const maxShips = Math.max(...shipVals, 100);
  const brentVals = rows.map((r) => r[2]).filter((v): v is number => v !== null);
  const minB = Math.min(...brentVals, 60) - 4;
  const maxB = Math.max(...brentVals, 140) + 6;

  // Ship transit area + glowing curve
  const shipPts: Array<[number, number]> = [];
  rows.forEach(([, ships], idx) => {
    if (ships !== null && Number.isFinite(ships)) {
      shipPts.push([plotX + (idx / n) * plotW, plotBot - (ships / maxShips) * (plotH - 8)]);
    }
  });
  if (shipPts.length >= 2) {
    const sg = ctx.createLinearGradient(0, plotTop, 0, plotBot);
    sg.addColorStop(0, 'rgba(244, 63, 94, 0.38)');
    sg.addColorStop(1, 'rgba(244, 63, 94, 0.02)');
    ctx.beginPath();
    ctx.moveTo(shipPts[0]![0], plotBot);
    for (const [cx, cy] of shipPts) ctx.lineTo(cx, cy);
    ctx.lineTo(shipPts[shipPts.length - 1]![0], plotBot);
    ctx.closePath();
    ctx.fillStyle = sg;
    ctx.fill();

    ctx.strokeStyle = '#fb7185';
    ctx.lineWidth = isStory ? 2.2 : 1.6;
    ctx.beginPath();
    shipPts.forEach(([cx, cy], idx) => {
      if (idx === 0) ctx.moveTo(cx, cy);
      else ctx.lineTo(cx, cy);
    });
    ctx.stroke();
  }

  // Overlaid Brent crude line
  const brentPts: Array<[number, number, string, number]> = [];
  rows.forEach(([date, , brent], idx) => {
    if (brent !== null && Number.isFinite(brent)) {
      const px = plotX + (idx / n) * plotW;
      const py = plotBot - ((brent - minB) / (maxB - minB || 1)) * (plotH - 12);
      brentPts.push([px, py, date, brent]);
    }
  });
  if (brentPts.length >= 2) {
    ctx.strokeStyle = '#fbbf24';
    ctx.lineWidth = isStory ? 2.6 : 1.9;
    ctx.beginPath();
    brentPts.forEach(([cx, cy], idx) => {
      if (idx === 0) ctx.moveTo(cx, cy);
      else ctx.lineTo(cx, cy);
    });
    ctx.stroke();

    const peakB = brentPts.reduce((best, p) => (p[3] > best[3] ? p : best), brentPts[0]!);
    ctx.fillStyle = '#fde047';
    ctx.beginPath();
    ctx.arc(peakB[0], peakB[1], isStory ? 5.5 : 4, 0, Math.PI * 2);
    ctx.fill();
    drawPillBadge(ctx, `BRENT PEAK $${peakB[3].toFixed(2)} · ${formatDateShort(peakB[2]).toUpperCase()}`, peakB[0] + (isStory ? 12 : 9), peakB[1] + (isStory ? 4 : 2), {
      fontSize: isStory ? 12 : 9,
      accent: '#eab308',
      align: 'left',
      fill: 'rgba(18, 14, 4, 0.92)',
    });
  }

  // Month ticks aligned to plotted dates
  drawAlignedMonthAxis(ctx, rows.map((r) => r[0]), plotX, plotW, plotBot + (isStory ? 26 : 18), isStory);

  // Bottom 3 chokepoint KPIs (including Suez caveat!)
  const suezRise = Math.round(((rs.suezNovMean - rs.suezJanMean) / Math.max(rs.suezJanMean, 1)) * 100);
  const kpiY = y + chartH + gap;
  const kpiGap = isStory ? 18 : 12;
  const kw = (innerW - kpiGap * 2) / 3;
  const kpis = [
    { label: 'STRAIT OF HORMUZ', value: `${hs.dropPct.toFixed(1)}%`, sub: `${hs.febMean.toFixed(0)} → ${hs.marMean.toFixed(0)} ships/day (Feb–Mar)`, color: '#fb7185' },
    { label: 'BLACK SEA · BOSPORUS', value: `${bs.bosporusDropPct.toFixed(1)}%`, sub: `Kerch fell ${bs.kerchMarMean.toFixed(0)} → 0/day`, color: '#fbbf24' },
    { label: 'SUEZ CANAL (ACTUAL)', value: `+${suezRise}%`, sub: `Rose ${rs.suezJanMean.toFixed(0)} → ${rs.suezNovMean.toFixed(0)}/day (never fell)`, color: '#52ff94' },
  ];
  kpis.forEach((item, idx) => {
    const kx = pad + idx * (kw + kpiGap);
    drawGlassPanel(ctx, kx, kpiY, kw, kpiH, isStory ? 14 : 10);
    const kp = isStory ? 20 : 14;
    ctx.fillStyle = '#8fa39b';
    ctx.font = `600 ${isStory ? 12 : 9}px ${FONT_MONO}`;
    drawTrackedText(ctx, item.label, kx + kp, kpiY + (isStory ? 32 : 20), 0.9, 'left');
    ctx.fillStyle = item.color;
    drawFittedSingleLine(ctx, item.value, kx + kp, kpiY + (isStory ? 94 : 54), kw - kp * 2, 800, isStory ? 44 : 26, isStory ? 26 : 18, FONT_SANS);
    ctx.fillStyle = '#b9c9c2';
    drawFittedSingleLine(ctx, item.sub, kx + kp, kpiY + kpiH - (isStory ? 20 : 11), kw - kp * 2, 400, isStory ? 16 : 11, isStory ? 11.5 : 8.5, FONT_SANS);
  });
}

/** Beat 04 Poster: When Earth Pushed Back (Global hazard map + anchor shocks + ERA5 warming bars). */
function drawHazardsPoster(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  pad: number,
  isStory: boolean,
  core: Wrapped2026Core,
  landGeo: GeoPermissibleObjects | null,
): void {
  const accent = '#f97316';
  const innerW = w - pad * 2;
  const counts = core.beat04.counts;
  const aug = core.beat04.augPeak;
  let y = isStory ? 156 : 94;

  drawPillBadge(ctx, '04 · WHEN EARTH PUSHED BACK', pad, y, {
    fontSize: isStory ? 14 : 10.5,
    accent,
    dot: true,
  });
  y += isStory ? 34 : 20;

  ctx.fillStyle = '#f8fbf9';
  y = drawFittedParagraph(
    ctx,
    'Before borders moved, the ground did.',
    pad,
    y,
    innerW,
    2,
    900,
    isStory ? 64 : 40,
    isStory ? 42 : 28,
    FONT_DISPLAY,
    1.12,
  ) + (isStory ? 8 : 4);

  ctx.fillStyle = '#fb923c';
  y = drawFittedParagraph(
    ctx,
    `Quakes, floods, fires, and Ebola claimed thousands — and August tied the hottest month on record (+${aug.era5AnoC.toFixed(2)}°C).`,
    pad,
    y,
    innerW,
    2,
    400,
    isStory ? 28 : 18,
    isStory ? 19 : 13,
    FONT_SERIF,
    1.26,
    'italic',
  ) + (isStory ? 30 : 14);

  const kpiH = isStory ? 152 : 84;
  const gap = isStory ? 20 : 14;
  const bodyH = Math.max(isStory ? 560 : 210, h - (isStory ? 132 : 68) - kpiH - gap - y);

  // Global Hazard Map Plate
  const drawHazardMapPlate = (mx: number, my: number, mw: number, mh: number): void => {
    const r = isStory ? 18 : 14;
    drawGlassPanel(ctx, mx, my, mw, mh, r, { accent, highlight: true, fillTop: '#071412', fillBottom: '#030807' });
    ctx.save();
    roundedRectPath(ctx, mx, my, mw, mh, r);
    ctx.clip();
    if (landGeo) {
      const proj = geoNaturalEarth1().fitExtent([[mx + 14, my + 16], [mx + mw - 14, my + mh - 14]], landGeo);
      const path = geoPath(proj, ctx);
      ctx.beginPath();
      path(geoGraticule10());
      ctx.strokeStyle = 'rgba(251, 146, 60, 0.08)';
      ctx.lineWidth = 0.8;
      ctx.stroke();

      ctx.beginPath();
      path(landGeo);
      ctx.fillStyle = '#0e1d18';
      ctx.fill();
      ctx.strokeStyle = 'rgba(110, 170, 146, 0.34)';
      ctx.lineWidth = 0.9;
      ctx.stroke();

      const pts = core.beat04.packedPoints;
      const s = isStory ? 1.25 : 0.88;
      for (let i = 0; i < pts.length; i += 4) {
        const lat = (pts[i] ?? 0) / 10;
        const lon = (pts[i + 1] ?? 0) / 10;
        const code = pts[i + 3] ?? 0;
        const p = proj([lon, lat]);
        if (!p) continue;
        if (code < 100) {
          const mag = code / 10;
          if (mag >= 7.0) {
            ctx.fillStyle = 'rgba(56, 189, 248, 0.28)';
            ctx.beginPath();
            ctx.arc(p[0], p[1], 7 * s, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = '#38bdf8';
            ctx.beginPath();
            ctx.arc(p[0], p[1], 2.5 * s, 0, Math.PI * 2);
            ctx.fill();
          } else if (mag >= 5.5) {
            ctx.fillStyle = 'rgba(56, 189, 248, 0.42)';
            ctx.fillRect(p[0] - 1, p[1] - 1, 2 * s, 2 * s);
          }
        } else if (code === 200) {
          ctx.fillStyle = 'rgba(251, 146, 60, 0.34)';
          ctx.fillRect(p[0] - 0.9, p[1] - 0.9, 1.8 * s, 1.8 * s);
        } else {
          ctx.fillStyle = 'rgba(250, 204, 21, 0.42)';
          ctx.fillRect(p[0] - 1, p[1] - 1, 2 * s, 2 * s);
        }
      }

      // Highlighted anchor disaster beacons
      for (const a of core.beat04.anchors) {
        const p = proj([a.lon, a.lat]);
        if (!p) continue;
        const col = a.kind === 'flood' ? '#38bdf8' : a.kind === 'fire' ? '#fb923c' : '#fb7185';
        ctx.fillStyle = hexToRgba(col, 0.26);
        ctx.beginPath();
        ctx.arc(p[0], p[1], 11 * s, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = col;
        ctx.beginPath();
        ctx.arc(p[0], p[1], 4 * s, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1;
        ctx.stroke();
      }
    }
    ctx.restore();
    drawPillBadge(ctx, 'MAPPED 2026 HAZARDS', mx + mw - (isStory ? 18 : 12), my + (isStory ? 24 : 18), {
      fontSize: isStory ? 11.5 : 8.5,
      accent,
      align: 'right',
      fill: 'rgba(6, 12, 10, 0.84)',
    });
  };

  // ERA5 Temperature Anomaly + Major Shock Anchors Panel
  const drawThermalAndAnchors = (px: number, py: number, pw: number, ph: number): void => {
    drawGlassPanel(ctx, px, py, pw, ph, isStory ? 18 : 14);
    const ix = px + (isStory ? 26 : 18);
    const iw = pw - (isStory ? 52 : 36);
    ctx.fillStyle = '#92a69d';
    ctx.font = `600 ${isStory ? 13 : 9.5}px ${FONT_MONO}`;
    drawTrackedText(ctx, 'MAJOR 2026 SHOCKS & MONTHLY WARMING', ix, py + (isStory ? 34 : 23), 0.9, 'left');

    // Top half: 4 anchor disasters in 2x2 grid
    const anchors = core.beat04.anchors.slice(0, 4);
    const aGap = isStory ? 12 : 8;
    const aW = (iw - aGap) / 2;
    const aRowH = isStory ? 66 : 42;
    const aTop = py + (isStory ? 54 : 34);
    anchors.forEach((a, idx) => {
      const col = idx % 2;
      const row = Math.floor(idx / 2);
      const ax = ix + col * (aW + aGap);
      const ay = aTop + row * (aRowH + aGap);
      roundedRectPath(ctx, ax, ay, aW, aRowH, 8);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.035)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.07)';
      ctx.stroke();
      const tint = a.kind === 'flood' ? '#38bdf8' : a.kind === 'fire' ? '#fb923c' : '#fb7185';
      ctx.fillStyle = tint;
      drawFittedSingleLine(ctx, a.short, ax + 10, ay + (isStory ? 28 : 18), aW - 20, 700, isStory ? 19 : 12.5, isStory ? 13 : 9.5, FONT_SANS);
      ctx.fillStyle = '#b9c9c2';
      drawFittedSingleLine(ctx, a.toll, ax + 10, ay + aRowH - (isStory ? 12 : 7), aW - 20, 500, isStory ? 13 : 9.5, isStory ? 10 : 8, FONT_MONO);
    });

    // Bottom half: 12-month ERA5 temperature anomaly bars
    const barsTop = aTop + aRowH * 2 + aGap + (isStory ? 34 : 20);
    const barsBot = py + ph - (isStory ? 32 : 20);
    const barsH = Math.max(36, barsBot - barsTop);
    ctx.fillStyle = '#8fa39b';
    ctx.font = `600 ${isStory ? 11.5 : 8.5}px ${FONT_MONO}`;
    drawTrackedText(ctx, 'GLOBAL TEMPERATURE ANOMALY (°C ABOVE BASELINE)', ix, barsTop - (isStory ? 10 : 6), 0.7, 'left');

    const era5 = core.beat04.era5AnomalyMonthly;
    const maxA = Math.max(...era5, 1.2);
    const bGap = isStory ? 8 : 5;
    const bW = (iw - bGap * 11) / 12;
    era5.forEach((v, idx) => {
      const bh = Math.max(4, Math.round((v / maxA) * barsH));
      const bx = ix + idx * (bW + bGap);
      const by = barsBot - bh;
      const isAug = idx === 7;
      const g = ctx.createLinearGradient(0, by, 0, barsBot);
      if (isAug) {
        g.addColorStop(0, '#fb7185');
        g.addColorStop(1, 'rgba(244, 63, 94, 0.4)');
      } else {
        g.addColorStop(0, 'rgba(251, 146, 60, 0.72)');
        g.addColorStop(1, 'rgba(251, 146, 60, 0.18)');
      }
      roundedRectPath(ctx, bx, by, bW, bh, 3);
      ctx.fillStyle = g;
      ctx.fill();
      ctx.fillStyle = isAug ? '#ffffff' : '#73857e';
      ctx.font = `${isAug ? 600 : 500} ${isStory ? 11.5 : 8.5}px ${FONT_MONO}`;
      ctx.textAlign = 'center';
      ctx.fillText((MONTHS_SHORT[idx] ?? 'J').slice(0, 1), bx + bW / 2, barsBot + (isStory ? 16 : 11));
    });
    ctx.textAlign = 'left';
  };

  if (isStory) {
    const mapH = Math.round(bodyH * 0.52);
    drawHazardMapPlate(pad, y, innerW, mapH);
    drawThermalAndAnchors(pad, y + mapH + gap, innerW, bodyH - mapH - gap);
  } else {
    const leftW = Math.round(innerW * 0.53);
    const rightW = innerW - leftW - 18;
    drawHazardMapPlate(pad, y, leftW, bodyH);
    drawThermalAndAnchors(pad + leftW + 18, y, rightW, bodyH);
  }

  // Bottom 3 KPI cards
  const kpiY = y + bodyH + gap;
  const kpiGap = isStory ? 18 : 12;
  const kw = (innerW - kpiGap * 2) / 3;
  const kpis = [
    { label: 'M5+ EARTHQUAKES', value: fmtInt(counts.usgs), sub: `${counts.usgsM7} major M7+ quakes`, color: '#38bdf8' },
    { label: 'FIRES, STORMS & FLOODS', value: fmtInt(counts.eonet), sub: `${counts.gdacs} severe global alerts`, color: '#fb923c' },
    { label: 'AUGUST 2026 PEAK', value: `${aug.era5MeanC.toFixed(2)}°C`, sub: `Tied Earth's warmest month`, color: '#fb7185' },
  ];
  kpis.forEach((item, idx) => {
    const kx = pad + idx * (kw + kpiGap);
    drawGlassPanel(ctx, kx, kpiY, kw, kpiH, isStory ? 14 : 10);
    const kp = isStory ? 20 : 14;
    ctx.fillStyle = '#8fa39b';
    ctx.font = `600 ${isStory ? 12 : 9}px ${FONT_MONO}`;
    drawTrackedText(ctx, item.label, kx + kp, kpiY + (isStory ? 32 : 20), 0.9, 'left');
    ctx.fillStyle = item.color;
    drawFittedSingleLine(ctx, item.value, kx + kp, kpiY + (isStory ? 92 : 54), kw - kp * 2, 800, isStory ? 44 : 26, isStory ? 26 : 18, FONT_SANS);
    ctx.fillStyle = '#b9c9c2';
    drawFittedSingleLine(ctx, item.sub, kx + kp, kpiY + kpiH - (isStory ? 20 : 11), kw - kp * 2, 400, isStory ? 16 : 11, isStory ? 11.5 : 8.5, FONT_SANS);
  });
}

/** Beat 05 Poster: The Human Cost (Global conflict map + top 5 fronts + UN midyear displacement). */
function drawConflictsPoster(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  pad: number,
  isStory: boolean,
  core: Wrapped2026Core,
  landGeo: GeoPermissibleObjects | null,
): void {
  const accent = '#f43f5e';
  const innerW = w - pad * 2;
  const b5 = core.beat05;
  let y = isStory ? 156 : 94;

  drawPillBadge(ctx, '05 · THE HUMAN COST', pad, y, {
    fontSize: isStory ? 14 : 10.5,
    accent,
    dot: true,
  });
  y += isStory ? 34 : 20;

  ctx.fillStyle = '#f8fbf9';
  y = drawFittedParagraph(
    ctx,
    'Conflicts stretched across every front.',
    pad,
    y,
    innerW,
    2,
    900,
    isStory ? 64 : 40,
    isStory ? 42 : 28,
    FONT_DISPLAY,
    1.12,
  ) + (isStory ? 8 : 4);

  ctx.fillStyle = '#fda4af';
  y = drawFittedParagraph(
    ctx,
    `${fmtInt(b5.ucdpTotalBestDeaths)} recorded conflict deaths (Jan–Nov) — while 64.9 million were displaced inside their own countries.`,
    pad,
    y,
    innerW,
    2,
    400,
    isStory ? 28 : 18,
    isStory ? 19 : 13,
    FONT_SERIF,
    1.26,
    'italic',
  ) + (isStory ? 30 : 14);

  const kpiH = isStory ? 152 : 84;
  const gap = isStory ? 20 : 14;
  const bodyH = Math.max(isStory ? 560 : 210, h - (isStory ? 132 : 68) - kpiH - gap - y);

  const drawConflictMapPlate = (mx: number, my: number, mw: number, mh: number): void => {
    const r = isStory ? 18 : 14;
    drawGlassPanel(ctx, mx, my, mw, mh, r, { accent, highlight: true, fillTop: '#12080a', fillBottom: '#060405' });
    ctx.save();
    roundedRectPath(ctx, mx, my, mw, mh, r);
    ctx.clip();
    if (landGeo) {
      const proj = geoNaturalEarth1().fitExtent([[mx + 14, my + 16], [mx + mw - 14, my + mh - 14]], landGeo);
      const path = geoPath(proj, ctx);
      ctx.beginPath();
      path(geoGraticule10());
      ctx.strokeStyle = 'rgba(244, 63, 94, 0.08)';
      ctx.lineWidth = 0.8;
      ctx.stroke();

      ctx.beginPath();
      path(landGeo);
      ctx.fillStyle = '#181113';
      ctx.fill();
      ctx.strokeStyle = 'rgba(180, 120, 130, 0.32)';
      ctx.lineWidth = 0.9;
      ctx.stroke();

      const s = isStory ? 1.3 : 0.92;
      const cells = b5.packedCells;
      for (let i = 0; i < cells.length; i += 4) {
        const lat = cells[i] ?? 0;
        const lon = cells[i + 1] ?? 0;
        const cnt = cells[i + 2] ?? 1;
        const deaths = cells[i + 3] ?? 0;
        const p = proj([lon, lat]);
        if (!p) continue;
        const weight = Math.log10(Math.max(1, deaths + cnt * 2));
        const rad = Math.max(2.6, Math.min(13, weight * 2.5)) * s;
        const peakAlpha = deaths >= 500 ? 0.62 : deaths >= 50 ? 0.4 : 0.24;
        const g = ctx.createRadialGradient(p[0], p[1], 0, p[0], p[1], rad);
        g.addColorStop(0, `rgba(244, 63, 94, ${peakAlpha})`);
        g.addColorStop(0.5, `rgba(251, 113, 133, ${peakAlpha * 0.4})`);
        g.addColorStop(1, 'rgba(244, 63, 94, 0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(p[0], p[1], rad, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.restore();
    drawPillBadge(ctx, `${fmtInt(b5.ucdpTotalEvents)} RECORDED ATTACKS · JAN–NOV`, mx + mw - (isStory ? 18 : 12), my + (isStory ? 24 : 18), {
      fontSize: isStory ? 11.5 : 8.5,
      accent,
      align: 'right',
      fill: 'rgba(14, 6, 8, 0.88)',
    });
  };

  const drawFrontsPanel = (px: number, py: number, pw: number, ph: number): void => {
    drawGlassPanel(ctx, px, py, pw, ph, isStory ? 18 : 14);
    const ix = px + (isStory ? 26 : 18);
    const iw = pw - (isStory ? 52 : 36);
    ctx.fillStyle = '#92a69d';
    ctx.font = `600 ${isStory ? 13 : 9.5}px ${FONT_MONO}`;
    drawTrackedText(ctx, 'HIGHEST RECORDED DEATH TOLLS', ix, py + (isStory ? 34 : 23), 0.9, 'left');
    drawTrackedText(ctx, 'JAN–NOV 2026', px + pw - (isStory ? 26 : 18), py + (isStory ? 34 : 23), 0.9, 'right');

    const top = b5.topCountries.slice(0, 5);
    const maxD = top[0]?.bestDeaths || 1;
    const startY = py + (isStory ? 78 : 50);
    const rowStep = (ph - (isStory ? 104 : 62)) / Math.max(top.length, 1);
    top.forEach((c, idx) => {
      const ry = startY + idx * rowStep;
      ctx.fillStyle = '#f8fbf9';
      drawFittedSingleLine(ctx, c.name, ix, ry, iw - (isStory ? 130 : 80), 600, isStory ? 21 : 13.5, isStory ? 15 : 10, FONT_SANS);
      ctx.fillStyle = idx === 0 ? '#fda4af' : '#fb7185';
      ctx.font = `600 ${isStory ? 19 : 12.5}px ${FONT_MONO}`;
      ctx.textAlign = 'right';
      ctx.fillText(fmtInt(c.bestDeaths), ix + iw, ry);
      ctx.textAlign = 'left';

      const bh = isStory ? 8 : 5;
      roundedRectPath(ctx, ix, ry + (isStory ? 11 : 6), iw, bh, bh / 2);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.065)';
      ctx.fill();
      const fw = Math.max(10, Math.round((c.bestDeaths / maxD) * iw));
      const bg = ctx.createLinearGradient(ix, 0, ix + fw, 0);
      bg.addColorStop(0, 'rgba(244, 63, 94, 0.5)');
      bg.addColorStop(1, '#fb7185');
      roundedRectPath(ctx, ix, ry + (isStory ? 11 : 6), fw, bh, bh / 2);
      ctx.fillStyle = bg;
      ctx.fill();
    });
  };

  if (isStory) {
    const mapH = Math.round(bodyH * 0.5);
    drawConflictMapPlate(pad, y, innerW, mapH);
    drawFrontsPanel(pad, y + mapH + gap, innerW, bodyH - mapH - gap);
  } else {
    const leftW = Math.round(innerW * 0.54);
    const rightW = innerW - leftW - 18;
    drawConflictMapPlate(pad, y, leftW, bodyH);
    drawFrontsPanel(pad + leftW + 18, y, rightW, bodyH);
  }

  // Bottom 3 solemn human-cost KPI cards
  const kpiY = y + bodyH + gap;
  const kpiGap = isStory ? 18 : 12;
  const kw = (innerW - kpiGap * 2) / 3;
  const idps = b5.unhcr.find((r) => r.key === 'unhcr:idps')?.value ?? 64_937_492;
  const refs = b5.unhcr.find((r) => r.key === 'unhcr:refugees')?.value ?? 28_505_014;
  const kpis = [
    { label: 'RECORDED DEATHS (JAN–NOV)', value: fmtInt(b5.ucdpTotalBestDeaths), sub: `Across ${fmtInt(b5.ucdpTotalEvents)} conflict events`, color: '#f8fbf9' },
    { label: 'INTERNALLY DISPLACED', value: `${(idps / 1e6).toFixed(1)}M`, sub: 'UN midyear snapshot (Jun 30)', color: '#fda4af' },
    { label: 'REFUGEES ABROAD', value: `${(refs / 1e6).toFixed(1)}M`, sub: 'UN midyear snapshot (Jun 30)', color: '#fbbf24' },
  ];
  kpis.forEach((item, idx) => {
    const kx = pad + idx * (kw + kpiGap);
    drawGlassPanel(ctx, kx, kpiY, kw, kpiH, isStory ? 14 : 10);
    const kp = isStory ? 20 : 14;
    ctx.fillStyle = '#8fa39b';
    ctx.font = `600 ${isStory ? 11.5 : 8.5}px ${FONT_MONO}`;
    drawTrackedText(ctx, item.label, kx + kp, kpiY + (isStory ? 32 : 20), 0.8, 'left');
    ctx.fillStyle = item.color;
    drawFittedSingleLine(ctx, item.value, kx + kp, kpiY + (isStory ? 92 : 54), kw - kp * 2, 800, isStory ? 44 : 26, isStory ? 26 : 18, FONT_SANS);
    ctx.fillStyle = '#b9c9c2';
    drawFittedSingleLine(ctx, item.sub, kx + kp, kpiY + kpiH - (isStory ? 20 : 11), kw - kp * 2, 400, isStory ? 16 : 11, isStory ? 11.5 : 8.5, FONT_SANS);
  });
}

/** Beat 07 Poster: Fear & Euphoria (S&P 500 daily curve + Gold $5k / Anthropic $81.3B / cloud ledger). */
function drawMarketsPoster(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  pad: number,
  isStory: boolean,
  core: Wrapped2026Core,
): void {
  const accent = '#eab308';
  const innerW = w - pad * 2;
  const b7 = core.beat07;
  let y = isStory ? 156 : 94;

  drawPillBadge(ctx, '07 · FEAR & EUPHORIA', pad, y, {
    fontSize: isStory ? 14 : 10.5,
    accent,
    dot: true,
  });
  y += isStory ? 34 : 20;

  ctx.fillStyle = '#f8fbf9';
  y = drawFittedParagraph(
    ctx,
    'When trust cracked, capital split in two.',
    pad,
    y,
    innerW,
    2,
    900,
    isStory ? 64 : 40,
    isStory ? 42 : 28,
    FONT_DISPLAY,
    1.12,
  ) + (isStory ? 8 : 4);

  ctx.fillStyle = '#facc15';
  y = drawFittedParagraph(
    ctx,
    'Gold crossed $5,000, AI raised $81.3 billion, and attacks hit the cloud beneath you.',
    pad,
    y,
    innerW,
    2,
    400,
    isStory ? 29 : 18.5,
    isStory ? 19 : 13.5,
    FONT_SERIF,
    1.26,
    'italic',
  ) + (isStory ? 30 : 14);

  const kpiH = isStory ? 152 : 84;
  const gap = isStory ? 20 : 14;
  const bodyH = Math.max(isStory ? 560 : 210, h - (isStory ? 132 : 68) - kpiH - gap - y);

  const drawSp500Panel = (px: number, py: number, pw: number, ph: number): void => {
    drawGlassPanel(ctx, px, py, pw, ph, isStory ? 18 : 14, { accent, highlight: true });
    const ix = px + (isStory ? 28 : 20);
    const iw = pw - (isStory ? 56 : 40);
    ctx.fillStyle = '#92a69d';
    ctx.font = `600 ${isStory ? 13.5 : 9.5}px ${FONT_MONO}`;
    drawTrackedText(ctx, 'S&P 500 DAILY CLOSE · 2026', ix, py + (isStory ? 34 : 23), 1.0, 'left');
    drawPillBadge(ctx, `NOV 5 SHOCK · ${b7.sp500Stats.nov5Pct.toFixed(1)}%`, px + pw - (isStory ? 28 : 20), py + (isStory ? 30 : 20), {
      fontSize: isStory ? 11.5 : 8.5,
      accent: '#ef4444',
      align: 'right',
    });

    const daily = b7.sp500Daily;
    const vals = daily.map((d) => d[1]);
    const lo = Math.min(...vals, 6300) - 120;
    const hi = Math.max(...vals, 7850) + 120;
    const plotTop = py + (isStory ? 66 : 42);
    const plotBot = py + ph - (isStory ? 44 : 28);
    const plotH = Math.max(48, plotBot - plotTop);

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.07)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(ix, plotBot + 0.5);
    ctx.lineTo(ix + iw, plotBot + 0.5);
    ctx.moveTo(ix, plotTop + plotH * 0.5);
    ctx.lineTo(ix + iw, plotTop + plotH * 0.5);
    ctx.stroke();

    if (daily.length >= 2) {
      const pts: Array<[number, number, string, number]> = daily.map(([date, v], idx) => [
        ix + (idx / (daily.length - 1)) * iw,
        plotBot - ((v - lo) / (hi - lo || 1)) * plotH,
        date,
        v,
      ]);

      const areaG = ctx.createLinearGradient(0, plotTop, 0, plotBot);
      areaG.addColorStop(0, 'rgba(234, 179, 8, 0.34)');
      areaG.addColorStop(1, 'rgba(234, 179, 8, 0)');
      ctx.beginPath();
      ctx.moveTo(pts[0]![0], plotBot);
      for (const [cx, cy] of pts) ctx.lineTo(cx, cy);
      ctx.lineTo(pts[pts.length - 1]![0], plotBot);
      ctx.closePath();
      ctx.fillStyle = areaG;
      ctx.fill();

      ctx.strokeStyle = '#facc15';
      ctx.lineWidth = isStory ? 2.6 : 1.9;
      ctx.beginPath();
      pts.forEach(([cx, cy], idx) => {
        if (idx === 0) ctx.moveTo(cx, cy);
        else ctx.lineTo(cx, cy);
      });
      ctx.stroke();

      // Highlight High & Nov 5 shock
      const hiPt = pts.reduce((a, b) => (b[3] > a[3] ? b : a), pts[0]!);
      ctx.fillStyle = '#52ff94';
      ctx.beginPath();
      ctx.arc(hiPt[0], hiPt[1], isStory ? 5 : 3.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.font = `600 ${isStory ? 13 : 9.5}px ${FONT_MONO}`;
      ctx.textAlign = 'right';
      ctx.fillText(`HIGH ${fmtInt(Math.round(hiPt[3]))}`, hiPt[0] - 8, hiPt[1] - 6);

      const nov5 = pts.find((p) => p[2] === '2026-11-05');
      if (nov5) {
        ctx.fillStyle = '#fb7185';
        ctx.beginPath();
        ctx.arc(nov5[0], nov5[1], isStory ? 5.5 : 4, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.textAlign = 'left';
    }

    drawAlignedMonthAxis(ctx, daily.map((d) => d[0]), ix, iw, plotBot + (isStory ? 24 : 16), isStory);
  };

  const drawInfraPanel = (px: number, py: number, pw: number, ph: number): void => {
    drawGlassPanel(ctx, px, py, pw, ph, isStory ? 18 : 14);
    const ix = px + (isStory ? 26 : 18);
    const iw = pw - (isStory ? 52 : 36);
    ctx.fillStyle = '#92a69d';
    ctx.font = `600 ${isStory ? 13 : 9.5}px ${FONT_MONO}`;
    drawTrackedText(ctx, 'DIGITAL & CLOUD SHOCK LEDGER', ix, py + (isStory ? 34 : 23), 0.9, 'left');

    const items = b7.infraLedger.slice(0, 4);
    const startY = py + (isStory ? 66 : 42);
    const rowStep = (ph - (isStory ? 84 : 52)) / Math.max(items.length, 1);
    items.forEach((item, idx) => {
      const ry = startY + idx * rowStep;
      if (idx > 0) {
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.07)';
        ctx.beginPath();
        ctx.moveTo(ix, ry - (isStory ? 14 : 8));
        ctx.lineTo(ix + iw, ry - (isStory ? 14 : 8));
        ctx.stroke();
      }
      ctx.fillStyle = '#facc15';
      ctx.font = `600 ${isStory ? 12.5 : 9}px ${FONT_MONO}`;
      drawTrackedText(ctx, `${formatDateShort(item.date).toUpperCase()}  ·  ${item.tag.toUpperCase()}`, ix, ry + (isStory ? 10 : 7), 0.8, 'left');
      ctx.fillStyle = '#eef5f2';
      drawFittedParagraph(ctx, item.headline, ix, ry + (isStory ? 18 : 11), iw, 2, 500, isStory ? 19 : 12.5, isStory ? 13.5 : 9.5, FONT_SANS, 1.26);
    });
  };

  if (isStory) {
    const spH = Math.round(bodyH * 0.46);
    drawSp500Panel(pad, y, innerW, spH);
    drawInfraPanel(pad, y + spH + gap, innerW, bodyH - spH - gap);
  } else {
    const leftW = Math.round(innerW * 0.55);
    const rightW = innerW - leftW - 18;
    drawSp500Panel(pad, y, leftW, bodyH);
    drawInfraPanel(pad + leftW + 18, y, rightW, bodyH);
  }

  // Bottom 3 macro KPI cards
  const kpiY = y + bodyH + gap;
  const kpiGap = isStory ? 18 : 12;
  const kw = (innerW - kpiGap * 2) / 3;
  const kpis = [
    { label: 'SAFE-HAVEN GOLD', value: '$5,000+', sub: 'Crossed record threshold in 2026', color: '#facc15' },
    { label: 'ANTHROPIC IPO', value: '$81.3B', sub: 'Record AI capital debut', color: '#52ff94' },
    { label: 'US 10Y TREASURY PEAK', value: `${b7.dgs10High.value.toFixed(2)}%`, sub: `Peak yield on ${formatDateShort(b7.dgs10High.date)}`, color: '#fb7185' },
  ];
  kpis.forEach((item, idx) => {
    const kx = pad + idx * (kw + kpiGap);
    drawGlassPanel(ctx, kx, kpiY, kw, kpiH, isStory ? 14 : 10);
    const kp = isStory ? 20 : 14;
    ctx.fillStyle = '#8fa39b';
    ctx.font = `600 ${isStory ? 12 : 9}px ${FONT_MONO}`;
    drawTrackedText(ctx, item.label, kx + kp, kpiY + (isStory ? 32 : 20), 0.9, 'left');
    ctx.fillStyle = item.color;
    drawFittedSingleLine(ctx, item.value, kx + kp, kpiY + (isStory ? 92 : 54), kw - kp * 2, 800, isStory ? 44 : 26, isStory ? 26 : 18, FONT_SANS);
    ctx.fillStyle = '#b9c9c2';
    drawFittedSingleLine(ctx, item.sub, kx + kp, kpiY + kpiH - (isStory ? 20 : 11), kw - kp * 2, 400, isStory ? 16 : 11, isStory ? 11.5 : 8.5, FONT_SANS);
  });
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
  const accentMap: Record<EvidenceCardKind, string> = {
    pulse: '#44ff88',
    hormuz: '#ef4444',
    decoy: '#ef4444',
    hazards: '#f97316',
    conflicts: '#f43f5e',
    blindspot: '#eab308',
    markets: '#eab308',
    artemis: '#3b82f6',
    receipt: arch.accent,
  };
  const accent = accentMap[kind];

  drawPosterBackdrop(ctx, w, h, accent, isStory, kind === 'artemis');

  const pad = isStory ? 56 : 38;

  // Editorial Masthead Header
  const headY = isStory ? 76 : 41;
  const dotR = isStory ? 5.5 : 3.8;
  ctx.fillStyle = 'rgba(68, 255, 136, 0.28)';
  ctx.beginPath();
  ctx.arc(pad + dotR, headY - (isStory ? 6 : 4), dotR * 2.1, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#44ff88';
  ctx.beginPath();
  ctx.arc(pad + dotR, headY - (isStory ? 6 : 4), dotR, 0, Math.PI * 2);
  ctx.fill();

  const brandFont = isStory ? 17.5 : 12.5;
  ctx.fillStyle = '#e7f5ee';
  ctx.font = `600 ${brandFont}px ${FONT_MONO}`;
  drawTrackedText(ctx, 'WORLDMONITOR · WORLD WRAPPED 2026', pad + dotR * 2 + (isStory ? 12 : 9), headY, brandFont * 0.1, 'left');

  const rightHeader = kind === 'receipt'
    ? (windowData.code === 'GLOBAL' ? 'THE WORLD, ONE YEAR' : 'ONE COUNTRY, ONE YEAR')
    : '2026 IN REVIEW';
  drawPillBadge(ctx, rightHeader, w - pad, headY - (isStory ? 6 : 4), {
    fontSize: isStory ? 13 : 9.5,
    accent,
    align: 'right',
    tracking: isStory ? 1.5 : 1.0,
  });

  // Subtle tapered header rule
  const ruleY = isStory ? 106 : 60;
  const ruleG = ctx.createLinearGradient(pad, ruleY, w - pad, ruleY);
  ruleG.addColorStop(0, 'rgba(255, 255, 255, 0.16)');
  ruleG.addColorStop(0.65, 'rgba(255, 255, 255, 0.08)');
  ruleG.addColorStop(1, 'rgba(255, 255, 255, 0.02)');
  ctx.strokeStyle = ruleG;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(pad, ruleY);
  ctx.lineTo(w - pad, ruleY);
  ctx.stroke();

  if (kind === 'receipt') {
    drawCountryPoster(ctx, w, h, pad, isStory, core, windowData, arch, landGeo);
  } else if (kind === 'pulse') {
    drawPulsePoster(ctx, w, h, pad, isStory, core);
  } else if (kind === 'hormuz') {
    drawHormuzPoster(ctx, w, h, pad, isStory, core);
  } else if (kind === 'decoy') {
    drawDecoyPoster(ctx, w, h, pad, isStory, core);
  } else if (kind === 'hazards') {
    drawHazardsPoster(ctx, w, h, pad, isStory, core, landGeo);
  } else if (kind === 'conflicts') {
    drawConflictsPoster(ctx, w, h, pad, isStory, core, landGeo);
  } else if (kind === 'blindspot') {
    drawBlindspotPoster(ctx, w, h, pad, isStory, core);
  } else if (kind === 'markets') {
    drawMarketsPoster(ctx, w, h, pad, isStory, core);
  } else {
    drawArtemisPoster(ctx, w, h, pad, isStory);
  }

  // Architectural Footer Band
  const footNote = kind === 'receipt'
    ? 'Conflict deaths Jan–Nov · ship calls to 27 Dec · oil to Oct · ranking dated 1 Jan 2027'
    : '36.8M headlines · 32,495 geolocated sensors · Conflicts Jan–Nov · UN midyear snapshot';
  const footRuleY = h - (isStory ? 106 : 48);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.1)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(pad, footRuleY);
  ctx.lineTo(w - pad, footRuleY);
  ctx.stroke();

  if (isStory) {
    ctx.fillStyle = '#7e9189';
    drawFittedSingleLine(ctx, footNote, pad, footRuleY + 28, w - pad * 2, 400, 14.5, 11.5, FONT_MONO);
    ctx.fillStyle = '#44ff88';
    ctx.font = `600 20px ${FONT_MONO}`;
    drawTrackedText(ctx, 'www.worldmonitor.app/wrapped-2026', pad, h - 42, 1.0, 'left');
    ctx.fillStyle = '#7e9189';
    ctx.font = `500 13.5px ${FONT_MONO}`;
    drawTrackedText(ctx, 'VERIFIED TELEMETRY', w - pad, h - 42, 1.4, 'right');
  } else {
    ctx.fillStyle = '#7e9189';
    drawFittedSingleLine(ctx, footNote, pad, h - 24, w - pad * 2 - 290, 400, 10.5, 8.5, FONT_MONO);
    ctx.fillStyle = '#44ff88';
    ctx.font = `600 12.5px ${FONT_MONO}`;
    drawTrackedText(ctx, 'www.worldmonitor.app/wrapped-2026', w - pad, h - 24, 0.6, 'right');
  }

  return canvas;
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
  await ensureCardFontsLoaded();
  const canvas = renderShareCardCanvas(opts);
  const blob = await canvasToPngBlob(canvas);
  const slug = opts.windowData.code.toLowerCase();
  const suffix = opts.format === '9:16' ? 'story-9x16' : 'card-16x9';
  const filename = opts.kind === 'receipt'
    ? `worldmonitor-world-wrapped-2026-receipt-${slug}-${suffix}.png`
    : `worldmonitor-world-wrapped-2026-${opts.kind}-${suffix}.png`;

  if (opts.preferNativeShare && typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
    const file = new File([blob], filename, { type: 'image/png' });
    if (typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({
          title: opts.kind === 'receipt'
            ? `WorldMonitor: World Wrapped 2026 — ${opts.windowData.name}`
            : `WorldMonitor: World Wrapped 2026`,
          text: opts.kind === 'receipt'
            ? 'My 2026 Country Card from WorldMonitor: World Wrapped 2026'
            : '2026 Telemetry Card from WorldMonitor: World Wrapped 2026',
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
  await ensureCardFontsLoaded();
  const kinds: EvidenceCardKind[] = ['decoy', 'blindspot', 'artemis', 'receipt'];
  const slug = opts.windowData.code.toLowerCase();
  const items = await Promise.all(
    kinds.map(async (kind) => {
      const canvas = renderShareCardCanvas({ ...opts, format: '9:16', kind });
      const blob = await canvasToPngBlob(canvas);
      const filename = `worldmonitor-world-wrapped-2026-${kind}-${slug}-story-9x16.png`;
      return { blob, filename };
    }),
  );

  if (opts.preferNativeShare && typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
    const files = items.map((item) => new File([item.blob], item.filename, { type: 'image/png' }));
    if (typeof navigator.canShare === 'function' && navigator.canShare({ files })) {
      try {
        await navigator.share({
          title: `WorldMonitor: World Wrapped 2026 — ${opts.windowData.name}`,
          text: 'Four 2026 story cards from WorldMonitor: World Wrapped 2026',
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
