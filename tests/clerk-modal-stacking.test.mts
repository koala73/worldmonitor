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

function appLayers(): Layer[] {
  const layers: Layer[] = [];
  const pattern = /z-?index["']?\s*:\s*["']?(\d+)/gi;
  for (const file of walk(SRC)) {
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((text, i) => {
      for (const match of text.matchAll(pattern)) {
        layers.push({ file: relative(ROOT, file), line: i + 1, z: Number(match[1]) });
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
