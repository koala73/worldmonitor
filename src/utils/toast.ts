export interface ToastAction {
  label: string;
  onClick: () => void;
}

/**
 * Minimal body-level transient toast shared across dashboard surfaces.
 * Dashboard changes replace prior actions such as Undo. An unrelated
 * asynchronous warning can explicitly leave the current action available.
 */
export function showToast(msg: string, durationMs = 4000, action?: ToastAction, preserveAction = false): HTMLDivElement {
  const el = document.createElement('div');
  el.className = 'toast-notification';
  document.querySelectorAll('.toast-notification').forEach(toast => {
    if (!preserveAction || !toast.classList.contains('toast-notification--action')) toast.remove();
    else el.classList.add('toast-notification--raised');
  });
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
    el.classList.add('toast-notification--action');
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
  return el;
}
