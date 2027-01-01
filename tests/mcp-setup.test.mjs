import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

const read = path => readFileSync(new URL('../public/' + path, import.meta.url), 'utf8');

function mount(t, writeText) {
  const { window } = new JSDOM(read('mcp-setup.html'), { runScripts: 'outside-only' });
  t.after(() => window.close());
  const { document } = window;
  window.navigator.clipboard = { writeText };
  assert.ok(document.querySelector('script[src="/mcp-setup.js"]'));
  window.eval(read('mcp-setup.js'));
  return document;
}

test('app selection keeps the guide, terminal commands and setup note in sync', async t => {
  const copied = [];
  const doc = mount(t, async text => copied.push(text));
  const select = doc.querySelector('select');
  assert.equal(select.value, 'claude');
  for (const id of ['chatgpt', 'cursor', 'claude-code', 'codex']) {
    doc.querySelector('[data-app="' + id + '"]').click();
    assert.equal(select.value, id);
    assert.deepEqual([...doc.querySelectorAll('[data-guide]:not([hidden])')].map(el => el.id), [id]);
  }
  doc.querySelector('#codex button').click();
  assert.equal(copied[0], 'codex mcp add worldmonitor --url https://worldmonitor.app/mcp\ncodex mcp login worldmonitor');
  select.value = 'claude-code';
  select.dispatchEvent(new doc.defaultView.Event('change'));
  doc.querySelector('[data-copy="note"]').click();
  assert.match(copied[1], /claude mcp add --transport http worldmonitor https:\/\/worldmonitor.app\/mcp/);
  assert.match(copied[1], /Authenticate/);
  assert.doesNotMatch(copied[1], /codex/i);
  await new Promise(resolve => setImmediate(resolve));
  const note = doc.querySelector('[data-copy="note"]');
  assert.match(note.textContent, /Copied/);
  doc.querySelector('[data-app="cursor"]').click();
  assert.equal(note.textContent, 'Copy setup note');
});

test('clipboard denial leaves the exact server URL selected for manual copy', async t => {
  const doc = mount(t, async () => { throw new Error('Denied'); });
  doc.querySelector('[data-copy="endpoint"]').click();
  await new Promise(resolve => setImmediate(resolve));
  const field = doc.activeElement;
  assert.equal(field.value.slice(field.selectionStart, field.selectionEnd), 'https://worldmonitor.app/mcp');
  doc.querySelector('[data-app="cursor"]').click();
  assert.equal(doc.querySelector('textarea:not([hidden])'), null);
});
