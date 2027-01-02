# =============================================================================
# World Monitor — Docker Image
# =============================================================================
# Multi-stage build:
#   builder       — installs deps, compiles TS handlers, builds Vite frontend
#   runtime-deps  — installs only packages needed by unbundled raw JS handlers
#   final         — nginx (static) + node (API) under supervisord
# =============================================================================

# ── Stage 1: Builder ─────────────────────────────────────────────────────────
# Runs on the build host's own architecture: everything it hands to later stages
# (dist/, api/, data/, the sidecar) is plain JS and HTML, and npm ci, tsc and
# vite crash or crawl under QEMU when a multi-platform build targets arm64.
FROM --platform=$BUILDPLATFORM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS builder

WORKDIR /app
ENV npm_config_install_links=true

# Install root dependencies (layer-cached until package.json changes)
COPY package.json package-lock.json ./
COPY vendor/braces/ ./vendor/braces/
COPY scripts/vendor/deepmerge/ ./scripts/vendor/deepmerge/
COPY vendor/stream-json/ ./vendor/stream-json/
COPY vendor/vercel-og/ ./vendor/vercel-og/
RUN npm ci --ignore-scripts

# Install pro-test's own lockfile before the full source copy, so an app change
# reuses this layer instead of reinstalling it. Its install key hashes every
# file under vendor/ and every npm_config_* setting, so this copies all of
# vendor/ and runs under npm exec, which sets the same npm_config_* values as
# the `npm run build:pro` below. That step then logs "reusing node_modules
# installed from the same inputs" instead of running npm ci again.
COPY vendor/ ./vendor/
COPY scripts/install-nested-deps.mjs ./scripts/install-nested-deps.mjs
COPY pro-test/package.json pro-test/package-lock.json pro-test/.npmrc ./pro-test/
RUN npm exec -c 'node scripts/install-nested-deps.mjs pro-test'

# Copy full source
COPY . .

# The crawlable-corpus step runs the source-attribution drift gate against
# scripts/, server/, api/, and src/. generate-inventory-facts and
# build-handlers write untracked .js into those same roots, so the gate must
# run on the pristine checkout first (#7435). tsc + vite stay later: they
# need the generated inventory assets and compiled handlers.
RUN npm run build:crawlable-corpus && npm run build:sitemap

# Generated inventory modules are intentionally untracked. Recreate them in
# the clean image context before handlers import or bundle them.
RUN node scripts/generate-inventory-facts.mjs

# Compile TypeScript API handlers → self-contained ESM bundles
# Output is api/**/*.js alongside the source .ts files
RUN node docker/build-handlers.mjs

# public/pro/ is a build product, not committed bytes (#6898), so this image has
# to build it. Skipping it does NOT 404: this image installs docker/nginx.conf,
# whose `location /` ends in `try_files $uri $uri/ /dashboard.html`,
# so /pro would quietly serve the dashboard SPA shell with a 200 — wrong content
# under a real URL, which is worse than a missing page. (docker/Dockerfile is the
# one with an explicit `location ^~ /pro` block, in nginx.conf.template.)
# build:pro installs pro-test's own lockfile.
# Self-hosting switches (#11477), read by Vite as VITE_* env during the build.
# Declared here so changing one does not invalidate the npm ci layer, and
# before build:pro because VITE_ANALYTICS_ENABLED also strips the Umami tag
# from the /pro pages. See SELF_HOSTING.md "Privacy switches".
ARG VITE_ANALYTICS_ENABLED=true
ARG VITE_LIVE_MEDIA_PANELS_ENABLED=true
ARG VITE_COUNTRY_OVERRIDES_URL
ARG VITE_PMTILES_URL
RUN npm run build:pro

# Build the Vite frontend (outputs to dist/)
# Skip blog build — blog-site has its own deps not installed here
RUN npm run typecheck:frontend && npx vite build
# Assert the /pro pages survived the public/ -> dist/ copy (#6898). build:pro
# succeeding proves public/pro/ exists; it does NOT prove Vite copied it, and
# docker/nginx.conf's SPA fallback would serve the dashboard shell at 200 for a
# missing /pro rather than failing visibly.
RUN test -s dist/pro/index.html && test -s dist/pro/welcome.html
# docker/nginx.conf's error_page points 5xx at /500.html; if the copy ever
# breaks, nginx silently falls back to its stock error page.
RUN test -s dist/500.html

# ── Stage 2: Runtime dependencies ───────────────────────────────────────────
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS runtime-deps

WORKDIR /app

# Keep the runtime dependency set deliberately smaller than the app's full
# production graph. The raw api/*.js handlers are not bundled by
# docker/build-handlers.mjs, so they still need these package imports at
# runtime, but the frontend/server-only production deps do not belong in the
# final image.
COPY docker/runtime-package.json ./package.json
COPY docker/runtime-package-lock.json ./package-lock.json
RUN npm ci --omit=dev --omit=optional --ignore-scripts

# ── Stage 3: Runtime ─────────────────────────────────────────────────────────
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS final

# nginx + supervisord, the non-root user, and the writable dirs it needs.
# /app is created here, owned by appuser, and every COPY into it below sets
# the owner with --chown. A trailing `chown -R /app` would instead rewrite the
# whole tree (node_modules included) into a new layer on every build.
RUN apk add --no-cache nginx supervisor gettext && \
    addgroup -S appgroup && adduser -S appuser -G appgroup && \
    mkdir -p /app /tmp/nginx-client-body /tmp/nginx-proxy /tmp/nginx-fastcgi \
             /tmp/nginx-uwsgi /tmp/nginx-scgi /var/log/supervisor && \
    chown -R appuser:appgroup /app /tmp/nginx-client-body /tmp/nginx-proxy \
             /tmp/nginx-fastcgi /tmp/nginx-uwsgi /tmp/nginx-scgi /var/log/supervisor \
             /var/lib/nginx /var/log/nginx

WORKDIR /app
ENV LOCAL_API_RESOURCE_DIR=/app

# The COPYs below run from least to most often changed, so a source edit
# rebuilds only the last few layers.

# Minimal runtime node_modules — required by raw .js handlers that aren't
# bundled by build-handlers.mjs. Without this the Node sidecar dispatches
# those routes, fails to resolve package imports like @upstash/ratelimit,
# and returns 502 "missing dependency".
COPY --from=runtime-deps --chown=appuser:appgroup /app/node_modules ./node_modules

# Nginx + supervisord configs
COPY docker/nginx.conf /etc/nginx/nginx.conf.template
COPY docker/supervisord.conf /etc/supervisor/conf.d/worldmonitor.conf
COPY --chown=appuser:appgroup --chmod=755 docker/entrypoint.sh /app/entrypoint.sh
COPY --chown=appuser:appgroup docker/render-nginx-realip.mjs /app/render-nginx-realip.mjs
COPY --chown=appuser:appgroup docker/validate-session-secret.mjs /app/validate-session-secret.mjs

# API server
COPY --from=builder --chown=appuser:appgroup /app/src-tauri/sidecar/local-api-server.mjs ./local-api-server.mjs
COPY --from=builder --chown=appuser:appgroup /app/src-tauri/sidecar/package.json ./package.json
COPY --from=builder --chown=appuser:appgroup /app/scripts/shared/rss-host-headers.cjs ./scripts/shared/rss-host-headers.cjs
COPY --from=builder --chown=appuser:appgroup /app/shared/llm-health-providers.js ./shared/llm-health-providers.js
COPY --from=builder --chown=appuser:appgroup /app/shared/desktop-key-access.js ./shared/desktop-key-access.js
COPY --from=builder --chown=appuser:appgroup /app/shared/selfhost-relay-paths.js ./shared/selfhost-relay-paths.js
COPY --from=builder --chown=appuser:appgroup /app/shared/ema-issuer.js ./shared/ema-issuer.js

# Static data files used by handlers at runtime
COPY --from=builder --chown=appuser:appgroup /app/data ./data

# API handler modules (JS originals + compiled TS bundles)
COPY --from=builder --chown=appuser:appgroup /app/api ./api

# Built frontend static files
COPY --from=builder /app/dist /usr/share/nginx/html

USER appuser

EXPOSE 8080

# Healthcheck via nginx. Use 127.0.0.1 (not localhost - that resolves to ::1
# first, which nginx serves only with IPv6). Probe /api/sidecar-health, a dedicated
# auth-exempt liveness route in the sidecar (local-api-server.mjs): reaching it
# through nginx's /api/ proxy verifies BOTH nginx and the node sidecar are up,
# unlike a static "/" probe which only proves nginx is serving. Keep this off
# /api/health so the public compact data-health contract still reaches api/health.js.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/api/sidecar-health >/dev/null 2>&1 || exit 1

CMD ["/app/entrypoint.sh"]
