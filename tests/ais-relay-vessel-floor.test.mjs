// The relay reports an AIS volume floor so a collapse like the 2026-12-31
// Pelyr drop (~49,400 ships to ~16,600) degrades /health instead of passing
// unnoticed (#13251). `AIS_MIN_VESSELS` is the floor for ships heard in the
// last 30 minutes; `0` disables the check.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test } from 'node:test';
import { WebSocketServer } from 'ws';

const relayScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'ais-relay.cjs');
const auth = { 'x-relay-key': 'relay-secret' };

async function until(predicate, description, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${description}`);
}

async function startRelay(t, env, onOutput) {
  const child = spawn(process.execPath, [relayScript], {
    env: {
      ...process.env,
      AIS_FEED_PROVIDER: 'aisstream',
      AISSTREAM_API_KEY: 'test-key',
      AIS_SNAPSHOT_INTERVAL_MS: '2000',
      RELAY_SHARED_SECRET: 'relay-secret',
      RELAY_TEST_MODE: 'true',
      NODE_ENV: 'test',
      PORT: '0',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode == null && child.signalCode == null) {
      child.kill('SIGKILL');
      await once(child, 'exit');
    }
  });
  let output = '';
  const record = (chunk) => { output += chunk; onOutput?.(chunk); };
  child.stdout.on('data', record);
  child.stderr.on('data', record);
  const port = await until(() => {
    assert.ok(child.exitCode == null, `relay exited before startup:\n${output}`);
    return output.match(/WebSocket relay on port (\d+)/)?.[1];
  }, 'relay startup');
  const base = `http://127.0.0.1:${port}`;
  return {
    health: async () => (await fetch(`${base}/health`)).json(),
    snapshot: async () => (await fetch(`${base}/ais/snapshot`, { headers: auth })).json(),
  };
}

const position = (mmsi) => JSON.stringify({
  MessageType: 'PositionReport',
  MetaData: { MMSI: mmsi, ShipName: '', latitude: 10, longitude: 20 },
  Message: { PositionReport: { Latitude: 10, Longitude: 20, TrueHeading: 90, Sog: 12, Cog: 91 } },
});

describe('ais-relay AIS volume floor (#13251)', () => {
  test('a ship count under AIS_MIN_VESSELS degrades /health until enough ships report', async (t) => {
    const upstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await once(upstream, 'listening');
    let feed;
    upstream.on('connection', (socket) => { feed = socket; });
    t.after(async () => {
      for (const socket of upstream.clients) socket.terminate();
      await new Promise((resolve) => upstream.close(resolve));
    });

    const relay = await startRelay(t, {
      AISSTREAM_URL: `ws://127.0.0.1:${upstream.address().port}/stream`,
      AIS_MIN_VESSELS: '3',
      AIS_VOLUME_SETTLE_MS: '0',
    });

    await relay.snapshot();
    await until(() => feed, 'upstream WebSocket connection');
    feed.send(position('230000001'));
    feed.send(position('230000002'));
    await until(async () => (await relay.snapshot()).status.vessels === 2, 'two ships in the snapshot');

    const low = await until(async () => {
      const health = await relay.health();
      return health.ingestion.aisSnapshot.volumeLow === true ? health : null;
    }, 'volumeLow after two ships');
    assert.equal(low.vessels, 2);
    assert.equal(low.status, 'degraded', 'a ship count below the floor is not healthy ingestion');
    assert.equal(low.ingestion.status, 'degraded');
    assert.equal(low.ingestion.aisSnapshot.status, 'degraded');
    assert.equal(low.ingestion.aisSnapshot.minVessels, 3);
    assert.equal(low.ingestion.aisSnapshot.hasData, true, 'low volume is distinct from no data');

    feed.send(position('230000003'));
    await until(async () => (await relay.snapshot()).status.vessels === 3, 'third ship in the snapshot');
    await relay.snapshot();
    const recovered = await until(async () => {
      const health = await relay.health();
      return health.ingestion.aisSnapshot.volumeLow === false ? health : null;
    }, 'volumeLow to clear at the floor');
    assert.equal(recovered.vessels, 3);
    assert.equal(recovered.status, 'ok');
    assert.equal(recovered.ingestion.aisSnapshot.status, 'ok');
  });

  test('AIS_MIN_VESSELS=0 disables the floor', async (t) => {
    const upstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await once(upstream, 'listening');
    let feed;
    upstream.on('connection', (socket) => { feed = socket; });
    t.after(async () => {
      for (const socket of upstream.clients) socket.terminate();
      await new Promise((resolve) => upstream.close(resolve));
    });

    const relay = await startRelay(t, {
      AISSTREAM_URL: `ws://127.0.0.1:${upstream.address().port}/stream`,
      AIS_MIN_VESSELS: '0',
      AIS_VOLUME_SETTLE_MS: '0',
    });

    await relay.snapshot();
    await until(() => feed, 'upstream WebSocket connection');
    feed.send(position('230000001'));
    await until(async () => (await relay.snapshot()).status.vessels === 1, 'one ship in the snapshot');
    await relay.snapshot();
    const health = await until(async () => {
      const current = await relay.health();
      return current.ingestion.aisSnapshot.currentPositionReady ? current : null;
    }, 'current position ready');
    assert.equal(health.status, 'ok');
    assert.equal(health.ingestion.aisSnapshot.minVessels, 0);
    assert.equal(health.ingestion.aisSnapshot.volumeLow, false);
  });

  test('a floor above AIS_MAX_VESSELS is clamped to the cap it counts and says so', async (t) => {
    const upstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await once(upstream, 'listening');
    let feed;
    upstream.on('connection', (socket) => { feed = socket; });
    t.after(async () => {
      for (const socket of upstream.clients) socket.terminate();
      await new Promise((resolve) => upstream.close(resolve));
    });

    let output = '';
    const relay = await startRelay(t, {
      AISSTREAM_URL: `ws://127.0.0.1:${upstream.address().port}/stream`,
      AIS_MIN_VESSELS: '30000',
      AIS_MAX_VESSELS: '20000',
      AIS_VOLUME_SETTLE_MS: '0',
    }, (chunk) => { output += chunk; });

    assert.match(output, /AIS_MIN_VESSELS=30000 exceeds AIS_MAX_VESSELS=20000; clamping/);
    await relay.snapshot();
    await until(() => feed, 'upstream WebSocket connection');
    feed.send(position('230000001'));
    await until(async () => (await relay.snapshot()).status.vessels === 1, 'one ship in the snapshot');
    await relay.snapshot();
    const health = await until(async () => {
      const current = await relay.health();
      return current.ingestion.aisSnapshot.currentPositionReady ? current : null;
    }, 'current position ready');
    assert.equal(health.ingestion.aisSnapshot.minVessels, 20000, 'the floor cannot exceed the stored table cap');
    assert.equal(health.ingestion.aisSnapshot.volumeLow, true);
  });
});
