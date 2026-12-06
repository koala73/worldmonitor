/**
 * #11947: a compare date reads as clear only when the point is clear. Whole-scene cloud says nothing
 * about the point: at Stromboli on 29 Nov 2026 the scene was 4.9% cloud with cloud over the island,
 * and on 19 Nov it was 58% cloud with the island clear.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { pickEventPair } from '../src/services/orbital/event-imagery.ts';
import type { MatchedAcquisition } from '../src/services/orbital/match.ts';
import { defaultCompareScene, isClearScene, searchSceneHistory, type DatedScene } from '../src/services/orbital/scene-history.ts';
import { ARCHIVE_RESPONSES, FIXTURE_NOW, fakeArchiveFetch } from './helpers/orbital-archive-fetch.mts';

const DAY = 86_400_000;
const dubai = ARCHIVE_RESPONSES.points.dubai;
let nextLat = 0;
/** A point of its own per test, so the tab-wide history cache never answers from an earlier test. */
const freshPoint = () => ({ lat: dubai.lat + (++nextLat) * 1e-6, lon: dubai.lon });
const pointReads = (requests: Array<{ url: string }>) => requests.filter(({ url }) => url.includes('/item/statistics')).length;

describe('compare history reads cloud at the point', () => {
  it('classifies every optical scene at the point', async () => {
    const cloudy = fakeArchiveFetch(dubai, { scl: 9 });
    const history = await searchSceneHistory(freshPoint(), 'sentinel-2', FIXTURE_NOW, { fetch: cloudy.fetch });
    assert.equal(history.status, 'ok');
    const scenes = history.status === 'ok' ? history.scenes : [];
    assert.ok(scenes.length > 0);
    assert.deepEqual(scenes.map((scene) => scene.condition), scenes.map(() => 'cloud'), 'SCL 9 is high-probability cloud');
    assert.equal(pointReads(cloudy.requests), scenes.length, 'one point read per scene');

    const clear = await searchSceneHistory(freshPoint(), 'sentinel-2', FIXTURE_NOW, { fetch: fakeArchiveFetch(dubai, { scl: 4 }).fetch });
    assert.ok(clear.status === 'ok' && clear.scenes.length > 0 && clear.scenes.every((scene) => scene.condition === 'clear'));
  });

  it('reads no point for radar', async () => {
    const { fetch, requests } = fakeArchiveFetch(dubai);
    const history = await searchSceneHistory(freshPoint(), 'sentinel-1', FIXTURE_NOW, { fetch });
    assert.ok(history.status === 'ok' && history.scenes.length > 0 && history.scenes.every((scene) => scene.condition === 'not-applicable'));
    assert.equal(pointReads(requests), 0);
  });

  it('keeps the scenes unchecked when a point read fails, and does not keep that answer', async () => {
    const point = freshPoint();
    const { fetch, requests } = fakeArchiveFetch(dubai, { failingPaths: ['/item/statistics'] });
    const history = await searchSceneHistory(point, 'sentinel-2', FIXTURE_NOW, { fetch });
    assert.equal(history.status, 'ok');
    assert.ok(history.status === 'ok' && history.scenes.length > 0 && history.scenes.every((scene) => scene.condition === 'unknown'));
    const firstReads = pointReads(requests);
    await searchSceneHistory(point, 'sentinel-2', FIXTURE_NOW, { fetch });
    assert.equal(pointReads(requests), 2 * firstReads, 'the next viewer reads the points again instead of reusing unchecked ones');
  });
});

describe('clear means clear at the point', () => {
  const dated = (key: string, daysAgo: number, cloudCoverPct: number | null, condition: DatedScene['condition']): DatedScene =>
    ({ key, timeMs: FIXTURE_NOW - daysAgo * DAY, cloudCoverPct, cloudApplies: true, condition, imageUrl: null });

  it('judges by the point when it was read, else by the scene-wide cloud', () => {
    assert.equal(isClearScene(dated('a', 0, 4.9, 'cloud')), false);
    assert.equal(isClearScene(dated('b', 0, 5.5, 'cloud-shadow')), false);
    assert.equal(isClearScene(dated('c', 0, 58, 'clear')), true);
    assert.equal(isClearScene(dated('d', 0, 12, 'unknown')), true);
    assert.equal(isClearScene(dated('e', 0, 45, 'unknown')), false);
    assert.equal(isClearScene(dated('f', 0, null, 'unknown')), false);
    assert.equal(isClearScene({ ...dated('g', 0, null, 'not-applicable'), cloudApplies: false }), true);
  });

  it('skips a scene cloudy at the point when picking the default compare date', () => {
    const selected = dated('dec-02', 0, 0, 'clear');
    const cloudyAtPoint = dated('oct-30', 33, 13.6, 'cloud');
    const clearAtPoint = dated('oct-28', 35, 0.5, 'clear');
    assert.equal(defaultCompareScene(selected, [cloudyAtPoint, clearAtPoint])?.key, 'oct-28');
  });

  it('pairs an event only with scenes clear at the point', () => {
    const acquisition = (key: string, daysAgo: number, cloudCoverPct: number, condition: MatchedAcquisition['condition']): MatchedAcquisition => {
      const startMs = FIXTURE_NOW - daysAgo * DAY;
      return {
        key, profileId: 'sentinel-2', platform: 'sentinel-2a', orbit: 1, startMs, endMs: startMs + 5_000, items: [], pass: null, condition, cloudCoverPct,
        sunElevationDeg: 40, resolutionM: 10, imageUrl: `https://planetarycomputer.microsoft.com/api/data/v1/item/bbox/15.19,38.77,15.23,38.81.png?collection=sentinel-2-l2a&item=${key}`,
      };
    };
    const pair = pickEventPair(FIXTURE_NOW - 20 * DAY, [
      acquisition('before-cloudy', 22, 3, 'cloud'), acquisition('before-clear', 25, 40, 'clear'),
      acquisition('after-shadow', 18, 2, 'cloud-shadow'), acquisition('after-clear', 15, 9, 'clear'),
    ]);
    assert.equal(pair.before?.key, 'before-clear');
    assert.equal(pair.after?.key, 'after-clear');
  });
});
