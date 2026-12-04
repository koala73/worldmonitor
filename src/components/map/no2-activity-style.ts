import type { No2ActivityExclusion, No2ActivityRegionView, No2ActivityState } from '@/services/economic/no2-activity';
import { labelOr, type MapLabelTranslate } from './label-fallback';

const KEY = 'components.deckgl.no2';

// Green and red carry the reading; slate is a reading inside the dead band.
// Pending and excluded are both "no reading" and must read as such: a muted
// violet for a baseline still being fetched, a dark grey for a window the
// method refused, neither on the green-red axis.
export const NO2_ACTIVITY_COLORS: Record<No2ActivityState, [number, number, number]> = {
  strengthening: [34, 197, 94],
  weakening: [239, 68, 68],
  unchanged: [148, 163, 184],
  pending: [139, 92, 246],
  excluded: [71, 85, 105],
};

export const NO2_ACTIVITY_STATE_LABELS: Record<No2ActivityState, string> = {
  strengthening: 'Strengthening',
  weakening: 'Weakening',
  unchanged: 'Unchanged',
  pending: 'Baseline pending',
  excluded: 'No reading',
};

export const NO2_ACTIVITY_EXCLUSION_LABELS: Record<No2ActivityExclusion, string> = {
  request_failed: 'Source request failed',
  baseline_backfill_pending: 'Baseline backfill pending',
  insufficient_valid_days: 'Insufficient valid days',
  insufficient_baseline_years: 'Insufficient baseline years',
};

export const NO2_ACTIVITY_LEGEND: ReadonlyArray<{ state: No2ActivityState; label: string }> = (
  ['strengthening', 'weakening', 'unchanged', 'pending', 'excluded'] as const
).map((state) => ({ state, label: NO2_ACTIVITY_STATE_LABELS[state] }));

export function no2StateLabel(state: No2ActivityState, translate?: MapLabelTranslate): string {
  return labelOr(translate, `${KEY}.states.${state}`, NO2_ACTIVITY_STATE_LABELS[state]);
}

function no2ExclusionLabel(exclusion: No2ActivityExclusion, translate?: MapLabelTranslate): string {
  const key = exclusion.replace(/_(\w)/g, (_, c: string) => c.toUpperCase());
  return labelOr(translate, `${KEY}.exclusions.${key}`, NO2_ACTIVITY_EXCLUSION_LABELS[exclusion]);
}

export function no2ActivityFill(state: No2ActivityState, alpha: number): [number, number, number, number] {
  const [r, g, b] = NO2_ACTIVITY_COLORS[state];
  return [r, g, b, alpha];
}

export function formatNo2Change(changePercent: number | null, locale?: string): string {
  if (changePercent === null) return '';
  const sign = changePercent > 0 ? '+' : '';
  const value = locale
    ? changePercent.toLocaleString(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1, useGrouping: false })
    : changePercent.toFixed(1);
  return `${sign}${value}%`;
}

/** A `YYYY-MM-DD` window date in the UI locale, kept on its calendar day; ISO without a locale. */
function formatNo2WindowDate(date: string, locale?: string): string {
  if (!locale || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return date;
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return date;
  try {
    return parsed.toLocaleDateString(locale, { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric' });
  } catch {
    return date;
  }
}

/**
 * Hover card HTML. `text` must HTML-escape: the label and the credit are
 * upstream data.
 */
export function no2ActivityTooltip(
  region: No2ActivityRegionView,
  attribution: string,
  text: (value: unknown) => string,
  { translate, locale }: { translate?: MapLabelTranslate; locale?: string } = {},
): string {
  const [r, g, b] = NO2_ACTIVITY_COLORS[region.state];
  const say = (key: string, english: string, vars?: Record<string, string | number>) => labelOr(translate, `${KEY}.${key}`, english, vars);
  const reading = region.state === 'pending' || region.state === 'excluded'
    ? text(region.exclusion ? no2ExclusionLabel(region.exclusion, translate) : no2StateLabel('excluded', translate))
    : text(say('vsPriorYears', '{{state}} {{change}} vs prior years', {
      state: no2StateLabel(region.state, translate),
      change: formatNo2Change(region.changePercent, locale),
    }));
  const kind = region.kind === 'cluster' ? say('industrialCluster', 'Industrial cluster') : say('country', 'Country');
  return `<div class="deckgl-tooltip"><strong>${text(region.label)}</strong>`
    + `<br/><span style="opacity:.7">${text(say('kindLine', '{{kind}} · NO2 activity', { kind }))}</span>`
    + `<br/><span style="color:rgb(${r},${g},${b});font-weight:600">${reading}</span>`
    + `<br/>${text(say('window', '{{start}} to {{end}} · {{days}} valid days', { start: formatNo2WindowDate(region.windowStart, locale), end: formatNo2WindowDate(region.windowEnd, locale), days: region.validDays }))}`
    + `<br/><span style="opacity:.6">${text(attribution)}</span></div>`;
}
