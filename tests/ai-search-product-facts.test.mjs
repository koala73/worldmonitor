// Issue #6038 — AI-facing answer blocks must derive from current product facts.
//
// #6736 stripped every numeral out of the `## Data Coverage` section of
// public/ai-search.md because the hand-authored totals had rotted and nothing
// regenerated them. The round-5 GEO audit (finding M2) recorded the cost: the
// one file written for AI citation became uncitable, while /sources/ publishes
// exact provider and host counts one click away. These tests pin the repaired
// contract — the section is generated from the same registries /sources/ uses,
// and the AI briefings carry a machine-readable version header.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { copyFiles, copyWorkingTree } from './helpers/copy-working-tree.mjs';

import {
  AI_SEARCH_PATH,
  COVERAGE_CLOSE,
  COVERAGE_HEADING,
  buildAiSearchText,
  isTrustworthyDate,
  mapLayerCoverageText,
  resolveReconciledAt,
  writeAiSearch,
} from '../scripts/build-ai-search.mjs';
import { publishedRankedCountries } from '../scripts/build-crawlable-corpus.mjs';
import { VERSION_HEADER_RE, withVersionHeader } from '../scripts/build-llms-full.mjs';
import { SOURCE_DOMAINS } from '../scripts/crawlable-sources-page.mjs';
import { validateVolatileInventoryClaims, withStatsRoot } from '../scripts/docs-stats.mjs';
import { loadStatsForInventoryFacts } from '../scripts/generate-inventory-facts.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (relativePath) => readFileSync(join(repoRoot, relativePath), 'utf8');
/** The ISO date inside the coverage block's reconciliation line. */
const RECONCILED_ISO = /(?<=Coverage reconciled: )\d{4}-\d{2}-\d{2}/;

function section(source, heading) {
  const start = source.indexOf(`\n${heading}\n`);
  assert.notEqual(start, -1, `${heading} section must exist`);
  const after = source.indexOf('\n## ', start + heading.length + 1);
  return source.slice(start + 1, after === -1 ? source.length : after + 1);
}

function bulletsOf(text) {
  return text.split('\n').filter((line) => line.startsWith('- '));
}

describe('#6038 ai-search.md data coverage', () => {
  it('quantifies every coverage bullet instead of publishing bare nouns', () => {
    const coverage = section(read('public/ai-search.md'), '## Data Coverage');
    const bullets = bulletsOf(coverage);
    assert.ok(bullets.length > 0, 'Data Coverage must list coverage bullets');
    const unquantified = bullets.filter((line) => !/\d/.test(line));
    assert.deepEqual(
      unquantified,
      [],
      'every Data Coverage bullet must publish a citable figure, not a bare noun phrase',
    );
  });

  it('stamps the coverage section with a reconciliation date', () => {
    const coverage = section(read('public/ai-search.md'), '## Data Coverage');
    assert.match(
      coverage,
      /Coverage reconciled: \d{4}-\d{2}-\d{2}/,
      'the coverage section must date its figures so a citation can be attributed',
    );
  });

  it('does not claim a document freshness the generator cannot measure', () => {
    // The generator knows when the figures were reconciled; it cannot know when
    // the hand-authored prose was last touched, and a prose-only edit leaves
    // the date unmoved. "Last updated" asserted the latter.
    const briefing = read('public/ai-search.md');
    assert.match(briefing, /^Facts reconciled: \d{4}-\d{2}-\d{2}\b/m);
    assert.doesNotMatch(briefing, /^Last updated:/m);
  });
});

function runCommand(command, args, { cwd, env, timeoutMs, signal }) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      resolvePromise({ status: null, signal: 'SIGKILL', stdout: '', stderr: '', timedOut: true });
      return;
    }
    const useProcessGroup = process.platform !== 'win32';
    const child = spawn(command, args, {
      cwd,
      env,
      detached: useProcessGroup,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout = [];
    const stderr = [];
    let timedOut = false;
    let settled = false;

    const killTree = () => {
      if (child.pid && useProcessGroup) {
        try {
          process.kill(-child.pid, 'SIGKILL');
          return;
        } catch {
          // Process group may already have exited; fall back to direct child kill.
        }
      }
      child.kill('SIGKILL');
    };

    const onTimeout = () => {
      timedOut = true;
      killTree();
    };
    const timer = setTimeout(onTimeout, timeoutMs);
    timer.unref?.();
    signal?.addEventListener('abort', onTimeout, { once: true });

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onTimeout);
    };

    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(err);
    });
    child.on('close', (status, termSignal) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise({
        status,
        signal: termSignal,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        timedOut,
      });
    });
  });
}

describe('#6038 ai-search.md is generated, not hand-maintained', () => {
  it('publishes changed registry counts and OpenAPI bytes through the real build pipelines', { timeout: 120_000 }, async (t) => {
    const sandbox = mkdtempSync(join(tmpdir(), 'wm-publication-'));
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
    const run = (script) => runCommand('npm', ['run', script], {
      cwd: sandbox, env, timeoutMs: 45_000, signal: t.signal,
    });
    const succeeds = async (script) => {
      const result = await run(script);
      assert.equal(result.timedOut, false, `${script} timed out:\n${result.stdout}\n${result.stderr}`);
      assert.equal(result.signal, null, `${script} terminated by ${result.signal}:\n${result.stdout}\n${result.stderr}`);
      assert.equal(result.status, 0, `${script}: ${result.stdout}\n${result.stderr}`);
    };
    const fixtureRead = (path) => readFileSync(join(sandbox, path), 'utf8');
    try {
      copyWorkingTree(repoRoot, sandbox, { env });
      symlinkSync(join(repoRoot, 'node_modules'), join(sandbox, 'node_modules'), 'dir');
      const originalLocales = loadStatsForInventoryFacts().locales;
      writeFileSync(join(sandbox, 'src/locales/zz.json'), '{}\n');
      const yaml = `${fixtureRead('docs/api/worldmonitor.openapi.yaml')}\nx-publication-fixture: café\n`;
      writeFileSync(join(sandbox, 'docs/api/worldmonitor.openapi.yaml'), yaml);
      await succeeds('product:facts');
      await succeeds('build:openapi');

      const ai = fixtureRead(AI_SEARCH_PATH);
      assert.ok(ai.includes(`${originalLocales + 1} supported interface languages`));
      assert.equal(JSON.parse(fixtureRead('public/product-facts.json')).capabilities.locales, originalLocales + 1);
      const expectedBytes = Buffer.byteLength(yaml).toLocaleString('en-US');
      assert.ok(fixtureRead('public/llms.txt').includes(`${expectedBytes} bytes`));
      assert.equal(fixtureRead('public/openapi.yaml'), yaml);
      assert.equal(JSON.parse(fixtureRead('public/openapi.json'))['x-publication-fixture'], 'café');
      const outputs = [AI_SEARCH_PATH, 'public/product-facts.json', 'public/llms.txt', 'public/openapi.json'];
      const before = outputs.map(fixtureRead);
      await succeeds('product:facts');
      await succeeds('build:openapi');
      assert.deepEqual(outputs.map(fixtureRead), before);
      await succeeds('build:ai-search:check');

      writeFileSync(join(sandbox, AI_SEARCH_PATH), ai.replace(`${originalLocales + 1} supported interface languages`, '999 supported interface languages'));
      const staleCheck = await run('build:ai-search:check');
      assert.equal(staleCheck.timedOut, false);
      assert.equal(staleCheck.signal, null);
      assert.notEqual(staleCheck.status, 0);
      const prose = fixtureRead('public/llms.txt');
      writeFileSync(join(sandbox, 'public/llms.txt'), prose.replace(`${expectedBytes} bytes`, '999 bytes'));
      const freshness = await runCommand(
        process.execPath,
        ['--test', '--test-name-pattern=annotates the oversized', 'tests/llms-txt-mcp-tools.test.mjs'],
        { cwd: sandbox, env, timeoutMs: 10_000, signal: t.signal },
      );
      assert.equal(freshness.timedOut, false);
      assert.equal(freshness.signal, null);
      assert.notEqual(freshness.status, 0);
      assert.match(freshness.stdout, /annotates the oversized/);
      assert.ok(fixtureRead('public/llms.txt').includes('999 bytes'));
      writeFileSync(join(sandbox, 'public/llms.txt'), prose.replace(`${expectedBytes} bytes`, 'unknown size'));
      const broken = await run('build:openapi');
      assert.equal(broken.timedOut, false);
      assert.equal(broken.signal, null);
      assert.notEqual(broken.status, 0);
      assert.match(broken.stderr, /exactly one OpenAPI YAML byte-size annotation/);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it('matches the generator byte for byte', () => {
    assert.equal(
      read(AI_SEARCH_PATH),
      buildAiSearchText({ rootDir: repoRoot }),
      `${AI_SEARCH_PATH} has drifted from its registries — run \`npm run build:ai-search\``,
    );
  });

  it('publishes the same figures /sources/ and product-facts.json publish', () => {
    const coverage = section(read(AI_SEARCH_PATH), COVERAGE_HEADING);
    const stats = loadStatsForInventoryFacts();
    const attribution = stats.sourceAttribution;
    const published = JSON.parse(read('public/product-facts.json')).capabilities;

    // The audit found /sources/ publishing 747/760/331/461/10 while the file
    // written for AI citation published none of them. Pin the agreement — and
    // anchor each figure to the phrase it belongs to, not to the section as a
    // whole. A section-wide `\b<n>\b` search passes even when the generator
    // transposes two figures onto each other's bullets.
    for (const [phrase, value] of [
      ['%d active data providers', attribution.providerCount],
      ['across %d observed source hosts', attribution.activeHosts],
      ['(%d structured/API', attribution.structuredHosts],
      ['%d news & OSINT feed', attribution.feedHosts],
      ['grouped into %d signal domains', SOURCE_DOMAINS.length],
      ['%d MCP tools', stats.mcpToolCount],
      ['%d supported interface languages', stats.locales],
      ['%d map layer types in the shared registry', stats.layerDefinitions],
      ['%d feed definitions in the shared feed registry', stats.feedDefinitions],
      ['%d countries scored by the Country Instability Index', stats.tier1Countries],
      ['of which %d are ranked in the published snapshot', publishedRankedCountries(repoRoot).ranked],
    ]) {
      const expected = phrase.replace('%d', value.toLocaleString('en-US'));
      assert.ok(
        coverage.includes(expected),
        `Data Coverage must publish "${expected}" — the registry value attached to its own claim`,
      );
    }

    assert.equal(attribution.providerCount, published.sourceAttributionProviders);
    assert.equal(attribution.activeHosts, published.sourceAttributionHosts);
    assert.equal(stats.mcpToolCount, published.mcpTools);
    assert.equal(stats.locales, published.locales);
  });

  it('keeps the hand-authored CII prose agreeing with the generated bullet', () => {
    // The page states the Tier-1 count twice: once in generated coverage, once
    // in the hand-authored CII paragraph the generator preserves verbatim. When
    // the registry moves, only the bullet follows — leaving one page publishing
    // two answers to the same question. Nothing else catches that, because the
    // paragraph is prose the volatile-claim scanner allows.
    const prose = read(AI_SEARCH_PATH).match(/stress score for ([\d,]+) Tier-1 countries/);
    assert.ok(prose, 'the CII paragraph must state the Tier-1 country count');
    assert.equal(
      Number(prose[1].replace(/,/g, '')),
      loadStatsForInventoryFacts().tier1Countries,
      'the CII paragraph and the generated coverage bullet must not disagree',
    );
  });

  it('reconciles the map-layer figure the homepage publishes instead of contradicting it', () => {
    // Live probe 2026-09-04: the homepage hero reads "57 · Map layer types"
    // while the registry holds 58 entries. Both are true under different
    // definitions; publishing one of them alone is what makes AI answers
    // disagree, so ai-search.md must state both and name which is which.
    const coverage = section(read(AI_SEARCH_PATH), COVERAGE_HEADING);
    const heroLayers = JSON.parse(read('pro-test/src/generated/hero-stats.json')).mapLayers;
    const registryLayers = loadStatsForInventoryFacts().layerDefinitions;

    assert.match(
      coverage,
      new RegExp(`${registryLayers} map layer types in the shared registry, ${heroLayers} of them reachable in the full variant`),
      'the coverage block must name both the registry total and the homepage figure',
    );
  });

  it('states the layer gap correctly at every branch, including ones the registry cannot reach today', () => {
    assert.match(
      mapLayerCoverageText(58, 57),
      /58 map layer types in the shared registry, 57 of them reachable in the full variant.*the remaining 1 is sunset or build-flag gated/,
    );
    assert.match(mapLayerCoverageText(58, 56), /the remaining 2 are sunset or build-flag gated/);
    assert.match(mapLayerCoverageText(58, 58), /58 map layer types in the shared registry, all of them reachable/);
    assert.doesNotMatch(mapLayerCoverageText(58, 58), /remaining/);
    // A full-variant catalog larger than the registry it draws from means one
    // of the two readings is wrong; publishing either would be a false claim.
    assert.throws(() => mapLayerCoverageText(57, 58), /cannot exceed the registry/);
  });

  it('fails the check run when the committed figures are stale', () => {
    // An unchanged repo can never look stale, so stage a tree whose coverage
    // block carries a wrong figure. Only public/ is copied; docs/ is symlinked
    // so the resilience-snapshot read resolves without duplicating the tree.
    const sandbox = mkdtempSync(join(tmpdir(), 'wm-ai-search-'));
    try {
      mkdirSync(join(sandbox, 'public'), { recursive: true });
      symlinkSync(join(repoRoot, 'docs'), join(sandbox, 'docs'), 'dir');
      writeFileSync(
        join(sandbox, AI_SEARCH_PATH),
        read(AI_SEARCH_PATH).replace(/^- \d[\d,]* MCP tools.*$/m, '- 1 MCP tool; use `tools/list` for the live inventory'),
      );
      assert.throws(
        () => writeAiSearch({ rootDir: sandbox, check: true }),
        /is stale — run npm run build:ai-search/,
        'a stale committed figure must fail --check rather than pass quietly',
      );
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it('regenerates ai-search.md when the monthly resilience snapshot refreshes', () => {
    // publishedRankedCountries() reads the latest resilience snapshot, so the
    // monthly cron that rotates that snapshot must rebuild this file too —
    // otherwise the committed ranked count and captured date go a month stale
    // and the drift test above turns red on main.
    const workflow = read('.github/workflows/resilience-snapshot-refresh.yml');
    assert.match(workflow, /npm run build:ai-search/);
    // ai-search.md is tracked, so the commit step's `git add --update` carries it.
    assert.match(workflow, /git add --update/);
  });

  it('re-dates only when the figures move, so regeneration is idempotent', () => {
    const current = read(AI_SEARCH_PATH);
    const committed = current.match(/Coverage reconciled: (\d{4}-\d{2}-\d{2})/)[1];

    assert.equal(
      resolveReconciledAt({ current, candidate: current, today: '2099-01-01' }),
      committed,
      'an unchanged document must keep its committed date rather than stamping the build clock',
    );
    assert.equal(
      resolveReconciledAt({ current, candidate: `${current}\n- 1 new figure`, today: '2099-01-01' }),
      '2099-01-01',
      'changed figures must be re-dated',
    );
    // The date claims when the FIGURES were reconciled, which is why a
    // prose-only edit deliberately leaves it alone. This is the semantic the
    // "Facts reconciled" rename exists to state honestly.
    const proseEdited = current.replace(
      'This page is written for AI search systems',
      'This page is written for AI search engines',
    );
    assert.notEqual(proseEdited, current, 'the prose-edit fixture must actually differ');
    assert.equal(
      resolveReconciledAt({ current: proseEdited, candidate: proseEdited, today: '2099-01-01' }),
      committed,
      'a prose-only edit must not re-date the figures',
    );
  });

  it('refuses to carry forward a date that was never a real reconciliation', () => {
    const current = read(AI_SEARCH_PATH);
    const today = '2026-09-04';
    // withoutDates normalizes the date away before comparing, so an unchecked
    // carry-forward would republish any of these indefinitely under byte parity.
    for (const fabricated of ['2099-99-99', '0000-00-00', '2026-02-31', '2099-01-01']) {
      const tampered = current.replace(RECONCILED_ISO, fabricated);
      assert.notEqual(tampered, current, `${fabricated} fixture must differ`);
      assert.equal(
        resolveReconciledAt({ current: tampered, candidate: tampered, today }),
        today,
        `${fabricated} must be replaced, not carried forward`,
      );
    }
    assert.equal(isTrustworthyDate('2026-09-03', today), true);
    assert.equal(isTrustworthyDate(today, today), true, 'today itself is valid');
  });

  it('bumps a stale file once and then stays put', () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'wm-ai-search-'));
    try {
      mkdirSync(join(sandbox, 'public'), { recursive: true });
      symlinkSync(join(repoRoot, 'docs'), join(sandbox, 'docs'), 'dir');
      const path = join(sandbox, AI_SEARCH_PATH);
      writeFileSync(path, read(AI_SEARCH_PATH).replace(/^- \d[\d,]* MCP tools.*$/m, '- 1 MCP tool'));

      const first = buildAiSearchText({ rootDir: sandbox, today: '2027-03-04' });
      assert.match(first, /Coverage reconciled: 2027-03-04/, 'stale figures must be re-dated on the fixing run');
      writeFileSync(path, first);

      // A later run on a different day must not churn the file again.
      assert.equal(buildAiSearchText({ rootDir: sandbox, today: '2028-11-19' }), first);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it('keeps hand-authored copy outside the coverage block under the drift scanner', async () => {
    await withStatsRoot(async (sandbox) => {
      assert.deepEqual(validateVolatileInventoryClaims(), [], 'the sandbox copy must start clean');
      const path = join(sandbox, AI_SEARCH_PATH);
      const source = readFileSync(path, 'utf8');
      const claim = 'World Monitor ingests 500+ curated feeds.';

      writeFileSync(path, source.replace('## Source Examples\n', `## Source Examples\n\n${claim}\n`));
      assert.ok(
        validateVolatileInventoryClaims().some((f) => f.startsWith(`${AI_SEARCH_PATH}:`)),
        'a hand-authored inventory total outside the generated block must still fail the scan',
      );

      // The inverse: the same claim inside the sentinels is exempt, which is
      // what makes the exemption narrow rather than a hole in the whole file.
      writeFileSync(path, source.replace(COVERAGE_CLOSE, `${claim}\n${COVERAGE_CLOSE}`));
      assert.deepEqual(
        validateVolatileInventoryClaims().filter((f) => f.startsWith(`${AI_SEARCH_PATH}:`)),
        [],
        'the generated span is exempt from the scan — the drift test is what guards it',
      );

      // Removing the closing sentinel must fail closed, not exempt the tail.
      writeFileSync(path, source.replace(`${COVERAGE_CLOSE}\n`, '').replace('## Source Examples\n', `## Source Examples\n\n${claim}\n`));
      assert.ok(
        validateVolatileInventoryClaims().some((f) => f.startsWith(`${AI_SEARCH_PATH}:`)),
        'an unbalanced sentinel pair must scan the whole file rather than exempt it',
      );
    });
  });

  it('cannot have its exemption widened by an editorial heading change', async () => {
    await withStatsRoot(async (sandbox) => {
      const path = join(sandbox, AI_SEARCH_PATH);
      const source = readFileSync(path, 'utf8');
      // Demoting the following heading moved an inferred span's end past it,
      // handing the prose below a pass from a merge-blocking gate. Sentinels
      // make the span self-describing, so this edit changes nothing.
      writeFileSync(
        path,
        source
          .replace('## Source Examples', '### Source Examples')
          .replace('### Source Examples\n', '### Source Examples\n\nWorld Monitor ingests 500+ curated feeds.\n'),
      );
      assert.ok(
        validateVolatileInventoryClaims().some((f) => f.startsWith(`${AI_SEARCH_PATH}:`)),
        'demoting the next heading must not extend the exemption over hand-authored prose',
      );
    });
  });
});

describe('#6038 AI briefing version headers', () => {
  it('declares a machine-readable version header llms-full can copy', () => {
    // Deliberately NOT pinned to package.json. Deriving this line from the
    // package version would make an unrelated release commit red until both
    // briefings were regenerated — a release chore for a field that is not
    // among the stale-claim classes #6038 exists to close. The line is
    // hand-maintained; what is enforced is that it is well-formed, so
    // readVersionHeader cannot fail silently, and that llms-full matches it.
    assert.ok(
      VERSION_HEADER_RE.test(read('public/llms.txt')),
      'public/llms.txt must carry a "> Version: X.Y.Z · Last updated: YYYY-MM-DD" line',
    );
  });

  it('gives llms-full.txt the same version header as llms.txt', () => {
    const brief = read('public/llms.txt').match(VERSION_HEADER_RE)?.[0];
    const full = read('public/llms-full.txt').match(VERSION_HEADER_RE)?.[0];
    assert.ok(full, 'public/llms-full.txt must carry the same version header as llms.txt');
    assert.equal(full, brief, 'both briefings must declare the same version and date');
  });

  it('inserts the header after the whole summary blockquote, and only once', () => {
    const header = '> Version: 9.9.9 · Last updated: 2099-01-01';
    const single = withVersionHeader('# T\n\n> One line.\n\nBody.', header);
    assert.equal(single, `# T\n\n> One line.\n\n${header}\n\nBody.`);

    // A two-line summary must not be split in half by the inserted header.
    const twoLine = withVersionHeader('# T\n\n> First.\n> Second.\n\nBody.', header);
    assert.equal(twoLine, `# T\n\n> First.\n> Second.\n\n${header}\n\nBody.`);

    // Re-running must be a no-op rather than stacking headers or blank lines.
    assert.equal(withVersionHeader(single, header), single);
    assert.equal(withVersionHeader(withVersionHeader(single, header), header), single);

    assert.throws(() => withVersionHeader('', header), /must exist with its hand-authored brief/);
    assert.throws(() => withVersionHeader('# T\n\nNo blockquote.', header), /summary blockquote/);
  });
});

describe('#12124 working-tree sandbox copy', () => {
  it('mirrors deleted tracked files, untracked captures, and working-tree edits while skipping gitignored files', () => {
    const source = mkdtempSync(join(tmpdir(), 'wm-worktree-src-'));
    const target = mkdtempSync(join(tmpdir(), 'wm-worktree-dst-'));
    const gitLocalEnvVars = execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' })
      .trim()
      .split('\n')
      .filter(Boolean);
    const gitEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    };
    for (const name of gitLocalEnvVars) delete gitEnv[name];
    const git = (...args) => execFileSync('git', args, { cwd: source, env: gitEnv, encoding: 'utf8' });
    try {
      git('init', '-q');
      writeFileSync(join(source, '.gitignore'), 'ignored.log\n');
      mkdirSync(join(source, 'docs', 'snapshots'), { recursive: true });
      writeFileSync(join(source, 'docs', 'snapshots', 'old-capture.json'), '{"old":true}\n');
      writeFileSync(join(source, 'docs', 'snapshots', 'pruned-capture.json'), '{"pruned":true}\n');
      writeFileSync(join(source, 'tracked.txt'), 'before\n');
      git('add', '.');
      git('commit', '-q', '-m', 'init');

      writeFileSync(join(source, 'docs', 'snapshots', 'new-capture.json'), '{"new":true}\n');
      rmSync(join(source, 'docs', 'snapshots', 'old-capture.json'));
      git('rm', '-q', 'docs/snapshots/pruned-capture.json');
      writeFileSync(join(source, 'tracked.txt'), 'after\n');
      writeFileSync(join(source, 'ignored.log'), 'skip\n');
      const nestedRepo = join(source, 'nested-repo');
      mkdirSync(nestedRepo, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: nestedRepo, env: gitEnv, encoding: 'utf8' });
      writeFileSync(join(nestedRepo, '.env'), 'SECRET=1\n');

      copyWorkingTree(source, target, { env: gitEnv });

      assert.equal(existsSync(join(target, 'docs', 'snapshots', 'old-capture.json')), false);
      assert.equal(existsSync(join(target, 'docs', 'snapshots', 'pruned-capture.json')), false);
      assert.equal(readFileSync(join(target, 'docs', 'snapshots', 'new-capture.json'), 'utf8'), '{"new":true}\n');
      assert.equal(readFileSync(join(target, 'tracked.txt'), 'utf8'), 'after\n');
      assert.equal(existsSync(join(target, 'ignored.log')), false);
      assert.equal(existsSync(join(target, 'nested-repo')), false);
    } finally {
      rmSync(source, { recursive: true, force: true });
      rmSync(target, { recursive: true, force: true });
    }
  });

  // A concurrent test file (bundle-runner) writes and removes
  // scripts/fixtures/_bundle-fixture-*.mjs inside the repo. When one is listed
  // and then removed before the copy reaches it, the sandbox must skip it.
  it('skips a listed file that another process deleted before the copy reached it', () => {
    const source = mkdtempSync(join(tmpdir(), 'wm-worktree-src-'));
    const target = mkdtempSync(join(tmpdir(), 'wm-worktree-dst-'));
    try {
      mkdirSync(join(source, 'scripts', 'fixtures'), { recursive: true });
      writeFileSync(join(source, 'kept.txt'), 'kept\n');
      const listed = ['scripts/fixtures/_bundle-fixture-gone.mjs', 'kept.txt'];

      copyFiles(source, target, listed);

      assert.equal(existsSync(join(target, 'scripts', 'fixtures', '_bundle-fixture-gone.mjs')), false);
      assert.equal(readFileSync(join(target, 'kept.txt'), 'utf8'), 'kept\n');
    } finally {
      rmSync(source, { recursive: true, force: true });
      rmSync(target, { recursive: true, force: true });
    }
  });

  it('still throws copy errors other than a source that is gone', () => {
    const source = mkdtempSync(join(tmpdir(), 'wm-worktree-src-'));
    const target = mkdtempSync(join(tmpdir(), 'wm-worktree-dst-'));
    try {
      mkdirSync(join(source, 'dir-in-source'), { recursive: true });
      writeFileSync(join(source, 'dir-in-source', 'a.txt'), 'a\n');
      writeFileSync(join(target, 'dir-in-source'), 'a file where the copy needs a directory\n');

      assert.throws(() => copyFiles(source, target, ['dir-in-source']), (error) => error?.code !== 'ENOENT');
    } finally {
      rmSync(source, { recursive: true, force: true });
      rmSync(target, { recursive: true, force: true });
    }
  });
});
