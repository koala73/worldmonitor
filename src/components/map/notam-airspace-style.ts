import type { NotamAirspaceKind, NotamAirspaceRestriction } from '@/services/notam-airspace';
import { labelOr, type MapLabelTranslate } from './label-fallback';

// Red for closures and no-go areas, warm tones for restrictions, cool tones
// for activity notices that do not by themselves bar entry.
export const NOTAM_AIRSPACE_COLORS: Record<NotamAirspaceKind, [number, number, number]> = {
  closure: [220, 38, 38],
  tfr: [239, 68, 68],
  prohibited: [190, 18, 60],
  restricted: [249, 115, 22],
  danger: [234, 179, 8],
  military: [168, 85, 247],
  reserved: [59, 130, 246],
  overflight: [14, 165, 233],
};

export const NOTAM_AIRSPACE_KIND_LABELS: Record<NotamAirspaceKind, string> = {
  closure: 'Airspace closed',
  tfr: 'Temporary flight restriction',
  prohibited: 'Prohibited area',
  restricted: 'Restricted area',
  danger: 'Danger area',
  military: 'Military operating area',
  reserved: 'Airspace reservation',
  overflight: 'Overflight restriction',
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const KEY = 'components.deckgl.notam';

interface Phrasing {
  translate?: MapLabelTranslate;
  locale?: string;
}
const GROUND = /^(SFC|GND)$/;
const UNLIMITED = /^UNL$/;

interface Limit {
  feet: number;
  /** Measured from the ground below (AGL) rather than from sea level. */
  agl: boolean;
}

/**
 * One altitude limit as the feed spells it (SFC, FL250, 5000FT AMSL, 3000M AGL,
 * UNL): feet, 0 for the ground, Infinity for no ceiling; null when unreadable.
 */
function readLimit(value: string | undefined): Limit | null {
  if (!value) return null;
  const raw = value.split(/[\r\n]/)[0]!.trim().replace(/[).]+$/, '').toUpperCase();
  if (GROUND.test(raw)) return { feet: 0, agl: true };
  if (UNLIMITED.test(raw)) return { feet: Infinity, agl: false };
  const fl = /^FL\s*(\d{1,3})$/.exec(raw);
  if (fl) return { feet: Number(fl[1]) * 100, agl: false };
  const m = /^(\d+)\s*(FT|M)?\b(.*)$/.exec(raw);
  if (!m) return null;
  const agl = /\bAGL\b/.test(m[3]!);
  if (m[2] !== 'M') return { feet: Number(m[1]), agl };
  const feet = Number(m[1]) * 3.28084;
  const step = feet >= 1000 ? 100 : 10;
  return { feet: Math.round(feet / step) * step, agl };
}

/**
 * Plain altitude band. Heights above the ground say so; sea level is the
 * unmarked default. Limits on different references are never compared.
 */
function altitudeBand(lower: string | undefined, upper: string | undefined, { translate, locale = 'en-US' }: Phrasing): string {
  const lo = readLimit(lower);
  const hi = readLimit(upper);
  if (!lo || !hi || lo.feet === Infinity) return '';
  const say = (key: string, english: string, vars?: Record<string, string>) => labelOr(translate, `${KEY}.${key}`, english, vars);
  const num = (feet: number) => feet.toLocaleString(locale);
  const ft = ({ feet, agl }: Limit) => agl
    ? say('feetAboveGround', '{{value}} ft above ground', { value: num(feet) })
    : say('feet', '{{value}} ft', { value: num(feet) });
  if (hi.feet === Infinity) return lo.feet === 0 ? say('anyAltitude', 'Any altitude') : say('andHigher', '{{from}} and higher', { from: ft(lo) });
  if (lo.feet === 0) return hi.agl ? say('upTo', 'Up to {{to}}', { to: ft(hi) }) : say('groundTo', 'Ground to {{to}}', { to: ft(hi) });
  if (lo.agl !== hi.agl) return say('range', '{{from}} to {{to}}', { from: ft(lo), to: ft(hi) });
  if (hi.feet < lo.feet) return '';
  if (hi.feet === lo.feet) return say('at', 'At {{at}}', { at: ft(lo) });
  return say('range', '{{from}} to {{to}}', { from: num(lo.feet), to: ft(hi) });
}

function clock(ms: number): string {
  return `${new Date(ms).toISOString().slice(11, 16)} UTC`;
}

function day(ms: number, nowMs: number, locale: string | undefined): string {
  const d = new Date(ms);
  const sameYear = d.getUTCFullYear() === new Date(nowMs).getUTCFullYear();
  // English keeps the day-first aviation form ("8 Dec") the tooltip always used.
  if (locale && !/^en\b/.test(locale)) {
    return d.toLocaleDateString(locale, { day: 'numeric', month: 'short', timeZone: 'UTC', ...(sameYear ? {} : { year: 'numeric' }) });
  }
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}${sameYear ? '' : ` ${d.getUTCFullYear()}`}`;
}

function sameUtcDay(a: number, b: number): boolean {
  return new Date(a).toISOString().slice(0, 10) === new Date(b).toISOString().slice(0, 10);
}

function timing(row: NotamAirspaceRestriction, nowMs: number, { translate, locale }: Phrasing): string {
  const say = (key: string, english: string, vars?: Record<string, string>) => labelOr(translate, `${KEY}.${key}`, english, vars);
  if (row.upcoming && row.startsAt !== null) {
    return sameUtcDay(row.startsAt, nowMs)
      ? say('startsToday', 'Starts {{time}} today', { time: clock(row.startsAt) })
      : say('startsOn', 'Starts {{date}}, {{time}}', { date: day(row.startsAt, nowMs, locale), time: clock(row.startsAt) });
  }
  if (row.endsAt === null) return say('permanent', 'Permanent');
  const until = sameUtcDay(row.endsAt, nowMs) ? say('todayAt', '{{time}} today', { time: clock(row.endsAt) }) : day(row.endsAt, nowMs, locale);
  return row.schedule ? say('setTimesUntil', 'At set times until {{until}}', { until }) : say('until', 'Until {{until}}', { until });
}

/**
 * Tooltip HTML: what the area is, how high it reaches and until when. The
 * area itself is drawn on the map, so codes, coordinates and the raw NOTAM
 * text stay out. `text` must HTML-escape: every NOTAM field is upstream data.
 */
export function notamAirspaceTooltip(
  row: NotamAirspaceRestriction,
  text: (value: unknown) => string,
  nowMs = Date.now(),
  phrasing: Phrasing = {},
): string {
  const [r, g, b] = NOTAM_AIRSPACE_COLORS[row.kind] ?? [239, 68, 68];
  const band = altitudeBand(row.lower, row.upper, phrasing);
  const kind = NOTAM_AIRSPACE_KIND_LABELS[row.kind];
  const kindLabel = kind ? labelOr(phrasing.translate, `${KEY}.kinds.${row.kind}`, kind) : 'NOTAM';
  return `<div class="deckgl-tooltip"><strong style="color:rgb(${r},${g},${b});">&#9888; ${text(kindLabel)}</strong>`
    + (band ? `<br/>${text(band)}` : '')
    + `<br/>${text(timing(row, nowMs, phrasing))}`
    + `<br/><span style="opacity:.6">FAA NOTAM ${text(row.number)}</span></div>`;
}
