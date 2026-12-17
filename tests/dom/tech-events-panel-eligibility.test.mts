import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const hydrated = vi.hoisted(() => ({ value: undefined as unknown }));
const env = vi.hoisted(() => ({ locale: 'en-US', desktop: false }));
vi.mock('@/components/Panel', () => ({ Panel: class {
  element = document.createElement('div');
  content = document.body.appendChild(document.createElement('div'));
  getElement() { return this.element; }
  setCount(count: number) { this.element.dataset.count = String(count); }
  showError(message: string) { this.content.textContent = `error:${message}`; }
  setContentNodes(...nodes: Node[]) { this.content.replaceChildren(...nodes); }
} }));
vi.mock('@/services/i18n', () => ({
  getLocale: () => env.locale,
  t: (key: string, params?: { count?: string }) => (params?.count ? `${key}:${params.count}` : key),
}));
vi.mock('@/services/runtime', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/runtime')>(),
  isDesktopRuntime: () => env.desktop,
}));
vi.mock('@/services/bootstrap', () => ({ getHydratedData: () => hydrated.value }));
import { TechEventsPanel } from '@/components/TechEventsPanel';

const event = (id: string, type: string, startDate: string, endDate: string) => ({
  id, title: id, type, location: '', startDate, endDate, url: '', source: 'test', description: '',
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 10, 25, 4, 0, 0));
  hydrated.value = {
    success: true,
    conferenceCount: 4,
    events: [
      event('Finished Summit', 'conference', '2026-11-20', '2026-11-21'),
      event('Earnings: ENDED', 'earnings', '2026-11-24', '2026-11-24'),
      event('Ongoing Expo', 'conference', '2026-11-24', '2026-11-26'),
      event('Earnings: DELL, HPQ, Xiaomi', 'earnings', '2026-11-25', '2026-11-25'),
      event('NET Conf Online 2026', 'conference', '2026-11-25', '2026-11-25'),
      event('Vex House: Muscat Night', 'conference', '2026-11-27', '2026-11-27'),
    ],
  };
  document.body.replaceChildren();
});

afterEach(() => {
  vi.useRealTimers();
  Object.assign(env, { locale: 'en-US', desktop: false });
});

const listedTitles = () =>
  [...document.querySelectorAll('.tech-events-list .event-title')].map(el => el.textContent);

it('keeps events happening today and ongoing events in Upcoming', () => {
  const panel = new TechEventsPanel('events');
  expect(panel.getElement().dataset.count).toBe('3');
  expect(listedTitles()).toEqual(['Ongoing Expo', 'Earnings: DELL, HPQ, Xiaomi', 'NET Conf Online 2026', 'Vex House: Muscat Night']);
  expect(document.querySelector('.tech-events-stats')?.textContent).toContain('components.techEvents.conferencesCount:3');
});

it('badges ongoing and same-day events as today, and only future events as soon', () => {
  new TechEventsPanel('events');
  const badges = [...document.querySelectorAll('.tech-events-list .tech-event')]
    .map(el => el.querySelector('.today-badge, .soon-badge')?.className ?? '');
  expect(badges).toEqual(['today-badge', 'today-badge', 'today-badge', 'soon-badge']);
});

it('keeps earnings happening today in Earnings and drops ones that ended yesterday', () => {
  new TechEventsPanel('events');
  document.querySelector<HTMLButtonElement>('.panel-tab[data-view="earnings"]')!.click();
  expect(listedTitles()).toEqual(['Earnings: DELL, HPQ, Xiaomi']);
});

it('shows date-only events on their calendar day west of UTC', () => {
  const originalTz = process.env.TZ;
  process.env.TZ = 'America/Los_Angeles';
  try {
    vi.setSystemTime(new Date(2026, 10, 25, 12, 0, 0));
    new TechEventsPanel('events');
    const dates = [...document.querySelectorAll('.tech-events-list .event-dates')].map(el => el.textContent);
    expect(dates).toEqual(['Nov 24 - Nov 26', 'Nov 25', 'Nov 25', 'Nov 27']);
  } finally {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  }
});

it('uses local calendar days for event badges across the fall DST transition', () => {
  const originalTz = process.env.TZ;
  process.env.TZ = 'America/Los_Angeles';
  try {
    expect(new Date(2026, 9, 31, 0, 30).getTimezoneOffset())
      .not.toBe(new Date(2026, 10, 2, 0, 30).getTimezoneOffset());
    vi.setSystemTime(new Date(2026, 9, 31, 0, 30));
    hydrated.value = {
      success: true,
      events: [
        event('Two days away', 'conference', '2026-11-02', '2026-11-02'),
        event('Seven days away', 'conference', '2026-11-07', '2026-11-07'),
      ],
    };
    new TechEventsPanel('events');
    expect(listedTitles()).toEqual(['Two days away', 'Seven days away']);
    expect(document.querySelectorAll('.soon-badge')).toHaveLength(1);
    expect(document.querySelectorAll('.is-this-week')).toHaveLength(2);
  } finally {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  }
});

it('takes the badge month and day from one calendar', () => {
  env.locale = 'fa-IR';
  new TechEventsPanel('events');
  const first = document.querySelector('.tech-events-list .tech-event')!;
  // 24 November 2026 is 3 Azar in the Persian calendar.
  expect(first.querySelector('.event-month')?.textContent).toBe('آذر');
  expect(first.querySelector('.event-day')?.textContent).toBe('۳');
});

it('gives the analyst English dates in any dashboard language', () => {
  Object.assign(env, { locale: 'fa-IR', desktop: true });
  new TechEventsPanel('events');
  const contexts: string[] = [];
  const listen = (e: Event): void => { contexts.push((e as CustomEvent<{ geoContext: string }>).detail.geoContext); };
  document.addEventListener('wm:deduct-context', listen);
  document.querySelector<HTMLButtonElement>('.event-deduce-link')!.click();
  document.removeEventListener('wm:deduct-context', listen);
  expect(contexts).toEqual([expect.stringContaining('taking place from Nov 24 - Nov 26.')]);
});
