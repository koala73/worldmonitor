import {
  ValidationError,
  type InfrastructureServiceHandler,
  type ServerContext,
  type GetBootstrapDataRequest,
  type GetBootstrapDataResponse,
} from '../../../../src/generated/server/worldmonitor/infrastructure/v1/service_server';
import { BOOTSTRAP_CACHE_KEYS, BOOTSTRAP_TIERS, isMultiKeyReadableKey } from '../../../_shared/cache-keys';
// @ts-expect-error — Edge-safe JS helper
import { sanitizeBootstrapValue, withoutRevokedCyberSources } from '../../../../api/_bootstrap-public-payload.js';
// @ts-expect-error — Edge-safe JS helper
import { extraCanadaAlertsCutoverReadKeys, canadaAlertsCutoverFallbackValue } from '../../../../api/_canada-alerts-cutover.js';
// @ts-expect-error — Edge-safe JS helper, shared with api/bootstrap.js
import { validateImfDataset } from '../../../../api/_imf-dataset.js';
import { getCachedJsonBatch } from '../../../_shared/redis';
import { readRevokedUrlSet } from '../../../_shared/digest-revocations';

// Iran-events domain sunset (war ended 2026-07). Default OFF: this RPC bootstrap
// surface must also stop shipping iranEvents, mirroring api/bootstrap.js. It
// reads the SHARED BOOTSTRAP_CACHE_KEYS, so the gate lives here. Set
// IRAN_EVENTS_ENABLED=true to restore. See api/health.js.
const IRAN_EVENTS_ENABLED = (process.env.IRAN_EVENTS_ENABLED ?? 'false').toLowerCase() === 'true';

const isRegisteredKey = (key: string) => Object.prototype.hasOwnProperty.call(BOOTSTRAP_CACHE_KEYS, key);

// A multi-key read costs at most the fast and slow tiers together, which are
// already servable; most on-demand keys run to megabytes each, so they go alone.
function isServableKeySelection(keys: string[]): boolean {
  const unique = new Set(keys);
  if (unique.size === 0 || ![...unique].every(isRegisteredKey)) return false;
  return unique.size === 1 || [...unique].every(isMultiKeyReadableKey);
}

function buildRegistry(req: GetBootstrapDataRequest): Record<string, string> {
  if ((req.tier && req.keys.length > 0)
    || (req.tier && req.tier !== 'fast' && req.tier !== 'slow')
    || (!req.tier && !isServableKeySelection(req.keys))) {
    throw new ValidationError([{ field: req.tier ? 'tier' : 'keys', description: 'Specify a fast/slow tier, fast/slow/slow-sized on-demand bootstrap keys, or one large on-demand bootstrap key' }]);
  }
  let registry: Record<string, string>;
  if (req.tier === 'slow' || req.tier === 'fast') {
    registry = Object.fromEntries(
      Object.entries(BOOTSTRAP_CACHE_KEYS).filter(([key]) => BOOTSTRAP_TIERS[key] === req.tier),
    );
  } else {
    registry = Object.fromEntries(
      Object.entries(BOOTSTRAP_CACHE_KEYS).filter(([key]) => req.keys.includes(key)),
    );
  }

  if (!IRAN_EVENTS_ENABLED) delete registry.iranEvents;
  return registry;
}

/**
 * Fetch named datasets or a fixed public tier; never enumerate the full registry.
 */
export const getBootstrapData: InfrastructureServiceHandler['getBootstrapData'] = async (
  _ctx: ServerContext,
  req: GetBootstrapDataRequest,
): Promise<GetBootstrapDataResponse> => {
  const registry = buildRegistry(req);

  const names = Object.keys(registry);
  const cacheKeys = Object.values(registry);

  const readKeys = [...cacheKeys, ...extraCanadaAlertsCutoverReadKeys(cacheKeys, BOOTSTRAP_CACHE_KEYS.canadaAlerts)];
  try {
    const cached = await getCachedJsonBatch(readKeys, true);
    const data: Record<string, string> = {};
    const missing: string[] = [];

    for (let i = 0; i < names.length; i += 1) {
      const keyName = names[i]!;
      const cacheKey = cacheKeys[i]!;
      const raw = keyName === 'canadaAlerts' && !cached.has(cacheKey)
        ? canadaAlertsCutoverFallbackValue(cached)
        : cached.get(cacheKey);
      // Same gate as api/bootstrap.js: a malformed IMF dataset is `missing`,
      // malformed country rows are dropped. Non-IMF keys pass through.
      const value = raw === undefined ? undefined : validateImfDataset(keyName, raw);
      if (value === undefined) {
        missing.push(keyName);
        continue;
      }
      let served = sanitizeBootstrapValue(keyName, value);
      if (keyName === 'cyberIncidents') {
        // Its sources are news-digest links, so an operator revocation applies
        // here as on /api/bootstrap; an unreadable set withholds the layer.
        // The snapshot is read unprefixed (a Railway seeder publishes it), so
        // the set it is filtered against must be too, even on a preview.
        const revoked = await readRevokedUrlSet({ raw: true });
        if (!revoked.readable) {
          missing.push(keyName);
          continue;
        }
        served = withoutRevokedCyberSources(served, revoked.urls);
      }
      data[keyName] = JSON.stringify(served);
    }

    return { data, missing };
  } catch {
    return { data: {}, missing: names };
  }
};
