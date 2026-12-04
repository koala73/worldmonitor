/**
 * Labs that share a location (BAIR and CHAI in one Berkeley building, labs whose
 * source gives only a city) used to draw one pin per lab at identical
 * coordinates, so the top pin hid the others at every zoom. Both renderers now
 * draw one pin per site, and the popup lists every lab there. The 2D SVG pin is
 * a labelled button, so keyboard users can open it too.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('globe.gl', () => ({ default: vi.fn() }));

import { AI_RESEARCH_LABS, AI_RESEARCH_LAB_SITES } from '@/config/ai-research-labs';
import { MapComponent } from '@/components/Map';
import { MapPopup } from '@/components/MapPopup';
import type { AIResearchLabSite } from '@/types';
import { initTestI18n } from './helpers/i18n.mts';

beforeAll(initTestI18n);
afterEach(() => { vi.restoreAllMocks(); document.body.innerHTML = ''; });

const siteOf = (labId: string): AIResearchLabSite =>
  AI_RESEARCH_LAB_SITES.find(site => site.labs.some(lab => lab.id === labId))!;

describe('AI research lab sites', () => {
  it('gives each location one site and keeps every lab exactly once', () => {
    const keys = AI_RESEARCH_LAB_SITES.map(site => `${site.lat},${site.lon}`);
    expect(new Set(keys).size).toBe(keys.length);
    const labIds = AI_RESEARCH_LAB_SITES.flatMap(site => site.labs.map(lab => lab.id));
    expect(labIds.sort()).toEqual(AI_RESEARCH_LABS.map(lab => lab.id).sort());
    for (const site of AI_RESEARCH_LAB_SITES) {
      for (const lab of site.labs) expect([lab.lat, lab.lon]).toEqual([site.lat, site.lon]);
    }
  });

  it('puts labs that share a building on one site', () => {
    const berkeley = siteOf('berkeley-ai');
    expect(berkeley.labs.map(lab => lab.id)).toEqual(expect.arrayContaining(['berkeley-ai', 'chai-berkeley']));
  });
});

type LabMarkerMap = { createAILabMarker: (site: AIResearchLabSite, pos: [number, number]) => HTMLElement };

function buildMarker(site: AIResearchLabSite) {
  const show = vi.fn();
  const container = document.createElement('div');
  vi.spyOn(container, 'getBoundingClientRect').mockReturnValue({ left: 40, top: 60, right: 440, bottom: 460, width: 400, height: 400, x: 40, y: 60, toJSON: () => ({}) } as DOMRect);
  const map = Object.assign(Object.create(MapComponent.prototype), { container, popup: { show }, state: { zoom: 4 } }) as LabMarkerMap;
  const marker = map.createAILabMarker(site, [100, 120]);
  vi.spyOn(marker, 'getBoundingClientRect').mockReturnValue({ left: 200, top: 300, right: 220, bottom: 320, width: 20, height: 20, x: 200, y: 300, toJSON: () => ({}) } as DOMRect);
  document.body.append(container);
  container.append(marker);
  return { marker, show };
}

describe('SVG map AI lab marker', () => {
  it('is a button named after every lab at the site', () => {
    const { marker } = buildMarker(siteOf('berkeley-ai'));
    expect(marker.tagName).toBe('BUTTON');
    expect((marker as HTMLButtonElement).type).toBe('button');
    const name = marker.getAttribute('aria-label') ?? '';
    for (const lab of siteOf('berkeley-ai').labs) expect(name).toContain(lab.name);
  });

  it('opens the site popup at the marker when the keyboard activates it', () => {
    const site = siteOf('berkeley-ai');
    const { marker, show } = buildMarker(site);
    marker.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0, clientX: 0, clientY: 0 }));
    expect(show).toHaveBeenCalledTimes(1);
    expect(show.mock.calls[0]![0]).toMatchObject({ type: 'aiLab', data: site, x: 200 + 10 - 40, y: 300 + 10 - 60 });
  });

  it('builds its label at every zoom, so crossing zoom 3 needs no rebuild', () => {
    const map = Object.assign(Object.create(MapComponent.prototype), { container: document.createElement('div'), popup: { show: vi.fn() }, state: { zoom: 2 } }) as LabMarkerMap;
    const marker = map.createAILabMarker(siteOf('sunbird-ai'), [0, 0]);
    expect(marker.querySelector('.ai-lab-label')?.textContent).toBe('Sunbird AI');
  });

  it('hides lab labels below zoom 3 and shows them from zoom 3 without a re-render', () => {
    const wrapper = document.createElement('div');
    const state = { zoom: 2, layers: { aiLabs: true, bases: false, nuclear: false, conflicts: false, economic: false, natural: false } as Record<string, boolean> };
    const map = Object.assign(Object.create(MapComponent.prototype), { wrapper, state, layerZoomOverrides: {} }) as { updateZoomLayerVisibility: () => boolean };
    map.updateZoomLayerVisibility();
    expect(wrapper.getAttribute('data-labels-hidden-aiLabs')).toBe('true');
    state.zoom = 3;
    expect(map.updateZoomLayerVisibility()).toBe(false);
    expect(wrapper.hasAttribute('data-labels-hidden-aiLabs')).toBe(false);
  });

  it('opens the popup at the pointer for a mouse or touch click', () => {
    const { marker, show } = buildMarker(siteOf('berkeley-ai'));
    marker.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1, clientX: 150, clientY: 170 }));
    expect(show.mock.calls[0]![0]).toMatchObject({ x: 150 - 40, y: 170 - 60 });
  });
});

describe('SVG overlay rebuild', () => {
  it('keeps keyboard focus on the same lab site when the markers are rebuilt', () => {
    const overlays = document.createElement('div');
    document.body.append(overlays);
    type Rebuild = LabMarkerMap & { captureOverlayFocus: () => string | null; restoreOverlayFocus: (key: string | null) => void };
    const map = Object.assign(Object.create(MapComponent.prototype), { overlays, container: overlays, popup: { show: vi.fn() }, state: { zoom: 4 } }) as Rebuild;
    const site = siteOf('berkeley-ai');
    const other = siteOf('sunbird-ai');
    overlays.append(map.createAILabMarker(other, [0, 0]), map.createAILabMarker(site, [10, 10]));
    (overlays.lastElementChild as HTMLElement).focus();

    const key = map.captureOverlayFocus();
    overlays.replaceChildren(map.createAILabMarker(other, [0, 0]), map.createAILabMarker(site, [10, 10]));
    expect(document.activeElement).toBe(document.body);
    map.restoreOverlayFocus(key);

    expect(document.activeElement).toBe(overlays.lastElementChild);
    expect(document.activeElement?.getAttribute('aria-label')).toContain('CHAI');
  });

  it('leaves focus alone when no overlay marker had it', () => {
    const overlays = document.createElement('div');
    const outside = document.createElement('button');
    document.body.append(overlays, outside);
    outside.focus();
    const map = Object.assign(Object.create(MapComponent.prototype), { overlays }) as { captureOverlayFocus: () => string | null; restoreOverlayFocus: (key: string | null) => void };
    const key = map.captureOverlayFocus();
    expect(key).toBeNull();
    map.restoreOverlayFocus(key);
    expect(document.activeElement).toBe(outside);
  });
});

function showPopup(site: AIResearchLabSite): string {
  const container = document.createElement('div');
  document.body.append(container);
  const popup = new MapPopup(container);
  popup.show({ type: 'aiLab', x: 100, y: 100, data: site });
  const text = document.querySelector('.map-popup')!.textContent ?? '';
  popup.hide();
  return text;
}

describe('AI lab popup', () => {
  it('lists every lab at a shared site', () => {
    const site = siteOf('berkeley-ai');
    const text = showPopup(site);
    for (const lab of site.labs) expect(text).toContain(lab.name);
    expect(text).toContain(`${site.labs.length} LABS`);
  });

  it('shows a single lab under its own name', () => {
    const text = showPopup(siteOf('sunbird-ai'));
    expect(text).toContain('Sunbird AI');
    expect(text).toContain('Kampala, Uganda');
    expect(text).not.toContain('LABS');
  });
});
