import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runFranceShadow } from '../scripts/seed-public-safety-incidents.mjs';
import { shadowTrial } from '../scripts/lib/france-jev-shadow.mjs';
import { readFranceShadow } from '../scripts/report-france-jev-shadow.mjs';

const cli = process.env.REDIS_CLI_BIN || 'redis-cli';
const server = process.env.REDIS_SERVER_BIN || 'redis-server';
const available = [cli, server].every(bin => spawnSync(bin, ['--version']).status === 0);

test('real Redis enforces Jev shadow reservations, replay, trial limits and expiry', {
  skip: !available && 'redis-server and redis-cli required',
}, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jev-'));
  const socket = join(dir, 'r.sock');
  t.after(() => {
    spawnSync(cli, ['-s', socket, 'SHUTDOWN', 'NOSAVE']);
    rmSync(dir, { recursive: true, force: true });
  });
  execFileSync(server, ['--port', '0', '--unixsocket', socket, '--dir', dir, '--save', '',
    '--appendonly', 'no', '--daemonize', 'yes', '--pidfile', join(dir, 'pid'), '--logfile', join(dir, 'log')]);
  const redis = (...args) => JSON.parse(execFileSync(cli, ['-s', socket, '--json', ...args.map(String)], { encoding: 'utf8' }));
  for (let i = 0; i < 50 && spawnSync(cli, ['-s', socket, 'PING']).status !== 0; i++) await delay(50);
  assert.equal(redis('PING'), 'PONG');

  const now = Date.now();
  const start = new Date(now).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const trial = shadowTrial(start);
  const paired = shadowTrial(start, start);
  assert.equal(paired.key, trial.key);
  assert.equal(paired.end, trial.end);
  assert.equal(shadowTrial(start, '2026-01-01T00:00:00Z').gemini, false);
  const reports = Array.from({ length: 60 }, (_, i) => ({
    reportId: String(i), url: 'https://example.org/' + i, title: 'Article ' + i, language: 'fr', source: 'Ouest-France', ingestedAt: now,
  }));
  const calls = [];
  const geminiCalls = [];
  const run = (config = trial, overrides = {}) => runFranceShadow({
    trial: config, reports, redis, apiKey: 'test', now: () => now,
    results: reports.map(() => ({ classified: { inclusion: { included: false } } })),
    fetchFn: async (_url, init) => {
      const { model, state } = JSON.parse(init.body);
      (model === 'google/gemini-decision-2' ? geminiCalls : calls).push(state);
      return Response.json({ answers: { incident: { choice: 'none' } } });
    },
    ...overrides,
  });

  // Both calls reserve before either worker saves. Pending inputs must already count.
  const first = run();
  assert.equal(redis('HLEN', trial.key), 48);
  assert.equal(redis('PEXPIRETIME', trial.key), trial.end + 86_400_000);
  const second = run(paired);
  assert.equal(redis('HLEN', trial.key), 60);
  assert.deepEqual(await Promise.all([first, second]), [
    { reserved: 48, completed: 48 }, { reserved: 12, completed: 12 },
  ]);
  await run(paired);
  assert.equal(geminiCalls.length, 12);
  assert.equal(new Set(geminiCalls).size, 12);
  assert.equal((await readFranceShadow(redis, trial)).paired.exact, 12);
  assert.equal(calls.length, 60);
  assert.equal(new Set(calls).size, 60);
  assert.equal((await readFranceShadow(redis, trial)).exact, 60);
  assert.equal(redis('PEXPIRETIME', trial.key), trial.end + 86_400_000);

  // Leave one slot. Two same-ID corrections compete for it, then replay at capacity.
  redis('EVAL', "for i=1,3939 do redis.call('HSET',KEYS[1],i,'pending') end return 1", 1, trial.key);
  reports[0].title = 'Correction A';
  reports[1].title = 'Correction B';
  assert.deepEqual(await run(paired), { reserved: 1, completed: 1 });
  await run(paired);
  assert.equal(geminiCalls.length, 13);
  assert.equal(calls.length, 61);
  assert.match(calls.at(-1), /^Correction /);
  assert.equal(redis('HLEN', trial.key), 4000);
  assert.equal(redis('PEXPIRETIME', trial.key), trial.end + 86_400_000);

  const extended = shadowTrial(start, start, start);
  assert.deepEqual(shadowTrial(start, start, '2026-01-01T00:00:00Z'), paired);
  assert.equal(extended.key, trial.key);
  assert.equal(extended.end, trial.start + 14 * 86_400_000);
  // A replay cannot consume the extension. Only the other correction is new.
  assert.deepEqual(await run(extended), { reserved: 1, completed: 1 });
  assert.equal(redis('HLEN', trial.key), 4001);
  assert.equal(redis('PEXPIRETIME', trial.key), extended.end + 86_400_000);
  redis('EVAL', "for i=4002,9999 do redis.call('HSET',KEYS[1],i,'pending') end return 1", 1, trial.key);
  const secondWeek = { now: () => trial.end, reports: reports.map(r => ({ ...r, ingestedAt: trial.end, title: 'Late ' + r.title })) };
  assert.deepEqual(await run(extended, secondWeek), { reserved: 1, completed: 1 });
  await run(extended, secondWeek);
  assert.equal(redis('HLEN', trial.key), 10_000);
  assert.equal((await readFranceShadow(redis, extended)).reserved, 10_000);
  assert.equal(geminiCalls.length, 15);
  redis('PEXPIRE', trial.key, 0);
  await run(extended, secondWeek);
  assert.equal(redis('EXISTS', trial.key), 0);
  assert.equal(geminiCalls.length, 15);

  // Clearing the extension below 4,000 still allows new default reservations.
  await run(trial, { reports: reports.slice(0, 1) });
  await run(extended, { reports: reports.slice(1, 2) });
  await run(trial, { reports: reports.slice(2, 3) });
  assert.equal(redis('HLEN', trial.key), 3);
  assert.equal(redis('PEXPIRETIME', trial.key), extended.end + 86_400_000);
  redis('PEXPIRE', trial.key, 0);

  // Force expiry between reservation and save. A late result cannot recreate the hash.
  reports.length = 1;
  const late = run();
  assert.equal(redis('HLEN', trial.key), 1);
  redis('PEXPIRE', trial.key, 0);
  await late;
  assert.equal(calls.length, 67);
  assert.equal(redis('EXISTS', trial.key), 0);

  // Hold one response open and read the durable result before releasing it.
  for (const slow of ['google/gemini-decision-2', 'typesafe/jev-1.14']) {
    const release = Promise.withResolvers();
    const written = Promise.withResolvers();
    const worker = run(paired, {
      redis: (...args) => {
        const result = redis(...args);
        if (args[0] === 'EVAL' && result === 1) written.resolve(args);
        return result;
      },
      fetchFn: async (_url, init) => {
        if (JSON.parse(init.body).model === slow) await release.promise;
        return Response.json({ answers: { incident: { choice: 'none' } }, usage: { cost: 0.01 } });
      },
    });
    const partialWrite = await written.promise;
    const partial = await readFranceShadow(redis, trial);
    const jevFirst = slow.startsWith('google/');
    assert.equal(partial.pending, jevFirst ? 0 : 1);
    assert.equal(partial.gemini.pending, jevFirst ? 1 : 0);
    assert.equal(partial.reportedUsd, jevFirst ? 0.01 : 0);
    assert.equal(partial.gemini.reportedUsd, jevFirst ? 0 : 0.01);
    assert.equal(partial.paired.compared, 0);
    assert.deepEqual(partial.disagreements, []);
    assert.equal(await run(paired), undefined);
    release.resolve();
    assert.deepEqual(await worker, { reserved: 1, completed: 1 });
    assert.equal(redis(...partialWrite), 0);
    const full = await readFranceShadow(redis, trial);
    assert.equal(full.paired.exact, 1);
    assert.equal(full.reportedUsd + full.gemini.reportedUsd, 0.02);
    redis('PEXPIRE', trial.key, 0);
  }
});
