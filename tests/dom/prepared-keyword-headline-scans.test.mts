import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DataLoaderManager } from '@/app/data-loader';
import { DeckGLMap } from '@/components/DeckGLMap';
import { CONFLICT_ZONES, INTEL_HOTSPOTS } from '@/config/geo';
import { inferGeoHubsFromTitle } from '@/services/geo-hub-index';
import { inferHubsFromTitle } from '@/services/tech-hub-index';
import type { NewsItem } from '@/types';
import { matchesAnyKeyword, tokenizeForMatch } from '@/utils/keyword-match';

vi.mock('@/services/hotspot-escalation', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/hotspot-escalation')>(),
  updateHotspotEscalation: vi.fn(),
}));
const { updateHotspotEscalation } = await import('@/services/hotspot-escalation');

const NOW = new Date('2026-12-20T12:00:00Z');

// Accents, possessives, compounds, inflections and scripts that keyword matching treats specially.
const TITLES = [
  'Explosions heard in Kyiv as Russian drones cross the Black Sea',
  'Assad’s generals meet in Damascus',
  'North-Korea fires missile; Pyongyang silent',
  'Iranian and Israeli envoys trade threats over the Strait of Hormuz',
  'Houthis target ship in the Red Sea near Bab el-Mandeb',
  'São Paulo fintech Nubank expands to México',
  'Zürich, Tel Aviv and Bengaluru lead startup funding',
  'OpenAI and Google hire in San Francisco',
  'La Chine et Taïwan reprennent les pourparlers à Pékin',
  'Россия и Украина обсуждают перемирие',
  'إيران تعلن مناورات في مضيق هرمز',
  '台湾海峡で中国軍が演習',
  'गाज़ा में युद्धविराम पर बातचीत',
  "D'Ivoire coup rumours: Burkina Faso, Mali and Niger react",
  'Crews search for 6 aboard a small plane',
  '',
  '   —  ',
  ...INTEL_HOTSPOTS.flatMap(({ keywords }) => keywords.map(keyword => `Report: ${keyword.toUpperCase()}'s officials respond`)),
  ...CONFLICT_ZONES.flatMap(({ keywords }) => (keywords ?? []).map(keyword => `(${keyword}) in the news`)),
];

const item = (title: string, index: number): NewsItem => ({
  source: 'Reuters', title, link: `https://example.org/${index}`, pubDate: new Date(NOW.getTime() - 60_000), isAlert: false,
});

async function flash(titles: string[]): Promise<[number, number][]> {
  const flashLocation = vi.fn();
  const loader = new DataLoaderManager(
    { map: { flashLocation }, initialLoadComplete: true, isDestroyed: false } as never,
    { renderCriticalBanner: vi.fn(), refreshOpenCountryBrief: vi.fn() } as never,
  );
  const flashMapForNews = (items: NewsItem[]) =>
    (loader as unknown as { flashMapForNews(items: NewsItem[]): void }).flashMapForNews(items);
  flashMapForNews([item('Kyiv', -1)]);
  await vi.waitFor(() => expect(flashLocation).toHaveBeenCalledTimes(1));
  flashLocation.mockClear();
  flashMapForNews(titles.map(item));
  await new Promise(resolve => setTimeout(resolve, 0));
  return flashLocation.mock.calls as [number, number][];
}

function updateDeckHotspots(titles: string[]) {
  const map = Object.assign(Object.create(DeckGLMap.prototype), {
    hotspots: INTEL_HOTSPOTS.map(spot => ({ ...spot })),
    popup: { fillConflictHeadlines: () => {} }, render: () => {}, syncPulseAnimation: () => {},
  });
  map.updateHotspotActivity(titles.map(item));
}

/** Reference scan of the places eligible for flashes, first target on a tie. */
function expectedFlash(title: string): [number, number] | null {
  const { ordered } = tokenizeForMatch(title);
  let best: { at: [number, number]; matches: number } | null = null;
  for (const { at, keywords } of [
    ...INTEL_HOTSPOTS.map(({ lat, lon, flashKeywords = [] }) => ({ at: [lat, lon] as [number, number], keywords: flashKeywords })),
    ...CONFLICT_ZONES.map(({ center, flashKeywords = [] }) => ({ at: [center[1], center[0]] as [number, number], keywords: flashKeywords })),
  ]) {
    const matches = keywords.filter(keyword => {
      const place = tokenizeForMatch(keyword).ordered;
      return ordered.some((_, i) => place.every((part, j) => ordered[i + j] === part));
    }).length;
    if (matches > 0 && matches > (best?.matches ?? 0)) best = { at, matches };
  }
  return best?.at ?? null;
}

describe('headline scans over static keyword lists', () => {
  beforeEach(() => { vi.useFakeTimers({ now: NOW, toFake: ['Date'] }); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('places headlines at the same geo hubs in the same order', () => {
    const hubs = (title: string) => inferGeoHubsFromTitle(title).map(m => [m.hubId, m.matchedKeyword, +m.confidence.toFixed(2)]);
    expect(hubs('Taiwan’s navy tracks Chinese military ships in the South China Sea')).toEqual([
      ['taiwan-strait', 'chinese military', 1], ['southchinasea', 'south china sea', 1], ['taipei', 'taiwan', 0.75], ['beijing', 'china', 0.7],
    ]);
    expect(hubs('Explosions near Bab el-Mandeb hit Houthis')).toEqual([['redsea', 'bab el-mandeb', 1], ['yemen', 'houthi', 0.85]]);
    expect(hubs('Tehrán: Irán y Rusia firman acuerdo')).toEqual([['tehran', 'tehran', 0.75]]);
    expect(hubs('Путин посетил Крым')).toEqual([]);
  });

  it('places headlines at the same tech hubs in the same order', () => {
    const hubs = (title: string) => inferHubsFromTitle(title).map(m => [m.hubId, m.matchedKeyword, +m.confidence.toFixed(2), m.evidence]);
    expect(hubs('OpenAI opens an office in London')).toEqual([['london', 'london', 0.9, 'place'], ['sf-bay-area', 'openai', 0.7, 'name']]);
    expect(hubs('Hugging Face hires in Paris')).toEqual([['nyc', 'hugging face', 0.9, 'name'], ['paris', 'paris', 0.7, 'place']]);
    expect(hubs('São Paulo startup Nubank expands')).toEqual([['sao-paulo', 'nubank', 0.7, 'name']]);
    expect(hubs('台湾海峡で演習')).toEqual([]);
  });

  it('flashes the same place as matching each headline and keyword pair', async () => {
    const expected = TITLES.map(expectedFlash).filter(at => at !== null);
    expect(expected.length).toBeGreaterThan(100);
    expect(await flash(TITLES)).toEqual(expected);
  });

  it('skips a flash when only topics match, including for places outside the catalog', async () => {
    expect(await flash([
      'Air defenses intercept 38 cruise missiles, two ballistic missiles, and 310 drones overnight',
      'What’s next after US airstrikes on Cuba?',
      'Navy blockade disrupts oil tanker shipping through the strait',
      'Militia launches cross-border rocket attack',
      'Junta announces coup as resistance grows',
      'Russian missile and drone attack',
      'North Korean military launches missiles',
    ])).toEqual([]);
  });

  it('keeps a named place when generic terms would outscore it or break a tie', async () => {
    expect(await flash([
      'Missiles and drones hit Kyiv',
      'Airstrikes and rocket attacks hit Caracas',
      'Cross-border airstrikes reported near Darfur',
      'Navy intercepts a tanker off Taiwan',
      'Drone hits ship in the Red Sea',
      'Oil tankers pass through the Strait of Hormuz',
      'Airstrikes at the Pakistan-Afghanistan border',
      'Russian missiles hit Kyiv',
      'Drones over the UK',
    ])).toEqual([
      [50.45, 30.5], [10.5, -66.9], [15.5, 30], [25.03, 121.5],
      [14.5, 46], [26.2, 56.5], [31.8, 69], [50.45, 30.5], [51.5, -0.12],
    ]);
  });

  it('counts the same hotspot headlines as matching each headline and keyword pair', () => {
    vi.mocked(updateHotspotEscalation).mockClear();
    updateDeckHotspots(TITLES);
    const expected = INTEL_HOTSPOTS.map(({ id, keywords }) => {
      const count = TITLES.filter(title => matchesAnyKeyword(tokenizeForMatch(title), keywords)).length;
      return [id, count, count > 0, count / 2];
    });
    expect(vi.mocked(updateHotspotEscalation).mock.calls).toEqual(expected);
  });

  it.each([
    ['tech hubs', async (titles: string[]) => { titles.forEach(inferHubsFromTitle); }],
    ['geo hubs', async (titles: string[]) => { titles.forEach(inferGeoHubsFromTitle); }],
    ['map flash', async (titles: string[]) => { await flash(titles); }],
    ['desktop hotspots', async (titles: string[]) => updateDeckHotspots(titles)],
  ])('does not repeat keyword text work for every headline: %s', async (_name, scan) => {
    const work = async (count: number) => {
      const normalize = vi.spyOn(String.prototype, 'normalize');
      await scan(Array.from({ length: count }, (_, index) => `Headline number ${index}`));
      const calls = normalize.mock.calls.length;
      normalize.mockRestore();
      return calls;
    };
    await work(1);
    // Ten more headlines cost ten more text passes, whatever the keyword list size.
    expect(await work(20) - await work(10)).toBe(10);
  });
});
