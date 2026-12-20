import { subscribeAuthState } from '@/services/auth-state';
import {
  trackSoftWallCta,
  trackSoftWallDismissed,
  trackSoftWallShown,
} from '@/services/analytics';
import {
  markSoftWallCooldown,
  recordSoftWallAttribution,
} from '@/services/soft-wall';

export const WORKSPACE_SAVE_PILL_ID = 'wm-workspace-save-pill';

export interface WorkspaceSavePillOptions {
  openSignUp: () => void;
  onDismiss?: () => void;
}

export interface WorkspaceSavePillHandle {
  readonly element: HTMLElement;
  readonly isConnected: boolean;
  remove(): void;
}

let activePill: WorkspaceSavePillHandle | null = null;

export function isWorkspaceSavePillPresent(doc: Pick<Document, 'getElementById'> = document): boolean {
  return doc.getElementById(WORKSPACE_SAVE_PILL_ID) !== null;
}

export function dismissWorkspaceSavePill(): void {
  activePill?.remove();
  activePill = null;
  if (typeof document !== 'undefined') {
    document.getElementById(WORKSPACE_SAVE_PILL_ID)?.remove();
  }
}

export function mountWorkspaceSavePill(
  options: WorkspaceSavePillOptions,
): WorkspaceSavePillHandle {
  activePill?.remove();
  activePill = null;
  document.getElementById(WORKSPACE_SAVE_PILL_ID)?.remove();

  const pill = document.createElement('div');
  pill.id = WORKSPACE_SAVE_PILL_ID;
  pill.className = 'wm-workspace-save-pill update-toast';
  pill.setAttribute('role', 'status');
  pill.setAttribute('aria-live', 'polite');

  const body = document.createElement('div');
  body.className = 'update-toast-body';

  const title = document.createElement('div');
  title.className = 'update-toast-title';
  title.textContent = 'Save this workspace across devices';
  const freeTag = document.createElement('span');
  freeTag.className = 'wm-badge wm-badge--positive wm-workspace-save-tag';
  freeTag.textContent = 'Free';
  title.append(freeTag);

  const detail = document.createElement('div');
  detail.className = 'update-toast-detail';
  detail.textContent = 'Sync your panels, map layers, and watched countries automatically.';

  body.append(title, detail);

  const ctaBtn = document.createElement('button');
  ctaBtn.type = 'button';
  ctaBtn.className = 'update-toast-action';
  ctaBtn.dataset.softWallAction = 'cta';
  ctaBtn.textContent = 'Sign up';
  ctaBtn.setAttribute('aria-label', 'Sign up free to save this workspace');

  const dismissBtn = document.createElement('button');
  dismissBtn.type = 'button';
  dismissBtn.className = 'update-toast-dismiss';
  dismissBtn.dataset.softWallAction = 'dismiss';
  dismissBtn.setAttribute('aria-label', 'Dismiss workspace save prompt');
  dismissBtn.textContent = '\u00d7';

  pill.append(body, ctaBtn, dismissBtn);

  let removed = false;
  let unsubAuth: (() => void) | null = null;
  let rafId: number | null = null;
  let handle: WorkspaceSavePillHandle;

  const remove = (): void => {
    if (removed) return;
    removed = true;
    if (rafId !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    unsubAuth?.();
    unsubAuth = null;
    pill.remove();
    if (activePill === handle) activePill = null;
  };

  handle = {
    element: pill,
    get isConnected() {
      return pill.isConnected;
    },
    remove,
  };

  ctaBtn.addEventListener('click', () => {
    markSoftWallCooldown('workspace-save');
    recordSoftWallAttribution('workspace-save');
    trackSoftWallCta('workspace-save');
    remove();
    options.openSignUp();
  });

  dismissBtn.addEventListener('click', () => {
    markSoftWallCooldown('workspace-save');
    trackSoftWallDismissed('workspace-save');
    remove();
    options.onDismiss?.();
  });

  const unsub = subscribeAuthState((session) => {
    if (!session.isPending && session.user) {
      remove();
    }
  });
  unsubAuth = unsub;
  if (removed) {
    unsub();
    unsubAuth = null;
    return handle;
  }

  activePill = handle;
  document.body.appendChild(pill);
  trackSoftWallShown('workspace-save');
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    rafId = window.requestAnimationFrame(() => {
      rafId = null;
      if (!removed && pill.isConnected) {
        pill.classList.add('visible');
      }
    });
  } else {
    pill.classList.add('visible');
  }

  return handle;
}
