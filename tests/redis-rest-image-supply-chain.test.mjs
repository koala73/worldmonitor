// The self-hosted Redis REST proxy image (docker/Dockerfile.redis-rest) holds
// the Redis password and the REST bearer token for every self-hosted install
// that pulls ghcr.io/koala73/worldmonitor-redis-rest:main. It used to run
// `npm install redis@4` in a throwaway package: each rebuild took whatever 4.x
// release and dependency tree npm served that day, ran their install scripts,
// and started the proxy as root. These checks pin the reviewed tree and the
// unprivileged user.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

const dockerfile = read('docker/Dockerfile.redis-rest');
const instructions = dockerfile
  .split('\n')
  .map((line) => line.trim())
  .filter((line) => line && !line.startsWith('#'));
const manifest = JSON.parse(read('docker/redis-rest/package.json'));
const lock = JSON.parse(read('docker/redis-rest/package-lock.json'));

describe('docker/Dockerfile.redis-rest supply chain', () => {
  it('installs only from the committed lockfile, with install scripts off', () => {
    const runs = instructions.filter((line) => line.startsWith('RUN '));
    const installs = runs.filter((line) => /\bnpm (?:install|i|add|ci)\b/.test(line));
    assert.equal(installs.length, 1, `expected exactly one npm install step, got: ${installs.join(' | ')}`);
    const [install] = installs;
    assert.match(install, /\bnpm ci\b/, 'the image must install with npm ci, never npm install');
    assert.match(install, /--ignore-scripts\b/, 'npm ci must run with --ignore-scripts');
    assert.match(install, /--omit=dev\b/);
    assert.doesNotMatch(dockerfile, /npm init\b/, 'a throwaway package.json means no lockfile');

    const copy = instructions.find((line) => /^COPY .*package-lock\.json/.test(line));
    assert.ok(copy, 'the committed lockfile must be copied into the image');
    assert.match(copy, /^COPY redis-rest\/package\.json redis-rest\/package-lock\.json \.\/$/);
    assert.ok(
      instructions.indexOf(copy) < instructions.indexOf(install),
      'the lockfile must be in place before npm ci runs',
    );
  });

  it('runs the proxy as the unprivileged node user', () => {
    const users = instructions.filter((line) => line.startsWith('USER '));
    assert.deepEqual(users, ['USER node'], 'the proxy must not run as root');
    const cmd = instructions.findIndex((line) => line.startsWith('CMD '));
    assert.ok(instructions.indexOf('USER node') < cmd, 'USER node must come before CMD');
  });

  it('pins redis to the exact version the proxy tests were verified against', () => {
    assert.deepEqual(manifest.dependencies, { redis: '4.7.1' });
    assert.deepEqual(lock.packages[''].dependencies, manifest.dependencies);
    assert.equal(lock.packages['node_modules/redis']?.version, '4.7.1');
  });

  it('locks every package to an npm registry tarball with an integrity hash', () => {
    const entries = Object.entries(lock.packages).filter(([path]) => path !== '');
    assert.ok(entries.length > 0);
    for (const [path, entry] of entries) {
      assert.match(entry.resolved ?? '', /^https:\/\/registry\.npmjs\.org\//, `${path} must resolve from registry.npmjs.org`);
      assert.match(entry.integrity ?? '', /^sha512-/, `${path} needs a sha512 integrity hash`);
    }
  });

  it('lets the non-root proxy keep binding port 80 under compose', () => {
    const compose = read('docker-compose.yml');
    const service = compose.match(/^ {2}redis-rest:\n([\s\S]*?)(?=^ {2}\S|^\S)/m)?.[1] ?? '';
    assert.match(service, /sysctls:\s*\n\s*net\.ipv4\.ip_unprivileged_port_start: 0\b/);
    assert.match(service, /- "127\.0\.0\.1:8079:80"/);
  });

  it('keeps the lockfile under Dependabot and the production dependency audit', () => {
    const dependabot = read('.github/dependabot.yml');
    assert.match(dependabot, /^\s+- "\/docker\/redis-rest"$/m);

    const audit = read('.github/workflows/security-audit.yml');
    assert.match(audit, /--lockfile "docker\/redis-rest\/package-lock\.json"/);
    assert.match(audit, /^\s+\/docker\/redis-rest\/package-lock\.json$/m, 'sparse checkout must include the lockfile');
    assert.match(audit, /^\s+\/docker\/redis-rest\/package\.json$/m, 'sparse checkout must include the manifest');
    assert.match(audit, /audit-status\/docker-redis-rest\.txt/);
    assert.match(audit, /AUDIT_NAMES: '[^']*\bdocker-redis-rest\b[^']*'/);
  });
});
