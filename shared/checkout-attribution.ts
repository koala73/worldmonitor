import {
  parseMissionPresetId,
  type MissionPresetId,
} from './mission-domain';

export const CHECKOUT_SURFACES = [
  'dashboard',
  'dashboard-resume',
  'mission-preview',
] as const;

export type CheckoutSurface = (typeof CHECKOUT_SURFACES)[number];

export interface CheckoutAttribution {
  missionId?: string;
  panelKey?: string;
}

export const MISSION_PREVIEW_TARGETS = {
  'crisis-desk': 'cii',
  'supply-chain-risk': 'supply-chain',
  'energy-security': 'pipeline-status',
  'osint-newsroom': 'gdelt-intel',
  'macro-market-watch': 'macro-signals',
} as const;

export type MissionPreviewId = keyof typeof MISSION_PREVIEW_TARGETS;

export type MissionPreviewAttribution = {
  [MissionId in MissionPreviewId]: {
    kind: 'mission-preview';
    missionId: MissionId;
    panelKey: (typeof MISSION_PREVIEW_TARGETS)[MissionId];
  }
}[MissionPreviewId];

export type CheckoutOrigin =
  | { kind: 'dashboard'; missionId?: MissionPresetId }
  | MissionPreviewAttribution;

export interface CheckoutContext {
  eventSurface: CheckoutSurface;
  origin: CheckoutOrigin;
}

export const CHECKOUT_MISSION_PARAM = 'wm_checkout_mission';
export const CHECKOUT_PANEL_PARAM = 'wm_checkout_panel';
export const CHECKOUT_RETURN_SOURCE_PARAM = 'wm_src';
export const CHECKOUT_ATTEMPT_PARAM = 'wm_checkout_attempt';
export const CHECKOUT_ATTEMPT_STORAGE_KEY = 'wm-last-checkout-attempt';
export const CHECKOUT_ATTEMPT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface CheckoutAttemptRecord {
  version: 2;
  productId: string;
  /** Only returnId travels to the provider. The buyer stays in tab storage. */
  returnId?: string;
  buyerKey?: string;
  referralCode?: string;
  discountCode?: string;
  startedAt: number;
  context: CheckoutContext;
}

const CHECKOUT_SURFACE_SET = new Set<string>(CHECKOUT_SURFACES);
const PANEL_KEY_PATTERN = /^[a-z][a-zA-Z0-9-]{0,39}$/;

export function isCheckoutSurface(value: unknown): value is CheckoutSurface {
  return typeof value === 'string' && CHECKOUT_SURFACE_SET.has(value);
}

export function parseCheckoutPanelKey(value: unknown): string | null {
  return typeof value === 'string' && PANEL_KEY_PATTERN.test(value) ? value : null;
}

export function parseMissionPreviewAttribution(
  missionValue: unknown,
  panelValue: unknown,
): MissionPreviewAttribution | null {
  const missionId = parseMissionPresetId(missionValue);
  const panelKey = parseCheckoutPanelKey(panelValue);
  if (!missionId || !panelKey || !(missionId in MISSION_PREVIEW_TARGETS)) return null;
  if (MISSION_PREVIEW_TARGETS[missionId as MissionPreviewId] !== panelKey) return null;
  return {
    kind: 'mission-preview',
    missionId: missionId as MissionPreviewId,
    panelKey: panelKey as MissionPreviewAttribution['panelKey'],
  } as MissionPreviewAttribution;
}

export function parseMissionPreviewAttributionFromSearch(
  search: string,
): MissionPreviewAttribution | null {
  const params = new URLSearchParams(search);
  return parseMissionPreviewAttribution(
    params.get(CHECKOUT_MISSION_PARAM),
    params.get(CHECKOUT_PANEL_PARAM),
  );
}

export function resolveCheckoutContext(input: {
  surface?: unknown;
  attribution?: CheckoutAttribution | null;
  ambientMissionId?: unknown;
}): CheckoutContext {
  const eventSurface = isCheckoutSurface(input.surface) ? input.surface : 'dashboard';
  const preview = parseMissionPreviewAttribution(
    input.attribution?.missionId,
    input.attribution?.panelKey,
  );
  if (preview) return { eventSurface, origin: preview };

  const ambientMissionId = parseMissionPresetId(input.ambientMissionId);
  return {
    eventSurface,
    origin: ambientMissionId
      ? { kind: 'dashboard', missionId: ambientMissionId }
      : { kind: 'dashboard' },
  };
}

export function parseCheckoutContext(value: unknown): CheckoutContext | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as { eventSurface?: unknown; origin?: unknown };
  if (!isCheckoutSurface(candidate.eventSurface) || !candidate.origin || typeof candidate.origin !== 'object') {
    return null;
  }
  const origin = candidate.origin as { kind?: unknown; missionId?: unknown; panelKey?: unknown };
  if (origin.kind === 'mission-preview') {
    const preview = parseMissionPreviewAttribution(origin.missionId, origin.panelKey);
    return preview ? { eventSurface: candidate.eventSurface, origin: preview } : null;
  }
  if (origin.kind !== 'dashboard') return null;
  const missionId = parseMissionPresetId(origin.missionId);
  return {
    eventSurface: candidate.eventSurface,
    origin: missionId ? { kind: 'dashboard', missionId } : { kind: 'dashboard' },
  };
}

export function buildAttributedProUrl(
  baseUrl: string,
  attribution?: CheckoutAttribution | null,
): string {
  const preview = parseMissionPreviewAttribution(
    attribution?.missionId,
    attribution?.panelKey,
  );
  const url = new URL(baseUrl);
  if (preview) {
    url.searchParams.set(CHECKOUT_MISSION_PARAM, preview.missionId);
    url.searchParams.set(CHECKOUT_PANEL_PARAM, preview.panelKey);
  } else if (attribution?.missionId === undefined) {
    const panelKey = parseCheckoutPanelKey(attribution?.panelKey);
    if (panelKey) url.searchParams.set(CHECKOUT_PANEL_PARAM, panelKey);
  }
  return url.toString();
}

export function parseCheckoutAttemptRecord(
  value: unknown,
  now: number = Date.now(),
): CheckoutAttemptRecord | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.productId !== 'string' || typeof candidate.startedAt !== 'number') return null;
  if (now - candidate.startedAt > CHECKOUT_ATTEMPT_MAX_AGE_MS) return null;

  let context = parseCheckoutContext(candidate.context);
  if (!context) {
    context = resolveCheckoutContext({
      surface: candidate.analyticsSurface,
      attribution: {
        missionId: typeof candidate.missionId === 'string' ? candidate.missionId : undefined,
        panelKey: typeof candidate.panelKey === 'string' ? candidate.panelKey : undefined,
      },
      ambientMissionId: candidate.missionId,
    });
  }

  const attempt: CheckoutAttemptRecord = {
    version: 2,
    productId: candidate.productId,
    startedAt: candidate.startedAt,
    context,
  };
  for (const key of ['returnId', 'buyerKey', 'referralCode', 'discountCode'] as const) {
    const field = candidate[key];
    if (typeof field === 'string') attempt[key] = field;
  }
  return attempt;
}
