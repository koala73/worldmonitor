import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { Panel } from '@/components/Panel';
import { PANEL_NATURAL_FOOTPRINTS } from '@/config/panel-footprints';
import { clearPanelColSpans, clearPanelSpans } from '@/utils/panel-storage';

import { initTestI18n } from './helpers/i18n.mts';

// The Panel constructor is the only place that gives these panels their
// natural footprint: the components no longer pass defaultRowSpan/className.
// Deferred shells reserve the same table, so a broken lookup here would ship
// green and shift the layout when the real panel hydrates.

beforeAll(async () => {
  await initTestI18n();
});

afterEach(() => {
  clearPanelSpans();
  clearPanelColSpans();
  document.body.replaceChildren();
});

function classesOf(panel: Panel): string[] {
  return [...panel.getElement().classList];
}

describe('Panel natural footprint table', () => {
  it.each(Object.entries(PANEL_NATURAL_FOOTPRINTS))(
    'applies the table footprint to %s without constructor options',
    (id, footprint) => {
      const panel = new Panel({ id, title: id });
      const classes = classesOf(panel);

      const rowSpan = footprint.rowSpan ?? 1;
      if (rowSpan > 1) expect(classes).toContain(`span-${rowSpan}`);
      expect(classes.some((c) => /^span-\d+$/.test(c))).toBe(rowSpan > 1);
      expect(classes.includes('panel-wide')).toBe(footprint.className === 'panel-wide');

      panel.destroy();
    },
  );

  it.each(['cw-probe', 'mcp-probe'])('gives dynamic %s panels the prefix footprint', (id) => {
    const panel = new Panel({ id, title: id });
    expect(classesOf(panel)).toContain('span-2');
    panel.destroy();
  });

  it('gives an unlisted panel no natural footprint', () => {
    const panel = new Panel({ id: 'footprint-unlisted-probe', title: 'Probe' });
    const classes = classesOf(panel);
    expect(classes.some((c) => /^span-\d+$/.test(c))).toBe(false);
    expect(classes).not.toContain('panel-wide');
    panel.destroy();
  });

  it('lets an explicit defaultRowSpan override the table', () => {
    const panel = new Panel({ id: 'cii', title: 'CII', defaultRowSpan: 1 });
    expect(classesOf(panel)).not.toContain('span-2');
    panel.destroy();
  });

  it('does not duplicate panel-wide when the caller also passes it', () => {
    const panel = new Panel({ id: 'live-news', title: 'Live', className: 'panel-wide custom' });
    const classes = classesOf(panel);
    expect(classes.filter((c) => c === 'panel-wide')).toHaveLength(1);
    expect(classes).toContain('custom');
    panel.destroy();
  });
});
