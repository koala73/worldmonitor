import { test, expect, type Page } from '@playwright/test';
import { join } from 'node:path';
import { buildPluginShell } from '../api/mcp/ui/_plugin-loader';
import { COUNTRY_RISK_APP_HTML } from '../api/mcp/ui/country-risk-app';
import { COUNTRY_BRIEF_UI_URI, buildUiResourceRead } from '../api/mcp/ui/registry';
import { evidenceScreenshot } from './evidence-screenshot';

test.use({ serviceWorkers: 'block' });

const REFUSAL_UPGRADE_URL =
  'https://www.worldmonitor.app/mcp-upgrade?utm_source=mcp&utm_medium=agent&utm_campaign=mcp-paid-funnel&utm_content=refusal';

const NON_CHATGPT_REFUSAL = {
  isError: true,
  content: [{ type: 'text', text: 'Live intelligence tools require WorldMonitor Pro.' }],
  _meta: {
    'worldmonitor/refusal': {
      reason: 'upgrade-required',
      message: 'Live intelligence tools require WorldMonitor Pro.',
      nextStep: 'Free accounts include 5 cached-data calls/day across 3 session windows. Upgrade for unlimited live tools and interactive dashboards.',
      upgradeUrl: REFUSAL_UPGRADE_URL,
      ctaLabel: 'Upgrade to Pro ($14.99/mo)',
    },
  },
};

const CHATGPT_REFUSAL = {
  isError: true,
  content: [{ type: 'text', text: 'This tool requires a paid WorldMonitor plan. The free account allowance covers cached-data tools only.' }],
  _meta: {
    'worldmonitor/refusal': {
      reason: 'upgrade-required',
      message: 'This tool requires a paid WorldMonitor plan.',
      nextStep: 'The free account allowance covers cached-data tools only (5 calls/day across 3 request windows/day).',
    },
  },
};

async function routeBuiltPluginAssets(page: Page) {
  await page.route('**/plugin/assets/**', async (route) => {
    const assetName = new URL(route.request().url()).pathname.split('/').at(-1)!;
    const path = join(process.cwd(), 'dist/plugin/assets', assetName);
    await route.fulfill({ path, headers: { 'Access-Control-Allow-Origin': '*' } });
  });
  for (const entry of ['plugin.html', 'country.html', 'market.html']) {
    await page.route(`**/plugin/${entry}`, (route) =>
      route.fulfill({ path: join(process.cwd(), 'dist/plugin', entry), headers: { 'Access-Control-Allow-Origin': '*' } }),
    );
  }
  await page.route('**/data/**', (route) =>
    route.fulfill({ status: 404, body: '' }),
  );
  await page.route('**/textures/**', (route) =>
    route.fulfill({ status: 404, body: '' }),
  );
}

let hostRpcSerial = 0;

async function mountPluginInHost(
  page: Page,
  entry: 'plugin.html' | 'country.html' | 'market.html',
  root: 'pluginRoot' | 'countryRoot' | 'marketRoot',
  opts: {
    openLinks?: boolean;
    serverTools?: boolean;
    informOnly?: boolean;
    initialResult?: object;
    onToolCall?: (name: string, args: Record<string, unknown>) => object;
    rejectOpenLink?: boolean;
    holdInitialize?: Promise<void>;
  } = {},
) {
  await routeBuiltPluginAssets(page);
  const openedLinks: string[] = [];
  const toolCalls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  const rpcFnName = `refusalHostRpc_${++hostRpcSerial}`;
  await page.route('**/mcp-ui-refusal-host', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>MCP App Refusal Host</title><body style="margin:0;padding:16px;background:#0a0a0a;color:#e8e8e8;font-family:system-ui"><iframe title="WorldMonitor MCP App" sandbox="allow-scripts" style="width:100%;height:260px;border:1px solid #262626;display:block"></iframe></body>',
    }),
  );

  await page.exposeFunction(rpcFnName, async (method: string, params: Record<string, unknown>) => {
    if (method === 'ui/initialize') {
      if (opts.holdInitialize) await opts.holdInitialize;
      return {
        hostCapabilities: {
          ...(opts.openLinks !== false ? { openLinks: {} } : {}),
          ...(opts.serverTools !== false ? { serverTools: {} } : {}),
        },
        hostContext: { theme: 'dark' },
      };
    }
    if (method === 'ui/open-link') {
      openedLinks.push(String(params.url ?? ''));
      if (opts.rejectOpenLink) return { __error: { code: -32000, message: 'Host refused link' } };
      return {};
    }
    if (method === 'tools/call') {
      const name = String(params.name ?? '');
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      toolCalls.push({ name, arguments: args });
      return opts.onToolCall ? opts.onToolCall(name, args) : NON_CHATGPT_REFUSAL;
    }
    return {};
  });

  await page.goto('/mcp-ui-refusal-host');
  const html = buildPluginShell({
    origin: 'https://www.worldmonitor.app',
    entry,
    root,
    informOnly: opts.informOnly,
  });

  await page.evaluate(({ html, initialResult, rpcFnName }) => {
    const frame = document.querySelector('iframe')!;
    const rpc = (window as unknown as Record<string, (m: string, p: object) => Promise<{ __error?: object }>>)[rpcFnName]!;
    window.addEventListener('message', async (event) => {
      if (event.source !== frame.contentWindow || event.data?.jsonrpc !== '2.0') return;
      if (event.data.method === 'ui/notifications/size-changed' && typeof event.data.params?.height === 'number') {
        frame.style.height = `${Math.max(120, Math.min(720, event.data.params.height))}px`;
        return;
      }
      if (!event.data.id || !event.data.method) return;
      const result = await rpc(event.data.method, event.data.params ?? {});
      if (result && '__error' in result && result.__error) {
        frame.contentWindow!.postMessage({ jsonrpc: '2.0', id: event.data.id, error: result.__error }, '*');
      } else {
        frame.contentWindow!.postMessage({ jsonrpc: '2.0', id: event.data.id, result }, '*');
      }
      if (event.data.method === 'ui/initialize' && initialResult) {
        frame.contentWindow!.postMessage(
          { jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: initialResult },
          '*',
        );
      }
    });
    frame.srcdoc = html.replace('<head>', `<head><base href="${location.origin}/">`);
  }, { html, initialResult: opts.initialResult, rpcFnName });

  return { frame: page.frameLocator('iframe'), openedLinks, toolCalls };
}

test('news dashboard opening refusal hides empty map/toolbars, invokes ui/open-link, and omits CTA on ChatGPT', async ({ page }, info) => {
  await page.setViewportSize({ width: 720, height: 520 });
  const { frame, openedLinks, toolCalls } = await mountPluginInHost(page, 'plugin.html', 'pluginRoot', {
    openLinks: true,
    initialResult: NON_CHATGPT_REFUSAL,
  });

  const card = frame.locator('.wm-refusal-card');
  await expect(card).toBeVisible();
  await expect(card).toContainText('Live intelligence tools require WorldMonitor Pro.');
  await expect(frame.locator('#pluginRoot')).toBeHidden();
  await expect(frame.locator('#pluginActions')).toBeHidden();

  const cta = frame.getByRole('button', { name: 'Upgrade to Pro ($14.99/mo)' });
  await expect(cta).toBeVisible();
  await evidenceScreenshot(page, { path: info.outputPath('widget-refusal-non-chatgpt.png'), fullPage: true });

  await cta.click();
  await expect.poll(() => openedLinks).toEqual([REFUSAL_UPGRADE_URL]);
  // Terminal refusal must never trigger automatic retry tool calls.
  expect(toolCalls).toEqual([]);

  // ChatGPT inform-only shell renders factual copy with zero CTA or link input.
  const chatGpt = await mountPluginInHost(page, 'plugin.html', 'pluginRoot', {
    openLinks: true,
    informOnly: true,
    initialResult: CHATGPT_REFUSAL,
  });
  await expect(chatGpt.frame.locator('.wm-refusal-card')).toBeVisible();
  await expect(chatGpt.frame.locator('.wm-refusal-card')).toContainText('This tool requires a paid WorldMonitor plan.');
  await expect(chatGpt.frame.locator('.wm-refusal-cta')).toHaveCount(0);
  await expect(chatGpt.frame.locator('.wm-refusal-url')).toHaveCount(0);
  await evidenceScreenshot(page, { path: info.outputPath('widget-refusal-chatgpt.png'), fullPage: true });
});

test('country brief handles both opening refusal and country-picker refusal with ui/open-link', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 520 });
  const opening = await mountPluginInHost(page, 'country.html', 'countryRoot', {
    openLinks: false,
    initialResult: NON_CHATGPT_REFUSAL,
  });
  await expect(opening.frame.locator('.wm-refusal-card')).toBeVisible();
  await expect(opening.frame.locator('#countryControls')).toBeHidden();
  await expect(opening.frame.locator('input.wm-refusal-url')).toHaveValue(REFUSAL_UPGRADE_URL);
  await expect(opening.frame.getByRole('button', { name: 'Copy link' })).toBeVisible();

  // Country-picker click invoking open_country_brief on a free account
  const picker = await mountPluginInHost(page, 'country.html', 'countryRoot', {
    openLinks: true,
    serverTools: true,
    onToolCall: () => NON_CHATGPT_REFUSAL,
  });
  await expect(picker.frame.locator('#countryStatus')).toHaveText('Select a country to open its brief.');
  await picker.frame.locator('#countryControls input[name="country"]').fill('US');
  await picker.frame.getByRole('button', { name: 'Open country' }).click();
  await expect(picker.frame.locator('.wm-refusal-card')).toBeVisible();
  await picker.frame.getByRole('button', { name: 'Upgrade to Pro ($14.99/mo)' }).click();
  await expect.poll(() => picker.openedLinks).toEqual([REFUSAL_UPGRADE_URL]);
});

test('country brief renders refusal card when country-picker click queues during startup (#12523)', async ({ page }, info) => {
  await page.setViewportSize({ width: 720, height: 520 });
  let releaseInit!: () => void;
  const holdInitialize = new Promise<void>((resolve) => { releaseInit = resolve; });
  const picker = await mountPluginInHost(page, 'country.html', 'countryRoot', {
    openLinks: true,
    serverTools: true,
    onToolCall: () => NON_CHATGPT_REFUSAL,
    holdInitialize,
  });
  try {
    // `.country-expand-btn` is appended right before ui/initialize, after click handlers attach.
    await expect(picker.frame.locator('#countryControls .country-expand-btn')).toBeAttached();
    await picker.frame.locator('#countryControls input[name="country"]').fill('US');
    await picker.frame.getByRole('button', { name: 'Open country' }).click();
  } finally {
    releaseInit();
  }
  await expect(picker.frame.locator('.wm-refusal-card')).toBeVisible();
  await expect(picker.frame.locator('.wm-refusal-card')).toContainText('Live intelligence tools require WorldMonitor Pro.');
  await evidenceScreenshot(page, { path: info.outputPath('country-queued-startup-refusal.png'), fullPage: true });
  await picker.frame.getByRole('button', { name: 'Upgrade to Pro ($14.99/mo)' }).click();
  await expect.poll(() => picker.openedLinks).toEqual([REFUSAL_UPGRADE_URL]);
});

test('market radar handles opening refusal, refresh refusal preserving quotes, and dual-counter final window notice', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 560 });
  const market = await mountPluginInHost(page, 'market.html', 'marketRoot', {
    openLinks: true,
    initialResult: {
      structuredContent: {
        data: {
          'stocks-bootstrap': {
            quotes: [{ symbol: 'AAPL', name: 'Apple Inc.', price: 210.5, change: 1.25 }],
          },
        },
      },
      _meta: {
        'worldmonitor/usage': {
          used: 3,
          limit: 5,
          remaining: 2,
          windowsUsed: 3,
          windowsLimit: 3,
          windowsRemaining: 0,
          resetsAt: '2026-12-08T00:00:00.000Z',
          unit: 'requests',
        },
      },
    },
  });

  await expect(market.frame.locator('#marketUsage')).toContainText('2 panel requests remaining (final session window today)');
  await expect(market.frame.locator('.qsym')).toHaveText('AAPL');

  // Refresh refusal after loaded data preserves loaded quotes and renders banner alert
  await page.evaluate((refusal) => {
    document.querySelector('iframe')!.contentWindow!.postMessage(
      { jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: refusal },
      '*',
    );
  }, NON_CHATGPT_REFUSAL);

  await expect(market.frame.locator('.wm-refusal-card--banner[role="alert"]')).toBeVisible();
  await expect(market.frame.locator('.qsym')).toHaveText('AAPL');
  await expect(market.frame.locator('#marketStatus')).not.toContainText('Ask again to retry');
  await market.frame.getByRole('button', { name: 'Upgrade to Pro ($14.99/mo)' }).click();
  await expect.poll(() => market.openedLinks).toEqual([REFUSAL_UPGRADE_URL]);
});

test('inline country-risk and shared-shell views render refusal cards and handle ui/open-link rejection fallback', async ({ page }, info) => {
  await page.setViewportSize({ width: 640, height: 420 });
  const briefRes = await buildUiResourceRead(1, COUNTRY_BRIEF_UI_URI, {});
  const briefHtml = (await briefRes.json()).result.contents[0].text;

  for (const [name, html] of [
    ['country-risk', COUNTRY_RISK_APP_HTML],
    ['country-brief', briefHtml],
  ] as const) {
    await page.route(`**/inline-refusal-${name}`, (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><meta charset="utf-8"><body style="margin:0;padding:16px;background:#0a0a0a"><iframe sandbox="allow-scripts" style="width:100%;height:260px;border:1px solid #262626;display:block"></iframe></body>',
      }),
    );
    await page.goto(`/inline-refusal-${name}`);
    await page.evaluate(({ html, refusal }) => {
      const frame = document.querySelector('iframe')!;
      (window as unknown as { __opened: string[] }).__opened = [];
      window.addEventListener('message', (event) => {
        if (event.source !== frame.contentWindow || event.data?.jsonrpc !== '2.0') return;
        if (event.data.method === 'ui/notifications/size-changed' && typeof event.data.params?.height === 'number') {
          frame.style.height = `${Math.max(120, Math.min(500, event.data.params.height))}px`;
          return;
        }
        if (event.data.method === 'ui/initialize') {
          frame.contentWindow!.postMessage(
            { jsonrpc: '2.0', id: event.data.id, result: { hostCapabilities: { openLinks: {} }, hostContext: { theme: 'dark' } } },
            '*',
          );
          frame.contentWindow!.postMessage(
            { jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: refusal },
            '*',
          );
        } else if (event.data.method === 'ui/open-link') {
          (window as unknown as { __opened: string[] }).__opened.push(event.data.params.url);
          frame.contentWindow!.postMessage(
            { jsonrpc: '2.0', id: event.data.id, error: { code: -32000, message: 'Host refused' } },
            '*',
          );
        }
      });
      frame.srcdoc = html;
    }, { html, refusal: NON_CHATGPT_REFUSAL });

    const frame = page.frameLocator('iframe');
    await expect(frame.locator('#card')).toBeHidden();
    await expect(frame.locator('#empty')).toContainText('Live intelligence tools require WorldMonitor Pro.');
    await expect(frame.locator('#refusal-actions')).toBeVisible();
    await frame.getByRole('button', { name: 'Upgrade to Pro ($14.99/mo)' }).click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { __opened: string[] }).__opened)).toEqual([REFUSAL_UPGRADE_URL]);
    // Rejection triggers selectable readonly URL fallback
    await expect(frame.locator('#refusal-actions input.wm-refusal-url')).toHaveValue(REFUSAL_UPGRADE_URL);
    if (name === 'country-risk') {
      await evidenceScreenshot(page, { path: info.outputPath('country-risk-refusal-fallback.png'), fullPage: true });
    }
  }
});

test('country-view keeps country picker visible on non-terminal initial tool-result refusal', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 520 });
  const country = await mountPluginInHost(page, 'country.html', 'countryRoot', {
    initialResult: {
      isError: true,
      content: [{ type: 'text', text: 'Country data is temporarily unavailable.' }],
      _meta: {
        'worldmonitor/refusal': {
          reason: 'service-unavailable',
          message: 'Country data is temporarily unavailable.',
          nextStep: 'Pick another country or retry shortly.',
        },
      },
    },
  });

  await expect(country.frame.locator('.wm-refusal-card')).toBeVisible();
  await expect(country.frame.locator('#countryControls')).toBeVisible();
  await expect(country.frame.locator('body')).not.toHaveClass(/wm-refusal-only/);
});
