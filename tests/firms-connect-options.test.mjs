import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { describe, it } from 'node:test';
import { Agent, fetch } from 'undici';

import { firmsConnectOptions } from '../scripts/wildfire/firms-area.mjs';

// firms.modaps.eosdis.nasa.gov has an A and an AAAA record. Railway has no IPv6
// egress, and its IPv4 handshake to NASA runs near 250 ms, Node's default
// happy-eyeballs attempt window. From 2026-11-29 06:14 UTC every run lost
// several region calls at 252-257 ms with [ETIMEDOUT, ENETUNREACH], so the
// canonical fire key went stale behind FIRMS_PARTIAL_COVERAGE.
describe('FIRMS connect options', () => {
  it('asks DNS for IPv4 only and still connects', async () => {
    const server = createServer((_req, res) => res.end('ok'));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const queries = [];
    const dnsLookup = (hostname, options, callback) => {
      queries.push({ family: options.family, all: options.all === true });
      if (options.family !== 4) {
        const v6 = { address: '100::1', family: 6 };
        return options.all ? callback(null, [{ address: '127.0.0.1', family: 4 }, v6]) : callback(null, v6.address, 6);
      }
      return options.all ? callback(null, [{ address: '127.0.0.1', family: 4 }]) : callback(null, '127.0.0.1', 4);
    };
    const agent = new Agent({ connect: firmsConnectOptions({ dnsLookup }) });
    try {
      const response = await fetch(`http://firms.test:${port}/`, { dispatcher: agent, signal: AbortSignal.timeout(10_000) });
      assert.equal(await response.text(), 'ok');
    } finally {
      await agent.close();
      server.close();
    }
    assert.ok(queries.length > 0);
    assert.ok(queries.every(query => query.family === 4), JSON.stringify(queries));
  });

  it('gives a slow IPv4 handshake far more than the 250 ms default', () => {
    const connect = firmsConnectOptions();
    assert.equal('family' in connect, false, 'family disables autoSelectFamily');
    assert.equal(connect.autoSelectFamily, true);
    assert.ok(connect.autoSelectFamilyAttemptTimeout >= 2_000, `attempt window ${connect.autoSelectFamilyAttemptTimeout}`);
    assert.ok(connect.autoSelectFamilyAttemptTimeout * 2 <= connect.timeout, 'two attempts fit the connect deadline');
  });
});
