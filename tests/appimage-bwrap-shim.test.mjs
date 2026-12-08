// The AppImage's WebKitGTK has every "/usr" string rewritten to "././", so the
// bubblewrap arguments it builds bind the bundle over the sandbox's /lib and
// never bind the host /usr. scripts/appimage-bwrap-shim.sh ships as the
// AppImage's usr/bin/bwrap and turns those paths back into absolute ones
// before it runs the host bwrap (#12229). These run the shim against a stub
// host bwrap that records what it received.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SHIM = join(root, 'scripts/appimage-bwrap-shim.sh');

// Stub host bwrap: records its argv, the NUL-separated contents of its
// --args descriptor, and whatever descriptor 4 carries.
const STUB_BWRAP = `#!/usr/bin/env bash
printf '%s\\n' "$@" > "$STUB_OUT/argv"
if [ "$1" = --args ]; then tr '\\0' '\\n' < "/dev/fd/$2" > "$STUB_OUT/args"; fi
cat /dev/fd/4 > "$STUB_OUT/fd4" 2>/dev/null || true
`;

function setup() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wm-bwrap-shim-')));
  const stub = join(dir, 'host-bwrap');
  writeFileSync(stub, STUB_BWRAP);
  chmodSync(stub, 0o755);
  const source = readFileSync(SHIM, 'utf8');
  assert.match(source, /^HOST_BWRAP=\/usr\/bin\/bwrap$/m, 'the shim must run the host bwrap at /usr/bin/bwrap');
  const shim = join(dir, 'bwrap');
  writeFileSync(shim, source.replace(/^HOST_BWRAP=\/usr\/bin\/bwrap$/m, `HOST_BWRAP=${stub}`));
  chmodSync(shim, 0o755);
  // WebKit runs ././/bin/bwrap from the AppImage's usr directory.
  const usr = join(dir, 'mount', 'usr');
  mkdirSync(join(usr, 'bin'), { recursive: true });
  const out = join(dir, 'out');
  mkdirSync(out);
  return { dir, shim, usr, out };
}

function runShim({ shim, usr, out, dir }, argv, bwrapArgs, extra = 'inherited descriptor') {
  const argsFile = join(dir, 'args.bin');
  writeFileSync(argsFile, bwrapArgs ? bwrapArgs.map((a) => `${a}\0`).join('') : '');
  const extraFile = join(dir, 'extra.txt');
  writeFileSync(extraFile, extra);
  const argsFd = openSync(argsFile, 'r');
  const extraFd = openSync(extraFile, 'r');
  try {
    const result = spawnSync(shim, argv, {
      cwd: usr,
      env: { ...process.env, STUB_OUT: out },
      stdio: ['ignore', 'pipe', 'pipe', argsFd, extraFd],
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, `shim failed: ${result.stderr}`);
  } finally {
    closeSync(argsFd);
    closeSync(extraFd);
  }
  const read = (name) => {
    try {
      return readFileSync(join(out, name), 'utf8').split('\n').slice(0, -1);
    } catch {
      return null;
    }
  };
  return { argv: read('argv'), args: read('args'), fd4: readFileSync(join(out, 'fd4'), 'utf8') };
}

describe('AppImage bwrap shim', () => {
  it('turns ././ bind paths into bundle paths and also binds the host /usr path they replaced', () => {
    const ctx = setup();
    const { args } = runShim(
      ctx,
      ['--args', '3', '--', '././/lib/aarch64-linux-gnu/webkit2gtk-4.1/WebKitWebProcess', '4', '18'],
      [
        '--ro-bind', '/etc', '/etc',
        '--ro-bind-try', '/lib', '/lib',
        '--ro-bind-try', '././/lib', '././/lib',
        '--ro-bind', '././/bin/xdg-dbus-proxy', '././/bin/xdg-dbus-proxy',
        '--bind-try', '/home/u/.cache', '/home/u/.cache',
        '--setenv', 'LD_LIBRARY_PATH', '/tmp/.mount_x/usr/lib/',
        '--ro-bind-try', 'fonts', 'fonts',
        '--seccomp', '22',
      ],
    );
    assert.deepEqual(args, [
      '--ro-bind', '/etc', '/etc',
      '--ro-bind-try', '/lib', '/lib',
      '--ro-bind-try', `${ctx.usr}/lib`, `${ctx.usr}/lib`,
      '--ro-bind-try', '/usr/lib', '/usr/lib',
      '--ro-bind', `${ctx.usr}/bin/xdg-dbus-proxy`, `${ctx.usr}/bin/xdg-dbus-proxy`,
      '--ro-bind-try', '/usr/bin/xdg-dbus-proxy', '/usr/bin/xdg-dbus-proxy',
      '--bind-try', '/home/u/.cache', '/home/u/.cache',
      '--setenv', 'LD_LIBRARY_PATH', '/tmp/.mount_x/usr/lib/',
      '--ro-bind-try', 'fonts', 'fonts',
      '--seccomp', '22',
    ]);
  });

  it('runs the bundle executable by absolute path, reusing the --args descriptor number', () => {
    const ctx = setup();
    const { argv } = runShim(
      ctx,
      ['--args', '3', '--', '././/lib/aarch64-linux-gnu/webkit2gtk-4.1/WebKitWebProcess', '4', '18'],
      ['--unshare-pid'],
    );
    assert.deepEqual(argv, [
      '--args', '3', '--',
      `${ctx.usr}/lib/aarch64-linux-gnu/webkit2gtk-4.1/WebKitWebProcess`, '4', '18',
    ]);
  });

  it('leaves the other descriptors WebKit passes (seccomp, info, flatpak-info) open', () => {
    const ctx = setup();
    const { fd4 } = runShim(ctx, ['--args', '3', '--', '/bin/true'], ['--unshare-pid'], 'seccomp program');
    assert.equal(fd4, 'seccomp program');
  });

  it('passes a direct invocation, such as the startup probe, through unchanged', () => {
    const ctx = setup();
    const probe = ['--ro-bind', '/', '/', '--unshare-all', '--die-with-parent', '--', 'true'];
    const { argv, args } = runShim(ctx, probe, null);
    assert.deepEqual(argv, probe);
    assert.equal(args, null);
  });
});
