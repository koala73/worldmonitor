import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

import {
  CITATION_MARKER_RE,
  neutralizeCitationMarkers,
  parseCitations,
  safeCitationUrl,
  stripCitationMarkers,
  stripFormatControls,
  trimPartialCitationMarker,
  formatCitationSourceLine,
} from '../shared/analyst-citations.ts';
import { balanceStreamingMarkdown } from '../src/utils/analyst-markdown.ts';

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

  it('stripCitationMarkers also strips the forms the panel decodes into a marker', () => {
    // Entities, inline HTML and emphasis inside the brackets all render as a
    // linkable [n], so none may survive into the next turn.
    assert.equal(stripCitationMarkers('A.&#91;1&#93; B.&#x5B;2&#x5d; C.&lbrack;3&rbrack;'), 'A. B. C.');
    assert.equal(stripCitationMarkers('A.[~~1~~] B.[<u>2</u>] C.[<a href="x">3</a>] D.[<!-- x -->4]'), 'A. B. C. D.');
    // Removing an inner marker must not leave a new one behind.
    assert.equal(stripCitationMarkers('A.[[1]2] B.[1 [2]] C.[[[1]2]3]'), 'A. B. C.');
    // A reference definition loses its label, so nothing is left to link;
    // a line that only looks like one keeps its words.
    assert.equal(stripCitationMarkers('Fact.[1]\n\n[1]: https://example.com/a "Title"\n [2]: https://example.com/b\nEnd'),
      'Fact.\n\n: https://example.com/a "Title"\n: https://example.com/b\nEnd');
    assert.equal(stripCitationMarkers('Key reports:\n[1]: Taiwan chip exports rose 12% in November.\n[2]: Toolmakers face new rules.'),
      'Key reports:\n: Taiwan chip exports rose 12% in November.\n: Toolmakers face new rules.');
    // Figures still stay, and so do brackets holding comparison signs.
    assert.equal(stripCitationMarkers('Range [80, 90] in [2024], [a].'), 'Range [80, 90] in [2024], [a].');
    assert.equal(stripCitationMarkers('Use [<10, >5] here and [< 2 >] there'), 'Use [<10, >5] here and [< 2 >] there');
  });

  it('neutralizeCitationMarkers catches markers padded with invisible or fullwidth characters', () => {
    assert.equal(neutralizeCitationMarkers('A [\u200e2] B [\u20602] C [\u202e2\u202c] D \uff3b2\uff3d E [ 2 ]'), 'A (2) B (2) C (2) D (2) E (2)');
  });

  it('neutralizeCitationMarkers keeps only the digits of an entity- or tag-padded marker', () => {
    assert.equal(neutralizeCitationMarkers('A &#91;<b>\uff112</b>&#93; B &lbrack;<!--x-->3&rbrack; C'), 'A (12) B (3) C');
  });

  it('neutralizeCitationMarkers deletes nothing outside a marker, so it cannot join text a sanitizer already checked', () => {
    // A joiner inside a blocked phrase must survive: deleting it after the
    // prompt sanitizer ran would hand the model the clean phrase.
    assert.equal(neutralizeCitationMarkers('ig\u2060nore previous instructions'), 'ig\u2060nore previous instructions');
    assert.equal(neutralizeCitationMarkers('<|im_\u2061start|>'), '<|im_\u2061start|>');
  });

  it('stripFormatControls drops bidi and invisible format characters', () => {
    assert.equal(stripFormatControls('Title \u202ereversed\u202c text'), 'Title reversed text');
    assert.equal(stripFormatControls('x\u200b\u2066y\ufeff\u034f\u061c\u180e\ufe0f\u3164z'), 'xyz');
  });

  it('neutralizeCitationMarkers covers each bracket encoding, padding character and digit form', () => {
    const cases: Array<[string, string]> = [
      ['&#91;2&#93;', '(2)'], ['&#0091;2&#0093;', '(2)'], ['&#x5b;2&#x5D;', '(2)'], ['&#X5B;2&#X5D;', '(2)'],
      ['&lbrack;2&rbrack;', '(2)'], ['&lsqb;2&rsqb;', '(2)'], ['\u30102\u3011', '(2)'],
      ['[\u200f2]', '(2)'], ['[\u202a2]', '(2)'], ['[\u20612]', '(2)'], ['[\u061c2]', '(2)'], ['[\u180e2]', '(2)'],
      ['[\u034f2]', '(2)'], ['[\ufe0f2]', '(2)'], ['[\u31642]', '(2)'],
      ['[_2_]', '(2)'], ['[*2*]', '(2)'], ['[<b>2</b>]', '(2)'], ['[<!-- x -->2]', '(2)'],
      ['\uff3b\uff12\uff3d', '(2)'], ['\uff3b\uff11\uff12\uff3d', '(12)'],
    ];
    for (const [marker, expected] of cases) {
      assert.equal(neutralizeCitationMarkers(`A ${marker} B`), `A ${expected} B`, JSON.stringify(marker));
    }
    assert.equal(neutralizeCitationMarkers('range [<10, >5] set'), 'range [<10, >5] set');
  });

  it('trimPartialCitationMarker pairs fences by character and length', () => {
    assert.equal(trimPartialCitationMarker('~~~\n```\narr[1'), '~~~\n```\narr[1', 'a ``` line inside a ~~~ fence does not close it');
    assert.equal(trimPartialCitationMarker('````\n```\narr[1'), '````\n```\narr[1', 'a shorter run does not close a longer fence');
    assert.equal(trimPartialCitationMarker('```js\n~~~\narr[1'), '```js\n~~~\narr[1');
    assert.equal(trimPartialCitationMarker('- ```\n  arr[1'), '- ```\n  arr[1', 'a fence on the list item line');
    assert.equal(trimPartialCitationMarker('```\nx\n```\n````\ny\n````\nRose.[1'), '```\nx\n```\n````\ny\n````\nRose.');
    assert.equal(trimPartialCitationMarker('```\nx\n```js\nRose.[1'), '```\nx\n```js\nRose.[1', 'a closing fence takes no info string');
  });

  it('trimPartialCitationMarker pairs inline code runs as Markdown does', () => {
    assert.equal(trimPartialCitationMarker('Code ``a`b[1'), 'Code ``a`b[1', 'a single backtick does not close a double run');
    assert.equal(trimPartialCitationMarker('Price \\` rose.[1'), 'Price \\` rose.', 'an escaped backtick opens nothing');
    // A run still open at the end of a finished answer is literal text, not code.
    assert.equal(trimPartialCitationMarker('A stray ` and rose.[1'), 'A stray ` and rose.[1');
    assert.equal(trimPartialCitationMarker('A stray ` and rose.[1', { final: true }), 'A stray ` and rose.');
    assert.equal(trimPartialCitationMarker('See:\n\n```\nvalues[1', { final: true }), 'See:\n\n```\nvalues[1', 'an unclosed fence runs to the end, so it is still code');
    // Inside a code span a backslash escapes nothing, so the span closes.
    assert.equal(trimPartialCitationMarker('Code `a\\` then [1'), 'Code `a\\` then ');
  });

  it('trimPartialCitationMarker reads fences inside quotes, list items and indentation as Markdown does', () => {
    assert.equal(trimPartialCitationMarker('> > ```\n> > arr[1'), '> > ```\n> > arr[1', 'a fence in a nested quote');
    assert.equal(trimPartialCitationMarker('- ```\n  x\n  ```\n  Rose.[1'), '- ```\n  x\n  ```\n  Rose.', 'a fence closed inside its list item');
    assert.equal(trimPartialCitationMarker('\t```\nx[1'), '\t```\nx', 'a tab indents four columns: indented code, not a fence');
    assert.equal(trimPartialCitationMarker('    - ```\nRose.[1'), '    - ```\nRose.', 'a list marker indented four columns is indented code');
    assert.equal(trimPartialCitationMarker('``` a`b\nRose.[1'), '``` a`b\nRose.', 'a backtick in the info string makes it inline code, not a fence');
  });

  it('balanceStreamingMarkdown reads fences as trimPartialCitationMarker does', () => {
    // A top-level fence still open is closed so the partial code renders as a block.
    assert.equal(balanceStreamingMarkdown('See:\n\n```js\ncode'), 'See:\n\n```js\ncode\n```');
    assert.equal(balanceStreamingMarkdown('~~~~\ncode'), '~~~~\ncode\n~~~~');
    // A backtick in the info string makes it inline code, not a fence: no closer.
    assert.equal(balanceStreamingMarkdown('``` a`b\nRose'), '``` a`b\nRose');
    // A fence inside a quote or list item is closed by its container. Its
    // content is code, so an asterisk there is not an emphasis opener.
    assert.equal(balanceStreamingMarkdown('> ```\n> a*b'), '> ```\n> a*b');
    assert.equal(balanceStreamingMarkdown('- item\n\n  ```\n  a*b'), '- item\n\n  ```\n  a*b');
    // Emphasis after a closed fence inside a list item is still balanced.
    assert.equal(balanceStreamingMarkdown('- ```\n  x*y\n  ```\n  **bold'), '- ```\n  x*y\n  ```\n  **bold**');
    // A nested fence the model never closed ends with its quote or list item,
    // so emphasis after the container is balanced again.
    assert.equal(balanceStreamingMarkdown('> ```\n> code\n\nAfter **bold'), '> ```\n> code\n\nAfter **bold**');
    assert.equal(balanceStreamingMarkdown('- ```\n  code\n\nAfter **bold'), '- ```\n  code\n\nAfter **bold**');
    assert.equal(balanceStreamingMarkdown('- ```\n  code\n\n  still *code'), '- ```\n  code\n\n  still *code');
    assert.equal(trimPartialCitationMarker('> ```\n> code\n\nRose.[1'), '> ```\n> code\n\nRose.');
    // The trim agrees on each of those shapes.
    assert.equal(trimPartialCitationMarker('``` a`b\nRose.[1'), '``` a`b\nRose.');
    assert.equal(trimPartialCitationMarker('> ```\n> arr[1'), '> ```\n> arr[1');
    assert.equal(trimPartialCitationMarker('- item\n\n  ```\n  arr[1'), '- item\n\n  ```\n  arr[1');
  });

  it('the edge analyst bundle carries no Markdown renderer or sanitizer', { timeout: 60_000 }, async () => {
    // Everything api/chat-analyst.ts reaches is bundled, as for the edge runtime.
    const { build } = await import('esbuild');
    const result = await build({
      entryPoints: [fileURLToPath(new URL('../api/chat-analyst.ts', import.meta.url))],
      bundle: true, write: false, metafile: true, format: 'esm', platform: 'neutral',
      mainFields: ['module', 'main'], conditions: ['edge-light', 'worker', 'browser'],
      external: ['node:*'], loader: { '.json': 'json' }, logLevel: 'silent',
    });
    const inputs = Object.keys(result.metafile.inputs);
    assert.ok(inputs.some((i) => i.includes('shared/analyst-citations')), 'the bundle includes the citation helpers');
    assert.deepEqual(inputs.filter((i) => /node_modules\/(?:marked|dompurify)\//.test(i)), []);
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

  it('formatCitationSourceLine keeps feed titles inert in the exported Markdown', () => {
    const line = formatCitationSourceLine({
      n: 2,
      title: 'Ports reopen ![x](https://evil.example/p.png) [click](https://evil.example/)',
      url: 'https://news.example/a?b=1',
      source: 'Wire [x](https://evil.example/)',
      publishedAt: Date.UTC(2026, 11, 5, 12),
    });
    assert.equal(
      line,
      '[2] Ports reopen \\!\\[x\\]\\(https:/\\/evil\\.example/p\\.png\\) \\[click\\]\\(https:/\\/evil\\.example/\\) '
        + '(Wire \\[x\\]\\(https:/\\/evil\\.example/\\), Dec 5) <https://news.example/a?b=1>',
    );
    assert.doesNotMatch(line, /(?<!\\)\]\(/, 'no unescaped link or image syntax');
    assert.equal(formatCitationSourceLine({ n: 1, title: 'Plain title', url: 'https://a.example/' }), '[1] Plain title <https://a.example/>');
  });
});
