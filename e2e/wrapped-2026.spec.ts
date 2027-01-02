import { expect, test } from '@playwright/test';

const VIEWPORTS = [
  { name: 'mobile-390x844', width: 390, height: 844 },
  { name: 'desktop-1440x900', width: 1440, height: 900 },
] as const;

for (const vp of VIEWPORTS) {
  test(`World Wrapped 2026 full user dogfood journey (${vp.name})`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });

    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.goto('/wrapped-2026.html', { waitUntil: 'domcontentloaded' });
    await page.getByTestId('beat-headline').waitFor({ state: 'visible', timeout: 5000 });
    await expect(page).toHaveTitle('WorldMonitor: World Wrapped 2026 — What Actually Hit the World');
    await expect(page.locator('.wrapped-topbar .brand-title')).toHaveText('WORLD WRAPPED 2026');

    // Beat 1: tap April month bar, verify headlines, and verify Beat 1 saves its own Pulse PNG card (not a country receipt)
    await expect(page.getByTestId('beat-headline')).toContainText('36.8 million headlines');
    await page.locator('[data-month-idx="3"]').click();
    await expect(page.getByTestId('month-headlines')).toContainText('Artemis II');
    const pulseDownloadPromise = page.waitForEvent('download');
    await page.getByTestId('beat-export-16x9').click();
    const pulseDownload = await pulseDownloadPromise;
    expect(pulseDownload.suggestedFilename()).toBe('worldmonitor-world-wrapped-2026-pulse-card-16x9.png');

    // On desktop the wheel still turns the card where nothing under the pointer scrolls.
    if (vp.width >= 900) {
      const headline = await page.getByTestId('beat-headline').boundingBox();
      await page.mouse.move(headline!.x + 40, headline!.y + 10);
      await page.mouse.wheel(0, 200);
      await expect(page.locator('.beat-counter')).toContainText('02 / 09');
      await page.waitForTimeout(600);
      await page.mouse.wheel(0, -200);
      await expect(page.locator('.beat-counter')).toContainText('01 / 09');
      await page.waitForTimeout(600);
    }

    // Walk all 9 beats using the real Next button!
    const nextBtn = page.getByTestId('next-beat-btn');
    for (let beat = 1; beat <= 8; beat++) {
      await expect(page.locator('.beat-counter')).toContainText(`0${beat} / 09`);
      await nextBtn.click();
      await expect(page.locator('.beat-counter')).toContainText(`0${beat + 1} / 09`);

      // Check Beat 2 top-bar export saves Beat 2's Hormuz card (not a country receipt)
      if (beat + 1 === 2) {
        const hormuzDownloadPromise = page.waitForEvent('download');
        await page.getByTestId('top-save-card-btn').click();
        const hormuzDownload = await hormuzDownloadPromise;
        const expectedSuffix = vp.width < 768 ? 'story-9x16' : 'card-16x9';
        expect(hormuzDownload.suggestedFilename()).toBe(`worldmonitor-world-wrapped-2026-hormuz-${expectedSuffix}.png`);
      }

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

    // UAE sits on the Strait of Hormuz, leads with its ports, lists all 8 of its verified events & the scatter.
    await page.locator('.country-poster select').selectOption('AE');
    await expect(page.getByTestId('country-headline')).toHaveText('The Strait of Hormuz closed on its oil and ports');
    await expect(questions.locator('.q-lead')).toHaveAttribute('data-question', 'economy');
    await expect(questions).toContainText('Strait of Hormuz');
    await expect(questions).toContainText('IMF estimate for 2026 (published October): economy shrank 3.9%');
    await expect(page.getByTestId('country-cope')).toContainText('Ranked 18th of 167 for resilience');
    await expect(questions.locator('.q-lead .q-strip line')).not.toHaveCount(0);
    const chronicle = page.getByTestId('country-chronicle');
    await expect(chronicle.locator('.chronicle-item')).toHaveCount(8);
    await expect(chronicle.locator('.chronicle-count')).toHaveText('8 VERIFIED EVENTS');
    // Clicking a chronicle story pins its month in the coverage waveform even after the pointer leaves.
    await chronicle.locator('.chronicle-item').first().click();
    await page.mouse.move(10, 10);
    await expect(page.getByTestId('country-attention-wave').locator('.att-col.linked')).toHaveCount(1);
    if (vp.width >= 900) {
      const chronicleTop = await chronicle.evaluate((el) => el.getBoundingClientRect().top);
      expect(chronicleTop).toBeLessThan(vp.height * 0.55);
    }

    // No 1-to-5 scores and no source jargon anywhere on the country page.
    const aeText = await page.locator('.country-poster').innerText();
    expect(aeText).not.toMatch(/UCDP|UNHCR|PortWatch|USGS|GDACS|EONET|\b[1-5]\/5\b/);

    // The World edition lists every verified event of the year in a list that scrolls inside the page.
    await page.locator('.country-poster select').selectOption('GLOBAL');
    await expect(page.getByTestId('country-poster-name')).toHaveText('The World');
    await expect(page.locator('.pill-tab[data-window-code="GLOBAL"]')).toHaveText('World');
    for (const part of ['.poster-identity', '.country-chips', '.country-select', '.window-ctas']) {
      await expect(page.locator(`.country-poster ${part}`)).not.toContainText(/\bEarth\b|planet/i);
    }
    const world = page.getByTestId('country-chronicle');
    await expect(world.locator('.chronicle-item')).toHaveCount(674);
    await expect(world.locator('.chronicle-count')).toHaveText('674 VERIFIED EVENTS');
    await expect(world.locator('.chronicle-month')).toHaveCount(12);
    const scroller = world.locator('.chronicle-scroll');
    const box = await scroller.evaluate((el) => ({ scroll: el.scrollHeight, client: el.clientHeight, view: window.innerHeight }));
    expect(box.scroll).toBeGreaterThan(box.client * 5);
    expect(box.client).toBeLessThan(box.view);
    // Tapping a month in the coverage chart jumps the list to that month.
    await page.getByTestId('country-attention-wave').locator('.att-col').nth(8).click();
    await expect.poll(() => scroller.evaluate((el) => {
      const top = el.getBoundingClientRect().top;
      const row = [...el.querySelectorAll<HTMLElement>('.chronicle-item')].find((r) => r.getBoundingClientRect().bottom > top + 34);
      return Number(row?.dataset.storyMonth);
    })).toBe(9);
    const lit = page.getByTestId('country-attention-wave').locator('.att-col.linked');
    await expect(lit).toHaveCount(1);
    await expect(lit).toHaveAttribute('title', /^September:/);
    // The jump pins nothing: no row is dimmed, and the chart follows the list as it scrolls on.
    await expect(world.locator('.chronicle-item.dimmed')).toHaveCount(0);
    await scroller.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await expect(lit).toHaveAttribute('title', /^December:/);
    await expect(world.locator('.chronicle-item.dimmed')).toHaveCount(0);
    // Wheeling up inside the list scrolls the list. It never drops back to the previous card,
    // not even once the list has reached its first story.
    if (vp.width >= 900) {
      await scroller.scrollIntoViewIfNeeded();
      const sb = await scroller.boundingBox();
      await page.mouse.move(sb!.x + sb!.width / 2, sb!.y + sb!.height / 2);
      const before = await scroller.evaluate((el) => el.scrollTop);
      await page.mouse.wheel(0, -300);
      await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeLessThan(before);
      await page.waitForTimeout(600);
      await expect(page.locator('.beat-counter')).toContainText('09 / 09');
      await scroller.evaluate((el) => { el.scrollTop = 0; });
      await page.mouse.wheel(0, -300);
      await page.waitForTimeout(600);
      await page.mouse.wheel(0, -300);
      await page.waitForTimeout(600);
      await expect(page.locator('.beat-counter')).toContainText('09 / 09');
      await expect(world.locator('.chronicle-count')).toHaveText('674 VERIFIED EVENTS');
      // The same for the keyboard: with a story selected, the up and down arrows scroll the list.
      await scroller.evaluate((el) => { el.scrollTop = 600; });
      await world.locator('.chronicle-item').nth(12).click();
      await page.keyboard.press('ArrowUp');
      await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeLessThan(600);
      await page.keyboard.press('ArrowDown');
      await expect(page.locator('.beat-counter')).toContainText('09 / 09');
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(await world.innerText()).not.toMatch(/UCDP|UNHCR|PortWatch|FRED|USGS|GDACS|EONET/);

    // Venezuela: its own twin earthquake is the defining moment and leads What hit it?.
    await page.locator('.country-poster select').selectOption('VE');
    await expect(page.locator('.poster-defining')).toContainText('7.5');
    await expect(questions.locator('.q-lead .q-big').first()).toHaveText('5,000+');

    // On desktop, wheel-scrolling inside the Beat 9 country dossier must stay on Beat 9.
    if (vp.width >= 900) {
      const slot = page.locator('.instrument-slot');
      const box = await slot.boundingBox();
      expect(box).not.toBeNull();
      await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
      // The card switch ignores a second wheel within half a second, so each wheel waits that out.
      // Sent back to back, the upward wheel was never judged and this check could not fail.
      const stage = page.locator('.wrapped-stage-grid');
      await page.mouse.wheel(0, 200);
      await expect.poll(() => stage.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
      await page.waitForTimeout(600);
      await page.mouse.wheel(0, -200);
      await page.waitForTimeout(600);
      await expect(page.locator('.beat-counter')).toContainText('09 / 09');
      await page.mouse.wheel(0, -2000);
      await page.waitForTimeout(600);
      await page.mouse.wheel(0, -200);
      await page.waitForTimeout(600);
      // Still the country page with the page scrolled back to its top: wheeling up never leaves it.
      await expect(page.locator('.beat-counter')).toContainText('09 / 09');
      expect(await stage.evaluate((el) => el.scrollTop)).toBe(0);
    }

    // Verify 9:16 PNG share download works cleanly
    const downloadPromise = page.waitForEvent('download');
    await page.getByTestId('export-9x16').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toContain('worldmonitor-world-wrapped-2026-receipt-ve-story-9x16.png');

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
