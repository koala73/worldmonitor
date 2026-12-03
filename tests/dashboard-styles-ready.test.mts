import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import {
  activateDeferredDashboardStyles,
  whenDashboardStylesReady,
} from '../src/bootstrap/dashboard-styles';

// The build ships the dashboard stylesheet as a non-blocking media="print"
// link so the boot skeleton paints first. Nothing made the skeleton->app swap
// wait for it: a viewer with the JavaScript cached and the stylesheet still
// downloading (every deploy that touches CSS) got the real dashboard painted
// unstyled, then snapped into place when the sheet landed. Field CLS reports
// showed it as #main moving with every panel shell growing from 18px to its row
// height at once; a production build with the sheet delayed 3s measured CLS
// 1.37 at 1366x650, 1.68 at 1440x900 and 0.90 at 390x844.

type Listener = () => void;

function fakeLink(loaded: boolean) {
  const listeners = new Map<string, Listener[]>();
  return {
    media: 'print',
    sheet: loaded ? {} : null,
    addEventListener(type: string, listener: Listener) {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
    fire(type: string) {
      if (type === 'load') this.sheet = {};
      for (const listener of listeners.get(type) ?? []) listener();
    },
  };
}

function fakeDocument(links: ReturnType<typeof fakeLink>[]) {
  return {
    querySelectorAll: (selector: string) => {
      assert.match(selector, /data-wm-deferred-style="dashboard"/);
      return links;
    },
  } as unknown as Document;
}

async function settled(promise: Promise<void>): Promise<boolean> {
  let done = false;
  void promise.then(() => { done = true; });
  await new Promise((resolve) => setImmediate(resolve));
  return done;
}

describe('deferred dashboard stylesheet', () => {
  it('activates the deferred link by flipping its media to all', () => {
    const link = fakeLink(false);
    activateDeferredDashboardStyles(fakeDocument([link]));
    assert.equal(link.media, 'all');
  });

  it('is ready at once when the page has no deferred link (dev server, tests)', async () => {
    assert.equal(await settled(whenDashboardStylesReady(fakeDocument([]), 60_000)), true);
  });

  it('is ready at once when the stylesheet already loaded', async () => {
    assert.equal(await settled(whenDashboardStylesReady(fakeDocument([fakeLink(true)]), 60_000)), true);
  });

  it('waits for a stylesheet that is still downloading', async () => {
    const link = fakeLink(false);
    const ready = whenDashboardStylesReady(fakeDocument([link]), 60_000);
    assert.equal(await settled(ready), false, 'must not resolve before the sheet loads');
    link.fire('load');
    assert.equal(await settled(ready), true);
  });

  it('does not strand the boot when the stylesheet fails', async () => {
    const link = fakeLink(false);
    const ready = whenDashboardStylesReady(fakeDocument([link]), 60_000);
    link.fire('error');
    assert.equal(await settled(ready), true);
  });

  it('does not strand the boot when no load or error event arrives', async () => {
    const ready = whenDashboardStylesReady(fakeDocument([fakeLink(false)]), 5);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(await settled(ready), true);
  });

  it('holds the skeleton->app swap until the stylesheet is ready', () => {
    // panel-layout.ts is bundler-only, so guard the call order in source.
    const source = readFileSync(new URL('../src/app/panel-layout.ts', import.meta.url), 'utf8');
    const init = source.match(/\n {2}async init\(\): Promise<void> \{[\s\S]*?\n {2}\}/)?.[0];
    assert.ok(init, 'PanelLayoutManager.init not found');
    const wait = init.indexOf('await whenDashboardStylesReady()');
    const render = init.indexOf('await this.renderLayout()');
    assert.ok(wait !== -1, 'init must await whenDashboardStylesReady()');
    assert.ok(render !== -1 && wait < render, 'the wait must come before renderLayout()');
  });
});
