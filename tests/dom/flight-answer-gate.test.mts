/**
 * The answers Cmd+K draws for a flight lookup. Flight status is a metered Pro
 * route: a free user must get the upgrade prompt without the request being
 * sent. Fares and airport status are free for everyone.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const premium = { value: false };
const fetchFlightStatus = vi.fn();
const fetchGoogleFlights = vi.fn();
const fetchFlightPrices = vi.fn();
const fetchAirportOpsSummary = vi.fn();
const openUpgradePlans = vi.fn(async () => {});

vi.mock('@/services/aviation', () => ({
  fetchFlightStatus: (...args: unknown[]) => fetchFlightStatus(...args),
  fetchGoogleFlights: (...args: unknown[]) => fetchGoogleFlights(...args),
  fetchFlightPrices: (...args: unknown[]) => fetchFlightPrices(...args),
  fetchAirportOpsSummary: (...args: unknown[]) => fetchAirportOpsSummary(...args),
}));
const authListeners = new Set<() => void>();
const entitlementListeners = new Set<() => void>();
vi.mock('@/services/auth-state', () => ({
  getAuthState: () => ({ user: null, isPending: false }),
  subscribeAuthState: (cb: () => void) => { authListeners.add(cb); cb(); return () => authListeners.delete(cb); },
}));
vi.mock('@/services/entitlements', () => ({
  onEntitlementChange: (cb: () => void) => { entitlementListeners.add(cb); return () => entitlementListeners.delete(cb); },
}));
vi.mock('@/services/panel-gating', () => ({ hasPremiumAccess: () => premium.value }));
vi.mock('@/services/upgrade-flow', () => ({ openUpgradePlans: () => openUpgradePlans() }));

import { mountFlightAnswer } from '@/components/flight-answer';

const fare = (price: number, stops: number, airlineCode: string) => ({
  price,
  stops,
  durationMinutes: 415,
  legs: [{ airlineCode, flightNumber: '7', departureDatetime: '2027-02-15T09:10:00', arrivalDatetime: '2027-02-15T20:05:00' }],
});

let container: HTMLElement;

beforeEach(() => {
  premium.value = false;
  authListeners.clear();
  entitlementListeners.clear();
  for (const mock of [fetchFlightStatus, fetchGoogleFlights, fetchFlightPrices, fetchAirportOpsSummary, openUpgradePlans]) mock.mockReset();
  document.body.replaceChildren();
  container = document.createElement('div');
  document.body.append(container);
});

describe('flight answers in the search palette', () => {
  it('shows a free user the upgrade prompt for flight status and sends no request', async () => {
    mountFlightAnswer(container, { kind: 'status', flightNumber: 'EY63' });

    expect(container.querySelector('[data-flight-answer-gate]')?.textContent).toContain('EY63');
    const cta = container.querySelector<HTMLButtonElement>('.panel-locked-cta')!;
    expect(cta.textContent).toBe('Upgrade to Pro');
    cta.click();
    await vi.waitFor(() => expect(openUpgradePlans).toHaveBeenCalledTimes(1));
    expect(fetchFlightStatus).not.toHaveBeenCalled();
  });

  it('replaces the prompt with the lookup once a plan that was still loading turns out to be Pro', async () => {
    fetchFlightStatus.mockResolvedValue([]);
    mountFlightAnswer(container, { kind: 'status', flightNumber: 'EY63' });
    expect(container.querySelector('[data-flight-answer-gate]')).not.toBeNull();

    // A change that grants nothing leaves the prompt alone and sends nothing.
    for (const listener of [...authListeners, ...entitlementListeners]) listener();
    expect(fetchFlightStatus).not.toHaveBeenCalled();

    premium.value = true;
    for (const listener of entitlementListeners) listener();
    await vi.waitFor(() => expect(container.textContent).toContain('No results for EY63.'));
    expect(container.querySelector('[data-flight-answer-gate]')).toBeNull();
    expect(fetchFlightStatus).toHaveBeenCalledTimes(1);

    // The answer is on screen: a later plan change does not look it up again.
    for (const listener of [...authListeners, ...entitlementListeners]) listener();
    expect(fetchFlightStatus).toHaveBeenCalledTimes(1);
  });

  it('stops listening for the plan once the palette leaves the answer', () => {
    const handle = mountFlightAnswer(container, { kind: 'status', flightNumber: 'EY63' });
    expect(authListeners.size + entitlementListeners.size).toBe(2);
    handle.cancel();
    expect(authListeners.size + entitlementListeners.size).toBe(0);
    premium.value = true;
    expect(fetchFlightStatus).not.toHaveBeenCalled();
  });

  it('looks the flight up for a Pro user and escapes what the service returns', async () => {
    premium.value = true;
    fetchFlightStatus.mockResolvedValue([{
      flightNumber: 'EY63',
      carrier: { iata: 'EY', name: '<img src=x onerror=alert(1)>' },
      origin: { iata: 'AUH' },
      destination: { iata: 'LHR' },
      status: 'FLIGHT_INSTANCE_STATUS_SCHEDULED',
      estimatedDeparture: new Date('2027-02-15T09:10:00Z'),
      estimatedArrival: null,
      gate: 'B12',
      terminal: '3',
      aircraftType: 'A380',
      delayMinutes: 25,
    }]);

    mountFlightAnswer(container, { kind: 'status', flightNumber: 'EY63', date: '2027-02-15' });

    await vi.waitFor(() => expect(container.textContent).toContain('AUH → LHR'));
    expect(fetchFlightStatus).toHaveBeenCalledWith('EY63', '2027-02-15');
    expect(container.querySelector('[data-flight-answer-gate]')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toContain('Gate B12 · Terminal 3');
    expect(container.textContent).toContain('+25m delay');
  });

  it('shows in flight, hours+minutes delay, and tomorrow arrival for a delayed overnight flight in the air', async () => {
    vi.useFakeTimers();
    try {
      const now = new Date(2027, 0, 2, 22, 36, 0);
      vi.setSystemTime(now);
      premium.value = true;
      fetchFlightStatus.mockResolvedValue([{
        flightNumber: 'EY63',
        carrier: { iata: 'EY', name: 'etihad airways' },
        origin: { iata: 'AUH' },
        destination: { iata: 'LHR' },
        status: 'scheduled',
        scheduledDeparture: new Date(2027, 0, 2, 8, 20, 0),
        estimatedDeparture: new Date(2027, 0, 2, 8, 20, 0),
        estimatedArrival: new Date(2027, 0, 3, 0, 4, 0),
        gate: 'B11',
        terminal: 'PIER',
        aircraftType: '',
        delayMinutes: 491,
      }]);

      mountFlightAnswer(container, { kind: 'status', flightNumber: 'EY63' });

      await vi.waitFor(() => expect(container.textContent).toContain('AUH → LHR'));
      expect(container.querySelector('.flight-answer-status--airborne')?.textContent).toBe('in flight');
      expect(container.textContent).toContain('Dep 16:31');
      expect(container.textContent).toContain('Arr 00:04 tomorrow');
      expect(container.textContent).toContain('+8h 11m delay');
    } finally {
      vi.useRealTimers();
    }
  });

  it('marks next-day fare arrivals with +1d, shows legible airline names without truncating to 5 rows, and formats airport delays over 60m', async () => {
    fetchGoogleFlights.mockResolvedValue({
      flights: [
        { price: 1413, stops: 0, durationMinutes: 190, legs: [{ airlineCode: 'FZ', flightNumber: '158', departureDatetime: '2027-01-03T09:45:00', arrivalDatetime: '2027-01-03T14:55:00' }] },
        { price: 1427, stops: 0, durationMinutes: 190, legs: [{ airlineCode: 'FZ', flightNumber: '160', departureDatetime: '2027-01-03T21:40:00', arrivalDatetime: '2027-01-04T02:50:00' }] },
        { price: 210, stops: 0, durationMinutes: 190, legs: [{ airlineCode: 'G9', flightNumber: '312', departureDatetime: '2027-01-03T11:00:00', arrivalDatetime: '2027-01-03T16:10:00' }] },
        { price: 212, stops: 0, durationMinutes: 200, legs: [{ airlineCode: 'ME', flightNumber: '426', departureDatetime: '2027-01-03T07:10:00', arrivalDatetime: '2027-01-03T12:30:00' }] },
        { price: 308, stops: 0, durationMinutes: 190, legs: [{ airlineCode: 'EK', flightNumber: '958', departureDatetime: '2027-01-03T11:50:00', arrivalDatetime: '2027-01-03T17:00:00' }] },
        { price: 541, stops: 1, durationMinutes: 565, legs: [{ airlineCode: 'J9', flightNumber: '262', departureDatetime: '2027-01-03T22:40:00', arrivalDatetime: '2027-01-04T10:05:00' }] },
        { price: 758, stops: 1, durationMinutes: 1665, legs: [{ airlineCode: 'MS', flightNumber: '710', departureDatetime: '2027-01-03T09:15:00', arrivalDatetime: '2027-01-04T15:00:00' }] },
      ],
      degraded: false,
    });

    mountFlightAnswer(container, { kind: 'route', origin: 'BEY', destination: 'DXB', date: '2027-01-03' });
    await vi.waitFor(() => expect(container.querySelectorAll('.flight-answer-fare')).toHaveLength(7));
    expect(container.textContent).toContain('Air Arabia G9 312');
    expect(container.textContent).toContain('Fly Dubai FZ 160');
    expect(container.textContent).toContain('21:40–02:50 +1d');
    expect(container.textContent).toContain('EgyptAir MS 710');

    fetchAirportOpsSummary.mockResolvedValue([
      { iata: 'AUH', severity: 'major', avgDelayMinutes: 95, source: 'aviationstack', closureStatus: false },
    ]);
    mountFlightAnswer(container, { kind: 'airport', airports: ['AUH'] });
    await vi.waitFor(() => expect(container.textContent).toContain('+1h 35m delay'));
  });

  it('maps TravelPayouts fallback carrier codes to legible airline names even when carrierName repeats the IATA code', async () => {
    fetchGoogleFlights.mockResolvedValue({ flights: [], degraded: false });
    fetchFlightPrices.mockResolvedValue({
      quotes: [
        { carrierIata: 'FZ', carrierName: 'FZ', stops: 0, priceAmount: 210 },
        { carrierIata: 'G9', carrierName: '', stops: 0, priceAmount: 158 },
      ],
      isDemoMode: false,
      isIndicative: false,
      provider: 'travelpayouts_data',
      degraded: false,
      error: '',
    });

    mountFlightAnswer(container, { kind: 'route', origin: 'BEY', destination: 'DXB', date: '2027-01-15' });
    await vi.waitFor(() => expect(container.querySelectorAll('.flight-answer-fare')).toHaveLength(2));
    expect(container.textContent).toContain('Air Arabia G9');
    expect(container.textContent).toContain('Fly Dubai FZ');
  });

  it('lists fares for a free user, nonstop first, and reruns on a date chip', async () => {
    fetchGoogleFlights.mockResolvedValue({ flights: [fare(480, 1, 'TK'), fare(520, 0, 'EK')], degraded: false });

    mountFlightAnswer(container, { kind: 'route', origin: 'LHR', destination: 'DXB', date: '2027-02-15' });

    await vi.waitFor(() => expect(container.querySelectorAll('.flight-answer-fare')).toHaveLength(2));
    expect(fetchGoogleFlights).toHaveBeenCalledWith({ origin: 'LHR', destination: 'DXB', departureDate: '2027-02-15' });
    const fares = [...container.querySelectorAll<HTMLAnchorElement>('.flight-answer-fare')];
    expect(fares[0]!.textContent).toContain('EK 7');
    expect(fares[0]!.textContent).toContain('nonstop');
    expect(fares[0]!.textContent).toContain('$520');
    expect(fares[0]!.href).toBe('https://www.google.com/travel/flights/search?q=Flights+from+LHR+to+DXB+on+2027-02-15');
    expect(fares[0]!.rel).toBe('noopener');

    const chip = container.querySelectorAll<HTMLButtonElement>('[data-flight-date]')[2]!;
    chip.click();
    await vi.waitFor(() => expect(fetchGoogleFlights).toHaveBeenCalledTimes(2));
    expect(fetchGoogleFlights.mock.calls[1]![0]).toEqual({ origin: 'LHR', destination: 'DXB', departureDate: chip.dataset.flightDate });
  });

  it('keeps focus on the date chips while a new date loads', async () => {
    fetchGoogleFlights.mockResolvedValue({ flights: [fare(480, 1, 'TK')], degraded: false });
    document.body.append(container);

    mountFlightAnswer(container, { kind: 'route', origin: 'LHR', destination: 'DXB', date: '2027-02-15' });
    await vi.waitFor(() => expect(container.querySelectorAll('.flight-answer-fare')).toHaveLength(1));

    const chip = container.querySelectorAll<HTMLButtonElement>('[data-flight-date]')[2]!;
    const date = chip.dataset.flightDate;
    chip.focus();
    chip.click();
    // While loading, focus must stay inside the answer, where the palette hears Esc.
    expect(container.contains(document.activeElement)).toBe(true);
    await vi.waitFor(() => expect(fetchGoogleFlights).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(container.querySelectorAll('.flight-answer-fare')).toHaveLength(1));
    expect((document.activeElement as HTMLElement | null)?.dataset.flightDate).toBe(date);
  });

  it('falls back to the second fare source and names why there are no prices', async () => {
    fetchGoogleFlights.mockResolvedValue({ flights: [], degraded: true });
    fetchFlightPrices.mockResolvedValue({ quotes: [], isDemoMode: false, isIndicative: false, provider: '', degraded: true, error: 'upstream_error' });

    mountFlightAnswer(container, { kind: 'route', origin: 'LHR', destination: 'DXB' });

    await vi.waitFor(() => expect(container.textContent).toContain('temporarily unavailable'));
    expect(container.querySelector('a')?.textContent).toContain('Search Google Flights instead');
  });

  it('shows airport status for a free user, and says so when an airport has no data', async () => {
    fetchAirportOpsSummary.mockResolvedValue([
      { iata: 'DXB', severity: 'minor', avgDelayMinutes: 18, source: 'faa', closureStatus: false },
      { iata: 'ZZZ', severity: 'unknown', avgDelayMinutes: 0, source: '', closureStatus: false },
    ]);

    mountFlightAnswer(container, { kind: 'airport', airports: ['DXB', 'ZZZ'] });

    await vi.waitFor(() => expect(container.querySelectorAll('.flight-answer-row')).toHaveLength(2));
    expect(fetchAirportOpsSummary).toHaveBeenCalledWith(['DXB', 'ZZZ']);
    expect(container.textContent).toContain('MINOR');
    expect(container.textContent).toContain('+18m delay');
    expect(container.textContent).toContain('NO DATA');
  });

  it('draws nothing from a lookup the palette has already left', async () => {
    let resolve: (value: unknown) => void = () => {};
    fetchAirportOpsSummary.mockReturnValue(new Promise((done) => { resolve = done; }));

    const handle = mountFlightAnswer(container, { kind: 'airport', airports: ['DXB'] });
    handle.cancel();
    container.replaceChildren();
    resolve([{ iata: 'DXB', severity: 'normal', avgDelayMinutes: 0, source: 'faa', closureStatus: false }]);
    // A full event-loop turn, so every then() after the lookup has run.
    await new Promise((done) => setTimeout(done, 0));

    expect(container.childElementCount).toBe(0);
  });

  it('reports a failed lookup in the palette', async () => {
    fetchAirportOpsSummary.mockRejectedValue(new Error('network <b>down</b>'));

    mountFlightAnswer(container, { kind: 'airport', airports: ['DXB'] });

    await vi.waitFor(() => expect(container.querySelector('[role="alert"]')?.textContent).toContain('network <b>down</b>'));
    expect(container.querySelector('b')).toBeNull();
  });
});
