import { afterEach, describe, expect, it, vi } from 'vitest';

import type { NewsItem } from '@/types';

afterEach(() => {
  vi.resetModules();
  localStorage.clear();
});

async function alertLevelFor(title: string, overrides: Partial<NewsItem> = {}) {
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
      ...overrides,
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

  it('a moment clip wrapper', async () => {
    expect(await alertLevelFor('Moment missile hits central Kyiv')).toEqual(['high']);
  });

  it('a trailing news bulletin suffix', async () => {
    expect(await alertLevelFor('Deadly strikes on Ukraine as NATO meets | Morning News Bulletin 3 December 2026 - SBS')).toEqual(['high']);
  });

  it('a rhetorical question analysis headline', async () => {
    expect(await alertLevelFor('Hormuz turns into war zone: 69 US drones lost, 15 ships hit despite US protection. Is America losing its grip on the strait?')).toEqual(['high']);
  });

  it('a trusted-aggregator question headline credited via originPublisher', async () => {
    expect(await alertLevelFor(
      'The attack on the Slavyansk Oil Refinery: what is known? - Цензор.НЕТ',
      { source: 'Ukraine Google News', originPublisher: 'Цензор.НЕТ' },
    )).toEqual(['high']);
  });

  it('a trusted-aggregator question headline credited via publisher', async () => {
    expect(await alertLevelFor(
      'The attack on the Slavyansk Oil Refinery: what is known? - Цензор.НЕТ',
      { source: 'Ukraine Google News', publisher: 'Цензор.НЕТ' },
    )).toEqual(['high']);
  });

  it('a cumulative ceasefire tally', async () => {
    expect(await alertLevelFor('Almost 1,700 Palestinians, including 360 children, killed during Gaza ceasefire - TASS')).toEqual(['high']);
  });

  it('a multi-day cumulative recap', async () => {
    expect(await alertLevelFor('Russian attacks on Kyiv kill 19, injure about 160 over past three days')).toEqual(['high']);
  });

  it('a leading multi-day campaign recap', async () => {
    expect(await alertLevelFor('Two days of Russian attacks on Kyiv leave 14 dead and 96 injured')).toEqual(['high']);
  });

  it('a periodic monthly casualty rate', async () => {
    expect(await alertLevelFor('[Nearly 1,000 Civilians Killed Monthly in Sudan')).toEqual(['high']);
  });

  it('a monthly death toll headline', async () => {
    expect(await alertLevelFor('Monthly death toll in Sudan nears 1,000')).toEqual(['high']);
  });

  it('a new attack stays critical', async () => {
    expect(await alertLevelFor('Israeli strike on Gaza school shelter kills 14, civil defence says')).toEqual(['critical']);
  });

  it('a discrete attack at a cattle market held every week stays critical', async () => {
    expect(await alertLevelFor('Gunmen kill 50 at a cattle market held every week in Nigeria')).toEqual(['critical']);
  });

  it('a discrete attack at a bus station used every day stays critical', async () => {
    expect(await alertLevelFor('Gunmen kill 30 at a bus station used every day')).toEqual(['critical']);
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
