# syntax=docker/dockerfile:1.7

# Multi-stage build for the World Monitor web app (frontend only).

# Stage 1: Build the frontend with TypeScript + Vite.
# Only static assets reach nginx. Keep Node native to avoid QEMU crashes during npm ci.
FROM --platform=$BUILDPLATFORM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS builder
ARG BUILDKIT_SBOM_SCAN_STAGE=true

WORKDIR /app
ENV npm_config_install_links=true

# Install dependencies before `COPY . .` so a source edit reuses these layers.
# The inputs are bind-mounted, not copied: the RUN's cache key still covers
# their contents, and `COPY . .` brings the same files in afterwards.
#
# All dependencies, including devDependencies for tsc, vite, etc.
# --ignore-scripts matches the sidecar image's proven install: it skips
# node-gyp postinstalls (bufferutil/utf-8-validate have no prebuilt binary for
# every buildx platform and the image carries no compiler toolchain) — those
# are optional ws accelerators the frontend build never loads.
RUN --mount=type=bind,source=package.json,target=package.json \
    --mount=type=bind,source=package-lock.json,target=package-lock.json \
    --mount=type=bind,source=vendor,target=vendor \
    --mount=type=bind,source=scripts/vendor,target=scripts/vendor \
    npm ci --include=dev --ignore-scripts

# pro-test's own lockfile, which `npm run build:pro` below would otherwise
# install after every source change. Its install key hashes every file under
# vendor/ and every npm_config_* setting; npm exec sets the same npm_config_*
# values as npm run, so build:pro logs "reusing node_modules installed from
# the same inputs" instead of running npm ci again.
RUN --mount=type=bind,source=package.json,target=package.json \
    --mount=type=bind,source=vendor,target=vendor \
    --mount=type=bind,source=scripts/install-nested-deps.mjs,target=scripts/install-nested-deps.mjs \
    --mount=type=bind,source=pro-test/package.json,target=pro-test/package.json \
    --mount=type=bind,source=pro-test/package-lock.json,target=pro-test/package-lock.json \
    --mount=type=bind,source=pro-test/.npmrc,target=pro-test/.npmrc \
    npm exec -c 'node scripts/install-nested-deps.mjs pro-test'

# Copy source and build.
COPY . .

# Build-time configuration. Pass via --build-arg. Other VITE_* vars can be
# added here for custom builds; see .env.example for the full list.
ARG VITE_VARIANT=full
ARG VITE_WS_API_URL=https://api.worldmonitor.app

ENV VITE_VARIANT=${VITE_VARIANT}
ENV VITE_WS_API_URL=${VITE_WS_API_URL}

# The crawlable-corpus step runs the source-attribution drift gate. Inventory
# facts write untracked .js into api/, so the gate must see the pristine
# checkout first (#7435). tsc + vite stay later so they copy the generated
# assets into dist/.
RUN npm run build:crawlable-corpus && npm run build:sitemap

# Generated inventory assets are intentionally untracked. Recreate them in the
# clean release image before Vite copies public/ into dist/.
RUN node scripts/generate-inventory-facts.mjs

# public/pro/ is a build product, not committed bytes (#6898), and
# docker/nginx.conf.template routes `location ^~ /pro` + `/pro/assets/` — so
# unlike /blog (deliberately skipped here) the image must build pro-test or it
# serves a 404 behind a live route. build:pro installs pro-test's own lockfile.
ARG VITE_ANALYTICS_ENABLED=true
ARG VITE_LIVE_MEDIA_PANELS_ENABLED=true
ARG VITE_COUNTRY_OVERRIDES_URL
ARG VITE_PMTILES_URL
RUN npm run build:pro

# Type-check and build directly like the sidecar image's builder. `npm run build`
# would chain build:blog (blog-site has its own lockfile, not installed here)
# and the prebuild openapi/agent-skills generators.
RUN npm run typecheck:frontend && npx vite build
RUN test -s dist/product-facts.json
# The SPA entry point. vite.config.ts's dashboardHtmlOutputPlugin renames
# index.html -> dashboard.html, and docker/nginx.conf.template both indexes it
# and falls back to it from `location /` — so if the rename ever changes, every
# route in the image serves a 404 while every other assertion here still passes.
RUN test -s dist/dashboard.html
# Assert the /pro pages survived the public/ -> dist/ copy. build:pro succeeding
# proves public/pro/ exists; it does NOT prove Vite copied it, and nginx routes
# `location ^~ /pro` regardless (#6898). Without this an outDir/publicDir change
# ships a green image that 404s behind a live route.
RUN test -s dist/pro/index.html && test -s dist/pro/welcome.html
# nginx.conf.template's error_page points 5xx at /500.html; if the copy ever
# breaks, nginx silently falls back to its stock error page.
RUN test -s dist/500.html


# Stage 2: Serve the built assets from nginx.
FROM nginx:alpine@sha256:72ba65eb42c10344912a84ff42408db7d34f2feb642204570ab8fc5ffd29f1d3 AS runtime

WORKDIR /usr/share/nginx/html

ENV API_UPSTREAM=https://api.worldmonitor.app

# Copy built assets, nginx template (API_UPSTREAM substituted at startup), and entrypoint.
COPY --from=builder /app/dist/ ./
COPY docker/nginx.conf.template /etc/nginx/nginx.conf.template
COPY docker/nginx-security-headers.conf /etc/nginx/security_headers.conf
COPY docker/nginx-embed-security-headers.conf /etc/nginx/embed_security_headers.conf
COPY docker/nginx-oauth-authorize-security-headers.conf /etc/nginx/oauth_authorize_security_headers.conf
COPY docker/nginx-youtube-embed-security-headers.conf /etc/nginx/youtube_embed_security_headers.conf
COPY docker/docker-entrypoint.sh /docker-entrypoint.sh
RUN chmod +x /docker-entrypoint.sh

EXPOSE 80

CMD ["/docker-entrypoint.sh"]
