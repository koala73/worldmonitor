import type { HormuzBypassMarker } from '@/services/hormuz-monitor';
import { t } from '@/services/i18n';
import { escapeHtml } from '@/utils/sanitize';

export interface HormuzBypassPopupData extends HormuzBypassMarker {
  lastPoll?: string;
  stale?: boolean;
}

const MONITOR_SOURCE_URL = 'https://hormuz.data-tracking.net/';

function formatObservedUtc(iso?: string): string {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  return `${new Date(ms).toISOString().replace('T', ' ').slice(0, 16)} UTC`;
}

function stat(label: string, value: string): string {
  return `<div class="popup-stat"><span class="stat-label">${escapeHtml(label)}</span><span class="stat-value">${escapeHtml(value)}</span></div>`;
}

export function renderHormuzBypassPopup(marker: HormuzBypassPopupData): string {
  const isSts = marker.kind === 'sts';
  const kindLabel = isSts ? 'Gulf of Oman STS Transfer' : 'Fujairah Pipeline Bypass Loading';
  const badgeClass = marker.sanctioned ? 'critical' : (isSts ? 'elevated' : 'verified');
  const badgeText = marker.sanctioned ? 'SANCTIONED' : (isSts ? 'STS' : 'BYPASS');

  const barrelsText = Number.isFinite(marker.barrels) && marker.barrels > 0
    ? `${(marker.barrels / 1_000_000).toFixed(2)}M bbl`
    : 'Est. cargo n/a';
  const durationText = Number.isFinite(marker.durationHours) && marker.durationHours > 0
    ? `${marker.durationHours.toFixed(1)}h`
    : '';
  const sepText = isSts && Number.isFinite(marker.closestKm) && (marker.closestKm ?? 0) > 0
    ? `${Number(marker.closestKm).toFixed(2)} km`
    : '';
  const dwtText = !isSts && Number.isFinite(marker.dwt) && (marker.dwt ?? 0) > 0
    ? `${Math.round(Number(marker.dwt) / 1000)}k DWT`
    : '';
  const statusText = marker.status
    ? marker.status.replace(/[_-]+/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase())
    : (isSts ? 'Transfer' : 'Loading');
  const observedUtc = formatObservedUtc(marker.lastPoll);
  const observedText = observedUtc
    ? `${observedUtc}${marker.stale ? ' (stale)' : ''}`
    : (marker.stale ? 'Stale (refresh unavailable)' : '');
  const coordsText = Number.isFinite(marker.lat) && Number.isFinite(marker.lon)
    ? `${marker.lat.toFixed(2)}°, ${marker.lon.toFixed(2)}°`
    : '';

  const statsHtml = [
    stat('Status', statusText),
    stat('Est. Cargo', barrelsText),
    durationText ? stat('Duration', durationText) : '',
    sepText ? stat('Closest Sep.', sepText) : '',
    dwtText ? stat('Capacity', dwtText) : '',
    coordsText ? stat(t('popups.coordinates'), coordsText) : '',
    observedText ? stat('Observed', observedText) : '',
  ].filter(Boolean).join('');

  const subtitleText = [kindLabel, marker.subtitle].filter(Boolean).join(' · ');
  const sanctionNote = marker.sanctioned
    ? '<p class="popup-description"><strong>Sanctions match:</strong> Screened against WorldMonitor OFAC / US-CSL / SEMA entity index.</p>'
    : '';

  return `
    <div class="popup-header ais">
      <span class="popup-title" title="${escapeHtml(marker.title)}">${escapeHtml(marker.title)}</span>
      <span class="popup-badge ${badgeClass}">${badgeText}</span>
      <button class="popup-close" aria-label="${escapeHtml(t('common.close'))}">×</button>
    </div>
    <div class="popup-body">
      <div class="popup-subtitle">${escapeHtml(subtitleText)}</div>
      <div class="popup-stats">${statsHtml}</div>
      ${sanctionNote}
      <p class="popup-description">Source: <a class="popup-link" href="${MONITOR_SOURCE_URL}" target="_blank" rel="noopener noreferrer">Hormuz Ship Monitor</a> (CC BY 4.0)</p>
    </div>
  `;
}
