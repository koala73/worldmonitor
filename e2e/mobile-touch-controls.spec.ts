import { expect, test, type Page } from '@playwright/test';

async function openDashboard(page: Page): Promise<void> {
  await page.addInitScript(() => {
    localStorage.setItem('wm-layer-warning-dismissed', 'true');
    localStorage.setItem('worldmonitor-mission-preset-dismissed-v1', '1');
  });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.locator('#panelsGrid').waitFor({ timeout: 20000 });
}

async function measureSharedPanelControls(page: Page) {
  return page.evaluate(() => {
    const grid = document.getElementById('panelsGrid');
    if (!grid) throw new Error('#panelsGrid not found');

    const probePanel = document.createElement('section');
    probePanel.className = 'panel';
    probePanel.dataset.panel = 'touch-probe';

    const content = document.createElement('div');
    content.className = 'panel-content';

    const tabs = document.createElement('div');
    tabs.className = 'panel-tabs';
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.className = 'panel-tab active';
    tab.textContent = 'Overview';
    tabs.appendChild(tab);

    const filters = document.createElement('div');
    filters.className = 'panel-filters';
    const filterBtn = document.createElement('button');
    filterBtn.type = 'button';
    filterBtn.className = 'panel-filter active';
    filterBtn.textContent = 'All';
    filters.appendChild(filterBtn);

    const fdiFilters = document.createElement('div');
    fdiFilters.className = 'fdi-filters fdi-filters-open';

    const selectEl = document.createElement('select');
    selectEl.className = 'panel-select fdi-filter';
    selectEl.setAttribute('aria-label', 'Filter probe');
    const opt = document.createElement('option');
    opt.value = 'all';
    opt.textContent = 'All Sectors';
    selectEl.appendChild(opt);

    const selectEl2 = document.createElement('select');
    selectEl2.className = 'panel-select fdi-filter';
    selectEl2.setAttribute('aria-label', 'Filter probe 2');
    const opt2 = document.createElement('option');
    opt2.value = 'all';
    opt2.textContent = 'All Countries';
    selectEl2.appendChild(opt2);

    fdiFilters.append(selectEl, selectEl2);

    const inputEl = document.createElement('input');
    inputEl.type = 'text';
    inputEl.className = 'panel-input';
    inputEl.placeholder = 'Filter...';

    const textareaEl = document.createElement('textarea');
    textareaEl.className = 'panel-input deduction-input';
    textareaEl.placeholder = 'Context...';

    const geoTextareaEl = document.createElement('textarea');
    geoTextareaEl.className = 'panel-input deduction-geo-input';
    geoTextareaEl.placeholder = 'Geo...';

    const chatTextareaEl = document.createElement('textarea');
    chatTextareaEl.className = 'panel-input chat-analyst-input';
    chatTextareaEl.placeholder = 'Ask analyst...';

    const priceControls = document.createElement('div');
    priceControls.className = 'price-controls';
    const priceFrom = document.createElement('input');
    priceFrom.className = 'price-input panel-input';
    priceFrom.setAttribute('maxlength', '3');
    priceFrom.style.width = '54px';
    const priceDep = document.createElement('input');
    priceDep.className = 'price-input panel-input';
    priceDep.type = 'date';
    priceDep.style.width = '128px';
    const priceCabin = document.createElement('select');
    priceCabin.className = 'price-input panel-select';
    priceCabin.style.width = '110px';
    const cabinOpt = document.createElement('option');
    cabinOpt.value = 'ECONOMY';
    cabinOpt.textContent = 'Economy';
    priceCabin.appendChild(cabinOpt);
    priceControls.append(priceFrom, priceDep, priceCabin);

    const fdiToggle = document.createElement('button');
    fdiToggle.type = 'button';
    fdiToggle.className = 'fdi-filter-toggle';
    fdiToggle.textContent = 'F';

    const fdiSort = document.createElement('button');
    fdiSort.type = 'button';
    fdiSort.className = 'fdi-sort';
    fdiSort.textContent = 'Amount';

    content.append(
      tabs,
      filters,
      fdiFilters,
      inputEl,
      textareaEl,
      geoTextareaEl,
      chatTextareaEl,
      priceControls,
      fdiToggle,
      fdiSort,
    );
    probePanel.appendChild(content);
    grid.prepend(probePanel);

    const measure = (el: HTMLElement) => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return {
        height: rect.height,
        width: rect.width,
        right: rect.right,
        fontSize: Number.parseFloat(style.fontSize),
      };
    };

    const panelRect = probePanel.getBoundingClientRect();
    const result = {
      tab: measure(tab),
      filter: measure(filterBtn),
      select: measure(selectEl),
      select2: measure(selectEl2),
      input: measure(inputEl),
      textarea: measure(textareaEl),
      geoTextarea: measure(geoTextareaEl),
      chatTextarea: measure(chatTextareaEl),
      priceFrom: measure(priceFrom),
      priceDep: measure(priceDep),
      priceCabin: measure(priceCabin),
      fdiToggle: measure(fdiToggle),
      fdiSort: measure(fdiSort),
      panelClientWidth: probePanel.clientWidth,
      panelScrollWidth: probePanel.scrollWidth,
      contentClientWidth: content.clientWidth,
      contentScrollWidth: content.scrollWidth,
      panelRight: panelRect.right,
      docClientWidth: document.documentElement.clientWidth,
      docScrollWidth: document.documentElement.scrollWidth,
    };

    probePanel.remove();
    return result;
  });
}

for (const { width, height } of [
  { width: 375, height: 667 },
  { width: 390, height: 844 },
]) {
  test.describe(`Mobile touch controls & overflow (${width}x${height})`, () => {
    test.use({ viewport: { width, height }, isMobile: true, hasTouch: true });

    test('shared panel controls and category chips meet 44px touch targets with 16px inputs and no horizontal overflow', async ({ page }) => {
      await openDashboard(page);

      const navChips = page.locator('.mobile-panel-nav-chip');
      await expect(navChips.first()).toBeVisible({ timeout: 20000 });

      const chipHeights = await navChips.evaluateAll((els) =>
        els.map((el) => el.getBoundingClientRect().height),
      );
      expect(chipHeights.length).toBeGreaterThan(0);
      for (const h of chipHeights) {
        expect(h).toBeGreaterThanOrEqual(44);
      }

      const controls = await measureSharedPanelControls(page);
      expect(controls.tab.height).toBeGreaterThanOrEqual(44);
      expect(controls.filter.height).toBeGreaterThanOrEqual(44);
      expect(controls.select.height).toBeGreaterThanOrEqual(44);
      expect(controls.input.height).toBeGreaterThanOrEqual(44);
      expect(controls.fdiToggle.height).toBeGreaterThanOrEqual(44);
      expect(controls.fdiToggle.width).toBeGreaterThanOrEqual(44);
      expect(controls.fdiSort.height).toBeGreaterThanOrEqual(44);

      expect(controls.select.fontSize).toBeGreaterThanOrEqual(16);
      expect(controls.input.fontSize).toBeGreaterThanOrEqual(16);
      expect(controls.textarea.fontSize).toBeGreaterThanOrEqual(16);
      expect(controls.geoTextarea.fontSize).toBeGreaterThanOrEqual(16);
      expect(controls.chatTextarea.fontSize).toBeGreaterThanOrEqual(16);

      expect(controls.priceFrom.width).toBeGreaterThanOrEqual(72);
      expect(controls.priceDep.width).toBeGreaterThanOrEqual(160);
      expect(controls.priceCabin.width).toBeGreaterThanOrEqual(140);
      expect(controls.priceFrom.right).toBeLessThanOrEqual(controls.panelRight);
      expect(controls.priceDep.right).toBeLessThanOrEqual(controls.panelRight);
      expect(controls.priceCabin.right).toBeLessThanOrEqual(controls.panelRight);

      expect(controls.panelScrollWidth).toBeLessThanOrEqual(controls.panelClientWidth);
      expect(controls.contentScrollWidth).toBeLessThanOrEqual(controls.contentClientWidth);
      expect(controls.select.right).toBeLessThanOrEqual(controls.panelRight);
      expect(controls.select2.right).toBeLessThanOrEqual(controls.panelRight);
      expect(controls.docScrollWidth).toBeLessThanOrEqual(controls.docClientWidth);
    });
  });
}

test.describe('Desktop panel controls regression check (1440x900)', () => {
  test.use({ viewport: { width: 1440, height: 900 }, isMobile: false, hasTouch: false });

  test('desktop shared panel controls keep compact sizing', async ({ page }) => {
    await openDashboard(page);
    const controls = await measureSharedPanelControls(page);
    expect(controls.select.height).toBeLessThan(44);
    expect(controls.tab.height).toBeLessThan(44);
    expect(controls.filter.height).toBeLessThan(44);
    expect(controls.select.fontSize).toBeLessThan(16);
  });
});
