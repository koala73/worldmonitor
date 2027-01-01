import { sentryVitePlugin } from '@sentry/vite-plugin';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { defineConfig, loadEnv } from 'vite';
import pkg from '../package.json';
import proPkg from './package.json';
import { getSentryBuildMetadata } from '../shared/sentry-build-metadata';
import { isAnalyticsBuildEnabled, stripUmamiScriptTags } from '../shared/analytics-static-pages';
import { shouldUploadSourceMapsToSentry } from '../shared/source-map-policy';

// @clerk/clerk-js is loaded as a UMD bundle from the Clerk Frontend API at
// runtime (src/services/clerk.ts), not bundled. Resolve the exact version from
// pro-test/package.json so the runtime SDK matches the types we compile against.
const PRO_DEPS = (proPkg.dependencies ?? {}) as Record<string, string>;
const PRO_DEV_DEPS = (proPkg.devDependencies ?? {}) as Record<string, string>;
const CLERK_JS_VERSION = (PRO_DEPS['@clerk/clerk-js'] || PRO_DEV_DEPS['@clerk/clerk-js'] || '')
  .replace(/^[\^~>=<\s]*/, '');
if (!CLERK_JS_VERSION) {
  throw new Error('[pro-vite] @clerk/clerk-js not found in pro-test/package.json — __CLERK_JS_VERSION__ would be empty and 404 the Clerk Frontend API script URL.');
}
if (CLERK_JS_VERSION.split('.')[0] !== '6') {
  throw new Error(`[pro-vite] @clerk/clerk-js major is ${CLERK_JS_VERSION.split('.')[0]}, expected 6 — update CLERK_UI_VERSION in pro-test/src/services/clerk.ts to the paired @clerk/ui major, then bump this guard.`);
}

// Mirrors the root config's gate. WORLDMONITOR-11Y and -107 are marketing-bundle
// events that arrived with zero usable frames, so covering only the dashboard
// would leave this half of the surface unreadable.
const uploadSourceMapsToSentry = shouldUploadSourceMapsToSentry(process.env);
const sentryBuild = getSentryBuildMetadata(pkg.version, process.env.VERCEL_GIT_COMMIT_SHA ?? 'dev');

const STATIC_SCRIPT_NONCE = 'wm-static-bootstrap';

function isWelcomeHtml(hostId: string) {
  return hostId === 'welcome.html' || hostId.endsWith('/welcome.html');
}

function isWelcomeHydrationPreload(dep: string) {
  const basename = dep.split('/').pop() ?? dep;
  return basename.startsWith('index-') && basename.endsWith('.js');
}

export default defineConfig(({ mode }) => ({
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __BUILD_HASH__: JSON.stringify(process.env.VERCEL_GIT_COMMIT_SHA ?? 'dev'),
    __CLERK_JS_VERSION__: JSON.stringify(CLERK_JS_VERSION),
    // Strip Sentry's internal debug logger strings; tracing remains active.
    __SENTRY_DEBUG__: false,
  },
  plugins: [
    react(),
    tailwindcss(),
    ...(isAnalyticsBuildEnabled(loadEnv(mode, __dirname, 'VITE_'))
      ? []
      : [{ name: 'wm-strip-static-umami-tags', transformIndexHtml: stripUmamiScriptTags }]),
    ...(uploadSourceMapsToSentry
      ? [sentryVitePlugin({
          org: 'elie-habib',
          project: 'worldmonitor',
          authToken: process.env.SENTRY_AUTH_TOKEN,
          telemetry: false,
          release: {
            name: sentryBuild.release,
            inject: false,
            dist: sentryBuild.dist,
            // The root build publishes the release after both bundles build.
            create: false,
            finalize: false,
            setCommits: false,
            deploy: false,
          },
          sourcemaps: {
            // This bundle emits into ../public/pro, which the root build copies
            // wholesale into dist — a leftover map would ship publicly whatever
            // the root's preview flag says. Always sweep them, so public output
            // stays exactly as it is today (no marketing maps served).
            filesToDeleteAfterUpload: ['../public/pro/**/*.map'],
          },
        })]
      : []),
  ],
  base: '/pro/',
  // Local WebMCP testing uses chrome://flags/#enable-webmcp-testing instead of
  // an origin-trial token. Keep the browser security gates aligned with the
  // production homepage so the flag-based smoke exercises the real boundary.
  server: {
    headers: {
      'Origin-Agent-Cluster': '?1',
      'Permissions-Policy': 'tools=(self)',
    },
  },
  html: {
    cspNonce: STATIC_SCRIPT_NONCE,
  },
  build: {
    // Built only to be uploaded; filesToDeleteAfterUpload removes them again.
    // 'hidden': Sentry matches maps by debug ID, so bundles need no
    // sourceMappingURL pointing at a file that is deleted after upload.
    sourcemap: uploadSourceMapsToSentry ? 'hidden' : false,
    // @clerk/clerk-js is loaded from the Clerk Frontend API as a UMD script
    // at runtime (matching the dashboard), so no monolithic auth vendor chunk
    // is emitted into public/pro/assets/.
    chunkSizeWarningLimit: 700,
    modulePreload: {
      resolveDependencies: (filename, deps, context) => {
        if (context.hostType !== 'html') return deps;

        const hostId = 'hostId' in context && typeof context.hostId === 'string'
          ? context.hostId
          : filename;
        if (!isWelcomeHtml(hostId)) return deps;

        return deps.filter(dep => !isWelcomeHydrationPreload(dep));
      },
    },
    outDir: path.resolve(__dirname, '../public/pro'),
    emptyOutDir: true,
    rollupOptions: {
      input: {
        index: path.resolve(__dirname, 'index.html'),
        welcome: path.resolve(__dirname, 'welcome.html'),
      },
      output: {
        // Split the Sentry SDK into its own stable chunk. It's a critical-path
        // dependency (initSentry() runs before render to catch early errors, so
        // it isn't deferrable), but pulling it out of the catch-all vendor chunk
        // keeps it cacheable across the frequent app-code redeploys that would
        // otherwise re-bust its bytes.
        manualChunks: (id) => {
          if (id.includes('/node_modules/@sentry/')) return 'sentry';
          return undefined;
        },
      },
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, '.'),
    },
  },
}));
