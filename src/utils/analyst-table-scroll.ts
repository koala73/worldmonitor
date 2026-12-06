/**
 * Mark each analyst table scroll box with the side that has more columns past
 * its edge (`more-left`, `more-right`), so the stylesheet fades that edge and
 * the reader can see the table goes on (#12024). The marks follow scrolling.
 *
 * Physical sides, because the fade is a physical gradient: a right-to-left
 * table starts at its right edge, and its scrollLeft runs from 0 to negative.
 */
export function markTableOverflow(root: ParentNode): void {
  for (const box of root.querySelectorAll<HTMLElement>('.chat-table-scroll')) {
    const update = (): void => {
      const hidden = box.scrollWidth - box.clientWidth;
      const scrolled = Math.abs(box.scrollLeft);
      const rtl = getComputedStyle(box).direction === 'rtl';
      const pastStart = hidden > 1 && scrolled > 1;
      const pastEnd = hidden > 1 && scrolled < hidden - 1;
      box.classList.toggle('more-left', rtl ? pastEnd : pastStart);
      box.classList.toggle('more-right', rtl ? pastStart : pastEnd);
    };
    update();
    box.addEventListener('scroll', update, { passive: true });
  }
}
