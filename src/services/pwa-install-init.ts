import { isDesktopRuntime } from '@/services/desktop-runtime';

export interface InstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

export type InstallOffer =
  | { kind: 'hidden' }
  | { kind: 'ios' }
  | { kind: 'native'; event: InstallPromptEvent };

let deferredPrompt: InstallPromptEvent | null = null;
let installed = false;
const listeners = new Set<() => void>();
let syncTrackInstalled: (() => void) | null = null;

/**
 * Allows `pwa-install.ts` (which already imports analytics) to wire a
 * synchronous `appinstalled` tracker while keeping `main.ts` -> `pwa-install-init.ts`
 * free of any static analytics dependency.
 */
export function registerPwaInstalledTracker(tracker: () => void): void {
  syncTrackInstalled = tracker;
}

export function isStandalone(): boolean {
  return installed || window.matchMedia('(display-mode: standalone)').matches
    || (navigator as Navigator & { standalone?: boolean }).standalone === true;
}

export function isEmbeddedBrowser(): boolean {
  return /FBAN|FBAV|Instagram|Line\/|MicroMessenger|Twitter|TikTok|Snapchat|; wv\)|\bwv\b|WebView/i.test(navigator.userAgent)
    || window.self !== window.top;
}

export function isIos(): boolean {
  return /iPhone|iPad|iPod/.test(navigator.userAgent)
    || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
}

export function needsIosInstall(): boolean {
  return !isDesktopRuntime() && !isStandalone() && !isEmbeddedBrowser() && isIos()
    && /Version\/.*Safari\//.test(navigator.userAgent)
    && !/CriOS|FxiOS|EdgiOS|OPiOS/.test(navigator.userAgent);
}

export function getInstallOffer(): InstallOffer {
  if (isDesktopRuntime() || isStandalone() || isEmbeddedBrowser()) return { kind: 'hidden' };
  if (needsIosInstall()) return { kind: 'ios' };
  if (!isIos() && deferredPrompt) return { kind: 'native', event: deferredPrompt };
  return { kind: 'hidden' };
}

export function clearDeferredInstallPrompt(): void {
  deferredPrompt = null;
  notifyInstallListeners();
}

export function subscribeInstallListeners(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function notifyInstallListeners(): void {
  listeners.forEach(listener => listener());
}

export function initPwaInstall(): () => void {
  const onPrompt = (event: Event) => {
    if (isDesktopRuntime() || isStandalone() || isEmbeddedBrowser() || isIos()) return;
    event.preventDefault();
    deferredPrompt = event as InstallPromptEvent;
    notifyInstallListeners();
  };
  const onInstalled = () => {
    installed = true;
    deferredPrompt = null;
    notifyInstallListeners();
    if (syncTrackInstalled) {
      syncTrackInstalled();
    } else {
      void import('@/services/analytics')
        .then((m) => m.track('pwa-installed'))
        .catch(() => {});
    }
  };
  const displayMode = window.matchMedia('(display-mode: standalone)');
  window.addEventListener('beforeinstallprompt', onPrompt);
  window.addEventListener('appinstalled', onInstalled);
  displayMode.addEventListener('change', notifyInstallListeners);
  return () => {
    window.removeEventListener('beforeinstallprompt', onPrompt);
    window.removeEventListener('appinstalled', onInstalled);
    displayMode.removeEventListener('change', notifyInstallListeners);
    deferredPrompt = null;
    installed = false;
  };
}
