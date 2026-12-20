const CONVERSION_PENDING_KEY = 'wm-conversion-pending';
export const CONVERSION_PENDING_LIMIT = 5;

export type PendingConversion = {
  id?: string;
  event: 'checkout-start' | 'checkout-handoff' | 'checkout-hosted-return' | 'checkout-failed' | 'pro-banner-click' | 'country-history-upsell-click';
  data: Record<string, unknown>;
};

export function isHostedEvent(event: PendingConversion['event']): boolean {
  return event === 'checkout-handoff' || event === 'checkout-hosted-return';
}

type StoredEvent = { event: string; data: Record<string, unknown> };

export function readStoredEvents(key: string): StoredEvent[] {
  try {
    const items: unknown = JSON.parse(window.sessionStorage.getItem(key) ?? '[]');
    if (!Array.isArray(items)) return [];
    return items.filter(item => item?.data && typeof item.data === 'object' && !Array.isArray(item.data));
  } catch {
    return [];
  }
}

export function writeStoredEvents(key: string, items: StoredEvent[]): void {
  try {
    if (items.length) window.sessionStorage.setItem(key, JSON.stringify(items));
    else window.sessionStorage.removeItem(key);
  } catch {
    // Storage is optional. Never block checkout.
  }
}

export function readPendingConversions(): PendingConversion[] {
  return readStoredEvents(CONVERSION_PENDING_KEY).filter((item): item is PendingConversion => {
    const { event } = item;
    return event === 'checkout-start' || event === 'checkout-handoff' || event === 'checkout-hosted-return'
      || event === 'checkout-failed' || event === 'pro-banner-click' || event === 'country-history-upsell-click';
  }).slice(-2 * CONVERSION_PENDING_LIMIT);
}

export function writePendingConversions(items: PendingConversion[]): void {
  writeStoredEvents(CONVERSION_PENDING_KEY, items);
}
