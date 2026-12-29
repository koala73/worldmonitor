import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { PREMIUM_RPC_PATHS } from '../src/shared/premium-paths.ts';

// A Pro handler that calls another RPC's handler function sells that RPC's
// output. If the wrapped RPC has no gate, a free caller reads the same numbers
// from it directly: get-country-cost-shock averaged compute-energy-shock while
// compute-energy-shock stayed free. Every RPC handler a Pro handler calls must
// be Pro too, or be listed here with the reason it is free on purpose.
const INTENTIONALLY_FREE_WRAPPED: Record<string, string> = {};

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Route -> the handler method the generated server calls for it, e.g.
// /api/intelligence/v1/compute-energy-shock -> computeEnergyShockScenario.
function rpcRoutes(): Map<string, string> {
  const routes = new Map<string, string>();
  const generated = join(root, 'src/generated/server/worldmonitor');
  for (const domain of readdirSync(generated)) {
    for (const version of readdirSync(join(generated, domain))) {
      const file = join(generated, domain, version, 'service_server.ts');
      if (!existsSync(file)) continue;
      const blocks = readFileSync(file, 'utf8').split(/path:\s*"(?=\/api\/)/).slice(1);
      for (const block of blocks) {
        const path = block.slice(0, block.indexOf('"'));
        const method = /handler\.(\w+)\(ctx/.exec(block)?.[1];
        if (method) routes.set(path, method);
      }
    }
  }
  return routes;
}

function routeForHandlerFile(file: string): string | null {
  const match = /^server\/worldmonitor\/([^/]+)\/(v\d+)\/([^/]+)\.ts$/.exec(relative(root, file).split(sep).join('/'));
  return match ? `/api/${match[1]}/${match[2]}/${match[3]}` : null;
}

function wrappedRpcCalls(route: string, routes: Map<string, string>): string[] {
  const match = /^\/api\/([^/]+)\/(v\d+)\/(.+)$/.exec(route);
  if (!match) return [];
  const file = join(root, 'server/worldmonitor', match[1]!, match[2]!, `${match[3]}.ts`);
  if (!existsSync(file)) return [];
  const wrapped: string[] = [];
  for (const entry of readFileSync(file, 'utf8').matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+'(\.[^']+)'/g)) {
    if (/^\s*import\s+type\b/.test(entry[0])) continue;
    let target = resolve(dirname(file), entry[2]!);
    if (!target.endsWith('.ts')) target += '.ts';
    const targetRoute = routeForHandlerFile(target);
    const method = targetRoute ? routes.get(targetRoute) : undefined;
    if (!targetRoute || !method) continue;
    const names = entry[1]!.split(',').map(name => name.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]);
    if (names.includes(method)) wrapped.push(targetRoute);
  }
  return wrapped;
}

describe('Pro handlers never wrap a free RPC handler', () => {
  const routes = rpcRoutes();

  it('finds the RPC routes and at least one wrapping Pro handler', () => {
    assert.ok(routes.size > 100, `only ${routes.size} RPC routes found`);
    assert.ok(
      wrappedRpcCalls('/api/supply-chain/v1/get-country-cost-shock', routes).includes('/api/intelligence/v1/compute-energy-shock'),
      'the scan no longer sees get-country-cost-shock calling computeEnergyShockScenario',
    );
  });

  for (const route of [...PREMIUM_RPC_PATHS].sort()) {
    for (const wrapped of wrappedRpcCalls(route, routes)) {
      it(`${route} wraps ${wrapped}, which is Pro or intentionally free`, () => {
        assert.ok(
          PREMIUM_RPC_PATHS.has(wrapped) || wrapped in INTENTIONALLY_FREE_WRAPPED,
          `${route} is Pro but calls the handler of ${wrapped}, which is free: gate ${wrapped} or list it in INTENTIONALLY_FREE_WRAPPED with the reason`,
        );
      });
    }
  }
});
