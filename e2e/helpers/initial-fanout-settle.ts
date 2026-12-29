import type { Page } from '@playwright/test';

// A SECOND news load comes from one of two places. The bootstrap fan-out runs its
// own loadAllData(), and App sets `data-wm-initial-data-ready` only after that
// fan-out resolves (both the normal and the slow-tier-timeout path), so waiting on
// the flag covers it at any runner speed: with the #5376 gate removed, the second
// digest fired before the flag in every test of dashboard-news-request-budget.spec.ts.
// After the flag, the hydration triggers (an immediate primeVisiblePanelData(),
// rAF / requestIdleCallback with a 300 ms timeout, IntersectionObserver) get this
// quiet window. Production saw the two digest requests 1.2 s apart; that interval
// sits inside the fan-out.
export const POST_FANOUT_QUIET_MS = 1_500;

export async function settleAfterInitialFanout(page: Page): Promise<void> {
  await page.waitForFunction(
    () => document.documentElement.dataset.wmInitialDataReady === 'true',
  );
  await page.waitForTimeout(POST_FANOUT_QUIET_MS);
}
