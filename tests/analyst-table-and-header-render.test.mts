import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { postProcessAnalystHtml } from '../src/utils/analyst-markdown.ts';

// Review follow-ups on #12028.

describe('a brief header split from its text keeps the text a paragraph (#12022)', () => {
  it('leaves a short all-caps body under WATCH as prose', () => {
    assert.equal(
      postProcessAnalystHtml('<p><strong>WATCH</strong>\nFOMC</p>'),
      '<div class="chat-section-header">WATCH</div><p>FOMC</p>',
    );
  });

  it('splits a header followed by a colon and no space', () => {
    assert.equal(
      postProcessAnalystHtml('<p><strong>WATCH</strong>:FOMC on Wednesday.</p>'),
      '<div class="chat-section-header">WATCH</div><p>FOMC on Wednesday.</p>',
    );
  });

  it('splits a header whose text opens with inline markup, and leaves a bare "WATCH:" alone', () => {
    assert.equal(
      postProcessAnalystHtml('<p><strong>WATCH</strong> <em>OPEC</em> output.</p>'),
      '<div class="chat-section-header">WATCH</div><p><em>OPEC</em> output.</p>',
    );
    assert.equal(postProcessAnalystHtml('<p><strong>WATCH</strong>:</p>'), '<p><strong>WATCH</strong>:</p>');
  });

  it('still promotes a standalone header written on its own line', () => {
    assert.equal(
      postProcessAnalystHtml('<p><strong>SITUATION</strong></p><p>Calm.</p><p>WATCH</p><p>OPEC</p>'),
      '<div class="chat-section-header">SITUATION</div><p>Calm.</p><div class="chat-section-header">WATCH</div><div class="chat-section-header">OPEC</div>',
    );
  });
});

const css = readFileSync(new URL('../src/styles/main.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

/** The declarations of every top-level rule whose selector list names `selector`. */
function declarations(selector: string): string {
  let out = '';
  for (const m of css.matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
    const selectors = m[1].split(',').map((s) => s.replace(/\s+/g, ' ').trim());
    if (selectors.includes(selector)) out += `${m[2]};`;
  }
  return out;
}

describe('wide analyst tables (#12024)', () => {
  it('wrap every table once, attributes kept, so the wrapper stays balanced', () => {
    assert.equal(
      postProcessAnalystHtml('<table class="x"><tr><td>a</td></tr></table><p>after</p><table><tr><td>b</td></tr></table>'),
      '<div class="chat-table-scroll"><table class="x"><tr><td>a</td></tr></table></div><p>after</p>'
        + '<div class="chat-table-scroll"><table><tr><td>b</td></tr></table></div>',
    );
  });

  it('scroll inside their box', () => {
    assert.match(declarations('.chat-table-scroll'), /overflow-x\s*:\s*auto/);
  });

  it('fade the edge that has more columns past it', () => {
    for (const edge of ['.chat-table-scroll.more-left', '.chat-table-scroll.more-right', '.chat-table-scroll.more-left.more-right']) {
      assert.match(declarations(edge), /(?:^|;)\s*mask-image\s*:\s*linear-gradient/, edge);
      assert.match(declarations(edge), /-webkit-mask-image\s*:\s*linear-gradient/, edge);
    }
  });

  it('keep narrow cells from wrapping one word per line', () => {
    const cell = declarations('.chat-msg-body td');
    const value = /min-width\s*:\s*([\d.]+)(ch|em|px)/.exec(cell);
    assert.ok(value, `.chat-msg-body td has no min-width: ${cell}`);
    const [n, unit] = [Number(value[1]), value[2]];
    assert.ok(unit === 'ch' ? n >= 8 : unit === 'em' ? n >= 4 : n >= 56, `${n}${unit} is too narrow`);
  });
});
