#!/usr/bin/env node
// Uphill field metrics: p75 Core Web Vitals that real Chrome users saw.
//
// Source is the CrUX API, the full distribution over a trailing 28-day window.
// docs/perf/reading-field-web-vitals.md names it as the p75 to quote; the
// Sentry web-vital events are good-trimmed and must never be percentiled.
// These values describe production, not the checked-out revision, so
// `uphill --compare` shows the same numbers on both sides and `uphill blame`
// cannot attribute them to a commit.

import { appendFileSync } from 'node:fs';
import { loadEnvFile } from '../../../scripts/_env-file.mjs';

const ORIGIN = 'https://www.worldmonitor.app';
// The pages users land on: the product, the marketing home, and the paid funnel.
const PAGES = ['/dashboard', '/', '/pro'];
const FORM_FACTORS = { phone: 'PHONE', desktop: 'DESKTOP' };
const METRICS = {
  largest_contentful_paint: { name: 'lcp', unit: 'ms' },
  interaction_to_next_paint: { name: 'inp', unit: 'ms' },
  cumulative_layout_shift: { name: 'cls', unit: '' },
  experimental_time_to_first_byte: { name: 'ttfb', unit: 'ms' },
};

const out = process.env.UPHILL_METRICS;
if (!out) {
  console.error('field: UPHILL_METRICS is not set; run this through `npx uphill`.');
  process.exit(2);
}

loadEnvFile(import.meta.url, { only: ['GOOGLE_API_KEY'] });
const key = process.env.GOOGLE_API_KEY;
if (!key) {
  console.error('field: GOOGLE_API_KEY is not set (env or .env.local; WM_SEED_ENV_FILE points elsewhere).');
  process.exit(2);
}

async function queryRecord(url, formFactor) {
  const res = await fetch(`https://chromeuxreport.googleapis.com/v1/records:queryRecord?key=${key}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'worldmonitor-uphill/1' },
    body: JSON.stringify({ url, formFactor, metrics: Object.keys(METRICS) }),
    signal: AbortSignal.timeout(15_000),
  });
  // 404 is CrUX's answer for a page without enough traffic in the window.
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`CrUX ${res.status} for ${formFactor} ${url}: ${(await res.text()).slice(0, 200)}`);
  return (await res.json()).record.metrics;
}

const lines = [];
for (const [subject, formFactor] of Object.entries(FORM_FACTORS)) {
  for (const page of PAGES) {
    const record = await queryRecord(`${ORIGIN}${page}`, formFactor);
    // A metric cannot mix times with `skip`, so a page CrUX has no value for
    // writes no timing line. The coverage check keeps that gap visible and scored.
    const missing = Object.keys(METRICS).filter((cruxName) => record?.[cruxName]?.percentiles?.p75 == null);
    lines.push(missing.length === 0
      ? `${subject}: coverage ${page} pass`
      : `${subject}: coverage ${page} fail note "no CrUX p75 in the 28-day window for ${missing.join(', ')}"`);
    for (const [cruxName, { name, unit }] of Object.entries(METRICS)) {
      const p75 = record?.[cruxName]?.percentiles?.p75;
      if (p75 != null) lines.push(`${subject}: ${name} ${page} ${Number(p75)}${unit}`);
    }
  }
}

appendFileSync(out, `${lines.join('\n')}\n`);
