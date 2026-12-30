import { t } from '@/services/i18n';
import { showToast } from '@/utils/toast';

/** Each browser's wording for a script, stylesheet or request that did not arrive. */
const DOWNLOAD_FAILURE = /failed to fetch|load failed|networkerror|error loading dynamically imported module|importing a module script failed|unable to preload css|chunk module failed to load/i;

function isDownloadFailure(error: unknown): boolean {
  return error instanceof Error && DOWNLOAD_FAILURE.test(error.message);
}

/** Says something did not open, and blames the connection only when that is the cause. */
export function showOpenFailure(error: unknown): void {
  showToast(t(isDownloadFailure(error) ? 'common.openFailed' : 'common.openFailedOther'));
}

/**
 * Rejection handler for a click whose code is downloaded on demand. Without it
 * a dropped connection leaves a button that does nothing when pressed.
 */
export function reportOpenFailure(what: string): (error: unknown) => void {
  return (error) => {
    console.warn(`[${what}] failed to open`, error);
    showOpenFailure(error);
    // Our own bug, not the network: keep it visible to error monitoring.
    if (!isDownloadFailure(error)) globalThis.reportError?.(error);
  };
}
