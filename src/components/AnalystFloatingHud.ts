import {
  ANALYTICS_OPT_IN_EVENT,
  trackAnalystEntryClick,
  type AnalystAttemptOutcome,
  type AnalystEntryAngle,
  type AnalystEntrySurface,
  type AnalystTierBucket,
} from '@/services/analytics';
import { createFocusTrap, type FocusTrap } from '@/utils/focus-trap';
import { declareOverlay } from '@/utils/open-modal';
import {
  overlayHistory,
  type OverlayCloseOrigin,
  type OverlayOpenHandle,
} from '@/utils/overlay-history';
import { getAnalystStripSummary } from './analyst-hud-presets';

const TUCKED_STORAGE_KEY = 'wm-analyst-hud-tucked';
const MOBILE_BREAKPOINT_QUERY = '(max-width: 768px)';
const STACKED_MODAL_SELECTOR = '[aria-modal="true"], .cl-modalBackdrop, .modal-overlay.active, dialog[open]';

export interface AnalystPanelHandle {
  getElement(): HTMLElement;
  show(): void;
  focusInput?(): void;
  setEntrySurface?(surface: AnalystEntrySurface | 'grid'): void;
  submitBriefQuery?(query: string): void;
}

export interface AnalystFloatingHudOptions {
  getVariant(): string;
  /** @deprecated Unused by the simplified HUD; kept optional for caller compatibility. */
  getActiveSourceCount?(): number;
  isPro(): boolean;
  getTier(): AnalystTierBucket;
  resolvePanel(): Promise<AnalystPanelHandle | null>;
  onBeforeOpen?(): void;
  onLauncherAvailabilityChange?(): void;
  /** Reconcile panel visibility & mobile category filtering after returning from the floating host. */
  onAfterRestore?(panelEl: HTMLElement): void;
}

export interface AnalystOpenRequest {
  surface: AnalystEntrySurface;
  angle?: AnalystEntryAngle;
  angleLabel?: string;
  query?: string;
  /** Optional cancellation signal scoped to this open attempt (e.g. WebMCP abort/supersession). */
  signal?: AbortSignal;
}

interface DockedPanelHome {
  panel: AnalystPanelHandle;
  panelEl: HTMLElement;
  homeParent: Node | null;
  homeMarker: HTMLElement | null;
}

function readTuckedState(): boolean {
  try {
    return globalThis.sessionStorage?.getItem(TUCKED_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function writeTuckedState(tucked: boolean): void {
  try {
    if (tucked) globalThis.sessionStorage?.setItem(TUCKED_STORAGE_KEY, '1');
    else globalThis.sessionStorage?.removeItem(TUCKED_STORAGE_KEY);
  } catch {
    // Session storage unavailable (private mode / quota).
  }
}

function isMobileViewport(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(MOBILE_BREAKPOINT_QUERY).matches
    : false;
}

function isElementVisible(el: Element): boolean {
  const htmlEl = el as HTMLElement;
  if (htmlEl.hidden || htmlEl.getAttribute('aria-hidden') === 'true') return false;
  if (typeof htmlEl.checkVisibility === 'function') {
    return htmlEl.checkVisibility();
  }
  const style = typeof getComputedStyle === 'function' ? getComputedStyle(htmlEl) : null;
  return !style || (style.display !== 'none' && style.visibility !== 'hidden');
}

/** True when another visible modal/dialog is stacked outside `ownWindow`. */
function hasStackedModalOutside(ownWindow: HTMLElement): boolean {
  const candidates = document.querySelectorAll(STACKED_MODAL_SELECTOR);
  for (const el of candidates) {
    if (el === ownWindow || ownWindow.contains(el)) continue;
    if (isElementVisible(el)) return true;
  }
  return false;
}

/**
 * Persistent WM Analyst entry and in-place floating window (#11508).
 *
 * - Desktop (>768px): compact bottom-right launcher dock (`WM ANALYST`,
 *   Open/Close, minimize/tuck). Opening never auto-sends a prompt or spends
 *   tokens; starter prompts live inside the empty chat state.
 * - Phone (<=768px): in-flow sub-header briefing strip directly beneath the
 *   header so it never overlaps map controls or the live-news player.
 * - Clicking any entry opens the real ChatAnalystPanel in place (elevated
 *   floating window beside the live map on desktop; sheet with focus trap and
 *   overlayHistory Back support on phones), preserving live map visibility and
 *   Dashboard Control. Closing restores the panel element cleanly to its grid slot.
 */
export class AnalystFloatingHud {
  private readonly options: AnalystFloatingHudOptions;
  private readonly dockEl: HTMLElement;
  private readonly mobileStripEl: HTMLElement;
  private readonly backdropEl: HTMLElement;
  private readonly windowEl: HTMLElement;
  private readonly bodyEl: HTMLElement;
  private readonly intentEl: HTMLElement;
  private readonly windowStatusEl: HTMLElement;
  private readonly openBtn: HTMLButtonElement;
  private readonly idBtn: HTMLButtonElement;
  private readonly idNameEl: HTMLElement;
  private readonly tuckBtn: HTMLButtonElement;
  private readonly expandBtn: HTMLButtonElement;
  private readonly closeBtn: HTMLButtonElement;
  private readonly mobileKickerEl: HTMLElement;
  private readonly mobilePromptEl: HTMLElement;
  private readonly mobileBtn: HTMLButtonElement;

  private isOpen = false;
  private isTucked = readTuckedState();
  private parkedSide: 'left' | 'right' | null = null;
  private actionPeek = false;
  private destroyed = false;
  private openGeneration = 0;
  private cancelPendingOpen: (() => void) | null = null;
  private sessionToken = 0;
  /** Placements applied by action reveals whose Undo has not run yet, oldest first. */
  private liveReveals: Array<{ side: 'left' | 'right' | null; peek: boolean }> = [];
  private revealBase: { side: 'left' | 'right' | null; peek: boolean } | null = null;
  private docked: DockedPanelHome | null = null;
  private lastTriggerEl: HTMLElement | null = null;
  private lastSelectedLabel: string | null = null;
  private historyRegistered = false;
  private historyOpenHandle: OverlayOpenHandle | null = null;
  private unsubscribeOverlayHistory: (() => void) | null = null;
  private mobileFocusTrap: FocusTrap | null = null;
  private pendingMobileFocusTrap = false;
  private readonly mobileMediaQuery: MediaQueryList | null;
  private readonly onViewportChange: () => void;
  private readonly onLauncherAvailabilityChange: () => void;
  private readonly launcherVisibilityObserver: MutationObserver | null;
  private readonly onDocumentFocusIn: () => void;
  private readonly onKeyDown: (event: KeyboardEvent) => void;

  constructor(options: AnalystFloatingHudOptions) {
    this.options = options;

    // --- Desktop Floating HUD Dock ---
    this.dockEl = document.createElement('section');
    this.dockEl.className = 'analyst-hud-dock';
    this.dockEl.setAttribute('aria-label', 'WM Analyst briefing dock');

    this.idBtn = document.createElement('button');
    this.idBtn.type = 'button';
    this.idBtn.className = 'analyst-hud-id';
    this.idBtn.setAttribute('aria-expanded', 'false');
    const pulse = document.createElement('span');
    pulse.className = 'analyst-hud-pulse';
    pulse.setAttribute('aria-hidden', 'true');
    this.idNameEl = document.createElement('span');
    this.idNameEl.className = 'analyst-hud-name';
    this.idNameEl.textContent = 'WM ANALYST';
    this.idBtn.append(pulse, this.idNameEl);
    this.idBtn.addEventListener('click', () => {
      if (this.isTucked) {
        this.setTucked(false);
        return;
      }
      if (this.isOpen) {
        this.close('control');
        return;
      }
      void this.open({ surface: 'floating-hud', angle: 'open' }, this.idBtn);
    });

    this.openBtn = document.createElement('button');
    this.openBtn.type = 'button';
    this.openBtn.className = 'analyst-hud-open';
    this.openBtn.setAttribute('aria-expanded', 'false');
    this.openBtn.textContent = 'Open';
    this.openBtn.addEventListener('click', () => {
      if (this.isOpen) {
        this.close('control');
        return;
      }
      void this.open({ surface: 'floating-hud', angle: 'open' }, this.openBtn);
    });

    this.tuckBtn = document.createElement('button');
    this.tuckBtn.type = 'button';
    this.tuckBtn.className = 'analyst-hud-tuck';
    this.tuckBtn.textContent = '\u2212';
    this.tuckBtn.title = 'Minimize WM Analyst dock';
    this.tuckBtn.setAttribute('aria-label', 'Minimize WM Analyst dock');
    this.tuckBtn.addEventListener('click', () => {
      this.setTucked(!this.isTucked);
    });

    this.dockEl.append(this.idBtn, this.openBtn, this.tuckBtn);

    // --- Phone Sub-Header Briefing Strip ---
    this.mobileStripEl = document.createElement('section');
    this.mobileStripEl.className = 'analyst-mobile-strip';
    this.mobileStripEl.setAttribute('aria-label', 'WM Analyst');

    this.mobileBtn = document.createElement('button');
    this.mobileBtn.type = 'button';
    this.mobileBtn.className = 'analyst-mobile-strip-btn';
    this.mobileBtn.setAttribute('aria-expanded', 'false');

    const mobileCopy = document.createElement('span');
    mobileCopy.className = 'analyst-mobile-strip-copy';
    this.mobileKickerEl = document.createElement('span');
    this.mobileKickerEl.className = 'analyst-mobile-strip-kicker';
    this.mobilePromptEl = document.createElement('span');
    this.mobilePromptEl.className = 'analyst-mobile-strip-prompt';
    mobileCopy.append(this.mobileKickerEl, this.mobilePromptEl);

    const mobileCta = document.createElement('span');
    mobileCta.className = 'analyst-mobile-strip-cta';
    mobileCta.textContent = 'Open \u2192';

    this.mobileBtn.append(mobileCopy, mobileCta);
    this.mobileBtn.addEventListener('click', () => {
      if (this.isOpen) {
        this.close('control');
        return;
      }
      void this.open({ surface: 'mobile-strip', angle: 'open' }, this.mobileBtn);
    });
    this.mobileStripEl.appendChild(this.mobileBtn);

    // --- Mobile Sheet Backdrop ---
    this.backdropEl = document.createElement('div');
    this.backdropEl.className = 'analyst-floating-backdrop';
    this.backdropEl.hidden = true;
    this.backdropEl.addEventListener('click', () => this.close('control'));

    // --- In-Place Floating Window / Mobile Sheet ---
    this.windowEl = document.createElement('section');
    this.windowEl.className = 'analyst-floating-window';
    this.windowEl.setAttribute('role', 'dialog');
    this.windowEl.setAttribute('aria-modal', 'false');
    this.windowEl.setAttribute('aria-label', 'WM Analyst');
    declareOverlay(this.windowEl, { reload: 'blocking' });
    this.windowEl.hidden = true;

    const header = document.createElement('div');
    header.className = 'analyst-floating-header';

    const titleGroup = document.createElement('div');
    titleGroup.className = 'analyst-floating-title-group';
    const winPulse = document.createElement('span');
    winPulse.className = 'analyst-hud-pulse';
    winPulse.setAttribute('aria-hidden', 'true');
    const title = document.createElement('span');
    title.className = 'analyst-floating-title';
    title.textContent = 'WM ANALYST';
    this.windowStatusEl = document.createElement('span');
    this.windowStatusEl.className = 'analyst-floating-status';
    titleGroup.append(winPulse, title, this.windowStatusEl);

    const headerActions = document.createElement('div');
    headerActions.className = 'analyst-floating-actions';

    this.expandBtn = document.createElement('button');
    this.expandBtn.type = 'button';
    this.expandBtn.className = 'analyst-floating-expand';
    this.expandBtn.textContent = 'Expand';
    this.expandBtn.title = 'Expand WM Analyst';
    this.expandBtn.setAttribute('aria-label', 'Expand WM Analyst');
    this.expandBtn.hidden = true;
    this.expandBtn.addEventListener('click', () => {
      // Expanding is the user's choice: a later Undo must not shrink the sheet again.
      for (const reveal of this.liveReveals) reveal.peek = false;
      if (this.revealBase) this.revealBase.peek = false;
      this.applyActionPlacement(this.parkedSide, false);
    });

    this.closeBtn = document.createElement('button');
    this.closeBtn.type = 'button';
    this.closeBtn.className = 'analyst-floating-close';
    this.closeBtn.textContent = '\u2715';
    this.closeBtn.title = 'Close WM Analyst (Esc)';
    this.closeBtn.setAttribute('aria-label', 'Close WM Analyst');
    this.closeBtn.addEventListener('click', () => this.close('control'));

    headerActions.append(this.expandBtn, this.closeBtn);
    header.append(titleGroup, headerActions);

    this.intentEl = document.createElement('div');
    this.intentEl.className = 'analyst-floating-intent';
    this.intentEl.hidden = true;

    this.bodyEl = document.createElement('div');
    this.bodyEl.className = 'analyst-floating-body';

    this.windowEl.append(header, this.intentEl, this.bodyEl);

    this.onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !this.isOpen || event.defaultPrevented) return;
      if (document.body.classList.contains('live-news-fullscreen-active')) return;
      if (hasStackedModalOutside(this.windowEl)) return;
      event.preventDefault();
      this.close('control');
    };
    document.addEventListener('keydown', this.onKeyDown);

    this.mobileMediaQuery =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia(MOBILE_BREAKPOINT_QUERY)
        : null;
    this.onViewportChange = () => {
      if (this.destroyed) return;
      if (this.isOpen) {
        this.syncViewportMode(this.mobileMediaQuery?.matches ?? isMobileViewport());
      }
      this.onLauncherAvailabilityChange();
    };
    this.mobileMediaQuery?.addEventListener?.('change', this.onViewportChange);

    this.onLauncherAvailabilityChange = () => this.options.onLauncherAvailabilityChange?.();
    this.launcherVisibilityObserver = options.onLauncherAvailabilityChange
      ? new MutationObserver(this.onLauncherAvailabilityChange)
      : null;
    // These attributes drive the fullscreen, playback and TV launcher hide rules.
    this.launcherVisibilityObserver?.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    this.launcherVisibilityObserver?.observe(document.documentElement, { attributes: true, attributeFilter: ['data-tv-mode'] });
    window.addEventListener(ANALYTICS_OPT_IN_EVENT, this.onLauncherAvailabilityChange);

    this.onDocumentFocusIn = () => {
      if (!this.pendingMobileFocusTrap || this.destroyed || !this.isOpen) return;
      if (!hasStackedModalOutside(this.windowEl)) {
        this.activateMobileFocusTrapIfUnobstructed();
      }
    };
    document.addEventListener('focusin', this.onDocumentFocusIn);

    this.unsubscribeOverlayHistory = overlayHistory.subscribe?.((top) => {
      if (top !== 'analyst' || !this.pendingMobileFocusTrap || this.destroyed || !this.isOpen) return;
      queueMicrotask(() => {
        if (!this.pendingMobileFocusTrap || this.destroyed || !this.isOpen) return;
        if (!hasStackedModalOutside(this.windowEl)) {
          this.activateMobileFocusTrapIfUnobstructed();
        }
      });
    }) ?? null;

    this.refresh();
  }

  public getLauncherSurface(): 'mobile-strip' | 'floating-hud' | null {
    const mobile = this.mobileMediaQuery?.matches ?? isMobileViewport();
    const launcher = mobile ? this.mobileStripEl : this.dockEl;
    if (!launcher.isConnected || window.getComputedStyle(launcher).display === 'none') return null;
    return mobile ? 'mobile-strip' : 'floating-hud';
  }

  public getDockElement(): HTMLElement {
    return this.dockEl;
  }

  public getMobileStripElement(): HTMLElement {
    return this.mobileStripEl;
  }

  public getBackdropElement(): HTMLElement {
    return this.backdropEl;
  }

  public getWindowElement(): HTMLElement {
    return this.windowEl;
  }

  public getIsOpen(): boolean {
    return this.isOpen;
  }

  /**
   * Release the phone sheet's focus trap before a stacked modal (such as
   * Settings) opens above it, while keeping the Analyst sheet alive so
   * closing that modal returns directly to the conversation.
   */
  public suspendMobileFocusTrap(): void {
    if (!this.isOpen) return;
    if (this.mobileFocusTrap) {
      this.mobileFocusTrap.deactivate({ restoreFocus: false });
      this.mobileFocusTrap = null;
      this.pendingMobileFocusTrap = true;
    }
  }

  /**
   * Move or compact the floating window so a dashboard action's target (a
   * panel on desktop, or the live map / panel on mobile) is unobstructed while
   * keeping the reply and Undo button visible without scrolling.
   */
  public revealActionTarget(
    targetEl: HTMLElement | null,
    kind: 'panel' | 'map',
  ): { peeked: boolean; sessionToken: number; restore: () => void } | null {
    if (!this.isOpen || this.destroyed) return null;

    const token = this.sessionToken;
    if (this.liveReveals.length === 0) {
      this.revealBase = { side: this.parkedSide, peek: this.actionPeek };
    }
    const reveal = { side: this.parkedSide, peek: this.actionPeek };
    this.liveReveals.push(reveal);
    const restore = (): void => {
      if (this.destroyed || !this.isOpen || this.sessionToken !== token) return;
      const index = this.liveReveals.indexOf(reveal);
      if (index === -1) return;
      const wasLatest = index === this.liveReveals.length - 1;
      this.liveReveals.splice(index, 1);
      // Undo chips can be clicked in any order. Fall back to the placement of
      // the newest reveal still applied, or to the pre-reveal placement once
      // every reveal in this session has been undone.
      const latest = this.liveReveals[this.liveReveals.length - 1];
      if (latest) {
        if (wasLatest) this.applyActionPlacement(latest.side, latest.peek);
        return;
      }
      const base = this.revealBase ?? { side: null, peek: false };
      this.revealBase = null;
      this.applyActionPlacement(base.side, base.peek);
    };
    const place = (side: 'left' | 'right' | null, peek: boolean): void => {
      reveal.side = side;
      reveal.peek = peek;
      this.applyActionPlacement(side, peek);
    };

    const mobile = this.mobileMediaQuery?.matches ?? isMobileViewport();
    if (mobile) {
      place(null, true);
      return { peeked: true, sessionToken: token, restore };
    }

    if (kind === 'map' || !targetEl || typeof targetEl.getBoundingClientRect !== 'function') {
      return { peeked: false, sessionToken: token, restore };
    }

    const targetRect = targetEl.getBoundingClientRect();
    if (targetRect.width <= 0) {
      return { peeked: false, sessionToken: token, restore };
    }

    const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1440;
    const margin = 20;
    const winW = this.windowEl.getBoundingClientRect().width || Math.min(440, vw - 32);
    const overlap1D = (a0: number, a1: number, b0: number, b1: number): number =>
      Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));

    const rightOverlap = overlap1D(targetRect.left, targetRect.right, vw - margin - winW, vw - margin);
    const leftOverlap = overlap1D(targetRect.left, targetRect.right, margin, margin + winW);

    let nextSide = this.parkedSide;
    if (rightOverlap > leftOverlap) {
      nextSide = 'left';
    } else if (leftOverlap > rightOverlap) {
      nextSide = 'right';
    }

    const chosenOverlap = nextSide === 'left'
      ? leftOverlap
      : nextSide === 'right'
        ? rightOverlap
        : Math.min(leftOverlap, rightOverlap);
    const needsPeek = chosenOverlap > targetRect.width * 0.25;

    place(nextSide, needsPeek);
    return { peeked: needsPeek, sessionToken: token, restore };
  }

  private resetActionPlacement(): void {
    this.liveReveals = [];
    this.revealBase = null;
    this.applyActionPlacement(null, false);
  }

  private applyActionPlacement(side: 'left' | 'right' | null, peek: boolean): void {
    const wasPeek = this.actionPeek;
    this.parkedSide = side;
    this.actionPeek = peek;
    this.windowEl.classList.toggle('is-parked-left', side === 'left');
    this.windowEl.classList.toggle('is-parked-right', side === 'right');
    this.windowEl.classList.toggle('is-action-peek', peek);
    this.backdropEl.classList.toggle('is-action-peek', peek);
    this.expandBtn.hidden = !peek;

    const mobile = this.mobileMediaQuery?.matches ?? isMobileViewport();
    if (mobile && this.isOpen) {
      this.windowEl.setAttribute('aria-modal', peek ? 'false' : 'true');
      if (peek) {
        this.pendingMobileFocusTrap = false;
        this.mobileFocusTrap?.deactivate({ restoreFocus: false });
        this.mobileFocusTrap = null;
      } else if (wasPeek) {
        this.activateMobileFocusTrapIfUnobstructed();
      }
    }
  }

  /**
   * Returns the hidden placeholder currently holding `chat-analyst`'s grid
   * slot while docked, so panel ordering / zone moves reorder the marker
   * rather than ripping the panel out of the floating window.
   */
  public getDockedHomeMarker(): HTMLElement | null {
    return this.docked?.homeMarker?.isConnected ? this.docked.homeMarker : null;
  }

  /** Re-sync Pro/Free styling and variant copy. */
  public refresh(): void {
    if (this.destroyed) return;
    const isPro = this.options.isPro();
    const variant = this.options.getVariant();

    this.dockEl.classList.toggle('is-pro', isPro);
    this.dockEl.classList.toggle('is-open', this.isOpen);
    this.dockEl.classList.toggle('is-tucked', this.isTucked);
    this.mobileStripEl.classList.toggle('is-pro', isPro);
    this.windowEl.classList.toggle('is-pro', isPro);

    this.idNameEl.textContent = this.isTucked ? 'ANALYST' : 'WM ANALYST';
    this.tuckBtn.textContent = this.isTucked ? '\u25C2' : '\u2212';
    this.tuckBtn.title = this.isTucked ? 'Expand WM Analyst dock' : 'Minimize WM Analyst dock';
    this.tuckBtn.setAttribute('aria-label', this.tuckBtn.title);

    this.mobileKickerEl.textContent = isPro
      ? 'WM ANALYST \u00B7 LIVE'
      : 'WM ANALYST \u00B7 PRO';
    this.mobilePromptEl.textContent = getAnalystStripSummary(variant);

    this.windowStatusEl.textContent = isPro ? 'LIVE' : 'PRO';

    const expanded = String(this.isOpen);
    this.idBtn.setAttribute('aria-expanded', expanded);
    this.openBtn.setAttribute('aria-expanded', expanded);
    this.mobileBtn.setAttribute('aria-expanded', expanded);
    this.openBtn.textContent = this.isOpen ? 'Close' : 'Open';

    this.syncIntentBanner();
  }

  public async open(
    request: AnalystOpenRequest,
    triggerEl?: HTMLElement | null,
  ): Promise<boolean> {
    if (this.destroyed || request.signal?.aborted) return false;

    this.cancelPendingOpen?.();
    const angle: AnalystEntryAngle = request.angle ?? 'open';
    const tier = this.options.getTier();
    const complete = trackAnalystEntryClick({
      surface: request.surface,
      angle,
      tier,
    });

    if (this.isTucked) {
      this.setTucked(false);
    }

    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    this.options.onBeforeOpen?.();
    if (triggerEl) {
      this.lastTriggerEl = triggerEl;
    } else if (
      !this.isOpen
      && activeEl instanceof HTMLElement
      && activeEl !== document.body
      && activeEl.isConnected
      && !this.windowEl.contains(activeEl)
    ) {
      this.lastTriggerEl = activeEl;
    } else if (!this.isOpen) {
      this.lastTriggerEl = null;
    }
    this.lastSelectedLabel = request.angleLabel ?? null;

    const generation = ++this.openGeneration;
    this.isOpen = true;
    this.windowEl.hidden = false;
    this.backdropEl.hidden = false;
    this.syncViewportMode(isMobileViewport());

    const signal = request.signal;
    const onAbort = (): void => {
      if (this.destroyed || generation !== this.openGeneration || !this.isOpen) return;
      this.close('control', false);
    };
    const finish = (outcome: AnalystAttemptOutcome): void => {
      if (this.cancelPendingOpen !== cancel) return;
      this.cancelPendingOpen = null;
      signal?.removeEventListener('abort', onAbort);
      complete(outcome);
    };
    const cancel = (): void => finish('cancelled');
    this.cancelPendingOpen = cancel;
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return false;
    }

    const isCancelled = (): boolean =>
      this.destroyed || !this.isOpen || generation !== this.openGeneration || Boolean(signal?.aborted);

    let panel: AnalystPanelHandle | null;
    try {
      if (!this.docked) this.showLoadingPlaceholder();
      this.refresh();
      panel = await this.options.resolvePanel();
      if (isCancelled()) return false;
      if (!panel) {
        this.showUnavailableMessage();
        finish('failed');
        return false;
      }

      this.dockPanel(panel);
      panel.setEntrySurface?.(request.surface);
      this.refresh();
      finish('succeeded');
    } catch (error) {
      finish(isCancelled() ? 'cancelled' : 'failed');
      throw error;
    }

    if (request.query && this.options.isPro()) {
      panel.submitBriefQuery?.(request.query);
    } else if (!hasStackedModalOutside(this.windowEl)) {
      if (this.options.isPro()) {
        panel.focusInput?.();
      } else {
        this.closeBtn.focus();
      }
    }
    return true;
  }

  public close(origin: OverlayCloseOrigin = 'control', restoreFocus = true): void {
    if (!this.isOpen && !this.docked) return;
    this.openGeneration += 1;
    this.cancelPendingOpen?.();
    this.sessionToken += 1;
    this.isOpen = false;
    this.lastSelectedLabel = null;
    this.resetActionPlacement();
    this.windowEl.hidden = true;
    this.backdropEl.hidden = true;
    this.windowEl.setAttribute('aria-modal', 'false');
    this.pendingMobileFocusTrap = false;
    this.mobileFocusTrap?.deactivate({ restoreFocus: false });
    this.mobileFocusTrap = null;
    this.restoreDockedPanel();
    this.refresh();

    if (this.historyOpenHandle) {
      this.historyOpenHandle.cancel();
      this.historyOpenHandle = null;
    }
    if (this.historyRegistered) {
      this.historyRegistered = false;
      if (origin === 'control') {
        overlayHistory.close('analyst');
      }
    }

    if (restoreFocus && (origin === 'control' || origin === 'history') && this.lastTriggerEl?.isConnected) {
      this.lastTriggerEl.focus();
    }
    this.lastTriggerEl = null;
  }

  public destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.openGeneration += 1;
    this.cancelPendingOpen?.();
    this.sessionToken += 1;
    document.removeEventListener('keydown', this.onKeyDown);
    document.removeEventListener('focusin', this.onDocumentFocusIn);
    this.unsubscribeOverlayHistory?.();
    this.unsubscribeOverlayHistory = null;
    this.mobileMediaQuery?.removeEventListener?.('change', this.onViewportChange);
    this.launcherVisibilityObserver?.disconnect();
    window.removeEventListener(ANALYTICS_OPT_IN_EVENT, this.onLauncherAvailabilityChange);
    this.pendingMobileFocusTrap = false;
    this.resetActionPlacement();
    this.mobileFocusTrap?.deactivate({ restoreFocus: false });
    this.mobileFocusTrap = null;
    if (this.isOpen || this.docked) {
      this.restoreDockedPanel();
      this.isOpen = false;
    }
    if (this.historyOpenHandle) {
      this.historyOpenHandle.cancel();
      this.historyOpenHandle = null;
    }
    if (this.historyRegistered) {
      this.historyRegistered = false;
      overlayHistory.close('analyst');
    }
    this.dockEl.remove();
    this.mobileStripEl.remove();
    this.backdropEl.remove();
    this.windowEl.remove();
  }

  private activateMobileFocusTrapIfUnobstructed(): void {
    if (!this.isOpen || this.mobileFocusTrap || this.actionPeek) return;
    if (hasStackedModalOutside(this.windowEl)) {
      this.pendingMobileFocusTrap = true;
      return;
    }
    this.pendingMobileFocusTrap = false;
    this.mobileFocusTrap = createFocusTrap(this.windowEl, {
      initialFocus: () => (
        document.activeElement instanceof HTMLElement && this.windowEl.contains(document.activeElement)
          ? document.activeElement
          : null
      ),
    });
    this.mobileFocusTrap.activate();
  }

  private syncViewportMode(mobile: boolean): void {
    this.windowEl.setAttribute('aria-modal', mobile && !this.actionPeek ? 'true' : 'false');
    if (mobile) {
      if (!this.historyRegistered) {
        this.historyRegistered = true;
        this.historyOpenHandle = overlayHistory.openCancelable('analyst', (origin) => this.close(origin));
      }
      this.activateMobileFocusTrapIfUnobstructed();
      return;
    }

    this.pendingMobileFocusTrap = false;
    this.resetActionPlacement();
    this.mobileFocusTrap?.deactivate({ restoreFocus: false });
    this.mobileFocusTrap = null;
    if (this.historyOpenHandle) {
      this.historyOpenHandle.cancel();
      this.historyOpenHandle = null;
    }
    if (this.historyRegistered) {
      this.historyRegistered = false;
      overlayHistory.close('analyst');
    }
  }

  private setTucked(tucked: boolean): void {
    if (this.isTucked === tucked) return;
    this.isTucked = tucked;
    writeTuckedState(tucked);
    if (tucked && this.isOpen) {
      this.close('control');
    } else {
      this.refresh();
    }
  }

  private syncIntentBanner(): void {
    if (!this.isOpen || this.options.isPro() || !this.lastSelectedLabel) {
      this.intentEl.hidden = true;
      return;
    }
    this.intentEl.textContent = `Selected brief: ${this.lastSelectedLabel}`;
    this.intentEl.hidden = false;
  }

  private showLoadingPlaceholder(): void {
    const msg = document.createElement('div');
    msg.className = 'analyst-floating-loading';
    msg.textContent = 'Loading WM Analyst\u2026';
    this.bodyEl.replaceChildren(msg);
  }

  private showUnavailableMessage(): void {
    const msg = document.createElement('div');
    msg.className = 'analyst-floating-loading';
    msg.textContent = 'WM Analyst could not load. Try again.';
    this.bodyEl.replaceChildren(msg);
  }

  private dockPanel(panel: AnalystPanelHandle): void {
    const panelEl = panel.getElement();
    if (this.docked?.panelEl === panelEl && panelEl.parentNode === this.bodyEl) {
      panel.show();
      return;
    }

    this.restoreDockedPanel();

    const homeParent = panelEl.parentNode;
    let homeMarker: HTMLElement | null = null;
    if (homeParent && homeParent !== this.bodyEl) {
      homeMarker = document.createElement('div');
      homeMarker.className = 'analyst-dock-home-marker';
      homeMarker.dataset.panel = 'chat-analyst';
      homeMarker.dataset.analystDockMarker = 'true';
      homeMarker.hidden = true;
      homeParent.insertBefore(homeMarker, panelEl);
    }

    this.docked = {
      panel,
      panelEl,
      homeParent: homeParent !== this.bodyEl ? homeParent : null,
      homeMarker,
    };

    panelEl.classList.remove('hidden', 'mobile-cat-hidden');
    panelEl.classList.add('analyst-panel-docked');
    this.bodyEl.replaceChildren(panelEl);
    panel.show();
  }

  private restoreDockedPanel(): void {
    const state = this.docked;
    if (!state) return;
    this.docked = null;

    const { panel, panelEl, homeParent, homeMarker } = state;
    panel.setEntrySurface?.('grid');
    panelEl.classList.remove('analyst-panel-docked');

    const markerParent = homeMarker?.parentNode ?? null;
    if (markerParent && homeMarker) {
      markerParent.insertBefore(panelEl, homeMarker);
      homeMarker.remove();
    } else if (homeParent) {
      homeParent.appendChild(panelEl);
    } else if (panelEl.parentNode === this.bodyEl) {
      panelEl.remove();
    }

    this.options.onAfterRestore?.(panelEl);
  }
}
