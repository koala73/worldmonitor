export interface ToastAction {
  label: string;
  onClick: () => void;
}

/**
 * Minimal body-level transient toast shared across dashboard surfaces.
 * Single-instance: a new toast replaces any visible one. Callers that need
 * the legacy 3-second timing can override the 4-second default explicitly.
 */
export function showToast(msg: string, durationMs = 4000, action?: ToastAction): void {
  document.querySelector('.toast-notification')?.remove();
  const el = document.createElement('div');
  el.className = action ? 'toast-notification toast-notification--action' : 'toast-notification';
  el.setAttribute('role', 'status');

  const dismiss = () => {
    el.classList.remove('visible');
    setTimeout(() => el.remove(), 300);
  };

  let timer: ReturnType<typeof setTimeout> | null = null;
  const scheduleDismiss = () => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(dismiss, durationMs);
  };

  if (action) {
    const text = document.createElement('span');
    text.textContent = msg;
    el.appendChild(text);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-notification-action';
    btn.textContent = action.label;
    let handled = false;
    btn.addEventListener('focus', () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    });
    btn.addEventListener('blur', () => {
      if (!handled && el.isConnected) {
        scheduleDismiss();
      }
    });
    btn.addEventListener('click', () => {
      if (handled) return;
      handled = true;
      if (timer !== null) clearTimeout(timer);
      dismiss();
      action.onClick();
    });
    el.appendChild(btn);
  } else {
    el.textContent = msg;
  }

  document.body.appendChild(el);
  requestAnimationFrame(() => el.classList.add('visible'));
  scheduleDismiss();
}
