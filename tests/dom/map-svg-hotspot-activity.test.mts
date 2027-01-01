import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MapComponent } from '@/components/Map';
import { INTEL_HOTSPOTS } from '@/config/geo';
import type { Hotspot, NewsItem } from '@/types';

const NOW = new Date('2026-12-20T12:00:00Z');
const item = (title: string, hoursAgo = 48, isAlert = false): NewsItem => ({
  source: 'Reuters', title, link: 'https://example.org/a', pubDate: new Date(NOW.getTime() - hoursAgo * 3_600_000), isAlert,
});
const hotspot = (id: string, keywords: string[]): Hotspot & { hasBreaking?: boolean } => ({ id, name: id, lat: 0, lon: 0, keywords });

function updateActivity(hotspots: (Hotspot & { hasBreaking?: boolean })[], news: NewsItem[]): void {
  const map = Object.assign(Object.create(MapComponent.prototype), {
    hotspots, popup: { fillConflictHeadlines: () => {} }, render: () => {},
  });
  map.updateHotspotActivity(news);
}

describe('phone map hotspot activity', () => {
  beforeEach(() => { vi.useFakeTimers({ now: NOW }); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('sets each hotspot level from the headlines that name it', () => {
    const hotspots = [
      hotspot('breaking', ['kyiv']),
      hotspot('many', ['tehran']),
      hotspot('two keywords', ['red sea', 'houthi']),
      hotspot('one fresh', ['taipei']),
      hotspot('one old', ['caracas']),
      hotspot('none', ['reykjavik']),
    ];
    updateActivity(hotspots, [
      item('Explosions heard in Kyiv', 48, true),
      ...['Tehran talks resume', "Tehran's grid fails", 'Protest in Tehran', 'Flights return to Tehran'].map(title => item(title)),
      item('Houthis target ship in the Red Sea'),
      item('Taipei market opens higher', 0.5),
      item('Caracas hosts summit'),
      item('A sea of red flags'),
    ]);
    expect(hotspots.map(({ id, level, activity, hasBreaking }) => [id, level, activity, hasBreaking])).toEqual([
      ['breaking', 'high', 'breaking', true],
      ['many', 'high', 'high', false],
      ['two keywords', 'elevated', 'elevated', false],
      ['one fresh', 'elevated', 'elevated', false],
      ['one old', 'low', 'recent', false],
      ['none', 'low', 'monitoring', false],
    ]);
  });

  it('counts a topic word only beside a keyword that belongs to the hotspot', () => {
    const border = { ...hotspot('border', ['pakistan', 'airstrike']), contextKeywords: ['airstrike'] };
    updateActivity([border], [item('US airstrikes on Cuba', 1, true), item('Pope urges talks after airstrikes', 1)]);
    expect([border.level, border.activity, border.hasBreaking]).toEqual(['low', 'monitoring', false]);
    updateActivity([border], [item('Airstrike in Pakistan')]);
    expect([border.level, border.activity]).toEqual(['elevated', 'elevated']);
  });

  it('ignores excluded phrases when computing hotspot activity', () => {
    const mexico = { ...hotspot('mexico', ['mexico']), ignorePhrases: ['new mexico', 'gulf of mexico'] };
    updateActivity([mexico], [
      item('Wildfire forces evacuations in New Mexico', 1, true),
      item('Tropical storm forms in the Gulf of Mexico', 1),
    ]);
    expect([mexico.level, mexico.activity, mexico.hasBreaking]).toEqual(['low', 'monitoring', false]);
    updateActivity([mexico], [item('New Mexico and Mexico sign border pact')]);
    expect([mexico.level, mexico.activity]).toEqual(['low', 'recent']);
  });

  it('does not repeat text work for every headline and hotspot pair', () => {
    const news = Array.from({ length: 40 }, (_, index) => item(`Headline number ${index}`));
    const normalize = vi.spyOn(String.prototype, 'normalize');
    updateActivity(INTEL_HOTSPOTS.map(spot => ({ ...spot })), news);
    const calls = normalize.mock.calls.length;
    normalize.mockRestore();
    expect(calls).toBeGreaterThan(0);
    expect(calls).toBeLessThan(news.length * INTEL_HOTSPOTS.length);
  });
});
