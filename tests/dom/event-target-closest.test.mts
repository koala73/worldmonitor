/**
 * DOM event-target resolution tests for converted `.closest()` handlers (#12893).
 *
 * Scripts (such as browser extensions) can dispatch click/keydown/pointer events
 * directly on a Text node inside an element. Text nodes lack `.closest()`, so
 * handlers that cast `event.target as HTMLElement` threw `TypeError: x.closest
 * is not a function`. These tests cover the shared helper and the three handlers
 * that threw in Chrome in #12893:
 *   - `src/components/market-chart-interactions.ts`
 *   - `src/components/StrategicPosturePanel.ts`
 *   - `src/app/soft-wall-controller.ts`
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { SoftWallController } from '@/app/soft-wall-controller';
import { bindMarketChartActivation } from '@/components/market-chart-interactions';
import { createRegisteredPanelBeatSoftWall } from '@/components/panel-beat-soft-wall-registry';
import { StrategicPosturePanel } from '@/components/StrategicPosturePanel';
import type { MarketData } from '@/types';
import { h } from '@/utils/dom-utils';
import { closestEventTarget, getEventElement } from '@/utils/event-element';
import { initTestI18n } from './helpers/i18n.mts';

beforeAll(initTestI18n);

type Dispatch = (el: HTMLElement, event: Event) => void;

const onElement: Dispatch = (el, event) => {
  el.dispatchEvent(event);
};
const onText: Dispatch = (el, event) => {
  el.firstChild!.dispatchEvent(event);
};
const onRemovedText: Dispatch = (el, event) => {
  const text = el.firstChild!;
  el.addEventListener(event.type, () => text.remove(), { once: true });
  text.dispatchEvent(event);
};
const onNonNode: Dispatch = (el, event) => {
  Object.defineProperty(event, 'target', { value: new EventTarget() });
  el.dispatchEvent(event);
};

const clickEvent = (): MouseEvent => new MouseEvent('click', { bubbles: true });
const keyEvent = (key: string): KeyboardEvent => new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('getEventElement and closestEventTarget', () => {
  it('returns an Element as-is and walks up from a Text node to its parentElement', () => {
    const btn = h('button', { className: 'action-btn' }, 'Click me');
    document.body.append(btn);
    const text = btn.firstChild as Text;

    expect(getEventElement(btn)).toBe(btn);
    expect(getEventElement(text)).toBe(btn);
    expect(closestEventTarget(btn, '.action-btn')).toBe(btn);
    expect(closestEventTarget(text, '.action-btn')).toBe(btn);
  });

  it('handles SVGElement targets inside a button', () => {
    const btn = document.createElement('button');
    btn.className = 'svg-btn';
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    btn.append(svg);
    document.body.append(btn);

    expect(getEventElement(svg)).toBe(svg);
    expect(closestEventTarget(svg, '.svg-btn')).toBe(btn);
  });

  it('returns null for detached Text nodes, Document, non-Node EventTargets, and nullish values', () => {
    const detached = document.createTextNode('orphan');
    expect(getEventElement(detached)).toBeNull();
    expect(getEventElement(document)).toBeNull();
    expect(getEventElement(new EventTarget())).toBeNull();
    expect(getEventElement(null)).toBeNull();
    expect(getEventElement(undefined)).toBeNull();
    expect(closestEventTarget(detached, 'button')).toBeNull();
  });
});

describe('market-chart-interactions.ts (bindMarketChartActivation)', () => {
  const sampleMarket: MarketData = {
    symbol: 'NVDA',
    name: 'NVIDIA',
    display: 'NVDA',
    price: 140,
    change: 2.5,
    sparkline: [135, 138, 140],
  };

  function setup() {
    const content = document.createElement('div');
    const row = h('div', { 'data-market-chart': '0', role: 'button', tabindex: '0' }, 'NVIDIA');
    content.append(row);
    document.body.append(content);
    const openChart = vi.fn();
    bindMarketChartActivation(content, () => [sampleMarket], openChart);
    return { content, row, openChart };
  }

  describe.each([
    ['an element', onElement],
    ['the text in an element', onText],
  ])('events on %s', (_label, dispatch) => {
    it('opens the chart on click', () => {
      const { row, openChart } = setup();
      dispatch(row, clickEvent());
      expect(openChart).toHaveBeenCalledTimes(1);
      expect(openChart).toHaveBeenCalledWith(sampleMarket);
    });

    it('opens the chart on Enter and Space keydown', () => {
      const { row, openChart } = setup();
      dispatch(row, keyEvent('Enter'));
      dispatch(row, keyEvent(' '));
      expect(openChart).toHaveBeenCalledTimes(2);
    });
  });

  describe.each([
    ['detached text', onRemovedText],
    ['non-Node target', onNonNode],
  ])('events on %s', (_label, dispatch) => {
    it('does not throw or open the chart on click', () => {
      const { row, openChart } = setup();
      expect(() => dispatch(row, clickEvent())).not.toThrow();
      expect(openChart).not.toHaveBeenCalled();
    });

    it('does not throw or open the chart on Enter keydown', () => {
      const { row, openChart } = setup();
      expect(() => dispatch(row, keyEvent('Enter'))).not.toThrow();
      expect(openChart).not.toHaveBeenCalled();
    });
  });
});

describe('StrategicPosturePanel.ts handleContentClick', () => {
  function setup() {
    const panel = new StrategicPosturePanel(() => []);
    const el = panel.getElement();
    document.body.append(el);
    const content = el.querySelector<HTMLElement>('.panel-content')!;

    const refreshBtn = h('button', { className: 'posture-refresh-btn' }, 'Refresh');
    const theaterData = JSON.stringify({
      shortName: 'INDOPACOM',
      theaterName: 'Indo-Pacific',
      totalAircraft: 12,
      totalVessels: 4,
      postureLevel: 'elevated',
      strikeCapable: true,
      targetNation: 'Region',
    });
    const deduceBtn = h('button', { className: 'posture-deduce-btn', 'data-theater': theaterData }, 'Deduce');
    const theaterCard = h('div', { className: 'posture-theater', 'data-lat': '25.5', 'data-lon': '121.5' }, 'Taiwan Strait');
    content.append(refreshBtn, deduceBtn, theaterCard);

    const refreshSpy = vi.spyOn(panel, 'refresh').mockResolvedValue();
    const locationSpy = vi.fn();
    panel.setLocationClickHandler(locationSpy);

    return { panel, refreshBtn, deduceBtn, theaterCard, refreshSpy, locationSpy };
  }

  describe.each([
    ['an element', onElement],
    ['the text in an element', onText],
  ])('click on %s', (_label, dispatch) => {
    it('triggers refresh when clicking .posture-refresh-btn', () => {
      const { panel, refreshBtn, refreshSpy } = setup();
      try {
        dispatch(refreshBtn, clickEvent());
        expect(refreshSpy).toHaveBeenCalledTimes(1);
      } finally {
        panel.destroy();
      }
    });

    it('dispatches wm:deduct-context when clicking .posture-deduce-btn', () => {
      const { panel, deduceBtn } = setup();
      const onDeduct = vi.fn();
      document.addEventListener('wm:deduct-context', onDeduct);
      try {
        dispatch(deduceBtn, clickEvent());
        expect(onDeduct).toHaveBeenCalledTimes(1);
      } finally {
        document.removeEventListener('wm:deduct-context', onDeduct);
        panel.destroy();
      }
    });

    it('invokes location click handler when clicking .posture-theater', () => {
      const { panel, theaterCard, locationSpy } = setup();
      try {
        dispatch(theaterCard, clickEvent());
        expect(locationSpy).toHaveBeenCalledWith(25.5, 121.5);
      } finally {
        panel.destroy();
      }
    });
  });

  describe.each([
    ['detached text', onRemovedText],
    ['non-Node target', onNonNode],
  ])('click on %s', (_label, dispatch) => {
    it('does not throw or trigger handlers', () => {
      const { panel, refreshBtn, refreshSpy, locationSpy } = setup();
      try {
        expect(() => dispatch(refreshBtn, clickEvent())).not.toThrow();
        expect(refreshSpy).not.toHaveBeenCalled();
        expect(locationSpy).not.toHaveBeenCalled();
      } finally {
        panel.destroy();
      }
    });
  });
});

describe('soft-wall-controller.ts onFirstClick', () => {
  function setup() {
    const loadBeatPanelSoftWall = vi.fn(async () => ({
      createBeatPanelSoftWall: () => ({
        element: document.createElement('div'),
        refresh: () => {},
        destroy: () => {},
      }),
    }));

    const controller = new SoftWallController({
      isDestroyed: () => false,
      isDesktopApp: false,
      loadBeatPanelSoftWall,
    });

    const contentEl = document.createElement('div');
    const retryBtn = h('button', { 'data-panel-retry': '' }, 'Retry');
    const bodyItem = h('p', {}, 'Headline');
    contentEl.append(retryBtn, bodyItem);
    document.body.append(contentEl);

    const handle = createRegisteredPanelBeatSoftWall({
      panelId: 'strategic-posture',
      contentEl,
      isPanelSuppressed: () => false,
      onRestoreFocus: () => {},
    });
    expect(handle).not.toBeNull();

    return { controller, handle: handle!, retryBtn, bodyItem, loadBeatPanelSoftWall };
  }

  describe.each([
    ['an element', onElement],
    ['the text in an element', onText],
  ])('click on %s', (_label, dispatch) => {
    it('ignores clicks on [data-panel-retry] without throwing or engaging soft wall', () => {
      const { controller, handle, retryBtn, loadBeatPanelSoftWall } = setup();
      try {
        expect(() => dispatch(retryBtn, clickEvent())).not.toThrow();
        expect(loadBeatPanelSoftWall).not.toHaveBeenCalled();
      } finally {
        handle.destroy();
        controller.destroy();
      }
    });

    it('engages the soft wall on regular panel content clicks', () => {
      const { controller, handle, bodyItem, loadBeatPanelSoftWall } = setup();
      try {
        dispatch(bodyItem, clickEvent());
        expect(loadBeatPanelSoftWall).toHaveBeenCalledTimes(1);
      } finally {
        handle.destroy();
        controller.destroy();
      }
    });
  });
});
