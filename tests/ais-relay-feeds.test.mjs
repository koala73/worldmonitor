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

/** A fake AIS provider; `onSubscribe(socket, frame)` scripts what it sends. */
async function fakeProvider(t, onSubscribe, { greeting } = {}) {
  const connections = [];
  const upstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(upstream, 'listening');
  upstream.on('connection', (socket, req) => {
    const connection = { headers: req.headers, url: req.url, received: [] };
    connections.push(connection);
    socket.on('message', (raw) => {
      const frame = JSON.parse(raw);
      connection.received.push(frame);
      onSubscribe(socket, frame);
    });
    if (greeting) socket.send(JSON.stringify(greeting));
  });
  t.after(async () => {
    for (const socket of upstream.clients) socket.terminate();
    await new Promise((resolve) => upstream.close(resolve));
  });
  return { connections, url: `ws://127.0.0.1:${upstream.address().port}/v0/stream` };
}

async function startRelay(t, env) {
  const child = spawn(process.execPath, [relayScript], {
    env: {
      ...process.env,
      AIS_FEED_PROVIDER: '',
      AIS_SECONDARY_FEED_PROVIDER: '',
      AISSTREAM_API_KEY: '',
      VITE_AISSTREAM_API_KEY: '',
      OPENWATERS_API_KEY: '',
      PELYR_API_KEY: '',
      PELYR_TEST_BBOX: '',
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
  });
  const port = await until(() => {
    assert.ok(!exited(), `relay exited before startup:\n${output}`);
    return output.match(/WebSocket relay on port (\d+)/)?.[1];
  }, 'relay startup');
  const base = `http://127.0.0.1:${port}`;
  return {
    port,
    output: () => output,
    snapshot: async (query = '') => (await fetch(`${base}/ais/snapshot${query}`, { headers: auth })).json(),
    upstreamHealth: async () => (await (await fetch(`${base}/health`)).json()).ingestion.aisSnapshot.upstream,
  };
}

async function startPelyrRelay(t, onSubscribe, env = {}) {
  const provider = await fakeProvider(t, onSubscribe, {
    greeting: { type: 'welcome', protocol: 'pelyr.v1', sources: [] },
  });
  const relay = await startRelay(t, {
    AIS_FEED_PROVIDER: 'pelyr', PELYR_API_KEY: 'pk_test', PELYR_STREAM_URL: provider.url, ...env,
  });
  return { ...relay, connections: provider.connections };
}

const frame = (data) => JSON.stringify({ type: 'position', id: '1-0', license: '1', data });

describe('ais-relay on the Pelyr feed', { concurrency: 3 }, () => {
  test('subscribes after the welcome frame and serves tankers from Pelyr frames', async (t) => {
    const relay = await startPelyrRelay(t, (socket, subscribe) => {
      socket.send(JSON.stringify({ type: 'subscribed', id: subscribe.id, effective: {} }));
      // Like Pelyr, send only what each subscription asked for.
      if (subscribe.msg_types.includes(5)) {
        socket.send(frame({ mmsi: 230123456, msg_type: 5, lat: null, lon: null, shipname: 'EXAMPLE TRADER', shiptype: 80 }));
      }
      if (subscribe.msg_types.includes(1)) {
        socket.send(frame({ mmsi: 230123456, msg_type: 1, lat: 26.5, lon: 56.5, sog: 12, cog: 90, heading: null }));
      }
    });
    await relay.snapshot();
    const { tankerReports } = await until(async () => {
      const body = await relay.snapshot('?tankers=true');
      return body.tankerReports?.length ? body : null;
    }, 'a tanker in the snapshot');

    assert.equal(tankerReports[0].mmsi, '230123456');
    assert.equal(tankerReports[0].name, 'EXAMPLE TRADER');
    assert.equal(tankerReports[0].heading, 511);
    assert.equal(relay.connections[0].headers.authorization, 'Bearer pk_test');
    assert.doesNotMatch(relay.connections[0].url, /pk_test/, 'the key never travels in the URL');
    assert.deepEqual(
      relay.connections[0].received.map(({ type, id, fields }) => [type, id, fields]),
      [['subscribe', 'positions', 'position'], ['subscribe', 'static', 'full']],
    );
    const health = await relay.upstreamHealth();
    assert.equal(health.provider, 'pelyr');
    assert.deepEqual(health.feeds.map((feed) => [feed.slot, feed.provider, feed.connected]), [['primary', 'pelyr', true]]);
    assert.equal(health.currentPositionReady, true);
  });

  test('raw Pelyr frames are never re-served to WebSocket clients', async (t) => {
    let feed;
    const relay = await startPelyrRelay(t, (socket) => { feed = socket; });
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
    await flushFrames(client);
    assert.equal(forwarded, 0);
  });

  test('a plan that cannot stream worldwide stops the fast retries', async (t) => {
    const relay = await startPelyrRelay(t, (socket) => socket.send(JSON.stringify({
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
    const relay = await startPelyrRelay(t, (socket) => {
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
    const relay = await startPelyrRelay(t, () => {}, { AIS_FEED_PROVIDER: '' });
    await relay.snapshot();
    assert.match(relay.output(), /AIS disabled: AISSTREAM_API_KEY is not set/);
    assert.equal(relay.connections.length, 0);
  });

  test('logs close code and sanitized reason when Pelyr disconnects with 4008 and reconnects cleanly', async (t) => {
    let attempt = 0;
    const relay = await startPelyrRelay(t, (socket, subscribe) => {
      if (subscribe.id !== 'positions') return;
      attempt += 1;
      if (attempt === 1) {
        socket.send(frame({ mmsi: 230123456, msg_type: 1, lat: 1, lon: 1, sog: 1, cog: 1, heading: 1 }));
        setTimeout(() => socket.close(4008, 'slow consumer\r\nforged'), 50);
      } else {
        socket.send(frame({ mmsi: 230999888, msg_type: 1, lat: 2, lon: 2, sog: 1, cog: 1, heading: 1 }));
      }
    }, { AIS_RECONNECT_BASE_MS: '50', AIS_RECONNECT_MAX_MS: '100' });
    await relay.snapshot();
    await until(() => relay.output().includes('Disconnected from Pelyr'), 'disconnect log line');
    assert.match(relay.output(), /Disconnected from Pelyr \(code=4008, reason=slow consumer forged\)/);
    await until(async () => (await relay.snapshot()).status?.vessels === 2, 'second worker connection delivers data');
  });

  test('coalesces bursts in the Pelyr worker and serves the newest position per ship', async (t) => {
    const relay = await startPelyrRelay(t, (socket) => {
      socket.send(frame({ mmsi: 230123456, msg_type: 5, lat: null, lon: null, shipname: 'BURST TANKER', shiptype: 82 }));
      const baseTs = Date.now() - 500;
      for (let i = 0; i < 40; i++) {
        socket.send(frame({
          mmsi: 230123456,
          msg_type: 1,
          lat: 26.0 + i * 0.01,
          lon: 56.0 + i * 0.01,
          sog: 12,
          cog: 90,
          heading: 90,
          rx_ts: new Date(baseTs + i * 10).toISOString(),
        }));
      }
    });
    await relay.snapshot();
    const body = await until(async () => {
      const snap = await relay.snapshot('?tankers=true');
      return snap.tankerReports?.some((r) => r.mmsi === '230123456' && Math.abs(r.lat - 26.39) < 0.001) ? snap : null;
    }, 'latest coalesced burst position');
    assert.equal(body.tankerReports.length, 1);
    assert.equal(body.tankerReports[0].name, 'BURST TANKER');
    assert.equal(body.status.messages >= 41, true, 'frame counter tracks all burst frames');
  });
});

const aisstreamPosition = (mmsi, lat, lon, meta = {}) => JSON.stringify({
  MessageType: 'PositionReport',
  MetaData: { MMSI: mmsi, ShipName: '', latitude: lat, longitude: lon, ...meta },
  Message: { PositionReport: { Latitude: lat, Longitude: lon, TrueHeading: 90, Sog: 12, Cog: 91 } },
});
const aisstreamStatic = (mmsi, type, name) => JSON.stringify({
  MessageType: 'ShipStaticData',
  MetaData: { MMSI: mmsi, ShipName: name },
  Message: { ShipStaticData: { Type: type, Name: name, UserID: mmsi } },
});

/** Frames arrive in order, so a pong proves everything sent before it was received. */
async function flushFrames(client) {
  client.ping();
  await once(client, 'pong');
}

/** Count raw frames a WebSocket client gets while the provider sends 200 positions. */
async function countForwardedFrames(t, relay, feedSocket) {
  const client = new WebSocket(`ws://127.0.0.1:${relay.port}`, { headers: auth });
  let forwarded = 0;
  client.on('message', () => { forwarded += 1; });
  await once(client, 'open');
  t.after(() => client.terminate());
  const socket = await until(feedSocket, 'the subscription');
  for (let i = 0; i < 200; i++) socket.send(aisstreamPosition(230100000 + i, 1, 1));
  await until(async () => (await relay.snapshot()).status?.vessels === 200, 'all frames to be processed');
  await flushFrames(client);
  return forwarded;
}

describe('ais-relay feed selection', { concurrency: 3 }, () => {
  test('the default is still aisstream.io, with its raw fanout', async (t) => {
    let feed;
    const aisstream = await fakeProvider(t, (socket) => { feed = socket; });
    const relay = await startRelay(t, { AISSTREAM_API_KEY: 'as_test', AISSTREAM_URL: aisstream.url });
    assert.equal(await countForwardedFrames(t, relay, () => feed), 4, 'every 50th message');
    assert.deepEqual(aisstream.connections[0].received, [{
      APIKey: 'as_test',
      BoundingBoxes: [[[-90, -180], [90, 180]]],
      FilterMessageTypes: ['PositionReport', 'ShipStaticData'],
    }]);
    const health = await relay.upstreamHealth();
    assert.deepEqual(health.feeds.map((item) => [item.slot, item.provider]), [['primary', 'aisstream']]);
    assert.deepEqual((await relay.snapshot()).sources, ['aisstream']);
  });

  test('Open Waters serves tankers over the aisstream.io wire format and names itself', async (t) => {
    const openwaters = await fakeProvider(t, (socket) => {
      socket.send(aisstreamStatic(230123456, 80, 'EXAMPLE TRADER'));
      socket.send(aisstreamPosition(230123456, 26.5, 56.5, { time_utc: '2026-12-24 10:00:00.123456789 +0000 UTC' }));
    });
    const relay = await startRelay(t, {
      AIS_FEED_PROVIDER: 'openwaters', OPENWATERS_API_KEY: 'ow_test', OPENWATERS_STREAM_URL: openwaters.url,
    });
    await relay.snapshot();
    const body = await until(async () => {
      const snapshot = await relay.snapshot('?tankers=true');
      return snapshot.tankerReports?.length ? snapshot : null;
    }, 'a tanker in the snapshot');
    assert.deepEqual([body.tankerReports[0].name, body.tankerReports[0].source], ['EXAMPLE TRADER', 'openwaters']);
    assert.deepEqual(body.sources, ['openwaters']);
    assert.equal(openwaters.connections[0].received[0].APIKey, 'ow_test');
    assert.match(openwaters.connections[0].headers['user-agent'], /WorldMonitor/);
    assert.equal((await relay.upstreamHealth()).provider, 'openwaters');
  });

  test('raw Open Waters frames are never re-served to WebSocket clients', async (t) => {
    let feed;
    const openwaters = await fakeProvider(t, (socket) => { feed = socket; });
    const relay = await startRelay(t, {
      AIS_FEED_PROVIDER: 'openwaters', OPENWATERS_API_KEY: 'ow_test', OPENWATERS_STREAM_URL: openwaters.url,
    });
    assert.equal(await countForwardedFrames(t, relay, () => feed), 0);
  });

  test('a refused Open Waters key stops the fast retries', async (t) => {
    const openwaters = await fakeProvider(t, (socket) => {
      socket.send(JSON.stringify({ error: 'Api Key Is Not Valid' }));
      socket.close(1008);
    });
    const relay = await startRelay(t, {
      AIS_FEED_PROVIDER: 'openwaters', OPENWATERS_API_KEY: 'bad', OPENWATERS_STREAM_URL: openwaters.url,
      AIS_RECONNECT_BASE_MS: '50', AIS_RECONNECT_MAX_MS: '100',
    });
    await relay.snapshot();
    const health = await until(async () => {
      const current = await relay.upstreamHealth();
      return current.reconnectCooldownRemainingMs > 60_000 ? current : null;
    }, 'the slow probe');
    assert.equal(health.lastFailure, 'auth_rejected');
    assert.equal(openwaters.connections.length, 1);
  });

  test('a second feed does not change which aisstream.io frames reach WebSocket clients', async (t) => {
    let primary;
    let secondary;
    const aisstream = await fakeProvider(t, (socket) => { primary = socket; });
    const openwaters = await fakeProvider(t, (socket) => { secondary = socket; });
    const relay = await startRelay(t, {
      AISSTREAM_API_KEY: 'as_test', AISSTREAM_URL: aisstream.url,
      AIS_SECONDARY_FEED_PROVIDER: 'openwaters', OPENWATERS_API_KEY: 'ow_test', OPENWATERS_STREAM_URL: openwaters.url,
    });
    const client = new WebSocket(`ws://127.0.0.1:${relay.port}`, { headers: auth });
    const forwarded = [];
    client.on('message', (raw) => forwarded.push(JSON.parse(raw).MetaData.MMSI));
    await once(client, 'open');
    t.after(() => client.terminate());
    await until(() => primary && secondary, 'both subscriptions');

    let vessels = 0;
    const send = async (socket, count) => {
      for (let i = 0; i < count; i++) socket.send(aisstreamPosition(230100001 + vessels++, 1, 1));
      await until(async () => (await relay.snapshot()).status?.vessels === vessels, `${vessels} vessels`);
    };
    // The 50th frame overall is Open Waters; the 50th from aisstream.io comes after it.
    await send(primary, 49);
    await send(secondary, 1);
    await send(primary, 1);
    await flushFrames(client);
    assert.deepEqual(forwarded, [230100051]);
  });

  test('a secondary feed adds its ships, and each row and the snapshot name their source', async (t) => {
    const aisstream = await fakeProvider(t, (socket) => {
      socket.send(aisstreamStatic(230000001, 80, 'PRIMARY TANKER'));
      socket.send(aisstreamPosition(230000001, 1.2, 103.8));
    });
    let secondarySocket;
    const openwaters = await fakeProvider(t, (socket) => {
      secondarySocket = socket;
      socket.send(aisstreamStatic(230000002, 80, 'HORMUZ TANKER'));
      socket.send(aisstreamPosition(230000002, 26.5, 56.5));
    });
    const relay = await startRelay(t, {
      AISSTREAM_API_KEY: 'as_test', AISSTREAM_URL: aisstream.url,
      AIS_SECONDARY_FEED_PROVIDER: 'openwaters', OPENWATERS_API_KEY: 'ow_test', OPENWATERS_STREAM_URL: openwaters.url,
      AIS_RECONNECT_BASE_MS: '60000', AIS_RECONNECT_MAX_MS: '60000',
    });
    await relay.snapshot();
    const body = await until(async () => {
      const snapshot = await relay.snapshot('?tankers=true');
      return snapshot.tankerReports?.length === 2 ? snapshot : null;
    }, 'both tankers');
    assert.deepEqual(
      Object.fromEntries(body.tankerReports.map((row) => [row.mmsi, row.source])),
      { 230000001: 'aisstream', 230000002: 'openwaters' },
    );
    assert.deepEqual(body.sources, ['aisstream', 'openwaters']);

    secondarySocket.close();
    const health = await until(async () => {
      const current = await relay.upstreamHealth();
      return current.feeds[1].connected ? null : current;
    }, 'the secondary to drop');
    assert.deepEqual(health.feeds.map((feed) => [feed.slot, feed.provider, feed.connected]), [
      ['primary', 'aisstream', true], ['secondary', 'openwaters', false],
    ]);
    assert.equal(health.currentPositionReady, true, 'the primary still serves');
    assert.equal(aisstream.connections.length, 1, 'losing one feed never touches the other');
  });

  test('a secondary feed disconnect does not bust the healthy primary snapshot cache', async (t) => {
    let secondarySocket;
    const aisstream = await fakeProvider(t, (socket) => {
      socket.send(aisstreamPosition(230000011, 1.2, 103.8));
    });
    const openwaters = await fakeProvider(t, (socket) => {
      secondarySocket = socket;
      socket.send(aisstreamPosition(230000012, 26.5, 56.5));
    });
    const relay = await startRelay(t, {
      AISSTREAM_API_KEY: 'as_test', AISSTREAM_URL: aisstream.url,
      AIS_SECONDARY_FEED_PROVIDER: 'openwaters', OPENWATERS_API_KEY: 'ow_test', OPENWATERS_STREAM_URL: openwaters.url,
      AIS_SNAPSHOT_INTERVAL_MS: '60000',
      AIS_RECONNECT_BASE_MS: '60000', AIS_RECONNECT_MAX_MS: '60000',
    });
    const before = await until(async () => {
      const snap = await relay.snapshot();
      return snap.status?.vessels === 2 && snap.status?.currentPositionReady ? snap : null;
    }, 'both feeds ready');
    secondarySocket.close(1012, 'secondary drop');
    await until(async () => (await relay.upstreamHealth()).feeds[1].connected === false, 'secondary disconnect');
    const after = await relay.snapshot();
    assert.equal(after.sequence, before.sequence, 'healthy primary snapshot cache must survive secondary disconnect');
  });

  test('a secondary feed keeps AIS available while the primary is down', async (t) => {
    let primarySocket;
    const aisstream = await fakeProvider(t, (socket) => {
      primarySocket = socket;
      socket.send(aisstreamPosition(230000001, 1.2, 103.8));
    });
    const openwaters = await fakeProvider(t, (socket) => socket.send(aisstreamPosition(230000002, 26.5, 56.5)));
    const relay = await startRelay(t, {
      AISSTREAM_API_KEY: 'as_test', AISSTREAM_URL: aisstream.url,
      AIS_SECONDARY_FEED_PROVIDER: 'openwaters', OPENWATERS_API_KEY: 'ow_test', OPENWATERS_STREAM_URL: openwaters.url,
      AIS_RECONNECT_BASE_MS: '60000', AIS_RECONNECT_MAX_MS: '60000',
    });
    await until(async () => (await relay.snapshot()).status?.vessels === 2, 'both feeds to deliver');
    primarySocket.close();
    const health = await until(async () => {
      const current = await relay.upstreamHealth();
      return current.feeds[0].connected ? null : current;
    }, 'the primary to drop');
    assert.equal(health.feeds[1].connected, true);
    assert.equal(health.currentPositionReady, true, 'the secondary still serves');
    assert.equal((await relay.snapshot()).status.currentPositionReady, true);
  });

  test('an unknown provider connects nowhere and reports AIS as not ready', async (t) => {
    const aisstream = await fakeProvider(t, () => {});
    const relay = await startRelay(t, {
      AIS_FEED_PROVIDER: 'aistream', AISSTREAM_API_KEY: 'as_test', AISSTREAM_URL: aisstream.url,
    });
    const snapshot = await relay.snapshot();
    assert.match(relay.output(), /AIS disabled: AIS_FEED_PROVIDER must be one of/);
    assert.equal(aisstream.connections.length, 0);
    assert.notEqual(snapshot.status?.currentPositionReady, true);
    const health = await relay.upstreamHealth();
    assert.deepEqual([health.provider, health.feeds[0].enabled], [null, false]);
  });

  test('a stale cross-feed replay does not advance feed liveness or overwrite a fresher peer fix', async (t) => {
    const nowIso = new Date().toISOString().replace('T', ' ').replace('Z', ' +0000 UTC');
    const oldIso = new Date(Date.now() - 10 * 60_000).toISOString().replace('T', ' ').replace('Z', ' +0000 UTC');
    let secondarySocket;
    const aisstream = await fakeProvider(t, (socket) => {
      socket.send(aisstreamStatic(230000099, 80, 'FRESH TANKER'));
      socket.send(aisstreamPosition(230000099, 26.5, 56.5, { time_utc: nowIso }));
    });
    const openwaters = await fakeProvider(t, (socket) => {
      secondarySocket = socket;
    });
    const relay = await startRelay(t, {
      AISSTREAM_API_KEY: 'as_test', AISSTREAM_URL: aisstream.url,
      AIS_SECONDARY_FEED_PROVIDER: 'openwaters', OPENWATERS_API_KEY: 'ow_test', OPENWATERS_STREAM_URL: openwaters.url,
    });
    await until(async () => {
      const snap = await relay.snapshot('?tankers=true');
      return snap.tankerReports?.some((r) => r.mmsi === '230000099' && r.source === 'aisstream') ? snap : null;
    }, 'primary tanker fix');
    const sec = await until(() => secondarySocket, 'secondary socket');
    // 1. Replaying a >5m stale timestamped fix must neither overwrite nor credit liveness:
    sec.send(aisstreamPosition(230000099, 10.0, 10.0, { time_utc: oldIso }));
    await new Promise((r) => setTimeout(r, 250));
    const healthAfterStale = await relay.upstreamHealth();
    const secondaryHealth = healthAfterStale.feeds.find((f) => f.slot === 'secondary');
    assert.equal(secondaryHealth?.currentPositionReady, false, 'stale replay must not credit feed liveness');
    // 2. An untimestamped fix must not overwrite a peer feed's recent explicit timestamp:
    sec.send(aisstreamPosition(230000099, 11.0, 11.0));
    await new Promise((r) => setTimeout(r, 250));
    const snap = await relay.snapshot('?tankers=true');
    const tanker = snap.tankerReports.find((r) => r.mmsi === '230000099');
    assert.equal(tanker?.source, 'aisstream', 'fresher peer fix must not be overwritten by stale or untimestamped replay');
    assert.equal(tanker?.lat, 26.5);
  });
});
