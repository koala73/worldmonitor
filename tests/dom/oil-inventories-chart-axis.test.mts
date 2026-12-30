/**
 * Oil Inventories line charts: the date labels sit inside each chart's own height
 * (the gas charts are shorter than the crude chart).
 */
import { describe, expect, it } from 'vitest';

import { buildLineChart } from '@/components/OilInventoriesPanel';

describe('Oil Inventories line chart', () => {
  it.each([105, 84, 70])('keeps the date labels inside a %ipx-tall chart', (h) => {
    const data = Array.from({ length: 8 }, (_, i) => ({ x: `2026-10-${String(i + 1).padStart(2, '0')}`, y: 3400 + i * 50 }));
    const host = document.createElement('div');
    host.innerHTML = buildLineChart(data, '#22c55e', '', h);
    const viewBoxHeight = Number(host.querySelector('svg')?.getAttribute('viewBox')?.split(' ')[3]);
    const dateLabels = [...host.querySelectorAll('text')].filter((t) => /^\d\d-\d\d$/.test(t.textContent ?? ''));
    expect(viewBoxHeight).toBe(h);
    expect(dateLabels.length).toBeGreaterThan(1);
    for (const label of dateLabels) expect(Number(label.getAttribute('y'))).toBeLessThanOrEqual(h);
  });
});
