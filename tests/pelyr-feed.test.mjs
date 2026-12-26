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
  test('a position becomes an aisstream.io PositionReport', () => {
    assert.deepEqual(createPelyrTranslator()(position()), {
      MessageType: 'PositionReport',
      MetaData: { MMSI: 230123456, ShipName: '', latitude: 60.16, longitude: 24.93 },
      Message: { PositionReport: { Latitude: 60.16, Longitude: 24.93, TrueHeading: 47, Sog: 12.3, Cog: 45.6 } },
    });
  });

  test('missing motion values keep the AIS "not available" value, never 0', () => {
    const { PositionReport } = createPelyrTranslator()(position({ heading: null, sog: null, cog: null })).Message;
    assert.deepEqual(
      [PositionReport.TrueHeading, PositionReport.Sog, PositionReport.Cog],
      [511, 102.3, 360],
    );
    const stopped = createPelyrTranslator()(position({ heading: 0, sog: 0, cog: 0 })).Message.PositionReport;
    assert.deepEqual([stopped.TrueHeading, stopped.Sog, stopped.Cog], [0, 0, 0]);
  });

  test('static data carries the ship type and names later positions', () => {
    const translate = createPelyrTranslator();
    assert.deepEqual(translate(staticFrame()).Message.ShipStaticData, {
      UserID: 230123456, Type: 80, Name: 'EXAMPLE TRADER',
    });
    assert.equal(translate(position()).MetaData.ShipName, 'EXAMPLE TRADER');
    translate(staticFrame({ shipname: null }));
    assert.equal(translate(position()).MetaData.ShipName, 'EXAMPLE TRADER', 'a nameless frame keeps the known name');
  });

  test('the name store is bounded', () => {
    const translate = createPelyrTranslator({ maxNames: 1 });
    translate(staticFrame());
    translate(staticFrame({ mmsi: 230999999, shipname: 'SECOND' }));
    assert.equal(translate(position()).MetaData.ShipName, '');
    assert.equal(translate(position({ mmsi: 230999999 })).MetaData.ShipName, 'SECOND');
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
