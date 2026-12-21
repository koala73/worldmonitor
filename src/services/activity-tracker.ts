/**
 * Activity Tracker Service
 * Tracks new items in panels to show "new" badges and highlights.
 */

import { MAX_CLUSTER_NEWS_ITEMS } from '../../shared/news-clustering-core.js';
import { CLOUD_PREFS_APPLIED_EVENT } from '../utils/cloud-prefs-events';

interface StoryActivity {
  firstSeenTime: number;
  seen: boolean;
  grouped: boolean;
  /** Seen because it predates the previous visit, not because it was read now. */
  predatesVisit?: boolean;
}

export interface ActivityRow {
  /** The headline shown in this row owns its badge. */
  id: string;
  /** All reports including the headline, omitted while grouping is pending. */
  articleIds?: readonly string[];
}

export interface ActivityState {
  /** One displayed headline per row, in render order. */
  visibleIds: string[];
  /** Article ID to its original story, including recently hidden articles. */
  history: Map<string, StoryActivity>;
  /** Count of new items since last panel focus */
  newCount: number;
  /** Timestamp of last user interaction with this panel */
  lastInteraction: number;
}

/** Duration to show "NEW" tag on items (2 minutes) */
export const NEW_TAG_DURATION_MS = 2 * 60 * 1000;

/**
 * #4923: persisted read-state. Holds the timestamp of the user's previous
 * visit so a returning session can distinguish "new since you were last
 * here" from "new to this page load". Listed in CLOUD_SYNC_KEYS, so
 * signed-in users get it synced across devices via cloud-prefs-sync with
 * zero extra wiring here.
 */
export const READ_STATE_KEY = 'wm-read-state-v1';

/** Throttle for lastVisitAt writes — markAsSeen fires per scroll/click. */
const READ_STATE_PERSIST_INTERVAL_MS = 30 * 1000;

interface PersistedReadState {
  v: 1;
  lastVisitAt: number;
}

/**
 * #4926 external review: in sandboxed iframes / blocked-storage modes the
 * `localStorage` accessor ITSELF throws (SecurityError) — `typeof` does
 * not guard property-getter throws, only undeclared identifiers. All
 * storage access goes through this helper; null = session-only mode.
 */
function getSafeLocalStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** Duration for highlight glow effect (30 seconds) */
export const HIGHLIGHT_DURATION_MS = 30 * 1000;

class ActivityTracker {
  private panels: Map<string, ActivityState> = new Map();
  private observers: Map<string, IntersectionObserver> = new Map();
  private onChangeCallbacks: Map<string, (newCount: number) => void> = new Map();
  /** lastVisitAt from the PREVIOUS session, read once at load (0 = none). */
  private previousVisitAt = 0;
  private lastPersistAt = 0;
  /**
   * #4926 external review (acknowledgement model): the persisted
   * timestamp advances ONLY on genuine user interaction (scroll/click/
   * visibility via markAsSeen) — never on the programmatic first-render
   * markItemsSeen. A session with zero interaction persists NOTHING, so
   * any number of reloads keeps away-stories NEW.
   */
  private lastInteractionAt: number | null = null;
  private lifecycleInstalled = false;

  constructor() {
    // Constructor stays side-effect-light (a single localStorage read);
    // window/document listeners install lazily on first register() —
    // mirrors the repo's explicit-install convention (cloud-prefs-sync
    // install()) without adding a bootstrap call site.
    this.loadReadState();
  }

  private installLifecycleListeners(): void {
    if (this.lifecycleInstalled || typeof window === 'undefined') return;
    this.lifecycleInstalled = true;
    // Flush on the way out so the next session's "previous visit" is
    // accurate even if the throttle window was open. visibilitychange is
    // the reliable signal on mobile Safari; beforeunload is the desktop
    // belt-and-braces.
    window.addEventListener('beforeunload', () => this.persistLastVisit(true));
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') this.persistLastVisit(true);
    });
    // Cross-device continuity: when cloud prefs land AFTER module load
    // (sign-in mid-session, another device visited more recently), adopt
    // the newer previous-visit timestamp — otherwise the cloud value is
    // silently ignored until the next full reload.
    window.addEventListener(CLOUD_PREFS_APPLIED_EVENT, (event) => {
      const keys = (event as CustomEvent<{ keys?: string[] }>).detail?.keys;
      if (Array.isArray(keys) && keys.includes(READ_STATE_KEY)) {
        this.refreshPreviousVisitFromStorage();
      }
    });
  }

  /** Adopt a LATER previous-visit timestamp written by cloud sync. */
  private refreshPreviousVisitFromStorage(): void {
    const before = this.previousVisitAt;
    const current = this.previousVisitAt;
    this.previousVisitAt = 0;
    this.loadReadState();
    // Monotonic: another device's more recent visit advances the marker;
    // an older cloud value must not resurrect already-seen NEW state.
    if (this.previousVisitAt < current) this.previousVisitAt = current;
    if (this.previousVisitAt !== before) this.lastPersistAt = 0;
  }

  private loadReadState(): void {
    const storage = getSafeLocalStorage();
    if (!storage) return;
    try {
      const raw = storage.getItem(READ_STATE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Partial<PersistedReadState>;
      if (parsed && typeof parsed.lastVisitAt === 'number' && Number.isFinite(parsed.lastVisitAt)) {
        // Clock-skew guard: a future timestamp (device clock jumped back
        // after writing, or a corrupt cloud value) would blank every NEW
        // tag for the whole session. Tolerate small skew, ignore beyond it.
        const maxPlausible = Date.now() + 10 * 60 * 1000;
        if (parsed.lastVisitAt <= maxPlausible) {
          this.previousVisitAt = parsed.lastVisitAt;
        }
      }
    } catch {
      // Corrupt state degrades to "no previous visit" — old behavior.
    }
  }

  /**
   * Timestamp of the previous session's last activity (0 when unknown).
   * Panels use this to keep items that arrived while the user was away
   * flagged NEW on the first render instead of blanket-marking everything
   * seen (#4923 — the "every visit is a stateless snapshot" bug).
   */
  getPreviousVisitTime(): number {
    return this.previousVisitAt;
  }

  private persistLastVisit(force = false): void {
    // Nothing to persist until the user actually interacted this session
    // — flushing "now" on unload/hide would mark away-stories seen after
    // a plain F5 with zero acknowledgement.
    if (this.lastInteractionAt === null) return;
    const storage = getSafeLocalStorage();
    if (!storage) return;
    const now = Date.now();
    if (!force && now - this.lastPersistAt < READ_STATE_PERSIST_INTERVAL_MS) return;
    this.lastPersistAt = now;
    try {
      const state: PersistedReadState = { v: 1, lastVisitAt: this.lastInteractionAt };
      storage.setItem(READ_STATE_KEY, JSON.stringify(state));
    } catch {
      // Quota/privacy-mode failures degrade to session-only behavior.
    }
  }

  /** Test hook: re-read persisted state after stubbing localStorage. */
  _reloadReadStateForTests(): void {
    this.previousVisitAt = 0;
    this.lastPersistAt = 0;
    this.lastInteractionAt = null;
    this.loadReadState();
  }

  /**
   * Initialize tracking for a panel
   */
  register(panelId: string): void {
    this.installLifecycleListeners();
    // Pick up cloud prefs applied before registration. Once we have written
    // this session's visit, only the cloud event can advance the prior visit.
    if (this.lastInteractionAt === null) this.refreshPreviousVisitFromStorage();
    if (!this.panels.has(panelId)) {
      this.panels.set(panelId, {
        visibleIds: [],
        history: new Map(),
        newCount: 0,
        lastInteraction: Date.now(),
      });
    }
  }

  /** Replace the rows displayed in a panel. */
  updateItems(panelId: string, rows: readonly ActivityRow[]): void {
    this.register(panelId);
    const state = this.panels.get(panelId)!;
    const now = Date.now();
    state.visibleIds = [];
    let visibleCount = 0;
    // Each row is read on its own, even when its reports were grouped before.
    const rowOfStory = new Map<StoryActivity, number>();
    rows.forEach((row, rowIndex) => {
      const copies = new Map<StoryActivity, StoryActivity>();
      const reports = (row.articleIds ?? [row.id]).map(id => ({ id, prior: state.history.get(id) }));
      // Only reports grouped together for the first time share a read state.
      // A later filter can bring independent stories into the same row.
      const previews = reports.flatMap(({ prior }) => (prior && !prior.grouped ? [prior] : []));
      // A story that began before the previous visit is old as a whole, up to
      // the reports shown by then. Reading a slow worker's preview covers only
      // the headlines reached, so the others stay unread.
      const oldUpTo = Math.max(-Infinity, ...previews.filter(prior => prior.predatesVisit).map(prior => prior.firstSeenTime));
      const grouped = row.articleIds !== undefined;
      const read: StoryActivity = { firstSeenTime: now, seen: true, grouped };
      const unread: StoryActivity = { firstSeenTime: now, seen: false, grouped };
      for (const { id, prior } of reports) {
        let story = prior;
        if (!prior?.grouped) {
          story = prior && (prior.seen || prior.firstSeenTime <= oldUpTo) ? read : unread;
          if (prior) story.firstSeenTime = Math.min(story.firstSeenTime, prior.firstSeenTime);
        }
        if ((rowOfStory.get(story!) ?? rowIndex) !== rowIndex) {
          const original = story!;
          story = copies.get(original) ?? { ...original };
          copies.set(original, story);
        }
        rowOfStory.set(story!, rowIndex);
        // Move visible articles to the end of the eviction order.
        state.history.delete(id);
        state.history.set(id, story!);
        visibleCount++;
      }
      state.visibleIds.push(row.id);
    });

    // Keep one full batch of hidden articles in addition to the current rows.
    for (const id of state.history.keys()) {
      if (state.history.size <= visibleCount + MAX_CLUSTER_NEWS_ITEMS) break;
      state.history.delete(id);
    }

    state.newCount = state.visibleIds.filter(id => !state.history.get(id)?.seen).length;
    this.onChangeCallbacks.get(panelId)?.(state.newCount);
  }

  /**
   * Record that the user interacted with the panel, and mark the rows at these
   * positions as seen (every current row when omitted).
   */
  markAsSeen(panelId: string, rowIndexes?: readonly number[]): void {
    const state = this.panels.get(panelId);
    // A click on an empty or loading panel must not move the previous-visit
    // timestamp before the first headlines have even appeared.
    if (!state?.visibleIds.length) return;

    this.markSeen(panelId, rowIndexes?.flatMap(index => state.visibleIds[index] ?? []) ?? state.visibleIds, false);

    this.lastInteractionAt = state.lastInteraction;
    this.persistLastVisit();
  }

  /**
   * Mark a SUBSET of items as seen (#4923). Used on a returning user's
   * first render: items older than the previous visit are seen, items
   * that arrived while away keep their NEW state.
   */
  markItemsSeen(panelId: string, itemIds: string[]): void {
    this.markSeen(panelId, itemIds, true);
  }

  private markSeen(panelId: string, itemIds: string[], predatesVisit: boolean): void {
    const state = this.panels.get(panelId);
    if (!state) return;

    for (const id of itemIds) {
      const story = state.history.get(id);
      if (!story) continue;
      story.seen = true;
      if (predatesVisit) story.predatesVisit = true;
    }
    state.newCount = state.visibleIds.filter(id => !state.history.get(id)?.seen).length;
    state.lastInteraction = Date.now();
    // Deliberately NO persistence here: this is programmatic bootstrap
    // marking, not user acknowledgement (#4926 external review P1).

    const callback = this.onChangeCallbacks.get(panelId);
    if (callback) {
      callback(state.newCount);
    }
  }

  /**
   * Get new item count for a panel
   */
  getNewCount(panelId: string): number {
    return this.panels.get(panelId)?.newCount ?? 0;
  }

  /** The unread headline at this position in the currently displayed list. */
  getUnreadItemId(panelId: string, index: number): string | undefined {
    const id = this.panels.get(panelId)?.visibleIds[index];
    return id !== undefined && this.isUnread(panelId, id) ? id : undefined;
  }

  /** Whether this article is tracked and not yet acknowledged. */
  isUnread(panelId: string, itemId: string): boolean {
    return this.panels.get(panelId)?.history.get(itemId)?.seen === false;
  }

  /**
   * Check if an item should show the "NEW" tag (within NEW_TAG_DURATION_MS of first seen)
   */
  isNewItem(panelId: string, itemId: string): boolean {
    const state = this.panels.get(panelId);
    if (!state) return false;

    const firstSeen = state.history.get(itemId)?.firstSeenTime;
    if (firstSeen === undefined) return false;

    return Date.now() - firstSeen < NEW_TAG_DURATION_MS;
  }

  /**
   * Check if an item should show highlight glow (within HIGHLIGHT_DURATION_MS)
   */
  shouldHighlight(panelId: string, itemId: string): boolean {
    const story = this.panels.get(panelId)?.history.get(itemId);
    return !!story && !story.seen && Date.now() - story.firstSeenTime < HIGHLIGHT_DURATION_MS;
  }

  /**
   * Get relative time string for when an item was first seen
   */
  getRelativeTime(panelId: string, itemId: string): string {
    const state = this.panels.get(panelId);
    if (!state) return '';

    const firstSeen = state.history.get(itemId)?.firstSeenTime;
    if (firstSeen === undefined) return '';

    const elapsed = Date.now() - firstSeen;

    if (elapsed < 60000) {
      return 'just now';
    } else if (elapsed < 3600000) {
      const mins = Math.floor(elapsed / 60000);
      return `${mins}m ago`;
    } else {
      const hours = Math.floor(elapsed / 3600000);
      return `${hours}h ago`;
    }
  }

  /**
   * Register a callback for when new count changes
   */
  onChange(panelId: string, callback: (newCount: number) => void): void {
    this.onChangeCallbacks.set(panelId, callback);
  }

  /**
   * Set up IntersectionObserver to auto-mark panel as seen when visible
   */
  observePanel(panelId: string, element: HTMLElement): void {
    // Clean up existing observer
    this.observers.get(panelId)?.disconnect();

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting && entry.intersectionRatio > 0.5) {
            // Panel is more than 50% visible - mark as seen
            this.markAsSeen(panelId);
          }
        }
      },
      { threshold: 0.5 }
    );

    observer.observe(element);
    this.observers.set(panelId, observer);
  }

  /**
   * Stop observing a panel
   */
  unobservePanel(panelId: string): void {
    this.observers.get(panelId)?.disconnect();
    this.observers.delete(panelId);
  }

  /**
   * Unregister a panel completely (cleanup for component destruction)
   */
  unregister(panelId: string): void {
    this.unobservePanel(panelId);
    this.onChangeCallbacks.delete(panelId);
    this.panels.delete(panelId);
  }

  /**
   * Clear all tracking data
   */
  clear(): void {
    for (const observer of this.observers.values()) {
      observer.disconnect();
    }
    this.observers.clear();
    this.panels.clear();
    this.onChangeCallbacks.clear();
  }
}

// Singleton instance
export const activityTracker = new ActivityTracker();
