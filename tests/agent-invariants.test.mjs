import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  checkEdgeNodeImports,
  checkEnvParsersAndAbsHome,
  checkFetchBind,
  checkNoStrayBundleFixtures,
  checkPanelRegistration,
  checkProtoConventions,
  checkSeedOwnedRedisRawRead,
  checkSeederRunSeed,
  checkServerFetchUserAgent,
  extractSeedOwnedHealthKeys,
  runAllChecks,
} from '../scripts/enforce-agent-invariants.mjs';

describe('enforce-agent-invariants', () => {
  describe('no-fetch-bind', () => {
    it('flags fetch.bind(globalThis) everywhere and any fetch.bind in api/server/scripts', () => {
      assert.equal(
        checkFetchBind('src/services/foo.ts', 'const f = globalThis.fetch.bind(globalThis);').length,
        1,
      );
      assert.equal(
        checkFetchBind('server/worldmonitor/x/v1/foo.ts', 'const f = fetch.bind(globalThis);').length,
        1,
      );
      assert.equal(
        checkFetchBind('scripts/seed-foo.mjs', 'const f = fetch.bind(null);').length,
        1,
      );
    });

    it('allows arrow wrappers and browser window.fetch.bind(window)', () => {
      assert.equal(
        checkFetchBind('server/worldmonitor/x/v1/foo.ts', 'const f = (...args) => globalThis.fetch(...args);').length,
        0,
      );
      assert.equal(
        checkFetchBind('src/services/runtime.ts', 'const f = window.fetch.bind(window);').length,
        0,
      );
    });
  });

  describe('no-edge-node-http-zlib', () => {
    it('flags node:http, node:https, node:zlib and bare forms in api/ and server/', () => {
      assert.equal(
        checkEdgeNodeImports('api/foo.ts', "import https from 'node:https';").length,
        1,
      );
      assert.equal(
        checkEdgeNodeImports('server/worldmonitor/x/v1/foo.ts', "import zlib from 'zlib';").length,
        1,
      );
      assert.equal(
        checkEdgeNodeImports('server/worldmonitor/x/v1/foo.ts', "const http = require('node:http');").length,
        1,
      );
    });

    it('allows web fetch and explicit Node-only webhook delivery', () => {
      assert.equal(
        checkEdgeNodeImports('api/foo.ts', 'export const x = globalThis.fetch;').length,
        0,
      );
      assert.equal(
        checkEdgeNodeImports(
          'server/worldmonitor/shipping/v2/deliver-webhook.ts',
          "import https from 'node:https';",
        ).length,
        0,
      );
    });
  });

  describe('no-custom-env-or-home-literal', () => {
    it('flags direct .env file parsing and hardcoded /Users/ or /home/ literals', () => {
      assert.equal(
        checkEnvParsersAndAbsHome('scripts/seed-foo.mjs', "readFileSync('.env.local', 'utf8');").length,
        1,
      );
      assert.equal(
        checkEnvParsersAndAbsHome('scripts/seed-foo.mjs', "const p = '/Users/alice/.env.local';").length,
        1,
      );
      assert.equal(
        checkEnvParsersAndAbsHome('server/foo.ts', "const p = '/home/ubuntu/creds.json';").length,
        1,
      );
    });

    it('allows canonical env loaders and normal process.env reads', () => {
      assert.equal(
        checkEnvParsersAndAbsHome('scripts/_env-file.mjs', "readFileSync('.env.local', 'utf8');").length,
        0,
      );
      assert.equal(
        checkEnvParsersAndAbsHome('scripts/seed-foo.mjs', 'import { loadEnvFile } from "./_seed-utils.mjs"; loadEnvFile();').length,
        0,
      );
    });
  });

  describe('proto-sebuf-conventions', () => {
    it('flags google.protobuf.Timestamp, missing sebuf.http.config, and unannotated int64 time fields', () => {
      const bad = `
        syntax = "proto3";
        import "google/protobuf/timestamp.proto";
        message Foo {
          google.protobuf.Timestamp created = 1;
          int64 fetched_at = 2;
        }
        service FooService {
          rpc GetFoo(Foo) returns (Foo);
        }
      `;
      const v = checkProtoConventions('proto/worldmonitor/foo/v1/foo.proto', bad, new Set());
      assert.equal(v.length, 4);
    });

    it('accepts compliant sebuf proto definitions', () => {
      const ok = `
        syntax = "proto3";
        message Foo {
          int64 fetched_at = 1 [(sebuf.http.int64_encoding) = INT64_ENCODING_NUMBER];
        }
        service FooService {
          rpc GetFoo(Foo) returns (Foo) {
            option (sebuf.http.config) = { path: "/get-foo", method: HTTP_METHOD_GET };
          }
        }
      `;
      assert.equal(checkProtoConventions('proto/worldmonitor/foo/v1/foo.proto', ok, new Set()).length, 0);
    });
  });

  describe('panel-layout-registration', () => {
    it('flags concrete leaf Panel subclasses missing from panel-layout.ts', () => {
      const components = [
        { file: 'src/components/BasePanel.ts', code: 'export class BaseListPanel extends Panel {}' },
        { file: 'src/components/AlphaPanel.ts', code: 'export class AlphaPanel extends BaseListPanel {}' },
        { file: 'src/components/OrphanPanel.ts', code: 'export class OrphanPanel extends Panel {}' },
      ];
      const v = checkPanelRegistration(components, 'new AlphaPanel();');
      assert.equal(v.length, 1);
      assert.match(v[0].message, /OrphanPanel/);
    });
  });

  describe('seeder-runseed-and-meta', () => {
    it('flags seeders that omit runSeed and seed-meta writes', () => {
      assert.equal(
        checkSeederRunSeed('scripts/seed-new.mjs', 'console.log("no meta");', new Set()).length,
        1,
      );
      assert.equal(
        checkSeederRunSeed('scripts/seed-new.mjs', 'await runSeed("d", "r", "k", fn, { ttlSeconds: 900 });', new Set()).length,
        0,
      );
    });
  });

  describe('seed-owned-redis-raw-read', () => {
    it('flags getCachedJson on seed-owned keys when raw=true is omitted', () => {
      const keys = extractSeedOwnedHealthKeys("const SEED_META = { foo: 'foo:bar:v1' };");
      assert.equal(
        checkSeedOwnedRedisRawRead(
          'server/worldmonitor/foo/v1/get-foo.ts',
          "const KEY = 'foo:bar:v1'; await getCachedJson(KEY);",
          keys,
          new Set(),
        ).length,
        1,
      );
      assert.equal(
        checkSeedOwnedRedisRawRead(
          'server/worldmonitor/foo/v1/get-foo.ts',
          "const KEY = 'foo:bar:v1'; await getCachedJson(KEY, true);",
          keys,
          new Set(),
        ).length,
        0,
      );
    });
  });

  describe('server-fetch-user-agent', () => {
    it('flags external server/seeder fetch() without User-Agent and allows compliant or Redis calls', () => {
      assert.equal(
        checkServerFetchUserAgent(
          'scripts/seed-demo.mjs',
          "await fetch('https://example.org/data', { signal: AbortSignal.timeout(5000) });",
          new Set(),
        ).length,
        1,
      );
      assert.equal(
        checkServerFetchUserAgent(
          'scripts/seed-demo.mjs',
          "await fetch('https://example.org/data', { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(5000) });",
          new Set(),
        ).length,
        1,
      );
      assert.equal(
        checkServerFetchUserAgent(
          'scripts/seed-demo.mjs',
          "await fetchFn('https://example.org/data', { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(5000) });",
          new Set(),
        ).length,
        1,
      );
      assert.equal(
        checkServerFetchUserAgent(
          'scripts/seed-demo.mjs',
          "await fetch('https://example.org/data', { headers: { 'User-Agent': 'worldmonitor/1.0' }, signal: AbortSignal.timeout(5000) });",
          new Set(),
        ).length,
        0,
      );
      assert.equal(
        checkServerFetchUserAgent(
          'scripts/seed-demo.mjs',
          'await fetch(`${redisUrl}/pipeline`, { method: "POST", headers: { Authorization: "Bearer x" } });',
          new Set(),
        ).length,
        0,
      );
    });
  });

  describe('no-stray-bundle-fixtures', () => {
    it('flags leftover _bundle-fixture-*.mjs files in scripts/fixtures/', () => {
      assert.equal(
        checkNoStrayBundleFixtures([
          'scripts/seed-foo.mjs',
          'scripts/fixtures/_bundle-fixture-stall-run.mjs',
        ]).length,
        1,
      );
      assert.equal(checkNoStrayBundleFixtures(['scripts/seed-foo.mjs']).length, 0);
    });
  });

  it('passes cleanly on the current repository', () => {
    assert.deepEqual(runAllChecks(), []);
  });
});
