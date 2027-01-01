import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { it } from 'node:test';

const require = createRequire(import.meta.url);
const jayson = require('jayson');
const StreamValues = require('stream-json/streamers/StreamValues');
const katex = require('katex');
const { load } = require('js-yaml');
const semver = require('semver');

const inputs = [
  '{"__proto__":{"isAdmin":true},"name":"bob"}',
  '{"__proto__":null,"name":"bob"}',
  '{"user":{"__proto__":{"isAdmin":true},"name":"alice"}}',
  '{"__proto__":["admin"],"name":"bob"}',
  '{"__proto__":"value","name":"bob"}',
];

for (const input of inputs) {
  it(`jayson preserves JSON.parse semantics for ${input}`, async () => {
    const value = await new Promise((resolve, reject) => {
      jayson.Utils.parseStream(Readable.from([...input]), {}, (error, value) => {
        if (error) reject(error);
        else resolve(value);
      });
    });
    assert.deepEqual(value, JSON.parse(input));
    const object = value.user ?? value;
    assert.equal(Object.getPrototypeOf(object), Object.prototype);
    assert.equal(Object.hasOwn(object, '__proto__'), true);
    assert.equal(object.isAdmin, undefined);
  });

  it(`stream-json preserves own keys with a reviver for ${input}`, async () => {
    const values = [];
    await pipeline(
      Readable.from([input]),
      StreamValues.withParser({ reviver: (_key, value) => value }),
      async (source) => { for await (const item of source) values.push(item.value); },
    );
    assert.deepEqual(values, [JSON.parse(input)]);
  });
}

it('stream-json respects reviver deletion and parses consecutive values', async () => {
  const values = [];
  await pipeline(
    Readable.from(['{"__proto__":null,"keep":1} {"keep":2}']),
    StreamValues.withParser({ reviver: (key, value) => key === '__proto__' ? undefined : value }),
    async (source) => { for await (const item of source) values.push(item.value); },
  );
  assert.deepEqual(values, [{ keep: 1 }, { keep: 2 }]);
});

it('KaTeX ignores inherited trust while preserving explicit trusted rendering', () => {
  const expression = '\\href{javascript:alert(1)}{click}';
  assert.equal(katex.renderToString(expression, Object.create({ trust: true })).includes('href="javascript:alert(1)"'), false);
  assert.equal(katex.renderToString(expression, { trust: true }).includes('href="javascript:alert(1)"'), true);
  assert.match(katex.renderToString('x^2 + 1'), /katex/);
});

it('Umami selects only Hono versions with the JSX escaping fix', () => {
  const lock = load(readFileSync(new URL('../docker/umami/runtime/pnpm-lock.yaml', import.meta.url), 'utf8'));
  const versions = Object.keys(lock.packages).filter((key) => key.startsWith('hono@')).map((key) => key.slice(5));
  assert.ok(versions.length > 0);
  for (const version of versions) assert.ok(semver.gte(version, '4.13.7'));
});

function npmLockVersions(path, name) {
  const lock = JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
  return Object.entries(lock.packages)
    .filter(([key]) => key === `node_modules/${name}` || key.endsWith(`/node_modules/${name}`))
    .map(([, entry]) => entry.version);
}

function pnpmLockVersions(path, name) {
  const lock = load(readFileSync(new URL(path, import.meta.url), 'utf8'));
  return Object.keys(lock.packages).filter((key) => key.startsWith(`${name}@`)).map((key) => key.slice(name.length + 1));
}

const patchedLocks = [
  ['ws', '8.23.4', npmLockVersions, '../package-lock.json'],
  ['ws', '8.23.4', npmLockVersions, '../scripts/package-lock.json'],
  ['ws', '8.23.4', npmLockVersions, '../pro-test/package-lock.json'],
  ['ws', '8.23.4', npmLockVersions, '../docker/runtime-package-lock.json'],
  ['ws', '8.23.4', npmLockVersions, '../workers/api-cors-preflight/package-lock.json'],
  ['ws', '8.23.4', npmLockVersions, '../workers/railway-reconcile-control/package-lock.json'],
  ['dompurify', '3.5.0', npmLockVersions, '../package-lock.json'],
  ['fast-xml-parser', '5.12.0', npmLockVersions, '../package-lock.json'],
  ['fast-xml-parser', '5.12.0', npmLockVersions, '../scripts/package-lock.json'],
  ['fast-xml-parser', '5.12.0', npmLockVersions, '../blog-site/package-lock.json'],
  ['sharp', '0.35.5', npmLockVersions, '../package-lock.json'],
  ['sharp', '0.35.5', npmLockVersions, '../blog-site/package-lock.json'],
  ['sharp', '0.35.5', npmLockVersions, '../workers/railway-reconcile-control/package-lock.json'],
  ['shell-quote', '1.11.0', npmLockVersions, '../package-lock.json'],
  ['shell-quote', '1.11.0', npmLockVersions, '../pro-test/package-lock.json'],
  ['shell-quote', '1.11.0', pnpmLockVersions, '../docker/umami/runtime/pnpm-lock.yaml'],
  ['hono', '4.13.26', pnpmLockVersions, '../docker/umami/runtime/pnpm-lock.yaml'],
  ['mysql2', '3.25.0', pnpmLockVersions, '../docker/umami/runtime/pnpm-lock.yaml'],
  ['effect', '3.22.1', pnpmLockVersions, '../docker/umami/runtime/pnpm-lock.yaml'],
  ['markdown-it', '14.3.3', npmLockVersions, '../package-lock.json'],
  ['@vitest/mocker', '4.1.12', npmLockVersions, '../package-lock.json'],
  ['@vitest/mocker', '4.1.12', npmLockVersions, '../consumer-prices-core/package-lock.json'],
  ['adm-zip', '0.6.1', npmLockVersions, '../integrations/zapier/package-lock.json'],
  ['tmp', '0.2.7', npmLockVersions, '../integrations/zapier/package-lock.json'],
  ['serialize-javascript', '7.0.5', npmLockVersions, '../integrations/zapier/package-lock.json'],
  ['fast-uri', '3.1.9', npmLockVersions, '../package-lock.json'],
  ['fast-uri', '3.1.9', pnpmLockVersions, '../docker/umami/runtime/pnpm-lock.yaml'],
  // GHSA-f27v-pv5m-c5g6 (CVE-2026-93750): `Vary: *` responses reused across requests.
  ['http-cache-semantics', '4.3.0', npmLockVersions, '../blog-site/package-lock.json'],
];

for (const [name, patched, versionsOf, path] of patchedLocks) {
  it(`${path.slice(3)} selects only ${name} >= ${patched}`, () => {
    const versions = versionsOf(path, name);
    assert.ok(versions.length > 0);
    for (const version of versions) assert.ok(semver.gte(version, patched), `${name}@${version}`);
  });
}

// Advisories that span more than one major line, where a single floor cannot
// express the fix (cross-spawn 6.0.7 and 7.1.0 are both patched releases).
const vulnerableRanges = [
  // GHSA-fgj4-8x8v-fqhm: cross-origin redirects must use the destination TLS name.
  ...['..', '../scripts', '../blog-site', '../workers/api-cors-preflight', '../workers/railway-reconcile-control']
    .map(dir => ['undici', '<7.30.4 || >=8 <8.14.1', npmLockVersions, `${dir}/package-lock.json`]),
  // GHSA-ghv9-86vm-4v8m and GHSA-w3gc-668g-rf8f: Windows batch-file command injection.
  ['cross-spawn', '<6.0.8 || >=7.0.0 <7.1.1', npmLockVersions, '../package-lock.json'],
  ['cross-spawn', '<6.0.8 || >=7.0.0 <7.1.1', npmLockVersions, '../pro-test/package-lock.json'],
  ['cross-spawn', '<6.0.8 || >=7.0.0 <7.1.1', pnpmLockVersions, '../docker/umami/runtime/pnpm-lock.yaml'],
  // GHSA-w4g8-mp59-hhc3 covers the earlier glob advisory ranges too.
  ['glob', '>=9.2.0 <15.0.14', npmLockVersions, '../package-lock.json'],
  ['glob', '>=9.2.0 <15.0.14', npmLockVersions, '../pro-test/package-lock.json'],
  ['glob', '>=9.2.0 <15.0.14', npmLockVersions, '../integrations/zapier/package-lock.json'],
  // GHSA-2xrw-5p2q-h55j has separate fixes for gray-matter and the app.
  ['js-yaml', '>=3 <3.15.3 || >=4 <4.3.3', npmLockVersions, '../blog-site/package-lock.json'],
  ['js-yaml', '>=3 <3.15.3 || >=4 <4.3.3', npmLockVersions, '../package-lock.json'],
  ['js-yaml', '>=3 <3.15.3 || >=4 <4.3.3', npmLockVersions, '../consumer-prices-core/package-lock.json'],
  // GHSA-cf2h-pxjq-68xw and GHSA-c859-jr93-m5j4: minimatch quadratic compile time and escape() mismatch.
  ['minimatch', '>=7.4.0 <=11.0.7', npmLockVersions, '../package-lock.json'],
  ['minimatch', '>=7.4.0 <=11.0.7', npmLockVersions, '../pro-test/package-lock.json'],
  ['minimatch', '>=7.4.0 <=11.0.7', npmLockVersions, '../integrations/zapier/package-lock.json'],
  // GHSA-p9q2-3w37-w9wr (CVE-2026-162207): minimatch slow pattern compilation in mergeRows.
  ['minimatch', '>=11.0.0 <11.0.25', npmLockVersions, '../package-lock.json'],
  ['minimatch', '>=11.0.0 <11.0.25', npmLockVersions, '../pro-test/package-lock.json'],
  ['minimatch', '>=11.0.0 <11.0.25', npmLockVersions, '../integrations/zapier/package-lock.json'],
  // GHSA-p4f5-76q4-ffq7 (CVE-2026-140097): Vite network-exposed dev server RCE.
  ['vite', '>=4.0.0 <6.4.6 || >=7.0.0 <7.3.8 || >=8.0.0 <8.1.7 || >=8.2.0 <8.2.5 || >=8.3.0 <8.3.7', npmLockVersions, '../package-lock.json'],
  ['vite', '>=4.0.0 <6.4.6 || >=7.0.0 <7.3.8 || >=8.0.0 <8.1.7 || >=8.2.0 <8.2.5 || >=8.3.0 <8.3.7', npmLockVersions, '../pro-test/package-lock.json'],
  ['vite', '>=4.0.0 <6.4.6 || >=7.0.0 <7.3.8 || >=8.0.0 <8.1.7 || >=8.2.0 <8.2.5 || >=8.3.0 <8.3.7', npmLockVersions, '../consumer-prices-core/package-lock.json'],
  ['vite', '>=4.0.0 <6.4.6 || >=7.0.0 <7.3.8 || >=8.0.0 <8.1.7 || >=8.2.0 <8.2.5 || >=8.3.0 <8.3.7', npmLockVersions, '../blog-site/package-lock.json'],
  // GHSA-rfgr-cjwv-66j6 (CVE-2026-137201): node-semver range-parsing ReDoS.
  ['semver', '<5.7.3 || >=6.0.0 <6.3.2 || >=7.0.0 <7.8.6', npmLockVersions, '../package-lock.json'],
  ['semver', '<5.7.3 || >=6.0.0 <6.3.2 || >=7.0.0 <7.8.6', npmLockVersions, '../pro-test/package-lock.json'],
  ['semver', '<5.7.3 || >=6.0.0 <6.3.2 || >=7.0.0 <7.8.6', npmLockVersions, '../consumer-prices-core/package-lock.json'],
  ['semver', '<5.7.3 || >=6.0.0 <6.3.2 || >=7.0.0 <7.8.6', npmLockVersions, '../blog-site/package-lock.json'],
  ['semver', '<5.7.3 || >=6.0.0 <6.3.2 || >=7.0.0 <7.8.6', npmLockVersions, '../integrations/zapier/package-lock.json'],
  ['semver', '<5.7.3 || >=6.0.0 <6.3.2 || >=7.0.0 <7.8.6', npmLockVersions, '../workers/api-cors-preflight/package-lock.json'],
  ['semver', '<5.7.3 || >=6.0.0 <6.3.2 || >=7.0.0 <7.8.6', npmLockVersions, '../workers/railway-reconcile-control/package-lock.json'],
  ['semver', '<5.7.3 || >=6.0.0 <6.3.2 || >=7.0.0 <7.8.6', pnpmLockVersions, '../docker/umami/runtime/pnpm-lock.yaml'],
];

for (const [name, vulnerable, versionsOf, path] of vulnerableRanges) {
  it(`${path.slice(3)} selects no ${name} in ${vulnerable}`, () => {
    const versions = versionsOf(path, name);
    assert.ok(versions.length > 0);
    for (const version of versions) assert.ok(!semver.satisfies(version, vulnerable), `${name}@${version}`);
  });
}

// An override can hold brace-expansion below the range minimatch declares, and npm reports no error.
for (const path of ['../package-lock.json', '../pro-test/package-lock.json', '../integrations/zapier/package-lock.json']) {
  it(`${path.slice(3)} gives minimatch 11 a brace-expansion it supports`, () => {
    const { packages } = JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
    const copies = Object.entries(packages).filter(([key, entry]) => key.endsWith('node_modules/minimatch') && semver.major(entry.version) === 11);
    assert.ok(copies.length > 0);
    for (const [key, entry] of copies) {
      let dir = key;
      while (dir && !packages[`${dir}/node_modules/brace-expansion`]) dir = dir.slice(0, Math.max(0, dir.lastIndexOf('/node_modules/')));
      const { version } = packages[`${dir ? `${dir}/` : ''}node_modules/brace-expansion`];
      assert.ok(semver.satisfies(version, entry.dependencies['brace-expansion']), `${key} gets ${version}`);
    }
  });
}

// http-cache-semantics 4.3.0 can give restricted responses a longer lifetime than
// the backport it replaced. Astro reads that lifetime only for allowed remote images.
// Import the config, not its text, so settings from another module count too.
const blogInstalled = existsSync(new URL('../blog-site/node_modules/astro/package.json', import.meta.url));
it('the blog allows no remote image hosts', { skip: !blogInstalled }, async () => {
  const { default: config } = await import('../blog-site/astro.config.mjs');
  const { domains = [], remotePatterns = [] } = config.image ?? {};
  assert.deepEqual([...domains, ...remotePatterns], [], 'review docs/security/dependency-dispositions-2026-10-02.md first');
});

it('shell-quote rejects a line terminator after a comment token', () => {
  const { quote } = require('shell-quote');
  assert.throws(() => quote(['echo', 'ok', { comment: 'x' }, 'a\nid;#']), TypeError);
  assert.equal(quote(['echo', 'a b']), "echo 'a b'");
});
