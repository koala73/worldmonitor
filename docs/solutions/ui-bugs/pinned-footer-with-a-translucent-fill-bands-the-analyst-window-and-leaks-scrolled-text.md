---
title: "A sticky footer with a translucent fill shows as a band in the WM Analyst window and lets scrolled text show under it; scroll the body and keep the footer outside it"
date: 2026-12-03
category: ui-bugs
module: src/styles/main.css
problem_type: ui_bug
component: frontend_stimulus
symptoms:
  - "The sign-in footer of the locked WM Analyst preview is a lighter band than the sheet around it in the mobile light theme"
  - "In a small dashboard grid panel, scrolled preview text shows in a strip under the pinned sign-in button"
  - "The desktop floating window scrolls by a few pixels although the drive asserts no horizontal overflow and a visible button"
root_cause: scope_issue
resolution_type: code_fix
severity: low
related_components:
  - testing_framework
tags:
  - analyst-floating-window
  - sticky-footer
  - translucent-surface
  - panel-hosts
  - vertical-overflow
---

# A sticky footer with a translucent fill bands the analyst window and leaks scrolled text

## Problem

The locked WM Analyst preview (pending in PR #11713) pinned its sign-in footer with `position: sticky` inside the scrolling `.panel-content`, and gave the footer a background so text would not show through it. The DOM tests passed, and so did a browser drive that asserted no horizontal overflow, a visible button and a constant window height. Three faults were still on screen:

- On mobile in the light theme the footer was a lighter band than the sheet.
- In a 279x200 dashboard grid panel, scrolled text showed in a strip under the button.
- The desktop floating window scrolled by 4 to 17px, depending on the site variant.

## Root cause

- **The fill was a second translucent layer.** The footer used `var(--analyst-surface)`. That token is `rgba(255, 255, 255, 0.96)` in the light theme, and `.analyst-floating-window` paints the same token as its own background. Two 96% layers let less of the page through than one, so the footer read lighter wherever the page behind was dark, such as under the mobile sheet's scrim.
- **A sticky bar stops at the content edge, not the padding edge.** `.panel-content` has 8px of padding. Text scrolling past the footer stayed visible in that padding.
- **The window has a height cap.** `.analyst-floating-window` is capped at `min(560px, calc(100dvh - 150px))`. One capability line wrapped on five of the six variants and pushed the content past the cap. Nothing in the drive measured vertical overflow.

## Solution

Stop content passing under the footer at all. The samples scroll in their own flex child and the footer is an ordinary sibling below it, with no `position: sticky` and no background:

```css
.panel-content:has(> .chat-analyst-locked) { display: flex; flex-direction: column; }
.panel-locked-state.chat-analyst-locked { flex: 1 1 auto; min-height: 0; }
.chat-locked-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; }
.chat-locked-footer { flex: none; }
```

`ChatAnalystPanel.decorateLockedPreview` wraps the intro, the sample tabs and the capability list in `.chat-locked-body`. `tests/dom/chat-analyst-ui-state.test.mts` asserts the locked state has exactly those two children, and `tests/analyst-locked-preview.test.mts` holds each capability to one line of the window.

A first attempt kept the sticky footer and moved it down with `bottom: -8px` to cover the padding. That hid the strip and left the band, so it was dropped.

## Prevention

- A panel class renders in three hosts with different height rules: the floating window, the mobile sheet and a dashboard grid panel. Measure `scrollHeight - clientHeight` on the scroll container in each. For the floating window use 1440x900, 1366x650 and 844x390. Enable the grid panel through `localStorage['worldmonitor-panels']`.
- Cover every site variant. Copy length differs between them, and one wrapped line was the whole overflow.
- Before giving a pinned bar a background inside `.analyst-floating-window`, read the computed background of its ancestors. A translucent token painted twice does not match itself.
- Playwright's `locator.click()` scrolls its target into view. A "the tab row does not move" check whose baseline is taken after the first click proves nothing. Record the position before any click and use `page.mouse.click(x, y)`.

## Related

- `docs/solutions/ui-bugs/translucent-dashboard-strip-unreadable-in-light-theme.md`: the opposite case, where a translucent strip needed an opaque base because nothing themed was behind it.
