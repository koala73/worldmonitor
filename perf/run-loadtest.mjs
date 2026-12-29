#!/usr/bin/env node
/**
 * Orchestrator for running the k6 load test (+ optional concurrent contract lock)
 * against a freshly built local production API server + mock backend.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startPerfApiServer } from './api-server.mjs';
import { runContractLock } from './contract-lock.mjs';
import { PERF_SESSION_SECRET, USER_A_KEY, USER_B_KEY } from './fixtures.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const resultsDir = resolve(__dirname, 'results');

async function mintSessionToken() {
  process.env.WM_SESSION_SECRET = PERF_SESSION_SECRET;
  const { issueSessionToken } = await import('../api/_session.js');
  const { token } = await issueSessionToken();
  return token;
}

export async function runLoadtest({
  label = 'run',
  rate = Number(process.env.PERF_RATE ?? 40),
  duration = process.env.PERF_DURATION ?? '15s',
  redisDelayMs = Number(process.env.PERF_REDIS_DELAY_MS ?? 10),
  convexDelayMs = Number(process.env.PERF_CONVEX_DELAY_MS ?? 25),
  rebuild = true,
  verifyContractUnderLoad = false,
} = {}) {
  mkdirSync(resultsDir, { recursive: true });
  const srv = await startPerfApiServer({ port: 0, redisDelayMs, convexDelayMs, rebuild, quiet: false });
  const pathsFile = resolve(resultsDir, 'paths.json');
  const summaryOut = resolve(resultsDir, `${label}.json`);
  writeFileSync(pathsFile, JSON.stringify(srv.backend.fixtures.endpointPaths));

  try {
    const sessionToken = await mintSessionToken();

    // Warmup 1s so JIT & V8 inline caches settle before measurement
    await fetch(`${srv.apiUrl}/api/intelligence/v1/get-pizzint-status?include_gdelt=false`, {
      headers: { 'X-WorldMonitor-Key': sessionToken, Origin: 'https://www.worldmonitor.app' },
      signal: AbortSignal.timeout(10_000),
    });
    await fetch(`${srv.backendUrl}/__reset-stats`, { method: 'POST', signal: AbortSignal.timeout(5_000) });
    await fetch(`${srv.backendUrl}/__reset-ephemeral`, { method: 'POST', signal: AbortSignal.timeout(5_000) });

    const k6Proc = spawn(
      'k6',
      ['run', '--quiet', resolve(__dirname, 'loadtest.k6.js')],
      {
        env: {
          ...process.env,
          BASE_URL: srv.apiUrl,
          SESSION_TOKEN: sessionToken,
          USER_A_KEY,
          USER_B_KEY,
          PATHS_JSON: pathsFile,
          RATE: String(rate),
          DURATION: duration,
          SUMMARY_OUT: summaryOut,
        },
        stdio: 'inherit',
      },
    );

    let contractUnderLoadPromise = null;
    if (verifyContractUnderLoad) {
      contractUnderLoadPromise = (async () => {
        await new Promise((r) => setTimeout(r, 2000));
        return runContractLock({
          mode: 'verify',
          apiUrl: srv.apiUrl,
          endpointPaths: srv.backend.fixtures.endpointPaths,
          anchorMs: srv.backend.fixtures.anchorMs,
          concurrent: true,
          rebuild: false,
        });
      })();
    }

    const exitCode = await new Promise((resolveExit) => k6Proc.on('close', resolveExit));
    const contractRes = contractUnderLoadPromise ? await contractUnderLoadPromise : { ok: true };
    const backendStats = await (await fetch(`${srv.backendUrl}/__stats`, { signal: AbortSignal.timeout(5_000) })).json();
    const summary = JSON.parse(readFileSync(summaryOut, 'utf8'));
    summary.backendStats = backendStats;
    writeFileSync(summaryOut, JSON.stringify(summary, null, 2) + '\n');

    console.log(
      `[perf:backend] redisHttpCalls=${backendStats.redisHttpCalls} redisCommands=${backendStats.redisCommands} redisMB=${(backendStats.redisBytesOut / 1048576).toFixed(1)} convexCalls=${backendStats.convexCalls}`,
    );

    if (exitCode !== 0) {
      throw new Error(`k6 exited with code ${exitCode}`);
    }
    if (!contractRes.ok) {
      throw new Error('Contract lock failed under load!');
    }
    return summary;
  } finally {
    await srv.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const labelIdx = args.indexOf('--label');
  const label = labelIdx >= 0 ? args[labelIdx + 1] : 'run';
  const rateIdx = args.indexOf('--rate');
  const rate = rateIdx >= 0 ? Number(args[rateIdx + 1]) : undefined;
  const durIdx = args.indexOf('--duration');
  const duration = durIdx >= 0 ? args[durIdx + 1] : undefined;
  const noRebuild = args.includes('--no-rebuild');
  const withContract = args.includes('--verify-contract');
  await runLoadtest({
    label,
    ...(rate ? { rate } : {}),
    ...(duration ? { duration } : {}),
    rebuild: !noRebuild,
    verifyContractUnderLoad: withContract,
  });
}
