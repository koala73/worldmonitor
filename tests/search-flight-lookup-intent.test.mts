/**
 * Cmd+K reads a query as a flight lookup without a command word. The Flights
 * tab takes every flying-shaped query; the All tab must leave ordinary searches
 * alone, because a flight row there takes the top slot and Enter opens it.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  FLIGHT_LOOKUP_EXAMPLES,
  flightLookupTitle,
  parseFlightLookups,
  type FlightLookup,
} from '../src/services/aviation/flight-intent.ts';
import {
  SEARCH_SCOPES,
  commandMatchesSearchScope,
  resultMatchesSearchScope,
} from '../src/components/search-scope.ts';
import { DASHBOARD_SEARCH_SCOPES } from '../src/services/webmcp.ts';

const kinds = (lookups: FlightLookup[]): string[] => lookups.map((lookup) => lookup.kind);

describe('flight lookups read from a search query', () => {
  it('reads a flight number in both tabs', () => {
    for (const mode of ['flights', 'all'] as const) {
      assert.deepEqual(parseFlightLookups('EY63', mode), [{ kind: 'status', flightNumber: 'EY63' }]);
      assert.deepEqual(parseFlightLookups('ek 3', mode), [{ kind: 'status', flightNumber: 'EK3' }]);
      assert.deepEqual(parseFlightLookups('ba2', mode), [{ kind: 'status', flightNumber: 'BA2' }]);
      assert.deepEqual(parseFlightLookups('flight EK3', mode), [{ kind: 'status', flightNumber: 'EK3' }]);
      assert.deepEqual(parseFlightLookups('ey63 status', mode), [{ kind: 'status', flightNumber: 'EY63' }]);
    }
    assert.deepEqual(
      parseFlightLookups('EY63 2027-02-15', 'flights'),
      [{ kind: 'status', flightNumber: 'EY63', date: '2027-02-15' }],
    );
  });

  it('reads two airports as a route in both tabs, by code or by city', () => {
    for (const mode of ['flights', 'all'] as const) {
      for (const query of ['London to Dubai', 'LHR DXB', 'lhr dxb', 'fly London Dubai', 'flights from London to Dubai', 'fares LHR DXB']) {
        assert.deepEqual(
          parseFlightLookups(query, mode)[0],
          { kind: 'route', origin: 'LHR', destination: 'DXB' },
          `${mode}: ${query}`,
        );
      }
      assert.deepEqual(
        parseFlightLookups('from JFK to LHR 2027-02-15', mode)[0],
        { kind: 'route', origin: 'JFK', destination: 'LHR', date: '2027-02-15' },
      );
      assert.deepEqual(
        parseFlightLookups('New York to Hong Kong', mode)[0],
        { kind: 'route', origin: 'JFK', destination: 'HKG' },
      );
      assert.deepEqual(
        parseFlightLookups('sao paulo to tel aviv', mode)[0],
        { kind: 'route', origin: 'GRU', destination: 'TLV' },
      );
    }
  });

  it('keeps an uppercase airport code that is also a connecting word', () => {
    assert.deepEqual(parseFlightLookups('LAX FOR', 'flights')[0], { kind: 'route', origin: 'LAX', destination: 'FOR' });
    assert.deepEqual(parseFlightLookups('THE GRU', 'flights')[0], { kind: 'route', origin: 'THE', destination: 'GRU' });
    // Lowercase connecting words stay connecting words.
    assert.deepEqual(parseFlightLookups('flights for London to Dubai', 'flights')[0], { kind: 'route', origin: 'LHR', destination: 'DXB' });
    assert.deepEqual(parseFlightLookups('FLY LHR DXB', 'flights')[0], { kind: 'route', origin: 'LHR', destination: 'DXB' });
  });

  it('needs a travel word, a date or two codes before All reads two cities as a route', () => {
    assert.deepEqual(parseFlightLookups('London Dubai', 'flights')[0], { kind: 'route', origin: 'LHR', destination: 'DXB' });
    assert.deepEqual(parseFlightLookups('London Dubai', 'all'), []);
    assert.deepEqual(parseFlightLookups('London Dubai 2027-02-15', 'all')[0], { kind: 'route', origin: 'LHR', destination: 'DXB', date: '2027-02-15' });
    assert.deepEqual(parseFlightLookups('LHR DXB', 'all')[0], { kind: 'route', origin: 'LHR', destination: 'DXB' });
  });

  it('reads an airport alone only in the Flights tab', () => {
    assert.deepEqual(parseFlightLookups('Dubai', 'flights'), [{ kind: 'airport', airports: ['DXB'] }]);
    assert.deepEqual(parseFlightLookups('DXB', 'flights'), [{ kind: 'airport', airports: ['DXB'] }]);
    assert.deepEqual(parseFlightLookups('ops LHR FRA DXB', 'flights'), [{ kind: 'airport', airports: ['LHR', 'FRA', 'DXB'] }]);
    assert.deepEqual(kinds(parseFlightLookups('London Dubai', 'flights')), ['route', 'airport']);
    for (const query of ['Dubai', 'DXB', 'dubai airport', 'London', 'singapore']) {
      assert.deepEqual(parseFlightLookups(query, 'all'), [], query);
    }
    assert.deepEqual(kinds(parseFlightLookups('London to Dubai', 'all')), ['route']);
  });

  it('accepts any airport code or carrier in the Flights tab only', () => {
    assert.deepEqual(parseFlightLookups('ABV KAN', 'flights')[0], { kind: 'route', origin: 'ABV', destination: 'KAN' });
    assert.deepEqual(parseFlightLookups('ABV KAN', 'all'), []);
    assert.deepEqual(parseFlightLookups('W6 2301', 'flights'), [{ kind: 'status', flightNumber: 'W62301' }]);
    assert.deepEqual(parseFlightLookups('W6 2301', 'all'), []);
    assert.deepEqual(parseFlightLookups('SU57', 'flights'), [{ kind: 'status', flightNumber: 'SU57' }]);
  });

  it('leaves ordinary All-tab searches alone', () => {
    const ordinary = [
      // Letters and digits that are not a flight.
      'ww3', 'ww2', 'co2', 'sp500', 'mi6', 'eu27', 'g20', 'g7', 'f16', 'f35', 'b52', 'su57', 'su 35', 'ak47', 'ar15',
      'ac130', 'ms13', 'me 262', 'pc12', 'covid19', '5g', 'h5n1', 'q3', 'ai 2027', 'ca 2026', 'uk 2025', 'us 2024', 'ai', '2027',
      // Three-letter words are not airport codes unless the airport is known.
      'oil gas', 'red sea', 'the war', 'gas oil', 'war oil', 'oil', 'gas',
      // Two cities inside a sentence.
      'london bombing dubai response', 'strike on tehran from tel aviv base', 'moscow kyiv talks',
      'tehran tel aviv', 'moscow kyiv', 'beijing taipei', 'riyadh tehran',
      'dubai london news', 'paris berlin summit', 'brief london', 'london weather',
      // Flight words with nothing to look up.
      'flight', 'flights', 'flight status', 'flight radar', 'flight delays', 'fly',
    ];
    for (const query of ordinary) {
      assert.deepEqual(parseFlightLookups(query, 'all'), [], query);
    }
  });

  it('reads nothing from a sentence in the Flights tab either', () => {
    for (const query of ['london bombing dubai response', 'why is my flight late', '', '   ']) {
      assert.deepEqual(parseFlightLookups(query, 'flights'), [], query);
    }
  });

  it('labels each lookup in plain words', () => {
    assert.equal(flightLookupTitle({ kind: 'status', flightNumber: 'EY63' }), 'Flight status · EY63');
    assert.equal(flightLookupTitle({ kind: 'route', origin: 'LHR', destination: 'DXB' }), 'Search flights · LHR → DXB');
    assert.equal(flightLookupTitle({ kind: 'airport', airports: ['DXB'] }), 'Airport status · DXB');
  });

  it('offers examples that each produce a lookup in the Flights tab', () => {
    assert.deepEqual(
      FLIGHT_LOOKUP_EXAMPLES.map((example) => parseFlightLookups(example, 'flights')[0]?.kind),
      ['status', 'route', 'airport'],
    );
  });
});

describe('the Flights search tab', () => {
  it('sits after the existing tabs', () => {
    assert.deepEqual([...SEARCH_SCOPES], ['all', 'signals', 'map', 'panels', 'actions', 'flights']);
  });

  it('is not a scope an in-page agent can search', () => {
    // Agent search validates its scope against this set; flight lookups spend
    // metered requests and stay a human action.
    assert.equal(DASHBOARD_SEARCH_SCOPES.has('flights' as never), false);
    assert.deepEqual([...DASHBOARD_SEARCH_SCOPES], ['all', 'signals', 'map', 'panels', 'actions']);
  });

  it('lists live aircraft and no commands or other results', () => {
    assert.equal(resultMatchesSearchScope('flights', 'flight'), true);
    for (const type of ['news', 'headline', 'alert', 'country', 'market', 'base']) {
      assert.equal(resultMatchesSearchScope('flights', type), false, type);
    }
    for (const category of ['navigate', 'layers', 'panels', 'view', 'actions', 'country'] as const) {
      assert.equal(commandMatchesSearchScope('flights', category), false, category);
    }
  });
});
