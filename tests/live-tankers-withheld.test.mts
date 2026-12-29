import assert from 'node:assert/strict';
import { afterEach, it } from 'node:test';

import { fetchLiveTankers } from '../src/services/live-tankers.ts';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

// #11665: a caller that may not read ship positions gets an empty tanker list
// marked positionsWithheld. That is not a zone without tankers.
it('omits a zone whose positions were withheld, and does not cache it as empty', async () => {
  const zone = [{ id: 'hormuz_strait', lat: 26.5, lon: 56.5 }] as unknown as Parameters<typeof fetchLiveTankers>[0];
  const serve = (body: object) => { globalThis.fetch = (async () => Response.json(body)) as typeof fetch; };
  serve({ dataAvailable: true, positionsWithheld: true, snapshot: { tankerReports: [] } });
  assert.deepEqual(await fetchLiveTankers(zone), []);
  const tanker = { mmsi: '230123456', lat: 26.5, lon: 56.5, shipType: 80 };
  serve({ dataAvailable: true, positionsWithheld: false, snapshot: { tankerReports: [tanker] } });
  assert.deepEqual((await fetchLiveTankers(zone))[0]?.tankers, [tanker]);
});
