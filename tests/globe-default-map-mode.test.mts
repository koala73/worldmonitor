import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_MAP_MODE, STORAGE_KEYS } from '../src/config/variants/base';
import {
  getStoredMapModePreference,
  normalizeMapModePreference,
} from '../src/services/map-mode-preference';

describe('default map mode', () => {
  it('defaults fresh sessions to the new 2D map preference at runtime', () => {
    const seen: Array<{ key: string; fallback: string }> = [];
    const load = <T>(key: string, fallback: T): T => {
      seen.push({ key, fallback: String(fallback) });
      return fallback;
    };

    assert.equal(DEFAULT_MAP_MODE, 'flat');
    assert.equal(getStoredMapModePreference(load), 'flat');
    assert.deepEqual(seen, [{ key: STORAGE_KEYS.mapMode, fallback: 'flat' }]);
  });

  it('preserves an explicit globe preference but normalizes unknown values to the new 2D map', () => {
    const loadValue = (value: string) => <T>(_key: string, _fallback: T): T => value as T;

    assert.equal(normalizeMapModePreference('flat'), 'flat');
    assert.equal(normalizeMapModePreference('globe'), 'globe');
    assert.equal(normalizeMapModePreference('legacy-2d'), 'flat');
    assert.equal(getStoredMapModePreference(loadValue('flat')), 'flat');
    assert.equal(getStoredMapModePreference(loadValue('globe')), 'globe');
  });
});
