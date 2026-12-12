/**
 * #10713 unit 2: a dated event's popup opens the before and after around the
 * event date for Pro, shows the Pro entry point to everyone else, and searches
 * the public archives from the browser only when asked.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { initTestI18n } from './helpers/i18n.mts';
import type { EventAnchor, EventPair } from '@/services/orbital/event-imagery';
import type { MatchedAcquisition } from '@/services/orbital/match';
import type { ImageryTarget, ObjectImagery } from '@/services/orbital/object-imagery';

vi.mock('@/config/orbital-watch-flag', () => ({ ORBITAL_WATCH_ENABLED: true }));
vi.mock('@/services/orbital/archive-image', () => ({ loadArchiveImage: vi.fn(() => new Promise(() => {})) }));

import { eventAnchorFor, imageryTargetFor, mountImageryRow, renderImageryRow, type EventCompareHooks } from '@/components/map-popup-imagery';

const NOW = Date.UTC(2026, 10, 15, 12);
const DAY = 86_400_000;
const target: ImageryTarget = { kind: 'point', point: { lat: 35.69, lon: 51.39 } };
const imagery: ObjectImagery = { latest: null, nextPass: null };
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

function scene(daysAgo: number): MatchedAcquisition {
  const startMs = NOW - daysAgo * DAY;
  return {
    key: `sentinel-2c:1:${startMs}`, profileId: 'sentinel-2', platform: 'sentinel-2c', orbit: 1, startMs, endMs: startMs + 5_000, items: [],
    pass: null, condition: 'clear', cloudCoverPct: 2, sunElevationDeg: 40, resolutionM: 10, imageUrl: null,
  };
}

function mount(eventCompare?: EventCompareHooks) {
  const holder = document.createElement('div');
  holder.innerHTML = renderImageryRow();
  const row = holder.firstElementChild as HTMLElement;
  document.body.appendChild(row);
  const dispose = mountImageryRow(row, target, { onOpenEvidence: vi.fn(), onLayout: vi.fn(), load: async () => imagery, now: () => NOW, eventCompare });
  return { row, dispose };
}

beforeAll(async () => {
  await initTestI18n();
});
afterEach(() => {
  document.body.replaceChildren();
});

describe('eventAnchorFor', () => {
  it('classifies occurrence-time events and anchors multi-geometry natural events on startedAt', () => {
    expect(eventAnchorFor('iranEvent', { latitude: 35.69, longitude: 51.39, timestamp: '2026-11-10T08:00:00Z' }))
      .toEqual({ kind: 'occurrence', timeMs: Date.UTC(2026, 10, 10, 8) });
    expect(eventAnchorFor('iranEvent', { latitude: 35.69, longitude: 51.39, timestamp: NOW }))
      .toEqual({ kind: 'occurrence', timeMs: NOW });
    expect(eventAnchorFor('iranEvent', { latitude: 35.69, longitude: 51.39, timestamp: String(NOW) }))
      .toEqual({ kind: 'occurrence', timeMs: NOW });
    expect(eventAnchorFor('natEvent', { category: 'wildfires', lat: 38, lon: -120, date: new Date(NOW) }))
      .toEqual({ kind: 'occurrence', timeMs: NOW });
    expect(eventAnchorFor('natEvent', { category: 'wildfires', lat: 38, lon: -120, date: new Date(NOW), startedAt: new Date(NOW - 4 * DAY) }))
      .toEqual({ kind: 'occurrence', timeMs: NOW - 4 * DAY });
    expect(eventAnchorFor('natEvent', { category: 'floods', lat: 23.8, lon: 90.4, date: new Date(NOW), startedAt: new Date(NOW - 2 * DAY) }))
      .toEqual({ kind: 'occurrence', timeMs: NOW - 2 * DAY });
    expect(eventAnchorFor('natEvent', { category: 'volcanoes', lat: 37.75, lon: 14.99, date: new Date(NOW) }))
      .toEqual({ kind: 'occurrence', timeMs: NOW });
    expect(eventAnchorFor('natEvent', { category: 'landslides', lat: 46.5, lon: 8.1, date: new Date(NOW) }))
      .toEqual({ kind: 'occurrence', timeMs: NOW });
    const fire = { lat: 38, lon: -120, brightness: 330, frp: 12, confidence: 95, region: 'US', acq_date: '2026-11-12', daynight: 'D', satellite: 'N20' };
    expect(eventAnchorFor('fireDetection', { ...fire, detected_at: NOW - DAY }))
      .toEqual({ kind: 'occurrence', timeMs: NOW - DAY });
  });

  it('anchors located news pins on firstSeen as a report-time anchor and falls back to timestamp', () => {
    expect(eventAnchorFor('news', {
      lat: 50.45, lon: 30.52, title: 'Strike on Kyiv', threatLevel: 'high',
      firstSeen: new Date(NOW - 3 * DAY), timestamp: new Date(NOW - DAY),
    })).toEqual({ kind: 'report', timeMs: NOW - 3 * DAY });
    expect(eventAnchorFor('news', {
      lat: 50.45, lon: 30.52, title: 'Strike on Kyiv', threatLevel: 'high',
      timestamp: new Date(NOW - DAY),
    })).toEqual({ kind: 'report', timeMs: NOW - DAY });
  });

  it('gives no anchor to sites, undated events, or popups without an imagery row', () => {
    expect(eventAnchorFor('base', { id: 'b', lat: 1, lon: 2 })).toBeNull();
    expect(eventAnchorFor('iranEvent', { latitude: 35.69, longitude: 51.39, timestamp: 'not a date' })).toBeNull();
    expect(eventAnchorFor('natEvent', { category: 'earthquakes', lat: 1, lon: 2, date: new Date(NOW) })).toBeNull();
    expect(eventAnchorFor('natEvent', { category: 'drought', lat: 1, lon: 2, date: new Date(NOW) })).toBeNull();
    expect(eventAnchorFor('natEvent', { category: 'severeStorms', lat: 25, lon: -70, date: new Date(NOW) })).toBeNull();
    expect(eventAnchorFor('conflict', { id: 'c', name: 'Zone', center: [30, 50], startDate: '2022-02-24' })).toBeNull();
    expect(eventAnchorFor('outage', { lat: 1, lon: 2, pubDate: new Date(NOW) })).toBeNull();
    expect(eventAnchorFor('news', { lat: 1, lon: 2, title: 'Undated', threatLevel: 'info' })).toBeNull();
    expect(eventAnchorFor('news', { lat: Number.NaN, lon: 2, title: 'Nowhere', threatLevel: 'info', timestamp: new Date(NOW) })).toBeNull();
  });
});

describe('which events carry the imagery row', () => {
  it('gives a located news item a row at its point, and an outage none', () => {
    expect(imageryTargetFor('news', { lat: 50.45, lon: 30.52, title: 'Strike on Kyiv', threatLevel: 'high' })).toEqual({ kind: 'point', point: { lat: 50.45, lon: 30.52 } });
    expect(imageryTargetFor('outage', { lat: 50.45, lon: 30.52, pubDate: new Date(NOW) })).toBeNull();
  });
});

describe('before and after in the imagery row', () => {
  it('shows no compare action for an object without an event date', async () => {
    const { row } = mount();
    await flush();
    expect(row.querySelector('[data-orbital-event-compare]')).toBeNull();
    expect(row.querySelector('[data-orbital-event-compare-locked]')).toBeNull();
  });

  it('shows the Pro entry point instead of searching when the user is not Pro', async () => {
    const findPair = vi.fn();
    const { row } = mount({ anchor: { kind: 'occurrence', timeMs: NOW - 3 * DAY }, access: 'locked', onOpen: vi.fn(), findPair });
    await flush();
    const link = row.querySelector<HTMLAnchorElement>('[data-orbital-event-compare-locked]')!;
    expect(link.textContent).toBe('Before / after · Pro');
    expect(link.getAttribute('href')).toBe('/pro#pricing');
    expect(row.querySelector('[data-orbital-event-compare]')).toBeNull();
    expect(findPair).not.toHaveBeenCalled();
  });

  it('labels report-time anchors around the report date instead of before / after the event', async () => {
    const anchor: EventAnchor = { kind: 'report', timeMs: NOW - 3 * DAY };
    const { row: openRow } = mount({ anchor, access: 'open', onOpen: vi.fn(), findPair: vi.fn() });
    await flush();
    expect(openRow.querySelector('[data-orbital-event-compare]')!.textContent).toBe('Imagery around the report date');

    const { row: lockedRow } = mount({ anchor, access: 'locked', onOpen: vi.fn(), findPair: vi.fn() });
    await flush();
    expect(lockedRow.querySelector('[data-orbital-event-compare-locked]')!.textContent).toBe('Imagery around the report date · Pro');
  });

  it('searches around the event only on click, then hands the pair to the viewer', async () => {
    const anchor: EventAnchor = { kind: 'occurrence', timeMs: NOW - 3 * DAY };
    const pair: EventPair = { status: 'ok', profileId: 'sentinel-2', windowEndMs: NOW, scenes: [scene(1), scene(5)], before: scene(5), after: scene(1) };
    let answer!: (pair: EventPair) => void;
    const findPair = vi.fn(() => new Promise<EventPair>((resolve) => { answer = resolve; }));
    const onOpen = vi.fn();
    const { row } = mount({ anchor, access: 'open', onOpen, findPair });
    await flush();
    expect(findPair).not.toHaveBeenCalled();

    const button = row.querySelector<HTMLButtonElement>('[data-orbital-event-compare]')!;
    expect(button.textContent).toBe('Before / after');
    button.click();
    expect(findPair).toHaveBeenCalledWith(target.point, anchor.timeMs, NOW, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(button.disabled).toBe(true);
    expect(row.querySelector('[data-orbital-event-status]')!.textContent).toBe('Searching scenes either side of Nov 12, 2026…');

    answer(pair);
    await flush();
    expect(onOpen).toHaveBeenCalledWith(target, anchor, pair);
    expect(row.querySelector<HTMLElement>('[data-orbital-event-status]')!.hidden).toBe(true);
  });

  it('passes radar-first compareProfiles to findPair for floods', async () => {
    const floodTarget = imageryTargetFor('natEvent', { category: 'floods', lat: 23.8, lon: 90.4, date: new Date(NOW - 3 * DAY) })!;
    const anchor: EventAnchor = { kind: 'occurrence', timeMs: NOW - 3 * DAY };
    const findPair = vi.fn(async (): Promise<EventPair> => ({ status: 'none', missing: 'after', windowEndMs: NOW }));
    const holder = document.createElement('div');
    holder.innerHTML = renderImageryRow();
    const row = holder.firstElementChild as HTMLElement;
    document.body.appendChild(row);
    mountImageryRow(row, floodTarget, {
      onOpenEvidence: vi.fn(),
      onLayout: vi.fn(),
      load: async () => imagery,
      now: () => NOW,
      eventCompare: { anchor, access: 'open', onOpen: vi.fn(), findPair },
    });
    await flush();
    row.querySelector<HTMLButtonElement>('[data-orbital-event-compare]')!.click();
    expect(findPair).toHaveBeenCalledWith(
      { lat: 23.8, lon: 90.4 },
      anchor.timeMs,
      NOW,
      expect.objectContaining({ signal: expect.any(AbortSignal), profiles: ['sentinel-1', 'sentinel-2'] }),
    );
  });

  it('says in place which side of the event has no clear scene', async () => {
    const onOpen = vi.fn();
    const { row } = mount({ anchor: { kind: 'occurrence', timeMs: NOW - DAY }, access: 'open', onOpen, findPair: async () => ({ status: 'none', missing: 'after', windowEndMs: NOW }) });
    await flush();
    row.querySelector<HTMLButtonElement>('[data-orbital-event-compare]')!.click();
    await flush();
    expect(row.querySelector('[data-orbital-event-status]')!.textContent).toBe('No clear scene since Nov 14, 2026 yet.');
    expect(row.querySelector<HTMLButtonElement>('[data-orbital-event-compare]')!.disabled).toBe(false);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('says how far it looked after an older event, instead of implying nothing has come since', async () => {
    const eventMs = NOW - 90 * DAY;
    const { row } = mount({ anchor: { kind: 'occurrence', timeMs: eventMs }, access: 'open', onOpen: vi.fn(), findPair: async () => ({ status: 'none', missing: 'after', windowEndMs: eventMs + 30 * DAY }) });
    await flush();
    row.querySelector<HTMLButtonElement>('[data-orbital-event-compare]')!.click();
    await flush();
    expect(row.querySelector('[data-orbital-event-status]')!.textContent).toBe('No clear scene in the 30 days after Aug 17, 2026.');
  });

  it('stops the search and opens nothing once the popup closes', async () => {
    let seen: AbortSignal | undefined;
    let answer!: (pair: EventPair) => void;
    const onOpen = vi.fn();
    const { row, dispose } = mount({
      anchor: { kind: 'occurrence', timeMs: NOW - DAY }, access: 'open', onOpen,
      findPair: (_point, _eventMs, _now, options) => { seen = options?.signal; return new Promise<EventPair>((resolve) => { answer = resolve; }); },
    });
    await flush();
    row.querySelector<HTMLButtonElement>('[data-orbital-event-compare]')!.click();
    dispose();
    expect(seen?.aborted).toBe(true);
    answer({ status: 'ok', profileId: 'sentinel-2', windowEndMs: NOW, scenes: [], before: scene(5), after: scene(1) });
    await flush();
    expect(onOpen).not.toHaveBeenCalled();
  });
});
