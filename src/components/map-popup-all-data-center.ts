import { getLocale, t } from '@/services/i18n';
import {
  OSM_ATTRIBUTION,
  OSM_COPYRIGHT_URL,
  PNNL_DATASET_URL,
  SP_REPRINT_NOTICE,
  osmElementUrl,
  type DataCenterPoint,
} from '@/services/all-data-centers';
import { escapeHtml } from '@/utils/sanitize';

const stat = (label: string, value: string): string =>
  `<div class="popup-stat"><span class="stat-label">${escapeHtml(label)}</span><span class="stat-value">${escapeHtml(value)}</span></div>`;

/** IT power in the app language's number format; sites under 1 MW in kW so small halls never read as 0 MW. */
export function formatDataCenterPower(mw: number): string {
  const locale = getLocale();
  if (mw < 1) return `${Math.max(1, Math.round(mw * 1000)).toLocaleString(locale)} kW`;
  return `${mw.toLocaleString(locale, { maximumFractionDigits: 1 })} MW`;
}

/**
 * Popup for a dot of the Data Centers layer. Name, operator and country are third-party text,
 * so every string goes through escapeHtml; the OSM link is built from a validated id.
 *
 * Credits: an OSM dot always shows the OpenStreetMap credit (ODbL). Any 451 Research value
 * (IT power, or the location of a 451-only dot) is followed by the S&P Global reprint notice and
 * the dataset link (CC BY 4.0).
 */
export function renderAllDataCenterPopup(dc: DataCenterPoint): string {
  const isOsm = dc.source === 'osm';
  const url = isOsm ? osmElementUrl(dc.id) : null;
  const title = dc.name || t(isOsm ? 'popups.allDataCenter.unnamed' : 'popups.allDataCenter.title');
  const showsFourFiveOne = !isOsm || dc.itPowerMW !== null;

  const stats = [
    dc.operator ? stat(t('popups.allDataCenter.operator'), dc.operator) : '',
    dc.country ? stat(t('popups.allDataCenter.country'), dc.country) : '',
    dc.itPowerMW !== null ? stat(t('popups.allDataCenter.itPower'), `${formatDataCenterPower(dc.itPowerMW)} (${t('popups.allDataCenter.powerSource')})`) : '',
  ].join('');

  const credits = [
    isOsm ? `<a href="${OSM_COPYRIGHT_URL}" target="_blank" rel="noopener noreferrer">${escapeHtml(OSM_ATTRIBUTION)}</a>` : '',
    showsFourFiveOne
      ? `${escapeHtml(SP_REPRINT_NOTICE)} <a href="${PNNL_DATASET_URL}" target="_blank" rel="noopener noreferrer">${escapeHtml(t('popups.allDataCenter.dataset'))}</a>`
      : '',
  ].filter(Boolean).map((line) => `<div class="popup-attribution">${line}</div>`).join('');

  return `
      <div class="popup-header datacenter">
        <span class="popup-title">🖥️ ${escapeHtml(title)}</span>
        <button class="popup-close" aria-label="${escapeHtml(t('common.close'))}">×</button>
      </div>
      <div class="popup-body">
        ${stats ? `<div class="popup-stats">${stats}</div>` : ''}
        <p class="popup-description">${escapeHtml(t(isOsm ? 'popups.allDataCenter.noteOsm' : 'popups.allDataCenter.note451'))}</p>
        ${url ? `<a href="${url}" target="_blank" rel="noopener noreferrer" class="popup-link">${escapeHtml(t('popups.allDataCenter.viewOnOsm'))} →</a>` : ''}
        ${credits}
      </div>
    `;
}
