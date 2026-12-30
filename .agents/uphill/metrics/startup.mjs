#!/usr/bin/env node
// Uphill startup metrics: deterministic local Playwright boot probe against dist/.
//
// Closes the 24-hour DebugBear / 28-day CrUX feedback loop with a fast local
// measurement of what `/dashboard.html` actually downloads and renders on boot:
// total JS bytes loaded (including post-boot lazy chunks fired during startup),
// gzipped JS transfer bytes, initial `/api/*` request count, DOM node count,
// CLS, and zero-error boot health across desktop (1440x900) and mobile (390x844).

import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { chromium } from '@playwright/test';

const out = process.env.UPHILL_METRICS;
if (!out) {
  console.error('startup: UPHILL_METRICS is not set; run this through `npx uphill`.');
  process.exit(2);
}

const DIST_DIR = path.resolve(process.cwd(), 'dist');

function ensureDistBuilt() {
  if (existsSync(path.join(DIST_DIR, 'dashboard.html'))) return;
  const candidates = ['.', 'pro-test']
    .flatMap((dir) => ['.env', '.env.local', '.env.production', '.env.production.local'].map((name) => path.join(dir, name)))
    .filter((file) => existsSync(file));
  const tracked = new Set(
    candidates.length === 0
      ? []
      : execFileSync('git', ['ls-files', '--', ...candidates], { encoding: 'utf8' }).split('\n').filter(Boolean),
  );
  const envFiles = candidates.filter((file) => !tracked.has(file));
  if (envFiles.length > 0) {
    console.error(
      `startup: ${envFiles.join(', ')} present. The fallback Vite build would not match CI. ` +
        'Run from an env-clean checkout or pre-build dist/dashboard.html.',
    );
    process.exit(2);
  }
  const buildEnv = { ...process.env };
  for (const name of Object.keys(buildEnv)) {
    if (name.startsWith('VITE_')) delete buildEnv[name];
  }
  delete buildEnv.SENTRY_AUTH_TOKEN;
  delete buildEnv.WM_EMIT_SOURCEMAPS;
  delete buildEnv.VERCEL_ENV;
  execFileSync('./node_modules/.bin/vite', ['build'], {
    stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...buildEnv, VITE_VARIANT: 'full' },
  });
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
};

function startStaticServer() {
  return new Promise((resolve, reject) => {
    const distPrefix = `${DIST_DIR}${path.sep}`;
    const server = createServer((req, res) => {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      let pathname;
      try {
        pathname = decodeURIComponent(reqUrl.pathname);
      } catch {
        res.writeHead(400);
        res.end('Bad request');
        return;
      }
      if (pathname === '/' || pathname === '/dashboard') pathname = '/dashboard.html';
      const filePath = path.resolve(DIST_DIR, `.${pathname}`);
      if (
        (filePath !== DIST_DIR && !filePath.startsWith(distPrefix))
        || !existsSync(filePath)
        || statSync(filePath).isDirectory()
      ) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
      res.end(readFileSync(filePath));
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
  });
}

ensureDistBuilt();
const { server, port } = await startStaticServer();
const origin = `http://127.0.0.1:${port}`;

const PROFILES = [
  { subject: 'desktop', viewport: { width: 1440, height: 900 }, isMobile: false },
  { subject: 'mobile', viewport: { width: 390, height: 844 }, isMobile: true },
];

const lines = [];
let browser;
try {
  browser = await chromium.launch({ headless: true });
  for (const profile of PROFILES) {
    const context = await browser.newContext({
      viewport: profile.viewport,
      isMobile: profile.isMobile,
      hasTouch: profile.isMobile,
    });
    const page = await context.newPage();

    const pageErrors = [];
    const failedAssets = [];
    const loadedJsPaths = new Set();
    let apiRequestCount = 0;

    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.addInitScript(() => {
      window.__uphillCls = 0;
      try {
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (!entry.hadRecentInput) window.__uphillCls += entry.value;
          }
        }).observe({ type: 'layout-shift', buffered: true });
      } catch {
        // PerformanceObserver unavailable
      }
    });

    await page.route('**/*', (route) => {
      const url = route.request().url();
      let parsed;
      try { parsed = new URL(url); } catch { return route.abort(); }
      if (parsed.pathname.startsWith('/api/')) {
        apiRequestCount += 1;
        const body = parsed.pathname === '/api/bootstrap'
          ? { data: {}, timestamps: {}, missing: [] }
          : { ok: true, data: {}, categories: {}, items: [] };
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(body),
        });
      }
      if (url.startsWith(origin) || url.startsWith('data:') || url.startsWith('blob:')) {
        return route.continue();
      }
      return route.abort();
    });

    page.on('response', (res) => {
      const url = res.url();
      if (!url.startsWith(origin)) return;
      const pathname = new URL(url).pathname;
      if (pathname.startsWith('/assets/')) {
        if (res.status() >= 400) {
          failedAssets.push(`${res.status()} ${pathname}`);
        } else if (pathname.endsWith('.js')) {
          loadedJsPaths.add(pathname);
        }
      }
    });

    await page.goto(`${origin}/dashboard.html`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.waitForFunction(
      () => document.querySelector('.header') !== null && document.querySelectorAll('[data-panel]').length > 0,
      null,
      { timeout: 25_000 },
    );
    // Allow immediate post-paint micro-chunks (e.g. map/panel hydration triggers) to request.
    await page.waitForTimeout(1500);

    const { domNodes, cls } = await page.evaluate(() => ({
      domNodes: document.getElementsByTagName('*').length,
      cls: Number((window.__uphillCls || 0).toFixed(4)),
    }));

    let rawBytes = 0;
    let gzipBytes = 0;
    for (const pathname of loadedJsPaths) {
      const filePath = path.resolve(DIST_DIR, `.${pathname}`);
      if (existsSync(filePath)) {
        const buf = readFileSync(filePath);
        rawBytes += buf.length;
        gzipBytes += gzipSync(buf, { level: 9 }).length;
      }
    }

    lines.push(`${profile.subject}: loaded-script-bytes ${rawBytes}B`);
    lines.push(`${profile.subject}: loaded-script-gzip ${gzipBytes}B`);
    lines.push(`${profile.subject}: startup-requests ${apiRequestCount}`);
    lines.push(`${profile.subject}: dom-nodes ${domNodes}`);
    lines.push(`${profile.subject}: cls ${cls}`);
    const problems = [
      ...pageErrors.map((msg) => `pageerror: ${msg}`),
      ...failedAssets.map((msg) => `asset: ${msg}`),
    ];
    if (problems.length === 0) {
      lines.push(`${profile.subject}: boot-health pass`);
    } else {
      const note = problems
        .slice(0, 3)
        .join('; ')
        .replace(/[\r\n]+/g, ' ')
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .slice(0, 240);
      lines.push(`${profile.subject}: boot-health fail note "${note}"`);
    }

    await context.close();
  }
} finally {
  if (browser) await browser.close();
  server.close();
}

appendFileSync(out, `${lines.join('\n')}\n`);
