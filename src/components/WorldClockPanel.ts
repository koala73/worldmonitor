import { Panel } from './Panel';
import { safeStorageSet } from '@/utils/safe-storage';
import { t, getLocale } from '@/services/i18n';
import { unsafeRawHtml } from '@/utils/sanitize';
import { getUsEquitySessionAt, isUsDaylightTime } from '@/shared/us-equity-session';
import { EXCHANGE_HOLIDAYS } from '@/config/exchange-holidays.generated';
import { closestEventTarget } from '@/utils/event-element';

/** Minutes after local midnight. The market is open from `open` up to, not including, `close`. */
type Session = readonly [open: number, close: number];

interface MarketHours {
  days: readonly string[];
  sessions: readonly Session[];
  /** Replaces `sessions` on Fridays. */
  fridaySessions?: readonly Session[];
  /** Replaces `sessions` while New York is on daylight time. */
  usSummerSessions?: readonly Session[];
}

interface CityEntry {
  id: string;
  city: string;
  label: string;
  timezone: string;
  /** 'us-equity' follows the NYSE calendar, with its holidays and early closes. */
  market?: MarketHours | 'us-equity';
}

/**
 * Cached per-row element handles plus the last value written to each, so the
 * 1 Hz tick can patch text/class/style in place instead of rebuilding markup.
 *
 * Only `time` changes every second. The bar width moves ~every 86 s (0.1% of a
 * day), the timezone label daily, and day/night and market status a couple of
 * times a day — so a value-diff on each keeps the steady-state tick down to one
 * `textContent` write per city.
 */
interface ClockRefs {
  city: CityEntry;
  row: HTMLElement;
  time: HTMLElement;
  bar: HTMLElement;
  tz: HTMLElement;
  status: HTMLElement | null;
  last: {
    time: string;
    barWidth: string;
    tz: string;
    isDay: boolean | null;
    isOpen: boolean | null;
  };
}

const MON_FRI = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'] as const;
const SUN_THU = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu'] as const;

/** `hours(930, 1600)` is 09:30–16:00. */
function hours(open: number, close: number): Session {
  const minutes = (hhmm: number) => Math.floor(hhmm / 100) * 60 + (hhmm % 100);
  return [minutes(open), minutes(close)];
}

// Continuous trading as published by each exchange, checked on 2026-12-22. A session
// ends when the closing auction or pre-close starts, which can be before the close the
// exchange quotes (Tokyo stops at 15:25 and quotes 15:30). Lunch breaks, extended hours
// and additional weekend sessions are excluded; brief intraday auctions are not a break.
// Holidays and short days come from EXCHANGE_HOLIDAYS or the NYSE rules for 'us-equity'.
const WORLD_CITIES: CityEntry[] = [
  { id: 'new-york', city: 'New York', label: 'NYSE', timezone: 'America/New_York', market: 'us-equity' },
  { id: 'chicago', city: 'Chicago', label: 'US Equities', timezone: 'America/Chicago', market: 'us-equity' },
  { id: 'sao-paulo', city: 'São Paulo', label: 'B3', timezone: 'America/Sao_Paulo', market: { days: MON_FRI, sessions: [hours(1000, 1755)], usSummerSessions: [hours(1000, 1655)] } },
  { id: 'london', city: 'London', label: 'LSE', timezone: 'Europe/London', market: { days: MON_FRI, sessions: [hours(800, 1630)] } },
  { id: 'paris', city: 'Paris', label: 'Euronext', timezone: 'Europe/Paris', market: { days: MON_FRI, sessions: [hours(900, 1730)] } },
  { id: 'frankfurt', city: 'Frankfurt', label: 'XETRA', timezone: 'Europe/Berlin', market: { days: MON_FRI, sessions: [hours(900, 1730)] } },
  { id: 'zurich', city: 'Zurich', label: 'SIX', timezone: 'Europe/Zurich', market: { days: MON_FRI, sessions: [hours(900, 1720)] } },
  { id: 'moscow', city: 'Moscow', label: 'MOEX', timezone: 'Europe/Moscow', market: { days: MON_FRI, sessions: [hours(900, 1855)] } },
  { id: 'istanbul', city: 'Istanbul', label: 'BIST', timezone: 'Europe/Istanbul', market: { days: MON_FRI, sessions: [hours(1000, 1800)] } },
  { id: 'riyadh', city: 'Riyadh', label: 'Tadawul', timezone: 'Asia/Riyadh', market: { days: SUN_THU, sessions: [hours(1000, 1500)] } },
  { id: 'dubai', city: 'Dubai', label: 'DFM', timezone: 'Asia/Dubai', market: { days: MON_FRI, sessions: [hours(1000, 1445)] } },
  { id: 'mumbai', city: 'Mumbai', label: 'NSE', timezone: 'Asia/Kolkata', market: { days: MON_FRI, sessions: [hours(915, 1530)] } },
  { id: 'bangkok', city: 'Bangkok', label: 'SET', timezone: 'Asia/Bangkok', market: { days: MON_FRI, sessions: [hours(1000, 1230), hours(1400, 1630)] } },
  { id: 'singapore', city: 'Singapore', label: 'SGX', timezone: 'Asia/Singapore', market: { days: MON_FRI, sessions: [hours(900, 1200), hours(1300, 1700)] } },
  { id: 'hong-kong', city: 'Hong Kong', label: 'HKEX', timezone: 'Asia/Hong_Kong', market: { days: MON_FRI, sessions: [hours(930, 1200), hours(1300, 1600)] } },
  { id: 'shanghai', city: 'Shanghai', label: 'SSE', timezone: 'Asia/Shanghai', market: { days: MON_FRI, sessions: [hours(930, 1130), hours(1300, 1457)] } },
  { id: 'seoul', city: 'Seoul', label: 'KRX', timezone: 'Asia/Seoul', market: { days: MON_FRI, sessions: [hours(900, 1520)] } },
  { id: 'tokyo', city: 'Tokyo', label: 'TSE', timezone: 'Asia/Tokyo', market: { days: MON_FRI, sessions: [hours(900, 1130), hours(1230, 1525)] } },
  { id: 'sydney', city: 'Sydney', label: 'ASX', timezone: 'Australia/Sydney', market: { days: MON_FRI, sessions: [hours(1000, 1600)] } },
  { id: 'auckland', city: 'Auckland', label: 'NZX', timezone: 'Pacific/Auckland', market: { days: MON_FRI, sessions: [hours(1000, 1645)] } },
  { id: 'toronto', city: 'Toronto', label: 'TSX', timezone: 'America/Toronto', market: { days: MON_FRI, sessions: [hours(930, 1600)] } },
  { id: 'mexico-city', city: 'Mexico City', label: 'BMV', timezone: 'America/Mexico_City', market: { days: MON_FRI, sessions: [hours(830, 1500)], usSummerSessions: [hours(730, 1400)] } },
  { id: 'buenos-aires', city: 'Buenos Aires', label: 'BYMA', timezone: 'America/Argentina/Buenos_Aires', market: { days: MON_FRI, sessions: [hours(1030, 1800)] } },
  { id: 'johannesburg', city: 'Johannesburg', label: 'JSE', timezone: 'Africa/Johannesburg', market: { days: MON_FRI, sessions: [hours(900, 1650)] } },
  { id: 'cairo', city: 'Cairo', label: 'EGX', timezone: 'Africa/Cairo', market: { days: SUN_THU, sessions: [hours(1000, 1415)] } },
  { id: 'lagos', city: 'Lagos', label: 'NGX', timezone: 'Africa/Lagos', market: { days: MON_FRI, sessions: [hours(930, 1550)] } },
  { id: 'los-angeles', city: 'Los Angeles', label: 'Pacific', timezone: 'America/Los_Angeles' },
  { id: 'jakarta', city: 'Jakarta', label: 'IDX', timezone: 'Asia/Jakarta', market: { days: MON_FRI, sessions: [hours(900, 1200), hours(1330, 1550)], fridaySessions: [hours(900, 1130), hours(1400, 1550)] } },
  { id: 'taipei', city: 'Taipei', label: 'TWSE', timezone: 'Asia/Taipei', market: { days: MON_FRI, sessions: [hours(900, 1325)] } },
  { id: 'kuala-lumpur', city: 'Kuala Lumpur', label: 'Bursa', timezone: 'Asia/Kuala_Lumpur', market: { days: MON_FRI, sessions: [hours(900, 1230), hours(1430, 1645)] } },
];

const CITY_REGIONS: { name: string; ids: string[] }[] = [
  { name: 'Americas', ids: ['new-york', 'chicago', 'toronto', 'los-angeles', 'mexico-city', 'sao-paulo', 'buenos-aires'] },
  { name: 'Europe', ids: ['london', 'paris', 'frankfurt', 'zurich', 'moscow', 'istanbul'] },
  { name: 'Middle East & Africa', ids: ['riyadh', 'dubai', 'cairo', 'lagos', 'johannesburg'] },
  { name: 'Asia-Pacific', ids: ['mumbai', 'bangkok', 'jakarta', 'kuala-lumpur', 'singapore', 'hong-kong', 'shanghai', 'taipei', 'seoul', 'tokyo', 'sydney', 'auckland'] },
];

const TIMEZONE_TO_CITY: Record<string, string> = {};
for (const c of WORLD_CITIES) {
  TIMEZONE_TO_CITY[c.timezone] = c.id;
}
TIMEZONE_TO_CITY['America/Detroit'] = 'new-york';
TIMEZONE_TO_CITY['US/Eastern'] = 'new-york';
TIMEZONE_TO_CITY['US/Central'] = 'chicago';
TIMEZONE_TO_CITY['US/Pacific'] = 'los-angeles';
TIMEZONE_TO_CITY['US/Mountain'] = 'new-york';
TIMEZONE_TO_CITY['Asia/Calcutta'] = 'mumbai';
TIMEZONE_TO_CITY['Asia/Saigon'] = 'bangkok';
TIMEZONE_TO_CITY['Pacific/Sydney'] = 'sydney';

const STORAGE_KEY = 'worldmonitor-world-clock-cities';
const DEFAULT_CITIES = ['new-york', 'london', 'dubai', 'bangkok', 'tokyo', 'sydney'];

function detectHomeCity(): string | null {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return TIMEZONE_TO_CITY[tz] ?? null;
  } catch {
    return null;
  }
}

function loadSelectedCities(): string[] {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored) {
      const parsed = JSON.parse(stored) as string[];
      if (Array.isArray(parsed)) return parsed;
    }
  } catch { /* ignore */ }
  const home = detectHomeCity();
  const defaults = [...DEFAULT_CITIES];
  if (home && !defaults.includes(home)) defaults.unshift(home);
  return defaults;
}

function saveSelectedCities(ids: string[]): void {
  safeStorageSet(STORAGE_KEY, JSON.stringify(ids));
}

const MARKET_CALENDAR_FMT_CACHE = new Map<string, Intl.DateTimeFormat>();
const ZONE_TIME_FMT_CACHE = new Map<string, Intl.DateTimeFormat>();

function getMarketCalendarFormatter(tz: string): Intl.DateTimeFormat {
  let fmt = MARKET_CALENDAR_FMT_CACHE.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
    });
    if (MARKET_CALENDAR_FMT_CACHE.size < 64) MARKET_CALENDAR_FMT_CACHE.set(tz, fmt);
  }
  return fmt;
}

function getZoneTimeFormatter(locale: string, tz: string): Intl.DateTimeFormat {
  const key = `${locale}|${tz}`;
  let fmt = ZONE_TIME_FMT_CACHE.get(key);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, {
      timeZone: tz, hour: 'numeric', minute: 'numeric', second: 'numeric',
      hour12: false, weekday: 'short', timeZoneName: 'short',
      numberingSystem: 'latn',
    });
    if (ZONE_TIME_FMT_CACHE.size < 128) ZONE_TIME_FMT_CACHE.set(key, fmt);
  }
  return fmt;
}

function marketCalendarDay(tz: string, now: Date): { weekday: string; date: string } {
  const parts: Record<string, string> = {};
  for (const part of getMarketCalendarFormatter(tz).formatToParts(now)) parts[part.type] = part.value;
  return { weekday: parts.weekday ?? '', date: `${parts.year}-${parts.month}-${parts.day}` };
}

/**
 * Local wall-clock parts for a zone, INCLUDING its short abbreviation.
 *
 * The abbreviation comes from this same `formatToParts` call rather than a
 * second formatter, so it always describes the instant being displayed. Any
 * scheme that caches it against a time-derived key is a heuristic that breaks at
 * a DST fall-back, where the same weekday/hour/minute occurs twice under
 * different zones (America/New_York 2026-11-01 01:30 is both EDT and EST).
 */
function getTimeInZone(tz: string, now: Date): {
  h: number; m: number; s: number; dayOfWeek: string; marketDay: string; marketDate: string; abbr: string;
} {
  try {
    const parts = getZoneTimeFormatter(getLocale(), tz).formatToParts(now);
    // Trading-day checks compare English tokens. The visible label stays on the locale weekday.
    const { weekday: marketDay, date: marketDate } = marketCalendarDay(tz, now);
    let h = 0, m = 0, s = 0, dayOfWeek = '', abbr = '';
    for (const p of parts) {
      if (p.type === 'hour') h = parseInt(p.value, 10);
      if (p.type === 'minute') m = parseInt(p.value, 10);
      if (p.type === 'second') s = parseInt(p.value, 10);
      if (p.type === 'weekday') dayOfWeek = p.value;
      if (p.type === 'timeZoneName') abbr = p.value;
    }
    if (h === 24) h = 0;
    return { h, m, s, dayOfWeek, marketDay, marketDate, abbr };
  } catch {
    return { h: 0, m: 0, s: 0, dayOfWeek: '', marketDay: '', marketDate: '', abbr: '' };
  }
}

/** `marketDay` ('Mon') and `marketDate` ('2026-12-21') are the exchange's local calendar day. */
function isMarketOpen(
  city: CityEntry, now: Date, marketDay: string, marketDate: string, minutes: number,
): boolean {
  const { market } = city;
  if (!market) return false;
  if (market === 'us-equity') return getUsEquitySessionAt(now) === 'regular';
  const holidays = EXCHANGE_HOLIDAYS[city.id];
  const special = holidays?.special[marketDate];
  if (!special && !market.days.includes(marketDay)) return false;
  if (holidays?.closed.includes(marketDate)) return false;
  let { sessions } = market;
  if (market.fridaySessions && marketDay === 'Fri') sessions = market.fridaySessions;
  if (market.usSummerSessions && isUsDaylightTime(now)) sessions = market.usSummerSessions;
  if (special) sessions = special.map(([open, close]) => hours(open, close));
  return sessions.some(([open, close]) => minutes >= open && minutes < close);
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : `${n}`;
}

/* Styles moved to panels.css (PERF-012) */

export class WorldClockPanel extends Panel {
  private tickInterval: ReturnType<typeof setInterval> | null = null;
  private selectedCities: string[] = [];
  private homeCityId: string | null = null;
  private showingSettings = false;
  private settingsBtn: HTMLButtonElement;
  private dragging = false;
  private dragCityId: string | null = null;
  private dragStartY = 0;
  private boundDocumentMouseMove: ((e: MouseEvent) => void) | null = null;
  private boundDocumentMouseUp: ((e: MouseEvent) => void) | null = null;
  /** Populated once per structural render; empty while the settings view is up. */
  private clockRefs = new Map<string, ClockRefs>();

  constructor() {
    super({ id: 'world-clock', title: 'World Clock', trackActivity: false, infoTooltip: t('components.worldClock.infoTooltip') });
    this.homeCityId = detectHomeCity();
    this.selectedCities = loadSelectedCities();

    this.settingsBtn = document.createElement('button');
    this.settingsBtn.className = 'wc-settings-btn';
    this.settingsBtn.textContent = '\u2699';
    this.settingsBtn.title = 'Select cities';
    this.settingsBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.toggleSettings();
    });
    this.header.appendChild(this.settingsBtn);

    this.content.addEventListener('change', (e) => {
      const target = e.target as HTMLInputElement;
      if (target.type === 'checkbox' && target.dataset.cityId) {
        const cityId = target.dataset.cityId;
        if (target.checked) {
          if (!this.selectedCities.includes(cityId)) this.selectedCities.push(cityId);
        } else {
          this.selectedCities = this.selectedCities.filter(id => id !== cityId);
        }
        saveSelectedCities(this.selectedCities);
      }
    });

    window.addEventListener('storage', this.handleStorage);

    this.setupDragHandlers();
    this.renderClocks();
    // Patch the live values in place (#4487 INP): rebuilding the whole clock
    // face once a second replaced every node and forced style+layout+paint on a
    // 1 s cadence forever, which lands in the input-delay window of any
    // interaction sharing it. Structure only changes on city add/remove/reorder.
    this.tickInterval = setInterval(() => {
      if (!this.showingSettings && !this.dragging) this.tickClocks();
    }, 1000);
  }

  /** Another window changed the cities. A drag in progress saves its own list when it ends. */
  private readonly handleStorage = (e: StorageEvent): void => {
    if (e.key !== STORAGE_KEY || !e.newValue || this.dragCityId) return;
    this.selectedCities = loadSelectedCities();
    if (this.showingSettings) this.renderSettings();
    else this.renderClocks();
  };

  private toggleSettings(): void {
    this.showingSettings = !this.showingSettings;
    if (this.showingSettings) {
      this.settingsBtn.textContent = '\u2713';
      this.settingsBtn.title = 'Done';
      this.settingsBtn.classList.add('wc-active');
      this.renderSettings();
    } else {
      this.settingsBtn.textContent = '\u2699';
      this.settingsBtn.title = 'Select cities';
      this.settingsBtn.classList.remove('wc-active');
      this.renderClocks();
    }
  }

  private renderSettings(): void {
    let html = '<div class="wc-settings-view">';
    for (const region of CITY_REGIONS) {
      html += `<div class="wc-region-header">${region.name}</div><div class="wc-region-grid">`;
      for (const id of region.ids) {
        const city = WORLD_CITIES.find(c => c.id === id);
        if (!city) continue;
        const checked = this.selectedCities.includes(city.id) ? 'checked' : '';
        html += `<label class="wc-city-option"><input type="checkbox" data-city-id="${city.id}" ${checked}><span class="wc-opt-name">${city.city}</span><span class="wc-opt-label">${city.label}</span></label>`;
      }
      html += '</div>';
    }
    html += '</div>';
    // The settings view replaces the clock rows outright, so the cached row
    // handles are about to detach. Drop them; leaving the settings view calls
    // renderClocks(), which rebinds.
    this.setSafeContent(
      unsafeRawHtml(html, 'legacy Panel.setContent() migration'),
      () => this.clockRefs.clear(),
    );
  }

  private setupDragHandlers(): void {
    const content = this.content;

    // Keyboard parity for the mouse drag below (same idiom as the panel
    // reorder button from #6964): arrows on a focused handle move the row
    // one slot and persist through the same saveSelectedCities path.
    content.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
      // A live pointer gesture owns selectedCities until mouseup.
      if (this.dragCityId) return;
      const handle = closestEventTarget(e.target, '.wc-drag-handle');
      const row = handle?.closest('.wc-row') as HTMLElement | null;
      const cityId = row?.dataset.cityId;
      if (!cityId || !row) return;
      const fromIdx = this.selectedCities.indexOf(cityId);
      const toIdx = e.key === 'ArrowUp' ? fromIdx - 1 : fromIdx + 1;
      if (fromIdx === -1 || toIdx < 0 || toIdx >= this.selectedCities.length) return;
      const sibling = e.key === 'ArrowUp' ? row.previousElementSibling : row.nextElementSibling;
      if (!(sibling instanceof HTMLElement) || !sibling.classList.contains('wc-row')) return;
      e.preventDefault();
      this.selectedCities.splice(fromIdx, 1);
      this.selectedCities.splice(toIdx, 0, cityId);
      saveSelectedCities(this.selectedCities);
      // Move the live row. renderClocks() is a 150ms setSafeContent rebuild and
      // would destroy the focused handle before afterUpdate runs.
      row.parentElement?.insertBefore(row, e.key === 'ArrowUp' ? sibling : sibling.nextElementSibling);
      if (handle instanceof HTMLElement) handle.focus();
    });

    content.addEventListener('mousedown', (e: MouseEvent) => {
      const handle = closestEventTarget(e.target, '.wc-drag-handle') as HTMLElement | null;
      if (!handle) return;
      const row = handle.closest('.wc-row') as HTMLElement | null;
      if (!row) return;
      e.preventDefault();
      e.stopPropagation();
      this.dragCityId = row.dataset.cityId ?? null;
      this.dragStartY = e.clientY;
      this.dragging = false;
      row.classList.add('wc-dragging');
      content.classList.add('wc-content-dragging');
    });

    this.boundDocumentMouseMove = (e: MouseEvent) => {
      if (!this.dragCityId) return;
      if (!this.dragging && Math.abs(e.clientY - this.dragStartY) < 8) return;
      this.dragging = true;
      e.preventDefault();
      const rows = content.querySelectorAll('.wc-row[data-city-id]');
      rows.forEach(r => r.classList.remove('wc-drag-over-above', 'wc-drag-over-below'));
      for (const row of rows) {
        if ((row as HTMLElement).dataset.cityId === this.dragCityId) continue;
        const rect = row.getBoundingClientRect();
        if (e.clientY >= rect.top && e.clientY <= rect.bottom) {
          row.classList.add(e.clientY < rect.top + rect.height / 2 ? 'wc-drag-over-above' : 'wc-drag-over-below');
        }
      }
    };
    document.addEventListener('mousemove', this.boundDocumentMouseMove);

    this.boundDocumentMouseUp = (e: MouseEvent) => {
      if (!this.dragCityId) return;
      const dragId = this.dragCityId;
      this.dragCityId = null;
      const rows = content.querySelectorAll('.wc-row[data-city-id]');
      rows.forEach(r => r.classList.remove('wc-dragging', 'wc-drag-over-above', 'wc-drag-over-below'));
      content.classList.remove('wc-content-dragging');

      if (this.dragging) {
        let targetId: string | null = null;
        let insertBefore = true;
        for (const row of rows) {
          const el = row as HTMLElement;
          if (el.dataset.cityId === dragId) continue;
          const rect = el.getBoundingClientRect();
          if (e.clientY >= rect.top && e.clientY <= rect.bottom) {
            targetId = el.dataset.cityId ?? null;
            insertBefore = e.clientY < rect.top + rect.height / 2;
            break;
          }
        }
        if (targetId && targetId !== dragId) {
          const fromIdx = this.selectedCities.indexOf(dragId);
          if (fromIdx !== -1) {
            this.selectedCities.splice(fromIdx, 1);
            let toIdx = this.selectedCities.indexOf(targetId);
            if (!insertBefore) toIdx++;
            this.selectedCities.splice(toIdx, 0, dragId);
            saveSelectedCities(this.selectedCities);
          }
        }
      }
      this.dragging = false;
      this.renderClocks();
    };
    document.addEventListener('mouseup', this.boundDocumentMouseUp);
  }

  private renderClocks(): void {
    const sorted = this.selectedCities
      .map(id => WORLD_CITIES.find(c => c.id === id))
      .filter((c): c is CityEntry => !!c);

    if (sorted.length === 0) {
      this.setSafeContent(
        unsafeRawHtml('<div class="wc-empty">No cities selected. Click \u2699 to add cities.</div>', 'legacy Panel.setContent() migration'),
        () => this.clockRefs.clear(),
      );
      return;
    }

    const now = new Date();
    let html = '<div class="wc-container" translate="no">';
    for (const city of sorted) {
      const { h, m, s, dayOfWeek, marketDay, marketDate, abbr } = getTimeInZone(city.timezone, now);
      const isDay = h >= 6 && h < 20;
      const pct = ((h * 3600 + m * 60 + s) / 86400) * 100;
      const isHome = city.id === this.homeCityId;

      let statusHtml = '';
      if (city.market) {
        statusHtml = isMarketOpen(city, now, marketDay, marketDate, h * 60 + m)
          ? '<span class="wc-status open"><span class="wc-dot open"></span>OPEN</span>'
          : '<span class="wc-status closed"><span class="wc-dot closed"></span>CLSD</span>';
      }

      const rowCls = ['wc-row'];
      if (isHome) rowCls.push('wc-home');
      if (!isDay) rowCls.push('wc-night');

      html += `<div class="${rowCls.join(' ')}" data-city-id="${city.id}"><div class="wc-drag-handle" role="button" tabindex="0" title="Drag to reorder" aria-label="Move ${city.city} (arrow keys)">\u22EE</div><div class="wc-info"><div class="wc-name">${city.city}${isHome ? '<span class="wc-home-tag">\u2302</span>' : ''}</div><div class="wc-detail"><span class="wc-exchange">${city.label}</span>${statusHtml}</div></div><div class="wc-clock"><div class="wc-time">${pad2(h)}:${pad2(m)}:${pad2(s)}</div><div class="wc-tz"><div class="wc-bar-wrap"><div class="wc-bar ${isDay ? 'day' : 'night'}" style="width:${pct.toFixed(1)}%"></div></div><span>${dayOfWeek} ${abbr}</span></div></div></div>`;
    }
    html += '</div>';
    // Cache handles only once the debounced write has actually committed —
    // querying before that would bind to the outgoing subtree.
    this.setSafeContent(
      unsafeRawHtml(html, 'legacy Panel.setContent() migration'),
      () => this.cacheClockRefs(sorted),
    );
  }

  /** Bind one `ClockRefs` per rendered row. Silently skips rows that are absent. */
  private cacheClockRefs(cities: CityEntry[]): void {
    this.clockRefs.clear();
    const container = this.content.querySelector<HTMLElement>('.wc-container');
    if (!container) return;

    for (const city of cities) {
      const row = container.querySelector<HTMLElement>(`.wc-row[data-city-id="${city.id}"]`);
      if (!row) continue;
      const time = row.querySelector<HTMLElement>('.wc-time');
      const bar = row.querySelector<HTMLElement>('.wc-bar');
      const tz = row.querySelector<HTMLElement>('.wc-tz > span');
      if (!time || !bar || !tz) continue;

      this.clockRefs.set(city.id, {
        city,
        row,
        time,
        bar,
        tz,
        status: row.querySelector<HTMLElement>('.wc-status'),
        last: {
          time: time.textContent ?? '',
          barWidth: bar.style.width,
          tz: tz.textContent ?? '',
          isDay: null,
          isOpen: null,
        },
      });
    }
  }

  /**
   * One second of work: recompute each city's clock and write back only the
   * values that actually changed. No node is created, removed or replaced.
   */
  private tickClocks(): void {
    const now = new Date();
    for (const refs of this.clockRefs.values()) {
      const { city, last } = refs;
      const { h, m, s, dayOfWeek, marketDay, marketDate, abbr } = getTimeInZone(city.timezone, now);

      const time = `${pad2(h)}:${pad2(m)}:${pad2(s)}`;
      if (last.time !== time) {
        refs.time.textContent = time;
        last.time = time;
      }

      const barWidth = `${(((h * 3600 + m * 60 + s) / 86400) * 100).toFixed(1)}%`;
      if (last.barWidth !== barWidth) {
        refs.bar.style.width = barWidth;
        last.barWidth = barWidth;
      }

      const isDay = h >= 6 && h < 20;
      if (last.isDay !== isDay) {
        refs.row.classList.toggle('wc-night', !isDay);
        refs.bar.classList.toggle('day', isDay);
        refs.bar.classList.toggle('night', !isDay);
        last.isDay = isDay;
      }

      const tz = `${dayOfWeek} ${abbr}`;
      if (last.tz !== tz) {
        refs.tz.textContent = tz;
        last.tz = tz;
      }

      if (refs.status && city.market) {
        const isOpen = isMarketOpen(city, now, marketDay, marketDate, h * 60 + m);
        if (last.isOpen !== isOpen) {
          const state = isOpen ? 'open' : 'closed';
          refs.status.className = `wc-status ${state}`;
          const dot = refs.status.firstElementChild;
          if (dot) dot.className = `wc-dot ${state}`;
          // The label is a bare text node after the dot; replace its value so
          // the dot element survives (setting textContent would delete it).
          const label = refs.status.lastChild;
          if (label && label.nodeType === Node.TEXT_NODE) {
            label.nodeValue = isOpen ? 'OPEN' : 'CLSD';
          }
          last.isOpen = isOpen;
        }
      }
    }
  }

  destroy(): void {
    window.removeEventListener('storage', this.handleStorage);
    if (this.boundDocumentMouseMove) {
      document.removeEventListener('mousemove', this.boundDocumentMouseMove);
      this.boundDocumentMouseMove = null;
    }
    if (this.boundDocumentMouseUp) {
      document.removeEventListener('mouseup', this.boundDocumentMouseUp);
      this.boundDocumentMouseUp = null;
    }
    if (this.tickInterval) {
      clearInterval(this.tickInterval);
      this.tickInterval = null;
    }
    this.clockRefs.clear();
    super.destroy();
  }
}
