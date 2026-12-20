/**
 * Records the first touch on pages outside the dashboard bundle. The standalone
 * app pages import it; scripts/first-touch-script.mjs also builds it into
 * /tools/first-touch.js for the static pages.
 */
import { captureFirstTouchAcquisitionFromPage } from '../../shared/acquisition-source';

// A prerendered page may never be opened, so it is not a visit yet.
if ((document as Document & { prerendering?: boolean }).prerendering) {
  document.addEventListener('prerenderingchange', () => { captureFirstTouchAcquisitionFromPage(); }, { once: true });
} else {
  captureFirstTouchAcquisitionFromPage();
}
