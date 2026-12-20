/**
 * The header findings button tooltip used one fixed noun, so two low-priority
 * findings read "2 intelligence finding".
 */
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { initTestI18n } from './helpers/i18n.mts';

const { getRecentSignals } = vi.hoisted(() => ({
  getRecentSignals: vi.fn(() => [] as Array<Record<string, unknown>>),
}));

vi.mock('@/services/correlation', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/correlation')>(),
  getRecentSignals,
}));

vi.mock('@/services/cross-module-integration', () => ({
  getRecentAlerts: () => [],
}));

import { IntelligenceFindingsBadge } from '@/components/IntelligenceGapBadge';

let findings: IntelligenceFindingsBadge | null = null;

beforeAll(initTestI18n);

beforeEach(() => {
  getRecentSignals.mockReset();
  document.body.replaceChildren();
  const headerRight = document.createElement('div');
  headerRight.className = 'header-right';
  document.body.append(headerRight);
});

afterEach(() => {
  findings?.destroy();
  findings = null;
  document.body.replaceChildren();
});

function lowPrioritySignal(id: string) {
  return {
    id,
    type: 'keyword_spike' as const,
    title: `Signal ${id}`,
    description: 'Low-priority finding',
    confidence: 0.4,
    timestamp: new Date(),
    data: {},
  };
}

async function mountWithSignals(count: number) {
  getRecentSignals.mockReturnValue(Array.from({ length: count }, (_, i) => lowPrioritySignal(String(i + 1))));
  findings = new IntelligenceFindingsBadge();
  const badge = document.querySelector<HTMLButtonElement>('.intel-findings-badge');
  expect(badge).not.toBeNull();
  await vi.waitFor(() => expect(badge!.title).not.toBe('Intelligence findings'));
  return badge!;
}

it('says "1 intelligence finding" for a single low-priority finding', async () => {
  const badge = await mountWithSignals(1);
  expect(badge.title).toBe('1 intelligence finding');
});

it('says "2 intelligence findings" for two low-priority findings', async () => {
  const badge = await mountWithSignals(2);
  expect(badge.title).toBe('2 intelligence findings');
});
