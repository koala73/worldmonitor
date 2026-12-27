// The notice, coverage gaps and source credits shown with ship data on the map.
// MapContainer owns the element, so the 2D, globe and SVG renderers share it.
import { getChokepoint } from '@/config/chokepoint-registry';
import { t } from '@/services/i18n';
import { escapeHtml } from '@/utils/sanitize';
import type { MapLayers } from '@/types';
import {
  aisCreditsForSources,
  chokepointsWithoutAisCoverage,
  type AisCreditPart,
} from '../../shared/ais-source-notices';
import './ais-map-notice.css';

/** Layers that draw positions from the AIS feed. */
export function showsAisShips(layers: Pick<MapLayers, 'ais' | 'military'> & { liveTankers?: boolean }): boolean {
  return layers.ais === true || layers.military === true || layers.liveTankers === true;
}

function appendParts(parent: HTMLElement, parts: readonly AisCreditPart[]): void {
  for (const part of parts) {
    if (!part.href) {
      parent.append(part.text);
      continue;
    }
    const link = document.createElement('a');
    link.href = part.href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = part.text;
    parent.append(link);
  }
}

/** Fill `el` with the notice, then any coverage gap and credits for these feeds. */
export function fillAisMapNotice(el: HTMLElement, sources: readonly string[]): void {
  el.replaceChildren();

  const notice = document.createElement('p');
  notice.className = 'ais-map-notice-line';
  notice.textContent = t('components.map.aisNotice', {
    defaultValue: 'Ship positions may be incomplete or delayed. Not for navigation, safety or compliance.',
  });
  el.append(notice);

  const gapNames = chokepointsWithoutAisCoverage(sources)
    .map((id) => getChokepoint(id)?.displayName ?? id);
  if (gapNames.length > 0) {
    const gap = document.createElement('p');
    gap.className = 'ais-map-notice-gap';
    gap.textContent = t('components.map.aisNoCoverage', {
      names: gapNames.join(', '),
      // English first paint has only en.shell.json, and the raw-key healer
      // cannot restore an interpolated string.
      defaultValue: 'No AIS coverage: {{names}}',
    });
    el.append(gap);
  }

  for (const credit of aisCreditsForSources(sources)) {
    const details = document.createElement('details');
    details.className = 'ais-map-notice-credits';
    const summary = document.createElement('summary');
    summary.append(`${t('components.map.aisCredits', { defaultValue: 'Ship data:' })} `);
    appendParts(summary, credit.short);
    details.append(summary);
    const list = document.createElement('ul');
    for (const line of credit.full) {
      const item = document.createElement('li');
      appendParts(item, line);
      list.append(item);
    }
    details.append(list);
    el.append(details);
  }
}

/** One escaped credits line for a panel that shows AIS-derived figures; empty when none are owed. */
export function aisPanelCreditsHtml(sources: readonly string[] | undefined): string {
  const credits = aisCreditsForSources(sources);
  if (credits.length === 0) return '';
  const html = credits.map((credit) => credit.short.map((part) => (part.href
    ? `<a href="${escapeHtml(part.href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(part.text)}</a>`
    : escapeHtml(part.text))).join('')).join(' · ');
  return `<div class="ais-panel-credits">${escapeHtml(t('components.map.aisCredits', { defaultValue: 'Ship data:' }))} ${html}</div>`;
}
