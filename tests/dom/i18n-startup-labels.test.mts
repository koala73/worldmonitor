/**
 * #12766: labels drawn before the full English text loads must end up with
 * their real text AND their own values. Runs the production startup path:
 * `initI18n()` installs the shell, the labels are drawn, then en.json arrives.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { GdeltTensionPair, PizzIntStatus } from '@/types';
import { ExportGateControl } from '@/components/ExportGateControl';
import { Panel } from '@/components/Panel';
import { PizzIntIndicator } from '@/components/PizzIntIndicator';
import { labelOr } from '@/components/map/label-fallback';
import { I18N_RESOURCES_LOADED_EVENT, initI18n, t } from '@/services/i18n';
import { PanelGateReason } from '@/services/panel-gating';
import { escapeHtml, unsafeRawHtml } from '@/utils/sanitize';
import { healRawI18nKeysAfterLoad } from '@/utils/i18n-raw-key-healer';
import { markPendingTranslation, pendingTranslationValues } from '@/utils/pending-translation';

const status: PizzIntStatus = {
  defconLevel: 3, defconLabel: 'Elevated Activity', aggregateActivity: 60,
  activeSpikes: 0, locationsMonitored: 1, locationsOpen: 1,
  lastUpdate: new Date(Date.now() - 5 * 60_000), dataFreshness: 'fresh',
  locations: [{
    place_id: 'venue', name: 'Pizza', address: '', current_popularity: 60,
    percentage_of_usual: 129, is_spike: false, spike_magnitude: 0,
    data_source: 'google', recorded_at: new Date().toISOString(),
    data_freshness: 'fresh', is_closed_now: false,
  }],
};

const pair = (id: string, value: number, baseline: number): GdeltTensionPair => ({
  id, countries: ['US', 'RU'], label: id, score: 1, trend: 'stable', changePercent: 0, region: '',
  evidence: [{ channel: 'sanctions', countries: ['RU'], airports: [], value, baseline }],
} as unknown as GdeltTensionPair);

class QueuedPanel extends Panel {
  constructor() { super({ id: 'queued', title: 'Queued' }); }
  write(html: string): void { this.setSafeContent(unsafeRawHtml(html, 'test fixture')); }
}

const draw = (html: string): HTMLElement => {
  const el = document.createElement('p');
  el.innerHTML = html;
  document.body.append(el);
  return el;
};

const markOf = (label: string, key: string): string => label.slice(key.length);

const beforeInit = t('components.correlation.signals', { count: 2 });
let pizzint: HTMLElement;
let besideText: HTMLElement[];
let exportGate: HTMLElement;
let queued: QueuedPanel;
let repeated: HTMLElement[];
let nested: HTMLElement;
let nestedAfterFirstPass: string | null;
let attribute: HTMLElement;
let ampersand: HTMLElement;
let prose: HTMLElement;
let mapLabel: string;
let plainMiss: string;
let startupMark: string;
let startupValues: unknown;

beforeAll(async () => {
  const loaded = new Promise((resolve) => window.addEventListener(I18N_RESOURCES_LOADED_EVENT, resolve, { once: true }));
  void initI18n();

  besideText = [
    draw(`🔔 ${t('components.intelligenceFindings.popupAlerts')}`),
    draw(`${t('components.predictions.vol')}: $155K`),
    draw(`${t('components.predictions.vol')}. Next`),
    draw(`${t('components.correlation.signals', { count: 2 })}${t('components.predictions.vol')}`),
  ];

  const indicator = new PizzIntIndicator();
  pizzint = indicator.getElement();
  document.body.append(pizzint);
  indicator.updateStatus(status);
  indicator.updateTensions([pair('usa_russia', 4, 2), pair('usa_iran', 9, 7)]);

  exportGate = new ExportGateControl({ reason: PanelGateReason.PAYMENT_ON_HOLD, onOpen: () => {}, onAction: () => {} }).getElement();
  document.body.append(exportGate);

  repeated = [2, 3].map((count) => draw(`<b>${t('components.correlation.signals', { count })}</b>`));
  nested = draw(t('components.strategicRisk.updated', { time: t('components.pizzint.minutesAgo', { m: '4' }) }));
  attribute = draw(`<i title="${escapeHtml(t('components.ucdpEvents.deathsCount', { count: 8 }))}"></i>`);
  ampersand = draw(escapeHtml(t('components.strategicPosture.clickToView', { name: 'Trinidad & Tobago <b>' })));
  prose = draw('See docs.example.com/components.pizzint.vsUsual, header.live@example.com, header.live/path, v1.2.3 and components.cii.notARealKey');
  mapLabel = labelOr(t, 'components.correlation.signals', '{{count}} signals', { count: 5 });
  plainMiss = t('components.pizzint.vsUsual');
  startupMark = markOf(t('components.correlation.signals', { count: 41 }), 'components.correlation.signals');
  startupValues = pendingTranslationValues(startupMark);

  queued = new QueuedPanel();
  document.body.append(queued.getElement());

  const queuedHtml = `<p>${t('components.strategicRisk.recentAlerts', { count: '6' })}</p>`;
  expect(queuedHtml, 'the full English text must still be loading here').toContain('components.strategicRisk.recentAlerts');
  window.addEventListener(I18N_RESOURCES_LOADED_EVENT, () => {
    // Queued before the repair, committed by Panel's debounce after it.
    queued.write(queuedHtml);
    healRawI18nKeysAfterLoad(document.body, t);
    nestedAfterFirstPass = nested.textContent;
  }, { once: true });
  await loaded;
  await new Promise((resolve) => setTimeout(resolve, 600));
});

describe('labels drawn before the full English text loads', () => {
  it('gives every PizzINT label its real text and its own values', () => {
    expect(pizzint.querySelector('.pizzint-defcon')!.textContent).toBe('DEFCON 3');
    expect(pizzint.querySelector('.pizzint-updated')!.textContent).toBe('Updated 5m ago');
    expect(pizzint.querySelector('.pizzint-location-status')!.textContent).toBe('+29% vs usual');
    expect([...pizzint.querySelectorAll('.pizzint-tension-evidence')].map((el) => el.textContent)).toEqual([
      'New US sanctions on Russia this week: 4 (usual 2)',
      'New US sanctions on Russia this week: 9 (usual 7)',
    ]);
  });

  it('repairs a key that sits beside an icon, a figure or other text', () => {
    expect(besideText.map((el) => el.textContent)).toEqual(['🔔 Pop up new alerts', 'Vol: $155K', 'Vol. Next', '2 signalsVol']);
  });

  it('repairs the locked export reason inside its accessible name', () => {
    expect(exportGate.querySelector('[aria-label]')!.getAttribute('aria-label'))
      .toBe('Export data — locked. Payment failed. Update your payment method to restore premium access.');
  });

  it('keeps the values of each repeat of one plural label', () => {
    expect(repeated.map((el) => el.textContent)).toEqual(['2 signals', '3 signals']);
  });

  it('repairs a value that is itself an unloaded label, and attributes', () => {
    expect(nestedAfterFirstPass).toBe('Updated: 4m ago');
    expect(attribute.querySelector('i')!.title).toBe('8 deaths');
  });

  it('writes values as text, not markup', () => {
    expect(ampersand.textContent).toBe('Click to view Trinidad & Tobago <b> on map');
    expect(ampersand.children).toHaveLength(0);
  });

  it('repairs a panel write that was queued when the text arrived', () => {
    expect(queued.getElement().querySelector('p')!.textContent).toBe('Recent Alerts (6)');
  });

  it('leaves addresses, versions and unknown dotted words alone', () => {
    expect(prose.textContent).toBe('See docs.example.com/components.pizzint.vsUsual, header.live@example.com, header.live/path, v1.2.3 and components.cii.notARealKey');
  });

  it('still lets callers detect an unloaded label', () => {
    expect(mapLabel, 'map labels use their English fallback').toBe('5 signals');
    expect(plainMiss).toBe('components.pizzint.vsUsual');
    expect(beforeInit, 'labels are only marked while English is loading').toBe('components.correlation.signals');
    expect(t('components.notARealKey.at_all', { count: 1 })).toBe('components.notARealKey.at_all');
  });

  it('releases the stored values once the labels are repaired', () => {
    expect(startupValues, 'stored while English was loading').toEqual({ count: 41 });
    expect(pendingTranslationValues(startupMark)).toBeUndefined();
  });

  it('keeps only the newest values of each label when the download never succeeds', () => {
    const onScreen = markOf(markPendingTranslation('c.d', { level: 3 }), 'c.d');
    // StrategicPosturePanel redraws its elapsed time every second while it waits.
    const marks = Array.from({ length: 5000 }, (_, elapsed) => markOf(markPendingTranslation('a.b', { elapsed }), 'a.b'));
    const kept = marks.filter((mark) => pendingTranslationValues(mark));
    expect(kept).toHaveLength(1000);
    expect(kept[0]).toBe(marks[4000]);
    expect(pendingTranslationValues(onScreen), 'a running clock cannot push out another label').toEqual({ level: 3 });
    expect(pendingTranslationValues(marks[4999]!)).toEqual({ elapsed: 4999 });
    expect(markPendingTranslation('a.b', { elapsed: 4999 }), 'a kept set is reused').toBe(`a.b${marks[4999]}`);
    // A dropped set gets a new mark, so an old one can never name other values.
    expect(marks).not.toContain(markOf(markPendingTranslation('a.b', { elapsed: 0 }), 'a.b'));
  });
});
