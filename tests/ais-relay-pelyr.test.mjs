import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test } from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';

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

/** Start the relay against a fake Pelyr server; `onSubscribe(socket, frame)` scripts the feed. */
async function startRelay(t, onSubscribe, env = {}) {
  const connections = [];
  const upstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(upstream, 'listening');
  upstream.on('connection', (socket, req) => {
    const connection = { authorization: req.headers.authorization, url: req.url, received: [] };
    connections.push(connection);
    socket.on('message', (raw) => {
      const frame = JSON.parse(raw);
      connection.received.push(frame);
      onSubscribe(socket, frame);
    });
    socket.send(JSON.stringify({ type: 'welcome', protocol: 'pelyr.v1', sources: [] }));
  });
  const child = spawn(process.execPath, [relayScript], {
    env: {
      ...process.env,
      AIS_FEED_PROVIDER: 'pelyr',
      PELYR_API_KEY: 'pk_test',
      PELYR_STREAM_URL: `ws://127.0.0.1:${upstream.address().port}/v1/stream`,
      PELYR_TEST_BBOX: '',
      AISSTREAM_API_KEY: '',
      AIS_SNAPSHOT_INTERVAL_MS: '2000',
      RELAY_SHARED_SECRET: 'relay-secret',
      RELAY_TEST_MODE: 'true',
      NODE_ENV: 'test',
      PORT: '0',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // A child killed by a signal has a null exitCode.
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  t.after(async () => {
    if (!exited()) {
      child.kill('SIGKILL');
      await once(child, 'exit');
    }
    for (const socket of upstream.clients) socket.terminate();
    await new Promise((resolve) => upstream.close(resolve));
  });
  const port = await until(() => {
    assert.ok(!exited(), `relay exited before startup:\n${output}`);
    return output.match(/WebSocket relay on port (\d+)/)?.[1];
  }, 'relay startup');
  const base = `http://127.0.0.1:${port}`;
  return {
    port,
    connections,
    output: () => output,
    snapshot: async (query = '') => (await fetch(`${base}/ais/snapshot${query}`, { headers: auth })).json(),
    upstreamHealth: async () => (await (await fetch(`${base}/health`)).json()).ingestion.aisSnapshot.upstream,
  };
}

const frame = (data) => JSON.stringify({ type: 'position', id: '1-0', license: '1', data });

describe('ais-relay on the Pelyr feed', { concurrency: 3 }, () => {
  test('subscribes after the welcome frame and serves tankers from Pelyr frames', async (t) => {
    const relay = await startRelay(t, (socket) => {
      socket.send(JSON.stringify({ type: 'subscribed', id: 'world', effective: {} }));
      socket.send(frame({ mmsi: 230123456, msg_type: 5, lat: null, lon: null, shipname: 'EXAMPLE TRADER', shiptype: 80 }));
      socket.send(frame({ mmsi: 230123456, msg_type: 1, lat: 26.5, lon: 56.5, sog: 12, cog: 90, heading: null }));
    });
    await relay.snapshot();
    const { tankerReports } = await until(async () => {
      const body = await relay.snapshot('?tankers=true');
      return body.tankerReports?.length ? body : null;
    }, 'a tanker in the snapshot');

    assert.equal(tankerReports[0].mmsi, '230123456');
    assert.equal(tankerReports[0].name, 'EXAMPLE TRADER');
    assert.equal(tankerReports[0].heading, 511);
    assert.equal(relay.connections[0].authorization, 'Bearer pk_test');
    assert.doesNotMatch(relay.connections[0].url, /pk_test/, 'the key never travels in the URL');
    assert.equal(relay.connections[0].received.length, 1);
    assert.equal(relay.connections[0].received[0].type, 'subscribe');
    const health = await relay.upstreamHealth();
    assert.equal(health.provider, 'pelyr');
    assert.equal(health.currentPositionReady, true);
  });

  test('raw Pelyr frames are never re-served to WebSocket clients', async (t) => {
    let feed;
    const relay = await startRelay(t, (socket) => { feed = socket; });
    const client = new WebSocket(`ws://127.0.0.1:${relay.port}`, { headers: auth });
    let forwarded = 0;
    client.on('message', () => { forwarded += 1; });
    await once(client, 'open');
    t.after(() => client.terminate());
    await until(() => feed, 'the subscription');
    // The aisstream.io path forwards every 50th message, so 200 would forward 4.
    for (let i = 0; i < 200; i++) {
      feed.send(frame({ mmsi: 230000000 + i, msg_type: 1, lat: 1, lon: 1, sog: 1, cog: 1, heading: 1 }));
    }
    await until(async () => (await relay.snapshot()).status?.vessels === 200, 'all frames to be processed');
    assert.equal(forwarded, 0);
  });

  test('a plan that cannot stream worldwide stops the fast retries', async (t) => {
    const relay = await startRelay(t, (socket) => socket.send(JSON.stringify({
      type: 'error', code: 'bbox_limit_reached', message: 'set a bbox', id: 'world', fatal: false,
    })), { AIS_RECONNECT_BASE_MS: '50', AIS_RECONNECT_MAX_MS: '100' });
    await relay.snapshot();
    const health = await until(async () => {
      const current = await relay.upstreamHealth();
      return current.lastFailure ? current : null;
    }, 'the refusal to be recorded');
    assert.equal(health.lastFailure, 'auth_rejected');
    await until(async () => (await relay.upstreamHealth()).reconnectCooldownRemainingMs > 60_000, 'the slow probe');
    assert.equal(relay.connections.length, 1);
    assert.match(relay.output(), /Pelyr error bbox_limit_reached/);
  });

  test('a redeploy close waits at least 5 seconds before reconnecting', async (t) => {
    const relay = await startRelay(t, (socket) => {
      socket.send(frame({ mmsi: 230123456, msg_type: 1, lat: 1, lon: 1, sog: 1, cog: 1, heading: 1 }));
      setTimeout(() => socket.close(4012, 'redeploy'), 50);
    }, { AIS_RECONNECT_BASE_MS: '50', AIS_RECONNECT_MAX_MS: '100' });
    await relay.snapshot();
    const health = await until(async () => {
      const current = await relay.upstreamHealth();
      return current.reconnectCooldownRemainingMs > 0 ? current : null;
    }, 'the reconnect wait');
    assert.ok(health.reconnectCooldownRemainingMs > 4_000, `waited ${health.reconnectCooldownRemainingMs}ms`);
  });

  test('a Pelyr key alone does not switch the feed', async (t) => {
    const relay = await startRelay(t, () => {}, { AIS_FEED_PROVIDER: '' });
    await relay.snapshot();
    assert.match(relay.output(), /AIS disabled: AISSTREAM_API_KEY is not set/);
    assert.equal(relay.connections.length, 0);
  });
});
