import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

function rules(source) {
  const css = source.replace(/\/\*[\s\S]*?\*\//g, '');
  const out = [];
  const walk = (text, media = '') => {
    let i = 0;
    while (i < text.length) {
      const open = text.indexOf('{', i);
      if (open === -1) return;
      const prelude = text.slice(i, open).trim();
      let depth = 1;
      let j = open + 1;
      for (; j < text.length && depth > 0; j++) {
        if (text[j] === '{') depth++;
        else if (text[j] === '}') depth--;
      }
      const body = text.slice(open + 1, j - 1);
      if (prelude.startsWith('@')) walk(body, prelude.startsWith('@media') ? prelude : media);
      else out.push({ selector: prelude.replace(/\s+/g, ' '), body, media });
      i = j;
    }
  };
  walk(css);
  return out;
}

function decls(body) {
  return Object.fromEntries(
    body.split(';').map((d) => d.trim()).filter(Boolean).map((d) => {
      const k = d.indexOf(':');
      return [d.slice(0, k).trim(), d.slice(k + 1).trim()];
    }),
  );
}

const panelsCss = readFileSync(new URL('../src/styles/panels.css', import.meta.url), 'utf8');
const panelRules = rules(panelsCss);

describe('panel filter touch-target accessibility', () => {
  it('raises the touch target to at least 44px for coarse pointers', () => {
    const found = panelRules.filter(
      (r) => r.selector === '.panel-filter' && r.media === '@media (pointer: coarse)',
    );
    assert.equal(found.length, 1, 'panels.css needs a coarse-pointer touch target rule for .panel-filter');
    const rawMinHeight = decls(found[0].body)['min-height'] ?? '';
    const match = /^(\d+(?:\.\d+)?)px$/.exec(rawMinHeight);
    assert.ok(match && Number(match[1]) >= 44, `expected min-height >= 44px for coarse pointers, got "${rawMinHeight}"`);
  });
});
