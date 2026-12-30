import { afterEach, describe, expect, it } from 'vitest';

import { AviationCommandBar } from '@/components/AviationCommandBar';

const KEY = 'aviation:cmdbar:history:v1';
let bar: AviationCommandBar | null = null;

afterEach(() => {
  bar?.destroy();
  bar = null;
  localStorage.clear();
});

describe('Aviation command history', () => {
  it.each(['{}', 'null', '7', '[null, 3, "ops Dubai"]'])('opens when the stored history is %s', (stored) => {
    localStorage.setItem(KEY, stored);
    bar = new AviationCommandBar();
    expect(() => bar!.open()).not.toThrow();
    const shown = [...document.querySelectorAll('.cmd-hist-btn')].map((button) => button.textContent);
    expect(shown).toEqual(stored.includes('ops Dubai') ? ['ops Dubai'] : []);
  });

  it('drops a stored command longer than the input allows', () => {
    localStorage.setItem(KEY, JSON.stringify(['word '.repeat(100), 'ops Dubai']));
    bar = new AviationCommandBar();
    bar.open();
    const shown = [...document.querySelectorAll('.cmd-hist-btn')].map((button) => button.textContent);
    expect(shown).toEqual(['ops Dubai']);
  });
});
