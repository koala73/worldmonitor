import { readStoredEvents, writeStoredEvents } from './pending-conversions';
import { newCheckoutEntryId } from './collector-receipt';
import { isViewportBand } from './analytics-viewport';
import { canonicalizeLandingPageFamily } from './conversion-attribution';

const KEY = 'wm-pro-funnel-pending';
const LIMIT = 10;
type Entry = { id?: string; event: 'checkout-start' | 'checkout-handoff'; data: Record<string, unknown> };

function read(): Entry[] {
  return readStoredEvents(KEY).slice(-2 * LIMIT).filter((item): item is Entry =>
    item.event === 'checkout-start' || item.event === 'checkout-handoff');
}

function save(items: Entry[]): void {
  writeStoredEvents(KEY, items);
}

export function persistFunnelEventForReplay(event: string, data?: Record<string, unknown>): string | undefined {
  if ((event !== 'checkout-start' && event !== 'checkout-handoff') || !data || data.replayed === true) return;
  const items = read();
  const sameEvent = (item: Entry) => item.event === event;
  if (items.filter(sameEvent).length >= LIMIT) items.splice(items.findIndex(sameEvent), 1);
  const id = newCheckoutEntryId();
  items.push({ id, event, data });
  save(items);
  return id;
}

// Both return pages must revalidate tab storage before it reaches analytics.
export function replayProFunnel(
  bucket: (id: string) => string,
  track: (event: Entry['event'], data: Record<string, unknown>, id?: string) => void,
): void {
  const sanitized = read().map(({ id, event, data }) => {
    const fields: Record<string, unknown> = {
      productId: bucket(typeof data.productId === 'string' ? data.productId : ''),
      surface: data.surface === 'pro-resume' ? 'pro-resume' : 'pro-page',
    };
    if (isViewportBand(data.vw)) fields.vw = data.vw;
    if (data.authArm === 'chooser' || data.authArm === 'signup') fields.authArm = data.authArm;
    if (event === 'checkout-start') {
      fields.authed = Boolean(data.authed);
      if (typeof data.newAccount === 'boolean') fields.newAccount = data.newAccount;
      const family = canonicalizeLandingPageFamily(data.landingPageFamily);
      if (family !== 'unknown') fields.landingPageFamily = family;
    }
    return { id, event, data: fields };
  });
  save(sanitized);
  for (const { id, event, data } of sanitized) track(event, { ...data, replayed: true }, id);
}

// Receipts can skip a failed write. Match one occurrence, ignoring fields
// added by the tracker (including the replay flag).
export function acknowledgeProFunnel(event: string, data?: Record<string, unknown>): void {
  if (!data || (event !== 'checkout-start' && event !== 'checkout-handoff')) return;
  const items = read();
  const index = items.findIndex(item => item.event === event && item.id === data._wmEntry
    && Object.entries(item.data).every(([key, value]) => data[key] === value));
  if (index < 0) return;
  items.splice(index, 1);
  save(items);
}
