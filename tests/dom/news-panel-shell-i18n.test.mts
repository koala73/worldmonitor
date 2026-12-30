import { beforeAll, describe, expect, it, vi } from 'vitest';

import { i18nEngine } from '@/services/i18n';
import enShell from '@/locales/en.shell.json';
import { corroborationFlag, corroborationFlagHtml, corroborationLabel } from '@/utils/corroboration-flag';
import { describePublisherRoster, tierChip } from '@/components/news/publisher-roster';
import { NewsPanel } from '@/components/NewsPanel';
import type { NewsItem } from '@/types';

const RAW_I18N_KEY_RE = /^[a-z][A-Za-z0-9]*(?:\.[A-Za-z0-9_-]+)+$/;

function findRawKeys(root: ParentNode): string[] {
  const hits: string[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const value = (node.nodeValue ?? '').trim();
    if (RAW_I18N_KEY_RE.test(value)) hits.push(`text:${value}`);
  }
  for (const el of root.querySelectorAll<HTMLElement>('[title],[aria-label],[placeholder]')) {
    for (const attr of ['title', 'aria-label', 'placeholder'] as const) {
      const value = (el.getAttribute(attr) ?? '').trim();
      if (RAW_I18N_KEY_RE.test(value)) hits.push(`${attr}:${value}`);
    }
  }
  return hits;
}

beforeAll(() => {
  i18nEngine.init({
    lng: 'en',
    fallbackLng: 'en',
    resources: { en: enShell as Record<string, unknown> },
  });
});

describe('NewsPanel and corroboration labels before the full English catalogue loads (#12092)', () => {
  it('resolves corroboration flags and labels to English fallbacks without en.json', () => {
    const single = corroborationFlag({ state: 'single-publisher', publishers: 1 });
    expect(single?.text).toBe('Single publisher');
    expect(single?.hint).toContain('Only one publisher');

    const tier4 = corroborationFlag({ state: 'tier4-only', publishers: 2 });
    expect(tier4?.text).toBe('Low-tier sources only');
    expect(tier4?.hint).toContain('tier-4 source');

    const corroborated = corroborationLabel({ state: 'corroborated', publishers: 3 });
    expect(corroborated?.text).toBe('3 publishers');

    const html = corroborationFlagHtml({ state: 'single-publisher', publishers: 1 });
    expect(html).not.toContain('components.corroboration.');
  });

  it('resolves publisher roster and tier chip labels to English fallbacks without en.json', () => {
    const chip1 = tierChip(1);
    expect(chip1.label).toBe('T1');
    expect(chip1.title).toContain('Tier 1');

    const chipNone = tierChip(null);
    expect(chipNone.label).toBe('T?');
    expect(chipNone.title).toContain('Tier not declared');

    const roster = describePublisherRoster(
      { state: 'corroborated', publishers: 2 },
      [
        { family: 'reuters', name: 'Reuters', tier: 1, labels: ['Reuters World'], sameCopy: true },
        { family: 'bbc', name: 'BBC', tier: 2, labels: ['BBC World'] },
      ],
    );
    expect(roster).not.toBeNull();
    expect(roster?.summary).toBe('Reported by 2 publishers, including 1 tier-1');
    expect(roster?.legend).toContain('Tiers rank sources');
    expect(roster?.docsLabel).toBe('How tiers are assigned');
    expect(roster?.rows[0]?.feeds).toContain('Feeds seen:');
    expect(roster?.rows[0]?.sameCopy).toBe('Same copy, counted once');
  });

  it('paints zero raw i18n keys in NewsPanel flat render and header controls before en.json loads', () => {
    vi.useFakeTimers();
    try {
      const panel = new NewsPanel('politics', 'World News', undefined, {
        clusterNews: async () => [],
        generateSummary: async () => null,
        translateText: async () => null,
        canTranslate: () => false,
      });
      document.body.appendChild(panel.getElement());

      const items: NewsItem[] = [
        {
          source: 'BBC World',
          title: 'UN Security Council convenes emergency session',
          snippet: 'Diplomats met in New York to review maritime corridor security.',
          link: 'https://www.bbc.co.uk/news/world-1',
          pubDate: new Date(Date.now() - 10 * 60 * 1000),
          isAlert: false,
          corroborationCount: 1,
        },
      ];

      panel.renderNews(items);
      vi.runAllTimers();

      const flag = panel.getElement().querySelector('.corroboration-flag');
      expect(flag?.textContent).toBe('Single publisher');
      expect(findRawKeys(panel.getElement())).toEqual([]);
      panel.destroy();
    } finally {
      vi.useRealTimers();
    }
  });
});
