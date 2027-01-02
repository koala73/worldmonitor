import { expect, test } from '@playwright/test';

const VIEWPORTS = [
  { name: 'mobile-390x844', width: 390, height: 844 },
  { name: 'desktop-1440x900', width: 1440, height: 900 },
] as const;

for (const vp of VIEWPORTS) {
  test(`Earth Wrapped 2026 full user dogfood journey (${vp.name})`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });

    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.goto('/wrapped-2026.html', { waitUntil: 'domcontentloaded' });
    await page.getByTestId('beat-headline').waitFor({ state: 'visible', timeout: 5000 });

    // Beat 1: tap April month bar and verify real verified April headlines render
    await expect(page.getByTestId('beat-headline')).toContainText('36.8 million headlines');
    await page.locator('[data-month-idx="3"]').click();
    await expect(page.getByTestId('month-headlines')).toContainText('Artemis II');

    // Walk all 9 beats using the real Next button!
    const nextBtn = page.getByTestId('next-beat-btn');
    for (let beat = 1; beat <= 8; beat++) {
      await expect(page.locator('.beat-counter')).toContainText(`0${beat} / 09`);
      await nextBtn.click();
      await expect(page.locator('.beat-counter')).toContainText(`0${beat + 1} / 09`);

      // Check Beat 3 scrubber
      if (beat + 1 === 3) {
        await page.locator('[data-decoy-date="2026-04-19"]').click();
        await expect(page.locator('.decoy-wire')).toContainText('2 ships');
      }

      // Check Beat 5 uses plain-English "Armed Conflicts" & never leaks "UCDP" on main screen
      if (beat + 1 === 5) {
        const bodyText = await page.locator('.wrapped-stage-grid').innerText();
        expect(bodyText).toContain('Armed Conflicts');
        expect(bodyText).not.toContain('UCDP');
      }

      // Check Beat 6 interactive quiz reveal
      if (beat + 1 === 6) {
        await page.locator('[data-trap-choice="over"]').click();
        await expect(page.locator('.ratio-bars')).toContainText('1,227 sites');
        await expect(page.locator('.ratio-bars')).toContainText('~25 headlines');
      }
    }

    // Now on Beat 9 (Your Country's 2026): verify non-overlap on mobile & smart country story
    await expect(page.locator('.beat-counter')).toContainText('09 / 09');
    await expect(nextBtn).toContainText('Replay');

    if (vp.width < 900) {
      const boxes = await page.evaluate(() => {
        const n = document.querySelector('.narrative-slot')?.getBoundingClientRect();
        const i = document.querySelector('.instrument-slot')?.getBoundingClientRect();
        return n && i ? { nBottom: n.bottom, iTop: i.top } : null;
      });
      expect(boxes).not.toBeNull();
      expect(boxes!.nBottom).toBeLessThanOrEqual(boxes!.iTop + 1);
    }

    // Lebanon: deaths lead, displacement is named, ports answer the economy, no Hormuz and no earthquake.
    await page.locator('[data-window-code="LB"]').click();
    await expect(page.getByTestId('country-poster-name')).toHaveText('Lebanon');
    const questions = page.getByTestId('country-questions');
    await expect(questions.locator('.q-lead')).toHaveAttribute('data-question', 'hit');
    await expect(questions.locator('.q-lead .q-big').first()).toHaveText('4,474');
    const lbText = await questions.innerText();
    expect(lbText).toContain('1 million+ displaced');
    expect(lbText).toContain('Beirut');
    expect(lbText).toContain('−19.8%');
    expect(lbText).toContain('The IMF published no 2026 estimate for Lebanon');
    expect(lbText.toLowerCase()).not.toContain('hormuz');
    expect(lbText.toLowerCase()).not.toContain('earthquake');
    await expect(page.getByTestId('country-cope')).toHaveCount(0);
    await expect(page.getByTestId('country-attention-wave')).toContainText('Apr 9');
    await expect(page.getByTestId('country-orbit')).toContainText('Israel');

    // Click a co-named country to jump straight to it.
    await page.getByTestId('country-orbit').locator('button').first().click();
    await expect(page.getByTestId('country-poster-name')).not.toHaveText('Lebanon');

    // UAE sits on the Strait of Hormuz, leads with its ports, and shows the scatter.
    await page.locator('[data-window-code="AE"]').click();
    await expect(page.getByTestId('country-headline')).toHaveText('Its ports went quiet');
    await expect(questions.locator('.q-lead')).toHaveAttribute('data-question', 'economy');
    await expect(questions).toContainText('Strait of Hormuz');
    await expect(questions).toContainText('IMF estimate for 2026 (published October): economy shrank 3.9%');
    await expect(page.getByTestId('country-cope')).toContainText('Ranked 18th of 167 for resilience');
    await expect(questions.locator('.q-lead .q-strip line')).not.toHaveCount(0);

    // No 1-to-5 scores and no source jargon anywhere on the country page.
    const aeText = await page.locator('.country-poster').innerText();
    expect(aeText).not.toMatch(/UCDP|UNHCR|PortWatch|USGS|GDACS|EONET|\b[1-5]\/5\b/);

    // Venezuela: its own twin earthquake is the defining moment and leads What hit it?.
    await page.locator('[data-window-code="VE"]').click();
    await expect(page.locator('.poster-defining')).toContainText('7.5');
    await expect(questions.locator('.q-lead .q-big').first()).toHaveText('5,000+');

    // On desktop, wheel-scrolling inside the Beat 9 country dossier must stay on Beat 9.
    if (vp.width >= 900) {
      const slot = page.locator('.instrument-slot');
      const box = await slot.boundingBox();
      expect(box).not.toBeNull();
      await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
      await page.mouse.wheel(0, 200);
      await page.mouse.wheel(0, -200);
      await expect(page.locator('.beat-counter')).toContainText('09 / 09');
    }

    // Verify 9:16 PNG share download works cleanly
    const downloadPromise = page.waitForEvent('download');
    await page.getByTestId('export-9x16').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toContain('worldmonitor-earth-wrapped-2026-receipt-ve-story-9x16.png');

    // Verify Sources & data drawer opens, shows data-date caveats on the happy path, omits dead Explorer links by default, and restores focus on close
    const inspectBtn = page.getByTestId('inspect-signal-btn');
    await inspectBtn.focus();
    await inspectBtn.click();
    await expect(page.locator('.inspect-sheet')).toBeVisible();
    await expect(page.locator('.inspect-sheet')).toContainText('Ship calls compare 1 Jan to 27 Dec');
    await expect(page.locator('.inspect-sheet [data-explorer-link="true"]')).toHaveCount(0);
    await page.locator('.inspect-close').click();
    await expect(page.locator('.inspect-sheet')).toBeHidden();
    await expect(inspectBtn).toBeFocused();

    // Verify desktop 900px breakpoint (including short 900x500 viewport) keeps controls reachable and inside the viewport
    if (vp.width >= 900) {
      await page.setViewportSize({ width: 900, height: 500 });
      const fit = await page.evaluate(() => {
        const slot = document.querySelector('.instrument-slot')?.getBoundingClientRect();
        const grid = document.querySelector('.wrapped-stage-grid');
        return {
          right: slot ? Math.round(slot.right) : 0,
          vw: window.innerWidth,
          overflow: document.documentElement.scrollWidth > window.innerWidth,
          overflowY: grid ? getComputedStyle(grid).overflowY : '',
        };
      });
      expect(fit.overflow).toBe(false);
      expect(fit.right).toBeLessThanOrEqual(fit.vw);
      expect(fit.overflowY).toBe('auto');
      await page.setViewportSize({ width: vp.width, height: vp.height });
    }

    // Verify Space on a focused button activates it (Replay -> Beat 1) instead of toggling pause
    await nextBtn.focus();
    await page.keyboard.press('Space');
    await expect(page.locator('.beat-counter')).toContainText('01 / 09');

    // Zero horizontal overflow & zero errors
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(overflow).toBe(false);
    expect(errors).toEqual([]);
  });
}
