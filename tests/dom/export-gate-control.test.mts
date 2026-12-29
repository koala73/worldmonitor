/**
 * T1 (#5634) — DOM-behavioral coverage for `ExportGateControl`.
 *
 * Before this file the locked export control was covered only by
 * source-extraction assertions in `tests/export-gate.test.mts`
 * ("setupExportPanel wiring"), which can go green with the rendered markup
 * broken. What is asserted here is what a locked user actually gets: the copy
 * in the menu, the ARIA the control exposes, when the gate-hit metric fires,
 * and that the CTA runs the injected action.
 *
 * The copy is compared against the real `en.json` strings via the shared
 * i18next singleton — see `helpers/i18n.mts` for why an uninitialised
 * i18next would otherwise make every one of these assertions a false pass.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { ExportGateControl } from '@/components/ExportGateControl';
import { PanelGateReason } from '@/services/panel-gating';

import { initTestI18n, tt } from './helpers/i18n.mts';

beforeAll(async () => {
  await initTestI18n();
});

interface Harness {
  control: ExportGateControl;
  el: HTMLElement;
  onOpen: Mock<() => void>;
  onAction: Mock<() => void>;
}

const live: ExportGateControl[] = [];

function mount(reason: PanelGateReason): Harness {
  const onOpen = vi.fn<() => void>();
  const onAction = vi.fn<() => void>();
  const control = new ExportGateControl({ reason, onOpen, onAction });
  live.push(control);
  const el = control.getElement();
  document.body.appendChild(el);
  return { control, el, onOpen, onAction };
}

const trigger = (el: HTMLElement) => el.querySelector<HTMLButtonElement>('.export-btn')!;
const menu = (el: HTMLElement) => el.querySelector<HTMLElement>('.export-menu')!;
const ctaOf = (el: HTMLElement) => el.querySelector<HTMLButtonElement>('.export-locked-cta')!;
const descOf = (el: HTMLElement) => el.querySelector<HTMLElement>('.export-locked-desc')!;

beforeEach(() => {
  document.body.replaceChildren();
});

afterEach(() => {
  // destroy() detaches the document-level click listener; leaking one across
  // tests would let an earlier control close a later one's menu.
  while (live.length) live.pop()?.destroy();
  document.body.replaceChildren();
});

describe('ExportGateControl — rendered locked state', () => {
  it('renders exactly one locked row — never the format options a locked user must not get', () => {
    const { el } = mount(PanelGateReason.FREE_TIER);

    expect(menu(el).querySelectorAll('.export-locked-state')).toHaveLength(1);
    expect(menu(el).querySelectorAll('.export-option')).toHaveLength(0);
  });

  it('starts closed, with the menu hidden', () => {
    const { el } = mount(PanelGateReason.FREE_TIER);

    expect(menu(el).classList.contains('hidden')).toBe(true);
    expect(trigger(el).getAttribute('aria-expanded')).toBe('false');
  });
});

describe('ExportGateControl — ARIA contract', () => {
  it('announces the lock reason on the trigger rather than hiding the control', () => {
    const { el } = mount(PanelGateReason.PAYMENT_ON_HOLD);

    expect(trigger(el).getAttribute('aria-label')).toBe(
      tt('components.exportGate.lockedAriaLabel', {
        reason: tt('components.billingState.onHoldDesc'),
      }),
    );
    // The reason must be IN the label, not just adjacent to it.
    expect(trigger(el).getAttribute('aria-label')).toContain(
      tt('components.billingState.onHoldDesc'),
    );
  });

  it('marks the trigger as a dialog opener and tracks expansion', () => {
    const { el } = mount(PanelGateReason.FREE_TIER);

    expect(trigger(el).getAttribute('aria-haspopup')).toBe('dialog');
    expect(trigger(el).getAttribute('aria-expanded')).toBe('false');

    trigger(el).click();
    expect(trigger(el).getAttribute('aria-expanded')).toBe('true');

    trigger(el).click();
    expect(trigger(el).getAttribute('aria-expanded')).toBe('false');
  });

  it('re-labels the trigger when the reason changes mid-session', () => {
    const { control, el } = mount(PanelGateReason.FREE_TIER);

    control.update(PanelGateReason.LAPSED);

    expect(trigger(el).getAttribute('aria-label')).toContain(
      tt('components.billingState.lapsedDesc'),
    );
  });
});

describe('ExportGateControl — gate-hit metric', () => {
  it('fires once per open, and never on close', () => {
    const { el, onOpen } = mount(PanelGateReason.FREE_TIER);

    trigger(el).click();
    expect(onOpen).toHaveBeenCalledTimes(1);

    trigger(el).click(); // close
    expect(onOpen).toHaveBeenCalledTimes(1);

    trigger(el).click(); // re-open
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  it('does not fire when a re-render happens while the menu is open', () => {
    const { control, el, onOpen } = mount(PanelGateReason.FREE_TIER);

    trigger(el).click();
    control.update(PanelGateReason.LAPSED);

    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});

describe('ExportGateControl — CTA routing', () => {
  it('runs the injected action and closes the menu', () => {
    const { el, onAction } = mount(PanelGateReason.ANONYMOUS);
    trigger(el).click();

    ctaOf(el).click();

    expect(onAction).toHaveBeenCalledTimes(1);
    expect(menu(el).classList.contains('hidden')).toBe(true);
    expect(trigger(el).getAttribute('aria-expanded')).toBe('false');
  });

  it('routes through the CTA rebuilt by update(), not the reason captured at construction', () => {
    // The control is long-lived: billing state can flip under an open menu.
    // A CTA still wired to the old row would send an on-hold customer to the
    // pricing page instead of the billing portal.
    const { control, el, onAction } = mount(PanelGateReason.ANONYMOUS);
    control.update(PanelGateReason.RENEWAL_FAILED);
    trigger(el).click();

    expect(ctaOf(el).textContent).toBe(tt('components.billingState.manageBilling'));
    ctaOf(el).click();
    expect(onAction).toHaveBeenCalledTimes(1);
  });
});

describe('ExportGateControl — open/close behaviour', () => {
  it('closes on a click outside the control', () => {
    const { el } = mount(PanelGateReason.FREE_TIER);
    trigger(el).click();
    expect(menu(el).classList.contains('hidden')).toBe(false);

    const outside = document.createElement('button');
    document.body.appendChild(outside);
    outside.click();

    expect(menu(el).classList.contains('hidden')).toBe(true);
  });

  it('stays open when the click lands inside the menu', () => {
    const { el } = mount(PanelGateReason.FREE_TIER);
    trigger(el).click();

    descOf(el).click();

    expect(menu(el).classList.contains('hidden')).toBe(false);
  });

  it('update() to the same reason does not rebuild the menu', () => {
    const { control, el } = mount(PanelGateReason.FREE_TIER);
    const before = ctaOf(el);

    control.update(PanelGateReason.FREE_TIER);

    expect(ctaOf(el)).toBe(before);
  });

});

describe('ExportGateControl — teardown', () => {
  it('removes its element and the document listener it registered', () => {
    type Listener = EventListenerOrEventListenerObject;
    const added: Array<[string, Listener]> = [];
    const removed: Array<[string, Listener]> = [];
    const realAdd = document.addEventListener.bind(document);
    const realRemove = document.removeEventListener.bind(document);

    const addSpy = vi.spyOn(document, 'addEventListener').mockImplementation(((
      type: string,
      handler: Listener,
      options?: boolean | AddEventListenerOptions,
    ) => {
      added.push([type, handler]);
      realAdd(type, handler, options);
    }) as typeof document.addEventListener);
    const removeSpy = vi.spyOn(document, 'removeEventListener').mockImplementation(((
      type: string,
      handler: Listener,
      options?: boolean | EventListenerOptions,
    ) => {
      removed.push([type, handler]);
      realRemove(type, handler, options);
    }) as typeof document.removeEventListener);

    const { control, el } = mount(PanelGateReason.FREE_TIER);
    const registered = added.filter(([type]) => type === 'click');
    expect(registered).toHaveLength(1);

    control.destroy();

    expect(el.isConnected).toBe(false);
    // Reference identity, not shape: removeEventListener with a re-bound copy
    // of the handler silently leaves the original attached, which is the
    // classic listener leak this assertion exists to catch.
    const removedClickHandlers = removed.filter(([type]) => type === 'click').map(([, fn]) => fn);
    expect(removedClickHandlers).toContain(registered[0]![1]);

    addSpy.mockRestore();
    removeSpy.mockRestore();
  });

});
