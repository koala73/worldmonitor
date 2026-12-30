import type { PanelConfig } from '@/types';
import { SITE_VARIANT } from '@/config/variant';
import { getConvexApi, getConvexClient, waitForConvexAuthForUser } from '@/services/convex-client';
import { loadTabsState, readStoredTabs, type TabsState } from '@/services/tab-store';
import { safeStorageGetChecked, safeStorageSet, safeStorageSetChecked } from '@/utils/safe-storage';
import { registerTabCloudSyncRuntime } from './tab-cloud-sync-registry';
import {
  MAX_DASHBOARD_TAB_CHANGES_PER_CALL,
  MAX_SYNCED_DASHBOARD_TABS,
  type DashboardTabChange,
  type DashboardTabRecord,
  type DashboardTabRow,
  type SyncDashboardTabsResult,
} from '../../shared/dashboard-tab-sync';
import {
  captureTabRecord,
  emptyHeldTabs,
  emptyTabSyncMeta,
  hashTabRecord,
  applyTabRecord,
  mergeTabs,
  type HeldTabs,
  type MergeMode,
  type PendingTabChange,
  type SentWrite,
  type TabSyncMeta,
} from './tab-sync-merge';

/**
 * Dashboard tab sync driver (#11141). Keeps this device's tabs and the
 * signed-in account's `userDashboardTabs` rows in step: subscribes to the
 * rows, merges (src/services/tab-sync-merge.ts), applies the result through
 * the layout manager, and pushes local edits.
 *
 * Failure is quiet: an error reconnects a couple of times and then stops
 * sync, and tabs keep working locally. `onStopped` lets App hand the blob's
 * panel keys back to cloud-prefs, so a missing deployment never loses panel
 * sync.
 *
 * Each window keeps its own copy of the sync state in memory and only writes
 * it to storage for the next load. Two windows of one account share storage,
 * so reading another window's bases would make each one see its own older
 * tabs as edits and push them back and forth.
 */

/** What the layout manager provides. */
export interface TabSyncHost {
  /**
   * The tabs, with the active tab refreshed from live state. Must not write
   * any cloud-synced preference key (panel order included).
   */
  captureTabs(): TabsState | null;
  /**
   * Store and show a merged state; re-apply the active tab when
   * `activeChanged`. Returns false when the tabs could not be stored.
   */
  applyTabs(next: TabsState, activeChanged: boolean): boolean | void;
  currentPanelSettings(): Record<string, PanelConfig>;
  defaultTabName(): string;
  /** The panel order before anyone moved a panel, for the untouched-tab test. */
  defaultPanelOrder(): readonly string[];
  newTabId(): string;
}

export interface TabSyncTransport {
  subscribe(variant: string, onRows: (rows: DashboardTabRow[]) => void, onError: (err: Error) => void): () => void;
  sync(args: { variant: string; expectedUserId: string; changes: DashboardTabChange[] }): Promise<SyncDashboardTabsResult>;
}

export type TabSyncStopReason = 'error' | 'unavailable' | 'wrong-account' | 'invalid';

const META_KEY = `worldmonitor-tabs-sync-v1:${SITE_VARIANT}`;
// Per account: tabs an account switch took off this device before they
// reached that account. They come back at its next sign-in.
const HELD_KEY = `worldmonitor-tabs-held-v1:${SITE_VARIANT}`;
const MAX_HELD_TABS = 50;
const MAX_HELD_ACCOUNTS = 5;
// The account signed in on this device now, written at sign-in and cleared at
// sign-out. When the next sign-in finds another account here, that account
// left without tab sync seeing it go. The value is `<account>#<sign-in>`: a
// departure is recorded once per sign-in (see `departed` in the sync state).
const SIGNED_IN_KEY = `worldmonitor-tabs-signed-in-v1:${SITE_VARIANT}`;
// Accounts that left while the layout had no tabs to read, oldest first.
// The next pass that can read the tabs marks each one's work as its own.
const DEPARTED_KEY = `worldmonitor-tabs-departed-v1:${SITE_VARIANT}`;
// cloud-prefs-sync.ts records the account at every sign-in. It is read
// before that sign-in overwrites it, as the previous account when this
// browser has no tab-sync state yet.
const LAST_SIGNED_IN_AS_KEY = 'wm-last-signed-in-as';
const PUSH_DEBOUNCE_MS = 2_000;
const ACTIVE_CHECK_INTERVAL_MS = 30_000;
/** Waits before each reconnect after an error; then sync stops for the page. */
const RECONNECT_DELAYS_MS = [15_000, 60_000];

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Parse stored sync state; null when absent, unreadable or unusable. */
export function loadTabSyncMeta(): TabSyncMeta | null {
  return parseTabSyncMeta(safeStorageGetChecked(META_KEY).value);
}

function parseTabSyncMeta(raw: string | null): TabSyncMeta | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return null;
    const userId = typeof parsed.userId === 'string' ? parsed.userId : null;
    const base: TabSyncMeta['base'] = {};
    if (isRecord(parsed.base)) {
      for (const [id, entry] of Object.entries(parsed.base)) {
        if (isRecord(entry) && Number.isInteger(entry.version) && typeof entry.hash === 'string') {
          base[id] = { version: entry.version as number, hash: entry.hash };
        }
      }
    }
    const tombstones = Array.isArray(parsed.tombstones)
      ? parsed.tombstones.filter((id): id is string => typeof id === 'string')
      : [];
    const carried: TabSyncMeta['carried'] = {};
    if (isRecord(parsed.carried)) {
      for (const [id, list] of Object.entries(parsed.carried)) {
        if (!Array.isArray(list)) continue;
        const entries = list.filter((p): p is { key: string; on: boolean; bottom?: boolean } =>
          isRecord(p) && typeof p.key === 'string' && typeof p.on === 'boolean');
        if (entries.length > 0) carried[id] = entries;
      }
    }
    const heldBack = Array.isArray(parsed.heldBack)
      ? parsed.heldBack.filter((id): id is string => typeof id === 'string')
      : [];
    const heldBackHashes: Record<string, string> = {};
    if (isRecord(parsed.heldBackHashes)) {
      for (const [id, hash] of Object.entries(parsed.heldBackHashes)) {
        if (typeof hash === 'string' && hash.length > 0) heldBackHashes[id] = hash;
      }
    }
    const sent = parseSent(parsed.sent);
    const foreign: Record<string, string> = {};
    if (isRecord(parsed.foreign)) {
      for (const [id, owner] of Object.entries(parsed.foreign)) if (typeof owner === 'string') foreign[id] = owner;
    }
    const foreignHashes: Record<string, string> = {};
    if (isRecord(parsed.foreignHashes)) {
      for (const [id, hash] of Object.entries(parsed.foreignHashes)) {
        if (typeof hash === 'string' && hash.length > 0) foreignHashes[id] = hash;
      }
    }
    const departed = Array.isArray(parsed.departed)
      ? parsed.departed.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : [];
    return {
      userId, base, tombstones, carried,
      ...(heldBack.length > 0 ? { heldBack } : {}),
      ...(Object.keys(heldBackHashes).length > 0 ? { heldBackHashes } : {}),
      ...(parsed.signedOut === true ? { signedOut: true } : {}),
      ...(Object.keys(sent).length > 0 ? { sent } : {}),
      ...(Object.keys(foreign).length > 0 ? { foreign } : {}),
      ...(Object.keys(foreignHashes).length > 0 ? { foreignHashes } : {}),
      ...(departed.length > 0 ? { departed } : {}),
    };
  } catch {
    return null;
  }
}

function parseSent(value: unknown): Record<string, SentWrite> {
  const sent: Record<string, SentWrite> = {};
  if (isRecord(value)) {
    for (const [id, entry] of Object.entries(value)) {
      if (isRecord(entry) && Number.isInteger(entry.version) && typeof entry.hash === 'string') {
        sent[id] = { version: entry.version as number, hash: entry.hash };
      }
    }
  }
  return sent;
}

/**
 * Tombstones queued by the lazy facade for an account that signed out before
 * the driver finished loading, retained in memory until durably persisted into
 * `META_KEY` via `saveTabSyncMeta`.
 */
const pendingTombstonesByAccount = new Map<string, Set<string>>();

function queuePendingTombstones(account: string, tabIds: readonly string[]): void {
  if (!account || tabIds.length === 0) return;
  let set = pendingTombstonesByAccount.get(account);
  if (!set) {
    set = new Set();
    pendingTombstonesByAccount.set(account, set);
  }
  for (const id of tabIds) set.add(id);
}

function saveTabSyncMeta(meta: TabSyncMeta): boolean {
  const account = meta.userId;
  const queued = account ? pendingTombstonesByAccount.get(account) : undefined;
  const appliedIds: string[] = [];
  if (queued && queued.size > 0) {
    for (const tabId of queued) {
      if ((meta.base[tabId] || meta.sent?.[tabId]) && !meta.tombstones.includes(tabId)) {
        meta.tombstones.push(tabId);
      }
      appliedIds.push(tabId);
    }
  }
  const ok = safeStorageSetChecked(META_KEY, JSON.stringify(meta));
  if (ok && account && queued && appliedIds.length > 0) {
    for (const id of appliedIds) queued.delete(id);
    if (queued.size === 0) pendingTombstonesByAccount.delete(account);
  }
  return ok;
}

/**
 * Held tabs as stored: each tab's record (what the server would hold, a few
 * hundred bytes) and its sync base, plus deletes that never reached the
 * account. A held tab is rebuilt from its record when it comes back.
 */
interface StoredHeld {
  records: Array<{ id: string; record: DashboardTabRecord }>;
  base: TabSyncMeta['base'];
  tombstones: string[];
  sent: Record<string, SentWrite>;
}

/** The held store; null when it exists but cannot be read, so no write replaces it. */
function loadHeld(): Record<string, StoredHeld> | null {
  const read = safeStorageGetChecked(HELD_KEY);
  if (!read.ok) return null;
  const raw = read.value;
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return null;
    const out: Record<string, StoredHeld> = {};
    for (const [userId, entry] of Object.entries(parsed)) {
      if (!isRecord(entry)) continue;
      const records = (Array.isArray(entry.records) ? entry.records : []).filter((r): r is StoredHeld['records'][number] =>
        isRecord(r) && typeof r.id === 'string' && isRecord(r.record)
        && typeof r.record.name === 'string' && Array.isArray(r.record.panels));
      const tombstones = Array.isArray(entry.tombstones)
        ? entry.tombstones.filter((id): id is string => typeof id === 'string')
        : [];
      if (records.length === 0 && tombstones.length === 0) continue;
      const base = parseTabSyncMeta(JSON.stringify({ base: entry.base }))?.base ?? {};
      out[userId] = { records, base, tombstones, sent: parseSent(entry.sent) };
    }
    return out;
  } catch {
    return null;
  }
}

function saveHeld(held: Record<string, StoredHeld>): boolean {
  return safeStorageSetChecked(HELD_KEY, JSON.stringify(held));
}

const pick = <T>(map: Record<string, T>, keep: ReadonlySet<string>): Record<string, T> =>
  Object.fromEntries(Object.entries(map).filter(([id]) => keep.has(id)));

/**
 * Keep accounts' held tabs and deletes, replacing older copies, in one
 * write. Returns false when they could not all be stored: the caller must
 * then keep them on the device.
 */
function holdTabs(add: Record<string, HeldTabs>): boolean {
  const all = loadHeld();
  if (!all) return false;
  for (const [userId, held] of Object.entries(add)) {
    const prev = all[userId] ?? { records: [], base: {}, tombstones: [], sent: {} };
    const records = held.tabs.map((t) => ({ id: t.id, record: captureTabRecord(t, held.carried[t.id]) }));
    const fresh = new Set([...records.map((r) => r.id), ...held.tombstones]);
    const merged = [...prev.records.filter((r) => !fresh.has(r.id)), ...records];
    // Dropping one would lose it: refuse the whole hold instead.
    if (merged.length > MAX_HELD_TABS) return false;
    const tombstones = [...prev.tombstones.filter((id) => !fresh.has(id)), ...held.tombstones];
    const keep = new Set([...merged.map((r) => r.id), ...tombstones]);
    delete all[userId];
    all[userId] = {
      records: merged,
      base: pick({ ...prev.base, ...held.base }, keep),
      tombstones,
      sent: pick({ ...prev.sent, ...held.sent }, keep),
    };
  }
  // The accounts held for longest go first.
  for (const key of Object.keys(all).slice(0, Math.max(0, Object.keys(all).length - MAX_HELD_ACCOUNTS))) delete all[key];
  return saveHeld(all);
}

/**
 * Forget held tabs and deletes the device now holds itself: by id, the hash
 * of the held record that was put back (null for a delete). Another window
 * may have held a newer copy since; that one stays.
 */
function releaseHeld(userId: string, released: ReadonlyMap<string, string | null>): void {
  const all = loadHeld();
  const entry = all?.[userId];
  if (!all || !entry || released.size === 0) return;
  const records = entry.records.filter((r) => !released.has(r.id) || released.get(r.id) !== hashTabRecord(r.record));
  const tombstones = entry.tombstones.filter((id) => !released.has(id) || released.get(id) !== null);
  if (records.length === 0 && tombstones.length === 0) delete all[userId];
  else {
    const keep = new Set([...records.map((r) => r.id), ...tombstones]);
    all[userId] = { records, base: pick(entry.base, keep), tombstones, sent: pick(entry.sent, keep) };
  }
  saveHeld(all);
}

/** Rebuild held tabs for the merge from their records. */
function heldForMerge(stored: StoredHeld, currentPanelSettings: Record<string, PanelConfig>): HeldTabs {
  const held = emptyHeldTabs();
  for (const { id, record } of stored.records) {
    const { tab, carried } = applyTabRecord(undefined, record, currentPanelSettings, id);
    held.tabs.push(tab);
    if (carried.length > 0) held.carried[id] = carried;
  }
  held.base = { ...stored.base };
  held.sent = { ...stored.sent };
  held.tombstones = [...stored.tombstones];
  return held;
}

/**
 * The rows a `listDashboardTabs` answer carries, or null when it carries no
 * snapshot. The query answers null to a caller whose Convex token has lapsed;
 * merging that as an empty account would delete every synced tab.
 */
export function rowsFromTabQuery(value: unknown): DashboardTabRow[] | null {
  return Array.isArray(value) ? value as DashboardTabRow[] : null;
}

async function convexTransport(userId: string): Promise<TabSyncTransport | 'auth-timeout' | null> {
  const [client, api] = await Promise.all([getConvexClient(), getConvexApi()]);
  if (!client || !api) return null;
  if (!await waitForConvexAuthForUser(userId)) return 'auth-timeout';
  return {
    subscribe(variant, onRows, onError) {
      const teardown = client.onUpdate(
        api.userPreferences.listDashboardTabs,
        { variant: variant as 'full' },
        (value) => {
          const rows = rowsFromTabQuery(value);
          if (rows) onRows(rows);
        },
        onError,
      );
      return typeof teardown === 'function' ? teardown : () => {};
    },
    sync(args) {
      return client.mutation(api.userPreferences.syncDashboardTabs, {
        ...args,
        variant: args.variant as 'full',
      });
    },
  };
}

type TransportFactory = (userId: string) => Promise<TabSyncTransport | 'auth-timeout' | null>;
let transportFactory: TransportFactory = convexTransport;

/** Test seam: replace the Convex transport. */
export function __setTabSyncTransportForTests(factory: TransportFactory | null): void {
  transportFactory = factory ?? convexTransport;
}

interface Pending {
  userId: string;
  mode: MergeMode;
  previousSyncKnown: boolean;
  /** With previousSyncKnown false: the tab ids on the device at sign-in (null: unread). */
  previousTabIds: string[] | null;
  /** For an account switch: the previous account's sync state. */
  previousMeta: TabSyncMeta;
  /** This account's tabs an earlier switch held, to put back. */
  restore: StoredHeld | null;
}

interface Session {
  userId: string;
  generation: number;
  host: TabSyncHost;
  onStopped: (reason: TabSyncStopReason) => void;
  pending: Pending | null;
  /** This window's sync state, from its first pass on. */
  meta: TabSyncMeta | null;
  rows: DashboardTabRow[] | null;
  /**
   * Rows this session wrote or was handed in a conflict, newer than the
   * subscription has shown yet. A pass merges against rows with these laid
   * over, or it would undo its own landed writes.
   */
  learned: Map<string, DashboardTabRow>;
  /**
   * Tabs a conflict reported the server has no row for, with the creation
   * time of the row the subscription still shows. That row is hidden until
   * the subscription shows a different one (a recreation gets a new time).
   */
  absent: Map<string, number>;
  /** Held tabs put back this session whose held copy is not yet released, with that copy's hash (null: a delete). */
  unreleased: Map<string, string | null>;
  reconnects: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  unsubscribe: (() => void) | null;
  transport: TabSyncTransport | null;
  running: boolean;
  rerun: boolean;
  debounce: ReturnType<typeof setTimeout> | null;
  interval: ReturnType<typeof setInterval> | null;
  localOnly: Set<string>;
  onVisibility: (() => void) | null;
}

let generation = 0;
let session: Session | null = null;
let prepared: Pending | null = null;
/** Set when the deployment lacks the functions; sync stays off for the page. */
let unavailableForPage = false;
/**
 * The account this page's auth settled on: set at sign-in preparation, null
 * at sign-out, undefined until either. Before it is known the stored marker
 * may name an account whose session already ended, so no delete is recorded.
 */
let settledAccount: string | null | undefined;
/** This page's copy of the departed list, for when storage cannot keep it. */
let departed: string[] = [];
/**
 * The account whose tabs this page holds: the stored state's account when
 * the layout loaded its tabs (the signed-in account when no sync has named
 * one yet), then each account a pass applies. Another window can move the
 * stored state on; this page's tabs stay where they were. Null until the
 * layout loads (whatever it loads then is current), and UNKNOWN_ACCOUNT
 * when the owner could not be read: such a page does not sync.
 */
interface BootTabsSnapshot {
  tabs: TabsState;
  /** Departure markers (`<account>#<signIn>`) that already existed when `tabs` was captured. */
  departed: ReadonlySet<string>;
}

let pageTabsAccount: string | null = null;
/** Boot-time live tabs snapshot captured when the layout mounts, bound to departures already present at capture time. */
let bootTabsSnapshot: BootTabsSnapshot | null = null;
/** Departure markers (`<account>#<signIn>`) recorded in this window or already departed when this window loaded its tabs. */
const observedDepartureMarkers = new Set<string>();
/** Never an account id: the page's tabs belong to an account it could not read. */
const UNKNOWN_ACCOUNT = '\u0000unknown';

function coversAccountDeparture(
  meta: TabSyncMeta,
  account: string | null | undefined,
  departedAtBoot: ReadonlySet<string>,
): boolean {
  if (!account) return false;
  const marker = meta.departed?.find((m) => markerAccount(m) === account);
  return marker !== undefined && departedAtBoot.has(marker);
}

/**
 * Reconcile an in-memory pending switch's `previousMeta` from the authoritative
 * stored `meta`, adopting `(foreign, foreignHashes)` and `(heldBack, heldBackHashes)`
 * together so a stored hash is never paired with a stale owner, while refusing
 * to let a stale pre-departure `settle()` overwrite clear captured departure marks.
 */
function reconcilePendingFromMeta(pending: Pending | null | undefined, meta: TabSyncMeta | null | undefined): void {
  if (!pending || !meta || meta.userId === pending.userId) return;
  const prev = pending.previousMeta;
  if (prev.signedOut && !meta.signedOut) return;
  const prevDeparted = prev.departed ?? [];
  const metaDeparted = meta.departed ?? [];
  if (
    prevDeparted.length > 0
    && !prevDeparted.every((m) => metaDeparted.includes(m) || metaDeparted.some((n) => markerAccount(n) === markerAccount(m)))
  ) {
    return;
  }
  const previous = carryForeignMarks(prev, meta);
  if (metaDeparted.length > 0) previous.departed = metaDeparted;
  if (previous.userId === meta.userId && meta.signedOut) {
    if (meta.heldBack) previous.heldBack = meta.heldBack;
    else delete previous.heldBack;
    if (meta.heldBackHashes) previous.heldBackHashes = meta.heldBackHashes;
    else delete previous.heldBackHashes;
    previous.signedOut = true;
  }
  pending.previousMeta = previous;
}

/**
 * If this window's in-memory tabs were loaded under an account whose departure
 * was recorded in a different window (never observed or reloaded here), a hash
 * mismatch can reflect this window's older pre-departure draft rather than a
 * post-departure edit. Fall back to ID-only hold for that account so its older
 * draft is never released to the next account.
 */
function stripUnobservedDepartureHashes(meta: TabSyncMeta): TabSyncMeta {
  if (!pageTabsAccount) return meta;
  const matchesPageTabs = (owner: string | null | undefined): boolean =>
    pageTabsAccount === UNKNOWN_ACCOUNT || (Boolean(owner) && pageTabsAccount === owner);
  let next = meta;
  if (
    next.signedOut
    && next.heldBackHashes
    && matchesPageTabs(next.userId)
    && !coversAccountDeparture(next, next.userId, observedDepartureMarkers)
  ) {
    next = { ...next };
    delete next.heldBackHashes;
  }
  if (next.foreign && next.foreignHashes) {
    let strippedForeign: Record<string, string> | null = null;
    for (const [id, owner] of Object.entries(next.foreign)) {
      if (
        matchesPageTabs(owner)
        && next.foreignHashes[id]
        && !coversAccountDeparture(next, owner, observedDepartureMarkers)
      ) {
        strippedForeign ??= { ...next.foreignHashes };
        delete strippedForeign[id];
      }
    }
    if (strippedForeign) {
      next = { ...next };
      if (Object.keys(strippedForeign).length > 0) next.foreignHashes = strippedForeign;
      else delete next.foreignHashes;
    }
  }
  return next;
}

/**
 * Stamp boot-time live hashes onto departure marks (`heldBack` or `foreign`)
 * whose departure already existed when `snapshot` was captured, and reconcile
 * any in-memory pending switch metadata from the authoritative stored baseline.
 * Only fills missing hashes, never overwrites an existing baseline, and never
 * populates marks from a departure that happened after `snapshot` was captured.
 * Returns false if reading or persisting required baseline hashes failed.
 */
function stampLoadedDepartureHashes(snapshot: BootTabsSnapshot): boolean {
  const read = safeStorageGetChecked(META_KEY);
  if (!read.ok) return false;
  if (!read.value) return true;
  const meta = parseTabSyncMeta(read.value);
  if (!meta) return true;

  const heldCovered = coversAccountDeparture(meta, meta.userId, snapshot.departed);
  let dirty = false;
  for (const t of snapshot.tabs.tabs) {
    const needsHeld = heldCovered && meta.signedOut && meta.heldBack?.includes(t.id) && !meta.heldBackHashes?.[t.id];
    const foreignOwner = meta.foreign?.[t.id];
    const needsForeign = Boolean(foreignOwner)
      && !meta.foreignHashes?.[t.id]
      && coversAccountDeparture(meta, foreignOwner, snapshot.departed);
    if (!needsHeld && !needsForeign) continue;
    const liveHash = hashTabRecord(captureTabRecord(t, meta.carried[t.id]));
    if (needsHeld) {
      meta.heldBackHashes = { ...(meta.heldBackHashes ?? {}), [t.id]: liveHash };
      dirty = true;
    }
    if (needsForeign) {
      meta.foreignHashes = { ...(meta.foreignHashes ?? {}), [t.id]: liveHash };
      dirty = true;
    }
  }
  if (dirty && !saveTabSyncMeta(meta)) return false;

  reconcilePendingFromMeta(prepared, meta);
  reconcilePendingFromMeta(session?.pending, meta);
  return true;
}

/** The layout has loaded its tabs from storage: they are the stored state's account's. */
export function notePageTabsLoaded(
  capturedOwner?: string | null,
  liveTabs?: TabsState | null,
  capturedDeparted?: readonly string[] | null,
): void {
  const stored = safeStorageGetChecked(META_KEY);
  const storedMeta = stored.ok ? parseTabSyncMeta(stored.value) : null;
  const queuedDeparted = readDeparted() ?? [];
  const departedSet = new Set<string>([
    ...(capturedDeparted ?? storedMeta?.departed ?? []),
    ...queuedDeparted,
  ]);
  for (const m of departedSet) observedDepartureMarkers.add(m);
  if (liveTabs) {
    if (departedSet.size > 0) {
      bootTabsSnapshot = {
        tabs: JSON.parse(JSON.stringify(liveTabs)) as TabsState,
        departed: departedSet,
      };
      stampLoadedDepartureHashes(bootTabsSnapshot);
    } else {
      bootTabsSnapshot = null;
      if (storedMeta) {
        reconcilePendingFromMeta(prepared, storedMeta);
        reconcilePendingFromMeta(session?.pending, storedMeta);
      }
    }
  }
  if (capturedOwner !== undefined) {
    pageTabsAccount = capturedOwner;
    return;
  }
  const owner = stored.ok ? storedMeta?.userId : undefined;
  if (owner || !stored.ok) {
    pageTabsAccount = owner || UNKNOWN_ACCOUNT;
    return;
  }
  // No sync has finished on this device: the tabs are the signed-in
  // account's work, or nobody's when no account is signed in.
  const signedIn = safeStorageGetChecked(SIGNED_IN_KEY);
  pageTabsAccount = signedIn.ok ? markerAccount(signedIn.value) || null : UNKNOWN_ACCOUNT;
}

/** The account a signed-in marker names. */
function markerAccount(marker: string | null): string {
  if (!marker) return '';
  const at = marker.lastIndexOf('#');
  return at < 0 ? marker : marker.slice(0, at);
}

/** A marker for a new sign-in of `userId`. */
function newMarker(userId: string): string {
  return `${userId}#${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** Sign-ins (markers) whose departure is not recorded yet; null when the list cannot be read. */
function readDeparted(): string[] | null {
  const read = safeStorageGetChecked(DEPARTED_KEY);
  if (!read.ok) return null;
  let stored: string[] = [];
  try {
    const parsed: unknown = read.value ? JSON.parse(read.value) : [];
    if (Array.isArray(parsed)) stored = parsed.filter((id): id is string => typeof id === 'string' && id.length > 0);
  } catch { /* unparseable: only this page's copy */ }
  return [...new Set([...stored, ...departed])];
}

/**
 * Record `add` (and the accounts already waiting) as gone, oldest first; one
 * that cannot be recorded yet keeps its place, and so do those after it.
 * `left` counts the waiting ones; `saved` is whether the list was stored.
 */
type StoredTabsSnapshot = ReturnType<typeof readStoredTabs>;

function recordDepartures(
  add: readonly string[],
  host: TabSyncHost | undefined,
  storedOverride?: StoredTabsSnapshot,
): { left: number; saved: boolean } {
  const waiting = readDeparted();
  if (waiting === null) return { left: add.length || 1, saved: false };
  const all = [...new Set([...waiting, ...add])];
  const left: string[] = [];
  for (const leaver of all) {
    if (left.length > 0 || !recordDeparture(leaver, host, storedOverride)) left.push(leaver);
  }
  const saved = safeStorageSetChecked(DEPARTED_KEY, left.length > 0 ? JSON.stringify(left) : '');
  // The page keeps its own copy only when storage could not: a stored list
  // another window has since worked through must not come back from here.
  departed = saved ? [] : left;
  return { left: left.length, saved };
}

/**
 * Read which account this browser's tabs belong to, before cloud-prefs
 * records the new sign-in. Returns whether tab sync will run, so App can
 * hand the blob's panel keys to tab records from the first moment.
 * `windowsShareTabs`: sync gave up for this page, and the stored tabs are
 * still this account's, so windows can share them.
 */
export function prepareTabSyncSignIn(userId: string, enabled: boolean, host?: TabSyncHost): { willSync: boolean; windowsShareTabs?: boolean } {
  prepared = null;
  settledAccount = userId;
  // A direct switch: stop the previous account's session first, so the
  // state it stores (and the tabs it held back) is what this sign-in reads.
  if (session && session.userId !== userId) stopTabSync();
  // An unreadable key would look like "no previous account" and pick the
  // wrong merge mode; tabs stay local instead.
  const signedIn = safeStorageGetChecked(SIGNED_IN_KEY);
  if (!signedIn.ok) return { willSync: false };
  const signedInAs = markerAccount(signedIn.value);
  // Before the layout has its tabs a departure cannot be read: it waits in
  // the departed list for the first pass. The signed-in account moves on
  // only once the departure is recorded or waiting there.
  const gone = recordDepartures(signedInAs && signedInAs !== userId ? [signedIn.value!] : [], host);
  if (readDeparted() === null) return { willSync: false };
  if (bootTabsSnapshot && !stampLoadedDepartureHashes(bootTabsSnapshot)) return { willSync: false };
  const stored = safeStorageGetChecked(META_KEY);
  if (!stored.ok) return { willSync: false };
  const meta = parseTabSyncMeta(stored.value);
  // A new sign-in gets a new marker, also when the stored marker names this
  // account but its departure is already recorded: the next departure must
  // be recorded again, not taken as done.
  const fresh = signedInAs !== userId || !!(signedIn.value && meta?.departed?.includes(signedIn.value));
  // A marker that cannot move would record a departure again on the next
  // load, over work done under this account: no sync until it moves.
  if ((gone.left === 0 || gone.saved) && fresh && !safeStorageSetChecked(SIGNED_IN_KEY, newMarker(userId))) {
    return { willSync: false };
  }
  const own = meta?.userId === userId && (meta.signedOut || meta.heldBack || meta.heldBackHashes);
  const departedLeft = (meta?.departed ?? []).filter((m) => markerAccount(m) !== userId);
  if (meta && (own || departedLeft.length !== (meta.departed ?? []).length)) {
    // This account is back: the marks from its last departure no longer
    // describe this device, whether or not sync runs this time. A failed
    // write leaves them, but they name the last sign-in, not this one.
    if (own) {
      delete meta.signedOut;
      delete meta.heldBack;
      delete meta.heldBackHashes;
    }
    if (departedLeft.length > 0) meta.departed = departedLeft;
    else delete meta.departed;
    saveTabSyncMeta(meta);
  }
  // Another window already finished this sign-in: the stored state is this
  // account's, but this page still shows another account's tabs, and nothing
  // left can tell them from this account's work. They stay on the device.
  const showsOtherAccount = !!pageTabsAccount && pageTabsAccount !== userId && meta?.userId === userId;
  if (!enabled) return { willSync: false };
  if (unavailableForPage) return { willSync: false, windowsShareTabs: !showsOtherAccount };
  let previous: string | null;
  let previousSyncKnown: boolean;
  if (meta?.userId) {
    previous = meta.userId;
    previousSyncKnown = true;
  } else {
    const last = safeStorageGetChecked(LAST_SIGNED_IN_AS_KEY);
    if (!last.ok) return { willSync: false };
    previous = last.value;
    previousSyncKnown = false;
  }
  if (showsOtherAccount) return { willSync: false };
  let mode: MergeMode;
  if (previous && previous !== userId) mode = 'account-switch';
  else if (meta?.userId === userId) mode = 'normal';
  else mode = 'first-sync';
  prepared = {
    userId,
    mode,
    previousSyncKnown,
    previousTabIds: previousSyncKnown ? null : tabIdsNow(host),
    previousMeta: meta?.userId ? meta : carryForeignMarks(emptyTabSyncMeta(previous), meta),
    restore: loadHeld()?.[userId] ?? null,
  };
  return { willSync: true };
}

export function startTabSync(
  userId: string,
  host: TabSyncHost,
  onStopped: (reason: TabSyncStopReason) => void = () => {},
): void {
  stopTabSync();
  if (unavailableForPage) return;
  const pending = prepared?.userId === userId ? prepared : null;
  prepared = null;
  if (!pending) return;
  generation += 1;
  const current: Session = {
    userId,
    generation,
    host,
    onStopped,
    pending,
    meta: null,
    rows: null,
    learned: new Map(),
    absent: new Map(),
    unreleased: new Map(),
    reconnects: 0,
    reconnectTimer: null,
    unsubscribe: null,
    transport: null,
    running: false,
    rerun: false,
    debounce: null,
    interval: null,
    localOnly: new Set(),
    onVisibility: null,
  };
  session = current;
  void connect(current);
}

function isCurrent(s: Session): boolean {
  return session === s && s.generation === generation;
}

/** The deployment has no tab-sync functions: retrying cannot help. */
function isMissingFunction(err: unknown): boolean {
  return err instanceof Error && /Could not find public function/i.test(err.message);
}

/**
 * The server refused a record as malformed: resending the same tabs cannot
 * help. A scope or panel filter is checked by the team-layout rules, which
 * name the refusal INVALID_LAYOUT.
 */
function isInvalidTab(err: unknown): boolean {
  const data = (err as { data?: unknown } | null)?.data;
  return isRecord(data) && (data.kind === 'INVALID_TAB' || data.kind === 'INVALID_LAYOUT');
}

function fail(s: Session, reason: TabSyncStopReason, err?: unknown): void {
  if (!isCurrent(s)) return;
  if (reason === 'error' && isMissingFunction(err)) reason = 'unavailable';
  if (reason === 'error' && isInvalidTab(err)) reason = 'invalid';
  if (reason === 'error' && s.reconnects < RECONNECT_DELAYS_MS.length) {
    if (err) console.warn('[tab-sync] reconnecting:', err instanceof Error ? err.message : err);
    disconnect(s);
    const delay = RECONNECT_DELAYS_MS[s.reconnects]!;
    s.reconnects += 1;
    if (s.reconnectTimer) clearTimeout(s.reconnectTimer);
    s.reconnectTimer = setTimeout(() => {
      s.reconnectTimer = null;
      if (isCurrent(s)) void connect(s);
    }, delay);
    return;
  }
  if (reason !== 'wrong-account') unavailableForPage = true;
  if (err) console.warn('[tab-sync] stopped:', err instanceof Error ? err.message : err);
  stopTabSync();
  s.onStopped(reason);
}

/** Drop the subscription and timers; the session itself stays current. */
function disconnect(s: Session): void {
  try { s.unsubscribe?.(); } catch { /* already gone */ }
  s.unsubscribe = null;
  s.transport = null;
  s.rows = null;
  if (s.debounce) clearTimeout(s.debounce);
  s.debounce = null;
  if (s.interval) clearInterval(s.interval);
  s.interval = null;
  if (s.onVisibility && typeof document !== 'undefined') document.removeEventListener('visibilitychange', s.onVisibility);
  s.onVisibility = null;
}

async function connect(s: Session): Promise<void> {
  let transport: TabSyncTransport | 'auth-timeout' | null;
  try {
    transport = await transportFactory(s.userId);
  } catch (err) {
    fail(s, 'error', err);
    return;
  }
  if (!isCurrent(s)) return;
  if (transport === 'auth-timeout') {
    fail(s, 'error', new Error('Convex auth was not ready for this account'));
    return;
  }
  if (!transport) {
    fail(s, 'unavailable');
    return;
  }
  s.transport = transport;
  try {
    s.unsubscribe = transport.subscribe(
      SITE_VARIANT,
      (rows) => {
        if (!isCurrent(s)) return;
        s.rows = rows;
        void runPass(s);
      },
      (err) => fail(s, 'error', err),
    );
  } catch (err) {
    fail(s, 'error', err);
    return;
  }
  if (typeof document !== 'undefined') {
    s.onVisibility = () => {
      if (document.visibilityState === 'hidden') void runPass(s);
    };
    document.addEventListener('visibilitychange', s.onVisibility);
  }
  s.interval = setInterval(() => {
    if (typeof document === 'undefined' || document.visibilityState === 'visible') void runPass(s);
  }, ACTIVE_CHECK_INTERVAL_MS);
}

export function stopTabSync(): void {
  const s = session;
  session = null;
  generation += 1;
  if (!s) return;
  disconnect(s);
  if (s.reconnectTimer) clearTimeout(s.reconnectTimer);
  if (!s.meta) return;
  // Only while the marker names this account: otherwise another window has
  // signed in or out since, and the stored state (another account's, or this
  // one's recorded departure) is newer than this page's copy.
  const signedIn = safeStorageGetChecked(SIGNED_IN_KEY);
  if (!signedIn.ok || markerAccount(signedIn.value) !== s.userId) return;
  const found = unpushedOf(s.host, s.meta);
  const meta = { ...s.meta };
  // Unreadable tabs: no list, so a later switch holds every unpushed tab.
  if (found) {
    meta.heldBack = found.ids;
    if (Object.keys(found.hashes).length > 0) meta.heldBackHashes = found.hashes;
    else delete meta.heldBackHashes;
  } else {
    delete meta.heldBack;
    delete meta.heldBackHashes;
  }
  saveTabSyncMeta(meta);
}

/**
 * Tabs holding this account's work that never reached it: new since the
 * last push, or edited; null when the tabs cannot be read. An account
 * switch leaves them out of the next account, where tabs made later
 * (while signed out) still go.
 */
interface UnpushedSnapshot {
  ids: string[];
  hashes: Record<string, string>;
}

function unpushedOf(
  host: TabSyncHost | undefined,
  meta: TabSyncMeta,
  leaverOwnsState = true,
  storedOverride?: StoredTabsSnapshot,
): UnpushedSnapshot | null {
  let local: TabsState | null;
  try {
    local = host?.captureTabs() ?? null;
  } catch {
    return null;
  }
  if (local) return unpushedIn(local, meta);
  // Before the layout has its tabs, the stored tabs are still the leaver's;
  // recording from them now beats recording later from tabs the next account
  // may have made. On the leaver's own state the active tab counts as
  // unpushed: its stored copy can lag the screen, and a synced tab held back
  // is skipped by the merge. On another account's state that tab may be
  // that account's synced tab, so only tabs that differ from it count.
  const read = storedOverride ?? readStoredTabs();
  // Storage that cannot be read leaves the answer unknown.
  if (!read.ok) return null;
  const stored = read.state;
  // No tabs stored, or none the layout can load: it starts with fresh tabs,
  // made after the departure, so none are the leaver's work.
  if (!stored) return { ids: [], hashes: {} };
  const snapshot = unpushedIn(stored, meta);
  const active = stored.activeTabId;
  if (leaverOwnsState && stored.tabs.some((t) => t.id === active) && !snapshot.ids.includes(active)) {
    snapshot.ids.push(active);
  }
  // The stored active tab can lag live panel state (panelSettings, panelOrder,
  // bottomSet). Never baseline it from the lagging stored blob: let
  // `notePageTabsLoaded` stamp its exact live boot hash once the layout mounts,
  // or fall back to ID-only hold if the layout never mounts.
  delete snapshot.hashes[active];
  return snapshot;
}

/** The tab ids on the device: the layout's, else the stored ones; null when neither reads. */
function tabIdsNow(host: TabSyncHost | undefined): string[] | null {
  let local: TabsState | null = null;
  try {
    local = host?.captureTabs() ?? null;
  } catch {
    local = null;
  }
  const state = local ?? loadTabsState();
  return state ? state.tabs.map((t) => t.id) : null;
}

function unpushedIn(local: TabsState, meta: TabSyncMeta): UnpushedSnapshot {
  const ids: string[] = [];
  const hashes: Record<string, string> = {};
  for (const t of local.tabs) {
    const base = meta.base[t.id];
    const hash = hashTabRecord(captureTabRecord(t, meta.carried[t.id]));
    if (!base || base.hash !== hash) {
      ids.push(t.id);
      hashes[t.id] = hash;
    }
  }
  return { ids, hashes };
}

/**
 * `leaver` signed in here and is gone. Its work that never reached its
 * account is marked as its own, so a later sign-in holds it for it:
 * - when the stored state is the leaver's, as `heldBack`, with `signedOut`
 *   set (unless an earlier departure set it already);
 * - otherwise (its sync never finished a pass), in `foreign`, leaving the
 *   work the state's own account left behind (`heldBack`) to that account.
 * Returns false when the tabs could not be read or the marks not stored,
 * so the caller tries again.
 */
function recordDeparture(
  marker: string,
  host: TabSyncHost | undefined,
  storedOverride?: StoredTabsSnapshot,
): boolean {
  const leaver = markerAccount(marker);
  const read = safeStorageGetChecked(META_KEY);
  if (!read.ok) return false;
  const meta = parseTabSyncMeta(read.value) ?? emptyTabSyncMeta(null);
  const found = unpushedOf(host, meta, meta.userId === leaver, storedOverride);
  if (!found) return false;
  const foreign = { ...(meta.foreign ?? {}) };
  const foreignHashes = { ...(meta.foreignHashes ?? {}) };
  // If a previously foreign tab was edited after its foreign owner departed,
  // it is now the current leaver's work rather than the old owner's.
  for (const id of found.ids) {
    if (
      foreign[id]
      && foreignHashes[id] !== undefined
      && found.hashes[id] !== undefined
      && foreignHashes[id] !== found.hashes[id]
    ) {
      delete foreign[id];
      delete foreignHashes[id];
    }
  }
  const unpushed = found.ids.filter((id) => !foreign[id]);
  // Recorded once per sign-in: a second recording (a signed-in marker that
  // did not move) would take work done since under the next account as the leaver's.
  if (meta.departed?.includes(marker)) return true;
  meta.departed = [...(meta.departed ?? []).filter((m) => markerAccount(m) !== leaver), marker];
  if (meta.userId === leaver) {
    meta.heldBack = unpushed;
    const heldBackHashes: Record<string, string> = {};
    for (const id of unpushed) {
      if (found.hashes[id]) heldBackHashes[id] = found.hashes[id]!;
    }
    if (Object.keys(heldBackHashes).length > 0) meta.heldBackHashes = heldBackHashes;
    else delete meta.heldBackHashes;
    if (Object.keys(foreign).length > 0) meta.foreign = foreign;
    else delete meta.foreign;
    if (Object.keys(foreignHashes).length > 0) meta.foreignHashes = foreignHashes;
    else delete meta.foreignHashes;
    meta.signedOut = true;
    if (!saveTabSyncMeta(meta)) return false;
    observedDepartureMarkers.add(marker);
    if (bootTabsSnapshot) stampLoadedDepartureHashes(bootTabsSnapshot);
    return true;
  }
  const theirs = new Set(meta.heldBack ?? []);
  const theirHashes = meta.heldBackHashes ? { ...meta.heldBackHashes } : undefined;
  let heldBackChanged = false;
  for (const id of unpushed) {
    const editedAfterTheirs = theirs.has(id)
      && theirHashes?.[id] !== undefined
      && found.hashes[id] !== undefined
      && theirHashes[id] !== found.hashes[id];
    if (!theirs.has(id) || editedAfterTheirs) {
      foreign[id] = leaver;
      if (found.hashes[id]) foreignHashes[id] = found.hashes[id]!;
      if (editedAfterTheirs) {
        theirs.delete(id);
        delete theirHashes![id];
        heldBackChanged = true;
      }
    }
  }
  if (heldBackChanged) {
    if (theirs.size > 0) meta.heldBack = [...theirs];
    else delete meta.heldBack;
    if (theirHashes && Object.keys(theirHashes).length > 0) meta.heldBackHashes = theirHashes;
    else delete meta.heldBackHashes;
  }
  if (Object.keys(foreign).length > 0) meta.foreign = foreign;
  else delete meta.foreign;
  if (Object.keys(foreignHashes).length > 0) meta.foreignHashes = foreignHashes;
  else delete meta.foreignHashes;
  if (!saveTabSyncMeta(meta)) return false;
  observedDepartureMarkers.add(marker);
  if (bootTabsSnapshot) stampLoadedDepartureHashes(bootTabsSnapshot);
  return true;
}

export interface LazyDepartureSnapshot {
  storedTabs?: StoredTabsSnapshot;
  capturedMarker?: string | null;
  pendingDeletes?: readonly string[];
  pendingDeletesAccount?: string | null;
}

/**
 * The account signed out. Stops sync and marks the stored state, so tabs
 * made or edited from now on go to whichever account signs in next, while
 * this account's unpushed work stays held for it.
 */
export function signOutTabSync(
  host: TabSyncHost,
  userId?: string | null,
  snapshot?: LazyDepartureSnapshot,
): void {
  stopTabSync();
  settledAccount = null;
  const currentRead = safeStorageGetChecked(SIGNED_IN_KEY);
  const current = snapshot !== undefined
    ? (snapshot.capturedMarker ?? null)
    : (currentRead.ok ? currentRead.value : null);
  // The sign-in that ends: the marker's, when it names the leaving account.
  const leaver = current && (!userId || markerAccount(current) === userId) ? current : userId || null;
  const leaverAccount = leaver ? markerAccount(leaver) : '';

  // Pre-departure deletes captured by the lazy facade before this window
  // signed out carry their own account provenance: do not discard them even
  // if another window already recorded `meta.departed` for the same marker.
  const deleteOwner = snapshot?.pendingDeletesAccount || leaverAccount;
  if (deleteOwner && snapshot?.pendingDeletes && snapshot.pendingDeletes.length > 0) {
    queuePendingTombstones(deleteOwner, snapshot.pendingDeletes);
  }

  let gone = { left: 0, saved: true };
  if (leaver) {
    // Earlier departures first: their marks decide which tabs are still this account's.
    const earlier = recordDepartures([], host, snapshot?.storedTabs);
    if (!(earlier.left === 0 && recordDeparture(leaver, host, snapshot?.storedTabs))) {
      gone = recordDepartures([leaver], host, snapshot?.storedTabs);
    }
  }
  // If departure recording did not write META_KEY for `deleteOwner` (e.g.
  // another window already recorded this departure marker, or no leaver),
  // still flush any queued tombstones durably; if storage refuses, they stay
  // in memory for retry.
  if (deleteOwner && (pendingTombstonesByAccount.get(deleteOwner)?.size ?? 0) > 0) {
    const metaRead = safeStorageGetChecked(META_KEY);
    const meta = metaRead.ok ? parseTabSyncMeta(metaRead.value) : null;
    if (meta && meta.userId === deleteOwner) {
      saveTabSyncMeta(meta);
    }
  }
  // Signed out now, unless the departure is neither recorded nor waiting.
  // Never clear a newer sign-in marker written by another window while a lazy
  // departure was waiting for the driver chunk to load.
  if (gone.left === 0 || gone.saved) {
    const latest = safeStorageGetChecked(SIGNED_IN_KEY);
    if (snapshot === undefined || (latest.ok && latest.value === current)) {
      safeStorageSet(SIGNED_IN_KEY, '');
    }
  }
}

/** Test seam: forget page-level state between cases. */
export function __resetTabSyncForTests(): void {
  stopTabSync();
  prepared = null;
  unavailableForPage = false;
  departed = [];
  settledAccount = undefined;
  pageTabsAccount = null;
  bootTabsSnapshot = null;
  observedDepartureMarkers.clear();
  pendingTombstonesByAccount.clear();
}

export function isTabSyncActive(): boolean {
  return session !== null;
}

/** A tab changed on this device. Edits are found by hash; this only shortens the wait. */
export function notifyTabsChangedLocally(): void {
  const s = session;
  if (!s) return;
  if (s.debounce) clearTimeout(s.debounce);
  s.debounce = setTimeout(() => {
    s.debounce = null;
    void runPass(s);
  }, PUSH_DEBOUNCE_MS);
}

/**
 * The user deleted a tab on this device. Only an explicit delete reaches
 * other devices; a tab that just goes missing from storage is restored.
 */
export function recordTabDeleted(tabId: string): void {
  // Only the account signed in now deletes its tabs, even with sync off; it
  // reaches the server at the next pass. A delete made signed out or under
  // another account is not recorded, and the tab comes back from the
  // account at its next sign-in. A tab never synced has nothing to delete.
  const s = session;
  const meta = s?.meta ?? loadTabSyncMeta();
  if (!meta) return;
  const marker = safeStorageGetChecked(SIGNED_IN_KEY).value;
  const signedIn = s ? s.userId : markerAccount(marker);
  if (!signedIn || meta.userId !== signedIn) return;
  // With sync off, only once auth has settled on that account.
  if (!s && settledAccount !== signedIn) return;
  // This sign-in's departure is recorded: the delete is the next account's.
  if (marker && markerAccount(marker) === signedIn && meta.departed?.includes(marker)) return;
  // Never written to the server: nothing to delete. A write still
  // unanswered (`sent`) may have landed; the merge deletes it if so.
  if (!meta.base[tabId] && !meta.sent?.[tabId]) return;
  if (!meta.tombstones.includes(tabId)) meta.tombstones.push(tabId);
  saveTabSyncMeta(meta);
  notifyTabsChangedLocally();
}

function carryForeignMarks(base: TabSyncMeta, source: TabSyncMeta | null | undefined): TabSyncMeta {
  if (!source) return base;
  const next: TabSyncMeta = { ...base };
  if (Object.keys(source.carried).length > 0) {
    next.carried = { ...base.carried, ...source.carried };
  }
  if (source.foreign && Object.keys(source.foreign).length > 0) next.foreign = source.foreign;
  else delete next.foreign;
  if (source.foreignHashes && Object.keys(source.foreignHashes).length > 0) next.foreignHashes = source.foreignHashes;
  else delete next.foreignHashes;
  return next;
}

function metaForPass(s: Session): TabSyncMeta {
  if (s.pending?.mode === 'account-switch') return stripUnobservedDepartureHashes(s.pending.previousMeta);
  if (s.meta) return s.meta;
  const stored = loadTabSyncMeta();
  if (stored && stored.userId === s.userId) return stored;
  // Another account's state (or none): only its marks of whose tabs are whose carry over.
  return stripUnobservedDepartureHashes(carryForeignMarks(emptyTabSyncMeta(s.userId), stored));
}

/** The subscription's rows with this session's newer writes laid over. */
function currentRows(s: Session): DashboardTabRow[] {
  const byId = new Map((s.rows ?? []).map((r) => [r.tabId, r]));
  for (const [id, staleCreatedAt] of s.absent) {
    const shown = byId.get(id);
    if (shown && shown.createdAt === staleCreatedAt) byId.delete(id);
    else s.absent.delete(id);
  }
  for (const [id, row] of s.learned) {
    const shown = byId.get(id);
    if (shown && shown.version >= row.version) s.learned.delete(id);
    else byId.set(id, row);
  }
  return [...byId.values()];
}

function learn(s: Session, row: DashboardTabRow): void {
  const known = s.learned.get(row.tabId);
  if (!known || known.version < row.version) s.learned.set(row.tabId, row);
}

async function runPass(s: Session): Promise<void> {
  if (!isCurrent(s) || !s.rows || !s.transport) return;
  if (s.running) {
    s.rerun = true;
    return;
  }
  s.running = true;
  try {
    await passOnce(s, true);
    // A pass can schedule a reconnect and return after disconnecting.
    if (isCurrent(s) && s.transport) s.reconnects = 0;
  } catch (err) {
    fail(s, 'error', err);
  } finally {
    s.running = false;
  }
  if (isCurrent(s) && s.rerun) {
    s.rerun = false;
    void runPass(s);
  }
}

async function passOnce(s: Session, mayRetry: boolean): Promise<void> {
  // A subscription error disconnects the session while a push awaits its
  // answer; the conflict retry must not merge against the cleared rows,
  // which would read every synced tab as deleted elsewhere.
  if (!isCurrent(s) || !s.rows || !s.transport) return;
  const local = s.host.captureTabs();
  if (!local) return;
  const signedIn = safeStorageGetChecked(SIGNED_IN_KEY);
  if (!signedIn.ok) return;
  const waiting = readDeparted();
  if (waiting === null) return;
  if (waiting.length > 0) {
    // The marker moves to this account only from an account this pass
    // records as gone; any other (a newer sign-in elsewhere, or a sign-out)
    // means this page's account no longer owns the tabs.
    const signedInAs = markerAccount(signedIn.value);
    if (signedInAs !== s.userId && !waiting.some((m) => markerAccount(m) === signedInAs && signedInAs !== '')) return;
    if (recordDepartures([], s.host).left > 0) return;
  } else if (markerAccount(signedIn.value) !== s.userId) {
    // Another account signed in on this browser since: this page's account
    // no longer owns the tabs.
    return;
  }
  if (bootTabsSnapshot && !stampLoadedDepartureHashes(bootTabsSnapshot)) return;
  if (s.pending) {
    // Reconcile pending switch metadata from the authoritative stored state on
    // both paths (whether or not queued departures ran here), adopting foreign
    // owners and hashes together so a stale owner is never paired with a newer
    // baseline.
    reconcilePendingFromMeta(s.pending, loadTabSyncMeta());
  }
  // Until the marker names this account, a later load would record the
  // previous one's departure again, over this account's work.
  if (markerAccount(signedIn.value) !== s.userId && !safeStorageSetChecked(SIGNED_IN_KEY, newMarker(s.userId))) return;
  if (s.pending && s.pending.mode !== 'normal' && loadTabSyncMeta()?.userId === s.userId) {
    // Another window finished this sign-in since it was prepared: the stored
    // state is this account's, and the prepared switch no longer describes it.
    // If this page still shows another account's tabs, they cannot be told
    // from this account's work: nothing here is merged or pushed.
    if (pageTabsAccount && pageTabsAccount !== s.userId) return;
    s.pending = { ...s.pending, mode: 'normal', previousSyncKnown: true };
  }
  const pending = s.pending;
  const rows = currentRows(s);
  // A tab the server refused for the cap is tried again once the rows show room.
  if (s.localOnly.size > 0 && rows.filter((r) => !r.deleted).length < MAX_SYNCED_DASHBOARD_TABS) s.localOnly.clear();
  const result = mergeTabs({
    local,
    meta: metaForPass(s),
    rows,
    currentPanelSettings: s.host.currentPanelSettings(),
    defaultName: s.host.defaultTabName(),
    defaultPanelOrder: s.host.defaultPanelOrder(),
    mode: pending?.mode ?? 'normal',
    newTabId: () => s.host.newTabId(),
    userId: s.userId,
    previousSyncKnown: pending?.previousSyncKnown ?? true,
    previousTabIds: pending?.previousTabIds ?? null,
    localOnly: s.localOnly,
    restore: pending?.restore ? heldForMerge(pending.restore, s.host.currentPanelSettings()) : null,
  });
  // Store held tabs before the layout drops them. If they cannot be stored,
  // nothing is applied or pushed: they stay on the device.
  if (result.held && !holdTabs(result.held)) {
    throw new Error("could not keep another account's tabs on this device");
  }
  const meta = { ...result.meta, userId: s.userId };
  if (pending?.mode === 'account-switch' && result.changed) {
    // Mark the tabs this switch puts on screen as the new account's in the
    // previous state first. If the new state then cannot be stored, a reload
    // is a switch again and keeps them for the new account instead of
    // holding them for the previous one.
    const held = new Set(Object.values(result.held ?? {}).flatMap((h) => h.tabs.map((t) => t.id)));
    const foreign = { ...(pending.previousMeta.foreign ?? {}) };
    const foreignHashes = { ...(pending.previousMeta.foreignHashes ?? {}) };
    for (const t of result.state.tabs) {
      if (!held.has(t.id)) {
        foreign[t.id] = s.userId;
        foreignHashes[t.id] = hashTabRecord(captureTabRecord(t, pending.previousMeta.carried[t.id]));
      }
    }
    const updatedPrevious: TabSyncMeta = {
      ...pending.previousMeta,
      foreign,
      ...(Object.keys(foreignHashes).length > 0 ? { foreignHashes } : {}),
    };
    if (!saveTabSyncMeta(updatedPrevious)) {
      throw new Error("could not mark the new account's tabs on this device");
    }
    // A retry of this switch on the same page reads the marks from here.
    pending.previousMeta = updatedPrevious;
  }
  if (result.changed) {
    // Not stored: the device still has its old tabs. This pass's state
    // describes tabs it does not have (another account's, at a switch), so
    // none of it is kept and nothing is pushed; the pass runs again.
    if (s.host.applyTabs(result.state, result.activeChanged) === false) {
      throw new Error('could not store the merged tabs on this device');
    }
    if (result.activeChanged) rebaseAppliedActiveTab(s, meta, result.changes);
  }
  pageTabsAccount = s.userId;
  bootTabsSnapshot = null;
  s.pending = null;
  s.meta = meta;
  const restoredCopies = new Map((pending?.restore?.records ?? []).map((r) => [r.id, hashTabRecord(r.record)]));
  for (const id of result.restored) s.unreleased.set(id, restoredCopies.get(id) ?? null);
  const onScreen = new Map(result.state.tabs.map((t) => [t.id, t]));
  for (const id of result.heldPresent) {
    // The device already has this tab. Only the same copy, or this device's
    // delete of it, stands for the held one; a different copy leaves it held.
    const held = restoredCopies.get(id);
    const tab = onScreen.get(id);
    if (held !== undefined && tab && hashTabRecord(captureTabRecord(tab, meta.carried[id])) !== held) continue;
    s.unreleased.set(id, held ?? null);
  }
  // A write can land with its answer lost (the session stops first); note
  // the lowest version it can give each tab that has no base yet, and its content.
  for (const { change, hash } of result.changes) {
    if (change.record && hash && !meta.base[change.tabId]) {
      (meta.sent ??= {})[change.tabId] = { version: (change.baseVersion ?? 0) + 1, hash };
    }
  }
  // Put-back tabs leave the held store once this pass stored them here;
  // otherwise once the server holds them.
  if (saveTabSyncMeta(meta) && result.changed) releaseRestored(s, null, result.restored);
  if (result.changes.length === 0) {
    releaseRestored(s, meta);
    return;
  }

  let conflicts = 0;
  for (let i = 0; i < result.changes.length; i += MAX_DASHBOARD_TAB_CHANGES_PER_CALL) {
    if (!s.transport) return;
    const chunk = result.changes.slice(i, i + MAX_DASHBOARD_TAB_CHANGES_PER_CALL);
    const outcome = await s.transport.sync({
      variant: SITE_VARIANT,
      expectedUserId: s.userId,
      changes: chunk.map((c) => c.change),
    });
    if (!isCurrent(s)) return;
    if (!outcome.ok) {
      if (outcome.reason === 'WRONG_ACCOUNT') fail(s, 'wrong-account');
      else if (outcome.reason === 'UNAUTHENTICATED') fail(s, 'error');
      // RATE_LIMITED: the edits are still unsynced by hash; the next tick resends them.
      return;
    }
    conflicts += settle(s, chunk, outcome.results);
  }
  releaseRestored(s, s.meta);

  if (conflicts > 0 && mayRetry) await passOnce(s, false);
}

/**
 * Release put-back tabs from the held store: `only` (just stored on this
 * device), or, with `synced`, those the server now holds as on screen and
 * the deletes that reached it.
 */
function releaseRestored(s: Session, synced: TabSyncMeta | null, only?: readonly string[]): void {
  if (s.unreleased.size === 0) return;
  let ids = only ? only.filter((id) => s.unreleased.has(id)) : [...s.unreleased.keys()];
  if (synced) {
    const local = s.host.captureTabs();
    const byId = new Map((local?.tabs ?? []).map((t) => [t.id, t]));
    ids = ids.filter((id) => {
      const tab = byId.get(id);
      const base = synced.base[id];
      if (!tab) return !synced.tombstones.includes(id) && !base;
      return !!base && base.hash === hashTabRecord(captureTabRecord(tab, synced.carried[id]));
    });
  }
  if (ids.length === 0) return;
  releaseHeld(s.userId, new Map(ids.map((id) => [id, s.unreleased.get(id) ?? null])));
  for (const id of ids) s.unreleased.delete(id);
}

/**
 * The layout places some panels itself, so the active tab can read back in a
 * different order (or with defaults for panels the record lacks) than the
 * record it just applied. That reading is this device's view of the same
 * record: store it as the base, or the next pass pushes it back, and two
 * devices that place panels differently would bounce it between them.
 */
function rebaseAppliedActiveTab(s: Session, meta: TabSyncMeta, changes: readonly PendingTabChange[]): void {
  const shown = s.host.captureTabs();
  const active = shown?.tabs.find((t) => t.id === shown.activeTabId);
  if (!active) return;
  const base = meta.base[active.id];
  // A tab with an edit on its way keeps the base the push will settle.
  if (!base || changes.some((c) => c.change.tabId === active.id)) return;
  meta.base[active.id] = { version: base.version, hash: hashTabRecord(captureTabRecord(active, meta.carried[active.id])) };
}

/** Record what the server accepted. Returns how many changes conflicted. */
function settle(
  s: Session,
  chunk: PendingTabChange[],
  results: Extract<SyncDashboardTabsResult, { ok: true }>['results'],
): number {
  const meta = s.meta ?? emptyTabSyncMeta(s.userId);
  s.meta = meta;
  const byId = new Map(chunk.map((c) => [c.change.tabId, c]));
  const now = Date.now();
  let conflicts = 0;
  for (const result of results) {
    const pending = byId.get(result.tabId);
    if (!pending) continue;
    if (result.ok) {
      const { record } = pending.change;
      if (record === null) {
        delete meta.base[result.tabId];
        delete meta.carried[result.tabId];
        meta.tombstones = meta.tombstones.filter((id) => id !== result.tabId);
        if (meta.sent) delete meta.sent[result.tabId];
        if (result.version > 0) learn(s, { tabId: result.tabId, version: result.version, deleted: true, createdAt: now, updatedAt: now });
      } else if (pending.hash) {
        meta.base[result.tabId] = { version: result.version, hash: pending.hash };
        if (meta.sent) delete meta.sent[result.tabId];
        learn(s, { tabId: result.tabId, version: result.version, deleted: false, record, createdAt: now, updatedAt: now });
        // Deleted here while this write was on the way: send the delete now.
        if (meta.tombstones.includes(result.tabId)) notifyTabsChangedLocally();
      }
    } else if (result.reason === 'CONFLICT') {
      conflicts += 1;
      if (result.row) learn(s, result.row);
      else {
        s.learned.delete(result.tabId);
        const shown = s.rows?.find((r) => r.tabId === result.tabId);
        if (shown) s.absent.set(result.tabId, shown.createdAt);
      }
    } else {
      s.localOnly.add(result.tabId);
    }
  }
  saveTabSyncMeta(meta);
  return conflicts;
}

registerTabCloudSyncRuntime({
  notePageTabsLoaded,
  notifyTabsChangedLocally,
  recordTabDeleted,
  prepareTabSyncSignIn,
  startTabSync,
  stopTabSync,
  signOutTabSync,
});
