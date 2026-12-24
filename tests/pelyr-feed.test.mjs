import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  buildPelyrSubscription,
  createPelyrTranslator,
  pelyrCloseDetail,
  pelyrErrorDetail,
} from '../shared/pelyr-feed.js';

const position = (data) => ({
  type: 'position',
  id: '1-0',
  license: '1',
  data: { mmsi: 230123456, msg_type: 1, lat: 60.16, lon: 24.93, sog: 12.3, cog: 45.6, heading: 47, ...data },
});
const staticFrame = (data) => position({
  msg_type: 5, lat: null, lon: null, sog: null, cog: null, heading: null, shipname: 'EXAMPLE TRADER', shiptype: 80, ...data,
});

describe('pelyr feed adapter', () => {
  test('a position becomes a normalized record stamped with the receive time', () => {
    const rxTs = '2026-12-24T10:00:00.250Z';
    assert.deepEqual(createPelyrTranslator()(position({ rx_ts: rxTs })), {
      kind: 'position',
      record: {
        mmsi: 230123456, imo: null, name: '', lat: 60.16, lon: 24.93, speed: 12.3, course: 45.6, heading: 47,
        shipType: null, draught: null, destination: null, eta: null, ts: Date.parse(rxTs),
      },
    });
  });

  test('missing motion values keep the AIS "not available" value, never 0', () => {
    const motion = (data) => {
      const { record } = createPelyrTranslator()(position(data));
      return [record.heading, record.speed, record.course];
    };
    assert.deepEqual(motion({ heading: null, sog: null, cog: null }), [511, 102.3, 360]);
    assert.deepEqual(motion({ heading: 0, sog: 0, cog: 0 }), [0, 0, 0]);
  });

  test('static data carries identity and voyage fields and names later positions', () => {
    const translate = createPelyrTranslator();
    const { kind, record } = translate(staticFrame({ imo: 9074729, draught: 12.3, destination: 'ROTTERDAM', eta: '12-31T08:30' }));
    assert.equal(kind, 'static');
    assert.deepEqual(
      [record.mmsi, record.imo, record.name, record.shipType, record.draught, record.destination, record.eta],
      [230123456, 9074729, 'EXAMPLE TRADER', 80, 12.3, 'ROTTERDAM', '12-31T08:30'],
    );
    assert.equal(translate(position()).record.name, 'EXAMPLE TRADER');
    translate(staticFrame({ shipname: null }));
    assert.equal(translate(position()).record.name, 'EXAMPLE TRADER', 'a nameless frame keeps the known name');
  });

  test('the name store is bounded', () => {
    const translate = createPelyrTranslator({ maxNames: 1 });
    translate(staticFrame());
    translate(staticFrame({ mmsi: 230999999, shipname: 'SECOND' }));
    assert.equal(translate(position()).record.name, '');
    assert.equal(translate(position({ mmsi: 230999999 })).record.name, 'SECOND');
  });

  test('frames that are not Class A ship reports are ignored', () => {
    const translate = createPelyrTranslator();
    for (const frame of [
      null, {}, { type: 'heartbeat', sent: 1 }, position({ msg_type: 18 }), position({ msg_type: 21 }),
      position({ lat: null }), position({ mmsi: null }),
    ]) assert.equal(translate(frame), null);
  });

  test('the worldwide subscription has no box and asks for static data', () => {
    assert.deepEqual(buildPelyrSubscription(), {
      type: 'subscribe', id: 'world', msg_types: [1, 2, 3, 5], fields: 'full', include_positionless: true,
    });
    const bbox = [{ west: 1, south: 2, east: 3, north: 4 }];
    assert.deepEqual(buildPelyrSubscription(bbox).bbox, bbox);
  });

  test('refusals only the account can fix are told apart from transient errors', () => {
    assert.equal(pelyrErrorDetail({ code: 'bbox_limit_reached', message: 'worldwide' }).statusCode, 403);
    assert.equal(pelyrErrorDetail({ code: 'key_revoked' }).statusCode, 403);
    assert.equal(pelyrErrorDetail({ code: 'too_many_connections' }).statusCode, 0);
    assert.equal(pelyrCloseDetail(4011).statusCode, 403);
    assert.equal(pelyrCloseDetail(4005).statusCode, 0);
  });

  test('a redeploy close waits 5 to 30 seconds', () => {
    assert.equal(pelyrCloseDetail(4012, () => 0).reconnectAfterMs, 5_000);
    assert.ok(pelyrCloseDetail(4012, () => 0.999).reconnectAfterMs < 30_000);
    assert.equal(pelyrCloseDetail(1006).reconnectAfterMs, null);
  });
});
