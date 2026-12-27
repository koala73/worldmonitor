import { expect, test, type Page } from '@playwright/test';
import { acceptTesterKeySession } from './helpers/accept-tester-key-session';

type MockWidgetResponse = {
  delayMs?: number;
  endpoint: string;
  title: string;
  html: string;
};

const widgetKey = 'test-widget-key';
const createPrompt = "Show me today's crude oil price versus gold";
const modifyPrompt = 'Turn this into a flight delay summary instead';

function expectLegacyWidgetHeaderIfPresent(headers: Record<string, string>): void {
  const header = headers['x-widget-key'];
  if (header !== undefined) expect(header).toBe(widgetKey);
}

function buildTallWidgetHtml(title: string, markerClass: string): string {
  const rows = Array.from({ length: 24 }, (_, index) => {
    const value = 80 + index;
    return `
      <div class="market-item" style="padding: 12px; border: 1px solid rgba(255,255,255,0.08); border-radius: 10px;">
        <div class="market-item-name">${title} ${index + 1}</div>
        <div class="market-item-price">$${value}</div>
      </div>
    `;
  }).join('');

  return `
    <div class="${markerClass}" data-widget-marker="${markerClass}" style="display:grid;gap:12px;">
      <div
        class="escape-banner"
        style="position:fixed;top:0;left:0;width:200vw;height:44px;background:#ff4444;color:#fff;z-index:9999;"
      >
        escape banner
      </div>
      <div class="economic-header" style="display:grid;gap:4px;">
        <strong>${title}</strong>
        <span>Live WorldMonitor snapshot</span>
      </div>
      <div class="economic-grid" style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;">
        ${rows}
      </div>
      <div class="economic-footer">
        <span>Source: WorldMonitor</span>
      </div>
    </div>
  `;
}

function buildWidgetSseResponse({ endpoint, title, html }: MockWidgetResponse): string {
  return [
    { type: 'tool_call', endpoint },
    { type: 'html_complete', html },
    { type: 'done', title },
  ]
    .map((payload) => `data: ${JSON.stringify(payload)}\n\n`)
    .join('');
}

async function installWidgetAgentMocks(
  page: Page,
  responses: MockWidgetResponse[],
  requestBodies: unknown[] = [],
  healthDelayMs = 0,
): Promise<void> {
  await page.route('**/widget-agent/health', async (route) => {
    if (healthDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, healthDelayMs));
    }

    expectLegacyWidgetHeaderIfPresent(route.request().headers());
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        agentEnabled: true,
        widgetKeyConfigured: true,
        anthropicConfigured: true,
        // #1975 removed the basic create flow; the builder only runs the PRO path.
        proKeyConfigured: true,
      }),
    });
  });

  let responseIndex = 0;
  await page.route('**/widget-agent', async (route) => {
    const body = route.request().postDataJSON();
    requestBodies.push(body);

    const response = responses[responseIndex];
    if (!response) {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Unexpected extra widget-agent call' }),
      });
      return;
    }

    responseIndex += 1;
    if ((response.delayMs ?? 0) > 0) {
      await new Promise((resolve) => setTimeout(resolve, response.delayMs));
    }

    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      headers: {
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      },
      body: buildWidgetSseResponse(response),
    });
  });
}

const proWidgetKey = 'test-pro-widget-key';

function buildProWidgetBody(title: string, markerClass: string): string {
  return `<div class="${markerClass}" data-widget-marker="${markerClass}">
  <h2 style="color:#e0e0e0;margin:0 0 12px">${title}</h2>
  <canvas id="myChart" style="max-height:300px"></canvas>
  <script>
    const DATA = { labels: ['Jan','Feb','Mar'], values: [10,20,30] };
    const ctx = document.getElementById('myChart').getContext('2d');
    new Chart(ctx, {
      type: 'bar',
      data: { labels: DATA.labels, datasets: [{ label: '${title}', data: DATA.values }] }
    });
  </script>
</div>`;
}

async function installProWidgetAgentMocks(
  page: Page,
  responses: MockWidgetResponse[],
  requestBodies: unknown[] = [],
  proKeyConfigured = true,
): Promise<void> {
  await page.route('**/widget-agent/health', async (route) => {
    expectLegacyWidgetHeaderIfPresent(route.request().headers());
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        agentEnabled: true,
        widgetKeyConfigured: true,
        anthropicConfigured: true,
        proKeyConfigured,
      }),
    });
  });

  let responseIndex = 0;
  await page.route('**/widget-agent', async (route) => {
    const body = route.request().postDataJSON();
    requestBodies.push(body);

    const response = responses[responseIndex];
    if (!response) {
      await route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"Unexpected call"}' });
      return;
    }
    responseIndex += 1;

    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      headers: { 'cache-control': 'no-cache', connection: 'keep-alive' },
      body: buildWidgetSseResponse(response),
    });
  });
}

async function closeMissionPresetPromptIfOpen(page: Page): Promise<void> {
  const closeButton = page.locator('.mission-preset-popover [data-mission-close]');
  if (await closeButton.isVisible({ timeout: 1_000 }).catch(() => false)) {
    await closeButton.click({ force: true });
    await expect(page.locator('.mission-preset-popover')).toBeHidden({ timeout: 5_000 });
  }
}

async function clickWidgetBuilderBlock(page: Page, selector: string): Promise<void> {
  await expect(page.locator('html')).toHaveAttribute('data-wm-event-handlers-ready', 'true', { timeout: 45_000 });
  await expect(page.locator(selector)).toBeVisible({ timeout: 30_000 });
  await closeMissionPresetPromptIfOpen(page);
  await page.locator(selector).click();
}

test.describe('AI widget builder', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript((key) => {
      if (!sessionStorage.getItem('__widget_e2e_init__')) {
        localStorage.clear();
        sessionStorage.clear();
        localStorage.setItem('worldmonitor-variant', 'happy');
        localStorage.setItem('worldmonitor-mission-preset-dismissed-v1', '1');
        localStorage.setItem('wm-widget-key', key);
        sessionStorage.setItem('__widget_e2e_init__', '1');
        return;
      }

      if (!localStorage.getItem('wm-widget-key')) {
        localStorage.setItem('wm-widget-key', key);
      }
    }, widgetKey);
    await acceptTesterKeySession(page, { widget: true, pro: false });
  });

  test('keeps save disabled after an invalid completion error', async ({ page }) => {
    await installProWidgetAgentMocks(page, []);
    const message = 'Widget generation incomplete: expected nonempty HTML inside complete widget-html markers.';
    await page.route('**/widget-agent', route => route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: `data: ${JSON.stringify({ type: 'error', message })}\n\n`,
    }));

    await page.goto('/');
    await clickWidgetBuilderBlock(page, '#panelsGrid .ai-widget-block');
    const modal = page.locator('.widget-chat-modal');
    await modal.locator('.widget-chat-input').fill(createPrompt);
    await expect(modal.locator('.widget-chat-send')).toBeEnabled();
    await modal.locator('.widget-chat-send').click();

    await expect(modal.locator('.widget-chat-footer')).toContainText(message);
    await expect(modal.locator('.widget-chat-send')).toBeEnabled();
    await expect(modal.locator('.widget-chat-action-btn')).toBeDisabled();
    await expect(modal.locator('.widget-chat-preview-frame')).toHaveCount(0);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('wm-custom-widgets') || '[]'))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// PRO tier widget tests
// ---------------------------------------------------------------------------
test.describe('AI widget builder — PRO tier', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(
      ({ wKey, pKey }: { wKey: string; pKey: string }) => {
        if (!sessionStorage.getItem('__widget_pro_e2e_init__')) {
          localStorage.clear();
          sessionStorage.clear();
          localStorage.setItem('worldmonitor-variant', 'happy');
          localStorage.setItem('worldmonitor-mission-preset-dismissed-v1', '1');
          localStorage.setItem('wm-widget-key', wKey);
          localStorage.setItem('wm-pro-key', pKey);
          sessionStorage.setItem('__widget_pro_e2e_init__', '1');
          return;
        }
        if (!localStorage.getItem('wm-widget-key')) localStorage.setItem('wm-widget-key', wKey);
        if (!localStorage.getItem('wm-pro-key')) localStorage.setItem('wm-pro-key', pKey);
      },
      { wKey: widgetKey, pKey: proWidgetKey },
    );
    await acceptTesterKeySession(page);
  });

  test('shows the PRO builder when the tester-key session check resolves after boot', async ({ page }) => {
    // The key-session exchange can land after auth settles, and no auth or entitlement event follows.
    // Hold every session answer until the dashboard is ready with the block hidden, then release.
    // The client aborts a session request after 10s and does not retry, so the hold ends by 8s.
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let holdExpired = false;
    await page.route('**/api/wm-session', async (route) => {
      await Promise.race([released, new Promise<void>((resolve) => setTimeout(() => { holdExpired = true; resolve(); }, 8_000))]);
      if (route.request().method() !== 'GET') return route.fulfill({ json: { exp: Date.now() + 3_600_000 } });
      await route.fulfill({ json: { widget: true, pro: true }, headers: { 'Cache-Control': 'no-store' } });
    });
    await page.goto('/');
    await expect(page.locator('html')).toHaveAttribute('data-wm-event-handlers-ready', 'true', { timeout: 45_000 });
    const block = page.locator('#panelsGrid .ai-widget-block-pro');
    await expect(block).toHaveCount(1);
    await expect(block).toBeHidden();
    expect(holdExpired, 'the dashboard became ready before the held session answer was due').toBe(false);
    release();
    await expect(block).toBeVisible({ timeout: 15_000 });
  });

  test('creates a PRO widget: iframe renders with allow-scripts sandbox and PRO badge visible', async ({
    page,
  }) => {
    const proHtml = buildProWidgetBody('Oil vs Gold Interactive', 'pro-oil-gold');
    await installProWidgetAgentMocks(page, [
      {
        endpoint: '/rpc/worldmonitor.markets.v1.MarketsService/GetCommodities',
        title: 'Oil vs Gold Interactive',
        html: proHtml,
      },
    ]);

    await page.goto('/');
    await clickWidgetBuilderBlock(page, '#panelsGrid .ai-widget-block-pro');

    const modal = page.locator('.widget-chat-modal');
    await expect(modal).toBeVisible();
    await expect(modal.locator('.widget-pro-badge')).toBeVisible();

    await expect(modal.locator('.widget-chat-readiness')).toContainText('Connected', { timeout: 15000 });
    await modal.locator('.widget-chat-input').fill('Interactive chart comparing oil and gold prices');
    await modal.locator('.widget-chat-send').click();

    await expect(modal.locator('.widget-chat-action-btn')).toBeEnabled({ timeout: 30000 });
    await expect(modal.locator('.widget-chat-preview')).toContainText('Oil vs Gold Interactive');

    // PRO preview shows iframe (not basic .wm-widget-generated)
    const previewIframe = modal.locator('.widget-chat-preview iframe');
    await expect(previewIframe).toBeVisible();
    const sandboxAttr = await previewIframe.getAttribute('sandbox');
    expect(sandboxAttr).toBe('allow-scripts');
    expect(sandboxAttr).not.toContain('allow-same-origin');

    await modal.locator('.widget-chat-action-btn').click();

    const widgetPanel = page.locator('.custom-widget-panel', {
      has: page.locator('.panel-title', { hasText: 'Oil vs Gold Interactive' }),
    });
    await expect(widgetPanel).toBeVisible({ timeout: 20000 });
    await expect(widgetPanel.locator('.widget-pro-badge')).toBeVisible();

    const panelIframe = widgetPanel.locator('iframe[sandbox="allow-scripts"]');
    await expect(panelIframe).toBeVisible();
    const iframeHeight = await panelIframe.evaluate((el) => el.getBoundingClientRect().height);
    expect(iframeHeight).toBeGreaterThanOrEqual(390);
  });

  test('PRO widget persists HTML in the main array and survives reload', async ({
    page,
  }) => {
    const proHtml = buildProWidgetBody('Crypto Table', 'pro-crypto');
    await installProWidgetAgentMocks(page, [
      {
        endpoint: '/rpc/worldmonitor.markets.v1.MarketsService/GetCommodities',
        title: 'Crypto Table',
        html: proHtml,
      },
    ]);

    await page.goto('/');
    await clickWidgetBuilderBlock(page, '#panelsGrid .ai-widget-block-pro');

    const modal = page.locator('.widget-chat-modal');
    await expect(modal.locator('.widget-chat-readiness')).toContainText('Connected', { timeout: 15000 });
    await modal.locator('.widget-chat-input').fill('Sortable crypto price table');
    await modal.locator('.widget-chat-send').click();
    await expect(modal.locator('.widget-chat-action-btn')).toBeEnabled({ timeout: 30000 });
    await modal.locator('.widget-chat-action-btn').click();

    await expect(page.locator('.custom-widget-panel', {
      has: page.locator('.panel-title', { hasText: 'Crypto Table' }),
    })).toBeVisible({ timeout: 20000 });

    const storage = await page.evaluate(() => {
      const widgets = JSON.parse(localStorage.getItem('wm-custom-widgets') || '[]') as Array<{
        id: string;
        title: string;
        tier?: string;
        html?: string;
      }>;
      const entry = widgets.find((w) => w.title === 'Crypto Table');
      if (!entry) return null;
      const proHtmlStored = localStorage.getItem(`wm-pro-html-${entry.id}`);
      return { entry, proHtmlStored };
    });

    expect(storage).not.toBeNull();
    // Main array is canonical; the legacy side key should not be needed for new saves.
    expect(storage!.entry.tier).toBe('pro');
    expect(storage!.entry.html).toContain('pro-crypto');
    expect(storage!.proHtmlStored).toBeNull();

    await page.reload();
    // The widget can boot as a placeholder below the fold, which loads only once it is on screen (#13039).
    const restoredShell = page.locator(`#panelsGrid [data-panel="${storage!.entry.id}"]`);
    await expect(restoredShell).toHaveCount(1, { timeout: 20000 });
    await restoredShell.scrollIntoViewIfNeeded();
    await expect(page.locator('.custom-widget-panel', {
      has: page.locator('.panel-title', { hasText: 'Crypto Table' }),
    })).toBeVisible({ timeout: 20000 });
  });

  test('modify PRO widget: tier preserved, history passed to server', async ({ page }) => {
    const requestBodies: unknown[] = [];
    await installProWidgetAgentMocks(
      page,
      [
        {
          endpoint: '/rpc/worldmonitor.markets.v1.MarketsService/GetCommodities',
          title: 'Oil vs Gold Interactive',
          html: buildProWidgetBody('Oil vs Gold Interactive', 'pro-oil-gold'),
        },
        {
          endpoint: '/rpc/worldmonitor.aviation.v1.AviationService/GetAirportDelays',
          title: 'Flight Interactive',
          html: buildProWidgetBody('Flight Interactive', 'pro-flight'),
        },
      ],
      requestBodies,
    );

    await page.goto('/');
    await clickWidgetBuilderBlock(page, '#panelsGrid .ai-widget-block-pro');

    const modal = page.locator('.widget-chat-modal');
    await expect(modal.locator('.widget-chat-readiness')).toContainText('Connected', { timeout: 15000 });
    await modal.locator('.widget-chat-input').fill('Interactive oil gold chart');
    await modal.locator('.widget-chat-send').click();
    await expect(modal.locator('.widget-chat-action-btn')).toBeEnabled({ timeout: 30000 });
    await modal.locator('.widget-chat-action-btn').click();

    const widgetPanel = page.locator('.custom-widget-panel', {
      has: page.locator('.panel-title', { hasText: 'Oil vs Gold Interactive' }),
    });
    await expect(widgetPanel).toBeVisible({ timeout: 20000 });

    await widgetPanel.locator('.panel-widget-chat-btn').click();
    const modifyModal = page.locator('.widget-chat-modal');
    await expect(modifyModal).toBeVisible();
    await expect(modifyModal.locator('.widget-pro-badge')).toBeVisible();

    await modifyModal.locator('.widget-chat-input').fill('Turn into flight delay interactive chart');
    await modifyModal.locator('.widget-chat-send').click();
    await expect(modifyModal.locator('.widget-chat-action-btn')).toBeEnabled({ timeout: 30000 });
    await modifyModal.locator('.widget-chat-action-btn').click();

    await expect(page.locator('.custom-widget-panel', {
      has: page.locator('.panel-title', { hasText: 'Flight Interactive' }),
    })).toBeVisible({ timeout: 20000 });

    const secondRequest = requestBodies[1] as {
      tier?: string;
      conversationHistory?: Array<{ role: string; content: string }>;
    } | undefined;
    expect(secondRequest?.tier).toBe('pro');
    expect(secondRequest?.conversationHistory?.some((e) => e.content.includes('Interactive oil gold chart'))).toBe(true);

    // Verify stored widget still has tier: 'pro'
    const storedTier = await page.evaluate(() => {
      const widgets = JSON.parse(localStorage.getItem('wm-custom-widgets') || '[]') as Array<{
        title: string;
        tier?: string;
      }>;
      return widgets.find((w) => w.title === 'Flight Interactive')?.tier;
    });
    expect(storedTier).toBe('pro');
  });

  test('proKeyConfigured: false in health response → modal shows PRO unavailable error, button still visible', async ({
    page,
  }) => {
    await installProWidgetAgentMocks(page, [], [], false);

    await page.goto('/');
    await clickWidgetBuilderBlock(page, '#panelsGrid .ai-widget-block-pro');

    const modal = page.locator('.widget-chat-modal');
    await expect(modal).toBeVisible();

    // Modal preflight should show a PRO unavailable error message
    await expect(modal.locator('.widget-chat-readiness')).toContainText(
      /unavailable|not configured|PRO/i,
      { timeout: 15000 },
    );

    // Send button should be disabled (can't generate without PRO key on server)
    await expect(modal.locator('.widget-chat-send')).toBeDisabled();

    // Close modal — PRO button must still be visible
    await page.keyboard.press('Escape');
    await expect(modal).not.toBeVisible();
    await expect(page.locator('#panelsGrid .ai-widget-block-pro')).toBeVisible();
  });

  test('creates a widget through the live modal flow and persists it after reload', async ({ page }) => {
    const createHtml = buildTallWidgetHtml('Oil vs Gold', 'oil-gold-widget');
    await installWidgetAgentMocks(
      page,
      [
        {
          delayMs: 250,
          endpoint: '/rpc/worldmonitor.markets.v1.MarketsService/GetCommodities',
          title: 'Oil vs Gold',
          html: createHtml,
        },
      ],
      [],
      500,
    );

    await page.goto('/');
    await clickWidgetBuilderBlock(page, '#panelsGrid .ai-widget-block-pro');

    const modal = page.locator('.widget-chat-modal');
    const sendButton = modal.locator('.widget-chat-send');
    const input = modal.locator('.widget-chat-input');
    const preview = modal.locator('.widget-chat-preview');
    const footer = modal.locator('.widget-chat-footer');
    const footerAction = footer.locator('.widget-chat-action-btn');

    await expect(modal).toBeVisible();
    await expect(modal.locator('.widget-chat-layout')).toBeVisible();
    await expect(modal.locator('.widget-chat-sidebar')).toBeVisible();
    await expect(modal.locator('.widget-chat-main')).toBeVisible();

    await expect(modal.locator('.widget-chat-example-chip')).toHaveCount(4);
    const firstChip = modal.locator('.widget-chat-example-chip').first();
    const chipText = (await firstChip.textContent())?.trim() ?? '';
    expect(chipText).not.toBe('');
    await firstChip.click();
    await expect(input).toHaveValue(chipText);

    await expect(modal.locator('.widget-chat-readiness')).toContainText('Connected to the widget agent');
    await expect(preview).toContainText('Describe the widget you want');
    await expect(sendButton).toBeEnabled();

    const sidebarBox = await modal.locator('.widget-chat-sidebar').boundingBox();
    const mainBox = await modal.locator('.widget-chat-main').boundingBox();
    expect(sidebarBox?.width ?? 0).toBeGreaterThan(280);
    expect(mainBox?.width ?? 0).toBeGreaterThan(320);

    await sendButton.click();

    await expect(preview.locator('.widget-chat-preview-frame')).toBeVisible({ timeout: 30000 });
    await expect(preview).toContainText('Oil vs Gold');
    await expect(preview.locator('.wm-widget-shell')).toBeVisible();
    await expect(preview.locator('iframe[sandbox="allow-scripts"]')).toBeVisible();
    await expect(footerAction).toBeEnabled();

    const footerBefore = await footer.boundingBox();
    await preview.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    const footerAfter = await footer.boundingBox();
    expect(Math.abs((footerAfter?.y ?? 0) - (footerBefore?.y ?? 0))).toBeLessThan(2);
    await expect(footerAction).toBeVisible();

    await footerAction.click();

    const widgetPanel = page.locator('.custom-widget-panel', {
      has: page.locator('.panel-title', { hasText: 'Oil vs Gold' }),
    });
    await expect(widgetPanel).toBeVisible({ timeout: 20000 });
    await expect(widgetPanel.locator('.wm-widget-shell')).toBeVisible();
    await expect(widgetPanel.locator('iframe[sandbox="allow-scripts"]')).toBeVisible();

    await page.reload();
    const storedWidgets = await page.evaluate(() => {
      return JSON.parse(localStorage.getItem('wm-custom-widgets') || '[]') as Array<{ id: string; title: string }>;
    });
    const savedWidget = storedWidgets.find((entry) => entry.title === 'Oil vs Gold');
    expect(savedWidget).toBeDefined();
    // The widget can boot as a placeholder below the fold, which loads only once it is on screen (#13039).
    const restoredShell = page.locator(`#panelsGrid [data-panel="${savedWidget!.id}"]`);
    await expect(restoredShell).toHaveCount(1, { timeout: 20000 });
    await restoredShell.scrollIntoViewIfNeeded();
    const restoredPanel = page.locator('.custom-widget-panel', {
      has: page.locator('.panel-title', { hasText: 'Oil vs Gold' }),
    });
    await expect(restoredPanel).toBeVisible({ timeout: 20000 });
    // A PRO record that lost its tier would restore as an inline basic widget, not this iframe.
    await expect(restoredPanel.locator('iframe[sandbox="allow-scripts"]').contentFrame().locator('.oil-gold-widget')).toBeVisible();
  });

  test('a stored legacy basic widget renders contained in its panel', async ({ page }) => {
    // Basic widgets can no longer be created (#1975), but stored ones still render inline.
    // Seed after the first load (Playwright does not order init scripts, and the describe's
    // one clears storage on first load), then reload so boot reads the stored widget.
    await page.goto('/');
    await page.evaluate((html) => {
      const now = Date.now();
      localStorage.setItem('wm-custom-widgets', JSON.stringify([{
        id: 'cw-legacy-basic', title: 'Oil vs Gold', html, prompt: 'legacy',
        tier: 'basic', accentColor: null, conversationHistory: [], createdAt: now, updatedAt: now,
      }]));
    }, buildTallWidgetHtml('Oil vs Gold', 'oil-gold-widget'));
    await page.reload();

    // The widget can boot as a placeholder below the fold, which loads only once it is on screen (#13039).
    const shell = page.locator('#panelsGrid [data-panel="cw-legacy-basic"]');
    await expect(shell).toHaveCount(1, { timeout: 20000 });
    await shell.scrollIntoViewIfNeeded();
    const widgetPanel = page.locator('.custom-widget-panel', {
      has: page.locator('.panel-title', { hasText: 'Oil vs Gold' }),
    });
    await expect(widgetPanel).toBeVisible({ timeout: 20000 });
    await widgetPanel.scrollIntoViewIfNeeded();
    await expect(widgetPanel.locator('.wm-widget-shell')).toBeVisible();
    await expect(widgetPanel.locator('.wm-widget-generated')).toBeVisible();

    const containment = await widgetPanel.locator('.wm-widget-generated').evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        contain: style.contain,
        overflowX: style.overflowX,
        overflowY: style.overflowY,
      };
    });
    expect(containment.contain).toContain('layout');
    expect(containment.contain).toContain('paint');
    expect(['clip', 'hidden']).toContain(containment.overflowX);
    expect(['clip', 'hidden']).toContain(containment.overflowY);

    const bannerPosition = await widgetPanel.evaluate((panel) => {
      const panelRect = panel.getBoundingClientRect();
      // The sanitizer strips data-* attributes, so find the banner by class.
      const banner = panel.querySelector('.escape-banner') as HTMLElement | null;
      const bannerRect = banner?.getBoundingClientRect() ?? null;
      return { panelRect, bannerRect };
    });
    expect(bannerPosition.bannerRect).not.toBeNull();
    expect(bannerPosition.bannerRect!.top).toBeGreaterThanOrEqual(bannerPosition.panelRect.top - 1);
    expect(bannerPosition.bannerRect!.left).toBeGreaterThanOrEqual(bannerPosition.panelRect.left - 1);
  });

  test('supports modify, keeps session history, exposes touch-sized controls, and cleans storage on delete', async ({ page }) => {
    const requestBodies: unknown[] = [];
    await installWidgetAgentMocks(page, [
      {
        endpoint: '/rpc/worldmonitor.markets.v1.MarketsService/GetCommodities',
        title: 'Oil vs Gold',
        html: buildTallWidgetHtml('Oil vs Gold', 'oil-gold-widget'),
      },
      {
        endpoint: '/rpc/worldmonitor.aviation.v1.AviationService/GetAirportDelays',
        title: 'Flight Delay Watch',
        html: buildTallWidgetHtml('Flight Delay Watch', 'flight-delay-widget'),
      },
    ], requestBodies);

    await page.goto('/');
    await clickWidgetBuilderBlock(page, '#panelsGrid .ai-widget-block-pro');
    const modal = page.locator('.widget-chat-modal');
    await expect(modal.locator('.widget-chat-readiness')).toContainText('Connected to the widget agent');

    await modal.locator('.widget-chat-input').fill(createPrompt);
    await modal.locator('.widget-chat-send').click();
    await expect(modal.locator('.widget-chat-action-btn')).toBeEnabled({ timeout: 30000 });
    await modal.locator('.widget-chat-action-btn').click();

    const widgetPanel = page.locator('.custom-widget-panel', {
      has: page.locator('.panel-title', { hasText: 'Oil vs Gold' }),
    });
    await expect(widgetPanel).toBeVisible({ timeout: 20000 });

    const modifyButton = widgetPanel.locator('.panel-widget-chat-btn');
    await expect(modifyButton).toBeVisible();

    const modifyBox = await modifyButton.boundingBox();
    expect(modifyBox?.width ?? 0).toBeGreaterThanOrEqual(32);
    expect(modifyBox?.height ?? 0).toBeGreaterThanOrEqual(32);

    await modifyButton.click();
    const modifyModal = page.locator('.widget-chat-modal');
    await expect(modifyModal).toBeVisible();
    await expect(modifyModal.locator('.widget-chat-messages')).toContainText(createPrompt);
    await expect(modifyModal.locator('.widget-chat-messages')).toContainText('Generated widget: Oil vs Gold');
    await expect(modifyModal.locator('.widget-chat-preview')).toContainText('Oil vs Gold');

    await modifyModal.locator('.widget-chat-input').fill(modifyPrompt);
    await modifyModal.locator('.widget-chat-send').click();
    await expect(modifyModal.locator('.widget-chat-action-btn')).toBeEnabled({ timeout: 30000 });
    await expect(modifyModal.locator('.widget-chat-preview')).toContainText('Flight Delay Watch');
    await modifyModal.locator('.widget-chat-action-btn').click();

    const updatedPanel = page.locator('.custom-widget-panel', {
      has: page.locator('.panel-title', { hasText: 'Flight Delay Watch' }),
    });
    await expect(updatedPanel).toBeVisible({ timeout: 20000 });

    const storedWidgetMeta = await page.evaluate(() => {
      const widgets = JSON.parse(localStorage.getItem('wm-custom-widgets') || '[]') as Array<{
        id: string;
        title: string;
      }>;
      return widgets.find((entry) => entry.title === 'Flight Delay Watch') ?? null;
    });
    expect(storedWidgetMeta).not.toBeNull();
    const savedName = await page.evaluate((id) => {
      const panels = JSON.parse(localStorage.getItem('worldmonitor-panels') || '{}');
      return panels[id]?.name;
    }, storedWidgetMeta!.id);
    expect(savedName).toBe('Flight Delay Watch');

    const secondRequest = requestBodies[1] as {
      conversationHistory?: Array<{ role: string; content: string }>;
      currentHtml?: string | null;
    } | undefined;
    expect(secondRequest?.currentHtml).toContain('oil-gold-widget');
    expect(secondRequest?.conversationHistory?.some((entry) => entry.content.includes(createPrompt))).toBe(true);
    expect(secondRequest?.conversationHistory?.some((entry) => entry.content.includes('Generated widget: Oil vs Gold'))).toBe(true);

    await page.evaluate((widgetId: string) => {
      localStorage.setItem('worldmonitor-panel-spans', JSON.stringify({ [widgetId]: 2 }));
      localStorage.setItem('worldmonitor-panel-col-spans', JSON.stringify({ [widgetId]: 3 }));
    }, storedWidgetMeta!.id);
    // The app caches spans in memory; reload so it reads the ones written above.
    await page.reload();
    // The widget can boot as a placeholder below the fold, which loads only once it is on screen (#13039).
    const updatedShell = page.locator(`#panelsGrid [data-panel="${storedWidgetMeta!.id}"]`);
    await expect(updatedShell).toHaveCount(1, { timeout: 20000 });
    await expect(updatedShell.locator('.panel-title')).toHaveText('Flight Delay Watch');
    await updatedShell.scrollIntoViewIfNeeded();
    await expect(updatedPanel).toBeVisible({ timeout: 20000 });
    // The panel-close listener is registered after the panels can already be visible.
    await expect(page.locator('html')).toHaveAttribute('data-wm-event-handlers-ready', 'true', { timeout: 45_000 });

    await page.evaluate(() => {
      window.confirm = () => true;
    });
    await updatedPanel.locator('.panel-close-btn').evaluate((button: HTMLButtonElement) => {
      button.click();
    });
    await expect(updatedPanel).toHaveCount(0);

    const cleanedStorage = await page.evaluate(() => {
      return {
        widgets: localStorage.getItem('wm-custom-widgets'),
        rowSpans: localStorage.getItem('worldmonitor-panel-spans'),
        colSpans: localStorage.getItem('worldmonitor-panel-col-spans'),
      };
    });
    expect(cleanedStorage.widgets).toBe('[]');
    expect(cleanedStorage.rowSpans).toBeNull();
    expect(cleanedStorage.colSpans).toBeNull();

    await page.reload();
    await expect(page.locator('.custom-widget-panel')).toHaveCount(0);
  });
});
