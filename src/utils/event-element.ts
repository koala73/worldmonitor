/**
 * Resolve a DOM event target to its nearest Element.
 *
 * Real pointer and keyboard input aims at an Element, but scripts (such as
 * browser extensions) can dispatch events on a Text node inside an element.
 * Text nodes have no `.closest()`, so handlers that cast `event.target as
 * HTMLElement` throw `TypeError: target.closest is not a function` (#12882,
 * #12893).
 *
 * - Element -> returned as-is
 * - Any other Node (e.g. Text) -> its `parentElement`
 * - Non-Node or null -> `null`
 */
export function getEventElement(target: EventTarget | null | undefined): Element | null {
  if (target instanceof Element) return target;
  if (target instanceof Node) return target.parentElement;
  return null;
}

/**
 * Resolve an event target to its nearest Element and return the closest
 * matching ancestor.
 */
export function closestEventTarget<E extends Element = HTMLElement>(
  target: EventTarget | null | undefined,
  selector: string,
): E | null {
  return getEventElement(target)?.closest<E>(selector) ?? null;
}
