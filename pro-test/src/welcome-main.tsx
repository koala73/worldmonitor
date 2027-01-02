import { StrictMode } from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';
import WelcomeApp from './WelcomeApp.tsx';
import { ProDomErrorBoundary } from './ProDomErrorBoundary.tsx';
import { effectiveWelcomeContentLanguage, initI18n } from './i18n';
import { initSentry } from './sentry';
import { initDebugBearRum } from './debugbear-rum';
import { protectReactRootFromTranslators } from './services/clerk-dom-safety';
import { clearWelcomeRoot, prepareWelcomeRoot } from './welcome-root';
import { registerWelcomeServiceWorker } from './welcome-pwa';
import { captureFirstTouchAcquisitionFromPage } from '../../shared/acquisition-source';
import { installWelcomeProIntent } from './welcome/pro-intent';
import './index.css';

const WELCOME_HYDRATION_IDLE_TIMEOUT_MS = 2500;
const WELCOME_HYDRATION_FALLBACK_TARGET_MS = 1200;

function scheduleWelcomeHydration(hydrate: () => void) {
  const idleWindow = window as Window & {
    requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
  };

  if (typeof idleWindow.requestIdleCallback === 'function') {
    idleWindow.requestIdleCallback(hydrate, { timeout: WELCOME_HYDRATION_IDLE_TIMEOUT_MS });
    return;
  }

  const elapsedMs = typeof performance !== 'undefined' ? performance.now() : 0;
  const fallbackDelayMs = Math.max(0, WELCOME_HYDRATION_FALLBACK_TARGET_MS - elapsedMs);
  window.setTimeout(hydrate, fallbackDelayMs);
}

initSentry();
initDebugBearRum();
captureFirstTouchAcquisitionFromPage();
installWelcomeProIntent();

const initialRoot = document.getElementById('root');
if (initialRoot) {
  protectReactRootFromTranslators(initialRoot);
}

if (import.meta.env.PROD) {
  registerWelcomeServiceWorker();
}

initI18n({ metaPrefix: 'welcome.meta' }).then(() => {
  const mount = prepareWelcomeRoot(
    document.getElementById('root'),
    effectiveWelcomeContentLanguage(),
  );
  if (!mount) {
    return;
  }
  protectReactRootFromTranslators(mount.root);
  const app = (
    <StrictMode>
      <ProDomErrorBoundary
        surface="welcome-marketing"
        description="The browser translated or replaced content while the page was updating. Reload to continue."
        reloadLabel="Reload page"
      >
        <WelcomeApp />
      </ProDomErrorBoundary>
    </StrictMode>
  );
  if (mount.mode === 'hydrate') {
    scheduleWelcomeHydration(() => hydrateRoot(mount.root, app));
    return;
  }
  clearWelcomeRoot(mount.root);
  createRoot(mount.root).render(app);
});
