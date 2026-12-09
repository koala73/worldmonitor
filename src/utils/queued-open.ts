/**
 * A request to open something that may land later (after a deferred mount or a data
 * load). It records the moment of the user's action and where focus was then, so the
 * late arrival can tell whether the reader is still waiting for it.
 */
export interface QueuedOpenRequest {
  requestedAt: number;
  focusAnchor: Element | null;
}

export const QUEUED_OPEN_MAX_WAIT_MS = 30_000;

export function captureQueuedOpenRequest(): QueuedOpenRequest {
  return { requestedAt: Date.now(), focusAnchor: document.activeElement };
}

/**
 * True when the reader has moved on: too much time has passed, or focus has gone to an
 * element other than the one that made the request (or its re-rendered replacement) and
 * outside `target`. A late open that is stale may still update content but must not move
 * focus or scroll.
 */
export function isQueuedOpenStale(request: QueuedOpenRequest, target: Element): boolean {
  if (Date.now() - request.requestedAt > QUEUED_OPEN_MAX_WAIT_MS) return true;
  const active = document.activeElement;
  return active !== null
    && active !== document.body
    && !isSameFocusAnchor(request.focusAnchor, active)
    && !target.contains(active);
}

/**
 * A re-render can replace the element that made the request with an equivalent one and move
 * focus to it. That replacement still holds the reader's place when it carries the same
 * `data-focus-key` as the removed anchor.
 */
function isSameFocusAnchor(anchor: Element | null, active: Element): boolean {
  if (anchor === active) return true;
  if (!anchor || anchor.isConnected) return false;
  const key = anchor.getAttribute('data-focus-key');
  return !!key && active.getAttribute('data-focus-key') === key;
}
