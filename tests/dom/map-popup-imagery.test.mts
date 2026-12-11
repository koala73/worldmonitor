/**
 * #10713 unit 1: the imagery row of a map popup must stop its lookup and free
 * its image when the popup closes or another popup replaces it, and a late
 * answer for the previous object must never paint into the current popup.
 */
import { i18nEngine } from '@/services/i18n';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ArchiveImageResult } from '@/services/orbital/archive-image';
import type { ImageryTarget, ObjectImagery } from '@/services/orbital/object-imagery';
import en from '@/locales/en.json';

const harness = vi.hoisted(() => ({
  archive: [] as Array<{ resolve: (r: ArchiveImageResult) => void; signal?: AbortSignal }>,
  loads: [] as Array<{ target: unknown; signal?: AbortSignal; resolve: (v: unknown) => void; reject: (e: unknown) => void }>,
}));

vi.mock('globe.gl', () => ({ default: vi.fn() }));
vi.mock('@/config/orbital-watch-flag', () => ({ ORBITAL_WATCH_ENABLED: true }));
vi.mock('@/services/orbital/archive-image', () => ({
  loadArchiveImage: vi.fn((_archive: string, _candidates: string[], options: { signal?: AbortSignal } = {}) =>
    new Promise<ArchiveImageResult>((resolve) => harness.archive.push({ resolve, signal: options.signal }))),
}));
vi.mock('@/services/orbital/object-imagery', () => ({
  loadObjectImagery: vi.fn((target: unknown, signal?: AbortSignal) =>
    new Promise((resolve, reject) => harness.loads.push({ target, signal, resolve, reject }))),
}));

import { MapPopup } from '@/components/MapPopup';
import { formatDay, formatSceneTime, imageryTargetFor, mountImageryRow, renderImageryRow, syncDrawerImageryRows } from '@/components/map-popup-imagery';
import { loadArchiveImage } from '@/services/orbital/archive-image';
import { IMAGE_CREDIT } from '@/services/orbital/credits';
import { ORBITAL_EVIDENCE_EVENT, type OrbitalEvidenceDetail } from '@/services/orbital/evidence-event';

const NOW = Date.parse('2026-11-15T12:00:00Z');
const imagery = (datetime = '2026-11-14T10:00:00Z'): ObjectImagery => ({
  latest: { datetime, profileId: 'sentinel-2', archive: 'planetary-computer', candidates: ['https://planetarycomputer.microsoft.com/api/data/v1/item/crop/1,2,3,4.png'] },
  nextPass: { satellite: 'SENTINEL-2B', profileId: 'sentinel-2', timeMs: NOW + 3_600_000 },
});
const okImage = (objectUrl: string, release: () => void): ArchiveImageResult => ({ status: 'ok', image: { objectUrl, index: 0, release } });
const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

beforeAll(() => {
  if (!i18nEngine.isInitialized) {
    i18nEngine.init({ lng: 'en', fallbackLng: 'en', resources: { en: en as Record<string, unknown> } });
  }
});
beforeEach(() => {
  harness.archive.length = 0;
  harness.loads.length = 0;
  vi.mocked(loadArchiveImage).mockClear();
});

function mountRow(load: (target: ImageryTarget, signal?: AbortSignal, onImageReady?: (early: ObjectImagery) => void) => Promise<ObjectImagery>) {
  const holder = document.createElement('div');
  holder.innerHTML = renderImageryRow();
  const row = holder.firstElementChild as HTMLElement;
  document.body.appendChild(row);
  const target: ImageryTarget = { kind: 'point', point: { lat: 10, lon: 20 } };
  const dispose = mountImageryRow(row, target, { onOpenEvidence: vi.fn(), onLayout: vi.fn(), load, now: () => NOW });
  return { row, dispose };
}

describe('mountImageryRow', () => {
  afterEach(() => { document.body.replaceChildren(); });

  describe('a crop the archive has not served yet', () => {
    const radar = (datetime: string): ObjectImagery => ({ ...imagery(datetime), latest: { ...imagery(datetime).latest!, profileId: 'sentinel-1' } });
    const failed = (httpStatus: number): ArchiveImageResult => ({ status: 'failed', failure: { archive: 'planetary-computer', reason: 'http-status', httpStatus } });
    const show = async (found: ObjectImagery, result: ArchiveImageResult) => {
      const { row } = mountRow(async () => found);
      await flush();
      harness.archive[0]!.resolve(result);
      await flush();
      return row;
    };
    const processing = (row: HTMLElement) => row.querySelector('[data-orbital-image-processing]');

    const failedNote = (row: HTMLElement) => row.querySelector('[data-orbital-image-failed]');

    it('reads as still processing for a Sentinel-1 scene under a day old that answers 404', async () => {
      const row = await show(radar('2026-11-15T09:00:00Z'), failed(404));
      expect(processing(row)?.textContent).toBe('Scene still processing. Try again later.');
      expect(failedNote(row)).toBeNull();
      expect(row.querySelector('[data-orbital-image]')).toBeNull();
    });

    it('says the image did not load for an older Sentinel-1 404, a fresh Sentinel-1 non-404 and a fresh 404 from another mission', async () => {
      for (const [found, result] of [
        [radar('2026-11-14T09:00:00Z'), failed(404)],
        [radar('2026-11-15T09:00:00Z'), failed(500)],
        [radar('2026-11-15T09:00:00Z'), { status: 'failed', failure: { archive: 'planetary-computer', reason: 'network' } }],
        [imagery('2026-11-15T09:00:00Z'), failed(404)],
      ] as Array<[ObjectImagery, ArchiveImageResult]>) {
        harness.archive.length = 0;
        const row = await show(found, result);
        expect(processing(row)).toBeNull();
        expect(failedNote(row)?.textContent).toBe(en.orbitalWatch.popup.unavailable);
        expect(row.querySelector('[data-orbital-image]')).toBeNull();
        row.remove();
      }
    });
  });

  it('aborts its lookup on dispose and paints nothing when the answer arrives late', async () => {
    let seen: AbortSignal | undefined;
    let answer!: (v: ObjectImagery) => void;
    const { row, dispose } = mountRow((_t, signal) => { seen = signal; return new Promise((r) => { answer = r; }); });
    const loading = row.querySelector('.popup-imagery-body')!.innerHTML;

    dispose();
    expect(seen?.aborted).toBe(true);
    answer(imagery());
    await flush();

    expect(row.querySelector('.popup-imagery-body')!.innerHTML).toBe(loading);
    expect(row.querySelector('[data-orbital-open-evidence]')).toBeNull();
    expect(loadArchiveImage).not.toHaveBeenCalled();
  });

  it('paints the image from its blob URL and releases it on dispose', async () => {
    const release = vi.fn();
    const { row, dispose } = mountRow(async () => imagery());
    await flush();
    expect(harness.archive).toHaveLength(1);
    harness.archive[0]!.resolve(okImage('blob:popup-image', release));
    await flush();

    const img = row.querySelector<HTMLImageElement>('[data-orbital-image] img');
    expect(img?.getAttribute('src')).toBe('blob:popup-image');
    expect(release).not.toHaveBeenCalled();

    dispose();
    expect(harness.archive[0]!.signal?.aborted).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('releases an image that loads after dispose without painting it', async () => {
    const release = vi.fn();
    const { row, dispose } = mountRow(async () => imagery());
    await flush();
    dispose();
    harness.archive[0]!.resolve(okImage('blob:late-image', release));
    await flush();

    expect(release).toHaveBeenCalledTimes(1);
    expect(row.querySelector('img')).toBeNull();
  });
});

describe('#10758 item 1: the image before the next pass', () => {
  it('paints the image as soon as it is known, then fills the next pass without reloading the image', async () => {
    let finish!: (value: ObjectImagery) => void;
    const early = imagery();
    const { row, dispose } = mountRow((_target, _signal, onImageReady) => {
      onImageReady?.({ ...early, nextPass: null, nextPassPending: true });
      return new Promise<ObjectImagery>((resolve) => { finish = resolve; });
    });
    await flush();
    expect(row.querySelector('[data-orbital-next-pass]')?.textContent).toBe('…');
    expect(harness.archive).toHaveLength(1);
    harness.archive[0]!.resolve(okImage('blob:early', vi.fn()));
    await flush();
    const img = row.querySelector('img');
    expect(img?.getAttribute('src')).toBe('blob:early');

    finish({ ...early });
    await flush();
    expect(row.querySelector('[data-orbital-next-pass]')?.textContent).toContain('SENTINEL-2B');
    expect(row.querySelector('img')).toBe(img);
    expect(loadArchiveImage).toHaveBeenCalledTimes(1);
    dispose();
  });
});

describe('next-pass stat', () => {
  afterEach(() => { document.body.replaceChildren(); });

  const statLabels = async (type: string, data: unknown) => {
    const target = imageryTargetFor(type, data);
    expect(target).not.toBeNull();
    const holder = document.createElement('div');
    holder.innerHTML = renderImageryRow();
    const row = holder.firstElementChild as HTMLElement;
    document.body.appendChild(row);
    mountImageryRow(row, target!, { onOpenEvidence: vi.fn(), onLayout: vi.fn(), load: async () => imagery(), now: () => NOW });
    await flush();
    return [...row.querySelectorAll('.stat-label')].map((el) => el.textContent);
  };

  it('asks for the latest optical image of a reservoir, whose radar extent has its own row', () => {
    expect(imageryTargetFor('reservoirLevel', { lat: 10, lon: 20 })).toEqual({ kind: 'point', point: { lat: 10, lon: 20 }, ownNextPass: true, optical: true });
  });

  it('is left out of a reservoir popup, whose own card names the next ICESat-2 crossing', async () => {
    const labels = await statLabels('reservoirLevel', { lat: 10, lon: 20 });
    expect(labels).toEqual([en.orbitalWatch.popup.latest]);
  });

  it('asks for the latest optical image of a datacenter pinned to its site, and gives none to a city, region or unpinned point', () => {
    const dc = { id: 'sai-x', name: 'X', lat: 50.9, lon: 6.4 };
    expect(imageryTargetFor('datacenter', { ...dc, locationPrecision: 'site' })).toEqual({ kind: 'point', point: { lat: 50.9, lon: 6.4 }, optical: true, preferredProfiles: ['sentinel-2', 'landsat'] });
    for (const locationPrecision of ['city', 'region', 'country', undefined]) {
      expect(imageryTargetFor('datacenter', { ...dc, locationPrecision })).toBeNull();
    }
    expect(imageryTargetFor('datacenter', { ...dc, lat: Number.NaN, locationPrecision: 'site' })).toBeNull();
  });

  it('shows the next pass on a site-pinned datacenter', async () => {
    const labels = await statLabels('datacenter', { id: 'sai-x', lat: 50.9, lon: 6.4, locationPrecision: 'site' });
    expect(labels).toEqual([en.orbitalWatch.popup.latest, en.orbitalWatch.popup.nextPass]);
  });

  it('stays in every other popup', async () => {
    const labels = await statLabels('base', { id: 'b1', lat: 10, lon: 20 });
    expect(labels).toEqual([en.orbitalWatch.popup.latest, en.orbitalWatch.popup.nextPass]);
  });
});

describe('#10768: the imagery row credits its sources', () => {
  afterEach(() => { document.body.replaceChildren(); });

  const credit = (row: HTMLElement) => row.querySelector('[data-orbital-credit]')?.textContent ?? '';
  const withProfile = (profileId: string, datetime = '2026-11-14T10:00:00Z'): ObjectImagery => ({ ...imagery(datetime), latest: { ...imagery(datetime).latest!, profileId } });

  it.each([
    ['sentinel-2', IMAGE_CREDIT.copernicus(2026)],
    ['sentinel-1', IMAGE_CREDIT.copernicus(2026)],
    ['landsat', IMAGE_CREDIT.usgs],
  ])('credits a %s image as the source attribution manifest words it', async (profileId, expected) => {
    const { row, dispose } = mountRow(async () => withProfile(profileId));
    await flush();
    expect(credit(row)).toContain(expected);
    dispose();
  });

  it('dates the Copernicus credit by the year the image was taken', async () => {
    const { row, dispose } = mountRow(async () => withProfile('sentinel-2', '2025-12-31T23:00:00Z'));
    await flush();
    expect(credit(row)).toContain(IMAGE_CREDIT.copernicus(2025));
    dispose();
  });

  it('credits CelesTrak when a next pass is shown, and not when there is none', async () => {
    const shown = mountRow(async () => imagery());
    await flush();
    expect(credit(shown.row)).toContain(IMAGE_CREDIT.celestrak);
    shown.dispose();
    document.body.replaceChildren();

    const none = mountRow(async () => ({ ...imagery(), nextPass: null }));
    await flush();
    expect(none.row.querySelector('[data-orbital-next-pass]')?.textContent).toBe(en.orbitalWatch.popup.noPass);
    expect(credit(none.row)).toContain(IMAGE_CREDIT.copernicus(2026));
    expect(credit(none.row)).not.toContain(IMAGE_CREDIT.celestrak);
    none.dispose();
  });

  it('adds the CelesTrak credit when the next pass fills in after the image', async () => {
    let finish!: (value: ObjectImagery) => void;
    const full = imagery();
    const { row, dispose } = mountRow((_target, _signal, onImageReady) => {
      onImageReady?.({ ...full, nextPass: null, nextPassPending: true });
      return new Promise<ObjectImagery>((resolve) => { finish = resolve; });
    });
    await flush();
    const creditCell = row.querySelector('[data-orbital-credit]');
    expect(credit(row)).not.toContain(IMAGE_CREDIT.celestrak);
    finish(full);
    await flush();
    expect(row.querySelector('[data-orbital-credit]')).toBe(creditCell);
    expect(credit(row)).toContain(IMAGE_CREDIT.celestrak);
    expect(loadArchiveImage).toHaveBeenCalledTimes(1);
    dispose();
  });

  it('gives no credit line when there is no image or pass to credit', async () => {
    const { row, dispose } = mountRow(async () => ({ latest: null, nextPass: null }));
    await flush();
    expect(credit(row)).toBe('');
    dispose();
  });

  it('leaves CelesTrak out of a reservoir popup, which shows no next pass of its own', async () => {
    const holder = document.createElement('div');
    holder.innerHTML = renderImageryRow();
    const row = holder.firstElementChild as HTMLElement;
    document.body.appendChild(row);
    const dispose = mountImageryRow(row, imageryTargetFor('reservoirLevel', { lat: 10, lon: 20 })!, { onOpenEvidence: vi.fn(), onLayout: vi.fn(), load: async () => imagery(), now: () => NOW });
    await flush();
    expect(credit(row)).toBe(IMAGE_CREDIT.copernicus(2026));
    dispose();
  });
});

describe('MapPopup imagery row lifecycle', () => {
  let container: HTMLElement;
  let popup: MapPopup;
  const site = (id: string, name: string, lat: number) => ({ id, name, lat, lon: 50.9, type: 'plant', status: 'active', operator: 'AEOI' });

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    popup = new MapPopup(container);
  });
  afterEach(() => { popup.hide('replacement'); container.remove(); document.body.replaceChildren(); });

  it('a late answer for the replaced object never paints into the current popup', async () => {
    // The imagery loader is imported on demand, so each lookup starts a few ticks after show().
    popup.show({ type: 'nuclear', data: site('n1', 'Bushehr', 28.8) as never, x: 10, y: 10 });
    await vi.waitFor(() => expect(harness.loads).toHaveLength(1));
    popup.show({ type: 'nuclear', data: site('n2', 'Natanz', 33.7) as never, x: 10, y: 10 });
    await vi.waitFor(() => expect(harness.loads).toHaveLength(2));
    expect(harness.loads[0]!.signal?.aborted).toBe(true);
    expect(harness.loads[1]!.signal?.aborted).toBe(false);

    harness.loads[0]!.resolve(imagery('2026-11-01T10:00:00Z'));
    await flush();
    const rows = document.querySelectorAll('[data-orbital-imagery]');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.querySelector('[data-orbital-open-evidence]')).toBeNull();
    expect(loadArchiveImage).not.toHaveBeenCalled();

    harness.loads[1]!.resolve(imagery());
    await flush();
    expect(rows[0]!.querySelector('[data-orbital-open-evidence]')).not.toBeNull();
    expect(harness.archive).toHaveLength(1);
  });

  it('closing the popup aborts the image load and releases a painted image', async () => {
    const release = vi.fn();
    popup.show({ type: 'nuclear', data: site('n1', 'Bushehr', 28.8) as never, x: 10, y: 10 });
    await vi.waitFor(() => expect(harness.loads).toHaveLength(1));
    harness.loads[0]!.resolve(imagery());
    await flush();
    harness.archive[0]!.resolve(okImage('blob:shown', release));
    await flush();
    expect(document.querySelector<HTMLImageElement>('[data-orbital-image] img')?.getAttribute('src')).toBe('blob:shown');

    popup.hide();
    expect(harness.loads[0]!.signal?.aborted).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('replacing the popup while its image is loading releases that image when it lands', async () => {
    const release = vi.fn();
    popup.show({ type: 'nuclear', data: site('n1', 'Bushehr', 28.8) as never, x: 10, y: 10 });
    await vi.waitFor(() => expect(harness.loads).toHaveLength(1));
    harness.loads[0]!.resolve(imagery());
    await flush();
    popup.show({ type: 'nuclear', data: site('n2', 'Natanz', 33.7) as never, x: 10, y: 10 });
    expect(harness.archive[0]!.signal?.aborted).toBe(true);

    harness.archive[0]!.resolve(okImage('blob:stale', release));
    await flush();
    expect(release).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-orbital-image] img')).toBeNull();
  });

  it('mounts the imagery row on above-ground storage facility popups, forwards cropHalfSizeKm on Open evidence, and omits it for UGS/SPR and pipelines', async () => {
    expect(imageryTargetFor('storageFacility', { id: 'rotterdam-hub', facilityType: 'crude_tank_farm', lat: 51.9, lon: 4.0, cropHalfSizeKm: 10 }))
      .toEqual({ kind: 'point', point: { lat: 51.9, lon: 4.0 }, cropHalfSizeKm: 10 });
    expect(imageryTargetFor('storageFacility', { id: 'rehden', facilityType: 'ugs', lat: 52.58, lon: 8.44 })).toBeNull();
    expect(imageryTargetFor('storageFacility', { id: 'bryan-mound', facilityType: 'spr', lat: 28.92, lon: -95.38 })).toBeNull();
    expect(imageryTargetFor('pipeline', { id: 'druzhba', name: 'Druzhba', type: 'oil', status: 'operating', points: [[49.4, 52.6], [14.06, 52.32]] })).toBeNull();
    expect(imageryTargetFor('pipeline', {
      id: 'keystone',
      name: 'Keystone',
      type: 'oil',
      status: 'operating',
      points: [[-111.3, 52.67], [-96.77, 35.98]],
      clickPoint: { lat: 38.68, lon: -97.05 },
    })).toEqual({ kind: 'point', point: { lat: 38.6733, lon: -97.0445 } });

    popup.show({
      type: 'storageFacility',
      data: {
        id: 'rotterdam-hub',
        name: 'Rotterdam ARA Oil Storage',
        operator: 'Vopak',
        facilityType: 'crude_tank_farm',
        country: 'NL',
        capacityDisplay: '42 Mb',
        badge: 'operational',
        lat: 51.9,
        lon: 4.0,
        cropHalfSizeKm: 10,
      },
      x: 10,
      y: 10,
    });
    await vi.waitFor(() => expect(harness.loads).toHaveLength(1));
    expect(harness.loads[0]!.target).toEqual({ kind: 'point', point: { lat: 51.9, lon: 4.0 }, cropHalfSizeKm: 10 });

    harness.loads[0]!.resolve(imagery());
    await flush();
    const received: OrbitalEvidenceDetail[] = [];
    const onEvidence = (ev: Event) => received.push((ev as CustomEvent<OrbitalEvidenceDetail>).detail);
    window.addEventListener(ORBITAL_EVIDENCE_EVENT, onEvidence);
    document.querySelector<HTMLButtonElement>('[data-orbital-open-evidence]')?.click();
    window.removeEventListener(ORBITAL_EVIDENCE_EVENT, onEvidence);
    expect(received).toEqual([{ lat: 51.9, lon: 4.0, cropHalfSizeKm: 10 }]);

    popup.show({
      type: 'storageFacility',
      data: {
        id: 'rehden',
        name: 'Rehden Gas Storage',
        operator: 'Astora',
        facilityType: 'ugs',
        country: 'DE',
        capacityDisplay: '45.5 TWh',
        badge: 'operational',
        lat: 52.58,
        lon: 8.44,
      },
      x: 10,
      y: 10,
    });
    expect(document.querySelector('[data-orbital-imagery]')).toBeNull();
    expect(harness.loads).toHaveLength(1);
  });

  it('syncDrawerImageryRows clears retained slot children before mounting replacements and removes owned rows on dispose', async () => {
    const slot = document.createElement('div');
    const stale = document.createElement('div');
    stale.setAttribute('data-orbital-imagery', '');
    slot.appendChild(stale);

    const mount = syncDrawerImageryRows(null, slot, 'storage:rotterdam', [
      { target: { kind: 'point', point: { lat: 51.9, lon: 4.0 }, cropHalfSizeKm: 10 } },
    ]);
    expect(mount).not.toBeNull();
    expect(slot.querySelectorAll('[data-orbital-imagery]')).toHaveLength(1);
    expect(slot.contains(stale)).toBe(false);

    mount!.dispose();
    expect(slot.querySelectorAll('[data-orbital-imagery]')).toHaveLength(0);
  });
});

describe('#11882: a scene capture time on the map', () => {
  it('reads as a UTC date and minute, not the STAC string with microseconds', () => {
    expect(formatSceneTime('2026-12-05T08:41:13.252476Z')).toBe('Dec 5, 2026, 08:41 AM UTC');
  });

  it('shows a value that does not parse as sent', () => {
    expect(formatSceneTime('unknown')).toBe('unknown');
  });
});

describe('#12257: natural-event imagery targets and rendering', () => {
  afterEach(() => { document.body.replaceChildren(); });

  it('maps floods, severe storms, volcanoes, landslides, and wildfires to hazard-appropriate targets', () => {
    const flood = imageryTargetFor('natEvent', { category: 'floods', lat: 23.8, lon: 90.4, date: new Date(NOW) });
    expect(flood).toEqual({
      kind: 'point',
      point: { lat: 23.8, lon: 90.4 },
      preferredProfiles: ['sentinel-1', 'sentinel-2', 'landsat'],
      compareProfiles: ['sentinel-1', 'sentinel-2'],
      evidenceKey: 'evidenceFloods',
      fallbackEvidenceKey: 'evidenceFloodsOptical',
    });

    const storm = imageryTargetFor('natEvent', { category: 'severeStorms', lat: 25, lon: -70, date: new Date(NOW) });
    expect(storm).toEqual({
      kind: 'geostationary',
      point: { lat: 25, lon: -70 },
      advisoryMs: NOW,
      cropHalfSizeKm: 600,
      evidenceKey: 'evidenceStorms',
    });

    const activeGdacsStorm = imageryTargetFor('natEvent', {
      id: 'gdacs-TC-1001',
      sourceName: 'GDACS',
      closed: false,
      category: 'severeStorms',
      lat: 25,
      lon: -70,
      date: new Date(NOW - 4 * 86_400_000),
    });
    expect(activeGdacsStorm).toMatchObject({ kind: 'geostationary', advisoryMs: undefined });

    const observedStorm = imageryTargetFor('natEvent', {
      id: 'gdacs-TC-1002',
      sourceName: 'GDACS',
      closed: false,
      category: 'severeStorms',
      lat: 25,
      lon: -70,
      date: new Date(NOW - 4 * 86_400_000),
      agencyObservations: [{ agency: 'NHC', agencyId: 'nhc', observedAt: NOW - 3_600_000, lat: 25, lon: -70, status: 'active' }],
    });
    expect(observedStorm).toMatchObject({ kind: 'geostationary', advisoryMs: NOW - 3_600_000 });

    const nhcStorm = imageryTargetFor('natEvent', {
      id: 'nhc-AL052026',
      sourceName: 'NHC',
      closed: false,
      category: 'severeStorms',
      lat: 25,
      lon: -70,
      date: new Date(NOW - 1_800_000),
      pastTrack: [{ lat: 24, lon: -69, windKt: 90, timestamp: NOW - 6 * 3_600_000 }],
    });
    expect(nhcStorm).toMatchObject({ kind: 'geostationary', advisoryMs: NOW - 1_800_000 });

    const canonicalWpGdacsStorm = imageryTargetFor('natEvent', {
      id: 'wp-typhoon-2026',
      sourceName: 'GDACS',
      closed: false,
      category: 'severeStorms',
      lat: 18,
      lon: 130,
      date: new Date(NOW - 4 * 86_400_000),
      agencyObservations: [{ agency: 'GDACS', agencyId: 'gdacs-TC-2001', observedAt: NOW - 4 * 86_400_000, lat: 18, lon: 130, status: 'active' }],
    });
    expect(canonicalWpGdacsStorm).toMatchObject({ kind: 'geostationary', advisoryMs: undefined });

    const volcano = imageryTargetFor('natEvent', { category: 'volcanoes', lat: 37.75, lon: 14.99, date: new Date(NOW) });
    expect(volcano).toEqual({
      kind: 'point',
      point: { lat: 37.75, lon: 14.99 },
      preferredProfiles: ['sentinel-2', 'landsat', 'sentinel-1'],
      compareProfiles: ['sentinel-2', 'landsat', 'sentinel-1'],
      evidenceKey: 'evidenceVolcanoes',
      fallbackEvidenceKey: 'evidenceVolcanoesRadar',
    });

    const landslide = imageryTargetFor('natEvent', { category: 'landslides', lat: 46.5, lon: 8.1, date: new Date(NOW) });
    expect(landslide).toEqual({
      kind: 'point',
      point: { lat: 46.5, lon: 8.1 },
      preferredProfiles: ['sentinel-2', 'sentinel-1'],
      compareProfiles: ['sentinel-2', 'sentinel-1'],
      evidenceKey: 'evidenceLandslides',
      fallbackEvidenceKey: 'evidenceLandslidesRadar',
    });

    const wildfire = imageryTargetFor('natEvent', { category: 'wildfires', lat: 38, lon: -120, date: new Date(NOW) });
    expect(wildfire).toMatchObject({ kind: 'point', point: { lat: 38, lon: -120 }, evidenceKey: 'evidenceWildfires' });

    for (const excluded of ['earthquakes', 'drought', 'dustHaze', 'seaLakeIce', 'tempExtremes']) {
      expect(imageryTargetFor('natEvent', { category: excluded, lat: 10, lon: 20, date: new Date(NOW) })).toBeNull();
    }
    expect(imageryTargetFor('natEvent', { category: 'floods', lat: Number.NaN, lon: 20, date: new Date(NOW) })).toBeNull();
  });

  it('renders geostationary storm frames with evidence label, source credit, and no next-pass stat', async () => {
    const target = imageryTargetFor('natEvent', { category: 'severeStorms', lat: 25, lon: -70, date: new Date(NOW) })!;
    const holder = document.createElement('div');
    holder.innerHTML = renderImageryRow();
    const row = holder.firstElementChild as HTMLElement;
    document.body.appendChild(row);
    const dispose = mountImageryRow(row, target, {
      onOpenEvidence: vi.fn(),
      onLayout: vi.fn(),
      now: () => NOW,
      load: async () => ({
        latest: {
          datetime: '2026-11-15T11:50:00Z',
          profileId: 'geostationary',
          sourceLabel: 'GOES-East',
          archive: 'nasa-gibs',
          candidates: ['https://gibs.earthdata.nasa.gov/wms/epsg4326/best/wms.cgi?LAYERS=GOES-East_ABI_GeoColor'],
        },
        nextPass: null,
      }),
    });
    await flush();

    expect(row.querySelector('[data-orbital-evidence-kind]')?.textContent).toBe(en.orbitalWatch.popup.evidenceStorms);
    expect([...row.querySelectorAll('.stat-label')].map((el) => el.textContent)).toEqual([en.orbitalWatch.popup.latest]);
    expect(row.textContent).toContain('GOES-East');
    expect(row.querySelector('[data-orbital-credit]')?.textContent).toBe(IMAGE_CREDIT.gibs);
    dispose();
  });

  it('states when a geostationary storm has no frame around the advisory', async () => {
    const target = imageryTargetFor('natEvent', { category: 'severeStorms', lat: 85, lon: 0, date: new Date(NOW) })!;
    const holder = document.createElement('div');
    holder.innerHTML = renderImageryRow();
    const row = holder.firstElementChild as HTMLElement;
    document.body.appendChild(row);
    const dispose = mountImageryRow(row, target, {
      onOpenEvidence: vi.fn(),
      onLayout: vi.fn(),
      now: () => NOW,
      load: async () => ({ latest: null, imageSearchFailed: false, nextPass: null }),
    });
    await flush();

    expect(row.textContent).toContain(en.orbitalWatch.popup.noGeostationary);
    dispose();
  });

  it('updates the displayed acquisition time when a fallback geostationary frame loads', async () => {
    vi.mocked(loadArchiveImage).mockResolvedValueOnce({
      status: 'ok',
      image: { objectUrl: 'blob:fallback', index: 1, release: vi.fn() },
    });
    const target = imageryTargetFor('natEvent', { category: 'severeStorms', lat: 25, lon: -70, date: new Date(NOW) })!;
    const holder = document.createElement('div');
    holder.innerHTML = renderImageryRow();
    const row = holder.firstElementChild as HTMLElement;
    document.body.appendChild(row);
    const dispose = mountImageryRow(row, target, {
      onOpenEvidence: vi.fn(),
      onLayout: vi.fn(),
      now: () => NOW,
      load: async () => ({
        latest: {
          datetime: '2026-11-15T11:50:00Z',
          profileId: 'geostationary',
          sourceLabel: 'GOES-East',
          archive: 'nasa-gibs',
          candidates: [
            'https://gibs.earthdata.nasa.gov/wms/epsg4326/best/wms.cgi?TIME=2026-11-15T11:50:00Z',
            'https://gibs.earthdata.nasa.gov/wms/epsg4326/best/wms.cgi?TIME=2026-11-15T11:40:00Z',
          ],
          candidateDatetimes: ['2026-11-15T11:50:00Z', '2026-11-15T11:40:00Z'],
        },
        nextPass: null,
      }),
    });
    await flush();

    expect(row.querySelector('[data-orbital-latest-time]')?.textContent).toContain('11:40');
    dispose();
  });

  it('uses the optical flood evidence label when flood imagery falls back from radar to Sentinel-2', async () => {
    const target = imageryTargetFor('natEvent', { category: 'floods', lat: 23.8, lon: 90.4, date: new Date(NOW) })!;
    const holder = document.createElement('div');
    holder.innerHTML = renderImageryRow();
    const row = holder.firstElementChild as HTMLElement;
    document.body.appendChild(row);
    const dispose = mountImageryRow(row, target, {
      onOpenEvidence: vi.fn(),
      onLayout: vi.fn(),
      now: () => NOW,
      load: async () => ({
        latest: {
          datetime: '2026-11-15T10:00:00Z',
          profileId: 'sentinel-2',
          archive: 'planetary-computer',
          candidates: ['https://planetarycomputer.microsoft.com/api/data/v1/item/bbox/90.38,23.78,90.44,23.84/512x512.png?collection=sentinel-2-l2a&item=S2A_1'],
        },
        nextPass: null,
      }),
    });
    await flush();

    expect(row.querySelector('[data-orbital-evidence-kind]')?.textContent).toBe(en.orbitalWatch.popup.evidenceFloodsOptical);
    dispose();
  });

  it('uses radar-specific evidence labels when volcano or landslide imagery falls back to Sentinel-1', async () => {
    const target = imageryTargetFor('natEvent', { category: 'volcanoes', lat: 37.75, lon: 14.99, date: new Date(NOW) })!;
    const holder = document.createElement('div');
    holder.innerHTML = renderImageryRow();
    const row = holder.firstElementChild as HTMLElement;
    document.body.appendChild(row);
    const dispose = mountImageryRow(row, target, {
      onOpenEvidence: vi.fn(),
      onLayout: vi.fn(),
      now: () => NOW,
      load: async () => ({
        latest: {
          datetime: '2026-11-15T10:00:00Z',
          profileId: 'sentinel-1',
          archive: 'planetary-computer',
          candidates: ['https://planetarycomputer.microsoft.com/api/data/v1/item/bbox/14.97,37.73,15.01,37.77/512x512.png?collection=sentinel-1-rtc&item=S1A_1'],
        },
        nextPass: null,
      }),
    });
    await flush();

    expect(row.querySelector('[data-orbital-evidence-kind]')?.textContent).toBe(en.orbitalWatch.popup.evidenceVolcanoesRadar);
    dispose();
  });

  it('labels an optical volcano or landslide scene as optical only, never as the radar fallback', async () => {
    for (const [category, expected] of [
      ['volcanoes', en.orbitalWatch.popup.evidenceVolcanoes],
      ['landslides', en.orbitalWatch.popup.evidenceLandslides],
    ] as const) {
      const target = imageryTargetFor('natEvent', { category, lat: 37.75, lon: 14.99, date: new Date(NOW) })!;
      const holder = document.createElement('div');
      holder.innerHTML = renderImageryRow();
      const row = holder.firstElementChild as HTMLElement;
      document.body.appendChild(row);
      const dispose = mountImageryRow(row, target, {
        onOpenEvidence: vi.fn(),
        onLayout: vi.fn(),
        now: () => NOW,
        load: async () => imagery('2026-11-15T10:00:00Z'),
      });
      await flush();

      const label = row.querySelector('[data-orbital-evidence-kind]')?.textContent;
      expect(label).toBe(expected);
      expect(label).not.toMatch(/radar|fallback/i);
      dispose();
      row.remove();
    }
  });

  it('says the latest scene predates the event when every scene was taken before it began', async () => {
    const eventMs = Date.parse('2026-11-14T00:00:00Z');
    const mountWith = async (datetime: string) => {
      const target = imageryTargetFor('natEvent', { category: 'floods', lat: 23.8, lon: 90.4, date: new Date(eventMs) })!;
      const holder = document.createElement('div');
      holder.innerHTML = renderImageryRow();
      const row = holder.firstElementChild as HTMLElement;
      document.body.appendChild(row);
      const dispose = mountImageryRow(row, target, {
        onOpenEvidence: vi.fn(),
        onLayout: vi.fn(),
        now: () => NOW,
        load: async () => ({ ...imagery(datetime), latest: { ...imagery(datetime).latest!, profileId: 'sentinel-1' } }),
        eventCompare: { anchor: { kind: 'occurrence', timeMs: eventMs }, access: 'locked', onOpen: vi.fn() },
      });
      await flush();
      const note = row.querySelector<HTMLElement>('[data-orbital-predates-event]');
      const shown = note && !note.hidden ? note.textContent : null;
      dispose();
      row.remove();
      return shown;
    };

    const before = await mountWith('2026-11-11T23:00:00Z');
    expect(before).toBe(en.orbitalWatch.popup.predatesEvent.replace('{{date}}', formatDay(eventMs)));
    expect(await mountWith('2026-11-14T00:00:00Z')).toBeNull();
    expect(await mountWith('2026-11-15T06:00:00Z')).toBeNull();
  });
});
