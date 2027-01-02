import { clearNode, el, formatInt } from './dom';
import { buildExplorerUrl } from './links';
import type { BeatDefinition, Wrapped2026Core, Wrapped2026Inspect } from './types';

export interface InspectDrawerController {
  open: (beat: BeatDefinition, inspect: Wrapped2026Inspect | null, core: Wrapped2026Core) => void;
  close: () => void;
  isOpen: () => boolean;
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function createInspectDrawer(onCloseCallback: () => void): {
  root: HTMLElement;
  controller: InspectDrawerController;
} {
  let openState = false;
  let previouslyFocused: HTMLElement | null = null;
  let inertSiblings: HTMLElement[] = [];
  const backdrop = el('div', { className: 'inspect-backdrop', hidden: true });
  const sheet = el('aside', {
    className: 'inspect-sheet',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-labelledby': 'inspectDrawerTitle',
    hidden: true,
  });

  const titleEl = el('h2', { id: 'inspectDrawerTitle', className: 'inspect-title' }, 'Inspect the signal');
  const closeBtn = el('button', {
    type: 'button',
    className: 'inspect-close',
    'aria-label': 'Close signal inspection drawer',
  }, '×');
  const contentEl = el('div', { className: 'inspect-body' });

  sheet.append(
    el('div', { className: 'inspect-head' },
      el('div', null,
        el('span', { className: 'mono-label' }, 'VERIFIED 2026 TELEMETRY PROVENANCE'),
        titleEl,
      ),
      closeBtn,
    ),
    contentEl,
  );

  const root = el('div', { className: 'inspect-root', 'data-interactive': 'true' }, backdrop, sheet);
  root.addEventListener('pointerdown', (e) => e.stopPropagation());
  root.addEventListener('click', (e) => e.stopPropagation());

  const setBackgroundInert = (inert: boolean) => {
    if (inert) {
      inertSiblings = [];
      const parent = root.parentElement;
      if (parent) {
        for (const child of Array.from(parent.children)) {
          if (child === root || !(child instanceof HTMLElement) || child.inert) continue;
          child.inert = true;
          inertSiblings.push(child);
        }
      }
    } else {
      for (const child of inertSiblings) {
        child.inert = false;
      }
      inertSiblings = [];
    }
  };

  sheet.addEventListener('keydown', (e) => {
    if (!openState || e.key !== 'Tab') return;
    const focusables = Array.from(sheet.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
      .filter((node) => !node.hidden && node.getClientRects().length > 0);
    if (focusables.length === 0) {
      e.preventDefault();
      closeBtn.focus();
      return;
    }
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    const active = document.activeElement as HTMLElement | null;
    if (e.shiftKey) {
      if (!active || active === first || !sheet.contains(active)) {
        e.preventDefault();
        last.focus();
      }
    } else if (!active || active === last || !sheet.contains(active)) {
      e.preventDefault();
      first.focus();
    }
  });

  const close = () => {
    if (!openState) return;
    openState = false;
    setBackgroundInert(false);
    backdrop.hidden = true;
    sheet.hidden = true;
    root.classList.remove('open');
    const restoreTarget = previouslyFocused;
    previouslyFocused = null;
    if (restoreTarget && restoreTarget.isConnected) {
      restoreTarget.focus();
    }
    onCloseCallback();
  };

  closeBtn.addEventListener('click', close);
  backdrop.addEventListener('click', close);

  const open = (beat: BeatDefinition, inspect: Wrapped2026Inspect | null, core: Wrapped2026Core) => {
    const wasOpen = openState;
    if (!wasOpen) {
      previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    openState = true;
    titleEl.textContent = `Beat ${beat.code} — ${beat.eyebrow}`;
    clearNode(contentEl);

    // 1. Key Anchor + Direct Action Links (WorldMonitor Live + Explorer Deep-Link)
    const explorerUrl = buildExplorerUrl(beat.explorerHash);
    const linksRow = el('div', { className: 'inspect-links' },
      el('a', {
        href: beat.wmUrl,
        target: '_blank',
        rel: 'noopener noreferrer',
        className: 'btn-primary-live',
      }, beat.wmCtaLabel),
      explorerUrl
        ? el('a', {
            href: explorerUrl,
            target: '_blank',
            rel: 'noopener noreferrer',
            className: 'btn-explorer-launch',
            'data-explorer-link': 'true',
          }, beat.explorerLabel)
        : null,
    );
    contentEl.appendChild(linksRow);

    // 2. Storylines & Headline Metrics from Pass 1 storylines.json
    if (inspect) {
      const matchedStories = inspect.storylines.filter((s) => beat.storylineIds.includes(s.id));
      for (const st of matchedStories.slice(0, 2)) {
        const metricsList = el('ul', { className: 'inspect-metrics' });
        for (const m of st.headlineMetrics.slice(0, 6)) {
          metricsList.appendChild(
            el('li', null,
              el('span', { className: 'inspect-m-label' }, m.label),
              el('strong', { className: 'inspect-m-val' }, `${m.value}${m.unit ? ` ${m.unit}` : ''}`),
              el('span', { className: 'mono-dim' }, `${m.source}${m.period ? ` · ${m.period}` : m.as_of ? ` · ${m.as_of}` : ''}`),
            ),
          );
        }

        const caveatsList = el('ul', { className: 'inspect-caveats' });
        for (const cv of st.caveats) {
          caveatsList.appendChild(el('li', null, cv));
        }

        contentEl.appendChild(
          el('section', { className: 'inspect-section' },
            el('h3', null, `${st.title} (${st.eventCount} events)`),
            el('p', { className: 'inspect-summary' }, st.summary),
            metricsList,
            caveatsList,
          ),
        );
      }

      // 3. Beat 6 wide_coverage.csv audit table
      if (beat.index === 5 && inspect.wideCoverage.length > 0) {
        const wList = el('ul', { className: 'inspect-metrics' });
        for (const w of inspect.wideCoverage) {
          wList.appendChild(
            el('li', null,
              el('span', { className: 'inspect-m-label' }, `${w.date} · ${w.account}`),
              el('span', { className: 'mono-dim' }, `Below Major bar: ${w.rationale}${w.sites ? ` (${formatInt(w.sites)} sites)` : ''}`),
            ),
          );
        }
        contentEl.appendChild(
          el('section', { className: 'inspect-section' },
            el('h3', null, 'All 9 Wide-Coverage Below-Bar Stories (wide_coverage.csv)'),
            wList,
          ),
        );
      }

      // 4. Featured verified event citations
      const featured = beat.featuredEventIds
        .map((id) => inspect.featuredEvents[id])
        .filter((x): x is NonNullable<typeof x> => Boolean(x));
      if (featured.length > 0) {
        const evList = el('ul', { className: 'inspect-events' });
        for (const ev of featured) {
          evList.appendChild(
            el('li', null,
              el('div', { className: 'inspect-ev-top' },
                el('span', { className: 'mono-label' }, `${ev.date} · ${ev.tier.toUpperCase()}`),
                ev.breadth ? el('span', { className: 'mono-dim' }, `${formatInt(ev.breadth)} sites`) : null,
              ),
              el('p', null, ev.account),
              ev.toll ? el('div', { className: 'mono-val accent-critical' }, `Toll: ${ev.toll}${ev.tollAsOf ? ` (as of ${ev.tollAsOf})` : ''}`) : null,
              el('div', { className: 'inspect-sources' },
                ev.urlPrimary
                  ? el('a', { href: ev.urlPrimary, target: '_blank', rel: 'noopener noreferrer' }, `Primary: ${ev.sourcePrimary}`)
                  : el('span', null, `Primary: ${ev.sourcePrimary}`),
                ev.sourceSecondary
                  ? (ev.urlSecondary
                    ? el('a', { href: ev.urlSecondary, target: '_blank', rel: 'noopener noreferrer' }, ` · Secondary: ${ev.sourceSecondary}`)
                    : el('span', null, ` · Secondary: ${ev.sourceSecondary}`))
                  : null,
              ),
            ),
          );
        }
        contentEl.appendChild(
          el('section', { className: 'inspect-section' },
            el('h3', null, 'Verified Source Citations (events.csv)'),
            evList,
          ),
        );
      }

      // 5. Global Data Integrity Invariants + Country Lens Caveats
      const invList = el('ul', { className: 'inspect-caveats' });
      const caveats = [
        ...new Set([
          core.meta.caveats.lensNotes,
          core.meta.caveats.noFabricated,
          ...inspect.invariants,
        ]),
      ];
      for (const inv of caveats) {
        if (inv) invList.appendChild(el('li', null, inv));
      }
      contentEl.appendChild(
        el('section', { className: 'inspect-section' },
          el('h3', null, 'Data Boundaries & Caveats'),
          invList,
        ),
      );
    } else {
      contentEl.appendChild(
        el('section', { className: 'inspect-section' },
          el('h3', null, 'Archive Summary'),
          el('p', { className: 'inspect-summary' }, core.meta.caveats.noFabricated),
          el('p', { className: 'inspect-summary' }, core.meta.caveats.lensNotes),
          el('p', { className: 'inspect-summary' }, core.meta.caveats.suezNote),
        ),
      );
    }

    backdrop.hidden = false;
    sheet.hidden = false;
    root.classList.add('open');
    if (!wasOpen) setBackgroundInert(true);
    closeBtn.focus();
  };

  return {
    root,
    controller: {
      open,
      close,
      isOpen: () => openState,
    },
  };
}
