/**
 * GMX Arbitrum BTC/ETH open interest by side, from Bitpont's public
 * `gmx.markets` read. Integer strings keep full token precision; the long
 * share is a 0-1 fraction, or null whenever it cannot be trusted (zero total,
 * unavailable market, or stale snapshot).
 */
export const GMX_NETWORK = 'arbitrum';
export const GMX_SNAPSHOT_MAX_AGE_MS = 15 * 60_000;

export const GMX_MARKETS = [
  { symbol: 'BTC', display: 'BTC', address: '0x47c031236e19d024b42f8ae6780e44a573170703' },
  { symbol: 'ETH', display: 'ETH', address: '0x70d95587d40a2caf56bd97485ab3eec10bee6336' },
];

const INTEGER_STRING_RE = /^(?:0|[1-9]\d*)$/;

export function parseIntegerString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!INTEGER_STRING_RE.test(trimmed)) return null;
  return { raw: trimmed, value: BigInt(trimmed) };
}

/** long / (long + short) as a 0-1 fraction, or null when the total is zero or unparseable. */
export function computeLongShare(longInterest, shortInterest) {
  const long = parseIntegerString(longInterest);
  const short = parseIntegerString(shortInterest);
  if (!long || !short) return null;
  const total = long.value + short.value;
  if (total <= 0n) return null;
  // Six decimals are enough for the displayed percent and avoid Number() overflow.
  return Number((long.value * 1_000_000n) / total) / 1_000_000;
}

export function isGmxSnapshotStale(updatedAt, now, maxAgeMs = GMX_SNAPSHOT_MAX_AGE_MS) {
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) return true;
  if (updatedAt > now + 60_000) return true;
  return now - updatedAt > maxAgeMs;
}

function marketAddress(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/**
 * Build the publishable snapshot from one Bitpont `read/gmx.markets` response.
 * Throws on a payload that is not the Arbitrum GMX markets envelope, so a
 * malformed response preserves last-good data instead of overwriting rows.
 */
export function buildGmxOpenInterestSnapshot(payload, now = Date.now()) {
  const data = payload?.data;
  if (!data || typeof data !== 'object') {
    throw new Error('Bitpont gmx.markets payload missing data');
  }
  if (typeof data.network !== 'string' || data.network.toLowerCase() !== GMX_NETWORK) {
    throw new Error(`Bitpont gmx.markets unexpected network: ${String(data.network ?? '')}`);
  }
  if (!Array.isArray(data.markets)) {
    throw new Error('Bitpont gmx.markets payload missing markets');
  }
  const snapshotStale = payload.state !== 'available' || payload.freshness !== 'observed';
  const byAddress = new Map();
  for (const market of data.markets) {
    const address = marketAddress(market?.address);
    if (address) byAddress.set(address, market);
  }

  const markets = GMX_MARKETS.map((meta) => {
    const upstream = byAddress.get(meta.address);
    if (!upstream) {
      return {
        symbol: meta.symbol,
        display: meta.display,
        address: meta.address,
        longInterest: '',
        shortInterest: '',
        longShare: null,
        updatedAt: 0,
        stale: true,
        unavailable: true,
      };
    }
    const long = parseIntegerString(upstream.longInterest);
    const short = parseIntegerString(upstream.shortInterest);
    const available = upstream.available === true && long !== null && short !== null;
    const updatedAt = Number.isFinite(upstream.updatedAt) ? Math.trunc(upstream.updatedAt) : 0;
    const stale = snapshotStale || isGmxSnapshotStale(updatedAt, now);
    const longShare = available && !stale ? computeLongShare(long.raw, short.raw) : null;
    return {
      symbol: meta.symbol,
      display: meta.display,
      address: meta.address,
      longInterest: available ? long.raw : '',
      shortInterest: available ? short.raw : '',
      longShare,
      updatedAt,
      stale,
      unavailable: !available,
    };
  });

  return {
    ts: now,
    fetchedAt: new Date(now).toISOString(),
    network: GMX_NETWORK,
    sourceState: typeof payload.state === 'string' ? payload.state : '',
    freshness: typeof payload.freshness === 'string' ? payload.freshness : '',
    markets,
  };
}

/** Both configured rows present; at least one market readable so an all-unavailable payload does not replace last-good. */
export function validateGmxSnapshot(snapshot) {
  if (!snapshot || !Array.isArray(snapshot.markets) || snapshot.markets.length !== GMX_MARKETS.length) return false;
  const seen = new Set();
  let readable = false;
  for (const market of snapshot.markets) {
    if (!market || typeof market.symbol !== 'string') return false;
    if (!GMX_MARKETS.some((meta) => meta.symbol === market.symbol)) return false;
    if (seen.has(market.symbol)) return false;
    seen.add(market.symbol);
    if (market.unavailable === false) readable = true;
  }
  return readable;
}

/**
 * Re-check freshness at read time. `stale` was frozen when the seed ran, and
 * Redis can retain a snapshot past the freshness limit after failed refreshes.
 * Recompute it from the snapshot and market clocks, and suppress the share once
 * either is too old so callers never present an expired split as current.
 */
export function applyGmxFreshness(snapshot, now = Date.now()) {
  if (!snapshot || !Array.isArray(snapshot.markets)) return snapshot;
  const snapshotStale = isGmxSnapshotStale(Number(snapshot.ts), now);
  return {
    ...snapshot,
    markets: snapshot.markets.map((market) => {
      const stale = Boolean(market.stale) || snapshotStale || isGmxSnapshotStale(market.updatedAt, now);
      const unavailable = Boolean(market.unavailable);
      return {
        ...market,
        stale,
        longShare: stale || unavailable ? null : market.longShare,
      };
    }),
  };
}
