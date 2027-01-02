import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  effectiveArrival,
  effectiveDeparture,
  formatDelayMinutes,
  formatFlightCarrier,
  formatFlightClock,
  formatFlightStatusLabel,
  formatIsoDayOffset,
  resolveFlightStatus,
} from '../src/services/aviation/flight-display.ts';
import type { FlightInstance, FlightStatus } from '../src/services/aviation/index.ts';
import { normalizeFlights, type AVSFlight } from '../server/worldmonitor/aviation/v1/list-airport-flights.ts';

function makeFlight(overrides: Partial<FlightInstance> = {}): FlightInstance {
  return {
    flightNumber: 'EY63',
    date: '2027-01-02',
    carrier: { iata: 'EY', name: 'Etihad Airways' },
    origin: { iata: 'AUH', name: 'Abu Dhabi', timezone: 'Asia/Dubai' },
    destination: { iata: 'LHR', name: 'London Heathrow', timezone: 'Europe/London' },
    codeshares: [],
    scheduledDeparture: new Date('2027-01-02T04:20:00Z'), // 08:20 GST
    scheduledArrival: new Date('2027-01-02T11:55:00Z'),
    estimatedDeparture: new Date('2027-01-02T04:20:00Z'),
    estimatedArrival: new Date('2027-01-02T20:04:00Z'), // 00:04 GST Jan 3
    actualDeparture: null,
    actualArrival: null,
    status: 'scheduled',
    delayMinutes: 491,
    cancelled: false,
    diverted: false,
    gate: 'B11',
    terminal: 'PIER',
    aircraftType: '',
    source: 'aviationstack',
    ...overrides,
  };
}

describe('formatDelayMinutes', () => {
  it('formats delays under 60m as minutes and 60m+ as hours and minutes', () => {
    assert.equal(formatDelayMinutes(0), '');
    assert.equal(formatDelayMinutes(-10), '');
    assert.equal(formatDelayMinutes(Number.NaN), '');
    assert.equal(formatDelayMinutes(25), '+25m');
    assert.equal(formatDelayMinutes(59), '+59m');
    assert.equal(formatDelayMinutes(60), '+1h');
    assert.equal(formatDelayMinutes(61), '+1h 1m');
    assert.equal(formatDelayMinutes(120), '+2h');
    assert.equal(formatDelayMinutes(491), '+8h 11m');
  });
});

describe('effectiveDeparture / effectiveArrival / resolveFlightStatus', () => {
  it('derives delayed departure when estimated echoes scheduled and marks airborne mid-flight', () => {
    const f = makeFlight();
    // 04:20Z + 491m = 12:31Z (16:31 GST)
    assert.equal(effectiveDeparture(f)?.toISOString(), '2027-01-02T12:31:00.000Z');
    assert.equal(effectiveArrival(f)?.toISOString(), '2027-01-02T20:04:00.000Z');

    // At 18:36Z (22:36 GST), flight departed 6h ago and has not landed yet
    const nowMidFlight = Date.parse('2027-01-02T18:36:00Z');
    assert.equal(resolveFlightStatus(f, nowMidFlight), 'airborne');
    assert.equal(formatFlightStatusLabel('airborne'), 'in flight');
    assert.equal(formatFlightStatusLabel('departed'), 'in flight');

    // Before the delayed departure (11:00Z = 15:00 GST), still scheduled
    assert.equal(resolveFlightStatus(f, Date.parse('2027-01-02T11:00:00Z')), 'scheduled');
  });

  it('prefers actualDeparture and marks airborne even when flight_status stayed scheduled', () => {
    const actualDep = new Date('2027-01-02T12:35:00Z');
    const f = makeFlight({ actualDeparture: actualDep, delayMinutes: 0 });
    assert.equal(effectiveDeparture(f), actualDep);
    assert.equal(resolveFlightStatus(f, Date.parse('2027-01-02T13:00:00Z')), 'airborne');
  });

  it('never overrides cancelled or diverted flights, and marks landed once actualArrival passes', () => {
    const now = Date.parse('2027-01-02T18:36:00Z');
    assert.equal(resolveFlightStatus(makeFlight({ status: 'cancelled', cancelled: true }), now), 'cancelled');
    assert.equal(resolveFlightStatus(makeFlight({ status: 'diverted', diverted: true }), now), 'diverted');
    assert.equal(
      resolveFlightStatus(makeFlight({ status: 'airborne', actualArrival: new Date('2027-01-02T18:00:00Z') }), now),
      'landed',
    );
  });

  it('preserves unrecognized status strings so callers escape them safely', () => {
    const raw = '<img src=x>';
    assert.equal(resolveFlightStatus(makeFlight({ status: raw as never }), Date.now()), raw);
    assert.equal(formatFlightStatusLabel(raw), raw);
  });
});

describe('formatFlightClock', () => {
  it('labels tomorrow arrivals while keeping same-day flights clean', () => {
    const now = new Date(2027, 0, 2, 22, 36, 0);
    const depToday = new Date(2027, 0, 2, 16, 31, 0);
    const arrTomorrow = new Date(2027, 0, 3, 0, 4, 0);
    const overnight = formatFlightClock(depToday, arrTomorrow, 'en-US', now);
    assert.equal(overnight.depStr, 'Dep 16:31');
    assert.equal(overnight.arrStr, 'Arr 00:04 tomorrow');

    const arrSameDay = new Date(2027, 0, 2, 23, 50, 0);
    const sameDay = formatFlightClock(depToday, arrSameDay, 'en-US', now);
    assert.equal(sameDay.depStr, 'Dep 16:31');
    assert.equal(sameDay.arrStr, 'Arr 23:50');
  });

  it('does not repeat tomorrow on arrival when both legs fall tomorrow, and shows date on +2d', () => {
    const now = new Date(2027, 0, 2, 22, 36, 0);
    const depTmrw = new Date(2027, 0, 3, 8, 20, 0);
    const arrTmrw = new Date(2027, 0, 3, 15, 50, 0);
    const bothTomorrow = formatFlightClock(depTmrw, arrTmrw, 'en-US', now);
    assert.equal(bothTomorrow.depStr, 'Dep 08:20 tomorrow');
    assert.equal(bothTomorrow.arrStr, 'Arr 15:50');

    const arrDayAfter = new Date(2027, 0, 4, 5, 30, 0);
    const crossing = formatFlightClock(depTmrw, arrDayAfter, 'en-US', now);
    assert.equal(crossing.depStr, 'Dep 08:20 tomorrow');
    assert.match(crossing.arrStr, /^Arr 05:30 Jan 4$/);
  });

  it('labels yesterday departures on overnight flights still in the air after midnight', () => {
    const now = new Date(2027, 0, 3, 0, 15, 0);
    const depYesterday = new Date(2027, 0, 2, 16, 31, 0);
    const arrToday = new Date(2027, 0, 3, 1, 4, 0);
    const clock = formatFlightClock(depYesterday, arrToday, 'en-US', now);
    assert.equal(clock.depStr, 'Dep 16:31 yesterday');
    assert.equal(clock.arrStr, 'Arr 01:04');
  });
});

describe('formatIsoDayOffset', () => {
  it('computes +Nd day offsets for local ISO datetimes', () => {
    assert.equal(formatIsoDayOffset('2027-01-03T09:45', '2027-01-03T14:55'), '');
    assert.equal(formatIsoDayOffset('2027-01-03T21:40', '2027-01-04T02:50'), ' +1d');
    assert.equal(formatIsoDayOffset('2027-01-03T09:15', '2027-01-05T15:00'), ' +2d');
    assert.equal(formatIsoDayOffset('2027-01-03T01:00', '2027-01-02T23:00'), ' -1d');
    assert.equal(formatIsoDayOffset('', '2027-01-04T02:50'), '');
  });
});

describe('normalizeFlights server-side status and delay normalization', () => {
  const baseRow: AVSFlight = {
    flight: { iata: 'EY63', icao: 'ETD63', codeshared: null },
    airline: { iata: 'EY', icao: 'ETD', name: 'Etihad Airways' },
    departure: {
      iata: 'AUH', icao: 'OMAA', airport: 'Abu Dhabi', timezone: 'Asia/Dubai',
      scheduled: '2027-01-02T08:20:00+00:00',
      estimated: '2027-01-02T08:20:00+00:00',
      delay: 491, gate: 'B11', terminal: 'PIER',
    },
    arrival: {
      iata: 'LHR', icao: 'EGLL', airport: 'London Heathrow', timezone: 'Europe/London',
      scheduled: '2027-01-02T12:15:00+00:00',
      estimated: '2027-01-02T20:04:00+00:00',
    },
    flight_status: 'scheduled',
  };

  it('adjusts echoed estimatedDeparture by delay and infers airborne mid-flight', () => {
    const now = Date.parse('2027-01-02T18:36:00Z');
    const [flight] = normalizeFlights([baseRow], now);
    assert.ok(flight);
    assert.equal(flight.scheduledDeparture, Date.parse('2027-01-02T04:20:00Z'));
    assert.equal(flight.estimatedDeparture, Date.parse('2027-01-02T12:31:00Z'));
    assert.equal(flight.status, 'FLIGHT_INSTANCE_STATUS_AIRBORNE');
  });

  it('infers airborne from actualDeparture and landed from actualArrival', () => {
    const now = Date.parse('2027-01-02T18:36:00Z');
    const [airborne] = normalizeFlights([{
      ...baseRow,
      departure: { ...baseRow.departure, actual: '2027-01-02T16:31:00+00:00', delay: 0 },
    }], now);
    assert.equal(airborne?.status, 'FLIGHT_INSTANCE_STATUS_AIRBORNE');

    const [landed] = normalizeFlights([{
      ...baseRow,
      flight_status: 'active',
      arrival: { ...baseRow.arrival, actual: '2027-01-02T18:00:00+00:00' },
    }], now);
    assert.equal(landed?.status, 'FLIGHT_INSTANCE_STATUS_LANDED');
  });

  it('never upgrades cancelled or incident rows to airborne, including after client conversion', () => {
    const now = Date.parse('2027-01-02T18:36:00Z');
    const [cancelled] = normalizeFlights([{ ...baseRow, flight_status: 'cancelled' }], now);
    const [incident] = normalizeFlights([{ ...baseRow, flight_status: 'incident' }], now);
    assert.equal(cancelled?.status, 'FLIGHT_INSTANCE_STATUS_CANCELLED');
    assert.equal(incident?.status, 'FLIGHT_INSTANCE_STATUS_UNKNOWN');

    // Mirror toDisplayFlight's conversion of FLIGHT_INSTANCE_STATUS_UNKNOWN -> 'unknown'
    // and ensure client-side resolveFlightStatus does not disguise an incident as in flight.
    const protoStatusToClient: Record<string, FlightStatus> = {
      FLIGHT_INSTANCE_STATUS_SCHEDULED: 'scheduled',
      FLIGHT_INSTANCE_STATUS_AIRBORNE: 'airborne',
      FLIGHT_INSTANCE_STATUS_LANDED: 'landed',
      FLIGHT_INSTANCE_STATUS_CANCELLED: 'cancelled',
      FLIGHT_INSTANCE_STATUS_DIVERTED: 'diverted',
    };
    const displayIncident = makeFlight({
      scheduledDeparture: new Date(incident!.scheduledDeparture),
      estimatedDeparture: new Date(incident!.estimatedDeparture),
      estimatedArrival: new Date(incident!.estimatedArrival),
      status: protoStatusToClient[incident!.status] ?? 'unknown',
    });
    assert.equal(displayIncident.status, 'unknown');
    assert.equal(resolveFlightStatus(displayIncident, now), 'unknown');
    assert.equal(formatFlightStatusLabel(resolveFlightStatus(displayIncident, now)), 'unknown');

    // Incident rows also stay unknown even when actualArrival is present.
    const incidentWithActualArr = makeFlight({
      ...displayIncident,
      actualArrival: new Date(now - 60_000),
    });
    assert.equal(resolveFlightStatus(incidentWithActualArr, now), 'unknown');
  });

  it('projects arrival from scheduled duration on a departure-only delay so arrival never precedes departure', () => {
    // 10:00Z–14:00Z flight (4h block) delayed 5h on departure (15:00Z) with no arrival delay/update.
    const depOnlyDelayRow: AVSFlight = {
      flight: { iata: 'EY99', icao: 'ETD99', codeshared: null },
      airline: { iata: 'EY', icao: 'ETD', name: 'Etihad Airways' },
      departure: {
        iata: 'LHR', icao: 'EGLL', airport: 'London Heathrow', timezone: 'UTC',
        scheduled: '2027-01-02T10:00:00+00:00',
        estimated: '2027-01-02T10:00:00+00:00',
        delay: 300,
      },
      arrival: {
        iata: 'JFK', icao: 'KJFK', airport: 'JFK', timezone: 'UTC',
        scheduled: '2027-01-02T14:00:00+00:00',
        estimated: '2027-01-02T14:00:00+00:00',
      },
      flight_status: 'scheduled',
    };
    const nowMidFlight = Date.parse('2027-01-02T17:00:00Z');
    const [serverFlight] = normalizeFlights([depOnlyDelayRow], nowMidFlight);
    assert.equal(serverFlight?.estimatedDeparture, Date.parse('2027-01-02T15:00:00Z'));
    assert.equal(serverFlight?.estimatedArrival, Date.parse('2027-01-02T19:00:00Z'));
    assert.equal(serverFlight?.status, 'FLIGHT_INSTANCE_STATUS_AIRBORNE');

    // Client-side helper mirrors the same rule even if fed an unadjusted cached payload.
    const unadjustedClient = makeFlight({
      scheduledDeparture: new Date('2027-01-02T10:00:00Z'),
      estimatedDeparture: new Date('2027-01-02T10:00:00Z'),
      scheduledArrival: new Date('2027-01-02T14:00:00Z'),
      estimatedArrival: new Date('2027-01-02T14:00:00Z'),
      delayMinutes: 300,
      status: 'scheduled',
    });
    assert.equal(effectiveDeparture(unadjustedClient)?.toISOString(), '2027-01-02T15:00:00.000Z');
    assert.equal(effectiveArrival(unadjustedClient)?.toISOString(), '2027-01-02T19:00:00.000Z');
    assert.equal(resolveFlightStatus(unadjustedClient, nowMidFlight), 'airborne');
  });
});

describe('formatFlightCarrier', () => {
  it('resolves legible airline names alongside the flight call sign', () => {
    assert.deepEqual(formatFlightCarrier('FZ', '158'), { name: 'Fly Dubai', callsign: 'FZ 158' });
    assert.deepEqual(formatFlightCarrier('g9', '312'), { name: 'Air Arabia', callsign: 'G9 312' });
    assert.deepEqual(formatFlightCarrier('ME', '426'), { name: 'Middle East Airlines', callsign: 'ME 426' });
    assert.deepEqual(formatFlightCarrier('EK', '958'), { name: 'Emirates', callsign: 'EK 958' });
    assert.deepEqual(formatFlightCarrier('ZZ', '99'), { name: '', callsign: 'ZZ 99' });
  });
});
