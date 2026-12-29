import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';

// Run in the normal unit-shards inventory. These reproducible esbuild + gzip-9
// budgets are an early warning, not a substitute for Vercel's deployed artifact
// measurement. MCP reserves 10 KiB below the 1 MiB Edge ceiling; displacement
// gets a separate 300 KiB growth budget even though it has more platform room.
for (const [entry, budget] of [
  // MCP bundles @upstash/redis 1.41 / @upstash/ratelimit 2.2 (+4.2 KB gzip from new Redis
  // class commands, #11602) and Living Investigations tools, resource template, and prompt
  // (+4.5 KB gzip, #11556). Four African tech feeds took it to 1,036,749 bytes (+1 KiB budget,
  // #11773), and opt-in physical verification proxy schema added about 1 KiB (#11763). Claim
  // search then switched from the whole server news catalog to its own name/url/depthUrl slice,
  // leaving room for catalog growth. Main reached 1,037,204 bytes by 2026-12-11; five security
  // feeds' outlet, provenance and source-provider rows took it to 1,037,483 (#12333, +1 KiB).
  // 1014 KiB is the 10 KiB reserve line above, so the next growth must shrink the bundle.
  // The Epoch AI row (#12355) did: the source-provider registry now stores each terms note
  // once and leaves the provider blank when it equals the host, 1,038,365 -> 1,032,208 bytes.
  // The Data Centers layer's QLever and PNNL rows (#12356): 1,032,506 bytes.
  ['api/mcp.ts', 1024 * 1014],
  // The same handler pinned next to Redis, deployed as its own function.
  ['api/mcp-near-redis.ts', 1024 * 1014],
  ['api/displacement/v1/[rpc].ts', 300 * 1024],
  // Orbital Watch point and country RPCs: about 166 KiB after #10725 added per-mission coverage grids (85 KB minified);
  // the budget leaves room for one more mission grid.
  ['api/orbital/v1/[rpc].ts', 192 * 1024],
  // WM Analyst: about 567 KiB once the data router ran the energy shock handler and keyword spike
  // reader in process (#12114) alongside the city-coordinate air-quality gazetteer (#12130).
  // Importing api/mcp/registry instead takes it past the 1 MiB ceiling.
  ['api/chat-analyst.ts', 640 * 1024],
]) {
  test(`${entry} stays within its compressed function budget`, async (t) => {
    const result = await build({
      entryPoints: [entry], bundle: true, minify: true, write: false,
      format: 'esm', platform: 'browser', target: 'es2022', metafile: true,
    });
    if (entry === 'api/mcp.ts') {
      // Claim search reads shared/news-catalog.claim-search.generated.ts; the
      // server slice carries every edition's fetch metadata (~30 KB gzip).
      assert.equal(result.metafile.inputs['shared/news-catalog.server.generated.ts'], undefined,
        'api/mcp.ts bundles the whole server news catalog; import the claim-search slice instead of _feeds');
    }
    const bytes = gzipSync(result.outputFiles[0].contents, { level: 9 }).length;
    t.diagnostic(`${bytes} bytes gzip-9 / ${budget} byte budget`);
    assert.ok(bytes <= budget, `${entry}: ${bytes} bytes exceeds ${budget}; reduce the bundle before shipping`);
  });
}

// `import { z }` binds zod's namespace object as a value, so esbuild keeps every
// zod export, all locales included: about 63 KB gzip in api/mcp.ts.
// docs/solutions/performance-issues/zod-named-z-import-bloats-edge-bundle.md
// Type-only imports (`import type { z }`, `import { type z }`) are erased and stay allowed.
// Anchoring at line start skips commented-out imports and quoted fixtures.
function importsZodValueZ(source) {
  for (const [, typeOnly, specifiers] of source.matchAll(/^import\s+(type\s+)?\{([^}]*)\}\s*from\s*['"]zod['"]/gm)) {
    if (typeOnly) continue;
    if (specifiers.split(',').some((s) => /^z(\s+as\s+\w+)?$/.test(s.trim()))) return true;
  }
  return false;
}

test('the zod import guard flags value imports of z and allows type-only ones', () => {
  for (const flagged of ["import { z } from 'zod';", 'import { ZodError, z } from "zod";', "import {\n  z as zod,\n} from 'zod';"]) {
    assert.equal(importsZodValueZ(flagged), true, flagged);
  }
  for (const allowed of ["import * as z from 'zod';", "import type { z } from 'zod';", "import { type z } from 'zod';", "import { ZodError } from 'zod';", "import { zz } from 'zod';", "// import { z } from 'zod';", "const fixture = \"import { z } from 'zod';\";"]) {
    assert.equal(importsZodValueZ(allowed), false, allowed);
  }
});

test('source files import zod as a namespace, not the named z object', () => {
  const files = execFileSync('git', ['grep', '-l', 'zod', '--', '*.ts', '*.tsx', '*.mts', '*.js', '*.mjs', ':!tests/edge-function-size.test.mjs'], { encoding: 'utf8' })
    .split('\n').filter(Boolean);
  const hits = files.filter((f) => importsZodValueZ(readFileSync(f, 'utf8')));
  assert.deepEqual(hits, [], `use \`import * as z from 'zod'\` in: ${hits.join(', ')}`);
});
