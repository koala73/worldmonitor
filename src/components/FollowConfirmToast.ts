export const FOLLOW_CONFIRM_TOAST_CLASS = 'wm-follow-confirm-toast';
export const WORKSPACE_SAVE_RETRY_TOAST_CLASS = 'wm-workspace-save-retry-toast';

export interface ActionToastOptions {
  className: string;
  title: string;
  detail: string;
  actionLabel: string;
  actionName: string;
  dismissAriaLabel: string;
  autoDismissMs?: number;
  onAction: () => void;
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

  const action = document.createElement('button');
  action.type = 'button';
  action.className = 'update-toast-action';
  action.dataset.action = options.actionName;
  action.textContent = options.actionLabel;

  const dismissBtn = document.createElement('button');
  dismissBtn.type = 'button';
  dismissBtn.className = 'update-toast-dismiss';
  dismissBtn.dataset.action = 'dismiss';
  dismissBtn.setAttribute('aria-label', options.dismissAriaLabel);
  dismissBtn.textContent = '\u00d7';

  toast.append(body, action, dismissBtn);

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
    const clicked = (e.target as HTMLElement).closest<HTMLElement>('[data-action]')?.dataset.action;
    if (clicked === options.actionName) {
      dismiss();
      options.onAction();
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

export function showFollowConfirmToast(options: {
  countryName: string;
  onStartTrial: () => void;
}): ActionToastHandle {
  return mountActionToast({
    className: FOLLOW_CONFIRM_TOAST_CLASS,
    title: `Following ${options.countryName}`,
    detail: 'Added to your watched countries. Want daily Pro briefs for this country?',
    actionLabel: 'Start 7-day Pro Daily Brief',
    actionName: 'start-trial',
    dismissAriaLabel: 'Dismiss',
    autoDismissMs: 12_000,
    onAction: options.onStartTrial,
  });
}

export function showBeatFollowConfirmToast(options: {
  beatLabel: string;
  onStartTrial: () => void;
}): ActionToastHandle {
  return mountActionToast({
    className: FOLLOW_CONFIRM_TOAST_CLASS,
    title: `Following ${options.beatLabel}`,
    detail: 'Added to your global beats. Want daily Pro briefs & alerts for this beat?',
    actionLabel: 'Start 7-day Pro Daily Brief',
    actionName: 'start-trial',
    dismissAriaLabel: 'Dismiss',
    autoDismissMs: 12_000,
    onAction: options.onStartTrial,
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
    actionLabel: 'Retry sync',
    actionName: 'retry-sync',
    dismissAriaLabel: 'Dismiss sync retry prompt',
    autoDismissMs: 15_000,
    onAction: onRetry,
  });
}

export function dismissWorkspaceSaveRetryToast(): void {
  activeToasts.get(WORKSPACE_SAVE_RETRY_TOAST_CLASS)?.dismiss();
  if (typeof document !== 'undefined') {
    document.querySelector(`.${WORKSPACE_SAVE_RETRY_TOAST_CLASS}`)?.remove();
  }
}
