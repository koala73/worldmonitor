import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import * as canonical from '../shared/orbital/pass-geometry.js';
import * as mirror from '../scripts/shared/orbital/pass-geometry.js';
import { matchSensorProfile as matchCanonical } from '../shared/orbital/sensor-profiles.js';
import { matchSensorProfile as matchMirror } from '../scripts/shared/orbital/sensor-profiles.js';
import { decidePassTier as tierCanonical } from '../shared/orbital/tiers.js';
import { decidePassTier as tierMirror } from '../scripts/shared/orbital/tiers.js';

const CANONICAL_DIR = new URL('../shared/orbital/', import.meta.url);
const MIRROR_DIR = new URL('../scripts/shared/orbital/', import.meta.url);

const CLIENT_ONLY_ORBITAL_FILES = new Set(['image-credit.js']);

describe('scripts/shared/orbital canonical modules', () => {
  it('shared/orbital runtime JS files delegate to scripts/shared/orbital without duplication', () => {
    const files = readdirSync(CANONICAL_DIR)
      .filter((file) => file.endsWith('.js') && !CLIENT_ONLY_ORBITAL_FILES.has(file))
      .sort();
    assert.deepEqual(readdirSync(MIRROR_DIR).sort(), files, 'scripts/shared/orbital/ should hold every shared runtime orbital .js module');
    for (const file of files) {
      const wrapper = readFileSync(new URL(file, CANONICAL_DIR), 'utf8').trim();
      const target = `../../scripts/shared/orbital/${file}`;
      const escapedTarget = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const forwardingPattern = new RegExp(
        `^(?:export\\s+\\*\\s+from\\s+['"]${escapedTarget}['"]|export\\s+\\{[\\w\\s,]+\\}\\s+from\\s+['"]${escapedTarget}['"]);?$`,
      );
      assert.match(
        wrapper,
        forwardingPattern,
        `shared/orbital/${file} must contain only a forwarding re-export from ${target}`,
      );
    }
  });

  it('produces identical passes and tiers for the same golden fixture', () => {
    const { records } = JSON.parse(readFileSync(new URL('./fixtures/orbital/celestrak-gp-2026-11-13.json', import.meta.url), 'utf8'));
    const now = Date.parse('2026-11-13T12:00:00Z');
    const point = { lat: 48.85, lon: 2.35 };
    const window = { start: now - 7 * 86_400_000, end: now + 3 * 86_400_000 };
    const run = (geometry, match, decide) => records.map((omm) => {
      const elements = geometry.parseOrbitElements(omm);
      const profile = match(elements.noradId, elements.name);
      const result = geometry.findPasses({ elements, profile, point, window, now });
      return { ...result, tiers: result.passes.map((pass) => decide(pass, profile, { status: 'unanswered' }, now)) };
    });
    const fromCanonical = run(canonical, matchCanonical, tierCanonical);
    assert.ok(fromCanonical.some((result) => result.passes.length > 0));
    assert.deepEqual(run(mirror, matchMirror, tierMirror), fromCanonical);
  });
});
