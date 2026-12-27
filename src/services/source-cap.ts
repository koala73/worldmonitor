// Free-tier source-cap distribution.
//
// Replaces the prior alphabetical-slice enforcement that silently auto-disabled
// every source past position N in a sorted list — which catastrophically broke
// late-alphabet categories. With FREE_MAX_SOURCES=80 and ~30 categories, the
// alphabetical strategy left entire categories ('Layoffs', 'Semiconductors &
// Hardware', 'IPO & SPAC', 'Funding & VC', 'Product Hunt', etc.) with ALL
// their sources auto-disabled, producing the "All sources disabled" red panel
// state on the homepage with no user explanation.
//
// New strategy: round-robin across category buckets so the cap is spent
// fairly. Every category with at least one enabled-eligible source keeps at
// least one slot until the cap is exhausted. Within a category, sources are
// taken in `feeds.ts` declaration order — editorial team controls "primary"
// by listing the most important source first.

export interface FeedItem {
  name: string;
}

export interface FeedsByCategory {
  [category: string]: ReadonlyArray<FeedItem> | undefined;
}

export interface SourceCapResult {
  /** Sources that should remain enabled. */
  keep: Set<string>;
  /** Sources that the cap auto-disabled (excludes user's explicit disables). */
  autoDisabled: Set<string>;
}

export interface SourceGateOwnershipResult {
  /** Sources disabled by the current cap calculation. */
  gateOwned: Set<string>;
  /** Persisted denylist containing both user and gate-owned disables. */
  disabled: Set<string>;
}

export interface SourceCapRolloutStage {
  /** Source names that first became configured in this release stage. */
  introducedNames: ReadonlySet<string>;
  /** Cumulative cap-protected names at this release stage. */
  protectedNames: ReadonlySet<string>;
}

export function canonicalStringSet(values: ReadonlySet<string>): string {
  return JSON.stringify([...values].sort());
}

export function stringSetsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const value of a) if (!b.has(value)) return false;
  return true;
}

/**
 * Replace the previous free-tier cap selection without confusing it with the
 * user's own denylist. This makes repeated enforcement responsive to catalog,
 * locale, and protection changes instead of permanently baking in the first
 * 80-source selection.
 */
export function reconcileSourceGateOwnership(
  userDisabled: ReadonlySet<string>,
  nextGateOwned: ReadonlySet<string>,
): SourceGateOwnershipResult {
  const gateOwned = new Set(nextGateOwned);
  return {
    gateOwned,
    disabled: new Set([...userDisabled, ...gateOwned]),
  };
}

/** Restore only the source disables that the free-tier cap owned. */
export function restoreGateOwnedSources(
  persistedDisabled: ReadonlySet<string>,
  gateOwned: ReadonlySet<string>,
): Set<string> {
  return new Set([...persistedDisabled].filter((name) => !gateOwned.has(name)));
}

/** A direct user source toggle transfers those names out of gate ownership. */
export function transferSourceGateOwnershipToUser(
  gateOwned: ReadonlySet<string>,
  names: Iterable<string>,
): Set<string> {
  const next = new Set(gateOwned);
  for (const name of names) next.delete(name);
  return next;
}

/**
 * Conservatively recover ownership for profiles capped before ownership was
 * stored. Exact equality is required: one customized source leaves the blob
 * untouched rather than guessing about user intent.
 */
export function inferExactSourceGateOwnership(
  persistedDisabled: ReadonlySet<string>,
  defaultUserDisabled: ReadonlySet<string>,
  expectedGateOwned: ReadonlySet<string>,
): Set<string> | null {
  const expectedPersisted = new Set([...defaultUserDisabled, ...expectedGateOwned]);
  return stringSetsEqual(persistedDisabled, expectedPersisted)
    ? new Set(expectedGateOwned)
    : null;
}

function isSubset(values: ReadonlySet<string>, of: ReadonlySet<string>): boolean {
  for (const value of values) if (!of.has(value)) return false;
  return true;
}

function filterFeeds(
  feedsByCategory: FeedsByCategory,
  intelSources: ReadonlyArray<FeedItem>,
  include: (name: string) => boolean,
): { feeds: FeedsByCategory; intel: FeedItem[] } {
  const feeds: FeedsByCategory = {};
  for (const [category, entries] of Object.entries(feedsByCategory)) {
    if (!entries) {
      feeds[category] = entries;
      continue;
    }
    feeds[category] = entries.filter((entry) => include(entry.name));
  }
  return {
    feeds,
    intel: intelSources.filter((entry) => include(entry.name)),
  };
}

function countNamesOutside(
  { feeds, intel }: ReturnType<typeof filterFeeds>,
  names: ReadonlySet<string>,
): number {
  const outside = new Set<string>();
  for (const entries of [...Object.values(feeds), intel]) {
    for (const { name } of entries ?? []) if (!names.has(name)) outside.add(name);
  }
  return outside.size;
}

/**
 * Enumerate exact untouched disabled-set shapes that can result while a group
 * of feed releases rolls out over time.
 *
 * Existing profiles may load every intermediate release, skip some releases,
 * or stay Pro (and therefore skip the free cap entirely). Each stage branches
 * the recognized states into "did not persist a cap result" and "did persist
 * this stage's cap result". Exact set de-duplication keeps the result bounded.
 * A preference migration can then match one of these states without guessing
 * whether an arbitrary entry was a user choice.
 *
 * Pass `matching` to get only the state equal to that set, if there is one.
 * A state is only ever copied or added to, so one that already holds a name
 * outside `matching` cannot lead to it and is dropped at once. Enumerating
 * every state instead takes seconds across all catalog languages.
 */
export function computeRolloutLegacyDisabledStates(
  feedsByCategory: FeedsByCategory,
  intelSources: ReadonlyArray<FeedItem>,
  initialDisabled: ReadonlySet<string>,
  cap: number,
  baselineProtectedNames: ReadonlySet<string>,
  stages: ReadonlyArray<SourceCapRolloutStage>,
  matching?: ReadonlySet<string>,
): Set<string>[] {
  const allIntroducedNames = new Set<string>();
  for (const stage of stages) {
    for (const name of stage.introducedNames) {
      if (allIntroducedNames.has(name)) {
        throw new Error(`Source "${name}" is introduced by more than one rollout stage`);
      }
      allIntroducedNames.add(name);
    }
  }

  if (matching && !isSubset(initialDisabled, matching)) return [];

  const states = new Map<string, Set<string>>();
  const remember = (state: Set<string>) => {
    // Every state here is a subset of `matching`, so the names it still lacks
    // identify it without sorting the whole set.
    const key = matching
      ? JSON.stringify([...matching].filter((name) => !state.has(name)))
      : canonicalStringSet(state);
    states.set(key, state);
  };
  const rememberCapped = (
    state: ReadonlySet<string>,
    protectedNames: ReadonlySet<string>,
    catalog: ReturnType<typeof filterFeeds>,
  ) => {
    const { autoDisabled } = selectSourcesUnderCap(
      catalog.feeds,
      catalog.intel,
      state,
      cap,
      protectedNames,
    );
    if (matching && !isSubset(autoDisabled, matching)) return;
    remember(new Set([...state, ...autoDisabled]));
  };

  // Every state contains `initialDisabled`, so the cap never considers those names.
  const candidates = filterFeeds(feedsByCategory, intelSources, (name) => !initialDisabled.has(name));
  if (matching) {
    // Only the initial state can match when the list has fewer than `cap` names
    // outside it (a cap that disables anything keeps exactly `cap`), or when it
    // holds a name that every cap protects.
    const protections = [baselineProtectedNames, ...stages.map((stage) => stage.protectedNames)];
    const holdsProtectedName = protections.every((names) => names.size <= cap)
      && [...baselineProtectedNames].some((name) => (
        matching.has(name) && !initialDisabled.has(name) && protections.every((names) => names.has(name))
      ));
    if (holdsProtectedName || countNamesOutside(candidates, matching) < cap) {
      return initialDisabled.size === matching.size ? [new Set(initialDisabled)] : [];
    }
  }
  const unreleasedNames = new Set(allIntroducedNames);
  const releasedCatalog = () => filterFeeds(
    candidates.feeds,
    candidates.intel,
    (name) => !unreleasedNames.has(name),
  );

  remember(new Set(initialDisabled));
  rememberCapped(initialDisabled, baselineProtectedNames, releasedCatalog());

  for (const stage of stages) {
    for (const name of stage.introducedNames) unreleasedNames.delete(name);
    const catalog = releasedCatalog();
    // The cap disables everything but `cap` names. Once more than that many
    // released names are outside `matching`, no capped state fits, now or later.
    if (matching && countNamesOutside(catalog, matching) > cap) break;
    for (const state of [...states.values()]) rememberCapped(state, stage.protectedNames, catalog);
  }

  const reached = [...states.values()];
  return matching ? reached.filter((state) => state.size === matching.size) : reached;
}

/**
 * Reconstruct the persisted disabled set produced by the pre-protected cap
 * caller. This is used only by one-time migrations to recognize an untouched
 * legacy cap result; callers must still exact-match the returned set before
 * changing user storage.
 */
export function computeCapDisabledSources(
  feedsByCategory: FeedsByCategory,
  intelSources: ReadonlyArray<FeedItem>,
  defaultDisabled: ReadonlySet<string>,
  cap: number,
): Set<string> {
  const { autoDisabled } = selectSourcesUnderCap(
    feedsByCategory,
    intelSources,
    defaultDisabled,
    cap,
  );
  return new Set([...defaultDisabled, ...autoDisabled]);
}

/**
 * Detect categories where 100% of sources are in the disabled set — the
 * fingerprint of the pre-2026-05-01 free-tier alphabetical-slice cap bug.
 * Returns the source names that should be re-enabled.
 *
 * Used to recover Pro users (and free users on a fresh deploy) whose
 * localStorage `disabledFeeds` state was poisoned by the v1 enforcement.
 * The 100%-disabled-category heuristic is targeted enough that explicit
 * user disabling of single sources is preserved — only fully-starved
 * categories (which a real user would just hide as a panel, not toggle
 * source-by-source) get recovered.
 *
 * @param feedsByCategory  category-keyed map of feed lists
 * @param disabled         current disabled-source set (mixed user + auto)
 * @returns                source names from any fully-disabled category
 */
export function findFullyDisabledCategories(
  feedsByCategory: FeedsByCategory,
  disabled: ReadonlySet<string>,
): string[] {
  const recoverable: string[] = [];
  for (const feeds of Object.values(feedsByCategory)) {
    if (!feeds || feeds.length === 0) continue;
    if (feeds.every((f) => disabled.has(f.name))) {
      for (const f of feeds) recoverable.push(f.name);
    }
  }
  return recoverable;
}

/**
 * Distribute the source cap fairly across feed categories.
 *
 * @param feedsByCategory  category-keyed map of feed lists (typically `FEEDS`)
 * @param intelSources     flat list of intel sources (treated as one bucket)
 * @param userDisabled     sources the user has explicitly disabled — these
 *                         are excluded from consideration entirely. Caller
 *                         is responsible for distinguishing user-disabled
 *                         from auto-disabled if needed.
 * @param cap              maximum number of sources to keep enabled
 * @param protectedNames   sources that MUST stay enabled regardless of
 *                         declaration order — seeded into `keep` before
 *                         round-robin runs. Counts against the cap. Typical
 *                         use: locale-boosted sources for the user's current
 *                         locale (otherwise late-in-bucket locale-tagged
 *                         feeds — e.g. Hungarian entries that sit after the
 *                         existing Europe defaults — get round-robin'd out
 *                         and never reach the user). Names in this set that
 *                         are ALSO in `userDisabled` stay excluded (user
 *                         intent wins). Names not present anywhere in
 *                         `feedsByCategory` / `intelSources` are silently
 *                         ignored.
 *
 * Deterministic given the same inputs. Reload-stable (Object.entries
 * preserves insertion order in modern JS engines, and feeds.ts declaration
 * order is fixed at compile time).
 */
export function selectSourcesUnderCap(
  feedsByCategory: FeedsByCategory,
  intelSources: ReadonlyArray<FeedItem>,
  userDisabled: ReadonlySet<string>,
  cap: number,
  protectedNames: ReadonlySet<string> = new Set(),
): SourceCapResult {
  if (cap < 0) {
    return { keep: new Set(), autoDisabled: new Set() };
  }

  // Build per-category queues of eligible sources (excluding user-disabled).
  // Each queue is a mutable array so we can shift() in round-robin order.
  const buckets: Array<{ category: string; remaining: string[] }> = [];
  for (const [category, feeds] of Object.entries(feedsByCategory)) {
    if (!feeds) continue;
    const names = feeds.map((f) => f.name).filter((n) => !userDisabled.has(n));
    if (names.length > 0) buckets.push({ category, remaining: names });
  }
  const intelNames = intelSources.map((f) => f.name).filter((n) => !userDisabled.has(n));
  if (intelNames.length > 0) buckets.push({ category: '__intel__', remaining: intelNames });

  const keep = new Set<string>();

  // Seed `keep` with protected names that actually exist in the eligible
  // pool. They count against the cap (so locale-boost doesn't unbounded-
  // expand the free-tier limit) but are guaranteed not to be auto-disabled.
  // The round-robin loop's `keep.has(...)` skip-check below ensures buckets
  // don't waste turns on names already kept here. Names in `protectedNames`
  // but excluded by `userDisabled` were already filtered out of `buckets`,
  // so they won't appear in `eligibleNames` — user intent wins automatically.
  if (protectedNames.size > 0) {
    const eligibleNames = new Set<string>();
    for (const bucket of buckets) {
      for (const name of bucket.remaining) eligibleNames.add(name);
    }
    for (const name of protectedNames) {
      if (keep.size >= cap) break;
      if (eligibleNames.has(name)) keep.add(name);
    }
  }

  // Round-robin: take one source from each non-empty bucket per pass until
  // the cap is reached or all buckets are exhausted.
  //
  // Source-name dedup: feeds.ts has 35+ names that appear in multiple
  // categories (Yahoo Finance × 4, CNBC × 3, MarketWatch × 3, Layoffs.fyi
  // × 2, ...). Without dedup, a duplicate occupied two bucket turns to add
  // ONE unique name to `keep` (Set rejects the second add silently). Worse,
  // if the cap was hit between the two turns, the duplicate name remained
  // in the second bucket's `remaining` queue and ended up in `autoDisabled`
  // — the SAME name in both keep AND autoDisabled, with autoDisabled
  // winning at the App.ts caller (which adds autoDisabled back into the
  // global disabled set). Two-part fix: skip already-keep'd names BEFORE
  // consuming a bucket turn (so duplicates don't waste round-robin slots),
  // and filter `keep` out of `autoDisabled` at the end (defense in depth).
  let madeProgress = true;
  while (keep.size < cap && madeProgress) {
    madeProgress = false;
    for (const bucket of buckets) {
      if (keep.size >= cap) break;
      // Drop already-keep'd names from the front of this bucket's queue.
      // Multiple consecutive duplicates can be in the queue; drain them all
      // before either consuming the slot or moving on.
      while (bucket.remaining.length > 0 && keep.has(bucket.remaining[0]!)) {
        bucket.remaining.shift();
      }
      if (bucket.remaining.length === 0) continue;
      keep.add(bucket.remaining.shift()!);
      madeProgress = true;
    }
  }

  // Anything still in a bucket's `remaining` queue didn't make the cut.
  // EXCLUDE anything already in `keep` — a duplicate name kept via one
  // bucket can still appear unconsumed in another bucket's tail; it must
  // not be reported as auto-disabled.
  const autoDisabled = new Set<string>();
  for (const bucket of buckets) {
    for (const name of bucket.remaining) {
      if (!keep.has(name)) autoDisabled.add(name);
    }
  }

  return { keep, autoDisabled };
}
