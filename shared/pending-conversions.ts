const CONVERSION_PENDING_KEY = 'wm-conversion-pending';
export const CONVERSION_PENDING_LIMIT = 5;

export type PendingConversion = {
  event: 'checkout-start' | 'checkout-handoff' | 'checkout-hosted-return' | 'checkout-failed' | 'pro-banner-click' | 'country-history-upsell-click';
  data: Record<string, unknown>;
};

export function isHostedEvent(event: PendingConversion['event']): boolean {
  return event === 'checkout-handoff' || event === 'checkout-hosted-return';
}

export function readPendingConversions(): PendingConversion[] {
  let raw: string | null = null;
  try {
    raw = window.sessionStorage.getItem(CONVERSION_PENDING_KEY);
  } catch {
    return [];
  }
  if (!raw) return [];
  try {
    const items: unknown = JSON.parse(raw);
    if (!Array.isArray(items)) return [];
    return items.filter((item): item is PendingConversion => {
      if (!item || typeof item !== 'object') return false;
      const { event, data } = item as { event?: unknown; data?: unknown };
      return (event === 'checkout-start' || event === 'checkout-handoff' || event === 'checkout-hosted-return'
        || event === 'checkout-failed' || event === 'pro-banner-click'
        || event === 'country-history-upsell-click')
        && Boolean(data) && typeof data === 'object';
    }).slice(-2 * CONVERSION_PENDING_LIMIT);
  } catch {
    return [];
  }
}

export function writePendingConversions(items: PendingConversion[]): void {
  try {
    if (items.length === 0) window.sessionStorage.removeItem(CONVERSION_PENDING_KEY);
    else window.sessionStorage.setItem(CONVERSION_PENDING_KEY, JSON.stringify(items));
  } catch {
    // Storage denied — fall back to fire-and-hope, matching every other event.
  }
}
