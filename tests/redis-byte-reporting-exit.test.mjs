import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const telemetry = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'lib', 'llm-telemetry.cjs');

// A seeder that ends with process.exit() skips beforeExit and cannot wait for
// a delivery, so the totals must still reach the service log.
test('a process that exits explicitly still logs its Redis byte totals', async () => {
  const server = createServer((_req, res) => res.end('{"result":"0123456789"}'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const script = `
    const { startRedisByteReporting } = require(${JSON.stringify(telemetry)});
    startRedisByteReporting('exit-probe');
    fetch(${JSON.stringify(base)}, { method: 'POST', body: '["GET","conflict:ucdp-events:v1"]' })
      .then((r) => r.text())
      .then(() => process.exit(0));
  `;
  try {
    const { stdout } = await promisify(execFile)(process.execPath, ['-e', script], {
      env: { PATH: process.env.PATH, UPSTASH_REDIS_REST_URL: base, RAILWAY_ENVIRONMENT_NAME: 'production' },
    });
    assert.match(stdout, /\[redis-bytes\] service=exit-probe sent=33 received=23 top: GET conflict:ucdp-events:v1=56 deployment_env=production/);
  } finally {
    server.close();
  }
});
