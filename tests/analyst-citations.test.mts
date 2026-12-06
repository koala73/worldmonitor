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

  it('treats fences inside blockquotes and list items as code', () => {
    const quoted = 'Rose.[2]\n\n> ```\n> arr[1]\n> ```\n\nEnd.[3]';
    assert.deepEqual([...citedNumbers(quoted)], [2, 3]);
    assert.equal(stripCitationMarkers(quoted), 'Rose.\n\n> ```\n> arr[1]\n> ```\n\nEnd.');
    const listed = '- Point.[2]\n  ```\n  arr[1]\n  ```\n- Next.[4]';
    assert.deepEqual([...citedNumbers(listed)], [2, 4]);
  });

  it('an indented fence is indented code, so prose after the blank line still cites', () => {
    const text = '    ```\n    arr[1]\n\nFact.[2]';
    assert.deepEqual([...citedNumbers(text)], [2]);
    assert.equal(stripCitationMarkers(text), '    ```\n    arr[1]\n\nFact.');
  });

  it('a quoted fence line does not close a top-level fence', () => {
    const text = '```text\n> ```\narr[1]\n```\nClaim.[2]';
    assert.deepEqual([...citedNumbers(text)], [2]);
    assert.equal(stripCitationMarkers(text), '```text\n> ```\narr[1]\n```\nClaim.');
  });

  it('a marker never spans an emphasis boundary, as the rendered text never does', () => {
    const text = '**[1** , 2] and Fact.[2]';
    assert.deepEqual([...citedNumbers(text)], [2]);
    assert.equal(stripCitationMarkers(text), '**[1** , 2] and Fact.');
  });

  it('a table cell marker counts, an inline link label does not', () => {
    const table = '| Fact | Source |\n|---|---|\n| Rose | [3] |';
    assert.deepEqual([...citedNumbers(table)], [3]);
    assert.equal(stripCitationMarkers('See [1](https://example.com) and fact.[2]'), 'See [1](https://example.com) and fact.');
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

  it('trimPartialCitationMarker holds back a long grouped marker', () => {
    assert.equal(trimPartialCitationMarker('Summary.[1, 2, 3, 4, 5, 6, 7'), 'Summary.');
    assert.equal(trimPartialCitationMarker('Summary.[12, 13, 14, 15, 16, 17, 18, '), 'Summary.');
  });

  it('trimPartialCitationMarker never cuts code', () => {
    assert.equal(trimPartialCitationMarker('See:\n\n```\nvalues[1'), 'See:\n\n```\nvalues[1');
    assert.equal(trimPartialCitationMarker('Inline `arr[1'), 'Inline `arr[1');
    assert.equal(trimPartialCitationMarker('Done `x` then.[1'), 'Done `x` then.');
    assert.equal(trimPartialCitationMarker('```\ncode\n```\nRose.[2'), '```\ncode\n```\nRose.');
  });

  it('the CITATION_MARKER_RE scan stays linear on hostile text', () => {
    const hostile = `[1${' , 1'.repeat(400)}x`.repeat(20);
    const started = performance.now();
    citedNumbers(hostile);
    stripCitationMarkers(hostile);
    assert.ok(performance.now() - started < 100);
  });

  it('trimPartialCitationMarker stays linear on hostile text (it runs on every streaming frame)', () => {
    const hostile = `[${', '.repeat(40)}x`;
    const started = performance.now();
    for (let i = 0; i < 50; i += 1) trimPartialCitationMarker(hostile);
    assert.ok(performance.now() - started < 50, 'catastrophic backtracking');
  });
});
