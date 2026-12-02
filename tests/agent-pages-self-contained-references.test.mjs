// AI search engines split a page into passages and quote one passage on its
// own. A sentence that points elsewhere on the page ("the figures above",
// "the endpoint below") loses its referent once it is quoted alone, so the
// citation is either dropped or wrong. The agent-facing Markdown pages and the
// English /pro copy name the thing instead: "the product MCP server at
// https://worldmonitor.app/mcp", "World Monitor's 10 signal domains".
//
// Quantity uses stay legal ("usage above the quota", "below 20", "above 0"):
// a positional reference is "above"/"below" that is not followed by a number,
// an article, or a currency/backtick value.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const POSITIONAL = /\b(above|below)\b(?![ \t]+(?:the\b(?![ \t]+(?:following|preceding)\b)|(?:a|an|its|their|that|this|zero)\b|\$|`|\d))/gi;

function findPositionalReferences(text) {
  const prose = text.replace(/```[\s\S]*?```/g, '').replace(/~~~[\s\S]*?~~~/g, '');
  const hits = [];
  for (const match of prose.matchAll(POSITIONAL)) {
    const start = Math.max(0, match.index - 50);
    hits.push(prose.slice(start, match.index + match[0].length + 30).replace(/\s+/g, ' '));
  }
  return hits;
}

function agentMarkdownPages() {
  const dirs = ['public', 'public/api'];
  return dirs.flatMap((dir) =>
    readdirSync(join(ROOT, dir))
      .filter((name) => name.endsWith('.md'))
      .map((name) => join(ROOT, dir, name)),
  );
}

function stringsOf(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => stringsOf(v, out));
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => stringsOf(v, out));
  return out;
}

describe('agent-facing copy names its referents instead of pointing above or below', () => {
  it('flags positional references and ignores quantities', () => {
    assert.equal(findPositionalReferences('Use the emails above; do not invent one.').length, 1);
    assert.equal(findPositionalReferences('Every figure below is generated.').length, 1);
    assert.equal(findPositionalReferences('Usage above the quota is rejected.').length, 0);
    assert.equal(findPositionalReferences('green below 20; lines above 0 add duties').length, 0);
    assert.equal(findPositionalReferences('Values above `100` are clamped.').length, 0);
    assert.equal(findPositionalReferences('The figures above are current.').length, 1);
    assert.equal(findPositionalReferences('The endpoints below accept requests.').length, 1);
    assert.equal(findPositionalReferences('Use the endpoints listed below and retry.').length, 1);
    assert.equal(findPositionalReferences('Use the links above\nThe dashboard is free.').length, 1);
    assert.equal(findPositionalReferences('The endpoints above the following table accept requests.').length, 1);
    assert.equal(findPositionalReferences('Usage above the previous quota incurs a fee.').length, 0);
    assert.equal(findPositionalReferences('~~~\nSee the endpoints above the following table.\n~~~').length, 0);
  });

  for (const file of agentMarkdownPages()) {
    it(relative(ROOT, file), () => {
      assert.deepEqual(findPositionalReferences(readFileSync(file, 'utf8')), []);
    });
  }

  it('pro-test/src/locales/en.json', () => {
    const en = JSON.parse(readFileSync(join(ROOT, 'pro-test/src/locales/en.json'), 'utf8'));
    assert.deepEqual(stringsOf(en).flatMap((value) => findPositionalReferences(value)), []);
  });
});
