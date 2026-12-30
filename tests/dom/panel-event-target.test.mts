/**
 * Panel mouse handlers when `event.target` is not an Element.
 *
 * The browser aims real mouse input at an element, but a script can dispatch on
 * the Text node inside it. Text has no closest(), so the drag and retry
 * handlers threw (WORLDMONITOR-1NH, WORLDMONITOR-1NG). An event on text must act
 * like an event on the element around it.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import { PanelLayoutManager } from '@/app/panel-layout';
import { Panel } from '@/components/Panel';
import { type DomProps, h } from '@/utils/dom-utils';
import { initTestI18n } from './helpers/i18n.mts';

beforeAll(initTestI18n);

const makeDraggable = Reflect.get(PanelLayoutManager.prototype, 'makeDraggable') as
  (this: { panelDragCleanupHandlers: Array<() => void> }, el: HTMLElement, key: string) => void;

class RetryPanel extends Panel {
  constructor(onRetry: () => void) {
    super({ id: 'event-target', title: 'Event target' });
    this.setRetryCallback(onRetry);
  }
}

let panel: HTMLElement;
let retry: Mock<() => void>;
let cleanups: Array<() => void>;

beforeEach(() => {
  retry = vi.fn();
  const instance = new RetryPanel(retry);
  panel = instance.getElement();
  document.body.append(panel);
  cleanups = [() => instance.destroy()];
  makeDraggable.call({ panelDragCleanupHandlers: cleanups }, panel, 'event-target');
});

afterEach(() => {
  for (const cleanup of cleanups) cleanup();
  document.body.replaceChildren();
});

/** Add an element with a text label to the panel body. */
function add(tag: string, props: DomProps = {}): HTMLElement {
  const el = h(tag, props, 'Label');
  panel.querySelector('.panel-content')!.append(el);
  return el;
}

const mouse = (type: string, clientX = 0): MouseEvent =>
  new MouseEvent(type, { bubbles: true, clientX }); // pragma: allowlist secret

/** Sends `event` so that the panel's handler sees a particular kind of target. */
type Dispatch = (el: HTMLElement, event: MouseEvent) => void;

const onElement: Dispatch = (el, event) => { el.dispatchEvent(event); };
const onText: Dispatch = (el, event) => { el.firstChild!.dispatchEvent(event); };
const onRemovedText: Dispatch = (el, event) => {
  const text = el.firstChild!;
  el.addEventListener(event.type, () => text.remove());
  text.dispatchEvent(event);
};
const onNonNode: Dispatch = (el, event) => {
  Object.defineProperty(event, 'target', { value: new EventTarget() });
  el.dispatchEvent(event);
};

/** Press on `el`, then move past the drag threshold. */
function pressAndMove(dispatch: Dispatch, el: HTMLElement): void {
  dispatch(el, mouse('mousedown'));
  document.dispatchEvent(mouse('mousemove', 50));
}

describe.each([
  ['an element', onElement],
  ['the text in an element', onText],
])('mouse events on %s', (_target, dispatch) => {
  it('drag the panel from its body', () => {
    pressAndMove(dispatch, add('p'));
    expect(panel.classList).toContain('dragging-source');
  });

  it('drag the panel from its move button', () => {
    pressAndMove(dispatch, panel.querySelector<HTMLElement>('.panel-move-btn')!);
    expect(panel.classList).toContain('dragging-source');
  });

  it.each(['button', 'a', 'input', 'select', 'textarea'])('do not drag the panel from <%s>', (tag) => {
    pressAndMove(dispatch, add(tag));
    expect(panel.classList).not.toContain('dragging-source');
  });

  it.each(['panel-resize-handle', 'panel-col-resize-handle'])('do not drag the panel from .%s', (className) => {
    pressAndMove(dispatch, add('div', { className }));
    expect(panel.classList).not.toContain('dragging-source');
  });

  it('retry from the retry control', () => {
    dispatch(add('button', { 'data-panel-retry': '' }), mouse('click'));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('do not retry from anything else', () => {
    dispatch(add('button'), mouse('click'));
    expect(retry).not.toHaveBeenCalled();
  });
});

describe.each([
  ['text removed before the handler runs', onRemovedText],
  ['a target that is not a DOM node', onNonNode],
])('mouse events on %s', (_target, dispatch) => {
  it('do not drag the panel', () => {
    pressAndMove(dispatch, add('p'));
    expect(panel.classList).not.toContain('dragging-source');
  });

  it('do not retry', () => {
    dispatch(add('button', { 'data-panel-retry': '' }), mouse('click'));
    expect(retry).not.toHaveBeenCalled();
  });
});
