import { describe, expect, it, vi } from 'vitest';

vi.mock('globe.gl', () => ({ default: vi.fn() }));

import { DeckGLMap } from '@/components/DeckGLMap';
import { MapComponent } from '@/components/Map';
import { MapPopup } from '@/components/MapPopup';
import type { NewsItem } from '@/types';

const item = (title: string): NewsItem => ({
  source: 'Reuters', title, link: 'https://example.org/a', pubDate: new Date('2026-12-20T10:00:00Z'), isAlert: false,
});
const news = [item('Russia GDP grows'), item('Iranian drones hit Ukraine power grid')];

describe('conflict click', () => {
  it.each([
    ['flat map', MapComponent, { readContainerSize: () => ({ width: 100, height: 100 }), getProjection: () => () => [10, 10] }],
    ['3D map', DeckGLMap, { projectToScreen: () => ({ x: 10, y: 10 }) }],
  ])('shows only headlines about the conflict on the %s', (_name, MapClass, geometry) => {
    const show = vi.fn();
    const map = Object.assign(Object.create(MapClass.prototype), { news, popup: { show, loadConflictHistory: vi.fn() }, ...geometry });
    map.triggerConflictClick('ukraine');
    expect(show.mock.calls[0]![0].relatedNews.map((n: NewsItem) => n.title)).toEqual(['Iranian drones hit Ukraine power grid']);
  });

  it.each([
    ['flat map', MapComponent, { readContainerSize: () => ({ width: 100, height: 100 }), getProjection: () => () => [10, 10] }],
    ['3D map', DeckGLMap, { projectToScreen: () => ({ x: 10, y: 10 }), syncPulseAnimation: () => {} }],
  ])('fills a card opened before news loaded on the %s, then leaves it alone', (_name, MapClass, geometry) => {
    const container = document.body.appendChild(document.createElement('div'));
    const popup = new MapPopup(container);
    const map = Object.assign(Object.create(MapClass.prototype), { news: [], hotspots: [], popup, render: () => {}, ...geometry });
    const titles = () => [...document.querySelectorAll('.map-popup .news-title')].map(link => link.textContent);
    map.triggerConflictClick('ukraine');
    expect(titles()).toEqual([]);
    map.updateHotspotActivity(news);
    expect(titles()).toEqual(['Iranian drones hit Ukraine power grid']);
    map.updateHotspotActivity([item('Russia launches missile barrage overnight')]);
    expect(titles()).toEqual(['Iranian drones hit Ukraine power grid']);
    popup.hide();
    map.updateHotspotActivity(news);
    expect(titles()).toEqual([]);
  });
});
