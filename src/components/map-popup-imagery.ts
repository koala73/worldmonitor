/**
 * The satellite imagery row of map-object popups (#10713 unit 1): the newest
 * image, its date and the next pass, with an action that opens the point lookup.
 * It renders a placeholder synchronously so popup sizing stays cheap, then fills
 * in once the seeded site record or the in-browser lookup answers. The image is
 * painted from a blob URL so the object's position never sits in `img.src`.
 */
import { t, getCurrentLanguageTag } from '@/services/i18n';
import { loadArchiveImage } from '@/services/orbital/archive-image';
import { IMAGE_CREDIT, sceneCredit } from '@/services/orbital/credits';
import {
  nearestPipelineStationImageryTarget,
  storageFacilityImageryTarget,
  type StorageFacilityImageryInput,
} from '@/services/orbital/energy-imagery';
import type { EventAnchor, EventAnchorKind, EventPair } from '@/services/orbital/event-imagery';
import { ORBITAL_EVIDENCE_EVENT, type OrbitalEvidenceDetail } from '@/services/orbital/evidence-event';
import { isFirmsDetection, type FireDetectionPopupData } from '@/services/orbital/fire-mosaic';
import { naturalEventImageryPolicy } from '@/services/orbital/natural-event-imagery';
import type { ImageryTarget, ObjectImagery } from '@/services/orbital/object-imagery';
import { isSceneStillProcessing } from '@/services/orbital/scene-processing';
import type { AIDataCenter, ConflictZone, MilitaryBase, NaturalEvent, NewsLocationMarker, NuclearFacility, Port, StrategicWaterway } from '@/types';
import { setTrustedHtml, trustedHtml } from '@/utils/dom-utils';
import { escapeHtml } from '@/utils/sanitize';

/** An image older than this is shown in the staleness colour. */
export const IMAGE_STALE_MS = 14 * 86_400_000;

/** Optical sensors for a datacenter's latest image, best resolution first; each prefers its clear scenes. */
const DATACENTER_PROFILES = ['sentinel-2', 'landsat'] as const;

interface PointData { lat: number; lon: number }
interface EventPointData { latitude: number; longitude: number; timestamp?: string | number }

/** The objects that carry an imagery row, or null for every other popup. */
export function imageryTargetFor(type: string, data: unknown): ImageryTarget | null {
  switch (type) {
    case 'base': {
      const b = data as MilitaryBase;
      return { kind: 'site', origin: { list: 'military-base', id: b.id }, point: { lat: b.lat, lon: b.lon } };
    }
    case 'port': {
      const p = data as Port;
      return { kind: 'site', origin: { list: 'port', id: p.id }, point: { lat: p.lat, lon: p.lon } };
    }
    case 'nuclear': {
      const n = data as NuclearFacility;
      return { kind: 'site', origin: { list: 'nuclear-facility', id: n.id }, point: { lat: n.lat, lon: n.lon } };
    }
    case 'waterway': {
      const w = data as StrategicWaterway;
      return { kind: 'site', origin: { list: 'chokepoint', id: w.id }, point: { lat: w.lat, lon: w.lon } };
    }
    case 'conflict': {
      const c = data as ConflictZone;
      return { kind: 'site', origin: { list: 'conflict-zone', id: c.id }, point: { lat: c.center[1], lon: c.center[0] } };
    }
    case 'reservoirLevel': {
      const r = data as PointData;
      // The reservoir card names its next ICESat-2 crossing; a second "next pass" would compete with it.
      // Its radar water extent has its own row, so the image here is the latest optical one.
      return { kind: 'point', point: { lat: r.lat, lon: r.lon }, ownNextPass: true, optical: true };
    }
    case 'iranEvent': {
      const e = data as EventPointData;
      return Number.isFinite(e.latitude) && Number.isFinite(e.longitude) ? { kind: 'point', point: { lat: e.latitude, lon: e.longitude } } : null;
    }
    case 'natEvent': {
      const e = data as NaturalEvent;
      if (!Number.isFinite(e.lat) || !Number.isFinite(e.lon)) return null;
      const policy = naturalEventImageryPolicy(e.category);
      if (!policy) return null;
      if (policy.mode === 'geostationary') {
        const advisoryMs = stormAdvisoryMs(e);
        return {
          kind: 'geostationary',
          point: { lat: e.lat, lon: e.lon },
          advisoryMs,
          cropHalfSizeKm: policy.cropHalfSizeKm,
          evidenceKey: policy.evidenceKey,
        };
      }
      return {
        kind: 'point',
        point: { lat: e.lat, lon: e.lon },
        preferredProfiles: policy.latestProfiles,
        compareProfiles: policy.compareProfiles,
        evidenceKey: policy.evidenceKey,
        ...(policy.fallbackEvidenceKey ? { fallbackEvidenceKey: policy.fallbackEvidenceKey } : {}),
      };
    }
    case 'fireDetection': {
      const f = data as PointData;
      return isFirmsDetection(data) ? { kind: 'point', point: { lat: f.lat, lon: f.lon } } : null;
    }
    case 'news': {
      const n = data as PointData;
      return Number.isFinite(n.lat) && Number.isFinite(n.lon) ? { kind: 'point', point: { lat: n.lat, lon: n.lon } } : null;
    }
    case 'datacenter': {
      // Only a point geocoded to the facility itself: city, region and unpinned rows (most Epoch rows are
      // jittered by kilometres) would show a crop that may not contain the datacenter at all. A building
      // does not change week to week, so the newest clear optical scene beats the newest cloudy one.
      const d = data as AIDataCenter;
      return d.locationPrecision === 'site' && Number.isFinite(d.lat) && Number.isFinite(d.lon)
        ? { kind: 'point', point: { lat: d.lat, lon: d.lon }, optical: true, preferredProfiles: DATACENTER_PROFILES }
        : null;
    }
    case 'storageFacility':
      return storageFacilityImageryTarget(data as StorageFacilityImageryInput);
    case 'pipeline': {
      const p = data as { id?: string; clickPoint?: { lat?: number; lon?: number } | null } | null | undefined;
      return nearestPipelineStationImageryTarget(p?.id, p?.clickPoint)?.target ?? null;
    }
    default:
      return null;
  }
}

/** Optional subtitle for a popup's imagery row (e.g. the nearest station name on a pipeline click). */
export function imagerySubtitleFor(type: string, data: unknown): string | undefined {
  if (type === 'pipeline') {
    const p = data as { id?: string; clickPoint?: { lat?: number; lon?: number } | null } | null | undefined;
    return nearestPipelineStationImageryTarget(p?.id, p?.clickPoint)?.name;
  }
  return undefined;
}

const validTime = (ms: number): number | null => (Number.isFinite(ms) && ms > 0 ? ms : null);

/**
 * Latest advisory timestamp for a storm event. GDACS stores storm start (`fromdate`)
 * in `date` (and mirrors it onto synthetic `agency: 'GDACS'` observations), so active
 * GDACS storms without a newer non-GDACS agency observation or track point leave
 * `advisoryMs` unset to fetch the latest live geostationary frame.
 */
function stormAdvisoryMs(e: NaturalEvent): number | undefined {
  let latest: number | null = null;
  const consider = (raw: number) => {
    const ms = validTime(raw);
    if (ms !== null && (latest === null || ms > latest)) latest = ms;
  };
  for (const obs of e.agencyObservations ?? []) {
    if (!e.closed && obs.agency === 'GDACS') continue;
    consider(obs.observedAt);
  }
  for (const pt of e.pastTrack ?? []) consider(pt.timestamp);
  const isGdacs = e.sourceName === 'GDACS' || e.id?.startsWith('gdacs-');
  if (!isGdacs || e.closed) consider(new Date(e.date).getTime());
  return latest ?? undefined;
}

/**
 * The anchor time and meaning for imagery comparison (#10713 unit 2, #12253), or null for objects
 * with no single date: sites (conflict zones included), and every popup without an imagery row. Outages
 * have no row: their point is the country's centroid, not the place that went dark.
 */
export function eventAnchorFor(type: string, data: unknown): EventAnchor | null {
  const target = imageryTargetFor(type, data);
  if (!target || target.kind === 'geostationary') return null;
  switch (type) {
    case 'iranEvent': {
      const { timestamp } = data as EventPointData;
      const ms = timestamp === undefined ? null : validTime(typeof timestamp === 'number' || /^\d+$/.test(timestamp) ? Number(timestamp) : Date.parse(timestamp));
      return ms === null ? null : { kind: 'occurrence', timeMs: ms };
    }
    case 'natEvent': {
      const { startedAt, date } = data as NaturalEvent;
      const ms = (startedAt ? validTime(new Date(startedAt).getTime()) : null) ?? validTime(new Date(date).getTime());
      return ms === null ? null : { kind: 'occurrence', timeMs: ms };
    }
    case 'fireDetection': {
      const ms = validTime((data as FireDetectionPopupData).detected_at!);
      return ms === null ? null : { kind: 'occurrence', timeMs: ms };
    }
    case 'news': {
      const { firstSeen, timestamp } = data as NewsLocationMarker;
      const ms = (firstSeen ? validTime(new Date(firstSeen).getTime()) : null)
        ?? (timestamp ? validTime(new Date(timestamp).getTime()) : null);
      return ms === null ? null : { kind: 'report', timeMs: ms };
    }
    default:
      return null;
  }
}

/** Whether a popup of this type and data gets the imagery row. */
export function hasImageryRow(type: string, data: unknown, enabled = true): boolean {
  return enabled && imageryTargetFor(type, data) !== null;
}

const label = (key: string, params?: Record<string, string>) => escapeHtml(t(`orbitalWatch.popup.${key}`, params));

export function evidenceDetailFor(target: ImageryTarget): OrbitalEvidenceDetail {
  return target.kind === 'point' && target.cropHalfSizeKm !== undefined
    ? { ...target.point, cropHalfSizeKm: target.cropHalfSizeKm }
    : target.point;
}

export function renderImageryRow(subtitle?: string): string {
  const title = subtitle ? `${label('title')} · ${escapeHtml(subtitle)}` : label('title');
  return `<div class="popup-section popup-imagery" data-orbital-imagery aria-live="polite">
    <span class="section-label">${title}</span>
    <div class="popup-imagery-body"><span class="popup-imagery-status">${label('loading')}</span></div>
  </div>`;
}

/**
 * Seam for the change-flag row. Flags stay in shadow until #10708, so this
 * renders nothing; the row goes here once confirmed flags are public.
 */
export function renderChangeFlagRow(_imagery: ObjectImagery): string {
  return '';
}

let cachedUtcTag = '';
let cachedUtcFmt: Intl.DateTimeFormat | null = null;
let cachedDayTag = '';
let cachedDayFmt: Intl.DateTimeFormat | null = null;

export const formatUtc = (ms: number): string => {
  const tag = getCurrentLanguageTag();
  if (tag !== cachedUtcTag || !cachedUtcFmt) {
    cachedUtcTag = tag;
    cachedUtcFmt = new Intl.DateTimeFormat(tag, {
      day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'UTC', timeZoneName: 'short',
    });
  }
  return cachedUtcFmt.format(ms);
};

/** A scene's STAC `datetime` as shown to users; a value that does not parse is shown as sent. */
export function formatSceneTime(datetime: string): string {
  const ms = Date.parse(datetime);
  return Number.isFinite(ms) ? formatUtc(ms) : datetime;
}

const PROFILE_NAMES: Record<string, string> = {
  'sentinel-2': 'Sentinel-2',
  'sentinel-1': 'Sentinel-1 radar',
  landsat: 'Landsat',
  geostationary: 'Geostationary weather',
};
const profileName = (id: string) => PROFILE_NAMES[id] ?? id;
const latestSourceName = (latest: NonNullable<ObjectImagery['latest']>) => latest.sourceLabel ?? profileName(latest.profileId);

function renderNextPass(imagery: ObjectImagery): string {
  if (imagery.nextPassPending) return '…';
  return imagery.nextPass
    ? `${escapeHtml(formatUtc(imagery.nextPass.timeMs))}<span class="popup-imagery-source">${escapeHtml(imagery.nextPass.satellite)}</span>`
    : label('noPass');
}

export const formatDay = (ms: number): string => {
  const tag = getCurrentLanguageTag();
  if (tag !== cachedDayTag || !cachedDayFmt) {
    cachedDayTag = tag;
    cachedDayFmt = new Intl.DateTimeFormat(tag, {
      day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
    });
  }
  return cachedDayFmt.format(ms);
};

/** Before/after is Pro (#10713 tier table): Pro opens it, everyone else sees where it is unlocked. */
export type EventCompareAccess = 'open' | 'locked';

function renderEventCompare(access: EventCompareAccess | null, kind: EventAnchorKind = 'occurrence'): string {
  const openKey = kind === 'report' ? 'compareReport' : 'compareEvent';
  const lockedKey = kind === 'report' ? 'compareReportLocked' : 'compareEventLocked';
  if (access === 'open') {
    return `<button type="button" class="popup-imagery-open popup-imagery-compare" data-orbital-event-compare>${label(openKey)}</button>
      <span class="popup-imagery-status" data-orbital-event-status hidden></span>`;
  }
  if (access === 'locked') {
    return `<a class="popup-imagery-compare-locked" href="/pro#pricing" target="_blank" rel="noopener" data-orbital-event-compare-locked>${label(lockedKey)}</a>`;
  }
  return '';
}

function latestCredit(latest: NonNullable<ObjectImagery['latest']>): string {
  if (latest.archive === 'nasa-gibs') return IMAGE_CREDIT.gibs;
  if (latest.archive === 'eumetsat') return IMAGE_CREDIT.eumetsat;
  return sceneCredit(latest.profileId, latest.datetime);
}

/** The credit line: the shown image's archive credit, and CelesTrak once a next pass is shown. */
function renderCredit(imagery: ObjectImagery, showNextPass: boolean): string {
  const credits = [
    imagery.latest ? latestCredit(imagery.latest) : '',
    showNextPass && imagery.nextPass ? IMAGE_CREDIT.celestrak : '',
  ].filter(Boolean);
  return credits.map((credit) => `<span class="popup-imagery-source">${escapeHtml(credit)}</span>`).join('');
}

export interface ImageryDetailsOptions {
  evidenceKey?: string;
  fallbackEvidenceKey?: string;
  primaryProfileId?: string;
  noImageKey?: string;
  /** When the dated event began; a latest scene taken before it is marked as predating the event. */
  eventStartMs?: number;
}

const predatesEvent = (sceneMs: number, eventStartMs: number | undefined) =>
  eventStartMs !== undefined && Number.isFinite(sceneMs) && sceneMs < eventStartMs;

export function renderImageryDetails(
  imagery: ObjectImagery,
  nowMs: number,
  showNextPass = true,
  eventCompare: EventCompareAccess | null = null,
  anchorKind: EventAnchorKind = 'occurrence',
  options: ImageryDetailsOptions = {},
): string {
  const latestMs = imagery.latest ? Date.parse(imagery.latest.datetime) : NaN;
  const stale = Number.isFinite(latestMs) && nowMs - latestMs > IMAGE_STALE_MS;
  const latest = imagery.latest && Number.isFinite(latestMs)
    ? `<span data-orbital-latest-time>${escapeHtml(formatUtc(latestMs))}</span><span class="popup-imagery-source">${escapeHtml(latestSourceName(imagery.latest))}</span>`
    : label(imagery.imageSearchFailed ? 'unavailable' : (options.noImageKey ?? 'noImage'));
  const predates = imagery.latest && options.eventStartMs !== undefined
    ? `<span class="popup-imagery-predates" data-orbital-predates-event${predatesEvent(latestMs, options.eventStartMs) ? '' : ' hidden'}>${label('predatesEvent', { date: formatDay(options.eventStartMs) })}</span>`
    : '';
  const next = renderNextPass(imagery);
  const isFallbackSensor = Boolean(
    imagery.latest
      && options.fallbackEvidenceKey
      && options.primaryProfileId
      && (options.primaryProfileId === 'sentinel-1'
        ? imagery.latest.profileId !== 'sentinel-1'
        : imagery.latest.profileId === 'sentinel-1'),
  );
  const resolvedEvidenceKey = isFallbackSensor ? options.fallbackEvidenceKey : options.evidenceKey;
  const evidenceLine = resolvedEvidenceKey
    ? `<span class="popup-imagery-evidence" data-orbital-evidence-kind>${label(resolvedEvidenceKey)}</span>`
    : '';
  return `${evidenceLine}${imagery.latest ? '<div class="popup-imagery-frame" data-orbital-image></div>' : ''}
    <div class="popup-stats popup-imagery-stats">
      <div class="popup-stat${stale ? ' popup-imagery-stale' : ''}" data-orbital-latest-stat><span class="stat-label">${label('latest')}</span><span class="stat-value">${latest}${predates}</span></div>
      ${showNextPass ? `<div class="popup-stat"><span class="stat-label">${label('nextPass')}</span><span class="stat-value" data-orbital-next-pass>${next}</span></div>` : ''}
    </div>
    <div class="popup-imagery-credit" data-orbital-credit>${renderCredit(imagery, showNextPass)}</div>
    ${renderChangeFlagRow(imagery)}
    <div class="popup-imagery-actions">
      <button type="button" class="popup-imagery-open" data-orbital-open-evidence>${label('openEvidence')}</button>
      ${renderEventCompare(eventCompare, anchorKind)}
    </div>`;
}

type FindEventPair = typeof import('@/services/orbital/event-imagery').findEventPair;

type LoadObjectImagery = typeof import('@/services/orbital/object-imagery').loadObjectImagery;

/** Loaded when a row mounts, so the pass client and archive search stay out of the popup's chunk. */
let objectImageryModule: Promise<typeof import('@/services/orbital/object-imagery')> | null = null;
const loadObjectImagery: LoadObjectImagery = (...args) => {
  if (!objectImageryModule) {
    objectImageryModule = import('@/services/orbital/object-imagery').catch((err) => {
      objectImageryModule = null;
      throw err;
    });
  }
  return objectImageryModule.then(({ loadObjectImagery }) => loadObjectImagery(...args));
};

/** Loaded on the first click, so the archive search code stays out of the popup's chunk. */
const loadFindEventPair: FindEventPair = (...args) =>
  import('@/services/orbital/event-imagery').then(({ findEventPair }) => findEventPair(...args));

export interface EventCompareHooks {
  anchor: EventAnchor;
  access: EventCompareAccess;
  onOpen: (target: ImageryTarget, anchor: EventAnchor, pair: Extract<EventPair, { status: 'ok' }>) => void;
  findPair?: FindEventPair;
}

export interface ImageryRowHooks {
  onOpenEvidence: (target: ImageryTarget) => void;
  onLayout: () => void;
  load?: LoadObjectImagery;
  now?: () => number;
  /** The before/after around a dated event; absent for objects without one. */
  eventCompare?: EventCompareHooks;
}

/**
 * What is missing from the pair. An older event's window stops some days after it, so a missing
 * after side says how far the search looked rather than that nothing has come since.
 */
function noPairText(pair: Extract<EventPair, { status: 'none' }>, eventMs: number, nowMs: number, date: string): string {
  if (pair.missing === 'before') return t('orbitalWatch.popup.compareNoBefore', { date });
  if (pair.windowEndMs >= nowMs) return t('orbitalWatch.popup.compareNoAfter', { date });
  return t('orbitalWatch.popup.compareNoAfterWindow', { date, days: Math.round((pair.windowEndMs - eventMs) / 86_400_000) });
}

/** Searches the archive around the event from the popup, then hands the pair to the viewer, or says in place what is missing. */
function bindEventCompare(body: HTMLElement, target: ImageryTarget, hooks: ImageryRowHooks, signal: AbortSignal): void {
  const compare = hooks.eventCompare;
  const button = body.querySelector<HTMLButtonElement>('[data-orbital-event-compare]');
  const status = body.querySelector<HTMLElement>('[data-orbital-event-status]');
  if (!compare || !button || !status) return;
  const date = formatDay(compare.anchor.timeMs);
  const say = (text: string) => {
    status.textContent = text;
    status.hidden = false;
    hooks.onLayout();
  };
  button.addEventListener('click', () => {
    button.disabled = true;
    say(t('orbitalWatch.popup.compareSearching', { date }));
    const find = compare.findPair ?? loadFindEventPair;
    const nowMs = (hooks.now ?? Date.now)();
    const findOptions = target.kind === 'point' && target.compareProfiles?.length
      ? { signal, profiles: target.compareProfiles }
      : { signal };
    void find(target.point, compare.anchor.timeMs, nowMs, findOptions).catch((): EventPair => ({ status: 'failed' })).then((pair) => {
      if (signal.aborted) return;
      button.disabled = false;
      if (pair.status === 'ok') {
        status.hidden = true;
        compare.onOpen(target, compare.anchor, pair);
        return;
      }
      say(pair.status === 'none' ? noPairText(pair, compare.anchor.timeMs, nowMs, date) : t('orbitalWatch.popup.compareFailed'));
    });
  });
}

/** Fills the row in place; the returned dispose aborts the lookup and frees the image. */
export function mountImageryRow(root: HTMLElement, target: ImageryTarget, hooks: ImageryRowHooks): () => void {
  const controller = new AbortController();
  let release = () => {};
  const body = root.querySelector<HTMLElement>('.popup-imagery-body');
  const load = hooks.load ?? loadObjectImagery;
  if (!body) return () => {};
  const showNextPass = target.kind !== 'geostationary' && !(target.kind === 'point' && target.ownNextPass);
  const detailsOptions: ImageryDetailsOptions = {
    evidenceKey: target.kind !== 'site' ? target.evidenceKey : undefined,
    fallbackEvidenceKey: target.kind === 'point' ? target.fallbackEvidenceKey : undefined,
    primaryProfileId: target.kind === 'point' ? target.preferredProfiles?.[0] : undefined,
    noImageKey: target.kind === 'geostationary' ? 'noGeostationary' : undefined,
    eventStartMs: hooks.eventCompare?.anchor.kind === 'occurrence' ? hooks.eventCompare.anchor.timeMs : undefined,
  };
  let early: ObjectImagery | null = null;
  const paint = async (imagery: ObjectImagery) => {
    setTrustedHtml(body, trustedHtml(renderImageryDetails(imagery, (hooks.now ?? Date.now)(), showNextPass, hooks.eventCompare?.access ?? null, hooks.eventCompare?.anchor.kind ?? 'occurrence', detailsOptions), 'imagery row markup escapes every value'));
    body.querySelector('[data-orbital-open-evidence]')?.addEventListener('click', () => hooks.onOpenEvidence(target));
    bindEventCompare(body, target, hooks, controller.signal);
    hooks.onLayout();
    const frame = body.querySelector<HTMLElement>('[data-orbital-image]');
    if (!frame || !imagery.latest) return;
    const { latest } = imagery;
    const result = await loadArchiveImage(latest.archive, latest.candidates, { signal: controller.signal });
    if (result.status !== 'ok') {
      if (controller.signal.aborted) return;
      if (isSceneStillProcessing(result.failure, { profileId: latest.profileId, acquiredMs: Date.parse(latest.datetime) }, (hooks.now ?? Date.now)())) {
        const note = document.createElement('span');
        note.className = 'popup-imagery-status';
        note.dataset.orbitalImageProcessing = '';
        note.textContent = t('orbitalWatch.tile.processing');
        frame.replaceWith(note);
      } else {
        const note = document.createElement('span');
        note.className = 'popup-imagery-status';
        note.dataset.orbitalImageFailed = '';
        note.textContent = t('orbitalWatch.popup.unavailable');
        frame.replaceWith(note);
      }
      hooks.onLayout();
      return;
    }
    if (controller.signal.aborted) return result.image.release();
    release = result.image.release;
    const loadedDatetime = latest.candidateDatetimes?.[result.image.index];
    if (loadedDatetime && loadedDatetime !== latest.datetime) {
      const loadedMs = Date.parse(loadedDatetime);
      if (Number.isFinite(loadedMs)) {
        const timeEl = body.querySelector<HTMLElement>('[data-orbital-latest-time]');
        if (timeEl) timeEl.textContent = formatUtc(loadedMs);
        const statEl = body.querySelector<HTMLElement>('[data-orbital-latest-stat]');
        if (statEl) statEl.classList.toggle('popup-imagery-stale', (hooks.now ?? Date.now)() - loadedMs > IMAGE_STALE_MS);
        const predatesEl = body.querySelector<HTMLElement>('[data-orbital-predates-event]');
        if (predatesEl) predatesEl.hidden = !predatesEvent(loadedMs, detailsOptions.eventStartMs);
      }
    }
    const img = document.createElement('img');
    img.alt = t('orbitalWatch.popup.imageAlt', { source: latestSourceName(latest) });
    img.decoding = 'async';
    img.src = result.image.objectUrl;
    frame.appendChild(img);
    hooks.onLayout();
  };
  // The image paints as soon as it is known; the next pass fills its stat when the pass worker answers.
  let earlyPaint: Promise<void> = Promise.resolve();
  const onImageReady = (imagery: ObjectImagery) => {
    if (controller.signal.aborted) return;
    early = imagery;
    earlyPaint = paint(imagery);
  };
  void load(target, controller.signal, onImageReady).then(async (imagery) => {
    if (controller.signal.aborted) return;
    const nextPassCell = body.querySelector<HTMLElement>('[data-orbital-next-pass]');
    if (early && early.latest === imagery.latest && early.imageSearchFailed === imagery.imageSearchFailed && (nextPassCell || !showNextPass)) {
      if (nextPassCell) setTrustedHtml(nextPassCell, trustedHtml(renderNextPass(imagery), 'next pass markup escapes every value'));
      const creditCell = body.querySelector<HTMLElement>('[data-orbital-credit]');
      if (creditCell) setTrustedHtml(creditCell, trustedHtml(renderCredit(imagery, showNextPass), 'credit markup escapes every value'));
      hooks.onLayout();
      return earlyPaint;
    }
    return paint(imagery);
  }).catch(() => {
    if (controller.signal.aborted) return;
    setTrustedHtml(body, trustedHtml(`<span class="popup-imagery-status">${label('unavailable')}</span>`, 'static locale string'));
    hooks.onLayout();
  });
  return () => {
    controller.abort();
    release();
  };
}

export interface DrawerImageryItem {
  target: ImageryTarget;
  subtitle?: string;
}

export interface DrawerImageryMount {
  key: string;
  rows: HTMLElement[];
  dispose: () => void;
}

/**
 * Keeps one or more imagery rows mounted inside a detail drawer across innerHTML
 * re-renders (e.g. when a disruption timeline resolves), reusing the live DOM nodes
 * for the same key and disposing lookups/blob URLs when the key changes or closes.
 */
export function syncDrawerImageryRows(
  current: DrawerImageryMount | null,
  slot: HTMLElement | null,
  key: string | null,
  items: readonly DrawerImageryItem[],
): DrawerImageryMount | null {
  if (!slot || !key || items.length === 0) {
    current?.dispose();
    return null;
  }
  if (current?.key === key) {
    slot.replaceChildren(...current.rows);
    return current;
  }
  current?.dispose();
  slot.replaceChildren();
  const rows: HTMLElement[] = [];
  const disposers: Array<() => void> = [];
  for (const item of items) {
    const holder = document.createElement('div');
    setTrustedHtml(holder, trustedHtml(renderImageryRow(item.subtitle), 'imagery row markup escapes every value'));
    const row = holder.firstElementChild as HTMLElement | null;
    if (!row) continue;
    slot.appendChild(row);
    rows.push(row);
    disposers.push(mountImageryRow(row, item.target, {
      onLayout: () => {},
      onOpenEvidence: (picked) => {
        window.dispatchEvent(new CustomEvent(ORBITAL_EVIDENCE_EVENT, { detail: evidenceDetailFor(picked) }));
      },
    }));
  }
  return {
    key,
    rows,
    dispose: () => {
      for (const dispose of disposers) dispose();
      for (const row of rows) row.remove();
    },
  };
}
