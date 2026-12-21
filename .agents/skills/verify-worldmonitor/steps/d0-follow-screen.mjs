import { seedProfile, waitForBoot } from './_profile.mjs';

/**
 * The Day-0 follow screen (#11549): follow a country or a beat, with no trial.
 *
 * A worktree has no signed-in account, so this mounts the real overlay module on
 * the real dashboard with fixture callbacks. It proves the rendering and the
 * interaction, not the Convex gate, the sign-up, or the saved follow.
 */
async function mount(page, options) {
  await page.evaluate(async (opts) => {
    const { mountSignupLifecycleOverlay } = await import('/src/components/SignupLifecycleOverlay.ts');
    window.__d0Calls = [];
    window.__offerViews = 0;
    const record = (name) => async (value) => {
      window.__d0Calls.push([name, value]);
      return name === 'markAction' ? true : { ok: true, beats: [value], count: 1 };
    };
    mountSignupLifecycleOverlay({
      mode: 'd0',
      ...opts,
      deps: {
        followCountry: record('followCountry'),
        followBeat: record('followBeat'),
        markAction: record('markAction'),
        canShowProOffer: () => true,
        onProOfferVisible: () => { window.__offerViews++; },
      },
    });
  }, options);
  await page.waitForSelector('#wm-signup-lifecycle-overlay');
}

export default async function ({ page, base, shot, log, expectVisible }) {
  const assert = (ok, message) => {
    if (!ok) throw new Error(message);
    log('ok', message);
  };
  const calls = () => page.evaluate(() => window.__d0Calls);
  const overlay = page.locator('#wm-signup-lifecycle-overlay');

  await seedProfile(page);
  await page.goto(`${base}/dashboard`, { waitUntil: 'domcontentloaded' });
  await waitForBoot(page);

  for (const [name, width, height] of [['desktop', 1280, 720], ['mobile', 390, 844]]) {
    await page.setViewportSize({ width, height });

    await mount(page, {});
    await expectVisible('[data-lifecycle-beat="shipping"]');
    assert((await overlay.locator('[data-lifecycle-start-trial]').count()) === 0, `${name}: no trial button`);
    assert(!/trial|7[- ]day/i.test(await overlay.innerText()), `${name}: no trial copy`);
    const card = await page.locator('.wm-lifecycle-card').evaluate((el) => ({
      overflowX: el.scrollWidth > el.clientWidth,
      bottom: el.getBoundingClientRect().bottom,
    }));
    assert(!card.overflowX && card.bottom <= height, `${name}: card fits the viewport`);
    await shot(`${name}-new-signup`);
    await page.keyboard.press('Tab');
    assert(
      await overlay.evaluate((el) => el.contains(document.activeElement) && document.activeElement.matches('button')),
      `${name}: Tab from the opening focus stays in the dialog`,
    );

    await overlay.locator('[data-lifecycle-beat="shipping"]').click();
    await overlay.getByText('You now follow Shipping & Chokepoints.').waitFor();
    await page.waitForFunction(() => window.__offerViews === 1);
    await shot(`${name}-beat-offer`);
    await overlay.locator('[data-lifecycle-focus-tab="countries"]').click();
    await shot(`${name}-countries`);
    await overlay.locator('[data-lifecycle-dismiss]').click();
    assert(
      JSON.stringify(await calls()) ===
        JSON.stringify([['followBeat', 'shipping'], ['markAction', 'beat_followed'], ['markAction', 'dismissed']]),
      `${name}: beat follow and exit recorded`,
    );

    await mount(page, { recentCountryCode: 'JP' });
    await shot(`${name}-recent-country`);
    await overlay.locator('[data-lifecycle-follow]').click();
    await overlay.getByText('You now follow Japan.').waitFor();
    await page.waitForFunction(() => window.__offerViews === 1);
    const pricing = overlay.getByRole('link', { name: /View Pro/ });
    assert((await pricing.getAttribute('href')).endsWith('/pro?wm_reactivate_plan=pro_monthly#pricing'), `${name}: monthly pricing link`);
    assert(await overlay.getByRole('button', { name: 'Continue for free' }).isVisible(), `${name}: free exit`);
    const focused = await page.evaluate(() => document.activeElement?.hasAttribute('data-lifecycle-dismiss'));
    assert(focused, `${name}: focus moves to the exit after the follow`);
    await shot(`${name}-country-followed`);
    await page.keyboard.press('Escape');
    assert((await overlay.count()) === 0, `${name}: Escape closes the screen`);
    assert(
      JSON.stringify(await calls()) ===
        JSON.stringify([['followCountry', 'JP'], ['markAction', 'country_followed'], ['markAction', 'dismissed']]),
      `${name}: country follow and exit recorded`,
    );
  }
}
