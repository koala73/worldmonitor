import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  CITATION_MARKER_RE,
  neutralizeCitationMarkers,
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

  it('applies the length limit to the serialized URL, the same on server and client', () => {
    // 700 spaces serialize to 2100 characters of %20: under the limit raw, over it serialized.
    const raw = `https://example.org/${' '.repeat(700)}x`;
    assert.ok(raw.length < 2048);
    assert.equal(safeCitationUrl(raw), null);
    const ok = safeCitationUrl(`https://example.org/${'a'.repeat(2000)}`);
    assert.ok(ok);
    assert.equal(safeCitationUrl(ok), ok, 'a URL the server sends passes the client check unchanged');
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

  it('drops bidi override and isolate controls from titles and sources', () => {
    assert.deepEqual(parseCitations([
      { n: 1, title: 'Safe\u202Etxt.exe\u202C title', url: 'https://a.example/1', source: '\u2066Wire\u2069' },
    ]), [{ n: 1, title: 'Safe txt.exe title', url: 'https://a.example/1', source: 'Wire' }]);
  });

  it('treats anything that is not an array as no citations', () => {
    for (const raw of [undefined, null, {}, 'x', 3, { 0: { n: 1 } }]) {
      assert.deepEqual(parseCitations(raw), []);
    }
  });
});

describe('citation markers', () => {
  it('CITATION_MARKER_RE matches one number per marker, never a bracketed list or range', () => {
    const found = (text: string) => [...text.matchAll(CITATION_MARKER_RE)].map((m) => m[0]);
    assert.deepEqual(found('Rose.[1] Fell [2][3]. Range [80, 90], CI [1, 3], [100], [a].'), ['[1]', '[2]', '[3]']);
  });

  it('stripCitationMarkers removes markers and the space before them, and leaves figures', () => {
    assert.equal(stripCitationMarkers('Exports rose.[1] Controls tightened [2][3]. Range [80, 90].'),
      'Exports rose. Controls tightened. Range [80, 90].');
  });

  it('stripCitationMarkers strips everywhere the panel could link a marker, and more', () => {
    // HTML blocks and escaped brackets render as linkable text; code is stripped too,
    // so no marker the panel linked can survive into the next turn.
    assert.equal(stripCitationMarkers('<div>[1]</div>\n\nFact.[2]'), '<div></div>\n\nFact.');
    assert.equal(stripCitationMarkers('<div>\n[2]\n</div>\n\nFact.[3]'), '<div>\n\n</div>\n\nFact.');
    assert.equal(stripCitationMarkers('\\[1\\] foo Fact.[2]'), ' foo Fact.');
    assert.equal(stripCitationMarkers('`fn[1](x)` Claim.[2]'), '`fn(x)` Claim.');
    assert.equal(stripCitationMarkers('`callbacks[1](x)` Claim.[2]'), '`callbacks(x)` Claim.');
    assert.equal(stripCitationMarkers('See [1](https://example.com) and fact.[2]'), 'See(https://example.com) and fact.');
    assert.equal(stripCitationMarkers('Rose.[2]\n\n```\nvalues[3] = 2\n```'), 'Rose.\n\n```\nvalues = 2\n```');
  });

  it('neutralizeCitationMarkers turns marker-shaped feed text into parentheses', () => {
    assert.equal(neutralizeCitationMarkers('Officials say [1] [2] ceasefire holds'), 'Officials say (1) (2) ceasefire holds');
    assert.equal(neutralizeCitationMarkers('Escaped \\[3\\] too'), 'Escaped (3) too');
    assert.equal(neutralizeCitationMarkers('Range [80, 90] and [100] stay'), 'Range [80, 90] and [100] stay');
  });

  it('trimPartialCitationMarker holds back only an unfinished trailing marker', () => {
    assert.equal(trimPartialCitationMarker('Exports rose.['), 'Exports rose.');
    assert.equal(trimPartialCitationMarker('Exports rose.[1'), 'Exports rose.');
    assert.equal(trimPartialCitationMarker('Exports rose.[12'), 'Exports rose.');
    assert.equal(trimPartialCitationMarker('Exports rose.\\[1'), 'Exports rose.');
    assert.equal(trimPartialCitationMarker('Exports rose.[1]'), 'Exports rose.[1]');
    assert.equal(trimPartialCitationMarker('Exports rose [1] and'), 'Exports rose [1] and');
    assert.equal(trimPartialCitationMarker('A range [80, 9'), 'A range [80, 9', 'a list is a figure, never a marker');
    assert.equal(trimPartialCitationMarker('Year [202'), 'Year [202', 'three digits can never become a marker');
  });

  it('trimPartialCitationMarker never cuts code', () => {
    assert.equal(trimPartialCitationMarker('See:\n\n```\nvalues[1'), 'See:\n\n```\nvalues[1');
    assert.equal(trimPartialCitationMarker('See:\n\n~~~\nvalues[1'), 'See:\n\n~~~\nvalues[1');
    assert.equal(trimPartialCitationMarker('Quote:\n\n> ```\n> arr[1'), 'Quote:\n\n> ```\n> arr[1');
    assert.equal(trimPartialCitationMarker('- item\n  ```\n  arr[1'), '- item\n  ```\n  arr[1');
    assert.equal(trimPartialCitationMarker('Inline `arr[1'), 'Inline `arr[1');
    assert.equal(trimPartialCitationMarker('Inline ``arr[1'), 'Inline ``arr[1');
    assert.equal(trimPartialCitationMarker('Done `x` then.[1'), 'Done `x` then.');
    assert.equal(trimPartialCitationMarker('```\ncode\n```\nRose.[2'), '```\ncode\n```\nRose.');
  });

  it('trimPartialCitationMarker closes a fence only with the delimiter that opened it', () => {
    // Backticks inside an open tilde fence are code content, not a closing fence.
    assert.equal(trimPartialCitationMarker('~~~\n```\nvalues[1'), '~~~\n```\nvalues[1');
    // A shorter run does not close a longer fence.
    assert.equal(trimPartialCitationMarker('````\n```\nvalues[1'), '````\n```\nvalues[1');
    // A run with an info string is not a closer.
    assert.equal(trimPartialCitationMarker('```\n```js\nvalues[1'), '```\n```js\nvalues[1');
    // A matching closer ends the block, so prose after it is trimmed.
    assert.equal(trimPartialCitationMarker('~~~\n```\n~~~\nRose.[1'), '~~~\n```\n~~~\nRose.');
    assert.equal(trimPartialCitationMarker('````\ncode\n`````\nRose.[1'), '````\ncode\n`````\nRose.');
  });

  it('trimPartialCitationMarker does not read indented code as a fence', () => {
    assert.equal(trimPartialCitationMarker('    ```\n    example\n\nClaim.[1'), '    ```\n    example\n\nClaim.');
    assert.equal(trimPartialCitationMarker('Text\n\n    ~~~\nClaim.[1'), 'Text\n\n    ~~~\nClaim.');
    // Inside a list item, the fence is indented to the item's content and still counts.
    assert.equal(trimPartialCitationMarker('1.  item\n    ```\n    arr[1'), '1.  item\n    ```\n    arr[1');
    assert.equal(trimPartialCitationMarker('- item\n\n  ```\n  arr[1'), '- item\n\n  ```\n  arr[1');
  });

  // Catastrophic backtracking would hang these; the timeout turns a hang into a failure
  // without pinning a wall-clock budget that a slow CI shard could miss.
  it('stripCitationMarkers and neutralizeCitationMarkers stay linear on hostile text', { timeout: 5000 }, () => {
    const hostile = `${' '.repeat(50_000)}[1${' , 1'.repeat(400)}x\\[`.repeat(20);
    assert.ok(stripCitationMarkers(hostile).length > 0);
    assert.ok(neutralizeCitationMarkers(hostile).length > 0);
  });

  it('trimPartialCitationMarker stays linear on hostile text (it runs on every streaming frame)', { timeout: 5000 }, () => {
    const hostile = `${'```\n'.repeat(20_000)}${' '.repeat(50_000)}> - ${' '.repeat(50_000)}[1`;
    for (let i = 0; i < 20; i += 1) trimPartialCitationMarker(hostile);
    const quotes = `${'>'.repeat(200_000)}\n${'> '.repeat(100_000)}\nRose.[1`;
    assert.equal(trimPartialCitationMarker(quotes), quotes.slice(0, -2));
  });
});
