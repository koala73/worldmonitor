/**
 * WorldClockPanel OPEN / CLSD status, read from the rendered panel at fixed
 * instants. Every time is the exchange's local time with its UTC offset.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { WorldClockPanel } from '@/components/WorldClockPanel';

import { initTestI18n } from './helpers/i18n.mts';

beforeAll(async () => {
  await initTestI18n();
});

/** Panel.setSafeContent commits behind a trailing debounce; drain it. */
const CONTENT_DEBOUNCE_MS = 150;
const TICK_MS = 1000;
const HALF_HOUR_MS = 1_800_000;
const STORAGE_KEY = 'worldmonitor-world-clock-cities';

// Every exchange on a regular Tuesday, then one day of each other shape. Trading
// ends when the closing auction or pre-close starts.
const TRADING_DAYS: [cityId: string, date: string, utcOffset: string, sessions: string, day: string][] = [
  ['new-york', '2026-12-22', '-05:00', '09:30-16:00', 'regular'],
  ['chicago', '2026-12-22', '-06:00', '08:30-15:00', 'regular'],
  ['sao-paulo', '2026-12-22', '-03:00', '10:00-17:55', 'regular'],
  ['london', '2026-12-22', '+00:00', '08:00-16:30', 'regular'],
  ['paris', '2026-12-22', '+01:00', '09:00-17:30', 'regular'],
  ['frankfurt', '2026-12-22', '+01:00', '09:00-17:30', 'regular'],
  ['zurich', '2026-12-22', '+01:00', '09:00-17:20', 'regular'],
  ['moscow', '2026-12-22', '+03:00', '09:00-18:55', 'regular'],
  ['istanbul', '2026-12-22', '+03:00', '10:00-18:00', 'regular'],
  ['riyadh', '2026-12-22', '+03:00', '10:00-15:00', 'regular'],
  ['dubai', '2026-12-22', '+04:00', '10:00-14:45', 'regular'],
  ['mumbai', '2026-12-22', '+05:30', '09:15-15:30', 'regular'],
  ['bangkok', '2026-12-22', '+07:00', '10:00-12:30 14:00-16:30', 'regular'],
  ['singapore', '2026-12-22', '+08:00', '09:00-12:00 13:00-17:00', 'regular'],
  ['hong-kong', '2026-12-22', '+08:00', '09:30-12:00 13:00-16:00', 'regular'],
  ['shanghai', '2026-12-22', '+08:00', '09:30-11:30 13:00-14:57', 'regular'],
  ['seoul', '2026-12-22', '+09:00', '09:00-15:20', 'regular'],
  ['tokyo', '2026-12-22', '+09:00', '09:00-11:30 12:30-15:25', 'regular'],
  ['sydney', '2026-12-22', '+11:00', '10:00-16:00', 'regular'],
  ['auckland', '2026-12-22', '+13:00', '10:00-16:45', 'regular'],
  ['toronto', '2026-12-22', '-05:00', '09:30-16:00', 'regular'],
  ['mexico-city', '2026-12-22', '-06:00', '08:30-15:00', 'regular'],
  ['buenos-aires', '2026-12-22', '-03:00', '10:30-18:00', 'regular'],
  ['johannesburg', '2026-12-22', '+02:00', '09:00-16:50', 'regular'],
  ['cairo', '2026-12-22', '+02:00', '10:00-14:15', 'regular'],
  ['lagos', '2026-12-22', '+01:00', '09:30-15:50', 'regular'],
  ['jakarta', '2026-12-22', '+07:00', '09:00-12:00 13:30-15:50', 'regular'],
  ['taipei', '2026-12-22', '+08:00', '09:00-13:25', 'regular'],
  ['kuala-lumpur', '2026-12-22', '+08:00', '09:00-12:30 14:30-16:45', 'regular'],
  ['new-york', '2026-12-24', '-05:00', '09:30-13:00', 'Christmas Eve'],
  ['sao-paulo', '2027-07-12', '-03:00', '10:00-16:55', 'US daylight time'],
  ['sao-paulo', '2027-02-10', '-03:00', '13:00-17:55', 'Ash Wednesday'],
  ['london', '2026-12-24', '+00:00', '08:00-12:30', 'Christmas Eve'],
  ['paris', '2026-12-24', '+01:00', '09:00-13:55', 'Christmas Eve'],
  ['frankfurt', '2026-12-30', '+01:00', '09:00-14:00', 'last trading day'],
  ['moscow', '2027-02-20', '+03:00', '09:00-18:55', 'working Saturday'],
  ['istanbul', '2027-10-28', '+03:00', '10:00-12:30', 'eve of Republic Day'],
  ['singapore', '2026-12-24', '+08:00', '09:00-12:00', 'Christmas Eve'],
  ['hong-kong', '2026-12-24', '+08:00', '09:30-12:00', 'Christmas Eve'],
  ['seoul', '2027-01-04', '+09:00', '10:00-15:20', 'first trading day'],
  ['seoul', '2027-11-18', '+09:00', '10:00-16:20', 'entrance exam day'],
  ['sydney', '2026-12-24', '+11:00', '10:00-14:00', 'Christmas Eve'],
  ['auckland', '2026-12-24', '+13:00', '10:00-12:45', 'Christmas Eve'],
  ['toronto', '2026-12-24', '-05:00', '09:30-13:00', 'Christmas Eve'],
  ['mexico-city', '2027-07-12', '-06:00', '07:30-14:00', 'US daylight time'],
  ['buenos-aires', '2026-12-24', '-03:00', '10:30-15:00', 'Christmas Eve'],
  ['johannesburg', '2026-12-24', '+02:00', '09:00-11:50', 'Christmas Eve'],
  ['cairo', '2027-02-15', '+02:00', '10:00-13:15', 'Ramadan'],
  ['jakarta', '2027-01-08', '+07:00', '09:00-11:30 14:00-15:50', 'Friday'],
];

let panel: WorldClockPanel | null = null;

function unmount(): void {
  panel?.destroy();
  panel = null;
  document.body.innerHTML = '';
}

function mount(cityId: string, now: string | number): void {
  unmount();
  vi.setSystemTime(new Date(now));
  localStorage.setItem(STORAGE_KEY, JSON.stringify([cityId]));
  panel = new WorldClockPanel();
  document.body.appendChild((panel as unknown as { element: HTMLElement }).element);
  vi.advanceTimersByTime(CONTENT_DEBOUNCE_MS);
}

function status(): string {
  return document.querySelector('.wc-status')?.textContent ?? 'none';
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
});

afterEach(() => {
  unmount();
  vi.useRealTimers();
});

describe('WorldClockPanel market status', () => {
  it.each(TRADING_DAYS)('ticks %s through %s (UTC%s) open at %s only: %s', (cityId, date, utcOffset, sessions) => {
    const at = (time: string) => Date.parse(`${date}T${time}:00${utcOffset}`);
    const spells = sessions.split(' ').map((session) => session.split('-').map(at) as [number, number]);
    // Every half hour of the day, each open and close, and the second before it.
    const instants = Array.from({ length: 48 }, (_, i) => at('00:00') + i * HALF_HOUR_MS);
    for (const edge of spells.flat()) instants.push(edge - TICK_MS, edge);
    mount(cityId, at('00:00'));
    vi.advanceTimersByTime(TICK_MS - CONTENT_DEBOUNCE_MS); // The next tick is now a full second away.
    for (const instant of instants.sort((a, b) => a - b)) {
      vi.setSystemTime(instant - TICK_MS);
      vi.advanceTimersByTime(TICK_MS);
      const open = spells.some(([start, end]) => instant >= start && instant < end);
      expect(status(), new Date(instant).toISOString()).toBe(open ? 'OPEN' : 'CLSD');
    }
  });

  it.each(TRADING_DAYS.filter((row) => row[4] === 'regular'))('opens %s on its trading weekdays only', (cityId, _date, utcOffset) => {
    // Sunday 7 to Saturday 13 November 2027: no exchange has a holiday.
    const open = ['07', '08', '09', '10', '11', '12', '13'].filter((day) => {
      mount(cityId, `2027-11-${day}T11:00:00${utcOffset}`);
      return status() === 'OPEN';
    });
    const sundayToThursday = cityId === 'riyadh' || cityId === 'cairo';
    expect(open).toEqual(sundayToThursday ? ['07', '08', '09', '10', '11'] : ['08', '09', '10', '11', '12']);
  });

  it.each([
    ['tokyo', '2026-12-22T12:30:00+09:00', 'OPEN', 'the afternoon open'],
    ['new-york', '2026-12-25T11:00:00-05:00', 'CLSD', 'Christmas Day'],
    ['london', '2026-12-25T12:00:00+00:00', 'CLSD', 'Christmas Day'],
    ['auckland', '2026-12-25T10:30:00+13:00', 'CLSD', 'Christmas Day, still 24 December in UTC'],
    ['tokyo', '2026-12-31T10:00:00+09:00', 'CLSD', 'a year-end holiday'],
    ['mumbai', '2027-03-22T12:00:00+05:30', 'CLSD', 'Holi'],
    ['mumbai', '2027-03-23T12:00:00+05:30', 'OPEN', 'the next trading day'],
    ['mumbai', '2027-04-01T12:00:00+05:30', 'OPEN', 'the bank-only closing day'],
    ['mumbai', '2027-10-29T12:00:00+05:30', 'CLSD', 'Diwali, no regular session'],
  ])('first shows %s at %s as %s (%s)', (cityId, now, expected) => {
    mount(cityId, now);
    expect(status()).toBe(expected);
  });

  it('identifies the US equity session in the Chicago row and city picker', () => {
    mount('chicago', '2026-12-22T08:30:00-06:00');
    expect(document.querySelector('.wc-exchange')?.textContent).toBe('US Equities');
    expect(status()).toBe('OPEN');

    document.querySelector<HTMLButtonElement>('.wc-settings-btn')?.click();
    vi.advanceTimersByTime(CONTENT_DEBOUNCE_MS);
    expect(document.querySelector('input[data-city-id="chicago"] ~ .wc-opt-label')?.textContent).toBe('US Equities');
  });
});
