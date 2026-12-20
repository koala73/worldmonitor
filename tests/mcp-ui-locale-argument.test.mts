import assert from 'node:assert/strict';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, it } from 'node:test';
import ts from 'typescript';
import { Window } from 'happy-dom';
import { collectTsFiles } from '../scripts/lib/source-scan.mjs';
import { CONFLICT_EVENTS_APP_HTML } from '../api/mcp/ui/conflict-events-app.ts';
import { PREDICTION_MARKETS_APP_HTML } from '../api/mcp/ui/prediction-markets-app.ts';
import { UI_RESOURCE_REGISTRY } from '../api/mcp/ui/registry.ts';
import { buildPluginShell } from '../api/mcp/ui/_plugin-loader.ts';
import { INLINE_MCP_REFUSAL_UI_SCRIPT } from '../shared/mcp-refusal-ui.ts';
import {
  callsWithoutLocale,
  callsWithoutLocaleIncludingEmbedded,
} from './helpers/locale-argument-scan.mts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

function mcpUiSources(): { file: string; source: string }[] {
  const uiFiles = collectTsFiles(path.join(ROOT, 'api/mcp/ui'), { readdirSync, lstatSync, join: path.join })
    .map((file: string) => path.relative(ROOT, file).split(path.sep).join('/'));
  assert.ok(uiFiles.length >= 10, `scanned only ${uiFiles.length} files in api/mcp/ui/`);
  const files = [...uiFiles, 'shared/mcp-refusal-ui.ts'];
  return files.map((file) => ({ file, source: readFileSync(path.join(ROOT, file), 'utf8') }));
}

function extractInlineScripts(html: string): string[] {
  const scripts: string[] = [];
  for (const match of html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)) {
    if (match[1]?.trim()) scripts.push(match[1]);
  }
  return scripts;
}

function installBrowserLocale(win: Window, browserLocale: string): void {
  const resolve = (locales?: Intl.LocalesArgument): Intl.LocalesArgument =>
    locales === undefined || (Array.isArray(locales) && locales.length === 0) ? browserLocale : locales;
  const targets = [
    [win.Number.prototype, 'toLocaleString'],
    [win.Date.prototype, 'toLocaleString'],
    [win.Date.prototype, 'toLocaleDateString'],
    [win.Date.prototype, 'toLocaleTimeString'],
  ] as const;
  for (const [proto, method] of targets) {
    const record = proto as unknown as Record<string, (locales?: Intl.LocalesArgument, options?: unknown) => string>;
    const original = record[method]!;
    record[method] = function (this: unknown, locales?: Intl.LocalesArgument, options?: unknown): string {
      return original.call(this, resolve(locales), options);
    };
  }
}

const openWindows: Window[] = [];

afterEach(async () => {
  await Promise.all(openWindows.splice(0).map((win) => win.happyDOM.close()));
});

function mountCardInLocale(html: string, browserLocale: string, result: unknown): Document {
  const win = new Window({ url: 'https://worldmonitor.app/' });
  openWindows.push(win);
  installBrowserLocale(win, browserLocale);
  win.document.write(html);
  const script = win.document.querySelector('script');
  assert.ok(script?.textContent, 'MCP card must contain an inline script');
  win.eval(script.textContent);
  win.dispatchEvent(new win.MessageEvent('message', {
    source: win.eval('window.parent'),
    data: { jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { result } },
  }));
  return win.document as unknown as Document;
}

describe('MCP App card formatting names its locale (#12630)', () => {
  it('detects locale-less calls inside embedded script strings', () => {
    assert.deepEqual(
      callsWithoutLocaleIncludingEmbedded('const S = `n.toLocaleString();`;'),
      [1],
    );
    assert.deepEqual(
      callsWithoutLocaleIncludingEmbedded('const S = `x = ${1};\nd.toLocaleDateString(undefined, {});`;'),
      [2],
    );
    assert.deepEqual(
      callsWithoutLocaleIncludingEmbedded('const S = `n.toLocaleString(void 0);\nd.toLocaleDateString(...[], { month: "short" });\nn.toLocaleString(...["en-US"]);`;'),
      [1, 2],
    );
    assert.deepEqual(
      callsWithoutLocaleIncludingEmbedded('const S = `// header ${"\\n"};n.toLocaleString();`;'),
      [1],
    );
    assert.deepEqual(
      callsWithoutLocaleIncludingEmbedded('const S = "var a = 1;\\nn.toLocaleString();";'),
      [1],
    );
    assert.deepEqual(
      callsWithoutLocaleIncludingEmbedded('const S = `x = ${1};\\nd.toLocaleDateString(undefined, {});`;'),
      [1],
    );
    assert.deepEqual(
      callsWithoutLocaleIncludingEmbedded('const S = `n.toLocaleString("en-US");`;'),
      [],
    );
  });

  it('finds no call without a locale in api/mcp/ui/ or shared/mcp-refusal-ui.ts', () => {
    const found = mcpUiSources().flatMap(({ file, source }) =>
      callsWithoutLocaleIncludingEmbedded(source).map((line) => `${file}:${line}`));
    assert.deepEqual(found, [], "pass 'en-US' to match the English MCP App card text");
  });

  it('finds no call without a locale in rendered UI resource scripts or inline refusal script', () => {
    const found: string[] = [];
    for (const line of callsWithoutLocale(INLINE_MCP_REFUSAL_UI_SCRIPT, ts.ScriptKind.JS)) {
      found.push(`INLINE_MCP_REFUSAL_UI_SCRIPT:${line}`);
    }
    for (const resource of UI_RESOURCE_REGISTRY) {
      for (const script of extractInlineScripts(resource.html)) {
        for (const line of callsWithoutLocale(script, ts.ScriptKind.JS)) {
          found.push(`${resource.uri}:${line}`);
        }
      }
    }
    for (const entry of ['plugin.html', 'country.html', 'market.html'] as const) {
      const html = buildPluginShell({ origin: 'https://www.worldmonitor.app', entry, root: 'pluginRoot' });
      for (const script of extractInlineScripts(html)) {
        for (const line of callsWithoutLocale(script, ts.ScriptKind.JS)) {
          found.push(`plugin-shell:${entry}:${line}`);
        }
      }
    }
    assert.deepEqual(found, [], "pass 'en-US' to match the English MCP App card text");
  });

  it('renders conflict deaths, prediction close dates, panel usage resets, and refusal resets in en-US even on a Turkish browser', () => {
    const resetIso = '2026-12-31T12:00:00Z';
    const expectedReset = new Date(resetIso).toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
    const expectedClose = new Date(resetIso).toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });

    const conflictDoc = mountCardInLocale(CONFLICT_EVENTS_APP_HTML, 'tr-TR', {
      content: [{
        type: 'text',
        text: JSON.stringify({
          data: {
            'ucdp-events': {
              events: [{
                id: 'e1',
                sideA: 'Side A',
                sideB: 'Side B',
                country: 'Country',
                deathsBest: 12345,
                dateStart: '2026-10-02T12:00:00Z',
              }],
            },
          },
        }),
      }],
      _meta: {
        'worldmonitor/usage': {
          unit: 'requests',
          remaining: 5,
          limit: 10,
          resetsAt: resetIso,
        },
      },
    });
    assert.equal(conflictDoc.querySelector('.evt-deaths')?.textContent, '12,345 deaths');
    assert.ok(
      conflictDoc.getElementById('panel-usage')?.textContent?.includes(`· resets ${expectedReset}`),
      `expected English reset timestamp, got: ${conflictDoc.getElementById('panel-usage')?.textContent}`,
    );

    const predictionDoc = mountCardInLocale(PREDICTION_MARKETS_APP_HTML, 'tr-TR', {
      content: [{
        type: 'text',
        text: JSON.stringify({
          data: {
            'markets-bootstrap': {
              geopolitical: [{
                title: 'Contract',
                source: 'polymarket',
                yesPrice: 60,
                endDate: resetIso,
              }],
              tech: [],
              finance: [],
            },
          },
        }),
      }],
    });
    assert.equal(predictionDoc.querySelector('.mkt-closes')?.textContent, `Closes: ${expectedClose}`);

    const refusalDoc = mountCardInLocale(CONFLICT_EVENTS_APP_HTML, 'tr-TR', {
      isError: true,
      content: [{ type: 'text', text: 'Quota exceeded.' }],
      _meta: {
        'worldmonitor/refusal': {
          reason: 'quota-exceeded',
          message: 'Quota exceeded.',
          resetsAt: resetIso,
        },
      },
    });
    assert.equal(refusalDoc.querySelector('.wm-refusal-reset')?.textContent, `Resets ${expectedReset}.`);
  });
});
