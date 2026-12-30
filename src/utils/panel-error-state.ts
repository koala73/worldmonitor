import { type DomChild, h } from './dom-utils';

/** The error a panel shows in place of its content, for a mounted panel and for one whose code never arrived. */
export function panelErrorState(message: string, ...children: DomChild[]): HTMLElement {
  return h('div', { className: 'panel-error-state' },
    h('div', { className: 'panel-loading-radar panel-error-radar' },
      h('div', { className: 'panel-radar-sweep' }),
      h('div', { className: 'panel-radar-dot error' }),
    ),
    h('div', { className: 'panel-error-msg' }, message),
    ...children,
  );
}
