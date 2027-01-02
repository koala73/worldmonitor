import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AviationServiceClient } from '../src/generated/client/worldmonitor/aviation/v1/service_client.ts';
import {
  createAviationServiceRoutes,
  type AviationServiceHandler,
  type GetFlightStatusRequest,
} from '../src/generated/server/worldmonitor/aviation/v1/service_server.ts';
import { validateGeneratedRequest } from '../server/request-validator.ts';

// The dashboard's Track tab and the aviation command bar look a flight up by
// number alone. The generated client drops the empty `date`, and the handler
// defaults it to today (UTC), so request validation must not reject the
// omission. It did from 2026-08-01, and every lookup read as "No results".

function wireClientToRoutes() {
  const seen: GetFlightStatusRequest[] = [];
  const handler = {
    getFlightStatus: async (_ctx: unknown, req: GetFlightStatusRequest) => {
      seen.push(req);
      return { flights: [], source: 'stub', cacheHit: false };
    },
  } as unknown as AviationServiceHandler;
  const routes = createAviationServiceRoutes(handler, { validateRequest: validateGeneratedRequest });
  const route = routes.find(r => r.path === '/api/aviation/v1/get-flight-status');
  assert.ok(route, 'get-flight-status route exists');
  const statuses: number[] = [];
  const client = new AviationServiceClient('https://api.example', {
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await route.handler(new Request(String(input), init));
      statuses.push(res.status);
      return res;
    }) as typeof fetch,
  });
  return { client, seen, statuses };
}

test('a flight-number lookup without a date reaches the handler', async () => {
  const { client, seen, statuses } = wireClientToRoutes();
  const res = await client.getFlightStatus({ flightNumber: 'EY63', date: '', origin: '' });
  assert.deepEqual(statuses, [200]);
  assert.equal(res.source, 'stub');
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.flightNumber, 'EY63');
  assert.equal(seen[0]!.date, '');
});

test('a supplied date must still be ten characters', () => {
  assert.equal(validateGeneratedRequest('getFlightStatus', { flightNumber: 'EY63', date: '2027-01-02', origin: '' }), undefined);
  const violations = validateGeneratedRequest('getFlightStatus', { flightNumber: 'EY63', date: '2027-1-2', origin: '' });
  assert.equal(violations?.length, 1);
  assert.equal(violations?.[0]?.field, 'date');
});

test('the flight number stays required', () => {
  const violations = validateGeneratedRequest('getFlightStatus', { flightNumber: '', date: '', origin: '' });
  assert.equal(violations?.[0]?.field, 'flightNumber');
});
