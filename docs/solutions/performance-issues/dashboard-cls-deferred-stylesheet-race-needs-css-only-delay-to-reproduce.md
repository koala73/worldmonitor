---
title: "Dashboard CLS: the deferred-stylesheet race only reproduces when the stylesheet alone is delayed"
date: 2026-12-02
category: performance-issues
module: Dashboard boot (skeleton to app swap, deferred dashboard stylesheet)
problem_type: performance_issue
component: frontend_stimulus
severity: high
symptoms:
  - "Field CLS reports of 0.75 to 1.46 on /dashboard with #main as the largest shift target and every panel shell growing from 18px to its row height in one frame, 1.6 to 9 seconds after navigation"
  - "Lab runs on a fast connection and on uniform Slow 4G with a cold cache both measured CLS near 0"
  - "Users described the dashboard as shifting out of place at random; desktop p75 CLS stayed at 0.006"
root_cause: async_timing
resolution_type: code_fix
tags: [cls, layout-shift, deferred-stylesheet, boot-skeleton, critical-css, lab-reproduction, dashboard]
---

# Dashboard CLS: the deferred-stylesheet race only reproduces when the stylesheet alone is delayed

## Problem

The dashboard stylesheet ships as a non-blocking `media="print"` link so the boot skeleton paints first. Nothing made the skeleton to app swap wait for it. When the JavaScript arrived before the stylesheet, the real dashboard painted unstyled and every element moved when the sheet applied.

## Symptoms

- Field events name `#main`, `#mobileMenu` and `#app>div.header` as shift targets, with size deltas of +182, +386, +590 and +794 px (a 204px row step from an 18px unstyled shell).
- The shift lands seconds after navigation, mostly on desktop.
- No lab run under ordinary throttling shows it.

## What Didn't Work

- **Fast lab loads and uniform Slow 4G.** Uniform throttling slows every resource by the same factor, so the stylesheet still lands before the app renders. Both runs returned a false null.
- **The dev server.** It has no deferred link at all; the existing `e2e/*-cls.spec.ts` guards run there and cannot see this class.
- **Reading CLS to check skeleton parity.** The swap replaces the skeleton nodes with app nodes, and the Layout Instability API does not report replaced nodes as shifts. A skeleton whose panel column sat one row too low measured CLS 0.0003; a reviewer found it by reading the CSS.

## Solution

`PanelLayoutManager.init` awaits `whenDashboardStylesReady()` (`src/bootstrap/dashboard-styles.ts`) before `renderLayout()`. It resolves at once when no deferred link exists or the sheet is already applied, on `load` or `error`, and after a 10 second cap. PR #11716.

To reproduce the race, build the revision before the fix (`ba53f487de`, the base of PR #11716) for production and delay only the stylesheet. The same procedure on a fixed revision verifies the fix instead: the skeleton holds and nothing moves.

```js
await page.route(/\/assets\/dashboard-styles-.*\.css/, async (route) => {
  await new Promise((resolve) => setTimeout(resolve, 3000));
  await route.continue();
});
```

Built with `VITE_VARIANT=full VITE_E2E=1 npx vite build` and served by `vite preview` (entry `dist/dashboard.html`), this measured CLS 1.659 at 1440x900 and 0.897 at 390x844 before the fix, and 0.000 at both after. Time to first panel on uniform Slow 4G did not change (8,375 ms before, 8,373 ms after at 1440x900).

## Why This Works

The skeleton is styled by inline critical CSS, so it is correct on screen without the deferred sheet. The app markup is not. Holding the swap keeps the styled placeholder up until the layout of the real page can be known. The field case is an ordering of resources, not a slow network: the JavaScript is cached and the stylesheet's hash changed in a deploy.

## Prevention

- When field CLS disagrees with a throttled lab run, vary the arrival order of individual resources before calling it unreproducible.
- Verify skeleton parity by comparing bounding boxes of the skeleton (scripts blocked) and the app, per cohort: default, saved map width, saved right-side map, phone. `tests/skeleton-app-footprint-parity.test.mjs` pins the CSS; it does not measure rendered boxes.
- Judge the fix in the field by the share of views with CLS at or above 0.1 and by per-selector counts, not by p75.
- `tests/dashboard-styles-ready.test.mts` pins the wait before `renderLayout()`.

## Related Issues

- [Desktop CLS: immediate-tier panel mounts need deferred shells](desktop-cls-immediate-tier-panel-mounts-need-deferred-shells.md)
- [Vite drops the entry stylesheet link when CSS lives in a shared chunk](../runtime-errors/vite-drops-entry-stylesheet-link-when-css-lives-in-a-shared-chunk.md)
