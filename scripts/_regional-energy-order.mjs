import feeds from './shared/regional-energy-feeds.json' with { type: 'json' };
import { periodEnd } from './lib/regional-energy-feeds.mjs';

// The regional-energy bundle has a 570 s admission budget. Four
// 120 s sections (plus kill grace and preflight headroom) fit together; more
// would let a run of timeouts push later feeds out of every tick.
export const REGIONAL_ENERGY_LEAD_GROUP_SIZE = 4;

// Rotate the lead group by one group per completed tick. A feed that keeps
// failing can be due on every tick, so a fixed order would let it hold the same
// slot forever; with rotation every feed leads within ceil(n / 4) ticks.
export function orderRegionalEnergySections(sections, turn) {
  if (!Number.isSafeInteger(turn) || turn < 0) throw new TypeError('turn must be a non-negative safe integer');
  if (!sections.length) return [];
  const offset = (turn * REGIONAL_ENERGY_LEAD_GROUP_SIZE) % sections.length;
  return [...sections.slice(offset), ...sections.slice(0, offset)];
}

const MINUTE = 60_000;
const TICK = 15 * MINUTE;

export function regionalEnergyBackoff({ seed, data, failure, build, now }) {
  const feed = feeds.find(f => f.id === data?.sourceId);
  if (!feed || feed.intervalMin <= 60 || seed.state !== 'OK' || !Number.isSafeInteger(seed.recordCount) || seed.recordCount <= 0
    || !Number.isFinite(seed.newestItemAt) || seed.newestItemAt > now
    || typeof data.fetchedAt !== 'string' || !Array.isArray(data.observations) || !data.observations.length || data.observations.length > 2000
    || !Number.isFinite(failure?.at) || failure.at <= seed.fetchedAt || failure.at > now
    || failure.snapshotFetchedAt !== seed.fetchedAt
    || !build || failure.build !== build || failure.sourceVersion !== seed.sourceVersion
    || !['GRACEFUL_FAIL', 'FAILED'].includes(failure.status)
    || !Number.isSafeInteger(failure.consecutiveFailures) || failure.consecutiveFailures < 1) return null;

  const count = failure.consecutiveFailures;
  if (count <= 3) return { count, until: 0 };

  // The profile ages each metric and area separately. A fresh monthly series
  // must not conceal an expiring weekly price in the same snapshot.
  const latest = new Map();
  for (const point of data.observations) {
    if (typeof point?.period !== 'string' || typeof point.metric !== 'string'
      || typeof point.area !== 'string' || typeof point.unit !== 'string') return null;
    let time;
    try { time = periodEnd(point.period); } catch { return null; }
    const key = `${point.metric}|${point.area}`;
    const budgets = feed.seriesMaxContentAgeMin;
    const minutes = budgets?.[`${point.metric}|${point.unit}`] ?? budgets?.[point.metric] ?? feed.maxContentAgeMin;
    if (!latest.has(key) || latest.get(key).time < time) latest.set(key, { time, expires: time + minutes * MINUTE });
  }
  const deadline = Math.min(
    Math.min(seed.fetchedAt, Date.parse(data.fetchedAt)) + 3 * feed.intervalMin * MINUTE,
    seed.newestItemAt + feed.maxContentAgeMin * MINUTE,
    ...Array.from(latest.values(), series => series.expires),
  );
  if (!Number.isFinite(deadline)) return null;
  // Anchor to the cron slot, not child exit. Leave one tick for a late run.
  const delay = count <= 8 ? 4 : 12;
  const until = Math.min(Math.floor(failure.at / TICK) + delay, Math.floor(deadline / TICK) - 1) * TICK;
  return { count, until };
}
