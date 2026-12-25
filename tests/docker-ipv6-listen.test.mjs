import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { createTempDir, removeTempDir } from './helpers/temp-dir.mjs';

const root = resolve(import.meta.dirname, '..');
const read = (path) => readFileSync(join(root, path), 'utf8');

for (const { entrypoint, template, port } of [
  { entrypoint: 'docker/entrypoint.sh', template: 'docker/nginx.conf', port: 8080 },
  { entrypoint: 'docker/docker-entrypoint.sh', template: 'docker/nginx.conf.template', port: 80 },
]) {
  test(`${entrypoint} adds the IPv6 listener only when the kernel offers IPv6`, () => {
    const script = read(entrypoint);
    // Run the shipped lines; only the kernel's IPv6 marker path changes.
    const block = script.match(/^NGINX_IPV6_LISTEN=""\n[\s\S]*?^export NGINX_IPV6_LISTEN$/m)?.[0];
    assert.ok(block?.includes('/proc/net/if_inet6'), 'entrypoint must check for kernel IPv6 support');

    const dir = createTempDir('worldmonitor-ipv6-listen-');
    try {
      writeFileSync(join(dir, 'present'), '');
      const listenerWhen = (marker) => {
        const result = spawnSync('sh', ['-ec', `${block.replace('/proc/net/if_inet6', marker)}\nprintf %s "$NGINX_IPV6_LISTEN"`], {
          cwd: dir,
          encoding: 'utf8',
        });
        assert.equal(result.status, 0, result.stderr);
        return result.stdout;
      };
      assert.equal(listenerWhen('./present'), `listen [::]:${port};`);
      assert.equal(listenerWhen('./missing'), '');
    } finally {
      removeTempDir(dir);
    }

    assert.match(script, /^envsubst '[^']*\$\{?NGINX_IPV6_LISTEN\}?[^']*' </m, 'envsubst must fill in the listener');
    const server = read(template).split('  server {')[1];
    assert.match(server, new RegExp(`^\\s*listen ${port};\\n(?:\\s*#.*\\n)*\\s*\\$\\{NGINX_IPV6_LISTEN\\}\\n`));
  });
}
