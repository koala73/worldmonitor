import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18nEngine } from '@/services/i18n';
import en from '@/locales/en.json';

vi.mock('globe.gl', () => ({ default: vi.fn() }));
vi.mock('@/config/orbital-watch-flag', () => ({ ORBITAL_WATCH_ENABLED: false }));

import { MapPopup } from '@/components/MapPopup';
import { formatDataCenterPower, renderAllDataCenterPopup } from '@/components/map-popup-all-data-center';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { restoreEnglish, useCatalogue } from './helpers/i18n.mts';
import {
  SP_REPRINT_NOTICE,
  loadAllDataCenters,
  osmElementUrl,
  parseDataCenters,
  resetDataCentersForTest,
  type DataCenterPoint,
} from '@/services/all-data-centers';

beforeAll(() => {
  if (!i18nEngine.isInitialized) {
    i18nEngine.init({ lng: 'en', fallbackLng: 'en', resources: { en: en as Record<string, unknown> } });
  }
});

const SAMPLE = {
  features: [
    ['n10014176940', 18.41744, -66.10899, 'Microsoft', 'Microsoft', null],
    ['w998933381', 40.54453, -74.53776, 'Rackspace Somerset NYC1', '', 12.5],
    ['r13400606', 55.5679, 37.95685, '  Padded Name  ', ' MTS Group '],
  ],
  facilities451: { features: [[37.95716, -8.86089, 'Portuguese Republic', 3.8], [38.01119, -1.1557, 'Kingdom of Spain', null]] },
};

describe('parseDataCenters', () => {
  it('maps OSM rows and 451-only rows to typed points and trims text', () => {
    const { features } = parseDataCenters(SAMPLE);
    expect(features).toHaveLength(5);
    expect(features[1]).toEqual({ id: 'w998933381', source: 'osm', lat: 40.54453, lon: -74.53776, name: 'Rackspace Somerset NYC1', operator: '', country: '', itPowerMW: 12.5 });
    expect(features[2]).toMatchObject({ name: 'Padded Name', operator: 'MTS Group', itPowerMW: null });
    expect(features[3]).toEqual({ id: 'p0', source: '451', lat: 37.95716, lon: -8.86089, name: '', operator: '', country: 'Portuguese Republic', itPowerMW: 3.8 });
    expect(features[4]).toMatchObject({ id: 'p1', itPowerMW: null });
  });

  it('drops rows with a bad id, bad coordinates or negative power and keeps the rest', () => {
    const { features } = parseDataCenters({
      features: [
        ['x123', 1, 2, 'bad prefix', ''],
        ['n12abc', 1, 2, 'bad digits', ''],
        ['n1', 91, 2, 'lat out of range', ''],
        ['n2', 1, -181, 'lon out of range', ''],
        ['n3', Number.NaN, 2, 'nan', ''],
        ['n4', '1', 2, 'string lat', ''],
        'not-a-row',
        ['n5', 10, 20, null, undefined, -4],
      ],
      facilities451: { features: [[95, 0, 'Nowhere', 1], 'junk', [1, 2, 'Okland', 2]] },
    });
    expect(features.map((f) => f.id)).toEqual(['n5', 'p2']);
    expect(features[0]).toMatchObject({ name: '', operator: '', itPowerMW: null });
  });

  it('tolerates a file without a 451 block and rejects a payload without features', () => {
    expect(parseDataCenters({ features: [] }).features).toEqual([]);
    expect(() => parseDataCenters(null)).toThrow();
    expect(() => parseDataCenters({ features: 'nope' })).toThrow();
  });
});

describe('osmElementUrl', () => {
  it('links node, way and relation ids to their openstreetmap.org page', () => {
    expect(osmElementUrl('n10014176940')).toBe('https://www.openstreetmap.org/node/10014176940');
    expect(osmElementUrl('w998933381')).toBe('https://www.openstreetmap.org/way/998933381');
    expect(osmElementUrl('r13400606')).toBe('https://www.openstreetmap.org/relation/13400606');
  });

  it('returns null for anything that is not a typed numeric id', () => {
    for (const bad of ['', 'x1', 'n', 'n1/../../evil', 'n1"onmouseover="x', 'javascript:alert(1)', 'n-5', 'p0']) {
      expect(osmElementUrl(bad)).toBeNull();
    }
  });
});

describe('loadAllDataCenters', () => {
  beforeEach(() => resetDataCentersForTest());
  afterEach(() => vi.unstubAllGlobals());

  it('fetches the static extract once and caches the promise', async () => {
    const fetchMock = vi.fn(async (_url: string) => new Response(JSON.stringify(SAMPLE), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const [a, b] = await Promise.all([loadAllDataCenters(), loadAllDataCenters()]);
    await loadAllDataCenters();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/data/data-centers.json');
    expect(a).toBe(b);
    expect(a.features).toHaveLength(5);
  });

  it('does not cache a failure, so the next enable retries', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('nope', { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(SAMPLE), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(loadAllDataCenters()).rejects.toThrow(/503/);
    await expect(loadAllDataCenters()).resolves.toMatchObject({ features: expect.any(Array) });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

const OSM_PLAIN: DataCenterPoint = { id: 'w998933381', source: 'osm', lat: 40.5, lon: -74.5, name: 'Rackspace Somerset NYC1', operator: 'Rackspace', country: '', itPowerMW: null };
const OSM_POWER: DataCenterPoint = { ...OSM_PLAIN, itPowerMW: 12.5 };
const ONLY_451: DataCenterPoint = { id: 'p7', source: '451', lat: 37.9, lon: -8.8, name: '', operator: '', country: 'Portuguese Republic', itPowerMW: 3.8 };

describe('renderAllDataCenterPopup', () => {
  const parse = (html: string) => new DOMParser().parseFromString(html, 'text/html');
  const credits = (doc: Document) => [...doc.querySelectorAll('.popup-attribution')].map((n) => n.textContent ?? '');

  it('formats power in the app language, and shows sites under 1 MW in kW, never 0 MW', async () => {
    expect(formatDataCenterPower(0.006)).toBe('6 kW');
    expect(formatDataCenterPower(0.0004)).toBe('1 kW');
    expect(formatDataCenterPower(12.5)).toBe('12.5 MW');
    const de = JSON.parse(readFileSync(resolve(process.cwd(), 'src/locales/de.json'), 'utf8'));
    await useCatalogue('de', de);
    try {
      expect(formatDataCenterPower(12.5)).toBe('12,5 MW');
    } finally {
      await restoreEnglish();
    }
  });

  it('OSM dot without power: name, operator, OSM link and only the ODbL credit', () => {
    const doc = parse(renderAllDataCenterPopup(OSM_PLAIN));
    const text = doc.body.textContent ?? '';
    expect(text).toContain('Rackspace Somerset NYC1');
    expect(text).toContain('Rackspace');
    expect(text).toContain('Mapped by OpenStreetMap volunteers');
    const osm = doc.querySelector('a.popup-link');
    expect(osm?.textContent).toContain('View on OpenStreetMap');
    expect(osm?.getAttribute('href')).toBe('https://www.openstreetmap.org/way/998933381');
    expect(osm?.getAttribute('rel')).toContain('noopener');
    expect(credits(doc)).toEqual(['© OpenStreetMap contributors']);
    expect(doc.querySelector('.popup-attribution a')?.getAttribute('href')).toBe('https://www.openstreetmap.org/copyright');
    expect(text).not.toContain('S&P Global');
    expect(text).not.toContain('IT POWER');
  });

  it('OSM dot with 451 power shows the power and BOTH credits, including the S&P reprint notice', () => {
    const doc = parse(renderAllDataCenterPopup(OSM_POWER));
    const text = doc.body.textContent ?? '';
    expect(text).toContain('IT POWER');
    expect(text).toContain('12.5 MW (451 Research)');
    const lines = credits(doc);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe('© OpenStreetMap contributors');
    expect(lines[1]).toContain(SP_REPRINT_NOTICE);
    const doi = [...doc.querySelectorAll('.popup-attribution a')].find((a) => a.getAttribute('href')?.startsWith('https://doi.org/'));
    expect(doi?.getAttribute('href')).toBe('https://doi.org/10.5281/zenodo.23955405');
  });

  it('451-only dot: generic title, country, power, S&P notice, DOI link, no OSM link or credit', () => {
    const doc = parse(renderAllDataCenterPopup(ONLY_451));
    const text = doc.body.textContent ?? '';
    expect(doc.querySelector('.popup-title')?.textContent).toContain('Data center');
    expect(text).toContain('Portuguese Republic');
    expect(text).toContain('3.8 MW (451 Research)');
    expect(doc.querySelector('a.popup-link')).toBeNull();
    const lines = credits(doc);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(SP_REPRINT_NOTICE);
    expect(text).not.toContain('© OpenStreetMap contributors');
  });

  it('451-only dot without power still carries the S&P notice (its location is 451 data)', () => {
    const doc = parse(renderAllDataCenterPopup({ ...ONLY_451, itPowerMW: null }));
    expect(doc.body.textContent).not.toContain('IT POWER');
    expect(credits(doc).join(' ')).toContain(SP_REPRINT_NOTICE);
  });

  it('falls back to "Unnamed data center" for an unnamed OSM dot and omits the stats row', () => {
    const doc = parse(renderAllDataCenterPopup({ ...OSM_PLAIN, id: 'n42', name: '', operator: '' }));
    expect(doc.querySelector('.popup-title')?.textContent).toContain('Unnamed data center');
    expect(doc.querySelector('.popup-stats')).toBeNull();
    expect(doc.querySelector('a.popup-link')?.getAttribute('href')).toBe('https://www.openstreetmap.org/node/42');
  });

  it('links relations to /relation/', () => {
    expect(parse(renderAllDataCenterPopup({ ...OSM_PLAIN, id: 'r7' })).querySelector('a.popup-link')?.getAttribute('href')).toBe('https://www.openstreetmap.org/relation/7');
  });

  it('escapes hostile text and omits the link for a malformed id', () => {
    const html = renderAllDataCenterPopup({
      ...OSM_POWER,
      id: 'n1"><script>alert(1)</script>',
      name: '<img src=x onerror=alert(1)>',
      operator: '<script>evil()</script>',
    });
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<script>');
    const doc = parse(html);
    expect(doc.querySelector('img')).toBeNull();
    expect(doc.querySelector('a.popup-link')).toBeNull();
    expect(doc.querySelector('.popup-title')?.textContent).toContain('<img src=x onerror=alert(1)>');
    const hostileCountry = parse(renderAllDataCenterPopup({ ...ONLY_451, country: '<b onmouseover=x>Land</b>' }));
    expect(hostileCountry.querySelector('b')).toBeNull();
  });

  it('opens and closes through MapPopup.show()', () => {
    document.body.innerHTML = '';
    const popup = new MapPopup(document.body);
    popup.show({ type: 'allDataCenter', data: OSM_POWER, x: 120, y: 90 });
    const el = document.querySelector('.map-popup') as HTMLElement | null;
    expect(el?.textContent).toContain('Rackspace Somerset NYC1');
    (el?.querySelector('.popup-close') as HTMLButtonElement | null)?.click();
    expect(document.querySelector('.map-popup')).toBeNull();
  });
});
