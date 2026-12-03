import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { headerClockFormatter } from '../src/utils/header-clock.ts';

const at = new Date(Date.UTC(2026, 11, 3, 9, 5, 7));

describe('header clock', () => {
  it('keeps the existing English UTC string', () => {
    assert.equal(headerClockFormatter('en', 'en-US')(at), 'Thu, 03 Dec 2026 09:05:07 UTC');
  });

  it('writes the weekday and month in the reader language, in UTC', () => {
    const fr = headerClockFormatter('fr', 'fr')(at);
    assert.match(fr, /jeu\./);
    assert.match(fr, /déc\./);
    assert.match(fr, /09:05:07 UTC$/);
    const tr = headerClockFormatter('tr', 'tr-TR')(at);
    assert.match(tr, /Per/);
    assert.match(tr, /Ara/);
    assert.doesNotMatch(tr, /Thu|Dec/);
  });

  it('falls back to English for an invalid locale tag', () => {
    assert.equal(headerClockFormatter('xx', 'not a locale!')(at), 'Thu, 03 Dec 2026 09:05:07 UTC');
  });
});
