import {
  trackAnalystEntryClick,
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
import {
  getAnalystBriefPresets,
  getAnalystStripSummary,
  type AnalystBriefPreset,
} from './analyst-hud-presets';

const TUCKED_STORAGE_KEY = 'wm-analyst-hud-tucked';
const MOBILE_BREAKPOINT_QUERY = '(max-width: 768px)';
const STACKED_MODAL_SELECTOR = '[aria-modal="true"], .cl-modalBackdrop, .modal-overlay.active, dialog[open]';

export interface AnalystPanelHandle {
  getElement(): HTMLElement;
  show(): void;
  focusInput?(): void;
  submitBriefQuery?(query: string): void;
}

export interface AnalystFloatingHudOptions {
  getVariant(): string;
  getActiveSourceCount(): number;
  isPro(): boolean;
  getTier(): AnalystTierBucket;
  resolvePanel(): Promise<AnalystPanelHandle | null>;
  onBeforeOpen?(): void;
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
 * - Desktop (>768px): bottom-right Floating Intelligence HUD with live active
 *   source count, variant-aware quick-brief chips, and a minimize/tuck toggle.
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
  private readonly countEl: HTMLElement;
  private readonly chipsEl: HTMLElement;
  private readonly openBtn: HTMLButtonElement;
  private readonly idBtn: HTMLButtonElement;
  private readonly idNameEl: HTMLElement;
  private readonly tuckBtn: HTMLButtonElement;
  private readonly closeBtn: HTMLButtonElement;
  private readonly mobileKickerEl: HTMLElement;
  private readonly mobilePromptEl: HTMLElement;
  private readonly mobileBtn: HTMLButtonElement;

  private isOpen = false;
  private isTucked = readTuckedState();
  private destroyed = false;
  private openGeneration = 0;
  private docked: DockedPanelHome | null = null;
  private lastTriggerEl: HTMLElement | null = null;
  private lastSelectedLabel: string | null = null;
  private historyRegistered = false;
  private historyOpenHandle: OverlayOpenHandle | null = null;
  private mobileFocusTrap: FocusTrap | null = null;
  private pendingMobileFocusTrap = false;
  private readonly mobileMediaQuery: MediaQueryList | null;
  private readonly onViewportChange: () => void;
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
    this.countEl = document.createElement('span');
    this.countEl.className = 'analyst-hud-count';
    this.idBtn.append(pulse, this.idNameEl, this.countEl);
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

    this.chipsEl = document.createElement('div');
    this.chipsEl.className = 'analyst-hud-chips';

    this.openBtn = document.createElement('button');
    this.openBtn.type = 'button';
    this.openBtn.className = 'analyst-hud-open';
    this.openBtn.setAttribute('aria-expanded', 'false');
    this.openBtn.textContent = 'Brief \u21B5';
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
    this.tuckBtn.title = 'Minimize briefing dock';
    this.tuckBtn.setAttribute('aria-label', 'Minimize briefing dock');
    this.tuckBtn.addEventListener('click', () => {
      this.setTucked(!this.isTucked);
    });

    this.dockEl.append(this.idBtn, this.chipsEl, this.openBtn, this.tuckBtn);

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
    mobileCta.textContent = 'Brief \u2192';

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

    this.closeBtn = document.createElement('button');
    this.closeBtn.type = 'button';
    this.closeBtn.className = 'analyst-floating-close';
    this.closeBtn.textContent = '\u2715';
    this.closeBtn.title = 'Close WM Analyst (Esc)';
    this.closeBtn.setAttribute('aria-label', 'Close WM Analyst');
    this.closeBtn.addEventListener('click', () => this.close('control'));

    header.append(titleGroup, this.closeBtn);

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
      if (!this.destroyed && this.isOpen) {
        this.syncViewportMode(this.mobileMediaQuery?.matches ?? isMobileViewport());
      }
    };
    this.mobileMediaQuery?.addEventListener?.('change', this.onViewportChange);

    this.onDocumentFocusIn = () => {
      if (!this.pendingMobileFocusTrap || this.destroyed || !this.isOpen) return;
      if (!hasStackedModalOutside(this.windowEl)) {
        this.activateMobileFocusTrapIfUnobstructed();
      }
    };
    document.addEventListener('focusin', this.onDocumentFocusIn);

    this.renderChips();
    this.refresh();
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
   * Returns the hidden placeholder currently holding `chat-analyst`'s grid
   * slot while docked, so panel ordering / zone moves reorder the marker
   * rather than ripping the panel out of the floating window.
   */
  public getDockedHomeMarker(): HTMLElement | null {
    return this.docked?.homeMarker?.isConnected ? this.docked.homeMarker : null;
  }

  /** Re-sync Pro/Free styling, live source count, and variant copy. */
  public refresh(): void {
    if (this.destroyed) return;
    const isPro = this.options.isPro();
    const count = Math.max(1, this.options.getActiveSourceCount());
    const variant = this.options.getVariant();

    this.dockEl.classList.toggle('is-pro', isPro);
    this.dockEl.classList.toggle('is-open', this.isOpen);
    this.dockEl.classList.toggle('is-tucked', this.isTucked);
    this.mobileStripEl.classList.toggle('is-pro', isPro);
    this.windowEl.classList.toggle('is-pro', isPro);

    this.idNameEl.textContent = this.isTucked ? 'BRIEF' : 'WM ANALYST';
    this.countEl.textContent = `${count} live`;
    this.tuckBtn.textContent = this.isTucked ? '\u25C2' : '\u2212';
    this.tuckBtn.title = this.isTucked ? 'Expand briefing dock' : 'Minimize briefing dock';
    this.tuckBtn.setAttribute('aria-label', this.tuckBtn.title);

    this.mobileKickerEl.textContent = isPro
      ? `WM ANALYST \u00B7 ${count} LIVE FEEDS`
      : `WM ANALYST \u00B7 PRO \u00B7 ${count} LIVE FEEDS`;
    this.mobilePromptEl.textContent = getAnalystStripSummary(variant);

    this.windowStatusEl.textContent = isPro ? `LIVE \u00B7 ${count} FEEDS` : 'PRO';

    const expanded = String(this.isOpen);
    this.idBtn.setAttribute('aria-expanded', expanded);
    this.openBtn.setAttribute('aria-expanded', expanded);
    this.mobileBtn.setAttribute('aria-expanded', expanded);
    this.openBtn.textContent = this.isOpen ? 'Close' : 'Brief \u21B5';

    this.syncIntentBanner();
  }

  public async open(
    request: AnalystOpenRequest,
    triggerEl?: HTMLElement | null,
  ): Promise<boolean> {
    if (this.destroyed || request.signal?.aborted) return false;

    const angle: AnalystEntryAngle = request.angle ?? 'open';
    const tier = this.options.getTier();
    trackAnalystEntryClick({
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
    signal?.addEventListener('abort', onAbort, { once: true });

    if (!this.docked) {
      this.showLoadingPlaceholder();
    }
    this.refresh();

    let panel: AnalystPanelHandle | null = null;
    try {
      panel = await this.options.resolvePanel();
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    if (this.destroyed || !this.isOpen || generation !== this.openGeneration || signal?.aborted) {
      return false;
    }

    if (!panel) {
      this.showUnavailableMessage();
      return false;
    }

    this.dockPanel(panel);
    this.refresh();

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
    this.isOpen = false;
    this.lastSelectedLabel = null;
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
    document.removeEventListener('keydown', this.onKeyDown);
    document.removeEventListener('focusin', this.onDocumentFocusIn);
    this.mobileMediaQuery?.removeEventListener?.('change', this.onViewportChange);
    this.pendingMobileFocusTrap = false;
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
    if (!this.isOpen || this.mobileFocusTrap) return;
    if (hasStackedModalOutside(this.windowEl)) {
      this.pendingMobileFocusTrap = true;
      return;
    }
    this.pendingMobileFocusTrap = false;
    this.mobileFocusTrap = createFocusTrap(this.windowEl);
    this.mobileFocusTrap.activate();
  }

  private syncViewportMode(mobile: boolean): void {
    this.windowEl.setAttribute('aria-modal', mobile ? 'true' : 'false');
    if (mobile) {
      if (!this.historyRegistered) {
        this.historyRegistered = true;
        this.historyOpenHandle = overlayHistory.openCancelable('analyst', (origin) => this.close(origin));
      }
      this.activateMobileFocusTrapIfUnobstructed();
      return;
    }

    this.pendingMobileFocusTrap = false;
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

  private renderChips(): void {
    const presets: readonly AnalystBriefPreset[] = getAnalystBriefPresets(this.options.getVariant());
    const buttons = presets.map((preset) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'analyst-hud-chip';
      btn.dataset.analystAngle = preset.angle;
      btn.textContent = preset.label;
      btn.addEventListener('click', () => {
        void this.open(
          {
            surface: 'floating-hud',
            angle: preset.angle,
            angleLabel: preset.label,
            query: preset.query,
          },
          btn,
        );
      });
      return btn;
    });
    this.chipsEl.replaceChildren(...buttons);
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
    const count = Math.max(1, this.options.getActiveSourceCount());
    this.intentEl.textContent = `Selected brief: ${this.lastSelectedLabel} \u00B7 ${count} live feeds`;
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

    const { panelEl, homeParent, homeMarker } = state;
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
