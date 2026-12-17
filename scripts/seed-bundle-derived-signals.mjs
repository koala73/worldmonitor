#!/usr/bin/env node
import { runBundle, MIN, HOUR } from './_bundle-runner.mjs';
import { CHINA_DECISION_SIGNALS_KEY } from './seed-china-decision-signals.mjs';

await runBundle('derived-signals', [
  { label: 'CII-Economic-Stress', script: 'seed-cii-economic-stress.mjs', seedMetaKey: 'intelligence:cii-economic-stress', canonicalKey: 'intelligence:cii-economic-stress:v1', intervalMs: HOUR, timeoutMs: 30_000 },
  { label: 'Correlation', script: 'seed-correlation.mjs', seedMetaKey: 'correlation:cards', canonicalKey: 'correlation:cards-bootstrap:v1', completionMetaKey: 'seed-completion:correlation:cards', intervalMs: 5 * MIN, timeoutMs: 60_000 },
  { label: 'Market-Alert-Ledger', script: 'seed-market-alert-ledger.mjs', seedMetaKey: 'correlation:market-alerts', canonicalKey: 'correlation:market-alerts:ledger:v1', completionMetaKey: 'seed-completion:correlation:market-alerts', intervalMs: 5 * MIN, timeoutMs: 90_000 },
  { label: 'Intelligence-Findings', script: 'seed-intelligence-findings.mjs', seedMetaKey: 'correlation:findings', canonicalKey: 'correlation:findings:v1', completionMetaKey: 'seed-completion:correlation:findings', intervalMs: 5 * MIN, timeoutMs: 90_000 },
  { label: 'Cross-Source-Signals', script: 'seed-cross-source-signals.mjs', seedMetaKey: 'intelligence:cross-source-signals', canonicalKey: 'intelligence:cross-source-signals:v1', completionMetaKey: 'seed-completion:intelligence:cross-source-signals', intervalMs: 15 * MIN, timeoutMs: 120_000 },
  { label: 'Grid-Disruption-Clock', script: 'seed-grid-disruption-clock.mjs', seedMetaKey: 'infra:grid-disruption-clock', canonicalKey: 'infra:grid-disruption-clock:v1', completionMetaKey: 'seed-completion:infra:grid-disruption-clock', intervalMs: 10 * MIN, timeoutMs: 60_000 },
  // Gate on the completion marker written only after the canonical archive,
  // compact bootstrap projection, and per-source health records all succeed.
  // A partial cohort therefore retries on the next bundle tick.
  // any-of: the adapter resolves JAPAN_MOD_PROXY_URL || PROXY_URL, so gating on
  // the source-specific name alone would hard-fail this section in an
  // environment where only the shared exit is configured -- even though the
  // seeder would have run with no degradation.
  // Nix Node defaults to OpenSSL's older CA store, which lacks MND's public
  // TWCA CYBER root. Select Node's bundled Mozilla roots for this child only;
  // this covers native fetch and CONNECT TLS and preserves NODE_EXTRA_CA_CERTS.
  { label: 'Cross-Strait-Activity', script: 'seed-cross-strait-activity.mjs', useBundledCa: true, seedMetaKey: 'military:cross-strait-activity:complete', sourceRetryMetaKey: 'seed-meta:military:cross-strait-activity:taiwan-mnd', sourceRetryDelayMs: 30 * MIN, intervalMs: 3 * HOUR, timeoutMs: 300_000, requiredEnv: [['JAPAN_MOD_PROXY_URL', 'PROXY_URL']] },
  { label: 'China-Decision-Signals', script: 'seed-china-decision-signals.mjs', seedMetaKey: 'intelligence:china-decision-signals', canonicalKey: CHINA_DECISION_SIGNALS_KEY, completionMetaKey: 'seed-completion:intelligence:china-decision-signals', intervalMs: 15 * MIN, timeoutMs: 90_000 },
  { label: 'Regional-Snapshots', script: 'seed-regional-snapshots.mjs', seedMetaKey: 'intelligence:regional-snapshots', intervalMs: 6 * HOUR, timeoutMs: 180_000 },
  { label: 'Tension-Evidence', script: 'seed-tension-evidence.mjs', seedMetaKey: 'intelligence:tension-evidence', canonicalKey: 'intelligence:tension-evidence:v1', completionMetaKey: 'seed-completion:intelligence:tension-evidence', intervalMs: 15 * MIN, timeoutMs: 60_000 },
  { label: 'Cyber-Incidents', script: 'seed-cyber-incidents.mjs', seedMetaKey: 'cyber:incidents', canonicalKey: 'cyber:incidents:v1', completionMetaKey: 'seed-completion:cyber:incidents', intervalMs: 30 * MIN, timeoutMs: 150_000, requiredEnv: ['OPENROUTER_API_KEY'] },
  { label: 'EU-Public-Safety-Reports', script: 'seed-eu-public-safety-reports.mjs', seedMetaKey: 'news:eu-public-safety-reports', canonicalKey: 'news:report-retention:v1:last-run', completionMetaKey: 'seed-completion:news:eu-public-safety-reports', intervalMs: 30 * MIN, timeoutMs: 90_000 },
], {
  // Limit section admission to the configured budget. Defer sections whose full
  // timeout plus SIGTERM/SIGKILL grace cannot fit, preserving completed work.
  maxBundleMs: 570_000,
});
