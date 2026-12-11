import { getCurrentLanguageTag, getLocale, t } from '@/services/i18n';
import { escapeHtml, sanitizeUrl } from '@/utils/sanitize';
import type { CyberIncident } from '../../shared/cyber-incidents';
import { cyberIncidentCountryName, cyberIncidentCssColor, cyberIncidentKindLabel, cyberIncidentTitle } from './map/cyber-incident-style';

/**
 * Popup body for one Cyber Incidents marker. Victim names, publishers and
 * headlines come from news feeds through a language model, so every one is
 * escaped and every link goes through sanitizeUrl.
 */
export function renderCyberIncidentPopup(incident: CyberIncident): string {
  const lang = getCurrentLanguageTag();
  const date = (ms: number, year = true): string =>
    new Date(ms).toLocaleDateString(getLocale(), { ...(year ? { year: 'numeric' as const } : {}), month: 'short', day: 'numeric' });
  const stat = (label: string, value: string): string =>
    `<div class="popup-stat"><span class="stat-label">${escapeHtml(label)}</span><span class="stat-value">${escapeHtml(value)}</span></div>`;

  return `
    <div class="popup-header cyber-incident">
      <span class="popup-title">${escapeHtml(cyberIncidentTitle(incident, lang, t))}</span>
      <span class="popup-badge cyber-incident" style="--cyber-incident-kind:${cyberIncidentCssColor(incident.kind)}">${escapeHtml(cyberIncidentKindLabel(incident.kind, t))}</span>
      <button class="popup-close" aria-label="${escapeHtml(t('common.close'))}">×</button>
    </div>
    <div class="popup-body">
      <div class="popup-stats">
        ${stat(t('popups.country'), cyberIncidentCountryName(incident.country, lang))}
        ${stat(t('popups.cyberIncident.firstReported'), date(incident.firstReportedAt))}
        ${stat(t('popups.cyberIncident.lastReported'), date(incident.lastReportedAt))}
      </div>
      <p class="section-label">${escapeHtml(t('popups.cyberIncident.sources'))}</p>
      <div class="popup-news">
        ${incident.sources.map((source) => `
          <div class="popup-news-item">
            <span class="news-source">${escapeHtml([source.publisher, date(source.publishedAt, false)].filter(Boolean).join(' · '))}</span>
            <a href="${sanitizeUrl(source.link)}" target="_blank" rel="noopener noreferrer" class="news-title">${escapeHtml(source.title)}</a>
          </div>
        `).join('')}
      </div>
      ${incident.victim === null ? `<p class="popup-description">${escapeHtml(t('popups.cyberIncident.countryLevel'))}</p>` : ''}
      <p class="popup-description">${escapeHtml(t('popups.cyberIncident.method'))}</p>
    </div>
  `;
}
