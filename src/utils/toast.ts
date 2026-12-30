export interface ToastAction {
  label: string;
  onClick: () => void;
}

const preservedActions = new WeakSet<Element>();
const dismissingToasts = new WeakSet<Element>();
const toastClass = 'toast-notification';
const raised = `${toastClass}--raised`;
const center = `${toastClass}--center`;
const actionClass = `${toastClass}--action`;

/**
 * Minimal body-level transient toast shared across dashboard surfaces.
 * Dashboard changes replace prior actions such as Undo. An unrelated
 * asynchronous warning can preserve actions in both directions so a later
 * dashboard notification cannot revoke a pending recovery action.
 */
export function showToast(msg: string, durationMs = 4000, action?: ToastAction | ToastAction[], preserveAction = false): HTMLDivElement {
  const el = document.createElement('div');
  el.className = toastClass;
  let topOccupied = false;
  let bottomOccupied = false;
  document.querySelectorAll(`.${toastClass}`).forEach(toast => {
    if (!dismissingToasts.has(toast) && (preservedActions.has(toast) || (preserveAction && toast.classList.contains(actionClass)))) {
      if (toast.classList.contains(raised)) topOccupied = true;
      else if (!toast.classList.contains(center)) bottomOccupied = true;
    } else toast.remove();
  });
  if (bottomOccupied) el.classList.add(topOccupied ? center : raised);
  if (preserveAction && action) preservedActions.add(el);
  el.setAttribute('role', 'status');

  const dismiss = () => {
    dismissingToasts.add(el);
    preservedActions.delete(el);
    el.classList.remove('visible');
    setTimeout(() => el.remove(), 300);
  };

  let timer: ReturnType<typeof setTimeout> | null = null;
  const scheduleDismiss = () => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(dismiss, durationMs);
  };

  if (action) {
    el.classList.add(actionClass);
    const text = document.createElement('span');
    text.textContent = msg;
    el.appendChild(text);

    let handled = false;
    for (const item of Array.isArray(action) ? action : [action]) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `${toastClass}-action`;
      btn.textContent = item.label;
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
        item.onClick();
      });
      el.appendChild(btn);
    }
  } else {
    el.textContent = msg;
  }

  document.body.appendChild(el);
  requestAnimationFrame(() => el.classList.add('visible'));
  scheduleDismiss();
  return el;
}
