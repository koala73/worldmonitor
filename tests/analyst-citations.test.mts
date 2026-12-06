import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  citedNumbers,
  parseCitations,
  safeCitationUrl,
  stripCitationMarkers,
  trimPartialCitationMarker,
} from '../shared/analyst-citations.ts';

// #11958: the WM Analyst's [n] citations. Only these helpers decide which
// URL may become an href, so each rejection is pinned here.

describe('safeCitationUrl', () => {
  it('keeps http and https URLs, re-serialised', () => {
    assert.equal(safeCitationUrl('https://www.reuters.com/world/a'), 'https://www.reuters.com/world/a');
    assert.equal(safeCitationUrl('  http://example.org/path?q=1  '), 'http://example.org/path?q=1');
    assert.equal(safeCitationUrl('https://example.org/"><script>'), 'https://example.org/%22%3E%3Cscript%3E');
  });

  it('rejects every other scheme, credentials, junk and oversize input', () => {
    for (const bad of [
      'javascript:alert(1)',
      'JavaScript:alert(1)',
      ' javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      'ftp://example.org/a',
      '//example.org/a',
      '/relative/path',
      'https://user:pass@example.org/',
      'not a url',
      '',
      `https://example.org/${'a'.repeat(2100)}`,
      42,
      null,
      undefined,
      { href: 'https://example.org' },
    ]) {
      assert.equal(safeCitationUrl(bad), null, `must reject ${String(bad).slice(0, 40)}`);
    }
  });
});

describe('parseCitations', () => {
  it('accepts a well-formed list and drops optional fields that are not usable', () => {
    assert.deepEqual(parseCitations([
      { n: 1, title: ' Taiwan  chip\nexports climb ', url: 'https://a.example/1', source: 'Reuters', publishedAt: 1_780_000_000_000 },
      { n: 2, title: 'Brazil holds rates', url: 'http://b.example/2', source: 42, publishedAt: 'yesterday' },
    ]), [
      { n: 1, title: 'Taiwan chip exports climb', url: 'https://a.example/1', source: 'Reuters', publishedAt: 1_780_000_000_000 },
      { n: 2, title: 'Brazil holds rates', url: 'http://b.example/2' },
    ]);
  });

  it('drops entries with an unsafe URL, a bad number, no title, or a duplicate number', () => {
    assert.deepEqual(parseCitations([
      { n: 1, title: 'Script', url: 'javascript:alert(1)' },
      { n: 2, title: 'Data', url: 'data:text/html,x' },
      { n: 0, title: 'Zero', url: 'https://a.example/0' },
      { n: 1.5, title: 'Fraction', url: 'https://a.example/1' },
      { n: '3', title: 'String number', url: 'https://a.example/3' },
      { n: 4, title: '', url: 'https://a.example/4' },
      { n: 5, title: 'Kept', url: 'https://a.example/5' },
      { n: 5, title: 'Duplicate', url: 'https://a.example/5b' },
      null,
      'https://a.example/6',
    ]), [{ n: 5, title: 'Kept', url: 'https://a.example/5' }]);
  });

  it('treats anything that is not an array as no citations', () => {
    for (const raw of [undefined, null, {}, 'x', 3, { 0: { n: 1 } }]) {
      assert.deepEqual(parseCitations(raw), []);
    }
  });
});

describe('citation markers', () => {
  it('citedNumbers reads single and grouped markers', () => {
    assert.deepEqual([...citedNumbers('Rose.[1] Fell [2][3]. Both [1, 4].')], [1, 2, 3, 4]);
    assert.deepEqual([...citedNumbers('No markers [a] or [100] here.')], []);
  });

  it('citedNumbers and stripCitationMarkers leave code alone, as the rendered answer does', () => {
    const text = 'Rose.[2] Inline `arr[1]` and:\n\n```\nvalues[3] = 2\n```\n\n~~~\nx[4]\n~~~\nEnd [5].';
    assert.deepEqual([...citedNumbers(text)], [2, 5]);
    assert.equal(stripCitationMarkers(text), 'Rose. Inline `arr[1]` and:\n\n```\nvalues[3] = 2\n```\n\n~~~\nx[4]\n~~~\nEnd.');
  });

  it('stripCitationMarkers removes markers and the space before them', () => {
    assert.equal(stripCitationMarkers('Exports rose.[1] Controls tightened [2][3]. Both [1, 4].'),
      'Exports rose. Controls tightened. Both.');
  });

  it('trimPartialCitationMarker holds back only an unfinished trailing marker', () => {
    assert.equal(trimPartialCitationMarker('Exports rose.['), 'Exports rose.');
    assert.equal(trimPartialCitationMarker('Exports rose.[1'), 'Exports rose.');
    assert.equal(trimPartialCitationMarker('Exports rose.[1, '), 'Exports rose.');
    assert.equal(trimPartialCitationMarker('Exports rose.[1]'), 'Exports rose.[1]');
    assert.equal(trimPartialCitationMarker('Exports rose [1] and'), 'Exports rose [1] and');
  });

  it('trimPartialCitationMarker stays linear on hostile text (it runs on every streaming frame)', () => {
    const hostile = `[${', '.repeat(40)}x`;
    const started = performance.now();
    for (let i = 0; i < 50; i += 1) trimPartialCitationMarker(hostile);
    assert.ok(performance.now() - started < 50, 'catastrophic backtracking');
  });
});
