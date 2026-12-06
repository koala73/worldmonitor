import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { initTestI18n } from './helpers/i18n.mts';

import type { DailyMosaicRow, GeostationaryRow } from '@/services/orbital/archive-gibs';
import type { MatchedAcquisition, OrbitalEvidence } from '@/services/orbital/match';
import type { SceneHistory } from '@/services/orbital/scene-history';
import { OrbitalWatchPage, setOrbitalDisplayZone } from '@/components/OrbitalWatchPage';
import { IMAGE_CREDIT } from '@/services/orbital/credits';
import { ArchiveImageError } from '@/services/orbital/archive-image';
import type { ArchiveFailure } from '@/services/orbital/archive-result';
import {
  openOrbitalImageViewer,
  sceneFromAcquisition,
  scenesFromFrame,
  scenesFromMosaic,
  subjectForEvent,
  subjectForImage,
  type ViewerDependencies,
} from '@/components/OrbitalImageViewer';

const NOW = Date.UTC(2026, 10, 13, 12);
const DAY = 86_400_000;
const point = { lat: 25.2048, lon: 55.2708 };
const crop = (id: string) => `https://planetarycomputer.microsoft.com/api/data/v1/item/bbox/55.25,25.18,55.29,25.22.png?collection=sentinel-2-l2a&item=${id}`;

function scene(daysAgo: number, cloudCoverPct: number | null, over: Partial<MatchedAcquisition> = {}): MatchedAcquisition {
  const startMs = NOW - daysAgo * DAY;
  return {
    key: `sentinel-2c:1:${startMs}`, profileId: 'sentinel-2', platform: 'sentinel-2c', orbit: 1, startMs, endMs: startMs + 5_000, items: [],
    pass: null, condition: 'clear', cloudCoverPct, sunElevationDeg: 40, resolutionM: 10, imageUrl: crop(`S2C_${daysAgo}`), ...over,
  };
}

const meteosat: GeostationaryRow = {
  kind: 'geostationary', archive: 'eumetsat', source: 'Meteosat-12', layer: 'mtg_fd:rgb_geocolour', noradId: 54_743, cadenceMinutes: 10,
  latest: { time: new Date(NOW - 600_000).toISOString(), imageUrl: 'https://view.eumetsat.int/geoserver/wms?SERVICE=WMS&REQUEST=GetMap&LAYERS=mtg_fd%3Argb_geocolour&CRS=EPSG%3A4326&BBOX=25.1,55.1,25.3,55.4', fallbacks: [] },
};

const history = (scenes: MatchedAcquisition[]): ViewerDependencies['searchHistory'] => vi.fn(async (): Promise<SceneHistory> => ({ status: 'ok', scenes }));
/** Fake loads paint from `blob:test/<n>`, which `sourceOf` maps back to the archive URL. */
const sources: string[] = [];
const released = new Set<string>();
const paintOf = (url: string) => {
  const objectUrl = `blob:test/${sources.push(url) - 1}`;
  return { objectUrl, index: 0, release: () => { released.add(objectUrl); } };
};
const sourceOf = (src: string | null) => (src?.startsWith('blob:test/') ? sources[Number(src.slice(10))]! : src);
const srcOf = (selector: string) => sourceOf(viewer()!.querySelector(selector)!.getAttribute('src'));
const loaded: ViewerDependencies['loadImage'] = async (_archive, url) => paintOf(url);
const viewer = () => document.querySelector<HTMLElement>('.oiv-dialog');
const viewerText = () => viewer()?.textContent ?? '';
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const showChange = () => viewer()!.querySelector<HTMLButtonElement>('[data-action="mode"][data-mode="change"]')!.click();
const compareStatus = () => viewer()!.querySelector('.oiv-compare [role="status"]')?.textContent;

function open(selected: MatchedAcquisition, deps: ViewerDependencies, others: MatchedAcquisition[] = [], returnFocusTo: HTMLElement | null = null) {
  return openOrbitalImageViewer({ point, nowMs: NOW, selected: sceneFromAcquisition(selected), scenes: others.map(sceneFromAcquisition), historyProfile: selected.profileId }, returnFocusTo, { loadImage: loaded, ...deps });
}

beforeAll(async () => {
  await initTestI18n();
});

beforeEach(() => {
  sources.length = 0;
  released.clear();
  // The viewer's own loader fetches the image and paints it from an object URL named after its source.
  vi.stubGlobal('fetch', vi.fn(async (input: string) => new Response(new Blob([new Uint8Array(sources.push(String(input)) - 1)], { type: 'image/png' }))));
  vi.stubGlobal('createImageBitmap', async () => ({ close: () => {} }));
  vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => `blob:test/${(blob as Blob).size}`);
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => { released.add(url); });
});

afterEach(() => {
  document.querySelector<HTMLButtonElement>('.oiv-close')?.click();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('orbital image viewer', () => {
  it('shows the opened image with its source credit and a north arrow from the crop grid', async () => {
    const landsat = scene(3, 5, { profileId: 'landsat', platform: 'landsat-9', key: 'landsat-9:1:x' });
    open(landsat, { searchHistory: history([]) });
    await settle();
    expect(srcOf('img.oiv-image')).toBe(landsat.imageUrl);
    expect(viewerText()).toContain(IMAGE_CREDIT.usgs);
    expect(viewer()!.querySelector('.oiv-north')!.getAttribute('aria-label')).toBe('North up');
  });

  it('offers a retry when the archive image fails, and paints it once the retry loads', async () => {
    const landsat = scene(3, 5, { profileId: 'landsat', platform: 'landsat-9', key: 'landsat-9:1:x' });
    let fail = true;
    open(landsat, { searchHistory: history([]), loadImage: async (_archive, url) => { if (fail) throw new Error('image failed: timeout'); return paintOf(url); } });
    await vi.waitFor(() => expect(viewer()!.querySelector('[role="alert"] [data-action="retry-image"]')).not.toBeNull());
    expect(viewer()!.querySelector('img.oiv-image')).toBeNull();
    fail = false;
    viewer()!.querySelector<HTMLButtonElement>('[data-action="retry-image"]')!.click();
    await vi.waitFor(() => expect(srcOf('img.oiv-image')).toBe(landsat.imageUrl));
  });

  describe('a crop the archive has not served yet', () => {
    const radar = (hoursAgo: number) => scene(hoursAgo / 24, null, { profileId: 'sentinel-1', platform: 'sentinel-1c', key: `sentinel-1c:${hoursAgo}` });
    const stage = async (selected: MatchedAcquisition, failure: ArchiveFailure) => {
      vi.spyOn(Date, 'now').mockReturnValue(NOW);
      open(selected, { searchHistory: history([]), loadImage: async () => { throw new ArchiveImageError(failure); } });
      await vi.waitFor(() => expect(viewer()!.querySelector('[data-action="retry-image"]')).not.toBeNull());
      return viewer()!.querySelector<HTMLElement>('.oiv-stage')!;
    };
    const notFound: ArchiveFailure = { archive: 'planetary-computer', reason: 'http-status', httpStatus: 404 };

    it('reads as still processing for a Sentinel-1 scene under a day old that answers 404', async () => {
      const el = await stage(radar(3), notFound);
      expect(el.dataset.state).toBe('processing');
      expect(el.getAttribute('role')).toBe('status');
      expect(el.textContent).toContain('Scene still processing. Try again later.');
    });

    it('stays a failure for an older Sentinel-1 404, a fresh Sentinel-1 non-404 and a fresh 404 from another mission', async () => {
      for (const [selected, failure] of [
        [radar(30), notFound],
        [radar(3), { archive: 'planetary-computer', reason: 'http-status', httpStatus: 502 }],
        [scene(3 / 24, 5), notFound],
      ] as Array<[MatchedAcquisition, ArchiveFailure]>) {
        const el = await stage(selected, failure);
        expect(el.dataset.state, selected.key).toBeUndefined();
        expect(el.getAttribute('role')).toBe('alert');
        expect(el.textContent).toContain('Scene did not load');
        document.querySelector<HTMLButtonElement>('.oiv-close')?.click();
      }
    });
  });

  it('credits EUMETSAT on a Meteosat frame and offers no time-lapse for a single frame', () => {
    openOrbitalImageViewer({ point, nowMs: NOW, selected: scenesFromFrame(meteosat)[0]!, scenes: [], historyProfile: null }, null, {});
    expect(viewerText()).toContain(IMAGE_CREDIT.eumetsat);
    expect(viewerText()).not.toContain(IMAGE_CREDIT.gibsAcknowledgement);
    expect(viewer()!.querySelector('[data-action="timelapse"]')).toBeNull();
  });

  it('opens a weather frame on the frame its thumbnail fell back to, keeping the earlier frames as other dates', () => {
    const earlier = { time: new Date(NOW - 1_200_000).toISOString(), imageUrl: `${meteosat.latest!.imageUrl}&TIME=earlier` };
    const frame: GeostationaryRow = { ...meteosat, latest: { ...meteosat.latest!, fallbacks: [earlier] } };
    const evidence: OrbitalEvidence = { passes: [], acquisitions: [], mosaics: [], frames: [frame], bestView: null, status: 'complete', failures: [], unansweredProfiles: [] };
    const subject = subjectForImage(evidence, { kind: 'frame', key: frame.layer }, { point, nowMs: NOW })!;
    expect(subject.selected.imageUrl).toBe(meteosat.latest!.imageUrl);
    expect(subject.scenes.map((scene) => scene.imageUrl)).toEqual([meteosat.latest!.imageUrl, earlier.imageUrl]);
    expect(subjectForImage(evidence, { kind: 'frame', key: frame.layer }, { point, nowMs: NOW }, earlier.imageUrl)!.selected.imageUrl).toBe(earlier.imageUrl);
    expect(subjectForImage({ ...evidence, frames: [meteosat] }, { kind: 'frame', key: frame.layer }, { point, nowMs: NOW })!.scenes).toEqual([]);
  });

  it('opens a daily mosaic on the day its thumbnail stepped back to', () => {
    const days = [{ date: '2026-11-13', imageUrl: 'https://gibs.earthdata.nasa.gov/wms/epsg4326/best/wms.cgi?TIME=2026-11-13' }, { date: '2026-11-12', imageUrl: 'https://gibs.earthdata.nasa.gov/wms/epsg4326/best/wms.cgi?TIME=2026-11-12' }];
    const mosaic: DailyMosaicRow = { kind: 'daily-mosaic', archive: 'nasa-gibs', source: 'MODIS Terra', layer: 'MODIS_Terra_CorrectedReflectance_TrueColor', noradId: 25994, days };
    const evidence: OrbitalEvidence = { passes: [], acquisitions: [], mosaics: [mosaic], frames: [], bestView: null, status: 'complete', failures: [], unansweredProfiles: [] };
    expect(subjectForImage(evidence, { kind: 'mosaic', key: mosaic.layer }, { point, nowMs: NOW })!.selected.imageUrl).toBe(days[0]!.imageUrl);
    expect(subjectForImage(evidence, { kind: 'mosaic', key: mosaic.layer }, { point, nowMs: NOW }, days[1]!.imageUrl)!.selected.imageUrl).toBe(days[1]!.imageUrl);
  });

  it('leaves the day the thumbnail found blank at the point out of compare', () => {
    const days = ['2026-11-13', '2026-11-12', '2026-11-11'].map((date) => ({ date, imageUrl: `https://gibs.earthdata.nasa.gov/wms/epsg4326/best/wms.cgi?TIME=${date}` }));
    const mosaic: DailyMosaicRow = { kind: 'daily-mosaic', archive: 'nasa-gibs', source: 'MODIS Terra', layer: 'MODIS_Terra_CorrectedReflectance_TrueColor', noradId: 25994, days };
    const evidence: OrbitalEvidence = { passes: [], acquisitions: [], mosaics: [mosaic], frames: [], bestView: null, status: 'complete', failures: [], unansweredProfiles: [] };
    const blank = days[0]!.imageUrl;
    const subject = subjectForImage(evidence, { kind: 'mosaic', key: mosaic.layer }, { point, nowMs: NOW }, days[1]!.imageUrl, (url) => url === blank)!;
    expect(subject.selected.imageUrl).toBe(days[1]!.imageUrl);
    expect(subject.scenes.map((scene) => scene.dateLabel)).toEqual(['2026-11-12', '2026-11-11']);
  });

  it('searches the history only once Compare is chosen, and once per viewer', async () => {
    const selected = scene(1, 5);
    const searchHistory = history([selected, scene(40, 3)]);
    open(selected, { searchHistory });
    await settle();
    expect(searchHistory, 'opening the viewer searches nothing').not.toHaveBeenCalled();
    expect(viewer()!.querySelector('[data-mode="change"]'), 'compare is offered before the history is known').not.toBeNull();
    showChange();
    expect(compareStatus()).toBe('Searching 60 days of archive scenes');
    await settle();
    expect(searchHistory).toHaveBeenCalledTimes(1);
    expect(searchHistory).toHaveBeenCalledWith(point, 'sentinel-2', NOW, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(viewer()!.querySelector('.oiv-slider')).not.toBeNull();
    viewer()!.querySelector<HTMLButtonElement>('[data-mode="image"]')!.click();
    showChange();
    await settle();
    expect(searchHistory, 'returning to Compare reuses the answer').toHaveBeenCalledTimes(1);
  });

  it('searches the history on open when the viewer opens straight into Compare', async () => {
    const selected = scene(1, 5);
    const earlier = scene(40, 3);
    const searchHistory = history([selected, earlier]);
    openOrbitalImageViewer({ point, nowMs: NOW, selected: sceneFromAcquisition(selected), scenes: [], historyProfile: 'sentinel-2' }, null, { loadImage: loaded, searchHistory }, { compareKey: earlier.key });
    await settle();
    await settle();
    expect(searchHistory).toHaveBeenCalledTimes(1);
    expect(srcOf('.oiv-before')).toBe(earlier.imageUrl);
  });

  it('offers compare until the history shows no second scene of the same collection', async () => {
    const selected = scene(1, 5);
    const radar = scene(40, null, { profileId: 'sentinel-1', platform: 'sentinel-1c', key: 'sentinel-1c:1:x' });
    open(selected, { searchHistory: history([selected]) }, [radar]);
    await settle();
    showChange();
    await settle();
    expect(viewer()!.querySelector('.oiv-slider'), 'a radar scene is no baseline for an optical one').toBeNull();
    expect(compareStatus()).toBe('No second scene in this collection.');
    viewer()!.querySelector<HTMLButtonElement>('[data-mode="image"]')!.click();
    expect(viewer()!.querySelector('[data-mode="change"]'), 'once history found none, compare is no longer offered').toBeNull();

    document.querySelector<HTMLButtonElement>('.oiv-close')!.click();
    open(selected, { searchHistory: history([selected, scene(20, 5)]) });
    await settle();
    showChange();
    await settle();
    expect(viewer()!.querySelectorAll('.oiv-slider img')).toHaveLength(2);
    expect(viewer()!.querySelector('input[type="range"]')).not.toBeNull();
  });

  it('compares only point crops, never whole-scene previews with other footprints', async () => {
    const preview = (id: string) => `https://sentinel-cogs.s3.us-west-2.amazonaws.com/sentinel-s1-l1c/${id}/preview.jpg`;
    const radar = (daysAgo: number) => scene(daysAgo, null, { profileId: 'sentinel-1', platform: 'sentinel-1c', key: `sentinel-1c:${daysAgo}`, imageUrl: preview(`S1C_${daysAgo}`) });
    const searchHistory = history([radar(1), radar(13), radar(25), radar(37), radar(49)]);
    open(radar(1), { searchHistory, loadImage: loaded }, [radar(13)]);
    await settle();
    expect(viewer()!.querySelector('img.oiv-image')).not.toBeNull();
    expect(viewer()!.querySelector('.oiv-north')).toBeNull();
    expect(viewer()!.querySelector('[data-mode="change"]')).toBeNull();
    expect(viewer()!.querySelector('[data-action="timelapse"]')).toBeNull();
    expect(viewerText()).toContain('Archive orientation; north not marked');
    expect(searchHistory).not.toHaveBeenCalled();

    document.querySelector<HTMLButtonElement>('.oiv-close')!.click();
    const earthSearchOnly = scene(40, 5, { key: 'sentinel-2c:1:es', imageUrl: preview('S2C_es') });
    open(scene(1, 5), { searchHistory: history([earthSearchOnly]) }, [earthSearchOnly]);
    await settle();
    showChange();
    await settle();
    expect(compareStatus(), 'a whole-scene preview is no second scene').toBe('No second scene in this collection.');
    expect(viewer()!.querySelector('.oiv-slider')).toBeNull();
    expect(viewer()!.querySelector(`.oiv-date[data-key="${earthSearchOnly.key}"]`)).toBeNull();
  });

  it('shows the large crop with a reticle, scale bar, two-line caption and metadata column', async () => {
    open(scene(1, 5), { searchHistory: history([]) });
    await settle();
    expect(viewer()!.querySelector('.oiv-stage .oiv-reticle')).not.toBeNull();
    expect(viewer()!.querySelector('.oiv-scale')!.textContent).toBe('2 KM');
    expect([...viewer()!.querySelectorAll('.oiv-caption span')].map((line) => line.textContent)).toEqual([
      'SENTINEL-2C · THU 12 NOV · 12:00 UTC',
      '10 M · 24 h ago · Clear',
    ]);
    const meta = Object.fromEntries([...viewer()!.querySelectorAll('.oiv-meta div')].map((cell) => [cell.querySelector('dt')!.textContent, cell.querySelector('dd')!.textContent]));
    expect(meta).toMatchObject({ Pixel: '10M', 'Scene cloud': '5%', 'Sun elev.': '40°' });
  });

  it('defaults the compare picker to the nearest clear scene at least 30 days away', async () => {
    const selected = scene(1, 5);
    const nearButRecent = scene(10, 2);
    const farButCloudy = scene(32, 6, { condition: 'cloud' });
    const expected = scene(38, 8);
    const further = scene(55, 1);
    open(selected, { searchHistory: history([selected, nearButRecent, farButCloudy, expected, further]) });
    await settle();
    showChange();
    await settle();
    const pressed = viewer()!.querySelector<HTMLElement>('.oiv-date[aria-pressed="true"]')!;
    expect(pressed.dataset.key).toBe(expected.key);
    expect(srcOf('.oiv-before')).toBe(expected.imageUrl);

    viewer()!.querySelector<HTMLButtonElement>(`.oiv-date[data-key="${nearButRecent.key}"]`)!.click();
    await settle();
    expect(srcOf('.oiv-before')).toBe(nearButRecent.imageUrl);
  });

  it('leaves dates cloudy at the point out of the compare list until cloudy dates are asked for', async () => {
    const selected = scene(1, 5);
    // #11947: scene-wide cloud does not decide it. The point was read for these, and for the last it was not.
    const cloudy = [scene(8, 5, { condition: 'cloud' }), scene(15, 2, { condition: 'cloud-shadow' }), scene(22, 31, { condition: 'unknown' })];
    const hazy = scene(29, 25, { condition: 'unknown' });
    const clear = scene(36, 58);
    open(selected, { searchHistory: history([selected, ...cloudy, hazy, clear]) });
    await settle();
    showChange();
    await settle();
    const dates = () => [...viewer()!.querySelectorAll<HTMLElement>('.oiv-date')].map((date) => date.dataset.key);
    expect(dates()).toEqual([hazy.key, clear.key]);
    const toggle = viewer()!.querySelector<HTMLButtonElement>('[data-action="show-cloudy"]')!;
    expect(toggle.textContent).toBe('Include cloudy dates (3)');
    toggle.click();
    expect(dates()).toEqual([...cloudy, hazy, clear].map((s) => s.key));
    expect(viewer()!.querySelector('[data-action="show-cloudy"]')!.getAttribute('aria-pressed')).toBe('true');
  });

  it('takes the history\'s cloud reading at the point when the lookup could not read that scene', async () => {
    const selected = scene(1, 5);
    const unreadByLookup = scene(33, 5, { condition: 'unknown' });
    const readByHistory = { ...unreadByLookup, condition: 'cloud' as const };
    const expected = scene(40, 9);
    open(selected, { searchHistory: history([selected, readByHistory, expected]) }, [unreadByLookup]);
    await settle();
    showChange();
    await settle();
    const dates = [...viewer()!.querySelectorAll<HTMLElement>('.oiv-date')].map((date) => date.dataset.key);
    expect(dates).toEqual([expected.key]);
    expect(viewer()!.querySelector<HTMLElement>('.oiv-date[aria-pressed="true"]')!.dataset.key).toBe(expected.key);
  });

  it('shows the history\'s point reading for the open scene when the lookup could not read it', async () => {
    const selected = scene(1, 5, { condition: 'unknown' });
    const expected = scene(40, 9);
    open(selected, { searchHistory: history([{ ...selected, condition: 'cloud' }, expected]) });
    await settle();
    showChange();
    await settle();
    viewer()!.querySelector<HTMLButtonElement>('[data-mode="image"]')!.click();
    const meta = Object.fromEntries([...viewer()!.querySelectorAll('.oiv-meta div')].map((cell) => [cell.querySelector('dt')!.textContent, cell.querySelector('dd')!.textContent]));
    expect(meta['Cloud at point']).toBe('cloud at this spot');
    expect(srcOf('.oiv-stage img.oiv-image')).toBe(selected.imageUrl);
  });

  it('labels each compare date by the cloud at the point, and as scene cloud when the point was not read', async () => {
    const selected = scene(1, 5);
    const clearAtPoint = scene(17, 58);
    const unchecked = scene(24, 12, { condition: 'unknown' });
    const cloudAtPoint = scene(37, 14, { condition: 'cloud' });
    const shadowAtPoint = scene(52, 6, { condition: 'cloud-shadow' });
    open(selected, { searchHistory: history([selected, clearAtPoint, unchecked, cloudAtPoint, shadowAtPoint]) });
    await settle();
    showChange();
    await settle();
    viewer()!.querySelector<HTMLButtonElement>('[data-action="show-cloudy"]')!.click();
    const label = (key: string) => viewer()!.querySelector(`.oiv-date[data-key="${key}"] .oiv-date-cloud`)?.textContent;
    expect(label(clearAtPoint.key)).toBe('Clear');
    expect(label(unchecked.key)).toBe('Scene 12% cloud');
    expect(label(cloudAtPoint.key)).toBe('Cloud at point');
    expect(label(shadowAtPoint.key)).toBe('Shadow at point');
  });

  it('opens Compare on a date clear at the point, never one only clear across the scene', async () => {
    // Stromboli, 2 Dec 2026: 30 Oct was 13.6% cloud across the scene with cloud over the island.
    const selected = scene(1, 0);
    const oct30 = scene(34, 13.6, { condition: 'cloud' });
    const oct28 = scene(36, 0.5);
    open(selected, { searchHistory: history([selected, oct30, oct28]) });
    await settle();
    showChange();
    await settle();
    expect(viewer()!.querySelector<HTMLElement>('.oiv-date[aria-pressed="true"]')!.dataset.key).toBe(oct28.key);
    expect(viewer()!.querySelector(`.oiv-date[data-key="${oct30.key}"]`), 'hidden until cloudy dates are asked for').toBeNull();
  });

  it('shows the before and after split only once both dates have decoded', async () => {
    const selected = scene(1, 5);
    const other = scene(36, 4);
    const pending = new Map<string, () => void>();
    open(selected, {
      searchHistory: history([selected, other]),
      loadImage: (_archive, url) => new Promise((resolve) => pending.set(url, () => resolve(paintOf(url)))),
    });
    await settle();
    showChange();
    await settle();
    const status = () => viewer()!.querySelector('.oiv-compare [role="status"]')!.textContent;
    expect(viewer()!.querySelector('.oiv-slider')).toBeNull();
    expect(status()).toBe('Frames loaded: 0 of 2');
    pending.get(selected.imageUrl!)!();
    await settle();
    expect(viewer()!.querySelector('.oiv-slider')).toBeNull();
    expect(status()).toBe('Frames loaded: 1 of 2');
    pending.get(other.imageUrl!)!();
    await settle();
    expect(srcOf('.oiv-before')).toBe(other.imageUrl);
    expect(srcOf('.oiv-after')).toBe(selected.imageUrl);
    expect([...viewer()!.querySelectorAll('.oiv-chip')].map((chip) => chip.textContent)).toEqual(['8 OCT 2026', '12 NOV 2026']);
  });

  it('moves the compare default to a clear scene from history once it arrives, unless a date was picked', async () => {
    const selected = scene(1, 5);
    const pressed = () => viewer()!.querySelector<HTMLElement>('.oiv-date[aria-pressed="true"]')!.dataset.key;
    const recentClear = scene(4, 12);
    const clearMonthAgo = scene(35, 3);
    open(selected, { searchHistory: history([selected, recentClear, clearMonthAgo]) }, [recentClear]);
    showChange();
    expect(pressed()).toBe(recentClear.key);
    await settle();
    expect(pressed()).toBe(clearMonthAgo.key);

    document.body.replaceChildren();
    open(selected, { searchHistory: history([selected, recentClear, clearMonthAgo]) }, [recentClear]);
    showChange();
    viewer()!.querySelector<HTMLButtonElement>(`.oiv-date[data-key="${recentClear.key}"]`)!.click();
    await settle();
    expect(pressed()).toBe(recentClear.key);
  });

  it('keeps Escape working after the focused tab is replaced', async () => {
    open(scene(1, 5), { searchHistory: history([scene(1, 5), scene(40, 3)]) });
    await settle();
    const tab = viewer()!.querySelector<HTMLButtonElement>('[data-mode="change"]')!;
    tab.focus();
    tab.click();
    expect(document.activeElement?.closest('.oiv-dialog')).toBe(viewer());
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(viewer()).toBeNull();
  });

  it('names the archive that timed out instead of implying there are no earlier scenes', async () => {
    const searchHistory = vi.fn(async (): Promise<SceneHistory> => ({ status: 'failed', failure: { archive: 'planetary-computer', reason: 'timeout' } }));
    open(scene(1, 5), { searchHistory });
    await settle();
    showChange();
    await settle();
    expect(compareStatus()).toContain('Microsoft Planetary Computer timed out; older scenes are missing.');
    expect(viewerText().match(/timed out/g), 'stated once, on the stage').toHaveLength(1);
    searchHistory.mockResolvedValueOnce({ status: 'ok', scenes: [scene(1, 5), scene(40, 3)] });
    viewer()!.querySelector<HTMLButtonElement>('[data-action="retry-history"]')!.click();
    await settle();
    await settle();
    expect(searchHistory).toHaveBeenCalledTimes(2);
    expect(viewer()!.querySelector('.oiv-slider')).not.toBeNull();
  });

  it('offers a retry instead of searching forever when the history search throws', async () => {
    const searchHistory = vi.fn(async (): Promise<SceneHistory> => { throw new Error('unexpected'); });
    open(scene(1, 5), { searchHistory });
    await settle();
    showChange();
    await settle();
    expect(compareStatus()).not.toBe('Searching 60 days of archive scenes');
    expect(compareStatus()).toContain('returned an error; older scenes are missing.');
    searchHistory.mockResolvedValueOnce({ status: 'ok', scenes: [scene(1, 5), scene(40, 3)] });
    viewer()!.querySelector<HTMLButtonElement>('[data-action="retry-history"]')!.click();
    await settle();
    await settle();
    expect(searchHistory).toHaveBeenCalledTimes(2);
    expect(viewer()!.querySelector('.oiv-slider')).not.toBeNull();
  });

  it('names the archive the history searched when a radar history search throws', async () => {
    const searchHistory = vi.fn(async (): Promise<SceneHistory> => { throw new Error('unexpected'); });
    open(scene(1, null, { profileId: 'sentinel-1', key: 'sentinel-1c:1:radar' }), { searchHistory });
    await settle();
    showChange();
    await settle();
    expect(compareStatus()).toContain('Earth Search');
    expect(compareStatus()).not.toContain('Planetary Computer');
  });

  it('never renders an image from a host outside the archive allowlist', async () => {
    const selected = scene(1, 5);
    open(selected, { searchHistory: history([selected, scene(40, 3, { imageUrl: 'https://evil.example/x.png' })]) });
    await settle();
    showChange();
    await settle();
    expect([...document.querySelectorAll('img')].every((img) => new URL(sourceOf(img.getAttribute('src'))!).hostname === 'planetarycomputer.microsoft.com')).toBe(true);
    expect(compareStatus(), 'an image off the allowlist is no second scene').toBe('No second scene in this collection.');
  });
});

describe('viewer images and the point', () => {
  const pointHost = /(^|\.)(planetarycomputer\.microsoft\.com|gibs\.earthdata\.nasa\.gov|view\.eumetsat\.int)$/;
  const imageSrcs = () => [...document.querySelectorAll('.oiv-dialog img')].map((img) => img.getAttribute('src') ?? '');
  const onPointHost = (src: string) => { try { return pointHost.test(new URL(src).hostname); } catch { return false; } };

  it('paints the image and both compare sides from blob: URLs and releases them on a date change and on close', async () => {
    const selected = scene(1, 5);
    const first = scene(36, 4);
    const second = scene(50, 2);
    openOrbitalImageViewer({ point, nowMs: NOW, selected: sceneFromAcquisition(selected), scenes: [], historyProfile: 'sentinel-2' }, null, { searchHistory: history([selected, first, second]) });
    await vi.waitFor(() => expect(imageSrcs()).toHaveLength(1));
    expect(imageSrcs().every((src) => src.startsWith('blob:') && !onPointHost(src))).toBe(true);
    expect(srcOf('img.oiv-image')).toBe(selected.imageUrl);

    showChange();
    await vi.waitFor(() => expect(viewer()!.querySelector('.oiv-slider')).not.toBeNull());
    expect(imageSrcs()).toHaveLength(2);
    expect(imageSrcs().every((src) => src.startsWith('blob:') && !onPointHost(src))).toBe(true);
    const firstBlob = viewer()!.querySelector('.oiv-before')!.getAttribute('src')!;
    expect(sourceOf(firstBlob)).toBe(first.imageUrl);

    viewer()!.querySelector<HTMLButtonElement>(`.oiv-date[data-key="${second.key}"]`)!.click();
    await vi.waitFor(() => expect(srcOf('.oiv-before')).toBe(second.imageUrl));
    expect(imageSrcs().every((src) => src.startsWith('blob:') && !onPointHost(src))).toBe(true);
    expect(released.has(firstBlob), 'the date left is released').toBe(true);
    const shown = imageSrcs();
    expect(shown.some((src) => released.has(src))).toBe(false);

    document.querySelector<HTMLButtonElement>('.oiv-close')!.click();
    expect(shown.every((src) => released.has(src)), 'closing releases every blob').toBe(true);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('paints a weather frame only once loaded, and leaves no blob from a load that lands after close', async () => {
    let finish: (() => void) | null = null;
    vi.stubGlobal('fetch', vi.fn((input: string) => new Promise<Response>((resolve) => {
      finish = () => resolve(new Response(new Blob([new Uint8Array(sources.push(String(input)) - 1)], { type: 'image/png' })));
    })));
    const viewerPage = openOrbitalImageViewer({ point, nowMs: NOW, selected: scenesFromFrame(meteosat)[0]!, scenes: [], historyProfile: null }, null, {});
    await settle();
    expect(imageSrcs()).toHaveLength(0);
    expect(viewer()!.querySelector('.oiv-skeleton')).not.toBeNull();
    viewerPage.close();
    finish!();
    await settle();
    await settle();
    const created = vi.mocked(URL.createObjectURL).mock.results.map((result) => result.value as string);
    expect(created.every((src) => released.has(src)), 'a load that lands after close leaves no blob behind').toBe(true);
    expect(imageSrcs()).toHaveLength(0);
  });
});

describe('opening the viewer from the lookup sheet', () => {
  it('returns focus to the evidence sheet when the image that opened the viewer was re-rendered away', async () => {
    const sheet = Object.assign(document.createElement('section'), { className: 'imagery-evidence-sheet', tabIndex: -1 });
    document.body.append(sheet);
    onTestFinished(() => sheet.remove());
    open(scene(2, 5), {}, [], document.createElement('button'));
    await vi.waitFor(() => expect(viewer()).not.toBeNull());
    viewer()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(viewer()).toBeNull();
    expect(document.activeElement).toBe(sheet);
  });

  it('opens from the latest image, and Escape closes only the viewer and returns focus to that image', async () => {
    const acquisition = scene(2, 5);
    const evidence: OrbitalEvidence = { passes: [], acquisitions: [acquisition], mosaics: [], frames: [], bestView: acquisition, status: 'complete', failures: [], unansweredProfiles: [] };
    const page = new OrbitalWatchPage({ onClose: vi.fn(), onRetry: vi.fn() });
    page.open(point, null);
    page.render({ kind: 'passes', lookup: { point, window: { startMs: NOW - 30 * DAY, endMs: NOW + 2 * DAY }, nowMs: NOW, catalog: { status: 'fresh', fetchedAt: NOW, inventoryVersion: 't' }, passes: [], satellites: [], daylight: [], computedOn: 'worker' }, archives: { kind: 'answered', evidence } });
    expect(subjectForImage(evidence, { kind: 'acquisition', key: acquisition.key }, { point, nowMs: NOW })!.selected.imageUrl).toBe(acquisition.imageUrl);

    const trigger = document.querySelector<HTMLButtonElement>('[data-section="latest"] [data-action="view-image"]')!;
    trigger.click();
    await vi.waitFor(() => expect(viewer()).not.toBeNull());
    expect(document.activeElement).toBe(viewer());

    viewer()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(viewer()).toBeNull();
    expect(page.isOpen).toBe(true);
    expect(document.activeElement).toBe(trigger);
    page.close();
  });

  it('drops a viewer whose chunk lands after the sheet reopened at another place', async () => {
    const acquisition = scene(2, 5);
    const evidence: OrbitalEvidence = { passes: [], acquisitions: [acquisition], mosaics: [], frames: [], bestView: acquisition, status: 'complete', failures: [], unansweredProfiles: [] };
    const state = (at: typeof point) => ({ kind: 'passes' as const, lookup: { point: at, window: { startMs: NOW - 30 * DAY, endMs: NOW + 2 * DAY }, nowMs: NOW, catalog: { status: 'fresh' as const, fetchedAt: NOW, inventoryVersion: 't' }, passes: [], satellites: [], daylight: [], computedOn: 'worker' as const }, archives: { kind: 'answered' as const, evidence } });
    const page = new OrbitalWatchPage({ onClose: vi.fn(), onRetry: vi.fn() });
    page.open(point, null);
    page.render(state(point));
    document.querySelector<HTMLButtonElement>('[data-section="latest"] [data-action="view-image"]')!.click();
    page.close();
    const elsewhere = { lat: 48.85, lon: 2.35 };
    page.open(elsewhere, null);
    page.render(state(elsewhere));
    await import('@/components/OrbitalImageViewer');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(viewer()).toBeNull();
    page.close();
  });

  it('opens the hero image from the sheet summary', async () => {
    const acquisition = scene(2, 5);
    const evidence: OrbitalEvidence = { passes: [], acquisitions: [acquisition], mosaics: [], frames: [], bestView: acquisition, status: 'complete', failures: [], unansweredProfiles: [] };
    const page = new OrbitalWatchPage({ onClose: vi.fn(), onRetry: vi.fn() });
    page.open(point, null);
    page.render({ kind: 'passes', lookup: { point, window: { startMs: NOW - 30 * DAY, endMs: NOW + 2 * DAY }, nowMs: NOW, catalog: { status: 'fresh', fetchedAt: NOW, inventoryVersion: 't' }, passes: [], satellites: [], daylight: [], computedOn: 'worker' }, archives: { kind: 'answered', evidence } });
    await vi.waitFor(() => expect(document.querySelector('[data-section="latest"] .ow-tile img[src^="blob:"]')).not.toBeNull());
    document.querySelector<HTMLButtonElement>('[data-section="latest"] [data-action="view-image"]')!.click();
    await vi.waitFor(() => expect(viewer()).not.toBeNull());
    await vi.waitFor(() => expect(sourceOf(viewer()!.querySelector('img.oiv-image')?.getAttribute('src') ?? null)).toBe(acquisition.imageUrl));
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url) === acquisition.imageUrl), 'the viewer reuses the sheet\'s copy').toHaveLength(1);
    document.querySelector<HTMLButtonElement>('.oiv-close')!.click();
    expect(released.size, 'closing the viewer leaves the sheet\'s copy alone').toBe(0);
    page.close();
  });
});

describe('before and after anchored on a map event', () => {
  it('opens on the pair either side of the event, searches the window ending after it, and marks the event among the dates', async () => {
    const eventMs = NOW - 40 * DAY;
    const before = scene(45, 3);
    const after = scene(35, 2);
    const scenes = [scene(20, 1), after, before, scene(55, 4)];
    const searchHistory = history(scenes);
    const windowEndMs = eventMs + 30 * DAY;
    openOrbitalImageViewer(subjectForEvent(point, eventMs, { status: 'ok', profileId: 'sentinel-2', windowEndMs, scenes, before, after }, NOW), null,
      { loadImage: loaded, searchHistory }, { compareKey: before.key });
    await settle();
    await settle();

    expect(searchHistory).toHaveBeenCalledWith(point, 'sentinel-2', windowEndMs, expect.anything());
    expect(srcOf('img.oiv-before')).toBe(before.imageUrl);
    expect(srcOf('img.oiv-after')).toBe(after.imageUrl);
    expect(viewer()!.querySelector('.oiv-event')!.textContent).toBe('Event 4 OCT 2026');
    const list = [...viewer()!.querySelectorAll('.oiv-dates > li')].map((li) => li.classList.contains('oiv-date-event') ? 'event' : li.textContent!.slice(0, 11));
    expect(list).toEqual(['24 OCT 2026', 'event', '29 SEP 2026', '19 SEP 2026']);
  });

  it('shows no event mark on a compare opened from the lookup sheet', async () => {
    open(scene(2, 1), { searchHistory: history([scene(40, 2)]) });
    await settle();
    showChange();
    await settle();
    await settle();
    expect(viewer()!.querySelector('.oiv-event')).toBeNull();
    expect(viewer()!.querySelector('.oiv-date-event')).toBeNull();
  });
});
describe('display time-zone consistency with the lookup sheet', () => {
  afterEach(() => {
    setOrbitalDisplayZone('UTC', 'UTC');
  });

  it('shows the same local time and zone label in the viewer as the lookup sheet for Stromboli (Rome)', async () => {
    const startMs = Date.UTC(2026, 11, 5, 16, 55);
    const nowMs = Date.UTC(2026, 11, 6, 5, 7);
    const radar = scene(0, null, {
      key: 'sentinel-1a:stromboli',
      profileId: 'sentinel-1',
      platform: 'sentinel-1a',
      startMs,
      endMs: startMs + 5_000,
      condition: 'not-applicable',
      sunElevationDeg: null,
    });
    setOrbitalDisplayZone('Europe/Rome', 'UTC+1');
    openOrbitalImageViewer(
      { point: { lat: 38.789, lon: 15.213 }, nowMs, selected: sceneFromAcquisition(radar), scenes: [], historyProfile: 'sentinel-1' },
      null,
      { loadImage: loaded, searchHistory: history([]) },
    );
    await settle();
    expect([...viewer()!.querySelectorAll('.oiv-caption span')][0]!.textContent).toBe('SENTINEL-1A · SAT 5 DEC · 17:55 UTC+1');
    const meta = Object.fromEntries([...viewer()!.querySelectorAll('.oiv-meta div')].map((cell) => [cell.querySelector('dt')!.textContent, cell.querySelector('dd')!.textContent]));
    expect(meta.Acquired).toBe('17:55 UTC+1');
    expect(meta.Date).toBe('SAT 5 DEC');
  });

  it('rolls dates over midnight in the active display zone for caption, metadata, and compare chips', async () => {
    const lateUtc = Date.UTC(2026, 11, 5, 23, 30);
    const earlierUtc = Date.UTC(2026, 10, 1, 23, 45);
    const selected = scene(0, 4, { key: 's2:late', startMs: lateUtc, endMs: lateUtc + 5_000 });
    const earlier = scene(0, 6, { key: 's2:earlier', startMs: earlierUtc, endMs: earlierUtc + 5_000, imageUrl: crop('S2C_earlier') });
    setOrbitalDisplayZone('Europe/Rome', 'UTC+1');
    openOrbitalImageViewer(
      { point: { lat: 38.789, lon: 15.213 }, nowMs: lateUtc + 3_600_000, selected: sceneFromAcquisition(selected), scenes: [sceneFromAcquisition(earlier)], historyProfile: 'sentinel-2' },
      null,
      { loadImage: loaded, searchHistory: history([selected, earlier]) },
    );
    await settle();
    expect([...viewer()!.querySelectorAll('.oiv-caption span')][0]!.textContent).toBe('SENTINEL-2C · SUN 6 DEC · 00:30 UTC+1');
    const meta = Object.fromEntries([...viewer()!.querySelectorAll('.oiv-meta div')].map((cell) => [cell.querySelector('dt')!.textContent, cell.querySelector('dd')!.textContent]));
    expect(meta.Acquired).toBe('00:30 UTC+1');
    expect(meta.Date).toBe('SUN 6 DEC');

    showChange();
    await settle();
    await settle();
    expect([...viewer()!.querySelectorAll('.oiv-chip')].map((chip) => chip.textContent)).toEqual(['2 NOV 2026', '6 DEC 2026']);
    expect([...viewer()!.querySelectorAll('.oiv-date span:first-child')].map((el) => el.textContent)).toEqual(['2 NOV 2026']);
  });

  it('keeps daily archive mosaics on their UTC calendar day in display zones west of UTC', async () => {
    const mosaic: DailyMosaicRow = {
      kind: 'daily-mosaic',
      archive: 'nasa-gibs',
      source: 'MODIS',
      layer: 'MODIS_Terra_CorrectedReflectance_TrueColor',
      noradId: 25994,
      days: [
        { date: '2026-11-12', imageUrl: 'https://gibs.earthdata.nasa.gov/wms/epsg4326/best/wms.cgi?CRS=EPSG:4326&BBOX=-74.1,40.6,-73.9,40.8&TIME=2026-11-12' },
        { date: '2026-11-11', imageUrl: 'https://gibs.earthdata.nasa.gov/wms/epsg4326/best/wms.cgi?CRS=EPSG:4326&BBOX=-74.1,40.6,-73.9,40.8&TIME=2026-11-11' },
      ],
    };
    setOrbitalDisplayZone('America/New_York', 'EST');
    const scenes = scenesFromMosaic(mosaic);
    openOrbitalImageViewer(
      { point: { lat: 40.71, lon: -74.01 }, nowMs: NOW, selected: scenes[0]!, scenes, historyProfile: null },
      null,
      { loadImage: loaded },
    );
    await settle();
    expect([...viewer()!.querySelectorAll('.oiv-caption span')][0]!.textContent).toBe('MODIS · THU 12 NOV · 00:00 UTC');
    showChange();
    await settle();
    expect([...viewer()!.querySelectorAll('.oiv-chip')].map((chip) => chip.textContent)).toEqual(['11 NOV 2026', '12 NOV 2026']);
  });

  it('keeps map-popup event comparisons in UTC even when an unrelated local lookup sheet is open', async () => {
    const eventMs = Date.UTC(2026, 11, 5, 20, 0);
    const before = scene(0, 4, { key: 's2:before', startMs: Date.UTC(2026, 11, 4, 21, 0), endMs: Date.UTC(2026, 11, 4, 21, 0, 5), imageUrl: crop('S2C_before') });
    const after = scene(0, 6, { key: 's2:after', startMs: Date.UTC(2026, 11, 6, 21, 0), endMs: Date.UTC(2026, 11, 6, 21, 0, 5), imageUrl: crop('S2C_after') });
    setOrbitalDisplayZone('Asia/Tokyo', 'UTC+9');
    const subject = subjectForEvent(
      { lat: 51.5, lon: -0.1 },
      eventMs,
      { status: 'ok', profileId: 'sentinel-2', before, after, scenes: [after, before], windowEndMs: after.startMs + 86_400_000 },
      after.startMs + 3_600_000,
    );
    openOrbitalImageViewer(subject, null, { loadImage: loaded }, { compareKey: before.key });
    await settle();
    expect([...viewer()!.querySelectorAll('.oiv-chip')].map((chip) => chip.textContent)).toEqual(['4 DEC 2026', '6 DEC 2026']);
    expect(viewer()!.querySelector('.oiv-event')?.textContent).toContain('5 DEC 2026');
  });
});

describe('same-day scenes in compare dates and chips', () => {
  it('adds UTC time to same-day entries while keeping unique days concise', async () => {
    const selected = scene(0, null, {
      profileId: 'sentinel-1', platform: 'sentinel-1c', orbit: 44,
      startMs: Date.UTC(2026, 11, 5, 16, 55), endMs: Date.UTC(2026, 11, 5, 16, 56),
      key: 'sentinel-1c:44:1', imageUrl: crop('S1C_dec05_pm'),
    });
    const sameDayAsSelected = scene(0, null, {
      profileId: 'sentinel-1', platform: 'sentinel-1d', orbit: 124,
      startMs: Date.UTC(2026, 11, 5, 5, 3), endMs: Date.UTC(2026, 11, 5, 5, 4),
      key: 'sentinel-1d:124:2', imageUrl: crop('S1D_dec05_am'),
    });
    const nov29Pm = scene(6, null, {
      profileId: 'sentinel-1', platform: 'sentinel-1d', orbit: 44,
      startMs: Date.UTC(2026, 10, 29, 16, 56), endMs: Date.UTC(2026, 10, 29, 16, 57),
      key: 'sentinel-1d:44:3', imageUrl: crop('S1D_nov29_pm'),
    });
    const nov29Am = scene(6, null, {
      profileId: 'sentinel-1', platform: 'sentinel-1c', orbit: 124,
      startMs: Date.UTC(2026, 10, 29, 5, 3), endMs: Date.UTC(2026, 10, 29, 5, 4),
      key: 'sentinel-1c:124:4', imageUrl: crop('S1C_nov29_am'),
    });
    const nov17Only = scene(18, null, {
      profileId: 'sentinel-1', platform: 'sentinel-1c', orbit: 124,
      startMs: Date.UTC(2026, 10, 17, 5, 3), endMs: Date.UTC(2026, 10, 17, 5, 4),
      key: 'sentinel-1c:124:5', imageUrl: crop('S1C_nov17'),
    });

    open(selected, { searchHistory: history([selected, sameDayAsSelected, nov29Pm, nov29Am, nov17Only]) });
    await settle();
    showChange();
    await settle();

    const labels = [...viewer()!.querySelectorAll('.oiv-date')].map((button) => button.textContent);
    expect(labels).toEqual([
      '5 DEC 2026 · 05:03 UTC',
      '29 NOV 2026 · 16:56 UTC',
      '29 NOV 2026 · 05:03 UTC',
      '17 NOV 2026',
    ]);

    viewer()!.querySelector<HTMLButtonElement>(`.oiv-date[data-key="${sameDayAsSelected.key}"]`)!.click();
    await settle();
    expect([...viewer()!.querySelectorAll('.oiv-chip')].map((chip) => chip.textContent)).toEqual([
      '5 DEC 2026 · 05:03 UTC',
      '5 DEC 2026 · 16:55 UTC',
    ]);
  });

  it('adds platform name when two same-day scenes share the same UTC minute', async () => {
    const selected = scene(1, 5);
    const s2a = scene(10, 4, {
      platform: 'sentinel-2a', orbit: 79,
      startMs: Date.UTC(2026, 10, 3, 9, 54, 10), endMs: Date.UTC(2026, 10, 3, 9, 54, 20),
      key: 'sentinel-2a:79:1', imageUrl: crop('S2A_nov03'),
    });
    const s2b = scene(10, 6, {
      platform: 'sentinel-2b', orbit: 79,
      startMs: Date.UTC(2026, 10, 3, 9, 54, 45), endMs: Date.UTC(2026, 10, 3, 9, 54, 55),
      key: 'sentinel-2b:79:2', imageUrl: crop('S2B_nov03'),
    });

    open(selected, { searchHistory: history([selected, s2a, s2b]) });
    await settle();
    showChange();
    await settle();

    const labels = [...viewer()!.querySelectorAll('.oiv-date > span:first-child')].map((span) => span.textContent);
    expect(labels).toEqual([
      '3 NOV 2026 · 09:54 UTC · SENTINEL-2B',
      '3 NOV 2026 · 09:54 UTC · SENTINEL-2A',
    ]);
  });
});
