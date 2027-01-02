import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';

const ROOT = resolve(import.meta.dirname, '..');
const read = (relPath: string) => readFile(resolve(ROOT, relPath), 'utf8');

describe('notification and OAuth Pro entitlement security invariant', () => {
  for (const file of [
    'api/notify.ts',
    'api/slack/oauth/start.ts',
    'api/discord/oauth/start.ts',
    'api/notion/oauth/start.ts',
  ]) {
    it(`${file} enforces tier-backed entitlement and never grants access from Clerk role alone`, async () => {
      const src = await read(file);

      assert.doesNotMatch(
        src,
        /checkProEntitlement\(session\.userId,\s*session\.role,/,
      );
      assert.match(
        src,
        /checkTierProEntitlement\(session\.userId,\s*(?:cors|corsHeaders)\)/,
      );
    });
  }
});
