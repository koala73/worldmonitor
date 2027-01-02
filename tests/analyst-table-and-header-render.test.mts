import assert from 'node:assert/strict';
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

describe('wide analyst tables (#12024)', () => {
  it('wrap every table once, attributes kept, so the wrapper stays balanced', () => {
    assert.equal(
      postProcessAnalystHtml('<table class="x"><tr><td>a</td></tr></table><p>after</p><table><tr><td>b</td></tr></table>'),
      '<div class="chat-table-scroll"><table class="x"><tr><td>a</td></tr></table></div><p>after</p>'
        + '<div class="chat-table-scroll"><table><tr><td>b</td></tr></table></div>',
    );
  });
});
