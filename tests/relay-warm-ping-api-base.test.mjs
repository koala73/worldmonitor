// Self-host: the relay's cache warm-pings must reach this install's API, not
// production. With the host hard-coded, a self-hosted relay warmed
// api.worldmonitor.app (401 for a local WORLDMONITOR_RELAY_KEY), so the local
// CII, chokepoint, cable-health and service-status caches were never refreshed.
// Same fix as #7437 for Classify: resolve the base from API_BASE_URL.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const relaySrc = readFileSync(resolve(root, 'scripts/ais-relay.cjs'), 'utf-8');
const require = createRequire(import.meta.url);
const { resolveClassifyApiBase } = require('../scripts/lib/classify-digest-request.cjs');

const WARM_PINGS = [
  ['SERVICE_STATUSES_RPC_URL', '/api/infrastructure/v1/list-service-statuses'],
  ['CII_RPC_URL', '/api/intelligence/v1/get-risk-scores'],
  ['CHOKEPOINT_RPC_URL', '/api/supply-chain/v1/get-chokepoint-status'],
  ['CABLE_HEALTH_RPC_URL', '/api/infrastructure/v1/get-cable-health'],
];

describe('relay warm-ping API base', () => {
  for (const [name, path] of WARM_PINGS) {
    it(`${name} is built from RELAY_API_BASE, not a hard-coded host`, () => {
      const decl = relaySrc.match(new RegExp(`const ${name} = ([^;]+);`));
      assert.ok(decl, `${name} declaration not found`);
      assert.equal(decl[1].trim(), `\`\${RELAY_API_BASE}${path}\``);
    });
  }

  it('RELAY_API_BASE comes from API_BASE_URL via the shared resolver', () => {
    assert.match(relaySrc, /const RELAY_API_BASE = resolveClassifyApiBase\(\);/);
    const declaredAt = relaySrc.indexOf('const RELAY_API_BASE =');
    for (const [name] of WARM_PINGS) {
      assert.ok(declaredAt < relaySrc.indexOf(`const ${name} =`), `RELAY_API_BASE must be declared before ${name}`);
    }
  });

  it('resolver uses API_BASE_URL and falls back to production', () => {
    assert.equal(resolveClassifyApiBase({ API_BASE_URL: 'http://worldmonitor:8080/' }), 'http://worldmonitor:8080');
    assert.equal(resolveClassifyApiBase({}), 'https://api.worldmonitor.app');
  });
});
