// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const historyMocks = vi.hoisted(() => ({
  fetchCountryHistory: vi.fn(),
}));

vi.mock('@/services/country-history', () => ({
  fetchCountryHistory: historyMocks.fetchCountryHistory,
}));

vi.mock('@/services/entitlements', () => ({
  onEntitlementChange: () => () => {},
}));

vi.mock('@/services/analytics', () => ({
  trackCountryHistoryAction: vi.fn(),
  trackCountryHistoryUpsellClick: vi.fn(),
}));

import { HeadlineHistorySearch } from '@/app/headline-history-search';
import { CountryHistory } from '@/components/CountryHistory';
import { withoutOwnSourceSuffix } from '@/utils/headline-title';

describe('dogfood #12820 regressions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    document.body.innerHTML = '';
  });

  it('HeadlineHistorySearch decodes HTML entities and strips redundant trailing publisher suffix', async () => {
    const published: Array<Array<{ id: string; title: string; subtitle?: string }>> = [];
    const search = new HeadlineHistorySearch({
      fetchHeadlines: async () => [
        {
          title: 'Sahel summit &#8211; talks resume - BBC',
          source: 'BBC',
          link: 'https://example.com/sahel',
          publishedAt: Date.parse('2026-12-21T10:00:00Z'),
          lastServedAt: Date.parse('2026-12-21T10:00:00Z'),
        },
      ],
      publish: (items) => {
        published.push(items.map(i => ({ id: i.id, title: i.title, subtitle: i.subtitle })));
      },
      isLoadedMatch: () => false,
      isOpenable: () => true,
      formatAge: () => '2h ago',
      setPending: () => {},
      setTimeout: (cb) => {
        cb();
        return 0 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: () => {},
      now: () => Date.parse('2026-12-21T12:00:00Z'),
    });

    search.onQueryChange('sahel');
    await vi.waitFor(() => expect(published.length).toBeGreaterThan(0));

    expect(published[0]).toEqual([
      {
        id: 'https://example.com/sahel',
        title: 'Sahel summit \u2013 talks resume',
        subtitle: 'BBC · 2h ago',
      },
    ]);
  });

  it('HeadlineHistorySearch passes link to isLoadedMatch so aggregated feed copies dedupe against stripped loaded rows', async () => {
    const published: Array<Array<{ id: string; title: string }>> = [];
    const seenLinks: Array<string | undefined> = [];
    const search = new HeadlineHistorySearch({
      fetchHeadlines: async () => [
        {
          title: 'OpenAI launches new coding model - TechCrunch',
          source: 'AI News',
          link: 'https://example.com/openai-model',
          publishedAt: Date.parse('2026-12-21T10:00:00Z'),
          lastServedAt: Date.parse('2026-12-21T10:00:00Z'),
        },
      ],
      publish: (items) => {
        published.push(items.map(i => ({ id: i.id, title: i.title })));
      },
      isLoadedMatch: (_titleKey, _query, link) => {
        seenLinks.push(link);
        return link === 'https://example.com/openai-model';
      },
      isOpenable: () => true,
      formatAge: () => '2h ago',
      setPending: () => {},
      setTimeout: (cb) => {
        cb();
        return 0 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: () => {},
      now: () => Date.parse('2026-12-21T12:00:00Z'),
    });

    search.onQueryChange('openai');
    await vi.waitFor(() => expect(seenLinks).toEqual(['https://example.com/openai-model']));
    expect(published).toEqual([]);
  });

  it('CountryHistory exposes only one button per date and explains daily snapshot timing', async () => {
    const points = Array.from({ length: 7 }, (_, i) => ({
      date: `2026-12-${String(15 + i).padStart(2, '0')}`,
      capturedAt: Date.parse(`2026-12-${String(15 + i).padStart(2, '0')}T06:15:00Z`),
      cii: {
        score: 25 + i,
        version: 'v14',
        observedAt: Date.parse(`2026-12-${String(15 + i).padStart(2, '0')}T06:15:00Z`),
      },
      resilience: {
        score: 64,
        version: 'v1',
        observedAt: Date.parse(`2026-12-${String(15 + i).padStart(2, '0')}T06:15:00Z`),
      },
      ciiVersionBreak: false,
      resilienceVersionBreak: false,
      keySignals: [],
      topEvents: [
        {
          title: 'France grid update - Reuters',
          source: 'Reuters',
          link: 'https://example.com/fr-grid',
          publishedAt: Date.parse(`2026-12-${String(15 + i).padStart(2, '0')}T05:00:00Z`),
        },
      ],
    }));

    historyMocks.fetchCountryHistory.mockResolvedValue({
      country: 'FR',
      requestedDays: 7,
      allowedDays: 7,
      effectiveDays: 7,
      returnedDays: 7,
      stale: false,
      upstreamUnavailable: false,
      points,
    });

    const mount = document.createElement('div');
    document.body.append(mount);
    const controller = new AbortController();
    new CountryHistory(mount, 'FR', controller.signal);

    await vi.waitFor(() => {
      expect(mount.querySelectorAll('.country-history-dates button')).toHaveLength(7);
    });

    const allButtonRoles = mount.querySelectorAll('button, [role="button"]');
    expect(allButtonRoles).toHaveLength(7);

    const circles = mount.querySelectorAll('svg.country-history-chart circle');
    expect(circles).toHaveLength(14);
    for (const circle of circles) {
      expect(circle.getAttribute('aria-hidden')).toBe('true');
      expect(circle.getAttribute('role')).toBeNull();
    }

    const snapshotNote = mount.querySelector('.country-history-snapshot-note');
    expect(snapshotNote?.textContent).toContain('06:15 UTC');
    expect(snapshotNote?.textContent).toContain('Instability Index');

    const firstEventLink = mount.querySelector('.country-history-detail ul li a');
    expect(firstEventLink?.textContent).toBe('France grid update');

    controller.abort();
  });

  it('withoutOwnSourceSuffix strips only the matching trailing publisher', () => {
    expect(withoutOwnSourceSuffix('OpenAI launches model - TechCrunch', 'TechCrunch')).toBe('OpenAI launches model');
    expect(withoutOwnSourceSuffix('Talks resume - France', 'Reuters')).toBe('Talks resume - France');
  });
});
