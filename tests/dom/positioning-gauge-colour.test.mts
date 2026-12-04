import { describe, expect, it } from 'vitest';

import { gaugeTone, renderArcGauge } from '@/components/PositioningPanel';

function parts(svg: string): { arc: string; text: string } {
  const host = document.createElement('div');
  host.innerHTML = svg;
  const paths = host.querySelectorAll('path');
  return {
    arc: paths[1]?.getAttribute('style') ?? '',
    text: host.querySelector('text')?.getAttribute('style') ?? '',
  };
}

describe('positioning gauge colour', () => {
  it('fades the arc in the 15-39 band but keeps the score text opaque', () => {
    const tone = gaugeTone(25, -0.01);
    expect(tone).toBe('var(--semantic-critical)');
    const { arc, text } = parts(renderArcGauge(25, tone));
    expect(arc).toContain('stroke:color-mix(in srgb, var(--semantic-critical) var(--tint-line), transparent)');
    expect(text).toContain('fill:var(--semantic-critical-text, var(--semantic-critical))');
    expect(text).not.toContain('color-mix');
  });

  it('draws a strong score in the full tone, text in the -text variant', () => {
    const tone = gaugeTone(70, 0.02);
    expect(tone).toBe('var(--semantic-positive)');
    const { arc, text } = parts(renderArcGauge(70, tone));
    expect(arc).toContain('stroke:var(--semantic-positive)');
    expect(text).toContain('fill:var(--semantic-positive-text, var(--semantic-positive))');
  });

  it('keeps a quiet score neutral', () => {
    expect(gaugeTone(10, 0.02)).toBe('var(--text-dim)');
  });
});
