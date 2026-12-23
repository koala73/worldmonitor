/**
 * formatTime picks the unit for a relative timestamp. It has to pick it after
 * rounding: a story from 59.5 minutes ago used to read "60 minutes ago" and one
 * from 23.5 hours ago "24 hours ago".
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { formatTime } from '@/utils';

import { initTestI18n } from './helpers/i18n.mts';

const NOW = new Date('2026-06-15T12:00:00Z');
const secondsAgo = (n: number): Date => new Date(NOW.getTime() - n * 1000);

beforeAll(async () => {
  await initTestI18n();
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('formatTime units', () => {
  it('moves to hours when the minutes round up to 60', () => {
    expect(formatTime(secondsAgo(59 * 60 + 29))).toBe('59 minutes ago');
    expect(formatTime(secondsAgo(59 * 60 + 30))).toBe('1 hour ago');
    expect(formatTime(secondsAgo(3599))).toBe('1 hour ago');
  });

  it('moves to days when the hours round up to 24', () => {
    expect(formatTime(secondsAgo(23 * 3600 + 29 * 60))).toBe('23 hours ago');
    expect(formatTime(secondsAgo(23 * 3600 + 30 * 60))).toBe('yesterday');
    expect(formatTime(secondsAgo(86399))).toBe('yesterday');
  });

  it('never shows 60 minutes or 24 hours', () => {
    for (let s = 60; s < 3 * 86400; s += 7) {
      const label = formatTime(secondsAgo(s));
      expect(label, `${s}s`).not.toMatch(/^(60 minutes|24 hours) ago$/);
    }
  });

  it('keeps the labels away from the unit edges', () => {
    expect(formatTime(secondsAgo(30))).toBe('30 seconds ago');
    expect(formatTime(secondsAgo(90))).toBe('2 minutes ago');
    expect(formatTime(secondsAgo(2 * 3600))).toBe('2 hours ago');
    expect(formatTime(secondsAgo(5 * 86400))).toBe('5 days ago');
  });

  it('reads "now" for a timestamp ahead of the clock', () => {
    expect(formatTime(secondsAgo(0))).toBe('now');
    expect(formatTime(secondsAgo(-1))).toBe('now');
    expect(formatTime(secondsAgo(-45 * 60))).toBe('now');
  });
});
