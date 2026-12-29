import { t } from '@/services/i18n';
import { showToast } from '@/utils/toast';

/**
 * Rejection handler for a click whose code is downloaded on demand. Without it
 * a dropped connection leaves a button that does nothing when pressed.
 */
export function reportOpenFailure(what: string): (error: unknown) => void {
  return (error) => {
    console.warn(`[${what}] failed to open`, error);
    showToast(t('common.openFailed'));
  };
}
