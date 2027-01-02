#!/usr/bin/env node
// Runs first in `pretest:data`. CI runs every data test on each push, and a
// local full run took 21 minutes on a busy laptop (#13293), so it must be asked
// for. An environment variable, because npm passes no arguments to a pre script.
if (process.env.CI !== 'true' && process.env.WM_FULL_TESTS !== '1') {
  console.error(`test:data runs every data test, and CI already does that on each push.
  Tests nearest your change:     npm run test:related
  One file:                     node scripts/run-data-tests.mjs tests/<name>.test.mjs
  The full suite anyway:        WM_FULL_TESTS=1 npm run test:data`);
  process.exitCode = 1;
}
