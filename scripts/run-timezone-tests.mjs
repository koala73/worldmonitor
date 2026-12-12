import { spawnSync } from 'node:child_process';

for (const timezone of ['Asia/Kolkata', 'America/Los_Angeles']) {
  for (const suite of ['test:data', 'test:dom']) {
    console.log(`\nRunning ${suite} with TZ=${timezone}`);
    const result = spawnSync(process.execPath, [process.env.npm_execpath, 'run', suite], {
      env: { ...process.env, TZ: timezone },
      stdio: 'inherit',
    });
    if (result.error) console.error(result.error);
    if (result.status !== 0) process.exitCode = 1;
  }
}
