/**
 * Clerk's auth modal must open above every dashboard layer.
 *
 * Clerk stacks its modal backdrop at z-index 10000 by default. The Country
 * Brief sits at 10004 when it fills the screen (every phone, and desktop when
 * maximized), so its Follow and Sign In buttons opened the sign-up form behind
 * the brief: a tap did nothing visible. From 2026-12-05 to 12-11, 0 of 17
 * mobile Follow taps produced an account, against 22 of 90 for the
 * workspace-save pill. The mobile tab bar (10003), the sign-up lifecycle
 * overlay (10050) and other layers in the 10000s cover Clerk's default too.
 *
 * Two bounds:
 * - above every app layer except the payment tier (>= 99990), which is meant
 *   to stay on top of everything, and the boot-failure/skip-link layers;
 * - below Clerk's own dropdown layer (11000), so menus and selects that Clerk
 *   portals out of its modal still open on top of it.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SRC = join(ROOT, 'src');
/** Clerk's default modal z-index (zIndices.modal in @clerk/ui 1.42.4). */
const CLERK_DEFAULT_MODAL_Z = 10000;
/** Clerk's dropdown z-index (zIndices.dropdown in @clerk/ui 1.42.4). */
const CLERK_DROPDOWN_Z = 11000;
/** Payment dialogs, checkout banners and error toasts deliberately stay above auth. */
const PAYMENT_TIER_MIN_Z = 99990;

type Layer = { file: string; line: number; z: number };

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'generated' || name === 'node_modules') continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (/\.(css|ts)$/.test(name) && !/\.test\.ts$/.test(name)) out.push(path);
  }
  return out;
}

/**
 * Drops comments from one line, outside string literals. CSS has only block
 * comments, so `//` there (an unquoted `url(//cdn...)`) is code.
 */
function stripComments(line: string, lang: 'ts' | 'css'): string {
  let out = '';
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line.charAt(i);
    if (quote) {
      out += ch;
      if (ch === '\\') out += line.charAt(++i);
      else if (ch === quote) quote = '';
    } else if (ch === '/' && line[i + 1] === '*') {
      const end = line.indexOf('*/', i + 2);
      if (end < 0) break;
      out += ' ';
      i = end + 1;
    } else if (lang === 'ts' && ch === '/' && line[i + 1] === '/') {
      break;
    } else {
      if (ch === "'" || ch === '"' || ch === '`') quote = ch;
      out += ch;
    }
  }
  return out;
}

/**
 * Every z-index a line of CSS or TS sets, whatever the syntax: a declaration,
 * a style object, cssText, `el.style.zIndex = ...` (every branch of a
 * conditional) or setProperty. Reads each bare integer from the property name
 * to the end of its statement; numbers with a unit (8px, 10s) are not layers.
 */
function zIndexValues(line: string, lang: 'ts' | 'css' = 'ts'): number[] {
  const values: number[] = [];
  // Comments document layers; they don't set them. A JSDoc continuation line
  // (` * ...`) is all comment.
  if (/^\s*\*(?!.*\{)/.test(line)) return values;
  const code = stripComments(line, lang);
  for (const match of code.matchAll(/z-?index/gi)) {
    const rest = code.slice((match.index ?? 0) + match[0].length);
    const statement = rest.split(/[;}]|z-?index/i)[0] ?? '';
    for (const n of statement.matchAll(/(?<![\w.#-])\d+(?![\w.%])/g)) values.push(Number(n[0]));
  }
  return values;
}

function appLayers(): Layer[] {
  const layers: Layer[] = [];
  for (const file of walk(SRC)) {
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((text, i) => {
      for (const z of zIndexValues(text, file.endsWith('.css') ? 'css' : 'ts')) {
        layers.push({ file: relative(ROOT, file), line: i + 1, z });
      }
    });
  }
  return layers;
}

async function modalZFor(theme: 'dark' | 'light'): Promise<number> {
  const { getAppearance } = await import('../src/services/clerk.ts');
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { documentElement: { dataset: { theme } } },
  });
  try {
    const elements = getAppearance().elements as Record<string, { zIndex?: number | string } | undefined>;
    const z = elements.modalBackdrop?.zIndex;
    return z === undefined ? CLERK_DEFAULT_MODAL_Z : Number(z);
  } finally {
    if (saved) Object.defineProperty(globalThis, 'document', saved);
    else delete (globalThis as { document?: unknown }).document;
  }
}

describe('z-index scanner', () => {
  it('reads every syntax src/ uses to set a z-index', () => {
    assert.deepEqual(zIndexValues('  z-index: 10004;'), [10004], 'CSS declaration');
    assert.deepEqual(zIndexValues("    zIndex: '99990',"), [99990], 'style object');
    assert.deepEqual(zIndexValues("banner.style.cssText = `position:fixed;z-index:10050;display:flex`;"), [10050], 'cssText');
    assert.deepEqual(zIndexValues("      ghost.style.zIndex = '10000';"), [10000], 'style assignment');
    assert.deepEqual(
      zIndexValues("div.style.zIndex = tier === 'mega' ? '20000' : '40';"),
      [20000, 40],
      'every branch of a conditional assignment',
    );
    assert.deepEqual(zIndexValues("el.style.setProperty('z-index', '20000');"), [20000], 'setProperty');
    assert.deepEqual(
      zIndexValues("    zIndex: '9990', // above the dashboard, below modal overlays (9999+)"),
      [9990],
      'trailing line comment',
    );
    assert.deepEqual(zIndexValues('  z-index: 50 /* under the 11000 tooltips */;'), [50], 'block comment');
    assert.deepEqual(zIndexValues('/* z-index 11000 belongs to Clerk */'), [], 'comment-only line');
    assert.deepEqual(zIndexValues('   * z-index 11000 is the Clerk dropdown'), [], 'JSDoc continuation line');
    assert.deepEqual(
      zIndexValues("el.style.cssText = 'background:url(//cdn.example/a.png);z-index:20000';"),
      [20000],
      'protocol-relative URL inside a string',
    );
    assert.deepEqual(
      zIndexValues('.hero { background: url(//cdn.example/a.png); z-index: 20000; }', 'css'),
      [20000],
      'unquoted protocol-relative URL in CSS',
    );
  });
});

describe('Clerk modal stacking', () => {
  for (const theme of ['dark', 'light'] as const) {
    it(`opens above every app layer in the ${theme} theme`, async () => {
      const modalZ = await modalZFor(theme);
      const covering = appLayers().filter(
        (l) => l.z >= modalZ && l.z < PAYMENT_TIER_MIN_Z,
      );
      assert.deepEqual(
        covering.map((l) => `${l.file}:${l.line} z-index ${l.z}`),
        [],
        `these layers would cover Clerk's sign-in/sign-up modal (z-index ${modalZ})`,
      );
    });

    it(`keeps Clerk's own dropdowns above its modal in the ${theme} theme`, async () => {
      const modalZ = await modalZFor(theme);
      assert.ok(
        modalZ < CLERK_DROPDOWN_Z,
        `modal z-index ${modalZ} must stay below Clerk's dropdown layer (${CLERK_DROPDOWN_Z})`,
      );
    });
  }
});
