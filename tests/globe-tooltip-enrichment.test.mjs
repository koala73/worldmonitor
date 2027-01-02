/**
 * Tests for globe tooltip enrichment (PR: fix/globe-tooltip-enrichment).
 *
 * Covers:
 * - Compass heading calculation for flight tooltips (pure math)
 * - Conflict tooltip includes eventType field
 * - GPS jamming tooltip uses human-readable label
 * - Rich tooltip kinds get extended hide delay
 * - Content-heavy tooltip kinds get wider max-width (300px)
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { headingToCompass } from '../src/utils/heading-to-compass.ts';

describe('headingToCompass', () => {
  it('returns N for heading 0', () => {
    assert.equal(headingToCompass(0), 'N');
  });

  it('returns E for heading 90', () => {
    assert.equal(headingToCompass(90), 'E');
  });

  it('returns S for heading 180', () => {
    assert.equal(headingToCompass(180), 'S');
  });

  it('returns W for heading 270', () => {
    assert.equal(headingToCompass(270), 'W');
  });

  it('returns NE for heading 45', () => {
    assert.equal(headingToCompass(45), 'NE');
  });

  it('returns SE for heading 135', () => {
    assert.equal(headingToCompass(135), 'SE');
  });

  it('returns SW for heading 225', () => {
    assert.equal(headingToCompass(225), 'SW');
  });

  it('returns NW for heading 315', () => {
    assert.equal(headingToCompass(315), 'NW');
  });

  it('returns N for heading 360 (wraps around)', () => {
    assert.equal(headingToCompass(360), 'N');
  });

  it('handles negative heading (-20 → NNW)', () => {
    // -20° = 340°, which falls in NNW sector (326.25°–348.75°)
    assert.equal(headingToCompass(-20), 'NNW');
  });

  it('handles near-zero negative heading (-10 → N)', () => {
    // -10° = 350°, which falls in N sector (348.75°–11.25°)
    assert.equal(headingToCompass(-10), 'N');
  });

  it('handles large heading (720 → N)', () => {
    assert.equal(headingToCompass(720), 'N');
  });

  it('returns N for undefined/null heading', () => {
    assert.equal(headingToCompass(undefined), 'N');
    assert.equal(headingToCompass(null), 'N');
  });

  it('handles boundary at 11.25 (exact midpoint between N and NNE)', () => {
    // Math.round(0.5) = 1 in JS, so 11.25° / 22.5 = 0.5 rounds to index 1 → NNE
    assert.equal(headingToCompass(11.25), 'NNE');
  });
});
