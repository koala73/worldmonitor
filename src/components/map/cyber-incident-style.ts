import type { CyberIncident, CyberIncidentKind } from '../../../shared/cyber-incidents';
import { labelOr, type MapLabelTranslate } from './label-fallback';

// Kept off the orange and yellow of the Cyber Threats indicator dots.
export const CYBER_INCIDENT_COLORS: Record<CyberIncidentKind, [number, number, number]> = {
  ransomware: [239, 68, 68],
  breach: [236, 72, 153],
  ddos: [56, 189, 248],
  intrusion: [167, 139, 250],
  other: [148, 163, 184],
};

const KIND_LABELS: Record<CyberIncidentKind, string> = {
  breach: 'Data breach',
  ransomware: 'Ransomware',
  ddos: 'DDoS attack',
  intrusion: 'Intrusion',
  other: 'Cyberattack',
};

export function cyberIncidentCssColor(kind: CyberIncidentKind): string {
  return `rgb(${CYBER_INCIDENT_COLORS[kind].join(',')})`;
}

export function cyberIncidentKindLabel(kind: CyberIncidentKind, translate?: MapLabelTranslate): string {
  return labelOr(translate, `popups.cyberIncident.kinds.${kind}`, KIND_LABELS[kind]);
}

const CYBER_REGION_NAMES = new Map<string, Intl.DisplayNames | null>();

export function cyberIncidentCountryName(code: string, languageTag: string): string {
  if (!CYBER_REGION_NAMES.has(languageTag)) {
    try {
      const names = new Intl.DisplayNames([languageTag], { type: 'region' });
      if (CYBER_REGION_NAMES.size < 32) CYBER_REGION_NAMES.set(languageTag, names);
      return names.of(code) ?? code;
    } catch {
      if (CYBER_REGION_NAMES.size < 32) CYBER_REGION_NAMES.set(languageTag, null);
      return code;
    }
  }
  try {
    return CYBER_REGION_NAMES.get(languageTag)?.of(code) ?? code;
  } catch {
    return code;
  }
}

export function cyberIncidentTitle(incident: Pick<CyberIncident, 'victim' | 'country'>, languageTag: string, translate?: MapLabelTranslate): string {
  return incident.victim ?? labelOr(translate, 'popups.cyberIncident.countryTitle', 'Reported cyberattacks in {{country}}', {
    country: cyberIncidentCountryName(incident.country, languageTag),
  });
}

/** Country-level markers first, so a named victim near the centroid draws on top and takes the click. */
export function orderCyberIncidentsForDrawing<T extends Pick<CyberIncident, 'victim' | 'lastReportedAt'>>(incidents: readonly T[]): T[] {
  return [...incidents].sort((a, b) => Number(a.victim !== null) - Number(b.victim !== null) || a.lastReportedAt - b.lastReportedAt);
}
