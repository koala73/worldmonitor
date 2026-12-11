/**
 * #12333: a Cyber Incidents marker shows text that reached the map from news
 * feeds through a language model. The popup must render it as text, link only
 * http(s) sources, and say when a report names no single organization.
 */
import { i18nEngine } from '@/services/i18n';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import en from '@/locales/en.json';
import type { CyberIncident, CyberIncidentsSnapshot } from '../../shared/cyber-incidents';

const hydrated = vi.hoisted(() => ({ value: undefined as unknown }));
vi.mock('@/services/bootstrap', () => ({ ensureHydrated: vi.fn(async () => hydrated.value) }));

import { renderCyberIncidentPopup } from '@/components/map-popup-cyber-incident';
import { cyberIncidentTitle, orderCyberIncidentsForDrawing } from '@/components/map/cyber-incident-style';

const NOW = Date.parse('2026-12-11T11:00:00Z');
const DAY = 24 * 60 * 60_000;

function incident(over: Partial<CyberIncident> = {}): CyberIncident {
  return {
    id: 'AU:woolworths', victim: 'Woolworths', country: 'AU', kind: 'breach', lat: -27.8, lon: 137, firstReportedAt: NOW - DAY, lastReportedAt: NOW,
    sources: [{ title: 'Woolworths confirms customer data breach', link: 'https://news.example.org/woolworths', publisher: 'Example Wire', publishedAt: NOW }],
    ...over,
  };
}
const parse = (html: string): Document => new DOMParser().parseFromString(html, 'text/html');
// The popup shows the reader's local date, so the expected text follows the machine's zone.
const day = (ms: number, year = true): string =>
  new Date(ms).toLocaleDateString('en-US', { ...(year ? { year: 'numeric' as const } : {}), month: 'short', day: 'numeric' });

beforeAll(() => {
  if (!i18nEngine.isInitialized) {
    i18nEngine.init({ lng: 'en', fallbackLng: 'en', resources: { en: en as Record<string, unknown> } });
  }
});

describe('cyber incident popup', () => {
  it('shows the victim, the kind, the country, both dates and each source as a new-tab link', () => {
    const doc = parse(renderCyberIncidentPopup(incident()));
    expect(doc.querySelector('.popup-title')?.textContent).toBe('Woolworths');
    expect(doc.querySelector('.popup-badge')?.textContent).toBe('Data breach');
    const stats = [...doc.querySelectorAll('.popup-stat')].map((el) => el.textContent?.replace(/\s+/g, ' ').trim());
    expect(stats).toEqual(['COUNTRYAustralia', `First reported${day(NOW - DAY)}`, `Last reported${day(NOW)}`]);
    const link = doc.querySelector<HTMLAnchorElement>('.popup-news-item a')!;
    expect(link.getAttribute('href')).toBe('https://news.example.org/woolworths');
    expect(link.target).toBe('_blank');
    expect(link.rel).toBe('noopener noreferrer');
    expect(link.textContent).toBe('Woolworths confirms customer data breach');
    expect(doc.querySelector('.news-source')?.textContent).toBe(`Example Wire · ${day(NOW, false)}`);
    expect(doc.body.textContent).not.toContain('No single organization is assigned to this marker.');
  });

  it('titles a country-level report by its country and says no organization is named', () => {
    const doc = parse(renderCyberIncidentPopup(incident({ id: 'AU:_country', victim: null, kind: 'other' })));
    expect(doc.querySelector('.popup-title')?.textContent).toBe('Reported cyberattacks in Australia');
    expect(doc.querySelector('.popup-badge')?.textContent).toBe('Cyberattack');
    expect(doc.body.textContent).toContain('No single organization is assigned to this marker.');
  });

  it('renders hostile feed text as text and drops a link that is not http(s)', () => {
    const hostile = '<img src=x onerror=alert(1)>';
    const doc = parse(renderCyberIncidentPopup(incident({
      victim: hostile,
      sources: [{ title: `"><script>alert(1)</script>${hostile}`, link: 'javascript:alert(1)', publisher: hostile, publishedAt: NOW }],
    })));
    expect(doc.querySelector('img, script')).toBeNull();
    expect(doc.querySelector('.popup-title')?.textContent).toBe(hostile);
    expect(doc.querySelector('.news-source')?.textContent).toContain(hostile);
    expect(doc.querySelector('.popup-news-item a')?.getAttribute('href')).toBe('');
  });
});

describe('cyber incident map helpers', () => {
  it('names the country in the reader\'s language', () => {
    expect(cyberIncidentTitle({ victim: null, country: 'AU' }, 'fr')).toBe('Reported cyberattacks in Australie');
    expect(cyberIncidentTitle({ victim: 'Woolworths', country: 'AU' }, 'fr')).toBe('Woolworths');
  });

  it('draws country-level markers first so a named victim near the centroid takes the click', () => {
    const ordered = orderCyberIncidentsForDrawing([
      incident({ id: 'AU:woolworths', lastReportedAt: NOW }),
      incident({ id: 'AU:_country', victim: null, lastReportedAt: NOW }),
      incident({ id: 'AU:nab', victim: 'NAB', lastReportedAt: NOW - DAY }),
    ]);
    expect(ordered.map((entry) => entry.id)).toEqual(['AU:_country', 'AU:nab', 'AU:woolworths']);
  });
});

describe('fetchCyberIncidents', () => {
  const snapshot = (incidents: CyberIncident[]): CyberIncidentsSnapshot => ({ incidents, windowDays: 7, generatedAt: NOW });

  beforeEach(() => {
    vi.resetModules();
    hydrated.value = undefined;
  });

  it('returns null until a valid snapshot is read, then keeps it through a failed or malformed read', async () => {
    const { fetchCyberIncidents } = await import('@/services/cyber-incidents');
    expect(await fetchCyberIncidents(undefined, NOW)).toBeNull();

    hydrated.value = snapshot([incident()]);
    expect((await fetchCyberIncidents(undefined, NOW))?.map((entry) => entry.id)).toEqual(['AU:woolworths']);

    hydrated.value = undefined;
    expect((await fetchCyberIncidents(undefined, NOW))?.length).toBe(1);
    hydrated.value = snapshot([incident({ sources: [{ title: 't', link: 'javascript:alert(1)', publisher: 'p', publishedAt: NOW }] })]);
    expect((await fetchCyberIncidents(undefined, NOW))?.map((entry) => entry.sources[0]!.link)).toEqual(['https://news.example.org/woolworths']);
  });

  it('accepts a week with no reported attack as an empty layer', async () => {
    const { fetchCyberIncidents } = await import('@/services/cyber-incidents');
    hydrated.value = snapshot([]);
    expect(await fetchCyberIncidents(undefined, NOW)).toEqual([]);
  });

  it('drops an incident last reported more than 7 days before the reader\'s clock', async () => {
    const { fetchCyberIncidents } = await import('@/services/cyber-incidents');
    hydrated.value = snapshot([
      incident(),
      incident({ id: 'AU:nab', victim: 'NAB', firstReportedAt: NOW - 9 * DAY, lastReportedAt: NOW - 8 * DAY }),
    ]);
    expect((await fetchCyberIncidents(undefined, NOW))?.map((entry) => entry.id)).toEqual(['AU:woolworths']);
  });
});
