import { isSiteVariant } from '../../../shared/site-variants';
import { isViewportBand } from '../../../shared/analytics-viewport';
import { isCheckoutSurface, parseMissionPreviewAttribution } from '../../../shared/checkout-attribution';
import { hasCollectorReceipt, withoutCheckoutEntry } from '../../../shared/collector-receipt';
import { canonicalizeLandingPageFamily } from '../../../shared/conversion-attribution';
import { parseMissionPresetId } from '../../../shared/mission-domain';
import { readPendingConversions, writePendingConversions, type PendingConversion } from '../../../shared/pending-conversions';
import { acknowledgeProFunnel } from '../../../shared/pro-funnel-replay';

type Bucket = (id: string) => string;

function dashboardFields({ event, data }: PendingConversion, bucket: Bucket): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    productId: bucket(typeof data.productId === 'string' ? data.productId : ''),
    surface: 'dashboard',
  };
  if (isViewportBand(data.vw)) fields.vw = data.vw;
  if (event === 'checkout-start') {
    if (isCheckoutSurface(data.surface)) fields.surface = data.surface;
    fields.authed = data.authed === true;
    if (typeof data.variant === 'string' && isSiteVariant(data.variant)) fields.variant = data.variant;
    const mission = parseMissionPresetId(data.missionId);
    if (mission) fields.missionId = mission;
    const preview = parseMissionPreviewAttribution(mission, data.panelKey);
    if (preview) fields.panelKey = preview.panelKey;
    if (data.deviceClass === 'mobile' || data.deviceClass === 'desktop') fields.deviceClass = data.deviceClass;
    const family = canonicalizeLandingPageFamily(data.landingPageFamily);
    if (family !== 'unknown') fields.landingPageFamily = family;
  }
  return fields;
}

export function replayDashboardCheckout(bucket: Bucket, track: (event: string, data: Record<string, unknown>, id?: string) => void): void {
  for (const item of readPendingConversions()) {
    if (item.event === 'checkout-start' || item.event === 'checkout-handoff') {
      track(item.event, { ...dashboardFields(item, bucket), replayed: true }, item.id);
    }
  }
}

let observing = false;

// Native Umami swallows fetch errors and can defer fetch until after beforeSend.
// Observe only its collector POST and leave the original response and promise intact.
export function observeCheckoutReceipts(bucket: Bucket): boolean {
  if (observing) return true;
  if (typeof window.fetch !== 'function') return false;
  const original = window.fetch;
  try {
    window.fetch = function (input, init) {
      if (input === 'https://abacus.worldmonitor.app/api/send' && init?.method === 'POST' && typeof init.body === 'string') {
        const body = init.body;
        const request = original.call(window, input, withoutCheckoutEntry(init));
        void request.then(async response => {
          if (!response.ok) return;
          const { type, payload } = JSON.parse(body);
          const { name, data } = payload;
          if (type !== 'event' || (name !== 'checkout-start' && name !== 'checkout-handoff')) return;
          if (!hasCollectorReceipt(await response.clone().json())) return;
          if (data.surface === 'pro-page' || data.surface === 'pro-resume') {
            acknowledgeProFunnel(name, data);
          } else if (data.replayed === true && isCheckoutSurface(data.surface)) {
            const items = readPendingConversions();
            const index = items.findIndex(item => item.event === name && item.id === data._wmEntry &&
              Object.entries(dashboardFields(item, bucket)).every(([key, value]) => data[key] === value));
            if (index < 0) return;
            items.splice(index, 1);
            writePendingConversions(items);
          }
        }).catch(() => {}); // Unconfirmed writes remain available on the next boot.
        return request;
      }
      return original.call(window, input, init);
    };
    observing = true;
    return true;
  } catch {
    return false;
  }
}
