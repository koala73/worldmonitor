import { isViewportBand } from './analytics-viewport';
import { canonicalizeLandingPageFamily } from './conversion-attribution';

const KEY = 'wm-pro-funnel-pending';
const LIMIT = 10;
type Entry = { event: 'checkout-start' | 'checkout-handoff'; data: Record<string, unknown> };

function read(): Entry[] {
  try {
    const items: unknown = JSON.parse(window.sessionStorage.getItem(KEY) ?? '[]');
    if (!Array.isArray(items)) return [];
    return items.slice(-2 * LIMIT).filter((item) =>
      (item?.event === 'checkout-start' || item?.event === 'checkout-handoff')
      && item.data && typeof item.data === 'object' && !Array.isArray(item.data));
  } catch {
    return [];
  }
}

function save(items: Entry[]): void {
  try {
    if (items.length) window.sessionStorage.setItem(KEY, JSON.stringify(items));
    else window.sessionStorage.removeItem(KEY);
  } catch {
    // Browser storage is optional. Never block checkout.
  }
}

export function persistFunnelEventForReplay(event: string, data?: Record<string, unknown>): void {
  if ((event !== 'checkout-start' && event !== 'checkout-handoff') || !data || data.replayed === true) return;
  const items = read();
  const sameEvent = (item: Entry) => item.event === event;
  if (items.filter(sameEvent).length >= LIMIT) items.splice(items.findIndex(sameEvent), 1);
  items.push({ event, data });
  save(items);
}

// Both return pages must revalidate tab storage before it reaches analytics.
export function replayProFunnel(
  bucket: (id: string) => string,
  track: (event: Entry['event'], data: Record<string, unknown>) => void,
): void {
  const sanitized = read().map(({ event, data }) => {
    const fields: Record<string, unknown> = {
      productId: bucket(typeof data.productId === 'string' ? data.productId : ''),
      surface: data.surface === 'pro-resume' ? 'pro-resume' : 'pro-page',
    };
    if (isViewportBand(data.vw)) fields.vw = data.vw;
    if (event === 'checkout-start') {
      fields.authed = Boolean(data.authed);
      if (typeof data.newAccount === 'boolean') fields.newAccount = data.newAccount;
      const family = canonicalizeLandingPageFamily(data.landingPageFamily);
      if (family !== 'unknown') fields.landingPageFamily = family;
    }
    return { event, data: fields };
  });
  save(sanitized);
  for (const { event, data } of sanitized) track(event, { ...data, replayed: true });
}

// Receipts can skip a failed write. Match one occurrence, ignoring fields
// added by the tracker (including the replay flag).
export function acknowledgeProFunnel(event: string, data?: Record<string, unknown>): void {
  if (!data || (event !== 'checkout-start' && event !== 'checkout-handoff')) return;
  const items = read();
  const index = items.findIndex(item => item.event === event
    && Object.entries(item.data).every(([key, value]) => data[key] === value));
  if (index < 0) return;
  items.splice(index, 1);
  save(items);
}
