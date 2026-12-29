import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Window } from 'happy-dom';

import {
  INLINE_MCP_REFUSAL_UI_SCRIPT,
  sha256AsciiHex,
  validateMcpRefusalUpgradeUrl,
  parseMcpToolRefusal,
} from '../shared/mcp-refusal-ui.ts';
import {
  UI_RESOURCE_REGISTRY,
  COUNTRY_RISK_UI_URI,
  COUNTRY_BRIEF_UI_URI,
  buildUiResourceRead,
} from '../api/mcp/ui/registry.ts';
import { buildPluginShell } from '../api/mcp/ui/_plugin-loader.ts';

function mountInlineShell(html, { openLinks = true } = {}) {
  const scriptMatch = html.match(/<script>([\s\S]*)<\/script>/);
  assert.ok(scriptMatch, 'inline shell must contain a <script> block');
  const win = new Window({ url: 'https://sandbox.invalid/' });
  const posted = [];
  const parentWin = {
    postMessage(msg) {
      posted.push(msg);
    },
  };
  win.document.write(html.replace(/<script>[\s\S]*<\/script>/, ''));
  win.document.close();
  Object.defineProperty(win, 'parent', { value: parentWin, configurable: true });
  win.eval(scriptMatch[1]);

  const sendFromParent = (data) => {
    const evt = new win.MessageEvent('message', { data });
    Object.defineProperty(evt, 'source', { value: parentWin, configurable: true });
    win.dispatchEvent(evt);
  };

  sendFromParent({
    jsonrpc: '2.0',
    id: 1,
    result: {
      hostCapabilities: openLinks ? { openLinks: {} } : {},
      hostContext: { theme: 'dark' },
    },
  });

  return { win, doc: win.document, posted, sendFromParent };
}

describe('shared/mcp-refusal-ui — SHA-256 and URL allowlist', () => {
  it('matches Node crypto SHA-256 on ASCII pathnames', () => {
    for (const sample of ['/', '/mcp-upgrade', '/pro', '/dashboard', '/other-path']) {
      const expected = crypto.createHash('sha256').update(sample).digest('hex');
      assert.equal(sha256AsciiHex(sample), expected);
    }
  });

  it('accepts allowlisted first-party upgrade, plans, and billing portal URLs', () => {
    const valid = [
      'https://www.worldmonitor.app/mcp-upgrade?utm_source=mcp&utm_medium=agent&utm_campaign=mcp-paid-funnel&utm_content=refusal',
      'https://worldmonitor.app/pro?utm_source=mcp&utm_medium=agent&utm_campaign=mcp-paid-funnel',
      'https://worldmonitor.app/pro?utm_source=mcp&utm_medium=agent&utm_campaign=mcp-paid-funnel#plan-proBusiness',
      'https://www.worldmonitor.app/dashboard?billing=portal',
    ];
    for (const url of valid) {
      assert.equal(validateMcpRefusalUpgradeUrl(url), url);
    }
  });

  it('rejects untrusted origins, non-allowlisted paths, extra params, and malformed URLs', () => {
    const invalid = [
      'https://evil.example/mcp-upgrade?utm_source=mcp',
      'http://www.worldmonitor.app/mcp-upgrade',
      'javascript:alert(1)',
      'https://www.worldmonitor.app/dashboard',
      'https://www.worldmonitor.app/dashboard?billing=other',
      'https://www.worldmonitor.app/dashboard?billing=portal#frag',
      'https://www.worldmonitor.app/mcp-upgrade?next=https://evil.example',
      'https://user:pass@www.worldmonitor.app/mcp-upgrade',
      'https://www.worldmonitor.app:8443/mcp-upgrade',
      'https://www.worldmonitor.app/admin',
      'https://www.worldmonitor.app//mcp-upgrade',
      '',
      null,
    ];
    for (const url of invalid) {
      assert.equal(validateMcpRefusalUpgradeUrl(url), null, `expected reject for ${String(url)}`);
    }
  });

  it('parses structured refusal metadata and strips disallowed or ChatGPT CTA URLs', () => {
    const upgradeUrl = 'https://www.worldmonitor.app/mcp-upgrade?utm_source=mcp&utm_medium=agent&utm_campaign=mcp-paid-funnel&utm_content=refusal';
    const parsed = parseMcpToolRefusal({
      isError: true,
      content: [{ type: 'text', text: 'Pro required.\nUpgrade now.' }],
      _meta: {
        'worldmonitor/refusal': {
          reason: 'upgrade-required',
          message: 'Live tools require WorldMonitor Pro.',
          nextStep: 'Upgrade at the MCP rate.',
          upgradeUrl,
          ctaLabel: 'Upgrade to Pro ($14.99/mo)',
        },
      },
    });
    assert.ok(parsed);
    assert.equal(parsed.reason, 'upgrade-required');
    assert.equal(parsed.message, 'Live tools require WorldMonitor Pro.');
    assert.equal(parsed.upgradeUrl, upgradeUrl);
    assert.equal(parsed.ctaLabel, 'Upgrade to Pro ($14.99/mo)');
    assert.equal(parsed.terminal, true);

    const informOnly = parseMcpToolRefusal({
      isError: true,
      content: [{ type: 'text', text: 'Pro required.' }],
      _meta: {
        'worldmonitor/refusal': {
          reason: 'upgrade-required',
          message: 'Live tools require a paid plan.',
          upgradeUrl,
        },
      },
    }, { allowUpgradeCta: false });
    assert.ok(informOnly);
    assert.equal(informOnly.upgradeUrl, undefined);

    const jsonText = parseMcpToolRefusal({
      isError: true,
      content: [{ type: 'text', text: JSON.stringify({ error: 'Upstream quota exceeded' }) }],
    });
    assert.ok(jsonText);
    assert.equal(jsonText.message, 'Upstream quota exceeded');
  });
});

describe('MCP App static ui:// HTML zero-commerce invariant', () => {
  const forbidden = [/\$14\.99/, /pro_monthly_mcp/, /\/mcp-upgrade/, /\/pro\b/];

  it('contains zero static commercial literals across all ui:// HTML shells and shared helper source', () => {
    for (const entry of UI_RESOURCE_REGISTRY) {
      for (const pattern of forbidden) {
        assert.doesNotMatch(entry.html, pattern, `${entry.uri} leaked ${pattern}`);
      }
    }
    for (const entry of ['plugin.html', 'country.html', 'market.html']) {
      const root = entry === 'plugin.html' ? 'pluginRoot' : entry === 'country.html' ? 'countryRoot' : 'marketRoot';
      const shell = buildPluginShell({ origin: 'https://www.worldmonitor.app', entry, root });
      for (const pattern of forbidden) {
        assert.doesNotMatch(shell, pattern, `${entry} loader shell leaked ${pattern}`);
      }
    }
    const helperSrc = readFileSync(resolve(process.cwd(), 'shared/mcp-refusal-ui.ts'), 'utf8');
    for (const pattern of forbidden) {
      assert.doesNotMatch(helperSrc, pattern, `shared/mcp-refusal-ui.ts leaked ${pattern}`);
    }
  });
});

describe('inline MCP App shells — refusal cards, ui/open-link, fallback, ChatGPT, and dual-counter usage', () => {
  const refusalUrl = 'https://www.worldmonitor.app/mcp-upgrade?utm_source=mcp&utm_medium=agent&utm_campaign=mcp-paid-funnel&utm_content=refusal';
  const refusalResult = {
    isError: true,
    content: [{ type: 'text', text: 'Live tools require Pro.' }],
    _meta: {
      'worldmonitor/refusal': {
        reason: 'upgrade-required',
        message: 'Live tools require WorldMonitor Pro.',
        nextStep: 'Free accounts include 5 cached-data calls/day.',
        upgradeUrl: refusalUrl,
        ctaLabel: 'Upgrade to Pro ($14.99/mo)',
      },
    },
  };

  for (const [label, uri] of [
    ['country-risk-app', COUNTRY_RISK_UI_URI],
    ['shared shell (country-brief)', COUNTRY_BRIEF_UI_URI],
  ]) {
    it(`${label}: renders refusal card without painting — / 100 Unknown and invokes ui/open-link`, async () => {
      const res = await buildUiResourceRead(1, uri, {});
      const html = (await res.json()).result.contents[0].text;
      const { doc, posted, sendFromParent } = mountInlineShell(html, { openLinks: true });

      sendFromParent({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: refusalResult,
      });

      assert.equal(doc.getElementById('card').style.display, 'none');
      assert.equal(doc.getElementById('empty').textContent, 'Live tools require WorldMonitor Pro.');
      const cta = doc.querySelector('#refusal-actions button.wm-refusal-cta');
      assert.ok(cta, 'CTA button must render when openLinks is supported');
      assert.equal(cta.textContent, 'Upgrade to Pro ($14.99/mo)');

      cta.click();
      const openReq = posted.find((m) => m.method === 'ui/open-link');
      assert.ok(openReq, 'clicking CTA must post ui/open-link');
      assert.equal(openReq.params.url, refusalUrl);

      // Host rejection reveals selectable readonly URL + Copy fallback
      sendFromParent({ jsonrpc: '2.0', id: openReq.id, error: { code: -32000, message: 'Blocked' } });
      const fallbackInput = doc.querySelector('#refusal-actions input.wm-refusal-url');
      assert.ok(fallbackInput, 'fallback readonly URL input must appear when ui/open-link rejects');
      assert.equal(fallbackInput.value, refusalUrl);
    });

    it(`${label}: falls back to selectable readonly URL + Copy button when host lacks openLinks`, async () => {
      const res = await buildUiResourceRead(1, uri, {});
      const html = (await res.json()).result.contents[0].text;
      const { doc, posted, sendFromParent } = mountInlineShell(html, { openLinks: false });

      sendFromParent({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: refusalResult,
      });

      assert.equal(doc.querySelector('#refusal-actions button.wm-refusal-cta'), null);
      const input = doc.querySelector('#refusal-actions input.wm-refusal-url');
      assert.ok(input);
      assert.equal(input.readOnly, true);
      assert.equal(input.value, refusalUrl);
      const copyBtn = doc.querySelector('#refusal-actions button.wm-refusal-copy');
      assert.ok(copyBtn);
      copyBtn.click();
      await new Promise((r) => setTimeout(r, 0));
      const live = doc.querySelector('#refusal-actions .wm-refusal-live');
      assert.ok(live.textContent.length > 0);
      assert.equal(posted.filter((m) => m.method === 'ui/open-link').length, 0);
    });

    it(`${label}: omits upgrade CTA and URL on ChatGPT informOnly shell`, async () => {
      const res = await buildUiResourceRead(1, uri, {}, { informOnly: true });
      const html = (await res.json()).result.contents[0].text;
      const { doc, sendFromParent } = mountInlineShell(html, { openLinks: true });

      sendFromParent({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: refusalResult,
      });

      assert.equal(doc.getElementById('card').style.display, 'none');
      assert.equal(doc.getElementById('empty').textContent, 'Live tools require WorldMonitor Pro.');
      assert.equal(doc.querySelector('#refusal-actions button.wm-refusal-cta'), null);
      assert.equal(doc.querySelector('#refusal-actions input.wm-refusal-url'), null);
    });
  }

  it('appends (final session window today) in PANEL_USAGE_BRIDGE when windowsRemaining === 0 && remaining > 0', async () => {
    const res = await buildUiResourceRead(1, COUNTRY_RISK_UI_URI, {});
    const html = (await res.json()).result.contents[0].text;
    const { doc, sendFromParent } = mountInlineShell(html, { openLinks: true });

    sendFromParent({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: {
        structuredContent: { countryCode: 'US', countryName: 'United States', cii: { combinedScore: 30 } },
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
    assert.match(doc.getElementById('panel-usage').textContent, /2 of 5 requests remaining \(final session window today\)/);

    sendFromParent({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: {
        structuredContent: { countryCode: 'US', countryName: 'United States', cii: { combinedScore: 30 } },
        _meta: {
          'worldmonitor/usage': {
            used: 1,
            limit: 5,
            remaining: 4,
            windowsUsed: 1,
            windowsLimit: 3,
            windowsRemaining: 2,
            resetsAt: '2026-12-08T00:00:00.000Z',
            unit: 'requests',
          },
        },
      },
    });
    assert.doesNotMatch(doc.getElementById('panel-usage').textContent, /final session window today/);

    // Free-account calls unit (`unit: 'calls'`) also renders and surfaces the final-window notice
    sendFromParent({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: {
        structuredContent: { countryCode: 'US', countryName: 'United States', cii: { combinedScore: 30 } },
        _meta: {
          'worldmonitor/usage': {
            used: 3,
            limit: 5,
            remaining: 2,
            windowsUsed: 3,
            windowsLimit: 3,
            windowsRemaining: 0,
            resetsAt: '2026-12-08T00:00:00.000Z',
            unit: 'calls',
          },
        },
      },
    });
    assert.equal(doc.getElementById('panel-usage').hidden, false);
    assert.match(doc.getElementById('panel-usage').textContent, /2 of 5 calls remaining \(final session window today\)/);
  });

  it('inline minified wmValidateRefusalUrl matches TypeScript validator against valid and hostile URLs', () => {
    const win = new Window({ url: 'https://sandbox.invalid/' });
    win.eval(INLINE_MCP_REFUSAL_UI_SCRIPT);

    for (const sample of ['/', '/mcp-upgrade', '/pro', '/dashboard', '/other-path']) {
      assert.equal(win.wmSha256AsciiHex(sample), sha256AsciiHex(sample));
    }
    assert.equal(win.wmSha256AsciiHex('/caf\u00e9'), '');

    const valid = [
      'https://www.worldmonitor.app/mcp-upgrade?utm_source=mcp&utm_medium=agent&utm_campaign=mcp-paid-funnel&utm_content=refusal',
      'https://worldmonitor.app/pro?utm_source=mcp&utm_medium=agent&utm_campaign=mcp-paid-funnel',
      'https://worldmonitor.app/pro?utm_source=mcp&utm_medium=agent&utm_campaign=mcp-paid-funnel#plan-proBusiness',
      'https://www.worldmonitor.app/dashboard?billing=portal',
      'https://www.worldmonitor.app/dashboard?billing=portal&utm_source=mcp',
    ];
    for (const url of valid) {
      assert.equal(win.wmValidateRefusalUrl(url), validateMcpRefusalUpgradeUrl(url));
      assert.equal(win.wmValidateRefusalUrl(url), url);
    }

    const hostile = [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'https://evil.example/mcp-upgrade?utm_source=mcp',
      'https://www.worldmonitor.app.evil.com/mcp-upgrade',
      'http://www.worldmonitor.app/mcp-upgrade',
      'https://user:pass@www.worldmonitor.app/mcp-upgrade',
      'https://www.worldmonitor.app:8443/mcp-upgrade',
      'https://www.worldmonitor.app/dashboard',
      'https://www.worldmonitor.app/dashboard?billing=other',
      'https://www.worldmonitor.app/dashboard?billing=portal#frag',
      'https://www.worldmonitor.app/dashboard?billing=portal&next=https://evil.example',
      'https://www.worldmonitor.app/mcp-upgrade?next=https://evil.example',
      'https://www.worldmonitor.app/mcp-upgrade#bad<script>',
      'https://www.worldmonitor.app/admin',
      'https://www.worldmonitor.app//mcp-upgrade',
      'https://www.worldmonitor.app/pro/../admin',
      'https://www.worldmonitor.app/mcp-upgrade?utm_source=' + 'a'.repeat(500),
      'https://www.worldmonitor.app/mcp-upgrade\r\nX-Injected: 1',
      'https://www.worldmonitor.app/pro\u0000',
      '',
      null,
      undefined,
      123,
    ];
    for (const url of hostile) {
      assert.equal(win.wmValidateRefusalUrl(url), '', `inline validator must reject ${String(url)}`);
      assert.equal(validateMcpRefusalUpgradeUrl(url), null, `TS validator must reject ${String(url)}`);
    }
  });
});
