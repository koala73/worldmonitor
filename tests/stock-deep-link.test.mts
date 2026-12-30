import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { openStockDeepLink } from '../src/app/stock-deep-link.ts';

// App loads the stock-research overlay only when a /stocks/<symbol> deep link
// fires. The overlay is a lazy chunk, so the App can be torn down while it
// loads, and the load itself can fail.

const originalConsoleError = console.error;
afterEach(() => { console.error = originalConsoleError; });

describe('stock deep link', () => {
  it('opens the overlay for the symbol', async () => {
    const opened: string[] = [];
    const notes: string[] = [];
    await openStockDeepLink('AAPL', () => false, (m) => notes.push(m),
      async () => ({ openStockResearchOverlay: async (s: string) => { opened.push(s); } }));
    assert.deepEqual(opened, ['AAPL']);
    assert.deepEqual(notes, []);
  });

  it('does not open the overlay once the App is destroyed during the load', async () => {
    let destroyed = false;
    const opened: string[] = [];
    await openStockDeepLink('AAPL', () => destroyed, () => undefined, async () => {
      destroyed = true;
      return { openStockResearchOverlay: async (s: string) => { opened.push(s); } };
    });
    assert.deepEqual(opened, []);
  });

  it('tells the user when the overlay chunk fails to load', async () => {
    console.error = () => undefined;
    const notes: string[] = [];
    await openStockDeepLink('AAPL', () => false, (m) => notes.push(m), async () => {
      throw new TypeError('Failed to fetch dynamically imported module');
    });
    assert.equal(notes.length, 1);
    assert.match(notes[0]!, /failed to open/i);
  });

  it('tells the user when the overlay itself fails to open', async () => {
    console.error = () => undefined;
    const notes: string[] = [];
    await openStockDeepLink('AAPL', () => false, (m) => notes.push(m),
      async () => ({ openStockResearchOverlay: async () => { throw new Error('boom'); } }));
    assert.equal(notes.length, 1);
  });

  it('stays quiet about a failure after the App is destroyed', async () => {
    console.error = () => undefined;
    const notes: string[] = [];
    await openStockDeepLink('AAPL', () => true, (m) => notes.push(m), async () => {
      throw new TypeError('Failed to fetch dynamically imported module');
    });
    assert.deepEqual(notes, []);
  });
});
