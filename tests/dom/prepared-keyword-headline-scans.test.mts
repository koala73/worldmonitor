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

async function flash(headlines: (string | NewsItem)[]): Promise<[number, number][]> {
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
  flashMapForNews(headlines.map((entry, i) => typeof entry === 'string' ? item(entry, i) : entry));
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

/** Reference scan with token comparisons instead of prepared strings. */
function expectedFlash(title: string): [number, number] | null {
  const { ordered } = tokenizeForMatch(title);
  const targets = [...INTEL_HOTSPOTS, ...CONFLICT_ZONES];
  for (const tier of ['places', 'capitals', 'fallback', 'actors'] as const) {
    const matches = targets.flatMap(t => t.flashKeywords?.[tier] ?? []).filter(keyword => {
      const words = tokenizeForMatch(keyword).ordered;
      return ordered.some((_, i) => words.every((part, j) => ordered[i + j] === part));
    });
    if (!matches.length) continue;
    const target = targets.find(t => matches.every(m => t.flashKeywords?.[tier].includes(m)));
    if (!target) return null;
    return 'center' in target ? [target.center[1], target.center[0]] : [target.lat, target.lon];
  }
  return null;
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

  it('prefers a named event site to a country, regardless of catalog order', async () => {
    expect(await flash([
      'Iran says it struck oil tanker in Strait of Hormuz',
      'UK reports missile strike on ship in Red Sea',
      'Russia launches drones at Kyiv',
      'Ukraine reports explosions in Moscow',
      'Pakistan condemns attack in Port-au-Prince',
    ])).toEqual([
      [26.2, 56.5], [14.5, 46], [50.45, 30.5], [55.75, 37.6], [18.5, -72.3],
    ]);
  });

  it('prefers a named site to a capital, which often stands for its government', async () => {
    expect(await flash([
      'Tehran says it struck tanker in Strait of Hormuz',
      'Moscow says drones shot down over Crimea',
      'Washington vows to reopen the Strait of Hormuz',
      'Moscow hit by drones',
    ])).toEqual([[26.2, 56.5], [48.5, 31], [26.2, 56.5], [55.75, 37.6]]);
    expect(await flash(['Washington condemns missile strike on Kyiv'])).toEqual([]);
  });

  it('places Houthi and Yemeni stories in Yemen only when they name no place', async () => {
    expect(await flash([
      'Coalition intercepts two drones launched by Houthis',
      'Yemeni army announces 210 airstrikes on Houthi positions',
      'Two killed by intercepted Houthi missile debris in Riyadh',
      'Houthis fire missile at Israel',
    ])).toEqual([[15.4, 44.2], [15.4, 44.2], [24.7, 46.7], [32.1, 34.8]]);
  });

  it('does not flash Sudan for South Sudan', async () => {
    expect(await flash(['Fighting erupts in South Sudan', 'South Sudanese forces clash near Juba'])).toEqual([]);
    expect(await flash(['Sudan and South Sudan reopen crossing'])).toEqual([[15.5, 30]]);
  });

  it('requires a shared target for equally specific places', async () => {
    expect(await flash(['Clashes in Peshawar, KPK', 'Clashes in Khyber Pakhtunkhwa (KPK)'])).toEqual([[31.8, 69], [31.8, 69]]);
    expect(await flash(['Iran and Iraq resume talks', 'UK envoy visits Kyiv and Moscow'])).toEqual([]);
    expect(await flash(['Russia and Ukraine resume talks'])).toEqual([[48.5, 31]]);
  });

  it('removes repeated outlet credits without cutting a location out of the headline', async () => {
    const { findFlashLocation } = await import('@/services/news-map-flash');
    const google = 'https://news.google.com/rss/articles/';
    const credit = ' - Yahoo News UK - Yahoo News UK';
    const cases: [NewsItem, [number, number] | null][] = [
      [{ ...item('What’s next after US airstrikes on Cuba?' + credit, 0), link: google + 'cuba' }, null],
      [{ ...item('Missiles intercepted' + credit, 1), source: 'Yahoo News UK' }, null],
      [{ ...item('Flood alert - Caracas' + credit, 2), link: google + 'flood' }, [10.5, -66.9]],
      [item('Air defenses intercept drones' + credit, 3), null],
    ];
    for (const [entry, expected] of cases) {
      expect(findFlashLocation(entry), entry.title).toEqual(expected && { lat: expected[0], lon: expected[1] });
    }
  });

  it('ignores publisher locations without losing genuine places after a dash', async () => {
    const { findFlashLocation } = await import('@/services/news-map-flash');
    const google = 'https://news.google.com/rss/articles/';
    const cases: [NewsItem, [number, number] | null][] = [
      [{
        ...item('Dominican Republic seizes more than 70,000 gallons of diesel bound for Cuba amid rising US pressure - Yahoo News UK', 0),
        source: 'Energy Crisis & Shortages', link: google + 'diesel',
      }, null],
      [{ ...item('Air defenses intercept drones — Kyiv Independent', 1), source: 'Kyiv Independent' }, null],
      [{ ...item('Missiles intercepted - Kyiv - Yahoo News UK', 2), link: google + 'missiles' }, [50.45, 30.5]],
      [{ ...item('Storm warnings - London', 3), publisher: 'Yahoo News UK', link: google + 'storm' }, [51.5, -0.12]],
      [item('Flood alert - Caracas', 4), [10.5, -66.9]],
      [item('Trump signs sweeping Russia sanctions bill into law - The Kyiv Independent', 5), [55.75, 37.6]],
      [item('Air defenses intercept drones - Yahoo News UK', 6), null],
      [{ ...item('Air defenses intercept drones — Yahoo News UK', 8), link: google + 'drones' }, null],
      [{ ...item('Air defenses intercept drones - Iran International', 9), link: google + 'air' }, null],
      [item('Breaking news - Iran attacks shipping in the Red Sea', 10), [14.5, 46]],
      [{ ...item('Missiles hit Moscow as Russia reports explosions - The Kyiv Independent', 11), publisher: 'Kyiv Independent' }, [55.75, 37.6]],
      [{ ...item('Explosion reported - Kyiv TV Tower', 12), publisher: 'Reuters' }, [50.45, 30.5]],
      [{ ...item('Air raid sirens - Kyiv Today - Reuters', 13), publisher: 'Reuters' }, [50.45, 30.5]],
      // Syndicated double credits, variant publishers, trailing URLs with publisher set, and Google News internal hyphens.
      [{ ...item("What's next after US airstrikes on Cuba? - The Kyiv Independent - Yahoo News UK", 14), publisher: 'Yahoo News UK', source: 'World', link: google + 'cuba-syndicated' }, null],
      [{ ...item("What's next after US airstrikes on Cuba? - The Kyiv Independent - Yahoo News UK", 15), source: 'World', link: google + 'cuba-syndicated-rss' }, null],
      [{ ...item('Air defenses intercept drones - Yahoo News UK', 16), publisher: 'Yahoo News', source: 'World' }, null],
      [{ ...item('Air defenses intercept drones - https://example.org/kyiv/station', 17), publisher: 'Reuters', source: 'Reuters' }, null],
      [{ ...item('Breaking - Missiles hit Kyiv — Yahoo News UK', 18), source: 'World', link: google + 'emdash-credit' }, [50.45, 30.5]],
      [{ ...item('Explosion reported - Kyiv TV Tower', 19), source: 'World', link: google + 'tv-tower' }, [50.45, 30.5]],
      [{ ...item('Breaking - Kyiv Radio Station - Reuters', 20), source: 'World', link: google + 'radio-station' }, [50.45, 30.5]],
      [item(`Kyiv ${'update '.repeat(50)}- Yahoo News UK`, 21), [50.45, 30.5]],
      [item(`Air defenses ${'update '.repeat(50)}- Yahoo News UK`, 22), null],
    ];
    for (const [entry, expected] of cases) {
      expect(findFlashLocation(entry), entry.title).toEqual(expected && { lat: expected[0], lon: expected[1] });
    }
  });

  it('keeps a site named like an outlet when no publisher is known', async () => {
    const { findFlashLocation } = await import('@/services/news-map-flash');
    const cases: [NewsItem, [number, number] | null][] = [
      [item('Explosion reported - Kyiv TV Tower', 0), [50.45, 30.5]],
      [item('Fire crews respond - Kyiv Radio Station', 1), [50.45, 30.5]],
      [{ ...item('Air raid sirens - Kyiv Today - Reuters', 2), link: 'https://news.google.com/rss/articles/sirens' }, [50.45, 30.5]],
      [item('Air defenses intercept drones - Kyiv TV', 3), null],
    ];
    for (const [entry, expected] of cases) {
      expect(findFlashLocation(entry), entry.title).toEqual(expected && { lat: expected[0], lon: expected[1] });
    }
  });

  it('prefers a named city over a US state', async () => {
    expect(await flash(['Texas aid workers killed in Kyiv, Ukraine', 'Tornado damages homes across Texas']))
      .toEqual([[50.45, 30.5], [29.76, -95.37]]);
  });

  // One row per headline, so a wrong pulse cannot hide behind a missing one.
  it.each([
    ['U.S. Sudan sanctions target military leaders', [15.5, 30]],
    ['South Sudan: South Sudan declares state of emergency', null],
    ['US working on new round of Russia-Ukraine peace talks in January, Kremlin says', [48.5, 31]],
    ['Pentagon confirms strikes in Iran', [35.7, 51.4]],
    ['Explosion near the Kremlin', [55.75, 37.6]],
    ['Tehran strike rattles Wall Street', [35.7, 51.4]],
    ['Wall Street Journal: Missiles hit Kyiv overnight', [50.45, 30.5]],
    ['Minister Li Shan meets envoys in Beijing', [39.9, 116.4]],
    ['Clashes reported in Shan State', [20, 96.5]],
    ['Breaking - Iran Press Conference', [35.7, 51.4]],
    ['Air defenses intercept drones - https://example.org/kyiv/station', null],
    ['Iran-backed Houthis launch drones overnight', [15.4, 44.2]],
    ['Iraq says progress made at crisis talks with Iran-backed militia', [33.3, 44.4]],
    ['Airstrikes hit Sana\u2019a overnight', [15.4, 44.2]],
    ['Drones spotted over U.K. airbase', [51.5, -0.12]],
    ['Ballistic missiles target Tel Aviv', [32.1, 34.8]],
    ['Red Cross-led sea rescue', null],
    ['North Iran-backed Korea talks', null],
    ['South US-backed Sudan militia clashes', [15.5, 30]],
    ['US-backed South Sudan force deploys', null],
    ['Wildfire forces evacuations in New Mexico', null],
    ['New Mexico: New Mexico evacuates residents', null],
    ['Tropical storm forms in the Gulf of Mexico', null],
    ['Taiwan tracks ships in South China Sea', [25.03, 121.5]],
    ['New Mexico and Mexico sign border pact', [23.6, -102.5]],
    ['China deploys ships in South China Sea', [39.9, 116.4]],
  ])('places %j', async (title, expected) => {
    const { findFlashLocation } = await import('@/services/news-map-flash');
    const location = findFlashLocation(item(title, 0));
    expect(location).toEqual(expected && { lat: expected[0], lon: expected[1] });
  });

  it('counts headlines with a keyword that belongs to the hotspot, not a topic alone', () => {
    vi.mocked(updateHotspotEscalation).mockClear();
    updateDeckHotspots(TITLES);
    const expected = INTEL_HOTSPOTS.map(({ id, keywords, contextKeywords = [] }) => {
      const own = keywords.filter(keyword => !contextKeywords.includes(keyword));
      const count = TITLES.filter(title => matchesAnyKeyword(tokenizeForMatch(title), own)).length;
      return [id, count, count > 0, count / 2];
    });
    expect(vi.mocked(updateHotspotEscalation).mock.calls).toEqual(expected);
  });

  it('does not raise hotspots for excluded phrases or non-place lookalikes', () => {
    vi.mocked(updateHotspotEscalation).mockClear();
    updateDeckHotspots([
      'Kim Kardashian launches skincare line',
      "Brazil's Supreme Court rules on tax",
      'French Senate votes on budget',
      'Pope Leo XI speaks',
      'Young Nigerian tech innovators win prize',
      'Wildfire forces evacuations in New Mexico',
      'Tropical storm forms in the Gulf of Mexico',
      'Taiwan tracks ships in South China Sea',
      'Drones spotted over U.K. airbase',
    ]);
    const raised = vi.mocked(updateHotspotEscalation).mock.calls
      .filter(([, count]) => count > 0)
      .map(([id, count]) => [id, count]);
    expect(raised).toEqual([['taipei', 1], ['london', 1]]);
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
