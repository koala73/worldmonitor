import './bootstrap/abort-signal-fallbacks';
import './bootstrap/dom-fallbacks';
import './wrapped/wrapped-2026.css';
import type { Topology } from 'topojson-specification';
import { guessWindowCodeFromTimezone } from './wrapped/archetypes';
import { BEATS } from './wrapped/beats';
import { appendChildren, clearNode, el, prefersReducedMotion } from './wrapped/dom';
import { createInspectDrawer } from './wrapped/inspect-drawer';
import { renderInstrument } from './wrapped/instruments';
import { buildExplorerUrl } from './wrapped/links';
import {
  ensureCardFontsLoaded,
  exportShareCardPng,
  exportStoryPackPng,
  type EvidenceCardKind,
  type ShareCardFormat,
} from './wrapped/share-card-renderer';
import type { BeatDefinition, ChronicleEvent, Wrapped2026Chronicle, Wrapped2026Core, Wrapped2026Inspect } from './wrapped/types';
import { WorldStage } from './wrapped/world-stage';

const AUTO_ADVANCE_MS = 10500;
const FETCH_TIMEOUT_MS = 15_000;

interface AppState {
  beatIndex: number;
  paused: boolean;
  selectedWindowCode: string;
  progress: number;
}

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} loading ${url}`);
  return (await res.json()) as T;
}

function parseInitialParams(availableWindows: ReadonlySet<string>): {
  beatIndex: number;
  windowCode: string;
} {
  const params = new URLSearchParams(window.location.search);
  const rawBeat = Number.parseInt(params.get('b') ?? '', 10);
  const beatIndex = Number.isInteger(rawBeat) && rawBeat >= 1 && rawBeat <= BEATS.length
    ? rawBeat - 1
    : 0;
  const rawCountry = (params.get('c') ?? params.get('country') ?? '').trim().toUpperCase();
  const windowCode = rawCountry && availableWindows.has(rawCountry)
    ? rawCountry
    : guessWindowCodeFromTimezone(availableWindows);
  return { beatIndex, windowCode };
}

function syncUrlQuery(beatIndex: number, windowCode: string): void {
  try {
    const url = new URL(window.location.href);
    url.searchParams.set('b', String(beatIndex + 1));
    url.searchParams.set('c', windowCode);
    url.searchParams.delete('country');
    window.history.replaceState(null, '', url.toString());
  } catch {
    // Ignore history restrictions
  }
}

const BEAT_CARD_KINDS: readonly EvidenceCardKind[] = [
  'pulse',
  'hormuz',
  'decoy',
  'hazards',
  'conflicts',
  'blindspot',
  'markets',
  'artemis',
  'receipt',
];

function evidenceKindForBeat(beatIndex: number): EvidenceCardKind {
  return BEAT_CARD_KINDS[beatIndex] ?? 'receipt';
}

async function boot(): Promise<void> {
  const root = document.getElementById('wrappedRoot');
  if (!root) return;

  let core: Wrapped2026Core;
  let topo: Topology;
  try {
    [core, topo] = await Promise.all([
      fetchJson<Wrapped2026Core>('/data/wrapped-2026/core.json'),
      fetchJson<Topology>('/data/countries-110m.json'),
    ]);
  } catch (err) {
    clearNode(root);
    root.appendChild(
      el('div', { className: 'wrapped-error' },
        el('h1', null, 'Unable to load 2026 data'),
        el('p', null, err instanceof Error ? err.message : 'Please reload.'),
      ),
    );
    return;
  }

  let inspectData: Wrapped2026Inspect | null = null;
  let inspectPromise: Promise<Wrapped2026Inspect | null> | null = null;
  const loadInspect = (): Promise<Wrapped2026Inspect | null> => {
    if (inspectData) return Promise.resolve(inspectData);
    if (!inspectPromise) {
      inspectPromise = fetchJson<Wrapped2026Inspect>('/data/wrapped-2026/inspect.json')
        .then((d) => {
          inspectData = d;
          return d;
        })
        .catch(() => {
          inspectPromise = null;
          return null;
        });
    }
    return inspectPromise;
  };

  // Every verified story of the year: fetched the first time a country page needs more than its five.
  let chroniclePromise: Promise<ChronicleEvent[] | null> | null = null;
  const loadChronicle = (): Promise<ChronicleEvent[] | null> => {
    if (!chroniclePromise) {
      chroniclePromise = fetchJson<Wrapped2026Chronicle>('/data/wrapped-2026/chronicle.json')
        .then((d) => d.events)
        .catch(() => {
          chroniclePromise = null;
          return null;
        });
    }
    return chroniclePromise;
  };

  const schedulePrefetch = () => {
    void loadInspect();
    void ensureCardFontsLoaded();
  };
  const ric = (globalThis as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback;
  if (typeof ric === 'function') ric(schedulePrefetch, { timeout: 1500 });
  else globalThis.setTimeout(schedulePrefetch, 700);

  const availableWindows = new Set(Object.keys(core.windows));
  const initial = parseInitialParams(availableWindows);
  const reduced = prefersReducedMotion();

  const state: AppState = {
    beatIndex: initial.beatIndex,
    paused: reduced || initial.beatIndex === BEATS.length - 1,
    selectedWindowCode: initial.windowCode,
    progress: 0,
  };

  clearNode(root);

  // Persistent shared Canvas2D stage
  const bgCanvas = el('canvas', { className: 'wrapped-bg-canvas', 'aria-hidden': 'true' }) as HTMLCanvasElement;

  // 9-segment top story progress bar
  const progressBars: HTMLElement[] = [];
  const progressStrip = el('div', { className: 'story-progress', role: 'presentation' });
  BEATS.forEach((b) => {
    const fill = el('div', { className: 'story-progress-fill' });
    progressBars.push(fill);
    const seg = el('button', {
      type: 'button',
      className: 'story-progress-seg',
      'aria-label': `Jump to slide ${b.code}: ${b.eyebrow}`,
    }, fill);
    seg.addEventListener('click', (e) => {
      e.stopPropagation();
      goToBeat(b.index);
    });
    progressStrip.appendChild(seg);
  });

  // Top bar: Brand + Desktop chapter dots + Clear "Your Country" button + Pause + Share
  const chapterRail = el('nav', { className: 'chapter-rail', 'aria-label': '2026 chapters' });
  const chapterBtns: HTMLButtonElement[] = [];
  BEATS.forEach((b) => {
    const btn = el('button', {
      type: 'button',
      className: 'chapter-btn',
      'data-beat-btn': String(b.index + 1),
    }, b.code) as HTMLButtonElement;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      goToBeat(b.index);
    });
    chapterBtns.push(btn);
    chapterRail.appendChild(btn);
  });

  const beatCounterEl = el('span', { className: 'beat-counter' }, '01 / 09');
  const yourCountryBtn = el('button', {
    type: 'button',
    className: 'top-pill',
    'aria-label': 'Jump to Your Country in 2026',
  }, 'Your Country');
  yourCountryBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    goToBeat(BEATS.length - 1);
  });

  const pauseBtn = el('button', {
    type: 'button',
    className: 'top-icon-btn',
    'aria-label': 'Pause or resume',
  }, state.paused ? '▶' : '⏸');
  pauseBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    state.paused = !state.paused;
    pauseBtn.textContent = state.paused ? '▶' : '⏸';
    if (!state.paused) ensureProgressLoop();
  });

  const shareBeatIcon = el('span', { className: 'top-save-icon', 'aria-hidden': 'true' }, '↓');
  const shareBeatLabel = el('span', { className: 'top-save-label' }, 'Save card');
  const shareBeatBtn = el('button', {
    type: 'button',
    className: 'top-pill top-save-btn',
    'data-testid': 'top-save-card-btn',
    title: 'Save PNG card for this slide (S)',
    'aria-label': 'Save current slide card as PNG',
  }, shareBeatIcon, shareBeatLabel) as HTMLButtonElement;

  const topBar = el('header', { className: 'wrapped-topbar' },
    el('div', { className: 'brand-group' },
      el('a', { href: 'https://www.worldmonitor.app/', className: 'wm-brand-link' },
        el('span', { className: 'wm-pulse-dot', 'aria-hidden': 'true' }),
        el('span', { className: 'wm-brand-text' }, 'WORLDMONITOR'),
      ),
      el('span', { className: 'brand-sep', 'aria-hidden': 'true' }, '·'),
      el('span', { className: 'brand-title' }, 'WORLD WRAPPED 2026'),
      beatCounterEl,
    ),
    chapterRail,
    el('div', { className: 'top-actions' }, yourCountryBtn, pauseBtn, shareBeatBtn),
  );

  // Desktop side-chevrons for effortless clicking
  const sidePrev = el('button', {
    type: 'button',
    className: 'side-chevron left',
    'aria-label': 'Previous slide',
  }, '‹') as HTMLButtonElement;
  const sideNext = el('button', {
    type: 'button',
    className: 'side-chevron right',
    'aria-label': 'Next slide',
  }, '›') as HTMLButtonElement;
  sidePrev.addEventListener('click', (e) => {
    e.stopPropagation();
    goToBeat(state.beatIndex - 1);
  });
  sideNext.addEventListener('click', (e) => {
    e.stopPropagation();
    if (state.beatIndex === BEATS.length - 1) goToBeat(0);
    else goToBeat(state.beatIndex + 1);
  });

  // Main responsive stage
  const narrativeSlot = el('section', { className: 'narrative-slot', 'aria-live': 'polite' });
  const instrumentSlot = el('section', { className: 'instrument-slot' });
  const stageBody = el('main', { className: 'wrapped-stage-grid' }, narrativeSlot, instrumentSlot);

  // Bottom navigation bar (never dead on Beat 9 -> turns into Replay ↺)
  const prevBtn = el('button', {
    type: 'button',
    className: 'nav-arrow-btn',
    'data-testid': 'prev-beat-btn',
    'aria-label': 'Previous slide',
  }, '← Back') as HTMLButtonElement;
  const nextBtn = el('button', {
    type: 'button',
    className: 'nav-arrow-btn primary',
    'data-testid': 'next-beat-btn',
    'aria-label': 'Next slide',
  }, 'Next →') as HTMLButtonElement;

  prevBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    goToBeat(state.beatIndex - 1);
  });
  nextBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (state.beatIndex === BEATS.length - 1) goToBeat(0);
    else goToBeat(state.beatIndex + 1);
  });

  const footerBar = el('footer', { className: 'wrapped-footer' },
    el('span', { className: 'kbd-hints' }, '← / → keys or Scroll · Space pause · S save PNG'),
    el('div', { className: 'nav-arrows' }, prevBtn, nextBtn),
  );

  const { root: drawerRoot, controller: drawer } = createInspectDrawer(() => {});

  const shell = el('div', { className: 'wrapped-shell' },
    bgCanvas,
    progressStrip,
    topBar,
    sidePrev,
    sideNext,
    stageBody,
    footerBar,
    drawerRoot,
  );
  root.appendChild(shell);

  const stage = new WorldStage({ canvas: bgCanvas, core, topo });
  window.addEventListener('resize', () => stage.resize(), { passive: true });

  let inspectRequestSeq = 0;
  const openCurrentInspect = async () => {
    state.paused = true;
    pauseBtn.textContent = '▶';
    const targetIndex = state.beatIndex;
    const beat = BEATS[targetIndex]!;
    const reqId = ++inspectRequestSeq;
    const loaded = await loadInspect();
    if (reqId !== inspectRequestSeq || state.beatIndex !== targetIndex) return;
    drawer.open(beat, loaded, core);
  };

  const handleExportCard = async (format: ShareCardFormat, kind: EvidenceCardKind) => {
    const win = core.windows[state.selectedWindowCode] ?? core.windows['GLOBAL']!;
    return exportShareCardPng({
      format,
      kind,
      core,
      windowData: win,
      landGeo: stage.getLandGeo(),
      preferNativeShare: format === '9:16' && window.innerWidth < 768,
    });
  };

  const handleExportStoryPack = async () => {
    const win = core.windows[state.selectedWindowCode] ?? core.windows['GLOBAL']!;
    return exportStoryPackPng({
      core,
      windowData: win,
      landGeo: stage.getLandGeo(),
      preferNativeShare: window.innerWidth < 768,
    });
  };

  shareBeatBtn.addEventListener('click', async (e) => {
    e.stopPropagation();
    const fmt: ShareCardFormat = window.innerWidth < 768 ? '9:16' : '16:9';
    shareBeatBtn.disabled = true;
    shareBeatIcon.textContent = '…';
    shareBeatLabel.textContent = 'Saving';
    try {
      const res = await handleExportCard(fmt, evidenceKindForBeat(state.beatIndex));
      if (res.method !== 'cancelled') {
        shareBeatIcon.textContent = '✓';
        shareBeatLabel.textContent = 'Saved';
        window.setTimeout(() => {
          shareBeatIcon.textContent = '↓';
          shareBeatLabel.textContent = 'Save card';
        }, 1600);
      } else {
        shareBeatIcon.textContent = '↓';
        shareBeatLabel.textContent = 'Save card';
      }
    } catch {
      shareBeatIcon.textContent = '↓';
      shareBeatLabel.textContent = 'Save card';
    } finally {
      shareBeatBtn.disabled = false;
    }
  });

  function renderNarrative(beat: BeatDefinition): void {
    clearNode(narrativeSlot);
    const explorerHref = buildExplorerUrl(beat.explorerHash);

    const inspectBtn = el('button', {
      type: 'button',
      className: 'btn-inspect',
      'data-testid': 'inspect-signal-btn',
    }, 'Sources & data');
    inspectBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void openCurrentInspect();
    });

    const liveLink = el('a', {
      href: beat.wmUrl,
      target: '_blank',
      rel: 'noopener noreferrer',
      className: 'btn-live-subtle',
      'data-testid': 'wm-live-cta',
    }, beat.wmCtaLabel);
    liveLink.addEventListener('click', (e) => e.stopPropagation());

    // Every beat (01–08) gets direct, unmistakable 16:9 and 9:16 PNG card save buttons for that exact beat.
    // (Beat 09 already renders its dedicated country card dock with 9:16, 16:9, and 4-card pack buttons.)
    let saveGroup: HTMLElement | null = null;
    if (beat.index < BEATS.length - 1) {
      const kind = evidenceKindForBeat(beat.index);
      const makeBeatSaveBtn = (label: string, fmt: ShareCardFormat, testId: string) => {
        const btn = el('button', {
          type: 'button',
          className: 'btn-save-card',
          'data-testid': testId,
          'aria-label': `Save slide ${beat.code} as ${fmt} PNG card`,
        }, label) as HTMLButtonElement;
        btn.addEventListener('click', async (e) => {
          e.stopPropagation();
          btn.disabled = true;
          const prevText = btn.textContent ?? label;
          btn.textContent = 'Saving…';
          try {
            const res = await handleExportCard(fmt, kind);
            btn.textContent = res.method === 'cancelled' ? prevText : '✓ Saved';
            window.setTimeout(() => { btn.textContent = prevText; }, 1600);
          } catch {
            btn.textContent = prevText;
          } finally {
            btn.disabled = false;
          }
        });
        return btn;
      };
      saveGroup = el('div', { className: 'beat-save-group' },
        makeBeatSaveBtn('↓ Save 16:9', '16:9', 'beat-export-16x9'),
        makeBeatSaveBtn('9:16', '9:16', 'beat-export-9x16'),
      );
    }

    const explorerLink = explorerHref
      ? el('a', {
          href: explorerHref,
          target: '_blank',
          rel: 'noopener noreferrer',
          className: 'btn-explorer-subtle',
          'data-explorer-link': 'true',
        }, beat.explorerLabel)
      : null;
    explorerLink?.addEventListener('click', (e) => e.stopPropagation());

    appendChildren(narrativeSlot, [
      el('div', { className: `beat-eyebrow tone-${beat.tone}` }, beat.eyebrow),
      el('div', { className: `hero-stat-sculpture tone-${beat.tone}` }, beat.heroStat),
      el('h1', { className: 'beat-headline', 'data-testid': 'beat-headline' }, beat.headline),
      el('p', { className: 'beat-caption' }, beat.heroCaption),
      el('div', { className: 'beat-actions' }, saveGroup, inspectBtn, liveLink),
      explorerLink ? el('div', { className: 'beat-explorer-row' }, explorerLink) : null,
      beat.footnote ? el('div', { className: 'beat-footnote' }, beat.footnote) : null,
    ]);
  }

  function triggerSlideTransition(dir: 'next' | 'prev'): void {
    if (reduced) return;
    stageBody.classList.remove('slide-in-next', 'slide-in-prev');
    // Force single reflow so CSS keyframe replays on every beat click
    void stageBody.offsetWidth;
    stageBody.classList.add(dir === 'next' ? 'slide-in-next' : 'slide-in-prev');
  }

  function renderBeat(dir?: 'next' | 'prev'): void {
    const beat = BEATS[state.beatIndex]!;
    state.progress = 0;

    shell.dataset.beat = beat.code;
    shell.dataset.tone = beat.tone;
    beatCounterEl.textContent = `${beat.code} / 0${BEATS.length}`;
    shareBeatBtn.title = `Save slide ${beat.code} PNG card (S)`;
    shareBeatBtn.setAttribute('aria-label', `Save slide ${beat.code} card as PNG`);
    prevBtn.disabled = state.beatIndex === 0;
    sidePrev.disabled = state.beatIndex === 0;
    nextBtn.disabled = false;
    nextBtn.textContent = state.beatIndex === BEATS.length - 1
      ? 'Replay ↺'
      : state.beatIndex === BEATS.length - 2
        ? 'Your Country →'
        : 'Next →';
    sideNext.textContent = state.beatIndex === BEATS.length - 1 ? '↺' : '›';

    chapterBtns.forEach((b, i) => {
      b.classList.toggle('active', i === state.beatIndex);
      b.classList.toggle('done', i < state.beatIndex);
      b.setAttribute('aria-current', i === state.beatIndex ? 'step' : 'false');
    });

    progressBars.forEach((bar, i) => {
      bar.style.transform = i < state.beatIndex ? 'scaleX(1)' : 'scaleX(0)';
    });

    if (state.beatIndex === BEATS.length - 1) {
      state.paused = true;
      pauseBtn.textContent = '▶';
    }

    stage.setBeat(state.beatIndex, beat.camera);
    renderNarrative(beat);

    clearNode(instrumentSlot);
    const inst = renderInstrument(state.beatIndex, {
      core,
      stage,
      selectedWindowCode: state.selectedWindowCode,
      onUserInteract: () => {
        if (!state.paused) {
          state.paused = true;
          pauseBtn.textContent = '▶';
        }
      },
      onSelectWindow: (code: string) => {
        if (!core.windows[code]) return;
        const active = document.activeElement as HTMLElement | null;
        const restoreKind = active instanceof HTMLSelectElement
          ? 'select'
          : active?.dataset.windowCode
            ? 'chip'
            : active?.closest('[data-testid="country-orbit"]')
              ? 'orbit'
              : null;
        state.selectedWindowCode = code;
        syncUrlQuery(state.beatIndex, code);
        renderBeat();
        if (restoreKind === 'select') {
          instrumentSlot.querySelector<HTMLSelectElement>('select')?.focus();
        } else if (restoreKind === 'chip') {
          (instrumentSlot.querySelector<HTMLElement>(`[data-window-code="${CSS.escape(code)}"]`)
            ?? instrumentSlot.querySelector<HTMLSelectElement>('select'))?.focus();
        } else if (restoreKind === 'orbit') {
          (instrumentSlot.querySelector<HTMLElement>('[data-testid="country-orbit"] button')
            ?? instrumentSlot.querySelector<HTMLSelectElement>('select'))?.focus();
        }
      },
      onExportCard: handleExportCard,
      onExportStoryPack: handleExportStoryPack,
      onOpenInspect: () => { void openCurrentInspect(); },
      loadChronicle,
    });
    instrumentSlot.appendChild(inst);
    stageBody.scrollTop = 0;

    if (dir) triggerSlideTransition(dir);
    syncUrlQuery(state.beatIndex, state.selectedWindowCode);
  }

  function goToBeat(nextIdx: number): void {
    const clamped = Math.max(0, Math.min(BEATS.length - 1, nextIdx));
    if (clamped === state.beatIndex) return;
    inspectRequestSeq += 1;
    const dir: 'next' | 'prev' = clamped > state.beatIndex ? 'next' : 'prev';
    if (drawer.isOpen()) drawer.close();
    state.beatIndex = clamped;
    renderBeat(dir);
  }

  // Smooth auto-advance bar (paused initially on reduced-motion or final slide; starts if user explicitly clicks Play)
  let lastTick = performance.now();
  let progressLoopStarted = false;
  const tickProgress = (now: number) => {
    const dtMs = Math.min(100, now - lastTick);
    lastTick = now;
    if (!state.paused && !drawer.isOpen() && state.beatIndex < BEATS.length - 1) {
      state.progress += dtMs / AUTO_ADVANCE_MS;
      const activeBar = progressBars[state.beatIndex];
      if (activeBar) activeBar.style.transform = `scaleX(${Math.min(1, state.progress).toFixed(4)})`;
      if (state.progress >= 1) goToBeat(state.beatIndex + 1);
    }
    requestAnimationFrame(tickProgress);
  };
  const ensureProgressLoop = () => {
    if (progressLoopStarted) return;
    progressLoopStarted = true;
    lastTick = performance.now();
    requestAnimationFrame(tickProgress);
  };
  if (!reduced) ensureProgressLoop();

  // A box that scrolls keeps the wheel and the up and down arrows: the story list, the country page.
  // Checking one named box was not enough. On the country page that box does not scroll and the
  // one around it does, so every upward wheel dropped back a card.
  const isInsideScrollingBox = (target: EventTarget | null): boolean => {
    for (let node = target instanceof HTMLElement ? target : null; node && node !== shell; node = node.parentElement) {
      if (node.scrollHeight <= node.clientHeight + 2) continue;
      const overflowY = getComputedStyle(node).overflowY;
      if (overflowY === 'auto' || overflowY === 'scroll') return true;
    }
    return false;
  };

  // Keyboard navigation
  window.addEventListener('keydown', (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement || e.target instanceof HTMLTextAreaElement) return;
    if (e.key === 'Escape' && drawer.isOpen()) {
      drawer.close();
      return;
    }
    if (drawer.isOpen()) return;
    // Up and down scroll the box that holds the focus. Left and right always turn the card.
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && isInsideScrollingBox(e.target)) return;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      e.preventDefault();
      goToBeat(state.beatIndex + 1);
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      e.preventDefault();
      goToBeat(state.beatIndex - 1);
    } else if (e.key === ' ') {
      const target = e.target as HTMLElement | null;
      if (target?.closest('button, a[href], summary, [role="button"], [role="link"]')) return;
      e.preventDefault();
      state.paused = !state.paused;
      pauseBtn.textContent = state.paused ? '▶' : '⏸';
      if (!state.paused) ensureProgressLoop();
    } else if (e.key.toLowerCase() === 'i') {
      e.preventDefault();
      void openCurrentInspect();
    } else if (e.key.toLowerCase() === 's') {
      e.preventDefault();
      const fmt: ShareCardFormat = window.innerWidth < 768 ? '9:16' : '16:9';
      void handleExportCard(fmt, evidenceKindForBeat(state.beatIndex));
    } else if (/^[1-9]$/.test(e.key)) {
      goToBeat(Number(e.key) - 1);
    }
  });

  // Desktop wheel beat switch (never hijack vertical scrolling inside a scrollable panel like Beat 9)
  let lastWheelMs = -Infinity; // 0 would swallow a wheel in the first half second after load
  shell.addEventListener('wheel', (e) => {
    if (drawer.isOpen() || window.innerWidth < 900) return;
    if (isInsideScrollingBox(e.target)) return;
    if (Math.abs(e.deltaY) < 30) return;
    const now = performance.now();
    if (now - lastWheelMs < 500) return;
    lastWheelMs = now;
    if (e.deltaY > 0) goToBeat(state.beatIndex + 1);
    else goToBeat(state.beatIndex - 1);
  }, { passive: true });

  // Mobile swipe & edge-tap navigation (strictly isolated from buttons/inputs/interactive panels)
  let touchStartX = 0;
  let touchStartY = 0;
  let touchStartTime = 0;

  shell.addEventListener('pointerdown', (e) => {
    if (drawer.isOpen() || e.pointerType === 'mouse') return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('[data-interactive="true"], button, a, input, select')) {
      touchStartTime = 0;
      return;
    }
    touchStartX = e.clientX;
    touchStartY = e.clientY;
    touchStartTime = performance.now();
  });

  shell.addEventListener('pointerup', (e) => {
    if (drawer.isOpen() || e.pointerType === 'mouse' || touchStartTime === 0) return;
    const dx = e.clientX - touchStartX;
    const dy = e.clientY - touchStartY;
    const elapsed = performance.now() - touchStartTime;
    touchStartTime = 0;

    if (Math.abs(dx) > 46 && Math.abs(dx) > Math.abs(dy)) {
      if (dx < 0) goToBeat(state.beatIndex + 1);
      else goToBeat(state.beatIndex - 1);
      return;
    }
    if (window.innerWidth < 900 && elapsed < 280 && Math.abs(dx) < 12 && Math.abs(dy) < 12) {
      const ratio = e.clientX / window.innerWidth;
      if (ratio <= 0.28) goToBeat(state.beatIndex - 1);
      else if (ratio >= 0.72) goToBeat(state.beatIndex + 1);
    }
  });

  renderBeat();
}

void boot();
