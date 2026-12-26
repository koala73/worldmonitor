import { strict as assert } from 'node:assert';
import test from 'node:test';
import handler from './og-story.js';

function renderOgStory(query = '') {
  const req = {
    url: `https://worldmonitor.app/api/og-story${query ? `?${query}` : ''}`,
    headers: { host: 'worldmonitor.app' },
  };

  let statusCode = 0;
  let body = '';
  const headers = {};

  const res = {
    setHeader(name, value) {
      headers[String(name).toLowerCase()] = String(value);
    },
    status(code) {
      statusCode = code;
      return this;
    },
    send(payload) {
      body = String(payload);
    },
  };

  handler(req, res);
  return { statusCode, body, headers };
}

test('normalizes unsupported level values to prevent SVG script injection', () => {
  const injectedLevel = encodeURIComponent('</text><script>alert(1)</script><text>');
  const response = renderOgStory(`c=US&s=50&l=${injectedLevel}`);

  assert.equal(response.statusCode, 200);
  assert.equal(/<script/i.test(response.body), false);
  assert.match(response.body, />NORMAL<\/text>/);
});

test('uses a known level when it is allowlisted', () => {
  const response = renderOgStory('c=US&s=88&l=critical');

  assert.equal(response.statusCode, 200);
  assert.match(response.body, />CRITICAL<\/text>/);
  assert.match(response.body, /#ef4444/);
});

test('escapes hostile country text in both SVG text fields', () => {
  const country = '</text><script>alert("x")</script><text>&';
  const response = renderOgStory(new URLSearchParams({ c: country, s: '50', t: country }).toString());
  const escaped = '&lt;/TEXT&gt;&lt;SCRIPT&gt;ALERT(&quot;X&quot;)&lt;/SCRIPT&gt;&lt;TEXT&gt;&amp;';
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.split(escaped).length - 1, 2);
  assert.doesNotMatch(response.body, /<script/i);
});

function countryHeadline(query) {
  const response = renderOgStory(query);
  const match = response.body.match(/font-size="(\d+)" font-weight="800" fill="#ffffff" letter-spacing="-1"\s+>([^<]*)<\/text>/);
  assert.ok(match, 'country headline should render');
  return { fontSize: Number(match[1]), text: match[2], body: response.body };
}

test('names every corpus country the way the share page titles it', () => {
  const sudan = countryHeadline('c=SD&s=70&l=high');
  assert.equal(sudan.text, 'SUDAN');
  assert.equal(sudan.fontSize, 82);
  assert.match(sudan.body, />SD<\/text>/);
});

test('falls back to the raw code for a country outside the corpus', () => {
  const unknown = countryHeadline('c=ZZ&s=70&l=high');
  assert.equal(unknown.text, 'ZZ');
  assert.equal(countryHeadline('c=constructor').text, 'CONSTRUCTOR');
  assert.equal(countryHeadline('').text, 'GLOBAL');
});

test('steps the headline size down so long country names stay left of the code badge', () => {
  const badgeLeft = 1060;
  const widestGlyphEm = 0.72;

  for (const code of ['VC', 'CF', 'BA', 'CG', 'AE']) {
    const headline = countryHeadline(`c=${code}&s=70&l=high`);
    assert.ok(headline.text.length > 16, `${code} should resolve to a long name, got ${headline.text}`);
    assert.ok(headline.fontSize < 82, `${code} headline should shrink, got ${headline.fontSize}px`);
    const estimatedRight = 60 + headline.text.length * headline.fontSize * widestGlyphEm;
    assert.ok(estimatedRight <= badgeLeft, `${code} headline reaches x=${estimatedRight.toFixed(0)}`);
  }

  assert.equal(countryHeadline('c=GB').fontSize, 82);
});

test('retains known country names and finite score geometry for hostile inputs', () => {
  for (const score of ['<script/>', '9'.repeat(400), '-50', '150']) {
    const response = renderOgStory(new URLSearchParams({ c: 'us', s: score, l: '__proto__' }).toString());
    assert.match(response.body, />UNITED STATES<\/text>/);
    assert.match(response.body, />US<\/text>/);
    assert.doesNotMatch(response.body, /NaN|Infinity|<script/i);
    assert.equal(response.headers['content-type'], 'image/svg+xml');
  }
});
