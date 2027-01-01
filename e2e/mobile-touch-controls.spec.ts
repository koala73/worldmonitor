import { expect, test, type Page } from '@playwright/test';

async function openPanels(page: Page) {
  await page.goto('/tests/runtime-harness.html');
  await page.evaluate(async () => {
    await import('/src/styles/base-layer.css');
    const { initI18n } = await import('/src/services/i18n.ts');
    await initI18n();
    const { InvestmentsPanel } = await import('/src/components/InvestmentsPanel.ts');
    const { AirlineIntelPanel } = await import('/src/components/AirlineIntelPanel.ts');
    document.body.replaceChildren(new InvestmentsPanel().getElement(), new AirlineIntelPanel().getElement());
  });
  await page.locator('.fdi-filter-toggle').click();
  await page.locator('[data-tab="prices"]').click();
}

for (const width of [375, 390]) {
  test.describe(`Dashboard at ${width}px`, () => {
    test.use({ viewport: { width, height: width === 375 ? 667 : 844 }, isMobile: true, hasTouch: true });

    test('category chips, shared filters and textareas retain mobile sizing', async ({ page }) => {
      await page.addInitScript(() => {
        localStorage.setItem('wm-layer-warning-dismissed', 'true');
        localStorage.setItem('worldmonitor-mission-preset-dismissed-v1', '1');
      });
      await page.goto('/', { waitUntil: 'domcontentloaded' });
      const chips = page.locator('.mobile-panel-nav-chip');
      // MobilePanelNav.refresh replaces the chip list during dashboard startup.
      await expect.poll(() => chips.evaluateAll(els =>
        els.length ? Math.min(...els.map(el => el.getBoundingClientRect().height)) : 0,
      ), { timeout: 20000 }).toBeGreaterThanOrEqual(44);

      // These shared selectors are used outside the Investments and Airline panels.
      const sizes = await page.locator('#panelsGrid').evaluate(grid => {
        const panel = document.createElement('section');
        panel.className = 'panel';
        const filter = document.createElement('button');
        filter.className = 'panel-filter';
        filter.textContent = 'All';
        const fields = ['deduction-input', 'deduction-geo-input', 'chat-analyst-input'].map(name => {
          const field = document.createElement('textarea');
          field.className = 'panel-input ' + name;
          return field;
        });
        panel.append(filter, ...fields);
        grid.prepend(panel);
        const result = { height: filter.offsetHeight, fonts: fields.map(el => getComputedStyle(el).fontSize) };
        panel.remove();
        return result;
      });
      expect(sizes.height).toBeGreaterThanOrEqual(44);
      expect(sizes.fonts).toEqual(['16px', '16px', '16px']);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    });
  });
}

for (const [width, touch] of [[375, true], [390, true], [667, false], [844, true], [1440, false]] as const) {
  test.describe(`Panel controls at ${width}px, touch=${touch}`, () => {
    test.use({ viewport: { width, height: 800 }, isMobile: touch, hasTouch: touch });

    test('Investments and Airline controls fit their content and pointer type', async ({ page }) => {
      await openPanels(page);
      const country = page.locator('[data-filter="investingCountry"]');
      await expect(country).toBeVisible();
      const mobileSizing = touch || width <= 768;
      if (!mobileSizing) {
        for (const selector of ['.panel-tab', '.fdi-filter', '#priceFromInput']) {
          const control = page.locator(selector).first();
          await expect(control).toHaveCSS('font-size', '11px');
          expect(await control.evaluate(el => el.getBoundingClientRect().height)).toBeLessThan(44);
        }
        return;
      }

      const controls = page.locator('.fdi-search, .fdi-filter, .price-input');
      await expect(controls).toHaveCount(9);
      for (const control of await controls.all()) {
        await expect(control).toHaveCSS('font-size', '16px');
        const size = await control.evaluate(el => {
          const style = getComputedStyle(el);
          return {
            height: el.getBoundingClientRect().height,
            textHeight: el.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom),
            lineHeight: parseFloat(style.lineHeight),
          };
        });
        expect(size.textHeight).toBeGreaterThanOrEqual(Math.floor(size.lineHeight));
        if (touch) expect(size.height).toBeGreaterThanOrEqual(44);
      }
      if (touch) {
        for (const button of await page.locator('.panel-tab, .fdi-filter-toggle, .fdi-sort').all()) {
          expect(await button.evaluate(el => el.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
        }
        expect(await page.locator('.fdi-filter-toggle').evaluate(el => el.getBoundingClientRect().width)).toBeGreaterThanOrEqual(44);
      }

      // A select can clip its selected text even when its box fits the panel.
      await page.locator('#priceFromInput').fill('DXB');
      const cabin = page.locator('#priceCabinSelect');
      await cabin.selectOption('PREMIUM_ECONOMY');
      for (const select of [country, cabin]) {
        const fit = await select.evaluate((el: HTMLSelectElement) => {
          const style = getComputedStyle(el);
          const ctx = document.createElement('canvas').getContext('2d')!;
          ctx.font = style.font;
          const label = el.selectedOptions[0]!.text;
          const text = style.textTransform === 'uppercase' ? label.toUpperCase() : label;
          return {
            label,
            needed: ctx.measureText(text).width,
            available: el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
          };
        });
        expect(fit.label).toContain(select === country ? '🌐' : 'Premium Economy');
        expect(fit.available, fit.label).toBeGreaterThanOrEqual(fit.needed);
      }
      expect(await page.locator('.price-controls').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      for (const [selector, minimum] of [['#priceFromInput', 72], ['#priceDepInput', 160], ['#priceCabinSelect', 140]] as const) {
        expect(await page.locator(selector).evaluate(el => el.getBoundingClientRect().width)).toBeGreaterThanOrEqual(minimum);
      }
      await page.locator('[data-price-mode="dates"]').click();
      const days = page.locator('#datesTripDurInput');
      await days.fill('14');
      expect(await days.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      for (const row of await page.locator('.fdi-filters, .price-controls, .panel-content').all()) {
        expect(await row.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      }
      await country.evaluate(el => el.closest<HTMLElement>('.panel')!.style.setProperty('--wm-panel-font-scale', '2'));
      await expect(country).toHaveCSS('font-size', '22px');
    });
  });
}
