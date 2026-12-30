import { getLocale } from '@/utils/ui-locale';
export interface DemographicsObservationLike {
  available: boolean;
  value: number;
  year: number;
  source: string;
  unit: string;
}

let cachedYearsLocale = '';
let cachedYearsFmt: Intl.NumberFormat | null = null;

function formatYears(value: number, locale: string): string {
  if (locale !== cachedYearsLocale || !cachedYearsFmt) {
    cachedYearsLocale = locale;
    cachedYearsFmt = new Intl.NumberFormat(locale, {
      maximumFractionDigits: 1,
      style: 'unit',
      unit: 'year',
      unitDisplay: 'long',
    });
  }
  return cachedYearsFmt.format(value);
}

function formatValue(value: number, unit: string): string {
  const locale = getLocale();
  if (unit === 'people') {
    return Math.round(value).toLocaleString(locale);
  }

  const formatted = value.toLocaleString(locale, { maximumFractionDigits: 1 });
  if (unit === 'percent') return `${formatted}%`;
  if (unit === 'years') {
    return formatYears(value, locale);
  }
  // A language-neutral ratio avoids leaking an English unit into localized panels.
  if (unit === 'people per million') return `${formatted} / 10⁶`;
  return unit ? `${formatted} ${unit}` : formatted;
}

export function formatDemographicsObservation(
  observation: DemographicsObservationLike | undefined,
  unavailableLabel: string,
): string {
  if (
    !observation?.available
    || !Number.isFinite(observation.value)
    || !Number.isInteger(observation.year)
    || observation.year <= 0
  ) {
    return unavailableLabel;
  }

  return `${formatValue(observation.value, observation.unit)} · ${observation.year}`;
}

export function summarizeDemographicsSources(
  observations: Array<DemographicsObservationLike | undefined>,
): string {
  return [...new Set(
    observations
      .filter((observation): observation is DemographicsObservationLike => Boolean(
        observation?.available && observation.source.trim(),
      ))
      .map((observation) => observation.source.trim()),
  )].join('; ');
}
