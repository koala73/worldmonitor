/**
 * AI Insights focal points used a fixed "signals" noun, so one map signal
 * read "11 news • 1 signals".
 */
import { afterEach, beforeAll, expect, it, vi } from 'vitest';

import { initTestI18n } from './helpers/i18n.mts';
import type { FocalPoint } from '@/types';

vi.mock('@/services/persistent-cache', () => ({
  getPersistentCache: vi.fn(async () => null),
  setPersistentCache: vi.fn(async () => {}),
  deletePersistentCache: vi.fn(async () => {}),
  deletePersistentCacheByPrefix: vi.fn(),
}));

vi.mock('@/services/insights-loader', () => ({
  getServerInsights: vi.fn(() => null),
  fetchServerInsights: vi.fn(async () => null),
  MAX_AGE_MS: 3_600_000,
}));

vi.mock('@/services/ml-worker', () => ({
  mlWorker: { isAvailable: false, classifySentiment: vi.fn(async () => null) },
}));

import { InsightsPanel } from '@/components/InsightsPanel';

type FocalRenderer = {
  lastFocalPoints: FocalPoint[];
  renderFocalPoints(): string;
  destroy(): void;
};

let panel: FocalRenderer | null = null;

beforeAll(initTestI18n);

afterEach(() => {
  panel?.destroy();
  panel = null;
  document.body.replaceChildren();
});

function focalPoint(newsMentions: number, signalCount: number): FocalPoint {
  return {
    id: 'fp-ua',
    entityId: 'UA',
    entityType: 'country',
    displayName: 'Ukraine',
    newsMentions,
    newsVelocity: 1,
    topHeadlines: [],
    signalTypes: ['military_flight'],
    signalCount,
    highSeverityCount: 0,
    signalDescriptions: [],
    focalScore: 8,
    urgency: 'elevated',
    narrative: '',
    correlationEvidence: [],
  };
}

function statsHtml(newsMentions: number, signalCount: number): string {
  panel?.destroy();
  panel = new InsightsPanel() as unknown as FocalRenderer;
  panel.lastFocalPoints = [focalPoint(newsMentions, signalCount)];
  const html = panel.renderFocalPoints();
  const stats = html.match(/class="focal-point-stats">\s*([^<]+)/);
  return stats?.[1]?.trim() ?? html;
}

it('says "1 signal" when a focal point has one map signal', () => {
  expect(statsHtml(11, 1)).toBe('11 news • 1 signal');
});

it('says "2 signals" when a focal point has two map signals', () => {
  expect(statsHtml(11, 2)).toBe('11 news • 2 signals');
});
