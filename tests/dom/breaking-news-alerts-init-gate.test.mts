import { afterEach, describe, expect, it, vi } from 'vitest';

import type { NewsItem } from '@/types';

afterEach(() => {
  vi.useRealTimers();
  vi.resetModules();
  localStorage.clear();
});

function makeCriticalItem(title: string): NewsItem {
  return {
    source: 'Reuters World',
    title,
    link: 'https://example.com/breaking',
    pubDate: new Date(),
    isAlert: true,
    threat: { level: 'critical', category: 'military', confidence: 0.9, source: 'llm' },
  } as NewsItem;
}

describe('breaking-news-alerts lazy init gate and dedupe preservation', () => {
  it('suppresses RSS alerts during startup grace once ensureBreakingNewsAlertsInitialized runs', async () => {
    const mod = await import('@/services/breaking-news-alerts');
    const seen: unknown[] = [];
    const onAlert = (e: Event) => seen.push((e as CustomEvent).detail);
    document.addEventListener('wm:breaking-news', onAlert);
    try {
      mod.ensureBreakingNewsAlertsInitialized();
      mod.checkBatchForBreakingAlerts([makeCriticalItem('Missile strike reported near port')]);
      expect(seen).toHaveLength(0);
    } finally {
      document.removeEventListener('wm:breaking-news', onAlert);
      mod.destroyBreakingNewsAlerts();
    }
  });

  it('preserves persisted dedupe entries when OREF fires before explicit initBreakingNewsAlerts', async () => {
    const now = Date.now();
    localStorage.setItem(
      'wm-breaking-alerts-dedupe',
      JSON.stringify([['persisted-key-from-prior-session', now - 1_000]]),
    );

    const mod = await import('@/services/breaking-news-alerts');
    const seen: unknown[] = [];
    const onAlert = (e: Event) => seen.push((e as CustomEvent).detail);
    document.addEventListener('wm:breaking-news', onAlert);
    try {
      mod.dispatchOrefBreakingAlert([{
        id: 'oref-1',
        cat: '1',
        title: 'Rocket fire',
        desc: 'Take shelter immediately',
        data: ['Tel Aviv'],
        alertDate: new Date(now).toISOString(),
      }]);
      expect(seen).toHaveLength(1);

      const saved = JSON.parse(localStorage.getItem('wm-breaking-alerts-dedupe') ?? '[]') as Array<[string, number]>;
      const keys = new Set(saved.map(([k]) => k));
      expect(keys.has('persisted-key-from-prior-session')).toBe(true);
      expect(saved.length).toBeGreaterThanOrEqual(2);
    } finally {
      document.removeEventListener('wm:breaking-news', onAlert);
      mod.destroyBreakingNewsAlerts();
    }
  });

  it('is idempotent when initBreakingNewsAlerts is called after ensureBreakingNewsAlertsInitialized', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-04T12:00:00Z'));
    const mod = await import('@/services/breaking-news-alerts');
    const seen: unknown[] = [];
    const onAlert = (e: Event) => seen.push((e as CustomEvent).detail);
    document.addEventListener('wm:breaking-news', onAlert);
    try {
      mod.ensureBreakingNewsAlertsInitialized();
      // Advance 6s, then simulate late App.initBreakingAlerts() call: should NOT reset grace window.
      vi.advanceTimersByTime(6_000);
      mod.initBreakingNewsAlerts();
      vi.advanceTimersByTime(5_000); // 11s since first init (> 10s grace)
      mod.checkBatchForBreakingAlerts([makeCriticalItem('Major naval blockade announced')]);
      expect(seen).toHaveLength(1);
    } finally {
      document.removeEventListener('wm:breaking-news', onAlert);
      mod.destroyBreakingNewsAlerts();
    }
  });
});
