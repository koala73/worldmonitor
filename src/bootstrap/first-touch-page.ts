/**
 * Entry of /tools/first-touch.js, built by scripts/first-touch-script.mjs for
 * the static pages that load no app bundle.
 */
import { captureFirstTouchAcquisitionFromPage } from '../../shared/acquisition-source';

// A prerendered page may never be opened, so it is not a visit yet.
if ((document as Document & { prerendering?: boolean }).prerendering) {
  document.addEventListener('prerenderingchange', () => { captureFirstTouchAcquisitionFromPage(); }, { once: true });
} else {
  captureFirstTouchAcquisitionFromPage();
}
