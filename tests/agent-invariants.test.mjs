import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { cleanLintCache } from '../scripts/lib/clean-lint-cache.mjs';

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
    it('flags imports, re-exports, and require calls for node:http/https/zlib and bare forms', () => {
      assert.equal(
        checkEdgeNodeImports('api/foo.ts', "import https from 'node:https';").length,
        1,
      );
      assert.equal(
        checkEdgeNodeImports('api/foo.ts', "export { request } from 'node:https';").length,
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

    it('allows web fetch, type-only imports/re-exports, and explicit Node-only webhook delivery', () => {
      assert.equal(
        checkEdgeNodeImports('api/foo.ts', 'export const x = globalThis.fetch;').length,
        0,
      );
      assert.equal(
        checkEdgeNodeImports('api/foo.ts', "export type { RequestOptions } from 'node:https';").length,
        0,
      );
      assert.equal(
        checkEdgeNodeImports('api/foo.ts', "export { type RequestOptions } from 'node:https';").length,
        0,
      );
      assert.equal(
        checkEdgeNodeImports('api/foo.ts', "import type { IncomingMessage } from 'node:http';").length,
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

    it('does not let an unannotated time field borrow an adjacent field annotation or hide behind a quoted URL', () => {
      const adjacent = `
        syntax = "proto3";
        message Foo {
          int64 created_at = 1;
          int64 updated_at = 2 [(sebuf.http.int64_encoding) = INT64_ENCODING_NUMBER];
          string source_url = 3 [(sebuf.http.field_examples) = { values: ["https://example.org"] }]; int64 fetched_at = 4;
        }
      `;
      const v = checkProtoConventions('proto/worldmonitor/foo/v1/foo.proto', adjacent, new Set());
      assert.equal(v.length, 2);
      assert.match(v[0].message, /created_at/);
      assert.match(v[1].message, /fetched_at/);
    });

    it('accepts compliant sebuf proto definitions including multi-line options', () => {
      const ok = `
        syntax = "proto3";
        message Foo {
          int64 fetched_at = 1 [
            (sebuf.http.field_examples) = {
              values: ["1700000000000"]
            },
            (sebuf.http.int64_encoding) = INT64_ENCODING_NUMBER
          ];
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
    it('flags concrete leaf Panel subclasses missing executable wiring (including type-import-only or comments)', () => {
      const components = [
        { file: 'src/components/BasePanel.ts', code: 'export class BaseListPanel extends Panel {}' },
        { file: 'src/components/AlphaPanel.ts', code: 'export class AlphaPanel extends BaseListPanel {}' },
        { file: 'src/components/OrphanPanel.ts', code: 'export class OrphanPanel extends Panel {}' },
        { file: 'src/components/CommentedPanel.ts', code: 'export class CommentedPanel extends Panel {}' },
      ];
      const layout = `
        import type { OrphanPanel } from '@/components/OrphanPanel';
        // TODO: register CommentedPanel
        const a = new AlphaPanel();
      `;
      const v = checkPanelRegistration(components, layout);
      assert.equal(v.length, 2);
      assert.deepEqual(
        v.map((x) => x.message).sort(),
        [
          'Concrete Panel subclass "CommentedPanel" is not wired in src/app/panel-layout.ts (and register its id in src/config/panels.ts).',
          'Concrete Panel subclass "OrphanPanel" is not wired in src/app/panel-layout.ts (and register its id in src/config/panels.ts).',
        ],
      );
    });
  });

  describe('seeder-runseed-and-meta', () => {
    it('flags seeders without canonical helper calls from canonical modules or executable seed-meta literals', () => {
      assert.equal(
        checkSeederRunSeed('scripts/seed-new.mjs', '// TODO: use runSeed and seed-meta:foo\nconsole.log("no meta");', new Set()).length,
        1,
      );
      assert.equal(
        checkSeederRunSeed('scripts/seed-new.mjs', "import { runSeed } from './_seed-utils.mjs';\nconsole.log('unused');", new Set()).length,
        1,
      );
      assert.equal(
        checkSeederRunSeed('scripts/seed-new.mjs', "import { runSeed as seed } from './_seed-utils.mjs';\nconsole.log('unused');", new Set()).length,
        1,
      );
      assert.equal(
        checkSeederRunSeed('scripts/seed-new.mjs', "import { runSeed as seed } from './dry-run.mjs';\nawait seed();", new Set()).length,
        1,
      );
      assert.equal(
        checkSeederRunSeed('scripts/seed-new.mjs', 'await runSeed("d", "r", "k", fn, { ttlSeconds: 900 });', new Set()).length,
        1,
      );
      assert.equal(
        checkSeederRunSeed('scripts/seed-new.mjs', "import { runSeed as seed } from './_seed-utils.mjs';\nawait seed('d', 'r', 'k', fn, { ttlSeconds: 900 });", new Set()).length,
        0,
      );
      assert.equal(
        checkSeederRunSeed('scripts/seed-new.mjs', "import * as utils from './_seed-utils.mjs';\nconst { runSeed } = utils;\nawait runSeed('d', 'r', 'k', fn, { ttlSeconds: 900 });", new Set()).length,
        0,
      );
      assert.equal(
        checkSeederRunSeed(
          'scripts/seed-new.mjs',
          "import * as utils from './_seed-utils.mjs';\nasync function main() { const seed = runSeed; await seed('d', 'r', 'k', fn, { ttlSeconds: 900 }); }\nconst { runSeed } = utils;\nawait main();",
          new Set(),
        ).length,
        0,
      );
      assert.equal(
        checkSeederRunSeed('scripts/seed-new.mjs', "import * as utils from './dry-run.mjs';\nconst { runSeed } = utils;\nawait runSeed('d', 'r', 'k', fn, { ttlSeconds: 900 });", new Set()).length,
        1,
      );
      assert.equal(
        checkSeederRunSeed('scripts/seed-new.mjs', "import { runSeed } from './_seed-utils.mjs';\nawait runSeed('d', 'r', 'k', fn, { ttlSeconds: 900 });", new Set()).length,
        0,
      );
      assert.equal(
        checkSeederRunSeed('scripts/seed-new.mjs', 'const k = `${PREFIX}seed-meta:foo:bar`;', new Set()).length,
        0,
      );
    });
  });

  describe('seed-owned-redis-raw-read', () => {
    it('preserves uppercase letters and dots in health keys and resolves lexical const scopes', () => {
      const keys = extractSeedOwnedHealthKeys(`
        const SEED_META = {
          fred: 'economic:fred:v1:FEDFUNDS:0',
          arxiv: 'research:arxiv:v1:cs.AI::50',
        };
      `);
      assert.ok(keys.has('economic:fred:v1:FEDFUNDS:0'));
      assert.ok(keys.has('research:arxiv:v1:cs.AI::50'));

      // Sibling functions with same variable name `KEY` must not cross-contaminate
      const scoped = `
        async function readAppKey() {
          const KEY = 'app:ephemeral:v1';
          return getCachedJson(KEY);
        }
        async function readSeedKey() {
          const KEY = 'economic:fred:v1:FEDFUNDS:0';
          return getCachedJson(KEY, true);
        }
      `;
      assert.equal(
        checkSeedOwnedRedisRawRead('server/worldmonitor/foo/v1/get-foo.ts', scoped, keys, new Set()).length,
        0,
      );

      assert.equal(
        checkSeedOwnedRedisRawRead(
          'server/worldmonitor/foo/v1/get-foo.ts',
          "const KEY = 'research:arxiv:v1:cs.AI::50'; await getCachedJson(KEY);",
          keys,
          new Set(),
        ).length,
        1,
      );

      // Loop initializer const bindings are also resolved in their lexical scope
      assert.equal(
        checkSeedOwnedRedisRawRead(
          'server/worldmonitor/foo/v1/get-foo.ts',
          "for (const KEY = 'economic:fred:v1:FEDFUNDS:0'; ready;) { await getCachedJson(KEY); break; }",
          keys,
          new Set(),
        ).length,
        1,
      );
    });
  });

  describe('server-fetch-user-agent', () => {
    it('flags headerless 1-arg fetch, missing headers, /get/ external paths, and new calls in partially-allowlisted files', () => {
      assert.equal(
        checkServerFetchUserAgent(
          'scripts/seed-demo.mjs',
          "await fetch('https://example.org/data');",
          new Set(),
        ).length,
        1,
      );
      assert.equal(
        checkServerFetchUserAgent(
          'scripts/seed-demo.mjs',
          "await fetch('https://example.org/get/data', { signal: AbortSignal.timeout(5000) });",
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
          "const headers = { Accept: 'application/json' }; await fetch('https://example.org/data', { headers });",
          new Set(),
        ).length,
        1,
      );
      // Unrelated mutation of a shadowed `headers` in another scope must not hide top-level missing User-Agent
      assert.equal(
        checkServerFetchUserAgent(
          'scripts/seed-demo.mjs',
          "const headers = { Accept: 'application/json' }; await fetch('https://example.org/data', { headers }); function other() { const headers = {}; headers.Accept = 'text/plain'; }",
          new Set(),
        ).length,
        1,
      );
      // Writes to unrelated header fields must preserve missing User-Agent detection
      assert.equal(
        checkServerFetchUserAgent(
          'scripts/seed-demo.mjs',
          "const headers = { Accept: 'application/json' }; headers.Accept = 'text/plain'; Object.assign(headers, { 'X-Trace': '1' }); await fetch('https://example.org/data', { headers });",
          new Set(),
        ).length,
        1,
      );
      // A later straight-line User-Agent assignment must not hide an earlier headerless fetch
      assert.equal(
        checkServerFetchUserAgent(
          'scripts/seed-demo.mjs',
          "const headers = { Accept: 'application/json' }; await fetch('https://example.org/data', { headers }); headers['User-Agent'] = 'wm/1.0';",
          new Set(),
        ).length,
        1,
      );
      // Per-call allowlist exempts only the listed target, not a new call in the same file
      assert.equal(
        checkServerFetchUserAgent(
          'scripts/seed-aviation.mjs',
          "await fetch(url, { signal }); await fetch('https://new.example.org/x', { signal });",
          new Set(['scripts/seed-aviation.mjs::url']),
        ).length,
        1,
      );
    });

    it('allows explicit User-Agent, compliant shorthand { headers }, Request objects with User-Agent, forwarding spreads, and Redis/Convex targets', () => {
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
          "await fetch(new Request('https://example.org/data', { headers: { 'User-Agent': 'worldmonitor/1.0' } }));",
          new Set(),
        ).length,
        0,
      );
      assert.equal(
        checkServerFetchUserAgent(
          'scripts/seed-demo.mjs',
          'const headers = { "User-Agent": "wm/1.0" }; await fetch(url, { headers, signal });',
          new Set(),
        ).length,
        0,
      );
      // Parameter shadowing (simple & destructured) must not inherit an outer header literal
      assert.equal(
        checkServerFetchUserAgent(
          'scripts/seed-demo.mjs',
          "const headers = { Accept: 'application/json' }; async function send(headers) { return fetch(url, { headers }); } async function send2({ headers }) { return fetch(url, { headers }); }",
          new Set(),
        ).length,
        0,
      );
      // Mutated header objects must not be judged solely by their initial literal
      assert.equal(
        checkServerFetchUserAgent(
          'scripts/seed-demo.mjs',
          "const headers = { Accept: 'application/json' }; headers['User-Agent'] = 'wm/1.0'; await fetch(url, { headers });",
          new Set(),
        ).length,
        0,
      );
      assert.equal(
        checkServerFetchUserAgent(
          'scripts/seed-demo.mjs',
          'const fwd = (...args) => globalThis.fetch(...args);',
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

  it('invalidates clean files when health keys, leaf panels or local sources change', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'wm-invariants-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    execFileSync('git', ['init', '-q'], { cwd: root });
    for (const dir of ['api', 'src/components', 'src/app', 'server/worldmonitor']) {
      mkdirSync(join(root, dir), { recursive: true });
    }
    const write = (file, code) => writeFileSync(join(root, file), code);
    const checker = new URL('../scripts/enforce-agent-invariants.mjs', import.meta.url);
    const scan = () => runAllChecks(root, { cache: cleanLintCache(root, checker) });
    write('server/worldmonitor/a.ts', "getCachedJson('test:seed')");
    write('src/components/Base.ts', 'export class BasePanel extends Panel {}');
    write('src/components/Child.ts', 'export class ChildPanel extends BasePanel {}');
    write('src/app/panel-layout.ts', 'new ChildPanel()');
    assert.deepEqual(scan(), []);
    const cache = cleanLintCache(root, checker);
    const key = cache.key('src/app/panel-layout.ts', 'new ChildPanel()');
    assert.equal(cache.get(key), 0, 'the clean run must produce a usable cache entry');
    assert.deepEqual(scan(), []);
    write('api/health.js', "const key = 'test:seed'");
    write('src/components/Child.ts', '');
    write('src/new.ts', 'globalThis.fetch.bind(globalThis)');
    const expected = runAllChecks(root);
    assert.deepEqual(expected.map(v => v.rule).sort(), [
      'no-fetch-bind', 'panel-layout-registration', 'seed-owned-redis-raw-read',
    ]);
    assert.deepEqual(scan(), expected);
    assert.deepEqual(scan(), expected, 'a failing run cannot publish clean results');
  });

  it('catches escaped triggers in runAllChecks when raw text lacks plain trigger substrings', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'wm-invariants-escapes-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    execFileSync('git', ['init', '-q'], { cwd: root });
    for (const dir of ['api', 'src']) mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, 'api/edge.ts'), "import h from 'node:htt\\p';\n");
    writeFileSync(join(root, 'src/bind.ts'), 'const f = globalThis.fetch.b\\u0069nd(globalThis);\n');
    writeFileSync(join(root, 'src/home.ts'), "const p = '/Us\\ers/alice/creds';\nconst q = '/ho\\\nme/bob/creds';\n");
    const found = runAllChecks(root, { includeStrayBundleFixtures: false, cache: null });
    assert.deepEqual(
      found.map((v) => `${v.file}:${v.rule}`).sort(),
      [
        'api/edge.ts:no-edge-node-http-zlib',
        'src/bind.ts:no-fetch-bind',
        'src/home.ts:no-custom-env-or-home-literal',
        'src/home.ts:no-custom-env-or-home-literal',
      ],
    );
  });

  it('passes cleanly on the current repository (isolated from parallel bundle-runner fixtures)', () => {
    assert.deepEqual(runAllChecks(undefined, { includeStrayBundleFixtures: false }), []);
  });
});
