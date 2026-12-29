// The notice, coverage gaps and source credits shown with ship data on the map.
// MapContainer owns the element, so the 2D, globe and SVG renderers share it.
import { getChokepoint } from '@/config/chokepoint-registry';
import { getCurrentLanguage, t } from '@/services/i18n';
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
  // Layer changes call this too; rebuilding would close open credits and drop focus.
  const key = `${getCurrentLanguage()}|${sources.join(',')}`;
  if (el.dataset.aisNoticeKey === key) return;
  const previousOpen = Array.from(el.querySelectorAll('details.ais-map-notice-credits')).some((d) => (d as HTMLDetailsElement).open);
  const hadFocusInDetails = el.querySelector('details.ais-map-notice-credits:focus-within') !== null
    || (typeof document !== 'undefined' && document.activeElement !== null && el.contains(document.activeElement));
  el.dataset.aisNoticeKey = key;
  el.replaceChildren();

  const notice = document.createElement('p');
  notice.className = 'ais-map-notice-line';
  notice.textContent = t('components.map.aisNotice');
  el.append(notice);

  const gapNames = chokepointsWithoutAisCoverage(sources)
    .map((id) => getChokepoint(id)?.displayName ?? id);
  if (gapNames.length > 0) {
    const gap = document.createElement('p');
    gap.className = 'ais-map-notice-gap';
    gap.textContent = t('components.map.aisNoCoverage', { names: gapNames.join(', ') });
    el.append(gap);
  }

  let firstSummary: HTMLElement | null = null;
  for (const credit of aisCreditsForSources(sources)) {
    const details = document.createElement('details');
    details.className = 'ais-map-notice-credits';
    if (previousOpen) details.open = true;
    const summary = document.createElement('summary');
    // Plain text, so a tap anywhere on the line opens the list; the links sit in the list.
    summary.textContent = `${t('components.map.aisCredits')} ${credit.short.map((part) => part.text).join('')}`;
    if (!firstSummary) firstSummary = summary;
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
  if (hadFocusInDetails && firstSummary) {
    firstSummary.focus();
  }
}

/** One escaped credits line for a panel that shows AIS-derived figures; empty when none are owed. */
export function aisPanelCreditsHtml(sources: readonly string[] | undefined): string {
  const credits = aisCreditsForSources(sources);
  if (credits.length === 0) return '';
  const html = credits.map((credit) => credit.short.map((part) => (part.href
    ? `<a href="${escapeHtml(part.href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(part.text)}</a>`
    : escapeHtml(part.text))).join('')).join(' · ');
  return `<div class="ais-panel-credits">${escapeHtml(t('components.map.aisCredits'))} ${html}</div>`;
}
