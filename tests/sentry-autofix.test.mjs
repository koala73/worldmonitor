import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { attemptsFromLedger, isCandidate, selectCandidates, trimEvent } from '../scripts/sentry-autofix/select.mjs';
import { gatePatch, judge, main as verifyMain, parsePatch, untrackedFiles } from '../scripts/sentry-autofix/verify.mjs';
import { asTestUser, testCommands } from '../scripts/sentry-autofix/run-tests.mjs';
import { body, fence, patchStatus, readResult, reservation, title } from '../scripts/sentry-autofix/report.mjs';

const NOW = Date.parse('2026-12-04T12:00:00Z');
const HOUR = 3_600_000;

// Shaped like rows of the Sentry issues list (captured 2026-12-04): count is a string, userCount a number.
const issue = (over = {}) => ({
  id: '7816030065',
  shortId: 'WORLDMONITOR-1HP',
  title: 'SyntaxError: Invalid regular expression',
  status: 'unresolved',
  substatus: 'new',
  issueCategory: 'error',
  level: 'error',
  count: '1',
  userCount: 1,
  lastSeen: '2026-12-04T08:00:00Z',
  ...over,
});

describe('selection rule', () => {
  it('takes a new error with one event from one user', () => {
    assert.equal(isCandidate(issue()), true);
  });

  it('takes a warning only when it regresses or escalates', () => {
    assert.equal(isCandidate(issue({ level: 'warning', substatus: 'new' })), false);
    assert.equal(isCandidate(issue({ level: 'warning', substatus: 'ongoing' })), false);
    assert.equal(isCandidate(issue({ level: 'warning', substatus: 'regressed' })), true);
    assert.equal(isCandidate(issue({ level: 'warning', substatus: 'escalating' })), true);
  });

  it('skips ongoing errors, resolved issues, other categories and malformed IDs', () => {
    assert.equal(isCandidate(issue({ substatus: 'ongoing' })), false);
    assert.equal(isCandidate(issue({ status: 'resolved' })), false);
    assert.equal(isCandidate(issue({ issueCategory: 'performance' })), false);
    assert.equal(isCandidate(issue({ shortId: 'WORLDMONITOR-1HP; rm -rf /' })), false);
    assert.equal(isCandidate(issue({ id: '12a' })), false);
    assert.equal(isCandidate(issue({ level: 'info' })), false);
  });

  it('skips the dashboard health-incident reports, which describe seeders rather than code', () => {
    assert.equal(isCandidate(issue({ title: 'Error: Health source incident: forecasts STALE_SEED', level: 'error' })), false);
  });
});

describe('caps and the ledger', () => {
  const many = ['1A', '1B', '1C', '1D'].map((suffix, i) => issue({ id: String(100 + i), shortId: `WORLDMONITOR-${suffix}` }));

  it('takes at most maxPerRun issues', () => {
    const { candidates } = selectCandidates(many, [], { now: NOW, maxPerRun: 2, maxPerDay: 6 });
    assert.equal(candidates.length, 2);
  });

  it('counts every attempt in the last day against the daily cap', () => {
    const attempts = [1, 2, 3, 4, 5].map((h) => ({ shortId: `WORLDMONITOR-Z${h}`, at: NOW - h * HOUR }));
    const { candidates, budget } = selectCandidates(many, attempts, { now: NOW, maxPerRun: 2, maxPerDay: 6 });
    assert.equal(budget, 1);
    assert.equal(candidates.length, 1);
    const full = selectCandidates(many, [...attempts, { shortId: 'WORLDMONITOR-Z6', at: NOW - HOUR }], { now: NOW });
    assert.deepEqual(full.candidates, []);
  });

  it('does not retry an issue attempted within the retry window, even after a crash', () => {
    const attempts = [{ shortId: 'WORLDMONITOR-1A', at: NOW - 3 * 24 * HOUR }];
    const { candidates } = selectCandidates(many, attempts, { now: NOW, maxPerRun: 4, maxPerDay: 10 });
    assert.ok(!candidates.some((c) => c.shortId === 'WORLDMONITOR-1A'));
    const later = selectCandidates(many, [{ shortId: 'WORLDMONITOR-1A', at: NOW - 8 * 24 * HOUR }], { now: NOW, maxPerRun: 4, maxPerDay: 10 });
    assert.ok(later.candidates.some((c) => c.shortId === 'WORLDMONITOR-1A'));
  });

  it('ranks errors before warnings and regressions before new issues', () => {
    const rows = [
      issue({ id: '1', shortId: 'WORLDMONITOR-W', level: 'warning', substatus: 'regressed' }),
      issue({ id: '2', shortId: 'WORLDMONITOR-N', substatus: 'new' }),
      issue({ id: '3', shortId: 'WORLDMONITOR-R', substatus: 'regressed' }),
    ];
    const { candidates } = selectCandidates(rows, [], { now: NOW, maxPerRun: 3, maxPerDay: 6 });
    assert.deepEqual(candidates.map((c) => c.shortId), ['WORLDMONITOR-R', 'WORLDMONITOR-N', 'WORLDMONITOR-W']);
  });

  it('fails on a non-array issue list instead of reading an error body as a quiet board', () => {
    assert.throws(() => selectCandidates({ detail: 'Invalid token' }, [], { now: NOW }), /array/);
  });

  it('reads attempts from report titles and ignores other issues', () => {
    const attempts = attemptsFromLedger([
      { title: '[WORLDMONITOR-1HP] product_bug (verified): x', created_at: '2026-12-04T10:00:00Z' },
      { title: 'Unrelated note', created_at: '2026-12-04T10:00:00Z' },
      { title: '[WORLDMONITOR-1HQ] noise (no_patch): y', created_at: 'not a date' },
    ]);
    assert.deepEqual(attempts, [{ shortId: 'WORLDMONITOR-1HP', at: Date.parse('2026-12-04T10:00:00Z') }]);
  });
});

describe('event trimming', () => {
  const event = {
    eventID: 'abc',
    release: { version: '7266f6e2d4f99bf50cd61b04f2d8169cec3f1e32' },
    platform: 'javascript',
    title: 'TypeError: x is undefined',
    user: { id: 'user_123', email: 'someone@example.com', ip_address: '203.0.113.9' },
    tags: [
      { key: 'url', value: 'https://www.worldmonitor.app/dashboard?key=secret-token' },
      { key: 'user', value: 'id:user_123' },
      { key: 'runtime', value: 'edge' },
    ],
    entries: [
      { type: 'exception', data: { values: [{ type: 'TypeError', value: 'x is undefined', stacktrace: { frames: [
        { filename: 'src/app/a.ts', absPath: 'https://www.worldmonitor.app/assets/a.js?v=1', function: 'f', lineNo: 3, colNo: 9, inApp: true },
      ] } }] } },
      { type: 'breadcrumbs', data: { values: [{ category: 'fetch', message: 'GET /api/x', data: { url: '/api/x?token=abc' } }] } },
      { type: 'request', data: { url: 'https://api.worldmonitor.app/api/x?apiKey=k', data: { password: 'p' }, cookies: [['wm', 'c']] } },
    ],
  };

  it('drops the user, request body, cookies, breadcrumb data and query strings', () => {
    const trimmed = trimEvent(event, { shortId: 'WORLDMONITOR-1', count: '3', userCount: 2 });
    const json = JSON.stringify(trimmed);
    for (const leaked of ['someone@example.com', '203.0.113.9', 'user_123', 'secret-token', 'token=abc', 'apiKey', 'password']) {
      assert.ok(!json.includes(leaked), `${leaked} leaked into the trimmed event`);
    }
    assert.equal(trimmed.release, '7266f6e2d4f99bf50cd61b04f2d8169cec3f1e32');
    assert.equal(trimmed.exceptions[0].frames[0].absPath, 'https://www.worldmonitor.app/assets/a.js');
    assert.equal(trimmed.requestUrl, 'https://api.worldmonitor.app/api/x');
    assert.equal(trimmed.issue.count, 3);
  });

  it('strips query strings from URLs inside frame filenames, messages and breadcrumb text', () => {
    const withUrls = {
      ...event,
      message: 'failed https://api.worldmonitor.app/x?apiKey=SECRETM',
      entries: [
        { type: 'exception', data: { values: [{ type: 'Error', value: 'GET https://a.example/p?token=SECRETV failed', stacktrace: { frames: [
          { filename: 'https://www.worldmonitor.app/assets/b.js?sig=SECRETF', lineNo: 1 },
        ] } }] } },
        { type: 'breadcrumbs', data: { values: [{ category: 'fetch', message: 'GET https://b.example/q?key=SECRETC#SECRETH done' }] } },
      ],
    };
    const trimmed = trimEvent(withUrls, { shortId: 'WORLDMONITOR-1', title: 'Error: GET https://c.example/r?q=SECRETI failed' });
    const json = JSON.stringify(trimmed);
    for (const leaked of ['SECRETM', 'SECRETV', 'SECRETF', 'SECRETC', 'SECRETH', 'SECRETI']) assert.ok(!json.includes(leaked), `${leaked} leaked`);
    assert.equal(trimmed.exceptions[0].frames[0].filename, 'https://www.worldmonitor.app/assets/b.js');
    assert.equal(trimmed.breadcrumbs[0].message, 'GET https://b.example/q done');
    assert.equal(trimmed.issue.title, 'Error: GET https://c.example/r failed');
  });

  it('rejects something that is not an event', () => {
    assert.throws(() => trimEvent({ detail: 'not found' }), /entries/);
  });
});

const diff = (path, { status = 'modified', added = ['+x'], removed = [], mode = '100644' } = {}) => [
  `diff --git a/${path} b/${path}`,
  ...(status === 'added' ? [`new file mode ${mode}`] : []),
  ...(status === 'deleted' ? ['deleted file mode 100644'] : []),
  `--- a/${path}`,
  `+++ b/${path}`,
  '@@ -1,1 +1,2 @@',
  ...removed,
  ...added,
].join('\n');

describe('patch gate', () => {
  // Every existing file in these fixtures is one line long, so a hunk at line 1 appends at its end.
  const gate = (...parts) => gatePatch(parsePatch(parts.join('\n')), () => 1);

  it('accepts a source fix with an appended test', () => {
    const result = gate(diff('src/services/a.ts', { removed: ['-old'] }), diff('tests/a.test.mjs'));
    assert.equal(result.ok, true);
    assert.deepEqual(result.testFiles, ['tests/a.test.mjs']);
    assert.deepEqual(result.sourceFiles, ['src/services/a.ts']);
  });

  it('rejects test lines added before the end of an existing test file', () => {
    // Wrapping an existing test in /* ... */ removes no line, so additions must land after the last base line.
    const wrap = [
      'diff --git a/tests/a.test.mjs b/tests/a.test.mjs',
      '--- a/tests/a.test.mjs',
      '+++ b/tests/a.test.mjs',
      '@@ -10,3 +10,5 @@',
      '+/*',
      " it('existing', () => {",
      '   assert.ok(true);',
      ' });',
      '+*/',
    ].join('\n');
    const result = gatePatch(parsePatch([diff('src/a.ts'), wrap].join('\n')), () => 40);
    assert.match(result.reason, /appended at the end/);
    const append = [
      'diff --git a/tests/a.test.mjs b/tests/a.test.mjs',
      '--- a/tests/a.test.mjs',
      '+++ b/tests/a.test.mjs',
      '@@ -38,3 +38,6 @@',
      ' a', ' b', ' c',
      "+it('new', () => {});",
    ].join('\n');
    assert.equal(gatePatch(parsePatch([diff('src/a.ts'), append].join('\n')), () => 40).ok, true);
    assert.equal(gatePatch(parsePatch([diff('src/a.ts'), append].join('\n')), () => 41).ok, false);
    assert.equal(gatePatch(parsePatch([diff('src/a.ts'), append].join('\n')), () => null).ok, false);
  });

  it('accepts a new DOM test file', () => {
    assert.equal(gate(diff('src/components/P.ts'), diff('tests/dom/p.test.mts', { status: 'added' })).ok, true);
  });

  it('rejects a change to an existing test line, so a test cannot be weakened', () => {
    const result = gate(diff('src/a.ts'), diff('tests/a.test.mjs', { removed: ['-assert.equal(x, 1)'] }));
    assert.match(result.reason, /existing test lines/);
  });

  it('rejects Sentry filters, install, CI and runner files', () => {
    for (const path of [
      'src/bootstrap/sentry-init.ts', 'api/_sentry-common.js', 'src/services/checkout-sentry-policy.ts',
      'scripts/data/sentry-convex-internal-probe-filters.txt', 'package.json', 'package-lock.json',
      '.github/workflows/test.yml', 'scripts/run-data-tests.mjs', 'scripts/sentry-autofix/verify.mjs',
      'vitest.dom.config.mts', 'tsconfig.json', '.env.local', 'node_modules/.bin/vitest', 'tests/node_modules/x.js',
      'tests/package.json', '.gitignore', '.npmrc', '.nvmrc', 'api/_inventory-facts.generated.js',
    ]) {
      assert.equal(gate(diff(path), diff('tests/a.test.mjs')).ok, false, path);
    }
  });

  it('rejects a patch with no test, only tests, or a test in a suite it cannot run', () => {
    assert.match(gate(diff('src/a.ts')).reason, /no test/);
    assert.match(gate(diff('tests/a.test.mjs')).reason, /only tests/);
    assert.match(gate(diff('src/a.ts'), diff('tests/a.test.mjs'), diff('server/__tests__/b.test.ts')).reason, /cannot run/);
  });

  it('rejects deletions, symlinks and binary changes', () => {
    assert.equal(gate(diff('src/a.ts', { status: 'deleted' }), diff('tests/a.test.mjs')).ok, false);
    assert.match(gate(diff('src/link', { status: 'added', mode: '120000' }), diff('tests/a.test.mjs')).reason, /symlink/);
    assert.match(gate(diff('src/a.ts'), diff('tests/a.test.mjs'), 'diff --git a/x.png b/x.png\nGIT binary patch').reason, /binary/);
    assert.match(gate(diff('src/a.ts'), diff('tests/sub/a.test.mjs')).reason, /cannot run/);
  });

  it('rejects ---/+++ names that differ from the diff header, which git would apply to another file', () => {
    const forged = diff('tests/a.test.mjs').replace('+++ b/tests/a.test.mjs', '+++ b/src/services/a.ts');
    const files = parsePatch(forged);
    assert.ok(files[0].unsafe);
    assert.equal(gatePatch(files, () => 1).ok, false);
    assert.equal(parsePatch(diff('tests/n.test.mjs', { status: 'added' }).replace('--- a/tests/n.test.mjs', '--- /dev/null'))[0].unsafe, null);
  });

  it('rejects a diff header it cannot split instead of folding it into the previous file', () => {
    const quoted = 'diff --git "a/.github/x\\tq.yml" "b/.github/x\\tq.yml"\nnew file mode 100644\n--- /dev/null\n+++ "b/.github/x\\tq.yml"\n@@ -0,0 +1 @@\n+on: push';
    const result = gate(diff('src/services/a.ts'), diff('tests/a.test.mjs'), quoted);
    assert.equal(result.ok, false);
    assert.match(result.reason, /cannot read/u);
  });

  it('counts only product code under src/, server/, api/ or shared/ as the fix', () => {
    for (const path of ['README.md', 'docs/x.mdx', 'data/x.json', 'scripts/generate-docs-page-dates.mjs', 'src/generated/client.ts', 'src/a.css']) {
      assert.equal(gate(diff(path), diff('tests/a.test.mjs')).ok, false, path);
    }
    for (const path of ['src/a.ts', 'server/x/y.mjs', 'api/z.js', 'shared/t.cjs', 'src/c/d.tsx']) {
      assert.equal(gate(diff(path), diff('tests/a.test.mjs')).ok, true, path);
    }
  });

  it('gates the diff git writes, so a headerless section cannot rewrite an existing test', () => {
    const root = mkdtempSync(join(tmpdir(), 'autofix-gate-'));
    try {
      const repo = join(root, 'repo');
      mkdirSync(join(repo, 'tests'), { recursive: true });
      mkdirSync(join(repo, 'src'));
      writeFileSync(join(repo, 'tests/a.test.mjs'), 'assert(fixed);\n');
      writeFileSync(join(repo, 'src/a.ts'), 'export const a = 1;\n');
      const g = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@invalid', ...args], { encoding: 'utf8' });
      g('init', '-q');
      g('add', '-A');
      g('commit', '-q', '-m', 'base');
      const base = g('rev-parse', 'HEAD').trim();
      const patch = [
        'diff --git a/tests/a.test.mjs b/tests/a.test.mjs', '--- a/tests/a.test.mjs', '+++ b/tests/a.test.mjs', '@@ -1 +1,2 @@', ' assert(fixed);', '+assert(more);',
        'diff --git a/src/a.ts b/src/a.ts', '--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1 +1 @@', '-export const a = 1;', '+export const a = 2;',
        // No diff header: read as text, these lines belong to src/a.ts; git applies them to the test file.
        '--- a/tests/a.test.mjs', '+++ b/tests/a.test.mjs', '@@ -1,2 +1,2 @@', '-assert(fixed);', '+// assert(fixed);', ' assert(more);', '',
      ].join('\n');
      writeFileSync(join(root, 'patch.diff'), patch);
      assert.equal(gatePatch(parsePatch(patch), () => 1).ok, true, 'the raw text alone passes the gate');
      verifyMain(['--patch', join(root, 'patch.diff'), '--repo', repo, '--dir', join(root, 'trees'), '--base', base, '--out', join(root, 'out')]);
      const result = JSON.parse(readFileSync(join(root, 'out/verify.json'), 'utf8'));
      assert.equal(result.status, 'rejected');
      assert.equal(result.stage, 'gate');
      assert.match(result.reason, /tests\/a\.test\.mjs changes existing test lines/u);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('finds the files an install generated outside node_modules', () => {
    const root = mkdtempSync(join(tmpdir(), 'autofix-gen-'));
    try {
      for (const path of ['api/a.js', 'api/_facts.generated.js', 'node_modules/x/index.js', 'docs/generated/stats.json']) {
        mkdirSync(join(root, path, '..'), { recursive: true });
        writeFileSync(join(root, path), '');
      }
      assert.deepEqual(untrackedFiles(root, new Set(['api/a.js'])).sort(), ['api/_facts.generated.js', 'docs/generated/stats.json']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects an empty patch', () => {
    assert.match(gatePatch(parsePatch('')).reason, /empty/);
  });
});

describe('verdict from the test runs', () => {
  const ok = { code: 0 };
  const bad = { code: 1 };
  it('verifies only red on base, green with the fix and related green', () => {
    assert.equal(judge({ red: bad, green: ok, related: ok }).verified, true);
    assert.equal(judge({ red: ok, green: ok, related: ok }).verified, false);
    assert.equal(judge({ red: bad, green: bad, related: ok }).verified, false);
    assert.equal(judge({ red: bad, green: ok, related: bad }).verified, false);
  });
});

describe('test runner', () => {
  it('maps data and DOM tests to their suites and refuses anything else', () => {
    assert.deepEqual(testCommands(['tests/a.test.mjs', 'tests/dom/b.test.mts']), [
      ['node', 'scripts/run-data-tests.mjs', 'tests/a.test.mjs'],
      ['npx', '--no-install', 'vitest', 'run', '--config', 'vitest.dom.config.mts', 'tests/dom/b.test.mts'],
    ]);
    for (const bad of ['tests/a.test.mjs; cat /proc/self/environ', '../x.test.mjs', 'tests/../a.test.mjs', '-e', 'scripts/x.mjs']) {
      assert.throws(() => testCommands([bad]), /Only tests/, bad);
    }
    assert.throws(() => testCommands([]), /at least one/);
  });

  it('runs as the sandbox account with an empty environment', () => {
    const argv = asTestUser(['node', 'x'], 'autofix-test', '/usr/bin');
    assert.deepEqual(argv.slice(0, 6), ['sudo', '-n', '-u', 'autofix-test', '-H', 'env']);
    assert.equal(argv[6], '-i');
    assert.ok(!argv.some((arg) => arg.startsWith('ANTHROPIC_API_KEY')));
  });
});

describe('report', () => {
  it('forces unknown verdicts and a missing report into named states', () => {
    assert.equal(readResult(null, 'WORLDMONITOR-1').verdict, 'agent_failed');
    assert.equal(readResult({ verdict: 'ship_it' }, 'WORLDMONITOR-1').verdict, 'invalid_report');
    assert.equal(readResult({ verdict: 'noise', short_id: 'WORLDMONITOR-1' }, 'WORLDMONITOR-1').idMatches, true);
  });

  it('only the verify step can call a patch verified', () => {
    const bug = { verdict: 'product_bug' };
    const patch = 'diff --git a/x b/x\n';
    assert.equal(patchStatus(bug, { status: 'verified' }, patch), 'verified');
    assert.equal(patchStatus(bug, null, patch), 'not_verified');
    assert.equal(patchStatus(bug, { status: 'verified' }, ''), 'no_patch');
    assert.equal(patchStatus({ verdict: 'noise' }, null, patch), 'unexpected_patch');
  });

  it('fences agent text so it cannot close the fence or mention anyone', () => {
    const hostile = 'done\n````\n@koala73 see [link](https://evil.example) <img src=x>';
    const fenced = fence(hostile);
    assert.ok(fenced.startsWith('`````'), 'fence is longer than the longest backtick run inside');
    assert.ok(fenced.endsWith('`````'));
    const result = readResult({ verdict: 'noise', summary: hostile }, 'WORLDMONITOR-1');
    const rendered = body({ shortId: 'WORLDMONITOR-1', result, stats: { subtype: 'success', turns: 3, cost: '1.00' }, status: 'no_patch', verify: null, patchText: '', event: null });
    const outside = rendered.split(/`{5}[\s\S]*?`{5}/u).join('');
    assert.ok(!outside.includes('@koala73'));
    assert.ok(!outside.includes('evil.example'));
  });

  it('fences text with more backtick runs than Math.max takes arguments', () => {
    const fenced = fence('`a'.repeat(200_000) + '````');
    assert.ok(fenced.startsWith('`````\n'));
  });

  it('reserves the attempt with a ledger title select.mjs reads back', () => {
    const issue = reservation('WORLDMONITOR-1HP', { issue: { title: 'SyntaxError @x' } }, 'https://run');
    assert.deepEqual(attemptsFromLedger([{ title: issue.title, created_at: '2026-12-04T10:00:00Z' }]).map((a) => a.shortId), ['WORLDMONITOR-1HP']);
    assert.ok(issue.labels.includes('sentry-autofix'));
    assert.ok(!issue.title.includes('@'));
  });

  it('keeps the title to plain text', () => {
    const t = title('WORLDMONITOR-1', { verdict: 'noise' }, 'no_patch', { issue: { title: 'x @user #12 <b>`y`' } });
    assert.ok(!/[@#<>`]/u.test(t.slice('[WORLDMONITOR-1]'.length)));
  });
});
