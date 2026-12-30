import { t } from '@/services/i18n';
import type { ChokepointInfo, GetChokepointStatusResponse } from '@/generated/client/worldmonitor/supply_chain/v1/service_client';

// A strait no active feed covers withholds AIS on purpose; that is not an AIS outage.
function aisUp(cp: ChokepointInfo): boolean {
  return cp.aisSnapshotAvailable === true || cp.aisCoverageGap === true;
}

export function onlyNavigationWarningsMissing(rows: readonly ChokepointInfo[]): boolean {
  return rows.length > 0 && rows.every(cp => cp.navigationalWarningsAvailable === false
    && aisUp(cp) && cp.transitSummary?.dataAvailable === true);
}

export function chokepointCoverageWarning(
  data: Pick<GetChokepointStatusResponse, 'chokepoints' | 'upstreamUnavailable'>,
): string {
  if (!data.upstreamUnavailable) return '';
  const rows = data.chokepoints ?? [];
  if (onlyNavigationWarningsMissing(rows)) {
    // The full line claims AIS data for every row; with a coverage gap, name only the warnings.
    if (!rows.every((cp) => cp.aisSnapshotAvailable === true)) {
      return t('components.supplyChain.warningsUnavailable', { defaultValue: 'Warnings unavailable' });
    }
    return t('components.supplyChain.navigationWarningsUnavailable', {
      total: rows.length,
      defaultValue: 'Navigation warnings unavailable. AIS and transit data for {{total}}/{{total}}, 0 fully covered. Lower scores may reflect missing warnings.',
    });
  }
  const sharedSourcesUp = rows.every((cp) => cp.navigationalWarningsAvailable === true && aisUp(cp));
  const missing = rows.filter((cp) => cp.transitSummary?.dataAvailable !== true);
  if (sharedSourcesUp && missing.length > 0 && missing.length < rows.length) {
    // English first paint has only en.shell.json, and the raw-key healer cannot
    // restore the names into an interpolated string.
    return t('components.supplyChain.partialTransitCoverage', {
      names: missing.map((cp) => cp.name).join(', '),
      defaultValue: '{{names}} transit data unavailable',
    });
  }
  return t('components.supplyChain.upstreamUnavailable');
}

// Missing warnings can lower the reported band. Red is already the highest band.
export function observedChokepointStatus(cp: ChokepointInfo): string {
  return cp.navigationalWarningsAvailable === false && cp.status !== 'red' ? '' : cp.status;
}
