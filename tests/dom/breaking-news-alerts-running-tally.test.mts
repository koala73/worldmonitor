import { afterEach, describe, expect, it, vi } from 'vitest';

import type { NewsItem } from '@/types';

afterEach(() => {
  vi.resetModules();
  localStorage.clear();
});

async function alertLevelFor(title: string) {
  const mod = await import('@/services/breaking-news-alerts');
  const seen: Array<{ threatLevel: string }> = [];
  const listener = (event: Event) => seen.push((event as CustomEvent).detail);
  document.addEventListener('wm:breaking-news', listener);
  try {
    mod.checkBatchForBreakingAlerts([{
      source: 'Guardian World',
      title,
      link: 'https://example.com/story',
      pubDate: new Date(),
      isAlert: true,
      threat: { level: 'critical', category: 'conflict', confidence: 0.9, source: 'llm' },
    } as NewsItem]);
  } finally {
    document.removeEventListener('wm:breaking-news', listener);
  }
  return seen.map((alert) => alert.threatLevel);
}

describe('a running total or non-event wrapper labelled critical alerts as high', () => {
  it('a monthly count with so far', async () => {
    expect(await alertLevelFor('Israeli strikes kill 16 schoolchildren so far this month, Gaza ministry says')).toEqual(['high']);
  });

  it('a bare monthly casualty count', async () => {
    expect(await alertLevelFor('17 Children Martyred in Gaza This Month')).toEqual(['high']);
  });

  it('a daily recap', async () => {
    expect(await alertLevelFor('Afternoon recap: Israel kills 9 in Gaza, threatens to displace 1 million')).toEqual(['high']);
  });

  it('a video wrapper', async () => {
    expect(await alertLevelFor('Watch: Israeli attack on residential building in Gaza City wounds children')).toEqual(['high']);
  });

  it('a new attack stays critical', async () => {
    expect(await alertLevelFor('Israeli strike on Gaza school shelter kills 14, civil defence says')).toEqual(['critical']);
  });

  it('drops an item dated far in the future', async () => {
    const mod = await import('@/services/breaking-news-alerts');
    const seen: Array<{ threatLevel: string }> = [];
    const listener = (event: Event) => seen.push((event as CustomEvent).detail);
    document.addEventListener('wm:breaking-news', listener);
    try {
      mod.checkBatchForBreakingAlerts([{
        source: 'Reuters',
        title: 'Strikes hit targets in Ukraine',
        link: 'https://www.reuters.com/story',
        pubDate: new Date(Date.now() + 2 * 60 * 60 * 1000),
        isAlert: true,
        threat: { level: 'critical', category: 'conflict', confidence: 0.9, source: 'llm' },
      } as NewsItem]);
    } finally {
      document.removeEventListener('wm:breaking-news', listener);
    }
    expect(seen).toEqual([]);
  });
});
