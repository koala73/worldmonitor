#!/bin/bash
# Vercel Ignored Build Step: exit 0 = skip, exit 1 = build
# Only build when web-relevant files change. Skip desktop, docs, scripts, CI, etc.

# On main: skip if ONLY scripts/, docs/, .github/, or non-web files changed
if [ "$VERCEL_GIT_COMMIT_REF" = "main" ] && [ -n "$VERCEL_GIT_PREVIOUS_SHA" ]; then
  # PREVIOUS_SHA is the last successful deployment, so it equals HEAD only on a
  # deliberate redeploy of that commit, usually to pick up a changed env var.
  # The path diff would be empty and cancel it (#8216).
  if [ "$VERCEL_GIT_PREVIOUS_SHA" = "$(git rev-parse HEAD 2>/dev/null)" ]; then
    echo "Building: redeploy of the last deployed commit"
    exit 1
  fi
  git cat-file -e "$VERCEL_GIT_PREVIOUS_SHA" 2>/dev/null && {
    WEB_CHANGES=$(git diff --name-only "$VERCEL_GIT_PREVIOUS_SHA" HEAD -- \
      'src/' 'api/' 'server/' 'shared/' 'public/' 'blog-site/' 'pro-test/' 'proto/' 'convex/' \
      'CHANGELOG.md' 'data/telegram-channels.json' 'docs/docs.json' 'docs/snapshots/' \
      'scripts/shared/' ':(exclude)scripts/shared/data-test-durations.json' \
      'scripts/build-crawlable-corpus.mjs' 'scripts/unranked-country-inventory.mjs' 'scripts/build-use-cases.mjs' 'scripts/data/use-case-workflows.mjs' 'scripts/build-accuracy-page.mjs' 'scripts/build-situation-page.mjs' 'scripts/situation-page/' 'scripts/slugify.mjs' 'scripts/build-research-reports.mjs' 'scripts/build-comparison-pages.mjs' 'scripts/comparison-page-narratives.mjs' 'scripts/comparison-shortlist.mjs' \
      'scripts/build-sitemap.mjs' 'scripts/discover-content-corpus-pages.mjs' \
      'scripts/crawlable-live-tools.mjs' 'scripts/crawlable-sources-page.mjs' \
      'scripts/country-related-links.mjs' 'scripts/data/country-centroids.json' 'scripts/related-reading.mjs' 'scripts/data/related-reading.json' \
      'scripts/chokepoint-page-content.mjs' 'scripts/live-pages/' 'scripts/build-live-topic-pages.mjs' 'scripts/data/crisis-editorial.json' \
      'scripts/data/search-links/' 'scripts/search-links.mjs' 'scripts/lib/search-links.mjs' 'scripts/lib/main-module.mjs' \
      'scripts/check-crawlable-live-pulse.mjs' 'scripts/github-stars-snapshot.mjs' \
      'scripts/source-origin.mjs' 'scripts/source-origin.d.mts' \
      'scripts/generate-inventory-facts.mjs' \
      'scripts/docs-stats.mjs' 'scripts/source-attribution.mjs' 'scripts/vercel-ignore.sh' \
      'package.json' 'package-lock.json' 'vite.config.ts' 'tsconfig.json' \
      'tsconfig.api.json' 'vercel.json' 'middleware.ts' 'index.html' | head -1)
    [ -z "$WEB_CHANGES" ] && echo "Skipping: no web-relevant changes on main" && exit 0
  }
  exit 1
fi

# Resolve comparison base: prefer `merge-base HEAD origin/main` (the SHA
# where this branch left main), fall back to VERCEL_GIT_PREVIOUS_SHA.
#
# We deliberately do NOT gate on VERCEL_GIT_PULL_REQUEST_ID. Vercel only
# populates that var when the deploy is triggered by a fresh PR-aware
# webhook event; manual "Redeploy" / "Redeploy without cache" actions
# from the dashboard, and some integration edge cases, leave it empty
# even on commits that are clearly attached to an open PR. Gating on it
# silently cancels legitimate previews (PR #3403 incident: 24d511e on
# feat/usage-telemetry, all 5 api/ + server/ files skipped).
#
# The merge-base diff below is the authoritative "did this branch touch
# anything web-relevant" check, and it's strictly stronger than the
# PR-ID guard: branches with no web changes still skip via that diff,
# branches with web changes build whether or not Vercel happens to know
# about a PR association at deploy time.
#
# Why merge-base is preferred over PREVIOUS_SHA: on a branch's FIRST
# push, Vercel has historically set VERCEL_GIT_PREVIOUS_SHA to values
# that make the path-diff come back empty (the same SHA as HEAD, or a
# parent that sees no net change), causing "Canceled by Ignored Build
# Step" on commits that genuinely touch web paths (PR #3346 incident).
# merge-base is the stable truth: "everything on this branch since it
# left main", which is always a superset of any single push.
#
# PREVIOUS_SHA stays as the fallback for the rare shallow-clone edge
# case where `origin/main` isn't in Vercel's clone and merge-base
# returns empty. This is the opposite priority from the main-branch
# block above (line 6), which correctly wants PREVIOUS_SHA = the last
# deployed commit.
COMPARE_SHA=$(git merge-base HEAD origin/main 2>/dev/null)
if [ -z "$COMPARE_SHA" ] && [ -n "$VERCEL_GIT_PREVIOUS_SHA" ]; then
  # Vercel's preview clone has no origin/main, so this fallback is the usual
  # path. PREVIOUS_SHA equals HEAD on a redeploy that picks up a changed
  # preview env var; the empty diff would cancel it, as on main (#8216).
  if [ "$VERCEL_GIT_PREVIOUS_SHA" = "$(git rev-parse HEAD 2>/dev/null)" ]; then
    echo "Building: redeploy of the last deployed commit"
    exit 1
  fi
  git cat-file -e "$VERCEL_GIT_PREVIOUS_SHA" 2>/dev/null && COMPARE_SHA="$VERCEL_GIT_PREVIOUS_SHA"
fi
[ -z "$COMPARE_SHA" ] && exit 1

# Build if any of these web-relevant paths changed
git diff --name-only "$COMPARE_SHA" HEAD -- \
  'src/' \
  'api/' \
  'server/' \
  'shared/' \
  'public/' \
  'blog-site/' \
  'pro-test/' \
  'proto/' \
  'convex/' \
  'CHANGELOG.md' \
  'data/telegram-channels.json' \
  'docs/docs.json' \
  'docs/snapshots/' \
  'scripts/shared/' \
  ':(exclude)scripts/shared/data-test-durations.json' \
  'scripts/build-crawlable-corpus.mjs' \
  'scripts/unranked-country-inventory.mjs' \
  'scripts/build-use-cases.mjs' 'scripts/data/use-case-workflows.mjs' \
  'scripts/build-accuracy-page.mjs' \
  'scripts/build-situation-page.mjs' \
  'scripts/situation-page/' \
  'scripts/slugify.mjs' \
  'scripts/build-comparison-pages.mjs' \
  'scripts/comparison-page-narratives.mjs' \
  'scripts/comparison-shortlist.mjs' \
  'scripts/build-research-reports.mjs' \
  'scripts/build-sitemap.mjs' \
  'scripts/discover-content-corpus-pages.mjs' \
  'scripts/crawlable-live-tools.mjs' \
  'scripts/crawlable-sources-page.mjs' \
  'scripts/country-related-links.mjs' \
  'scripts/data/country-centroids.json' \
  'scripts/related-reading.mjs' \
  'scripts/data/related-reading.json' \
  'scripts/chokepoint-page-content.mjs' \
  'scripts/live-pages/' \
  'scripts/build-live-topic-pages.mjs' \
  'scripts/data/crisis-editorial.json' \
  'scripts/data/search-links/' \
  'scripts/search-links.mjs' \
  'scripts/lib/search-links.mjs' \
  'scripts/lib/main-module.mjs' \
  'scripts/check-crawlable-live-pulse.mjs' \
  'scripts/github-stars-snapshot.mjs' \
  'scripts/source-origin.mjs' \
  'scripts/source-origin.d.mts' \
  'scripts/generate-inventory-facts.mjs' \
  'scripts/docs-stats.mjs' \
  'scripts/source-attribution.mjs' \
  'scripts/vercel-ignore.sh' \
  'package.json' \
  'package-lock.json' \
  'vite.config.ts' \
  'tsconfig.json' \
  'tsconfig.api.json' \
  'vercel.json' \
  'middleware.ts' \
  'index.html' \
  | grep -q . && exit 1

# Nothing web-relevant changed, skip the build
exit 0
