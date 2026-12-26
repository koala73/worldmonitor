import { closestEventTarget } from '@/utils/event-element';
export const FOLLOW_CONFIRM_TOAST_CLASS = 'wm-follow-confirm-toast';
export const WORKSPACE_SAVE_RETRY_TOAST_CLASS = 'wm-workspace-save-retry-toast';

export interface ToastAction {
  label: string;
  name: string;
  onAction: () => void;
}

export interface ActionToastOptions {
  className: string;
  title: string;
  detail: string;
  action?: ToastAction;
  dismissAriaLabel: string;
  autoDismissMs?: number;
}

export interface ActionToastHandle {
  readonly element: HTMLElement;
  dismiss(): void;
}

const activeToasts = new Map<string, ActionToastHandle>();

function mountActionToast(options: ActionToastOptions): ActionToastHandle {
  activeToasts.get(options.className)?.dismiss();
  if (typeof document !== 'undefined') {
    document.querySelector(`.${options.className}`)?.remove();
  }

  const toast = document.createElement('div');
  toast.className = `${options.className} update-toast`;
  toast.setAttribute('role', 'status');
  toast.setAttribute('aria-live', 'polite');

  const body = document.createElement('div');
  body.className = 'update-toast-body';

  const title = document.createElement('div');
  title.className = 'update-toast-title';
  title.textContent = options.title;

  const detail = document.createElement('div');
  detail.className = 'update-toast-detail';
  detail.textContent = options.detail;

  body.append(title, detail);

  const dismissBtn = document.createElement('button');
  dismissBtn.type = 'button';
  dismissBtn.className = 'update-toast-dismiss';
  dismissBtn.dataset.action = 'dismiss';
  dismissBtn.setAttribute('aria-label', options.dismissAriaLabel);
  dismissBtn.textContent = '\u00d7';

  if (options.action) {
    const action = document.createElement('button');
    action.type = 'button';
    action.className = 'update-toast-action';
    action.dataset.action = options.action.name;
    action.textContent = options.action.label;
    toast.append(body, action, dismissBtn);
  } else {
    toast.append(body, dismissBtn);
  }

  let dismissed = false;
  let timer: number | null = null;
  let rafId: number | null = null;

  const dismiss = (): void => {
    if (dismissed) return;
    dismissed = true;
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
    if (rafId !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    toast.remove();
    if (activeToasts.get(options.className) === handle) {
      activeToasts.delete(options.className);
    }
  };

  const handle: ActionToastHandle = {
    element: toast,
    dismiss,
  };

  if (options.autoDismissMs && options.autoDismissMs > 0) {
    timer = window.setTimeout(dismiss, options.autoDismissMs);
  }

  toast.addEventListener('click', (e) => {
    const clicked = closestEventTarget<HTMLElement>(e.target, '[data-action]')?.dataset.action;
    if (options.action && clicked === options.action.name) {
      dismiss();
      options.action.onAction();
    } else if (clicked === 'dismiss') {
      dismiss();
    }
  });

  activeToasts.set(options.className, handle);
  document.body.appendChild(toast);
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    rafId = window.requestAnimationFrame(() => {
      rafId = null;
      if (!dismissed && toast.isConnected) {
        toast.classList.add('visible');
      }
    });
  } else {
    toast.classList.add('visible');
  }

  return handle;
}

function trialToastAction(onStartTrial?: () => void): ToastAction | undefined {
  if (!onStartTrial) return undefined;
  return {
    label: 'Start 7-day Pro Daily Brief',
    name: 'start-trial',
    onAction: onStartTrial,
  };
}

export function showFollowConfirmToast(options: {
  countryName: string;
  onStartTrial?: () => void;
}): ActionToastHandle {
  return mountActionToast({
    className: FOLLOW_CONFIRM_TOAST_CLASS,
    title: `Following ${options.countryName}`,
    detail: 'Weekly email updates are scheduled for your verified account email.',
    action: trialToastAction(options.onStartTrial),
    dismissAriaLabel: 'Dismiss',
    autoDismissMs: 12_000,
  });
}

export function showFollowRetryToast(options: {
  countryName: string;
  watchlistSaved: boolean;
  onRetry: () => void;
}): ActionToastHandle {
  const { countryName, watchlistSaved, onRetry } = options;
  return mountActionToast({
    className: FOLLOW_CONFIRM_TOAST_CLASS,
    title: watchlistSaved ? `Following ${countryName}` : `Finish following ${countryName}`,
    detail: watchlistSaved
      ? 'Weekly email is temporarily unavailable.'
      : 'Retry to save this country and schedule weekly email.',
    action: {
      label: watchlistSaved ? 'Retry weekly email' : 'Retry follow',
      name: watchlistSaved ? 'retry-weekly-email' : 'retry-follow',
      onAction: onRetry,
    },
    dismissAriaLabel: 'Dismiss',
  });
}

export function showBeatFollowConfirmToast(options: {
  beatLabel: string;
  onStartTrial?: () => void;
}): ActionToastHandle {
  const action = trialToastAction(options.onStartTrial);
  return mountActionToast({
    className: FOLLOW_CONFIRM_TOAST_CLASS,
    title: `Following ${options.beatLabel}`,
    detail: action
      ? 'Added to your global beats. Want daily Pro briefs & alerts for this beat?'
      : 'Added to your global beats.',
    action,
    dismissAriaLabel: 'Dismiss',
    autoDismissMs: 12_000,
  });
}

export function dismissFollowConfirmToast(): void {
  activeToasts.get(FOLLOW_CONFIRM_TOAST_CLASS)?.dismiss();
  if (typeof document !== 'undefined') {
    document.querySelector(`.${FOLLOW_CONFIRM_TOAST_CLASS}`)?.remove();
  }
}

export function showWorkspaceSaveRetryToast(onRetry: () => void): ActionToastHandle {
  return mountActionToast({
    className: WORKSPACE_SAVE_RETRY_TOAST_CLASS,
    title: 'Could not sync your workspace',
    detail: 'Your local layout is safe on this device. Retry to save it to your account.',
    action: {
      label: 'Retry sync',
      name: 'retry-sync',
      onAction: onRetry,
    },
    dismissAriaLabel: 'Dismiss sync retry prompt',
    autoDismissMs: 15_000,
  });
}

export function dismissWorkspaceSaveRetryToast(): void {
  activeToasts.get(WORKSPACE_SAVE_RETRY_TOAST_CLASS)?.dismiss();
  if (typeof document !== 'undefined') {
    document.querySelector(`.${WORKSPACE_SAVE_RETRY_TOAST_CLASS}`)?.remove();
  }
}
