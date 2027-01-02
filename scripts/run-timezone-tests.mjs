import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function resolveNpmInvocation(
  suite,
  env = process.env,
  execPath = process.execPath,
  platform = process.platform,
) {
  const npmExecPath = env.npm_execpath;
  if (typeof npmExecPath === 'string' && /\.[cm]?js$/i.test(npmExecPath)) {
    return { command: execPath, args: [npmExecPath, 'run', suite], shell: false };
  }
  return {
    command: platform === 'win32' ? 'npm.cmd' : 'npm',
    args: ['run', suite],
    shell: platform === 'win32',
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const timezone of ['Asia/Kolkata', 'America/Los_Angeles']) {
    for (const suite of ['test:data', 'test:dom']) {
      console.log(`\nRunning ${suite} with TZ=${timezone}`);
      const { command, args, shell } = resolveNpmInvocation(suite);
      const result = spawnSync(command, args, {
        env: { ...process.env, TZ: timezone, WM_FULL_TESTS: '1' },
        stdio: 'inherit',
        shell,
      });
      if (result.error) console.error(result.error);
      if (result.status !== 0) process.exitCode = 1;
    }
  }
}
