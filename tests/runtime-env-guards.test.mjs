// Env-source guard by design (#8690, section 2): this suite checks explicit
// Vite env reads and rejects whole-object and dynamic-access source patterns.
// Runtime values after Vite replaces env expressions cannot show which
// source-access pattern produced them.
//
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const runtimeSrc = readFileSync(resolve(__dirname, '../src/services/runtime.ts'), 'utf-8');
// #5911 split the desktop detector (and its VITE_DESKTOP_RUNTIME read) into a
// dependency-free leaf, and #5912 moved that leaf to src/config/ so config
// modules can import it (src/services/desktop-runtime.ts only re-exports it).
// The allow-list invariant follows the implementation: both halves are
// asserted, so the split cannot be used to smuggle in a whole-env snapshot.
const desktopRuntimeSrc = readFileSync(resolve(__dirname, '../src/config/desktop-runtime.ts'), 'utf-8');

describe('runtime env guards', () => {
  it('reads only explicit import.meta.env properties through a guarded ENV wrapper', () => {
    assert.doesNotMatch(
      runtimeSrc,
      /return\s+import\.meta\.env\b/,
      'runtime.ts must not return the whole Vite env object to client code',
    );
    assert.doesNotMatch(
      runtimeSrc,
      /\b(?:const|let|var)\s+\w+\s*=\s*import\.meta\.env\b/,
      'runtime.ts must not snapshot import.meta.env into a local object',
    );
  });

  it('holds the same allow-list discipline in the extracted desktop-runtime leaf', () => {
    assert.doesNotMatch(
      desktopRuntimeSrc,
      /return\s+import\.meta\.env\b/,
      'desktop-runtime.ts must not return the whole Vite env object to client code',
    );
    assert.doesNotMatch(
      desktopRuntimeSrc,
      /\b(?:const|let|var)\s+\w+\s*=\s*import\.meta\.env\b/,
      'desktop-runtime.ts must not snapshot import.meta.env into a local object',
    );
    // One owner for the flag: a second reader in runtime.ts would let the two
    // disagree about what "desktop" means.
    assert.doesNotMatch(
      runtimeSrc,
      /VITE_DESKTOP_RUNTIME/,
      'runtime.ts must source the desktop flag from desktop-runtime.ts, not re-read it',
    );
  });

  it('runtime-config.ts does not dynamically read the Vite env object for secrets', () => {
    const runtimeConfigSrc = readFileSync(resolve(__dirname, '../src/services/runtime-config.ts'), 'utf-8');
    assert.doesNotMatch(
      runtimeConfigSrc,
      /\.env\?\.\[[^\]]+\]/,
      'runtime-config.ts must not dynamically index import.meta.env for runtime secrets',
    );
  });
});
