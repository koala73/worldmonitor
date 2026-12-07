/**
 * Mark each analyst table scroll box with the side that has more columns past
 * its edge (`more-left`, `more-right`), so the stylesheet fades that edge and
 * the reader can see the table goes on (#12024). The marks follow scrolling,
 * and a resize: a panel that narrows or widens moves the edge without any
 * scroll event, and a hidden panel shows again at a new size.
 *
 * Physical sides, because the fade is a physical gradient: a right-to-left
 * table starts at its right edge, and its scrollLeft runs from 0 to negative.
 */
const updaters = new WeakMap<Element, () => void>();
/** Boxes under watch. A streaming answer replaces its boxes on every frame. */
const watched = new Set<Element>();
let resizeObserver: ResizeObserver | null = null;

function unwatch(box: Element): void {
  resizeObserver?.unobserve(box);
  watched.delete(box);
}

function watchSize(box: Element): void {
  if (typeof ResizeObserver === 'undefined') return;
  resizeObserver ??= new ResizeObserver((entries) => {
    for (const { target } of entries) {
      if (target.isConnected) updaters.get(target)?.();
      else unwatch(target);
    }
  });
  resizeObserver.observe(box);
  watched.add(box);
}

export function markTableOverflow(root: ParentNode): void {
  for (const box of watched) if (!box.isConnected) unwatch(box);
  for (const box of root.querySelectorAll<HTMLElement>('.chat-table-scroll')) {
    if (updaters.has(box)) continue;
    const update = (): void => {
      const hidden = box.scrollWidth - box.clientWidth;
      const scrolled = Math.abs(box.scrollLeft);
      const rtl = getComputedStyle(box).direction === 'rtl';
      const pastStart = hidden > 1 && scrolled > 1;
      const pastEnd = hidden > 1 && scrolled < hidden - 1;
      box.classList.toggle('more-left', rtl ? pastEnd : pastStart);
      box.classList.toggle('more-right', rtl ? pastStart : pastEnd);
    };
    updaters.set(box, update);
    update();
    box.addEventListener('scroll', update, { passive: true });
    watchSize(box);
  }
}

/**
 * Each table box's horizontal offset, in document order. A streaming answer
 * replaces its tables on every frame, and the final render replaces them once
 * more, so the panel reads the offsets before a render and puts them back
 * after it: a reader scrolling a table mid-answer keeps their place. Offsets
 * are kept as is, so a right-to-left table keeps its negative one.
 */
export function tableScrollOffsets(root: ParentNode): number[] {
  return [...root.querySelectorAll<HTMLElement>('.chat-table-scroll')].map((box) => box.scrollLeft);
}

/** Put back offsets read by tableScrollOffsets; a table that is new stays at its start. */
export function restoreTableScroll(root: ParentNode, offsets: readonly number[]): void {
  root.querySelectorAll<HTMLElement>('.chat-table-scroll').forEach((box, i) => {
    const left = offsets[i];
    if (left) box.scrollLeft = left;
  });
}
